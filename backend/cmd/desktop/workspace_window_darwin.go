//go:build darwin && cgo

package main

/*
#cgo CFLAGS: -x objective-c -fobjc-arc
#cgo LDFLAGS: -framework Foundation -framework Cocoa -framework WebKit
#include <stdlib.h>

extern int beeftvOpenWorkspaceWindow(const char *windowID, const char *urlStr, const char *allowedOrigin, const char *titleStr, int isDark);
extern int beeftvFocusWorkspaceWindow(const char *windowID);
extern void beeftvSetWorkspaceWindowTitle(const char *windowID, const char *titleStr);
extern void beeftvSetWorkspaceWindowTheme(const char *windowID, int isDark);
extern void beeftvSetMainWindowTheme(int isDark);
extern void beeftvCloseAllWorkspaceWindows(void);
*/
import "C"

import (
	"errors"
	"strings"
	"sync"
	"unsafe"
)

var (
	darwinWorkspaceHostsMu sync.RWMutex
	darwinWorkspaceHosts   = make(map[string]*desktopWorkspaceWindowHost)
)

func handleWorkspaceWindowHelperCommand(args []string) (bool, error) {
	if len(args) > 0 && args[0] == workspaceWindowHelperFlag {
		return true, errors.New("当前平台不需要独立窗口辅助进程")
	}
	return false, nil
}

func openPlatformWorkspaceWindow(host *desktopWorkspaceWindowHost, spec workspaceWindowOpenSpec) error {
	darwinWorkspaceHostsMu.Lock()
	darwinWorkspaceHosts[spec.WindowID] = host
	darwinWorkspaceHostsMu.Unlock()

	cID := C.CString(spec.WindowID)
	cURL := C.CString(spec.URL)
	cOrigin := C.CString(spec.AllowedOrigin)
	cTitle := C.CString(spec.Title)
	defer C.free(unsafe.Pointer(cID))
	defer C.free(unsafe.Pointer(cURL))
	defer C.free(unsafe.Pointer(cOrigin))
	defer C.free(unsafe.Pointer(cTitle))

	isDark := C.int(1)
	if strings.EqualFold(spec.Theme, "light") {
		isDark = 0
	}
	if C.beeftvOpenWorkspaceWindow(cID, cURL, cOrigin, cTitle, isDark) == 0 {
		darwinWorkspaceHostsMu.Lock()
		delete(darwinWorkspaceHosts, spec.WindowID)
		darwinWorkspaceHostsMu.Unlock()
		return errors.New("无法创建桌面新窗口")
	}
	return nil
}

func focusPlatformWorkspaceWindow(windowID string) bool {
	if strings.TrimSpace(windowID) == "" {
		return false
	}
	cID := C.CString(windowID)
	defer C.free(unsafe.Pointer(cID))
	return C.beeftvFocusWorkspaceWindow(cID) != 0
}

func setPlatformWorkspaceWindowTitle(windowID, title string) {
	if strings.TrimSpace(windowID) == "" || strings.TrimSpace(title) == "" {
		return
	}
	cID := C.CString(windowID)
	cTitle := C.CString(title)
	defer C.free(unsafe.Pointer(cID))
	defer C.free(unsafe.Pointer(cTitle))
	C.beeftvSetWorkspaceWindowTitle(cID, cTitle)
}

func setPlatformWorkspaceWindowTheme(windowID, theme string) {
	if strings.TrimSpace(windowID) == "" {
		return
	}
	cID := C.CString(windowID)
	defer C.free(unsafe.Pointer(cID))
	isDark := C.int(1)
	if strings.EqualFold(strings.TrimSpace(theme), "light") {
		isDark = 0
	}
	C.beeftvSetWorkspaceWindowTheme(cID, isDark)
}

func setPlatformMainWindowTheme(isDark bool) {
	darkFlag := C.int(0)
	if isDark {
		darkFlag = 1
	}
	C.beeftvSetMainWindowTheme(darkFlag)
}

func closeAllPlatformWorkspaceWindows() {
	darwinWorkspaceHostsMu.Lock()
	clear(darwinWorkspaceHosts)
	darwinWorkspaceHostsMu.Unlock()
	C.beeftvCloseAllWorkspaceWindows()
}

//export beeftvWorkspaceNavigationAllowed
func beeftvWorkspaceNavigationAllowed(rawURL *C.char, allowedOrigin *C.char) C.int {
	if rawURL == nil || allowedOrigin == nil {
		return 0
	}
	if isAllowedWorkspaceWindowNavigationURL(C.GoString(rawURL), C.GoString(allowedOrigin)) {
		return 1
	}
	return 0
}

//export beeftvWorkspaceExternalURLAllowed
func beeftvWorkspaceExternalURLAllowed(rawURL *C.char, allowedOrigin *C.char) C.int {
	if rawURL == nil {
		return 0
	}
	origin := ""
	if allowedOrigin != nil {
		origin = C.GoString(allowedOrigin)
	}
	if isAllowedWorkspaceExternalURL(C.GoString(rawURL), origin) {
		return 1
	}
	return 0
}

//export beeftvWorkspaceWindowClosed
func beeftvWorkspaceWindowClosed(windowID *C.char) {
	if windowID == nil {
		return
	}
	id := C.GoString(windowID)
	go func() {
		darwinWorkspaceHostsMu.Lock()
		host := darwinWorkspaceHosts[id]
		delete(darwinWorkspaceHosts, id)
		darwinWorkspaceHostsMu.Unlock()
		if host != nil {
			host.onNativeWindowClosed(id)
		}
	}()
}
