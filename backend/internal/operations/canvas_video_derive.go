package operations

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"strings"
	"time"

	localasset "qisitv/backend/internal/asset"
	"qisitv/backend/internal/assets"
	"qisitv/backend/internal/canvas/capability"
	"qisitv/backend/internal/mediatools"
	"qisitv/backend/internal/model"
)

const videoDeriveOpTimeout = 90 * time.Second

// MediaDeriver 暴露本地免费媒体派生能力（视频抽帧、音画分离、合规标识与图片宫格拆图），由组合根注入 asset.Service。
type MediaDeriver interface {
	ExtractVideoFrames(ctx context.Context, userID, resourceID string, req localasset.ExtractVideoFramesRequest, idempotencyKey string) (*localasset.ExtractVideoFramesResult, error)
	SeparateVideoAudio(ctx context.Context, userID, resourceID string, idempotencyKey string) (*localasset.SeparateVideoAudioResult, error)
	AddVideoLabel(ctx context.Context, userID, resourceID string, opts mediatools.VideoLabelOptions, idempotencyKey string) (*localasset.DerivedVideoResult, error)
	SplitImageGrid(ctx context.Context, userID, resourceID string, opts mediatools.ImageGridSplitOptions, idempotencyKey string) (*localasset.SplitImageGridResult, error)
	SplitVideoShots(ctx context.Context, userID, resourceID string, opts mediatools.VideoShotSplitOptions, idempotencyKey string) (*localasset.SplitVideoShotsResult, error)
}

func registerCanvasVideoDeriveOps(r *Registry) {
	r.Register(Op{
		AssistantCanvas: true,
		ReplaySafe:      true,
		ID:              "canvas.video.extract_frames",
		Category:        "media",
		Summary:         "从画布视频节点免费抽帧（首帧、尾帧或指定时间点画面），并自动在画布上创建就绪图片节点（供首尾帧或反向接镜使用）",
		Scope:           ScopeCanvas,
		Params: json.RawMessage(`{"type":"object","additionalProperties":false,"properties":{` +
			`"canvasId":{"type":"string"},` +
			`"nodeId":{"type":"string","description":"源视频节点 ID"},` +
			`"expectedRevision":{"type":"integer","minimum":0},` +
			`"preset":{"type":"string","enum":["first","last","first_last"],"description":"快捷抽帧模式：first 首帧、last 尾帧、first_last 同时提取首帧与尾帧（与 timesMs 二选一）"},` +
			`"timesMs":{"type":"array","items":{"type":"integer","minimum":0},"minItems":1,"maxItems":30,"description":"按毫秒时间点精确抽帧（与 preset 二选一）"},` +
			`"titles":{"type":"array","items":{"type":"string"},"description":"可选自定义图片节点标题列表，按提取顺序对应"}` +
			`},"required":["canvasId","nodeId","expectedRevision"]}`),
		Handler: opCanvasVideoExtractFrames,
	})
	r.Register(Op{
		AssistantCanvas: true,
		ReplaySafe:      true,
		ID:              "canvas.video.separate_audio",
		Category:        "media",
		Summary:         "把画布视频节点免费分离为独立音频节点与静音视频节点并放到画布上",
		Scope:           ScopeCanvas,
		Params: json.RawMessage(`{"type":"object","additionalProperties":false,"properties":{` +
			`"canvasId":{"type":"string"},` +
			`"nodeId":{"type":"string","description":"源视频节点 ID"},` +
			`"expectedRevision":{"type":"integer","minimum":0},` +
			`"audioTitle":{"type":"string","description":"可选音频节点标题"},` +
			`"mutedVideoTitle":{"type":"string","description":"可选静音视频节点标题"}` +
			`},"required":["canvasId","nodeId","expectedRevision"]}`),
		Handler: opCanvasVideoSeparateAudio,
	})
	r.Register(Op{
		AssistantCanvas: true,
		ReplaySafe:      true,
		ID:              "canvas.video.add_label",
		Category:        "media",
		Summary:         "给画布视频节点免费添加本地合规标识角标（如「AI生成」「AI创作」「AI辅助制作」），并自动在画布上创建新的就绪视频节点（不修改原视频）",
		Scope:           ScopeCanvas,
		Params: json.RawMessage(`{"type":"object","additionalProperties":false,"properties":{` +
			`"canvasId":{"type":"string"},` +
			`"nodeId":{"type":"string","description":"源视频节点 ID"},` +
			`"expectedRevision":{"type":"integer","minimum":0},` +
			`"text":{"type":"string","maxLength":40,"description":"合规标识文案，默认「AI生成」（常用：AI生成、AI创作、AI辅助制作）"},` +
			`"position":{"type":"string","enum":["top-left","top-right","bottom-left","bottom-right"],"description":"角标位置，默认 top-right"},` +
			`"style":{"type":"string","enum":["pill","minimal"],"description":"角标样式：pill 半透明胶囊（默认）、minimal 轻描边文字"},` +
			`"opacity":{"type":"number","minimum":0.2,"maximum":1,"description":"透明度（0.2–1.0），默认 0.78"},` +
			`"scale":{"type":"string","enum":["sm","md","lg"],"description":"字号档位：sm（默认）、md、lg"},` +
			`"title":{"type":"string","description":"可选自定义新视频节点标题"}` +
			`},"required":["canvasId","nodeId","expectedRevision"]}`),
		Handler: opCanvasVideoAddLabel,
	})
	registerCanvasVideoShotOps(r)
}

func opCanvasVideoExtractFrames(ctx *Context, raw json.RawMessage) (any, error) {
	var args struct {
		CanvasID         string   `json:"canvasId"`
		NodeID           string   `json:"nodeId"`
		ExpectedRevision *int64   `json:"expectedRevision"`
		Preset           string   `json:"preset"`
		TimesMs          []int64  `json:"timesMs"`
		Titles           []string `json:"titles"`
	}
	if err := decodeParams(raw, &args); err != nil {
		return nil, err
	}
	args.CanvasID = strings.TrimSpace(args.CanvasID)
	args.NodeID = strings.TrimSpace(args.NodeID)
	args.Preset = strings.TrimSpace(args.Preset)
	if args.CanvasID == "" || args.NodeID == "" || args.ExpectedRevision == nil || *args.ExpectedRevision < 0 {
		return nil, InvalidArg("invalid_params", "canvasId、nodeId 和 expectedRevision 必填")
	}
	if (args.Preset == "") == (len(args.TimesMs) == 0) {
		return nil, InvalidArg("invalid_params", "preset 与 timesMs 必须二选一")
	}
	if args.Preset != "" && args.Preset != "first" && args.Preset != "last" && args.Preset != "first_last" {
		return nil, InvalidArg("invalid_params", "preset 仅支持 first、last 或 first_last")
	}
	if ctx.MediaDeriver == nil {
		return nil, Unsupported("media_derive_unavailable", "当前工作区未启用本地视频抽帧能力")
	}

	doc, sourceNode, resourceID, err := resolveOwnedVideoNodeAtRevision(ctx, args.CanvasID, args.NodeID, *args.ExpectedRevision)
	if err != nil {
		return nil, err
	}

	type frameSpec struct {
		label    string
		timeMs   int64
		resource model.Resource
	}
	specs := make([]frameSpec, 0, 2)
	var durationMs int64
	deriveCtx, cancel := context.WithTimeout(ctx.Context, videoDeriveOpTimeout)
	defer cancel()
	if args.Preset == "first_last" {
		for _, p := range []string{"first", "last"} {
			res, extractErr := ctx.MediaDeriver.ExtractVideoFrames(deriveCtx, ctx.UserID, resourceID,
				localasset.ExtractVideoFramesRequest{Preset: p}, ctx.OperationID+":"+p)
			if extractErr != nil {
				return nil, mapDomainError(extractErr)
			}
			if res.DurationMs > 0 {
				durationMs = res.DurationMs
			}
			for _, f := range res.Frames {
				specs = append(specs, frameSpec{label: p, timeMs: f.TimeMs, resource: f.Resource})
			}
		}
	} else {
		res, extractErr := ctx.MediaDeriver.ExtractVideoFrames(deriveCtx, ctx.UserID, resourceID,
			localasset.ExtractVideoFramesRequest{Preset: args.Preset, TimesMs: args.TimesMs}, ctx.OperationID)
		if extractErr != nil {
			return nil, mapDomainError(extractErr)
		}
		durationMs = res.DurationMs
		for i, f := range res.Frames {
			label := args.Preset
			if label == "" {
				label = fmt.Sprintf("frame_%d", i+1)
			}
			specs = append(specs, frameSpec{label: label, timeMs: f.TimeMs, resource: f.Resource})
		}
	}
	if len(specs) == 0 {
		return nil, PreconditionFailed("frame_extraction_empty", "未能从该视频提取到有效画面帧", nil)
	}
	if err := verifyTurnOpenBeforeDeriveCommit(ctx, args.CanvasID); err != nil {
		return nil, err
	}

	baseTitle := strings.TrimSpace(digestString(sourceNode, "title"))
	if baseTitle == "" {
		baseTitle = "视频"
	}
	srcX, srcY, srcW, srcH := nodeGeometry(sourceNode, "video")
	nodes := canvasNodes(doc)
	created := make([]map[string]any, 0, len(specs))
	for i, sp := range specs {
		requestedTitle := ""
		if i < len(args.Titles) {
			requestedTitle = strings.TrimSpace(args.Titles[i])
		}
		if requestedTitle == "" {
			switch sp.label {
			case "first":
				requestedTitle = baseTitle + " · 首帧"
			case "last":
				requestedTitle = baseTitle + " · 尾帧"
			default:
				requestedTitle = fmt.Sprintf("%s · %dms 帧", baseTitle, sp.timeMs)
			}
		}
		doc["nodes"] = nodes
		title := canvasDeliveryTitle(doc, requestedTitle)
		nodeW, nodeH := derivedMediaNodeSize("image", sp.resource)
		posX, posY := derivedFramePosition(srcX, srcY, srcW, srcH, nodeW, nodeH, sp.label, i)
		nodeID := newDerivedNodeID("frame")
		node := buildDerivedMediaNode(nodeID, "image", title, posX, posY, nodeW, nodeH, sp.resource, args.NodeID, map[string]any{
			"derivedKind":     "video_frame",
			"extractedLabel":  sp.label,
			"extractedTimeMs": sp.timeMs,
		})
		nodes = append(nodes, node)
		created = append(created, map[string]any{
			"label":      sp.label,
			"timeMs":     sp.timeMs,
			"nodeId":     nodeID,
			"title":      title,
			"resourceId": sp.resource.ID,
			"mimeType":   sp.resource.MimeType,
			"width":      sp.resource.Width,
			"height":     sp.resource.Height,
		})
	}
	doc["nodes"] = nodes
	encoded, err := json.Marshal(doc)
	if err != nil {
		return nil, AsError(err)
	}
	summary, _, err := ctx.Domain.CommitUserCanvasDocument(ctx.UserID, args.CanvasID, *args.ExpectedRevision, encoded)
	if err != nil {
		return nil, mapDomainError(err)
	}
	return map[string]any{
		"canvasId":     args.CanvasID,
		"sourceNodeId": args.NodeID,
		"durationMs":   durationMs,
		"revision":     summary.Revision,
		"frames":       created,
		"local":        true,
		"charged":      false,
	}, nil
}

func opCanvasVideoSeparateAudio(ctx *Context, raw json.RawMessage) (any, error) {
	var args struct {
		CanvasID         string `json:"canvasId"`
		NodeID           string `json:"nodeId"`
		ExpectedRevision *int64 `json:"expectedRevision"`
		AudioTitle       string `json:"audioTitle"`
		MutedVideoTitle  string `json:"mutedVideoTitle"`
	}
	if err := decodeParams(raw, &args); err != nil {
		return nil, err
	}
	args.CanvasID = strings.TrimSpace(args.CanvasID)
	args.NodeID = strings.TrimSpace(args.NodeID)
	if args.CanvasID == "" || args.NodeID == "" || args.ExpectedRevision == nil || *args.ExpectedRevision < 0 {
		return nil, InvalidArg("invalid_params", "canvasId、nodeId 和 expectedRevision 必填")
	}
	if ctx.MediaDeriver == nil {
		return nil, Unsupported("media_derive_unavailable", "当前工作区未启用本地音画分离能力")
	}
	doc, sourceNode, resourceID, err := resolveOwnedVideoNodeAtRevision(ctx, args.CanvasID, args.NodeID, *args.ExpectedRevision)
	if err != nil {
		return nil, err
	}
	deriveCtx, cancel := context.WithTimeout(ctx.Context, videoDeriveOpTimeout)
	defer cancel()
	separated, err := ctx.MediaDeriver.SeparateVideoAudio(deriveCtx, ctx.UserID, resourceID, ctx.OperationID)
	if err != nil {
		return nil, mapDomainError(err)
	}
	if err := verifyTurnOpenBeforeDeriveCommit(ctx, args.CanvasID); err != nil {
		return nil, err
	}
	baseTitle := strings.TrimSpace(digestString(sourceNode, "title"))
	if baseTitle == "" {
		baseTitle = "视频"
	}
	reqAudioTitle := strings.TrimSpace(args.AudioTitle)
	if reqAudioTitle == "" {
		reqAudioTitle = baseTitle + " · 提取音频"
	}
	reqMutedTitle := strings.TrimSpace(args.MutedVideoTitle)
	if reqMutedTitle == "" {
		reqMutedTitle = baseTitle + " · 静音视频"
	}
	srcX, srcY, _, srcH := nodeGeometry(sourceNode, "video")
	audioW, audioH := derivedMediaNodeSize("audio", separated.Audio)
	mutedW, mutedH := derivedMediaNodeSize("video", separated.MutedVideo)
	audioNodeID := newDerivedNodeID("audio")
	mutedNodeID := newDerivedNodeID("muted")
	nodes := canvasNodes(doc)
	doc["nodes"] = nodes
	audioTitle := canvasDeliveryTitle(doc, reqAudioTitle)
	nodes = append(nodes, buildDerivedMediaNode(audioNodeID, "audio", audioTitle, srcX, srcY+srcH+80, audioW, audioH, separated.Audio, args.NodeID, map[string]any{"derivedKind": "separated_audio"}))
	doc["nodes"] = nodes
	mutedTitle := canvasDeliveryTitle(doc, reqMutedTitle)
	nodes = append(nodes, buildDerivedMediaNode(mutedNodeID, "video", mutedTitle, srcX+audioW+80, srcY+srcH+80, mutedW, mutedH, separated.MutedVideo, args.NodeID, map[string]any{"derivedKind": "separated_muted_video"}))
	doc["nodes"] = nodes
	encoded, err := json.Marshal(doc)
	if err != nil {
		return nil, AsError(err)
	}
	summary, _, err := ctx.Domain.CommitUserCanvasDocument(ctx.UserID, args.CanvasID, *args.ExpectedRevision, encoded)
	if err != nil {
		return nil, mapDomainError(err)
	}
	return map[string]any{
		"canvasId":             args.CanvasID,
		"sourceNodeId":         args.NodeID,
		"revision":             summary.Revision,
		"durationMs":           separated.DurationMs,
		"audioNodeId":          audioNodeID,
		"audioResourceId":      separated.Audio.ID,
		"mutedVideoNodeId":     mutedNodeID,
		"mutedVideoResourceId": separated.MutedVideo.ID,
		"local":                true,
		"charged":              false,
	}, nil
}

func opCanvasVideoAddLabel(ctx *Context, raw json.RawMessage) (any, error) {
	var args struct {
		CanvasID         string   `json:"canvasId"`
		NodeID           string   `json:"nodeId"`
		ExpectedRevision *int64   `json:"expectedRevision"`
		Text             string   `json:"text"`
		Position         string   `json:"position"`
		Style            string   `json:"style"`
		Opacity          *float64 `json:"opacity"`
		Scale            string   `json:"scale"`
		Title            string   `json:"title"`
	}
	if err := decodeParams(raw, &args); err != nil {
		return nil, err
	}
	args.CanvasID = strings.TrimSpace(args.CanvasID)
	args.NodeID = strings.TrimSpace(args.NodeID)
	if args.CanvasID == "" || args.NodeID == "" || args.ExpectedRevision == nil || *args.ExpectedRevision < 0 {
		return nil, InvalidArg("invalid_params", "canvasId、nodeId 和 expectedRevision 必填")
	}
	var opacity float64
	if args.Opacity != nil {
		if math.IsNaN(*args.Opacity) || math.IsInf(*args.Opacity, 0) || *args.Opacity < 0.2 || *args.Opacity > 1.0 {
			return nil, InvalidArg("invalid_params", "opacity 必须在 0.2 到 1.0 之间")
		}
		opacity = *args.Opacity
	}
	normalized, err := mediatools.NormalizeVideoLabelOptions(mediatools.VideoLabelOptions{
		Text:     args.Text,
		Position: args.Position,
		Style:    args.Style,
		Opacity:  opacity,
		Scale:    args.Scale,
	})
	if err != nil {
		return nil, InvalidArg("invalid_params", err.Error())
	}
	if ctx.MediaDeriver == nil {
		return nil, Unsupported("media_derive_unavailable", "当前工作区未启用本地视频合规标识能力")
	}
	doc, sourceNode, resourceID, err := resolveOwnedVideoNodeAtRevision(ctx, args.CanvasID, args.NodeID, *args.ExpectedRevision)
	if err != nil {
		return nil, err
	}
	deriveCtx, cancel := context.WithTimeout(ctx.Context, videoDeriveOpTimeout)
	defer cancel()
	derived, err := ctx.MediaDeriver.AddVideoLabel(deriveCtx, ctx.UserID, resourceID, normalized, ctx.OperationID)
	if err != nil {
		return nil, mapDomainError(err)
	}
	if err := verifyTurnOpenBeforeDeriveCommit(ctx, args.CanvasID); err != nil {
		return nil, err
	}
	baseTitle := strings.TrimSpace(digestString(sourceNode, "title"))
	if baseTitle == "" {
		baseTitle = "视频"
	}
	requestedTitle := strings.TrimSpace(args.Title)
	if requestedTitle == "" {
		requestedTitle = baseTitle + " · " + normalized.Text
	}
	srcX, srcY, srcW, _ := nodeGeometry(sourceNode, "video")
	nodeW, nodeH := derivedMediaNodeSize("video", derived.Video)
	nodeID := newDerivedNodeID("label")
	nodes := canvasNodes(doc)
	doc["nodes"] = nodes
	title := canvasDeliveryTitle(doc, requestedTitle)
	nodes = append(nodes, buildDerivedMediaNode(nodeID, "video", title, srcX+srcW+80, srcY, nodeW, nodeH, derived.Video, args.NodeID, map[string]any{
		"derivedKind":   "video_label",
		"labelText":     normalized.Text,
		"labelPosition": normalized.Position,
		"labelStyle":    normalized.Style,
		"labelScale":    normalized.Scale,
	}))
	doc["nodes"] = nodes
	encoded, err := json.Marshal(doc)
	if err != nil {
		return nil, AsError(err)
	}
	summary, _, err := ctx.Domain.CommitUserCanvasDocument(ctx.UserID, args.CanvasID, *args.ExpectedRevision, encoded)
	if err != nil {
		return nil, mapDomainError(err)
	}
	durationMs := derived.DurationMs
	if durationMs <= 0 {
		durationMs = derived.Video.DurationMs
	}
	return map[string]any{
		"canvasId":     args.CanvasID,
		"sourceNodeId": args.NodeID,
		"nodeId":       nodeID,
		"title":        title,
		"resourceId":   derived.Video.ID,
		"mimeType":     derived.Video.MimeType,
		"width":        derived.Video.Width,
		"height":       derived.Video.Height,
		"durationMs":   durationMs,
		"revision":     summary.Revision,
		"label": map[string]any{
			"text":     normalized.Text,
			"position": normalized.Position,
			"style":    normalized.Style,
			"scale":    normalized.Scale,
		},
		"local":   true,
		"charged": false,
	}, nil
}

func verifyTurnOpenBeforeDeriveCommit(ctx *Context, canvasID string) error {
	if strings.TrimSpace(ctx.TurnID) == "" || ctx.Tx == nil {
		return nil
	}
	guard, ok := ctx.Binder.(TurnGuard)
	if !ok {
		return nil
	}
	return guard.VerifyOpenAssistantTurnInTx(ctx.Tx, ctx.UserID, ctx.TurnID, canvasID)
}

func resolveOwnedVideoNodeAtRevision(ctx *Context, canvasID, nodeID string, expectedRevision int64) (map[string]any, map[string]any, string, error) {
	return resolveOwnedMediaNodeAtRevision(ctx, canvasID, nodeID, expectedRevision, "video", "源视频节点不在当前画布", "只能对视频节点执行本地视频派生操作")
}

func resolveOwnedMediaNodeAtRevision(ctx *Context, canvasID, nodeID string, expectedRevision int64, expectedType, notFoundMsg, mismatchMsg string) (map[string]any, map[string]any, string, error) {
	docRaw, err := ctx.Domain.UserCanvasProject(ctx.UserID, canvasID)
	if err != nil {
		return nil, nil, "", mapDomainError(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(docRaw, &doc); err != nil {
		return nil, nil, "", AsError(err)
	}
	if rev := canvasRevision(doc); rev != expectedRevision {
		return nil, nil, "", Conflict("revision_conflict", "画布已变化，请重新读取", map[string]any{"currentRevision": rev})
	}
	sourceNode := findDocNode(doc, nodeID)
	if sourceNode == nil {
		return nil, nil, "", NotFound("node_not_found", notFoundMsg)
	}
	if sourceNode["type"] != expectedType {
		return nil, nil, "", InvalidArg("node_kind_mismatch", mismatchMsg)
	}
	resourceID, err := resolvePrimaryMediaResourceID(ctx, canvasID, nodeID, sourceNode)
	if err != nil {
		return nil, nil, "", err
	}
	return doc, sourceNode, resourceID, nil
}

// resolvePrimaryMediaResourceID 优先解析节点主资源（metadata.resourceId / storageKey / content），
// 避免重做历史或缩略图字段导致多资源节点报错；找不到主资源再回退 resolveMediaResource。
func resolvePrimaryMediaResourceID(ctx *Context, canvasID, nodeID string, sourceNode map[string]any) (string, error) {
	if meta, ok := sourceNode["metadata"].(map[string]any); ok {
		primary := map[string]bool{}
		if id := strings.TrimSpace(digestString(meta, "resourceId")); id != "" {
			primary[id] = true
		}
		for _, key := range []string{"storageKey", "content"} {
			if raw := digestString(meta, key); raw != "" {
				if id := assets.ResourceID(raw); id != "" {
					primary[id] = true
				}
			}
		}
		if len(primary) == 1 {
			for id := range primary {
				return resolveMediaResource(ctx, mediaArgs{CanvasID: canvasID, NodeID: nodeID, ResourceID: id})
			}
		}
	}
	return resolveMediaResource(ctx, mediaArgs{CanvasID: canvasID, NodeID: nodeID})
}

func derivedMediaNodeSize(nodeType string, res model.Resource) (float64, float64) {
	desc, ok := capability.BuiltinRegistry().Resolve(nodeType)
	w, h := 720.0, 405.0
	if ok && desc.DefaultWidth > 0 && desc.DefaultHeight > 0 {
		w, h = float64(desc.DefaultWidth), float64(desc.DefaultHeight)
	}
	if (nodeType == "image" || nodeType == "video") && res.Width > 0 && res.Height > 0 {
		ratio := float64(res.Height) / float64(res.Width)
		fitted := math.Round(w * ratio)
		if fitted < 180 {
			fitted = 180
		}
		if fitted > 960 {
			fitted = 960
		}
		h = fitted
	}
	return w, h
}

func buildDerivedMediaNode(id, nodeType, title string, x, y, width, height float64, res model.Resource, sourceNodeID string, extra map[string]any) map[string]any {
	now := time.Now().UTC().Format(time.RFC3339)
	meta := map[string]any{
		"storageKey":        "resource:" + res.ID,
		"content":           "/api/resources/" + res.ID + "/file",
		"nodeRole":          "result",
		"resultOrigin":      "derived",
		"status":            "success",
		"mimeType":          res.MimeType,
		"bytes":             res.Size,
		"derivedFromNodeId": sourceNodeID,
	}
	if res.Width > 0 {
		meta["width"] = res.Width
		meta["naturalWidth"] = res.Width
	}
	if res.Height > 0 {
		meta["height"] = res.Height
		meta["naturalHeight"] = res.Height
	}
	if res.DurationMs > 0 {
		meta["durationMs"] = res.DurationMs
	}
	for k, v := range extra {
		meta[k] = v
	}
	return map[string]any{
		"id":        id,
		"type":      nodeType,
		"title":     title,
		"position":  map[string]any{"x": x, "y": y},
		"width":     width,
		"height":    height,
		"metadata":  meta,
		"createdAt": now,
		"updatedAt": now,
	}
}

func nodeGeometry(node map[string]any, fallbackType string) (x, y, w, h float64) {
	pos, _ := node["position"].(map[string]any)
	x, _ = pos["x"].(float64)
	y, _ = pos["y"].(float64)
	w, _ = node["width"].(float64)
	h, _ = node["height"].(float64)
	if w <= 0 || h <= 0 {
		desc, ok := capability.BuiltinRegistry().Resolve(fallbackType)
		if ok && desc.DefaultWidth > 0 && desc.DefaultHeight > 0 {
			if w <= 0 {
				w = float64(desc.DefaultWidth)
			}
			if h <= 0 {
				h = float64(desc.DefaultHeight)
			}
		} else {
			if w <= 0 {
				w = 720
			}
			if h <= 0 {
				h = 405
			}
		}
	}
	return x, y, w, h
}

func derivedFramePosition(srcX, srcY, srcW, srcH, nodeW, _ float64, label string, idx int) (float64, float64) {
	const gap = 80.0
	switch label {
	case "first":
		return srcX - nodeW - gap, srcY
	case "last":
		return srcX + srcW + gap, srcY
	default:
		return srcX + float64(idx)*(nodeW+gap), srcY + srcH + gap
	}
}

func newDerivedNodeID(prefix string) string {
	var b [6]byte
	_, _ = rand.Read(b[:])
	return "node-" + prefix + "-" + hex.EncodeToString(b[:])
}
