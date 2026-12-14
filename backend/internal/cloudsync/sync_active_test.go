package cloudsync

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"infinite-canvas/backend/internal/asset"
	"infinite-canvas/backend/internal/canvas"
	"infinite-canvas/backend/internal/database"
	"infinite-canvas/backend/internal/repository"
)

type spyCanvasApplier struct {
	inner     CanvasApplier
	onApply   func()
	callCount int
}

func (s *spyCanvasApplier) ApplySyncedCanvasDocument(userID string, input canvas.ApplySyncedCanvasInput) (canvas.ApplySyncedCanvasResult, error) {
	s.callCount++
	if s.onApply != nil {
		s.onApply()
	}
	return s.inner.ApplySyncedCanvasDocument(userID, input)
}

type staticCredProvider struct {
	cred Credential
}

func (p staticCredProvider) ResolveCloudSyncCredential() (Credential, error) {
	return p.cred, nil
}

func TestIsSyncActiveCoversApplySyncedCanvasDocumentWindow(t *testing.T) {
	srv := newMockCloudSyncServer(t, "test-key")
	srv.mu.Lock()
	srv.canvases["c-window"] = &mockCloudCanvas{
		detail: CloudCanvasDetail{
			CanvasID:      "c-window",
			Title:         "拉取窗口画布",
			CloudRevision: 1,
			PayloadJSON:   `{"id":"c-window","title":"拉取窗口画布","nodes":[],"connections":[]}`,
			UpdatedAt:     FlexTime{Time: time.Now().UTC()},
		},
		revisions: []SyncRevisionDetail{
			{
				CloudRevision: 1,
				Title:         "拉取窗口画布",
				PayloadJSON:   `{"id":"c-window","title":"拉取窗口画布","nodes":[],"connections":[]}`,
			},
		},
	}
	srv.mu.Unlock()

	dataDir := t.TempDir()
	db, err := database.Open(database.Config{Driver: "sqlite", DSN: filepath.Join(dataDir, "sync-window.db")})
	if err != nil {
		t.Fatal(err)
	}
	if err := database.MigrateLocalSchema(db); err != nil {
		t.Fatal(err)
	}
	realApplier := canvas.New(repository.New(db), nil)
	spy := &spyCanvasApplier{inner: realApplier}
	svc := NewService(
		db,
		asset.NewFileStore(dataDir),
		spy,
		staticCredProvider{cred: Credential{Origin: srv.server.URL, APIKey: "test-key", AccountName: "Tester"}},
		"TestDevice",
	)
	if svc.IsSyncActive() {
		t.Fatal("expected IsSyncActive() == false before sync starts")
	}

	var sawActiveDuringApply bool
	var sawProgressInactiveDuringApply bool
	spy.onApply = func() {
		// No blobs were downloaded, so Progress().Active is already false here,
		// yet IsSyncActive() MUST still be true until ApplySyncedCanvasDocument commits!
		sawProgressInactiveDuringApply = !svc.Progress().Active
		sawActiveDuringApply = svc.IsSyncActive()
	}

	if _, err := svc.PullCanvas(context.Background(), "u1", "c-window", PullOptions{}); err != nil {
		t.Fatalf("PullCanvas() = %v", err)
	}
	if spy.callCount != 1 || !sawProgressInactiveDuringApply || !sawActiveDuringApply {
		t.Fatalf("PullCanvas sync-active window failed: calls=%d progressInactive=%v syncActive=%v",
			spy.callCount, sawProgressInactiveDuringApply, sawActiveDuringApply)
	}
	if svc.IsSyncActive() {
		t.Fatal("expected IsSyncActive() == false after PullCanvas returned")
	}

	// Verify RestoreRevisionForSpace also holds IsSyncActive() across ApplySyncedCanvasDocument.
	sawActiveDuringApply = false
	if _, err := svc.RestoreRevisionForSpace(context.Background(), "u1", "c-window", 1, ""); err != nil {
		t.Fatalf("RestoreRevisionForSpace() = %v", err)
	}
	if !sawActiveDuringApply {
		t.Fatal("expected IsSyncActive() == true during RestoreRevisionForSpace ApplySyncedCanvasDocument")
	}
	if svc.IsSyncActive() {
		t.Fatal("expected IsSyncActive() == false after RestoreRevisionForSpace returned")
	}
}
