package beeftv

import (
	"context"
	"errors"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"infinite-canvas/backend/internal/kernel"
	"infinite-canvas/backend/internal/workspace"

	"github.com/pkg/browser"
)

var (
	errRevoked      = errors.New("BeefTV 连接已失效，请重新连接")
	errNotConnected = errors.New("尚未连接 BeefTV")
	errStore        = errors.New("保存连接失败，请重试")
)

type Options struct {
	DataDir             string
	Origin              string
	HTTPClient          *http.Client
	OpenURL             func(string) error
	OpenCheckoutWindow  func(targetURL, title, returnOrigin string, onFailure func(string)) error
	CloseCheckoutWindow func()
	Now                 func() time.Time
	Sleep               func(time.Duration)
	Provider            *workspace.ProviderConfig
	ClientVersion       string
	Hostname            string
	FetchCatalog        func(apiKey, baseURL string) ([]CatalogModel, error)
	Persist             func(persistedState) error
	CatalogSyncInterval time.Duration
}

type Service struct {
	dataDir             string
	origin              string
	httpClient          *http.Client
	openURL             func(string) error
	openCheckoutWindow  func(targetURL, title, returnOrigin string, onFailure func(string)) error
	closeCheckoutWindow func()
	now                 func() time.Time
	sleep               func(time.Duration)
	provider            *workspace.ProviderConfig
	clientVersion       string
	hostname            string
	fetchCatalog        func(apiKey, baseURL string) ([]CatalogModel, error)
	persistFn           func(persistedState) error
	onSpaceChanged      func()
	catalogSyncInterval time.Duration

	mu                       sync.Mutex
	checkoutWindowMu         sync.Mutex
	activeCheckoutTradeNo    string
	activeCheckoutWindowGen  uint64
	checkoutWindowErrTradeNo string
	checkoutWindowErr        string
	state                    persistedState
	balanceSeq               uint64
	lastCatalogCheckAt       time.Time
	lastCatalogAttemptAt     time.Time
	catalogFailures          int
	pendingCatalogETag       string
	catalogInFlight          *catalogRefreshCall
	catalogSyncStarted       bool
	startupVerifyPending     bool
	pollCancel               context.CancelFunc
	closed                   bool
	lifecycle                context.Context
	shutdown                 context.CancelFunc
	workers                  sync.WaitGroup
}

func New(opts Options) (*Service, error) {
	origin, err := CanonicalOrigin(opts.Origin)
	if err != nil {
		return nil, err
	}
	dataDir := strings.TrimSpace(opts.DataDir)
	if dataDir == "" {
		return nil, errors.New("本地工作区数据目录不能为空")
	}
	httpClient := opts.HTTPClient
	openURL := opts.OpenURL
	if openURL == nil {
		openURL = browser.OpenURL
	}
	now := opts.Now
	if now == nil {
		now = time.Now
	}
	sleep := opts.Sleep
	hostname := strings.TrimSpace(opts.Hostname)
	if hostname == "" {
		hostname, _ = os.Hostname()
	}
	if hostname == "" {
		hostname = "BeefTV"
	}
	clientVersion := strings.TrimSpace(opts.ClientVersion)
	if clientVersion == "" {
		clientVersion = "dev"
	}
	state, err := loadState(dataDir)
	migratedLegacyOrigin := false
	if err == nil {
		state.AuthorizationOrigin, err = savedOrigin(state, origin)
		if err == nil {
			migratedLegacyOrigin = upgradeLegacyProductionState(&state, origin)
		}
	}
	if err != nil {
		state = persistedState{SchemaVersion: connectionSchema, Status: StateStoreError, LastError: "读取已保存的连接失败", Balance: BalanceUnknown}
	}
	syncInterval := opts.CatalogSyncInterval
	if syncInterval == 0 {
		syncInterval = DefaultCatalogSyncInterval
	}
	lifecycle, shutdown := context.WithCancel(context.Background())
	svc := &Service{
		dataDir: dataDir, origin: origin, httpClient: httpClient, openURL: openURL,
		openCheckoutWindow: opts.OpenCheckoutWindow, closeCheckoutWindow: opts.CloseCheckoutWindow,
		now: now, sleep: sleep, provider: opts.Provider, clientVersion: clientVersion,
		hostname: hostname, fetchCatalog: opts.FetchCatalog, persistFn: opts.Persist,
		catalogSyncInterval: syncInterval,
		state:               state, lifecycle: lifecycle, shutdown: shutdown,
	}
	if svc.httpClient == nil {
		svc.httpClient = defaultHTTPClient(func() {
			svc.mu.Lock()
			defer svc.mu.Unlock()
			if !svc.closed && svc.state.Status == StateConnecting {
				svc.state.LastError = "正在尝试其他连接方式"
			}
		})
	}
	if migratedLegacyOrigin {
		// Best-effort persist upgraded beeftv.cn origin without touching EncryptedAPIKey.
		_ = svc.persistState(svc.state)
	}
	return svc, nil
}

// upgradeLegacyProductionState migrates already-connected legacy beeftv.app
// credentials to the canonical beeftv.cn production origin (same backend
// accounts/tokens, avoids Cloudflare overseas timeouts). Active pending device
// authorizations keep their issuer origin until completed.
func upgradeLegacyProductionState(state *persistedState, configuredOrigin string) bool {
	if state == nil || configuredOrigin != ProductionOrigin || (state.Status == StatePending && !state.Acked) {
		return false
	}
	migrated := false
	if state.AuthorizationOrigin == LegacyProductionOrigin {
		state.AuthorizationOrigin = ProductionOrigin
		migrated = true
	}
	if state.ProviderBaseURL == LegacyProductionOrigin {
		state.ProviderBaseURL = ProductionOrigin
		migrated = true
	}
	return migrated
}

func (s *Service) persistState(state persistedState) error {
	if s.persistFn != nil {
		return s.persistFn(state)
	}
	return saveState(s.dataDir, state)
}

func (s *Service) Close() {
	s.mu.Lock()
	s.closed = true
	s.shutdown()
	if s.pollCancel != nil {
		s.pollCancel()
		s.pollCancel = nil
	}
	s.mu.Unlock()
	s.CloseCheckoutWindow("")
	// Admission and Add are protected by mu; no new worker can race this Wait.
	// Never hold mu here: finishing workers need it to save their state.
	s.workers.Wait()
}

func (s *Service) beginWork() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return errors.New("企业连接服务已关闭")
	}
	s.workers.Add(1)
	return nil
}

func (s *Service) pause(ctx context.Context, duration time.Duration) bool {
	if ctx.Err() != nil {
		return false
	}
	if s.sleep != nil {
		s.sleep(duration)
		return ctx.Err() == nil
	}
	timer := time.NewTimer(duration)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

func (s *Service) Origin() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.state.AuthorizationOrigin != "" {
		return s.state.AuthorizationOrigin
	}
	return s.origin
}

// Existing encrypted credentials and pending grants remain bound to their issuer.
// Only official production origins (beeftv.cn or legacy beeftv.app) or this
// explicitly configured test origin may be restored.
func savedOrigin(state persistedState, fallback string) (string, error) {
	candidate := state.AuthorizationOrigin
	if candidate == "" {
		candidate = state.ProviderBaseURL
	}
	if candidate == "" && state.Device != nil {
		for _, origin := range []string{ProductionOrigin, LegacyProductionOrigin, fallback} {
			if _, err := ValidateVerificationURL(origin, state.Device.VerificationURI); err == nil {
				candidate = origin
				break
			}
		}
		if candidate == "" {
			return "", errStore
		}
	}
	if candidate == "" && state.hasCredential() {
		candidate = ProductionOrigin
	}
	if candidate == "" {
		candidate = fallback
	}
	if candidate != ProductionOrigin && candidate != LegacyProductionOrigin && candidate != fallback {
		return "", errStore
	}
	if state.ProviderBaseURL != "" && state.ProviderBaseURL != candidate {
		return "", errStore
	}
	return candidate, nil
}

func (s *Service) Status() Summary {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.summaryLocked()
}

// DiagnosticSummary exposes safe, credential-free connection and catalog facts
// for diagnostics exports (never keys, tokens, emails, or account identifiers).
type DiagnosticSummary struct {
	State           string
	OriginHost      string
	CatalogFailed   bool
	CatalogSyncedAt string
	ErrorReason     string
}

func (s *Service) DiagnosticStatus() DiagnosticSummary {
	if s == nil {
		return DiagnosticSummary{State: StateDisconnected}
	}
	s.mu.Lock()
	state := s.state
	summary := s.summaryLocked()
	s.mu.Unlock()
	origin := strings.TrimSpace(state.ProviderBaseURL)
	if origin == "" {
		origin = strings.TrimSpace(state.AuthorizationOrigin)
	}
	return DiagnosticSummary{
		State:           summary.State,
		OriginHost:      origin,
		CatalogFailed:   summary.CatalogFailed,
		CatalogSyncedAt: strings.TrimSpace(state.CatalogSyncedAt),
		ErrorReason:     strings.TrimSpace(summary.ErrorReason),
	}
}

func (s *Service) HasManagedCredential() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.state.hasCredential()
}

// ManagedSearchCredential exposes the connected BeefTV official compute base URL
// and bearer token to the websearch package without coupling websearch to beeftv.
func (s *Service) ManagedSearchCredential() (string, string, error) {
	cred, err := s.Resolve()
	if err != nil {
		return "", "", err
	}
	return TokenBaseURL(cred.BaseURL), cred.APIKey, nil
}

// ActiveTeamID returns the currently selected Studio team public ID ("" for Personal Space).
func (s *Service) ActiveTeamID() string {
	if s == nil {
		return ""
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.state.hasCredential() || s.state.Status == StateRevoked {
		return ""
	}
	return strings.TrimSpace(s.state.ActiveTeamID)
}

// SetOnSpaceChanged registers a best-effort callback invoked after SetActiveSpace persists.
func (s *Service) SetOnSpaceChanged(fn func()) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.onSpaceChanged = fn
	s.mu.Unlock()
}

func (s *Service) notifySpaceChanged() {
	if s == nil {
		return
	}
	s.mu.Lock()
	fn := s.onSpaceChanged
	s.mu.Unlock()
	if fn != nil {
		fn()
	}
}

// ManagedActiveTeamID satisfies websearch.ManagedTeamProvider without coupling websearch to beeftv.
func (s *Service) ManagedActiveTeamID() string {
	return s.ActiveTeamID()
}

// SetActiveSpace switches the active desktop workspace & official compute billing pool.
// Passing "" selects Personal Space; passing a Studio team public ID selects that Team Space.
// Never silently falls back to personal wallet if the requested team is unavailable or frozen.
func (s *Service) SetActiveSpace(ctx context.Context, teamID string) (Summary, error) {
	if s == nil {
		return Summary{}, kernel.Unauthorized(errNotConnected.Error())
	}
	if _, err := s.Resolve(); err != nil {
		return s.Status(), mapResolveError(err)
	}
	target := strings.TrimSpace(teamID)
	if target == "" {
		s.mu.Lock()
		if !s.state.hasCredential() {
			summary := s.summaryLocked()
			s.mu.Unlock()
			return summary, kernel.Unauthorized(errNotConnected.Error())
		}
		prevID := s.state.ActiveTeamID
		prevName := s.state.ActiveTeamName
		s.state.ActiveTeamID = ""
		s.state.ActiveTeamName = ""
		if err := s.persistState(s.state); err != nil {
			s.state.ActiveTeamID = prevID
			s.state.ActiveTeamName = prevName
			summary := s.summaryLocked()
			s.mu.Unlock()
			return summary, kernel.WrapAppError(http.StatusInternalServerError, "保存当前空间设置失败，请重试", err)
		}
		summary := s.summaryLocked()
		s.mu.Unlock()
		s.notifySpaceChanged()
		return summary, nil
	}

	findTeam := func() (TeamSpaceSummary, bool, bool) {
		s.mu.Lock()
		defer s.mu.Unlock()
		for _, item := range s.state.Teams {
			if item.ID == target {
				return item, true, s.state.TeamsSynced
			}
		}
		return TeamSpaceSummary{}, false, s.state.TeamsSynced
	}
	team, found, synced := findTeam()
	if !found || !synced {
		if _, refreshErr := s.RefreshBalance(ctx); refreshErr != nil && !found {
			return s.Status(), refreshErr
		}
		team, found, _ = findTeam()
	}
	if !found {
		return s.Status(), kernel.NotFound("未找到目标团队空间，请确认已加入该团队并刷新")
	}
	if team.Status != "active" {
		return s.Status(), kernel.Forbidden("该团队空间暂不可用或已停用，无法切换使用")
	}
	if team.MemberStatus != "active" {
		if team.MemberStatus == "frozen" {
			return s.Status(), kernel.Forbidden("你在该团队的成员权限已被冻结，无法切换使用")
		}
		return s.Status(), kernel.Forbidden("你当前不是该团队的有效成员，无法切换使用")
	}
	s.mu.Lock()
	if !s.state.hasCredential() {
		summary := s.summaryLocked()
		s.mu.Unlock()
		return summary, kernel.Unauthorized(errNotConnected.Error())
	}
	prevID := s.state.ActiveTeamID
	prevName := s.state.ActiveTeamName
	s.state.ActiveTeamID = team.ID
	s.state.ActiveTeamName = team.Name
	if err := s.persistState(s.state); err != nil {
		s.state.ActiveTeamID = prevID
		s.state.ActiveTeamName = prevName
		summary := s.summaryLocked()
		s.mu.Unlock()
		return summary, kernel.WrapAppError(http.StatusInternalServerError, "保存当前空间设置失败，请重试", err)
	}
	summary := s.summaryLocked()
	s.mu.Unlock()
	s.notifySpaceChanged()
	return summary, nil
}

func (s *Service) Resolve() (Credential, error) {
	s.mu.Lock()
	state := s.state
	s.mu.Unlock()
	if !state.hasCredential() {
		return Credential{}, errNotConnected
	}
	if state.Status == StateRevoked {
		return Credential{}, errRevoked
	}
	apiKey, err := decryptSecret(s.dataDir, state.EncryptedAPIKey)
	if err != nil {
		return Credential{}, &kernel.AppError{Status: 500, Code: 500, Reason: "local_credential_failed", Message: "本地算力凭据读取失败。" + credentialFailureDetail(err) + "。请检查工作区数据目录并重新连接算力账号；不要删除工作区密钥", Cause: err}
	}
	if strings.TrimSpace(apiKey) == "" {
		return Credential{}, errNotConnected
	}
	accountID := ""
	if state.Account != nil {
		accountID = state.Account.ID.String()
	}
	baseURL := state.ProviderBaseURL
	if baseURL == "" {
		baseURL = state.AuthorizationOrigin
	}
	return Credential{
		APIKey:       apiKey,
		BaseURL:      baseURL,
		AccountID:    accountID,
		AccountEmail: AccountLabel(state.Account),
		TokenID:      state.TokenID,
		KeyName:      state.KeyName,
		ActiveTeamID: strings.TrimSpace(state.ActiveTeamID),
	}, nil
}

// Only allowlisted causes leave the credential boundary; never copy a key or path.
func credentialFailureDetail(err error) string {
	switch {
	case errors.Is(err, os.ErrNotExist):
		return "工作区密钥文件不存在"
	case errors.Is(err, os.ErrPermission):
		return "没有读取工作区密钥文件的权限"
	}
	switch err.Error() {
	case "工作区密钥长度无效", "本地密钥密文格式无效", "本地密钥密文长度无效", "本地密钥解密失败，请检查工作区密钥":
		return err.Error()
	default:
		return "读取工作区密钥文件失败"
	}
}

func (s *Service) MarkRevoked() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.state.hasCredential() {
		return
	}
	s.balanceSeq++
	s.state.Status = StateRevoked
	s.state.LastError = "连接已失效，请重新连接"
	_ = s.persistState(s.state)
}

func (s *Service) MarkZeroBalance() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.balanceSeq++
	s.state.Balance = BalanceZero
	s.state.BalanceCNY = "0.00"
	_ = s.persistState(s.state)
}

func (s *Service) needsFinalizeLocked() bool {
	if !s.state.hasCredential() {
		return false
	}
	if s.state.Status == StateExpired || s.state.Status == StateRejected || s.state.Status == StateRevoked {
		return false
	}
	return !s.state.Acked || !s.state.CatalogOK || s.state.Status == StateCatalogFailed || s.state.Status == StateStoreError
}

func (s *Service) Start(ctx context.Context) (Summary, error) {
	if err := s.beginWork(); err != nil {
		return Summary{}, err
	}
	defer s.workers.Done()
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return Summary{}, errors.New("企业连接服务已关闭")
	}
	if s.state.Status == StateConnecting {
		summary := s.summaryLocked()
		s.mu.Unlock()
		return summary, nil
	}
	if s.needsFinalizeLocked() {
		s.mu.Unlock()
		if err := s.finalizeSavedCredential(ctx, ""); err == nil {
			return s.Status(), nil
		}
		summary := s.Status()
		if summary.HasCredential && summary.State != StateExpired && summary.State != StateRejected && summary.State != StateRevoked {
			return summary, nil
		}
		s.mu.Lock()
	} else if s.state.Status == StateConnected && s.state.hasCredential() && s.state.Acked && s.state.CatalogOK {
		summary := s.summaryLocked()
		s.mu.Unlock()
		return summary, nil
	} else if s.state.Status == StatePending && s.state.Device != nil && s.now().Before(parseTime(s.state.Device.ExpiresAt)) {
		summary := s.summaryLocked()
		s.mu.Unlock()
		return summary, nil
	}
	if s.state.hasCredential() {
		summary := s.summaryLocked()
		s.mu.Unlock()
		return summary, nil
	}
	if s.pollCancel != nil {
		s.pollCancel()
		s.pollCancel = nil
	}
	s.state.AuthorizationOrigin = s.origin
	s.state.ProviderBaseURL = ""
	s.state.Status = StateConnecting
	s.state.LastError = "正在连接 BeefTV"
	s.mu.Unlock()

	device, err := s.requestDeviceCode()
	if s.lifecycle.Err() != nil {
		return s.Status(), s.lifecycle.Err()
	}
	if err != nil {
		s.setError(StateConnectionError, err.Error())
		return s.Status(), err
	}
	expiresAt := s.now().Add(time.Duration(device.ExpiresIn) * time.Second).UTC().Format(time.RFC3339Nano)
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return s.Status(), context.Canceled
	}
	s.state.Status = StatePending
	s.state.LastError = ""
	s.state.Device = &persistedDevice{
		DeviceCode: device.DeviceCode, UserCode: device.UserCode,
		VerificationURI: device.VerificationURI, VerificationURIComplete: device.VerificationURIComplete,
		IntervalSeconds: device.Interval, ExpiresAt: expiresAt,
	}
	if err := s.persistState(s.state); err != nil {
		s.state.Status = StateStoreError
		s.state.LastError = "保存连接失败，请重试"
		s.mu.Unlock()
		return s.Status(), errStore
	}
	pollCtx, cancel := context.WithCancel(s.lifecycle)
	s.pollCancel = cancel
	s.workers.Add(1)
	summary := s.summaryLocked()
	s.mu.Unlock()

	openTarget := device.VerificationURIComplete
	if openTarget == "" {
		openTarget = device.VerificationURI
	}
	if err := s.openTrusted(openTarget); err != nil {
		s.setError(StatePending, "无法打开系统浏览器，请复制确认页地址")
	}
	go func() {
		defer s.workers.Done()
		s.pollLoop(pollCtx, device.DeviceCode, time.Duration(device.Interval)*time.Second, parseTime(expiresAt))
	}()
	return summary, nil
}

func (s *Service) Cancel(ctx context.Context) (Summary, error) {
	if err := s.beginWork(); err != nil {
		return Summary{}, err
	}
	defer s.workers.Done()
	s.mu.Lock()
	deviceCode := ""
	if s.state.Device != nil {
		deviceCode = s.state.Device.DeviceCode
	}
	if s.pollCancel != nil {
		s.pollCancel()
		s.pollCancel = nil
	}
	s.mu.Unlock()
	_ = s.cancelRemote(deviceCode)
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.state.hasCredential() && s.state.Acked && s.state.Status == StateConnected {
		return s.summaryLocked(), nil
	}
	s.state.Status = StateCancelled
	s.state.Device = nil
	s.state.LastError = ""
	if !s.state.Acked {
		s.state.EncryptedAPIKey = ""
		s.state.CatalogOK = false
	}
	if err := s.persistState(s.state); err != nil {
		s.state.Status = StateStoreError
		s.state.LastError = "保存连接失败，请重试"
		return s.summaryLocked(), errStore
	}
	return s.summaryLocked(), nil
}

func (s *Service) Disconnect(ctx context.Context) (Summary, error) {
	if err := s.beginWork(); err != nil {
		return Summary{}, err
	}
	defer s.workers.Done()
	s.CloseCheckoutWindow("")
	s.mu.Lock()
	if s.pollCancel != nil {
		s.pollCancel()
		s.pollCancel = nil
	}
	encrypted := s.state.EncryptedAPIKey
	s.mu.Unlock()
	if encrypted != "" {
		if apiKey, err := decryptSecret(s.dataDir, encrypted); err == nil && apiKey != "" {
			_ = s.revokeRemote(apiKey)
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	// Catalog removal and credential invalidation must be atomic to refreshes.
	rev, _, err := clearBeefTVModels(s.provider, s.origin)
	if err != nil {
		s.state.Status = StateStoreError
		s.state.LastError = "保存连接失败，请重试"
		return s.summaryLocked(), errStore
	}
	s.balanceSeq++
	s.pendingCatalogETag = ""
	s.lastCatalogCheckAt = time.Time{}
	s.lastCatalogAttemptAt = time.Time{}
	s.catalogFailures = 0
	s.state = persistedState{
		SchemaVersion:         connectionSchema,
		Status:                StateDisconnected,
		Balance:               BalanceUnknown,
		CatalogConfigRevision: rev,
	}
	if err := s.persistState(s.state); err != nil {
		s.state.Status = StateStoreError
		s.state.LastError = "保存连接失败，请重试"
		return s.summaryLocked(), errStore
	}
	return s.summaryLocked(), nil
}

func (s *Service) OpenWallet() error {
	return s.openTrusted(WalletURL(s.Origin()))
}

func (s *Service) Recover(ctx context.Context) error {
	if err := s.beginWork(); err != nil {
		return err
	}
	defer s.workers.Done()
	s.mu.Lock()
	needsFinalize := s.needsFinalizeLocked()
	state := s.state
	s.mu.Unlock()
	if needsFinalize {
		return s.finalizeSavedCredential(ctx, "")
	}
	if state.Status == StatePending && state.Device != nil {
		expires := parseTime(state.Device.ExpiresAt)
		if s.now().After(expires) {
			s.setError(StateExpired, "授权已过期，请重新连接")
			return nil
		}
		s.mu.Lock()
		if s.closed || s.pollCancel != nil {
			s.mu.Unlock()
			return nil
		}
		pollCtx, cancel := context.WithCancel(s.lifecycle)
		s.pollCancel = cancel
		s.workers.Add(1)
		deviceCode := state.Device.DeviceCode
		interval := time.Duration(state.Device.IntervalSeconds) * time.Second
		s.mu.Unlock()
		go func() { defer s.workers.Done(); s.pollLoop(pollCtx, deviceCode, interval, expires) }()
	}
	if state.Status == StateConnected && state.hasCredential() {
		s.mu.Lock()
		if !s.closed {
			s.startupVerifyPending = true
			s.workers.Add(1)
			go func() { defer s.workers.Done(); s.verifyRemote() }()
		}
		s.mu.Unlock()
		s.startCatalogSyncLoop()
	}
	return nil
}

func (s *Service) RedactConfig(config map[string]any) map[string]any {
	managed := s.HasManagedCredential()
	result := RedactConfig(config, managed)
	if managed {
		channels, _ := result["channels"].([]any)
		for _, raw := range channels {
			if channel, ok := raw.(map[string]any); ok && channel["id"] == ChannelID {
				channel["baseUrl"] = s.Origin()
			}
		}
	}
	return result
}

func (s *Service) PreserveWrite(incoming, existing map[string]any) {
	PreserveManagedChannel(incoming, existing, s.HasManagedCredential())
}

func (s *Service) openTrusted(raw string) error {
	activeOrigin := s.Origin()
	target := strings.TrimSpace(raw)
	if target == "" {
		target = WalletURL(activeOrigin)
	}
	parsed, err := ValidateWalletURL(activeOrigin, target)
	if err != nil {
		if parsed, err = ValidateVerificationURL(activeOrigin, target); err != nil {
			return err
		}
	}
	return s.openURL(parsed.String())
}

func (s *Service) setError(status, message string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return
	}
	s.state.Status = status
	s.state.LastError = message
	if status != StatePending {
		if s.pollCancel != nil {
			s.pollCancel()
			s.pollCancel = nil
		}
	}
	_ = s.persistState(s.state)
}

func (s *Service) summaryLocked() Summary {
	summary := Summary{
		State:                 s.state.Status,
		Market:                s.state.Market,
		KeyName:               s.state.KeyName,
		TokenID:               s.state.TokenID,
		Balance:               s.state.Balance,
		ErrorReason:           s.state.LastError,
		ConnectedAt:           s.state.ConnectedAt,
		HasCredential:         s.state.hasCredential(),
		CatalogFailed:         s.state.Status == StateCatalogFailed || (s.state.hasCredential() && !s.state.CatalogOK && s.state.Status != StatePending),
		CatalogConfigRevision: s.state.CatalogConfigRevision,
		CatalogSyncing:        s.startupVerifyPending || s.catalogInFlight != nil,
	}
	if s.state.hasCredential() {
		walletOrigin := s.state.AuthorizationOrigin
		if walletOrigin == "" {
			walletOrigin = s.origin
		}
		summary.CredentialRef = CredentialRef
		summary.WalletURL = WalletURL(walletOrigin)
		summary.BalanceCNY = s.state.BalanceCNY
		if len(s.state.Teams) > 0 {
			teamsCopy := make([]TeamSpaceSummary, len(s.state.Teams))
			copy(teamsCopy, s.state.Teams)
			summary.Teams = teamsCopy
		}
		if activeID := strings.TrimSpace(s.state.ActiveTeamID); activeID != "" && s.state.Status != StateRevoked {
			summary.ActiveTeamID = activeID
			summary.ActiveTeamName = strings.TrimSpace(s.state.ActiveTeamName)
			matched := false
			for _, team := range s.state.Teams {
				if team.ID == activeID {
					matched = true
					if strings.TrimSpace(team.Name) != "" {
						summary.ActiveTeamName = strings.TrimSpace(team.Name)
					}
					if team.Status != "active" {
						summary.ActiveTeamInvalidReason = "disabled"
					} else if team.MemberStatus != "active" {
						if team.MemberStatus == "" || team.MemberStatus == "unknown" {
							summary.ActiveTeamInvalidReason = "unavailable"
						} else {
							summary.ActiveTeamInvalidReason = team.MemberStatus
						}
					}
					break
				}
			}
			if !matched && s.state.TeamsSynced {
				summary.ActiveTeamInvalidReason = "removed"
			}
		}
		if s.state.Account != nil {
			account := *s.state.Account
			summary.Account = &account
		}
	}
	if s.state.Device != nil && s.state.Status == StatePending {
		summary.UserCode = s.state.Device.UserCode
		summary.VerificationURI = s.state.Device.VerificationURIComplete
		if summary.VerificationURI == "" {
			summary.VerificationURI = s.state.Device.VerificationURI
		}
		summary.ExpiresAt = s.state.Device.ExpiresAt
	}
	if summary.State == "" {
		summary.State = StateDisconnected
	}
	return summary
}
