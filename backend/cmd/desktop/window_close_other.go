//go:build (!darwin || !cgo) && !windows

package main

import (
	"context"

	wailsruntime "github.com/wailsapp/wails/v2/pkg/runtime"
)

func platformShowsFirstCloseNotice() bool {
	return false
}

func installPlatformCloseIntegration(_ *DesktopApp)  {}
func teardownPlatformCloseIntegration(_ *DesktopApp) {}

func (a *DesktopApp) hideMainWindowToBackground(ctx context.Context, _ bool) {
	if ctx != nil && ctx.Value("frontend") != nil {
		wailsruntime.WindowMinimise(ctx)
	}
}

func revealPlatformMainWindow() {}
