package operations

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"gorm.io/gorm"

	"qisitv/backend/internal/generation"
	"qisitv/backend/internal/model"
	"qisitv/backend/internal/topaz"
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
		Summary:           "对画布上的图片或视频节点执行官方 AI 画质超分（优先自动选用高性价比自部署模型，适合 480p 试样验收后 2× 升清至 1080p 保表演降本；支持 estimateOnly: true 免费询价预览；正式提交走统一花费确认与预算包，创建并绑定新结果节点）",
		Scope:             ScopeCanvas,
		SubmitsGeneration: true,
		ReplaySafe:        true,
		Params: json.RawMessage(`{"type":"object","additionalProperties":false,"properties":{` +
			`"canvasId":{"type":"string"},` +
			`"nodeId":{"type":"string","description":"源图片或视频节点 ID"},` +
			`"expectedRevision":{"type":"integer","minimum":0,"description":"提交创建超分结果节点时必填的当前画布 revision（estimateOnly:true 时可省略）"},` +
			`"estimateOnly":{"type":"boolean","description":"为 true 时仅免费询价与预览输出分辨率，不修改画布、不扣费"},` +
			`"mode":{"type":"string","enum":["precision","generative"],"description":"超分模式（precision 精准保真 / generative 生成增强）；省略时按当前可用能力优先选用高性价比自部署超分模型（视频 FlashVSR+ / 图片 SeedVR2），否则回退 precision"},` +
			`"model":{"type":"string","description":"可选模型 ID（省略时自动从当前可用能力目录选择默认模型；单独传 model 时自动匹配其所属 mode）"},` +
			`"scale":{"type":"number","minimum":1,"maximum":4,"description":"放大倍率（1–4 整数倍率，默认 2）"},` +
			`"targetShortEdge":{"type":"integer","minimum":480,"maximum":4320,"description":"可选目标短边像素（仅支持按清晰度档位计费的视频超分模型）"},` +
			`"outputFormat":{"type":"string","description":"可选输出格式（图片 png/jpeg，视频 mp4）"},` +
			`"enhancementStrength":{"type":"string","description":"增强强度（可选，按所选模型支持项填写）"},` +
			`"title":{"type":"string","description":"可选新结果节点标题"}` +
			`},"required":["canvasId","nodeId"]}`),
		Handler: opCanvasMediaUpscale,
	})
}

type upscaleChoice struct {
	mode        string
	id          string
	label       string
	billingMode string
}

func extractUpscaleChoices(caps map[string]any, mediaType string) []upscaleChoice {
	var out []upscaleChoice
	seen := map[string]bool{}
	appendOption := func(mode, id, label, billingMode string) {
		mode = strings.ToLower(strings.TrimSpace(mode))
		id = strings.TrimSpace(id)
		label = strings.TrimSpace(label)
		billingMode = strings.TrimSpace(billingMode)
		if id == "" || (mode != "precision" && mode != "generative") {
			return
		}
		key := mode + "::" + id
		if seen[key] {
			return
		}
		seen[key] = true
		if label == "" {
			label = id
		}
		out = append(out, upscaleChoice{mode: mode, id: id, label: label, billingMode: billingMode})
	}
	appendFromModes := func(modes []topaz.Mode) {
		for _, m := range modes {
			if !strings.EqualFold(strings.TrimSpace(m.MediaType), mediaType) {
				continue
			}
			if len(m.ModelOptions) > 0 {
				for _, opt := range m.ModelOptions {
					appendOption(m.Mode, opt.ID, opt.Label, opt.BillingMode)
				}
				continue
			}
			for _, rawModel := range m.Models {
				trimmed := strings.TrimSpace(rawModel)
				id := topaz.ModelID(trimmed)
				if id == "" {
					id = trimmed
				}
				appendOption(m.Mode, id, trimmed, "")
			}
		}
	}

	if caps != nil {
		if typedModes, ok := caps["modes"].([]topaz.Mode); ok {
			appendFromModes(typedModes)
		} else if rawModes, ok := caps["modes"].([]any); ok {
			for _, item := range rawModes {
				m, _ := item.(map[string]any)
				if m == nil {
					continue
				}
				mt := strings.ToLower(strings.TrimSpace(digestString(m, "mediaType")))
				md := strings.ToLower(strings.TrimSpace(digestString(m, "mode")))
				if mt != mediaType {
					continue
				}
				if opts, ok := m["modelOptions"].([]any); ok && len(opts) > 0 {
					for _, rawOpt := range opts {
						if opt, ok := rawOpt.(map[string]any); ok {
							appendOption(md, digestString(opt, "id"), digestString(opt, "label"), digestString(opt, "billingMode"))
						}
					}
					continue
				}
				if models, ok := m["models"].([]any); ok {
					for _, rawModel := range models {
						if s, ok := rawModel.(string); ok && strings.TrimSpace(s) != "" {
							trimmed := strings.TrimSpace(s)
							id := topaz.ModelID(trimmed)
							if id == "" {
								id = trimmed
							}
							appendOption(md, id, trimmed, "")
						}
					}
				}
			}
		}
	}
	if len(out) == 0 {
		appendFromModes(topaz.Modes())
	}
	return out
}

// resolveUpscaleSelectionFromCapabilities 与前端 resolveUpscaleModelChoice 保持同一套单源选模优先级：
// 1. 显式指定 model 时匹配其真实所属 mode（允许省略 mode 自动推断）；
// 2. 未指定 model 且未指定 mode 时优先自部署固定人民币超分（FlashVSR+ / SeedVR2），次选视频 MPS 按秒增强，再回退 precision；
// 3. 显式指定 mode 时只在该 mode 内按同样优先级选取默认模型。
func resolveUpscaleSelectionFromCapabilities(caps map[string]any, mediaType, requestedMode, requestedModel string) (string, string) {
	choices := extractUpscaleChoices(caps, mediaType)
	requestedMode = strings.ToLower(strings.TrimSpace(requestedMode))
	requestedModel = strings.TrimSpace(requestedModel)

	if requestedModel != "" {
		canonical := topaz.ModelID(requestedModel)
		for _, c := range choices {
			if requestedModel == c.id || requestedModel == c.label || (canonical != "" && canonical == c.id) {
				return c.mode, c.id
			}
		}
		return "precision", requestedModel
	}

	filtered := choices
	if requestedMode != "" {
		filtered = make([]upscaleChoice, 0, len(choices))
		for _, c := range choices {
			if c.mode == requestedMode {
				filtered = append(filtered, c)
			}
		}
	}
	for _, c := range filtered {
		if c.billingMode == "selfhosted_fixed_cny" {
			return c.mode, c.id
		}
	}
	if mediaType == "video" {
		for _, c := range filtered {
			if c.billingMode == "mps_video_seconds" {
				return c.mode, c.id
			}
		}
	}
	if requestedMode == "" {
		for _, c := range filtered {
			if c.mode == "precision" {
				return c.mode, c.id
			}
		}
	}
	if len(filtered) > 0 {
		return filtered[0].mode, filtered[0].id
	}
	fallbackModel := "topaz-standard-v2"
	if mediaType == "video" {
		fallbackModel = "topaz-proteus"
	}
	if requestedMode != "" {
		return requestedMode, fallbackModel
	}
	return "precision", fallbackModel
}

func normalizeUpscaleRequest(
	ctx context.Context,
	processor MediaProcessor,
	userID string,
	args canvasMediaUpscaleArgs,
	mediaType, resourceID string,
) (topaz.Request, error) {
	requestedMode := strings.ToLower(strings.TrimSpace(args.Mode))
	if requestedMode != "" && requestedMode != "precision" && requestedMode != "generative" {
		return topaz.Request{}, InvalidArg("invalid_upscale_mode", "超分 mode 仅支持 precision 或 generative")
	}
	requestedModel := strings.TrimSpace(args.Model)
	var caps map[string]any
	if (requestedMode == "" || requestedModel == "") && processor != nil {
		capCtx, cancel := context.WithTimeout(
			generation.WithCallMeta(ctx, generation.CallMeta{UserID: userID}),
			8*time.Second,
		)
		caps = processor.MediaUpscaleCapabilities(capCtx)
		cancel()
	}
	mode, modelID := requestedMode, requestedModel
	if mode == "" || modelID == "" {
		mode, modelID = resolveUpscaleSelectionFromCapabilities(caps, mediaType, requestedMode, requestedModel)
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
