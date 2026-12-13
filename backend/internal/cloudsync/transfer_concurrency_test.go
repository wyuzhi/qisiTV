package cloudsync

import (
	"bytes"
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/repository"
)

// seedManyImages writes n distinct images and a canvas that references them all.
func seedManyImages(t *testing.T, dev *Service, userID, canvasID string, n int) (totalBytes int64) {
	t.Helper()
	now := time.Now().UTC()
	nodes := make([]string, 0, n)
	for i := 0; i < n; i++ {
		data := []byte(fmt.Sprintf("blob-%03d-%s", i, strings.Repeat("x", 200+i)))
		key := fmt.Sprintf("u/img-%03d.png", i)
		if err := dev.fileStore.Write(key, bytes.NewReader(data)); err != nil {
			t.Fatal(err)
		}
		id := fmt.Sprintf("r-%03d", i)
		if err := dev.db.Create(&model.Resource{
			ID: id, UserID: userID, Kind: "image", Status: model.ResourceStatusReady,
			Provider: "local", ObjectKey: key, MimeType: "image/png", Size: int64(len(data)), CreatedAt: now, UpdatedAt: now,
		}).Error; err != nil {
			t.Fatal(err)
		}
		totalBytes += int64(len(data))
		nodes = append(nodes, fmt.Sprintf(`{"id":"n%d","type":"image","title":"图%d","metadata":{"storageKey":"resource:%s"}}`, i, i, id))
	}
	payload := fmt.Sprintf(`{"id":"%s","nodes":[%s],"connections":[]}`, canvasID, strings.Join(nodes, ","))
	if err := dev.db.Create(&model.CanvasProject{
		ID: canvasID, UserID: userID, Title: "并发传输", Revision: 1, CreatedAt: now, UpdatedAt: now, PayloadJSON: payload,
	}).Error; err != nil {
		t.Fatal(err)
	}
	return totalBytes
}

func TestTransferConcurrencyClampsToSafeRange(t *testing.T) {
	svc := &Service{}
	if got := svc.transferConcurrency(); got != DefaultTransferConcurrency {
		t.Fatalf("no provider should use default %d, got %d", DefaultTransferConcurrency, got)
	}
	for _, tc := range []struct{ in, want int }{{0, 6}, {-3, 6}, {1, 1}, {8, 8}, {12, 12}, {13, 6}, {500, 6}} {
		svc.SetConcurrencyProvider(func() int { return tc.in })
		if got := svc.transferConcurrency(); got != tc.want {
			t.Fatalf("provider=%d want %d got %d", tc.in, tc.want, got)
		}
	}
}

func TestPushAndPullUseConfiguredConcurrencyAndReportProgress(t *testing.T) {
	ctx := context.Background()
	srv := newMockCloudSyncServer(t, "sk-par")
	srv.transferDelay = 40 * time.Millisecond
	devA, _, _, _ := setupTestDevice(t, srv.server.URL, "sk-par", "Mac")
	const blobs = 14
	total := seedManyImages(t, devA, "u-par", "c-par", blobs)

	devA.SetConcurrencyProvider(func() int { return 4 })
	if _, err := devA.PushCanvas(ctx, "u-par", "c-par", PushOptions{AutoResolve: true}); err != nil {
		t.Fatalf("push: %v", err)
	}
	srv.mu.Lock()
	pushMax := srv.maxInflight
	srv.mu.Unlock()
	if pushMax < 2 {
		t.Fatalf("upload never ran in parallel (max in flight %d)", pushMax)
	}
	if pushMax > 4 {
		t.Fatalf("upload exceeded configured concurrency 4 (max in flight %d)", pushMax)
	}
	p := devA.Progress()
	if p.Active || p.Direction != "push" || p.CompletedBlobs != blobs || p.TotalBlobs != blobs {
		t.Fatalf("unexpected push progress: %+v", p)
	}
	if p.TotalBytes != total || p.CompletedBytes != total {
		t.Fatalf("push bytes: want %d/%d got %+v", total, total, p)
	}

	// A second device pulls with a different limit and ends with identical bytes.
	srv.mu.Lock()
	srv.maxInflight = 0
	srv.mu.Unlock()
	devB, _, _, _ := setupTestDevice(t, srv.server.URL, "sk-par", "Win")
	devB.SetConcurrencyProvider(func() int { return 2 })
	if _, err := devB.PullCanvas(ctx, "u-par", "c-par", PullOptions{}); err != nil {
		t.Fatalf("pull: %v", err)
	}
	srv.mu.Lock()
	pullMax := srv.maxInflight
	srv.mu.Unlock()
	if pullMax < 2 || pullMax > 2 {
		t.Fatalf("download should run exactly 2 wide, max in flight %d", pullMax)
	}
	pp := devB.Progress()
	if pp.Active || pp.Direction != "pull" || pp.CompletedBlobs != blobs || pp.CompletedBytes != total {
		t.Fatalf("unexpected pull progress: %+v (total %d)", pp, total)
	}
	var count int64
	if err := devB.db.Model(&model.Resource{}).Where("user_id = ? AND id LIKE ?", "u-par", "r-%").Count(&count).Error; err != nil {
		t.Fatal(err)
	}
	if count != blobs {
		t.Fatalf("expected %d local resources after pull, got %d", blobs, count)
	}
}

func TestBlobRetryAndPerBatchConfirmAndReviveLocallyDeletedCanvas(t *testing.T) {
	prevDelays := blobTransferRetryDelays
	blobTransferRetryDelays = []time.Duration{5 * time.Millisecond, 10 * time.Millisecond}
	defer func() { blobTransferRetryDelays = prevDelays }()

	ctx := context.Background()
	srv := newMockCloudSyncServer(t, "sk-retry")
	devA, dbA, _, _ := setupTestDevice(t, srv.server.URL, "sk-retry", "Mac")
	repoA := repository.New(dbA)
	const blobs = 12
	total := seedManyImages(t, devA, "u-retry", "c-retry", blobs)

	// Collect actual SHAs to inject transient 503 on blob #0 upload and blob #1 download.
	prepared, err := devA.prepareLocalResources("u-retry", func() []string {
		ids := make([]string, blobs)
		for i := 0; i < blobs; i++ {
			ids[i] = fmt.Sprintf("r-%03d", i)
		}
		return ids
	}())
	if err != nil || len(prepared) != blobs {
		t.Fatalf("prepareLocalResources: err=%v len=%d", err, len(prepared))
	}
	srv.mu.Lock()
	srv.failUploadRemaining[prepared[0].Ref.SHA256] = 2 // recovers on 3rd attempt
	srv.failDownloadRemaining[prepared[1].Ref.SHA256] = 2
	srv.mu.Unlock()

	devA.SetConcurrencyProvider(func() int { return 4 }) // chunk = 10 -> 2 batches -> 2 immediate confirm calls
	if _, err := devA.PushCanvas(ctx, "u-retry", "c-retry", PushOptions{AutoResolve: true}); err != nil {
		t.Fatalf("push should recover from transient 503: %v", err)
	}
	srv.mu.Lock()
	confirmCalls := srv.confirmCalls
	srv.mu.Unlock()
	if confirmCalls != 2 {
		t.Fatalf("expected 2 per-batch confirm calls for 12 blobs with chunk 10, got %d", confirmCalls)
	}
	if p := devA.Progress(); p.CompletedBytes != total {
		t.Fatalf("retried blob must not over-count progress bytes: want %d got %d", total, p.CompletedBytes)
	}

	// Partial batch failure still best-effort confirms sibling blobs that succeeded!
	srv2 := newMockCloudSyncServer(t, "sk-partial")
	devP, _, _, _ := setupTestDevice(t, srv2.server.URL, "sk-partial", "Linux")
	_ = seedManyImages(t, devP, "u-partial", "c-partial", 4)
	prepP, _ := devP.prepareLocalResources("u-partial", []string{"r-000", "r-001", "r-002", "r-003"})
	srv2.mu.Lock()
	srv2.failUploadRemaining[prepP[3].Ref.SHA256] = 99 // permanent transient failure > max attempts
	srv2.mu.Unlock()
	devP.SetConcurrencyProvider(func() int { return 1 }) // ensure r-000..r-002 finish before r-003 fails
	if _, err := devP.PushCanvas(ctx, "u-partial", "c-partial", PushOptions{AutoResolve: true}); err == nil {
		t.Fatalf("expected push error when one blob fails all retries")
	}
	srv2.mu.Lock()
	confirmedPartial := len(srv2.confirmedSHAs)
	srv2.mu.Unlock()
	if confirmedPartial != 3 {
		t.Fatalf("expected 3 already-uploaded blobs to be best-effort confirmed before abort, got %d", confirmedPartial)
	}

	// Revive locally-deleted canvas via normal PullCanvas (ForceOverwrite=false)!
	if err := repoA.DeleteCanvasProject("u-retry", "c-retry"); err != nil {
		t.Fatalf("delete local canvas: %v", err)
	}
	if _, err := devA.PullCanvas(ctx, "u-retry", "c-retry", PullOptions{ForceOverwrite: false}); err != nil {
		t.Fatalf("pulling a locally deleted canvas back from cloud must succeed: %v", err)
	}
	restoredProj, err := repoA.CanvasProjectForUser("u-retry", "c-retry")
	if err != nil || restoredProj == nil {
		t.Fatalf("expected locally revived canvas project, got proj=%v err=%v", restoredProj, err)
	}

	// Device B downloads with transient 503 retry cleanly too.
	devB, _, _, _ := setupTestDevice(t, srv.server.URL, "sk-retry", "Win")
	if _, err := devB.PullCanvas(ctx, "u-retry", "c-retry", PullOptions{}); err != nil {
		t.Fatalf("pull should recover from transient 503: %v", err)
	}
	if pp := devB.Progress(); pp.CompletedBytes != total {
		t.Fatalf("retried download must not over-count progress bytes: want %d got %d", total, pp.CompletedBytes)
	}

	// Trash purge forwarding works cleanly with aligned wire contract.
	if err := devA.DeleteCloudCanvas(ctx, "u-retry", "c-retry"); err != nil {
		t.Fatalf("delete cloud canvas: %v", err)
	}
	purgeRes, err := devA.PurgeTrash(ctx, "u-retry")
	if err != nil || purgeRes.PurgedCanvases != 1 || purgeRes.FreedBlobs != blobs || purgeRes.FreedBytes != total {
		t.Fatalf("expected 1 purged canvas / %d blobs / %d bytes, got res=%+v err=%v", blobs, total, purgeRes, err)
	}

	// Cancelling a push must NOT persist LastError and must exit Progress().Active immediately.
	srvCancel := newMockCloudSyncServer(t, "sk-cancel")
	srvCancel.transferDelay = 80 * time.Millisecond
	devC, _, _, _ := setupTestDevice(t, srvCancel.server.URL, "sk-cancel", "Mac")
	_ = seedManyImages(t, devC, "u-cancel", "c-cancel", 4)
	devC.SetConcurrencyProvider(func() int { return 1 })
	cancelCtx, cancel := context.WithCancel(context.Background())
	go func() {
		time.Sleep(110 * time.Millisecond)
		cancel()
	}()
	if _, err := devC.PushCanvas(cancelCtx, "u-cancel", "c-cancel", PushOptions{AutoResolve: true}); err == nil {
		t.Fatalf("expected canceled push to return error")
	}
	if p := devC.Progress(); p.Active {
		t.Fatalf("canceled push must clear active progress immediately: %+v", p)
	}
	if st := devC.loadSyncState("u-cancel", "c-cancel"); st.LastError != "" {
		t.Fatalf("user-initiated cancel must not persist LastError, got %q", st.LastError)
	}
}
