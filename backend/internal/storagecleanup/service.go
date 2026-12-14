package storagecleanup

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"infinite-canvas/backend/internal/asset"
	"infinite-canvas/backend/internal/kernel"
	"infinite-canvas/backend/internal/playback"
	"infinite-canvas/backend/internal/repository"
)

const (
	defaultManualGraceWindow = 15 * time.Minute
	defaultUpdateGraceWindow = 24 * time.Hour
	autoGCWindowHours        = 24
	detachedScanBatchSize    = 500
)

// Options configures the unified storage cleanup domain service.
type Options struct {
	DataDir         string
	Repo            *repository.Repository
	Assets          *asset.Service
	Playback        *playback.Service
	CloudSyncActive func() bool
	MigrationActive func() bool
	ManualGrace     time.Duration
	UpdateGrace     time.Duration
	Now             func() time.Time
}

// Service owns dry-run storage inspection and safe categorized cleanup across
// local workspace directories and SQLite resource metadata.
type Service struct {
	dataDir         string
	repo            *repository.Repository
	assets          *asset.Service
	playback        *playback.Service
	cloudSyncActive func() bool
	migrationActive func() bool
	manualGrace     time.Duration
	updateGrace     time.Duration
	nowFn           func() time.Time
	runMu           sync.Mutex
}

func New(opts Options) *Service {
	manualGrace := opts.ManualGrace
	if manualGrace <= 0 {
		manualGrace = defaultManualGraceWindow
	}
	updateGrace := opts.UpdateGrace
	if updateGrace <= 0 {
		updateGrace = defaultUpdateGraceWindow
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	return &Service{
		dataDir:         strings.TrimSpace(opts.DataDir),
		repo:            opts.Repo,
		assets:          opts.Assets,
		playback:        opts.Playback,
		cloudSyncActive: opts.CloudSyncActive,
		migrationActive: opts.MigrationActive,
		manualGrace:     manualGrace,
		updateGrace:     updateGrace,
		nowFn:           nowFn,
	}
}

func (s *Service) activeBlockReason() (string, string) {
	if s.migrationActive != nil && s.migrationActive() {
		return ReasonStorageMigrationInProgress, "正在迁移存储目录，请等待迁移完成后再清理"
	}
	if s.cloudSyncActive != nil && s.cloudSyncActive() {
		return ReasonCloudSyncInProgress, "正在进行云同步传输，请等待同步完成后再清理"
	}
	return "", ""
}

func (s *Service) conflictIfBlocked() error {
	if reason, msg := s.activeBlockReason(); reason != "" {
		return &kernel.AppError{
			Status:  http.StatusConflict,
			Code:    http.StatusConflict,
			Reason:  kernel.ErrorReason(reason),
			Message: msg,
		}
	}
	return nil
}

func (s *Service) now() time.Time {
	if s != nil && s.nowFn != nil {
		return s.nowFn()
	}
	return time.Now()
}

func (s *Service) hasActiveWorkspaceTasks() bool {
	if s.repo == nil {
		return false
	}
	active, err := s.repo.HasAnyActiveGenerationTasks()
	if err != nil {
		return true // Fail closed on query failure.
	}
	return active
}

type activeChunkChecker struct {
	svc              *Service
	reservationKeys  map[string]struct{}
	reservationsLoad bool
}

func (c *activeChunkChecker) isActive(sessionID string) bool {
	if c.svc.assets != nil && c.svc.assets.HasActiveChunkSession(sessionID) {
		return true
	}
	if !c.reservationsLoad {
		c.reservationsLoad = true
		c.reservationKeys = map[string]struct{}{}
		if c.svc.repo != nil {
			if rows, err := c.svc.repo.ListUploadReservations(); err == nil {
				for _, row := range rows {
					c.reservationKeys[row.UserID+"\x00"+row.Identity] = struct{}{}
				}
			}
		}
	}
	if len(c.reservationKeys) == 0 {
		return false
	}
	metaPath := filepath.Join(c.svc.dataDir, "chunk-sessions", sessionID, "meta.json")
	payload, err := os.ReadFile(metaPath)
	if err != nil {
		return false
	}
	var meta struct {
		UserID   string `json:"userId"`
		Identity string `json:"identity"`
	}
	if json.Unmarshal(payload, &meta) != nil {
		return false
	}
	_, reserved := c.reservationKeys[strings.TrimSpace(meta.UserID)+"\x00"+strings.TrimSpace(meta.Identity)]
	return reserved
}

type tempFilesPlan struct {
	files       []diskFile
	chunkDirs   []staleChunkSessionDir
	exportTemps []diskFile
	totalCount  int
	totalBytes  int64
	exportCount int
	exportBytes int64
}

func (s *Service) scanTempAndExportTemps(ctx context.Context, cutoff time.Time, crashTemps []diskFile) (tempFilesPlan, error) {
	var plan tempFilesPlan
	if s.dataDir == "" {
		return plan, nil
	}
	plan.files = append(plan.files, crashTemps...)

	// Protect scratch directories (cache/tmp, tmp, cache/artifact-downloads)
	// whenever any workspace task (render, ffmpeg, download, generation) is active.
	activeTasks := s.hasActiveWorkspaceTasks()
	if !activeTasks {
		cacheTmp, err := scanDirFiles(ctx, filepath.Join(s.dataDir, "cache", "tmp"), &cutoff, nil)
		if err != nil {
			return plan, err
		}
		plan.files = append(plan.files, cacheTmp...)

		rootTmp, err := scanDirFiles(ctx, filepath.Join(s.dataDir, "tmp"), &cutoff, nil)
		if err != nil {
			return plan, err
		}
		for _, f := range rootTmp {
			if isProjectExportTempName(filepath.Base(f.path)) {
				plan.exportTemps = append(plan.exportTemps, f)
			} else {
				plan.files = append(plan.files, f)
			}
		}

		downloads, err := scanDirFiles(ctx, filepath.Join(s.dataDir, "cache", "artifact-downloads"), &cutoff, nil)
		if err != nil {
			return plan, err
		}
		plan.files = append(plan.files, downloads...)
	}

	if s.cloudSyncActive == nil || !s.cloudSyncActive() {
		syncTmp, err := scanDirFiles(ctx, filepath.Join(s.dataDir, "cache", "cloudsync-tmp"), &cutoff, nil)
		if err != nil {
			return plan, err
		}
		plan.files = append(plan.files, syncTmp...)
	}

	updateCutoff := s.now().Add(-s.updateGrace)
	updates, err := scanDirFiles(ctx, filepath.Join(s.dataDir, "cache", "updates"), &updateCutoff, nil)
	if err != nil {
		return plan, err
	}
	plan.files = append(plan.files, updates...)

	checker := &activeChunkChecker{svc: s}
	chunkDirs, err := scanStaleChunkSessions(ctx, s.dataDir, cutoff, checker.isActive)
	if err != nil {
		return plan, err
	}
	plan.chunkDirs = chunkDirs

	plan.totalCount, plan.totalBytes = sumDiskFiles(plan.files)
	for _, dir := range plan.chunkDirs {
		plan.totalCount += dir.fileCount
		plan.totalBytes += dir.bytes
	}
	plan.exportCount, plan.exportBytes = sumDiskFiles(plan.exportTemps)
	return plan, nil
}

// Preview performs a read-only dry-run scan of all four cleanup categories.
func (s *Service) Preview(ctx context.Context, userID string) (Preview, error) {
	if s == nil {
		return Preview{}, kernel.NewAppError(http.StatusServiceUnavailable, "存储清理服务尚未就绪")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	now := s.now()
	cutoff := now.Add(-s.manualGrace)
	blockReason, _ := s.activeBlockReason()

	totalWorkspaceBytes, diskFreeBytes := workspaceDiskTotals(ctx, s.dataDir)
	if err := ctx.Err(); err != nil {
		return Preview{}, err
	}

	detached, err := s.scanDetachedResources(ctx, userID, cutoff)
	if err != nil {
		return Preview{}, err
	}
	trackedKeys := map[string]struct{}{}
	if s.repo != nil {
		trackedKeys, err = s.repo.LocalTrackedObjectKeys()
		if err != nil {
			return Preview{}, err
		}
	}
	orphanFiles, crashTemps, err := scanUntrackedResourceFiles(ctx, s.dataDir, trackedKeys, cutoff)
	if err != nil {
		return Preview{}, err
	}
	orphanCount, orphanBytes := sumDiskFiles(orphanFiles)

	previewFiles, err := scanPreviewCacheFiles(ctx, filepath.Join(s.dataDir, "cache", "previews"), cutoff)
	if err != nil {
		return Preview{}, err
	}
	mountPreviewFiles, err := scanPreviewCacheFiles(ctx, filepath.Join(s.dataDir, "cache", "mount-previews"), cutoff)
	if err != nil {
		return Preview{}, err
	}
	previewCount, previewBytes := sumDiskFiles(previewFiles)
	mountCount, mountBytes := sumDiskFiles(mountPreviewFiles)
	playbackCount, playbackBytes := 0, int64(0)
	if s.playback != nil {
		if c, b, pbErr := s.playback.InspectCache(userID); pbErr == nil {
			playbackCount, playbackBytes = c, b
		}
	}

	tempPlan, err := s.scanTempAndExportTemps(ctx, cutoff, crashTemps)
	if err != nil {
		return Preview{}, err
	}

	stats := map[string]struct {
		count int
		bytes int64
	}{
		CategoryUnusedResources: {
			count: detached.unusedCount + orphanCount,
			bytes: detached.unusedBytes + orphanBytes,
		},
		CategoryStaleExports: {
			count: detached.exportCount + tempPlan.exportCount,
			bytes: detached.exportBytes + tempPlan.exportBytes,
		},
		CategoryRegenerableCaches: {
			count: previewCount + mountCount + playbackCount,
			bytes: previewBytes + mountBytes + playbackBytes,
		},
		CategoryTempFiles: {
			count: tempPlan.totalCount,
			bytes: tempPlan.totalBytes,
		},
	}

	categories := make([]CategorySummary, 0, len(orderedCategories))
	var reclaimable int64
	for _, meta := range orderedCategories {
		st := stats[meta.key]
		reclaimable += st.bytes
		categories = append(categories, CategorySummary{
			Key:             meta.key,
			Label:           meta.label,
			Description:     meta.description,
			FileCount:       st.count,
			Bytes:           st.bytes,
			DefaultSelected: meta.defaultSelected,
		})
	}
	graceMinutes := int(s.manualGrace / time.Minute)
	if graceMinutes < 1 {
		graceMinutes = 1
	}
	return Preview{
		TotalWorkspaceBytes:     totalWorkspaceBytes,
		DiskFreeBytes:           diskFreeBytes,
		ReclaimableBytes:        reclaimable,
		ActiveTransferBlocked:   blockReason != "",
		BlockReason:             blockReason,
		ProtectionWindowMinutes: graceMinutes,
		AutoGCWindowHours:       autoGCWindowHours,
		ScannedAt:               now.UTC().Format(time.RFC3339),
		Categories:              categories,
	}, nil
}

// Cleanup serially deletes files belonging to the requested categories while
// enforcing transfer/migration locks, grace windows, and transactional guards.
func (s *Service) Cleanup(ctx context.Context, userID string, rawCategories []string) (CleanupResult, error) {
	if s == nil {
		return CleanupResult{}, kernel.NewAppError(http.StatusServiceUnavailable, "存储清理服务尚未就绪")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	categories, err := NormalizeCategories(rawCategories)
	if err != nil {
		return CleanupResult{}, err
	}
	if blockErr := s.conflictIfBlocked(); blockErr != nil {
		return CleanupResult{}, blockErr
	}

	s.runMu.Lock()
	defer s.runMu.Unlock()

	if blockErr := s.conflictIfBlocked(); blockErr != nil {
		return CleanupResult{}, blockErr
	}

	selected := make(map[string]bool, len(categories))
	for _, c := range categories {
		selected[c] = true
	}

	now := s.now()
	cutoff := now.Add(-s.manualGrace)
	var result CleanupResult
	deletedDBRows := 0

	if selected[CategoryUnusedResources] || selected[CategoryStaleExports] {
		removed, skipped, jobs, freed, delErr := s.cleanupDetachedResources(
			ctx, userID, cutoff,
			selected[CategoryUnusedResources],
			selected[CategoryStaleExports],
		)
		if delErr != nil {
			return CleanupResult{}, delErr
		}
		result.RemovedFiles += removed
		result.SkippedFiles += skipped
		result.FreedBytes += freed
		deletedDBRows += removed
		if jobs > 0 && s.assets != nil {
			_, _ = s.assets.DrainDeletionJobsSync(ctx, jobs+32)
		}
	}

	if selected[CategoryUnusedResources] || selected[CategoryTempFiles] || selected[CategoryStaleExports] {
		if blockErr := s.conflictIfBlocked(); blockErr != nil {
			return CleanupResult{}, blockErr
		}
		trackedKeys := map[string]struct{}{}
		if s.repo != nil {
			var trackedErr error
			trackedKeys, trackedErr = s.repo.LocalTrackedObjectKeys()
			if trackedErr != nil {
				return CleanupResult{}, trackedErr
			}
		}
		orphanFiles, crashTemps, scanErr := scanUntrackedResourceFiles(ctx, s.dataDir, trackedKeys, cutoff)
		if scanErr != nil {
			return CleanupResult{}, scanErr
		}
		if selected[CategoryUnusedResources] && len(orphanFiles) > 0 {
			removed, skipped, freed, orphanErr := s.removeUntrackedOrphans(orphanFiles, cutoff)
			if orphanErr != nil {
				return CleanupResult{}, orphanErr
			}
			result.RemovedFiles += removed
			result.SkippedFiles += skipped
			result.FreedBytes += freed
		}
		if selected[CategoryStaleExports] || selected[CategoryTempFiles] {
			if blockErr := s.conflictIfBlocked(); blockErr != nil {
				return CleanupResult{}, blockErr
			}
			tempPlan, tempErr := s.scanTempAndExportTemps(ctx, cutoff, crashTemps)
			if tempErr != nil {
				return CleanupResult{}, tempErr
			}
			if selected[CategoryStaleExports] {
				for _, f := range tempPlan.exportTemps {
					if blockErr := s.conflictIfBlocked(); blockErr != nil {
						return CleanupResult{}, blockErr
					}
					if removed, freed := safeRemoveFile(f, &cutoff); removed {
						result.RemovedFiles++
						result.FreedBytes += freed
					} else {
						result.SkippedFiles++
					}
				}
			}
			if selected[CategoryTempFiles] {
				for _, f := range tempPlan.files {
					if blockErr := s.conflictIfBlocked(); blockErr != nil {
						return CleanupResult{}, blockErr
					}
					if removed, freed := safeRemoveFile(f, &cutoff); removed {
						result.RemovedFiles++
						result.FreedBytes += freed
					} else {
						result.SkippedFiles++
					}
				}
				for _, dir := range tempPlan.chunkDirs {
					if blockErr := s.conflictIfBlocked(); blockErr != nil {
						return CleanupResult{}, blockErr
					}
					if safeRemoveDir(dir) {
						result.RemovedFiles += dir.fileCount
						result.FreedBytes += dir.bytes
					} else {
						result.SkippedFiles += dir.fileCount
					}
				}
			}
		}
	}

	if selected[CategoryRegenerableCaches] {
		if blockErr := s.conflictIfBlocked(); blockErr != nil {
			return CleanupResult{}, blockErr
		}
		for _, sub := range []string{filepath.Join("cache", "previews"), filepath.Join("cache", "mount-previews")} {
			files, scanErr := scanPreviewCacheFiles(ctx, filepath.Join(s.dataDir, sub), cutoff)
			if scanErr != nil {
				return CleanupResult{}, scanErr
			}
			for _, f := range files {
				if blockErr := s.conflictIfBlocked(); blockErr != nil {
					return CleanupResult{}, blockErr
				}
				if removed, freed := safeRemoveFile(f, nil); removed {
					result.RemovedFiles++
					result.FreedBytes += freed
				} else {
					result.SkippedFiles++
				}
			}
		}
		if s.playback != nil {
			if blockErr := s.conflictIfBlocked(); blockErr != nil {
				return CleanupResult{}, blockErr
			}
			cleared, skipped, freed, pbErr := s.playback.ClearCacheWithBytes(userID)
			if pbErr != nil {
				return CleanupResult{}, pbErr
			}
			result.RemovedFiles += cleared
			result.SkippedFiles += skipped
			result.FreedBytes += freed
		}
	}

	if deletedDBRows > 0 && s.repo != nil {
		_ = s.repo.IncrementalVacuum(4000)
	}

	remaining, err := s.Preview(ctx, userID)
	if err != nil {
		return CleanupResult{}, err
	}
	result.Remaining = remaining
	return result, nil
}

func (s *Service) withStorageLock(fn func() error) error {
	if s.assets != nil {
		return s.assets.WithStorageLock(fn)
	}
	return fn()
}

func (s *Service) removeUntrackedOrphans(orphans []diskFile, cutoff time.Time) (removed int, skipped int, freed int64, err error) {
	if s.repo == nil {
		return 0, len(orphans), 0, nil
	}
	lockErr := s.withStorageLock(func() error {
		if blockErr := s.conflictIfBlocked(); blockErr != nil {
			return blockErr
		}
		trackedRaw, trackedErr := s.repo.LocalTrackedObjectKeys()
		if trackedErr != nil {
			skipped += len(orphans)
			return nil
		}
		tracked := buildTrackedKeySet(trackedRaw)
		for _, f := range orphans {
			if blockErr := s.conflictIfBlocked(); blockErr != nil {
				return blockErr
			}
			folded := foldResourceKey(f.relKey)
			if folded == "" {
				skipped++
				continue
			}
			if _, nowTracked := tracked[folded]; nowTracked {
				skipped++
				continue
			}
			if ok, size := safeRemoveFile(f, &cutoff); ok {
				removed++
				freed += size
			} else {
				skipped++
			}
		}
		return nil
	})
	return removed, skipped, freed, lockErr
}
