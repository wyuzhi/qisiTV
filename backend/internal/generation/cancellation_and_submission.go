package generation

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/google/uuid"
	localasset "infinite-canvas/backend/internal/asset"
	"infinite-canvas/backend/internal/beeftv"
	"infinite-canvas/backend/internal/kernel"
	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/outbound"
	"infinite-canvas/backend/internal/repository"
	"infinite-canvas/backend/internal/topaz"
)

const (
	ProviderCancellationLeaseDuration = time.Minute
	ProviderCancellationMaxAttempts   = 41
)

type ProviderCancellationOutcome string

type geminiOperation map[string]any

const (
	ProviderCancellationPending   ProviderCancellationOutcome = "pending"
	ProviderCancellationConfirmed ProviderCancellationOutcome = "confirmed"
	ProviderCancellationSucceeded ProviderCancellationOutcome = "succeeded"
	ProviderCancellationFailed    ProviderCancellationOutcome = "failed"
)

func StartProviderCancellationReconciliation(ctx context.Context, runLoop func(func(context.Context)) bool, repo *repository.Repository, workerID string, reconcile func(context.Context, *model.Task) error, logTask func(userID, taskID, level, msg, payload string) error) {
	_ = runLoop(func(ctx context.Context) {
		ticker := time.NewTicker(5 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				task, err := repo.ClaimNextTaskProviderCancellation("provider-cancel:"+workerID, ProviderCancellationLeaseDuration)
				if err != nil || task == nil {
					continue
				}
				reconcileCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
				if err := reconcile(reconcileCtx, task); err != nil && logTask != nil {
					_ = logTask(task.UserID, task.ID, "error", "上游取消状态对账失败", err.Error())
				}
				cancel()
			}
		}
	})
}

func RequestProviderCancellation(ctx context.Context, repo *repository.Repository, task *model.Task, hydrateID func(*model.Task), decryptInput func(string) (string, error), resolveConfig func(Config) (Config, error), bindTaskCtx func(context.Context, model.Task) context.Context, logTask func(userID, taskID, level, msg, payload string) error) error {
	if task == nil || task.ID == "" {
		return errors.New("任务取消状态无效")
	}
	if hydrateID != nil {
		hydrateID(task)
	}
	if task.ProviderRequestID != "" {
		if err := repo.UpdateTaskProviderState(task.ID, task.ProviderRequestID, task.PollStage, task.NextPollAt); err != nil {
			return err
		}
	}
	if err := repo.ClaimTaskProviderCancellation(task.UserID, task.ID, time.Now()); err != nil {
		if errors.Is(err, repository.ErrTaskProviderCancellationConflict) {
			return nil
		}
		return err
	}
	input, err := ProviderCancellationInput(task, decryptInput, resolveConfig)
	if err != nil {
		return MarkProviderCancellationUncertain(repo, task, providerCancellationUncertainMessage("读取上游取消配置失败")+"："+err.Error(), logTask)
	}
	isUpscaleTask := input.Upscale != nil || task.IsUpscale() || UpscaleMediaType(input.Config.Model) != ""
	isSubtitleEraseTask := input.SubtitleErase != nil || task.IsSubtitleErase() || IsSmartEraseModel(input.Config.Model)
	requestCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
	defer cancel()
	requestTask := *task
	data, _ := json.Marshal(input)
	requestTask.InputJSON = string(data)
	if bindTaskCtx != nil {
		requestCtx = bindTaskCtx(requestCtx, requestTask)
	}
	isOfficialTool := !IsCustomMediaToolInput(input) && (managedConnection(input.Config) || IsBeefTVVideoConfig(requestCtx, input.Config))
	if !SupportsProviderCancellation(input.Config.InterfaceType) && !(isOfficialTool && (isUpscaleTask || isSubtitleEraseTask)) {
		return MarkProviderCancellationUncertain(repo, task, providerCancellationUncertainMessage("当前上游协议不支持取消"), logTask)
	}
	requestCtx = WithProviderRequestKind(requestCtx, "cancel")

	cancelTargetID := strings.TrimSpace(task.ProviderRequestID)
	if taskRef, managed := managedEnvelopeTaskRef(repo, task); managed && (isSubtitleEraseTask || isUpscaleTask) {
		if cancelTargetID == "" {
			cancelTargetID = strings.TrimSpace(task.ImageJobID)
		}
		if cancelTargetID == "" {
			kind := "video"
			if isUpscaleTask {
				kind = "upscale"
			}
			if projection, qErr := envelopeMediaClient(requestCtx, input.Config).Query(requestCtx, taskRef, kind); qErr == nil && strings.TrimSpace(projection.TaskID) != "" {
				cancelTargetID = strings.TrimSpace(projection.TaskID)
				_ = repo.UpdateTaskImageJobID(task.ID, cancelTargetID)
			}
		}
	}
	if cancelTargetID == "" {
		return MarkProviderCancellationUncertain(repo, task, providerCancellationUncertainMessage("上游未返回任务 ID，无法发送取消请求"), logTask)
	}

	var cancelErr error
	switch {
	case isSubtitleEraseTask && isOfficialTool:
		cancelErr = CancelSubtitleErase(requestCtx, input.Config, cancelTargetID)
	case isUpscaleTask && isOfficialTool:
		cancelErr = CancelUpscale(requestCtx, input.Config, cancelTargetID)
	default:
		cancelErr = CancelProviderTask(requestCtx, input.Config, cancelTargetID)
	}
	if cancelErr != nil {
		return MarkProviderCancellationUncertain(repo, task, providerCancellationUncertainMessage("上游取消请求结果不明确")+"："+SafeProviderLogError(cancelErr), logTask)
	}
	if logTask != nil {
		_ = logTask(task.UserID, task.ID, "info", "已请求上游取消，等待供应商确认", cancelTargetID)
	}
	return nil
}

func managedEnvelopeTaskRef(repo *repository.Repository, task *model.Task) (string, bool) {
	if repo == nil || task == nil || strings.TrimSpace(task.ID) == "" {
		return "", false
	}
	attempt, err := repo.LatestRouteAttempt(task.ID)
	if err != nil || attempt == nil || attempt.RouteRun != task.RouteRun {
		return "", false
	}
	row, err := repo.ImageSubmission(attempt.ID, task.ID, task.UserID)
	if err != nil || row == nil || strings.TrimSpace(row.QueryCipher) == "" {
		return "", false
	}
	return uuid.NewSHA1(uuid.NameSpaceOID, []byte(attempt.TaskID+":"+attempt.ID)).String(), true
}

func ReconcileProviderCancellation(ctx context.Context, repo *repository.Repository, task *model.Task, decryptInput func(string) (string, error), resolveConfig func(Config) (Config, error), bindTaskCtx func(context.Context, model.Task) context.Context, logTask func(userID, taskID, level, msg, payload string) error) error {
	if task.ProviderCancelAttempts >= ProviderCancellationMaxAttempts {
		return MarkProviderCancellationUncertain(repo, task, providerCancellationUncertainMessage("上游取消状态长时间未确认"), logTask)
	}
	input, err := ProviderCancellationInput(task, decryptInput, resolveConfig)
	if err != nil {
		return MarkProviderCancellationUncertain(repo, task, providerCancellationUncertainMessage("读取上游对账配置失败")+"："+err.Error(), logTask)
	}
	queryTask := *task
	data, _ := json.Marshal(input)
	queryTask.InputJSON = string(data)
	queryCtx := ctx
	if bindTaskCtx != nil {
		queryCtx = bindTaskCtx(queryCtx, queryTask)
	}
	queryCtx = WithProviderRequestKind(queryCtx, "cancel-query")
	var outcome ProviderCancellationOutcome
	var providerStatus string
	isSubtitleEraseTask := input.SubtitleErase != nil || task.IsSubtitleErase() || IsSmartEraseModel(input.Config.Model)
	isUpscaleTask := input.Upscale != nil || task.IsUpscale() || UpscaleMediaType(input.Config.Model) != ""
	isOfficialTool := !IsCustomMediaToolInput(input) && (managedConnection(input.Config) || IsBeefTVVideoConfig(queryCtx, input.Config))
	if taskRef, managed := managedEnvelopeTaskRef(repo, task); managed && (isSubtitleEraseTask || isUpscaleTask) {
		kind := "video"
		if isUpscaleTask {
			kind = "upscale"
		}
		qCtx := WithRequestKind(queryCtx, "poll")
		var projection beeftv.MediaTask
		projection, err = envelopeMediaClient(qCtx, input.Config).Query(qCtx, taskRef, kind)
		if err == nil {
			providerStatus = projection.Status
			outcome = classifyManagedStatusCancellation(providerStatus)
		}
	} else {
		switch {
		case isSubtitleEraseTask && isOfficialTool:
			targetID := firstNonEmpty(strings.TrimSpace(task.ProviderRequestID), strings.TrimSpace(task.ImageJobID))
			providerStatus, err = QuerySubtitleEraseStatus(queryCtx, input.Config, targetID)
			if err == nil {
				outcome = classifyManagedStatusCancellation(providerStatus)
			}
		case isUpscaleTask && isOfficialTool:
			targetID := firstNonEmpty(strings.TrimSpace(task.ProviderRequestID), strings.TrimSpace(task.ImageJobID))
			providerStatus, err = QueryUpscaleStatus(queryCtx, input.Config, targetID)
			if err == nil {
				outcome = classifyManagedStatusCancellation(providerStatus)
			}
		default:
			outcome, providerStatus, err = QueryProviderCancellation(queryCtx, input.Config, task.ProviderRequestID)
		}
	}
	if err != nil {
		if task.ProviderCancelAttempts >= ProviderCancellationMaxAttempts-1 {
			return MarkProviderCancellationUncertain(repo, task, providerCancellationUncertainMessage("连续查询上游取消状态失败")+"："+SafeProviderLogError(err), logTask)
		}
		next := time.Now().Add(30 * time.Second)
		return repo.UpdateTaskProviderCancellation(task.ID, model.ProviderCancelStatusRequested, model.ProviderCancelStatusRequested, SafeProviderLogError(err), &next, nil)
	}
	switch outcome {
	case ProviderCancellationConfirmed:
		now := time.Now()
		if err := repo.UpdateTaskProviderCancellation(task.ID, model.ProviderCancelStatusRequested, model.ProviderCancelStatusConfirmed, "", nil, &now); err != nil {
			return err
		}
		if logTask != nil {
			_ = logTask(task.UserID, task.ID, "info", "上游已确认取消", providerStatus)
		}
	case ProviderCancellationSucceeded:
		errorText := "取消请求发出前上游已完成"
		if err := repo.UpdateTaskProviderCancellation(task.ID, model.ProviderCancelStatusRequested, model.ProviderCancelStatusUncertain, errorText, nil, nil); err != nil {
			return err
		}
		if logTask != nil {
			_ = logTask(task.UserID, task.ID, "warn", "上游任务在取消确认前已完成", providerStatus)
		}
	case ProviderCancellationFailed:
		errorText := "上游任务已失败，取消状态无法确认"
		if err := repo.UpdateTaskProviderCancellation(task.ID, model.ProviderCancelStatusRequested, model.ProviderCancelStatusUncertain, errorText, nil, nil); err != nil {
			return err
		}
		if logTask != nil {
			_ = logTask(task.UserID, task.ID, "warn", errorText, providerStatus)
		}
	default:
		next := time.Now().Add(15 * time.Second)
		return repo.UpdateTaskProviderCancellation(task.ID, model.ProviderCancelStatusRequested, model.ProviderCancelStatusRequested, "", &next, nil)
	}
	return nil
}

func providerCancellationUncertainMessage(base string) string {
	return base + "，取消状态待确认"
}

func MarkProviderCancellationUncertain(repo *repository.Repository, task *model.Task, errorText string, logTask func(userID, taskID, level, msg, payload string) error) error {
	message := truncateRunes(errorText, 1000)
	if err := repo.UpdateTaskProviderCancellation(task.ID, model.ProviderCancelStatusRequested, model.ProviderCancelStatusUncertain, message, nil, nil); err != nil {
		return err
	}
	if logTask != nil {
		_ = logTask(task.UserID, task.ID, "warn", "上游取消无法确认", message)
	}
	return nil
}

func ProviderCancellationInput(task *model.Task, decryptInput func(string) (string, error), resolveConfig func(Config) (Config, error)) (Input, error) {
	decrypted, err := decryptInput(task.InputJSON)
	if err != nil {
		return Input{}, err
	}
	var input Input
	if err := json.Unmarshal([]byte(decrypted), &input); err != nil {
		return Input{}, err
	}
	config, err := resolveConfig(input.Config)
	if err != nil {
		return Input{}, err
	}
	input.Config = config
	return input, nil
}

func SupportsProviderCancellation(interfaceType string) bool {
	return interfaceType == string(model.ChannelInterfaceGeminiVeo) || model.IsVolcengineArkVideoProtocol(model.ChannelInterfaceType(interfaceType))
}

func CancelProviderTask(ctx context.Context, config Config, providerRequestID string) error {
	if managedConnection(config) || IsBeefTVVideoConfig(ctx, config) {
		if IsSmartEraseModel(config.Model) {
			return CancelSubtitleErase(ctx, config, providerRequestID)
		}
		if UpscaleMediaType(config.Model) != "" {
			return CancelUpscale(ctx, config, providerRequestID)
		}
	}
	switch {
	case config.InterfaceType == string(model.ChannelInterfaceGeminiVeo):
		path := "/" + strings.TrimLeft(providerRequestID, "/") + ":cancel"
		return PostGeminiJSON(ctx, config, path, map[string]any{}, &map[string]any{})
	case model.IsVolcengineArkVideoProtocol(model.ChannelInterfaceType(config.InterfaceType)):
		path := "/contents/generations/tasks/" + url.PathEscape(providerRequestID)
		return DeleteProviderTask(ctx, config, path)
	default:
		return errors.New("当前上游协议不支持取消")
	}
}

func DeleteProviderTask(ctx context.Context, config Config, path string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodDelete, APIURL(config.BaseURL, path), nil)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+config.APIKey)
	outbound.ApplyOutboundHeaders(req, config.Headers)
	data, _, err := DoBinary(req)
	if err != nil {
		return err
	}
	if len(bytes.TrimSpace(data)) > 0 && !json.Valid(data) {
		return errors.New("上游取消接口返回了无法识别的内容")
	}
	return nil
}

func classifyManagedStatusCancellation(status string) ProviderCancellationOutcome {
	switch status {
	case "cancelled":
		return ProviderCancellationConfirmed
	case "completed":
		return ProviderCancellationSucceeded
	case "failed":
		return ProviderCancellationFailed
	default:
		return ProviderCancellationPending
	}
}

func QueryProviderCancellation(ctx context.Context, config Config, providerRequestID string) (ProviderCancellationOutcome, string, error) {
	if managedConnection(config) || IsBeefTVVideoConfig(ctx, config) {
		if IsSmartEraseModel(config.Model) {
			status, err := QuerySubtitleEraseStatus(ctx, config, providerRequestID)
			if err != nil {
				return "", "", err
			}
			return classifyManagedStatusCancellation(status), status, nil
		}
		if UpscaleMediaType(config.Model) != "" {
			status, err := QueryUpscaleStatus(ctx, config, providerRequestID)
			if err != nil {
				return "", "", err
			}
			return classifyManagedStatusCancellation(status), status, nil
		}
	}
	switch {
	case config.InterfaceType == string(model.ChannelInterfaceGeminiVeo):
		var operation geminiOperation
		if err := GetGeminiJSON(ctx, config, "/"+strings.TrimLeft(providerRequestID, "/"), &operation); err != nil {
			return "", "", err
		}
		if done, _ := operation["done"].(bool); !done {
			return ProviderCancellationPending, "running", nil
		}
		if errorValue, ok := operation["error"].(map[string]any); ok {
			code := strings.TrimSpace(fmt.Sprint(errorValue["code"]))
			message := strings.ToLower(stringField(errorValue, "message"))
			if code == "1" || code == "1.0" || strings.Contains(message, "cancel") {
				return ProviderCancellationConfirmed, "cancelled", nil
			}
			return ProviderCancellationFailed, firstNonEmpty(message, "failed"), nil
		}
		return ProviderCancellationSucceeded, "succeeded", nil
	case model.IsVolcengineArkVideoProtocol(model.ChannelInterfaceType(config.InterfaceType)):
		var state map[string]any
		if err := GetJSON(ctx, config, "/contents/generations/tasks/"+url.PathEscape(providerRequestID), &state); err != nil {
			return "", "", err
		}
		if data, ok := state["data"].(map[string]any); ok {
			state = data
		}
		status := strings.ToLower(strings.TrimSpace(stringField(state, "status")))
		switch status {
		case "cancelled", "canceled":
			return ProviderCancellationConfirmed, status, nil
		case "succeeded", "completed":
			return ProviderCancellationSucceeded, status, nil
		case "failed", "expired":
			return ProviderCancellationFailed, status, nil
		case "queued", "running", "processing", "pending":
			return ProviderCancellationPending, status, nil
		default:
			return ProviderCancellationPending, firstNonEmpty(status, "unknown"), nil
		}
	default:
		return "", "", errors.New("当前上游协议不支持取消状态查询")
	}
}

func stringAnyValue(value any) string {
	switch current := value.(type) {
	case nil:
		return ""
	case string:
		return current
	case fmt.Stringer:
		return current.String()
	default:
		return fmt.Sprint(current)
	}
}

func ResolveManagedBeefTVSecrets(input map[string]any, beef *beeftv.Service, readLocalConfig func() ([]byte, error)) (map[string]any, error) {
	if input == nil {
		return input, nil
	}
	config, ok := input["config"].(map[string]any)
	if !ok {
		return input, nil
	}
	channelID := strings.TrimSpace(stringAnyValue(config["channelId"]))
	credentialRef := strings.TrimSpace(stringAnyValue(config["credentialRef"]))
	baseURL := strings.TrimSpace(stringAnyValue(config["baseUrl"]))
	explicitManaged := credentialRef == beeftv.CredentialRef || channelID == beeftv.ChannelID
	if !explicitManaged && !beeftv.IsManagedChannel(channelID, credentialRef, baseURL) && !HasLegacyBeefTVKey(channelID, baseURL, beef, readLocalConfig) {
		return input, nil
	}
	incomingKey := strings.TrimSpace(stringAnyValue(config["apiKey"]))
	cred, err := lookupBeefTVCredentialSnapshot(beef, readLocalConfig)
	if err != nil {
		if !explicitManaged && incomingKey != "" {
			return input, nil
		}
		var structured *kernel.AppError
		if errors.As(err, &structured) && structured.Reason == "local_credential_failed" {
			copied := *structured
			copied.Message = "尚未提交生成。" + structured.Message
			return nil, &copied
		}
		return nil, err
	}
	if cred.APIKey == "" || (!explicitManaged && incomingKey != "" && incomingKey != cred.APIKey) {
		return input, nil
	}
	next := make(map[string]any, len(config)+6)
	for key, value := range config {
		switch key {
		case "apiKey", "credentialRef", "managedAccountId", "managedAccountEmail", "managedTokenId", "managedTeamId":
			continue
		default:
			next[key] = value
		}
	}
	if channelID == beeftv.ChannelID {
		delete(next, "channelId")
	}
	next["apiKey"] = cred.APIKey
	if strings.TrimSpace(stringAnyValue(next["baseUrl"])) == "" || channelID == beeftv.ChannelID || credentialRef == beeftv.CredentialRef {
		next["baseUrl"] = cred.BaseURL
	}
	next["credentialRef"] = beeftv.CredentialRef
	if cred.AccountID != "" {
		next["managedAccountId"] = cred.AccountID
	}
	if cred.AccountEmail != "" {
		next["managedAccountEmail"] = cred.AccountEmail
	}
	if cred.TokenID != "" {
		next["managedTokenId"] = cred.TokenID
	}
	if strings.TrimSpace(cred.ActiveTeamID) != "" {
		next["managedTeamId"] = strings.TrimSpace(cred.ActiveTeamID)
	}
	input["config"] = next
	return input, nil
}

func LookupBeefTVCredential(beef *beeftv.Service, readLocalConfig func() ([]byte, error)) (apiKey, baseURL, accountID, tokenID string, err error) {
	cred, err := lookupBeefTVCredentialSnapshot(beef, readLocalConfig)
	return cred.APIKey, cred.BaseURL, cred.AccountID, cred.TokenID, err
}

func lookupBeefTVCredentialSnapshot(beef *beeftv.Service, readLocalConfig func() ([]byte, error)) (beeftv.Credential, error) {
	if beef != nil {
		if beef.HasManagedCredential() {
			cred, resolveErr := beef.Resolve()
			if resolveErr != nil {
				var structured *kernel.AppError
				if errors.As(resolveErr, &structured) {
					return beeftv.Credential{}, structured
				}
				return beeftv.Credential{}, BadAuthRequest(resolveErr.Error())
			}
			return cred, nil
		}
	}
	if readLocalConfig == nil {
		return beeftv.Credential{}, nil
	}
	body, readErr := readLocalConfig()
	if readErr != nil || len(body) == 0 {
		return beeftv.Credential{}, nil
	}
	var config struct {
		Channels []struct {
			ID      string `json:"id"`
			APIKey  string `json:"apiKey"`
			BaseURL string `json:"baseUrl"`
		} `json:"channels"`
	}
	if json.Unmarshal(body, &config) != nil {
		return beeftv.Credential{}, nil
	}
	for _, channel := range config.Channels {
		if channel.ID == beeftv.ChannelID && strings.TrimSpace(channel.APIKey) != "" {
			base := strings.TrimSpace(channel.BaseURL)
			if base == "" {
				base = beeftv.ProductionOrigin
			}
			return beeftv.Credential{APIKey: channel.APIKey, BaseURL: base}, nil
		}
	}
	return beeftv.Credential{}, nil
}

func HasLegacyBeefTVKey(channelID, baseURL string, beef *beeftv.Service, readLocalConfig func() ([]byte, error)) bool {
	if !beeftv.IsManagedChannel(channelID, "", baseURL) {
		return false
	}
	apiKey, _, _, _, err := LookupBeefTVCredential(beef, readLocalConfig)
	return err == nil && apiKey != ""
}

func ResolveChannelModelsRequest(input *ChannelModelsRequest, beef *beeftv.Service, readLocalConfig func() ([]byte, error)) error {
	if input == nil {
		return nil
	}
	explicitManaged := strings.TrimSpace(input.CredentialRef) == beeftv.CredentialRef || strings.TrimSpace(input.ChannelID) == beeftv.ChannelID
	if !explicitManaged && !beeftv.IsManagedChannel(input.ChannelID, input.CredentialRef, input.BaseURL) {
		return nil
	}
	incomingKey := strings.TrimSpace(input.APIKey)
	apiKey, baseURL, _, _, err := LookupBeefTVCredential(beef, readLocalConfig)
	if err != nil {
		if !explicitManaged && incomingKey != "" {
			return nil
		}
		return err
	}
	if apiKey == "" || (!explicitManaged && incomingKey != "" && incomingKey != apiKey) {
		return nil
	}
	input.APIKey = apiKey
	input.BaseURL = baseURL
	input.CredentialRef = beeftv.CredentialRef
	return nil
}

func ResolveCustomRelayKey(targetURL, incoming string, beef *beeftv.Service, readLocalConfig func() ([]byte, error)) (string, error) {
	apiKey, _, _, err := ResolveCustomRelayCredential(targetURL, incoming, beef, readLocalConfig)
	return apiKey, err
}

func ResolveCustomRelayCredential(targetURL, incoming string, beef *beeftv.Service, readLocalConfig func() ([]byte, error)) (apiKey, activeTeamID string, managed bool, err error) {
	trimmedIncoming := strings.TrimSpace(incoming)
	if trimmedIncoming != "" {
		if beef != nil && beef.HasManagedCredential() && SameCredentialOrigin(targetURL, beef.Origin()) {
			if cred, resolveErr := beef.Resolve(); resolveErr == nil && cred.APIKey != "" &&
				subtle.ConstantTimeCompare([]byte(trimmedIncoming), []byte(cred.APIKey)) == 1 {
				return cred.APIKey, strings.TrimSpace(cred.ActiveTeamID), true, nil
			}
		}
		return incoming, "", false, nil
	}
	if beef != nil && beef.HasManagedCredential() && !SameCredentialOrigin(targetURL, beef.Origin()) {
		return incoming, "", false, nil
	}
	cred, err := lookupBeefTVCredentialSnapshot(beef, readLocalConfig)
	if err != nil {
		return "", "", false, err
	}
	if cred.APIKey == "" || !SameCredentialOrigin(targetURL, cred.BaseURL) {
		return incoming, "", false, nil
	}
	return cred.APIKey, strings.TrimSpace(cred.ActiveTeamID), true, nil
}

func SameCredentialOrigin(targetURL, baseURL string) bool {
	target, targetErr := url.Parse(strings.TrimSpace(targetURL))
	base, baseErr := url.Parse(strings.TrimSpace(baseURL))
	if targetErr != nil || baseErr != nil || target.User != nil || base.User != nil || target.Host == "" || base.Host == "" {
		return false
	}
	if target.Scheme != "https" && target.Scheme != "http" {
		return false
	}
	return strings.EqualFold(target.Scheme, base.Scheme) && strings.EqualFold(target.Host, base.Host)
}

func UpscaleConfig(name string, lookupCred func() (string, string, string, string, error)) (Config, error) {
	key, base, _, _, err := lookupCred()
	if err != nil {
		return Config{}, err
	}
	if key == "" {
		return Config{}, BadAuthRequest("请先连接官方算力账号")
	}
	return Config{BaseURL: base, APIKey: key, CredentialRef: beeftv.CredentialRef, Model: name, InterfaceType: "newapi"}, nil
}

func fetchUpstreamUpscaleModes(ctx context.Context, user string, lookupCred func() (string, string, string, string, error), bindRuntime func(context.Context, CallMeta) context.Context) ([]topaz.Mode, int, int64) {
	// Default safely to 200 MiB whenever upstream capabilities cannot be verified.
	// Higher tool limits (up to 1 GiB) require explicit server advertisement.
	if lookupCred == nil {
		return topaz.Modes(), 300000, BeefTVSeedanceVideoMaxBytes
	}
	cfg, err := UpscaleConfig("", lookupCred)
	if err != nil {
		return topaz.Modes(), 300000, BeefTVSeedanceVideoMaxBytes
	}
	qctx, cancel := context.WithTimeout(ctx, 2500*time.Millisecond)
	defer cancel()
	if bindRuntime != nil {
		qctx = bindRuntime(qctx, CallMeta{UserID: user, RequestKind: "capabilities"})
	}
	qctx = WithRequestKind(qctx, "capabilities")
	upstream, err := managedMediaClient(qctx, cfg).GetUpscaleCapabilities(qctx)
	if err != nil || len(upstream.SupportedModels) == 0 {
		return topaz.Modes(), 300000, BeefTVSeedanceVideoMaxBytes
	}
	items := make([]topaz.UpstreamModel, 0, len(upstream.SupportedModels))
	for _, m := range upstream.SupportedModels {
		items = append(items, topaz.UpstreamModel{ID: m.ID, Label: m.Label, MediaType: m.MediaType, Mode: m.Mode, BillingMode: m.BillingMode, BillingSummary: m.BillingSummary})
	}
	maxDurationMs := 300000
	if upstream.MaxVideoSeconds > 0 && upstream.MaxVideoSeconds*1000 < maxDurationMs {
		maxDurationMs = upstream.MaxVideoSeconds * 1000
	}
	maxVideoBytes := NormalizeToolVideoLimit(upstream.MaxVideoBytes)
	return topaz.ModesFromUpstream(items), maxDurationMs, maxVideoBytes
}

func LiveUpscaleCapabilities(ctx context.Context, lookupCred func() (string, string, string, string, error), bindRuntime func(context.Context, CallMeta) context.Context) map[string]any {
	modes, maxVideoDurationMs, maxVideoBytes := fetchUpstreamUpscaleModes(ctx, CanonicalCallMeta(ctx).UserID, lookupCred, bindRuntime)
	return map[string]any{"modes": modes, "cloudProcessing": true, "maxVideoDurationMs": maxVideoDurationMs, "maxVideoBytes": maxVideoBytes}
}

func UpscaleInput(ctx context.Context, user string, request topaz.Request, ensureMetadata func(context.Context, string, string) (*model.Resource, error), lookupCred func() (string, string, string, string, error), bindRuntime ...func(context.Context, CallMeta) context.Context) (Input, *model.Resource, error) {
	var input Input
	resource, err := ensureMetadata(ctx, user, request.ResourceID)
	if err != nil || resource == nil || resource.Status != model.ResourceStatusReady {
		return input, nil, BadAuthRequest("输入素材不存在或未就绪")
	}
	kind := localasset.NormalizeKind(resource.Kind, resource.MimeType)
	var config Config
	var maxVideoBytes int64
	if isCustomChannelRequest(request.ChannelID) {
		if err := topaz.ValidateCustomRequest(request, kind); err != nil {
			return input, nil, BadAuthRequest(err.Error())
		}
		config, err = resolveCustomMediaToolConfig(ctx, request.ChannelID, request.Model, kind, "upscale")
		if err != nil {
			return input, nil, err
		}
		maxVideoBytes = BeefTVSeedanceVideoMaxBytes
	} else {
		var bind func(context.Context, CallMeta) context.Context
		if len(bindRuntime) > 0 {
			bind = bindRuntime[0]
		}
		var modes []topaz.Mode
		modes, _, maxVideoBytes = fetchUpstreamUpscaleModes(ctx, user, lookupCred, bind)
		resolvedModel, err := topaz.ResolveModelID(request, kind, modes)
		if err != nil {
			return input, nil, BadAuthRequest(err.Error())
		}
		config, err = UpscaleConfig(resolvedModel, lookupCred)
		if err != nil {
			return input, nil, err
		}
	}
	format := request.OutputFormat
	if kind == "video" {
		format = ""
	}
	input = Input{Mode: kind, Config: config, Upscale: &UpscaleOptions{
		Factor: request.Scale, TargetShortEdge: request.TargetShortEdge, OutputFormat: format, MaxVideoBytes: maxVideoBytes,
	}}
	if isCustomChannelRequest(request.ChannelID) {
		input.Metadata = map[string]any{"channelId": strings.TrimSpace(request.ChannelID)}
	}
	media := []Media{{StorageKey: "resource:" + resource.ID, MimeType: resource.MimeType, Width: resource.Width, Height: resource.Height, DurationMs: resource.DurationMs}}
	if kind == "image" {
		input.ReferenceImages = media
	} else {
		input.ReferenceVideos = media
	}
	return input, resource, nil
}

func EstimateMediaUpscale(ctx context.Context, user string, request topaz.Request, ensureMetadata func(context.Context, string, string) (*model.Resource, error), lookupCred func() (string, string, string, string, error), bindRuntime func(context.Context, CallMeta) context.Context) (map[string]any, error) {
	if isCustomChannelRequest(request.ChannelID) {
		return nil, customEstimateRejectedError()
	}
	input, resource, err := UpscaleInput(ctx, user, request, ensureMetadata, lookupCred, bindRuntime)
	if err != nil {
		return nil, err
	}
	if bindRuntime != nil {
		ctx = bindRuntime(ctx, CallMeta{UserID: user, RequestKind: "estimate"})
	}
	estimate, facts, err := EstimateUpscale(ctx, input)
	if err != nil {
		return nil, BadAuthRequest(ClassifyError(err).UserMessage())
	}
	srcWidth, srcHeight, srcDurationMs := resource.Width, resource.Height, resource.DurationMs
	if facts.Width > 0 && facts.Height > 0 {
		srcWidth, srcHeight = facts.Width, facts.Height
	}
	if facts.DurationMs > 0 {
		srcDurationMs = facts.DurationMs
	}
	outputScale := input.Upscale.Factor
	if facts.EffectiveFactor > 0 {
		outputScale = facts.EffectiveFactor
	}
	return map[string]any{
		"mediaType":           input.Mode,
		"source":              map[string]any{"width": srcWidth, "height": srcHeight, "durationMs": srcDurationMs},
		"output":              map[string]any{"width": int(math.Round(float64(srcWidth) * outputScale)), "height": int(math.Round(float64(srcHeight) * outputScale)), "durationMs": srcDurationMs},
		"reservation":         estimate.Reservation,
		"currency":            estimate.Currency,
		"billingMode":         estimate.BillingMode,
		"generationSubmitted": estimate.GenerationSubmitted,
		"cloudProcessing":     true,
	}, nil
}

func BuildMediaUpscaleTaskPayload(ctx context.Context, user string, request topaz.Request, ensureMetadata func(context.Context, string, string) (*model.Resource, error), lookupCred func() (string, string, string, string, error), bindRuntime ...func(context.Context, CallMeta) context.Context) (Input, map[string]any, error) {
	if strings.TrimSpace(request.ClientOperationID) == "" {
		return Input{}, nil, BadAuthRequest("缺少本次确认的操作 ID")
	}
	input, _, err := UpscaleInput(ctx, user, request, ensureMetadata, lookupCred, bindRuntime...)
	if err != nil {
		return Input{}, nil, err
	}
	raw, err := json.Marshal(input)
	if err != nil {
		return Input{}, nil, err
	}
	var payload map[string]any
	if err := json.Unmarshal(raw, &payload); err != nil {
		return Input{}, nil, err
	}
	config := payload["config"].(map[string]any)
	if !isCustomChannelRequest(request.ChannelID) {
		config["credentialRef"] = beeftv.CredentialRef
	}
	metadata := map[string]any{"clientOperationId": request.ClientOperationID, "nodeId": request.NodeID, "source": "canvas", "operation": "media.upscale.topaz"}
	if isCustomChannelRequest(request.ChannelID) {
		metadata["channelId"] = strings.TrimSpace(request.ChannelID)
	}
	payload["metadata"] = metadata
	return input, payload, nil
}
