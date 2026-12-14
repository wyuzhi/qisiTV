package storagecleanup

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"

	"infinite-canvas/backend/internal/asset"
	"infinite-canvas/backend/internal/assets"
	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/repository"
)

type detachedBatch struct {
	resources []model.Resource
	watermark repository.SQLiteSnapshotWatermark
}

type detachedScan struct {
	unusedCount int
	unusedBytes int64
	exportCount int
	exportBytes int64
}

func isProjectExportResource(resource model.Resource, exportReceiptIDs map[string]struct{}) bool {
	if resource.UploadKey != nil && strings.HasPrefix(strings.TrimSpace(*resource.UploadKey), "project-export:") {
		return true
	}
	_, inReceipt := exportReceiptIDs[resource.ID]
	return inReceipt
}

// scanDetachedResources performs a read-only dry-run scan of all detached DB
// resources for userID older than cutoff, classifying them into general unused
// media vs stale/superseded project exports.
func (s *Service) scanDetachedResources(ctx context.Context, userID string, cutoff time.Time) (detachedScan, error) {
	var result detachedScan
	if s.repo == nil || strings.TrimSpace(userID) == "" {
		return result, nil
	}
	exportReceiptIDs, err := s.repo.ProjectExportReceiptResourceIDs(userID)
	if err != nil {
		return result, err
	}
	seenPhysical := map[string]struct{}{}
	afterID := ""
	for {
		if ctx != nil && ctx.Err() != nil {
			return result, ctx.Err()
		}
		candidates, err := s.repo.ManualResourceCleanupCandidatesAfter(userID, cutoff, afterID, detachedScanBatchSize)
		if err != nil {
			return result, err
		}
		if len(candidates) == 0 {
			break
		}
		afterID = candidates[len(candidates)-1].ID
		detached, _, err := s.filterDetachedCandidates(userID, candidates)
		if err != nil {
			return result, err
		}
		if len(detached) > 0 {
			detachedIDs := make([]string, 0, len(detached))
			for _, res := range detached {
				detachedIDs = append(detachedIDs, res.ID)
			}
			for _, res := range detached {
				fileBytes := s.measureReclaimableResourceBytes(res, detachedIDs, seenPhysical)
				if isProjectExportResource(res, exportReceiptIDs) {
					result.exportCount++
					result.exportBytes += fileBytes
				} else {
					result.unusedCount++
					result.unusedBytes += fileBytes
				}
			}
		}
		if len(candidates) < detachedScanBatchSize {
			break
		}
	}
	return result, nil
}

// cleanupDetachedResources streams cursor pages one batch at a time, taking a
// fresh SQLite watermark right before deleting each page so multi-batch runs
// never trigger self-induced ErrResourceCleanupSnapshotStale full rescans, and
// rechecking active sync/migration locks before every write page.
func (s *Service) cleanupDetachedResources(
	ctx context.Context,
	userID string,
	cutoff time.Time,
	cleanUnused bool,
	cleanExports bool,
) (removedTotal int, skippedTotal int, jobsTotal int, freedTotal int64, err error) {
	if s.repo == nil || strings.TrimSpace(userID) == "" || (!cleanUnused && !cleanExports) {
		return 0, 0, 0, 0, nil
	}
	exportReceiptIDs, err := s.repo.ProjectExportReceiptResourceIDs(userID)
	if err != nil {
		return 0, 0, 0, 0, err
	}
	afterID := ""
	for {
		if ctx != nil && ctx.Err() != nil {
			return removedTotal, skippedTotal, jobsTotal, freedTotal, ctx.Err()
		}
		if blockErr := s.conflictIfBlocked(); blockErr != nil {
			return removedTotal, skippedTotal, jobsTotal, freedTotal, blockErr
		}
		candidates, err := s.repo.ManualResourceCleanupCandidatesAfter(userID, cutoff, afterID, detachedScanBatchSize)
		if err != nil {
			return removedTotal, skippedTotal, jobsTotal, freedTotal, err
		}
		if len(candidates) == 0 {
			break
		}
		// Advance cursor strictly before deleting any rows in this page.
		afterID = candidates[len(candidates)-1].ID
		detached, watermark, err := s.filterDetachedCandidates(userID, candidates)
		if err != nil {
			return removedTotal, skippedTotal, jobsTotal, freedTotal, err
		}
		if len(detached) > 0 {
			selectedBatch := make([]model.Resource, 0, len(detached))
			for _, res := range detached {
				isExport := isProjectExportResource(res, exportReceiptIDs)
				if (isExport && cleanExports) || (!isExport && cleanUnused) {
					selectedBatch = append(selectedBatch, res)
				}
			}
			if len(selectedBatch) > 0 {
				if blockErr := s.conflictIfBlocked(); blockErr != nil {
					return removedTotal, skippedTotal, jobsTotal, freedTotal, blockErr
				}
				removed, skipped, jobs, freed, delErr := s.deleteDetachedBatch(userID, cutoff, detachedBatch{
					resources: selectedBatch,
					watermark: watermark,
				})
				if delErr != nil {
					return removedTotal, skippedTotal, jobsTotal, freedTotal, delErr
				}
				removedTotal += removed
				skippedTotal += skipped
				jobsTotal += jobs
				freedTotal += freed
			}
		}
		if len(candidates) < detachedScanBatchSize {
			break
		}
	}
	return removedTotal, skippedTotal, jobsTotal, freedTotal, nil
}

func (s *Service) filterDetachedCandidates(userID string, candidates []model.Resource) ([]model.Resource, repository.SQLiteSnapshotWatermark, error) {
	resourceIDs := make([]string, 0, len(candidates))
	candidateSet := make(map[string]struct{}, len(candidates))
	for _, res := range candidates {
		resourceIDs = append(resourceIDs, res.ID)
		candidateSet[res.ID] = struct{}{}
	}
	snapshot, err := s.repo.ResourceReferenceSnapshot(userID, "", resourceIDs)
	if err != nil {
		return nil, repository.SQLiteSnapshotWatermark{}, err
	}
	referenced := map[string]struct{}{}
	if s.assets != nil {
		for id := range s.assets.AppearanceReferencedIDs(resourceIDs) {
			referenced[id] = struct{}{}
		}
	}
	for _, ref := range snapshot.Direct {
		if _, exists := candidateSet[ref.ResourceID]; exists {
			referenced[ref.ResourceID] = struct{}{}
		}
	}
	for _, doc := range snapshot.Documents {
		if doc.PrimaryMatchedIDs != nil || doc.SecondaryMatchedIDs != nil {
			for _, id := range doc.PrimaryMatchedIDs {
				if _, exists := candidateSet[id]; exists {
					referenced[id] = struct{}{}
				}
			}
			for _, id := range doc.SecondaryMatchedIDs {
				if _, exists := candidateSet[id]; exists {
					referenced[id] = struct{}{}
				}
			}
			continue
		}
		for id := range assets.DocumentReferencedIDs(doc.PrimaryJSON, candidateSet) {
			referenced[id] = struct{}{}
		}
		for id := range assets.DocumentReferencedIDs(doc.SecondaryJSON, candidateSet) {
			referenced[id] = struct{}{}
		}
	}
	detached := make([]model.Resource, 0, len(candidates))
	for _, res := range candidates {
		if _, pinned := referenced[res.ID]; !pinned {
			detached = append(detached, res)
		}
	}
	return detached, snapshot.Watermark, nil
}

func (s *Service) measureReclaimableResourceBytes(res model.Resource, detachedIDs []string, seenPhysical map[string]struct{}) int64 {
	if strings.TrimSpace(res.ObjectKey) == "" {
		return 0
	}
	provider := strings.ToLower(strings.TrimSpace(res.Provider))
	if provider != "" && provider != "local" {
		return 0
	}
	identity := asset.StorageIdentity(&res)
	if _, already := seenPhysical[identity]; already {
		return 0
	}
	shared, err := s.repo.ResourceStorageReferenceCount(&res, detachedIDs)
	if err != nil || shared > 0 {
		return 0
	}
	seenPhysical[identity] = struct{}{}
	return s.statLocalResourceSize(res)
}

func (s *Service) deleteDetachedBatch(userID string, cutoff time.Time, batch detachedBatch) (removed int, skipped int, jobsCount int, freedBytes int64, err error) {
	if len(batch.resources) == 0 || s.repo == nil {
		return 0, 0, 0, 0, nil
	}
	attemptDelete := func(items []model.Resource, watermark repository.SQLiteSnapshotWatermark) (int, int, int64, error) {
		var committedJobs int
		var batchFreed int64
		var finalItems []model.Resource
		commitErr := s.withStorageLock(func() error {
			if blockErr := s.conflictIfBlocked(); blockErr != nil {
				return blockErr
			}
			filtered := items
			if s.assets != nil {
				ids := make([]string, 0, len(filtered))
				for _, res := range filtered {
					ids = append(ids, res.ID)
				}
				if appRefs := s.assets.AppearanceReferencedIDs(ids); len(appRefs) > 0 {
					kept := make([]model.Resource, 0, len(filtered))
					for _, res := range filtered {
						if _, pinned := appRefs[res.ID]; !pinned {
							kept = append(kept, res)
						}
					}
					filtered = kept
				}
			}
			if len(filtered) == 0 {
				finalItems = nil
				return nil
			}
			filteredIDs := make([]string, 0, len(filtered))
			for _, res := range filtered {
				filteredIDs = append(filteredIDs, res.ID)
			}
			physicalObjects := map[string]*model.Resource{}
			seenPhysical := map[string]struct{}{}
			var plannedFreed int64
			for idx := range filtered {
				res := &filtered[idx]
				if strings.TrimSpace(res.ObjectKey) == "" {
					continue
				}
				shared, countErr := s.repo.ResourceStorageReferenceCount(res, filteredIDs)
				if countErr != nil {
					return countErr
				}
				if shared == 0 {
					idKey := asset.StorageIdentity(res)
					physicalObjects[idKey] = res
					if _, seen := seenPhysical[idKey]; !seen {
						seenPhysical[idKey] = struct{}{}
						plannedFreed += s.statLocalResourceSize(*res)
					}
				}
			}
			deletionJobs := asset.DeletionJobs(userID, physicalObjects)
			if err := s.repo.DeleteDetachedResources(filtered, deletionJobs, watermark); err != nil {
				return err
			}
			finalItems = filtered
			committedJobs = len(deletionJobs)
			batchFreed = plannedFreed
			return nil
		})
		return len(finalItems), committedJobs, batchFreed, commitErr
	}

	deleted, jobs, freed, err := attemptDelete(batch.resources, batch.watermark)
	if err == nil {
		return deleted, len(batch.resources) - deleted, jobs, freed, nil
	}
	if !errors.Is(err, repository.ErrResourceCleanupSnapshotStale) &&
		!errors.Is(err, repository.ErrResourceCleanupStillReferenced) &&
		!errors.Is(err, repository.ErrResourceCleanupSetChanged) {
		return 0, len(batch.resources), 0, 0, err
	}

	// Reload surviving rows and re-snapshot once so a concurrent delete or edit
	// never aborts cleanup of the remaining genuinely detached resources.
	batchIDs := make([]string, 0, len(batch.resources))
	for _, res := range batch.resources {
		batchIDs = append(batchIDs, res.ID)
	}
	surviving, reloadErr := s.repo.ResourcesForUserIDs(userID, batchIDs)
	if reloadErr != nil {
		return 0, len(batch.resources), 0, 0, reloadErr
	}
	eligible := make([]model.Resource, 0, len(surviving))
	for _, res := range surviving {
		if res.UpdatedAt.After(cutoff) || (res.Status == model.ResourceStatusReady && res.CreatedAt.After(cutoff)) {
			continue
		}
		eligible = append(eligible, res)
	}
	if len(eligible) == 0 {
		return 0, len(batch.resources), 0, 0, nil
	}
	freshDetached, freshWatermark, snapErr := s.filterDetachedCandidates(userID, eligible)
	if snapErr != nil {
		return 0, len(batch.resources), 0, 0, snapErr
	}
	if len(freshDetached) == 0 {
		return 0, len(batch.resources), 0, 0, nil
	}
	deleted, jobs, freed, err = attemptDelete(freshDetached, freshWatermark)
	if err == nil {
		return deleted, len(batch.resources) - deleted, jobs, freed, nil
	}
	if errors.Is(err, repository.ErrResourceCleanupSnapshotStale) ||
		errors.Is(err, repository.ErrResourceCleanupStillReferenced) ||
		errors.Is(err, repository.ErrResourceCleanupSetChanged) {
		return 0, len(batch.resources), 0, 0, nil
	}
	return 0, len(batch.resources), 0, 0, err
}

func (s *Service) statLocalResourceSize(res model.Resource) int64 {
	provider := strings.ToLower(strings.TrimSpace(res.Provider))
	if provider != "" && provider != "local" {
		return 0
	}
	if s.dataDir != "" && strings.TrimSpace(res.ObjectKey) != "" {
		fullPath := filepath.Join(s.dataDir, "resources", filepath.FromSlash(res.ObjectKey))
		if info, err := os.Lstat(fullPath); err == nil && !info.IsDir() && info.Mode()&os.ModeSymlink == 0 {
			return info.Size()
		}
	}
	if res.Size > 0 {
		return res.Size
	}
	return 0
}
