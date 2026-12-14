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
)

type canvasVideoSmartEraseArgs struct {
	CanvasID         string                          `json:"canvasId"`
	NodeID           string                          `json:"nodeId"`
	ExpectedRevision *int64                          `json:"expectedRevision,omitempty"`
	EstimateOnly     bool                            `json:"estimateOnly,omitempty"`
	EraseType        string                          `json:"eraseType,omitempty"`
	EraseMethod      string                          `json:"eraseMethod,omitempty"`
	SubtitleModel    string                          `json:"subtitleModel,omitempty"`
	WatermarkModel   string                          `json:"watermarkModel,omitempty"`
	PrivacyModel     string                          `json:"privacyModel,omitempty"`
	PrivacyTargets   []string                        `json:"privacyTargets,omitempty"`
	Region           *generation.SubtitleEraseRegion `json:"region,omitempty"`
	OCRExtract       bool                            `json:"ocrExtract,omitempty"`
	SubtitleLang     string                          `json:"subtitleLang,omitempty"`
	SubtitleFormat   string                          `json:"subtitleFormat,omitempty"`
	Translate        bool                            `json:"translate,omitempty"`
	TranslateDstLang string                          `json:"translateDstLang,omitempty"`
	Title            string                          `json:"title,omitempty"`
}

func registerCanvasVideoSmartEraseOp(r *Registry) {
	r.Register(Op{
		AssistantCanvas:   true,
		ID:                "canvas.video.smart_erase",
		Category:          "media",
		Summary:           "对画布上的视频节点执行云端智能擦除：去字幕（subtitle）、去水印（watermark）或隐私打码（privacy），支持 estimateOnly: true 免费询价；正式提交走统一花费确认与预算包",
		Scope:             ScopeCanvas,
		SubmitsGeneration: true,
		ReplaySafe:        true,
		Params: json.RawMessage(`{"type":"object","additionalProperties":false,"properties":{` +
			`"canvasId":{"type":"string"},` +
			`"nodeId":{"type":"string","description":"源视频节点 ID"},` +
			`"expectedRevision":{"type":"integer","minimum":0,"description":"提交创建擦除结果节点时必填的当前画布 revision（estimateOnly:true 时可省略）"},` +
			`"estimateOnly":{"type":"boolean","description":"为 true 时仅免费询价，不修改画布、不扣费"},` +
			`"eraseType":{"type":"string","enum":["subtitle","watermark","privacy"],"description":"擦除模式：subtitle 去字幕（默认）、watermark 去水印、privacy 隐私打码"},` +
			`"eraseMethod":{"type":"string","enum":["auto","custom"],"description":"区域模式：auto 自动识别或 custom 自定义归一化矩形区域；传入 region 时自动使用 custom。去角标/文字水印推荐 custom + 略宽于水印的 region + watermarkModel=\"basic\"（auto 仅覆盖常见电视台台标，普通文字角标易漏检）"},` +
			`"subtitleModel":{"type":"string","description":"可选去字幕模型（standard 标准 / area 区域 / mega 增强）"},` +
			`"watermarkModel":{"type":"string","description":"可选去水印模型（basic 基础去水印，框选去水印默认首选且实测清除干净；advanced 高级模型）"},` +
			`"privacyModel":{"type":"string","description":"可选隐私保护模型"},` +
			`"privacyTargets":{"type":"array","items":{"type":"string"},"description":"隐私打码目标列表（如 face、plate）"},` +
			`"region":{"type":"object","additionalProperties":false,"properties":{"x":{"type":"number","minimum":0,"maximum":1},"y":{"type":"number","minimum":0,"maximum":1},"width":{"type":"number","minimum":0.01,"maximum":1},"height":{"type":"number","minimum":0.01,"maximum":1}},"required":["x","y","width","height"],"description":"eraseMethod 为 custom 时的归一化擦除框（0–1，含 x/y/width/height）"},` +
			`"ocrExtract":{"type":"boolean","description":"去字幕时是否同步 OCR 提取字幕文件"},` +
			`"subtitleLang":{"type":"string","description":"可选字幕源语言"},` +
			`"subtitleFormat":{"type":"string","description":"可选字幕导出格式（如 srt）"},` +
			`"translate":{"type":"boolean","description":"是否顺带翻译提取的字幕"},` +
			`"translateDstLang":{"type":"string","description":"翻译目标语言"},` +
			`"title":{"type":"string","description":"可选新结果节点标题"}` +
			`},"required":["canvasId","nodeId"]}`),
		Handler: opCanvasVideoSmartErase,
	})
}

func smartEraseLabel(eraseType string) string {
	switch strings.ToLower(strings.TrimSpace(eraseType)) {
	case "watermark":
		return "去水印"
	case "privacy":
		return "隐私打码"
	default:
		return "去字幕"
	}
}

func normalizeSmartEraseRequest(
	ctx context.Context,
	processor MediaProcessor,
	userID string,
	args canvasVideoSmartEraseArgs,
	resourceID string,
) (generation.SubtitleEraseRequest, error) {
	eraseType := strings.ToLower(strings.TrimSpace(args.EraseType))
	if eraseType == "" {
		eraseType = "subtitle"
	}
	if eraseType != "subtitle" && eraseType != "watermark" && eraseType != "privacy" {
		return generation.SubtitleEraseRequest{}, InvalidArg("invalid_erase_type", "eraseType 仅支持 subtitle、watermark 或 privacy")
	}
	eraseMethod := strings.ToLower(strings.TrimSpace(args.EraseMethod))
	// 传入自定义擦除框但未显式写 eraseMethod 时自动切换为 custom，避免上游默认回退 auto 丢弃框选坐标。
	if eraseMethod == "" && args.Region != nil {
		eraseMethod = "custom"
	}
	// 未指定时保持空值，让上游 ValidateSmartEraseRequestCapabilities 按实时可用能力选择默认方式。
	if eraseMethod != "" && eraseMethod != "auto" && eraseMethod != "custom" {
		return generation.SubtitleEraseRequest{}, InvalidArg("invalid_erase_method", "eraseMethod 仅支持 auto 或 custom")
	}
	if eraseMethod == "custom" && args.Region == nil {
		return generation.SubtitleEraseRequest{}, InvalidArg("missing_erase_region", "eraseMethod 为 custom 时必须提供归一化 region {x,y,width,height}")
	}
	if args.Region != nil {
		r := args.Region
		if r.X == nil || r.Y == nil || r.Width == nil || r.Height == nil ||
			*r.X < 0 || *r.Y < 0 || *r.Width <= 0 || *r.Height <= 0 ||
			*r.X+*r.Width > 1.0001 || *r.Y+*r.Height > 1.0001 {
			return generation.SubtitleEraseRequest{}, InvalidArg("invalid_erase_region", "region 必须是 [0,1] 内的有效归一化矩形 {x,y,width,height}")
		}
	}
	req := generation.SubtitleEraseRequest{
		ResourceID:       resourceID,
		ChannelID:        "beeftv",
		EraseType:        eraseType,
		EraseMethod:      eraseMethod,
		SubtitleModel:    strings.TrimSpace(args.SubtitleModel),
		WatermarkModel:   strings.TrimSpace(args.WatermarkModel),
		PrivacyModel:     strings.TrimSpace(args.PrivacyModel),
		PrivacyTargets:   append([]string(nil), args.PrivacyTargets...),
		Region:           args.Region,
		OCRExtract:       args.OCRExtract,
		SubtitleLang:     strings.TrimSpace(args.SubtitleLang),
		SubtitleFormat:   strings.TrimSpace(args.SubtitleFormat),
		Translate:        args.Translate,
		TranslateDstLang: strings.TrimSpace(args.TranslateDstLang),
	}
	if processor != nil {
		capCtx, cancel := context.WithTimeout(
			generation.WithCallMeta(ctx, generation.CallMeta{UserID: userID}),
			8*time.Second,
		)
		caps := processor.VideoSubtitleEraseCapabilities(capCtx)
		cancel()
		// 框选去水印默认优先选用 basic（实测去文字/角标水印干净且性价比最高），仅在服务端实际开放时生效。
		if req.EraseType == "watermark" && req.EraseMethod == "custom" && req.WatermarkModel == "" {
			if smartEraseCapsAllowWatermarkModel(caps, "basic") {
				req.WatermarkModel = "basic"
			}
		}
		if err := generation.ValidateSmartEraseRequestCapabilities(&req, caps); err != nil {
			return generation.SubtitleEraseRequest{}, mapDomainError(err)
		}
	} else if req.EraseType == "watermark" && req.EraseMethod == "custom" && req.WatermarkModel == "" {
		req.WatermarkModel = "basic"
	}
	return req, nil
}

func smartEraseCapsAllowWatermarkModel(caps map[string]any, modelName string) bool {
	if caps == nil {
		return true
	}
	loaded, _ := caps["capabilitiesLoaded"].(bool)
	if !loaded {
		return true
	}
	switch list := caps["watermarkModels"].(type) {
	case []string:
		if len(list) == 0 {
			return true
		}
		for _, item := range list {
			if strings.EqualFold(strings.TrimSpace(item), modelName) {
				return true
			}
		}
		return false
	case []any:
		if len(list) == 0 {
			return true
		}
		for _, raw := range list {
			if s, ok := raw.(string); ok && strings.EqualFold(strings.TrimSpace(s), modelName) {
				return true
			}
		}
		return false
	default:
		return true
	}
}

func videoSmartEraseTargetDigest(canvasID, nodeID, resourceID string, req generation.SubtitleEraseRequest) string {
	extra := map[string]any{
		"resourceId":       resourceID,
		"eraseType":        req.EraseType,
		"eraseMethod":      req.EraseMethod,
		"subtitleModel":    req.SubtitleModel,
		"watermarkModel":   req.WatermarkModel,
		"privacyModel":     req.PrivacyModel,
		"privacyTargets":   req.PrivacyTargets,
		"ocrExtract":       req.OCRExtract,
		"subtitleLang":     req.SubtitleLang,
		"subtitleFormat":   req.SubtitleFormat,
		"translate":        req.Translate,
		"translateDstLang": req.TranslateDstLang,
	}
	if req.Region != nil {
		extra["region"] = req.Region
	}
	return ComputeApprovalTargetDigest("canvas.video.smart_erase", canvasID, []string{nodeID}, extra)
}

func prefetchVideoSmartEraseQuote(
	ctx context.Context,
	db *gorm.DB,
	domain Domain,
	processor MediaProcessor,
	userID string,
	req *ToolPrecheckRequest,
) *ToolPrecheckQuote {
	var args canvasVideoSmartEraseArgs
	if err := json.Unmarshal(req.Params, &args); err != nil {
		return &ToolPrecheckQuote{DenyReason: "invalid_params", DenyMessage: "视频智能擦除参数格式无效"}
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
		return &ToolPrecheckQuote{DenyReason: "media_processor_unavailable", DenyMessage: "当前运行环境不支持视频智能擦除服务"}
	}
	probeCtx := &Context{Context: ctx, UserID: userID, Domain: domain}
	_, sourceNode, _, resourceID, err := resolveMediaProcessSourceNode(probeCtx, canvasID, nodeID, "video")
	if err != nil {
		opErr := AsError(err)
		return &ToolPrecheckQuote{DenyReason: opErr.Reason, DenyMessage: opErr.Message}
	}
	erReq, err := normalizeSmartEraseRequest(ctx, processor, userID, args, resourceID)
	if err != nil {
		opErr := AsError(err)
		return &ToolPrecheckQuote{DenyReason: opErr.Reason, DenyMessage: opErr.Message}
	}
	digest := videoSmartEraseTargetDigest(canvasID, nodeID, resourceID, erReq)
	label := digestString(sourceNode, "title")
	if label == "" {
		label = nodeID
	}
	summary := fmt.Sprintf("对视频「%s」执行%s", label, smartEraseLabel(erReq.EraseType))
	if hasMatchingApprovedToolCall(db, userID, canvasID, req.TurnID, req.CallID, "canvas.video.smart_erase", nodeID, digest) {
		return &ToolPrecheckQuote{
			CanvasID:      canvasID,
			NodeIDs:       []string{nodeID},
			TargetDigest:  digest,
			UnquotedCount: 1,
			Summary:       summary,
		}
	}
	quote, estErr := processor.EstimateVideoSubtitleErase(
		generation.WithCallMeta(ctx, generation.CallMeta{UserID: userID}),
		userID,
		erReq,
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

func opCanvasVideoSmartErase(ctx *Context, raw json.RawMessage) (any, error) {
	var args canvasVideoSmartEraseArgs
	if err := decodeParams(raw, &args); err != nil {
		return nil, err
	}
	args.CanvasID = strings.TrimSpace(args.CanvasID)
	args.NodeID = strings.TrimSpace(args.NodeID)
	if args.CanvasID == "" || args.NodeID == "" {
		return nil, InvalidArg("invalid_params", "canvasId 和 nodeId 必填")
	}
	if ctx.MediaProcessor == nil {
		return nil, Unsupported("media_processor_unavailable", "当前运行环境不支持视频智能擦除服务")
	}
	doc, sourceNode, _, resourceID, err := resolveMediaProcessSourceNode(ctx, args.CanvasID, args.NodeID, "video")
	if err != nil {
		return nil, err
	}
	erReq, err := normalizeSmartEraseRequest(ctx.Context, ctx.MediaProcessor, ctx.UserID, args, resourceID)
	if err != nil {
		return nil, err
	}

	if args.EstimateOnly {
		estCtx, cancel := context.WithTimeout(
			generation.WithCallMeta(ctx.Context, generation.CallMeta{UserID: ctx.UserID}),
			mediaProcessEstimateOnlyTimeout,
		)
		defer cancel()
		quote, estErr := ctx.MediaProcessor.EstimateVideoSubtitleErase(estCtx, ctx.UserID, erReq)
		if estErr != nil {
			return nil, mapDomainError(estErr)
		}
		out := map[string]any{
			"canvasId":     args.CanvasID,
			"nodeId":       args.NodeID,
			"resourceId":   resourceID,
			"eraseType":    erReq.EraseType,
			"eraseMethod":  erReq.EraseMethod,
			"estimateOnly": true,
			"estimatedCny": extractQuoteAmountCNY(quote),
			"estimate":     quote,
		}
		if erReq.SubtitleModel != "" {
			out["subtitleModel"] = erReq.SubtitleModel
		}
		if erReq.WatermarkModel != "" {
			out["watermarkModel"] = erReq.WatermarkModel
		}
		if erReq.PrivacyModel != "" {
			out["privacyModel"] = erReq.PrivacyModel
		}
		return out, nil
	}

	label := smartEraseLabel(erReq.EraseType)
	title := strings.TrimSpace(args.Title)
	if title == "" {
		srcTitle := digestString(sourceNode, "title")
		if srcTitle == "" {
			srcTitle = args.NodeID
		}
		title = srcTitle + " · " + label
	}
	extraMeta := map[string]any{
		"derivedKind":                    "smart_erase",
		"videoSubtitleEraseSourceNodeId": args.NodeID,
		"videoSmartEraseType":            erReq.EraseType,
		"eraseType":                      erReq.EraseType,
		"eraseMethod":                    erReq.EraseMethod,
	}

	return executePaidMediaProcess(ctx, paidMediaProcessSpec{
		OpName:           "canvas.video.smart_erase",
		MandateKind:      model.MandateKindMediaErase,
		DerivedPrefix:    "erase",
		CanvasID:         args.CanvasID,
		SourceNodeID:     args.NodeID,
		ResourceID:       resourceID,
		ExpectedRevision: args.ExpectedRevision,
		Doc:              doc,
		SourceNode:       sourceNode,
		ResultNodeType:   "video",
		ResultTitle:      title,
		TaskType:         "canvas_video",
		ProcessingLabel:  "视频" + label + "处理中",
		TargetDigest:     videoSmartEraseTargetDigest(args.CanvasID, args.NodeID, resourceID, erReq),
		ExtraMeta:        extraMeta,
		Estimate: func(estCtx context.Context) (map[string]any, error) {
			return ctx.MediaProcessor.EstimateVideoSubtitleErase(
				generation.WithCallMeta(estCtx, generation.CallMeta{UserID: ctx.UserID}),
				ctx.UserID,
				erReq,
			)
		},
		CreateTask: func(createCtx context.Context, resultNodeID, clientOpID string) (*model.Task, error) {
			reqCopy := erReq
			reqCopy.ProjectID = args.CanvasID
			reqCopy.NodeID = resultNodeID
			reqCopy.ClientOperationID = clientOpID
			return ctx.MediaProcessor.CreateVideoSubtitleErase(
				generation.WithCallMeta(createCtx, generation.CallMeta{UserID: ctx.UserID}),
				ctx.UserID,
				reqCopy,
			)
		},
		ExtraResult: buildSmartEraseExtraResult(erReq),
	})
}

func buildSmartEraseExtraResult(req generation.SubtitleEraseRequest) map[string]any {
	out := map[string]any{
		"eraseType":   req.EraseType,
		"eraseMethod": req.EraseMethod,
	}
	if req.SubtitleModel != "" {
		out["subtitleModel"] = req.SubtitleModel
	}
	if req.WatermarkModel != "" {
		out["watermarkModel"] = req.WatermarkModel
	}
	if req.PrivacyModel != "" {
		out["privacyModel"] = req.PrivacyModel
	}
	return out
}
