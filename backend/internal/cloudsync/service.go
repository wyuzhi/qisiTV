package cloudsync

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"infinite-canvas/backend/internal/asset"
	"infinite-canvas/backend/internal/assistantpersonalization"
	"infinite-canvas/backend/internal/canvas"
	"infinite-canvas/backend/internal/kernel"
	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/repository"
	"infinite-canvas/backend/internal/workspacesettings"

	"gorm.io/gorm"
)

const (
	maxConflictMergeRetries = 2
	maxLocalCASRetries      = 2
)

func ErrNotConnected() error {
	return &kernel.AppError{
		Status:  http.StatusUnauthorized,
		Code:    http.StatusUnauthorized,
		Reason:  ReasonNotConnected,
		Message: "尚未连接 BeefTV 账号，请先在设置中登录连接后再使用云同步",
	}
}

// Service orchestrates local SQLite + FileStore cloud sync against the remote
// BeefTV sync API and COS presigned blob storage. All local canvas/drawing
// mutations route through CanvasApplier (*canvas.Service).
type Service struct {
	db            *gorm.DB
	fileStore     *asset.FileStore
	canvasApplier CanvasApplier
	creds         CredentialProvider
	client        *Client
	deviceName    string
	tempDir       string

	mu                  sync.RWMutex
	onCanvasChanged     func(userID, canvasID string, revision int64)
	concurrencyProvider func() int
	prefsStateDir       string
	workspaceSettings   *workspacesettings.Service
	personalization     *assistantpersonalization.Service
	sessionBridge       AssistantSessionBridge
	progress            progressTracker
	activeOps           atomic.Int32
	materializeMu       sync.Mutex
}

func (s *Service) beginSyncOp() func() {
	if s == nil {
		return func() {}
	}
	s.activeOps.Add(1)
	var once sync.Once
	return func() {
		once.Do(func() {
			s.activeOps.Add(-1)
		})
	}
}

// IsSyncActive reports whether any PushCanvas, PullCanvas, RestoreRevision, or
// blob transfer is currently in progress (covering the entire window through
// ApplySyncedCanvasDocument so background/manual storage cleanup never races
// newly materialized resources before the canvas row commits).
func (s *Service) IsSyncActive() bool {
	if s == nil {
		return false
	}
	return s.activeOps.Load() > 0 || s.Progress().Active
}

func NewService(db *gorm.DB, fileStore *asset.FileStore, canvasApplier CanvasApplier, creds CredentialProvider, deviceName string) *Service {
	name := strings.TrimSpace(deviceName)
	if name == "" {
		if host, err := os.Hostname(); err == nil && strings.TrimSpace(host) != "" {
			name = strings.TrimSpace(host)
		} else {
			name = "BeefTV Desktop"
		}
	}
	if canvasApplier == nil && db != nil {
		canvasApplier = canvas.New(repository.New(db), nil)
	}
	return &Service{
		db:            db,
		fileStore:     fileStore,
		canvasApplier: canvasApplier,
		creds:         creds,
		client:        NewClient(nil, nil),
		deviceName:    name,
	}
}

func (s *Service) SetTempDir(dir string) {
	if s == nil {
		return
	}
	s.tempDir = strings.TrimSpace(dir)
}

func (s *Service) ActiveSpaceSummary() ActiveSpaceSummary {
	if s == nil || s.creds == nil {
		return ActiveSpaceSummary{Mode: "personal"}
	}
	if switcher, ok := s.creds.(SpaceSwitcher); ok {
		return switcher.ActiveSpaceSummary()
	}
	return ActiveSpaceSummary{Mode: "personal"}
}

func (s *Service) SetActiveSpace(ctx context.Context, teamID string) (ActiveSpaceSummary, error) {
	if s == nil || s.creds == nil {
		return ActiveSpaceSummary{Mode: "personal"}, ErrNotConnected()
	}
	if switcher, ok := s.creds.(SpaceSwitcher); ok {
		return switcher.SetActiveSpace(ctx, teamID)
	}
	return ActiveSpaceSummary{Mode: "personal"}, kernel.NewAppError(http.StatusNotImplemented, "当前环境不支持切换工作空间")
}

func (s *Service) SetOnCanvasChanged(fn func(userID, canvasID string, revision int64)) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.onCanvasChanged = fn
	s.mu.Unlock()
}

func (s *Service) notifyCanvasChanged(userID, canvasID string, revision int64) {
	s.mu.RLock()
	fn := s.onCanvasChanged
	s.mu.RUnlock()
	if fn != nil {
		fn(userID, canvasID, revision)
	}
}

func (s *Service) resolveCred() (Credential, error) {
	if s == nil || s.creds == nil {
		return Credential{}, ErrNotConnected()
	}
	return s.creds.ResolveCloudSyncCredential()
}

func (s *Service) countLocalSynced(localUserID, teamID string) int {
	var count int64
	_ = s.db.Model(&model.CloudSyncCanvasState{}).
		Where("user_id = ? AND team_id = ? AND last_synced_cloud_rev > 0", localUserID, strings.TrimSpace(teamID)).
		Count(&count).Error
	return int(count)
}

func (s *Service) Status(ctx context.Context, localUserID string) (SyncStatus, error) {
	return s.StatusForSpace(ctx, localUserID, "")
}

func (s *Service) StatusForSpace(ctx context.Context, localUserID, teamID string) (SyncStatus, error) {
	teamID = strings.TrimSpace(teamID)
	localCount := s.countLocalSynced(localUserID, teamID)
	cred, err := s.resolveCred()
	if err != nil {
		var appErr *kernel.AppError
		if errors.As(err, &appErr) && appErr.Reason == ReasonNotConnected {
			return SyncStatus{
				Connected:        false,
				Enabled:          false,
				TeamID:           teamID,
				DeviceName:       s.deviceName,
				LocalSyncedCount: localCount,
			}, nil
		}
		return SyncStatus{}, err
	}
	status, err := s.client.GetStatus(ctx, cred.WithTeam(teamID))
	if err != nil {
		return SyncStatus{}, err
	}
	if status.SpaceType == "" {
		defaultTrue := true
		if status.CanWrite == nil {
			status.CanWrite = &defaultTrue
		}
		if status.CanPurgeTrash == nil {
			status.CanPurgeTrash = &defaultTrue
		}
	}
	status.Connected = true
	status.DeviceName = s.deviceName
	status.LocalSyncedCount = localCount
	return status, nil
}

func (s *Service) ListCanvases(ctx context.Context, localUserID string) ([]MergedCanvasItem, error) {
	return s.ListCanvasesForSpace(ctx, localUserID, "")
}

func (s *Service) ListCanvasesForSpace(ctx context.Context, localUserID, teamID string) ([]MergedCanvasItem, error) {
	teamID = strings.TrimSpace(teamID)
	var localProjects []model.CanvasProject
	if err := s.db.Where("user_id = ?", localUserID).Order("updated_at DESC").Find(&localProjects).Error; err != nil {
		return nil, fmt.Errorf("读取本地画布列表失败: %w", err)
	}
	var states []model.CloudSyncCanvasState
	if err := s.db.Where("user_id = ?", localUserID).Find(&states).Error; err != nil {
		return nil, fmt.Errorf("读取云同步状态失败: %w", err)
	}
	localFolders, err := s.loadLocalFolderMap(localUserID)
	if err != nil {
		return nil, fmt.Errorf("读取本地项目文件夹失败: %w", err)
	}
	stateByID := make(map[string]model.CloudSyncCanvasState, len(states))
	for _, st := range states {
		stateByID[st.CanvasID] = st
	}
	localByID := make(map[string]model.CanvasProject, len(localProjects))
	for _, p := range localProjects {
		localByID[p.ID] = p
	}

	remoteByID := map[string]CloudCanvasSummary{}
	if cred, credErr := s.resolveCred(); credErr == nil {
		remoteItems, err := s.client.ListCanvases(ctx, cred.WithTeam(teamID))
		if err != nil {
			return nil, err
		}
		for _, item := range remoteItems {
			// Skip deleted tombstones so local copies classify as local_only
			// and can revive cleanly on push with base_revision=0.
			if item.Deleted {
				continue
			}
			remoteByID[item.CanvasID] = item
		}
	}

	allIDs := make(map[string]struct{}, len(localByID)+len(remoteByID))
	for id := range localByID {
		allIDs[id] = struct{}{}
	}
	for id := range remoteByID {
		allIDs[id] = struct{}{}
	}

	items := make([]MergedCanvasItem, 0, len(allIDs))
	for id := range allIDs {
		localProj, hasLocal := localByID[id]
		remoteProj, hasRemote := remoteByID[id]
		rawState, hasRawState := stateByID[id]
		stateMatchesSpace := hasRawState && strings.TrimSpace(rawState.TeamID) == teamID
		var state model.CloudSyncCanvasState
		hasState := false
		if stateMatchesSpace {
			state = rawState
			hasState = true
		}

		var localFolder *model.CanvasLibraryFolder
		if hasLocal {
			if fid := strings.TrimSpace(localProj.LibraryFolderID); fid != "" {
				if folder, ok := localFolders[fid]; ok {
					folderCopy := folder
					localFolder = &folderCopy
				}
			}
		}

		item := MergedCanvasItem{
			CanvasID:    id,
			LocalExists: hasLocal,
			CloudExists: hasRemote,
			TeamID:      teamID,
		}
		if hasRawState && rawState.SyncEnabled && rawState.LastSyncedCloudRev > 0 && strings.TrimSpace(rawState.TeamID) != teamID {
			item.SyncedElsewhere = true
			item.SyncedTeamID = strings.TrimSpace(rawState.TeamID)
		}
		if hasLocal {
			item.Title = localProj.Title
			item.FolderID = strings.TrimSpace(localProj.LibraryFolderID)
			if localFolder != nil {
				item.FolderName = strings.TrimSpace(localFolder.Name)
			} else if item.FolderID != "" && hasRemote && strings.TrimSpace(remoteProj.FolderID) == item.FolderID {
				item.FolderName = strings.TrimSpace(remoteProj.FolderName)
			}
			item.LocalRevision = localProj.Revision
			ts := localProj.UpdatedAt.UTC()
			item.LocalUpdatedAt = &ts
		}
		if hasRemote {
			if item.Title == "" {
				item.Title = remoteProj.Title
			}
			if !hasLocal {
				item.FolderID = strings.TrimSpace(remoteProj.FolderID)
				item.FolderName = strings.TrimSpace(remoteProj.FolderName)
				if item.FolderID != "" {
					if lf, ok := localFolders[item.FolderID]; ok && strings.TrimSpace(lf.Name) != "" {
						item.FolderName = strings.TrimSpace(lf.Name)
					}
				}
			}
			item.CloudRevision = remoteProj.CloudRevision
			item.LastEditorName = remoteProj.LastEditorName
			item.LastDeviceName = remoteProj.LastDeviceName
			item.ResourceCount = remoteProj.ResourceCount
			if !remoteProj.UpdatedAt.IsZero() {
				ts := remoteProj.UpdatedAt.Time.UTC()
				item.CloudUpdatedAt = &ts
			}
		}
		if hasState {
			item.LastSyncedCloudRev = state.LastSyncedCloudRev
			item.LastSyncedLocalRev = state.LastSyncedLocalRev
			item.LastSyncedAt = state.LastSyncedAt
			item.LastError = state.LastError
		}
		item.SyncState = s.classifyCanvasSyncState(localUserID, localProj, hasLocal, localFolder, remoteProj, hasRemote, state, hasState)
		items = append(items, item)
	}

	sort.Slice(items, func(i, j int) bool {
		ti := latestCanvasTimestamp(items[i])
		tj := latestCanvasTimestamp(items[j])
		if !ti.Equal(tj) {
			return ti.After(tj)
		}
		return items[i].CanvasID < items[j].CanvasID
	})
	return items, nil
}

func latestCanvasTimestamp(item MergedCanvasItem) time.Time {
	var best time.Time
	if item.LocalUpdatedAt != nil && item.LocalUpdatedAt.After(best) {
		best = *item.LocalUpdatedAt
	}
	if item.CloudUpdatedAt != nil && item.CloudUpdatedAt.After(best) {
		best = *item.CloudUpdatedAt
	}
	return best
}

func (s *Service) classifyCanvasSyncState(
	localUserID string,
	local model.CanvasProject,
	hasLocal bool,
	localFolder *model.CanvasLibraryFolder,
	remote CloudCanvasSummary,
	hasRemote bool,
	state model.CloudSyncCanvasState,
	hasState bool,
) string {
	switch {
	case hasLocal && !hasRemote:
		return SyncStateLocalOnly
	case !hasLocal && hasRemote:
		return SyncStateCloudOnly
	case !hasLocal && !hasRemote:
		return SyncStateSynced
	}

	localFolderID := strings.TrimSpace(local.LibraryFolderID)
	remoteFolderID := strings.TrimSpace(remote.FolderID)
	localFolderName := ""
	if localFolder != nil {
		localFolderName = strings.TrimSpace(localFolder.Name)
	}
	remoteFolderName := strings.TrimSpace(remote.FolderName)
	folderChanged := localFolderID != remoteFolderID ||
		(localFolder != nil && localFolderName != remoteFolderName) ||
		isLocalFolderModifiedAfterSync(localFolder, state) ||
		strings.TrimSpace(state.LastError) != ""

	// Fast path: avoid loading drawings and full-payload re-hashing when neither
	// the local canvas revision nor its project-folder metadata has changed.
	if hasState && state.LastSyncedCloudRev > 0 && local.Revision <= state.LastSyncedLocalRev && !folderChanged {
		if remote.CloudRevision > state.LastSyncedCloudRev {
			return SyncStateBehind
		}
		return SyncStateSynced
	}

	drawings, _ := s.loadLocalDrawings(localUserID, local.ID)
	drawingRefs := drawingsToRefs(drawings)
	wirePayload := buildSyncPayload(local.PayloadJSON, local.LibraryFolderID, localFolder)
	localHash := ComputeContentHash(local.Title, wirePayload, drawingRefs)

	if !hasState || state.LastSyncedCloudRev <= 0 {
		if remote.ContentHash != "" && remote.ContentHash == localHash {
			return SyncStateSynced
		}
		return SyncStateDiverged
	}

	localChanged := isLocalCanvasModifiedSinceSync(local, localFolder, drawingRefs, localHash, state)
	cloudChanged := remote.CloudRevision > state.LastSyncedCloudRev
	if !cloudChanged && localFolderID != "" && (remoteFolderID != localFolderID || (localFolderName != "" && remoteFolderName != localFolderName)) {
		localChanged = true
	}

	switch {
	case localChanged && cloudChanged:
		return SyncStateDiverged
	case localChanged:
		return SyncStateAhead
	case cloudChanged:
		return SyncStateBehind
	default:
		return SyncStateSynced
	}
}

func (s *Service) PushCanvas(ctx context.Context, localUserID, canvasID string, opts PushOptions) (PushResult, error) {
	defer s.beginSyncOp()()
	canvasID = strings.TrimSpace(canvasID)
	if canvasID == "" {
		return PushResult{}, kernel.BadAuthRequest("画布 ID 必填")
	}
	teamID := strings.TrimSpace(opts.TeamID)
	cred, err := s.resolveCred()
	if err != nil {
		return PushResult{}, err
	}
	cred = cred.WithTeam(teamID)

	project, err := s.loadLocalCanvas(localUserID, canvasID)
	if err != nil {
		return PushResult{}, err
	}
	drawings, err := s.loadLocalDrawings(localUserID, canvasID)
	if err != nil {
		return PushResult{}, err
	}
	state := s.loadSyncStateForSpace(localUserID, canvasID, teamID)
	baseRev := state.LastSyncedCloudRev
	basePayload := state.LastSyncedPayloadJSON
	baseDrawings := decodeDrawingsJSON(state.LastSyncedDrawingsJSON)

	totalUploaded := 0
	totalReused := 0
	merged := false
	var allConflicts []ConflictNodeInfo

	for attempt := 0; attempt <= maxConflictMergeRetries; attempt++ {
		folderID := strings.TrimSpace(project.LibraryFolderID)
		localFolder, err := s.loadLocalFolder(localUserID, folderID)
		if err != nil {
			return PushResult{}, err
		}
		folderName := ""
		coverResourceID := ""
		if localFolder != nil {
			folderName = strings.TrimSpace(localFolder.Name)
			coverResourceID = strings.TrimSpace(localFolder.CoverResourceID)
		}
		wirePayload := buildSyncPayload(project.PayloadJSON, folderID, localFolder)

		resourceIDs, err := collectCanvasResourceIDs(wirePayload, drawings, coverResourceID)
		if err != nil {
			return PushResult{}, err
		}
		prepared, err := s.prepareLocalResources(localUserID, resourceIDs)
		if err != nil {
			return PushResult{}, err
		}
		up, re, err := s.uploadMissingBlobs(ctx, cred, prepared)
		if err != nil {
			s.recordSyncErrorForSpace(localUserID, canvasID, teamID, err)
			return PushResult{}, err
		}
		totalUploaded += up
		totalReused += re

		resourceRefs := make([]SyncResourceRef, 0, len(prepared))
		for _, p := range prepared {
			resourceRefs = append(resourceRefs, p.Ref)
		}
		drawingRefs := drawingsToRefs(drawings)
		summary := strings.TrimSpace(opts.Summary)
		if summary == "" {
			if merged {
				summary = "自动合并冲突后同步"
			} else {
				summary = "同步本地修改"
			}
		}

		putResp, putErr := s.client.PutCanvas(ctx, cred, canvasID, PutCanvasRequest{
			BaseRevision: baseRev,
			Title:        project.Title,
			FolderID:     &folderID,
			FolderName:   &folderName,
			PayloadJSON:  wirePayload,
			Drawings:     drawingRefs,
			Resources:    resourceRefs,
			DeviceName:   s.deviceName,
			Summary:      summary,
		})
		if putErr == nil {
			now := time.Now().UTC()
			if !putResp.UpdatedAt.IsZero() {
				now = putResp.UpdatedAt.Time.UTC()
			}
			contentHash := ComputeContentHash(project.Title, wirePayload, drawingRefs)
			if saveErr := s.saveSyncState(model.CloudSyncCanvasState{
				CanvasID:               canvasID,
				UserID:                 localUserID,
				TeamID:                 teamID,
				SyncEnabled:            true,
				LastSyncedCloudRev:     putResp.CloudRevision,
				LastSyncedLocalRev:     project.Revision,
				LastSyncedContentHash:  contentHash,
				LastSyncedPayloadJSON:  wirePayload,
				LastSyncedDrawingsJSON: encodeDrawingsJSON(drawingRefs),
				LastSyncedAt:           &now,
				LastError:              "",
				UpdatedAt:              time.Now().UTC(),
			}); saveErr != nil {
				return PushResult{}, saveErr
			}
			syncedSessions, sessionWarn := s.pushCanvasSessionsBestEffort(ctx, cred, canvasID)
			return PushResult{
				CanvasID:           canvasID,
				Title:              project.Title,
				CloudRevision:      putResp.CloudRevision,
				LocalRevision:      project.Revision,
				ContentHash:        putResp.ContentHash,
				UploadedBlobs:      totalUploaded,
				ReusedBlobs:        totalReused,
				SyncedSessions:     syncedSessions,
				SessionSyncWarning: sessionWarn,
				Merged:             merged,
				ConflictCount:      len(allConflicts),
				ConflictNodes:      allConflicts,
				UpdatedAt:          now,
			}, nil
		}

		var conflictErr *ConflictError
		if !errors.As(putErr, &conflictErr) || !opts.AutoResolve || attempt >= maxConflictMergeRetries {
			s.recordSyncErrorForSpace(localUserID, canvasID, teamID, putErr)
			return PushResult{}, putErr
		}

		remoteDetail, err := s.client.GetCanvas(ctx, cred, canvasID)
		if err != nil {
			// If cloud copy was deleted (404), revive cleanly by resetting baseRev=0.
			var appErr *kernel.AppError
			if errors.As(err, &appErr) && appErr.Status == http.StatusNotFound && baseRev > 0 {
				baseRev = 0
				basePayload = ""
				baseDrawings = nil
				continue
			}
			s.recordSyncErrorForSpace(localUserID, canvasID, teamID, err)
			return PushResult{}, err
		}
		if remoteDetail.Deleted {
			baseRev = 0
			basePayload = ""
			baseDrawings = nil
			continue
		}
		remoteDetail.PayloadJSON = normalizeRemotePayloadFolder(remoteDetail.PayloadJSON, remoteDetail.FolderID, remoteDetail.FolderName)
		if _, _, dlErr := s.ensureRemoteResourcesLocal(ctx, cred, localUserID, remoteDetail.Resources); dlErr != nil {
			s.recordSyncErrorForSpace(localUserID, canvasID, teamID, dlErr)
			return PushResult{}, dlErr
		}

		actorLabel := s.resolveActorLabel(opts.ActorLabel, cred)
		applied, mergeRes, mergeErr := s.mergeAndApplyLocalCAS(
			localUserID, canvasID, basePayload, baseDrawings, remoteDetail, actorLabel,
		)
		if mergeErr != nil {
			s.recordSyncErrorForSpace(localUserID, canvasID, teamID, mergeErr)
			return PushResult{}, mergeErr
		}

		// Persist updated remote merge base & notify UI BEFORE retrying PutCanvas so
		// even a failed retry leaves local state consistent (classified as "ahead").
		now := time.Now().UTC()
		remoteHash := ComputeContentHash(remoteDetail.Title, remoteDetail.PayloadJSON, remoteDetail.Drawings)
		if saveErr := s.saveSyncState(model.CloudSyncCanvasState{
			CanvasID:               canvasID,
			UserID:                 localUserID,
			TeamID:                 teamID,
			SyncEnabled:            true,
			LastSyncedCloudRev:     remoteDetail.CloudRevision,
			LastSyncedLocalRev:     applied.Project.Revision - 1,
			LastSyncedContentHash:  remoteHash,
			LastSyncedPayloadJSON:  remoteDetail.PayloadJSON,
			LastSyncedDrawingsJSON: encodeDrawingsJSON(remoteDetail.Drawings),
			LastSyncedAt:           &now,
			LastError:              "",
			UpdatedAt:              now,
		}); saveErr != nil {
			return PushResult{}, saveErr
		}
		s.notifyCanvasChanged(localUserID, canvasID, applied.Project.Revision)

		project = &applied.Project
		drawings = applied.Drawings
		baseRev = remoteDetail.CloudRevision
		basePayload = remoteDetail.PayloadJSON
		baseDrawings = remoteDetail.Drawings
		merged = true
		allConflicts = append(allConflicts, mergeRes.ConflictNodes...)
	}

	return PushResult{}, kernel.NewAppError(http.StatusConflict, "云端并发修改过于频繁，自动合并重试次数已用尽，请稍后重试")
}

func (s *Service) PullCanvas(ctx context.Context, localUserID, canvasID string, opts PullOptions) (PullResult, error) {
	defer s.beginSyncOp()()
	canvasID = strings.TrimSpace(canvasID)
	if canvasID == "" {
		return PullResult{}, kernel.BadAuthRequest("画布 ID 必填")
	}
	teamID := strings.TrimSpace(opts.TeamID)
	cred, err := s.resolveCred()
	if err != nil {
		return PullResult{}, err
	}
	cred = cred.WithTeam(teamID)

	remoteDetail, err := s.client.GetCanvas(ctx, cred, canvasID)
	if err != nil {
		s.recordSyncErrorForSpace(localUserID, canvasID, teamID, err)
		return PullResult{}, err
	}
	if remoteDetail.Deleted {
		return PullResult{}, kernel.NotFound("云端画布已被移除")
	}
	remoteDetail.PayloadJSON = normalizeRemotePayloadFolder(remoteDetail.PayloadJSON, remoteDetail.FolderID, remoteDetail.FolderName)
	downloaded, reused, err := s.ensureRemoteResourcesLocal(ctx, cred, localUserID, remoteDetail.Resources)
	if err != nil {
		s.recordSyncErrorForSpace(localUserID, canvasID, teamID, err)
		return PullResult{}, err
	}

	state := s.loadSyncStateForSpace(localUserID, canvasID, teamID)
	baseDrawings := decodeDrawingsJSON(state.LastSyncedDrawingsJSON)
	remoteHash := ComputeContentHash(remoteDetail.Title, remoteDetail.PayloadJSON, remoteDetail.Drawings)

	var applied canvas.ApplySyncedCanvasResult
	merged := false
	var conflictNodes []ConflictNodeInfo

	for casAttempt := 0; casAttempt <= maxLocalCASRetries; casAttempt++ {
		localProj, localErr := s.loadLocalCanvas(localUserID, canvasID)
		hasLocal := localErr == nil
		if localErr != nil && !isNotFoundError(localErr) {
			return PullResult{}, localErr
		}

		expectedRev := int64(0)
		targetTitle := remoteDetail.Title
		targetPayload := remoteDetail.PayloadJSON
		targetDrawings := remoteDetail.Drawings
		snapshotReason := "automatic"
		merged = false
		conflictNodes = nil

		if hasLocal {
			expectedRev = localProj.Revision
			localDrawings, err := s.loadLocalDrawings(localUserID, canvasID)
			if err != nil {
				return PullResult{}, err
			}
			localDrawingRefs := drawingsToRefs(localDrawings)
			localFolder, err := s.loadLocalFolder(localUserID, localProj.LibraryFolderID)
			if err != nil {
				return PullResult{}, err
			}
			localWirePayload := buildSyncPayload(localProj.PayloadJSON, localProj.LibraryFolderID, localFolder)
			localHash := ComputeContentHash(localProj.Title, localWirePayload, localDrawingRefs)

			hasLocalUnsynced := false
			if !opts.ForceOverwrite && localHash != remoteHash {
				if state.LastSyncedCloudRev > 0 {
					hasLocalUnsynced = isLocalCanvasModifiedSinceSync(*localProj, localFolder, localDrawingRefs, localHash, state)
				} else if strings.TrimSpace(localProj.PayloadJSON) != "" {
					hasLocalUnsynced = true
				}
			}

			if hasLocalUnsynced {
				actorLabel := s.resolveActorLabel(opts.ActorLabel, cred)
				mergeRes, mergeErr := MergeCanvasPayloads(state.LastSyncedPayloadJSON, remoteDetail.PayloadJSON, localWirePayload, actorLabel)
				if mergeErr != nil {
					return PullResult{}, mergeErr
				}
				if mergeRes.Title != "" {
					targetTitle = mergeRes.Title
				}
				targetPayload = mergeRes.PayloadJSON
				targetDrawings = MergeDrawings(baseDrawings, remoteDetail.Drawings, localDrawingRefs)
				snapshotReason = "before_merge"
				merged = true
				conflictNodes = mergeRes.ConflictNodes
			} else if opts.ForceOverwrite && localHash != remoteHash {
				snapshotReason = "before_merge"
			}
		}

		if err := ctx.Err(); err != nil {
			return PullResult{}, err
		}
		targetFolderID, targetFolderMeta := extractFolderMetaFromPayload(targetPayload, remoteDetail.FolderID, remoteDetail.FolderName)
		res, applyErr := s.canvasApplier.ApplySyncedCanvasDocument(localUserID, canvas.ApplySyncedCanvasInput{
			CanvasID:           canvasID,
			ExpectedRevision:   expectedRev,
			Title:              targetTitle,
			PayloadJSON:        targetPayload,
			Drawings:           toCanvasSyncedDrawings(targetDrawings),
			ReconcileDrawings:  true,
			SnapshotReason:     snapshotReason,
			AllowReviveDeleted: !hasLocal || opts.ForceOverwrite,
			HasFolder:          true,
			FolderID:           targetFolderID,
			FolderMeta:         targetFolderMeta,
		})
		if applyErr == nil {
			applied = res
			break
		}
		if isLocalCASConflict(applyErr) && casAttempt < maxLocalCASRetries {
			continue
		}
		return PullResult{}, applyErr
	}

	now := time.Now().UTC()
	syncedLocalRev := applied.Project.Revision
	savedContentHash := remoteHash
	if merged {
		syncedLocalRev = applied.Project.Revision - 1
	} else {
		appliedFolder, _ := s.loadLocalFolder(localUserID, applied.Project.LibraryFolderID)
		appliedWirePayload := buildSyncPayload(applied.Project.PayloadJSON, applied.Project.LibraryFolderID, appliedFolder)
		savedContentHash = ComputeContentHash(applied.Project.Title, appliedWirePayload, drawingsToRefs(applied.Drawings))
	}
	if err := s.saveSyncState(model.CloudSyncCanvasState{
		CanvasID:               canvasID,
		UserID:                 localUserID,
		TeamID:                 teamID,
		SyncEnabled:            true,
		LastSyncedCloudRev:     remoteDetail.CloudRevision,
		LastSyncedLocalRev:     syncedLocalRev,
		LastSyncedContentHash:  savedContentHash,
		LastSyncedPayloadJSON:  remoteDetail.PayloadJSON,
		LastSyncedDrawingsJSON: encodeDrawingsJSON(remoteDetail.Drawings),
		LastSyncedAt:           &now,
		LastError:              "",
		UpdatedAt:              now,
	}); err != nil {
		return PullResult{}, err
	}

	syncedSessions, sessionWarn := s.pullCanvasSessionsBestEffort(ctx, cred, canvasID)
	s.notifyCanvasChanged(localUserID, canvasID, applied.Project.Revision)
	return PullResult{
		CanvasID:           canvasID,
		Title:              applied.Project.Title,
		CloudRevision:      remoteDetail.CloudRevision,
		LocalRevision:      applied.Project.Revision,
		ContentHash:        remoteDetail.ContentHash,
		DownloadedBlobs:    downloaded,
		ReusedBlobs:        reused,
		SyncedSessions:     syncedSessions,
		SessionSyncWarning: sessionWarn,
		Merged:             merged,
		ConflictCount:      len(conflictNodes),
		ConflictNodes:      conflictNodes,
		UpdatedAt:          now,
	}, nil
}

func (s *Service) PurgeTrash(ctx context.Context, localUserID string) (TrashPurgeResult, error) {
	return s.PurgeTrashForSpace(ctx, localUserID, "")
}

func (s *Service) PurgeTrashForSpace(ctx context.Context, _ string, teamID string) (TrashPurgeResult, error) {
	cred, err := s.resolveCred()
	if err != nil {
		return TrashPurgeResult{}, err
	}
	return s.client.PurgeTrash(ctx, cred.WithTeam(teamID))
}

func (s *Service) resolveActorLabel(override string, cred Credential) string {
	if label := strings.TrimSpace(override); label != "" {
		return label
	}
	if label := strings.TrimSpace(s.deviceName); label != "" {
		return label
	}
	if label := strings.TrimSpace(cred.AccountName); label != "" {
		return label
	}
	return "本地"
}
