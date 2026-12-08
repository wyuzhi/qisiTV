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

type windowsCheckoutWindowPayload struct {
	URL          string `json:"url"`
	Title        string `json:"title"`
	ReturnOrigin string `json:"returnOrigin"`
	DataDir      string `json:"dataDir"`
}

type activeWindowsCheckoutHelper struct {
	seq     uint64
	cmd     *exec.Cmd
	stdin   io.WriteCloser
	dataDir string
}

var (
	windowsCheckoutMu     sync.Mutex
	windowsCheckoutSeq    uint64
	windowsCheckoutHelper *activeWindowsCheckoutHelper
)

func removeDirWithRetry(dir string) {
	if strings.TrimSpace(dir) == "" {
		return
	}
	for attempt := 0; attempt < 6; attempt++ {
		if err := os.RemoveAll(dir); err == nil {
			return
		}
		time.Sleep(250 * time.Millisecond)
	}
}

func desktopCheckoutWindowHooks() (func(targetURL, title, returnOrigin string, onFailure func(string)) error, func()) {
	return openDesktopCheckoutWindow, closeDesktopCheckoutWindow
}

func openDesktopCheckoutWindow(targetURL, title, returnOrigin string, onFailure func(string)) error {
	trimmedURL := strings.TrimSpace(targetURL)
	trimmedOrigin := strings.TrimSpace(returnOrigin)
	if !isAllowedCheckoutPopupURL(trimmedURL, trimmedOrigin) {
		return errors.New("支付窗口地址无效")
	}
	if strings.TrimSpace(title) == "" {
		title = "账户充值"
	}
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	tempDataDir, err := os.MkdirTemp(systemTempDir(), "beeftv-checkout-wv2-*")
	if err != nil {
		return err
	}

	// Atomically supersede any previous checkout helper before starting the new one.
	windowsCheckoutMu.Lock()
	windowsCheckoutSeq++
	mySeq := windowsCheckoutSeq
	prevHelper := windowsCheckoutHelper
	windowsCheckoutHelper = nil
	windowsCheckoutMu.Unlock()
	if prevHelper != nil && prevHelper.stdin != nil {
		_ = prevHelper.stdin.Close()
	}

	cmd := exec.Command(exe, checkoutWindowHelperFlag)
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

	payloadBytes, err := json.Marshal(windowsCheckoutWindowPayload{
		URL:          trimmedURL,
		Title:        title,
		ReturnOrigin: trimmedOrigin,
		DataDir:      tempDataDir,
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
		var failureReported atomic.Bool
		scanner := bufio.NewScanner(stdoutPipe)
		for scanner.Scan() {
			line := strings.TrimSpace(scanner.Text())
			if line == "READY" && !readySent {
				readySent = true
				readyCh <- nil
				continue
			}
			if strings.HasPrefix(line, "FAILED:") && failureReported.CompareAndSwap(false, true) {
				reason := strings.TrimSpace(strings.TrimPrefix(line, "FAILED:"))
				if onFailure != nil {
					go onFailure(reason)
				}
			}
		}
		if !readySent {
			if scanErr := scanner.Err(); scanErr != nil {
				readyCh <- scanErr
			} else {
				readyCh <- errors.New("应用内支付窗口初始化未完成")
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
	case <-time.After(6 * time.Second):
		stopAndClean()
		return errors.New("应用内支付窗口启动超时")
	}

	helper := &activeWindowsCheckoutHelper{
		seq:     mySeq,
		cmd:     cmd,
		stdin:   stdinPipe,
		dataDir: tempDataDir,
	}
	superseded := false
	windowsCheckoutMu.Lock()
	if windowsCheckoutSeq == mySeq {
		windowsCheckoutHelper = helper
	} else {
		superseded = true
	}
	windowsCheckoutMu.Unlock()

	if superseded {
		_ = stdinPipe.Close()
		go func() {
			<-stdoutDone
			_ = cmd.Wait()
			removeDirWithRetry(tempDataDir)
		}()
		return errors.New("应用内支付窗口已关闭")
	}

	go func() {
		<-stdoutDone
		_ = cmd.Wait()
		windowsCheckoutMu.Lock()
		if windowsCheckoutHelper == helper {
			windowsCheckoutHelper = nil
		}
		windowsCheckoutMu.Unlock()
		removeDirWithRetry(tempDataDir)
	}()
	return nil
}

func closeDesktopCheckoutWindow() {
	windowsCheckoutMu.Lock()
	windowsCheckoutSeq++
	helper := windowsCheckoutHelper
	windowsCheckoutHelper = nil
	windowsCheckoutMu.Unlock()
	if helper == nil {
		return
	}
	if helper.stdin != nil {
		_ = helper.stdin.Close()
	}
}

func handleCheckoutWindowHelperCommand(args []string) (bool, error) {
	if len(args) == 0 || args[0] != checkoutWindowHelperFlag {
		return false, nil
	}
	reader := bufio.NewReader(os.Stdin)
	line, err := reader.ReadBytes('\n')
	if err != nil && !errors.Is(err, io.EOF) {
		return true, err
	}
	var payload windowsCheckoutWindowPayload
	if err := json.Unmarshal(line, &payload); err != nil {
		return true, err
	}
	if !isAllowedCheckoutPopupURL(payload.URL, payload.ReturnOrigin) {
		return true, errors.New("invalid checkout window URL")
	}
	return true, runWindowsCheckoutWindowHelper(payload, reader)
}

var (
	checkoutUser32          = windows.NewLazySystemDLL("user32.dll")
	checkoutKernel32        = windows.NewLazySystemDLL("kernel32.dll")
	checkoutOle32           = windows.NewLazySystemDLL("ole32.dll")
	checkoutRegisterClassEx = checkoutUser32.NewProc("RegisterClassExW")
	checkoutCreateWindowEx  = checkoutUser32.NewProc("CreateWindowExW")
	checkoutDefWindowProc   = checkoutUser32.NewProc("DefWindowProcW")
	checkoutShowWindow      = checkoutUser32.NewProc("ShowWindow")
	checkoutUpdateWindow    = checkoutUser32.NewProc("UpdateWindow")
	checkoutDestroyWindow   = checkoutUser32.NewProc("DestroyWindow")
	checkoutPostMessage     = checkoutUser32.NewProc("PostMessageW")
	checkoutPostQuitMessage = checkoutUser32.NewProc("PostQuitMessage")
	checkoutGetMessage      = checkoutUser32.NewProc("GetMessageW")
	checkoutTranslateMsg    = checkoutUser32.NewProc("TranslateMessage")
	checkoutDispatchMsg     = checkoutUser32.NewProc("DispatchMessageW")
	checkoutGetSystemMetric = checkoutUser32.NewProc("GetSystemMetrics")
	checkoutSetForeground   = checkoutUser32.NewProc("SetForegroundWindow")
	checkoutGetDpiForSystem = checkoutUser32.NewProc("GetDpiForSystem")
	checkoutGetModuleHandle = checkoutKernel32.NewProc("GetModuleHandleW")
	checkoutCoTaskMemFree   = checkoutOle32.NewProc("CoTaskMemFree")
)

const (
	winWMDestroy          = 0x0002
	winWMSize             = 0x0005
	winWMClose            = 0x0010
	winWSOverlappedWindow = 0x00CF0000
	winSWShow             = 5
	winSMCXScreen         = 0
	winSMCYScreen         = 1

	// WebView2 COM constants (Microsoft WebView2.h).
	wv2ErrorStatusOperationCanceled = 14
	wv2SlotAddNavigationStarting    = 7
	wv2SlotAddNewWindowRequested    = 44
	wv2ControllerSlotClose          = 24
	wv2NavStartingSlotGetURI        = 3
	wv2NavStartingSlotPutCancel     = 8
	wv2NewWindowSlotGetURI          = 3
	wv2NewWindowSlotPutHandled      = 6
	wv2NavCompletedSlotGetIsSuccess = 3
	wv2NavCompletedSlotGetWebError  = 4
)

type winWndClassExW struct {
	cbSize        uint32
	style         uint32
	lpfnWndProc   uintptr
	cbClsExtra    int32
	cbWndExtra    int32
	hInstance     uintptr
	hIcon         uintptr
	hCursor       uintptr
	hbrBackground uintptr
	lpszMenuName  *uint16
	lpszClassName *uint16
	hIconSm       uintptr
}

type winPoint struct {
	x, y int32
}

type winMsg struct {
	hwnd    uintptr
	message uint32
	wParam  uintptr
	lParam  uintptr
	time    uint32
	pt      winPoint
}

type wv2COMObject struct {
	vtbl *[64]uintptr
}

type comEventHandlerVtbl struct {
	QueryInterface uintptr
	AddRef         uintptr
	Release        uintptr
	Invoke         uintptr
}

type comEventHandler struct {
	vtbl *comEventHandlerVtbl
	fn   func(sender, args *wv2COMObject) uintptr
}

var sharedCOMEventHandlerVtbl = comEventHandlerVtbl{
	QueryInterface: syscall.NewCallback(func(this *comEventHandler, _ uintptr, ppv **comEventHandler) uintptr {
		if ppv != nil {
			*ppv = this
		}
		return 0 // S_OK
	}),
	AddRef:  syscall.NewCallback(func(_ *comEventHandler) uintptr { return 1 }),
	Release: syscall.NewCallback(func(_ *comEventHandler) uintptr { return 1 }),
	Invoke: syscall.NewCallback(func(this *comEventHandler, sender, args *wv2COMObject) uintptr {
		if this != nil && this.fn != nil {
			return this.fn(sender, args)
		}
		return 0
	}),
}

func newCOMEventHandler(fn func(sender, args *wv2COMObject) uintptr) *comEventHandler {
	return &comEventHandler{vtbl: &sharedCOMEventHandlerVtbl, fn: fn}
}

func comGetURI(args *wv2COMObject, slot int) (string, bool) {
	if args == nil || args.vtbl == nil {
		return "", false
	}
	var raw *uint16
	hr, _, _ := syscall.SyscallN(args.vtbl[slot], uintptr(unsafe.Pointer(args)), uintptr(unsafe.Pointer(&raw)))
	if windows.Handle(hr) != windows.S_OK || raw == nil {
		return "", false
	}
	defer checkoutCoTaskMemFree.Call(uintptr(unsafe.Pointer(raw)))
	return windows.UTF16PtrToString(raw), true
}

func comPutBool(args *wv2COMObject, slot int, value bool) {
	if args == nil || args.vtbl == nil {
		return
	}
	var flag uintptr
	if value {
		flag = 1
	}
	_, _, _ = syscall.SyscallN(args.vtbl[slot], uintptr(unsafe.Pointer(args)), flag)
}

func comGetNavigationCompletedStatus(args *edge.ICoreWebView2NavigationCompletedEventArgs) (isSuccess bool, webErrorStatus int32, ok bool) {
	if args == nil {
		return true, 0, false
	}
	obj := (*wv2COMObject)(unsafe.Pointer(args))
	if obj.vtbl == nil {
		return true, 0, false
	}
	var rawSuccess int32
	hr, _, _ := syscall.SyscallN(obj.vtbl[wv2NavCompletedSlotGetIsSuccess], uintptr(unsafe.Pointer(obj)), uintptr(unsafe.Pointer(&rawSuccess)))
	if windows.Handle(hr) != windows.S_OK {
		return true, 0, false
	}
	var rawErr int32
	_, _, _ = syscall.SyscallN(obj.vtbl[wv2NavCompletedSlotGetWebError], uintptr(unsafe.Pointer(obj)), uintptr(unsafe.Pointer(&rawErr)))
	return rawSuccess != 0, rawErr, true
}

func comCloseController(controller *edge.ICoreWebView2Controller) {
	if controller == nil {
		return
	}
	obj := (*wv2COMObject)(unsafe.Pointer(controller))
	if obj.vtbl == nil {
		return
	}
	_, _, _ = syscall.SyscallN(obj.vtbl[wv2ControllerSlotClose], uintptr(unsafe.Pointer(obj)))
}

func scaledCheckoutWindowSize() (int32, int32) {
	dpi := int32(96)
	if checkoutGetDpiForSystem.Find() == nil {
		if got, _, _ := checkoutGetDpiForSystem.Call(); got >= 96 && got <= 480 {
			dpi = int32(got)
		}
	}
	return (540 * dpi) / 96, (740 * dpi) / 96
}

func runWindowsCheckoutWindowHelper(payload windowsCheckoutWindowPayload, stdinReader *bufio.Reader) error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	tempDataDir := strings.TrimSpace(payload.DataDir)
	ownTempDir := false
	if tempDataDir == "" {
		var err error
		tempDataDir, err = os.MkdirTemp("", "beeftv-checkout-wv2-*")
		if err != nil {
			return err
		}
		ownTempDir = true
	}
	defer func() {
		if ownTempDir {
			removeDirWithRetry(tempDataDir)
		}
	}()

	hInstance, _, _ := checkoutGetModuleHandle.Call(0)
	className, err := windows.UTF16PtrFromString(fmt.Sprintf("BeefTVCheckoutWindow-%d", os.Getpid()))
	if err != nil {
		return err
	}
	title := strings.TrimSpace(payload.Title)
	if title == "" {
		title = "账户充值"
	}
	windowTitle, err := windows.UTF16PtrFromString(title)
	if err != nil {
		return err
	}

	var chromium *edge.Chromium
	var closing atomic.Bool
	var failedOnce atomic.Bool

	wndProc := syscall.NewCallback(func(hwnd uintptr, msg uint32, wParam, lParam uintptr) uintptr {
		switch msg {
		case winWMSize:
			if chromium != nil {
				chromium.Resize()
			}
			return 0
		case winWMClose:
			closing.Store(true)
			if chromium != nil {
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
		return fmt.Errorf("register checkout window class: %w", regErr)
	}

	winWidth, winHeight := scaledCheckoutWindowSize()
	screenW, _, _ := checkoutGetSystemMetric.Call(winSMCXScreen)
	screenH, _, _ := checkoutGetSystemMetric.Call(winSMCYScreen)
	posX := (int32(screenW) - winWidth) / 2
	posY := (int32(screenH) - winHeight) / 2
	if posX < 0 {
		posX = 40
	}
	if posY < 0 {
		posY = 40
	}

	hwnd, _, createErr := checkoutCreateWindowEx.Call(
		0,
		uintptr(unsafe.Pointer(className)),
		uintptr(unsafe.Pointer(windowTitle)),
		winWSOverlappedWindow,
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
		return fmt.Errorf("create checkout window: %w", createErr)
	}

	reportFailureAndClose := func(reason string) {
		if closing.Load() {
			return
		}
		if failedOnce.CompareAndSwap(false, true) {
			_, _ = fmt.Fprintf(os.Stdout, "FAILED:%s\n", strings.ReplaceAll(strings.TrimSpace(reason), "\n", " "))
		}
		_, _, _ = checkoutPostMessage.Call(hwnd, winWMClose, 0, 0)
	}

	// Close gracefully whenever the parent closes stdin (settlement, abandon, or app exit).
	go func() {
		_, _ = io.Copy(io.Discard, stdinReader)
		closing.Store(true)
		_, _, _ = checkoutPostMessage.Call(hwnd, winWMClose, 0, 0)
	}()

	chromium = edge.NewChromium()
	chromium.DataPath = tempDataDir
	chromium.SetGlobalPermission(edge.CoreWebView2PermissionStateDeny)
	chromium.ProcessFailedCallback = func(_ *edge.ICoreWebView2, _ *edge.ICoreWebView2ProcessFailedEventArgs) {
		reportFailureAndClose("应用内支付窗口异常退出，请点击「在系统浏览器中打开」完成付款。")
	}
	chromium.NavigationCompletedCallback = func(sender *edge.ICoreWebView2, args *edge.ICoreWebView2NavigationCompletedEventArgs) {
		if closing.Load() {
			return
		}
		if isSuccess, webErr, ok := comGetNavigationCompletedStatus(args); ok && !isSuccess {
			if webErr != wv2ErrorStatusOperationCanceled {
				reportFailureAndClose("应用内支付窗口加载失败，请点击「在系统浏览器中打开」完成付款。")
			}
			return
		}
		if sender == nil {
			return
		}
		src, srcErr := sender.GetSource()
		if srcErr != nil {
			reportFailureAndClose("应用内支付窗口状态校验失败，请点击「在系统浏览器中打开」完成付款。")
			return
		}
		if isCheckoutReturnURL(src, payload.ReturnOrigin) {
			closing.Store(true)
			_, _, _ = checkoutPostMessage.Call(hwnd, winWMClose, 0, 0)
			return
		}
		if !isAllowedCheckoutNavigationURL(src, payload.ReturnOrigin) {
			reportFailureAndClose("支付页面跳转到不受支持的地址，请点击「在系统浏览器中打开」完成付款。")
		}
	}

	if !chromium.Embed(hwnd) {
		_, _, _ = checkoutDestroyWindow.Call(hwnd)
		return errors.New("embed WebView2 checkout view failed")
	}

	// Register pre-navigation URL filter and popup handler BEFORE navigating.
	controller := chromium.GetController()
	if controller == nil {
		_, _, _ = checkoutDestroyWindow.Call(hwnd)
		return errors.New("WebView2 controller unavailable")
	}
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
		if isCheckoutReturnURL(uri, payload.ReturnOrigin) {
			closing.Store(true)
			comPutBool(args, wv2NavStartingSlotPutCancel, true)
			_, _, _ = checkoutPostMessage.Call(hwnd, winWMClose, 0, 0)
			return 0
		}
		if !isAllowedCheckoutNavigationURL(uri, payload.ReturnOrigin) {
			comPutBool(args, wv2NavStartingSlotPutCancel, true)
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
		// Always suppress unmanaged Edge popup windows; fold allowed HTTPS/3DS popups in-app.
		comPutBool(args, wv2NewWindowSlotPutHandled, true)
		uri, ok := comGetURI(args, wv2NewWindowSlotGetURI)
		if !ok {
			return 0
		}
		if isCheckoutReturnURL(uri, payload.ReturnOrigin) {
			closing.Store(true)
			_, _, _ = checkoutPostMessage.Call(hwnd, winWMClose, 0, 0)
			return 0
		}
		if isAllowedCheckoutPopupURL(uri, payload.ReturnOrigin) {
			chromium.Navigate(uri)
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

	chromium.Resize()
	chromium.Navigate(payload.URL)
	_, _, _ = checkoutShowWindow.Call(hwnd, winSWShow)
	_, _, _ = checkoutUpdateWindow.Call(hwnd)
	_, _, _ = checkoutSetForeground.Call(hwnd)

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
