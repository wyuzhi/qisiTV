package workspacesettings

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

func boolPtr(v bool) *bool       { return &v }
func stringPtr(v string) *string { return &v }
func intPtr(v int) *int          { return &v }

func TestServiceDefaultsPatchReloadAndBroadcast(t *testing.T) {
	dataDir := t.TempDir()
	downloadsDir := t.TempDir()
	customDir := t.TempDir()

	svc := NewService(dataDir)
	svc.SetDownloadsDirResolver(func() string { return downloadsDir })

	events, unsub := svc.Subscribe()
	defer unsub()

	initial, err := svc.Get()
	if err != nil {
		t.Fatalf("Get() err = %v", err)
	}
	if initial.Revision != 0 || initial.Preferences.Theme != "dark" || initial.Preferences.VideoDefaultAudio != "model" || initial.Preferences.AutoDownloadEnabled || initial.Preferences.TaskCompletionSoundPreset != "chime" || initial.Preferences.TaskCompletionSoundVolume != DefaultTaskCompletionSoundVolume {
		t.Fatalf("unexpected initial snapshot: %+v", initial)
	}
	wantDefault := filepath.Join(downloadsDir, DefaultAutoDownloadSubdirName)
	if initial.AutoDownload.Directory != wantDefault || !initial.AutoDownload.Available {
		t.Fatalf("unexpected default auto-download info: %+v", initial.AutoDownload)
	}

	updated, err := svc.Update(Patch{
		Theme:                     stringPtr("light"),
		TaskCompletionSound:       boolPtr(true),
		TaskCompletionSoundPreset: stringPtr("bell"),
		TaskCompletionSoundVolume: intPtr(45),
		VideoDefaultAudio:         stringPtr("on"),
		AutoDownloadEnabled:       boolPtr(true),
		AutoDownloadCustomDir:     stringPtr(customDir),
		CanvasMinimap:             boolPtr(true),
		CanvasSnapToGrid:          boolPtr(true),
		CanvasShowConnections:     boolPtr(false),
		CanvasWheelBehavior:       stringPtr("zoom"),
		CanvasAgentFollow:         boolPtr(false),
		CanvasMediaPerformance:    stringPtr("performance"),
	})
	if err != nil {
		t.Fatalf("Update() err = %v", err)
	}
	if updated.Revision != 1 || updated.Preferences.Theme != "light" || updated.Preferences.TaskCompletionSoundPreset != "bell" || updated.Preferences.TaskCompletionSoundVolume != 45 || updated.Preferences.VideoDefaultAudio != "on" || !updated.Preferences.AutoDownloadEnabled || updated.AutoDownload.Directory != customDir {
		t.Fatalf("unexpected updated snapshot: %+v", updated)
	}
	if _, err := svc.Update(Patch{TaskCompletionSoundPreset: stringPtr("invalid-tone")}); err == nil {
		t.Fatal("expected invalid taskCompletionSoundPreset to fail validation")
	}
	if _, err := svc.Update(Patch{TaskCompletionSoundVolume: intPtr(-1)}); err == nil {
		t.Fatal("expected negative taskCompletionSoundVolume to fail validation")
	}
	if _, err := svc.Update(Patch{TaskCompletionSoundVolume: intPtr(101)}); err == nil {
		t.Fatal("expected >100 taskCompletionSoundVolume to fail validation")
	}

	select {
	case ev := <-events:
		if ev.Kind != "settings.updated" || ev.Snapshot == nil || ev.Snapshot.Revision != 1 {
			t.Fatalf("unexpected broadcast event: %+v", ev)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for settings.updated event")
	}

	// Reload from disk in a fresh Service instance.
	reloadedSvc := NewService(dataDir)
	reloadedSvc.SetDownloadsDirResolver(func() string { return downloadsDir })
	reloaded, err := reloadedSvc.Get()
	if err != nil {
		t.Fatalf("reloaded Get() err = %v", err)
	}
	if reloaded.Revision != 1 || reloaded.Preferences != updated.Preferences {
		t.Fatalf("reloaded prefs mismatch:\ngot:  %+v\nwant: %+v", reloaded.Preferences, updated.Preferences)
	}

	// Clearing custom dir resets to default and removes legacy auto-download.json.
	reset, err := reloadedSvc.Update(Patch{AutoDownloadCustomDir: stringPtr("")})
	if err != nil {
		t.Fatalf("reset dir err = %v", err)
	}
	if reset.AutoDownload.CustomDirectory != "" || reset.AutoDownload.Directory != wantDefault {
		t.Fatalf("expected reset to default dir, got %+v", reset.AutoDownload)
	}
	if _, statErr := os.Stat(filepath.Join(dataDir, AutoDownloadConfigFileName)); !os.IsNotExist(statErr) {
		t.Fatalf("expected legacy auto-download.json removed, statErr=%v", statErr)
	}

	// Explicit 0 volume must persist as 0 across reload, while legacy JSON missing the field defaults to 80.
	if muted, err := reloadedSvc.Update(Patch{TaskCompletionSoundVolume: intPtr(0)}); err != nil || muted.Preferences.TaskCompletionSoundVolume != 0 {
		t.Fatalf("expected explicit 0 volume to persist, got snap=%+v err=%v", muted, err)
	}
	if afterMute, err := NewService(dataDir).Get(); err != nil || afterMute.Preferences.TaskCompletionSoundVolume != 0 {
		t.Fatalf("expected reloaded explicit 0 volume to stay 0, got snap=%+v err=%v", afterMute, err)
	}
	legacyDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(legacyDir, PreferencesFileName), []byte(`{"revision":2,"preferences":{"theme":"light","taskCompletionSound":true,"taskCompletionSoundPreset":"glass"}}`), 0o600); err != nil {
		t.Fatalf("write legacy prefs err = %v", err)
	}
	if legacySnap, err := NewService(legacyDir).Get(); err != nil || legacySnap.Preferences.TaskCompletionSoundVolume != DefaultTaskCompletionSoundVolume {
		t.Fatalf("expected legacy file missing taskCompletionSoundVolume to default to %d, got snap=%+v err=%v", DefaultTaskCompletionSoundVolume, legacySnap, err)
	}
}

func TestServiceImportsLegacyAutoDownloadJSON(t *testing.T) {
	dataDir := t.TempDir()
	customDir := t.TempDir()
	if err := WriteLegacyAutoDownloadCustomDir(dataDir, customDir); err != nil {
		t.Fatalf("WriteLegacyAutoDownloadCustomDir err = %v", err)
	}
	svc := NewService(dataDir)
	snap, err := svc.Get()
	if err != nil {
		t.Fatalf("Get() err = %v", err)
	}
	if snap.Preferences.AutoDownloadCustomDir != customDir || snap.AutoDownload.Directory != customDir {
		t.Fatalf("expected legacy custom dir %s, got %+v", customDir, snap.AutoDownload)
	}
	// Legacy auto-download.json must be removed once migrated so clearing customDir never resurrects it.
	if _, statErr := os.Stat(filepath.Join(dataDir, AutoDownloadConfigFileName)); !os.IsNotExist(statErr) {
		t.Fatalf("expected legacy auto-download.json removed after migration, statErr=%v", statErr)
	}
	if _, err := svc.SetAutoDownloadDirectory(""); err != nil {
		t.Fatalf("SetAutoDownloadDirectory('') err = %v", err)
	}
	reloaded, err := NewService(dataDir).Get()
	if err != nil {
		t.Fatalf("reloaded Get() err = %v", err)
	}
	if reloaded.Preferences.AutoDownloadCustomDir != "" {
		t.Fatalf("cleared custom dir must stay empty across restart, got %q", reloaded.Preferences.AutoDownloadCustomDir)
	}
}

func TestValidateAutoDownloadCustomDirectoryRejectsUnsafeTargets(t *testing.T) {
	dataDir := t.TempDir()
	nestedInsideData := filepath.Join(dataDir, "exports")
	if err := os.MkdirAll(nestedInsideData, 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := ValidateAutoDownloadCustomDirectory(dataDir, "relative/path"); err == nil {
		t.Fatal("expected error for relative path")
	}
	if _, err := ValidateAutoDownloadCustomDirectory(dataDir, dataDir); err == nil {
		t.Fatal("expected error for workspace data dir")
	}
	if _, err := ValidateAutoDownloadCustomDirectory(dataDir, nestedInsideData); err == nil {
		t.Fatal("expected error for nested workspace data dir")
	}
	if runtime.GOOS != "windows" {
		for _, forbidden := range []string{"/", "/etc"} {
			if _, statErr := os.Stat(forbidden); statErr == nil {
				if _, err := ValidateAutoDownloadCustomDirectory(dataDir, forbidden); err == nil {
					t.Fatalf("expected error for forbidden dir %s", forbidden)
				}
			}
		}
		// InspectAutoDownload and EnsureAutoDownloadRootDirectory must also reject root "/" even if hand-edited.
		if info := InspectAutoDownload(dataDir, t.TempDir(), "/"); info.Available {
			t.Fatalf("InspectAutoDownload must mark root '/' unavailable: %+v", info)
		}
		if _, err := EnsureAutoDownloadRootDirectory(dataDir, t.TempDir(), "/"); err == nil {
			t.Fatal("EnsureAutoDownloadRootDirectory must reject root '/'")
		}
		if runtime.GOOS == "darwin" {
			for _, caseVariant := range []string{"/library", "/system", "/ETC"} {
				if _, statErr := os.Stat(caseVariant); statErr == nil {
					if _, err := ValidateAutoDownloadCustomDirectory(dataDir, caseVariant); err == nil {
						t.Fatalf("expected case-insensitive rejection on darwin for %s", caseVariant)
					}
				}
			}
		}
		linkToWorkspace := filepath.Join(t.TempDir(), "ws-link")
		if err := os.Symlink(dataDir, linkToWorkspace); err == nil {
			if _, err := ValidateAutoDownloadCustomDirectory(dataDir, linkToWorkspace); err == nil {
				t.Fatal("expected error for symlink pointing into workspace data dir")
			}
		}
	}
}

func TestReleaseAutoDownloadRemovesFromFIFOList(t *testing.T) {
	svc := NewService(t.TempDir())
	if !svc.ClaimAutoDownload("task-1") {
		t.Fatal("first claim should succeed")
	}
	svc.ReleaseAutoDownload("task-1")
	if len(svc.autoDownloadList) != 0 {
		t.Fatalf("expected autoDownloadList empty after release, got %v", svc.autoDownloadList)
	}
	if !svc.ClaimAutoDownload("task-1") {
		t.Fatal("re-claim after release should succeed")
	}
}

func TestSaveAutoDownloadedFileOrganizesAndDeduplicates(t *testing.T) {
	rootDir := t.TempDir()
	write := func(payload string) func(string) error {
		return func(dest string) error {
			f, err := os.OpenFile(dest, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
			if err != nil {
				return err
			}
			defer f.Close()
			_, err = f.WriteString(payload)
			return err
		}
	}
	first, err := SaveAutoDownloadedFile(rootDir, "短剧/第一集:雨夜", "镜头1.mp4", 10, write("v1"))
	if err != nil {
		t.Fatalf("first save err = %v", err)
	}
	second, err := SaveAutoDownloadedFile(rootDir, "短剧/第一集:雨夜", "镜头1.mp4", 10, write("v2"))
	if err != nil {
		t.Fatalf("second save err = %v", err)
	}
	if first.SavedPath == second.SavedPath {
		t.Fatalf("expected unique paths, both were %s", first.SavedPath)
	}
	if filepath.Dir(first.SavedPath) != first.Directory || filepath.Dir(second.SavedPath) != first.Directory {
		t.Fatalf("expected same project dir, got %s vs %s", first.SavedPath, second.SavedPath)
	}
}

func TestServiceRejectsInvalidEnumValues(t *testing.T) {
	svc := NewService(t.TempDir())
	if _, err := svc.Update(Patch{Theme: stringPtr("neon")}); err == nil {
		t.Fatal("expected invalid theme error")
	}
	if _, err := svc.Update(Patch{VideoDefaultAudio: stringPtr("always")}); err == nil {
		t.Fatal("expected invalid videoDefaultAudio error")
	}
	if _, err := svc.Update(Patch{CanvasWheelBehavior: stringPtr("scroll")}); err == nil {
		t.Fatal("expected invalid canvasWheelBehavior error")
	}
	if _, err := svc.Update(Patch{CanvasMediaPerformance: stringPtr("ultra")}); err == nil {
		t.Fatal("expected invalid canvasMediaPerformance error")
	}
	if _, err := svc.Update(Patch{LocalWhisperBaseURL: stringPtr("https://public.example.com")}); err == nil {
		t.Fatal("expected public localWhisperBaseUrl to be rejected")
	}
	if _, err := svc.Update(Patch{LocalWhisperBaseURL: stringPtr("http://169.254.169.254")}); err == nil {
		t.Fatal("expected link-local metadata localWhisperBaseUrl to be rejected")
	}
	updated, err := svc.Update(Patch{LocalWhisperBaseURL: stringPtr("http://127.0.0.1:8178/")})
	if err != nil {
		t.Fatalf("valid localWhisperBaseUrl failed: %v", err)
	}
	if updated.Preferences.LocalWhisperBaseURL != "http://127.0.0.1:8178" || svc.LocalWhisperBaseURL() != "http://127.0.0.1:8178" {
		t.Fatalf("unexpected persisted localWhisperBaseUrl: %q", updated.Preferences.LocalWhisperBaseURL)
	}
	if !(FullUpdate{LocalWhisperBaseURL: stringPtr("http://127.0.0.1:8178")}).RequiresApproval() {
		t.Fatal("non-empty localWhisperBaseUrl update should require approval")
	}
	if (FullUpdate{LocalWhisperBaseURL: stringPtr("")}).RequiresApproval() {
		t.Fatal("clearing localWhisperBaseUrl should not require approval")
	}
}

func TestServiceIgnoresLegacyReversePromptFieldsOnDisk(t *testing.T) {
	dataDir := t.TempDir()
	raw := `{"revision":2,"preferences":{"theme":"light","taskCompletionSound":true,"taskCompletionSoundPreset":"glass","taskCompletionSoundVolume":70,"videoDefaultAudio":"on","canvasShowConnections":true,"canvasWheelBehavior":"zoom","canvasAgentFollow":true,"canvasMediaPerformance":"auto","imageReversePrompt":"legacy image","videoReversePrompt":"legacy video"}}`
	if err := os.WriteFile(filepath.Join(dataDir, PreferencesFileName), []byte(raw), 0o600); err != nil {
		t.Fatalf("write legacy prefs: %v", err)
	}
	svc := NewService(dataDir)
	snap, err := svc.Get()
	if err != nil {
		t.Fatalf("Get() with legacy fields err = %v", err)
	}
	if snap.Revision != 2 || snap.Preferences.Theme != "light" || snap.Preferences.VideoDefaultAudio != "on" || snap.Preferences.TaskWorkerConcurrency != DefaultTaskWorkerConcurrency {
		t.Fatalf("unexpected snapshot loaded from legacy prefs: %+v", snap)
	}
}

func TestServiceTaskWorkerConcurrencyValidationAndPersistence(t *testing.T) {
	dataDir := t.TempDir()
	svc := NewService(dataDir)
	if got := svc.TaskWorkerConcurrency(); got != DefaultTaskWorkerConcurrency {
		t.Fatalf("default TaskWorkerConcurrency = %d, want %d", got, DefaultTaskWorkerConcurrency)
	}
	for _, invalid := range []int{-5, 0, 101, 999} {
		v := invalid
		if _, err := svc.Update(Patch{TaskWorkerConcurrency: &v}); !errors.Is(err, ErrValidation) {
			t.Fatalf("expected ErrValidation for %d, got %v", invalid, err)
		}
	}
	v50 := 50
	snap, err := svc.Update(Patch{TaskWorkerConcurrency: &v50})
	if err != nil {
		t.Fatalf("update TaskWorkerConcurrency=50 failed: %v", err)
	}
	if snap.Preferences.TaskWorkerConcurrency != 50 || svc.TaskWorkerConcurrency() != 50 {
		t.Fatalf("persisted TaskWorkerConcurrency = %d / %d, want 50", snap.Preferences.TaskWorkerConcurrency, svc.TaskWorkerConcurrency())
	}
	// Reloading from disk keeps persisted value.
	reloaded := NewService(dataDir)
	if got := reloaded.TaskWorkerConcurrency(); got != 50 {
		t.Fatalf("reloaded TaskWorkerConcurrency = %d, want 50", got)
	}
}

func TestServiceCloudSyncConcurrencyDefaultValidationAndPersistence(t *testing.T) {
	dataDir := t.TempDir()
	svc := NewService(dataDir)
	if got := svc.CloudSyncConcurrency(); got != DefaultCloudSyncConcurrency {
		t.Fatalf("default CloudSyncConcurrency = %d, want %d", got, DefaultCloudSyncConcurrency)
	}
	for _, bad := range []int{0, -1, 13, 100} {
		v := bad
		if _, err := svc.Update(Patch{CloudSyncConcurrency: &v}); !errors.Is(err, ErrValidation) {
			t.Fatalf("CloudSyncConcurrency=%d should be rejected, got %v", bad, err)
		}
	}
	if svc.CloudSyncConcurrency() != DefaultCloudSyncConcurrency {
		t.Fatalf("rejected updates must not change the value, got %d", svc.CloudSyncConcurrency())
	}
	v := 10
	snap, err := svc.Update(Patch{CloudSyncConcurrency: &v})
	if err != nil {
		t.Fatalf("update CloudSyncConcurrency=10 failed: %v", err)
	}
	if snap.Preferences.CloudSyncConcurrency != 10 || svc.CloudSyncConcurrency() != 10 {
		t.Fatalf("persisted CloudSyncConcurrency = %d / %d, want 10", snap.Preferences.CloudSyncConcurrency, svc.CloudSyncConcurrency())
	}
	if got := NewService(dataDir).CloudSyncConcurrency(); got != 10 {
		t.Fatalf("reloaded CloudSyncConcurrency = %d, want 10", got)
	}
}

func TestServiceAutoDownloadUpdatesDefaultAndPersistence(t *testing.T) {
	dataDir := t.TempDir()
	// Legacy preference files missing autoDownloadUpdates must inherit default true.
	raw := `{"revision":3,"preferences":{"theme":"dark","taskCompletionSound":false}}`
	if err := os.WriteFile(filepath.Join(dataDir, PreferencesFileName), []byte(raw), 0o600); err != nil {
		t.Fatalf("write legacy prefs: %v", err)
	}
	svc := NewService(dataDir)
	snap, err := svc.Get()
	if err != nil {
		t.Fatalf("Get() err = %v", err)
	}
	if !snap.Preferences.AutoDownloadUpdates {
		t.Fatal("expected missing autoDownloadUpdates to inherit default true")
	}

	off := false
	updated, err := svc.Update(Patch{AutoDownloadUpdates: &off})
	if err != nil {
		t.Fatalf("Update(AutoDownloadUpdates=false) err = %v", err)
	}
	if updated.Preferences.AutoDownloadUpdates {
		t.Fatal("expected AutoDownloadUpdates to persist false")
	}
	reloaded, err := NewService(dataDir).Get()
	if err != nil {
		t.Fatalf("reloaded Get() err = %v", err)
	}
	if reloaded.Preferences.AutoDownloadUpdates {
		t.Fatal("expected reloaded AutoDownloadUpdates to remain false")
	}
}

func TestServiceCloseWindowBehaviorDefaultValidationAndPersistence(t *testing.T) {
	dataDir := t.TempDir()
	svc := NewService(dataDir)
	if got := svc.CloseWindowBehavior(); got != CloseWindowBehaviorTray {
		t.Fatalf("default CloseWindowBehavior = %q, want %q", got, CloseWindowBehaviorTray)
	}
	bad := "minimize_invalid"
	if _, err := svc.Update(Patch{CloseWindowBehavior: &bad}); !errors.Is(err, ErrValidation) {
		t.Fatalf("expected ErrValidation for invalid closeWindowBehavior, got %v", err)
	}
	quit := "QUIT"
	snap, err := svc.Update(Patch{CloseWindowBehavior: &quit})
	if err != nil {
		t.Fatalf("Update(CloseWindowBehavior=quit) err = %v", err)
	}
	if snap.Preferences.CloseWindowBehavior != CloseWindowBehaviorQuit || svc.CloseWindowBehavior() != CloseWindowBehaviorQuit {
		t.Fatalf("persisted CloseWindowBehavior = %q / %q, want %q", snap.Preferences.CloseWindowBehavior, svc.CloseWindowBehavior(), CloseWindowBehaviorQuit)
	}
	if got := NewService(dataDir).CloseWindowBehavior(); got != CloseWindowBehaviorQuit {
		t.Fatalf("reloaded CloseWindowBehavior = %q, want %q", got, CloseWindowBehaviorQuit)
	}
}
