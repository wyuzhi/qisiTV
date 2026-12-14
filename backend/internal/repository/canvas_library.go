package repository

import (
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"qisitv/backend/internal/model"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

var (
	ErrCanvasLibraryFolderMissing = errors.New("canvas library folder missing")
	ErrCanvasLibraryFolderDeleted = errors.New("canvas library folder deleted")
	ErrCanvasDrawingDeleted       = errors.New("canvas drawing deleted")
	ErrCanvasProjectDeleted       = fmt.Errorf("%w: canvas project deleted", ErrCanvasRevisionConflict)
)

const (
	deletedCanvasTombstonesSettingKey = "deleted_canvas_tombstones"
	maxDeletedCanvasTombstones        = 4096
)

func liveCanvasLibraryFolders(db *gorm.DB) *gorm.DB {
	return db.Where("deleted_at IS NULL")
}

func liveCanvasDrawings(db *gorm.DB) *gorm.DB {
	return db.Where("deleted_at IS NULL")
}

func (r *Repository) CanvasLibraryFolders(userID string) ([]model.CanvasLibraryFolder, error) {
	var folders []model.CanvasLibraryFolder
	err := liveCanvasLibraryFolders(r.reader()).Where("user_id = ?", userID).Order("updated_at desc, created_at desc").Find(&folders).Error
	return folders, err
}

func (r *Repository) CanvasLibraryFolderForUser(userID, id string) (*model.CanvasLibraryFolder, error) {
	var folder model.CanvasLibraryFolder
	if err := liveCanvasLibraryFolders(r.reader()).First(&folder, "id = ? AND user_id = ?", id, userID).Error; err != nil {
		return nil, err
	}
	return &folder, nil
}

func (r *Repository) CanvasLibraryFolderIncludingDeleted(userID, id string) (*model.CanvasLibraryFolder, error) {
	var folder model.CanvasLibraryFolder
	if err := r.db.Unscoped().First(&folder, "id = ? AND user_id = ?", id, userID).Error; err != nil {
		return nil, err
	}
	return &folder, nil
}

func (r *Repository) CanvasProjectsInLibraryFolder(userID, folderID string) ([]model.CanvasProject, error) {
	var projects []model.CanvasProject
	err := r.reader().Where("user_id = ? AND library_folder_id = ?", userID, folderID).Order("id").Find(&projects).Error
	return projects, err
}

func (r *Repository) UpsertCanvasLibraryFolder(folder *model.CanvasLibraryFolder) error {
	existing, err := r.CanvasLibraryFolderIncludingDeleted(folder.UserID, folder.ID)
	if err != nil {
		if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		return r.db.Create(folder).Error
	}
	if existing.TombstonedAt != nil {
		return ErrCanvasLibraryFolderDeleted
	}
	result := liveCanvasLibraryFolders(r.db.Model(&model.CanvasLibraryFolder{})).Where("id = ? AND user_id = ?", folder.ID, folder.UserID).Updates(map[string]any{
		"name": folder.Name, "cover_resource_id": folder.CoverResourceID, "updated_at": folder.UpdatedAt,
	})
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return gorm.ErrRecordNotFound
	}
	folder.CreatedAt = existing.CreatedAt
	return nil
}

// UpsertSyncedCanvasLibraryFolder creates, revives (if tombstoned), or updates a
// synced project folder using a last-writer-wins timestamp guard so pulling an
// older sibling canvas never clobbers a newer project rename or cover change.
func (r *Repository) UpsertSyncedCanvasLibraryFolder(folder *model.CanvasLibraryFolder) error {
	if folder == nil {
		return errors.New("canvas library folder is nil")
	}
	now := time.Now().UTC()
	incomingName := strings.TrimSpace(folder.Name)
	incomingCover := strings.TrimSpace(folder.CoverResourceID)
	incomingUpdatedAt := time.Time{}
	if !folder.UpdatedAt.IsZero() {
		incomingUpdatedAt = folder.UpdatedAt.UTC()
	}

	existing, err := r.CanvasLibraryFolderIncludingDeleted(folder.UserID, folder.ID)
	if err != nil {
		if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		name := incomingName
		if name == "" {
			name = "未命名项目"
		}
		folder.Name = name
		folder.CoverResourceID = incomingCover
		if folder.CreatedAt.IsZero() {
			if !incomingUpdatedAt.IsZero() {
				folder.CreatedAt = incomingUpdatedAt
			} else {
				folder.CreatedAt = now
			}
		} else {
			folder.CreatedAt = folder.CreatedAt.UTC()
		}
		if !incomingUpdatedAt.IsZero() {
			folder.UpdatedAt = incomingUpdatedAt
		} else {
			// Legacy canvases without libraryFolder.updatedAt start at epoch 0 so
			// any later sibling carrying a real timestamp immediately wins LWW.
			folder.UpdatedAt = time.Unix(0, 0).UTC()
		}
		folder.TombstonedAt = nil
		return r.db.Create(folder).Error
	}

	if existing.TombstonedAt != nil {
		watermark := existing.UpdatedAt
		if watermark.IsZero() || existing.TombstonedAt.After(watermark) {
			watermark = *existing.TombstonedAt
		}
		watermark = watermark.UTC()

		nextUpdatedAt := incomingUpdatedAt
		if nextUpdatedAt.IsZero() || nextUpdatedAt.Before(watermark) {
			nextUpdatedAt = watermark
		}
		if nextUpdatedAt.IsZero() {
			nextUpdatedAt = time.Unix(0, 0).UTC()
		}

		existingName := strings.TrimSpace(existing.Name)
		shouldOverwriteMeta := (!incomingUpdatedAt.IsZero() && !incomingUpdatedAt.Before(watermark)) ||
			(existingName == "" && incomingName != "")
		name := existingName
		cover := strings.TrimSpace(existing.CoverResourceID)
		if shouldOverwriteMeta {
			if incomingName != "" {
				name = incomingName
			}
			if !incomingUpdatedAt.IsZero() || incomingCover != "" {
				cover = incomingCover
			}
		} else if cover == "" && incomingCover != "" {
			cover = incomingCover
		}
		if name == "" {
			name = "未命名项目"
		}

		result := r.db.Unscoped().Model(&model.CanvasLibraryFolder{}).
			Where("id = ? AND user_id = ?", folder.ID, folder.UserID).
			Updates(map[string]any{
				"name":              name,
				"cover_resource_id": cover,
				"deleted_at":        nil,
				"updated_at":        nextUpdatedAt,
			})
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return gorm.ErrRecordNotFound
		}
		folder.Name = name
		folder.CoverResourceID = cover
		folder.TombstonedAt = nil
		folder.CreatedAt = existing.CreatedAt
		folder.UpdatedAt = nextUpdatedAt
		return nil
	}

	existingName := strings.TrimSpace(existing.Name)
	shouldUpdate := (!incomingUpdatedAt.IsZero() && (existing.UpdatedAt.IsZero() || !incomingUpdatedAt.Before(existing.UpdatedAt))) ||
		(existingName == "" && incomingName != "")
	if !shouldUpdate {
		*folder = *existing
		return nil
	}

	updatedAt := incomingUpdatedAt
	if updatedAt.IsZero() {
		updatedAt = existing.UpdatedAt.UTC()
		if updatedAt.IsZero() {
			updatedAt = time.Unix(0, 0).UTC()
		}
	}
	name := incomingName
	if name == "" {
		name = existingName
	}
	if name == "" {
		name = "未命名项目"
	}
	cover := incomingCover
	if incomingUpdatedAt.IsZero() && cover == "" {
		cover = strings.TrimSpace(existing.CoverResourceID)
	}

	result := liveCanvasLibraryFolders(r.db.Model(&model.CanvasLibraryFolder{})).
		Where("id = ? AND user_id = ?", folder.ID, folder.UserID).
		Updates(map[string]any{
			"name":              name,
			"cover_resource_id": cover,
			"updated_at":        updatedAt,
		})
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return gorm.ErrRecordNotFound
	}
	folder.Name = name
	folder.CoverResourceID = cover
	folder.CreatedAt = existing.CreatedAt
	folder.UpdatedAt = updatedAt
	return nil
}

func (r *Repository) TombstoneCanvasLibraryFolder(userID, id string, at time.Time) error {
	result := liveCanvasLibraryFolders(r.db.Model(&model.CanvasLibraryFolder{})).Where("id = ? AND user_id = ?", id, userID).Updates(map[string]any{
		"cover_resource_id": "", "deleted_at": at, "updated_at": at,
	})
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected == 1 {
		return nil
	}
	existing, err := r.CanvasLibraryFolderIncludingDeleted(userID, id)
	if err != nil {
		return err
	}
	if existing.TombstonedAt != nil {
		return nil
	}
	return gorm.ErrRecordNotFound
}

func (r *Repository) CanvasDrawings(userID, canvasID string) ([]model.CanvasDrawing, error) {
	var drawings []model.CanvasDrawing
	err := liveCanvasDrawings(r.reader()).Select(
		"user_id", "canvas_id", "drawing_id", "engine", "revision", "shape_count", "page_count",
		"preview_resource_id", "render_resource_id", "render_page_id", "render_width", "render_height",
		"render_mime_type", "render_background", "render_storage_key", "created_at", "updated_at",
	).Where("user_id = ? AND canvas_id = ?", userID, canvasID).Order("updated_at desc, drawing_id").Find(&drawings).Error
	return drawings, err
}

func (r *Repository) CanvasDrawingForUser(userID, canvasID, drawingID string) (*model.CanvasDrawing, error) {
	var drawing model.CanvasDrawing
	if err := liveCanvasDrawings(r.reader()).First(&drawing, "user_id = ? AND canvas_id = ? AND drawing_id = ?", userID, canvasID, drawingID).Error; err != nil {
		return nil, err
	}
	return &drawing, nil
}

func (r *Repository) CanvasDrawingIncludingDeleted(userID, canvasID, drawingID string) (*model.CanvasDrawing, error) {
	var drawing model.CanvasDrawing
	if err := r.db.Unscoped().First(&drawing, "user_id = ? AND canvas_id = ? AND drawing_id = ?", userID, canvasID, drawingID).Error; err != nil {
		return nil, err
	}
	return &drawing, nil
}

func (r *Repository) UpsertCanvasDrawing(drawing *model.CanvasDrawing) error {
	expected := drawing.Revision
	if expected < 0 {
		return ErrCanvasRevisionConflict
	}
	existing, err := r.CanvasDrawingIncludingDeleted(drawing.UserID, drawing.CanvasID, drawing.DrawingID)
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return err
	}
	if existing != nil && existing.TombstonedAt != nil {
		return ErrCanvasDrawingDeleted
	}
	if expected == 0 {
		created := *drawing
		created.Revision = 1
		result := r.db.Clauses(clause.OnConflict{DoNothing: true}).Create(&created)
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return ErrCanvasRevisionConflict
		}
		drawing.Revision = 1
		return nil
	}
	result := liveCanvasDrawings(r.db.Model(&model.CanvasDrawing{})).
		Where("user_id = ? AND canvas_id = ? AND drawing_id = ? AND revision = ?", drawing.UserID, drawing.CanvasID, drawing.DrawingID, expected).
		Updates(map[string]any{
			"engine": drawing.Engine, "snapshot_json": drawing.SnapshotJSON,
			"shape_count": drawing.ShapeCount, "page_count": drawing.PageCount,
			"preview_resource_id": drawing.PreviewResourceID, "render_resource_id": drawing.RenderResourceID,
			"render_page_id": drawing.RenderPageID, "render_width": drawing.RenderWidth, "render_height": drawing.RenderHeight,
			"render_mime_type": drawing.RenderMimeType, "render_background": drawing.RenderBackground,
			"render_storage_key": drawing.RenderStorageKey, "updated_at": drawing.UpdatedAt, "revision": expected + 1,
		})
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrCanvasRevisionConflict
	}
	drawing.Revision = expected + 1
	return nil
}

func drawingTombstoneUpdates(at time.Time) map[string]any {
	return map[string]any{
		"snapshot_json": "{}", "shape_count": 0, "page_count": 1,
		"preview_resource_id": "", "render_resource_id": "", "render_page_id": "",
		"render_width": 0, "render_height": 0, "render_mime_type": "",
		"render_background": "", "render_storage_key": "",
		"deleted_at": at, "updated_at": at,
	}
}

func (r *Repository) TombstoneCanvasDrawing(userID, canvasID, drawingID string, at time.Time) error {
	result := liveCanvasDrawings(r.db.Model(&model.CanvasDrawing{})).
		Where("user_id = ? AND canvas_id = ? AND drawing_id = ?", userID, canvasID, drawingID).
		Updates(drawingTombstoneUpdates(at))
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected == 1 {
		return nil
	}
	existing, err := r.CanvasDrawingIncludingDeleted(userID, canvasID, drawingID)
	if err != nil {
		return err
	}
	if existing.TombstonedAt != nil {
		return nil
	}
	return gorm.ErrRecordNotFound
}

func (r *Repository) TombstoneCanvasDrawingsForCanvas(userID, canvasID string, at time.Time) error {
	return liveCanvasDrawings(r.db.Model(&model.CanvasDrawing{})).
		Where("user_id = ? AND canvas_id = ?", userID, canvasID).
		Updates(drawingTombstoneUpdates(at)).Error
}

func (r *Repository) CanvasLibraryResourceReferences(userID string, resourceIDs []string) ([]ResourceDirectReference, error) {
	refs := []ResourceDirectReference{}
	if len(resourceIDs) == 0 {
		return refs, nil
	}
	if r.db.Migrator().HasTable(&model.CanvasDrawing{}) {
		var drawings []model.CanvasDrawing
		if err := liveCanvasDrawings(r.db).Select("canvas_id", "drawing_id", "preview_resource_id", "render_resource_id").
			Where("user_id = ? AND (preview_resource_id IN ? OR render_resource_id IN ?)", userID, resourceIDs, resourceIDs).
			Find(&drawings).Error; err != nil {
			return nil, err
		}
		for _, drawing := range drawings {
			title := drawing.CanvasID + "/" + drawing.DrawingID
			if drawing.PreviewResourceID != "" {
				refs = append(refs, ResourceDirectReference{Kind: "画板预览", ID: drawing.DrawingID, Title: title, ResourceID: drawing.PreviewResourceID})
			}
			if drawing.RenderResourceID != "" {
				refs = append(refs, ResourceDirectReference{Kind: "画板成品", ID: drawing.DrawingID, Title: title, ResourceID: drawing.RenderResourceID})
			}
		}
	}
	if r.db.Migrator().HasTable(&model.CanvasLibraryFolder{}) {
		var folders []model.CanvasLibraryFolder
		if err := liveCanvasLibraryFolders(r.db).Select("id", "name", "cover_resource_id").
			Where("user_id = ? AND cover_resource_id IN ?", userID, resourceIDs).
			Find(&folders).Error; err != nil {
			return nil, err
		}
		for _, folder := range folders {
			refs = append(refs, ResourceDirectReference{Kind: "画布文件夹封面", ID: folder.ID, Title: folder.Name, ResourceID: folder.CoverResourceID})
		}
	}
	return refs, nil
}

func (r *Repository) AllCanvasProjects() ([]model.CanvasProject, error) {
	var projects []model.CanvasProject
	return projects, r.reader().Find(&projects).Error
}

func (r *Repository) CanvasProjects(userID string) ([]model.CanvasProject, error) {
	var projects []model.CanvasProject
	err := r.reader().Order("updated_at desc").Find(&projects, "user_id = ?", userID).Error
	return projects, err
}

// WorkspaceSiblingCanvases returns standalone (project_id == "") canvases owned by userID
// that belong to the same multi-canvas workspaceProjectId group, filtered inside SQLite
// so single-connection desktop lookups never scan unrelated canvas payloads.
func (r *Repository) WorkspaceSiblingCanvases(userID, groupID string) ([]model.CanvasProject, error) {
	cleanGroupID := strings.TrimSpace(groupID)
	if cleanGroupID == "" {
		return nil, nil
	}
	var projects []model.CanvasProject
	err := r.reader().
		Where("user_id = ? AND TRIM(COALESCE(project_id, '')) = ''", userID).
		Where(
			`((json_valid(payload_json) AND TRIM(COALESCE(CAST(json_extract(payload_json, '$.workspaceProjectId') AS TEXT), '')) = ?)
			  OR (id = ? AND (NOT json_valid(payload_json) OR TRIM(COALESCE(CAST(json_extract(payload_json, '$.workspaceProjectId') AS TEXT), '')) = '')))`,
			cleanGroupID, cleanGroupID,
		).
		Order("created_at asc, id asc").
		Find(&projects).Error
	return projects, err
}

func (r *Repository) CanvasProjectSummaries(userID string) ([]model.CanvasProject, error) {
	var projects []model.CanvasProject
	err := r.reader().Select("id", "title", "library_folder_id", "revision", "archived_at", "created_at", "updated_at").Order("updated_at desc").Find(&projects, "user_id = ?", userID).Error
	return projects, err
}

func (r *Repository) SetCanvasProjectsArchived(userID string, ids []string, archivedAt *time.Time) (int64, error) {
	seen := make(map[string]struct{}, len(ids))
	cleanIDs := make([]string, 0, len(ids))
	for _, id := range ids {
		trimmed := strings.TrimSpace(id)
		if trimmed == "" {
			continue
		}
		if _, exists := seen[trimmed]; exists {
			continue
		}
		seen[trimmed] = struct{}{}
		cleanIDs = append(cleanIDs, trimmed)
	}
	if len(cleanIDs) == 0 {
		return 0, nil
	}
	result := r.db.Model(&model.CanvasProject{}).
		Where("user_id = ? AND id IN ?", userID, cleanIDs).
		UpdateColumn("archived_at", archivedAt)
	return result.RowsAffected, result.Error
}

func (r *Repository) CanvasProjectForUser(userID string, id string) (*model.CanvasProject, error) {
	var project model.CanvasProject
	if err := r.reader().First(&project, "id = ? AND user_id = ?", id, userID).Error; err != nil {
		return nil, err
	}
	return &project, nil
}

func (r *Repository) UpsertCanvasProject(project *model.CanvasProject) error {
	expected := project.Revision
	if expected < 0 {
		return ErrCanvasRevisionConflict
	}
	if expected == 0 {
		deleted, err := isCanvasProjectTombstoned(r.db, project.UserID, project.ID)
		if err != nil {
			return err
		}
		if deleted {
			return ErrCanvasProjectDeleted
		}
		created := *project
		created.Revision = 1
		result := r.db.Clauses(clause.OnConflict{DoNothing: true}).Create(&created)
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return ErrCanvasRevisionConflict
		}
		project.Revision = 1
		r.recordOrNotifyCanvasChanged(project.UserID, project.ID, project.Revision)
		return nil
	}
	// The revision predicate and increment must be in the same SQL statement.
	// A missing row is a conflict, never an invitation to recreate a deleted canvas.
	result := r.db.Model(&model.CanvasProject{}).
		Where("id = ? AND user_id = ? AND revision = ?", project.ID, project.UserID, expected).
		Updates(map[string]any{"project_id": project.ProjectID, "library_folder_id": project.LibraryFolderID, "title": project.Title, "payload_json": project.PayloadJSON, "updated_at": project.UpdatedAt, "revision": expected + 1})
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return ErrCanvasRevisionConflict
	}
	project.Revision = expected + 1
	r.recordOrNotifyCanvasChanged(project.UserID, project.ID, project.Revision)
	return nil
}

func (r *Repository) ClearDeletedCanvasProjectTombstone(userID, id string) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		return clearCanvasProjectTombstone(tx, userID, id, time.Now().UTC())
	})
}

func (r *Repository) DeleteCanvasProject(userID string, id string) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		// Serialize deletion with saves before reading the history IDs to remove.
		if err := tx.Model(&model.CanvasProject{}).Where("user_id = ? AND id = ?", userID, id).UpdateColumn("revision", gorm.Expr("revision")).Error; err != nil {
			return err
		}
		var snapshotIDs []string
		if err := tx.Model(&model.CanvasSnapshot{}).Where("user_id = ? AND canvas_id = ?", userID, id).Pluck("id", &snapshotIDs).Error; err != nil {
			return err
		}
		if err := deleteCanvasSnapshots(tx, snapshotIDs); err != nil {
			return err
		}
		if err := tx.Where("canvas_id = ?", id).Delete(&model.CanvasUnitLink{}).Error; err != nil {
			return err
		}
		if tx.Migrator().HasTable(&model.CanvasDrawing{}) {
			if err := New(tx).TombstoneCanvasDrawingsForCanvas(userID, id, time.Now().UTC()); err != nil {
				return err
			}
		}
		if err := recordCanvasProjectTombstone(tx, userID, id, time.Now().UTC()); err != nil {
			return err
		}
		// Historical tasks keep project_id. There is no FK from tasks to canvases;
		// clearing the id would make a reload look like standalone work and start
		// a new paid run. Retry fail-closes because the canvas row is gone.
		return tx.Delete(&model.CanvasProject{}, "id = ? AND user_id = ?", id, userID).Error
	})
}

func canvasProjectTombstoneKey(userID, id string) string {
	return strings.TrimSpace(userID) + "\x00" + strings.TrimSpace(id)
}

func loadCanvasProjectTombstones(db *gorm.DB) (map[string]int64, error) {
	var setting model.SystemSetting
	err := db.First(&setting, "key = ?", deletedCanvasTombstonesSettingKey).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return map[string]int64{}, nil
	}
	if err != nil {
		return nil, err
	}
	tombstones := map[string]int64{}
	if strings.TrimSpace(setting.ValueJSON) == "" {
		return tombstones, nil
	}
	if err := json.Unmarshal([]byte(setting.ValueJSON), &tombstones); err != nil {
		return map[string]int64{}, nil
	}
	return tombstones, nil
}

func saveCanvasProjectTombstones(tx *gorm.DB, tombstones map[string]int64, now time.Time) error {
	if len(tombstones) > maxDeletedCanvasTombstones {
		type entry struct {
			key string
			at  int64
		}
		entries := make([]entry, 0, len(tombstones))
		for k, at := range tombstones {
			entries = append(entries, entry{key: k, at: at})
		}
		sort.Slice(entries, func(i, j int) bool {
			if entries[i].at != entries[j].at {
				return entries[i].at < entries[j].at
			}
			return entries[i].key < entries[j].key
		})
		for _, stale := range entries[:len(entries)-maxDeletedCanvasTombstones] {
			delete(tombstones, stale.key)
		}
	}
	encoded, err := json.Marshal(tombstones)
	if err != nil {
		return err
	}
	setting := model.SystemSetting{
		Key:       deletedCanvasTombstonesSettingKey,
		ValueJSON: string(encoded),
		CreatedAt: now,
		UpdatedAt: now,
	}
	return tx.Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "key"}},
		DoUpdates: clause.AssignmentColumns([]string{"value_json", "updated_at"}),
	}).Create(&setting).Error
}

func isCanvasProjectTombstoned(db *gorm.DB, userID, id string) (bool, error) {
	if strings.TrimSpace(userID) == "" || strings.TrimSpace(id) == "" || !db.Migrator().HasTable(&model.SystemSetting{}) {
		return false, nil
	}
	tombstones, err := loadCanvasProjectTombstones(db)
	if err != nil {
		return false, err
	}
	_, deleted := tombstones[canvasProjectTombstoneKey(userID, id)]
	return deleted, nil
}

func recordCanvasProjectTombstone(tx *gorm.DB, userID, id string, now time.Time) error {
	if strings.TrimSpace(userID) == "" || strings.TrimSpace(id) == "" || !tx.Migrator().HasTable(&model.SystemSetting{}) {
		return nil
	}
	tombstones, err := loadCanvasProjectTombstones(tx)
	if err != nil {
		return err
	}
	tombstones[canvasProjectTombstoneKey(userID, id)] = now.UnixNano()
	return saveCanvasProjectTombstones(tx, tombstones, now)
}

func clearCanvasProjectTombstone(tx *gorm.DB, userID, id string, now time.Time) error {
	if strings.TrimSpace(userID) == "" || strings.TrimSpace(id) == "" || !tx.Migrator().HasTable(&model.SystemSetting{}) {
		return nil
	}
	tombstones, err := loadCanvasProjectTombstones(tx)
	if err != nil {
		return err
	}
	key := canvasProjectTombstoneKey(userID, id)
	if _, exists := tombstones[key]; !exists {
		return nil
	}
	delete(tombstones, key)
	return saveCanvasProjectTombstones(tx, tombstones, now)
}
