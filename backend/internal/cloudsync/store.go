package cloudsync

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"path/filepath"
	"strings"
	"time"

	"infinite-canvas/backend/internal/canvas"
	"infinite-canvas/backend/internal/kernel"
	"infinite-canvas/backend/internal/model"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

func (s *Service) DeleteCloudCanvas(ctx context.Context, localUserID, canvasID string) error {
	return s.DeleteCloudCanvasForSpace(ctx, localUserID, canvasID, "")
}

func (s *Service) DeleteCloudCanvasForSpace(ctx context.Context, localUserID, canvasID, teamID string) error {
	canvasID = strings.TrimSpace(canvasID)
	teamID = strings.TrimSpace(teamID)
	if canvasID == "" {
		return kernel.BadAuthRequest("画布 ID 必填")
	}
	cred, err := s.resolveCred()
	if err != nil {
		return err
	}
	cred = cred.WithTeam(teamID)
	rawState := s.loadSyncState(localUserID, canvasID)
	sameSpace := strings.TrimSpace(rawState.TeamID) == teamID
	baseRev := int64(0)
	if sameSpace {
		baseRev = rawState.LastSyncedCloudRev
	}
	if err := s.client.DeleteCanvas(ctx, cred, canvasID, baseRev); err != nil {
		return err
	}
	if !sameSpace && rawState.LastSyncedCloudRev > 0 {
		// Preserve watermark belonging to another space.
		return nil
	}
	now := time.Now().UTC()
	return s.saveSyncState(model.CloudSyncCanvasState{
		CanvasID:               canvasID,
		UserID:                 localUserID,
		TeamID:                 teamID,
		SyncEnabled:            false,
		LastSyncedCloudRev:     0,
		LastSyncedLocalRev:     0,
		LastSyncedContentHash:  "",
		LastSyncedPayloadJSON:  "",
		LastSyncedDrawingsJSON: "",
		LastSyncedAt:           nil,
		LastError:              "",
		UpdatedAt:              now,
	})
}

func (s *Service) ListRevisions(ctx context.Context, canvasID string, limit int) ([]SyncRevisionSummary, error) {
	return s.ListRevisionsForSpace(ctx, canvasID, limit, "")
}

func (s *Service) ListRevisionsForSpace(ctx context.Context, canvasID string, limit int, teamID string) ([]SyncRevisionSummary, error) {
	canvasID = strings.TrimSpace(canvasID)
	if canvasID == "" {
		return nil, kernel.BadAuthRequest("画布 ID 必填")
	}
	cred, err := s.resolveCred()
	if err != nil {
		return nil, err
	}
	return s.client.ListRevisions(ctx, cred.WithTeam(teamID), canvasID, limit)
}

// RestoreRevision fetches a historical cloud snapshot, materializes any missing
// blobs locally, saves a local before_restore snapshot through CanvasApplier,
// and immediately writes the restored version as a new cloud revision so other
// devices converge cleanly on next pull.
func (s *Service) RestoreRevision(ctx context.Context, localUserID, canvasID string, rev int64) (RestoreResult, error) {
	return s.RestoreRevisionForSpace(ctx, localUserID, canvasID, rev, "")
}

func (s *Service) RestoreRevisionForSpace(ctx context.Context, localUserID, canvasID string, rev int64, teamID string) (RestoreResult, error) {
	defer s.beginSyncOp()()
	canvasID = strings.TrimSpace(canvasID)
	teamID = strings.TrimSpace(teamID)
	if canvasID == "" || rev <= 0 {
		return RestoreResult{}, kernel.BadAuthRequest("画布 ID 或目标版本号无效")
	}
	cred, err := s.resolveCred()
	if err != nil {
		return RestoreResult{}, err
	}
	cred = cred.WithTeam(teamID)
	revDetail, err := s.client.GetRevision(ctx, cred, canvasID, rev)
	if err != nil {
		return RestoreResult{}, err
	}
	downloaded, reused, err := s.ensureRemoteResourcesLocal(ctx, cred, localUserID, revDetail.Resources)
	if err != nil {
		return RestoreResult{}, err
	}

	restoredFolderID, restoredFolderMeta := extractFolderMetaFromPayload(revDetail.PayloadJSON, revDetail.FolderID, revDetail.FolderName)
	var applied canvas.ApplySyncedCanvasResult
	for casAttempt := 0; casAttempt <= maxLocalCASRetries; casAttempt++ {
		expectedRev := int64(0)
		if localProj, loadErr := s.loadLocalCanvas(localUserID, canvasID); loadErr == nil {
			expectedRev = localProj.Revision
		} else if !isNotFoundError(loadErr) {
			return RestoreResult{}, loadErr
		}
		res, applyErr := s.canvasApplier.ApplySyncedCanvasDocument(localUserID, canvas.ApplySyncedCanvasInput{
			CanvasID:           canvasID,
			ExpectedRevision:   expectedRev,
			Title:              revDetail.Title,
			PayloadJSON:        revDetail.PayloadJSON,
			Drawings:           toCanvasSyncedDrawings(revDetail.Drawings),
			ReconcileDrawings:  true,
			SnapshotReason:     "before_restore",
			AllowReviveDeleted: true,
			HasFolder:          true,
			FolderID:           restoredFolderID,
			FolderMeta:         restoredFolderMeta,
		})
		if applyErr == nil {
			applied = res
			break
		}
		if isLocalCASConflict(applyErr) && casAttempt < maxLocalCASRetries {
			continue
		}
		return RestoreResult{}, applyErr
	}

	// Push the restored snapshot as a new cloud head revision.
	folderID := strings.TrimSpace(applied.Project.LibraryFolderID)
	restoredFolder, err := s.loadLocalFolder(localUserID, folderID)
	if err != nil {
		return RestoreResult{}, err
	}
	folderName := ""
	coverResourceID := ""
	if restoredFolder != nil {
		folderName = strings.TrimSpace(restoredFolder.Name)
		coverResourceID = strings.TrimSpace(restoredFolder.CoverResourceID)
	}
	wirePayload := buildSyncPayload(applied.Project.PayloadJSON, folderID, restoredFolder)

	resourceIDs, err := collectCanvasResourceIDs(wirePayload, applied.Drawings, coverResourceID)
	if err != nil {
		return RestoreResult{}, err
	}
	prepared, err := s.prepareLocalResources(localUserID, resourceIDs)
	if err != nil {
		return RestoreResult{}, err
	}
	if _, _, err := s.uploadMissingBlobs(ctx, cred, prepared); err != nil {
		s.recordSyncErrorForSpace(localUserID, canvasID, teamID, err)
		return RestoreResult{}, err
	}
	resourceRefs := make([]SyncResourceRef, 0, len(prepared))
	for _, p := range prepared {
		resourceRefs = append(resourceRefs, p.Ref)
	}
	drawingRefs := drawingsToRefs(applied.Drawings)

	headRev := s.loadSyncStateForSpace(localUserID, canvasID, teamID).LastSyncedCloudRev
	if currentRemote, getErr := s.client.GetCanvas(ctx, cred, canvasID); getErr == nil && !currentRemote.Deleted {
		headRev = currentRemote.CloudRevision
	} else if isNotFoundError(getErr) {
		headRev = 0
	}

	var putResp PutCanvasResponse
	summary := fmt.Sprintf("恢复自 v%d", rev)
	for attempt := 0; attempt <= 1; attempt++ {
		resp, putErr := s.client.PutCanvas(ctx, cred, canvasID, PutCanvasRequest{
			BaseRevision: headRev,
			Title:        applied.Project.Title,
			FolderID:     &folderID,
			FolderName:   &folderName,
			PayloadJSON:  wirePayload,
			Drawings:     drawingRefs,
			Resources:    resourceRefs,
			DeviceName:   s.deviceName,
			Summary:      summary,
		})
		if putErr == nil {
			putResp = resp
			break
		}
		var conflictErr *ConflictError
		if errors.As(putErr, &conflictErr) && attempt == 0 {
			if conflictErr.Info.ServerRevision > 0 {
				headRev = conflictErr.Info.ServerRevision
				continue
			}
			if currentRemote, getErr := s.client.GetCanvas(ctx, cred, canvasID); getErr == nil {
				headRev = currentRemote.CloudRevision
				continue
			}
		}
		s.recordSyncErrorForSpace(localUserID, canvasID, teamID, putErr)
		return RestoreResult{}, putErr
	}

	syncedAt := time.Now().UTC()
	if !putResp.UpdatedAt.IsZero() {
		syncedAt = putResp.UpdatedAt.Time.UTC()
	}
	localNow := time.Now().UTC()
	contentHash := ComputeContentHash(applied.Project.Title, wirePayload, drawingRefs)
	if err := s.saveSyncState(model.CloudSyncCanvasState{
		CanvasID:               canvasID,
		UserID:                 localUserID,
		TeamID:                 teamID,
		SyncEnabled:            true,
		LastSyncedCloudRev:     putResp.CloudRevision,
		LastSyncedLocalRev:     applied.Project.Revision,
		LastSyncedContentHash:  contentHash,
		LastSyncedPayloadJSON:  wirePayload,
		LastSyncedDrawingsJSON: encodeDrawingsJSON(drawingRefs),
		LastSyncedAt:           &syncedAt,
		LastError:              "",
		UpdatedAt:              localNow,
	}); err != nil {
		return RestoreResult{}, err
	}
	s.notifyCanvasChanged(localUserID, canvasID, applied.Project.Revision)

	return RestoreResult{
		CanvasID:         canvasID,
		Title:            applied.Project.Title,
		RestoredCloudRev: revDetail.CloudRevision,
		CloudRevision:    putResp.CloudRevision,
		LocalRevision:    applied.Project.Revision,
		DownloadedBlobs:  downloaded,
		ReusedBlobs:      reused,
		UpdatedAt:        syncedAt,
	}, nil
}

func (s *Service) mergeAndApplyLocalCAS(
	localUserID string,
	canvasID string,
	basePayload string,
	baseDrawings []SyncDrawingRef,
	remoteDetail CloudCanvasDetail,
	actorLabel string,
) (canvas.ApplySyncedCanvasResult, MergeResult, error) {
	for casAttempt := 0; casAttempt <= maxLocalCASRetries; casAttempt++ {
		freshLocal, err := s.loadLocalCanvas(localUserID, canvasID)
		if err != nil {
			return canvas.ApplySyncedCanvasResult{}, MergeResult{}, err
		}
		freshDrawings, err := s.loadLocalDrawings(localUserID, canvasID)
		if err != nil {
			return canvas.ApplySyncedCanvasResult{}, MergeResult{}, err
		}
		freshFolder, err := s.loadLocalFolder(localUserID, freshLocal.LibraryFolderID)
		if err != nil {
			return canvas.ApplySyncedCanvasResult{}, MergeResult{}, err
		}
		localWirePayload := buildSyncPayload(freshLocal.PayloadJSON, freshLocal.LibraryFolderID, freshFolder)
		mergeRes, err := MergeCanvasPayloads(basePayload, remoteDetail.PayloadJSON, localWirePayload, actorLabel)
		if err != nil {
			return canvas.ApplySyncedCanvasResult{}, MergeResult{}, err
		}
		mergedTitle := mergeRes.Title
		if mergedTitle == "" {
			mergedTitle = remoteDetail.Title
		}
		if mergedTitle == "" {
			mergedTitle = freshLocal.Title
		}
		mergedDrawings := MergeDrawings(baseDrawings, remoteDetail.Drawings, drawingsToRefs(freshDrawings))
		mergedFolderID, mergedFolderMeta := extractFolderMetaFromPayload(mergeRes.PayloadJSON, remoteDetail.FolderID, remoteDetail.FolderName)
		applied, applyErr := s.canvasApplier.ApplySyncedCanvasDocument(localUserID, canvas.ApplySyncedCanvasInput{
			CanvasID:          canvasID,
			ExpectedRevision:  freshLocal.Revision,
			Title:             mergedTitle,
			PayloadJSON:       mergeRes.PayloadJSON,
			Drawings:          toCanvasSyncedDrawings(mergedDrawings),
			ReconcileDrawings: true,
			SnapshotReason:    "before_merge",
			HasFolder:         true,
			FolderID:          mergedFolderID,
			FolderMeta:        mergedFolderMeta,
		})
		if applyErr == nil {
			return applied, mergeRes, nil
		}
		if isLocalCASConflict(applyErr) && casAttempt < maxLocalCASRetries {
			continue
		}
		return canvas.ApplySyncedCanvasResult{}, MergeResult{}, applyErr
	}
	return canvas.ApplySyncedCanvasResult{}, MergeResult{}, kernel.NewAppError(http.StatusConflict, "本地画布并发修改频繁，合并重试失败，请重试")
}

func isNotFoundError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return true
	}
	var appErr *kernel.AppError
	return errors.As(err, &appErr) && appErr.Status == http.StatusNotFound
}

func isLocalCASConflict(err error) bool {
	var appErr *kernel.AppError
	return errors.As(err, &appErr) && appErr.Status == http.StatusConflict && appErr.Reason == kernel.ReasonStaleRevision
}

func (s *Service) loadLocalCanvas(localUserID, canvasID string) (*model.CanvasProject, error) {
	var project model.CanvasProject
	err := s.db.Where("user_id = ? AND id = ?", localUserID, canvasID).First(&project).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, kernel.NewAppError(http.StatusNotFound, "本地画布不存在")
	}
	if err != nil {
		return nil, err
	}
	return &project, nil
}

func (s *Service) loadLocalDrawings(localUserID, canvasID string) ([]model.CanvasDrawing, error) {
	var drawings []model.CanvasDrawing
	err := s.db.Where("user_id = ? AND canvas_id = ? AND deleted_at IS NULL", localUserID, canvasID).
		Order("drawing_id ASC").
		Find(&drawings).Error
	return drawings, err
}

func (s *Service) loadSyncState(localUserID, canvasID string) model.CloudSyncCanvasState {
	var state model.CloudSyncCanvasState
	if err := s.db.Where("canvas_id = ? AND user_id = ?", canvasID, localUserID).First(&state).Error; err == nil {
		return state
	}
	return model.CloudSyncCanvasState{CanvasID: canvasID, UserID: localUserID}
}

func (s *Service) loadSyncStateForSpace(localUserID, canvasID, teamID string) model.CloudSyncCanvasState {
	state := s.loadSyncState(localUserID, canvasID)
	if strings.TrimSpace(state.TeamID) != strings.TrimSpace(teamID) {
		return model.CloudSyncCanvasState{CanvasID: canvasID, UserID: localUserID, TeamID: strings.TrimSpace(teamID)}
	}
	return state
}

func (s *Service) saveSyncState(state model.CloudSyncCanvasState) error {
	return s.db.Clauses(clause.OnConflict{UpdateAll: true}).Create(&state).Error
}

func (s *Service) recordSyncErrorForSpace(localUserID, canvasID, teamID string, syncErr error) {
	if syncErr == nil || errors.Is(syncErr, context.Canceled) {
		return
	}
	teamID = strings.TrimSpace(teamID)
	state := s.loadSyncState(localUserID, canvasID)
	if state.LastSyncedCloudRev > 0 && strings.TrimSpace(state.TeamID) != teamID {
		return
	}
	state.TeamID = teamID
	state.LastError = strings.TrimSpace(syncErr.Error())
	if state.LastSyncedCloudRev <= 0 {
		state.UpdatedAt = time.Now().UTC()
	}
	_ = s.saveSyncState(state)
}

func drawingsToRefs(drawings []model.CanvasDrawing) []SyncDrawingRef {
	refs := make([]SyncDrawingRef, 0, len(drawings))
	for _, d := range drawings {
		refs = append(refs, SyncDrawingRef{
			DrawingID:         d.DrawingID,
			Engine:            d.Engine,
			Revision:          d.Revision,
			SnapshotJSON:      d.SnapshotJSON,
			ShapeCount:        d.ShapeCount,
			PageCount:         d.PageCount,
			PreviewResourceID: d.PreviewResourceID,
			RenderResourceID:  d.RenderResourceID,
			RenderPageID:      d.RenderPageID,
			RenderWidth:       d.RenderWidth,
			RenderHeight:      d.RenderHeight,
			RenderMimeType:    d.RenderMimeType,
			RenderBackground:  d.RenderBackground,
			RenderStorageKey:  d.RenderStorageKey,
		})
	}
	return refs
}

func toCanvasSyncedDrawings(refs []SyncDrawingRef) []canvas.SyncedCanvasDrawing {
	out := make([]canvas.SyncedCanvasDrawing, 0, len(refs))
	for _, d := range refs {
		out = append(out, canvas.SyncedCanvasDrawing{
			DrawingID:         d.DrawingID,
			Engine:            d.Engine,
			Revision:          d.Revision,
			SnapshotJSON:      d.SnapshotJSON,
			ShapeCount:        d.ShapeCount,
			PageCount:         d.PageCount,
			PreviewResourceID: d.PreviewResourceID,
			RenderResourceID:  d.RenderResourceID,
			RenderPageID:      d.RenderPageID,
			RenderWidth:       d.RenderWidth,
			RenderHeight:      d.RenderHeight,
			RenderMimeType:    d.RenderMimeType,
			RenderBackground:  d.RenderBackground,
			RenderStorageKey:  d.RenderStorageKey,
		})
	}
	return out
}

func encodeDrawingsJSON(drawings []SyncDrawingRef) string {
	if drawings == nil {
		drawings = []SyncDrawingRef{}
	}
	raw, err := json.Marshal(drawings)
	if err != nil {
		return "[]"
	}
	return string(raw)
}

func decodeDrawingsJSON(raw string) []SyncDrawingRef {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil
	}
	var out []SyncDrawingRef
	if err := json.Unmarshal([]byte(trimmed), &out); err != nil {
		return nil
	}
	return out
}

// DefaultTempDir returns the standard cache temp directory under dataDir.
func DefaultTempDir(dataDir string) string {
	trimmed := strings.TrimSpace(dataDir)
	if trimmed == "" {
		return ""
	}
	return filepath.Join(trimmed, "cache", "cloudsync-tmp")
}
