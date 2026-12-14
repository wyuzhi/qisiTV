package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"sort"
	"strings"
	"testing"
	"time"

	"qisitv/backend/internal/bootstrap"

	"github.com/wailsapp/wails/v2/pkg/options/mac"
	"github.com/wailsapp/wails/v2/pkg/options/windows"
)

// The local backend must expose a usable loopback URL and ephemeral launch
// token before the frontend can make its first authenticated API request.
func TestDesktopAppStartsRuntimeOnLoopback(t *testing.T) {
	app := newDesktopApp(t.TempDir())
	if idle := app.RuntimeConfig(); idle != (DesktopRuntimeConfig{}) {
		t.Fatalf("RuntimeConfig before start = %#v, want empty", idle)
	}
	if err := app.start(context.Background()); err != nil {
		t.Fatal(err)
	}
	config := app.StartupState()
	if !regexp.MustCompile(`^http://127\.0\.0\.1:\d+/api$`).MatchString(config.BaseURL) {
		t.Fatalf("baseURL = %q, want loopback API", config.BaseURL)
	}
	if config.LaunchToken == "" {
		t.Fatal("launch token must be available before the frontend loads")
	}
	legacy := app.RuntimeConfig()
	if legacy.BaseURL != config.BaseURL || legacy.LaunchToken != config.LaunchToken || legacy.UIBootstrapToken != config.UIBootstrapToken {
		t.Fatalf("RuntimeConfig = %#v, want match with StartupState %#v", legacy, config)
	}
	if err := app.stop(context.Background()); err != nil {
		t.Fatal(err)
	}
	if stopped := app.RuntimeConfig(); stopped != (DesktopRuntimeConfig{}) {
		t.Fatalf("RuntimeConfig after stop = %#v, want empty", stopped)
	}
}

func TestDesktopRuntimeConfigEndpointIsAvailableInsideAssetServer(t *testing.T) {
	app := newDesktopApp(t.TempDir())
	if err := app.start(context.Background()); err != nil {
		t.Fatal(err)
	}
	defer app.stop(context.Background())
	response := httptest.NewRecorder()
	desktopAssetHandler{app: app}.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/__desktop/runtime-config", nil))
	if response.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d", response.Code, http.StatusOK)
	}
	var config DesktopRuntimeConfig
	if err := json.Unmarshal(response.Body.Bytes(), &config); err != nil {
		t.Fatal(err)
	}
	if config.BaseURL == "" || config.LaunchToken == "" {
		t.Fatalf("runtime config endpoint returned %#v", config)
	}
}

func TestDesktopAssetServerFallsBackToInProcessAPI(t *testing.T) {
	app := newDesktopApp(t.TempDir())
	if err := app.start(context.Background()); err != nil {
		t.Fatal(err)
	}
	defer app.stop(context.Background())

	response := httptest.NewRecorder()
	desktopAssetHandler{app: app}.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/api/health", nil))
	if response.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d; body=%s", response.Code, http.StatusOK, response.Body.String())
	}
	var envelope struct {
		Code int `json:"code"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &envelope); err != nil {
		t.Fatal(err)
	}
	if envelope.Code != 0 {
		t.Fatalf("code = %d, want 0", envelope.Code)
	}
}

func TestDesktopAssetServerRoutesLegacyResourcePath(t *testing.T) {
	app := newDesktopApp(t.TempDir())
	if err := app.start(context.Background()); err != nil {
		t.Fatal(err)
	}
	defer app.stop(context.Background())

	response := httptest.NewRecorder()
	desktopAssetHandler{app: app}.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/resources/missing-resource/file", nil))
	if response.Code == http.StatusNotFound && response.Body.String() == "404 page not found\n" {
		t.Fatal("legacy resource path was handled by the Wails asset server instead of the local API")
	}
}

func TestDesktopAssetServerStartsRuntimeWhenStartupHookHasNotRun(t *testing.T) {
	app := newDesktopApp(t.TempDir())
	defer app.stop(context.Background())

	initial := httptest.NewRecorder()
	desktopAssetHandler{app: app}.ServeHTTP(initial, httptest.NewRequest(http.MethodGet, "/api/health", nil))
	if initial.Code != http.StatusServiceUnavailable && initial.Code != http.StatusOK {
		t.Fatalf("initial status = %d; body=%s", initial.Code, initial.Body.String())
	}

	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if app.StartupState().State == "ready" {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if config := app.StartupState(); config.BaseURL == "" || config.LaunchToken == "" {
		t.Fatalf("asset request did not lazily start runtime: %#v", config)
	}
	readyRes := httptest.NewRecorder()
	desktopAssetHandler{app: app}.ServeHTTP(readyRes, httptest.NewRequest(http.MethodGet, "/api/health", nil))
	if readyRes.Code != http.StatusOK {
		t.Fatalf("ready status = %d, want 200; body=%s", readyRes.Code, readyRes.Body.String())
	}
}

func TestDefaultDataDirHonorsExplicitDesktopOverride(t *testing.T) {
	want := filepath.Join(t.TempDir(), "workspace")
	t.Setenv("CANVAS_DESKTOP_DATA_DIR", want)
	got, err := defaultDataDir()
	if err != nil {
		t.Fatal(err)
	}
	if got != want {
		t.Fatalf("defaultDataDir() = %q, want %q", got, want)
	}
}

func TestDefaultDataDirLaunchArgumentUsesIsolatedProfile(t *testing.T) {
	original := os.Args
	t.Cleanup(func() { os.Args = original })
	want := filepath.Join(t.TempDir(), "isolated profile")
	t.Setenv("CANVAS_DESKTOP_DATA_DIR", filepath.Join(t.TempDir(), "other-profile"))
	os.Args = []string{"BeefTV", "--data-dir=" + want}
	got, err := defaultDataDir()
	if err != nil || got != want {
		t.Fatalf("isolated profile: got %q, err %v", got, err)
	}
	for _, invalid := range []string{"", "relative", string(filepath.Separator)} {
		os.Args = []string{"BeefTV", "--data-dir=" + invalid}
		if _, err := defaultDataDir(); err == nil {
			t.Fatalf("accepted unsafe profile %q", invalid)
		}
	}
}

func TestDesktopStartupHookStartsRuntimeBeforeFrontendBootstrap(t *testing.T) {
	app := newDesktopApp(t.TempDir())
	app.startup(context.Background())
	config := app.StartupState()
	if config.BaseURL == "" || config.LaunchToken == "" {
		t.Fatalf("startup hook did not prepare runtime config: %#v", config)
	}
	app.shutdown(context.Background())
}

func TestPrepareDesktopAppStartsRuntimeAndClearsPreviousStartupError(t *testing.T) {
	app := newDesktopApp(t.TempDir())
	startupErrorPath := filepath.Join(app.dataDir, "startup-error.log")
	if err := os.WriteFile(startupErrorPath, []byte("previous startup error\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := prepareDesktopApp(app); err != nil {
		t.Fatal(err)
	}
	defer app.stop(context.Background())
	config := app.StartupState()
	if config.BaseURL == "" || config.LaunchToken == "" {
		t.Fatalf("desktop app did not prepare the runtime: %#v", config)
	}
	if _, err := os.Stat(startupErrorPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("successful startup retained previous error: %v", err)
	}
}

func TestDesktopAppBoundMethodsStayTiny(t *testing.T) {
	typ := reflect.TypeOf((*DesktopApp)(nil))
	names := make([]string, 0, typ.NumMethod())
	for i := 0; i < typ.NumMethod(); i++ {
		names = append(names, typ.Method(i).Name)
	}
	sort.Strings(names)
	if !reflect.DeepEqual(names, []string{"AutoDownloadSettings", "CheckForUpdate", "ChooseAutoDownloadDirectory", "ChooseLocalMountDirectory", "ChooseOwnedMediaBatchDirectory", "ChooseStorageDirectory", "CleanupPreviousStorage", "ConfirmUpdateStartup", "ConsumeSkillLink", "CopyOwnedMediaToClipboard", "DepthComponentStatus", "DownloadDepthComponents", "DownloadUpdate", "ExportRuntimeDiagnosticsToDownloads", "ExportStartupDiagnostics", "ImportLocalModel", "InstallUpdate", "MigrateStorage", "OpenAssistantPersonalizationDirectory", "OpenAutoDownloadDirectory", "OpenBeefTVDocs", "OpenBeefTVGitHub", "OpenBeefTVWebsite", "OpenBeefTVX", "OpenPartnerKeysURL", "OpenSkillMarketURL", "OpenUpdateLogDirectory", "OpenWorkspaceWindow", "PauseDepthComponentDownload", "ReferenceStorageSettings", "ReferenceUploadStatus", "ReloadWindow", "ResetAutoDownloadDirectory", "RetryStartup", "RevealDiagnosticBundle", "RuntimeConfig", "SaveAutoDownloadedMedia", "SaveDiagnosticBundle", "SaveEagleMedia", "SaveOwnedArchive", "SaveOwnedArtifact", "SaveOwnedMedia", "SaveOwnedMediaBatch", "SaveReferenceStorage", "StartupState", "StorageMigrationStatus", "StorageSettings", "SyncMainWindowState", "TestReferenceStorage", "UpdateStatus", "UploadReferenceMedia"}) {
		t.Fatalf("bound methods = %v", names)
	}
}

func TestDesktopAppOptionsUseDarkNativeChrome(t *testing.T) {
	app := newDesktopApp(t.TempDir())
	opts := desktopAppOptions(app)
	if opts.BackgroundColour == nil || opts.BackgroundColour.R != 10 || opts.BackgroundColour.G != 10 || opts.BackgroundColour.B != 10 || opts.BackgroundColour.A != 255 {
		t.Fatalf("background colour = %#v, want #0a0a0a dark workspace surface", opts.BackgroundColour)
	}
	if opts.Mac == nil || opts.Mac.TitleBar == nil {
		t.Fatalf("mac options = %#v, want hidden inset titlebar", opts.Mac)
	}
	if !opts.Mac.TitleBar.TitlebarAppearsTransparent || !opts.Mac.TitleBar.HideTitle || !opts.Mac.TitleBar.FullSizeContent || !opts.Mac.TitleBar.UseToolbar || !opts.Mac.TitleBar.HideToolbarSeparator {
		t.Fatalf("mac titlebar = %#v, want TitleBarHiddenInset", opts.Mac.TitleBar)
	}
	if opts.Mac.Appearance != mac.NSAppearanceNameDarkAqua {
		t.Fatalf("mac appearance = %q, want DarkAqua", opts.Mac.Appearance)
	}
	if opts.Windows == nil || opts.Windows.Theme != windows.Dark || opts.Windows.CustomTheme == nil {
		t.Fatalf("windows options = %#v, want dark native titlebar theme", opts.Windows)
	}
	if opts.Windows.CustomTheme.DarkModeTitleBar != windows.RGB(10, 10, 10) || opts.Windows.CustomTheme.DarkModeTitleBarInactive != windows.RGB(10, 10, 10) {
		t.Fatalf("windows dark custom titlebar = %#v, want #0a0a0a", opts.Windows.CustomTheme)
	}
	if opts.Windows.CustomTheme.LightModeTitleBar != windows.RGB(255, 255, 255) || opts.Windows.CustomTheme.LightModeTitleText != windows.RGB(24, 24, 27) {
		t.Fatalf("windows light custom titlebar = %#v, want #ffffff/#18181b", opts.Windows.CustomTheme)
	}
}

func TestSaveOwnedMediaCancelReturnsNoError(t *testing.T) {
	app := newDesktopApp(t.TempDir())
	app.wailsCtx = context.Background()
	app.chooseSavePath = func(context.Context, string) (string, error) { return "", nil }
	copied := false
	app.copyOwnedMedia = func(string, string) error {
		copied = true
		return nil
	}
	saved, err := app.SaveOwnedMedia("clip.mp4", "owned-id")
	if err != nil || saved || copied {
		t.Fatalf("cancelled save = saved:%v err:%v copied:%v", saved, err, copied)
	}
}

func TestMediaSaveDialogSuppliesDefaultFileType(t *testing.T) {
	for _, ext := range []string{"mp4", "png", "jpg", "webp", "mov", "wav", "m4a", "zip", "glb"} {
		for _, platform := range []string{"windows", "darwin"} {
			t.Run(platform+"/"+ext, func(t *testing.T) {
				name := "中文素材_20261001." + ext
				options := mediaSaveDialogOptions(name, platform)
				if options.DefaultFilename != name || options.Title != "保存文件" || len(options.Filters) != 1 || options.Filters[0].Pattern != "*."+ext || options.Filters[0].DisplayName == "" {
					t.Fatalf("save dialog must supply the actual format as its default filter: %+v", options)
				}
			})
		}
	}
	for _, tc := range []struct{ input, name, pattern string }{
		{`../clip:name.MP4`, "clip_name.MP4", "*.MP4"},
		{"a.b.mp4", "a.b.mp4", "*.mp4"},
		{strings.Repeat("好", 100) + ".mp4", strings.Repeat("好", 58) + ".mp4", "*.mp4"},
	} {
		options := mediaSaveDialogOptions(bootstrap.SanitizeSaveFileName(tc.input), "windows")
		if options.DefaultFilename != tc.name || len(options.Filters) != 1 || options.Filters[0].Pattern != tc.pattern {
			t.Fatalf("sanitized %q: %+v", tc.input, options)
		}
	}
	options := mediaSaveDialogOptions("未命名文件", "windows")
	if len(options.Filters) != 0 {
		t.Fatalf("must not invent a format for an extensionless artifact: %+v", options)
	}
	for _, platform := range []string{"linux"} {
		options := mediaSaveDialogOptions("clip.mp4", platform)
		if options.DefaultFilename != "clip.mp4" || len(options.Filters) != 0 {
			t.Fatalf("must preserve the existing %s dialog options: %+v", platform, options)
		}
	}
}

func TestSaveOwnedMediaClosedContextFails(t *testing.T) {
	app := newDesktopApp(t.TempDir())
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	app.wailsCtx = ctx
	if _, err := app.SaveOwnedMedia("clip.mp4", "owned-id"); err == nil {
		t.Fatal("expected closed-app error")
	}
}

func TestSaveOwnedMediaMissingContextFails(t *testing.T) {
	app := newDesktopApp(t.TempDir())
	if _, err := app.SaveOwnedMedia("clip.mp4", "owned-id"); err == nil {
		t.Fatal("expected not-ready error")
	}
}

func TestSaveOwnedMediaCopyFailurePropagates(t *testing.T) {
	app := newDesktopApp(t.TempDir())
	app.wailsCtx = context.Background()
	dest := filepath.Join(t.TempDir(), "out.mp4")
	app.chooseSavePath = func(context.Context, string) (string, error) { return dest, nil }
	app.copyOwnedMedia = func(string, string) error { return errors.New("无法写出文件") }
	saved, err := app.SaveOwnedMedia("clip.mp4", "owned-id")
	if saved || err == nil || err.Error() != "无法写出文件" {
		t.Fatalf("failure = saved:%v err:%v", saved, err)
	}
}

func TestSaveOwnedMediaSuccessUsesSanitizedName(t *testing.T) {
	app := newDesktopApp(t.TempDir())
	app.wailsCtx = context.Background()
	dest := filepath.Join(t.TempDir(), "out.mp4")
	var dialogName string
	app.chooseSavePath = func(_ context.Context, fileName string) (string, error) {
		dialogName = fileName
		return dest, nil
	}
	var copiedID, copiedDest string
	app.copyOwnedMedia = func(resourceID, destPath string) error {
		copiedID = resourceID
		copiedDest = destPath
		return nil
	}
	saved, err := app.SaveOwnedMedia(`../clip:name.mp4`, "owned-id")
	if err != nil || !saved {
		t.Fatalf("save = saved:%v err:%v", saved, err)
	}
	if strings.ContainsAny(dialogName, `\/:*?"<>|`) || strings.Contains(dialogName, "..") {
		t.Fatalf("dialog name = %q", dialogName)
	}
	if copiedID != "owned-id" || copiedDest != dest {
		t.Fatalf("copy %q -> %q", copiedID, copiedDest)
	}
}

func TestSaveEagleMediaCancelSkipsCopy(t *testing.T) {
	app := newDesktopApp(t.TempDir())
	app.wailsCtx = context.Background()
	app.chooseSavePath = func(context.Context, string) (string, error) { return "", nil }
	copied := false
	app.copyEagleMedia = func(string, string, string) error {
		copied = true
		return nil
	}
	saved, err := app.SaveEagleMedia("clip.mov", "http://127.0.0.1:41595", "item-1")
	if err != nil || saved || copied {
		t.Fatalf("cancelled eagle save = saved:%v err:%v copied:%v", saved, err, copied)
	}
}

func TestSaveEagleMediaStreamsFromConfiguredItem(t *testing.T) {
	app := newDesktopApp(t.TempDir())
	app.wailsCtx = context.Background()
	dest := filepath.Join(t.TempDir(), "out.mov")
	var dialogName string
	app.chooseSavePath = func(_ context.Context, fileName string) (string, error) {
		dialogName = fileName
		return dest, nil
	}
	var gotBaseURL, gotItemID, gotDest string
	app.copyEagleMedia = func(baseURL, itemID, destPath string) error {
		gotBaseURL = baseURL
		gotItemID = itemID
		gotDest = destPath
		return os.WriteFile(destPath, []byte("streamed-eagle-video"), 0o600)
	}
	saved, err := app.SaveEagleMedia(`../海报:原片.mov`, "http://127.0.0.1:41595", "eagle-item-42")
	if err != nil || !saved {
		t.Fatalf("eagle save = saved:%v err:%v", saved, err)
	}
	if strings.ContainsAny(dialogName, `\/:*?"<>|`) || strings.Contains(dialogName, "..") {
		t.Fatalf("dialog name = %q", dialogName)
	}
	if gotBaseURL != "http://127.0.0.1:41595" || gotItemID != "eagle-item-42" || gotDest != dest {
		t.Fatalf("copyEagle(%q, %q, %q)", gotBaseURL, gotItemID, gotDest)
	}
	body, err := os.ReadFile(dest)
	if err != nil || string(body) != "streamed-eagle-video" {
		t.Fatalf("saved body = %q, err = %v", body, err)
	}
}

func TestSaveOwnedMediaClearsContextOnShutdown(t *testing.T) {
	app := newDesktopApp(t.TempDir())
	app.startup(context.Background())
	app.shutdown(context.Background())
	if _, err := app.SaveOwnedMedia("clip.mp4", "owned-id"); err == nil {
		t.Fatal("expected closed context after shutdown")
	}
}

func TestSaveOwnedMediaCopiesWorkspaceResource(t *testing.T) {
	app := newDesktopApp(t.TempDir())
	app.startup(context.Background())
	defer app.shutdown(context.Background())
	resourceID := uploadDesktopResource(t, app, []byte("hello-media"))
	dest := filepath.Join(t.TempDir(), "saved.bin")
	app.chooseSavePath = func(context.Context, string) (string, error) { return dest, nil }
	saved, err := app.SaveOwnedMedia("saved.bin", resourceID)
	if err != nil || !saved {
		t.Fatalf("save = saved:%v err:%v", saved, err)
	}
	body, err := os.ReadFile(dest)
	if err != nil {
		t.Fatal(err)
	}
	if string(body) != "hello-media" {
		t.Fatalf("copied body = %q", body)
	}
}

func TestSaveOwnedMediaRejectsUnownedResourceID(t *testing.T) {
	app := newDesktopApp(t.TempDir())
	app.startup(context.Background())
	defer app.shutdown(context.Background())
	dest := filepath.Join(t.TempDir(), "saved.bin")
	app.chooseSavePath = func(context.Context, string) (string, error) { return dest, nil }
	if _, err := app.SaveOwnedMedia("saved.bin", "../secret"); err == nil {
		t.Fatal("expected rejected resource id")
	}
	if _, err := os.Stat(dest); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("dest should not exist: %v", err)
	}
}

func TestSaveOwnedMediaKeepsExistingDestWhenCopyFails(t *testing.T) {
	app := newDesktopApp(t.TempDir())
	app.wailsCtx = context.Background()
	dest := filepath.Join(t.TempDir(), "keep.bin")
	if err := os.WriteFile(dest, []byte("ORIGINAL"), 0o600); err != nil {
		t.Fatal(err)
	}
	app.chooseSavePath = func(context.Context, string) (string, error) { return dest, nil }
	app.copyOwnedMedia = func(string, string) error { return errors.New("无法写出文件") }
	saved, err := app.SaveOwnedMedia("keep.bin", "owned-id")
	if saved || err == nil {
		t.Fatalf("save = saved:%v err:%v", saved, err)
	}
	got, err := os.ReadFile(dest)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != "ORIGINAL" {
		t.Fatalf("dest = %q", got)
	}
}

func TestSaveOwnedMediaKeepsSourceWhenDestIsSameFile(t *testing.T) {
	app := newDesktopApp(t.TempDir())
	app.startup(context.Background())
	defer app.shutdown(context.Background())
	payload := []byte("store-original")
	resourceID := uploadDesktopResource(t, app, payload)
	source := desktopResourcePath(t, app, resourceID)
	app.chooseSavePath = func(context.Context, string) (string, error) { return source, nil }
	if _, err := app.SaveOwnedMedia("saved.bin", resourceID); err == nil {
		t.Fatal("expected same-file export to be rejected")
	}
	got, err := os.ReadFile(source)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != string(payload) {
		t.Fatalf("source = %q", got)
	}
}

func TestSaveOwnedArtifactWritesChosenPath(t *testing.T) {
	app := newDesktopApp(t.TempDir())
	app.wailsCtx = context.Background()
	dest := filepath.Join(t.TempDir(), "pack.zip")
	if err := os.WriteFile(dest, []byte("OLD-ZIP"), 0o600); err != nil {
		t.Fatal(err)
	}
	app.chooseSavePath = func(context.Context, string) (string, error) { return dest, nil }
	saved, err := app.SaveOwnedArtifact("pack.zip", []byte("PK-NEW"))
	if err != nil || !saved {
		t.Fatalf("save = saved:%v err:%v", saved, err)
	}
	got, err := os.ReadFile(dest)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != "PK-NEW" {
		t.Fatalf("dest = %q", got)
	}
}

func TestSaveOwnedArtifactCancelLeavesDest(t *testing.T) {
	app := newDesktopApp(t.TempDir())
	app.wailsCtx = context.Background()
	dest := filepath.Join(t.TempDir(), "pack.zip")
	if err := os.WriteFile(dest, []byte("OLD-ZIP"), 0o600); err != nil {
		t.Fatal(err)
	}
	app.chooseSavePath = func(context.Context, string) (string, error) { return "", nil }
	saved, err := app.SaveOwnedArtifact("pack.zip", []byte("PK-NEW"))
	if err != nil || saved {
		t.Fatalf("cancel = saved:%v err:%v", saved, err)
	}
	got, _ := os.ReadFile(dest)
	if string(got) != "OLD-ZIP" {
		t.Fatalf("dest = %q", got)
	}
}

func uploadDesktopResource(t *testing.T, app *DesktopApp, payload []byte) string {
	t.Helper()
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	part, err := writer.CreateFormFile("file", "clip.bin")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := part.Write(payload); err != nil {
		t.Fatal(err)
	}
	if err := writer.WriteField("kind", "file"); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodPost, "/api/resources", &body)
	request.Header.Set("Content-Type", writer.FormDataContentType())
	response := httptest.NewRecorder()
	desktopAssetHandler{app: app}.ServeHTTP(response, request)
	if response.Code != http.StatusOK {
		t.Fatalf("upload status = %d body=%s", response.Code, response.Body.String())
	}
	var envelope struct {
		Code int `json:"code"`
		Data struct {
			Resource struct {
				ID string `json:"id"`
			} `json:"resource"`
		} `json:"data"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &envelope); err != nil {
		t.Fatal(err)
	}
	if envelope.Code != 0 || envelope.Data.Resource.ID == "" {
		t.Fatalf("upload envelope = %#v", envelope)
	}
	return envelope.Data.Resource.ID
}

func desktopResourcePath(t *testing.T, app *DesktopApp, resourceID string) string {
	t.Helper()
	request := httptest.NewRequest(http.MethodGet, "/api/resources/"+resourceID, nil)
	response := httptest.NewRecorder()
	desktopAssetHandler{app: app}.ServeHTTP(response, request)
	if response.Code != http.StatusOK {
		t.Fatalf("resource status = %d body=%s", response.Code, response.Body.String())
	}
	var envelope struct {
		Code int `json:"code"`
		Data struct {
			Resource struct {
				ObjectKey string `json:"objectKey"`
			} `json:"resource"`
		} `json:"data"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &envelope); err != nil {
		t.Fatal(err)
	}
	if envelope.Code != 0 || envelope.Data.Resource.ObjectKey == "" {
		t.Fatalf("resource envelope = %#v", envelope)
	}
	return filepath.Join(app.dataDir, "resources", filepath.FromSlash(envelope.Data.Resource.ObjectKey))
}

func TestSaveDiagnosticBundleWritesUniqueFileInDownloadsAndReveals(t *testing.T) {
	downloads := t.TempDir()
	app := newDesktopApp(t.TempDir())
	app.wailsCtx = context.Background()
	app.downloadsDir = downloads
	var revealed []string
	app.revealFile = func(path string) error {
		revealed = append(revealed, path)
		return nil
	}

	firstPath, err := app.SaveDiagnosticBundle("../beeftv-diagnostics.zip", []byte("PK-ONE"))
	if err != nil {
		t.Fatalf("first SaveDiagnosticBundle failed: %v", err)
	}
	if firstPath != filepath.Join(downloads, "beeftv-diagnostics.zip") {
		t.Fatalf("firstPath = %q", firstPath)
	}
	secondPath, err := app.SaveDiagnosticBundle("beeftv-diagnostics.zip", []byte("PK-TWO"))
	if err != nil {
		t.Fatalf("second SaveDiagnosticBundle failed: %v", err)
	}
	if secondPath != filepath.Join(downloads, "beeftv-diagnostics-2.zip") {
		t.Fatalf("secondPath = %q, want deduplicated -2.zip", secondPath)
	}
	firstBytes, _ := os.ReadFile(firstPath)
	secondBytes, _ := os.ReadFile(secondPath)
	if string(firstBytes) != "PK-ONE" || string(secondBytes) != "PK-TWO" {
		t.Fatalf("collision overwrote existing archive: first=%q second=%q", firstBytes, secondBytes)
	}
	if err := app.RevealDiagnosticBundle(); err != nil {
		t.Fatalf("RevealDiagnosticBundle failed: %v", err)
	}
	if !reflect.DeepEqual(revealed, []string{firstPath, secondPath, secondPath}) {
		t.Fatalf("revealed = %v", revealed)
	}
}

func TestSaveDiagnosticBundleFallsBackToDialogWhenDownloadsUnavailable(t *testing.T) {
	app := newDesktopApp(t.TempDir())
	app.wailsCtx = context.Background()
	app.downloadsDir = filepath.Join(t.TempDir(), "missing-downloads")
	dialogTarget := filepath.Join(t.TempDir(), "chosen-diag.zip")
	app.chooseSavePath = func(_ context.Context, name string) (string, error) {
		if name != "beeftv-diagnostics.zip" {
			t.Fatalf("dialog fileName = %q", name)
		}
		return dialogTarget, nil
	}
	var revealed string
	app.revealFile = func(path string) error {
		revealed = path
		return nil
	}

	saved, err := app.SaveDiagnosticBundle("beeftv-diagnostics", []byte("PK-DIALOG"))
	if err != nil || saved != dialogTarget || revealed != dialogTarget {
		t.Fatalf("SaveDiagnosticBundle fallback = (%q, %v), revealed=%q", saved, err, revealed)
	}
}

func TestPlatformDownloadsProductionBranchWindowsDeviceNamesAndRevealFallback(t *testing.T) {
	dataDir := t.TempDir()
	downloads := t.TempDir()
	app := newDesktopApp(dataDir)
	app.tempDir = t.TempDir()
	app.wailsCtx = context.Background()
	app.usePlatformDownloads = true
	app.resolveDownloadsDir = func() string { return downloads }
	var revealed []string
	app.revealFile = func(path string) error {
		revealed = append(revealed, path)
		return nil
	}
	var openedDirs []string
	app.openDirectory = func(path string) error {
		openedDirs = append(openedDirs, path)
		return nil
	}

	// No known diagnostic bundle yet -> RevealDiagnosticBundle falls back to opening workspace dataDir.
	if err := app.RevealDiagnosticBundle(); err != nil {
		t.Fatalf("RevealDiagnosticBundle empty fallback failed: %v", err)
	}
	if !reflect.DeepEqual(openedDirs, []string{dataDir}) {
		t.Fatalf("openedDirs = %v, want [%s]", openedDirs, dataDir)
	}

	// Windows reserved device name (CON.zip) is rejected and sanitized to beeftv-diagnostics.zip.
	saved, err := app.SaveDiagnosticBundle("CON.zip", []byte("PK-PROD"))
	if err != nil {
		t.Fatalf("SaveDiagnosticBundle with usePlatformDownloads failed: %v", err)
	}
	wantSaved := filepath.Join(downloads, "beeftv-diagnostics.zip")
	if saved != wantSaved {
		t.Fatalf("saved = %q, want %q", saved, wantSaved)
	}
	if !reflect.DeepEqual(revealed, []string{wantSaved}) {
		t.Fatalf("revealed = %v, want [%s]", revealed, wantSaved)
	}

	// Retry boot failure updates lastDiagnosticPath so RevealDiagnosticBundle always points to latest failure archive.
	app.openRuntime = func(_ context.Context, _ string, _ func(string, string)) (*bootstrap.Runtime, error) {
		return nil, errors.New("boom-1")
	}
	_ = app.start(context.Background())
	firstFailPath := app.StartupState().DiagnosticPath
	time.Sleep(2 * time.Millisecond)
	app.openRuntime = func(_ context.Context, _ string, _ func(string, string)) (*bootstrap.Runtime, error) {
		return nil, errors.New("boom-2")
	}
	_ = app.RetryStartup()
	_ = app.start(context.Background())
	secondFailPath := app.StartupState().DiagnosticPath
	if firstFailPath == "" || secondFailPath == "" || firstFailPath == secondFailPath {
		t.Fatalf("expected two distinct startup failure bundles, got %q and %q", firstFailPath, secondFailPath)
	}
	revealed = nil
	if err := app.RevealDiagnosticBundle(); err != nil {
		t.Fatalf("RevealDiagnosticBundle after retry failed: %v", err)
	}
	if !reflect.DeepEqual(revealed, []string{secondFailPath}) {
		t.Fatalf("revealed after retry = %v, want [%s]", revealed, secondFailPath)
	}
}
