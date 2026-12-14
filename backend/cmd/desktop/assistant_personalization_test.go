package main

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

func TestOpenAssistantPersonalizationDirectoryCreatesAndOpens(t *testing.T) {
	dataDir := t.TempDir()
	app := newDesktopApp(dataDir)
	app.wailsCtx = context.Background()
	opened := ""
	app.openDirectory = func(path string) error {
		opened = path
		return nil
	}

	if err := app.OpenAssistantPersonalizationDirectory(); err != nil {
		t.Fatalf("OpenAssistantPersonalizationDirectory err = %v", err)
	}
	want := filepath.Join(dataDir, "assistant")
	if opened != want {
		t.Fatalf("opened = %q, want %q", opened, want)
	}
	if info, err := os.Stat(filepath.Join(want, "prompts")); err != nil || !info.IsDir() {
		t.Fatalf("expected prompts subdir created, err=%v", err)
	}
}
