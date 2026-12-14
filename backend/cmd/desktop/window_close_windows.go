//go:build windows

package main

import (
	"context"
	"os"
	"runtime"
	"sync"
	"syscall"
	"time"
	"unsafe"

	wailsruntime "github.com/wailsapp/wails/v2/pkg/runtime"
	"golang.org/x/sys/windows"
)

var (
	trayUser32              = windows.NewLazySystemDLL("user32.dll")
	trayShell32             = windows.NewLazySystemDLL("shell32.dll")
	trayKernel32            = windows.NewLazySystemDLL("kernel32.dll")
	trayGetModuleHandleW    = trayKernel32.NewProc("GetModuleHandleW")
	trayRegisterClassExW    = trayUser32.NewProc("RegisterClassExW")
	trayCreateWindowExW     = trayUser32.NewProc("CreateWindowExW")
	trayDestroyWindow       = trayUser32.NewProc("DestroyWindow")
	trayDefWindowProcW      = trayUser32.NewProc("DefWindowProcW")
	trayGetMessageW         = trayUser32.NewProc("GetMessageW")
	trayTranslateMessage    = trayUser32.NewProc("TranslateMessage")
	trayDispatchMessageW    = trayUser32.NewProc("DispatchMessageW")
	trayPostMessageW        = trayUser32.NewProc("PostMessageW")
	trayPostQuitMessage     = trayUser32.NewProc("PostQuitMessage")
	trayRegisterWindowMsgW  = trayUser32.NewProc("RegisterWindowMessageW")
	trayLoadIconW           = trayUser32.NewProc("LoadIconW")
	trayDestroyIcon         = trayUser32.NewProc("DestroyIcon")
	trayCreatePopupMenu     = trayUser32.NewProc("CreatePopupMenu")
	trayAppendMenuW         = trayUser32.NewProc("AppendMenuW")
	trayTrackPopupMenu      = trayUser32.NewProc("TrackPopupMenu")
	trayDestroyMenu         = trayUser32.NewProc("DestroyMenu")
	traySetForegroundWindow = trayUser32.NewProc("SetForegroundWindow")
	trayGetCursorPos        = trayUser32.NewProc("GetCursorPos")
	trayShellNotifyIconW    = trayShell32.NewProc("Shell_NotifyIconW")
	trayExtractIconExW      = trayShell32.NewProc("ExtractIconExW")
)

const (
	trayNIMAdd          = 0x00000000
	trayNIMModify       = 0x00000001
	trayNIMDelete       = 0x00000002
	trayNIFMessage      = 0x00000001
	trayNIFIcon         = 0x00000002
	trayNIFTip          = 0x00000004
	trayNIFInfo         = 0x00000010
	trayNIIFInfo        = 0x00000001
	trayWMNull          = 0x0000
	trayWMClose         = 0x0010
	trayWMDestroy       = 0x0002
	trayWMCancelMode    = 0x001F
	trayWMAppCallback   = 0x8000 + 1
	trayWMAppBalloon    = 0x8000 + 2
	trayWMLButtonUp     = 0x0202
	trayWMLButtonDblClk = 0x0203
	trayWMRButtonUp     = 0x0205
	trayWMContextMenu   = 0x007B
	trayMFString        = 0x00000000
	trayMFSeparator     = 0x00000800
	trayTPMReturnCmd    = 0x0100
	trayTPMNoNotify     = 0x0080
	trayTPMBottomAlign  = 0x0020
	trayTPMLeftAlign    = 0x0000
	trayIDIApplication  = 32512
	trayIconID          = 1
	trayCmdOpen         = 1001
	trayCmdUpdate       = 1002
	trayCmdQuit         = 1003
)

type winTrayWndClassExW struct {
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

type winTrayPoint struct {
	x int32
	y int32
}

type winTrayMsg struct {
	hwnd     uintptr
	message  uint32
	wParam   uintptr
	lParam   uintptr
	time     uint32
	pt       winTrayPoint
	lPrivate uint32
}

type winNotifyIconDataW struct {
	cbSize           uint32
	hWnd             uintptr
	uID              uint32
	uFlags           uint32
	uCallbackMessage uint32
	hIcon            uintptr
	szTip            [128]uint16
	dwState          uint32
	dwStateMask      uint32
	szInfo           [256]uint16
	uTimeoutOrVer    uint32
	szInfoTitle      [64]uint16
	dwInfoFlags      uint32
	guidItem         [16]byte
	hBalloonIcon     uintptr
}

type windowsTrayController struct {
	mu                 sync.Mutex
	app                *DesktopApp
	hwnd               uintptr
	icon               uintptr
	iconOwned          bool
	taskbarCreatedMsg  uint32
	pendingBalloonText string
	pendingBalloonHead string
	stopped            bool
	done               chan struct{}
}

var (
	winTrayMu     sync.Mutex
	winTrayActive *windowsTrayController
	winTrayProc   = syscall.NewCallback(windowsTrayWndProc)
)

func platformShowsFirstCloseNotice() bool {
	return true
}

func installPlatformCloseIntegration(app *DesktopApp) {
	if app == nil {
		return
	}
	winTrayMu.Lock()
	if winTrayActive != nil {
		winTrayMu.Unlock()
		return
	}
	ctrl := &windowsTrayController{
		app:  app,
		done: make(chan struct{}),
	}
	winTrayActive = ctrl
	winTrayMu.Unlock()

	go ctrl.run()
}

func teardownPlatformCloseIntegration(app *DesktopApp) {
	winTrayMu.Lock()
	ctrl := winTrayActive
	if ctrl != nil && (app == nil || ctrl.app == app) {
		winTrayActive = nil
	} else {
		ctrl = nil
	}
	winTrayMu.Unlock()
	if ctrl != nil {
		ctrl.stop()
	}
}

func (a *DesktopApp) hideMainWindowToBackground(ctx context.Context, firstTime bool) {
	if ctx != nil && ctx.Value("frontend") != nil {
		wailsruntime.WindowHide(ctx)
	}
	if firstTime {
		winTrayMu.Lock()
		ctrl := winTrayActive
		winTrayMu.Unlock()
		if ctrl != nil {
			ctrl.showBalloon(
				"BeefTV 已最小化到系统托盘",
				"后台生成与同步任务将继续运行。点击托盘图标可随时恢复，或在「设置 → 通用设置」修改关闭行为。",
			)
		}
	}
}

func revealPlatformMainWindow() {}

func (c *windowsTrayController) run() {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	defer close(c.done)

	hInstance, _, _ := trayGetModuleHandleW.Call(0)
	className, err := windows.UTF16PtrFromString("BeefTVDesktopTrayClass")
	if err != nil {
		return
	}
	windowTitle, err := windows.UTF16PtrFromString("BeefTV Tray")
	if err != nil {
		return
	}
	taskbarMsgName, _ := windows.UTF16PtrFromString("TaskbarCreated")
	taskbarMsg, _, _ := trayRegisterWindowMsgW.Call(uintptr(unsafe.Pointer(taskbarMsgName)))

	wc := winTrayWndClassExW{
		cbSize:        uint32(unsafe.Sizeof(winTrayWndClassExW{})),
		lpfnWndProc:   winTrayProc,
		hInstance:     hInstance,
		lpszClassName: className,
	}
	_, _, _ = trayRegisterClassExW.Call(uintptr(unsafe.Pointer(&wc)))

	hwnd, _, _ := trayCreateWindowExW.Call(
		0,
		uintptr(unsafe.Pointer(className)),
		uintptr(unsafe.Pointer(windowTitle)),
		0,
		0, 0, 0, 0,
		0, 0, hInstance, 0,
	)
	if hwnd == 0 {
		return
	}

	icon, owned := loadWindowsTrayIcon()

	c.mu.Lock()
	if c.stopped {
		c.mu.Unlock()
		_, _, _ = trayDestroyWindow.Call(hwnd)
		if owned && icon != 0 {
			_, _, _ = trayDestroyIcon.Call(icon)
		}
		return
	}
	c.hwnd = hwnd
	c.icon = icon
	c.iconOwned = owned
	c.taskbarCreatedMsg = uint32(taskbarMsg)
	c.mu.Unlock()

	c.addIconLockedState()

	var msg winTrayMsg
	for {
		ret, _, _ := trayGetMessageW.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
		if int32(ret) <= 0 {
			break
		}
		_, _, _ = trayTranslateMessage.Call(uintptr(unsafe.Pointer(&msg)))
		_, _, _ = trayDispatchMessageW.Call(uintptr(unsafe.Pointer(&msg)))
	}

	c.mu.Lock()
	if c.iconOwned && c.icon != 0 {
		_, _, _ = trayDestroyIcon.Call(c.icon)
		c.icon = 0
		c.iconOwned = false
	}
	c.hwnd = 0
	c.mu.Unlock()
}

func (c *windowsTrayController) stop() {
	c.mu.Lock()
	if c.stopped {
		c.mu.Unlock()
		return
	}
	c.stopped = true
	hwnd := c.hwnd
	c.mu.Unlock()
	if hwnd != 0 {
		// Dismiss any open TrackPopupMenu modal loop first so WM_CLOSE is processed promptly.
		_, _, _ = trayPostMessageW.Call(hwnd, trayWMCancelMode, 0, 0)
		ok, _, _ := trayPostMessageW.Call(hwnd, trayWMClose, 0, 0)
		if ok == 0 {
			deleteWindowsTrayIcon(hwnd)
			return
		}
		timer := time.NewTimer(2 * time.Second)
		defer timer.Stop()
		select {
		case <-c.done:
		case <-timer.C:
			deleteWindowsTrayIcon(hwnd)
		}
	}
}

func (c *windowsTrayController) showBalloon(title, body string) {
	c.mu.Lock()
	if c.stopped || c.hwnd == 0 {
		c.mu.Unlock()
		return
	}
	c.pendingBalloonHead = title
	c.pendingBalloonText = body
	hwnd := c.hwnd
	c.mu.Unlock()
	_, _, _ = trayPostMessageW.Call(hwnd, trayWMAppBalloon, 0, 0)
}

func (c *windowsTrayController) addIconLockedState() {
	c.mu.Lock()
	hwnd := c.hwnd
	icon := c.icon
	c.mu.Unlock()
	if hwnd == 0 {
		return
	}
	var nid winNotifyIconDataW
	nid.cbSize = uint32(unsafe.Sizeof(nid))
	nid.hWnd = hwnd
	nid.uID = trayIconID
	nid.uFlags = trayNIFMessage | trayNIFIcon | trayNIFTip
	nid.uCallbackMessage = trayWMAppCallback
	nid.hIcon = icon
	copyUTF16(nid.szTip[:], "BeefTV")
	_, _, _ = trayShellNotifyIconW.Call(trayNIMAdd, uintptr(unsafe.Pointer(&nid)))
}

func deleteWindowsTrayIcon(hwnd uintptr) {
	if hwnd == 0 {
		return
	}
	var nid winNotifyIconDataW
	nid.cbSize = uint32(unsafe.Sizeof(nid))
	nid.hWnd = hwnd
	nid.uID = trayIconID
	_, _, _ = trayShellNotifyIconW.Call(trayNIMDelete, uintptr(unsafe.Pointer(&nid)))
}

func (c *windowsTrayController) applyPendingBalloon() {
	c.mu.Lock()
	hwnd := c.hwnd
	icon := c.icon
	title := c.pendingBalloonHead
	body := c.pendingBalloonText
	c.pendingBalloonHead = ""
	c.pendingBalloonText = ""
	c.mu.Unlock()
	if hwnd == 0 || (title == "" && body == "") {
		return
	}
	var nid winNotifyIconDataW
	nid.cbSize = uint32(unsafe.Sizeof(nid))
	nid.hWnd = hwnd
	nid.uID = trayIconID
	nid.uFlags = trayNIFInfo | trayNIFIcon
	nid.hIcon = icon
	nid.dwInfoFlags = trayNIIFInfo
	copyUTF16(nid.szInfoTitle[:], title)
	copyUTF16(nid.szInfo[:], body)
	_, _, _ = trayShellNotifyIconW.Call(trayNIMModify, uintptr(unsafe.Pointer(&nid)))
}

func (c *windowsTrayController) showContextMenu(hwnd uintptr) {
	menu, _, _ := trayCreatePopupMenu.Call()
	if menu == 0 {
		return
	}
	defer trayDestroyMenu.Call(menu)

	appendTrayMenuItem(menu, trayMFString, trayCmdOpen, "打开 BeefTV")
	appendTrayMenuItem(menu, trayMFSeparator, 0, "")
	updateLabel := "检查更新"
	if c.app != nil && c.app.isUpdateReadyForTray() {
		updateLabel = "重启并更新"
	}
	appendTrayMenuItem(menu, trayMFString, trayCmdUpdate, updateLabel)
	appendTrayMenuItem(menu, trayMFSeparator, 0, "")
	appendTrayMenuItem(menu, trayMFString, trayCmdQuit, "退出 BeefTV")

	var pt winTrayPoint
	_, _, _ = trayGetCursorPos.Call(uintptr(unsafe.Pointer(&pt)))
	_, _, _ = traySetForegroundWindow.Call(hwnd)
	cmd, _, _ := trayTrackPopupMenu.Call(
		menu,
		trayTPMReturnCmd|trayTPMNoNotify|trayTPMBottomAlign|trayTPMLeftAlign,
		uintptr(pt.x),
		uintptr(pt.y),
		0,
		hwnd,
		0,
	)
	_, _, _ = trayPostMessageW.Call(hwnd, trayWMNull, 0, 0)

	switch cmd {
	case trayCmdOpen:
		if c.app != nil {
			go c.app.revealWindow()
		}
	case trayCmdUpdate:
		if c.app != nil {
			go c.app.handleTrayUpdateAction()
		}
	case trayCmdQuit:
		if c.app != nil {
			go c.app.requestExplicitQuit()
		}
	}
}

func appendTrayMenuItem(menu uintptr, flags uintptr, id uintptr, label string) {
	if flags == trayMFSeparator {
		_, _, _ = trayAppendMenuW.Call(menu, trayMFSeparator, 0, 0)
		return
	}
	ptr, err := windows.UTF16PtrFromString(label)
	if err != nil {
		return
	}
	_, _, _ = trayAppendMenuW.Call(menu, flags, id, uintptr(unsafe.Pointer(ptr)))
}

func windowsTrayWndProc(hwnd uintptr, msg uint32, wParam, lParam uintptr) uintptr {
	winTrayMu.Lock()
	ctrl := winTrayActive
	winTrayMu.Unlock()

	if ctrl != nil {
		ctrl.mu.Lock()
		taskbarMsg := ctrl.taskbarCreatedMsg
		ctrl.mu.Unlock()
		if taskbarMsg != 0 && msg == taskbarMsg {
			ctrl.addIconLockedState()
			return 0
		}
	}

	switch msg {
	case trayWMAppCallback:
		event := uint32(lParam & 0xFFFF)
		if ctrl != nil {
			switch event {
			case trayWMLButtonUp, trayWMLButtonDblClk:
				if ctrl.app != nil {
					go ctrl.app.revealWindow()
				}
			case trayWMRButtonUp, trayWMContextMenu:
				ctrl.showContextMenu(hwnd)
			}
		}
		return 0
	case trayWMAppBalloon:
		if ctrl != nil {
			ctrl.applyPendingBalloon()
		}
		return 0
	case trayWMClose:
		deleteWindowsTrayIcon(hwnd)
		_, _, _ = trayDestroyWindow.Call(hwnd)
		return 0
	case trayWMDestroy:
		deleteWindowsTrayIcon(hwnd)
		_, _, _ = trayPostQuitMessage.Call(0)
		return 0
	}
	ret, _, _ := trayDefWindowProcW.Call(hwnd, uintptr(msg), wParam, lParam)
	return ret
}

func loadWindowsTrayIcon() (uintptr, bool) {
	if exePath, err := os.Executable(); err == nil && exePath != "" {
		if exePtr, err := windows.UTF16PtrFromString(exePath); err == nil {
			var smallIcon uintptr
			count, _, _ := trayExtractIconExW.Call(
				uintptr(unsafe.Pointer(exePtr)),
				0,
				0,
				uintptr(unsafe.Pointer(&smallIcon)),
				1,
			)
			if count > 0 && smallIcon != 0 {
				return smallIcon, true
			}
		}
	}
	fallback, _, _ := trayLoadIconW.Call(0, trayIDIApplication)
	return fallback, false
}

func copyUTF16(dst []uint16, text string) {
	if len(dst) == 0 {
		return
	}
	encoded, err := windows.UTF16FromString(text)
	if err != nil {
		return
	}
	maxCopy := len(dst) - 1
	if len(encoded) <= maxCopy {
		copy(dst, encoded)
		return
	}
	copy(dst[:maxCopy], encoded[:maxCopy])
	dst[maxCopy] = 0
}
