package storagecleanup

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"infinite-canvas/backend/internal/asset"
	"infinite-canvas/backend/internal/database"
	"infinite-canvas/backend/internal/kernel"
	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/playback"
	"infinite-canvas/backend/internal/repository"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

type testLifecycle struct {
	mu sync.Mutex
}

func (l *testLifecycle) RecordActivity(string, string, int)               {}
func (l *testLifecycle) AfterResourceReady(*model.Resource)               {}
func (l *testLifecycle) AppearanceReferencedIDs([]string) map[string]struct{} { return nil }
func (l *testLifecycle) RecycleRetentionDays() (int, error)               { return 0, nil }
func (l *testLifecycle) WorkerID() string                                 { return "cleanup-test-worker" }
func (l *testLifecycle) RunBackground(fn func())                          {}
func (l *testLifecycle) DeleteUserAsset(string, string) error             { return nil }
func (l *testLifecycle) WithStorageLock(fn func() error) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	return fn()
}

type testEnv struct {
	dataDir         string
	db              *gorm.DB
	repo            *repository.Repository
	assets          *asset.Service
	playback        *playback.Service
	svc             *Service
	cloudSyncActive atomic.Bool
	migrationActive atomic.Bool
}

func newTestEnv(t *testing.T) *testEnv {
	t.Helper()
	dataDir := t.TempDir()
	dbPath := filepath.Join(dataDir, "workspace.db")
	db, err := gorm.Open(sqlite.Open(dbPath+"?_journal_mode=WAL&_busy_timeout=5000"), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetMaxOpenConns(1)
	sqlDB.SetMaxIdleConns(1)
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := database.MigrateLocalSchema(db); err != nil {
		t.Fatal(err)
	}
	repo := repository.New(db)
	repo.SetSingleProcess(true)
	assetSvc := asset.NewService(asset.Dependencies{
		Repository:   asset.NewRepository(repo),
		Blobs:        asset.NewFileStore(dataDir),
		Lifecycle:    &testLifecycle{},
		LocalStorage: true,
		DataDir:      dataDir,
	})
	pbSvc := playback.New(playback.Deps{
		DataDir: dataDir,
		Store:   repo,
	})
	env := &testEnv{
		dataDir:  dataDir,
		db:       db,
		repo:     repo,
		assets:   assetSvc,
		playback: pbSvc,
	}
	env.svc = New(Options{
		DataDir:         dataDir,
		Repo:            repo,
		Assets:          assetSvc,
		Playback:        pbSvc,
		CloudSyncActive: env.cloudSyncActive.Load,
		MigrationActive: env.migrationActive.Load,
	})
	return env
}

func writeFileAt(t *testing.T, path string, content []byte, modTime time.Time) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, content, 0o640); err != nil {
		t.Fatal(err)
	}
	if !modTime.IsZero() {
		if err := os.Chtimes(path, modTime, modTime); err != nil {
			t.Fatal(err)
		}
	}
}

func categoryMap(p Preview) map[string]CategorySummary {
	out := map[string]CategorySummary{}
	for _, c := range p.Categories {
		out[c.Key] = c
	}
	return out
}

func TestPreviewAndCleanupAcrossAllFourCategoriesWithFullProtections(t *testing.T) {
	env := newTestEnv(t)
	now := time.Now()
	old := now.Add(-2 * time.Hour)
	veryOld := now.Add(-48 * time.Hour)
	fresh := now.Add(-5 * time.Minute)
	userID := "owner-1"

	// Critical files that must NEVER be removed.
	configPath := filepath.Join(env.dataDir, "local-model-config.json")
	pluginPath := filepath.Join(env.dataDir, "plugins", "custom.js")
	writeFileAt(t, configPath, []byte(`{"channels":[]}`), veryOld)
	writeFileAt(t, pluginPath, []byte(`export default {}`), veryOld)

	// 1. Live protected resources (canvas, conversation, assistant turn, fresh 5m grace, latest export).
	writeResource := func(id, objectKey string, content []byte, ts time.Time, uploadKey *string, pbStatus, pbKey string) model.Resource {
		if err := asset.NewFileStore(env.dataDir).Write(objectKey, bytes.NewReader(content)); err != nil {
			t.Fatal(err)
		}
		full := filepath.Join(env.dataDir, "resources", filepath.FromSlash(objectKey))
		_ = os.Chtimes(full, ts, ts)
		r := model.Resource{
			ID: id, UserID: userID, Kind: "image", Status: model.ResourceStatusReady,
			Provider: "local", ObjectKey: objectKey, Size: int64(len(content)),
			UploadKey: uploadKey, PlaybackStatus: pbStatus, PlaybackObjectKey: pbKey,
			CreatedAt: ts, UpdatedAt: ts,
		}
		if err := env.db.Create(&r).Error; err != nil {
			t.Fatal(err)
		}
		return r
	}

	resLiveConv := writeResource("res-live-conv", "users/owner-1/image/live-conv.png", []byte("conv-image-data"), old, nil, "", "")
	resLiveTurn := writeResource("res-live-turn", "users/owner-1/image/live-turn.png", []byte("turn-image-data"), old, nil, "", "")
	resFreshDetached := writeResource("res-fresh-detached", "users/owner-1/image/fresh.png", []byte("fresh-data"), fresh, nil, "", "")
	resDetachedOld := writeResource("res-detached-old", "users/owner-1/image/detached.png", []byte("detached-media-bytes"), old, nil, "", "")

	// Live canvas + creation conversation + assistant turn.
	if err := env.db.Create(&model.CanvasProject{ID: "canvas-live", UserID: userID, Title: "存活画布", PayloadJSON: `{}`, CreatedAt: old, UpdatedAt: old}).Error; err != nil {
		t.Fatal(err)
	}
	if err := env.db.Create(&model.CreationConversation{UserID: userID, ConversationID: "conv-1", Revision: 1, Document: `{"storageKey":"resource:` + resLiveConv.ID + `"}`, Deleted: false, CreatedAt: old, UpdatedAt: old}).Error; err != nil {
		t.Fatal(err)
	}
	if err := env.db.Create(&model.AssistantTurn{TurnID: "turn-1", UserID: userID, CanvasID: "canvas-live", State: "settled", ReferencedResourceIDs: `["` + resLiveTurn.ID + `"]`, CreatedAt: old, UpdatedAt: old}).Error; err != nil {
		t.Fatal(err)
	}
	// Completed settled task referencing resDetachedOld as input — must NOT pin it!
	if err := env.db.Create(&model.Task{ID: "task-done", UserID: userID, Type: "image", Status: model.TaskStatusSucceeded, InputJSON: `{"storageKey":"resource:` + resDetachedOld.ID + `"}`, CreatedAt: old, UpdatedAt: old}).Error; err != nil {
		t.Fatal(err)
	}

	// Untracked disk orphan in resources/ (old) + fresh untracked file (within 15m grace).
	orphanDiskPath := filepath.Join(env.dataDir, "resources", "users", userID, "image", "untracked-orphan.png")
	freshOrphanPath := filepath.Join(env.dataDir, "resources", "users", userID, "image", "fresh-orphan.png")
	writeFileAt(t, orphanDiskPath, []byte("untracked-disk-orphan"), old)
	writeFileAt(t, freshOrphanPath, []byte("fresh-untracked"), fresh)

	// 2. Stale exports vs latest protected export.
	ukDel := "project-export:op-del"
	ukOld := "project-export:op-old"
	ukNew := "project-export:op-new"
	resExportDel := writeResource("res-exp-del", "users/owner-1/file/exp-del.zip", []byte("deleted-canvas-zip-bytes"), old, &ukDel, "", "")
	resExportOld := writeResource("res-exp-old", "users/owner-1/file/exp-old.zip", []byte("superseded-zip-bytes"), old, &ukOld, "", "")
	resExportLatest := writeResource("res-exp-new", "users/owner-1/file/exp-new.zip", []byte("latest-valid-zip"), old, &ukNew, "", "")
	for _, rec := range []struct {
		opID, canvasID, resID string
		ts                    time.Time
	}{
		{"op-del", "canvas-gone", resExportDel.ID, old},
		{"op-old", "canvas-live", resExportOld.ID, old},
		{"op-new", "canvas-live", resExportLatest.ID, old.Add(10 * time.Minute)},
	} {
		raw, _ := json.Marshal(map[string]any{"canvasId": rec.canvasID, "resourceId": rec.resID, "storageKey": "resource:" + rec.resID})
		if err := env.db.Create(&model.AgentOpRecord{
			UserID: userID, OpID: rec.opID, Op: "canvas.project.export", Status: "succeeded",
			ResultJSON: string(raw), CreatedAt: rec.ts, UpdatedAt: rec.ts,
		}).Error; err != nil {
			t.Fatal(err)
		}
	}
	tmpExportZip := filepath.Join(env.dataDir, "tmp", "project-export-crash.zip")
	writeFileAt(t, tmpExportZip, []byte("temp-export-zip"), old)

	// 3. Regenerable caches (preview + mount-preview + tracked playback + orphaned playback + protected processing playback).
	previewThumb := filepath.Join(env.dataDir, "cache", "previews", userID, resLiveConv.ID, "preview-512.jpg")
	mountThumb := filepath.Join(env.dataDir, "cache", "mount-previews", "mount-1", "thumb.jpg")
	writeFileAt(t, previewThumb, []byte("preview-thumb"), fresh)
	writeFileAt(t, mountThumb, []byte("mount-thumb"), fresh)

	resVideoReady := writeResource("res-vid-ready", "users/owner-1/video/ready.mp4", []byte("orig-ready-video"), old, nil, model.PlaybackStatusReady, "res-vid-ready.mp4")
	resVideoBusy := writeResource("res-vid-busy", "users/owner-1/video/busy.mp4", []byte("orig-busy-video"), old, nil, model.PlaybackStatusProcessing, "res-vid-busy.mp4")
	// Keep both videos alive via live assets so only their playback caches are candidates.
	for _, vid := range []model.Resource{resVideoReady, resVideoBusy} {
		if err := env.db.Create(&model.Asset{
			ID: "asset-" + vid.ID, UserID: userID, Title: vid.ID,
			PayloadJSON: `{"data":{"storageKey":"resource:` + vid.ID + `"}}`,
			CreatedAt:   old, UpdatedAt: old,
		}).Error; err != nil {
			t.Fatal(err)
		}
	}
	pbReadyPath := filepath.Join(env.dataDir, "playback", "res-vid-ready.mp4")
	pbBusyPath := filepath.Join(env.dataDir, "playback", "res-vid-busy.mp4")
	pbOrphanPath := filepath.Join(env.dataDir, "playback", "deleted-video.mp4")
	writeFileAt(t, pbReadyPath, []byte("ready-playback-copy"), fresh)
	writeFileAt(t, pbBusyPath, []byte("busy-playback-copy"), fresh)
	writeFileAt(t, pbOrphanPath, []byte("orphan-playback-copy"), fresh)

	// 4. Temp files (cache/tmp, tmp, cloudsync-tmp, artifact-downloads, .beeftv-resource-*, corrupt chunk-session, old update vs recent update).
	cacheTmpFile := filepath.Join(env.dataDir, "cache", "tmp", "scratch.bin")
	rootTmpFile := filepath.Join(env.dataDir, "tmp", "derive.tmp")
	syncTmpFile := filepath.Join(env.dataDir, "cache", "cloudsync-tmp", "beeftv-sync-dl-123")
	partFile := filepath.Join(env.dataDir, "cache", "artifact-downloads", "abc.part")
	crashResTmp := filepath.Join(env.dataDir, "resources", "users", userID, ".beeftv-resource-999")
	corruptChunkFile := filepath.Join(env.dataDir, "chunk-sessions", "bad-session", "chunk-0")
	oldUpdateFile := filepath.Join(env.dataDir, "cache", "updates", "old-update.zip")
	recentUpdateFile := filepath.Join(env.dataDir, "cache", "updates", "recent-update.zip")
	writeFileAt(t, cacheTmpFile, []byte("cache-tmp"), old)
	writeFileAt(t, rootTmpFile, []byte("root-tmp"), old)
	writeFileAt(t, syncTmpFile, []byte("sync-tmp"), old)
	writeFileAt(t, partFile, []byte("part-file"), old)
	writeFileAt(t, crashResTmp, []byte("crash-res-tmp"), old)
	writeFileAt(t, corruptChunkFile, []byte("corrupt-chunk"), old)
	if err := os.Chtimes(filepath.Dir(corruptChunkFile), old, old); err != nil {
		t.Fatal(err)
	}
	writeFileAt(t, oldUpdateFile, []byte("old-update-zip"), veryOld)
	writeFileAt(t, recentUpdateFile, []byte("recent-update-zip"), old) // 2h old < 24h update grace!

	// Run dry-run preview.
	preview, err := env.svc.Preview(context.Background(), userID)
	if err != nil {
		t.Fatalf("Preview() error = %v", err)
	}
	if preview.ActiveTransferBlocked || preview.ProtectionWindowMinutes != 15 || preview.AutoGCWindowHours != 24 {
		t.Fatalf("unexpected preview metadata: %+v", preview)
	}
	cats := categoryMap(preview)
	if cats[CategoryUnusedResources].FileCount != 2 {
		t.Fatalf("unused_resources count = %d, want 2 (1 DB + 1 disk orphan): %+v", cats[CategoryUnusedResources].FileCount, cats[CategoryUnusedResources])
	}
	if cats[CategoryStaleExports].FileCount != 3 {
		t.Fatalf("stale_exports count = %d, want 3 (deleted canvas zip + superseded zip + tmp zip): %+v", cats[CategoryStaleExports].FileCount, cats[CategoryStaleExports])
	}
	if cats[CategoryRegenerableCaches].FileCount != 4 {
		t.Fatalf("regenerable_caches count = %d, want 4 (preview + mount-preview + ready playback + orphan playback): %+v", cats[CategoryRegenerableCaches].FileCount, cats[CategoryRegenerableCaches])
	}
	if cats[CategoryTempFiles].FileCount != 7 {
		t.Fatalf("temp_files count = %d, want 7 (excluding recent <24h update zip): %+v", cats[CategoryTempFiles].FileCount, cats[CategoryTempFiles])
	}

	// Execute cleanup across all 4 categories.
	res, err := env.svc.Cleanup(context.Background(), userID, []string{
		CategoryUnusedResources,
		CategoryStaleExports,
		CategoryRegenerableCaches,
		CategoryTempFiles,
	})
	if err != nil {
		t.Fatalf("Cleanup() error = %v", err)
	}
	if res.RemovedFiles < 16 || res.FreedBytes <= 0 {
		t.Fatalf("unexpected cleanup result: %+v", res)
	}
	if res.Remaining.ReclaimableBytes != 0 {
		t.Fatalf("expected 0 remaining reclaimable bytes after full cleanup, got %+v", res.Remaining)
	}

	// Verify removed files are actually gone from disk.
	for _, gone := range []string{
		filepath.Join(env.dataDir, "resources", filepath.FromSlash(resDetachedOld.ObjectKey)),
		orphanDiskPath,
		filepath.Join(env.dataDir, "resources", filepath.FromSlash(resExportDel.ObjectKey)),
		filepath.Join(env.dataDir, "resources", filepath.FromSlash(resExportOld.ObjectKey)),
		tmpExportZip,
		previewThumb,
		mountThumb,
		pbReadyPath,
		pbOrphanPath,
		cacheTmpFile,
		rootTmpFile,
		syncTmpFile,
		partFile,
		crashResTmp,
		corruptChunkFile,
		oldUpdateFile,
	} {
		if _, statErr := os.Stat(gone); !os.IsNotExist(statErr) {
			t.Fatalf("expected %s to be deleted, stat err = %v", gone, statErr)
		}
	}

	// Verify protected files & core workspace data are completely intact.
	for _, kept := range []string{
		filepath.Join(env.dataDir, "workspace.db"),
		configPath,
		pluginPath,
		filepath.Join(env.dataDir, "resources", filepath.FromSlash(resLiveConv.ObjectKey)),
		filepath.Join(env.dataDir, "resources", filepath.FromSlash(resLiveTurn.ObjectKey)),
		filepath.Join(env.dataDir, "resources", filepath.FromSlash(resFreshDetached.ObjectKey)),
		freshOrphanPath,
		filepath.Join(env.dataDir, "resources", filepath.FromSlash(resExportLatest.ObjectKey)),
		filepath.Join(env.dataDir, "resources", filepath.FromSlash(resVideoReady.ObjectKey)),
		filepath.Join(env.dataDir, "resources", filepath.FromSlash(resVideoBusy.ObjectKey)),
		pbBusyPath,
		recentUpdateFile,
	} {
		if _, statErr := os.Stat(kept); statErr != nil {
			t.Fatalf("expected protected path %s to survive cleanup, stat err = %v", kept, statErr)
		}
	}
}

func TestCleanupConflictsWithCloudSyncAndMigrationAndRejectsInvalidCategories(t *testing.T) {
	env := newTestEnv(t)

	// Invalid / empty categories -> 400.
	for _, bad := range [][]string{nil, {}, {"not_a_category"}} {
		_, err := env.svc.Cleanup(context.Background(), "u1", bad)
		var appErr *kernel.AppError
		if !errors.As(err, &appErr) || appErr.Status != http.StatusBadRequest || string(appErr.Reason) != ReasonInvalidCleanupCategory {
			t.Fatalf("Cleanup(%v) = %v, want 400 %s", bad, err, ReasonInvalidCleanupCategory)
		}
	}

	// Cloud Sync active -> preview reports blocked, Cleanup returns 409 cloud_sync_in_progress.
	env.cloudSyncActive.Store(true)
	preview, err := env.svc.Preview(context.Background(), "u1")
	if err != nil {
		t.Fatal(err)
	}
	if !preview.ActiveTransferBlocked || preview.BlockReason != ReasonCloudSyncInProgress {
		t.Fatalf("expected preview blocked by cloud sync, got %+v", preview)
	}
	_, err = env.svc.Cleanup(context.Background(), "u1", []string{CategoryTempFiles})
	var appErr *kernel.AppError
	if !errors.As(err, &appErr) || appErr.Status != http.StatusConflict || string(appErr.Reason) != ReasonCloudSyncInProgress {
		t.Fatalf("Cleanup(cloud sync active) = %v, want 409 %s", err, ReasonCloudSyncInProgress)
	}
	env.cloudSyncActive.Store(false)

	// Storage migration active -> 409 storage_migration_in_progress.
	env.migrationActive.Store(true)
	_, err = env.svc.Cleanup(context.Background(), "u1", []string{CategoryTempFiles})
	appErr = nil
	if !errors.As(err, &appErr) || appErr.Status != http.StatusConflict || string(appErr.Reason) != ReasonStorageMigrationInProgress {
		t.Fatalf("Cleanup(migration active) = %v, want 409 %s", err, ReasonStorageMigrationInProgress)
	}
}

func writeSizedFile(t *testing.T, p string, size int, modTime time.Time) string {
	t.Helper()
	writeFileAt(t, p, bytes.Repeat([]byte("a"), size), modTime)
	return p
}

func TestTrackedKeyNormalizationActiveTaskScratchAndPreviewDotfileGuards(t *testing.T) {
	env := newTestEnv(t)
	now := time.Now()
	old := now.Add(-2 * time.Hour)
	fresh := now.Add(-2 * time.Minute)

	// 1. Tracked resource with LOCAL provider, Windows backslashes, and ./ prefix MUST NOT be deleted as orphan.
	winPath := writeSizedFile(t, filepath.Join(env.dataDir, "resources", "users", "u1", "image", "kept-win.png"), 512, old)
	dotPath := writeSizedFile(t, filepath.Join(env.dataDir, "resources", "users", "u1", "image", "kept-dot.png"), 512, old)
	seeded := []model.Resource{
		{ID: "res-win", UserID: "u1", Kind: "image", Status: model.ResourceStatusReady, Provider: "LOCAL", ObjectKey: `users\u1\image\kept-win.png`, Size: 512, CreatedAt: old, UpdatedAt: old},
		{ID: "res-dot", UserID: "u1", Kind: "image", Status: model.ResourceStatusReady, Provider: " Local ", ObjectKey: "./users/u1/image/kept-dot.png", Size: 512, CreatedAt: old, UpdatedAt: old},
	}
	var casePath string
	if isCaseInsensitiveResourceFS() {
		casePath = writeSizedFile(t, filepath.Join(env.dataDir, "resources", "users", "u1", "image", "KeptCase.png"), 512, old)
		seeded = append(seeded, model.Resource{
			ID: "res-case", UserID: "u1", Kind: "image", Status: model.ResourceStatusReady, Provider: "LOCAL", ObjectKey: `users\u1\image\keptcase.png`, Size: 512, CreatedAt: old, UpdatedAt: old,
		})
	}
	for _, r := range seeded {
		if err := env.db.Create(&r).Error; err != nil {
			t.Fatal(err)
		}
	}
	// Reference all tracked fixtures from a live canvas so only the untracked-orphan detector is exercised on them.
	if err := env.db.Create(&model.CanvasProject{
		ID: "c-norm", UserID: "u1", Title: "norm",
		PayloadJSON: `{"nodes":[{"data":{"storageKey":"resource:res-win"}},{"data":{"storageKey":"resource:res-dot"}},{"data":{"storageKey":"resource:res-case"}}]}`,
		CreatedAt:   old, UpdatedAt: old,
	}).Error; err != nil {
		t.Fatal(err)
	}

	// 2. Fresh dotfile temps inside cache/previews and cache/mount-previews must be protected, while old dotfile temps & normal thumbs are cleaned.
	freshPreviewTmp := writeSizedFile(t, filepath.Join(env.dataDir, "cache", "previews", "u1", "r1", ".preview-inflight"), 200, fresh)
	freshMountTmp := writeSizedFile(t, filepath.Join(env.dataDir, "cache", "mount-previews", "m1", ".lm-preview-inflight"), 200, fresh)
	oldPreviewTmp := writeSizedFile(t, filepath.Join(env.dataDir, "cache", "previews", "u1", "r1", ".preview-stale"), 200, old)
	normalThumb := writeSizedFile(t, filepath.Join(env.dataDir, "cache", "previews", "u1", "r1", "preview-512.jpg"), 300, fresh)

	// 3. Another user's active task protects cache/tmp, tmp (including export temp), and cache/artifact-downloads.
	cacheTmpFile := writeSizedFile(t, filepath.Join(env.dataDir, "cache", "tmp", "ffmpeg-render.tmp"), 400, old)
	rootTmpFile := writeSizedFile(t, filepath.Join(env.dataDir, "tmp", "scratch.mp4"), 400, old)
	exportTmpFile := writeSizedFile(t, filepath.Join(env.dataDir, "tmp", "project-export-live.zip"), 400, old)
	partFile := writeSizedFile(t, filepath.Join(env.dataDir, "cache", "artifact-downloads", "dl.part"), 400, old)
	if err := env.db.Create(&model.Task{
		ID: "task-other-active", UserID: "u-other", Type: "timeline_render", Status: model.TaskStatusRunning,
		CreatedAt: old, UpdatedAt: old,
	}).Error; err != nil {
		t.Fatal(err)
	}

	preview, err := env.svc.Preview(context.Background(), "u1")
	if err != nil {
		t.Fatal(err)
	}
	byKey := map[string]CategorySummary{}
	for _, cat := range preview.Categories {
		byKey[cat.Key] = cat
	}
	if byKey[CategoryUnusedResources].FileCount != 0 {
		t.Fatalf("expected 0 unused_resources (normalized LOCAL/backslash/./ keys must be tracked), got %+v", byKey[CategoryUnusedResources])
	}
	if byKey[CategoryStaleExports].FileCount != 0 {
		t.Fatalf("expected 0 stale_exports while workspace task is active, got %+v", byKey[CategoryStaleExports])
	}
	if byKey[CategoryTempFiles].FileCount != 0 {
		t.Fatalf("expected 0 temp_files while workspace task is active, got %+v", byKey[CategoryTempFiles])
	}
	if byKey[CategoryRegenerableCaches].FileCount != 2 {
		t.Fatalf("expected 2 regenerable_caches (normalThumb + oldPreviewTmp, skipping fresh dotfiles), got %+v", byKey[CategoryRegenerableCaches])
	}

	if _, err := env.svc.Cleanup(context.Background(), "u1", []string{
		CategoryUnusedResources, CategoryStaleExports, CategoryRegenerableCaches, CategoryTempFiles,
	}); err != nil {
		t.Fatal(err)
	}
	keptList := []string{winPath, dotPath, freshPreviewTmp, freshMountTmp, cacheTmpFile, rootTmpFile, exportTmpFile, partFile}
	if casePath != "" {
		keptList = append(keptList, casePath)
	}
	for _, kept := range keptList {
		if _, err := os.Stat(kept); err != nil {
			t.Fatalf("expected protected file %s to survive, err=%v", kept, err)
		}
	}
	for _, gone := range []string{oldPreviewTmp, normalThumb} {
		if _, err := os.Stat(gone); !os.IsNotExist(err) {
			t.Fatalf("expected %s to be deleted, stat err=%v", gone, err)
		}
	}
}

func TestCleanupAbortsMidRunWhenCloudSyncStartsAndStreamsMultiBatch(t *testing.T) {
	env := newTestEnv(t)
	old := time.Now().Add(-2 * time.Hour)

	// Seed a detached resource + a cache file, then flip cloudSyncActive true
	// after the first few block checks to verify mid-run stage recheck aborts with 409!
	resDetached := model.Resource{
		ID: "res-mid-1", UserID: "u1", Kind: "image", Status: model.ResourceStatusReady,
		Provider: "local", ObjectKey: "users/u1/image/mid-1.png", Size: 100, CreatedAt: old, UpdatedAt: old,
	}
	if err := env.db.Create(&resDetached).Error; err != nil {
		t.Fatal(err)
	}
	writeSizedFile(t, filepath.Join(env.dataDir, "resources", filepath.FromSlash(resDetached.ObjectKey)), 100, old)
	cacheFile := writeSizedFile(t, filepath.Join(env.dataDir, "cache", "previews", "u1", "p1", "thumb.jpg"), 100, old)

	checks := 0
	midSvc := New(Options{
		DataDir:  env.dataDir,
		Repo:     env.repo,
		Assets:   env.assets,
		Playback: env.playback,
		CloudSyncActive: func() bool {
			checks++
			// Pass entry + lock + detached scan/delete checks, then flip active before cache stage.
			return checks >= 6
		},
	})
	_, err := midSvc.Cleanup(context.Background(), "u1", []string{CategoryUnusedResources, CategoryRegenerableCaches})
	var appErr *kernel.AppError
	if !errors.As(err, &appErr) || appErr.Status != http.StatusConflict || string(appErr.Reason) != ReasonCloudSyncInProgress {
		t.Fatalf("mid-run cloud sync abort = %v, want 409 %s", err, ReasonCloudSyncInProgress)
	}
	if _, statErr := os.Stat(cacheFile); statErr != nil {
		t.Fatalf("cache file should not be deleted after mid-run 409 abort: %v", statErr)
	}

	// Verify multi-batch (>500) detached cleanup streams cleanly without stale-watermark starvation.
	const total = 540
	batch := make([]model.Resource, 0, total)
	for i := 0; i < total; i++ {
		id := filepath.Join("res-mb-", string(rune('a'+(i/26)%26)))
		_ = id
		batch = append(batch, model.Resource{
			ID:        "res-mb-" + formatBatchIndex(i),
			UserID:    "u1",
			Kind:      "image",
			Status:    model.ResourceStatusReady,
			Provider:  "local",
			ObjectKey: "",
			Size:      10,
			CreatedAt: old,
			UpdatedAt: old,
		})
	}
	if err := env.db.CreateInBatches(&batch, 100).Error; err != nil {
		t.Fatal(err)
	}
	res, err := env.svc.Cleanup(context.Background(), "u1", []string{CategoryUnusedResources})
	if err != nil {
		t.Fatalf("multi-batch Cleanup() = %v", err)
	}
	if res.RemovedFiles < total {
		t.Fatalf("expected at least %d removed across 2 batches, got %d (skipped=%d)", total, res.RemovedFiles, res.SkippedFiles)
	}
	var remaining int64
	if err := env.db.Model(&model.Resource{}).Where("id LIKE 'res-mb-%'").Count(&remaining).Error; err != nil {
		t.Fatal(err)
	}
	if remaining != 0 {
		t.Fatalf("expected 0 remaining multi-batch detached resources, got %d", remaining)
	}
}

func formatBatchIndex(i int) string {
	digits := []byte{'0', '0', '0', '0'}
	for pos := 3; pos >= 0; pos-- {
		digits[pos] = byte('0' + (i % 10))
		i /= 10
	}
	return string(digits)
}
