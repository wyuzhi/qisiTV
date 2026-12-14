package playback

import (
	"errors"
	"fmt"
	"infinite-canvas/backend/internal/model"
	"os"
	"path/filepath"
	"strings"
)

// CacheStore only lists completed copies belonging to the authenticated user.
// In-flight work is left alone; original resource objects are never removed.
type CacheStore interface {
	PlaybackCopiesForUser(userID string) ([]model.Resource, error)
	ResetPlaybackCopy(userID, id, objectKey string) error
}

// OrphanChecker is an optional CacheStore extension that reports which resource
// IDs still exist in the database so ClearCache and InspectCache can also find
// orphaned playback/*.mp4 transcodes left behind by already-deleted resources.
type OrphanChecker interface {
	ExistingResourceIDs(ids []string) (map[string]bool, error)
}

func (s *Service) ClearCache(userID string) (int, error) {
	cleared, _, _, err := s.ClearCacheWithBytes(userID)
	return cleared, err
}

// InspectCache returns the count and total bytes of removable playback copies
// (tracked completed/failed copies for userID plus orphaned *.mp4 files whose
// resource row no longer exists). In-flight transcodes and other users' copies
// are never counted.
func (s *Service) InspectCache(userID string) (int, int64, error) {
	if s == nil {
		return 0, 0, nil
	}
	store, ok := s.store.(CacheStore)
	if !ok {
		return 0, 0, nil
	}
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	rows, err := store.PlaybackCopiesForUser(userID)
	if err != nil {
		return 0, 0, err
	}
	seenPaths := map[string]struct{}{}
	count := 0
	var totalBytes int64
	for _, row := range rows {
		if row.PlaybackObjectKey == "" {
			continue
		}
		key, err := copyObjectKey(row.ID)
		if err != nil || key != row.PlaybackObjectKey {
			continue
		}
		path, err := s.copyPath(row.PlaybackObjectKey)
		if err != nil {
			continue
		}
		if err := ensureSafeExistingPath(s.playbackRoot(), path); err != nil {
			continue
		}
		info, err := os.Lstat(path)
		if err != nil || info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			continue
		}
		seenPaths[path] = struct{}{}
		count++
		totalBytes += info.Size()
	}
	orphans, err := s.findOrphanedPlaybackFilesLocked(seenPaths)
	if err != nil {
		return count, totalBytes, err
	}
	for _, item := range orphans {
		count++
		totalBytes += item.size
	}
	return count, totalBytes, nil
}

// ClearCacheWithBytes removes userID's tracked playback copies and any orphaned
// playback/*.mp4 files whose resource row no longer exists, returning cleared
// count, skipped count (e.g. files locked by active playback on Windows), and
// freed byte size. Validation/security errors abort immediately; single-file
// lock errors skip that file while preserving its DB pointer so playback stays
// consistent.
func (s *Service) ClearCacheWithBytes(userID string) (int, int, int64, error) {
	store, ok := s.store.(CacheStore)
	if !ok {
		return 0, 0, 0, fmt.Errorf("视频预览缓存暂时无法清理")
	}
	renameFn := s.renameFile
	if renameFn == nil {
		renameFn = os.Rename
	}
	removeFn := s.removeFile
	if removeFn == nil {
		removeFn = os.Remove
	}
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	rows, err := store.PlaybackCopiesForUser(userID)
	if err != nil {
		return 0, 0, 0, err
	}
	seenPaths := map[string]struct{}{}
	cleared := 0
	skipped := 0
	var freedBytes int64
	for _, row := range rows {
		path := ""
		var fileSize int64
		hasFile := false
		if row.PlaybackObjectKey != "" {
			key, err := copyObjectKey(row.ID)
			if err != nil || key != row.PlaybackObjectKey {
				return cleared, skipped, freedBytes, fmt.Errorf("视频预览缓存记录无效，无法清理")
			}
			path, err = s.copyPath(row.PlaybackObjectKey)
			if err != nil {
				return cleared, skipped, freedBytes, err
			}
			if err := ensureSafeExistingPath(s.playbackRoot(), path); err != nil && !errors.Is(err, os.ErrNotExist) {
				return cleared, skipped, freedBytes, err
			}
			if info, statErr := os.Lstat(path); statErr == nil && !info.IsDir() && info.Mode()&os.ModeSymlink == 0 {
				fileSize = info.Size()
				hasFile = true
			}
		}
		if path != "" {
			seenPaths[path] = struct{}{}
		}
		// Move the file aside BEFORE resetting DB metadata: on Windows an open
		// video file rejects rename, so locked files are skipped without wiping
		// their DB pointer; if the DB reset fails we rename back cleanly.
		stagedPath := ""
		if hasFile {
			stagedPath = path + ".deleting"
			if renameErr := renameFn(path, stagedPath); renameErr != nil {
				if !errors.Is(renameErr, os.ErrNotExist) {
					skipped++
					continue
				}
				stagedPath = ""
				fileSize = 0
			}
		}
		if err := store.ResetPlaybackCopy(userID, row.ID, row.PlaybackObjectKey); err != nil {
			if stagedPath != "" {
				_ = renameFn(stagedPath, path)
			}
			return cleared, skipped, freedBytes, err
		}
		if stagedPath != "" {
			if rmErr := removeFn(stagedPath); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
				seenPaths[stagedPath] = struct{}{}
				skipped++
				continue
			}
			freedBytes += fileSize
		}
		cleared++
	}
	orphans, err := s.findOrphanedPlaybackFilesLocked(seenPaths)
	if err != nil {
		return cleared, skipped, freedBytes, err
	}
	for _, item := range orphans {
		if rmErr := removeFn(item.path); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
			skipped++
			continue
		}
		cleared++
		freedBytes += item.size
	}
	return cleared, skipped, freedBytes, nil
}

type orphanedPlaybackFile struct {
	path string
	size int64
}

func (s *Service) findOrphanedPlaybackFilesLocked(skipPaths map[string]struct{}) ([]orphanedPlaybackFile, error) {
	if strings.TrimSpace(s.dataDir) == "" {
		return nil, nil
	}
	checker := s.orphanChecker
	if checker == nil {
		checker, _ = s.store.(OrphanChecker)
	}
	root := s.playbackRoot()
	entries, err := os.ReadDir(root)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	type candidate struct {
		id   string
		path string
		size int64
	}
	orphans := make([]orphanedPlaybackFile, 0)
	candidates := make([]candidate, 0, len(entries))
	ids := make([]string, 0, len(entries))
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || strings.HasPrefix(name, ".") {
			continue
		}
		lowerName := strings.ToLower(name)
		isStagedDeleting := strings.HasSuffix(lowerName, ".mp4.deleting")
		isMP4 := !isStagedDeleting && strings.HasSuffix(lowerName, ".mp4")
		if !isStagedDeleting && (!isMP4 || checker == nil) {
			continue
		}
		path := filepath.Join(root, name)
		if _, already := skipPaths[path]; already {
			continue
		}
		if err := ensureSafeExistingPath(root, path); err != nil {
			continue
		}
		info, statErr := os.Lstat(path)
		if statErr != nil || info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			continue
		}
		if isStagedDeleting {
			orphans = append(orphans, orphanedPlaybackFile{path: path, size: info.Size()})
			continue
		}
		stem := strings.TrimSpace(name[:len(name)-4])
		if stem == "" {
			continue
		}
		candidates = append(candidates, candidate{id: stem, path: path, size: info.Size()})
		ids = append(ids, stem)
	}
	if len(candidates) == 0 || checker == nil {
		return orphans, nil
	}
	existing, err := checker.ExistingResourceIDs(ids)
	if err != nil {
		return nil, err
	}
	for _, item := range candidates {
		if existing[item.id] {
			continue
		}
		orphans = append(orphans, orphanedPlaybackFile{path: item.path, size: item.size})
	}
	return orphans, nil
}

// Prepare owns retry and missing-copy recovery under the same lock as cache clearing.
// Resource ownership has already been checked by the caller's resource domain.
func (s *Service) Prepare(resource *model.Resource) error {
	if s == nil || resource == nil || resource.Kind != "video" {
		return nil
	}
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	missing := false
	if resource.PlaybackStatus == model.PlaybackStatusReady {
		if resource.PlaybackObjectKey == "" {
			missing = true
		} else {
			path, err := s.copyPath(resource.PlaybackObjectKey)
			if err != nil {
				return err
			}
			if err := ensureSafeExistingPath(s.playbackRoot(), path); err != nil {
				if !errors.Is(err, os.ErrNotExist) {
					return err
				}
				missing = true
			}
		}
	}
	if resource.PlaybackStatus == model.PlaybackStatusFailed || missing {
		store, ok := s.store.(CacheStore)
		if !ok {
			return fmt.Errorf("视频预览暂时无法重新准备")
		}
		if err := store.ResetPlaybackCopy(resource.UserID, resource.ID, resource.PlaybackObjectKey); err != nil {
			return err
		}
		resource.PlaybackStatus = model.PlaybackStatusNone
		resource.PlaybackObjectKey = ""
	}
	s.maybeStart(resource, true)
	return nil
}
