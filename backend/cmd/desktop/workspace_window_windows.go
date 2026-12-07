//go:build windows

package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"

	"github.com/wailsapp/go-webview2/pkg/edge"
	"golang.org/x/sys/windows"
)

type windowsWorkspaceWindowPayload struct {
	WindowID      string `json:"windowId"`
	URL           string `json:"url"`
	AllowedOrigin string `json:"allowedOrigin"`
	Title         string `json:"title"`
	Theme         string `json:"theme"`
	DataDir       string `json:"dataDir"`
	CascadeIndex  int    `json:"cascadeIndex"`
}

type windowsWorkspaceCommand struct {
	Type  string `json:"type"` // "focus" | "title" | "theme"
	Title string `json:"title,omitempty"`
	Theme string `json:"theme,omitempty"`
}

type activeWindowsWorkspaceHelper struct {
	windowID string
	cmd      *exec.Cmd
	stdinMu  sync.Mutex
	stdin    io.WriteCloser
	dataDir  string
}

var (
	windowsWorkspaceMu        sync.Mutex
	windowsWorkspaceHelpers   = make(map[string]*activeWindowsWorkspaceHelper)
	windowsWorkspaceCascade   int
	windowsWorkspaceClosedGen uint64
)

var (
	workspaceDwmAPI           = windows.NewLazySystemDLL("dwmapi.dll")
	workspaceDwmSetWindowAttr = workspaceDwmAPI.NewProc("DwmSetWindowAttribute")
	workspaceShell32          = windows.NewLazySystemDLL("shell32.dll")
	workspaceShellExecuteW    = workspaceShell32.NewProc("ShellExecuteW")
	workspaceSetWindowTextW   = checkoutUser32.NewProc("SetWindowTextW")
	workspaceIsIconic         = checkoutUser32.NewProc("IsIconic")
)

const (
	winSWRestore          = 9
	dwmwaUseImmersiveDark = 20
	dwmwaCaptionColor     = 35
	dwmwaTextColor        = 36
	winWMMove             = 0x0003
	winWMSetFocus         = 0x0007
	winWMMoving           = 0x0216
	winWMDpiChanged       = 0x02E0
	winWSClipChildren     = 0x02000000
	winWSExControlParent  = 0x00010000
	winWSExAppWindow      = 0x00040000
	winWMAppFocus         = 0x8001
	winWMAppUpdateTitle   = 0x8002
	winWMAppUpdateTheme   = 0x8003
)

func openPlatformWorkspaceWindow(host *desktopWorkspaceWindowHost, spec workspaceWindowOpenSpec) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	tempDataDir, err := os.MkdirTemp(systemTempDir(), "beeftv-window-wv2-*")
	if err != nil {
		return err
	}

	windowsWorkspaceMu.Lock()
	cascadeIdx := windowsWorkspaceCascade
	windowsWorkspaceCascade++
	closedGen := windowsWorkspaceClosedGen
	windowsWorkspaceMu.Unlock()

	cmd := exec.Command(exe, workspaceWindowHelperFlag)
	stdinPipe, err := cmd.StdinPipe()
	if err != nil {
		removeDirWithRetry(tempDataDir)
		return err
	}
	stdoutPipe, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdinPipe.Close()
		removeDirWithRetry(tempDataDir)
		return err
	}
	if err := cmd.Start(); err != nil {
		_ = stdinPipe.Close()
		_ = stdoutPipe.Close()
		removeDirWithRetry(tempDataDir)
		return err
	}

	payloadBytes, err := json.Marshal(windowsWorkspaceWindowPayload{
		WindowID:      spec.WindowID,
		URL:           spec.URL,
		AllowedOrigin: spec.AllowedOrigin,
		Title:         spec.Title,
		Theme:         spec.Theme,
		DataDir:       tempDataDir,
		CascadeIndex:  cascadeIdx,
	})
	if err != nil {
		_ = stdinPipe.Close()
		_ = stdoutPipe.Close()
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		removeDirWithRetry(tempDataDir)
		return err
	}
	if _, err := stdinPipe.Write(append(payloadBytes, '\n')); err != nil {
		_ = stdinPipe.Close()
		_ = stdoutPipe.Close()
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		removeDirWithRetry(tempDataDir)
		return err
	}

	readyCh := make(chan error, 1)
	stdoutDone := make(chan struct{})
	go func() {
		defer close(stdoutDone)
		readySent := false
		scanner := bufio.NewScanner(stdoutPipe)
		for scanner.Scan() {
			line := strings.TrimSpace(scanner.Text())
			if line == "READY" && !readySent {
				readySent = true
				readyCh <- nil
				continue
			}
		}
		if !readySent {
			if scanErr := scanner.Err(); scanErr != nil {
				readyCh <- scanErr
			} else {
				readyCh <- errors.New("桌面新窗口初始化未完成")
			}
		}
	}()

	stopAndClean := func() {
		_ = stdinPipe.Close()
		_ = cmd.Process.Kill()
		<-stdoutDone
		_ = cmd.Wait()
		removeDirWithRetry(tempDataDir)
	}

	select {
	case readyErr := <-readyCh:
		if readyErr != nil {
			stopAndClean()
			return readyErr
		}
	case <-time.After(8 * time.Second):
		stopAndClean()
		return errors.New("桌面新窗口启动超时")
	}

	helper := &activeWindowsWorkspaceHelper{
		windowID: spec.WindowID,
		cmd:      cmd,
		stdin:    stdinPipe,
		dataDir:  tempDataDir,
	}
	windowsWorkspaceMu.Lock()
	if windowsWorkspaceClosedGen != closedGen {
		windowsWorkspaceMu.Unlock()
		_ = stdinPipe.Close()
		go func() {
			<-stdoutDone
			_ = cmd.Wait()
			removeDirWithRetry(tempDataDir)
		}()
		return errors.New("桌面新窗口已关闭")
	}
	windowsWorkspaceHelpers[spec.WindowID] = helper
	windowsWorkspaceMu.Unlock()

	go func() {
		<-stdoutDone
		_ = cmd.Wait()
		windowsWorkspaceMu.Lock()
		if windowsWorkspaceHelpers[spec.WindowID] == helper {
			delete(windowsWorkspaceHelpers, spec.WindowID)
		}
		windowsWorkspaceMu.Unlock()
		removeDirWithRetry(tempDataDir)
		if host != nil {
			host.onNativeWindowClosed(spec.WindowID)
		}
	}()
	return nil
}

func (h *activeWindowsWorkspaceHelper) sendCommand(cmd windowsWorkspaceCommand) bool {
	if h == nil {
		return false
	}
	encoded, err := json.Marshal(cmd)
	if err != nil {
		return false
	}
	h.stdinMu.Lock()
	defer h.stdinMu.Unlock()
	if h.stdin == nil {
		return false
	}
	_, err = h.stdin.Write(append(encoded, '\n'))
	return err == nil
}

func focusPlatformWorkspaceWindow(windowID string) bool {
	windowsWorkspaceMu.Lock()
	helper := windowsWorkspaceHelpers[windowID]
	windowsWorkspaceMu.Unlock()
	if helper == nil {
		return false
	}
	return helper.sendCommand(windowsWorkspaceCommand{Type: "focus"})
}

func setPlatformWorkspaceWindowTitle(windowID, title string) {
	windowsWorkspaceMu.Lock()
	helper := windowsWorkspaceHelpers[windowID]
	windowsWorkspaceMu.Unlock()
	if helper == nil {
		return
	}
	_ = helper.sendCommand(windowsWorkspaceCommand{Type: "title", Title: title})
}

func setPlatformWorkspaceWindowTheme(windowID, theme string) {
	windowsWorkspaceMu.Lock()
	helper := windowsWorkspaceHelpers[windowID]
	windowsWorkspaceMu.Unlock()
	if helper == nil {
		return
	}
	_ = helper.sendCommand(windowsWorkspaceCommand{Type: "theme", Theme: normalizeWorkspaceWindowTheme(theme)})
}

func setPlatformMainWindowTheme(_ bool) {}

func applyWindowsWorkspaceWindowTheme(hwnd uintptr, theme string, controller *edge.ICoreWebView2Controller) {
	isDark := !strings.EqualFold(strings.TrimSpace(theme), "light")
	if hwnd != 0 && workspaceDwmSetWindowAttr.Find() == nil {
		darkVal := int32(0)
		captionColor := uint32(0x00FFFFFF)
		textColor := uint32(0x001B1818)
		if isDark {
			darkVal = 1
			captionColor = 0x000A0A0A
			textColor = 0x00F5F4F4
		}
		_, _, _ = workspaceDwmSetWindowAttr.Call(hwnd, dwmwaUseImmersiveDark, uintptr(unsafe.Pointer(&darkVal)), unsafe.Sizeof(darkVal))
		_, _, _ = workspaceDwmSetWindowAttr.Call(hwnd, dwmwaCaptionColor, uintptr(unsafe.Pointer(&captionColor)), unsafe.Sizeof(captionColor))
		_, _, _ = workspaceDwmSetWindowAttr.Call(hwnd, dwmwaTextColor, uintptr(unsafe.Pointer(&textColor)), unsafe.Sizeof(textColor))
	}
	if controller != nil {
		if controller2 := controller.GetICoreWebView2Controller2(); controller2 != nil {
			bg := edge.COREWEBVIEW2_COLOR{A: 255, R: 255, G: 255, B: 255}
			if isDark {
				bg = edge.COREWEBVIEW2_COLOR{A: 255, R: 10, G: 10, B: 10}
			}
			_ = controller2.PutDefaultBackgroundColor(bg)
		}
	}
}

func closeAllPlatformWorkspaceWindows() {
	windowsWorkspaceMu.Lock()
	windowsWorkspaceClosedGen++
	helpers := make([]*activeWindowsWorkspaceHelper, 0, len(windowsWorkspaceHelpers))
	for _, h := range windowsWorkspaceHelpers {
		helpers = append(helpers, h)
	}
	clear(windowsWorkspaceHelpers)
	windowsWorkspaceMu.Unlock()

	for _, helper := range helpers {
		helper.stdinMu.Lock()
		if helper.stdin != nil {
			_ = helper.stdin.Close()
			helper.stdin = nil
		}
		helper.stdinMu.Unlock()
	}
}

func openPlatformExternalURL(rawURL, allowedOrigin string) error {
	if !isAllowedWorkspaceExternalURL(rawURL, allowedOrigin) {
		return errors.New("不支持打开该外部链接")
	}
	verb, err := windows.UTF16PtrFromString("open")
	if err != nil {
		return err
	}
	target, err := windows.UTF16PtrFromString(rawURL)
	if err != nil {
		return err
	}
	ret, _, _ := workspaceShellExecuteW.Call(0, uintptr(unsafe.Pointer(verb)), uintptr(unsafe.Pointer(target)), 0, 0, winSWShow)
	if ret <= 32 {
		return errors.New("无法在系统浏览器中打开链接")
	}
	return nil
}

func handleWorkspaceWindowHelperCommand(args []string) (bool, error) {
	if len(args) == 0 || args[0] != workspaceWindowHelperFlag {
		return false, nil
	}
	reader := bufio.NewReader(os.Stdin)
	line, err := reader.ReadBytes('\n')
	if err != nil && !errors.Is(err, io.EOF) {
		return true, err
	}
	var payload windowsWorkspaceWindowPayload
	if err := json.Unmarshal(line, &payload); err != nil {
		return true, err
	}
	if !isAllowedWorkspaceWindowNavigationURL(payload.URL, payload.AllowedOrigin) {
		return true, errors.New("invalid workspace window URL")
	}
	return true, runWindowsWorkspaceWindowHelper(payload, reader)
}

func scaledWorkspaceWindowSize() (int32, int32) {
	dpi := int32(96)
	if checkoutGetDpiForSystem.Find() == nil {
		if got, _, _ := checkoutGetDpiForSystem.Call(); got >= 96 && got <= 480 {
			dpi = int32(got)
		}
	}
	return (1320 * dpi) / 96, (880 * dpi) / 96
}

func runWindowsWorkspaceWindowHelper(payload windowsWorkspaceWindowPayload, stdinReader *bufio.Reader) error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	tempDataDir := strings.TrimSpace(payload.DataDir)
	if tempDataDir == "" {
		var err error
		tempDataDir, err = os.MkdirTemp("", "beeftv-window-wv2-*")
		if err != nil {
			return err
		}
	}
	// Always clean up the isolated temp WebView2 profile once the helper's
	// message loop exits and WebView2 releases file handles, even if the parent
	// app already exited.
	defer removeDirWithRetry(tempDataDir)

	hInstance, _, _ := checkoutGetModuleHandle.Call(0)
	className, err := windows.UTF16PtrFromString(fmt.Sprintf("BeefTVWorkspaceWindow-%d", os.Getpid()))
	if err != nil {
		return err
	}
	title := normalizeWorkspaceWindowTitle(payload.Title)
	windowTitle, err := windows.UTF16PtrFromString(title)
	if err != nil {
		return err
	}

	var chromium *edge.Chromium
	var closing atomic.Bool
	var initialShown atomic.Bool
	var controllerClosed bool
	var refreshingPresentation bool
	var pendingTitleMu sync.Mutex
	var pendingTitle string
	var pendingThemeMu sync.Mutex
	var pendingTheme string

	canUseController := func() *edge.ICoreWebView2Controller {
		if closing.Load() || controllerClosed || chromium == nil {
			return nil
		}
		return chromium.GetController()
	}

	focusWebView := func() {
		if refreshingPresentation {
			return
		}
		if controller := canUseController(); controller != nil {
			_ = controller.MoveFocus(edge.COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC)
		}
	}

	refreshWebViewPresentation := func(restoreFocus bool) {
		if refreshingPresentation {
			return
		}
		controller := canUseController()
		if controller == nil {
			return
		}
		refreshingPresentation = true
		defer func() {
			refreshingPresentation = false
		}()
		chromium.Resize()
		// Work around WebView2Feedback#1077: when the controller is created on an
		// initially hidden HWND and then shown via ShowWindow, WebView2 can leave
		// its compositor surface blank and omit its UIA tree until visibility is
		// toggled after the window is visible / navigation completes.
		_ = controller.PutIsVisible(false)
		_ = controller.PutIsVisible(true)
		_ = controller.NotifyParentWindowPositionChanged()
		if restoreFocus {
			_ = controller.MoveFocus(edge.COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC)
		}
	}

	wndProc := syscall.NewCallback(func(hwnd uintptr, msg uint32, wParam, lParam uintptr) uintptr {
		switch msg {
		case winWMSize:
			if canUseController() != nil {
				chromium.Resize()
			}
			return 0
		case winWMMove, winWMMoving:
			if controller := canUseController(); controller != nil {
				_ = controller.NotifyParentWindowPositionChanged()
			}
			ret, _, _ := checkoutDefWindowProc.Call(hwnd, uintptr(msg), wParam, lParam)
			return ret
		case winWMSetFocus:
			focusWebView()
			return 0
		case winWMDpiChanged:
			ret, _, _ := checkoutDefWindowProc.Call(hwnd, uintptr(msg), wParam, lParam)
			if controller := canUseController(); controller != nil {
				chromium.Resize()
				_ = controller.NotifyParentWindowPositionChanged()
			}
			return ret
		case winWMAppFocus:
			if closing.Load() || controllerClosed {
				return 0
			}
			if iconic, _, _ := workspaceIsIconic.Call(hwnd); iconic != 0 {
				_, _, _ = checkoutShowWindow.Call(hwnd, winSWRestore)
			} else {
				_, _, _ = checkoutShowWindow.Call(hwnd, winSWShow)
			}
			_, _, _ = checkoutSetForeground.Call(hwnd)
			focusWebView()
			return 0
		case winWMAppUpdateTitle:
			if closing.Load() || controllerClosed {
				return 0
			}
			pendingTitleMu.Lock()
			next := pendingTitle
			pendingTitleMu.Unlock()
			if next != "" {
				if ptr, convErr := windows.UTF16PtrFromString(next); convErr == nil {
					_, _, _ = workspaceSetWindowTextW.Call(hwnd, uintptr(unsafe.Pointer(ptr)))
				}
			}
			return 0
		case winWMAppUpdateTheme:
			if closing.Load() || controllerClosed {
				return 0
			}
			pendingThemeMu.Lock()
			nextTheme := pendingTheme
			pendingThemeMu.Unlock()
			if nextTheme != "" {
				applyWindowsWorkspaceWindowTheme(hwnd, nextTheme, canUseController())
			}
			return 0
		case winWMClose:
			closing.Store(true)
			if chromium != nil && !controllerClosed {
				controllerClosed = true
				chromium.ShuttingDown()
				comCloseController(chromium.GetController())
			}
			_, _, _ = checkoutDestroyWindow.Call(hwnd)
			return 0
		case winWMDestroy:
			_, _, _ = checkoutPostQuitMessage.Call(0)
			return 0
		default:
			ret, _, _ := checkoutDefWindowProc.Call(hwnd, uintptr(msg), wParam, lParam)
			return ret
		}
	})

	wc := winWndClassExW{
		cbSize:        uint32(unsafe.Sizeof(winWndClassExW{})),
		lpfnWndProc:   wndProc,
		hInstance:     hInstance,
		lpszClassName: className,
	}
	if atom, _, regErr := checkoutRegisterClassEx.Call(uintptr(unsafe.Pointer(&wc))); atom == 0 {
		return fmt.Errorf("register workspace window class: %w", regErr)
	}

	winWidth, winHeight := scaledWorkspaceWindowSize()
	screenW, _, _ := checkoutGetSystemMetric.Call(winSMCXScreen)
	screenH, _, _ := checkoutGetSystemMetric.Call(winSMCYScreen)
	if int32(screenW) > 0 && winWidth > int32(screenW)-60 {
		winWidth = int32(screenW) - 60
	}
	if int32(screenH) > 0 && winHeight > int32(screenH)-80 {
		winHeight = int32(screenH) - 80
	}
	offset := int32((payload.CascadeIndex%6)+1) * 32
	posX := (int32(screenW)-winWidth)/2 + offset
	posY := (int32(screenH)-winHeight)/2 + offset
	if posX < 24 || posX+winWidth > int32(screenW) {
		posX = 32 + int32((payload.CascadeIndex%5)*28)
	}
	if posY < 24 || posY+winHeight > int32(screenH) {
		posY = 32 + int32((payload.CascadeIndex%5)*28)
	}

	hwnd, _, createErr := checkoutCreateWindowEx.Call(
		winWSExControlParent|winWSExAppWindow,
		uintptr(unsafe.Pointer(className)),
		uintptr(unsafe.Pointer(windowTitle)),
		winWSOverlappedWindow|winWSClipChildren,
		uintptr(posX),
		uintptr(posY),
		uintptr(winWidth),
		uintptr(winHeight),
		0,
		0,
		hInstance,
		0,
	)
	if hwnd == 0 {
		return fmt.Errorf("create workspace window: %w", createErr)
	}

	applyWindowsWorkspaceWindowTheme(hwnd, payload.Theme, nil)

	chromium = edge.NewChromium()
	chromium.DataPath = tempDataDir
	chromium.NavigationCompletedCallback = func(_ *edge.ICoreWebView2, _ *edge.ICoreWebView2NavigationCompletedEventArgs) {
		if initialShown.CompareAndSwap(false, true) {
			refreshWebViewPresentation(true)
		}
	}
	if !chromium.Embed(hwnd) {
		_, _, _ = checkoutDestroyWindow.Call(hwnd)
		return errors.New("embed WebView2 workspace view failed")
	}

	controller := chromium.GetController()
	if controller == nil {
		_, _, _ = checkoutDestroyWindow.Call(hwnd)
		return errors.New("WebView2 controller unavailable")
	}
	applyWindowsWorkspaceWindowTheme(hwnd, payload.Theme, controller)
	webview, wvErr := controller.GetCoreWebView2()
	if wvErr != nil || webview == nil {
		comCloseController(controller)
		_, _, _ = checkoutDestroyWindow.Call(hwnd)
		return fmt.Errorf("acquire ICoreWebView2: %w", wvErr)
	}
	webviewObj := (*wv2COMObject)(unsafe.Pointer(webview))
	if webviewObj.vtbl == nil {
		comCloseController(controller)
		_, _, _ = checkoutDestroyWindow.Call(hwnd)
		return errors.New("WebView2 vtable unavailable")
	}

	navStartingHandler := newCOMEventHandler(func(_ *wv2COMObject, args *wv2COMObject) uintptr {
		uri, ok := comGetURI(args, wv2NavStartingSlotGetURI)
		if !ok {
			comPutBool(args, wv2NavStartingSlotPutCancel, true)
			return 0
		}
		if isAllowedWorkspaceWindowNavigationURL(uri, payload.AllowedOrigin) {
			return 0
		}
		comPutBool(args, wv2NavStartingSlotPutCancel, true)
		if isAllowedWorkspaceExternalURL(uri, payload.AllowedOrigin) {
			go func(target string) {
				_ = openPlatformExternalURL(target, payload.AllowedOrigin)
			}(uri)
		}
		return 0
	})
	var navStartingToken int64
	hrNav, _, _ := syscall.SyscallN(
		webviewObj.vtbl[wv2SlotAddNavigationStarting],
		uintptr(unsafe.Pointer(webviewObj)),
		uintptr(unsafe.Pointer(navStartingHandler)),
		uintptr(unsafe.Pointer(&navStartingToken)),
	)
	if windows.Handle(hrNav) != windows.S_OK {
		comCloseController(controller)
		_, _, _ = checkoutDestroyWindow.Call(hwnd)
		return fmt.Errorf("register WebView2 NavigationStarting failed: 0x%x", hrNav)
	}

	newWindowHandler := newCOMEventHandler(func(_ *wv2COMObject, args *wv2COMObject) uintptr {
		comPutBool(args, wv2NewWindowSlotPutHandled, true)
		uri, ok := comGetURI(args, wv2NewWindowSlotGetURI)
		if !ok {
			return 0
		}
		if isAllowedWorkspaceWindowNavigationURL(uri, payload.AllowedOrigin) {
			if !strings.HasPrefix(strings.ToLower(strings.TrimSpace(uri)), "blob:") {
				chromium.Navigate(uri)
			}
			return 0
		}
		if isAllowedWorkspaceExternalURL(uri, payload.AllowedOrigin) {
			go func(target string) {
				_ = openPlatformExternalURL(target, payload.AllowedOrigin)
			}(uri)
		}
		return 0
	})
	var newWindowToken int64
	hrNewWin, _, _ := syscall.SyscallN(
		webviewObj.vtbl[wv2SlotAddNewWindowRequested],
		uintptr(unsafe.Pointer(webviewObj)),
		uintptr(unsafe.Pointer(newWindowHandler)),
		uintptr(unsafe.Pointer(&newWindowToken)),
	)
	if windows.Handle(hrNewWin) != windows.S_OK {
		comCloseController(controller)
		_, _, _ = checkoutDestroyWindow.Call(hwnd)
		return fmt.Errorf("register WebView2 NewWindowRequested failed: 0x%x", hrNewWin)
	}
	defer runtime.KeepAlive(navStartingHandler)
	defer runtime.KeepAlive(newWindowHandler)

	// Read focus/title commands from parent stdin after WebView2 embeds; exit
	// cleanly whenever the parent closes stdin.
	go func() {
		scanner := bufio.NewScanner(stdinReader)
		for scanner.Scan() {
			var cmd windowsWorkspaceCommand
			if err := json.Unmarshal(scanner.Bytes(), &cmd); err != nil {
				continue
			}
			switch cmd.Type {
			case "focus":
				_, _, _ = checkoutPostMessage.Call(hwnd, winWMAppFocus, 0, 0)
			case "title":
				if cleanTitle := normalizeWorkspaceWindowTitle(cmd.Title); cleanTitle != "" {
					pendingTitleMu.Lock()
					pendingTitle = cleanTitle
					pendingTitleMu.Unlock()
					_, _, _ = checkoutPostMessage.Call(hwnd, winWMAppUpdateTitle, 0, 0)
				}
			case "theme":
				if cleanTheme := normalizeWorkspaceWindowTheme(cmd.Theme); cleanTheme != "" {
					pendingThemeMu.Lock()
					pendingTheme = cleanTheme
					pendingThemeMu.Unlock()
					_, _, _ = checkoutPostMessage.Call(hwnd, winWMAppUpdateTheme, 0, 0)
				}
			}
		}
		closing.Store(true)
		_, _, _ = checkoutPostMessage.Call(hwnd, winWMClose, 0, 0)
	}()

	chromium.Resize()
	chromium.Navigate(payload.URL)
	_, _, _ = checkoutShowWindow.Call(hwnd, winSWShow)
	_, _, _ = checkoutUpdateWindow.Call(hwnd)
	_, _, _ = checkoutSetForeground.Call(hwnd)
	refreshWebViewPresentation(true)

	_, _ = fmt.Fprintln(os.Stdout, "READY")

	var msg winMsg
	for {
		ret, _, _ := checkoutGetMessage.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
		if int32(ret) <= 0 {
			break
		}
		_, _, _ = checkoutTranslateMsg.Call(uintptr(unsafe.Pointer(&msg)))
		_, _, _ = checkoutDispatchMsg.Call(uintptr(unsafe.Pointer(&msg)))
	}
	return nil
}
