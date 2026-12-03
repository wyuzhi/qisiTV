package localmount

import (
	"context"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"testing"
	"time"

	"infinite-canvas/backend/internal/asset"
	"infinite-canvas/backend/internal/database"
	"infinite-canvas/backend/internal/kernel"
	"infinite-canvas/backend/internal/repository"

	"gorm.io/gorm"
)

type stubLibraryHost struct{}

func (stubLibraryHost) WithStorageLock(fn func() error) error                                    { return fn() }
func (stubLibraryHost) StructuredBatchQuota(string, string, int, int64) error                    { return nil }
func (stubLibraryHost) StructuredReplacementQuota(string, string, int, int64) error              { return nil }
func (stubLibraryHost) DeleteUserAssetWithResources(string, string, ...string) error             { return nil }
func (stubLibraryHost) RecordActivity(string, string, int)                                       {}

func openTestService(t *testing.T, isDesktop bool, allowedRoots []string, resolver DirTokenResolver) (*Service, *gorm.DB, *asset.Library, string) {
	t.Helper()
	dataDir := t.TempDir()
	db, err := database.Open(database.Config{Driver: "sqlite", DataDir: dataDir})
	if err != nil {
		t.Fatal(err)
	}
	if err := database.ConfigurePool(db); err != nil {
		t.Fatal(err)
	}
	if err := database.MigrateLocalSchema(db); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if sqlDB, sqlErr := db.DB(); sqlErr == nil {
			_ = sqlDB.Close()
		}
	})
	repo := repository.New(db)
	blobs := asset.NewFileStore(dataDir)
	resSvc := asset.NewService(asset.Dependencies{
		Repository:   repo,
		Blobs:        blobs,
		LocalStorage: true,
		DataDir:      dataDir,
	})
	lib := asset.NewLibrary(repo, stubLibraryHost{})
	svc, err := NewService(Options{
		DB:               db,
		DataDir:          dataDir,
		IsDesktop:        isDesktop,
		AllowedRoots:     allowedRoots,
		DirTokenResolver: resolver,
		Resources:        resSvc,
		Library:          lib,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = svc.Close() })
	return svc, db, lib, dataDir
}

func writeTestPNG(t *testing.T, target string, width, height int, fill color.RGBA) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		t.Fatal(err)
	}
	img := image.NewRGBA(image.Rect(0, 0, width, height))
	for y := 0; y < height; y++ {
		for x := 0; x < width; x++ {
			img.SetRGBA(x, y, fill)
		}
	}
	f, err := os.Create(target)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if err := png.Encode(f, img); err != nil {
		t.Fatal(err)
	}
}

func TestJailValidationRootsOverlapSymlinksAndUNC(t *testing.T) {
	// Cross-platform OS root & Windows-only UNC share checks.
	if !isOSRootPathForOS("windows", "/") || !isOSRootPathForOS("windows", `C:\`) || !isOSRootPathForOS("windows", `C:/`) || !isOSRootPathForOS("windows", `\\server`) {
		t.Fatal("expected OS root and bare UNC host to be rejected")
	}
	if isOSRootPathForOS("windows", `\\nas01\footage`) || isOSRootPathForOS("windows", `\\nas01\footage\2026`) {
		t.Fatal("valid Windows UNC share root and subdir must be allowed on Windows")
	}
	if !isUNCSharePathForOS("windows", `\\nas01\footage`) || !isUNCSharePathForOS("windows", `\\nas01\footage\sub`) {
		t.Fatal("expected valid UNC share paths to be accepted on Windows")
	}
	if isUNCSharePathForOS("darwin", `\\nas01\footage`) || isUNCSharePathForOS("linux", `\\nas01\footage`) {
		t.Fatal("UNC syntax must never be accepted on Unix platforms")
	}

	parentDir := t.TempDir()
	dataDir := filepath.Join(parentDir, "beeftv-data")
	childInData := filepath.Join(dataDir, "nested")
	mediaDir := filepath.Join(parentDir, "media-library")
	outsideDir := t.TempDir()
	for _, dir := range []string{dataDir, childInData, mediaDir} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	// Reject OS root, dataDir itself, ancestor of dataDir, descendant of dataDir, and /etc.
	for _, bad := range []string{"/", dataDir, parentDir, childInData, "/etc"} {
		if _, err := CanonicalizeMountRoot(bad, []string{dataDir}); err == nil {
			t.Fatalf("expected CanonicalizeMountRoot(%q) to fail", bad)
		}
	}
	// Accept clean sibling directory.
	canon, err := CanonicalizeMountRoot(mediaDir, []string{dataDir})
	if err != nil {
		t.Fatalf("CanonicalizeMountRoot(mediaDir) failed: %v", err)
	}

	// Symlink escaping root and traversal paths must be blocked by ResolveReadOnlyFile.
	secretFile := filepath.Join(outsideDir, "secret.png")
	writeTestPNG(t, secretFile, 16, 16, color.RGBA{R: 255, A: 255})
	symlinkFile := filepath.Join(canon, "escape.png")
	if err := os.Symlink(secretFile, symlinkFile); err != nil {
		t.Fatal(err)
	}
	realFile := filepath.Join(canon, "clips", "ok.png")
	writeTestPNG(t, realFile, 16, 16, color.RGBA{G: 255, A: 255})

	for _, badRel := range []string{"", "../secret.png", "clips/../../secret.png", "/etc/passwd", "escape.png", "clips", `clips\ok.png`} {
		if _, err := ResolveReadOnlyFile(canon, badRel); err == nil {
			t.Fatalf("expected ResolveReadOnlyFile(%q) to fail", badRel)
		}
	}
	resolved, err := ResolveReadOnlyFile(canon, "clips/ok.png")
	if err != nil {
		t.Fatalf("ResolveReadOnlyFile(valid) failed: %v", err)
	}
	if !SameMountRoot(filepath.Dir(resolved), filepath.Join(canon, "clips")) {
		t.Fatalf("unexpected resolved path: %s", resolved)
	}
}

func TestScanBrowseSearchPreviewMaterializeAndUnmountReadOnly(t *testing.T) {
	mediaRoot := t.TempDir()
	outsideFile := filepath.Join(t.TempDir(), "outside.png")
	writeTestPNG(t, outsideFile, 64, 64, color.RGBA{R: 100, A: 255})

	// Populate media tree + ignored directories + symlink + unsupported file.
	writeTestPNG(t, filepath.Join(mediaRoot, "hero-shot.png"), 640, 480, color.RGBA{R: 20, G: 120, B: 220, A: 255})
	writeTestPNG(t, filepath.Join(mediaRoot, "scene1", "act1", "frame-01.png"), 320, 240, color.RGBA{R: 200, G: 40, B: 80, A: 255})
	if err := os.WriteFile(filepath.Join(mediaRoot, "scene1", "bgm.mp3"), []byte("ID3\x03\x00\x00\x00\x00\x00\x00mock-audio"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(mediaRoot, "notes.txt"), []byte("ignore me"), 0o644); err != nil {
		t.Fatal(err)
	}
	writeTestPNG(t, filepath.Join(mediaRoot, "@eaDir", "thumb.png"), 32, 32, color.RGBA{A: 255})
	writeTestPNG(t, filepath.Join(mediaRoot, "#recycle", "old.png"), 32, 32, color.RGBA{A: 255})
	writeTestPNG(t, filepath.Join(mediaRoot, ".hidden", "secret.png"), 32, 32, color.RGBA{A: 255})
	writeTestPNG(t, filepath.Join(mediaRoot, "node_modules", "pkg.png"), 32, 32, color.RGBA{A: 255})
	if err := os.Symlink(outsideFile, filepath.Join(mediaRoot, "linked-outside.png")); err != nil {
		t.Fatal(err)
	}

	// Snapshot exact entries in mediaRoot before mounting to verify 100% read-only invariant.
	beforeEntries := snapshotTree(t, mediaRoot)

	tokenUsed := false
	svc, _, lib, dataDir := openTestService(t, true, nil, func(token string) (string, error) {
		if token != "tok-123" || tokenUsed {
			return "", errors.New("invalid token")
		}
		tokenUsed = true
		return mediaRoot, nil
	})
	ctx := context.Background()

	// Desktop mode rejects raw path without valid dirToken.
	if _, err := svc.CreateMount(ctx, "u1", CreateMountRequest{Path: mediaRoot}); err == nil {
		t.Fatal("desktop mode must reject CreateMount without dirToken")
	}

	mount, err := svc.CreateMount(ctx, "u1", CreateMountRequest{DirToken: "tok-123", Name: "NAS 镜头库"})
	if err != nil {
		t.Fatalf("CreateMount failed: %v", err)
	}
	if !mount.Online || mount.ItemCount != 3 || mount.Name != "NAS 镜头库" {
		t.Fatalf("unexpected mount view: %+v", mount)
	}
	// Separate rebuildable index DB must exist under <dataDir>/cache/local_mount_index.db.
	if _, err := os.Stat(filepath.Join(dataDir, "cache", "local_mount_index.db")); err != nil {
		t.Fatalf("expected separate index db in cache/: %v", err)
	}

	// Folders tree rolls up subtree counts.
	folders, online, _, err := svc.ListFolders(ctx, "u1", mount.ID)
	if err != nil || !online || len(folders) != 2 {
		t.Fatalf("folders=%+v online=%v err=%v", folders, online, err)
	}
	if folders[0].Path != "scene1" || folders[0].ItemCount != 2 || folders[1].Path != "scene1/act1" || folders[1].ItemCount != 1 {
		t.Fatalf("unexpected folder counts: %+v", folders)
	}

	// SQLite pagination + folder subtree + kind filter + search.
	page1, err := svc.ListItems(ctx, "u1", mount.ID, ListItemsRequest{Page: 1, PageSize: 2, Sort: "name_asc"})
	if err != nil || page1.Total != 3 || len(page1.Items) != 2 || !page1.HasMore {
		t.Fatalf("page1=%+v err=%v", page1, err)
	}
	if page1.KindCounts["image"] != 2 || page1.KindCounts["audio"] != 1 || page1.KindCounts["all"] != 3 {
		t.Fatalf("unexpected kindCounts: %+v", page1.KindCounts)
	}
	subItems, err := svc.ListItems(ctx, "u1", mount.ID, ListItemsRequest{Folder: "scene1", Query: "frame"})
	if err != nil || subItems.Total != 1 || subItems.Items[0].RelPath != "scene1/act1/frame-01.png" {
		t.Fatalf("subItems=%+v err=%v", subItems, err)
	}

	// Preview generation writes ONLY to <dataDir>/cache/mount-previews/<mountId>/ and invalidates on mtime change.
	heroItemID := DeterministicItemID("hero-shot.png")
	prev1, err := svc.OpenImagePreview(ctx, "u1", mount.ID, heroItemID, 256)
	if err != nil || prev1.Size <= 0 {
		t.Fatalf("OpenImagePreview failed: %+v err=%v", prev1, err)
	}
	if !isWithinRoot(filepath.Join(dataDir, "cache", "mount-previews", mount.ID), prev1.Path) {
		t.Fatalf("preview path outside cache dir: %s", prev1.Path)
	}

	// Materialize item twice -> deterministic UploadKey deduplication.
	mat1, err := svc.MaterializeItem(ctx, "u1", mount.ID, heroItemID, MaterializeOptions{AddToLibrary: true})
	if err != nil {
		t.Fatalf("MaterializeItem #1 failed: %v", err)
	}
	if mat1.Deduplicated || mat1.ResourceID == "" || mat1.StorageKey != "resource:"+mat1.ResourceID || mat1.AssetID == "" || mat1.Width != 640 || mat1.Height != 480 {
		t.Fatalf("unexpected mat1: %+v", mat1)
	}
	mat2, err := svc.MaterializeItem(ctx, "u1", mount.ID, heroItemID, MaterializeOptions{AddToLibrary: true})
	if err != nil {
		t.Fatalf("MaterializeItem #2 failed: %v", err)
	}
	if !mat2.Deduplicated || mat2.ResourceID != mat1.ResourceID || mat2.AssetID != mat1.AssetID {
		t.Fatalf("expected deduplicated second materialization, got %+v vs %+v", mat2, mat1)
	}
	// Verify personal asset exists in Library.
	rawAsset, err := lib.UserAsset("u1", mat1.AssetID)
	if err != nil || len(rawAsset) == 0 {
		t.Fatalf("expected materialized asset in library: err=%v", err)
	}
	var parsedAsset map[string]any
	if err := json.Unmarshal(rawAsset, &parsedAsset); err != nil || parsedAsset["title"] != "hero-shot" {
		t.Fatalf("unexpected library asset payload: %s", rawAsset)
	}

	// Modifying the source file invalidates both preview cache key and materialize UploadKey.
	future := time.Now().Add(5 * time.Second)
	writeTestPNG(t, filepath.Join(mediaRoot, "hero-shot.png"), 512, 512, color.RGBA{R: 10, G: 200, B: 10, A: 255})
	_ = os.Chtimes(filepath.Join(mediaRoot, "hero-shot.png"), future, future)
	prev2, err := svc.OpenImagePreview(ctx, "u1", mount.ID, heroItemID, 256)
	if err != nil || prev2.Path == prev1.Path {
		t.Fatalf("expected modified file to generate new cache key, prev1=%s prev2=%+v err=%v", prev1.Path, prev2, err)
	}
	mat3, err := svc.MaterializeItem(ctx, "u1", mount.ID, heroItemID, MaterializeOptions{})
	if err != nil || mat3.Deduplicated || mat3.ResourceID == mat1.ResourceID {
		t.Fatalf("expected modified file to materialize new resource, got %+v err=%v", mat3, err)
	}

	// Verify 100% read-only invariant: no extra files or sidecars written in mediaRoot!
	afterEntries := snapshotTree(t, mediaRoot)
	if len(beforeEntries) != len(afterEntries) {
		t.Fatalf("mounted folder entries changed! before=%v after=%v", beforeEntries, afterEntries)
	}

	// Simulate offline mount by removing mediaRoot: list still works & preserves index!
	if err := os.RemoveAll(mediaRoot); err != nil {
		t.Fatal(err)
	}
	svc.invalidateOnlineCache(mount.RootPath)
	offlineItems, err := svc.ListItems(ctx, "u1", mount.ID, ListItemsRequest{})
	if err != nil || offlineItems.Online || offlineItems.Total != 3 {
		t.Fatalf("offline mount should keep index rows and return online=false: %+v err=%v", offlineItems, err)
	}
	if _, err := svc.MaterializeItem(ctx, "u1", mount.ID, heroItemID, MaterializeOptions{}); err == nil {
		t.Fatal("materializing offline mount item must fail cleanly")
	} else {
		var appErr *kernel.AppError
		if !errors.As(err, &appErr) || appErr.Reason != ReasonMountOffline {
			t.Fatalf("expected mount_offline error, got %v", err)
		}
	}

	// Unmount removes record, index rows, and preview cache.
	if err := svc.DeleteMount(ctx, "u1", mount.ID); err != nil {
		t.Fatalf("DeleteMount failed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dataDir, "cache", "mount-previews", mount.ID)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected preview cache directory cleaned on unmount, err=%v", err)
	}
}

func TestServerModeAllowlistFailClosed(t *testing.T) {
	allowedRoot := t.TempDir()
	allowedSub := filepath.Join(allowedRoot, "studio")
	outsideDir := t.TempDir()
	if err := os.MkdirAll(allowedSub, 0o755); err != nil {
		t.Fatal(err)
	}

	// Empty allowlist -> fail closed with 403 local_mount_disabled.
	svcClosed, _, _, _ := openTestService(t, false, nil, nil)
	_, err := svcClosed.CreateMount(context.Background(), "u1", CreateMountRequest{Path: allowedSub})
	var appErr *kernel.AppError
	if !errors.As(err, &appErr) || appErr.Status != 403 || appErr.Reason != ReasonLocalMountDisabled {
		t.Fatalf("expected 403 local_mount_disabled, got %v", err)
	}

	// Configured allowlist -> outside rejected 403, inside allowed.
	svcAllowed, _, _, _ := openTestService(t, false, []string{allowedRoot}, nil)
	if !svcAllowed.ServerAllowlistEnabled() || svcAllowed.DesktopPickerAvailable() {
		t.Fatalf("unexpected capability flags: server=%v desktop=%v", svcAllowed.ServerAllowlistEnabled(), svcAllowed.DesktopPickerAvailable())
	}
	if _, err := svcAllowed.CreateMount(context.Background(), "u1", CreateMountRequest{Path: outsideDir}); err == nil {
		t.Fatal("expected path outside allowlist to be rejected")
	}
	created, err := svcAllowed.CreateMount(context.Background(), "u1", CreateMountRequest{Path: allowedSub})
	if err != nil || created.ID == "" {
		t.Fatalf("expected path inside allowlist to mount cleanly: %+v err=%v", created, err)
	}
}

func snapshotTree(t *testing.T, root string) map[string]bool {
	t.Helper()
	out := map[string]bool{}
	_ = filepath.WalkDir(root, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		rel, relErr := filepath.Rel(root, p)
		if relErr == nil {
			out[rel] = d.IsDir()
		}
		return nil
	})
	return out
}
