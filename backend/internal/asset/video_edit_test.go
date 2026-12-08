package asset

import (
	"bytes"
	"context"
	"errors"
	"path/filepath"
	"testing"

	"infinite-canvas/backend/internal/kernel"
	"infinite-canvas/backend/internal/mediatools"
	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/repository"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
)

func TestServiceVideoEditOwnershipValidationAndIdempotency(t *testing.T) {
	installAssetFakeMediaTools(t, "ok")

	dataDir := t.TempDir()
	db, err := gorm.Open(sqlite.Open(filepath.Join(dataDir, "meta.db")+"?_busy_timeout=5000&_foreign_keys=on"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, _ := db.DB()
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := db.AutoMigrate(&model.Resource{}, &model.UserDailyUploadUsage{}, &model.UserUploadReservation{}); err != nil {
		t.Fatal(err)
	}
	repo := repository.New(db)
	quota := NewFileQuota(repo, func() (FileQuotaPolicy, error) {
		return FileQuotaPolicy{
			ResourceUploadMB: 5,
			GeneratedFileMB:  5,
			DailyUploadMB:    50,
			StoredFileGB:     1,
		}, nil
	}, nil)
	blobs := NewFileStore(dataDir)
	svc := NewService(Dependencies{
		Repository:   NewRepository(repo),
		Blobs:        blobs,
		Quota:        quota,
		Lifecycle:    nopLifecycle{},
		LocalStorage: true,
		DataDir:      dataDir,
	})

	ownerVidA, _, err := svc.Store("owner", "video", "a.mp4", "video/mp4", 64, 80, 60, 1000, bytes.NewReader(bytes.Repeat([]byte("a"), 64)), nil)
	if err != nil {
		t.Fatal(err)
	}
	ownerVidB, _, err := svc.Store("owner", "video", "b.mp4", "video/mp4", 64, 80, 60, 1000, bytes.NewReader(bytes.Repeat([]byte("b"), 64)), nil)
	if err != nil {
		t.Fatal(err)
	}
	otherVid, _, err := svc.Store("other-user", "video", "c.mp4", "video/mp4", 64, 80, 60, 1000, bytes.NewReader(bytes.Repeat([]byte("c"), 64)), nil)
	if err != nil {
		t.Fatal(err)
	}
	ownerImg, _, err := svc.Store("owner", "image", "img.png", "image/png", 32, 80, 60, 0, bytes.NewReader(bytes.Repeat([]byte("i"), 32)), nil)
	if err != nil {
		t.Fatal(err)
	}

	assertMissing := func(name string, err error) {
		t.Helper()
		var appErr *kernel.AppError
		if !errors.As(err, &appErr) || appErr.Message != "资源不存在" {
			t.Fatalf("%s foreign resource expected ResourceMissing, got %v", name, err)
		}
	}

	// 1. Cross-user ownership enforcement (IDOR protection) across crop, trim, and merge.
	_, err = svc.CropVideo(context.Background(), "owner", otherVid.ID, CropVideoRequest{X: 0, Y: 0, Width: 40, Height: 40}, "k1")
	assertMissing("CropVideo", err)
	_, err = svc.TrimVideo(context.Background(), "owner", otherVid.ID, TrimVideoRequest{Ranges: []mediatools.VideoTrimRange{{StartMs: 0, EndMs: 500}}}, "k2")
	assertMissing("TrimVideo", err)
	_, err = svc.MergeVideos(context.Background(), "owner", MergeVideosRequest{ResourceIDs: []string{ownerVidA.ID, otherVid.ID}}, "k3")
	assertMissing("MergeVideos", err)

	// 2. Non-video source and count limits rejected with bad request.
	if _, err := svc.CropVideo(context.Background(), "owner", ownerImg.ID, CropVideoRequest{X: 0, Y: 0, Width: 40, Height: 40}, "k4"); err == nil {
		t.Fatalf("CropVideo on image resource must fail")
	}
	if _, err := svc.MergeVideos(context.Background(), "owner", MergeVideosRequest{ResourceIDs: []string{ownerVidA.ID}}, "k5"); err == nil {
		t.Fatalf("MergeVideos with <2 inputs must fail")
	}
	tooManyRanges := make([]mediatools.VideoTrimRange, mediatools.MaxTrimSegments+1)
	for i := range tooManyRanges {
		tooManyRanges[i] = mediatools.VideoTrimRange{StartMs: 0, EndMs: 100}
	}
	if _, err := svc.TrimVideo(context.Background(), "owner", ownerVidA.ID, TrimVideoRequest{Ranges: tooManyRanges}, "k6"); err == nil {
		t.Fatalf("TrimVideo exceeding MaxTrimSegments must fail")
	}

	// 3. Scoped idempotency replays the same derived resource IDs for crop, trim, and merge.
	crop1, err := svc.CropVideo(context.Background(), "owner", ownerVidA.ID, CropVideoRequest{X: 0, Y: 0, Width: 40, Height: 40}, "crop-idem")
	if err != nil {
		t.Fatalf("CropVideo failed: %v", err)
	}
	crop2, err := svc.CropVideo(context.Background(), "owner", ownerVidA.ID, CropVideoRequest{X: 0, Y: 0, Width: 40, Height: 40}, "crop-idem")
	if err != nil || crop2.Video.ID != crop1.Video.ID {
		t.Fatalf("CropVideo idempotency replay mismatch: %v vs %v (err=%v)", crop1, crop2, err)
	}

	trim1, err := svc.TrimVideo(context.Background(), "owner", ownerVidA.ID, TrimVideoRequest{
		Ranges: []mediatools.VideoTrimRange{{StartMs: 0, EndMs: 400}, {StartMs: 400, EndMs: 800}},
	}, "trim-idem")
	if err != nil || len(trim1.Videos) != 2 {
		t.Fatalf("TrimVideo failed: %+v, err=%v", trim1, err)
	}
	trim2, err := svc.TrimVideo(context.Background(), "owner", ownerVidA.ID, TrimVideoRequest{
		Ranges: []mediatools.VideoTrimRange{{StartMs: 0, EndMs: 400}, {StartMs: 400, EndMs: 800}},
	}, "trim-idem")
	if err != nil || len(trim2.Videos) != 2 || trim2.Videos[0].ID != trim1.Videos[0].ID || trim2.Videos[1].ID != trim1.Videos[1].ID {
		t.Fatalf("TrimVideo idempotency replay mismatch: %+v vs %+v (err=%v)", trim1, trim2, err)
	}

	merge1, err := svc.MergeVideos(context.Background(), "owner", MergeVideosRequest{ResourceIDs: []string{ownerVidA.ID, ownerVidB.ID}}, "merge-idem")
	if err != nil {
		t.Fatalf("MergeVideos failed: %v", err)
	}
	merge2, err := svc.MergeVideos(context.Background(), "owner", MergeVideosRequest{ResourceIDs: []string{ownerVidA.ID, ownerVidB.ID}}, "merge-idem")
	if err != nil || merge2.Video.ID != merge1.Video.ID {
		t.Fatalf("MergeVideos idempotency replay mismatch: %+v vs %+v (err=%v)", merge1, merge2, err)
	}
	// Different input order with same client key must not collide.
	mergeSwapped, err := svc.MergeVideos(context.Background(), "owner", MergeVideosRequest{ResourceIDs: []string{ownerVidB.ID, ownerVidA.ID}}, "merge-idem")
	if err != nil || mergeSwapped.Video.ID == merge1.Video.ID {
		t.Fatalf("MergeVideos swapped order must not collide with original: %+v vs %+v (err=%v)", merge1, mergeSwapped, err)
	}

	// Ensure derived blob files exist in BlobStore.
	rc, err := blobs.Open(merge1.Video.ObjectKey)
	if err != nil {
		t.Fatalf("expected merged blob in store: %v", err)
	}
	_ = rc.Close()
}
