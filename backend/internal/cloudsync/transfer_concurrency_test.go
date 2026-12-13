package cloudsync

import (
	"bytes"
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"infinite-canvas/backend/internal/model"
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
