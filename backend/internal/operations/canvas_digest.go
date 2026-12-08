package operations

import (
	"encoding/json"
	"strings"
)

const digestPromptPreviewRunes = 120

func registerCanvasDigestOp(r *Registry) {
	r.Register(Op{
		AssistantCanvas: true,
		ReadOnly:        true,
		ID:              "canvas.digest",
		Category:        "canvas",
		Summary:         "获取画布轻量摘要（节点清单、状态、连线关系、分镜行数与时间线概况），省去整图 JSON 读取开销",
		Scope:           ScopeCanvas,
		Params: json.RawMessage(`{"type":"object","additionalProperties":false,"properties":{` +
			`"canvasId":{"type":"string","description":"目标画布 ID"}` +
			`},"required":["canvasId"]}`),
		Handler: opCanvasDigest,
	})
}

func opCanvasDigest(ctx *Context, raw json.RawMessage) (any, error) {
	var args struct {
		CanvasID string `json:"canvasId"`
	}
	if err := decodeParams(raw, &args); err != nil {
		return nil, err
	}
	canvasID := strings.TrimSpace(args.CanvasID)
	if canvasID == "" {
		return nil, InvalidArg("invalid_params", "canvasId 必填")
	}
	docRaw, err := ctx.Domain.UserCanvasProject(ctx.UserID, canvasID)
	if err != nil {
		return nil, mapDomainError(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(docRaw, &doc); err != nil {
		return nil, AsError(err)
	}

	incoming := map[string][]string{}
	outgoing := map[string][]string{}
	edges, _ := doc["connections"].([]any)
	for _, rawEdge := range edges {
		edge, ok := rawEdge.(map[string]any)
		if !ok {
			continue
		}
		from, _ := edge["fromNodeId"].(string)
		to, _ := edge["toNodeId"].(string)
		if from == "" || to == "" {
			continue
		}
		outgoing[from] = append(outgoing[from], to)
		incoming[to] = append(incoming[to], from)
	}

	rawNodes := canvasNodes(doc)
	countsByType := map[string]int{}
	nodes := make([]map[string]any, 0, len(rawNodes))
	for _, rawNode := range rawNodes {
		node, ok := rawNode.(map[string]any)
		if !ok {
			continue
		}
		id, _ := node["id"].(string)
		nodeType, _ := node["type"].(string)
		title, _ := node["title"].(string)
		countsByType[nodeType]++

		meta, _ := node["metadata"].(map[string]any)
		entry := map[string]any{
			"id":    id,
			"type":  nodeType,
			"title": title,
		}
		if status := digestString(meta, "status"); status != "" {
			entry["status"] = status
		}
		if model := digestString(meta, "model"); model != "" {
			entry["model"] = model
		}
		if seconds := digestString(meta, "seconds"); seconds != "" {
			entry["seconds"] = seconds
		}
		if size := digestString(meta, "size"); size != "" {
			entry["size"] = size
		}
		if vquality := digestString(meta, "vquality"); vquality != "" {
			entry["vquality"] = vquality
		}
		if genAudio := digestString(meta, "generateAudio"); genAudio != "" {
			entry["generateAudio"] = genAudio
		}
		if startID := digestString(meta, "videoStartFrameNodeId"); startID != "" {
			entry["videoStartFrameNodeId"] = startID
		}
		if endID := digestString(meta, "videoEndFrameNodeId"); endID != "" {
			entry["videoEndFrameNodeId"] = endID
		}
		if midID := digestString(meta, "videoMiddleFrameNodeId"); midID != "" {
			entry["videoMiddleFrameNodeId"] = midID
		}
		if midTime, ok := digestFloat64(meta, "videoMiddleFrameTime"); ok && midTime >= 0 {
			entry["videoMiddleFrameTime"] = midTime
		}
		if h3, ok := meta["videoH3Options"].(map[string]any); ok && len(h3) > 0 {
			if mode := digestString(h3, "prompt_expansion_mode"); mode != "" {
				entry["promptExpansionMode"] = mode
			}
			if level := digestString(h3, "damage_level"); level != "" {
				entry["damageLevel"] = level
			}
			if seed, ok := digestInt64(h3, "seed"); ok {
				entry["seed"] = seed
			}
		}
		if opt := digestString(meta, "seedreamOptimize"); opt != "" {
			entry["seedreamOptimize"] = opt
		}
		if retLast := digestString(meta, "returnLastFrame"); retLast != "" {
			entry["returnLastFrame"] = retLast
		}
		if webSearch := digestString(meta, "videoWebSearch"); webSearch != "" {
			entry["videoWebSearch"] = webSearch
		}
		if scenePreset := digestString(meta, "videoScenePreset"); scenePreset != "" && scenePreset != "none" {
			entry["videoScenePreset"] = scenePreset
		}
		if storageKey := digestString(meta, "storageKey"); storageKey != "" {
			entry["hasMedia"] = true
			if strings.HasPrefix(storageKey, "resource:") {
				entry["resourceId"] = strings.TrimPrefix(storageKey, "resource:")
			}
		} else if content := digestString(meta, "content"); strings.HasPrefix(content, "/api/resources/") || strings.HasPrefix(content, "http://") || strings.HasPrefix(content, "https://") {
			entry["hasMedia"] = true
		}
		if ref, ok := ParseNodeProviderAsset(meta); ok && ref != nil && ref.URI != "" {
			entry["hasMedia"] = true
			pa := map[string]any{"uri": ref.URI}
			if ref.SourceName != "" {
				pa["sourceName"] = ref.SourceName
			}
			if len(ref.Protocols) > 0 {
				pa["protocols"] = ref.Protocols
			}
			if len(ref.Models) > 0 {
				pa["models"] = ref.Models
			}
			entry["providerAsset"] = pa
		}
		if assetID := digestString(meta, "assetId"); assetID != "" {
			entry["assetId"] = assetID
		}
		if digestString(meta, "workflowKind") == "character" {
			if cid := digestString(meta, "characterAssetId"); cid != "" {
				entry["characterAssetId"] = cid
			}
			if cat := digestString(meta, "entityCategory"); cat != "" {
				entry["entityCategory"] = cat
			}
			if ver, ok := digestInt64(meta, "entityVersion"); ok && ver > 0 {
				entry["entityVersion"] = ver
			} else if ver := parseVersionFromLabel(digestString(meta, "characterVersionId")); ver > 0 {
				entry["entityVersion"] = ver
			}
			if locked, ok := meta["entityLocked"].(bool); ok && locked {
				entry["entityLocked"] = true
			}
			if exclusive, ok := meta["entityProjectExclusive"].(bool); ok && exclusive {
				entry["entityProjectExclusive"] = true
			}
		}
		if taskID := digestString(meta, "taskId"); taskID != "" {
			entry["taskId"] = taskID
		}
		if dur, ok := digestInt64(meta, "durationMs"); ok && dur > 0 {
			entry["durationMs"] = dur
		}
		promptText := digestString(meta, "composerContent")
		if promptText == "" {
			promptText = digestString(meta, "prompt")
		}
		if promptText == "" && (nodeType == "text" || nodeType == "markdown") {
			promptText = digestString(meta, "content")
		}
		if preview := truncateDigestText(promptText, digestPromptPreviewRunes); preview != "" {
			entry["textPreview"] = preview
		}
		if script, ok := meta["storyboard"].(map[string]any); ok {
			if rows, ok := script["rows"].([]any); ok {
				entry["storyboardRowCount"] = len(rows)
			}
		} else if script, ok := meta["storyboardScript"].(map[string]any); ok {
			if rows, ok := script["rows"].([]any); ok {
				entry["storyboardRowCount"] = len(rows)
			}
		}
		if len(incoming[id]) > 0 {
			entry["incomingIds"] = incoming[id]
		}
		if len(outgoing[id]) > 0 {
			entry["outgoingIds"] = outgoing[id]
		}
		nodes = append(nodes, entry)
	}

	result := map[string]any{
		"canvasId":     canvasID,
		"title":        digestString(doc, "title"),
		"revision":     canvasRevision(doc),
		"nodeCount":    len(nodes),
		"edgeCount":    len(edges),
		"countsByType": countsByType,
		"nodes":        nodes,
	}
	if timeline, ok := doc["timeline"].(map[string]any); ok && len(timeline) > 0 {
		result["timeline"] = summarizeDigestTimeline(timeline)
	}
	if stale := detectCanvasStaleEntityShots(doc, ctx.Domain, ctx.UserID); len(stale) > 0 {
		result["staleEntityShots"] = stale
	}
	return result, nil
}

func summarizeDigestTimeline(timeline map[string]any) map[string]any {
	out := map[string]any{}
	subtitleCount := 0
	countSubtitleClips := func(clips []any) {
		for _, rawClip := range clips {
			if clip, ok := rawClip.(map[string]any); ok {
				if kind, _ := clip["kind"].(string); strings.EqualFold(strings.TrimSpace(kind), "subtitle") {
					subtitleCount++
				}
			}
		}
	}
	if tracks, ok := timeline["tracks"].([]any); ok {
		clipCount := 0
		for _, rawTrack := range tracks {
			if track, ok := rawTrack.(map[string]any); ok {
				if clips, ok := track["clips"].([]any); ok {
					clipCount += len(clips)
					countSubtitleClips(clips)
				}
			}
		}
		out["trackCount"] = len(tracks)
		out["clipCount"] = clipCount
	}
	if clips, ok := timeline["clips"].([]any); ok && len(clips) > 0 {
		out["clipCount"] = len(clips)
		subtitleCount = 0
		countSubtitleClips(clips)
	}
	if subtitles, ok := timeline["subtitles"].([]any); ok && len(subtitles) > 0 {
		subtitleCount = len(subtitles)
	}
	if captions, ok := timeline["captions"].([]any); ok && len(captions) > 0 {
		subtitleCount = len(captions)
	}
	if subtitleCount > 0 {
		out["subtitleCount"] = subtitleCount
	}
	if dur, ok := digestInt64(timeline, "durationMs"); ok && dur > 0 {
		out["durationMs"] = dur
	}
	return out
}

func digestString(m map[string]any, key string) string {
	if m == nil {
		return ""
	}
	v, _ := m[key].(string)
	return strings.TrimSpace(v)
}

func digestInt64(m map[string]any, key string) (int64, bool) {
	if m == nil {
		return 0, false
	}
	switch v := m[key].(type) {
	case float64:
		return int64(v), true
	case int64:
		return v, true
	case int:
		return int64(v), true
	case json.Number:
		if parsed, err := v.Int64(); err == nil {
			return parsed, true
		}
	}
	return 0, false
}

func digestFloat64(m map[string]any, key string) (float64, bool) {
	if m == nil {
		return 0, false
	}
	switch v := m[key].(type) {
	case float64:
		return v, true
	case int64:
		return float64(v), true
	case int:
		return float64(v), true
	case json.Number:
		if parsed, err := v.Float64(); err == nil {
			return parsed, true
		}
	}
	return 0, false
}

func truncateDigestText(text string, maxRunes int) string {
	trimmed := strings.TrimSpace(strings.ReplaceAll(text, "\n", " "))
	if trimmed == "" || maxRunes <= 0 {
		return ""
	}
	runes := []rune(trimmed)
	if len(runes) <= maxRunes {
		return trimmed
	}
	return string(runes[:maxRunes]) + "…"
}
