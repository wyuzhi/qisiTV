package localmount

import (
	"context"
	"errors"
	"image/color"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"infinite-canvas/backend/internal/model"
)

func TestMountRootSymlinkSwapAndAllowlistRevalidationFailClosed(t *testing.T) {
	parent := t.TempDir()
	allowedRoot := filepath.Join(parent, "allowed")
	mediaRoot := filepath.Join(allowedRoot, "nas-share")
	outsideRoot := filepath.Join(parent, "outside-secret")
	if err := os.MkdirAll(mediaRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outsideRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	writeTestPNG(t, filepath.Join(mediaRoot, "hero.png"), 64, 64, color.RGBA{R: 10, G: 20, B: 30, A: 255})
	writeTestPNG(t, filepath.Join(outsideRoot, "hero.png"), 64, 64, color.RGBA{R: 255, G: 0, B: 0, A: 255})

	svc, _, _, _ := openTestService(t, false, []string{allowedRoot}, nil)
	ctx := context.Background()
	mountView, err := svc.CreateMount(ctx, "user-1", CreateMountRequest{Path: mediaRoot, Name: "NAS"})
	if err != nil {
		t.Fatalf("CreateMount failed: %v", err)
	}

	// Adversary renames mounted root and replaces it with a symlink pointing outside.
	backupDir := filepath.Join(parent, "nas-share-backup")
	if err := os.Rename(mediaRoot, backupDir); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outsideRoot, mediaRoot); err != nil {
		t.Fatal(err)
	}

	// Both ResolveReadOnlyFile and scanMountNow MUST fail closed!
	if _, err := ResolveReadOnlyFile(mountView.RootPath, "hero.png"); err == nil {
		t.Fatal("ResolveReadOnlyFile must fail closed when mount root is replaced by symlink")
	}
	if err := svc.scanMountNow(ctx, "user-1", mountView.ID); err == nil {
		t.Fatal("scanMountNow must fail closed when mount root is replaced by symlink")
	}

	// Restore original directory, then shrink server allowlist so root is no longer allowed.
	if err := os.Remove(mediaRoot); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(backupDir, mediaRoot); err != nil {
		t.Fatal(err)
	}
	svc.allowedRoots = []string{filepath.Join(parent, "other-allowed")}
	if err := svc.scanMountNow(ctx, "user-1", mountView.ID); err == nil {
		t.Fatal("scanMountNow must fail closed when stored root falls outside server allowedRoots")
	}
	row, item, err := svc.GetItem(ctx, "user-1", mountView.ID, DeterministicItemID("hero.png"))
	if err != nil {
		t.Fatalf("GetItem failed: %v", err)
	}
	if _, err := svc.ResolveMountFile(row, item.RelPath); err == nil {
		t.Fatal("ResolveMountFile must fail closed when stored root falls outside server allowedRoots")
	}
}

func TestCheckOnlineParallelMountsAndCallerCancelDoesNotPoisonCache(t *testing.T) {
	svc, db, _, _ := openTestService(t, true, nil, nil)
	svc.probeTimeout = 80 * time.Millisecond

	now := time.Now().UTC()
	for i := 0; i < 4; i++ {
		if err := db.Create(&model.LocalMount{
			ID:        "mnt-slow-" + string(rune('a'+i)),
			UserID:    "user-1",
			Name:      "Slow NAS",
			RootPath:  filepath.Join(t.TempDir(), "hung-mount"),
			CreatedAt: now,
			UpdatedAt: now,
		}).Error; err != nil {
			t.Fatal(err)
		}
	}

	// All 4 slow probes block longer than probeTimeout; parallel ListMounts must
	// complete in ~1 timeout (~80ms), NOT 4 * 80ms = 320ms.
	release := make(chan struct{})
	defer close(release)
	svc.probeRootFn = func(rootPath string) bool {
		<-release
		return false
	}

	start := time.Now()
	mounts, err := svc.ListMounts(context.Background(), "user-1")
	elapsed := time.Since(start)
	if err != nil {
		t.Fatalf("ListMounts failed: %v", err)
	}
	if len(mounts) != 4 {
		t.Fatalf("expected 4 mounts, got %d", len(mounts))
	}
	for _, m := range mounts {
		if m.Online {
			t.Fatalf("expected hung mount %s to be offline", m.ID)
		}
	}
	if elapsed >= 260*time.Millisecond {
		t.Fatalf("expected parallel online checks (<260ms), took %v", elapsed)
	}

	// Caller cancellation must NOT poison the shared 5s onlineCache.
	healthyRoot := t.TempDir()
	gate := make(chan struct{})
	var probeCalls atomic.Int32
	svc.probeTimeout = 2 * time.Second
	svc.probeRootFn = func(rootPath string) bool {
		probeCalls.Add(1)
		<-gate
		return true
	}

	canceledCtx, cancel := context.WithCancel(context.Background())
	go func() {
		time.Sleep(15 * time.Millisecond)
		cancel()
	}()
	if svc.CheckOnline(canceledCtx, healthyRoot) {
		t.Fatal("expected canceled caller to get false")
	}

	// Now unblock probe; next caller shares the in-flight probe (or reads positive cache)
	// and must observe online=true instead of a poisoned false cache entry.
	close(gate)
	if !svc.CheckOnline(context.Background(), healthyRoot) {
		t.Fatal("caller ctx cancel must not poison onlineCache with false")
	}
	if probeCalls.Load() != 1 {
		t.Fatalf("expected single deduplicated in-flight probe, got %d", probeCalls.Load())
	}
}

func TestUnreadableSubdirPreservesPriorIndexAndBacksOff(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("POSIX chmod 0000 permission test skipped on Windows/root")
	}
	mediaRoot := t.TempDir()
	subDir := filepath.Join(mediaRoot, "reel-a")
	writeTestPNG(t, filepath.Join(subDir, "shot1.png"), 32, 32, color.RGBA{R: 1, G: 2, B: 3, A: 255})
	writeTestPNG(t, filepath.Join(mediaRoot, "root.png"), 32, 32, color.RGBA{R: 4, G: 5, B: 6, A: 255})

	svc, db, _, _ := openTestService(t, true, nil, func(token string) (string, error) { return mediaRoot, nil })
	ctx := context.Background()
	view, err := svc.CreateMount(ctx, "user-1", CreateMountRequest{DirToken: "tok"})
	if err != nil {
		t.Fatalf("CreateMount failed: %v", err)
	}
	if view.ItemCount != 2 {
		t.Fatalf("expected 2 initial items, got %d", view.ItemCount)
	}

	// Make subdirectory unreadable; subsequent scan must fail and preserve all 2 existing items.
	if err := os.Chmod(subDir, 0o000); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(subDir, 0o755) })

	if err := svc.scanMountNow(ctx, "user-1", view.ID); err == nil {
		t.Fatal("expected scanMountNow to fail when subdirectory is unreadable")
	}

	listed, err := svc.ListItems(ctx, "user-1", view.ID, ListItemsRequest{Page: 1, PageSize: 20})
	if err != nil {
		t.Fatalf("ListItems failed: %v", err)
	}
	if listed.Total != 2 {
		t.Fatalf("expected prior index (2 items) preserved after partial scan error, got %d", listed.Total)
	}

	var row model.LocalMount
	if err := db.First(&row, "id = ?", view.ID).Error; err != nil {
		t.Fatal(err)
	}
	if strings.TrimSpace(row.LastScanError) == "" {
		t.Fatal("expected last_scan_error to record subdirectory failure")
	}

	// Verify exponential backoff prevents immediate rescan loop on stale mount.
	old := time.Now().UTC().Add(-2 * time.Hour)
	row.LastScannedAt = &old
	svc.MaybeTriggerStaleRescan(ctx, "user-1", &row)
	if svc.isScanning(view.ID) {
		t.Fatal("expected backoff to suppress immediate auto-rescan right after failure")
	}
	if scanFailureBackoff(1) != 60*time.Second || scanFailureBackoff(2) != 120*time.Second || scanFailureBackoff(5) != 5*time.Minute {
		t.Fatalf("unexpected backoff schedule: 1=%v 2=%v 5=%v", scanFailureBackoff(1), scanFailureBackoff(2), scanFailureBackoff(5))
	}
}

func TestCorruptIndexDBAutoRecoversAndUnknownKindReturnsEmpty(t *testing.T) {
	mediaRoot := t.TempDir()
	writeTestPNG(t, filepath.Join(mediaRoot, "frame.png"), 32, 32, color.RGBA{R: 9, G: 8, B: 7, A: 255})

	svc, db, lib, dataDir := openTestService(t, true, nil, func(token string) (string, error) { return mediaRoot, nil })
	ctx := context.Background()
	view, err := svc.CreateMount(ctx, "user-1", CreateMountRequest{DirToken: "tok"})
	if err != nil {
		t.Fatalf("CreateMount failed: %v", err)
	}

	// Non-media kind filter ("text") must return 0 items cleanly instead of all media.
	textRes, err := svc.ListItems(ctx, "user-1", view.ID, ListItemsRequest{Page: 1, PageSize: 20, Kind: "text"})
	if err != nil {
		t.Fatalf("ListItems(kind=text) failed: %v", err)
	}
	if textRes.Total != 0 || len(textRes.Items) != 0 {
		t.Fatalf("expected 0 items for non-media kind=text, got total=%d items=%d", textRes.Total, len(textRes.Items))
	}

	// Close service, corrupt local_mount_index.db with garbage bytes, and verify NewService recovers.
	if err := svc.Close(); err != nil {
		t.Fatal(err)
	}
	dbPath := filepath.Join(dataDir, "cache", "local_mount_index.db")
	if err := os.WriteFile(dbPath, []byte("not-a-valid-sqlite-database-file-garbage"), 0o640); err != nil {
		t.Fatal(err)
	}

	recovered, err := NewService(Options{
		DB:        db,
		DataDir:   dataDir,
		IsDesktop: true,
		Library:   lib,
	})
	if err != nil {
		t.Fatalf("NewService must auto-recover corrupt index DB, got error: %v", err)
	}
	t.Cleanup(func() { _ = recovered.Close() })
	if !recovered.indexRecreated {
		t.Fatal("expected indexRecreated=true after corrupt index DB recovery")
	}

	// Unfiltered ListItems sees ItemCount>0 with empty recreated cache and triggers rebuild scan.
	firstRead, err := recovered.ListItems(ctx, "user-1", view.ID, ListItemsRequest{Page: 1, PageSize: 20})
	if err != nil {
		t.Fatalf("ListItems after recovery failed: %v", err)
	}
	if firstRead.Total == 0 && !firstRead.Scanning {
		t.Fatal("expected background rebuild scan to start automatically after index recovery")
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		res, listErr := recovered.ListItems(ctx, "user-1", view.ID, ListItemsRequest{Page: 1, PageSize: 20})
		if listErr == nil && res.Total == 1 {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatal("expected rebuilt index to repopulate 1 item cleanly")
}

func TestCtxReadSeekerAbortsOnCanceledContext(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	r := &ctxReadSeeker{ctx: ctx, rs: strings.NewReader("payload")}
	buf := make([]byte, 4)
	if _, err := r.Read(buf); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled from Read, got %v", err)
	}
	if _, err := r.Seek(0, 0); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled from Seek, got %v", err)
	}
}
