package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"net"
	"net/http"
	"net/url"
	"path"
	"strings"
	"sync"
	"time"
)

const (
	workspaceWindowCookieName   = "beeftv_window_session"
	workspaceWindowBootstrapTTL = 30 * time.Second
	workspaceWindowMaxNonces    = 32
	workspaceWindowMaxBodyBytes = 32 << 10
)

type WorkspaceWindowOpenResult struct {
	Status   string `json:"status"` // "opened" | "focused" | "current"
	WindowID string `json:"windowId,omitempty"`
	CanvasID string `json:"canvasId,omitempty"`
}

type workspaceWindowOpenSpec struct {
	WindowID      string
	URL           string
	AllowedOrigin string
	Title         string
	Theme         string
}

type workspaceBootstrapNonce struct {
	nextPath  string
	theme     string
	windowID  string
	expiresAt time.Time
}

type workspaceWindowEntry struct {
	windowID string
	canvasID string
	title    string
	theme    string
	opening  bool
	sessions map[string]struct{}
}

type desktopWorkspaceWindowHost struct {
	app      *DesktopApp
	frontend fs.FS

	mu             sync.Mutex
	listener       net.Listener
	server         *http.Server
	cancelHTTP     context.CancelFunc
	hostPort       string
	origin         string
	closed         bool
	windowSeq      uint64
	preferredTheme string
	mainCanvasID   string
	mainTitle      string
	mainTheme      string
	nonces         map[string]workspaceBootstrapNonce
	sessions       map[string]string // sessionToken -> windowID
	openWindows    map[string]*workspaceWindowEntry
	canvasToWindow map[string]string // canvasID -> windowID

	openNativeWindow     func(spec workspaceWindowOpenSpec) error
	focusNativeWindow    func(windowID string) bool
	setNativeWindowTitle func(windowID, title string)
	setNativeWindowTheme func(windowID, theme string)
	setMainWindowTitle   func(title string)
	setMainWindowTheme   func(theme string)
	closeAllNative       func()
	focusMainWindow      func()
	now                  func() time.Time
}

var (
	workspaceWindowHostRegistryMu sync.Mutex
	workspaceWindowHostRegistry   = make(map[*DesktopApp]*desktopWorkspaceWindowHost)
)

func (a *DesktopApp) workspaceWindowHost() *desktopWorkspaceWindowHost {
	workspaceWindowHostRegistryMu.Lock()
	defer workspaceWindowHostRegistryMu.Unlock()
	if host := workspaceWindowHostRegistry[a]; host != nil {
		return host
	}
	sub, err := fs.Sub(assets, "frontend/dist")
	if err != nil {
		sub = assets
	}
	host := newDesktopWorkspaceWindowHost(a, sub)
	workspaceWindowHostRegistry[a] = host
	return host
}

func (a *DesktopApp) detachWorkspaceWindowHost() *desktopWorkspaceWindowHost {
	workspaceWindowHostRegistryMu.Lock()
	defer workspaceWindowHostRegistryMu.Unlock()
	host := workspaceWindowHostRegistry[a]
	delete(workspaceWindowHostRegistry, a)
	return host
}

func newDesktopWorkspaceWindowHost(app *DesktopApp, frontend fs.FS) *desktopWorkspaceWindowHost {
	host := &desktopWorkspaceWindowHost{
		app:            app,
		frontend:       frontend,
		preferredTheme: "dark",
		nonces:         make(map[string]workspaceBootstrapNonce),
		sessions:       make(map[string]string),
		openWindows:    make(map[string]*workspaceWindowEntry),
		canvasToWindow: make(map[string]string),
		now:            time.Now,
	}
	host.openNativeWindow = func(spec workspaceWindowOpenSpec) error {
		return openPlatformWorkspaceWindow(host, spec)
	}
	host.focusNativeWindow = focusPlatformWorkspaceWindow
	host.setNativeWindowTitle = setPlatformWorkspaceWindowTitle
	host.setNativeWindowTheme = setPlatformWorkspaceWindowTheme
	host.setMainWindowTitle = func(title string) {
		if app != nil {
			app.setMainWindowTitle(title)
		}
	}
	host.setMainWindowTheme = func(theme string) {
		if app != nil {
			app.setMainWindowTheme(theme)
		}
	}
	host.closeAllNative = closeAllPlatformWorkspaceWindows
	host.focusMainWindow = func() {
		if app != nil {
			app.revealWindow()
		}
	}
	return host
}

// OpenWorkspaceWindow opens a native secondary desktop window pointing at an
// internal workspace path (for example "/canvas/<id>" or "/"). Opening a
// canvas that is already active in another window focuses that window instead
// of creating a conflicting second writer.
func (a *DesktopApp) OpenWorkspaceWindow(targetPath, title, theme string) (WorkspaceWindowOpenResult, error) {
	return a.workspaceWindowHost().openWindow(targetPath, title, theme, false)
}

// SyncMainWindowState records the main Wails window's active canvas, title, and theme.
// Returns true if canvasID is already owned by another active secondary window
// (and focuses that owner window) so single-writer canvas ownership holds on
// in-window navigation as well as new-window creation.
func (a *DesktopApp) SyncMainWindowState(canvasID, title, theme string) bool {
	return a.workspaceWindowHost().syncMainWindowState(canvasID, title, theme)
}

func (a *DesktopApp) closeWorkspaceWindows() {
	if host := a.detachWorkspaceWindowHost(); host != nil {
		host.close()
	}
}

func randomWorkspaceToken() (string, error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf), nil
}

func (h *desktopWorkspaceWindowHost) ensureStartedLocked() (string, error) {
	if h.closed {
		return "", errWorkspaceWindowUnavailable
	}
	if h.server != nil && h.origin != "" {
		return h.origin, nil
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return "", err
	}
	hostPort := listener.Addr().String()
	httpCtx, cancelHTTP := context.WithCancel(context.Background())
	srv := &http.Server{
		Handler:           h.httpHandler(),
		ReadHeaderTimeout: 10 * time.Second,
		BaseContext:       func(net.Listener) context.Context { return httpCtx },
	}
	srv.RegisterOnShutdown(cancelHTTP)
	h.listener = listener
	h.server = srv
	h.cancelHTTP = cancelHTTP
	h.hostPort = hostPort
	h.origin = "http://" + hostPort
	go func() {
		if serveErr := srv.Serve(listener); serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
			log.Printf("桌面多窗口本地服务异常退出: %v", serveErr)
		}
	}()
	return h.origin, nil
}

func (h *desktopWorkspaceWindowHost) close() {
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return
	}
	h.closed = true
	srv := h.server
	ln := h.listener
	cancelHTTP := h.cancelHTTP
	h.server = nil
	h.listener = nil
	h.cancelHTTP = nil
	h.nonces = make(map[string]workspaceBootstrapNonce)
	h.sessions = make(map[string]string)
	h.openWindows = make(map[string]*workspaceWindowEntry)
	h.canvasToWindow = make(map[string]string)
	closeAll := h.closeAllNative
	h.mu.Unlock()

	if cancelHTTP != nil {
		cancelHTTP()
	}
	if closeAll != nil {
		closeAll()
	}
	if srv != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		if err := srv.Shutdown(ctx); err != nil {
			_ = srv.Close()
		}
		cancel()
	}
	if ln != nil {
		_ = ln.Close()
	}
}

func (h *desktopWorkspaceWindowHost) pruneExpiredNoncesLocked(now time.Time) {
	for token, item := range h.nonces {
		if !now.Before(item.expiresAt) {
			delete(h.nonces, token)
		}
	}
}

func (h *desktopWorkspaceWindowHost) openWindow(targetPath, rawTitle, rawTheme string, fromSecondary bool) (WorkspaceWindowOpenResult, error) {
	if h == nil || h.app == nil || h.app.runtime() == nil {
		return WorkspaceWindowOpenResult{}, errWorkspaceWindowUnavailable
	}
	cleanPath, canvasID, err := normalizeWorkspaceWindowTarget(targetPath)
	if err != nil {
		return WorkspaceWindowOpenResult{}, err
	}
	title := normalizeWorkspaceWindowTitle(rawTitle)

	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return WorkspaceWindowOpenResult{}, errWorkspaceWindowUnavailable
	}
	theme := h.preferredTheme
	if strings.TrimSpace(rawTheme) != "" {
		theme = normalizeWorkspaceWindowTheme(rawTheme)
		h.preferredTheme = theme
	}
	if theme == "" {
		theme = "dark"
	}

	// Deduplicate by canvasId so two windows never fight over the same canvas
	// autosave revision and single-writer durable Agent session lock.
	if canvasID != "" {
		if existingID, exists := h.canvasToWindow[canvasID]; exists {
			entry := h.openWindows[existingID]
			if entry != nil && entry.opening {
				// Window creation is already in flight; do not revoke its bootstrap nonce.
				h.mu.Unlock()
				return WorkspaceWindowOpenResult{Status: "focused", WindowID: existingID, CanvasID: canvasID}, nil
			}
			focusFn := h.focusNativeWindow
			h.mu.Unlock()
			if focusFn != nil && focusFn(existingID) {
				return WorkspaceWindowOpenResult{Status: "focused", WindowID: existingID, CanvasID: canvasID}, nil
			}
			// Native window disappeared before close callback ran; clean stale entry and continue.
			h.onNativeWindowClosed(existingID)
			h.mu.Lock()
			if h.closed {
				h.mu.Unlock()
				return WorkspaceWindowOpenResult{}, errWorkspaceWindowUnavailable
			}
		}
		if h.mainCanvasID != "" && h.mainCanvasID == canvasID {
			focusMain := h.focusMainWindow
			h.mu.Unlock()
			if fromSecondary {
				if focusMain != nil {
					focusMain()
				}
				return WorkspaceWindowOpenResult{Status: "focused", WindowID: "main", CanvasID: canvasID}, nil
			}
			return WorkspaceWindowOpenResult{Status: "current", WindowID: "main", CanvasID: canvasID}, nil
		}
	}

	if len(h.openWindows) >= maxWorkspaceWindows {
		h.mu.Unlock()
		return WorkspaceWindowOpenResult{}, errWorkspaceWindowLimitReached
	}

	origin, err := h.ensureStartedLocked()
	if err != nil {
		h.mu.Unlock()
		return WorkspaceWindowOpenResult{}, err
	}

	now := h.now()
	h.pruneExpiredNoncesLocked(now)
	if len(h.nonces) >= workspaceWindowMaxNonces {
		h.mu.Unlock()
		return WorkspaceWindowOpenResult{}, errors.New("打开新窗口过于频繁，请稍后再试")
	}

	nonce, err := randomWorkspaceToken()
	if err != nil {
		h.mu.Unlock()
		return WorkspaceWindowOpenResult{}, err
	}

	h.windowSeq++
	windowID := fmt.Sprintf("win-%d", h.windowSeq)
	entry := &workspaceWindowEntry{
		windowID: windowID,
		canvasID: canvasID,
		title:    title,
		theme:    theme,
		opening:  true,
		sessions: make(map[string]struct{}),
	}
	h.openWindows[windowID] = entry
	if canvasID != "" {
		h.canvasToWindow[canvasID] = windowID
	}
	h.nonces[nonce] = workspaceBootstrapNonce{
		nextPath:  cleanPath,
		theme:     theme,
		windowID:  windowID,
		expiresAt: now.Add(workspaceWindowBootstrapTTL),
	}
	openFn := h.openNativeWindow
	h.mu.Unlock()

	bootstrapURL := origin + "/__window/bootstrap?nonce=" + url.QueryEscape(nonce)
	if err := openFn(workspaceWindowOpenSpec{
		WindowID:      windowID,
		URL:           bootstrapURL,
		AllowedOrigin: origin,
		Title:         title,
		Theme:         theme,
	}); err != nil {
		h.rollbackWindowOpen(windowID, nonce)
		return WorkspaceWindowOpenResult{}, err
	}

	h.mu.Lock()
	if current := h.openWindows[windowID]; current != nil {
		current.opening = false
	}
	h.mu.Unlock()
	return WorkspaceWindowOpenResult{Status: "opened", WindowID: windowID, CanvasID: canvasID}, nil
}

func (h *desktopWorkspaceWindowHost) rollbackWindowOpen(windowID, nonce string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	delete(h.nonces, nonce)
	h.removeWindowLocked(windowID)
}

func (h *desktopWorkspaceWindowHost) onNativeWindowClosed(windowID string) {
	if h == nil || strings.TrimSpace(windowID) == "" {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	h.removeWindowLocked(windowID)
}

func (h *desktopWorkspaceWindowHost) removeWindowLocked(windowID string) {
	entry, ok := h.openWindows[windowID]
	if !ok {
		return
	}
	delete(h.openWindows, windowID)
	if entry.canvasID != "" && h.canvasToWindow[entry.canvasID] == windowID {
		delete(h.canvasToWindow, entry.canvasID)
	}
	for sessionToken := range entry.sessions {
		delete(h.sessions, sessionToken)
	}
	for nonce, item := range h.nonces {
		if item.windowID == windowID {
			delete(h.nonces, nonce)
		}
	}
}

func (h *desktopWorkspaceWindowHost) syncMainWindowState(rawCanvasID, rawTitle, rawTheme string) (focusedOwner bool) {
	canvasID := normalizeWorkspaceCanvasID(rawCanvasID)
	var nextTitle string
	var nextTheme string
	var setMainTitleFn func(string)
	var setMainThemeFn func(string)

	h.mu.Lock()
	if strings.TrimSpace(rawTheme) != "" {
		normalized := normalizeWorkspaceWindowTheme(rawTheme)
		h.preferredTheme = normalized
		if normalized != h.mainTheme {
			h.mainTheme = normalized
			nextTheme = normalized
			setMainThemeFn = h.setMainWindowTheme
		}
	}
	if canvasID != "" {
		if ownerID, exists := h.canvasToWindow[canvasID]; exists {
			entry := h.openWindows[ownerID]
			if entry != nil && entry.opening {
				h.mu.Unlock()
				if setMainThemeFn != nil && nextTheme != "" {
					setMainThemeFn(nextTheme)
				}
				return true
			}
			focusFn := h.focusNativeWindow
			h.mu.Unlock()
			if setMainThemeFn != nil && nextTheme != "" {
				setMainThemeFn(nextTheme)
			}
			if focusFn != nil && focusFn(ownerID) {
				return true
			}
			h.onNativeWindowClosed(ownerID)
			h.mu.Lock()
			setMainThemeFn = nil
		}
	}
	h.mainCanvasID = canvasID
	if strings.TrimSpace(rawTitle) != "" {
		nextTitle = normalizeWorkspaceWindowTitle(rawTitle)
	} else if canvasID == "" {
		nextTitle = "BeefTV"
	}
	if nextTitle != "" && nextTitle != h.mainTitle {
		h.mainTitle = nextTitle
		setMainTitleFn = h.setMainWindowTitle
	}
	h.mu.Unlock()

	if setMainThemeFn != nil && nextTheme != "" {
		setMainThemeFn(nextTheme)
	}
	if setMainTitleFn != nil && nextTitle != "" {
		setMainTitleFn(nextTitle)
	}
	return false
}

func (h *desktopWorkspaceWindowHost) updateWindowState(windowID, rawCanvasID, rawTitle, rawTheme string) (conflictOwner string) {
	canvasID := normalizeWorkspaceCanvasID(rawCanvasID)
	var nextTitle string
	var nextTheme string
	var setTitleFn func(string, string)
	var setThemeFn func(string, string)

	h.mu.Lock()
	entry, ok := h.openWindows[windowID]
	if !ok {
		h.mu.Unlock()
		return ""
	}
	if strings.TrimSpace(rawTheme) != "" {
		normalized := normalizeWorkspaceWindowTheme(rawTheme)
		h.preferredTheme = normalized
		if normalized != entry.theme {
			entry.theme = normalized
			nextTheme = normalized
			setThemeFn = h.setNativeWindowTheme
		}
	}
	if canvasID != "" && canvasID != entry.canvasID {
		// Enforce single-writer canvas ownership on in-window navigation.
		if h.mainCanvasID == canvasID {
			focusMain := h.focusMainWindow
			h.mu.Unlock()
			if setThemeFn != nil && nextTheme != "" {
				setThemeFn(windowID, nextTheme)
			}
			if focusMain != nil {
				focusMain()
			}
			return "main"
		}
		if ownerID, taken := h.canvasToWindow[canvasID]; taken && ownerID != windowID {
			ownerEntry := h.openWindows[ownerID]
			if ownerEntry != nil && ownerEntry.opening {
				h.mu.Unlock()
				if setThemeFn != nil && nextTheme != "" {
					setThemeFn(windowID, nextTheme)
				}
				return ownerID
			}
			focusFn := h.focusNativeWindow
			h.mu.Unlock()
			if setThemeFn != nil && nextTheme != "" {
				setThemeFn(windowID, nextTheme)
			}
			if focusFn != nil && focusFn(ownerID) {
				return ownerID
			}
			h.onNativeWindowClosed(ownerID)
			h.mu.Lock()
			setThemeFn = nil
			entry, ok = h.openWindows[windowID]
			if !ok {
				h.mu.Unlock()
				return ""
			}
		}
	}

	if entry.canvasID != canvasID {
		if entry.canvasID != "" && h.canvasToWindow[entry.canvasID] == windowID {
			delete(h.canvasToWindow, entry.canvasID)
		}
		entry.canvasID = canvasID
		if canvasID != "" {
			h.canvasToWindow[canvasID] = windowID
		}
	}
	if strings.TrimSpace(rawTitle) != "" {
		nextTitle = normalizeWorkspaceWindowTitle(rawTitle)
	} else if canvasID == "" {
		nextTitle = "BeefTV"
	}
	if nextTitle != "" && nextTitle != entry.title {
		entry.title = nextTitle
		setTitleFn = h.setNativeWindowTitle
	}
	h.mu.Unlock()

	if setThemeFn != nil && nextTheme != "" {
		setThemeFn(windowID, nextTheme)
	}
	if setTitleFn != nil && nextTitle != "" {
		setTitleFn(windowID, nextTitle)
	}
	return ""
}

func (h *desktopWorkspaceWindowHost) validateHostAndLoopback(r *http.Request) bool {
	if !isLoopbackRemoteAddr(r.RemoteAddr) {
		return false
	}
	h.mu.Lock()
	wantHost := h.hostPort
	h.mu.Unlock()
	return wantHost != "" && strings.EqualFold(strings.TrimSpace(r.Host), wantHost)
}

func (h *desktopWorkspaceWindowHost) authenticateWindowSession(r *http.Request) (windowID string, entryTheme string, ok bool) {
	cookie, err := r.Cookie(workspaceWindowCookieName)
	if err != nil || strings.TrimSpace(cookie.Value) == "" {
		return "", "", false
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return "", "", false
	}
	wid, exists := h.sessions[cookie.Value]
	if !exists {
		return "", "", false
	}
	entry, active := h.openWindows[wid]
	if !active {
		delete(h.sessions, cookie.Value)
		return "", "", false
	}
	return wid, entry.theme, true
}

func (h *desktopWorkspaceWindowHost) isTrustedSameOriginRequest(r *http.Request) bool {
	secFetch := strings.ToLower(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site")))
	if secFetch != "" && secFetch != "same-origin" {
		return false
	}
	origin := strings.TrimSpace(r.Header.Get("Origin"))
	if origin != "" {
		h.mu.Lock()
		wantOrigin := h.origin
		h.mu.Unlock()
		if !strings.EqualFold(origin, wantOrigin) {
			return false
		}
	}
	return true
}

func (h *desktopWorkspaceWindowHost) forwardBackendMedia(w http.ResponseWriter, r *http.Request, cleaned string) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead && r.Method != http.MethodOptions {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if !h.isTrustedSameOriginRequest(r) {
		writeUntrustedDesktopOrigin(w)
		return
	}
	rt := h.app.runtime()
	if rt == nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	request := r.Clone(r.Context())
	request.URL.Path = cleaned
	request.URL.RawPath = ""
	request.RemoteAddr = "127.0.0.1:0"
	if backendURL, parseErr := url.Parse(rt.BaseURL()); parseErr == nil && backendURL.Host != "" {
		request.Host = backendURL.Host
	} else {
		request.Host = "127.0.0.1"
	}
	for _, header := range []string{
		"Cookie",
		"X-Desktop-Token",
		"X-Beeftv-UI-Bootstrap",
		"X-Beeftv-Client",
		"X-Beeftv-Owner",
		"X-Beeftv-Agent-Turn",
		"X-Beeftv-Agent-Token",
	} {
		request.Header.Del(header)
	}
	rt.Handler().ServeHTTP(w, request)
}

func isWorkspaceSPARoute(cleaned string) bool {
	if cleaned == "/" {
		return true
	}
	for _, prefix := range []string{"/canvas", "/project", "/projects", "/assets", "/skills", "/plugins", "/create", "/launch", "/home", "/settings"} {
		if cleaned == prefix || strings.HasPrefix(cleaned, prefix+"/") {
			return true
		}
	}
	return false
}

func (h *desktopWorkspaceWindowHost) httpHandler() http.Handler {
	files := http.FileServer(http.FS(h.frontend))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Referrer-Policy", "no-referrer")

		if !h.validateHostAndLoopback(r) {
			writeWindowForbidden(w, "invalid_host")
			return
		}

		cleaned := path.Clean("/" + strings.TrimPrefix(r.URL.Path, "/"))
		if cleaned == "" {
			cleaned = "/"
		}

		if cleaned == "/__window/bootstrap" {
			h.handleBootstrap(w, r)
			return
		}

		// Forward process-scoped loopback media tickets before window-cookie auth:
		// AVFoundation / CoreMedia Range fetches on macOS nonPersistentDataStore do
		// not forward WKWebView cookies, and serveLoopbackMediaTicket authenticates
		// each stream via its single-resource high-entropy ticket + loopback check.
		if strings.HasPrefix(cleaned, "/media/") {
			h.forwardBackendMedia(w, r, cleaned)
			return
		}

		windowID, windowTheme, authed := h.authenticateWindowSession(r)
		if !authed {
			writeWindowForbidden(w, "window_session_required")
			return
		}

		switch cleaned {
		case "/__window/meta":
			h.handleWindowMeta(w, r, windowID, windowTheme)
			return
		case "/__window/open":
			h.handleWindowOpen(w, r)
			return
		case "/__window/state":
			h.handleWindowState(w, r, windowID)
			return
		}
		if strings.HasPrefix(cleaned, "/__window/") || strings.HasPrefix(cleaned, "/__desktop/") {
			http.NotFound(w, r)
			return
		}

		if strings.HasPrefix(cleaned, "/resources/") {
			cleaned = "/api" + cleaned
		}
		if cleaned == "/api" || strings.HasPrefix(cleaned, "/api/") {
			if !h.isTrustedSameOriginRequest(r) {
				writeUntrustedDesktopOrigin(w)
				return
			}
			rt := h.app.runtime()
			if rt == nil {
				writeWindowJSON(w, http.StatusServiceUnavailable, map[string]any{
					"code":   http.StatusServiceUnavailable,
					"data":   nil,
					"msg":    "本地工作区尚未就绪",
					"reason": "workspace_unavailable",
				})
				return
			}
			request := r.Clone(r.Context())
			request.URL.Path = cleaned
			if strings.Contains(r.URL.Path, "..") {
				request.URL.RawPath = ""
			}
			request.RemoteAddr = "127.0.0.1:0"
			if backendURL, parseErr := url.Parse(rt.BaseURL()); parseErr == nil && backendURL.Host != "" {
				request.Host = backendURL.Host
			} else {
				request.Host = "127.0.0.1"
			}
			for _, header := range []string{
				"Cookie",
				"X-Desktop-Token",
				"X-Beeftv-UI-Bootstrap",
				"X-Beeftv-Client",
				"X-Beeftv-Owner",
				"X-Beeftv-Agent-Turn",
				"X-Beeftv-Agent-Token",
			} {
				request.Header.Del(header)
			}
			request.Header.Set("Origin", "wails://wails")
			request.Header.Set("X-Desktop-Token", rt.LaunchToken())
			if uiToken := rt.UIBootstrapToken(); uiToken != "" {
				request.Header.Set("X-Beeftv-UI-Bootstrap", uiToken)
			}
			rt.Handler().ServeHTTP(w, request)
			return
		}

		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		request := r.Clone(r.Context())
		request.URL.Path = cleaned
		request.URL.RawPath = ""
		name := strings.TrimPrefix(cleaned, "/")
		if name == "." || name == "" {
			name = "index.html"
		}
		if info, err := fs.Stat(h.frontend, name); err != nil || info.IsDir() {
			if !isWorkspaceSPARoute(cleaned) && path.Ext(name) != "" {
				http.NotFound(w, request)
				return
			}
			request.URL.Path = "/"
			w.Header().Set("Cache-Control", "no-store")
		} else if name == "index.html" {
			w.Header().Set("Cache-Control", "no-store")
		}
		files.ServeHTTP(w, request)
	})
}

func (h *desktopWorkspaceWindowHost) handleBootstrap(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	nonce := strings.TrimSpace(r.URL.Query().Get("nonce"))
	if nonce == "" {
		writeWindowForbidden(w, "invalid_bootstrap_nonce")
		return
	}
	h.mu.Lock()
	now := h.now()
	h.pruneExpiredNoncesLocked(now)
	item, ok := h.nonces[nonce]
	if ok {
		delete(h.nonces, nonce)
	}
	if !ok || !now.Before(item.expiresAt) || h.closed {
		h.mu.Unlock()
		writeWindowForbidden(w, "invalid_bootstrap_nonce")
		return
	}
	entry, active := h.openWindows[item.windowID]
	if !active {
		h.mu.Unlock()
		writeWindowForbidden(w, "window_closed")
		return
	}
	sessionToken, err := randomWorkspaceToken()
	if err != nil {
		h.mu.Unlock()
		http.Error(w, "session error", http.StatusInternalServerError)
		return
	}
	h.sessions[sessionToken] = item.windowID
	entry.sessions[sessionToken] = struct{}{}
	h.mu.Unlock()

	http.SetCookie(w, &http.Cookie{
		Name:     workspaceWindowCookieName,
		Value:    sessionToken,
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteStrictMode,
	})
	w.Header().Set("Cache-Control", "no-store")
	http.Redirect(w, r, item.nextPath, http.StatusSeeOther)
}

func (h *desktopWorkspaceWindowHost) handleWindowMeta(w http.ResponseWriter, r *http.Request, windowID, theme string) {
	if r.Method != http.MethodGet {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if !h.isTrustedSameOriginRequest(r) {
		writeUntrustedDesktopOrigin(w)
		return
	}
	writeWindowJSON(w, http.StatusOK, map[string]any{
		"isSecondaryWindow": true,
		"windowId":          windowID,
		"theme":             theme,
	})
}

func (h *desktopWorkspaceWindowHost) handleWindowOpen(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if !h.isTrustedSameOriginRequest(r) || r.Header.Get("X-Beeftv-Window-Bridge") != "1" {
		writeUntrustedDesktopOrigin(w)
		return
	}
	var payload struct {
		Path  string `json:"path"`
		Title string `json:"title"`
		Theme string `json:"theme"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, workspaceWindowMaxBodyBytes)).Decode(&payload); err != nil {
		writeWindowJSON(w, http.StatusBadRequest, map[string]any{
			"code":   http.StatusBadRequest,
			"msg":    "打开窗口参数无效",
			"reason": "invalid_request",
		})
		return
	}
	result, err := h.openWindow(payload.Path, payload.Title, payload.Theme, true)
	if err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, errWorkspaceWindowLimitReached) {
			status = http.StatusTooManyRequests
		} else if errors.Is(err, errWorkspaceWindowUnavailable) {
			status = http.StatusServiceUnavailable
		}
		writeWindowJSON(w, status, map[string]any{
			"code":   status,
			"msg":    err.Error(),
			"reason": "workspace_window_open_failed",
		})
		return
	}
	writeWindowJSON(w, http.StatusOK, map[string]any{
		"code": 0,
		"data": result,
	})
}

func (h *desktopWorkspaceWindowHost) handleWindowState(w http.ResponseWriter, r *http.Request, windowID string) {
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if !h.isTrustedSameOriginRequest(r) || r.Header.Get("X-Beeftv-Window-Bridge") != "1" {
		writeUntrustedDesktopOrigin(w)
		return
	}
	var payload struct {
		CanvasID string `json:"canvasId"`
		Title    string `json:"title"`
		Theme    string `json:"theme"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, workspaceWindowMaxBodyBytes)).Decode(&payload); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	if conflictOwner := h.updateWindowState(windowID, payload.CanvasID, payload.Title, payload.Theme); conflictOwner != "" {
		writeWindowJSON(w, http.StatusConflict, map[string]any{
			"code":   http.StatusConflict,
			"msg":    "该项目已在另一窗口中打开，已为你切到对应窗口",
			"reason": "canvas_open_in_other_window",
			"data":   map[string]any{"ownerWindowId": conflictOwner},
		})
		return
	}
	writeWindowJSON(w, http.StatusOK, map[string]any{"code": 0})
}

func writeWindowJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeWindowForbidden(w http.ResponseWriter, reason string) {
	writeWindowJSON(w, http.StatusForbidden, map[string]any{
		"code":   http.StatusForbidden,
		"data":   nil,
		"msg":    "窗口会话无效或已过期，请从 BeefTV 主窗口重新打开",
		"reason": reason,
	})
}

func isLoopbackRemoteAddr(remoteAddr string) bool {
	host, _, err := net.SplitHostPort(strings.TrimSpace(remoteAddr))
	if err != nil {
		host = strings.TrimSpace(remoteAddr)
	}
	ip := net.ParseIP(strings.Trim(host, "[]"))
	return ip != nil && ip.IsLoopback()
}
