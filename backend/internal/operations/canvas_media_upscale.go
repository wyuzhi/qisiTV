package operations

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"gorm.io/gorm"

	"infinite-canvas/backend/internal/generation"
	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/topaz"
)

type canvasMediaUpscaleArgs struct {
	CanvasID            string  `json:"canvasId"`
	NodeID              string  `json:"nodeId"`
	ExpectedRevision    *int64  `json:"expectedRevision,omitempty"`
	EstimateOnly        bool    `json:"estimateOnly,omitempty"`
	Mode                string  `json:"mode,omitempty"`
	Model               string  `json:"model,omitempty"`
	Scale               float64 `json:"scale,omitempty"`
	TargetShortEdge     int     `json:"targetShortEdge,omitempty"`
	OutputFormat        string  `json:"outputFormat,omitempty"`
	EnhancementStrength string  `json:"enhancementStrength,omitempty"`
	Title               string  `json:"title,omitempty"`
}

func registerCanvasMediaUpscaleOp(r *Registry) {
	r.Register(Op{
		AssistantCanvas:   true,
		ID:                "canvas.media.upscale",
		Category:          "media",
		Summary:           "对画布上的图片或视频节点执行官方 AI 画质超分（支持 estimateOnly: true 免费询价预览；正式提交走统一花费确认与预算包，创建并绑定新结果节点）",
		Scope:             ScopeCanvas,
		SubmitsGeneration: true,
		ReplaySafe:        true,
		Params: json.RawMessage(`{"type":"object","additionalProperties":false,"properties":{` +
			`"canvasId":{"type":"string"},` +
			`"nodeId":{"type":"string","description":"源图片或视频节点 ID"},` +
			`"expectedRevision":{"type":"integer","minimum":0,"description":"提交创建超分结果节点时必填的当前画布 revision（estimateOnly:true 时可省略）"},` +
			`"estimateOnly":{"type":"boolean","description":"为 true 时仅免费询价与预览输出分辨率，不修改画布、不扣费"},` +
			`"mode":{"type":"string","enum":["precision","generative"],"description":"超分模式：图片与视频均默认 precision（精准保真），可选 generative（生成增强）"},` +
			`"model":{"type":"string","description":"可选模型 ID（省略时自动从当前可用能力目录选择默认模型）"},` +
			`"scale":{"type":"number","minimum":1,"maximum":4,"description":"放大倍率（1–4 整数倍率，默认 2）"},` +
			`"targetShortEdge":{"type":"integer","minimum":480,"maximum":4320,"description":"可选目标短边像素（仅支持按清晰度档位计费的视频超分模型）"},` +
			`"outputFormat":{"type":"string","description":"可选输出格式（图片 png/jpeg，视频 mp4）"},` +
			`"enhancementStrength":{"type":"string","description":"增强强度（可选，按所选模型支持项填写）"},` +
			`"title":{"type":"string","description":"可选新结果节点标题"}` +
			`},"required":["canvasId","nodeId"]}`),
		Handler: opCanvasMediaUpscale,
	})
}

func defaultUpscaleModelFromCapabilities(caps map[string]any, mediaType, mode string) string {
	if caps != nil {
		if typedModes, ok := caps["modes"].([]topaz.Mode); ok {
			for _, m := range typedModes {
				if strings.EqualFold(strings.TrimSpace(m.MediaType), mediaType) &&
					strings.EqualFold(strings.TrimSpace(m.Mode), mode) {
					for _, opt := range m.ModelOptions {
						if id := strings.TrimSpace(opt.ID); id != "" {
							return id
						}
					}
					for _, rawModel := range m.Models {
						if id := topaz.ModelID(strings.TrimSpace(rawModel)); id != "" {
							return id
						}
						if trimmed := strings.TrimSpace(rawModel); trimmed != "" {
							return trimmed
						}
					}
				}
			}
		}
		if rawModes, ok := caps["modes"].([]any); ok {
			for _, item := range rawModes {
				m, _ := item.(map[string]any)
				if m == nil {
					continue
				}
				mt := strings.ToLower(strings.TrimSpace(digestString(m, "mediaType")))
				md := strings.ToLower(strings.TrimSpace(digestString(m, "mode")))
				if mt != mediaType || md != mode {
					continue
				}
				if opts, ok := m["modelOptions"].([]any); ok {
					for _, rawOpt := range opts {
						if opt, ok := rawOpt.(map[string]any); ok {
							if id := strings.TrimSpace(digestString(opt, "id")); id != "" {
								return id
							}
						}
					}
				}
				if models, ok := m["models"].([]any); ok {
					for _, rawModel := range models {
						if s, ok := rawModel.(string); ok && strings.TrimSpace(s) != "" {
							if id := topaz.ModelID(strings.TrimSpace(s)); id != "" {
								return id
							}
							return strings.TrimSpace(s)
						}
					}
				}
			}
		}
	}
	for _, m := range topaz.Modes() {
		if m.MediaType == mediaType && m.Mode == mode {
			if len(m.ModelOptions) > 0 && strings.TrimSpace(m.ModelOptions[0].ID) != "" {
				return strings.TrimSpace(m.ModelOptions[0].ID)
			}
			if len(m.Models) > 0 {
				if id := topaz.ModelID(m.Models[0]); id != "" {
					return id
				}
				return m.Models[0]
			}
		}
	}
	return "topaz-standard-v2"
}

func normalizeUpscaleRequest(
	ctx context.Context,
	processor MediaProcessor,
	userID string,
	args canvasMediaUpscaleArgs,
	mediaType, resourceID string,
) (topaz.Request, error) {
	mode := strings.ToLower(strings.TrimSpace(args.Mode))
	if mode == "" {
		mode = "precision"
	}
	if mode != "precision" && mode != "generative" {
		return topaz.Request{}, InvalidArg("invalid_upscale_mode", "超分 mode 仅支持 precision 或 generative")
	}
	modelID := strings.TrimSpace(args.Model)
	if modelID == "" && processor != nil {
		capCtx, cancel := context.WithTimeout(
			generation.WithCallMeta(ctx, generation.CallMeta{UserID: userID}),
			8*time.Second,
		)
		caps := processor.MediaUpscaleCapabilities(capCtx)
		cancel()
		modelID = defaultUpscaleModelFromCapabilities(caps, mediaType, mode)
	}
	if modelID == "" {
		modelID = defaultUpscaleModelFromCapabilities(nil, mediaType, mode)
	}
	scale := args.Scale
	// topaz.ResolveModelID 强制校验 1 <= scale <= 4 整数倍率（即使同时指定了 targetShortEdge）。
	if scale <= 0 {
		scale = 2
	}
	return topaz.Request{
		ResourceID:          resourceID,
		ChannelID:           "beeftv",
		Mode:                mode,
		Model:               modelID,
		Scale:               scale,
		TargetShortEdge:     args.TargetShortEdge,
		OutputFormat:        strings.TrimSpace(args.OutputFormat),
		EnhancementStrength: strings.TrimSpace(args.EnhancementStrength),
	}, nil
}

func mediaUpscaleTargetDigest(canvasID, nodeID, resourceID string, req topaz.Request) string {
	return ComputeApprovalTargetDigest("canvas.media.upscale", canvasID, []string{nodeID}, map[string]any{
		"resourceId":          resourceID,
		"mode":                req.Mode,
		"model":               req.Model,
		"scale":               req.Scale,
		"targetShortEdge":     req.TargetShortEdge,
		"outputFormat":        req.OutputFormat,
		"enhancementStrength": req.EnhancementStrength,
	})
}

func prefetchMediaUpscaleQuote(
	ctx context.Context,
	db *gorm.DB,
	domain Domain,
	processor MediaProcessor,
	userID string,
	req *ToolPrecheckRequest,
) *ToolPrecheckQuote {
	var args canvasMediaUpscaleArgs
	if err := json.Unmarshal(req.Params, &args); err != nil {
		return &ToolPrecheckQuote{DenyReason: "invalid_params", DenyMessage: "超分参数格式无效"}
	}
	if args.EstimateOnly {
		return &ToolPrecheckQuote{FreeEstimateOnly: true}
	}
	canvasID := strings.TrimSpace(args.CanvasID)
	if canvasID == "" {
		canvasID = strings.TrimSpace(req.CanvasID)
	}
	nodeID := strings.TrimSpace(args.NodeID)
	if canvasID == "" || nodeID == "" {
		return &ToolPrecheckQuote{DenyReason: "invalid_params", DenyMessage: "canvasId 和 nodeId 必填"}
	}
	if processor == nil {
		return &ToolPrecheckQuote{DenyReason: "media_processor_unavailable", DenyMessage: "当前运行环境不支持官方超分服务"}
	}
	probeCtx := &Context{Context: ctx, UserID: userID, Domain: domain}
	_, sourceNode, mediaType, resourceID, err := resolveMediaProcessSourceNode(probeCtx, canvasID, nodeID, "image", "video")
	if err != nil {
		opErr := AsError(err)
		return &ToolPrecheckQuote{DenyReason: opErr.Reason, DenyMessage: opErr.Message}
	}
	upReq, err := normalizeUpscaleRequest(ctx, processor, userID, args, mediaType, resourceID)
	if err != nil {
		opErr := AsError(err)
		return &ToolPrecheckQuote{DenyReason: opErr.Reason, DenyMessage: opErr.Message}
	}
	digest := mediaUpscaleTargetDigest(canvasID, nodeID, resourceID, upReq)
	label := digestString(sourceNode, "title")
	if label == "" {
		label = nodeID
	}
	summary := fmt.Sprintf("对「%s」执行 AI 超分（%s · %.0fx）", label, upReq.Model, upReq.Scale)
	// 已存在匹配目标摘要的已批准记录时，跳过慢速外部询价（避免重放/恢复路径超时）；
	// 仍标记 UnquotedCount=1，防止批准记录在事务前并发失效时被当成零成本放行。
	if hasMatchingApprovedToolCall(db, userID, canvasID, req.TurnID, req.CallID, "canvas.media.upscale", nodeID, digest) {
		return &ToolPrecheckQuote{
			CanvasID:      canvasID,
			NodeIDs:       []string{nodeID},
			TargetDigest:  digest,
			UnquotedCount: 1,
			Summary:       summary,
		}
	}
	quote, estErr := processor.EstimateMediaUpscale(
		generation.WithCallMeta(ctx, generation.CallMeta{UserID: userID}),
		userID,
		upReq,
	)
	if estErr != nil {
		opErr := AsError(mapDomainError(estErr))
		return &ToolPrecheckQuote{
			DenyReason:  opErr.Reason,
			DenyMessage: opErr.Message,
		}
	}
	quotedCNY := extractQuoteAmountCNY(quote)
	unquoted := 1
	if quotedCNY > 0 {
		unquoted = 0
	}
	return &ToolPrecheckQuote{
		CanvasID:      canvasID,
		NodeIDs:       []string{nodeID},
		TargetDigest:  digest,
		QuotedCNY:     quotedCNY,
		UnquotedCount: unquoted,
		Summary:       summary,
	}
}

func opCanvasMediaUpscale(ctx *Context, raw json.RawMessage) (any, error) {
	var args canvasMediaUpscaleArgs
	if err := decodeParams(raw, &args); err != nil {
		return nil, err
	}
	args.CanvasID = strings.TrimSpace(args.CanvasID)
	args.NodeID = strings.TrimSpace(args.NodeID)
	if args.CanvasID == "" || args.NodeID == "" {
		return nil, InvalidArg("invalid_params", "canvasId 和 nodeId 必填")
	}
	if ctx.MediaProcessor == nil {
		return nil, Unsupported("media_processor_unavailable", "当前运行环境不支持官方超分服务")
	}
	doc, sourceNode, mediaType, resourceID, err := resolveMediaProcessSourceNode(ctx, args.CanvasID, args.NodeID, "image", "video")
	if err != nil {
		return nil, err
	}
	upReq, err := normalizeUpscaleRequest(ctx.Context, ctx.MediaProcessor, ctx.UserID, args, mediaType, resourceID)
	if err != nil {
		return nil, err
	}

	if args.EstimateOnly {
		estCtx, cancel := context.WithTimeout(
			generation.WithCallMeta(ctx.Context, generation.CallMeta{UserID: ctx.UserID}),
			mediaProcessEstimateOnlyTimeout,
		)
		defer cancel()
		quote, estErr := ctx.MediaProcessor.EstimateMediaUpscale(estCtx, ctx.UserID, upReq)
		if estErr != nil {
			return nil, mapDomainError(estErr)
		}
		return map[string]any{
			"canvasId":     args.CanvasID,
			"nodeId":       args.NodeID,
			"resourceId":   resourceID,
			"mediaType":    mediaType,
			"mode":         upReq.Mode,
			"model":        upReq.Model,
			"scale":        upReq.Scale,
			"estimateOnly": true,
			"estimatedCny": extractQuoteAmountCNY(quote),
			"estimate":     quote,
		}, nil
	}

	title := strings.TrimSpace(args.Title)
	if title == "" {
		srcTitle := digestString(sourceNode, "title")
		if srcTitle == "" {
			srcTitle = args.NodeID
		}
		title = srcTitle + " · AI超分"
	}
	workflowOpID := mediaType + ".ai-upscale"
	extraMeta := map[string]any{
		"derivedKind":    "upscale",
		"generationMode": mediaType,
		"upscaleMode":    upReq.Mode,
		"upscaleModel":   upReq.Model,
		"upscaleScale":   upReq.Scale,
		"workflowOperation": map[string]any{
			"id":      workflowOpID,
			"version": 1,
			"config": map[string]any{
				"mode":            upReq.Mode,
				"model":           upReq.Model,
				"scale":           upReq.Scale,
				"targetShortEdge": upReq.TargetShortEdge,
				"outputFormat":    upReq.OutputFormat,
			},
			"inputs": []any{
				map[string]any{"nodeId": args.NodeID, "port": mediaType},
			},
		},
	}

	return executePaidMediaProcess(ctx, paidMediaProcessSpec{
		OpName:           "canvas.media.upscale",
		MandateKind:      model.MandateKindMediaUpscale,
		DerivedPrefix:    "upscale",
		CanvasID:         args.CanvasID,
		SourceNodeID:     args.NodeID,
		ResourceID:       resourceID,
		ExpectedRevision: args.ExpectedRevision,
		Doc:              doc,
		SourceNode:       sourceNode,
		ResultNodeType:   mediaType,
		ResultTitle:      title,
		TaskType:         "canvas_" + mediaType,
		ProcessingLabel:  "AI 画质超分处理中",
		TargetDigest:     mediaUpscaleTargetDigest(args.CanvasID, args.NodeID, resourceID, upReq),
		ExtraMeta:        extraMeta,
		Estimate: func(estCtx context.Context) (map[string]any, error) {
			return ctx.MediaProcessor.EstimateMediaUpscale(
				generation.WithCallMeta(estCtx, generation.CallMeta{UserID: ctx.UserID}),
				ctx.UserID,
				upReq,
			)
		},
		CreateTask: func(createCtx context.Context, resultNodeID, clientOpID string) (*model.Task, error) {
			reqCopy := upReq
			reqCopy.ProjectID = args.CanvasID
			reqCopy.NodeID = resultNodeID
			reqCopy.ClientOperationID = clientOpID
			return ctx.MediaProcessor.CreateMediaUpscale(
				generation.WithCallMeta(createCtx, generation.CallMeta{UserID: ctx.UserID}),
				ctx.UserID,
				reqCopy,
			)
		},
		ExtraResult: map[string]any{
			"mediaType": mediaType,
			"mode":      upReq.Mode,
			"model":     upReq.Model,
			"scale":     upReq.Scale,
		},
	})
}
