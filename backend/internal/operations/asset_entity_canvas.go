package operations

import (
	"encoding/json"
	"fmt"
	"strings"

	"infinite-canvas/backend/internal/kernel"
)

func trimmedDefString(def map[string]any, key string) string {
	if def == nil {
		return ""
	}
	s, _ := def[key].(string)
	return strings.TrimSpace(s)
}

func entityAliases(def map[string]any) []string {
	if def == nil {
		return nil
	}
	raw, ok := def["aliases"].([]any)
	if !ok {
		return nil
	}
	out := make([]string, 0, len(raw))
	for _, item := range raw {
		if s, ok := item.(string); ok && strings.TrimSpace(s) != "" {
			out = append(out, strings.TrimSpace(s))
		}
	}
	return out
}

func compileEntityReferencePrompt(doc entityAssetDocument) string {
	category := normalizeEntityCategory(doc.Category)
	def := doc.Data.Definition
	title := strings.TrimSpace(doc.Title)
	if title == "" {
		title = "未命名主体"
	}
	labeled := func(label, val string) string {
		if val == "" {
			return ""
		}
		return label + "：" + val
	}
	appendNonEmpty := func(list []string, val string) []string {
		if val != "" {
			return append(list, val)
		}
		return list
	}
	parts := []string{}
	switch category {
	case "environment":
		parts = append(parts, "【场景卡："+title+"】")
		parts = appendNonEmpty(parts, labeled("空间环境", trimmedDefString(def, "description")))
		parts = appendNonEmpty(parts, labeled("光影与时段", trimmedDefString(def, "lighting")))
		parts = appendNonEmpty(parts, labeled("氛围与色彩", trimmedDefString(def, "atmosphere")))
		parts = appendNonEmpty(parts, labeled("建筑与陈设", trimmedDefString(def, "architecture")))
		parts = appendNonEmpty(parts, labeled("一致性要求", trimmedDefString(def, "consistencyPrompt")))
	case "prop":
		parts = append(parts, "【道具卡："+title+"】")
		parts = appendNonEmpty(parts, labeled("外观与特征", trimmedDefString(def, "description")))
		parts = appendNonEmpty(parts, labeled("材质质感", trimmedDefString(def, "material")))
		parts = appendNonEmpty(parts, labeled("尺寸比例", trimmedDefString(def, "sizeScale")))
		parts = appendNonEmpty(parts, labeled("使用与状态", trimmedDefString(def, "usage")))
		parts = appendNonEmpty(parts, labeled("一致性要求", trimmedDefString(def, "consistencyPrompt")))
	default:
		parts = append(parts, "【角色卡："+title+"】")
		for _, field := range []string{"role", "appearance", "physique", "clothing", "personality", "props", "consistencyPrompt"} {
			parts = appendNonEmpty(parts, trimmedDefString(def, field))
		}
	}
	return strings.Join(parts, "\n")
}

func applyEntityCardNodeMetadata(node map[string]any, doc entityAssetDocument) {
	category := normalizeEntityCategory(doc.Category)
	cover := preferredEntityCover(doc.Data.Representations)
	hasVoice := entityVoiceHasBinding(category, doc.Data.Voice)
	compiledPrompt := compileEntityReferencePrompt(doc)

	node["title"] = doc.Title
	meta, _ := node["metadata"].(map[string]any)
	if meta == nil {
		meta = map[string]any{}
		node["metadata"] = meta
	}
	version := normalizeEntityVersion(doc.Data.Version)
	meta["workflowKind"] = "character"
	meta["entityCategory"] = category
	meta["entityRepresentationCount"] = len(doc.Data.Representations)
	meta["entityVersion"] = version
	if doc.Data.Locked {
		meta["entityLocked"] = true
	} else {
		delete(meta, "entityLocked")
	}
	if doc.Data.ProjectExclusive {
		meta["entityProjectExclusive"] = true
	} else {
		delete(meta, "entityProjectExclusive")
	}
	meta["characterAssetId"] = doc.ID
	meta["characterVersionId"] = entityVersionLabel(version)
	meta["characterName"] = doc.Title
	meta["characterPrompt"] = compiledPrompt
	meta["content"] = compiledPrompt
	meta["characterDefinition"] = doc.Data.Definition
	if aliases := entityAliases(doc.Data.Definition); len(aliases) > 0 {
		meta["characterAliases"] = aliases
	} else {
		delete(meta, "characterAliases")
	}
	if cover != nil {
		coverURL := strings.TrimSpace(cover.URL)
		if coverURL == "" && strings.TrimSpace(cover.ResourceID) != "" {
			coverURL = "/api/resources/" + strings.TrimSpace(cover.ResourceID) + "/file"
		}
		if coverURL != "" {
			meta["characterCoverUrl"] = coverURL
		} else {
			delete(meta, "characterCoverUrl")
		}
		storageKey := strings.TrimSpace(cover.StorageKey)
		if storageKey == "" && strings.TrimSpace(cover.ResourceID) != "" {
			storageKey = "resource:" + strings.TrimSpace(cover.ResourceID)
		}
		if storageKey != "" {
			meta["storageKey"] = storageKey
		} else {
			delete(meta, "storageKey")
		}
		meta["characterVisualStatus"] = "ready"
	} else if strings.TrimSpace(doc.CoverURL) != "" {
		meta["characterCoverUrl"] = strings.TrimSpace(doc.CoverURL)
		delete(meta, "storageKey")
		meta["characterVisualStatus"] = "ready"
	} else {
		delete(meta, "characterCoverUrl")
		delete(meta, "storageKey")
		meta["characterVisualStatus"] = "missing"
	}
	if hasVoice && doc.Data.Voice != nil {
		v := doc.Data.Voice
		meta["characterVoiceStatus"] = "ready"
		voiceName := strings.TrimSpace(v.VoiceName)
		if voiceName == "" {
			voiceName = strings.TrimSpace(v.VoiceKey)
		}
		if voiceName == "" {
			voiceName = "自定义音频样本"
		}
		meta["characterVoiceName"] = voiceName
		provider := strings.TrimSpace(v.Provider)
		if provider == "" {
			if strings.TrimSpace(v.SampleResourceID) != "" || strings.TrimSpace(v.SampleStorageKey) != "" {
				provider = "custom_sample"
			} else {
				provider = "openai_compatible"
			}
		}
		profile := map[string]any{"name": voiceName, "provider": provider}
		if lang := strings.TrimSpace(v.Language); lang != "" {
			profile["language"] = lang
		}
		if timbre := strings.TrimSpace(v.Timbre); timbre != "" {
			profile["timbre"] = timbre
		}
		meta["characterVoiceProfile"] = profile
		if inst := strings.TrimSpace(v.Instructions); inst != "" {
			meta["characterVoiceInstructions"] = inst
		} else {
			delete(meta, "characterVoiceInstructions")
		}
	} else {
		meta["characterVoiceStatus"] = "missing"
		delete(meta, "characterVoiceName")
		delete(meta, "characterVoiceProfile")
		delete(meta, "characterVoiceInstructions")
	}
	meta["status"] = "success"
}

func placeOrUpdateEntityOnCanvas(
	ctx *Context,
	canvasID string,
	expectedRevision int64,
	explicitNodeID string,
	entityDoc entityAssetDocument,
) (string, map[string]any, int64, bool, error) {
	canvasRaw, err := ctx.Domain.UserCanvasProject(ctx.UserID, canvasID)
	if err != nil {
		return "", nil, 0, false, mapDomainError(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(canvasRaw, &doc); err != nil {
		return "", nil, 0, false, AsError(err)
	}
	if revision := canvasRevision(doc); revision != expectedRevision {
		return "", nil, 0, false, Conflict("revision_conflict", "画布已变化，请重新读取", map[string]any{"currentRevision": revision})
	}
	nodes, _ := doc["nodes"].([]any)

	var targetNode map[string]any
	if explicitNodeID != "" {
		targetNode = findDocNode(doc, explicitNodeID)
		if targetNode == nil {
			return "", nil, 0, false, NotFound("node_not_found", "节点不属于指定画布")
		}
		if targetNode["type"] != "text" {
			return "", nil, 0, false, InvalidArg("node_kind_mismatch", "主体卡只能绑定到文本类型的主体卡节点")
		}
		if meta, _ := targetNode["metadata"].(map[string]any); meta != nil {
			if taskID, _ := meta["taskId"].(string); taskID != "" {
				return "", nil, 0, false, PreconditionFailed("node_has_task", "请使用独立参考节点，不覆盖已有任务节点", nil)
			}
		}
	} else {
		for _, rawNode := range nodes {
			candidate, ok := rawNode.(map[string]any)
			if !ok {
				continue
			}
			meta, _ := candidate["metadata"].(map[string]any)
			if dependencyString(meta, "workflowKind") == "character" && dependencyString(meta, "characterAssetId") == entityDoc.ID {
				targetNode = candidate
				break
			}
		}
	}

	nodeCreated := false
	if targetNode == nil {
		nodeCreated = true
		nodeID := "node-" + kernel.NewID()
		posX, posY := nextEntityCardPosition(nodes)
		targetNode = map[string]any{
			"id":       nodeID,
			"type":     "text",
			"title":    entityDoc.Title,
			"position": map[string]any{"x": posX, "y": posY},
			"width":    280,
			"height":   320,
			"metadata": map[string]any{},
		}
		doc["nodes"] = append(nodes, targetNode)
	}

	applyEntityCardNodeMetadata(targetNode, entityDoc)
	encoded, err := json.Marshal(doc)
	if err != nil {
		return "", nil, 0, false, AsError(err)
	}
	summary, _, err := ctx.Domain.CommitUserCanvasDocument(ctx.UserID, canvasID, expectedRevision, encoded)
	if err != nil {
		return "", nil, 0, false, mapDomainError(err)
	}
	return fmt.Sprint(targetNode["id"]), targetNode, summary.Revision, nodeCreated, nil
}

func nextEntityCardPosition(nodes []any) (float64, float64) {
	if len(nodes) == 0 {
		return 120, 120
	}
	minX := 120.0
	maxY := 0.0
	hasEntity := false
	for _, rawNode := range nodes {
		node, ok := rawNode.(map[string]any)
		if !ok {
			continue
		}
		pos, _ := node["position"].(map[string]any)
		x, _ := digestFloat64(pos, "x")
		y, _ := digestFloat64(pos, "y")
		h, okH := digestFloat64(node, "height")
		if !okH || h <= 0 {
			h = 260
		}
		meta, _ := node["metadata"].(map[string]any)
		if dependencyString(meta, "workflowKind") == "character" {
			if !hasEntity {
				minX = x
				maxY = y + h
				hasEntity = true
			} else if y+h > maxY {
				maxY = y + h
			}
		} else if !hasEntity && x < minX {
			minX = x
		}
	}
	if hasEntity {
		return minX, maxY + 48
	}
	return minX - 340, 120
}
