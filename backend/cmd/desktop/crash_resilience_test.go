package main

import (
	"archive/zip"
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestCrashSentinelAndDirectRuntimeDiagnosticExport(t *testing.T) {
	dataDir := t.TempDir()
	downloadsDir := t.TempDir()

	// Simulate an unclean previous session leaving .session-running behind.
	sentinel := crashSentinelPath(dataDir)
	if err := os.WriteFile(sentinel, []byte(`{"pid":99999,"startedAt":"2026-01-01T00:00:00Z"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	app := newDesktopApp(dataDir)
	app.downloadsDir = downloadsDir
	app.revealFile = func(string) error { return nil }
	if err := app.start(context.Background()); err != nil {
		t.Fatalf("desktop app start failed: %v", err)
	}

	state := app.StartupState()
	if !state.UncleanPreviousShutdown {
		t.Fatalf("expected UncleanPreviousShutdown=true when .session-running pre-existed, got %+v", state)
	}

	// Direct-to-disk export must work without any WebView/HTTP roundtrip.
	savedPath, err := app.ExportRuntimeDiagnosticsToDownloads(`{"description":"renderer crashed"}`)
	if err != nil {
		t.Fatalf("ExportRuntimeDiagnosticsToDownloads failed: %v", err)
	}
	if !strings.HasPrefix(savedPath, downloadsDir) {
		t.Fatalf("savedPath = %q, expected inside %q", savedPath, downloadsDir)
	}
	zr, err := zip.OpenReader(savedPath)
	if err != nil {
		t.Fatalf("saved diagnostic archive unreadable: %v", err)
	}
	hasManifest := false
	for _, f := range zr.File {
		if f.Name == "manifest.json" {
			hasManifest = true
		}
	}
	_ = zr.Close()
	if !hasManifest {
		t.Fatalf("expected manifest.json in directly exported runtime diagnostic archive")
	}

	// Clean stop must remove .session-running.
	if err := app.stop(context.Background()); err != nil {
		t.Fatalf("desktop app stop failed: %v", err)
	}
	if _, err := os.Stat(sentinel); !os.IsNotExist(err) {
		t.Fatalf("expected clean stop to remove %s, stat err=%v", sentinel, err)
	}
}

func TestCollectCrashpadMetadataNeverReadsDumpBytes(t *testing.T) {
	dataDir := t.TempDir()
	reportsDir := filepath.Join(dataDir, "webview-profile", "EBWebView", "Crashpad", "reports")
	if err := os.MkdirAll(reportsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	dumpPath := filepath.Join(reportsDir, "sample-crash.dmp")
	if err := os.WriteFile(dumpPath, []byte("SECRET_MEMORY_DUMP_DO_NOT_EXPORT"), 0o600); err != nil {
		t.Fatal(err)
	}
	app := newDesktopApp(dataDir)
	app.downloadsDir = t.TempDir()
	app.revealFile = func(string) error { return nil }
	if err := app.start(context.Background()); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = app.stop(context.Background()) }()

	savedPath, err := app.ExportRuntimeDiagnosticsToDownloads("")
	if err != nil {
		t.Fatal(err)
	}
	rawZip, err := os.ReadFile(savedPath)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(rawZip), "SECRET_MEMORY_DUMP_DO_NOT_EXPORT") {
		t.Fatal("raw crash dump bytes leaked into diagnostic zip")
	}
	zr, err := zip.OpenReader(savedPath)
	if err != nil {
		t.Fatal(err)
	}
	defer zr.Close()
	foundMeta := false
	for _, f := range zr.File {
		if f.Name == "desktop/crashpad-reports.json" {
			foundMeta = true
		}
	}
	if !foundMeta {
		t.Fatal("expected desktop/crashpad-reports.json metadata in diagnostic zip")
	}
}

func TestPruneStartupDiagnosticSnapshotsBoundsLastCrashZips(t *testing.T) {
	dir := t.TempDir()
	base := time.Date(2026, 11, 20, 1, 0, 0, 0, time.UTC)
	for i := 0; i < 8; i++ {
		name := filepath.Join(dir, "beeftv-last-crash-diagnostics-"+string(rune('a'+i))+".zip")
		if err := os.WriteFile(name, []byte("zip"), 0o600); err != nil {
			t.Fatal(err)
		}
		stamp := base.Add(time.Duration(i) * time.Minute)
		_ = os.Chtimes(name, stamp, stamp)
	}
	pruneStartupDiagnosticSnapshots(dir)
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != maxAutoStartupBundles {
		t.Fatalf("expected %d retained last-crash zips, got %d", maxAutoStartupBundles, len(entries))
	}
	for _, kept := range entries {
		if kept.Name() < "beeftv-last-crash-diagnostics-d.zip" {
			t.Fatalf("oldest last-crash zip was not pruned: %s", kept.Name())
		}
	}
}

func TestReloadWindowAckPreventsDoubleReloadAndUnresponsiveFallsBack(t *testing.T) {
	dataDir := t.TempDir()
	app := newDesktopApp(dataDir)
	app.downloadsDir = t.TempDir()
	app.revealFile = func(string) error { return nil }
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	app.wailsCtx = ctx
	if err := app.start(ctx); err != nil {
		t.Fatalf("desktop app start failed: %v", err)
	}
	defer func() { _ = app.stop(context.Background()) }()

	rt := app.runtime()
	if rt == nil {
		t.Fatal("expected active runtime")
	}

	// Case 1: Live renderer acks via Wails event -> slow flush must NEVER trigger native fallback double-reload.
	nativeCalls := 0
	app.gracefulReloadWait = 40 * time.Millisecond
	var triggerAck func()
	app.subscribeReloadAck = func(_ context.Context, onAck func()) func() {
		triggerAck = onAck
		return func() {}
	}
	app.emitReloadEvent = func(_ context.Context, payload map[string]any) {
		if safe, _ := payload["safeMode"].(bool); !safe {
			t.Fatalf("expected safeMode=true in reload payload, got %+v", payload)
		}
		if triggerAck != nil {
			triggerAck()
		}
	}
	app.nativeReloadFn = func(context.Context) {
		nativeCalls++
	}
	if err := app.ReloadWindow(true); err != nil {
		t.Fatalf("ReloadWindow(true) failed: %v", err)
	}
	time.Sleep(90 * time.Millisecond)
	if nativeCalls != 0 {
		t.Fatalf("expected 0 native fallback reloads after renderer ack, got %d", nativeCalls)
	}
	// Non-boot reads (RuntimeConfig / desktopAssetHandler /api proxy) must NOT consume safeMode.
	_ = app.RuntimeConfig()
	req := httptest.NewRequest(http.MethodGet, "http://wails.localhost/api/health/live", nil)
	req.Header.Set("Origin", "http://wails.localhost")
	rec := httptest.NewRecorder()
	(&desktopAssetHandler{app: app}).ServeHTTP(rec, req)

	// StartupState consumes safeMode once so subsequent reloads return to normal mode.
	state := app.StartupState()
	if !state.SafeModeRequested {
		t.Fatalf("expected SafeModeRequested=true on first StartupState(), got %+v", state)
	}
	if next := app.StartupState(); next.SafeModeRequested {
		t.Fatalf("expected SafeModeRequested=false after one-shot consume, got %+v", next)
	}

	// Case 2: Unresponsive renderer never acks -> fallback native reload MUST fire once.
	fallbackDone := make(chan struct{}, 1)
	app.subscribeReloadAck = func(_ context.Context, _ func()) func() {
		return func() {}
	}
	app.emitReloadEvent = func(context.Context, map[string]any) {
		// Intentionally do NOT ack.
	}
	app.nativeReloadFn = func(context.Context) {
		nativeCalls++
		select {
		case fallbackDone <- struct{}{}:
		default:
		}
	}
	if err := app.ReloadWindow(true); err != nil {
		t.Fatalf("ReloadWindow(true) unresponsive case failed: %v", err)
	}
	select {
	case <-fallbackDone:
	case <-time.After(500 * time.Millisecond):
		t.Fatal("expected native fallback reload for unresponsive renderer")
	}
	if nativeCalls != 1 {
		t.Fatalf("expected exactly 1 native fallback reload, got %d", nativeCalls)
	}
	if !rt.SafeModeRequested() {
		t.Fatal("expected SafeModeRequested=true to remain armed for browser-level fallback reload")
	}
}

func TestDesktopApplicationMenuIncludesSettingsShortcutOnDarwin(t *testing.T) {
	app := newDesktopApp(t.TempDir())
	root := desktopApplicationMenu(app)
	if root == nil {
		// Non-darwin keeps native Win32/Linux chrome menu-less.
		return
	}
	found := false
	for _, top := range root.Items {
		if top.SubMenu == nil {
			continue
		}
		for _, item := range top.SubMenu.Items {
			if strings.Contains(item.Label, "设置") && item.Accelerator != nil && item.Accelerator.Key == "," {
				found = true
				break
			}
		}
	}
	if !found {
		t.Fatal("expected macOS application menu to include Settings item with Cmd+, shortcut")
	}

	// Ensure emitting open-settings before Wails attaches events/frontend safely no-ops.
	app.mu.Lock()
	app.wailsCtx = context.Background()
	app.mu.Unlock()
	app.emitOpenSettings()
}

func TestUncleanShutdownCrashExportDefersUntilWorkspaceBootstrap(t *testing.T) {
	dataDir := t.TempDir()
	sentinel := crashSentinelPath(dataDir)
	if err := os.WriteFile(sentinel, []byte(`{"pid":99999,"startedAt":"2026-01-01T00:00:00Z"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	app := newDesktopApp(dataDir)
	app.downloadsDir = t.TempDir()
	app.revealFile = func(string) error { return nil }
	app.crashExportBootstrapWait = 5 * time.Second
	app.crashExportPostSettleDelay = 25 * time.Millisecond
	if err := app.start(context.Background()); err != nil {
		t.Fatalf("desktop app start failed: %v", err)
	}
	defer func() { _ = app.stop(context.Background()) }()

	// Immediately after start, the background crash bundle must NOT run before /workspace/bootstrap completes.
	time.Sleep(120 * time.Millisecond)
	if got := app.StartupState().LastCrashDiagnosticPath; got != "" {
		t.Fatalf("expected crash diagnostics export to wait for workspace bootstrap, already got %q", got)
	}

	// Unauthorized 403 /api/workspace/bootstrap must NOT open the deferral gate.
	unauthReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1/api/workspace/bootstrap", nil)
	unauthReq.RemoteAddr = "127.0.0.1:12345"
	unauthRec := httptest.NewRecorder()
	app.runtime().Handler().ServeHTTP(unauthRec, unauthReq)
	if unauthRec.Code != http.StatusForbidden {
		t.Fatalf("expected unauthorized bootstrap to return 403, got %d", unauthRec.Code)
	}
	time.Sleep(120 * time.Millisecond)
	if got := app.StartupState().LastCrashDiagnosticPath; got != "" {
		t.Fatalf("unauthorized 403 bootstrap must not trigger crash export, got %q", got)
	}

	// Simulate the frontend's authorized 200 /api/workspace/bootstrap call.
	req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1/api/workspace/bootstrap", nil)
	req.RemoteAddr = "127.0.0.1:12345"
	req.Header.Set("Origin", "http://wails.localhost")
	req.Header.Set("X-Desktop-Token", app.runtime().LaunchToken())
	rec := httptest.NewRecorder()
	app.runtime().Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/workspace/bootstrap failed: status=%d body=%s", rec.Code, rec.Body.String())
	}

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if path := app.StartupState().LastCrashDiagnosticPath; path != "" {
			if _, err := os.Stat(path); err != nil {
				t.Fatalf("exported last-crash bundle missing at %s: %v", path, err)
			}
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatal("deferred crash diagnostics export did not complete after /api/workspace/bootstrap")
}

func TestUncleanShutdownCrashExportSkipsWhenBootstrapTimesOut(t *testing.T) {
	dataDir := t.TempDir()
	sentinel := crashSentinelPath(dataDir)
	if err := os.WriteFile(sentinel, []byte(`{"pid":99999,"startedAt":"2026-01-01T00:00:00Z"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	app := newDesktopApp(dataDir)
	app.downloadsDir = t.TempDir()
	app.revealFile = func(string) error { return nil }
	app.crashExportBootstrapWait = 60 * time.Millisecond
	app.crashExportPostSettleDelay = 10 * time.Millisecond
	if err := app.start(context.Background()); err != nil {
		t.Fatalf("desktop app start failed: %v", err)
	}
	defer func() { _ = app.stop(context.Background()) }()

	// Even after crashExportBootstrapWait elapses with no 2xx bootstrap, background export must NOT start.
	time.Sleep(180 * time.Millisecond)
	if got := app.StartupState().LastCrashDiagnosticPath; got != "" {
		t.Fatalf("expected crash export to skip on bootstrap timeout, got %q", got)
	}
}
