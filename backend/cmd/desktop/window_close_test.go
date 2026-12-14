package main

import (
	"context"
	"testing"

	"infinite-canvas/backend/internal/workspacesettings"
)

func TestBeforeCloseDefaultsToTrayAndNotifiesOnlyOnceAcrossRestarts(t *testing.T) {
	dataDir := t.TempDir()
	app := newDesktopApp(dataDir)

	var hides []bool
	app.hideWindowFn = func(_ context.Context, firstTime bool) {
		hides = append(hides, firstTime)
	}

	if prevent := app.beforeClose(context.Background()); !prevent {
		t.Fatal("expected default closeWindowBehavior=tray to prevent quit and hide main window")
	}
	if prevent := app.beforeClose(context.Background()); !prevent {
		t.Fatal("expected second close with tray preference to also hide main window")
	}
	if len(hides) != 2 || !hides[0] || hides[1] {
		t.Fatalf("unexpected firstTime flags: %v, want [true false]", hides)
	}

	// Next launch against the same dataDir must remember the first-hide notice was already shown.
	restarted := newDesktopApp(dataDir)
	var restartedFirst bool
	restarted.hideWindowFn = func(_ context.Context, firstTime bool) {
		restartedFirst = firstTime
	}
	if prevent := restarted.beforeClose(context.Background()); !prevent {
		t.Fatal("expected restarted app to keep default tray behavior")
	}
	if restartedFirst {
		t.Fatal("expected restarted app not to repeat first-time close notice")
	}
}

func TestBeforeCloseHonorsQuitPreferenceAndExplicitQuitOverride(t *testing.T) {
	dataDir := t.TempDir()
	svc := workspacesettings.NewService(dataDir)
	quitVal := workspacesettings.CloseWindowBehaviorQuit
	if _, err := svc.Update(workspacesettings.Patch{CloseWindowBehavior: &quitVal}); err != nil {
		t.Fatalf("update quit preference: %v", err)
	}

	app := newDesktopApp(dataDir)
	hideCalls := 0
	app.hideWindowFn = func(_ context.Context, _ bool) {
		hideCalls++
	}
	if prevent := app.beforeClose(context.Background()); prevent {
		t.Fatal("expected closeWindowBehavior=quit to allow closing without preventing quit")
	}
	if hideCalls != 0 {
		t.Fatalf("expected 0 hide calls when behavior=quit, got %d", hideCalls)
	}

	// Switch back to tray, then verify explicit quit (Cmd+Q / tray Exit / auto-update restart) bypasses hide.
	trayVal := workspacesettings.CloseWindowBehaviorTray
	if _, err := svc.Update(workspacesettings.Patch{CloseWindowBehavior: &trayVal}); err != nil {
		t.Fatalf("update tray preference: %v", err)
	}
	quitCalled := 0
	app.quitWindowFn = func(_ context.Context) {
		quitCalled++
	}
	app.requestExplicitQuit()
	if quitCalled != 1 {
		t.Fatalf("expected requestExplicitQuit to trigger quit callback once, got %d", quitCalled)
	}
	if prevent := app.beforeClose(context.Background()); prevent {
		t.Fatal("expected explicit quit to bypass tray hide so Cmd+Q and auto-update restart always succeed")
	}
	if hideCalls != 0 {
		t.Fatalf("expected 0 hide calls during explicit quit, got %d", hideCalls)
	}
}

func TestDesktopAppOptionsWiresOnBeforeClose(t *testing.T) {
	app := newDesktopApp(t.TempDir())
	opts := desktopAppOptions(app)
	if opts.OnBeforeClose == nil {
		t.Fatal("expected desktopAppOptions to register OnBeforeClose")
	}
}
