package operations

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"strings"
	"time"
	"unicode/utf8"

	"qisitv/backend/internal/canvas"
	"qisitv/backend/internal/mediatools"
)

const videoShotSplitOpTimeout = 180 * time.Second
const canvasShotSplitGap = 80.0

func registerCanvasVideoShotOps(r *Registry) {
	r.Register(Op{
		AssistantCanvas: true,
		ReplaySafe:      true,
		ID:              "canvas.video.split_shots",
		Category:        "media",
		Summary:         "程序化自动拆镜（免费本地 FFmpeg）：按自动去抖切点或显式 cutsMs 把画布视频拆成独立分镜子视频、代表关键帧与结构化分镜表节点（适合爆款复刻拆片、路线 B 动作迁移参考与路线 C 局部换装换人）",
		Scope:           ScopeCanvas,
		Params: json.RawMessage(`{"type":"object","additionalProperties":false,"properties":{` +
			`"canvasId":{"type":"string"},` +
			`"nodeId":{"type":"string","description":"源视频节点 ID"},` +
			`"expectedRevision":{"type":"integer","minimum":0},` +
			`"cutsMs":{"type":"array","items":{"type":"integer","minimum":1},"minItems":1,"maxItems":19,"description":"可选，显式毫秒切点数组（例如 [5000,10000,15000]）；省略则自动运行本地 FFmpeg 切点检测并去抖合并闪白噪点"},` +
			`"sceneThreshold":{"type":"number","minimum":0.1,"maximum":0.9,"description":"自动切点敏感度阈值（0.1–0.9，默认 0.30；动作快切可调低至 0.25）"},` +
			`"minShotMs":{"type":"integer","minimum":500,"maximum":10000,"description":"最短单镜毫秒数（500–10000，默认 1500），自动合并闪白/雷电引起的连续误切点"},` +
			`"maxShots":{"type":"integer","minimum":2,"maximum":20,"description":"最多拆分镜头数（2–20，默认 12），超出时自动合并最短相邻镜头"},` +
			`"createVideoClips":{"type":"boolean","description":"是否把每镜切成独立可播放 MP4 视频节点放上画布（默认 true，供动作迁移/局部替换直接引用）"},` +
			`"createKeyframes":{"type":"boolean","description":"是否为每镜提取一张代表关键帧图片节点放上画布（默认 true）"},` +
			`"createStoryboard":{"type":"boolean","description":"是否自动生成已填好时长、时间码与分镜素材绑定的结构化分镜表节点（默认 true）"},` +
			`"storyboardTitle":{"type":"string","maxLength":80,"description":"可选分镜表标题，默认「<源视频名> · 自动拆镜分镜表」"}` +
			`},"required":["canvasId","nodeId","expectedRevision"]}`),
		Handler: opCanvasVideoSplitShots,
	})
}

func opCanvasVideoSplitShots(ctx *Context, raw json.RawMessage) (any, error) {
	var args struct {
		CanvasID         string   `json:"canvasId"`
		NodeID           string   `json:"nodeId"`
		ExpectedRevision *int64   `json:"expectedRevision"`
		CutsMs           []int64  `json:"cutsMs"`
		SceneThreshold   *float64 `json:"sceneThreshold"`
		MinShotMs        *int64   `json:"minShotMs"`
		MaxShots         *int     `json:"maxShots"`
		CreateVideoClips *bool    `json:"createVideoClips"`
		CreateKeyframes  *bool    `json:"createKeyframes"`
		CreateStoryboard *bool    `json:"createStoryboard"`
		StoryboardTitle  string   `json:"storyboardTitle"`
	}
	if err := decodeParams(raw, &args); err != nil {
		return nil, err
	}
	args.CanvasID = strings.TrimSpace(args.CanvasID)
	args.NodeID = strings.TrimSpace(args.NodeID)
	args.StoryboardTitle = strings.TrimSpace(args.StoryboardTitle)
	if args.CanvasID == "" || args.NodeID == "" || args.ExpectedRevision == nil || *args.ExpectedRevision < 0 {
		return nil, InvalidArg("invalid_params", "canvasId、nodeId 和 expectedRevision 必填")
	}
	if utf8.RuneCountInString(args.StoryboardTitle) > 80 {
		return nil, InvalidArg("invalid_params", "storyboardTitle 最多 80 个字")
	}
	if args.CutsMs != nil && len(args.CutsMs) == 0 {
		return nil, InvalidArg("invalid_params", "cutsMs 至少需要包含 1 个切点；如需自动检测请省略该字段")
	}
	if args.SceneThreshold != nil && *args.SceneThreshold == 0 {
		return nil, InvalidArg("invalid_params", fmt.Sprintf("sceneThreshold 必须在 %.1f 到 %.1f 之间", mediatools.MinVideoShotThreshold, mediatools.MaxVideoShotThreshold))
	}
	if args.MinShotMs != nil && *args.MinShotMs == 0 {
		return nil, InvalidArg("invalid_params", fmt.Sprintf("minShotMs 必须在 %d 到 %d 毫秒之间", mediatools.MinVideoMinShotMs, mediatools.MaxVideoMinShotMs))
	}
	if args.MaxShots != nil && *args.MaxShots == 0 {
		return nil, InvalidArg("invalid_params", fmt.Sprintf("maxShots 必须在 %d 到 %d 之间", mediatools.MinVideoMaxShots, mediatools.MaxVideoMaxShots))
	}
	createVideoClips := args.CreateVideoClips == nil || *args.CreateVideoClips
	createKeyframes := args.CreateKeyframes == nil || *args.CreateKeyframes
	createStoryboard := args.CreateStoryboard == nil || *args.CreateStoryboard
	if !createVideoClips && !createKeyframes && !createStoryboard {
		return nil, InvalidArg("invalid_params", "createVideoClips、createKeyframes、createStoryboard 至少开启一项")
	}

	rawOpts := mediatools.VideoShotSplitOptions{
		CutsMs:           args.CutsMs,
		CreateVideoClips: createVideoClips,
		CreateKeyframes:  createKeyframes,
	}
	if args.SceneThreshold != nil {
		rawOpts.SceneThreshold = *args.SceneThreshold
	}
	if args.MinShotMs != nil {
		rawOpts.MinShotMs = *args.MinShotMs
	}
	if args.MaxShots != nil {
		rawOpts.MaxShots = *args.MaxShots
	}
	normalized, err := mediatools.NormalizeVideoShotSplitOptions(rawOpts)
	if err != nil {
		return nil, InvalidArg("invalid_params", err.Error())
	}
	if ctx.MediaDeriver == nil {
		return nil, Unsupported("media_derive_unavailable", "当前工作区未启用本地视频自动拆镜能力")
	}

	doc, sourceNode, resourceID, err := resolveOwnedVideoNodeAtRevision(ctx, args.CanvasID, args.NodeID, *args.ExpectedRevision)
	if err != nil {
		return nil, err
	}

	deriveCtx, cancel := context.WithTimeout(ctx.Context, videoShotSplitOpTimeout)
	defer cancel()
	split, err := ctx.MediaDeriver.SplitVideoShots(deriveCtx, ctx.UserID, resourceID, normalized, ctx.OperationID)
	if err != nil {
		return nil, mapDomainError(err)
	}
	if split == nil || len(split.Shots) == 0 {
		return nil, newError(CodeInternal, "media_derive_empty", "本地自动拆镜未返回有效分镜结果", nil)
	}
	if err := verifyTurnOpenBeforeDeriveCommit(ctx, args.CanvasID); err != nil {
		return nil, err
	}

	baseTitle := strings.TrimSpace(digestString(sourceNode, "title"))
	if baseTitle == "" {
		baseTitle = "视频"
	}
	srcX, srcY, _, srcH := nodeGeometry(sourceNode, "video")
	nodes := canvasNodes(doc)
	createdNodeIDs := make([]string, 0, len(split.Shots)*2+1)

	shotEntries := make([]map[string]any, 0, len(split.Shots))
	rowDrafts := make([]canvas.StoryboardRowDraft, 0, len(split.Shots))

	curY := srcY + srcH + canvasShotSplitGap
	videoRowMaxH := 0.0
	kfRowMaxH := 0.0

	// Compute column widths so video clip & keyframe for each shot align vertically.
	colWidths := make([]float64, len(split.Shots))
	for i, shot := range split.Shots {
		colW := 360.0
		if shot.Video != nil {
			w, h := derivedMediaNodeSize("video", *shot.Video)
			if w > colW {
				colW = w
			}
			if h > videoRowMaxH {
				videoRowMaxH = h
			}
		}
		if shot.Keyframe != nil {
			w, h := derivedMediaNodeSize("image", *shot.Keyframe)
			if w > colW {
				colW = w
			}
			if h > kfRowMaxH {
				kfRowMaxH = h
			}
		}
		colWidths[i] = colW
	}

	colX := make([]float64, len(split.Shots))
	xCursor := srcX
	for i, w := range colWidths {
		colX[i] = xCursor
		xCursor += w + canvasShotSplitGap
	}

	videoRowY := curY
	if createVideoClips && videoRowMaxH > 0 {
		curY += videoRowMaxH + canvasShotSplitGap
	}
	kfRowY := curY
	if createKeyframes && kfRowMaxH > 0 {
		curY += kfRowMaxH + canvasShotSplitGap
	}

	for i, shot := range split.Shots {
		rangeLabel := fmt.Sprintf("%s-%s", formatShotClock(shot.StartMs), formatShotClock(shot.EndMs))
		durSec := math.Round(float64(shot.DurationMs)/100.0) / 10.0
		entry := map[string]any{
			"shotNumber":      shot.ShotNumber,
			"startMs":         shot.StartMs,
			"endMs":           shot.EndMs,
			"durationMs":      shot.DurationMs,
			"durationSeconds": durSec,
			"timecode":        rangeLabel,
			"keyframeTimeMs":  shot.KeyframeTimeMs,
		}
		bindings := make([]canvas.StoryboardAssetBinding, 0, 2)

		if createVideoClips && shot.Video != nil {
			doc["nodes"] = nodes
			title := canvasDeliveryTitle(doc, fmt.Sprintf("%s · 镜%d（%s）", baseTitle, shot.ShotNumber, rangeLabel))
			w, h := derivedMediaNodeSize("video", *shot.Video)
			nodeID := newDerivedNodeID("shot")
			node := buildDerivedMediaNode(nodeID, "video", title, colX[i], videoRowY, w, h, *shot.Video, args.NodeID, map[string]any{
				"derivedKind":   "video_shot",
				"shotNumber":    shot.ShotNumber,
				"sourceStartMs": shot.StartMs,
				"sourceEndMs":   shot.EndMs,
			})
			nodes = append(nodes, node)
			createdNodeIDs = append(createdNodeIDs, nodeID)
			entry["videoNodeId"] = nodeID
			entry["videoTitle"] = title
			entry["videoResourceId"] = shot.Video.ID
			bindings = append(bindings, canvas.StoryboardAssetBinding{NodeID: nodeID, Role: "motion"})
		}

		if createKeyframes && shot.Keyframe != nil {
			doc["nodes"] = nodes
			title := canvasDeliveryTitle(doc, fmt.Sprintf("%s · 镜%d关键帧（%s）", baseTitle, shot.ShotNumber, rangeLabel))
			w, h := derivedMediaNodeSize("image", *shot.Keyframe)
			nodeID := newDerivedNodeID("shotkf")
			node := buildDerivedMediaNode(nodeID, "image", title, colX[i], kfRowY, w, h, *shot.Keyframe, args.NodeID, map[string]any{
				"derivedKind":     "video_shot_keyframe",
				"shotNumber":      shot.ShotNumber,
				"extractedTimeMs": shot.KeyframeTimeMs,
				"sourceStartMs":   shot.StartMs,
				"sourceEndMs":     shot.EndMs,
			})
			nodes = append(nodes, node)
			createdNodeIDs = append(createdNodeIDs, nodeID)
			entry["keyframeNodeId"] = nodeID
			entry["keyframeTitle"] = title
			entry["keyframeResourceId"] = shot.Keyframe.ID
		}

		if createStoryboard {
			// Storyboard rows & downstream video generation parameters require integer seconds;
			// preserve 0.1s source precision in entry["durationSeconds"] and plotDescription.
			rowSec := math.Max(canvas.StoryboardMinShotSeconds, math.Min(canvas.StoryboardMaxShotSeconds, math.Round(float64(shot.DurationMs)/1000.0)))
			plot := fmt.Sprintf("[原片 %s · %.1fs] 待结合看片与听声补全画面动作、运镜与音效", rangeLabel, durSec)
			draft := canvas.StoryboardRowDraft{
				DurationSeconds: &rowSec,
				PlotDescription: &plot,
			}
			if len(bindings) > 0 {
				draft.AssetBindings = &bindings
			}
			rowDrafts = append(rowDrafts, draft)
		}

		shotEntries = append(shotEntries, entry)
	}

	doc["nodes"] = nodes
	var storyboardNodeID string
	if createStoryboard && len(rowDrafts) > 0 {
		sbTitle := strings.TrimSpace(args.StoryboardTitle)
		if sbTitle == "" {
			sbTitle = baseTitle + " · 自动拆镜分镜表"
		}
		sbTitle = canvasDeliveryTitle(doc, sbTitle)
		sbNodeID := newDerivedNodeID("script")
		sbNode, rowIDs, sbErr := canvas.BuildStoryboardNode(doc, sbNodeID, sbTitle, srcX, curY, rowDrafts)
		if sbErr != nil {
			return nil, mapDomainError(sbErr)
		}
		nodes = append(nodes, sbNode)
		doc["nodes"] = nodes
		storyboardNodeID = sbNodeID
		createdNodeIDs = append(createdNodeIDs, sbNodeID)
		for i := range shotEntries {
			if i < len(rowIDs) {
				shotEntries[i]["rowId"] = rowIDs[i]
			}
		}
	}

	encoded, err := json.Marshal(doc)
	if err != nil {
		return nil, AsError(err)
	}
	summary, _, err := ctx.Domain.CommitUserCanvasDocument(ctx.UserID, args.CanvasID, *args.ExpectedRevision, encoded)
	if err != nil {
		return nil, mapDomainError(err)
	}
	out := map[string]any{
		"canvasId":       args.CanvasID,
		"sourceNodeId":   args.NodeID,
		"durationMs":     split.DurationMs,
		"detectionMode":  split.DetectionMode,
		"rawCutCount":    split.RawCutCount,
		"cutsMs":         split.CutsMs,
		"shotCount":      len(shotEntries),
		"shots":          shotEntries,
		"createdNodeIds": createdNodeIDs,
		"revision":       summary.Revision,
		"local":          true,
		"charged":        false,
	}
	if storyboardNodeID != "" {
		out["storyboardNodeId"] = storyboardNodeID
	}
	return out, nil
}

func formatShotClock(ms int64) string {
	if ms < 0 {
		ms = 0
	}
	totalTenths := int64(math.Round(float64(ms) / 100.0))
	totalSeconds := totalTenths / 10
	tenths := totalTenths % 10
	mins := totalSeconds / 60
	secs := totalSeconds % 60
	if tenths == 0 {
		return fmt.Sprintf("%02d:%02d", mins, secs)
	}
	return fmt.Sprintf("%02d:%02d.%d", mins, secs, tenths)
}
