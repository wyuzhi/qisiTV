package playback

import (
	"context"
	"errors"
	"infinite-canvas/backend/internal/model"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type cacheTestStore struct{ memStore }

type resetCopyFailStore struct{ cacheTestStore }

func (s *resetCopyFailStore) ResetPlaybackCopy(string, string, string) error {
	return errors.New("database unavailable")
}

func TestClearCacheResetFailurePreservesPlayableCopy(t *testing.T) {
	store := &resetCopyFailStore{}
	root := t.TempDir()
	path := filepath.Join(root, "playback", "mine.mp4")
	writeCodecMP4(t, path, "avc1")
	store.put(model.Resource{ID: "mine", UserID: "one", Status: model.ResourceStatusReady, Kind: "video", Provider: "local", PlaybackStatus: model.PlaybackStatusReady, PlaybackObjectKey: "mine.mp4"})
	svc := New(Deps{DataDir: root, Store: store})
	if n, err := svc.ClearCache("one"); n != 0 || err == nil {
		t.Fatalf("clear = %d %v", n, err)
	}
	stream, err := svc.OpenRange("one", "mine")
	if err != nil {
		t.Fatal("reset failure lost playable copy", err)
	}
	stream.Body.Close()
}

func TestPrepareRebuildsReadyRowWithMissingCopy(t *testing.T) {
	store := &cacheTestStore{}
	root := t.TempDir()
	writeCodecMP4(t, filepath.Join(root, "resources", "mine.mp4"), "hvc1")
	store.put(model.Resource{ID: "mine", UserID: "one", Status: model.ResourceStatusReady, Kind: "video", Provider: "local", ObjectKey: "mine.mp4", PlaybackStatus: model.PlaybackStatusReady, PlaybackObjectKey: "mine.mp4"})
	var calls int
	svc := New(Deps{DataDir: root, Store: store, Runner: syncRunner{}, LookPath: func(string) (string, error) { return "fixture", nil },
		Transcode: func(_ context.Context, _, dst string) error { calls++; writeCodecMP4(t, dst, "avc1"); return nil }})
	if _, err := svc.OpenRange("one", "mine"); !errors.Is(err, ErrNotReady) {
		t.Fatalf("missing copy = %v", err)
	}
	resource, _ := store.ResourceForUser("one", "mine")
	if err := svc.Prepare(resource); err != nil {
		t.Fatal(err)
	}
	if calls != 1 {
		t.Fatalf("transcodes = %d", calls)
	}
	stream, err := svc.OpenRange("one", "mine")
	if err != nil {
		t.Fatal(err)
	}
	stream.Body.Close()
}

func (s *cacheTestStore) PlaybackCopiesForUser(userID string) ([]model.Resource, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var rows []model.Resource
	for _, r := range s.resources {
		if r.UserID == userID && r.Provider == "local" && r.Status == model.ResourceStatusReady && (r.PlaybackStatus == model.PlaybackStatusReady || r.PlaybackStatus == model.PlaybackStatusFailed) {
			rows = append(rows, *r)
		}
	}
	return rows, nil
}
func (s *cacheTestStore) ResetPlaybackCopy(userID, id, key string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if r := s.resources[id]; r != nil && r.UserID == userID && r.PlaybackObjectKey == key && r.PlaybackStatus != model.PlaybackStatusProcessing {
		r.PlaybackStatus = model.PlaybackStatusNone
		r.PlaybackObjectKey = ""
		r.PlaybackError = ""
	}
	return nil
}

func TestClearCachePreservesOriginalOtherUserAndInFlight(t *testing.T) {
	store := &cacheTestStore{}
	root := t.TempDir()
	svc := New(Deps{DataDir: root, Store: store})
	for _, item := range []struct{ id, user, status string }{{"mine", "one", model.PlaybackStatusReady}, {"other", "two", model.PlaybackStatusReady}, {"running", "one", model.PlaybackStatusProcessing}} {
		key := item.id + ".mp4"
		store.put(model.Resource{ID: item.id, UserID: item.user, Status: model.ResourceStatusReady, Kind: "video", Provider: "local", PlaybackStatus: item.status, PlaybackObjectKey: key, ObjectKey: key})
		for _, dir := range []string{"playback", "resources"} {
			if err := os.MkdirAll(filepath.Join(root, dir), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(root, dir, key), []byte("original"), 0o644); err != nil {
				t.Fatal(err)
			}
		}
	}
	if n, err := svc.ClearCache("one"); err != nil || n != 1 {
		t.Fatalf("clear = %d %v", n, err)
	}
	if _, err := os.Stat(filepath.Join(root, "playback", "mine.mp4")); !os.IsNotExist(err) {
		t.Fatal("own completed preview not removed")
	}
	for _, path := range []string{"resources/mine.mp4", "playback/other.mp4", "playback/running.mp4"} {
		if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(path))); err != nil {
			t.Fatal(path, err)
		}
	}
	r, _ := store.ResourceForUser("one", "mine")
	if r.PlaybackStatus != model.PlaybackStatusNone || r.PlaybackObjectKey != "" {
		t.Fatal("cleared preview cannot be regenerated")
	}
}

type orphanCapableCacheStore struct{ cacheTestStore }

func (s *orphanCapableCacheStore) ExistingResourceIDs(ids []string) (map[string]bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make(map[string]bool, len(ids))
	for _, id := range ids {
		if s.resources[id] != nil {
			out[id] = true
		}
	}
	return out, nil
}

func TestClearCacheSweepsOrphanedPlaybackFilesWhileKeepingLiveCopies(t *testing.T) {
	store := &orphanCapableCacheStore{}
	root := t.TempDir()
	svc := New(Deps{DataDir: root, Store: store})
	store.put(model.Resource{ID: "processing-live", UserID: "one", Status: model.ResourceStatusReady, Kind: "video", Provider: "local", PlaybackStatus: model.PlaybackStatusProcessing, PlaybackObjectKey: "processing-live.mp4"})
	playbackDir := filepath.Join(root, "playback")
	if err := os.MkdirAll(playbackDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(playbackDir, "processing-live.mp4"), []byte("busy"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(playbackDir, "deleted-orphan.mp4"), []byte("orphan-bytes"), 0o644); err != nil {
		t.Fatal(err)
	}
	count, bytes, err := svc.InspectCache("one")
	if err != nil || count != 1 || bytes != int64(len("orphan-bytes")) {
		t.Fatalf("InspectCache() = (%d, %d, %v), want (1, %d, nil)", count, bytes, err, len("orphan-bytes"))
	}
	cleared, skipped, freed, err := svc.ClearCacheWithBytes("one")
	if err != nil || cleared != 1 || skipped != 0 || freed != int64(len("orphan-bytes")) {
		t.Fatalf("ClearCacheWithBytes() = (%d, %d, %d, %v)", cleared, skipped, freed, err)
	}
	if _, err := os.Stat(filepath.Join(playbackDir, "deleted-orphan.mp4")); !os.IsNotExist(err) {
		t.Fatalf("expected orphaned playback mp4 to be deleted")
	}
	if _, err := os.Stat(filepath.Join(playbackDir, "processing-live.mp4")); err != nil {
		t.Fatalf("processing playback mp4 was removed: %v", err)
	}
}

func TestClearCacheSkipsLockedFilesPreservesDBPointerAndContinues(t *testing.T) {
	store := &orphanCapableCacheStore{}
	root := t.TempDir()
	playbackDir := filepath.Join(root, "playback")
	if err := os.MkdirAll(playbackDir, 0o755); err != nil {
		t.Fatal(err)
	}
	lockedTracked := filepath.Join(playbackDir, "locked.mp4")
	freeTracked := filepath.Join(playbackDir, "free.mp4")
	lockedOrphan := filepath.Join(playbackDir, "orphan-locked.mp4")
	freeOrphan := filepath.Join(playbackDir, "orphan-free.mp4")
	for p, body := range map[string]string{
		lockedTracked: "locked-tracked-video",
		freeTracked:   "free-tracked",
		lockedOrphan:  "locked-orphan-video",
		freeOrphan:    "free-orphan",
	} {
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	store.put(model.Resource{ID: "locked", UserID: "one", Status: model.ResourceStatusReady, Kind: "video", Provider: "local", PlaybackStatus: model.PlaybackStatusReady, PlaybackObjectKey: "locked.mp4"})
	store.put(model.Resource{ID: "free", UserID: "one", Status: model.ResourceStatusReady, Kind: "video", Provider: "local", PlaybackStatus: model.PlaybackStatusReady, PlaybackObjectKey: "free.mp4"})

	svc := New(Deps{DataDir: root, Store: store})
	svc.renameFile = func(oldpath, newpath string) error {
		if oldpath == lockedTracked {
			return os.ErrPermission // Simulates Windows ERROR_SHARING_VIOLATION on open video.
		}
		return os.Rename(oldpath, newpath)
	}
	svc.removeFile = func(name string) error {
		if name == lockedOrphan {
			return os.ErrPermission
		}
		return os.Remove(name)
	}

	cleared, skipped, freed, err := svc.ClearCacheWithBytes("one")
	if err != nil {
		t.Fatalf("ClearCacheWithBytes() error = %v, want nil (skip locked files instead of failing)", err)
	}
	wantFreed := int64(len("free-tracked") + len("free-orphan"))
	if cleared != 2 || skipped != 2 || freed != wantFreed {
		t.Fatalf("ClearCacheWithBytes() = (cleared=%d, skipped=%d, freed=%d), want (2, 2, %d)", cleared, skipped, freed, wantFreed)
	}
	// Locked tracked file MUST keep both its on-disk file and its DB pointer intact!
	if _, err := os.Stat(lockedTracked); err != nil {
		t.Fatalf("locked tracked playback file should remain on disk: %v", err)
	}
	lockedRow, _ := store.ResourceForUser("one", "locked")
	if lockedRow.PlaybackStatus != model.PlaybackStatusReady || lockedRow.PlaybackObjectKey != "locked.mp4" {
		t.Fatalf("locked tracked DB row was prematurely reset: %+v", lockedRow)
	}
	// Unlocked tracked file and unlocked orphan must be cleaned and DB reset.
	if _, err := os.Stat(freeTracked); !os.IsNotExist(err) {
		t.Fatalf("free tracked playback file should be removed")
	}
	freeRow, _ := store.ResourceForUser("one", "free")
	if freeRow.PlaybackStatus != model.PlaybackStatusNone || freeRow.PlaybackObjectKey != "" {
		t.Fatalf("free tracked DB row should be reset: %+v", freeRow)
	}
	if _, err := os.Stat(freeOrphan); !os.IsNotExist(err) {
		t.Fatalf("free orphan playback file should be removed")
	}
	if _, err := os.Stat(lockedOrphan); err != nil {
		t.Fatalf("locked orphan playback file should remain on disk: %v", err)
	}
}

func TestClearCacheReclaimsStagedDeletingResidueOnRetry(t *testing.T) {
	store := &cacheTestStore{}
	root := t.TempDir()
	playbackDir := filepath.Join(root, "playback")
	if err := os.MkdirAll(playbackDir, 0o755); err != nil {
		t.Fatal(err)
	}
	body := []byte("staged-deleting-video-bytes")
	origPath := filepath.Join(playbackDir, "staged.mp4")
	stagedPath := origPath + ".deleting"
	if err := os.WriteFile(origPath, body, 0o644); err != nil {
		t.Fatal(err)
	}
	store.put(model.Resource{
		ID: "staged", UserID: "one", Status: model.ResourceStatusReady, Kind: "video",
		Provider: "local", PlaybackStatus: model.PlaybackStatusReady, PlaybackObjectKey: "staged.mp4",
	})

	var blockRemove atomic.Bool
	blockRemove.Store(true)
	svc := New(Deps{DataDir: root, Store: store})
	svc.removeFile = func(name string) error {
		if blockRemove.Load() && name == stagedPath {
			return os.ErrPermission
		}
		return os.Remove(name)
	}

	// First run renames to .mp4.deleting, resets DB, fails remove, and MUST count skipped=1 (never double-counted).
	cleared, skipped, freed, err := svc.ClearCacheWithBytes("one")
	if err != nil || cleared != 0 || skipped != 1 || freed != 0 {
		t.Fatalf("first ClearCacheWithBytes() = (cleared=%d, skipped=%d, freed=%d, err=%v), want (0, 1, 0, nil)", cleared, skipped, freed, err)
	}
	if _, err := os.Stat(stagedPath); err != nil {
		t.Fatalf("expected staged .deleting file to remain after failed remove: %v", err)
	}

	// InspectCache must account for the leftover .mp4.deleting file.
	count, bytes, err := svc.InspectCache("one")
	if err != nil || count != 1 || bytes != int64(len(body)) {
		t.Fatalf("InspectCache() = (count=%d, bytes=%d, err=%v), want (1, %d, nil)", count, bytes, err, len(body))
	}

	// Once unlocked, subsequent ClearCacheWithBytes reclaims .mp4.deleting and reports freedBytes.
	blockRemove.Store(false)
	cleared, skipped, freed, err = svc.ClearCacheWithBytes("one")
	if err != nil || cleared != 1 || skipped != 0 || freed != int64(len(body)) {
		t.Fatalf("retry ClearCacheWithBytes() = (cleared=%d, skipped=%d, freed=%d, err=%v), want (1, 0, %d, nil)", cleared, skipped, freed, err, len(body))
	}
	if _, err := os.Stat(stagedPath); !os.IsNotExist(err) {
		t.Fatalf("expected staged .deleting file to be removed on retry, stat err=%v", err)
	}
	count, bytes, err = svc.InspectCache("one")
	if err != nil || count != 0 || bytes != 0 {
		t.Fatalf("post-retry InspectCache() = (count=%d, bytes=%d, err=%v), want (0, 0, nil)", count, bytes, err)
	}
}

type asyncTestRunner struct{ wg sync.WaitGroup }

func TestClearCacheRejectsAnotherResourcesCopyKey(t *testing.T) {
	store := &cacheTestStore{}
	root := t.TempDir()
	path := filepath.Join(root, "playback", "other.mp4")
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("other user's preview"), 0o644); err != nil {
		t.Fatal(err)
	}
	store.put(model.Resource{ID: "mine", UserID: "one", Status: model.ResourceStatusReady, Kind: "video", Provider: "local", PlaybackStatus: model.PlaybackStatusReady, PlaybackObjectKey: "other.mp4"})
	if _, err := New(Deps{DataDir: root, Store: store}).ClearCache("one"); err == nil {
		t.Fatal("foreign key accepted")
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatal("foreign preview removed", err)
	}
}

func (r *asyncTestRunner) Go(fn func(context.Context)) bool {
	r.wg.Add(1)
	go func() { defer r.wg.Done(); fn(context.Background()) }()
	return true
}

func TestPlaybackSerializesTranscodesAndReusesReadyCopy(t *testing.T) {
	store, runner := &memStore{}, &asyncTestRunner{}
	root := t.TempDir()
	var active, maxActive, calls atomic.Int32
	svc := New(Deps{DataDir: root, Store: store, Runner: runner, LookPath: func(string) (string, error) { return "fixture", nil }, Transcode: func(ctx context.Context, src, dst string) error {
		calls.Add(1)
		n := active.Add(1)
		if n > maxActive.Load() {
			maxActive.Store(n)
		}
		defer active.Add(-1)
		time.Sleep(10 * time.Millisecond)
		writeCodecMP4(t, dst, "avc1")
		return nil
	}})
	for _, id := range []string{"one", "two", "three"} {
		writeCodecMP4(t, filepath.Join(root, "resources", id+".mp4"), "hvc1")
		r := model.Resource{ID: id, UserID: "user", Status: model.ResourceStatusReady, Kind: "video", Provider: "local", ObjectKey: id + ".mp4"}
		store.put(r)
		svc.MaybeStart(&r)
	}
	runner.wg.Wait()
	if calls.Load() != 3 || maxActive.Load() != 1 {
		t.Fatalf("calls=%d concurrent=%d", calls.Load(), maxActive.Load())
	}
	r, _ := store.ResourceForUser("user", "one")
	svc.MaybeStart(r)
	runner.wg.Wait()
	if calls.Load() != 3 {
		t.Fatal("ready copy transcoded again")
	}
}
