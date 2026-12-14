package repository

import (
	"encoding/json"
	"errors"
	"strings"
	"time"

	"infinite-canvas/backend/internal/model"

	"gorm.io/gorm"
)

var ErrAssetFolderAssignmentConflict = errors.New("asset folder assignment conflict")

const (
	assetFolderAssignmentAttempts = 3
	userAssetRecentDuration       = 30 * 24 * time.Hour
	userAssetLinkedProjectLabel   = "已关联项目"
	userAssetUnlinkedProjectLabel = "未关联项目"
)

type UserAssetPageFilter struct {
	Kind          string
	Category      string
	FolderID      *string
	Uncategorized bool
	Status        string
	Query         string
	Favorite      bool
	Recent        bool
	Project       string
	ProjectID     string // Verified domain-project relation; distinct from display-label Project.
	Generated     bool
	Personal      bool
}

type UserAssetFacetRow struct {
	Key   string
	Count int64
}

func (r *Repository) UserAssetsPage(userID string, page int, pageSize int, filter UserAssetPageFilter) ([]model.Asset, int64, error) {
	var assets []model.Asset
	var total int64
	// 统一素材库同时包含媒体、文本与主体卡（entity），列表与 facets 保持同一口径。
	query := userAssetFilteredQuery(r.reader().Model(&model.Asset{}).Where("user_id = ?", userID), userID, filter, true)
	if err := query.Count(&total).Error; err != nil {
		return nil, 0, err
	}
	err := query.Order("updated_at desc, id desc").Offset((page - 1) * pageSize).Limit(pageSize).Find(&assets).Error
	return assets, total, err
}

func (r *Repository) UserAssetFacets(userID string, status string, personal ...bool) ([]UserAssetFacetRow, []UserAssetFacetRow, []UserAssetFacetRow, error) {
	personalOnly := len(personal) > 0 && personal[0]
	return r.UserAssetFacetsForFilter(userID, UserAssetPageFilter{Status: status, Personal: personalOnly})
}

func (r *Repository) UserAssetFacetsForFilter(userID string, filter UserAssetPageFilter) ([]UserAssetFacetRow, []UserAssetFacetRow, []UserAssetFacetRow, error) {
	baseScope := UserAssetPageFilter{Status: filter.Status, Personal: filter.Personal}
	base := func() *gorm.DB {
		return userAssetFilteredQuery(r.reader().Model(&model.Asset{}).Where("user_id = ?", userID), userID, baseScope, false)
	}
	var kindRows []UserAssetFacetRow
	if err := base().Select("kind AS key, COUNT(*) AS count").Group("kind").Scan(&kindRows).Error; err != nil {
		return nil, nil, nil, err
	}
	// categoryCounts 与 folderCounts 均跟随其他筛选收窄，只排除自身维度，
	// 让选定单个分类或文件夹时同级计数保持可见且口径对称。
	categoryScope := filter
	categoryScope.Category = ""
	var categoryRows []UserAssetFacetRow
	if err := userAssetFilteredQuery(
		r.reader().Model(&model.Asset{}).Where("user_id = ?", userID),
		userID,
		categoryScope,
		true,
	).Select("COALESCE(NULLIF(TRIM(category), ''), 'other') AS key, COUNT(*) AS count").Group("COALESCE(NULLIF(TRIM(category), ''), 'other')").Scan(&categoryRows).Error; err != nil {
		return nil, nil, nil, err
	}
	folderScope := filter
	folderScope.FolderID = nil
	folderScope.Uncategorized = false
	var folderRows []UserAssetFacetRow
	if err := userAssetFilteredQuery(
		r.reader().Model(&model.Asset{}).Where("user_id = ?", userID),
		userID,
		folderScope,
		true,
	).Select("folder_id AS key, COUNT(*) AS count").Group("folder_id").Scan(&folderRows).Error; err != nil {
		return nil, nil, nil, err
	}
	return kindRows, categoryRows, folderRows, nil
}

func (r *Repository) UserAssetQuickFilterCounts(userID string, personal ...bool) (favorite int64, recent int64, err error) {
	personalOnly := len(personal) > 0 && personal[0]
	base := func() *gorm.DB {
		return r.reader().Model(&model.Asset{}).Where("user_id = ?", userID)
	}
	if err := userAssetFilteredQuery(base(), userID, UserAssetPageFilter{Status: "active", Favorite: true, Personal: personalOnly}, false).Count(&favorite).Error; err != nil {
		return 0, 0, err
	}
	if err := userAssetFilteredQuery(base(), userID, UserAssetPageFilter{Status: "active", Recent: true, Personal: personalOnly}, false).Count(&recent).Error; err != nil {
		return 0, 0, err
	}
	return favorite, recent, nil
}

func (r *Repository) UserAssetProjectCounts(userID string, personal ...bool) ([]UserAssetFacetRow, error) {
	personalOnly := len(personal) > 0 && personal[0]
	expr := userAssetProjectLabelSQL()
	var rows []UserAssetFacetRow
	err := userAssetFilteredQuery(
		r.reader().Model(&model.Asset{}).Where("user_id = ?", userID),
		userID,
		UserAssetPageFilter{Status: "active", Personal: personalOnly},
		false,
	).Select(expr + " AS key, COUNT(*) AS count").Group(expr).Scan(&rows).Error
	return rows, err
}

func (r *Repository) UserAssetGeneratedCounts(userID string) (total int64, kindRows []UserAssetFacetRow, err error) {
	base := func() *gorm.DB {
		return userAssetFilteredQuery(
			r.reader().Model(&model.Asset{}).Where("user_id = ?", userID),
			userID,
			UserAssetPageFilter{Status: "active", Generated: true},
			false,
		)
	}
	if err := base().Count(&total).Error; err != nil {
		return 0, nil, err
	}
	if err := base().Select("kind AS key, COUNT(*) AS count").Group("kind").Scan(&kindRows).Error; err != nil {
		return 0, nil, err
	}
	return total, kindRows, nil
}

func userAssetFilteredQuery(query *gorm.DB, userID string, filter UserAssetPageFilter, includeSearch bool) *gorm.DB {
	// 版本化项目角色资产由项目角色工作台与 asset_versions/asset_representations/character_voice_bindings
	// 单独维护，不与统一主体卡共用同一写入路径，避免出现双源覆盖。
	query = query.Where("NOT (kind = 'entity' AND COALESCE(primary_version_id, '') <> '')")
	if value := strings.TrimSpace(filter.Kind); value != "" {
		query = query.Where("kind = ?", value)
	}
	if value := strings.TrimSpace(filter.Category); value != "" {
		if value == string(model.AssetCategoryOther) {
			query = query.Where("(category = ? OR TRIM(COALESCE(category, '')) = '')", value)
		} else {
			query = query.Where("category = ?", value)
		}
	}
	if filter.Uncategorized {
		query = query.Where("folder_id = ''")
	} else if filter.FolderID != nil {
		folderID := strings.TrimSpace(*filter.FolderID)
		if folderID == "" {
			query = query.Where("folder_id = ''")
		} else {
			query = query.Where(
				"(folder_id = ? OR folder_id IN (SELECT id FROM asset_folders WHERE user_id = ? AND parent_id = ?))",
				folderID, userID, folderID,
			)
		}
	}
	switch strings.TrimSpace(filter.Status) {
	case "active":
		query = query.Where("status <> ?", model.AssetVersionStatusArchived)
	case "archived":
		query = query.Where("status = ?", model.AssetVersionStatusArchived)
	case "":
	default:
		query = query.Where("status = ?", strings.TrimSpace(filter.Status))
	}
	if includeSearch {
		if value := strings.ToLower(strings.TrimSpace(filter.Query)); value != "" {
			sql, args := userAssetSearchSQL("%" + value + "%")
			query = query.Where(sql, args...)
		}
	}
	if filter.Favorite {
		query = query.Where("json_extract(payload_json, '$.metadata.favorite') IN (1, 'true', '1')")
	}
	if filter.Recent {
		query = query.Where("updated_at >= ?", time.Now().UTC().Add(-userAssetRecentDuration))
	}
	if value := strings.TrimSpace(filter.Project); value != "" {
		query = query.Where(userAssetProjectLabelSQL()+" = ?", value)
	}
	if value := strings.TrimSpace(filter.ProjectID); value != "" {
		query = query.Where("EXISTS (SELECT 1 FROM project_asset_links WHERE project_asset_links.asset_id = assets.id AND project_asset_links.project_id = ?)", value)
	}
	if filter.Generated {
		query = query.Where(userAssetGeneratedSQL())
	}
	if filter.Personal {
		query = query.Where(userAssetPersonalSQL())
	}
	return query
}

func userAssetGeneratedSQL() string {
	return `(COALESCE(kind, '') IN ('image','video','audio') AND CASE WHEN json_valid(payload_json) THEN (
		COALESCE(CAST(json_extract(payload_json, '$.source') AS TEXT), '') = '生成任务'
		OR COALESCE(json_type(payload_json, '$.metadata.generationEffectKey'), '') = 'text'
	) ELSE 0 END)`
}

func userAssetPersonalSQL() string {
	return `(NOT ` + userAssetGeneratedSQL() + `
		OR TRIM(COALESCE(folder_id, '')) <> ''
		OR CASE WHEN json_valid(payload_json) THEN (
			COALESCE(CAST(json_extract(payload_json, '$.metadata.savedToLibrary') AS TEXT), '') IN ('1', 'true')
			OR COALESCE(CAST(json_extract(payload_json, '$.metadata.source') AS TEXT), '') = 'canvas-manual'
			OR TRIM(COALESCE(CAST(json_extract(payload_json, '$.folderId') AS TEXT), '')) <> ''
			OR COALESCE(CAST(json_extract(payload_json, '$.metadata.favorite') AS TEXT), '') IN ('1', 'true')
		) ELSE 0 END)`
}

var userAssetSearchJSONPaths = []string{
	"$.title",
	"$.source",
	"$.note",
	"$.category",
	"$.data.content",
	"$.data.mimeType",
	"$.metadata.projectName",
	"$.metadata.prompt",
}

func userAssetSearchSQL(pattern string) (string, []any) {
	jsonClauses := make([]string, 0, len(userAssetSearchJSONPaths)+4)
	args := make([]any, 0, len(userAssetSearchJSONPaths)+6)
	args = append(args, pattern)
	for _, path := range userAssetSearchJSONPaths {
		jsonClauses = append(jsonClauses, "LOWER(COALESCE(CAST(json_extract(payload_json, '"+path+"') AS TEXT), '')) LIKE ?")
		args = append(args, pattern)
	}
	jsonClauses = append(jsonClauses, `EXISTS (
		SELECT 1 FROM json_each(
			CASE WHEN json_type(assets.payload_json, '$.tags') = 'array' THEN json_extract(assets.payload_json, '$.tags') ELSE '[]' END
		) WHERE LOWER(COALESCE(CAST(value AS TEXT), '')) LIKE ?
	)`)
	args = append(args, pattern)
	// 主体卡所有 definition 标量字段与字符串数组（如 aliases）和 voice 标量字段统一用 json_each 搜索，
	// 避免维护会与前端漂移的字段白名单。
	jsonClauses = append(jsonClauses, `EXISTS (
		SELECT 1 FROM json_each(
			CASE WHEN json_type(assets.payload_json, '$.data.definition') = 'object' THEN json_extract(assets.payload_json, '$.data.definition') ELSE '{}' END
		) AS def
		WHERE (
			def.type IN ('text', 'integer', 'real') AND LOWER(COALESCE(CAST(def.value AS TEXT), '')) LIKE ?
		) OR (
			def.type = 'array' AND EXISTS (
				SELECT 1 FROM json_each(def.value) AS elem
				WHERE elem.type IN ('text', 'integer', 'real') AND LOWER(COALESCE(CAST(elem.value AS TEXT), '')) LIKE ?
			)
		)
	)`)
	args = append(args, pattern, pattern)
	jsonClauses = append(jsonClauses, `EXISTS (
		SELECT 1 FROM json_each(
			CASE WHEN json_type(assets.payload_json, '$.data.voice') = 'object' THEN json_extract(assets.payload_json, '$.data.voice') ELSE '{}' END
		) AS v
		WHERE v.type IN ('text', 'integer', 'real') AND LOWER(COALESCE(CAST(v.value AS TEXT), '')) LIKE ?
	)`)
	args = append(args, pattern)
	return `(LOWER(COALESCE(title, '')) LIKE ? OR CASE WHEN json_valid(payload_json) THEN (` + strings.Join(jsonClauses, " OR ") + `) ELSE 0 END)`, args
}

func userAssetProjectLabelSQL() string {
	return `CASE
		WHEN TRIM(COALESCE(CAST(json_extract(payload_json, '$.metadata.projectName') AS TEXT), '')) != ''
			THEN TRIM(CAST(json_extract(payload_json, '$.metadata.projectName') AS TEXT))
		WHEN COALESCE(json_array_length(payload_json, '$.metadata.projectIds'), 0) > 0
			THEN '` + userAssetLinkedProjectLabel + `'
		ELSE '` + userAssetUnlinkedProjectLabel + `'
	END`
}

func (r *Repository) AssetFolders(userID string) ([]model.AssetFolder, error) {
	var folders []model.AssetFolder
	err := r.db.Where("user_id = ?", userID).Order("position asc, created_at asc").Find(&folders).Error
	return folders, err
}

func (r *Repository) AssetFolderForUser(userID string, folderID string) (*model.AssetFolder, error) {
	var folder model.AssetFolder
	if err := r.db.First(&folder, "id = ? AND user_id = ?", folderID, userID).Error; err != nil {
		return nil, err
	}
	return &folder, nil
}

func (r *Repository) AssetFolderNameExists(userID string, parentID string, nameKey string, excludeID string) (bool, error) {
	query := r.db.Model(&model.AssetFolder{}).Where("user_id = ? AND parent_id = ? AND name_key = ?", userID, parentID, nameKey)
	if excludeID != "" {
		query = query.Where("id <> ?", excludeID)
	}
	var count int64
	err := query.Count(&count).Error
	return count > 0, err
}

func (r *Repository) AssetFolderHasChildren(userID string, folderID string) (bool, error) {
	var count int64
	err := r.db.Model(&model.AssetFolder{}).Where("user_id = ? AND parent_id = ?", userID, folderID).Count(&count).Error
	return count > 0, err
}

func (r *Repository) NextAssetFolderPosition(userID string) (int, error) {
	var row struct{ Maximum int }
	err := r.db.Model(&model.AssetFolder{}).Select("COALESCE(MAX(position), -1) AS maximum").Where("user_id = ?", userID).Scan(&row).Error
	return row.Maximum + 1, err
}

func (r *Repository) CreateAssetFolder(folder *model.AssetFolder) error {
	return r.db.Create(folder).Error
}

func (r *Repository) UpdateAssetFolder(folder *model.AssetFolder) error {
	result := r.db.Model(&model.AssetFolder{}).Where("id = ? AND user_id = ?", folder.ID, folder.UserID).Updates(map[string]any{
		"name": folder.Name, "name_key": folder.NameKey, "parent_id": folder.ParentID, "updated_at": folder.UpdatedAt,
	})
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != 1 {
		return gorm.ErrRecordNotFound
	}
	return nil
}

func (r *Repository) MoveUserAssetsToFolder(userID string, assetIDs []string, folderID string) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		if strings.TrimSpace(folderID) != "" {
			var folder model.AssetFolder
			if err := tx.First(&folder, "id = ? AND user_id = ?", folderID, userID).Error; err != nil {
				return err
			}
		}
		return moveUserAssetsToFolder(tx, userID, assetIDs, folderID)
	})
}

func (r *Repository) AssignUserAssetFolder(userID, assetID, folderID, payloadJSON string, expectedPayloadJSON string, now time.Time) (bool, error) {
	result := r.db.Model(&model.Asset{}).Where("id = ? AND user_id = ? AND payload_json = ?", assetID, userID, expectedPayloadJSON).Updates(map[string]any{
		"folder_id": folderID, "payload_json": payloadJSON, "updated_at": now,
	})
	if result.Error != nil {
		return false, result.Error
	}
	return result.RowsAffected == 1, nil
}

func (r *Repository) DeleteAssetFolder(userID string, folderID string) ([]string, error) {
	var deletedIDs []string
	err := r.db.Transaction(func(tx *gorm.DB) error {
		var folder model.AssetFolder
		if err := tx.First(&folder, "id = ? AND user_id = ?", folderID, userID).Error; err != nil {
			return err
		}
		var children []model.AssetFolder
		if err := tx.Where("user_id = ? AND parent_id = ?", userID, folderID).Find(&children).Error; err != nil {
			return err
		}
		folderIDs := make([]string, 0, 1+len(children))
		folderIDs = append(folderIDs, folderID)
		for _, child := range children {
			folderIDs = append(folderIDs, child.ID)
		}
		var assets []model.Asset
		if err := tx.Where("user_id = ? AND folder_id IN ?", userID, folderIDs).Find(&assets).Error; err != nil {
			return err
		}
		ids := make([]string, len(assets))
		for index := range assets {
			ids[index] = assets[index].ID
		}
		if err := moveUserAssetsToFolder(tx, userID, ids, ""); err != nil {
			return err
		}
		if len(children) > 0 {
			if err := tx.Delete(&model.AssetFolder{}, "user_id = ? AND parent_id = ?", userID, folderID).Error; err != nil {
				return err
			}
		}
		result := tx.Delete(&model.AssetFolder{}, "id = ? AND user_id = ?", folderID, userID)
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected != 1 {
			return gorm.ErrRecordNotFound
		}
		deletedIDs = folderIDs
		return nil
	})
	if err != nil {
		return nil, err
	}
	return deletedIDs, nil
}

func moveUserAssetsToFolder(tx *gorm.DB, userID string, assetIDs []string, folderID string) error {
	if len(assetIDs) == 0 {
		return nil
	}
	var assets []model.Asset
	if err := tx.Where("user_id = ? AND id IN ?", userID, assetIDs).Find(&assets).Error; err != nil {
		return err
	}
	if len(assets) != len(assetIDs) {
		return gorm.ErrRecordNotFound
	}
	for index := range assets {
		if err := assignAssetFolder(tx, userID, assets[index], folderID); err != nil {
			return err
		}
	}
	return nil
}

func assignAssetFolder(tx *gorm.DB, userID string, item model.Asset, folderID string) error {
	current := item
	for attempt := 0; attempt < assetFolderAssignmentAttempts; attempt++ {
		now := time.Now().UTC()
		payloadJSON, err := assetPayloadWithFolder(current.PayloadJSON, folderID, now)
		if err != nil {
			return err
		}
		result := tx.Model(&model.Asset{}).Where("id = ? AND user_id = ? AND payload_json = ?", current.ID, userID, current.PayloadJSON).Updates(map[string]any{
			"folder_id": folderID, "payload_json": payloadJSON, "updated_at": now,
		})
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected == 1 {
			return nil
		}
		if err := tx.Where("id = ? AND user_id = ?", current.ID, userID).First(&current).Error; err != nil {
			return err
		}
	}
	return ErrAssetFolderAssignmentConflict
}

func assetPayloadWithFolder(payloadJSON string, folderID string, updatedAt time.Time) (string, error) {
	var payload map[string]any
	if err := json.Unmarshal([]byte(payloadJSON), &payload); err != nil {
		return "", err
	}
	if folderID == "" {
		delete(payload, "folderId")
	} else {
		payload["folderId"] = folderID
	}
	payload["updatedAt"] = updatedAt.Format(time.RFC3339Nano)
	encoded, err := json.Marshal(payload)
	return string(encoded), err
}
