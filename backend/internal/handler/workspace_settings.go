package handler

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	"infinite-canvas/backend/internal/assistantruntime"
	"infinite-canvas/backend/internal/canvas"
	"infinite-canvas/backend/internal/desktopnet"
	"infinite-canvas/backend/internal/kernel"
	"infinite-canvas/backend/internal/operations"
	"infinite-canvas/backend/internal/websearch"
	"infinite-canvas/backend/internal/workspace"
	"infinite-canvas/backend/internal/workspacesettings"
)

type workspaceSettingsRouteService interface {
	beefTVConnections
	ownerCredentialDirs
	ReadLocalModelConfig() ([]byte, error)
	SaveLocalModelConfig([]byte) error
}

type workspaceSettingsController struct {
	svc           workspaceSettingsRouteService
	providerCfg   ProviderConfig
	canvasDomain  *canvas.Service
	settings      *workspacesettings.Service
	webSearch     *websearch.Service
	assistantHost *assistantruntime.Host
	backendOwned  bool
}

func newWorkspaceSettingsController(
	svc workspaceSettingsRouteService,
	providerCfg ProviderConfig,
	canvasDomain *canvas.Service,
	settings *workspacesettings.Service,
	webSearch *websearch.Service,
	assistantHost *assistantruntime.Host,
	backendOwned bool,
) *workspaceSettingsController {
	if providerCfg == nil {
		providerCfg = svc
	}
	return &workspaceSettingsController{
		svc:           svc,
		providerCfg:   providerCfg,
		canvasDomain:  canvasDomain,
		settings:      settings,
		webSearch:     webSearch,
		assistantHost: assistantHost,
		backendOwned:  backendOwned,
	}
}

func (c *workspaceSettingsController) dataDir() string {
	if c.settings != nil && strings.TrimSpace(c.settings.DataDir()) != "" {
		return strings.TrimSpace(c.settings.DataDir())
	}
	if c.svc != nil {
		return strings.TrimSpace(c.svc.DataDir())
	}
	return ""
}

func (c *workspaceSettingsController) readDefaultModels() workspacesettings.DefaultModelsView {
	if c.providerCfg == nil {
		return workspacesettings.DefaultModelsView{}
	}
	var cfg map[string]any
	if versioned, ok := c.providerCfg.(VersionedProviderConfig); ok {
		effective, _, err := versioned.LoadEffectiveModelConfig()
		if err == nil && effective.Config != nil {
			cfg = effective.Config
		}
	}
	if cfg == nil {
		if raw, err := c.providerCfg.ReadLocalModelConfig(); err == nil && len(raw) > 0 {
			_ = json.Unmarshal(raw, &cfg)
		}
	}
	if cfg == nil {
		return workspacesettings.DefaultModelsView{}
	}
	str := func(k string) string {
		v, _ := cfg[k].(string)
		return strings.TrimSpace(v)
	}
	return workspacesettings.DefaultModelsView{
		Available:        true,
		TextModel:        str("textModel"),
		ImageModel:       str("imageModel"),
		VideoModel:       str("videoModel"),
		AudioModel:       str("audioModel"),
		AssistantModel:   str("assistantModel"),
		MediaReviewModel: str("mediaReviewModel"),
	}
}

type preparedDefaultModelsUpdate struct {
	encoded   []byte
	revision  int64
	versioned VersionedProviderConfig
	hasVer    bool
}

func (c *workspaceSettingsController) prepareDefaultModelsUpdate(patch *workspacesettings.DefaultModelsPatch) (*preparedDefaultModelsUpdate, error) {
	if patch == nil {
		return nil, nil
	}
	if c.providerCfg == nil {
		return nil, errors.New("模型配置服务未就绪")
	}
	var (
		cfg       map[string]any
		revision  int64
		versioned VersionedProviderConfig
		hasVer    bool
	)
	if v, ok := c.providerCfg.(VersionedProviderConfig); ok {
		versioned = v
		hasVer = true
		effective, _, err := v.LoadEffectiveModelConfig()
		if err != nil {
			return nil, err
		}
		cfg = map[string]any{}
		for k, val := range effective.Config {
			cfg[k] = val
		}
		revision = effective.Revision
	} else {
		raw, err := c.providerCfg.ReadLocalModelConfig()
		if err != nil {
			return nil, err
		}
		cfg = map[string]any{}
		if len(raw) > 0 {
			if err := json.Unmarshal(raw, &cfg); err != nil {
				return nil, workspace.ErrMalformedProviderConfig
			}
		}
	}
	availableModels := collectConfiguredModelKeys(cfg)
	applyField := func(key string, val *string) error {
		if val == nil {
			return nil
		}
		trimmed := strings.TrimSpace(*val)
		if trimmed != "" && len(availableModels) > 0 && !availableModels[trimmed] {
			return fmt.Errorf("%w: 未在已启用模型渠道中找到模型：%s", workspacesettings.ErrValidation, trimmed)
		}
		cfg[key] = trimmed
		return nil
	}
	if err := applyField("textModel", patch.TextModel); err != nil {
		return nil, err
	}
	if err := applyField("imageModel", patch.ImageModel); err != nil {
		return nil, err
	}
	if err := applyField("videoModel", patch.VideoModel); err != nil {
		return nil, err
	}
	if err := applyField("audioModel", patch.AudioModel); err != nil {
		return nil, err
	}
	if err := applyField("assistantModel", patch.AssistantModel); err != nil {
		return nil, err
	}
	if err := applyField("mediaReviewModel", patch.MediaReviewModel); err != nil {
		return nil, err
	}
	encoded, err := json.Marshal(cfg)
	if err != nil {
		return nil, errors.New("无法编码默认模型配置")
	}
	return &preparedDefaultModelsUpdate{
		encoded:   encoded,
		revision:  revision,
		versioned: versioned,
		hasVer:    hasVer,
	}, nil
}

func (c *workspaceSettingsController) commitDefaultModelsUpdate(prepared *preparedDefaultModelsUpdate) error {
	if prepared == nil {
		return nil
	}
	if prepared.hasVer {
		_, err := prepared.versioned.SaveLocalModelConfigRevision(prepared.encoded, prepared.revision)
		return err
	}
	return c.providerCfg.SaveLocalModelConfig(prepared.encoded)
}

func collectConfiguredModelKeys(cfg map[string]any) map[string]bool {
	out := map[string]bool{}
	rawChannels, _ := cfg["channels"].([]any)
	for _, item := range rawChannels {
		ch, _ := item.(map[string]any)
		if ch == nil {
			continue
		}
		if enabled, ok := ch["enabled"].(bool); ok && !enabled {
			continue
		}
		channelID, _ := ch["id"].(string)
		channelID = strings.TrimSpace(channelID)
		for _, name := range workspace.ChannelModelIDs(ch["models"]) {
			out[name] = true
			if channelID != "" && !strings.Contains(name, "::") {
				out[channelID+"::"+name] = true
			}
		}
	}
	return out
}

func (c *workspaceSettingsController) buildFullSnapshot(restarted, restartPending bool) (workspacesettings.FullSnapshot, error) {
	if c.settings == nil {
		return workspacesettings.FullSnapshot{}, errors.New("工作区偏好服务未初始化")
	}
	base, err := c.settings.Get()
	if err != nil {
		return workspacesettings.FullSnapshot{}, err
	}
	proxyStatus := desktopnet.ConfigurationStatus()
	if !restartPending {
		restartPending = pendingAssistantProxyRestart(c.assistantHost)
	}
	limitMB := canvas.EffectiveCanvasDocumentLimitMB()
	if c.canvasDomain != nil {
		limitMB = c.canvasDomain.CanvasDocumentLimitMB()
	}
	var wsSummary *workspacesettings.WebSearchSummary
	if c.webSearch != nil {
		if pub, wsErr := c.webSearch.PublicConfig(); wsErr == nil {
			wsSummary = &workspacesettings.WebSearchSummary{
				Mode:       string(pub.Mode),
				Provider:   string(pub.Provider),
				Configured: pub.HasAPIKey,
			}
		}
	}
	return workspacesettings.FullSnapshot{
		Revision:    base.Revision,
		Preferences: base.Preferences,
		AutoDownload: workspacesettings.AutoDownloadView{
			Enabled:          base.Preferences.AutoDownloadEnabled,
			Directory:        base.AutoDownload.Directory,
			DefaultDirectory: base.AutoDownload.DefaultDirectory,
			CustomDirectory:  base.AutoDownload.CustomDirectory,
			Available:        base.AutoDownload.Available,
			BackendManaged:   c.backendOwned,
		},
		NetworkProxy: workspacesettings.NetworkProxyView{
			Mode:                    string(proxyStatus.Preference),
			EffectiveMode:           proxyStatus.Mode,
			AutoConfigOnly:          proxyStatus.AutoConfigOnly,
			AssistantRestarted:      restarted,
			AssistantRestartPending: restartPending,
		},
		CanvasDocumentLimitMB: limitMB,
		DefaultModels:         c.readDefaultModels(),
		WebSearch:             wsSummary,
	}, nil
}

func (c *workspaceSettingsController) GetWorkspaceSettings(_ context.Context) (workspacesettings.FullSnapshot, error) {
	return c.buildFullSnapshot(false, false)
}

func (c *workspaceSettingsController) UpdateWorkspaceSettings(ctx context.Context, actorID string, update workspacesettings.FullUpdate) (workspacesettings.FullSnapshot, error) {
	return c.updateWorkspaceSettingsWithHostTarget(ctx, actorID, update, "", "")
}

func (c *workspaceSettingsController) updateWorkspaceSettingsWithHostTarget(
	ctx context.Context,
	actorID string,
	update workspacesettings.FullUpdate,
	opsURL string,
	launchToken string,
) (workspacesettings.FullSnapshot, error) {
	if c.settings == nil {
		return workspacesettings.FullSnapshot{}, errors.New("工作区偏好服务未初始化")
	}
	// Preflight ALL requested fields before mutating any persisted store so an
	// invalid model, limit, proxy mode, or preference never partially applies.
	var normalizedProxy desktopnet.Mode
	if update.NetworkProxyMode != nil {
		mode, ok := desktopnet.NormalizeMode(*update.NetworkProxyMode)
		if !ok {
			return workspacesettings.FullSnapshot{}, fmt.Errorf("%w: 网络代理模式只支持跟随系统（system）或直连（direct）", workspacesettings.ErrValidation)
		}
		normalizedProxy = mode
	}
	if update.CanvasDocumentLimitMB != nil {
		limit := *update.CanvasDocumentLimitMB
		if limit < 0 || limit > canvas.MaxCanvasDocumentLimitMB {
			return workspacesettings.FullSnapshot{}, fmt.Errorf("%w: 单画布容量上限必须是 0-512 MB 的整数（0 表示不限制）", workspacesettings.ErrValidation)
		}
	}
	if update.HasPreferencePatch() {
		if err := c.settings.ValidatePatch(update.PreferencePatch()); err != nil {
			return workspacesettings.FullSnapshot{}, err
		}
	}
	preparedModels, err := c.prepareDefaultModelsUpdate(update.DefaultModels)
	if err != nil {
		return workspacesettings.FullSnapshot{}, err
	}

	changedNonPref := false
	if preparedModels != nil {
		if err := c.commitDefaultModelsUpdate(preparedModels); err != nil {
			return workspacesettings.FullSnapshot{}, err
		}
		changedNonPref = true
	}
	if update.CanvasDocumentLimitMB != nil && c.canvasDomain != nil {
		if _, err := c.canvasDomain.UpdateCanvasDocumentLimitMBBy(actorID, *update.CanvasDocumentLimitMB); err != nil {
			return workspacesettings.FullSnapshot{}, err
		}
		changedNonPref = true
	}
	restarted := false
	restartPending := false
	if update.NetworkProxyMode != nil {
		r, p, proxyErr := applyNetworkProxyMode(ctx, c.dataDir(), normalizedProxy, c.assistantHost, opsURL, launchToken)
		if proxyErr != nil {
			return workspacesettings.FullSnapshot{}, proxyErr
		}
		restarted = r
		restartPending = p
		changedNonPref = true
	}
	if update.HasPreferencePatch() {
		if _, err := c.settings.Update(update.PreferencePatch()); err != nil {
			return workspacesettings.FullSnapshot{}, err
		}
		changedNonPref = false
	}
	if changedNonPref {
		c.settings.NotifyExternalChange()
	}
	return c.buildFullSnapshot(restarted, restartPending)
}

// RegisterWorkspaceSettingsRoutes exposes unified local workspace settings
// read/patch endpoints and a real-time SSE stream so Agent and UI edits stay in sync.
func RegisterWorkspaceSettingsRoutes(
	r *gin.RouterGroup,
	svc workspaceSettingsRouteService,
	providerCfg ProviderConfig,
	canvasDomain *canvas.Service,
	settings *workspacesettings.Service,
	webSearch *websearch.Service,
	assistantHost *assistantruntime.Host,
	backendOwned bool,
) operations.WorkspaceSettingsHost {
	ctrl := newWorkspaceSettingsController(svc, providerCfg, canvasDomain, settings, webSearch, assistantHost, backendOwned)

	guardLocal := func(c *gin.Context, action string) bool {
		if _, external := externalBusiness(c); external || strings.TrimSpace(c.GetHeader("X-Beeftv-Client")) != "" {
			fail(c, http.StatusForbidden, kernel.BadAuthRequest("外部客户端不允许"+action+"工作区设置"))
			return false
		}
		if !isLoopbackRequest(c.Request) {
			fail(c, http.StatusForbidden, kernel.BadAuthRequest("工作区设置仅允许本机工作区"+action))
			return false
		}
		if _, err := workspaceForLocalRequest(c, svc); err != nil {
			fail(c, http.StatusUnauthorized, err)
			return false
		}
		return true
	}

	r.GET("/workspace/settings", func(c *gin.Context) {
		if !guardLocal(c, "访问") {
			return
		}
		snap, err := ctrl.GetWorkspaceSettings(c.Request.Context())
		if err != nil {
			failService(c, err)
			return
		}
		c.Header("Cache-Control", "private, no-store")
		ok(c, snap)
	})

	r.PATCH("/workspace/settings", func(c *gin.Context) {
		if !guardLocal(c, "修改") {
			return
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 64<<10)
		var req workspacesettings.FullUpdate
		if err := c.ShouldBindJSON(&req); err != nil {
			fail(c, http.StatusBadRequest, kernel.BadAuthRequest("工作区设置格式无效"))
			return
		}
		actorID := "owner"
		if scope, err := CurrentWorkspace(c); err == nil && strings.TrimSpace(scope.ID) != "" {
			actorID = scope.ID
		}
		snap, err := ctrl.updateWorkspaceSettingsWithHostTarget(
			c.Request.Context(),
			actorID,
			req,
			assistantHostOpsURL(c),
			assistantLaunchToken(c),
		)
		if err != nil {
			if errors.Is(err, workspacesettings.ErrValidation) {
				fail(c, http.StatusBadRequest, kernel.BadAuthRequest(strings.TrimPrefix(err.Error(), workspacesettings.ErrValidation.Error()+": ")))
				return
			}
			failService(c, err)
			return
		}
		c.Header("Cache-Control", "private, no-store")
		ok(c, snap)
	})

	r.GET("/workspace/settings/events", func(c *gin.Context) {
		if !guardLocal(c, "订阅") {
			return
		}
		if settings == nil {
			fail(c, http.StatusServiceUnavailable, kernel.BadAuthRequest("工作区偏好服务未初始化"))
			return
		}
		c.Header("Content-Type", "text/event-stream")
		c.Header("Cache-Control", "no-cache")
		c.Header("Connection", "keep-alive")
		c.Header("X-Accel-Buffering", "no")
		flusher, okFlusher := c.Writer.(http.Flusher)
		if !okFlusher {
			return
		}
		events, unsub := settings.Subscribe()
		defer unsub()

		if initial, err := ctrl.GetWorkspaceSettings(c.Request.Context()); err == nil {
			if encoded, encErr := json.Marshal(initial); encErr == nil {
				_, _ = fmt.Fprintf(c.Writer, "event: ready\ndata: %s\n\n", encoded)
				flusher.Flush()
			}
		}
		heartbeat := time.NewTicker(15 * time.Second)
		defer heartbeat.Stop()
		for {
			select {
			case <-c.Request.Context().Done():
				return
			case ev, open := <-events:
				if !open {
					return
				}
				switch ev.Kind {
				case "settings.updated":
					if snap, err := ctrl.GetWorkspaceSettings(c.Request.Context()); err == nil {
						if encoded, encErr := json.Marshal(snap); encErr == nil {
							_, _ = fmt.Fprintf(c.Writer, "event: settings.updated\ndata: %s\n\n", encoded)
							flusher.Flush()
						}
					}
				case "auto_download.error":
					if encoded, encErr := json.Marshal(map[string]string{"message": ev.AutoDownloadError}); encErr == nil {
						_, _ = fmt.Fprintf(c.Writer, "event: auto_download.error\ndata: %s\n\n", encoded)
						flusher.Flush()
					}
				case "beeftv.connection_changed":
					_, _ = fmt.Fprint(c.Writer, "event: beeftv.connection_changed\ndata: {}\n\n")
					flusher.Flush()
				}
			case <-heartbeat.C:
				_, _ = fmt.Fprint(c.Writer, ": keepalive\n\n")
				flusher.Flush()
			}
		}
	})

	return ctrl
}
