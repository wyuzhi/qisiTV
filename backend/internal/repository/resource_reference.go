package repository

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"slices"
	"strconv"
	"strings"

	"infinite-canvas/backend/internal/assets"
	"infinite-canvas/backend/internal/model"

	"gorm.io/gorm"
)

func (r *Repository) AssetResourceRecords(assetID string) ([]model.AssetVersion, []model.AssetRepresentation, error) {
	var versions []model.AssetVersion
	if err := r.db.Where("asset_id = ?", assetID).Find(&versions).Error; err != nil {
		return nil, nil, err
	}
	if len(versions) == 0 {
		return versions, nil, nil
	}
	versionIDs := make([]string, 0, len(versions))
	for _, version := range versions {
		versionIDs = append(versionIDs, version.ID)
	}
	var representations []model.AssetRepresentation
	if err := r.db.Where("asset_version_id IN ?", versionIDs).Find(&representations).Error; err != nil {
		return nil, nil, err
	}
	return versions, representations, nil
}

func (r *Repository) ResourcesForUserIDs(userID string, resourceIDs []string) ([]model.Resource, error) {
	if len(resourceIDs) == 0 {
		return []model.Resource{}, nil
	}
	var resources []model.Resource
	err := r.db.Where("user_id = ? AND id IN ?", userID, resourceIDs).Find(&resources).Error
	return resources, err
}

// ResourceStorageReferenceCount 返回未包含在 excludedResourceIDs 中、但指向同一物理对象的资源记录数。
// 这用于兼容历史数据中多个 Resource 行复用一个对象路径的情况。
func (r *Repository) ResourceStorageReferenceCount(resource *model.Resource, excludedResourceIDs []string) (int64, error) {
	if resource == nil {
		return 0, nil
	}
	query := r.db.Model(&model.Resource{}).
		Where("endpoint = ? AND bucket = ? AND object_key = ?", resource.Endpoint, resource.Bucket, resource.ObjectKey)
	if strings.TrimSpace(resource.Provider) == "" || strings.EqualFold(strings.TrimSpace(resource.Provider), "local") {
		query = query.Where("provider IN ?", []string{"", "local"})
	} else {
		query = query.Where("provider = ?", resource.Provider)
	}
	if len(excludedResourceIDs) > 0 {
		query = query.Where("id NOT IN ?", excludedResourceIDs)
	}
	var count int64
	err := query.Count(&count).Error
	return count, err
}

func (r *Repository) AssetBusinessReferences(userID string, assetID string) ([]ResourceDirectReference, error) {
	type projectReference struct {
		ID    string
		Title string
	}
	var projects []projectReference
	if err := r.db.Table("project_asset_links").
		Distinct("projects.id, projects.name AS title").
		Joins("JOIN projects ON projects.id = project_asset_links.project_id").
		Where("projects.user_id = ? AND project_asset_links.asset_id = ?", userID, assetID).
		Scan(&projects).Error; err != nil {
		return nil, err
	}
	var shotProjects []projectReference
	if err := r.db.Table("shot_asset_references").
		Distinct("projects.id, projects.name AS title").
		Joins("JOIN asset_versions ON asset_versions.id = shot_asset_references.asset_version_id").
		Joins("JOIN shots ON shots.id = shot_asset_references.shot_id").
		Joins("JOIN projects ON projects.id = shots.project_id").
		Where("projects.user_id = ? AND asset_versions.asset_id = ?", userID, assetID).
		Scan(&shotProjects).Error; err != nil {
		return nil, err
	}
	var candidateProjects []projectReference
	if err := r.db.Table("project_asset_candidates").
		Distinct("projects.id, projects.name AS title").
		Joins("JOIN projects ON projects.id = project_asset_candidates.project_id").
		Where("projects.user_id = ? AND project_asset_candidates.resolved_asset_id = ?", userID, assetID).
		Scan(&candidateProjects).Error; err != nil {
		return nil, err
	}
	canvasRefs, err := canvasEntityAssetReferences(r.db, userID, assetID)
	if err != nil {
		return nil, err
	}
	result := make([]ResourceDirectReference, 0, len(projects)+len(shotProjects)+len(candidateProjects)+len(canvasRefs))
	for _, project := range append(append(projects, shotProjects...), candidateProjects...) {
		result = append(result, ResourceDirectReference{Kind: "项目", ID: project.ID, Title: project.Title})
	}
	result = append(result, canvasRefs...)
	return result, nil
}

func canvasEntityAssetReferences(tx *gorm.DB, userID string, assetID string) ([]ResourceDirectReference, error) {
	assetID = strings.TrimSpace(assetID)
	if assetID == "" || !tx.Migrator().HasTable(&model.CanvasProject{}) {
		return nil, nil
	}
	var rows []struct {
		ID          string
		Title       string
		PayloadJSON string
	}
	query := tx.Table("canvas_projects").
		Select("id, title, payload_json").
		Where("instr(payload_json, ?) > 0", assetID)
	if strings.TrimSpace(userID) != "" {
		query = query.Where("user_id = ?", userID)
	}
	if err := query.Scan(&rows).Error; err != nil {
		return nil, err
	}
	result := make([]ResourceDirectReference, 0, len(rows))
	for _, row := range rows {
		if !canvasPayloadReferencesEntityAsset(row.PayloadJSON, assetID) {
			continue
		}
		result = append(result, ResourceDirectReference{
			Kind:  "画布",
			ID:    row.ID,
			Title: row.Title,
		})
	}
	return result, nil
}

func canvasPayloadReferencesEntityAsset(raw string, assetID string) bool {
	if strings.TrimSpace(raw) == "" || strings.TrimSpace(assetID) == "" {
		return false
	}
	var payload struct {
		Nodes []struct {
			Metadata struct {
				CharacterAssetID string `json:"characterAssetId"`
			} `json:"metadata"`
		} `json:"nodes"`
	}
	if err := json.Unmarshal([]byte(raw), &payload); err != nil {
		return true
	}
	for _, node := range payload.Nodes {
		if strings.TrimSpace(node.Metadata.CharacterAssetID) == assetID {
			return true
		}
	}
	return false
}

// TwinAutoGeneratedAssetIDs returns unlinked auto-generated sibling asset IDs
// belonging to the same user that share one of resourceIDs with assetID
// (e.g. a pure generation-history twin alongside a personal Canvas copy, or an
// auto-synced canvas-generation duplicate alongside a generation-history row).
func (r *Repository) TwinAutoGeneratedAssetIDs(userID string, assetID string, resourceIDs []string, expectedStatus string) ([]string, error) {
	if len(resourceIDs) == 0 {
		return nil, nil
	}
	var primary model.Asset
	if err := r.db.Where("id = ? AND user_id = ?", assetID, userID).First(&primary).Error; err != nil {
		return nil, err
	}
	return twinAutoGeneratedAssetIDsTx(r.db, userID, primary, resourceIDs, strings.TrimSpace(expectedStatus))
}

func twinAutoGeneratedAssetIDsTx(tx *gorm.DB, userID string, primary model.Asset, resourceIDs []string, expectedStatus string) ([]string, error) {
	if len(resourceIDs) == 0 {
		return nil, nil
	}
	targetSet := make(map[string]struct{}, len(resourceIDs))
	clauses := make([]string, 0, len(resourceIDs))
	args := make([]any, 0, len(resourceIDs))
	for _, id := range resourceIDs {
		id = strings.TrimSpace(id)
		if id == "" {
			continue
		}
		targetSet[id] = struct{}{}
		clauses = append(clauses, "instr(payload_json, ?) > 0")
		args = append(args, id)
	}
	if len(clauses) == 0 {
		return nil, nil
	}
	var candidates []model.Asset
	q := tx.Where("user_id = ? AND id <> ? AND kind IN ?", userID, primary.ID, []string{"image", "video", "audio"}).
		Where("("+strings.Join(clauses, " OR ")+")", args...)
	if err := q.Find(&candidates).Error; err != nil {
		return nil, err
	}
	twins := make([]string, 0, len(candidates))
	for _, candidate := range candidates {
		if !assetPayloadReferencesAny(candidate.PayloadJSON, targetSet) {
			continue
		}
		if !isDeletableAutoGeneratedTwin(primary, candidate, expectedStatus) {
			continue
		}
		if err := guardAssetBusinessLinks(tx, userID, candidate.ID); err != nil {
			continue
		}
		twins = append(twins, candidate.ID)
	}
	return twins, nil
}

func assetPayloadReferencesAny(payloadJSON string, targetSet map[string]struct{}) bool {
	if len(targetSet) == 0 || strings.TrimSpace(payloadJSON) == "" {
		return false
	}
	refs := map[string]struct{}{}
	if err := assets.CollectOwnedDocumentReferences(payloadJSON, refs); err != nil {
		return false
	}
	for id := range refs {
		if _, ok := targetSet[id]; ok {
			return true
		}
	}
	return false
}

type assetClassificationPayload struct {
	Source   string `json:"source"`
	FolderID string `json:"folderId"`
	Metadata struct {
		Source              string `json:"source"`
		TaskID              string `json:"taskId"`
		OutputIndex         *int   `json:"outputIndex"`
		GenerationEffectKey any    `json:"generationEffectKey"`
		SavedToLibrary      any    `json:"savedToLibrary"`
		Favorite            any    `json:"favorite"`
	} `json:"metadata"`
}

func decodeAssetClassification(payloadJSON string) (assetClassificationPayload, bool) {
	var parsed assetClassificationPayload
	if strings.TrimSpace(payloadJSON) == "" || json.Unmarshal([]byte(payloadJSON), &parsed) != nil {
		return parsed, false
	}
	return parsed, true
}

func isTruthyJSONFlag(value any) bool {
	switch v := value.(type) {
	case bool:
		return v
	case float64:
		return v == 1
	case string:
		return v == "true" || v == "1"
	default:
		return false
	}
}

func isGeneratedAssetRecord(asset model.Asset) bool {
	switch asset.Kind {
	case "image", "video", "audio":
	default:
		return false
	}
	parsed, ok := decodeAssetClassification(asset.PayloadJSON)
	if !ok {
		return false
	}
	if parsed.Source == "生成任务" {
		return true
	}
	if _, isStr := parsed.Metadata.GenerationEffectKey.(string); isStr {
		return true
	}
	return false
}

func isPersonalAssetRecord(asset model.Asset) bool {
	if !isGeneratedAssetRecord(asset) {
		return true
	}
	if strings.TrimSpace(asset.FolderID) != "" {
		return true
	}
	parsed, ok := decodeAssetClassification(asset.PayloadJSON)
	if !ok {
		return false
	}
	return isTruthyJSONFlag(parsed.Metadata.SavedToLibrary) ||
		parsed.Metadata.Source == "canvas-manual" ||
		strings.TrimSpace(parsed.FolderID) != "" ||
		isTruthyJSONFlag(parsed.Metadata.Favorite)
}

func isAutoSyncedCanvasGenerationTwin(asset model.Asset) bool {
	if strings.TrimSpace(asset.FolderID) != "" {
		return false
	}
	parsed, ok := decodeAssetClassification(asset.PayloadJSON)
	if !ok {
		return false
	}
	return parsed.Source == "Canvas" &&
		parsed.Metadata.Source == "canvas-generation" &&
		strings.TrimSpace(parsed.FolderID) == "" &&
		!isTruthyJSONFlag(parsed.Metadata.SavedToLibrary) &&
		!isTruthyJSONFlag(parsed.Metadata.Favorite)
}

type generationIdentity struct {
	taskID      string
	effectKey   string
	outputIndex *int
}

func extractGenerationIdentity(asset model.Asset) generationIdentity {
	parsed, ok := decodeAssetClassification(asset.PayloadJSON)
	if !ok {
		return generationIdentity{}
	}
	id := generationIdentity{
		taskID:      strings.TrimSpace(parsed.Metadata.TaskID),
		outputIndex: parsed.Metadata.OutputIndex,
	}
	if rawEffect, isStr := parsed.Metadata.GenerationEffectKey.(string); isStr {
		id.effectKey = strings.TrimSpace(rawEffect)
		if strings.HasPrefix(id.effectKey, "materialize:") {
			rest := strings.TrimPrefix(id.effectKey, "materialize:")
			if sep := strings.LastIndex(rest, ":"); sep > 0 {
				if id.taskID == "" {
					id.taskID = strings.TrimSpace(rest[:sep])
				}
				if id.outputIndex == nil {
					if idx, err := strconv.Atoi(strings.TrimSpace(rest[sep+1:])); err == nil && idx >= 0 {
						id.outputIndex = &idx
					}
				}
			}
		}
	}
	return id
}

func canonicalMaterializedAssetID(taskID string, outputIndex int) string {
	sum := sha256.Sum256([]byte("materialize:" + strings.TrimSpace(taskID) + ":" + strconv.Itoa(outputIndex)))
	return "generation_" + hex.EncodeToString(sum[:])
}

func sharesGenerationIdentity(primary model.Asset, candidate model.Asset) bool {
	p := extractGenerationIdentity(primary)
	c := extractGenerationIdentity(candidate)
	if p.effectKey != "" && c.effectKey != "" {
		return p.effectKey == c.effectKey
	}
	if p.taskID == "" || c.taskID == "" || p.taskID != c.taskID {
		return false
	}
	if p.outputIndex != nil && c.outputIndex != nil && *p.outputIndex != *c.outputIndex {
		return false
	}
	// When the canonical generation_ asset ID is present alongside a known outputIndex,
	// verify the SHA-256 identity matches so distinct outputs are never conflated.
	if strings.HasPrefix(candidate.ID, "generation_") {
		idx := 0
		if c.outputIndex != nil {
			idx = *c.outputIndex
		} else if p.outputIndex != nil {
			idx = *p.outputIndex
		}
		if candidate.ID != canonicalMaterializedAssetID(p.taskID, idx) {
			return false
		}
	}
	if strings.HasPrefix(primary.ID, "generation_") {
		idx := 0
		if p.outputIndex != nil {
			idx = *p.outputIndex
		} else if c.outputIndex != nil {
			idx = *c.outputIndex
		}
		if primary.ID != canonicalMaterializedAssetID(c.taskID, idx) {
			return false
		}
	}
	return true
}

func isDeletableAutoGeneratedTwin(primary model.Asset, candidate model.Asset, expectedStatus string) bool {
	if expectedStatus != "" && string(candidate.Status) != expectedStatus {
		return false
	}
	if isGeneratedAssetRecord(primary) {
		if !isAutoSyncedCanvasGenerationTwin(candidate) {
			return false
		}
	} else {
		if !isGeneratedAssetRecord(candidate) || isPersonalAssetRecord(candidate) {
			return false
		}
	}
	return sharesGenerationIdentity(primary, candidate)
}

type deletedTaskOutputMatcher struct {
	outputIndex *int
	resourceIDs map[string]struct{}
}

type deletedGenerationOutputMatcher struct {
	assetIDs    map[string]struct{}
	effectKeys  map[string]struct{}
	taskOutputs map[string][]deletedTaskOutputMatcher
	taskIDs     []string
}

func newDeletedGenerationOutputMatcher(deletedAssets []model.Asset) *deletedGenerationOutputMatcher {
	m := &deletedGenerationOutputMatcher{
		assetIDs:    make(map[string]struct{}, len(deletedAssets)),
		effectKeys:  make(map[string]struct{}, len(deletedAssets)),
		taskOutputs: make(map[string][]deletedTaskOutputMatcher, len(deletedAssets)),
		taskIDs:     make([]string, 0, len(deletedAssets)),
	}
	seenTask := make(map[string]struct{}, len(deletedAssets))
	for _, a := range deletedAssets {
		if id := strings.TrimSpace(a.ID); id != "" {
			m.assetIDs[id] = struct{}{}
		}
		genID := extractGenerationIdentity(a)
		if genID.effectKey != "" {
			m.effectKeys[genID.effectKey] = struct{}{}
		}
		if genID.taskID != "" {
			if _, exists := seenTask[genID.taskID]; !exists {
				seenTask[genID.taskID] = struct{}{}
				m.taskIDs = append(m.taskIDs, genID.taskID)
			}
			refs := map[string]struct{}{}
			if strings.TrimSpace(a.PayloadJSON) != "" {
				_ = assets.CollectOwnedDocumentReferences(a.PayloadJSON, refs)
			}
			m.taskOutputs[genID.taskID] = append(m.taskOutputs[genID.taskID], deletedTaskOutputMatcher{
				outputIndex: genID.outputIndex,
				resourceIDs: refs,
			})
		}
	}
	return m
}

func (m *deletedGenerationOutputMatcher) matches(tx *gorm.DB, userID string, taskID string, doc map[string]any) (bool, error) {
	if m == nil {
		return false, nil
	}
	matID, _ := doc["materializedAssetId"].(string)
	matID = strings.TrimSpace(matID)
	effectKey, _ := doc["effectKey"].(string)
	effectKey = strings.TrimSpace(effectKey)
	resID, _ := doc["resourceId"].(string)
	resID = strings.TrimSpace(resID)
	outIdx, hasOutIdx := docOutputIndex(doc)

	if matID != "" {
		if _, ok := m.assetIDs[matID]; ok {
			return true, nil
		}
		var liveAssetCount int64
		if err := tx.Model(&model.Asset{}).Where("id = ? AND user_id = ?", matID, userID).Count(&liveAssetCount).Error; err != nil {
			return false, err
		}
		if liveAssetCount > 0 {
			return false, nil
		}
	}
	if effectKey != "" {
		if _, ok := m.effectKeys[effectKey]; ok {
			return true, nil
		}
	}
	if matchers := m.taskOutputs[strings.TrimSpace(taskID)]; len(matchers) > 0 {
		for _, matcher := range matchers {
			if matcher.outputIndex != nil {
				if (hasOutIdx && *matcher.outputIndex == outIdx) || (!hasOutIdx && *matcher.outputIndex == 0) {
					return true, nil
				}
				continue
			}
			if resID == "" || len(matcher.resourceIDs) == 0 {
				return true, nil
			}
			if _, ok := matcher.resourceIDs[resID]; ok {
				return true, nil
			}
		}
	}
	return false, nil
}

// isRetainedCompletedGenerationOutput reports whether a terminal settled task's
// generation_output result row is still live (not asset_deleted, not being
// tombstoned by matcher, and either unmaterialized or backed by a surviving
// asset), so its referenced resource must be retained.
func isRetainedCompletedGenerationOutput(tx *gorm.DB, userID string, resultKind string, taskID string, payloadJSON string, excludingAssetIDs []string, matcher *deletedGenerationOutputMatcher) (bool, error) {
	if strings.TrimSpace(resultKind) != "generation_output" {
		return false, nil
	}
	var doc map[string]any
	if strings.TrimSpace(payloadJSON) == "" || json.Unmarshal([]byte(payloadJSON), &doc) != nil {
		return false, nil
	}
	if code, _ := doc["materializationErrorCode"].(string); strings.TrimSpace(code) == "asset_deleted" {
		return false, nil
	}
	if matcher != nil {
		willTombstone, err := matcher.matches(tx, userID, taskID, doc)
		if err != nil {
			return false, err
		}
		if willTombstone {
			return false, nil
		}
	}
	matID, _ := doc["materializedAssetId"].(string)
	matID = strings.TrimSpace(matID)
	if matID == "" {
		return true, nil
	}
	if slices.Contains(excludingAssetIDs, matID) {
		return false, nil
	}
	if !tx.Migrator().HasTable(&model.Asset{}) {
		return true, nil
	}
	var liveAssetCount int64
	if err := tx.Model(&model.Asset{}).Where("id = ? AND user_id = ?", matID, userID).Count(&liveAssetCount).Error; err != nil {
		return false, err
	}
	return liveAssetCount > 0, nil
}

func docOutputIndex(doc map[string]any) (int, bool) {
	raw, ok := doc["outputIndex"]
	if !ok || raw == nil {
		return 0, false
	}
	switch v := raw.(type) {
	case float64:
		return int(v), true
	case int:
		return v, true
	default:
		return 0, false
	}
}

func tombstoneDeletedAssetGenerationOutputs(tx *gorm.DB, userID string, deletedAssets []model.Asset) error {
	if !tx.Migrator().HasTable(&model.Result{}) || len(deletedAssets) == 0 {
		return nil
	}
	matcher := newDeletedGenerationOutputMatcher(deletedAssets)
	clauses := make([]string, 0, len(matcher.assetIDs)+len(matcher.effectKeys)+1)
	args := make([]any, 0, len(matcher.assetIDs)+len(matcher.effectKeys)+1)
	for id := range matcher.assetIDs {
		clauses = append(clauses, "instr(payload, ?) > 0")
		args = append(args, id)
	}
	for effectKey := range matcher.effectKeys {
		clauses = append(clauses, "instr(payload, ?) > 0")
		args = append(args, effectKey)
	}
	if len(matcher.taskIDs) > 0 {
		clauses = append(clauses, "task_id IN ?")
		args = append(args, matcher.taskIDs)
	}
	if len(clauses) == 0 {
		return nil
	}
	var rows []model.Result
	if err := tx.Where("user_id = ? AND kind = ?", userID, "generation_output").
		Where("("+strings.Join(clauses, " OR ")+")", args...).
		Find(&rows).Error; err != nil {
		return err
	}
	for _, row := range rows {
		var doc map[string]any
		if strings.TrimSpace(row.Payload) == "" || json.Unmarshal([]byte(row.Payload), &doc) != nil {
			continue
		}
		matched, err := matcher.matches(tx, userID, row.TaskID, doc)
		if err != nil {
			return err
		}
		if !matched {
			continue
		}
		delete(doc, "materializedAssetId")
		delete(doc, "resourceId")
		delete(doc, "providerArtifactRef")
		doc["materializationErrorCode"] = "asset_deleted"
		encoded, err := json.Marshal(doc)
		if err != nil {
			return err
		}
		if err := tx.Model(&model.Result{}).
			Where("id = ? AND user_id = ?", row.ID, userID).
			Updates(map[string]any{"payload": string(encoded), "url": ""}).Error; err != nil {
			return err
		}
	}
	return nil
}

// DeleteAssetAndResources removes the owned asset and its resources in one
// IMMEDIATE writer transaction. expectedStatus, when set, is checked against
// the row and applied to the delete so a restore cannot commit with this TX.
func (r *Repository) DeleteAssetAndResources(userID string, assetID string, resourceIDs []string, deletionJobs []model.ResourceDeletionJob, expectedStatus ...string) error {
	return r.DeleteAssetsAndResources(userID, assetID, nil, resourceIDs, deletionJobs, expectedStatus...)
}

// DeleteAssetsAndResources atomically removes the owned asset, any verified
// auto-generated twin assets, its unreferenced resources, and tombstones
// corresponding generation_output records so deleted media never reappears.
func (r *Repository) DeleteAssetsAndResources(userID string, assetID string, twinAssetIDs []string, resourceIDs []string, deletionJobs []model.ResourceDeletionJob, expectedStatus ...string) error {
	expected := ""
	if len(expectedStatus) > 0 {
		expected = strings.TrimSpace(expectedStatus[0])
	}
	return withImmediateTransaction(r.db, func(tx *gorm.DB) error {
		var asset model.Asset
		if err := tx.Where("id = ? AND user_id = ?", assetID, userID).First(&asset).Error; err != nil {
			return err
		}
		if expected != "" && string(asset.Status) != expected {
			return ErrAssetExpectedStatusMismatch
		}
		if err := guardAssetBusinessLinks(tx, userID, assetID); err != nil {
			return err
		}
		allAssetIDs := make([]string, 0, 1+len(twinAssetIDs))
		allAssetIDs = append(allAssetIDs, assetID)
		deletedAssets := make([]model.Asset, 0, 1+len(twinAssetIDs))
		deletedAssets = append(deletedAssets, asset)
		verifiedTwinIDs := make([]string, 0, len(twinAssetIDs))
		seen := map[string]struct{}{assetID: {}}
		for _, twinID := range twinAssetIDs {
			twinID = strings.TrimSpace(twinID)
			if twinID == "" {
				continue
			}
			if _, dup := seen[twinID]; dup {
				continue
			}
			var twin model.Asset
			if err := tx.Where("id = ? AND user_id = ?", twinID, userID).First(&twin).Error; err != nil {
				continue
			}
			if !isDeletableAutoGeneratedTwin(asset, twin, expected) {
				continue
			}
			if err := guardAssetBusinessLinks(tx, userID, twinID); err != nil {
				continue
			}
			seen[twinID] = struct{}{}
			verifiedTwinIDs = append(verifiedTwinIDs, twinID)
			allAssetIDs = append(allAssetIDs, twinID)
			deletedAssets = append(deletedAssets, twin)
		}
		if err := guardAssetDeletionReferencesExcluding(tx, userID, allAssetIDs, deletedAssets, resourceIDs); err != nil {
			return err
		}
		if tx.Migrator().HasTable(&model.CanvasSnapshotResource{}) {
			if err := New(tx).RequireNoCanvasHistoryReferences(resourceIDs); err != nil {
				return err
			}
		}
		versionIDs := tx.Model(&model.AssetVersion{}).Select("id").Where("asset_id IN ?", allAssetIDs)
		if err := tx.Where("asset_version_id IN (?)", versionIDs).Delete(&model.ShotAssetReference{}).Error; err != nil {
			return err
		}
		if err := tx.Where("asset_version_id IN (?)", versionIDs).Delete(&model.CharacterVoiceBinding{}).Error; err != nil {
			return err
		}
		if err := tx.Where("asset_version_id IN (?)", versionIDs).Delete(&model.AssetRepresentation{}).Error; err != nil {
			return err
		}
		if err := tx.Where("asset_id IN ?", allAssetIDs).Delete(&model.ProjectAssetLink{}).Error; err != nil {
			return err
		}
		if err := tx.Where("resolved_asset_id IN ?", allAssetIDs).Delete(&model.ProjectAssetCandidate{}).Error; err != nil {
			return err
		}
		if err := tx.Where("asset_id IN ?", allAssetIDs).Delete(&model.AssetVersion{}).Error; err != nil {
			return err
		}
		if expected != "" {
			result := tx.Where("id = ? AND user_id = ? AND status = ?", assetID, userID, expected).Delete(&model.Asset{})
			if result.Error != nil {
				return result.Error
			}
			if result.RowsAffected == 0 {
				return ErrAssetExpectedStatusMismatch
			}
		} else if err := tx.Delete(&model.Asset{}, "id = ? AND user_id = ?", assetID, userID).Error; err != nil {
			return err
		}
		if len(verifiedTwinIDs) > 0 {
			twinDelete := tx.Where("id IN ? AND user_id = ?", verifiedTwinIDs, userID)
			if expected != "" {
				twinDelete = twinDelete.Where("status = ?", expected)
			}
			if err := twinDelete.Delete(&model.Asset{}).Error; err != nil {
				return err
			}
		}
		if err := tombstoneDeletedAssetGenerationOutputs(tx, userID, deletedAssets); err != nil {
			return err
		}
		if len(deletionJobs) > 0 {
			if err := tx.Create(&deletionJobs).Error; err != nil {
				return err
			}
		}
		if len(resourceIDs) == 0 {
			return nil
		}
		if err := tx.Where("resource_id IN ?", resourceIDs).Delete(&model.ArkPrivateAssetBinding{}).Error; err != nil {
			return err
		}
		if tx.Migrator().HasTable(&model.CloudSyncBlobCache{}) {
			if err := tx.Where("resource_id IN ?", resourceIDs).Delete(&model.CloudSyncBlobCache{}).Error; err != nil {
				return err
			}
		}
		var resources []model.Resource
		if err := tx.Where("user_id = ? AND id IN ?", userID, resourceIDs).Find(&resources).Error; err != nil {
			return err
		}
		if err := settleDeletedResources(tx, resources); err != nil {
			return err
		}
		return tx.Where("user_id = ? AND id IN ?", userID, resourceIDs).Delete(&model.Resource{}).Error
	})
}

func withImmediateTransaction(db *gorm.DB, fn func(*gorm.DB) error) error {
	if db == nil {
		return gorm.ErrInvalidDB
	}
	// Creation approval already owns a transaction. Taking another pooled
	// connection here would deadlock the single-connection desktop database
	// and detach task admission from its approval/receipt rollback.
	if _, insideTransaction := db.Statement.ConnPool.(gorm.TxCommitter); insideTransaction {
		return db.Transaction(fn)
	}
	return db.Connection(func(conn *gorm.DB) error {
		tx := conn.Session(&gorm.Session{SkipDefaultTransaction: true, NewDB: true})
		if err := tx.Exec("BEGIN IMMEDIATE").Error; err != nil {
			return err
		}
		committed := false
		defer func() {
			if !committed {
				_ = tx.Exec("ROLLBACK").Error
			}
		}()
		if err := fn(tx); err != nil {
			return err
		}
		if err := tx.Exec("COMMIT").Error; err != nil {
			return err
		}
		committed = true
		return nil
	})
}

// RequireReadyOwnedResourcesTx is the admission-side counterpart of
// DeleteAssetAndResources. CreateTaskWithActiveLimit and RetryTask call it
// after resolving input resource IDs and before Create/Updates, in the same
// transaction as the task write.
//
// The no-op UPDATE takes SQLite's writer lock so WAL cannot commit a delete
// between the readiness check and the task insert. A plain SELECT is not
// enough: WAL readers do not block BEGIN IMMEDIATE. This package does not
// change the task worker.
func RequireReadyOwnedResourcesTx(tx *gorm.DB, userID string, resourceIDs []string) error {
	if tx == nil {
		return gorm.ErrInvalidDB
	}
	unique, err := uniqueResourceIDs(resourceIDs)
	if err != nil {
		return err
	}
	if len(unique) == 0 {
		return nil
	}
	result := tx.Model(&model.Resource{}).
		Where("user_id = ? AND id IN ? AND status = ?", userID, unique, model.ResourceStatusReady).
		UpdateColumn("id", gorm.Expr("id"))
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected != int64(len(unique)) {
		return ErrResourceNotReadyForAdmission
	}
	return nil
}

func uniqueResourceIDs(resourceIDs []string) ([]string, error) {
	seen := make(map[string]struct{}, len(resourceIDs))
	unique := make([]string, 0, len(resourceIDs))
	for _, id := range resourceIDs {
		id = strings.TrimSpace(id)
		if id == "" {
			return nil, ErrResourceNotReadyForAdmission
		}
		if _, exists := seen[id]; exists {
			continue
		}
		seen[id] = struct{}{}
		unique = append(unique, id)
	}
	return unique, nil
}

func (r *Repository) RequireReadyOwnedResources(userID string, resourceIDs []string) error {
	if r == nil || r.db == nil {
		return gorm.ErrInvalidDB
	}
	return RequireReadyOwnedResourcesTx(r.db, userID, resourceIDs)
}
