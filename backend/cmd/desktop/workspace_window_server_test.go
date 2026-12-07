package main

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"
)

func TestNormalizeWorkspaceWindowTarget(t *testing.T) {
	t.Parallel()

	tests := []struct {
		raw       string
		wantPath  string
		wantCID   string
		wantError bool
	}{
		{raw: "", wantPath: "/", wantCID: ""},
		{raw: "/", wantPath: "/", wantCID: ""},
		{raw: "/canvas/ep14-rain", wantPath: "/canvas/ep14-rain", wantCID: "ep14-rain"},
		{raw: "/canvas/ep1.2", wantPath: "/canvas/ep1.2", wantCID: "ep1.2"},
		{raw: "/canvas/ep14-rain?agent=1", wantPath: "/canvas/ep14-rain?agent=1", wantCID: "ep14-rain"},
		{raw: "/?canvasId=ep15_cafe&ignored=1", wantPath: "/?canvasId=ep15_cafe", wantCID: "ep15_cafe"},
		{raw: "/project", wantPath: "/project", wantCID: ""},
		{raw: "https://evil.example/canvas/1", wantError: true},
		{raw: "//evil.example/canvas/1", wantError: true},
		{raw: "/canvas/../api/health", wantError: true},
		{raw: "/api/workspace/bootstrap", wantError: true},
		{raw: "/__window/bootstrap", wantError: true},
		{raw: "/resources/abc", wantError: true},
		{raw: "/canvas/bad id/extra", wantError: true},
		{raw: "/canvas/abc\r\nSet-Cookie: x=1", wantError: true},
	}

	for _, tc := range tests {
		gotPath, gotCID, err := normalizeWorkspaceWindowTarget(tc.raw)
		if tc.wantError {
			if err == nil {
				t.Fatalf("normalizeWorkspaceWindowTarget(%q) expected error, got path=%q cid=%q", tc.raw, gotPath, gotCID)
			}
			continue
		}
		if err != nil {
			t.Fatalf("normalizeWorkspaceWindowTarget(%q) unexpected error: %v", tc.raw, err)
		}
		if gotPath != tc.wantPath || gotCID != tc.wantCID {
			t.Fatalf("normalizeWorkspaceWindowTarget(%q) = (%q, %q), want (%q, %q)", tc.raw, gotPath, gotCID, tc.wantPath, tc.wantCID)
		}
	}
}

func TestWorkspaceWindowURLPolicies(t *testing.T) {
	t.Parallel()

	origin := "http://127.0.0.1:54321"
	if !isAllowedWorkspaceWindowNavigationURL(origin+"/canvas/ep14", origin) {
		t.Fatal("expected same-origin workspace URL to be allowed")
	}
	if !isAllowedWorkspaceWindowNavigationURL("about:blank", origin) {
		t.Fatal("expected about:blank to be allowed")
	}
	if !isAllowedWorkspaceWindowNavigationURL("blob:"+origin+"/uuid-1", origin) {
		t.Fatal("expected same-origin blob URL to be allowed")
	}
	for _, blocked := range []string{
		"http://127.0.0.1:9999/canvas/ep14",
		"http://localhost:54321/canvas/ep14",
		"https://example.com/",
		"file:///etc/passwd",
		"javascript:alert(1)",
	} {
		if isAllowedWorkspaceWindowNavigationURL(blocked, origin) {
			t.Fatalf("expected %q to be blocked for in-window navigation", blocked)
		}
	}

	if !isAllowedWorkspaceExternalURL("https://docs.beeftv.cn/", origin) {
		t.Fatal("expected https external URL to be allowed")
	}
	for _, blocked := range []string{
		origin + "/canvas/ep14",
		"file:///tmp/a",
		"javascript:alert(1)",
		"beeftv://skill/1",
		"data:text/html,hi",
	} {
		if isAllowedWorkspaceExternalURL(blocked, origin) {
			t.Fatalf("expected %q to be rejected as external URL", blocked)
		}
	}
}

func TestWorkspaceWindowServerBootstrapAuthDedupMediaAndClaim(t *testing.T) {
	dataDir := t.TempDir()
	app := newDesktopApp(dataDir)
	if err := app.start(context.Background()); err != nil {
		t.Fatalf("start desktop app: %v", err)
	}
	t.Cleanup(func() {
		_ = app.stop(context.Background())
	})

	frontend := fstest.MapFS{
		"index.html":    {Data: []byte("<!doctype html><html><body>beeftv-spa</body></html>")},
		"assets/app.js": {Data: []byte("console.log('ok');")},
	}
	host := newDesktopWorkspaceWindowHost(app, frontend)
	var mu sync.Mutex
	var openedSpecs []workspaceWindowOpenSpec
	focusedIDs := make([]string, 0)
	var mainFocused int
	var mainTitles []string
	titles := make(map[string]string)

	host.openNativeWindow = func(spec workspaceWindowOpenSpec) error {
		mu.Lock()
		openedSpecs = append(openedSpecs, spec)
		mu.Unlock()
		return nil
	}
	host.focusNativeWindow = func(windowID string) bool {
		mu.Lock()
		focusedIDs = append(focusedIDs, windowID)
		mu.Unlock()
		return true
	}
	host.setNativeWindowTitle = func(windowID, title string) {
		mu.Lock()
		titles[windowID] = title
		mu.Unlock()
	}
	host.setMainWindowTitle = func(title string) {
		mu.Lock()
		mainTitles = append(mainTitles, title)
		mu.Unlock()
	}
	host.focusMainWindow = func() {
		mu.Lock()
		mainFocused++
		mu.Unlock()
	}
	host.closeAllNative = func() {}
	t.Cleanup(host.close)

	// 1. Open secondary window for canvas ep1.2 (dot in canvas ID).
	res1, err := host.openWindow("/canvas/ep1.2", "雨夜追击", "light", false)
	if err != nil {
		t.Fatalf("openWindow ep1.2: %v", err)
	}
	if res1.Status != "opened" || res1.WindowID == "" || res1.CanvasID != "ep1.2" {
		t.Fatalf("unexpected open result: %+v", res1)
	}

	mu.Lock()
	spec1 := openedSpecs[0]
	mu.Unlock()
	if spec1.Theme != "light" || spec1.Title != "雨夜追击 — BeefTV" {
		t.Fatalf("unexpected spec: %+v", spec1)
	}

	// 2. Opening same canvas again focuses existing window instead of opening a duplicate.
	resDup, err := host.openWindow("/canvas/ep1.2", "雨夜追击", "light", false)
	if err != nil {
		t.Fatalf("openWindow duplicate ep1.2: %v", err)
	}
	if resDup.Status != "focused" || resDup.WindowID != res1.WindowID {
		t.Fatalf("expected focused result for duplicate canvas, got %+v", resDup)
	}

	// 3. Unauthenticated request to /api is rejected, while /media/ forwards directly to backend media-ticket handler.
	noRedirectClient := &http.Client{
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	unauthResp, err := noRedirectClient.Get(spec1.AllowedOrigin + "/api/workspace/bootstrap")
	if err != nil {
		t.Fatalf("unauth GET: %v", err)
	}
	_ = unauthResp.Body.Close()
	if unauthResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 without session cookie, got %d", unauthResp.StatusCode)
	}

	// /media/ with invalid ticket reaches serveLoopbackMediaTicket directly (never window_session_required).
	mediaResp, err := noRedirectClient.Get(spec1.AllowedOrigin + "/media/nonexistent-ticket/clip.mp4")
	if err != nil {
		t.Fatalf("media GET: %v", err)
	}
	mediaBody, _ := io.ReadAll(mediaResp.Body)
	_ = mediaResp.Body.Close()
	if !strings.Contains(string(mediaBody), "invalid or expired media ticket") {
		t.Fatalf("expected /media/ to reach serveLoopbackMediaTicket without window cookie, got status=%d body=%q", mediaResp.StatusCode, string(mediaBody))
	}

	// 4. Bootstrap consumes single-use nonce, sets HttpOnly SameSite=Strict cookie, redirects to /canvas/ep1.2.
	bootResp, err := noRedirectClient.Get(spec1.URL)
	if err != nil {
		t.Fatalf("bootstrap GET: %v", err)
	}
	_ = bootResp.Body.Close()
	if bootResp.StatusCode != http.StatusSeeOther || bootResp.Header.Get("Location") != "/canvas/ep1.2" {
		t.Fatalf("unexpected bootstrap response: status=%d loc=%q", bootResp.StatusCode, bootResp.Header.Get("Location"))
	}
	cookies := bootResp.Cookies()
	if len(cookies) != 1 || cookies[0].Name != workspaceWindowCookieName || !cookies[0].HttpOnly || cookies[0].SameSite != http.SameSiteStrictMode {
		t.Fatalf("unexpected bootstrap cookies: %+v", cookies)
	}
	sessionCookie := cookies[0]

	// Replaying the same bootstrap nonce must fail.
	replayResp, err := noRedirectClient.Get(spec1.URL)
	if err != nil {
		t.Fatalf("replay GET: %v", err)
	}
	_ = replayResp.Body.Close()
	if replayResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 on replayed nonce, got %d", replayResp.StatusCode)
	}

	// 5. Authenticated SPA route with dot in canvas ID serves index.html (never 404).
	spaReq, _ := http.NewRequest(http.MethodGet, spec1.AllowedOrigin+"/canvas/ep1.2", nil)
	spaReq.AddCookie(sessionCookie)
	spaResp, err := noRedirectClient.Do(spaReq)
	if err != nil {
		t.Fatalf("SPA GET: %v", err)
	}
	spaBody, _ := io.ReadAll(spaResp.Body)
	_ = spaResp.Body.Close()
	if spaResp.StatusCode != http.StatusOK || !strings.Contains(string(spaBody), "beeftv-spa") {
		t.Fatalf("expected 200 SPA fallback for /canvas/ep1.2, got status=%d body=%q", spaResp.StatusCode, string(spaBody))
	}

	// Authenticated /api/assistant/ui-session must succeed.
	uiSessionReq, _ := http.NewRequest(http.MethodPost, spec1.AllowedOrigin+"/api/assistant/ui-session", bytes.NewReader([]byte("{}")))
	uiSessionReq.AddCookie(sessionCookie)
	uiSessionReq.Header.Set("Content-Type", "application/json")
	uiSessionReq.Header.Set("Origin", spec1.AllowedOrigin)
	uiSessionReq.Header.Set("Sec-Fetch-Site", "same-origin")
	uiSessionResp, err := noRedirectClient.Do(uiSessionReq)
	if err != nil {
		t.Fatalf("ui-session POST: %v", err)
	}
	uiSessionBody, _ := io.ReadAll(uiSessionResp.Body)
	_ = uiSessionResp.Body.Close()
	if uiSessionResp.StatusCode != http.StatusOK || !strings.Contains(string(uiSessionBody), `"token"`) {
		t.Fatalf("expected 200 ui-session from secondary window, got status=%d body=%s", uiSessionResp.StatusCode, string(uiSessionBody))
	}

	// Cross-origin & DNS rebinding checks.
	crossReq, _ := http.NewRequest(http.MethodGet, spec1.AllowedOrigin+"/api/workspace/bootstrap", nil)
	crossReq.AddCookie(sessionCookie)
	crossReq.Header.Set("Origin", "https://evil.example")
	crossResp, _ := noRedirectClient.Do(crossReq)
	_ = crossResp.Body.Close()
	if crossResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for cross-origin API call, got %d", crossResp.StatusCode)
	}

	rebindReq := httptest.NewRequest(http.MethodGet, "http://evil.local/api/workspace/bootstrap", nil)
	rebindReq.RemoteAddr = "127.0.0.1:44444"
	rebindReq.Host = "evil.local"
	rebindReq.AddCookie(sessionCookie)
	rebindRec := httptest.NewRecorder()
	host.httpHandler().ServeHTTP(rebindRec, rebindReq)
	if rebindRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 on DNS rebinding Host header, got %d", rebindRec.Code)
	}

	// 6. Single-writer canvas claim on in-window navigation:
	// Main window owns ep-main; secondary window navigating to ep-main gets 409 and focuses main window.
	if conflict := host.syncMainWindowState("ep-main", "主窗口项目", "dark"); conflict {
		t.Fatal("expected main window claim of ep-main to succeed")
	}
	mu.Lock()
	gotMainTitles := append([]string(nil), mainTitles...)
	mu.Unlock()
	if len(gotMainTitles) != 1 || gotMainTitles[0] != "主窗口项目 — BeefTV" {
		t.Fatalf("expected main window title to sync to 主窗口项目 — BeefTV, got %v", gotMainTitles)
	}
	// Clicking 'open in new window' from main window on its own active canvas returns "current".
	resCurrent, err := host.openWindow("/canvas/ep-main", "主窗口项目", "dark", false)
	if err != nil || resCurrent.Status != "current" {
		t.Fatalf("expected status=current for main window's own canvas, got res=%+v err=%v", resCurrent, err)
	}
	// Main window trying to navigate to ep1.2 (owned by win-1) returns conflict=true, focuses win-1, and does not overwrite main title.
	if conflict := host.syncMainWindowState("ep1.2", "雨夜追击", "dark"); !conflict {
		t.Fatal("expected main window navigation to secondary-owned canvas ep1.2 to report conflict")
	}
	mu.Lock()
	if len(mainTitles) != 1 {
		mu.Unlock()
		t.Fatalf("expected conflict not to overwrite main window title, got %v", mainTitles)
	}
	mu.Unlock()
	// Secondary window navigating to ep-main gets 409 and focuses main window.
	conflictReq, _ := http.NewRequest(http.MethodPost, spec1.AllowedOrigin+"/__window/state", bytes.NewReader([]byte(`{"canvasId":"ep-main","title":"主窗口项目"}`)))
	conflictReq.AddCookie(sessionCookie)
	conflictReq.Header.Set("Origin", spec1.AllowedOrigin)
	conflictReq.Header.Set("Sec-Fetch-Site", "same-origin")
	conflictReq.Header.Set("X-Beeftv-Window-Bridge", "1")
	conflictResp, err := noRedirectClient.Do(conflictReq)
	if err != nil {
		t.Fatalf("state conflict POST: %v", err)
	}
	_ = conflictResp.Body.Close()
	if conflictResp.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 when secondary window navigates to main-owned canvas, got %d", conflictResp.StatusCode)
	}
	mu.Lock()
	if mainFocused < 1 {
		mu.Unlock()
		t.Fatalf("expected main window focus on conflict, got %d", mainFocused)
	}
	mu.Unlock()

	// Secondary window leaving canvas resets native title back to BeefTV.
	leaveReq, _ := http.NewRequest(http.MethodPost, spec1.AllowedOrigin+"/__window/state", bytes.NewReader([]byte(`{"canvasId":"","title":""}`)))
	leaveReq.AddCookie(sessionCookie)
	leaveReq.Header.Set("Origin", spec1.AllowedOrigin)
	leaveReq.Header.Set("Sec-Fetch-Site", "same-origin")
	leaveReq.Header.Set("X-Beeftv-Window-Bridge", "1")
	leaveResp, _ := noRedirectClient.Do(leaveReq)
	_ = leaveResp.Body.Close()
	mu.Lock()
	if titles[res1.WindowID] != "BeefTV" {
		mu.Unlock()
		t.Fatalf("expected title reset to BeefTV on leaving canvas, got %q", titles[res1.WindowID])
	}
	mu.Unlock()

	// 7. Concurrent open TOCTOU race: while openNativeWindow is in flight, a second
	// openWindow for the same canvas must NOT revoke the first window's bootstrap nonce.
	inFlightEntered := make(chan struct{})
	inFlightRelease := make(chan struct{})
	var inFlightURL string
	host.openNativeWindow = func(spec workspaceWindowOpenSpec) error {
		mu.Lock()
		inFlightURL = spec.URL
		mu.Unlock()
		close(inFlightEntered)
		<-inFlightRelease
		return nil
	}
	host.focusNativeWindow = func(string) bool { return false }

	var firstErr error
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		_, firstErr = host.openWindow("/canvas/ep-race", "竞态测试", "dark", false)
	}()
	<-inFlightEntered
	resConcurrent, err := host.openWindow("/canvas/ep-race", "竞态测试", "dark", false)
	if err != nil || resConcurrent.Status != "focused" {
		close(inFlightRelease)
		wg.Wait()
		t.Fatalf("expected concurrent open during opening=true to return focused, got res=%+v err=%v", resConcurrent, err)
	}
	close(inFlightRelease)
	wg.Wait()
	if firstErr != nil {
		t.Fatalf("first in-flight openWindow failed: %v", firstErr)
	}
	raceBootResp, err := noRedirectClient.Get(inFlightURL)
	if err != nil {
		t.Fatalf("in-flight bootstrap GET: %v", err)
	}
	_ = raceBootResp.Body.Close()
	if raceBootResp.StatusCode != http.StatusSeeOther {
		t.Fatalf("expected in-flight bootstrap nonce to survive concurrent click, got %d", raceBootResp.StatusCode)
	}

	// Restore fast mocks for close & limit checks.
	host.openNativeWindow = func(spec workspaceWindowOpenSpec) error {
		mu.Lock()
		openedSpecs = append(openedSpecs, spec)
		mu.Unlock()
		return nil
	}
	host.focusNativeWindow = func(string) bool { return true }

	// 8. Closing window revokes session cookie immediately.
	host.onNativeWindowClosed(res1.WindowID)
	afterCloseReq, _ := http.NewRequest(http.MethodGet, spec1.AllowedOrigin+"/__window/meta", nil)
	afterCloseReq.AddCookie(sessionCookie)
	afterCloseResp, _ := noRedirectClient.Do(afterCloseReq)
	_ = afterCloseResp.Body.Close()
	if afterCloseResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 after window closed, got %d", afterCloseResp.StatusCode)
	}

	// 9. Enforce max 10 secondary windows cap (win-2 from ep-race is still open).
	for i := 1; i < maxWorkspaceWindows; i++ {
		if _, err := host.openWindow("/", "", "dark", false); err != nil {
			t.Fatalf("open window %d/%d failed: %v", i+1, maxWorkspaceWindows, err)
		}
	}
	if _, err := host.openWindow("/", "", "dark", false); err == nil {
		t.Fatal("expected 11th window to fail with limit error")
	}

	// 10. Verify nonce TTL expiry.
	now := time.Now()
	host.now = func() time.Time { return now }
	host.onNativeWindowClosed("win-3")
	if _, err := host.openWindow("/canvas/ep-exp", "过期测试", "dark", false); err != nil {
		t.Fatalf("open exp window: %v", err)
	}
	mu.Lock()
	expURL := openedSpecs[len(openedSpecs)-1].URL
	mu.Unlock()
	parsedExp, _ := url.Parse(expURL)
	if parsedExp.Query().Get("nonce") == "" {
		t.Fatal("expected nonce in bootstrap url")
	}
	now = now.Add(workspaceWindowBootstrapTTL + time.Second)
	expResp, _ := noRedirectClient.Get(expURL)
	_ = expResp.Body.Close()
	if expResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for expired nonce, got %d", expResp.StatusCode)
	}
}

func TestWorkspaceWindowHostSyncsMainAndSecondaryThemesWithoutDuplicates(t *testing.T) {
	host := newDesktopWorkspaceWindowHost(nil, fstest.MapFS{"index.html": {Data: []byte("<html></html>")}})
	host.openNativeWindow = func(workspaceWindowOpenSpec) error { return nil }
	host.focusNativeWindow = func(string) bool { return true }
	host.setNativeWindowTitle = func(string, string) {}
	host.setMainWindowTitle = func(string) {}
	host.closeAllNative = func() {}
	host.focusMainWindow = func() {}

	var mainThemes []string
	var secondaryThemes []string
	host.setMainWindowTheme = func(theme string) {
		mainThemes = append(mainThemes, theme)
	}
	host.setNativeWindowTheme = func(windowID, theme string) {
		secondaryThemes = append(secondaryThemes, windowID+":"+theme)
	}

	host.syncMainWindowState("", "BeefTV", "dark")
	host.syncMainWindowState("", "BeefTV", "dark")
	host.syncMainWindowState("", "BeefTV", "light")
	host.syncMainWindowState("", "BeefTV", "light")
	host.syncMainWindowState("", "BeefTV", "dark")
	if strings.Join(mainThemes, ",") != "dark,light,dark" {
		t.Fatalf("main themes = %v, want [dark light dark]", mainThemes)
	}

	host.openWindows["win-theme"] = &workspaceWindowEntry{
		windowID: "win-theme",
		canvasID: "theme-canvas",
		title:    "主题画布",
		theme:    "dark",
		sessions: make(map[string]struct{}),
	}
	host.canvasToWindow["theme-canvas"] = "win-theme"
	// Initial theme matches entry.theme ("dark"), so no redundant native update.
	host.updateWindowState("win-theme", "theme-canvas", "主题画布", "dark")
	host.updateWindowState("win-theme", "theme-canvas", "主题画布", "light")
	host.updateWindowState("win-theme", "theme-canvas", "主题画布", "light")
	host.updateWindowState("win-theme", "theme-canvas", "主题画布", "dark")
	wantSecondary := "win-theme:light,win-theme:dark"
	if strings.Join(secondaryThemes, ",") != wantSecondary {
		t.Fatalf("secondary themes = %v, want %q", secondaryThemes, wantSecondary)
	}
}
