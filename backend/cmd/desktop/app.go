package main

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"infinite-canvas/backend/internal/bootstrap"
	"infinite-canvas/backend/internal/desktopstorage"
	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/plugins"

	wailsruntime "github.com/wailsapp/wails/v2/pkg/runtime"
)

type DesktopRuntimeConfig struct {
	BaseURL          string `json:"baseURL"`
	LaunchToken      string `json:"launchToken"`
	UIBootstrapToken string `json:"uiBootstrapToken"`
}

type DesktopApp struct {
	mu                      sync.RWMutex
	migrationMu             sync.Mutex
	workspaceLockMu         sync.Mutex
	batchSaveMu             sync.Mutex
	localMountMu            sync.Mutex
	autoDownloadMu          sync.Mutex
	modelImportMu           sync.Mutex
	mediaClipboardMu        sync.Mutex
	mediaClipboardPath      string
	writeMediaClipboard     func(context.Context, string) error
	batchDirToken           string
	batchDirPath            string
	batchDirExpiresAt       time.Time
	localMountDirTokens     map[string]localMountDirGrant
	migrating               bool
	migrationCancel         context.CancelFunc
	migrationProgress       desktopstorage.Progress
	referenceUploadProgress model.TaskReferenceProgress
	closing                 bool
	explicitQuit            bool
	firstHideNotified       bool
	storageRoot             string
	dataDir                 string
	tempDir                 string
	downloadsDir            string
	usePlatformDownloads    bool
	lastDiagnosticPath      string
	uncleanPreviousSession  bool
	lastCrashDiagnosticPath string
	wailsCtx                context.Context
	pendingSkillLink        string
	boot                    desktopBootAttempt
	openRuntime             func(ctx context.Context, dataDir string, onPhase func(phase, detail string)) (*bootstrap.Runtime, error)
	chooseSavePath          func(ctx context.Context, fileName string) (string, error)
	chooseSaveDir           func(ctx context.Context) (string, error)
	chooseLocalMountDir     func(ctx context.Context) (string, error)
	chooseAutoDownloadDir   func(ctx context.Context) (string, error)
	chooseOpenModelPath     func(ctx context.Context) (string, error)
	importLocalModelFn      func(sourcePath string) (bootstrap.ImportedLocalModel, error)
	resolveDownloadsDir     func() string
	revealFile              func(path string) error
	openDirectory           func(path string) error
	copyOwnedMedia          func(resourceID, destPath string) error
	copyEagleMedia          func(baseURL, itemID, destPath string) error
	emitReloadEvent         func(ctx context.Context, payload map[string]any)
	subscribeReloadAck      func(ctx context.Context, onAck func()) func()
	nativeReloadFn             func(ctx context.Context)
	hideWindowFn               func(ctx context.Context, firstTime bool)
	quitWindowFn               func(ctx context.Context)
	closeBehaviorFn            func() string
	gracefulReloadWait         time.Duration
	crashExportBootstrapWait   time.Duration
	crashExportPostSettleDelay time.Duration
}

// Wails reflects every field type reachable from a bound object. Keeping the
// backend Runtime inside DesktopApp caused reflection to retain the legacy
// Service's entire exported compatibility surface. The registry keeps that runtime
// private to the host process while the bound object exposes only its tiny API.
var (
	desktopRuntimeRegistryMu sync.RWMutex
	desktopRuntimeRegistry   = make(map[*DesktopApp]*bootstrap.Runtime)
)

func (a *DesktopApp) runtime() *bootstrap.Runtime {
	desktopRuntimeRegistryMu.RLock()
	defer desktopRuntimeRegistryMu.RUnlock()
	return desktopRuntimeRegistry[a]
}

type desktopAssetHandler struct {
	app *DesktopApp
}

func newDesktopApp(dataDir string) *DesktopApp {
	return &DesktopApp{dataDir: dataDir}
}

func (a *DesktopApp) start(ctx context.Context) error {
	return a.startSingleflight(ctx)
}

func openDesktopRuntime(ctx context.Context, dataDir string) (*bootstrap.Runtime, error) {
	return openDesktopRuntimeWithPhase(ctx, dataDir, nil)
}

func openDesktopRuntimeWithPhase(ctx context.Context, dataDir string, onPhase func(phase, detail string)) (*bootstrap.Runtime, error) {
	listenAddr := strings.TrimSpace(os.Getenv("CANVAS_DESKTOP_BACKEND_ADDR"))
	if listenAddr == "" {
		listenAddr = "127.0.0.1:0"
	}
	openCheckoutWindow, closeCheckoutWindow := desktopCheckoutWindowHooks()
	runtime, err := bootstrap.Open(ctx, bootstrap.Config{
		Profile:             bootstrap.ProfileDesktop,
		DataDir:             dataDir,
		DatabaseDriver:      "sqlite",
		ListenAddr:          listenAddr,
		LaunchToken:         strings.TrimSpace(os.Getenv("CANVAS_DESKTOP_LAUNCH_TOKEN")),
		AutoMigrate:         true,
		ShutdownTimeout:     10 * time.Minute,
		OnBootPhase:         onPhase,
		OpenCheckoutWindow:  openCheckoutWindow,
		CloseCheckoutWindow: closeCheckoutWindow,
	})
	if err != nil {
		return nil, err
	}
	if err := runtime.Start(); err != nil {
		_ = runtime.Close(context.Background())
		return nil, err
	}
	// The DSH bridge is optional: it only lets DeepSeek Harness attach to this
	// workspace. A failure (for example a stale or foreign control socket) must
	// not stop the desktop from opening; the explicit --harness-runtime path
	// still fails because it checks that the bridge exists.
	if err := startDesktopHarness(runtime, dataDir); err != nil {
		log.Printf("DSH 桥接未启动，不影响桌面使用：%v", err)
	}
	return runtime, nil
}

func (a *DesktopApp) stop(ctx context.Context) error {
	a.closeWorkspaceWindows()
	a.mu.Lock()
	runtime := a.runtime()
	a.batchDirToken = ""
	a.batchDirPath = ""
	a.batchDirExpiresAt = time.Time{}
	a.localMountDirTokens = nil
	a.boot = desktopBootAttempt{
		state: DesktopStartupState{State: "idle", DataDir: a.dataDir},
	}
	if runtime == nil {
		a.clearUpdater()
		a.mu.Unlock()
		return nil
	}
	desktopRuntimeRegistryMu.Lock()
	delete(desktopRuntimeRegistry, a)
	desktopRuntimeRegistryMu.Unlock()
	a.clearUpdater()
	a.mu.Unlock()
	err := closeDesktopRuntime(ctx, runtime)
	a.clearCrashSentinel()
	return err
}

// RuntimeConfig preserves the v2.2.x Wails binding for existing desktop plugins
// that read local runtime credentials before migrating to host.channels.
func (a *DesktopApp) RuntimeConfig() DesktopRuntimeConfig {
	state := a.startupStateSnapshot(false)
	return DesktopRuntimeConfig{
		BaseURL:          state.BaseURL,
		LaunchToken:      state.LaunchToken,
		UIBootstrapToken: state.UIBootstrapToken,
	}
}

func (a *DesktopApp) OpenBeefTVDocs() error {
	ctx, err := a.dialogContext()
	if err != nil {
		return err
	}
	wailsruntime.BrowserOpenURL(ctx, "https://docs.beeftv.cn/")
	return nil
}

func (a *DesktopApp) OpenBeefTVGitHub() error {
	ctx, err := a.dialogContext()
	if err != nil {
		return err
	}
	wailsruntime.BrowserOpenURL(ctx, "https://github.com/glanderness/BeefTV")
	return nil
}

func (a *DesktopApp) OpenBeefTVWebsite() error {
	ctx, err := a.dialogContext()
	if err != nil {
		return err
	}
	wailsruntime.BrowserOpenURL(ctx, "https://beeftv.cn/")
	return nil
}

func (a *DesktopApp) OpenBeefTVX() error {
	ctx, err := a.dialogContext()
	if err != nil {
		return err
	}
	wailsruntime.BrowserOpenURL(ctx, "https://x.com/beefnoode")
	return nil
}

func (a *DesktopApp) OpenPartnerKeysURL(partnerID string) error {
	ctx, err := a.dialogContext()
	if err != nil {
		return err
	}
	lookupCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	targetURL, err := plugins.ResolvePartnerKeysURL(lookupCtx, a.dataDir, partnerID)
	if err != nil {
		return err
	}
	wailsruntime.BrowserOpenURL(ctx, targetURL)
	return nil
}

const mediaSaveProgressEventName = "desktop:media-save-progress"

func (a *DesktopApp) SaveOwnedMedia(fileName string, resourceID string) (bool, error) {
	return a.saveToChosenPath(fileName, func(path string) error {
		return a.copyMediaWithProgress(resourceID, path)
	})
}

func (a *DesktopApp) SaveEagleMedia(fileName string, baseURL string, itemID string) (bool, error) {
	return a.saveToChosenPath(fileName, func(path string) error {
		return a.copyEagle(baseURL, itemID, path)
	})
}

func (a *DesktopApp) SaveOwnedArtifact(fileName string, data []byte) (bool, error) {
	return a.saveToChosenPath(fileName, func(path string) error {
		return bootstrap.WriteOwnedArtifact(path, data)
	})
}

func (a *DesktopApp) SaveOwnedArchive(fileName string, entries []bootstrap.OwnedArchiveEntry) (bool, error) {
	return a.saveToChosenPath(fileName, func(path string) error {
		runtime := a.runtime()
		if runtime == nil {
			return errors.New("本地后端尚未就绪")
		}
		ctx, err := a.dialogContext()
		if err != nil {
			return err
		}
		return runtime.WriteOwnedArchiveTo(ctx, entries, path)
	})
}

func (a *DesktopApp) saveToChosenPath(fileName string, write func(path string) error) (bool, error) {
	ctx, err := a.dialogContext()
	if err != nil {
		return false, err
	}
	path, err := a.promptSavePath(ctx, bootstrap.SanitizeSaveFileName(fileName))
	if err != nil {
		return false, err
	}
	if strings.TrimSpace(path) == "" {
		return false, nil
	}
	if err := ctx.Err(); err != nil {
		return false, errors.New("应用已关闭，无法保存文件")
	}
	if err := write(path); err != nil {
		return false, err
	}
	return true, nil
}

func (a *DesktopApp) dialogContext() (context.Context, error) {
	a.mu.RLock()
	defer a.mu.RUnlock()
	if a.wailsCtx == nil {
		return nil, errors.New("应用尚未就绪，无法保存文件")
	}
	if err := a.wailsCtx.Err(); err != nil {
		return nil, errors.New("应用已关闭，无法保存文件")
	}
	return a.wailsCtx, nil
}

func (a *DesktopApp) promptSavePath(ctx context.Context, fileName string) (string, error) {
	a.mu.RLock()
	choose := a.chooseSavePath
	a.mu.RUnlock()
	if choose != nil {
		return choose(ctx, fileName)
	}
	return wailsruntime.SaveFileDialog(ctx, mediaSaveDialogOptions(fileName, runtime.GOOS))
}

func mediaSaveDialogOptions(fileName, platform string) wailsruntime.SaveDialogOptions {
	options := wailsruntime.SaveDialogOptions{
		DefaultFilename: fileName,
		Title:           "保存文件",
	}
	// Native save panels use this filter to preserve the format when a user
	// renames a file. Let the panel resolve the extension before overwrite checks.
	if ext := filepath.Ext(fileName); (platform == "windows" || platform == "darwin") && len(ext) > 1 {
		options.Filters = []wailsruntime.FileFilter{{
			DisplayName: strings.ToUpper(ext[1:]) + " 文件 (*" + ext + ")",
			Pattern:     "*" + ext,
		}}
	}
	return options
}

func (a *DesktopApp) copyMediaWithProgress(resourceID, destPath string) error {
	return a.copyMediaInternal(resourceID, destPath, true)
}

func (a *DesktopApp) copyMedia(resourceID, destPath string) error {
	return a.copyMediaInternal(resourceID, destPath, false)
}

func (a *DesktopApp) copyMediaInternal(resourceID, destPath string, emitProgress bool) error {
	a.mu.RLock()
	copyFn := a.copyOwnedMedia
	ctx := a.wailsCtx
	a.mu.RUnlock()
	if copyFn != nil {
		return copyFn(resourceID, destPath)
	}
	runtime := a.runtime()
	if runtime == nil {
		return errors.New("本地后端尚未就绪")
	}
	if !emitProgress {
		return runtime.CopyOwnedResourceTo(resourceID, destPath)
	}
	var onProgress func(loaded, total int64)
	if ctx != nil && ctx.Value("events") != nil {
		onProgress = func(loaded, total int64) {
			wailsruntime.EventsEmit(ctx, mediaSaveProgressEventName, map[string]any{
				"resourceId":  resourceID,
				"loadedBytes": loaded,
				"totalBytes":  total,
			})
		}
	}
	return runtime.CopyOwnedResourceToWithProgress(resourceID, destPath, onProgress)
}

func (a *DesktopApp) copyMediaExclusive(resourceID, destPath string) error {
	a.mu.RLock()
	copyFn := a.copyOwnedMedia
	a.mu.RUnlock()
	if copyFn != nil {
		file, err := os.OpenFile(destPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if err != nil {
			if errors.Is(err, os.ErrExist) {
				return os.ErrExist
			}
			return errors.New("无法写入所选位置")
		}
		_ = file.Close()
		if err := copyFn(resourceID, destPath); err != nil {
			_ = os.Remove(destPath)
			return err
		}
		return nil
	}
	runtime := a.runtime()
	if runtime == nil {
		return errors.New("本地后端尚未就绪")
	}
	return runtime.CopyOwnedResourceExclusive(resourceID, destPath)
}

func (a *DesktopApp) copyEagle(baseURL, itemID, destPath string) error {
	a.mu.RLock()
	copyFn := a.copyEagleMedia
	a.mu.RUnlock()
	if copyFn != nil {
		return copyFn(baseURL, itemID, destPath)
	}
	runtime := a.runtime()
	if runtime == nil {
		return errors.New("本地后端尚未就绪")
	}
	return runtime.CopyEagleItemTo(baseURL, itemID, destPath)
}

func (a *DesktopApp) startup(ctx context.Context) {
	a.mu.Lock()
	a.wailsCtx = ctx
	a.mu.Unlock()
	installPlatformCloseIntegration(a)
	if err := prepareDesktopApp(a); err != nil {
		log.Printf("启动本地后端失败: %v", err)
		if ctx != nil && ctx.Value("logger") != nil {
			wailsruntime.LogErrorf(ctx, "启动本地后端失败: %v", err)
		}
	}
}

func (a *DesktopApp) revealWindow() {
	revealPlatformMainWindow()
	ctx, err := a.dialogContext()
	if err != nil || ctx.Value("frontend") == nil {
		return
	}
	if wailsruntime.WindowIsMinimised(ctx) {
		wailsruntime.WindowUnminimise(ctx)
	}
	wailsruntime.WindowShow(ctx)
}

func (a *DesktopApp) setMainWindowTitle(title string) {
	ctx, err := a.dialogContext()
	if err != nil || ctx.Value("frontend") == nil {
		return
	}
	wailsruntime.WindowSetTitle(ctx, title)
}

func (a *DesktopApp) setMainWindowTheme(theme string) {
	isDark := !strings.EqualFold(strings.TrimSpace(theme), "light")
	setPlatformMainWindowTheme(isDark)
	ctx, err := a.dialogContext()
	if err != nil || ctx.Value("frontend") == nil {
		return
	}
	if isDark {
		wailsruntime.WindowSetDarkTheme(ctx)
		wailsruntime.WindowSetBackgroundColour(ctx, 10, 10, 10, 255)
		return
	}
	wailsruntime.WindowSetLightTheme(ctx)
	wailsruntime.WindowSetBackgroundColour(ctx, 255, 255, 255, 255)
}

func (a *DesktopApp) shutdown(_ context.Context) {
	teardownPlatformCloseIntegration(a)
	closeDesktopCheckoutWindow()
	a.closeWorkspaceWindows()
	a.mu.Lock()
	a.wailsCtx = nil
	a.closing = true
	if a.migrationCancel != nil {
		a.migrationCancel()
	}
	a.mu.Unlock()
	a.migrationMu.Lock()
	defer a.migrationMu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := a.stop(ctx); err != nil {
		log.Printf("关闭本地后端失败: %v", err)
	}
}

// ServeHTTP is only attached to Wails' in-process AssetServer. It gives the
// WebView a binding-independent bootstrap path without exposing the token on
// the loopback HTTP listener. Keeping it separate from DesktopApp prevents
// Wails from trying to expose net/http internals as frontend bindings.
func (h desktopAssetHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// Canvas snapshots created before the desktop API prefix was introduced may
	// still point media elements at `/resources/...`. Keep those snapshots
	// playable by routing the legacy path through the authenticated local API.
	if strings.HasPrefix(r.URL.Path, "/resources/") {
		request := r.Clone(r.Context())
		request.URL.Path = "/api" + r.URL.Path
		r = request
	}
	if r.URL.Path == "/api" || strings.HasPrefix(r.URL.Path, "/api/") {
		if !isTrustedDesktopAssetAPIRequest(r) {
			writeUntrustedDesktopOrigin(w)
			return
		}
		state := h.app.startupStateSnapshot(false)
		if state.State == "idle" {
			state = h.app.ensureBootStarted()
		}
		if state.State == "ready" {
			if rt := h.app.runtime(); rt != nil {
				request := r.Clone(r.Context())
				request.RemoteAddr = "127.0.0.1:0"
				if host := strings.TrimPrefix(strings.TrimSuffix(rt.BaseURL(), "/api"), "http://"); host != "" {
					request.Host = host
				} else {
					request.Host = "127.0.0.1"
				}
				request.Header.Set("X-Desktop-Token", rt.LaunchToken())
				if uiToken := rt.UIBootstrapToken(); uiToken != "" && request.Header.Get("X-Beeftv-UI-Bootstrap") == "" && shouldInjectUIBootstrapToken(r) {
					request.Header.Set("X-Beeftv-UI-Bootstrap", uiToken)
				}
				rt.Handler().ServeHTTP(w, request)
				return
			}
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusServiceUnavailable)
		if state.State == "starting" {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code":    http.StatusServiceUnavailable,
				"data":    nil,
				"msg":     "本地工作区正在启动",
				"reason":  "workspace_starting",
				"details": map[string]any{"phase": state.Phase, "detail": state.Detail},
			})
			return
		}
		msg := state.Error
		if msg == "" {
			msg = "本地工作区启动失败"
		}
		reason := state.Reason
		if reason == "" {
			reason = "workspace_start_failed"
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"code":    http.StatusServiceUnavailable,
			"data":    nil,
			"msg":     msg,
			"reason":  reason,
			"details": map[string]any{"phase": state.Phase},
		})
		return
	}
	if r.URL.Path != "/__desktop/runtime-config" || (r.Method != http.MethodGet && r.Method != http.MethodPost) {
		http.NotFound(w, r)
		return
	}
	if !isTrustedDesktopAssetAPIRequest(r) {
		writeUntrustedDesktopOrigin(w)
		return
	}
	var state DesktopStartupState
	if r.Method == http.MethodPost {
		state = h.app.RetryStartup()
	} else {
		state = h.app.StartupState()
		if state.State == "idle" {
			state = h.app.ensureBootStarted()
		}
	}
	if strings.TrimSpace(r.Header.Get("Sec-Fetch-Site")) != "" && !shouldInjectUIBootstrapToken(r) {
		state.UIBootstrapToken = ""
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(state)
}

func writeUntrustedDesktopOrigin(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusForbidden)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"code":   http.StatusForbidden,
		"data":   nil,
		"msg":    "不受信任的页面来源无法访问本地接口：请使用 BeefTV 桌面客户端打开；浏览器本地/局域网调试请将该来源加入环境变量 BEEFTV_ALLOWED_ORIGINS",
		"reason": "untrusted_origin",
	})
}

func isTrustedDesktopAssetAPIRequest(r *http.Request) bool {
	secFetch := strings.ToLower(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site")))
	if secFetch != "" && secFetch != "same-origin" {
		return false
	}
	origin := strings.TrimSpace(r.Header.Get("Origin"))
	if origin != "" && !bootstrap.IsAllowedDesktopOrigin(origin) {
		return false
	}
	return true
}

func shouldInjectUIBootstrapToken(r *http.Request) bool {
	origin := strings.TrimSpace(r.Header.Get("Origin"))
	if origin != "" && bootstrap.IsAllowedDesktopOrigin(origin) {
		return true
	}
	return strings.EqualFold(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site")), "same-origin")
}
