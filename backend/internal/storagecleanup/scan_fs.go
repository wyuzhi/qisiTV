package storagecleanup

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"infinite-canvas/backend/internal/desktopstorage"
)

type diskFile struct {
	root       string
	path       string
	relKey     string
	size       int64
	maxModTime *time.Time
}

func workspaceDiskTotals(ctx context.Context, dataDir string) (int64, uint64) {
	if strings.TrimSpace(dataDir) == "" {
		return 0, 0
	}
	var total int64
	_ = filepath.WalkDir(dataDir, func(_ string, entry fs.DirEntry, walkErr error) error {
		if ctx != nil && ctx.Err() != nil {
			return ctx.Err()
		}
		if walkErr != nil {
			return nil
		}
		if entry.Type()&os.ModeSymlink != 0 {
			if entry.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if entry.Type().IsRegular() {
			if info, err := entry.Info(); err == nil {
				total += info.Size()
			}
		}
		return nil
	})
	free, _ := desktopstorage.FreeBytes(dataDir)
	return total, free
}

func isProjectExportTempName(name string) bool {
	return strings.HasPrefix(name, "project-export-") && strings.HasSuffix(strings.ToLower(name), ".zip")
}

func isResourceTempName(name string) bool {
	return strings.HasPrefix(name, ".beeftv-resource-")
}

func isCaseInsensitiveResourceFS() bool {
	return runtime.GOOS == "darwin" || runtime.GOOS == "windows"
}

func foldResourceKey(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	slashed := strings.ReplaceAll(trimmed, "\\", "/")
	cleaned := path.Clean(slashed)
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") || strings.HasPrefix(cleaned, "/") {
		return ""
	}
	if isCaseInsensitiveResourceFS() {
		return strings.ToLower(cleaned)
	}
	return cleaned
}

func buildTrackedKeySet(raw map[string]struct{}) map[string]struct{} {
	if len(raw) == 0 {
		return map[string]struct{}{}
	}
	out := make(map[string]struct{}, len(raw))
	for k := range raw {
		if folded := foldResourceKey(k); folded != "" {
			out[folded] = struct{}{}
		}
	}
	return out
}

// scanUntrackedResourceFiles walks <dataDir>/resources strictly without
// following symlinks and classifies files not referenced by any DB resource or
// deletion job into crash temp leftovers (.beeftv-resource-*) and untracked
// orphan files, both gated by cutoff.
func scanUntrackedResourceFiles(ctx context.Context, dataDir string, trackedKeys map[string]struct{}, cutoff time.Time) (orphans []diskFile, crashTemps []diskFile, err error) {
	root := filepath.Join(dataDir, "resources")
	if _, statErr := os.Stat(root); statErr != nil {
		if os.IsNotExist(statErr) {
			return nil, nil, nil
		}
		return nil, nil, statErr
	}
	resolvedRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil, nil
		}
		return nil, nil, err
	}
	trackedSet := buildTrackedKeySet(trackedKeys)
	err = filepath.WalkDir(resolvedRoot, func(filePath string, entry fs.DirEntry, walkErr error) error {
		if ctx != nil && ctx.Err() != nil {
			return ctx.Err()
		}
		if walkErr != nil {
			return nil
		}
		if entry.Type()&os.ModeSymlink != 0 {
			if entry.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if !entry.Type().IsRegular() {
			return nil
		}
		info, infoErr := entry.Info()
		if infoErr != nil {
			return nil
		}
		if info.ModTime().After(cutoff) {
			return nil
		}
		rel, relErr := filepath.Rel(resolvedRoot, filePath)
		if relErr != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			return nil
		}
		relKey := filepath.ToSlash(rel)
		if isResourceTempName(entry.Name()) {
			c := cutoff
			crashTemps = append(crashTemps, diskFile{root: resolvedRoot, path: filePath, relKey: relKey, size: info.Size(), maxModTime: &c})
			return nil
		}
		folded := foldResourceKey(relKey)
		if folded == "" {
			return nil
		}
		if _, tracked := trackedSet[folded]; tracked {
			return nil
		}
		c := cutoff
		orphans = append(orphans, diskFile{root: resolvedRoot, path: filePath, relKey: relKey, size: info.Size(), maxModTime: &c})
		return nil
	})
	return orphans, crashTemps, err
}

// scanPreviewCacheFiles walks a regenerable preview cache directory while
// protecting dot-prefixed atomic temp files (.preview-*, .lm-preview-*) newer
// than dotCutoff so concurrent thumbnail generation is never interrupted.
func scanPreviewCacheFiles(ctx context.Context, dir string, dotCutoff time.Time) ([]diskFile, error) {
	if _, statErr := os.Stat(dir); statErr != nil {
		if os.IsNotExist(statErr) {
			return nil, nil
		}
		return nil, statErr
	}
	resolvedRoot, err := filepath.EvalSymlinks(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	var files []diskFile
	err = filepath.WalkDir(resolvedRoot, func(filePath string, entry fs.DirEntry, walkErr error) error {
		if ctx != nil && ctx.Err() != nil {
			return ctx.Err()
		}
		if walkErr != nil {
			return nil
		}
		if entry.Type()&os.ModeSymlink != 0 {
			if entry.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if !entry.Type().IsRegular() {
			return nil
		}
		info, infoErr := entry.Info()
		if infoErr != nil {
			return nil
		}
		var maxModTime *time.Time
		if strings.HasPrefix(entry.Name(), ".") {
			if info.ModTime().After(dotCutoff) {
				return nil
			}
			c := dotCutoff
			maxModTime = &c
		}
		files = append(files, diskFile{root: resolvedRoot, path: filePath, size: info.Size(), maxModTime: maxModTime})
		return nil
	})
	return files, err
}

func scanDirFiles(ctx context.Context, dir string, cutoff *time.Time, keep func(name string) bool) ([]diskFile, error) {
	if _, statErr := os.Stat(dir); statErr != nil {
		if os.IsNotExist(statErr) {
			return nil, nil
		}
		return nil, statErr
	}
	resolvedRoot, err := filepath.EvalSymlinks(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	var files []diskFile
	err = filepath.WalkDir(resolvedRoot, func(path string, entry fs.DirEntry, walkErr error) error {
		if ctx != nil && ctx.Err() != nil {
			return ctx.Err()
		}
		if walkErr != nil {
			return nil
		}
		if entry.Type()&os.ModeSymlink != 0 {
			if entry.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if !entry.Type().IsRegular() {
			return nil
		}
		if keep != nil && !keep(entry.Name()) {
			return nil
		}
		info, infoErr := entry.Info()
		if infoErr != nil {
			return nil
		}
		if cutoff != nil && info.ModTime().After(*cutoff) {
			return nil
		}
		files = append(files, diskFile{root: resolvedRoot, path: path, size: info.Size(), maxModTime: cutoff})
		return nil
	})
	return files, err
}

type staleChunkSessionDir struct {
	root      string
	path      string
	fileCount int
	bytes     int64
}

func scanStaleChunkSessions(ctx context.Context, dataDir string, cutoff time.Time, isActive func(sessionID string) bool) ([]staleChunkSessionDir, error) {
	root := filepath.Join(dataDir, "chunk-sessions")
	if _, statErr := os.Stat(root); statErr != nil {
		if os.IsNotExist(statErr) {
			return nil, nil
		}
		return nil, statErr
	}
	resolvedRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	entries, err := os.ReadDir(resolvedRoot)
	if err != nil {
		return nil, err
	}
	var dirs []staleChunkSessionDir
	for _, entry := range entries {
		if ctx != nil && ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if !entry.IsDir() || entry.Type()&os.ModeSymlink != 0 {
			continue
		}
		sessionID := entry.Name()
		if isActive != nil && isActive(sessionID) {
			continue
		}
		dirPath := filepath.Join(resolvedRoot, sessionID)
		dirInfo, statErr := os.Lstat(dirPath)
		if statErr != nil || dirInfo.Mode()&os.ModeSymlink != 0 {
			continue
		}
		newest := dirInfo.ModTime()
		fileCount := 0
		var bytes int64
		_ = filepath.WalkDir(dirPath, func(_ string, child fs.DirEntry, walkErr error) error {
			if walkErr != nil || child.Type()&os.ModeSymlink != 0 {
				return nil
			}
			info, infoErr := child.Info()
			if infoErr != nil {
				return nil
			}
			if info.ModTime().After(newest) {
				newest = info.ModTime()
			}
			if child.Type().IsRegular() {
				fileCount++
				bytes += info.Size()
			}
			return nil
		})
		if newest.After(cutoff) {
			continue
		}
		if fileCount == 0 {
			fileCount = 1
		}
		dirs = append(dirs, staleChunkSessionDir{
			root:      resolvedRoot,
			path:      dirPath,
			fileCount: fileCount,
			bytes:     bytes,
		})
	}
	return dirs, nil
}

func isStrictlyInsideRoot(resolvedRoot, target string) error {
	resolvedTarget, err := filepath.EvalSymlinks(target)
	if err != nil {
		return err
	}
	rel, err := filepath.Rel(resolvedRoot, resolvedTarget)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return errors.New("path escapes cleanup root")
	}
	return nil
}

func safeRemoveFile(file diskFile, fallbackCutoff *time.Time) (removed bool, freedBytes int64) {
	info, err := os.Lstat(file.path)
	if err != nil || info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return false, 0
	}
	effectiveCutoff := file.maxModTime
	if effectiveCutoff == nil {
		effectiveCutoff = fallbackCutoff
	}
	if effectiveCutoff != nil && info.ModTime().After(*effectiveCutoff) {
		return false, 0
	}
	if err := isStrictlyInsideRoot(file.root, file.path); err != nil {
		return false, 0
	}
	size := info.Size()
	if err := os.Remove(file.path); err != nil {
		return false, 0
	}
	pruneEmptySubdirs(file.root, filepath.Dir(file.path))
	return true, size
}

func safeRemoveDir(dir staleChunkSessionDir) (removed bool) {
	info, err := os.Lstat(dir.path)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return false
	}
	if err := isStrictlyInsideRoot(dir.root, dir.path); err != nil {
		return false
	}
	if err := os.RemoveAll(dir.path); err != nil {
		return false
	}
	return true
}

func pruneEmptySubdirs(resolvedRoot, startDir string) {
	current := filepath.Clean(startDir)
	rootClean := filepath.Clean(resolvedRoot)
	for current != rootClean && current != "." && current != string(filepath.Separator) {
		if err := isStrictlyInsideRoot(rootClean, current); err != nil {
			return
		}
		entries, err := os.ReadDir(current)
		if err != nil || len(entries) > 0 {
			return
		}
		if err := os.Remove(current); err != nil {
			return
		}
		parent := filepath.Dir(current)
		if parent == current {
			return
		}
		current = parent
	}
}

func sumDiskFiles(files []diskFile) (int, int64) {
	var total int64
	for _, f := range files {
		total += f.size
	}
	return len(files), total
}
