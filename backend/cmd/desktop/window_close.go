package main

import (
	"context"
	"os"
	"path/filepath"
	"strings"

	"infinite-canvas/backend/internal/desktopupdate"
	"infinite-canvas/backend/internal/workspacesettings"

	wailsruntime "github.com/wailsapp/wails/v2/pkg/runtime"
)

const (
	firstCloseHideMarkerName   = ".close-to-tray-notified"
	trayCheckUpdateEventName   = "desktop:tray-check-update"
	trayInstallUpdateEventName = "desktop:tray-install-update"
)

func (a *DesktopApp) markExplicitQuit() {
	if a == nil {
		return
	}
	a.mu.Lock()
	a.explicitQuit = true
	a.mu.Unlock()
}

func (a *DesktopApp) isExplicitQuit() bool {
	if a == nil {
		return false
	}
	a.mu.RLock()
	explicit := a.explicitQuit
	a.mu.RUnlock()
	return explicit
}

func (a *DesktopApp) requestExplicitQuit() {
	if a == nil {
		return
	}
	a.markExplicitQuit()
	a.mu.RLock()
	ctx := a.wailsCtx
	quitFn := a.quitWindowFn
	a.mu.RUnlock()
	if quitFn != nil {
		quitFn(ctx)
		return
	}
	if ctx != nil && ctx.Value("frontend") != nil {
		wailsruntime.Quit(ctx)
	}
}

func (a *DesktopApp) resolveCloseWindowBehavior() string {
	if a == nil {
		return workspacesettings.CloseWindowBehaviorTray
	}
	a.mu.RLock()
	behaviorFn := a.closeBehaviorFn
	dataDir := strings.TrimSpace(a.dataDir)
	a.mu.RUnlock()
	if behaviorFn != nil {
		if normalized, ok := workspacesettings.NormalizeCloseWindowBehavior(behaviorFn()); ok {
			return normalized
		}
		return workspacesettings.CloseWindowBehaviorTray
	}
	if rt := a.runtime(); rt != nil && rt.WorkspaceSettings() != nil {
		return rt.WorkspaceSettings().CloseWindowBehavior()
	}
	if dataDir != "" {
		return workspacesettings.NewService(dataDir).CloseWindowBehavior()
	}
	return workspacesettings.CloseWindowBehaviorTray
}

func (a *DesktopApp) shouldMinimizeOnClose() bool {
	if a == nil || a.isExplicitQuit() {
		return false
	}
	return a.resolveCloseWindowBehavior() == workspacesettings.CloseWindowBehaviorTray
}

func (a *DesktopApp) claimFirstCloseHideNotice() bool {
	if a == nil {
		return false
	}
	a.mu.Lock()
	if a.firstHideNotified {
		a.mu.Unlock()
		return false
	}
	dataDir := strings.TrimSpace(a.dataDir)
	a.firstHideNotified = true
	a.mu.Unlock()

	if dataDir == "" {
		return true
	}
	markerPath := filepath.Join(filepath.Clean(dataDir), firstCloseHideMarkerName)
	file, err := os.OpenFile(markerPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		// Already notified in an earlier run (or non-writable dir).
		return false
	}
	_, _ = file.WriteString("1\n")
	_ = file.Close()
	return true
}

func (a *DesktopApp) beforeClose(ctx context.Context) bool {
	if !a.shouldMinimizeOnClose() {
		return false
	}
	a.mu.RLock()
	hideFn := a.hideWindowFn
	a.mu.RUnlock()
	if hideFn != nil {
		firstTime := a.claimFirstCloseHideNotice()
		hideFn(ctx, firstTime)
		return true
	}
	firstTime := false
	if platformShowsFirstCloseNotice() {
		firstTime = a.claimFirstCloseHideNotice()
	}
	a.hideMainWindowToBackground(ctx, firstTime)
	return true
}

func (a *DesktopApp) isUpdateReadyForTray() bool {
	if a == nil {
		return false
	}
	return a.updater().Status().Status == desktopupdate.StatusReady
}

func (a *DesktopApp) handleTrayUpdateAction() {
	if a == nil {
		return
	}
	a.revealWindow()
	a.mu.RLock()
	ctx := a.wailsCtx
	a.mu.RUnlock()
	if ctx == nil || ctx.Value("events") == nil || ctx.Value("frontend") == nil {
		return
	}
	if a.isUpdateReadyForTray() {
		wailsruntime.EventsEmit(ctx, trayInstallUpdateEventName)
		return
	}
	wailsruntime.EventsEmit(ctx, trayCheckUpdateEventName)
}
