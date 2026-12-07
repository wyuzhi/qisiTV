package operations

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"time"

	"infinite-canvas/backend/internal/canvas"
	"infinite-canvas/backend/internal/canvas/capability"
)

type CanvasProjectCreator interface {
	UpsertUserCanvasProject(userID string, raw json.RawMessage) (canvas.UserDataSummary, error)
	DeleteUserCanvasProject(userID string, id string) error
}

// RegisterDefaultOps 注册全部对外操作（手工 UI、CLI、MCP 与内置助手共用）。
// 内置助手的付费生成先提议、由界面确认；外部客户端负责自身执行审批。
// 未经参数与费用风险验收的能力明确不注册，而不是提供 stub 伪成功。
func RegisterDefaultOps(r *Registry) {
	registerCanvasDigestOp(r)
	registerCanvasEditOps(r)
	registerCanvasVideoDeriveOps(r)
	registerCanvasImageDeriveOps(r)
	registerCanvasMediaProcessOps(r)
	registerCanvasUIControlOp(r)
	registerCanvasNodeBindAsset(r)
	registerAssetEntityOps(r)
	registerAgentGuideOp(r)
	registerModelCatalogOp(r)
	registerGenerationEstimateOp(r)
	registerMediaOps(r)
	registerFileReadOp(r)
	registerFileExportOp(r)
	registerBusinessGatewayOps(r)
	registerSkillOps(r)
	registerSkillMarketOps(r)
	registerSkillPublishingOps(r)
	registerWebSearchOps(r)
	registerWorkspaceSettingsOps(r)
	registerLocalMountOps(r)
	registerEcosystemOps(r)
	registerProjectSearchOps(r)
	registerCreativeBibleOps(r)
	registerCanvasTimelineOps(r)
	registerCanvasRenderOps(r)
	registerCanvasTimelineDeliverOp(r)
	registerCanvasNodeConfigureOps(r)
	registerCanvasNodesBatchOps(r)
	registerStoryboardPreparation(r)
	registerGenerationSubmit(r)
	registerGenerationRegenerate(r)

	registerTaskCancelOp(r)
	registerGenerationOrderListOp(r)
	registerExternalWriteOps(r)
	registerCanvasProjectExportOps(r)
	r.Register(Op{ReplaySafe: true, NoTurnCanvas: true, ID: "canvas.create", Summary: "创建新画布", Scope: ScopeCanvas,
		Params:  json.RawMessage(`{"type":"object","properties":{"title":{"type":"string","description":"画布名称（默认：未命名画布）"},"canvasId":{"type":"string","description":"可选自定义画布 ID；省略时由服务端生成"},"projectId":{"type":"string","description":"可选关联项目 ID"},"folderId":{"type":"string","description":"可选画布文件夹 ID"}}}`),
		Handler: opCanvasCreate})
	r.Register(Op{AssistantCanvas: true, ID: "canvas.get", Summary: "读取画布内容（节点与连线）", ReadOnly: true, Scope: ScopeCanvas,
		Params:  json.RawMessage(`{"type":"object","properties":{"canvasId":{"type":"string"}},"required":["canvasId"]}`),
		Handler: opCanvasGet})
	r.Register(Op{AssistantCanvas: true, ID: "canvas.search", Summary: "搜索工作区内的画布", ReadOnly: true, Scope: ScopeWorkspaceRead,
		Params:  json.RawMessage(`{"type":"object","properties":{"page":{"type":"integer"},"pageSize":{"type":"integer"},"query":{"type":"string"},"canvasId":{"type":"string"},"sort":{"type":"string"}}}`),
		Handler: opCanvasSearch})
	r.Register(Op{AssistantCanvas: true, ID: "asset.list", Summary: "列出素材库中的素材", ReadOnly: true, Scope: ScopeWorkspaceRead,
		Params:  json.RawMessage(`{"type":"object","properties":{"page":{"type":"integer"},"pageSize":{"type":"integer"},"query":{"type":"string"},"kind":{"type":"string"},"category":{"type":"string"},"favorite":{"type":"boolean"},"recent":{"type":"boolean"},"project":{"type":"string"},"generated":{"type":"boolean"}}}`),
		Handler: opAssetList})
	r.Register(assetGetOperation())
	r.Register(Op{AssistantCanvas: true, ID: "task.get", Summary: "查询任务状态与产物", ReadOnly: true, Scope: ScopeWorkspaceRead,
		Params:  json.RawMessage(`{"type":"object","properties":{"taskId":{"type":"string"}},"required":["taskId"]}`),
		Handler: opTaskGet})
	registerTaskWaitOp(r)
	r.Register(Op{ReplaySafe: true, AssistantCanvas: true, ID: "canvas.node.update", Summary: "局部修改节点（省略的字段保持原样）", Scope: ScopeCanvas,
		Params:  json.RawMessage(`{"type":"object","properties":{"canvasId":{"type":"string"},"nodeId":{"type":"string"},"expectedRevision":{"type":"integer"},"patch":{"type":"object","properties":{"title":{"type":"string"},"prompt":{"type":"string","description":"外部 CLI/MCP 提示词草稿别名"},"content":{"type":"string","description":"文本节点的正文，或下次生成提示词草稿"}}}},"required":["canvasId","nodeId","patch","expectedRevision"]}`),
		Handler: opCanvasNodeUpdate})
	r.Register(Op{ReplaySafe: true, AssistantCanvas: true, ID: "canvas.nodes.create", Summary: "批量创建画布节点（可一次带正文或提示词草稿）", Scope: ScopeCanvas,
		Params:  canvasNodesCreateSchema(),
		Handler: opCanvasNodesCreate})
	r.Register(Op{ReplaySafe: true, AssistantCanvas: true, ID: "canvas.edge.create", Summary: "连接两个节点", Scope: ScopeCanvas,
		Params:  json.RawMessage(`{"type":"object","properties":{"canvasId":{"type":"string"},"fromNodeId":{"type":"string"},"toNodeId":{"type":"string"},"expectedRevision":{"type":"integer"}},"required":["canvasId","fromNodeId","toNodeId","expectedRevision"]}`),
		Handler: opCanvasEdgeCreate})
	// 分镜脚本节点的行级写入：行 ID 与镜号由服务端分配，字段白名单见 canvas.StoryboardRowDraft。
	r.Register(Op{ReplaySafe: true, AssistantCanvas: true, ID: "canvas.script.rows.append", Summary: "向分镜脚本追加分镜行", Scope: ScopeCanvas,
		Params:  storyboardRowsAppendSchema(),
		Handler: opStoryboardRowsAppend})
	r.Register(Op{ReplaySafe: true, AssistantCanvas: true, ID: "canvas.script.row.update", Summary: "按行 ID 局部更新分镜行（自动同步已绑定且未单独手改的首帧/视频节点草稿）", Scope: ScopeCanvas,
		Params:  storyboardRowUpdateSchema(),
		Handler: opStoryboardRowUpdate})
	r.Register(Op{ReplaySafe: true, AssistantCanvas: true, ID: "canvas.script.row.remove", Summary: "按行 ID 删除分镜行并重排镜号", Scope: ScopeCanvas,
		Params:  storyboardRowRemoveSchema(),
		Handler: opStoryboardRowRemove})
	r.Register(Op{ReplaySafe: true, ID: "canvas.document.commit", Summary: "按 revision 提交整份画布文档", Scope: ScopeCanvas,
		Params:  json.RawMessage(`{"type":"object","properties":{"canvasId":{"type":"string"},"expectedRevision":{"type":"integer"},"document":{"type":"object"}},"required":["canvasId","expectedRevision","document"]}`),
		Handler: opCanvasDocumentCommit})
	r.Register(Op{ExternalOnly: true, ReplaySafe: true, ID: "canvas.document.patch", Summary: "按节点/连线增量提交画布改动并在服务端原子合并", Scope: ScopeCanvas,
		Params:            json.RawMessage(`{"type":"object","properties":{"canvasId":{"type":"string"},"baseRevision":{"type":"integer"},"upsertNodes":{"type":"array"},"deleteNodeIds":{"type":"array"},"upsertConnections":{"type":"array"},"deleteConnectionIds":{"type":"array"},"upsertChatSessions":{"type":"array"},"deleteChatSessionIds":{"type":"array"},"fields":{"type":"object"},"expectedNodes":{"type":"object"},"expectedConnections":{"type":"object"},"expectedChatSessions":{"type":"object"},"expectedFields":{"type":"object"},"forceHistorySnapshot":{"type":"boolean"}},"required":["canvasId","baseRevision"]}`),
		Handler:           opCanvasDocumentPatch,
		CompactForStorage: compactResultWithoutKeys("document"),
		ProjectReplay:     projectCanvasDocumentPatchReplay})
	// 付费生成只提议不执行：这里校验目标并给出用户要确认的模型，真正的生成由界面在用户确认后发起。
	r.Register(Op{AssistantProposal: true, AssistantCanvas: true, ID: "canvas.generation.propose", Summary: "按节点参数冻结生成单与报价（支持多模型/混合媒体合并）。核对 targets.parameters 与 estimate 后再提交", ReadOnly: true, Scope: ScopeCanvas,
		Params:  json.RawMessage(`{"type":"object","properties":{"canvasId":{"type":"string"},"nodeIds":{"type":"array","items":{"type":"string"},"minItems":1},"kind":{"type":"string","enum":["image","video","audio","mixed"]},"productionNodeIds":{"type":"array","items":{"type":"string"},"description":"本批生成的节点（不限数量，可一次列出全部计划素材）；nodeIds 只列已就绪首批"},"regenerate":{"type":"boolean","description":"原地重做已结束节点，旧结果保留在素材库"},"note":{"type":"string"}},"required":["canvasId","nodeIds"]}`),
		Handler: opCanvasGenerationPropose})
	r.Register(Op{ReplaySafe: true, AssistantCanvas: true, ID: "canvas.task.bind", Summary: "把已交付任务产物绑定到节点", Scope: ScopeCanvas,
		Params:            json.RawMessage(`{"type":"object","properties":{"canvasId":{"type":"string"},"taskId":{"type":"string"},"nodeId":{"type":"string"},"outputIndex":{"type":"integer"}},"required":["canvasId","taskId","nodeId"]}`),
		Handler:           opCanvasTaskBind,
		CompactForStorage: compactResultWithoutKeys("canvas"),
		ProjectReplay:     projectCanvasTaskBindReplay})
	r.Register(Op{ID: "conversation.message.attach", Summary: "把已交付任务产物绑定到对话消息", Scope: ScopeConversation,
		Params:            json.RawMessage(`{"type":"object","properties":{"conversationId":{"type":"string"},"taskId":{"type":"string"},"messageId":{"type":"string"},"outputIndex":{"type":"integer"}},"required":["conversationId","taskId","messageId"]}`),
		Handler:           opConversationMessageAttach,
		CompactForStorage: compactResultWithoutKeys("conversation"),
		ProjectReplay:     projectConversationMessageAttachReplay})
}

func opCanvasGenerationPropose(ctx *Context, params json.RawMessage) (any, error) {
	var args struct {
		CanvasID          string   `json:"canvasId"`
		NodeIDs           []string `json:"nodeIds"`
		Kind              string   `json:"kind"`
		Note              string   `json:"note"`
		ProductionNodeIDs []string `json:"productionNodeIds"`
		Regenerate        bool     `json:"regenerate"`
	}
	if err := decodeParams(params, &args); err != nil {
		return nil, err
	}
	if strings.TrimSpace(args.CanvasID) == "" {
		return nil, InvalidArg("invalid_params", "canvasId 必填")
	}
	requestedKind := strings.ToLower(strings.TrimSpace(args.Kind))
	if requestedKind != "" && requestedKind != "image" && requestedKind != "video" && requestedKind != "audio" && requestedKind != "mixed" {
		return nil, InvalidArg("invalid_kind", "kind 只能是 image、video、audio 或 mixed")
	}
	if len(args.NodeIDs) == 0 {
		return nil, InvalidArg("invalid_batch", "nodeIds 至少需要 1 项")
	}
	raw, err := ctx.Domain.UserCanvasProject(ctx.UserID, args.CanvasID)
	if err != nil {
		return nil, mapDomainError(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, AsError(err)
	}
	owned := map[string]map[string]any{}
	for _, rawNode := range canvasNodes(doc) {
		if node, ok := rawNode.(map[string]any); ok {
			if id, _ := node["id"].(string); id != "" {
				owned[id] = node
			}
		}
	}
	seen := make(map[string]bool, len(args.NodeIDs))
	nodeIDs := make([]string, 0, len(args.NodeIDs))
	for _, id := range args.NodeIDs {
		if _, exists := owned[id]; !exists {
			return nil, InvalidArg("node_not_in_canvas", "节点不属于当前画布: "+id)
		}
		if seen[id] {
			continue
		}
		seen[id] = true
		nodeIDs = append(nodeIDs, id)
	}
	type resolvedProposalItem struct {
		nodeID  string
		kind    string
		choice  AssistantGenerationModel
		pricing any
	}
	resolvedItems := make([]resolvedProposalItem, 0, len(nodeIDs))
	var configRevision int64
	hasConfigRevision := false
	kindSet := map[string]bool{}
	modelKeySet := map[string]bool{}
	for _, id := range nodeIDs {
		node := owned[id]
		itemKind := requestedKind
		if itemKind == "" || itemKind == "mixed" {
			itemKind = nodeGenerationKind(node)
			if itemKind != "image" && itemKind != "video" && itemKind != "audio" {
				return nil, InvalidArg("generation_kind_mismatch", "节点不是可生成的图片、视频或音频节点: "+id)
			}
		} else {
			if err := validateProposalNodeKind(node, itemKind); err != nil {
				return nil, err
			}
		}
		choice, err := ctx.Domain.ResolveAssistantGenerationModel(itemKind, nodeSelectedModel(node))
		if err != nil {
			return nil, AsError(err)
		}
		if choice.KindMismatch {
			return nil, InvalidArg("generation_model_kind_mismatch", "这个节点当前的模型不能用来生成"+generationKindLabel(itemKind))
		}
		if choice.Display == "" || choice.ModelKey == "" {
			if nodeSelectedModel(node) != "" {
				return nil, PreconditionFailed("generation_model_unavailable", "当前节点的模型暂不可用，请重新选择模型后再生成", nil)
			}
			return nil, PreconditionFailed("generation_model_not_configured", "还没有设置默认的"+generationKindLabel(itemKind)+"模型", nil)
		}
		if !hasConfigRevision {
			configRevision = choice.Revision
			hasConfigRevision = true
		} else if choice.Revision != configRevision {
			return nil, PreconditionFailed("generation_config_changed", "模型配置刚刚有变动，请再提出一次生成", nil)
		}
		kindSet[itemKind] = true
		modelKeySet[choice.ModelKey] = true
		resolvedItems = append(resolvedItems, resolvedProposalItem{
			nodeID:  id,
			kind:    itemKind,
			choice:  choice,
			pricing: ResolveModelPricing(ctx.Domain, choice.ModelKey),
		})
	}
	effectiveKind := "mixed"
	if len(kindSet) == 1 {
		effectiveKind = resolvedItems[0].kind
	}
	effectiveModel := "多个模型"
	effectiveModelKey := ""
	var effectivePricing any = "mixed"
	if len(modelKeySet) == 1 {
		effectiveModel = resolvedItems[0].choice.Display
		effectiveModelKey = resolvedItems[0].choice.ModelKey
		effectivePricing = resolvedItems[0].pricing
	}
	depKind := effectiveKind
	if depKind == "mixed" {
		depKind = ""
	}
	extResolver := externalAssetResolverFromContext(ctx)
	if err := validateGenerationDependenciesWithScope(doc, owned, nodeIDs, depKind, extResolver); err != nil {
		return nil, err
	}
	proposalID := newProposalID()
	graph := generationDependencyGraph{nodes: owned, incoming: map[string][]string{}, config: map[string]string{}}
	if edges, ok := doc["connections"].([]any); ok {
		for _, v := range edges {
			e, _ := v.(map[string]any)
			to, from := dependencyString(e, "toNodeId"), dependencyString(e, "fromNodeId")
			graph.incoming[to] = append(graph.incoming[to], from)
		}
	}
	targetsSummary := make([]map[string]any, 0, len(resolvedItems))
	fallbackTargets := make([]GenerationTarget, 0, len(resolvedItems))
	for _, item := range resolvedItems {
		id := item.nodeID
		node := owned[id]
		meta := dependencyMetadata(node)
		prompt := effectiveGenerationPrompt(meta)
		paramsMap := map[string]string{}
		for _, key := range []string{"size", "quality", "count", "transparentBackground", "seedreamOptimize", "seedreamOutputFormat", "seedreamWatermark", "seconds", "vquality", "generateAudio", "watermark", "returnLastFrame", "videoWebSearch", "videoScenePreset", "audioVoice", "audioFormat", "audioSpeed", "audioPitch", "audioVolume", "audioInstructions", "videoStartFrameNodeId", "videoEndFrameNodeId", "videoMiddleFrameNodeId"} {
			if v, ok := meta[key]; ok && v != nil && fmt.Sprint(v) != "" {
				text := fmt.Sprint(v)
				if key == "videoScenePreset" {
					text = resolvedProposalVideoScenePreset(ctx.Domain, item.choice.ModelKey, text)
					if text == "" {
						continue
					}
				}
				paramsMap[key] = text
			}
		}
		if h3, ok := meta["videoH3Options"].(map[string]any); ok {
			if mode := dependencyString(h3, "prompt_expansion_mode"); mode != "" {
				paramsMap["promptExpansionMode"] = mode
			}
			if level := dependencyString(h3, "damage_level"); level != "" {
				paramsMap["damageLevel"] = level
			}
			if seed, ok := digestInt64(h3, "seed"); ok {
				paramsMap["seed"] = strconv.FormatInt(seed, 10)
			}
		}
		if midTime, ok := digestFloat64(meta, "videoMiddleFrameTime"); ok {
			paramsMap["videoMiddleFrameTime"] = strconv.FormatFloat(midTime, 'f', -1, 64)
		}
		refs := uniqueTargetIDs(graph.references(id, item.kind))
		if refs == nil {
			refs = []string{}
		}
		externalAssets, extErr := resolveNodeExternalAssets(node, extResolver)
		if extErr != nil {
			return nil, extErr
		}
		if err := validateTargetProviderAssets(ctx.Domain, item.choice.ModelKey, refs, owned, externalAssets); err != nil {
			return nil, err
		}
		summaryItem := map[string]any{
			"nodeId":           id,
			"title":            dependencyString(node, "title"),
			"kind":             item.kind,
			"model":            item.choice.Display,
			"modelKey":         item.choice.ModelKey,
			"pricing":          item.pricing,
			"prompt":           prompt,
			"parameters":       paramsMap,
			"referenceNodeIds": refs,
		}
		if len(externalAssets) > 0 {
			summaryItem["externalAssets"] = externalAssets
		}
		targetsSummary = append(targetsSummary, summaryItem)
		fallbackTargets = append(fallbackTargets, GenerationTarget{
			NodeID:           id,
			Title:            dependencyString(node, "title"),
			Kind:             item.kind,
			ModelKey:         item.choice.ModelKey,
			Prompt:           prompt,
			Parameters:       paramsMap,
			ReferenceNodeIDs: refs,
			ExternalAssets:   externalAssets,
		})
	}
	orderEstimate := EstimateGenerationCost(ctx.Domain, estimateGenerationTargets(owned, fallbackTargets))
	for i := range targetsSummary {
		targetsSummary[i]["estimate"] = orderEstimate.Items[i]
	}
	approvalMode := ctx.Caller.EffectiveApprovalMode()
	suggestedBase := orderEstimate.Summary.Amount
	result := map[string]any{
		"proposalId": proposalID, "orderId": proposalID, "kind": effectiveKind, "nodeIds": nodeIDs,
		"model": effectiveModel, "modelKey": effectiveModelKey, "pricing": effectivePricing,
		"estimate":     orderEstimate.Summary,
		"approvalMode": string(approvalMode), "status": string(GenerationOrderPending),
		"note": strings.TrimSpace(args.Note), "targets": targetsSummary,
		"source": map[string]any{"canvasId": args.CanvasID, "canvasRevision": doc["revision"], "modelConfigRevision": configRevision},
	}
	attachProposePromptWarnings(ctx, args.CanvasID, owned, fallbackTargets, targetsSummary, result)
	if args.Regenerate {
		result["regenerate"] = true
	}
	var proposedTargets []GenerationTarget
	orderEstimateSummary := orderEstimate.Summary
	if len(args.ProductionNodeIDs) > 0 {
		targets, err := GenerationTargetsForUser(ctx.Domain, ctx.UserID, doc, args.ProductionNodeIDs, extResolver)
		if err != nil {
			return nil, err
		}
		included := map[string]bool{}
		for _, target := range targets {
			included[target.NodeID] = true
		}
		for _, id := range nodeIDs {
			if !included[id] {
				return nil, InvalidArg("production_target_missing", "首批素材必须包含在整片制作计划中")
			}
		}
		proposedTargets = targets
		productionEstimate := EstimateGenerationCost(ctx.Domain, estimateGenerationTargets(owned, targets))
		orderEstimateSummary = productionEstimate.Summary
		if productionEstimate.Summary.Amount > suggestedBase {
			suggestedBase = productionEstimate.Summary.Amount
		}
		estimated := make([]estimatedGenerationTarget, len(targets))
		for i, target := range targets {
			estimated[i] = estimatedGenerationTarget{GenerationTarget: target, Estimate: productionEstimate.Items[i]}
		}
		result["production"] = map[string]any{"targets": estimated, "estimate": productionEstimate.Summary}
	}
	result["suggestedCapCny"] = suggestedMandateCap(suggestedBase)
	_, hasOrderRecorder := ctx.Domain.(GenerationOrderRecorder)
	if len(proposedTargets) == 0 {
		if strings.TrimSpace(ctx.TurnID) != "" || (hasOrderRecorder && !ctx.Caller.ReadOnly) {
			targets, err := GenerationTargetsForUser(ctx.Domain, ctx.UserID, doc, nodeIDs, extResolver)
			if err != nil {
				return nil, AsError(err)
			}
			proposedTargets = targets
		} else {
			proposedTargets = fallbackTargets
		}
	}
	var orderEstimatedCNY *float64
	if orderEstimateSummary.Priced > 0 || orderEstimateSummary.Amount > 0 {
		v := roundCNY(orderEstimateSummary.Amount)
		orderEstimatedCNY = &v
	}
	now := time.Now().UTC().Format(time.RFC3339)
	order := GenerationOrder{
		OrderID:             proposalID,
		ProposalID:          proposalID,
		CanvasID:            args.CanvasID,
		CanvasRevision:      canvasRevision(doc),
		ModelConfigRevision: configRevision,
		CallerKind:          ctx.Caller.Kind,
		CallerClient:        ctx.Caller.EffectiveClientLabel(),
		ApprovalMode:        approvalMode,
		Status:              GenerationOrderPending,
		Kind:                effectiveKind,
		Model:               effectiveModel,
		ModelKey:            effectiveModelKey,
		Pricing:             effectivePricing,
		Note:                strings.TrimSpace(args.Note),
		NodeIDs:             nodeIDs,
		ProductionNodeIDs:   args.ProductionNodeIDs,
		Targets:             proposedTargets,
		TargetViews:         BuildGenerationOrderTargetViews(ctx.Domain, proposedTargets),
		SourceTurnID:        strings.TrimSpace(ctx.TurnID),
		EstimatedCNY:        orderEstimatedCNY,
		UnquotedCount:       orderEstimateSummary.Unknown,
		Regenerate:          args.Regenerate,
		CreatedAt:           now,
		UpdatedAt:           now,
	}
	if !ctx.Caller.ReadOnly {
		if orderRecorder, ok := ctx.Domain.(GenerationOrderRecorder); ok {
			if ctx.DB() != nil {
				if err := SupersedePendingGenerationOrdersInTx(ctx.DB(), ctx.UserID, args.CanvasID, ctx.Caller.Kind, proposalID); err != nil {
					return nil, AsError(err)
				}
			}
			if err := orderRecorder.RecordGenerationOrder(ctx.UserID, order); err != nil {
				return nil, AsError(err)
			}
		}
		result["order"] = order
	}
	if ctx.Caller.Kind == CallerExternal && !ctx.Caller.ReadOnly {
		nextParams := map[string]any{"canvasId": args.CanvasID, "proposalId": proposalID, "nodeIds": nodeIDs, "expectedRevision": doc["revision"], "expectedModelConfigRevision": configRevision}
		if effectiveKind != "mixed" {
			nextParams["kind"] = effectiveKind
		}
		proposeOnly := GetExternalGenerationGuardrail(ctx.DB()).Mode == ExternalGuardrailModePropose
		if approvalMode == ApprovalModeAsk || proposeOnly {
			result["approvalRequired"] = true
			result["nextAction"] = map[string]any{
				"operation":  "beeftv approve " + proposalID,
				"approval":   "owner-required",
				"proposalId": proposalID,
				"params":     nextParams,
				"message":    "生成单已开出（待人工批准）。请在终端运行 `beeftv approve " + proposalID + "` 批准并执行；当前设置不允许外部 Agent 直接提交扣费。",
			}
		} else {
			result["nextAction"] = map[string]any{
				"operation":  "canvas.generation.submit",
				"approval":   "external-client",
				"proposalId": proposalID,
				"params":     nextParams,
				"message":    "本次提议尚未生成或扣费。由外部调用方确认后，使用稳定 operationId 提交；无需寻找内置助手确认卡。",
			}
		}
	}
	return result, nil
}

func generationKindLabel(kind string) string {
	if kind == "video" {
		return "视频"
	}
	if kind == "audio" {
		return "音频"
	}
	return "图片"
}

func nodeSelectedModel(node map[string]any) string {
	metadata, _ := node["metadata"].(map[string]any)
	if metadata == nil {
		return ""
	}
	model, _ := metadata["model"].(string)
	return strings.TrimSpace(model)
}

func nodeGenerationKind(node map[string]any) string {
	if metadata, _ := node["metadata"].(map[string]any); metadata != nil {
		if mode, _ := metadata["generationMode"].(string); strings.TrimSpace(mode) != "" {
			return strings.ToLower(strings.TrimSpace(mode))
		}
	}
	nodeType, _ := node["type"].(string)
	if descriptor, ok := capability.BuiltinRegistry().Resolve(nodeType); ok {
		return descriptor.GenerationMode
	}
	return ""
}

func validateProposalNodeKind(node map[string]any, kind string) error {
	nodeKind := nodeGenerationKind(node)
	if nodeKind != "" && nodeKind != kind {
		return InvalidArg("generation_kind_mismatch", "这个节点不能用来生成"+generationKindLabel(kind))
	}
	return nil
}

func newProposalID() string {
	buf := make([]byte, 8)
	if _, err := rand.Read(buf); err != nil {
		return fmt.Sprintf("gp-%d", time.Now().UnixNano())
	}
	return "gp-" + hex.EncodeToString(buf)
}

func opCanvasGet(ctx *Context, params json.RawMessage) (any, error) {
	var args struct {
		CanvasID string `json:"canvasId"`
	}
	if err := decodeParams(params, &args); err != nil {
		return nil, err
	}
	if strings.TrimSpace(args.CanvasID) == "" {
		return nil, InvalidArg("invalid_params", "canvasId 必填")
	}
	raw, err := ctx.Domain.UserCanvasProject(ctx.UserID, args.CanvasID)
	if err != nil {
		return nil, mapDomainError(err)
	}
	var doc any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, AsError(err)
	}
	out := map[string]any{"canvasId": args.CanvasID, "canvas": sanitizeForClient(doc)}
	if digest := creativeBibleDigestForCanvas(ctx, args.CanvasID); digest != "" {
		out["creativeBibleDigest"] = digest
	}
	if mandateDigest := activeMandateDigestForCanvas(ctx, args.CanvasID); mandateDigest != "" {
		out["activeMandateDigest"] = mandateDigest
	}
	return out, nil
}

func opCanvasSearch(ctx *Context, params json.RawMessage) (any, error) {
	var args struct {
		Page     int    `json:"page"`
		PageSize int    `json:"pageSize"`
		Query    string `json:"query"`
		CanvasID string `json:"canvasId"`
		Sort     string `json:"sort"`
	}
	if err := decodeParams(params, &args); err != nil {
		return nil, err
	}
	page := args.Page
	if page <= 0 {
		page = 1
	}
	size := args.PageSize
	if size <= 0 {
		size = 20
	}
	if size > 100 {
		size = 100
	}
	result, err := ctx.Domain.UserCanvasProjectsPage(ctx.UserID, page, size, args.CanvasID, args.Query, args.Sort)
	if err != nil {
		return nil, mapDomainError(err)
	}
	return sanitizeForClient(result), nil
}

func opAssetList(ctx *Context, params json.RawMessage) (any, error) {
	var args struct {
		Page      int    `json:"page"`
		PageSize  int    `json:"pageSize"`
		Query     string `json:"query"`
		Kind      string `json:"kind"`
		Category  string `json:"category"`
		Favorite  bool   `json:"favorite"`
		Recent    bool   `json:"recent"`
		Project   string `json:"project"`
		Generated bool   `json:"generated"`
	}
	if err := decodeParams(params, &args); err != nil {
		return nil, err
	}
	page := args.Page
	if page <= 0 {
		page = 1
	}
	size := args.PageSize
	if size <= 0 {
		size = 40
	}
	if size > 100 {
		size = 100
	}
	result, err := ctx.Domain.UserAssetsPage(ctx.UserID, page, size, canvas.UserAssetPageFilter{
		Kind: args.Kind, Category: args.Category, Query: args.Query,
		Favorite: args.Favorite, Recent: args.Recent, Project: args.Project, Generated: args.Generated,
	})
	if err != nil {
		return nil, mapDomainError(err)
	}
	return sanitizeForClient(result), nil
}

// Binding and direct reads must authorize against the same operation definition.
func assetGetOperation() Op {
	return Op{AssistantCanvas: true, ID: "asset.get", Summary: "按 ID 读取单个素材", ReadOnly: true, Scope: ScopeWorkspaceRead,
		Params:  json.RawMessage(`{"type":"object","properties":{"assetId":{"type":"string"}},"required":["assetId"]}`),
		Handler: opAssetGet}
}

func opAssetGet(ctx *Context, params json.RawMessage) (any, error) {
	var args struct {
		AssetID string `json:"assetId"`
	}
	if err := decodeParams(params, &args); err != nil {
		return nil, err
	}
	if strings.TrimSpace(args.AssetID) == "" {
		return nil, InvalidArg("invalid_params", "assetId 必填")
	}
	raw, err := ctx.Domain.UserAsset(ctx.UserID, args.AssetID)
	if err != nil {
		return nil, mapDomainError(err)
	}
	var asset any
	if err := json.Unmarshal(raw, &asset); err != nil {
		return nil, AsError(err)
	}
	return map[string]any{"assetId": args.AssetID, "asset": sanitizeForClient(asset)}, nil
}

func opTaskGet(ctx *Context, params json.RawMessage) (any, error) {
	var args struct {
		TaskID string `json:"taskId"`
	}
	if err := decodeParams(params, &args); err != nil {
		return nil, err
	}
	if strings.TrimSpace(args.TaskID) == "" {
		return nil, InvalidArg("invalid_params", "taskId 必填")
	}
	task, err := ctx.Domain.Task(ctx.UserID, args.TaskID)
	if err != nil {
		return nil, mapDomainError(err)
	}
	if task == nil {
		return nil, NotFound("task_not_found", "任务不存在")
	}
	return map[string]any{
		"taskId": task.ID, "type": task.Type, "status": task.Status, "progress": task.Progress,
		"outputs": task.Outputs, "resultState": task.ResultState, "delivery": task.Delivery,
		"createdAt": task.CreatedAt, "updatedAt": task.UpdatedAt,
	}, nil
}

func canvasRevision(doc map[string]any) int64 {
	switch v := doc["revision"].(type) {
	case float64:
		return int64(v)
	case int64:
		return v
	case int:
		return int64(v)
	case json.Number:
		if n, err := v.Int64(); err == nil {
			return n
		}
	}
	return 0
}

func canvasNodes(doc map[string]any) []any {
	if nodes, ok := doc["nodes"].([]any); ok {
		return nodes
	}
	return []any{}
}

func opCanvasNodeUpdate(ctx *Context, params json.RawMessage) (any, error) {
	var args struct {
		CanvasID         string `json:"canvasId"`
		NodeID           string `json:"nodeId"`
		ExpectedRevision int64  `json:"expectedRevision"`
		Patch            struct {
			Title      *string        `json:"title"`
			Prompt     *string        `json:"prompt"`
			Content    *string        `json:"content"`
			PluginData map[string]any `json:"pluginData"`
		} `json:"patch"`
	}
	if err := decodeParams(params, &args); err != nil {
		return nil, err
	}
	if strings.TrimSpace(args.CanvasID) == "" || strings.TrimSpace(args.NodeID) == "" {
		return nil, InvalidArg("invalid_params", "canvasId 与 nodeId 必填")
	}
	if args.Patch.Prompt != nil && args.Patch.Content != nil && *args.Patch.Prompt != *args.Patch.Content {
		return nil, InvalidArg("conflicting_patch_fields", "patch.prompt 与 patch.content 不能同时提交不同内容")
	}
	patch := map[string]any{}
	if args.Patch.Title != nil {
		patch["title"] = *args.Patch.Title
	}
	if args.Patch.Prompt != nil {
		patch["prompt"] = *args.Patch.Prompt
	}
	if args.Patch.Content != nil {
		patch["content"] = *args.Patch.Content
	}
	if args.Patch.PluginData != nil {
		patch["pluginData"] = args.Patch.PluginData
	}
	if len(patch) == 0 {
		return nil, InvalidArg("empty_patch", "patch 至少要有一个字段")
	}
	if args.Patch.Title != nil || args.Patch.Prompt != nil || args.Patch.Content != nil {
		rawDoc, readErr := ctx.Domain.UserCanvasProject(ctx.UserID, args.CanvasID)
		if readErr != nil {
			return nil, mapDomainError(readErr)
		}
		var doc map[string]any
		if unmarshalErr := json.Unmarshal(rawDoc, &doc); unmarshalErr != nil {
			return nil, AsError(unmarshalErr)
		}
		if assetID, isEntity := isBoundEntityCardNode(findDocNode(doc, args.NodeID)); isEntity {
			return nil, PreconditionFailed(
				"entity_card_single_writer",
				"主体卡节点只能通过 asset.entity.upsert 统一修改并升级版本，不能直接改写画布副本",
				map[string]any{"assetId": assetID, "nodeId": args.NodeID},
			)
		}
	}
	if _, err := ctx.Domain.UpdateUserCanvasNodeFields(ctx.UserID, args.CanvasID, args.NodeID, patch, args.ExpectedRevision); err != nil {
		return nil, mapDomainError(err)
	}
	return canvasWriteResult(ctx, args.CanvasID, func(doc map[string]any) map[string]any {
		res := map[string]any{"canvasId": args.CanvasID, "nodeId": args.NodeID, "node": findDocNode(doc, args.NodeID)}
		if args.Patch.Prompt != nil || args.Patch.Content != nil {
			attachSingleNodePromptWarnings(ctx, doc, args.CanvasID, args.NodeID, res)
		}
		return res
	})
}

func opCanvasCreate(ctx *Context, params json.RawMessage) (any, error) {
	var args struct {
		CanvasID  string `json:"canvasId"`
		Title     string `json:"title"`
		ProjectID string `json:"projectId"`
		FolderID  string `json:"folderId"`
	}
	if err := decodeParams(params, &args); err != nil {
		return nil, err
	}
	creator, ok := ctx.Domain.(CanvasProjectCreator)
	if !ok {
		return nil, Unsupported("canvas_create_unavailable", "当前工作区无法创建画布")
	}
	title := strings.TrimSpace(args.Title)
	if title == "" {
		title = "未命名画布"
	}
	doc := map[string]any{
		"revision":    int64(0),
		"title":       title,
		"nodes":       []any{},
		"connections": []any{},
		"viewport":    map[string]any{"x": 0, "y": 0, "k": 1},
	}
	if id := strings.TrimSpace(args.CanvasID); id != "" {
		if _, err := ctx.Domain.UserCanvasProject(ctx.UserID, id); err == nil {
			return nil, Conflict("canvas_already_exists", "画布已存在", nil)
		}
		doc["id"] = id
	}
	if projectID := strings.TrimSpace(args.ProjectID); projectID != "" {
		doc["projectId"] = projectID
	}
	if folderID := strings.TrimSpace(args.FolderID); folderID != "" {
		doc["folderId"] = folderID
	}
	raw, err := json.Marshal(doc)
	if err != nil {
		return nil, AsError(err)
	}
	summary, err := creator.UpsertUserCanvasProject(ctx.UserID, raw)
	if err != nil {
		return nil, mapDomainError(err)
	}
	return map[string]any{
		"canvasId":  summary.ID,
		"title":     summary.Title,
		"revision":  summary.Revision,
		"createdAt": summary.CreatedAt,
		"updatedAt": summary.UpdatedAt,
	}, nil
}

func opCanvasDocumentCommit(ctx *Context, params json.RawMessage) (any, error) {
	var args struct {
		CanvasID         string          `json:"canvasId"`
		ExpectedRevision *int64          `json:"expectedRevision"`
		Document         json.RawMessage `json:"document"`
	}
	if err := decodeParams(params, &args); err != nil {
		return nil, err
	}
	if strings.TrimSpace(args.CanvasID) == "" {
		return nil, InvalidArg("invalid_params", "canvasId 必填")
	}
	if args.ExpectedRevision == nil {
		return nil, InvalidArg("invalid_params", "expectedRevision 必填")
	}
	if *args.ExpectedRevision < 0 {
		return nil, InvalidArg("invalid_params", "expectedRevision 无效")
	}
	if len(args.Document) == 0 || strings.TrimSpace(string(args.Document)) == "null" {
		return nil, InvalidArg("invalid_params", "document 必填")
	}
	if ctx.Caller.Kind == CallerAssistant || ctx.Caller.Kind == CallerExternal || strings.TrimSpace(ctx.TurnID) != "" {
		var nextDoc map[string]any
		if err := json.Unmarshal(args.Document, &nextDoc); err != nil || nextDoc == nil {
			return nil, InvalidArg("invalid_params", "document 必须是合法的 JSON 对象")
		}
		rawNodes := canvasNodes(nextDoc)
		nextNodes := make([]map[string]any, 0, len(rawNodes))
		for _, item := range rawNodes {
			if node, ok := item.(map[string]any); ok {
				nextNodes = append(nextNodes, node)
			}
		}
		if ctx.Caller.Kind == CallerAssistant || strings.TrimSpace(ctx.TurnID) != "" {
			if err := validateAssistantDocumentExternalAssetIntegrity(ctx, args.CanvasID, nextNodes); err != nil {
				return nil, err
			}
		}
		if rawCur, readErr := ctx.Domain.UserCanvasProject(ctx.UserID, args.CanvasID); readErr == nil {
			var curDoc map[string]any
			if json.Unmarshal(rawCur, &curDoc) == nil {
				if err := rejectBoundEntityCardDirectEdit(curDoc, nextNodes); err != nil {
					return nil, err
				}
			}
		}
	}
	summary, _, err := ctx.Domain.CommitUserCanvasDocument(ctx.UserID, args.CanvasID, *args.ExpectedRevision, args.Document)
	if err != nil {
		return nil, mapDomainError(err)
	}
	return map[string]any{
		"canvasId":  args.CanvasID,
		"revision":  summary.Revision,
		"title":     summary.Title,
		"updatedAt": summary.UpdatedAt,
	}, nil
}

func opCanvasDocumentPatch(ctx *Context, params json.RawMessage) (any, error) {
	var args struct {
		CanvasID             string                    `json:"canvasId"`
		BaseRevision         *int64                    `json:"baseRevision"`
		UpsertNodes          []map[string]any          `json:"upsertNodes"`
		DeleteNodeIDs        []string                  `json:"deleteNodeIds"`
		UpsertConnections    []map[string]any          `json:"upsertConnections"`
		DeleteConnectionIDs  []string                  `json:"deleteConnectionIds"`
		UpsertChatSessions   []map[string]any          `json:"upsertChatSessions"`
		DeleteChatSessionIDs []string                  `json:"deleteChatSessionIds"`
		Fields               map[string]any            `json:"fields"`
		ExpectedNodes        map[string]map[string]any `json:"expectedNodes"`
		ExpectedConnections  map[string]map[string]any `json:"expectedConnections"`
		ExpectedChatSessions map[string]map[string]any `json:"expectedChatSessions"`
		ExpectedFields       map[string]any            `json:"expectedFields"`
		ForceHistorySnapshot bool                      `json:"forceHistorySnapshot"`
	}
	if err := decodeParams(params, &args); err != nil {
		return nil, err
	}
	if strings.TrimSpace(args.CanvasID) == "" || args.BaseRevision == nil || *args.BaseRevision < 0 {
		return nil, InvalidArg("invalid_params", "canvasId 和有效 baseRevision 必填")
	}
	if err := validateAssistantDocumentExternalAssetIntegrity(ctx, args.CanvasID, args.UpsertNodes); err != nil {
		return nil, err
	}
	if ctx.Caller.Kind != CallerManual && len(args.UpsertNodes) > 0 {
		rawCur, readErr := ctx.Domain.UserCanvasProject(ctx.UserID, args.CanvasID)
		if readErr != nil {
			return nil, mapDomainError(readErr)
		}
		var curDoc map[string]any
		if unmarshalErr := json.Unmarshal(rawCur, &curDoc); unmarshalErr != nil {
			return nil, AsError(unmarshalErr)
		}
		if err := rejectBoundEntityCardDirectEdit(curDoc, args.UpsertNodes); err != nil {
			return nil, err
		}
	}
	result, err := ctx.Domain.PatchUserCanvasDocument(ctx.UserID, args.CanvasID, canvas.DocumentPatch{
		BaseRevision:         *args.BaseRevision,
		UpsertNodes:          args.UpsertNodes,
		DeleteNodeIDs:        args.DeleteNodeIDs,
		UpsertConnections:    args.UpsertConnections,
		DeleteConnectionIDs:  args.DeleteConnectionIDs,
		UpsertChatSessions:   args.UpsertChatSessions,
		DeleteChatSessionIDs: args.DeleteChatSessionIDs,
		Fields:               args.Fields,
		ExpectedNodes:        args.ExpectedNodes,
		ExpectedConnections:  args.ExpectedConnections,
		ExpectedChatSessions: args.ExpectedChatSessions,
		ExpectedFields:       args.ExpectedFields,
		ForceHistorySnapshot: args.ForceHistorySnapshot,
	})
	if err != nil {
		return nil, mapDomainError(err)
	}
	out := map[string]any{
		"canvasId":           args.CanvasID,
		"revision":           result.Summary.Revision,
		"title":              result.Summary.Title,
		"updatedAt":          result.Summary.UpdatedAt,
		"serverAdvanced":     result.ServerAdvanced,
		"mediaPreserved":     result.MediaPreserved,
		"snapshotCaptured":   result.SnapshotCaptured,
		"mergedFromRevision": result.MergedFromRevision,
	}
	if len(result.Document) > 0 {
		var doc any
		if json.Unmarshal(result.Document, &doc) == nil {
			out["document"] = doc
		}
	}
	return out, nil
}

func opCanvasEdgeCreate(ctx *Context, params json.RawMessage) (any, error) {
	var args struct {
		CanvasID         string `json:"canvasId"`
		FromNodeID       string `json:"fromNodeId"`
		ToNodeID         string `json:"toNodeId"`
		ExpectedRevision int64  `json:"expectedRevision"`
	}
	if err := decodeParams(params, &args); err != nil {
		return nil, err
	}
	if strings.TrimSpace(args.CanvasID) == "" || strings.TrimSpace(args.FromNodeID) == "" || strings.TrimSpace(args.ToNodeID) == "" {
		return nil, InvalidArg("invalid_params", "canvasId、fromNodeId、toNodeId 必填")
	}
	if args.FromNodeID == args.ToNodeID {
		return nil, InvalidArg("self_loop", "不能把节点连接到自身")
	}
	summary, err := ctx.Domain.ConnectUserCanvasNodesAtRevision(ctx.UserID, args.CanvasID, args.FromNodeID, args.ToNodeID, args.ExpectedRevision)
	if err != nil {
		return nil, mapDomainError(err)
	}
	created := summary.Revision != args.ExpectedRevision
	return canvasWriteResult(ctx, args.CanvasID, func(doc map[string]any) map[string]any {
		return map[string]any{"canvasId": args.CanvasID, "duplicate": !created, "revision": summary.Revision,
			"edgeId": findDocEdgeID(doc, args.FromNodeID, args.ToNodeID), "created": created}
	})
}

func canvasWriteResult(ctx *Context, canvasID string, build func(doc map[string]any) map[string]any) (any, error) {
	after, err := ctx.Domain.UserCanvasProject(ctx.UserID, canvasID)
	if err != nil {
		return nil, mapDomainError(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(after, &doc); err != nil {
		return nil, AsError(err)
	}
	payload := build(doc)
	payload["revision"] = canvasRevision(doc)
	return payload, nil
}

func findDocNode(doc map[string]any, nodeID string) map[string]any {
	if nodes, ok := doc["nodes"].([]any); ok {
		for _, rawNode := range nodes {
			if node, ok := rawNode.(map[string]any); ok {
				if id, _ := node["id"].(string); id == nodeID {
					return node
				}
			}
		}
	}
	return nil
}

func findDocEdgeID(doc map[string]any, fromNodeID, toNodeID string) string {
	connections, _ := doc["connections"].([]any)
	for _, rawEdge := range connections {
		edge, ok := rawEdge.(map[string]any)
		if !ok {
			continue
		}
		from, _ := edge["fromNodeId"].(string)
		to, _ := edge["toNodeId"].(string)
		if from == fromNodeID && to == toNodeID {
			id, _ := edge["id"].(string)
			return id
		}
	}
	return ""
}
