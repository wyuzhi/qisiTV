package bootstrap

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/workspacesettings"
)

func TestBackgroundAutoDownloadSavesDeliveredVideoWithoutOpenCanvas(t *testing.T) {
	dataDir := t.TempDir()
	exportDir := t.TempDir()

	rt, err := Open(context.Background(), Config{
		Profile:     ProfileDesktop,
		DataDir:     dataDir,
		ListenAddr:  "127.0.0.1:0",
		AutoMigrate: true,
	})
	if err != nil {
		t.Fatalf("Open runtime: %v", err)
	}
	defer func() { _ = rt.Close(context.Background()) }()

	enabled := true
	if _, err := rt.WorkspaceSettings().Update(workspacesettings.Patch{
		AutoDownloadEnabled:   &enabled,
		AutoDownloadCustomDir: &exportDir,
	}); err != nil {
		t.Fatalf("enable auto-download: %v", err)
	}

	owner, err := rt.service.LocalWorkspaceOwner()
	if err != nil {
		t.Fatal(err)
	}

	// Seed a canvas project and owned video resource on local disk.
	project := &model.CanvasProject{
		ID:          "canvas-autodl-1",
		UserID:      owner.ID,
		Title:       "雨夜短片",
		PayloadJSON: `{"nodes":[{"id":"vid-node-1","type":"video","title":"第一镜雨夜"}]}`,
		Revision:    1,
	}
	if err := rt.db.Create(project).Error; err != nil {
		t.Fatalf("create canvas project: %v", err)
	}

	resDir := filepath.Join(dataDir, "resources", owner.ID)
	if err := os.MkdirAll(resDir, 0o755); err != nil {
		t.Fatal(err)
	}
	relKey := filepath.ToSlash(filepath.Join(owner.ID, "res-vid-1.mp4"))
	videoPayload := []byte("fake-mp4-binary-payload-beeftv")
	if err := os.WriteFile(filepath.Join(dataDir, "resources", filepath.FromSlash(relKey)), videoPayload, 0o600); err != nil {
		t.Fatal(err)
	}
	res := &model.Resource{
		ID:        "res-vid-1",
		UserID:    owner.ID,
		Kind:      "video",
		Status:    model.ResourceStatusReady,
		Provider:  "local",
		ObjectKey: relKey,
		MimeType:  "video/mp4",
		Size:      int64(len(videoPayload)),
	}
	if err := rt.db.Create(res).Error; err != nil {
		t.Fatalf("create resource: %v", err)
	}

	task := &model.Task{
		ID:         "task-bg-vid-99887766",
		UserID:     owner.ID,
		ProjectID:  project.ID,
		Type:       "canvas_video",
		Status:     model.TaskStatusSucceeded,
		InputJSON:  `{"metadata":{"nodeId":"vid-node-1"}}`,
		ResultJSON: `{"video":{"url":"resource:res-vid-1"}}`,
	}
	if err := rt.db.Create(task).Error; err != nil {
		t.Fatalf("create task: %v", err)
	}

	if err := rt.service.DeliverSucceededTask(*task); err != nil {
		t.Fatalf("DeliverSucceededTask: %v", err)
	}

	projectExportDir := filepath.Join(exportDir, "雨夜短片")
	deadline := time.Now().Add(3 * time.Second)
	var finalFiles []string
	for time.Now().Before(deadline) {
		entries, readErr := os.ReadDir(projectExportDir)
		err = readErr
		if readErr == nil {
			finalFiles = finalFiles[:0]
			for _, entry := range entries {
				if !strings.HasPrefix(entry.Name(), ".") {
					finalFiles = append(finalFiles, entry.Name())
				}
			}
			if len(finalFiles) > 0 {
				break
			}
		}
		time.Sleep(30 * time.Millisecond)
	}
	if len(finalFiles) != 1 {
		t.Fatalf("expected 1 auto-downloaded video in %s, got %v (err=%v)", projectExportDir, finalFiles, err)
	}
	name := finalFiles[0]
	if !strings.HasPrefix(name, "第一镜雨夜_") || !strings.HasSuffix(name, ".mp4") {
		t.Fatalf("unexpected auto-downloaded file name: %q", name)
	}
	savedBytes, err := os.ReadFile(filepath.Join(projectExportDir, name))
	if err != nil || string(savedBytes) != string(videoPayload) {
		t.Fatalf("saved file content mismatch: err=%v len=%d", err, len(savedBytes))
	}

	// Re-notifying the same task must stay idempotent and not create a duplicate file.
	rt.autoDownloadWorker.NotifyTaskChanged(task.ID)
	time.Sleep(100 * time.Millisecond)
	entriesAfter, err := os.ReadDir(projectExportDir)
	if err != nil || len(entriesAfter) != 1 {
		t.Fatalf("expected idempotent single file, got %d (err=%v)", len(entriesAfter), err)
	}
}
