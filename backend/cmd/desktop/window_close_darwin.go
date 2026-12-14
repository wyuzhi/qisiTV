//go:build darwin && cgo

package main

/*
#cgo CFLAGS: -x objective-c -fobjc-arc
#cgo LDFLAGS: -framework Foundation -framework Cocoa
#include <stdlib.h>

extern void beeftvInstallDarwinCloseHooks(void);
extern void beeftvDarwinHideMainWindow(void);
extern void beeftvDarwinShowMainWindow(void);
*/
import "C"

import (
	"context"
	"sync"
)

var (
	darwinCloseAppMu sync.RWMutex
	darwinCloseApp   *DesktopApp
)

func platformShowsFirstCloseNotice() bool {
	return false
}

func installPlatformCloseIntegration(app *DesktopApp) {
	darwinCloseAppMu.Lock()
	darwinCloseApp = app
	darwinCloseAppMu.Unlock()
	C.beeftvInstallDarwinCloseHooks()
}

func teardownPlatformCloseIntegration(app *DesktopApp) {
	darwinCloseAppMu.Lock()
	if darwinCloseApp == app {
		darwinCloseApp = nil
	}
	darwinCloseAppMu.Unlock()
}

func (a *DesktopApp) hideMainWindowToBackground(_ context.Context, _ bool) {
	C.beeftvDarwinHideMainWindow()
}

func revealPlatformMainWindow() {
	C.beeftvDarwinShowMainWindow()
}

//export beeftvDarwinMarkExplicitQuit
func beeftvDarwinMarkExplicitQuit() {
	darwinCloseAppMu.RLock()
	app := darwinCloseApp
	darwinCloseAppMu.RUnlock()
	if app != nil {
		app.markExplicitQuit()
	}
}
