package operations

import (
	"encoding/json"
	"fmt"
	"strings"

	"infinite-canvas/backend/internal/model"
)

// EntityVersionSnapshot records the exact Subject Card version used when a shot node was generated.
type EntityVersionSnapshot struct {
	AssetID      string `json:"assetId"`
	Title        string `json:"title,omitempty"`
	Version      int    `json:"version"`
	VersionLabel string `json:"versionLabel,omitempty"`
}

// StaleEntityShot reports a generated shot node whose bound Subject Card has moved to a newer version.
type StaleEntityShot struct {
	NodeID         string `json:"nodeId"`
	NodeTitle      string `json:"nodeTitle,omitempty"`
	AssetID        string `json:"assetId"`
	EntityTitle    string `json:"entityTitle,omitempty"`
	UsedVersion    int    `json:"usedVersion"`
	CurrentVersion int    `json:"currentVersion"`
}

func normalizeEntityVersion(v int) int {
	if v <= 0 {
		return 1
	}
	return v
}

func entityVersionLabel(v int) string {
	return fmt.Sprintf("v%d", normalizeEntityVersion(v))
}

func parseVersionFromLabel(raw string) int {
	trimmed := strings.TrimSpace(strings.TrimPrefix(strings.ToLower(strings.TrimSpace(raw)), "v"))
	if trimmed == "" {
		return 0
	}
	var out int
	for _, ch := range trimmed {
		if ch < '0' || ch > '9' {
			return 0
		}
		out = out*10 + int(ch-'0')
		if out > 1000000 {
			return 0
		}
	}
	return out
}

func canonicalizeEntityDefinition(raw map[string]any) map[string]any {
	out := map[string]any{}
	for k, v := range raw {
		switch tv := v.(type) {
		case nil:
			continue
		case string:
			trimmed := strings.TrimSpace(tv)
			if trimmed == "" {
				continue
			}
			out[k] = trimmed
		case []string:
			clean := make([]string, 0, len(tv))
			for _, item := range tv {
				if s := strings.TrimSpace(item); s != "" {
					clean = append(clean, s)
				}
			}
			if len(clean) == 0 {
				continue
			}
			out[k] = clean
		case []any:
			clean := make([]any, 0, len(tv))
			for _, item := range tv {
				if s, ok := item.(string); ok {
					if trimmed := strings.TrimSpace(s); trimmed != "" {
						clean = append(clean, trimmed)
					}
				} else if item != nil {
					clean = append(clean, item)
				}
			}
			if len(clean) == 0 {
				continue
			}
			out[k] = clean
		default:
			out[k] = tv
		}
	}
	return out
}

func canonicalizeEntityVoice(v *entityVoiceBinding) *entityVoiceBinding {
	if v == nil {
		return nil
	}
	clean := entityVoiceBinding{
		ProfileID:        strings.TrimSpace(v.ProfileID),
		VoiceKey:         strings.TrimSpace(v.VoiceKey),
		VoiceName:        strings.TrimSpace(v.VoiceName),
		Provider:         strings.TrimSpace(v.Provider),
		Language:         strings.TrimSpace(v.Language),
		VoiceAge:         strings.TrimSpace(v.VoiceAge),
		Timbre:           strings.TrimSpace(v.Timbre),
		SampleResourceID: strings.TrimSpace(v.SampleResourceID),
		SampleStorageKey: strings.TrimSpace(v.SampleStorageKey),
		SampleURL:        strings.TrimSpace(v.SampleURL),
		SampleMimeType:   strings.TrimSpace(v.SampleMimeType),
		SampleDurationMs: v.SampleDurationMs,
		Instructions:     strings.TrimSpace(v.Instructions),
	}
	if clean == (entityVoiceBinding{}) {
		return nil
	}
	return &clean
}

func entityDocContentSignature(doc entityAssetDocument) string {
	type canonicalRep struct {
		Role       string `json:"role"`
		Label      string `json:"label"`
		Notes      string `json:"notes"`
		ResourceID string `json:"resourceId"`
		StorageKey string `json:"storageKey"`
		URL        string `json:"url"`
	}
	reps := make([]canonicalRep, 0, len(doc.Data.Representations))
	for _, r := range doc.Data.Representations {
		role := strings.TrimSpace(r.Role)
		if role == "" {
			role = "primary"
		}
		resID := strings.TrimSpace(r.ResourceID)
		storageKey := strings.TrimSpace(r.StorageKey)
		if resID == "" && strings.HasPrefix(storageKey, "resource:") {
			resID = strings.TrimSpace(strings.TrimPrefix(storageKey, "resource:"))
		}
		reps = append(reps, canonicalRep{
			Role:       role,
			Label:      strings.TrimSpace(r.Label),
			Notes:      strings.TrimSpace(r.Notes),
			ResourceID: resID,
			StorageKey: storageKey,
			URL:        strings.TrimSpace(r.URL),
		})
	}
	payload := struct {
		Category        string              `json:"category"`
		Title           string              `json:"title"`
		Definition      map[string]any      `json:"definition"`
		Representations []canonicalRep      `json:"representations"`
		Voice           *entityVoiceBinding `json:"voice"`
	}{
		Category:        normalizeEntityCategory(doc.Category),
		Title:           strings.TrimSpace(doc.Title),
		Definition:      canonicalizeEntityDefinition(doc.Data.Definition),
		Representations: reps,
		Voice:           canonicalizeEntityVoice(doc.Data.Voice),
	}
	raw, _ := json.Marshal(payload)
	return string(raw)
}

func parseBoundEntityVersions(meta map[string]any) []EntityVersionSnapshot {
	if meta == nil {
		return nil
	}
	raw, ok := meta["boundEntityVersions"]
	if !ok || raw == nil {
		return nil
	}
	encoded, err := json.Marshal(raw)
	if err != nil {
		return nil
	}
	var snaps []EntityVersionSnapshot
	if err := json.Unmarshal(encoded, &snaps); err != nil {
		return nil
	}
	out := make([]EntityVersionSnapshot, 0, len(snaps))
	for _, s := range snaps {
		aid := strings.TrimSpace(s.AssetID)
		if aid == "" {
			continue
		}
		ver := s.Version
		if ver <= 0 {
			ver = parseVersionFromLabel(s.VersionLabel)
		}
		if ver <= 0 {
			continue
		}
		out = append(out, EntityVersionSnapshot{
			AssetID:      aid,
			Title:        strings.TrimSpace(s.Title),
			Version:      ver,
			VersionLabel: entityVersionLabel(ver),
		})
	}
	return out
}

func currentEntityVersionsFromCanvas(doc map[string]any, domain Domain, userID string) map[string]struct {
	Title   string
	Version int
} {
	out := map[string]struct {
		Title   string
		Version int
	}{}
	for _, rawNode := range canvasNodes(doc) {
		node, ok := rawNode.(map[string]any)
		if !ok {
			continue
		}
		meta, _ := node["metadata"].(map[string]any)
		if dependencyString(meta, "workflowKind") != "character" {
			continue
		}
		aid := strings.TrimSpace(dependencyString(meta, "characterAssetId"))
		if aid == "" {
			continue
		}
		ver := 0
		if v, ok := digestInt64(meta, "entityVersion"); ok && v > 0 {
			ver = int(v)
		}
		if ver <= 0 {
			ver = parseVersionFromLabel(dependencyString(meta, "characterVersionId"))
		}
		title := strings.TrimSpace(dependencyString(meta, "characterName"))
		if title == "" {
			title = strings.TrimSpace(dependencyString(node, "title"))
		}
		if ver > 0 {
			if prev, exists := out[aid]; !exists || ver > prev.Version {
				out[aid] = struct {
					Title   string
					Version int
				}{Title: title, Version: ver}
			}
		}
	}
	if domain != nil && strings.TrimSpace(userID) != "" {
		// Refresh live versions from the authoritative asset table when referenced by any shot or card.
		seen := map[string]bool{}
		for aid := range out {
			seen[aid] = true
		}
		for _, rawNode := range canvasNodes(doc) {
			node, ok := rawNode.(map[string]any)
			if !ok {
				continue
			}
			meta, _ := node["metadata"].(map[string]any)
			for _, snap := range parseBoundEntityVersions(meta) {
				seen[snap.AssetID] = true
			}
		}
		for aid := range seen {
			asset, err := domain.OwnedAsset(userID, aid)
			if err != nil || asset == nil || asset.Kind != "entity" {
				continue
			}
			parsed, parseErr := parseEntityAssetDocument(asset)
			if parseErr != nil {
				continue
			}
			out[aid] = struct {
				Title   string
				Version int
			}{
				Title:   strings.TrimSpace(parsed.Title),
				Version: normalizeEntityVersion(parsed.Data.Version),
			}
		}
	}
	return out
}

func detectCanvasStaleEntityShots(doc map[string]any, domain Domain, userID string) []StaleEntityShot {
	currentVersions := currentEntityVersionsFromCanvas(doc, domain, userID)
	if len(currentVersions) == 0 {
		return nil
	}
	var stale []StaleEntityShot
	for _, rawNode := range canvasNodes(doc) {
		node, ok := rawNode.(map[string]any)
		if !ok {
			continue
		}
		nodeType := dependencyString(node, "type")
		if nodeType != "image" && nodeType != "video" && nodeType != "audio" {
			continue
		}
		meta, _ := node["metadata"].(map[string]any)
		if dependencyString(meta, "storageKey") == "" && dependencyString(meta, "content") == "" {
			continue
		}
		snaps := parseBoundEntityVersions(meta)
		if len(snaps) == 0 {
			continue
		}
		nodeID := dependencyString(node, "id")
		nodeTitle := dependencyString(node, "title")
		for _, snap := range snaps {
			live, exists := currentVersions[snap.AssetID]
			if !exists || live.Version <= snap.Version {
				continue
			}
			title := live.Title
			if title == "" {
				title = snap.Title
			}
			stale = append(stale, StaleEntityShot{
				NodeID:         nodeID,
				NodeTitle:      nodeTitle,
				AssetID:        snap.AssetID,
				EntityTitle:    title,
				UsedVersion:    snap.Version,
				CurrentVersion: live.Version,
			})
		}
	}
	return stale
}

func collectUpstreamEntityVersionSnapshots(
	nodes map[string]map[string]any,
	incoming []string,
	domain Domain,
	userID string,
) []EntityVersionSnapshot {
	if len(incoming) == 0 {
		return nil
	}
	seen := map[string]bool{}
	out := make([]EntityVersionSnapshot, 0, len(incoming))
	for _, fromID := range incoming {
		fromNode := nodes[fromID]
		if fromNode == nil {
			continue
		}
		meta := dependencyMetadata(fromNode)
		if dependencyString(meta, "workflowKind") != "character" {
			continue
		}
		aid := strings.TrimSpace(dependencyString(meta, "characterAssetId"))
		if aid == "" || seen[aid] {
			continue
		}
		seen[aid] = true
		ver := 0
		title := strings.TrimSpace(dependencyString(meta, "characterName"))
		if title == "" {
			title = strings.TrimSpace(dependencyString(fromNode, "title"))
		}
		if domain != nil && strings.TrimSpace(userID) != "" {
			if asset, err := domain.OwnedAsset(userID, aid); err == nil && asset != nil && asset.Kind == "entity" {
				if parsed, parseErr := parseEntityAssetDocument(asset); parseErr == nil {
					ver = normalizeEntityVersion(parsed.Data.Version)
					if strings.TrimSpace(parsed.Title) != "" {
						title = strings.TrimSpace(parsed.Title)
					}
				}
			}
		}
		if ver <= 0 {
			if v, ok := digestInt64(meta, "entityVersion"); ok && v > 0 {
				ver = int(v)
			}
		}
		if ver <= 0 {
			ver = normalizeEntityVersion(parseVersionFromLabel(dependencyString(meta, "characterVersionId")))
		}
		out = append(out, EntityVersionSnapshot{
			AssetID:      aid,
			Title:        title,
			Version:      ver,
			VersionLabel: entityVersionLabel(ver),
		})
	}
	return out
}

func isBoundEntityCardNode(node map[string]any) (string, bool) {
	if node == nil {
		return "", false
	}
	meta, _ := node["metadata"].(map[string]any)
	if dependencyString(meta, "workflowKind") != "character" {
		return "", false
	}
	assetID := strings.TrimSpace(dependencyString(meta, "characterAssetId"))
	return assetID, assetID != ""
}

// ApplySubmittedTargetMetadata copies version provenance snapshots from a submitted
// GenerationTarget onto the target canvas node metadata, or clears stale provenance
// when the regenerated target no longer binds any Subject Card.
func ApplySubmittedTargetMetadata(meta map[string]any, target GenerationTarget) {
	if meta == nil {
		return
	}
	if len(target.BoundEntityVersions) > 0 {
		meta["boundEntityVersions"] = target.BoundEntityVersions
	} else {
		delete(meta, "boundEntityVersions")
	}
}

// rejectBoundEntityCardDirectEdit enforces single-writer protection across canvas.document.patch
// and canvas.document.commit for non-manual callers so bound Subject Card nodes cannot be
// silently mutated outside asset.entity.upsert.
func rejectBoundEntityCardDirectEdit(existingDoc map[string]any, incomingNodes []map[string]any) error {
	if existingDoc == nil || len(incomingNodes) == 0 {
		return nil
	}
	existingByID := map[string]map[string]any{}
	for _, raw := range canvasNodes(existingDoc) {
		if node, ok := raw.(map[string]any); ok {
			if id := strings.TrimSpace(dependencyString(node, "id")); id != "" {
				existingByID[id] = node
			}
		}
	}
	for _, nextNode := range incomingNodes {
		id := strings.TrimSpace(dependencyString(nextNode, "id"))
		if id == "" {
			continue
		}
		prevNode := existingByID[id]
		assetID, isEntity := isBoundEntityCardNode(prevNode)
		if !isEntity {
			continue
		}
		prevMeta := dependencyMetadata(prevNode)
		nextMeta := dependencyMetadata(nextNode)
		if strings.TrimSpace(dependencyString(nextNode, "title")) != strings.TrimSpace(dependencyString(prevNode, "title")) ||
			strings.TrimSpace(dependencyString(nextMeta, "content")) != strings.TrimSpace(dependencyString(prevMeta, "content")) ||
			strings.TrimSpace(dependencyString(nextMeta, "prompt")) != strings.TrimSpace(dependencyString(prevMeta, "prompt")) ||
			strings.TrimSpace(dependencyString(nextMeta, "characterPrompt")) != strings.TrimSpace(dependencyString(prevMeta, "characterPrompt")) ||
			strings.TrimSpace(dependencyString(nextMeta, "characterAssetId")) != assetID {
			return PreconditionFailed(
				"entity_card_single_writer",
				"主体卡节点只能通过 asset.entity.upsert 统一修改并升级版本，不能直接改写画布副本",
				map[string]any{"assetId": assetID, "nodeId": id},
			)
		}
	}
	return nil
}

// buildMergedEntityPayloadMap merges updated entity fields onto existingRaw so
// top-level folderId/status, voice.profileId, and unknown extension fields are kept intact.
func buildMergedEntityPayloadMap(
	existingRaw map[string]any,
	existingModel *model.Asset,
	existingVoiceRaw map[string]any,
	doc entityAssetDocument,
	voiceUpdated bool,
) map[string]any {
	merged := map[string]any{}
	for k, v := range existingRaw {
		merged[k] = v
	}
	if existingModel != nil {
		if _, hasFolder := merged["folderId"]; !hasFolder && strings.TrimSpace(existingModel.FolderID) != "" {
			merged["folderId"] = strings.TrimSpace(existingModel.FolderID)
		}
		if _, hasStatus := merged["status"]; !hasStatus && strings.TrimSpace(string(existingModel.Status)) != "" {
			merged["status"] = strings.TrimSpace(string(existingModel.Status))
		}
	}
	merged["id"] = doc.ID
	merged["kind"] = doc.Kind
	merged["category"] = doc.Category
	merged["title"] = doc.Title
	merged["coverUrl"] = doc.CoverURL
	merged["tags"] = doc.Tags
	if doc.Source != "" {
		merged["source"] = doc.Source
	}
	if doc.Note != "" {
		merged["note"] = doc.Note
	} else {
		delete(merged, "note")
	}
	if len(doc.Metadata) > 0 {
		merged["metadata"] = doc.Metadata
	} else {
		delete(merged, "metadata")
	}
	merged["createdAt"] = doc.CreatedAt
	merged["updatedAt"] = doc.UpdatedAt

	dataMap := map[string]any{}
	if existingRaw != nil {
		if existingData, ok := existingRaw["data"].(map[string]any); ok {
			for k, v := range existingData {
				dataMap[k] = v
			}
		}
	}
	dataMap["version"] = normalizeEntityVersion(doc.Data.Version)
	if doc.Data.Locked {
		dataMap["locked"] = true
		if doc.Data.LockedAt != "" {
			dataMap["lockedAt"] = doc.Data.LockedAt
		}
	} else {
		delete(dataMap, "locked")
		delete(dataMap, "lockedAt")
	}
	if doc.Data.ProjectExclusive {
		dataMap["projectExclusive"] = true
	} else {
		delete(dataMap, "projectExclusive")
	}
	if doc.Data.LastChangeNote != "" {
		dataMap["lastChangeNote"] = doc.Data.LastChangeNote
	} else {
		delete(dataMap, "lastChangeNote")
	}
	dataMap["definition"] = doc.Data.Definition
	if len(doc.Data.Representations) > 0 {
		dataMap["representations"] = doc.Data.Representations
	} else {
		delete(dataMap, "representations")
	}
	if doc.Data.Voice != nil {
		voiceMap := map[string]any{}
		for k, v := range existingVoiceRaw {
			voiceMap[k] = v
		}
		if encodedVoice, err := json.Marshal(doc.Data.Voice); err == nil {
			var patch map[string]any
			if json.Unmarshal(encodedVoice, &patch) == nil {
				if voiceUpdated {
					for _, field := range []string{"profileId", "voiceKey", "voiceName", "provider", "language", "voiceAge", "timbre", "sampleResourceId", "sampleStorageKey", "sampleUrl", "sampleMimeType", "sampleDurationMs", "instructions"} {
						delete(voiceMap, field)
					}
				}
				for k, v := range patch {
					voiceMap[k] = v
				}
			}
		}
		dataMap["voice"] = voiceMap
	} else if voiceUpdated || doc.Category != "character" {
		delete(dataMap, "voice")
	}
	merged["data"] = dataMap
	return merged
}
