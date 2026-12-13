package operations

import (
	"encoding/json"
	"fmt"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"time"

	"infinite-canvas/backend/internal/providerpreset"
)

// GenerationTarget freezes the paid inputs confirmed by the user. Delivered
// resource IDs may change as dependencies finish; their source node IDs may not.
type GenerationTarget struct {
	NodeID              string                   `json:"nodeId"`
	Title               string                   `json:"title"`
	Kind                string                   `json:"kind"`
	ModelKey            string                   `json:"modelKey"`
	Prompt              string                   `json:"prompt"`
	Parameters          map[string]string        `json:"parameters"`
	Metadata            map[string]any           `json:"metadata,omitempty"`
	ReferenceNodeIDs    []string                 `json:"referenceNodeIds"`
	ExternalAssets      []ExternalAssetTargetRef `json:"externalAssets,omitempty"`
	BoundEntityVersions []EntityVersionSnapshot  `json:"boundEntityVersions,omitempty"`
}

// NormalizeGenerationTarget canonicalizes nil vs empty collections so legacy
// persisted plans (`"referenceNodeIds": null` / `"parameters": null`) compare
// equal to freshly built targets.
func NormalizeGenerationTarget(target GenerationTarget) GenerationTarget {
	if target.Parameters == nil {
		target.Parameters = map[string]string{}
	}
	if len(target.Metadata) == 0 {
		target.Metadata = nil
	}
	if target.ReferenceNodeIDs == nil {
		target.ReferenceNodeIDs = []string{}
	}
	target.ExternalAssets = NormalizeExternalAssetTargetRefs(target.ExternalAssets)
	if len(target.BoundEntityVersions) == 0 {
		target.BoundEntityVersions = nil
	}
	return target
}

func GenerationTargetEqual(left, right GenerationTarget) bool {
	return reflect.DeepEqual(NormalizeGenerationTarget(left), NormalizeGenerationTarget(right))
}

func GenerationTargetsEqual(left, right []GenerationTarget) bool {
	if len(left) != len(right) {
		return false
	}
	for i := range left {
		if !GenerationTargetEqual(left[i], right[i]) {
			return false
		}
	}
	return true
}

type GenerationAuthorization struct {
	SourceTurnID string             `json:"sourceTurnId"`
	ProposalID   string             `json:"proposalId"`
	Targets      []GenerationTarget `json:"targets"`
	Regenerate   bool               `json:"regenerate,omitempty"`
}

func (a GenerationAuthorization) SamePlan(other GenerationAuthorization) bool {
	return a.SourceTurnID == other.SourceTurnID && a.ProposalID == other.ProposalID && a.Regenerate == other.Regenerate && GenerationTargetsEqual(a.Targets, other.Targets)
}

type GenerationOrderStatus string

const (
	GenerationOrderPending   GenerationOrderStatus = "pending"
	GenerationOrderApproved  GenerationOrderStatus = "approved"
	GenerationOrderSubmitted GenerationOrderStatus = "submitted"
	GenerationOrderDismissed GenerationOrderStatus = "dismissed"
)

type GenerationOrderTargetView struct {
	NodeID           string                   `json:"nodeId"`
	Title            string                   `json:"title"`
	Kind             string                   `json:"kind"`
	Model            string                   `json:"model"`
	ModelKey         string                   `json:"modelKey"`
	Pricing          any                      `json:"pricing"`
	Prompt           string                   `json:"prompt"`
	Parameters       map[string]string        `json:"parameters"`
	Metadata         map[string]any           `json:"metadata,omitempty"`
	ReferenceNodeIDs []string                 `json:"referenceNodeIds"`
	ExternalAssets   []ExternalAssetTargetRef `json:"externalAssets,omitempty"`
}

// GenerationOrder 是所有入口（内置助手、外部 MCP/CLI、确定性脚本）统一的生成单。
// 遵循「开单 → 批准 → 凭单执行」，任何付费生成都留有可核对的生成单记录。
type GenerationOrder struct {
	OrderID             string                      `json:"orderId"`
	ProposalID          string                      `json:"proposalId"`
	CanvasID            string                      `json:"canvasId"`
	CanvasRevision      int64                       `json:"canvasRevision"`
	ModelConfigRevision int64                       `json:"modelConfigRevision"`
	CallerKind          CallerKind                  `json:"callerKind"`
	CallerClient        string                      `json:"callerClient,omitempty"`
	ApprovalMode        ApprovalMode                `json:"approvalMode"`
	Status              GenerationOrderStatus       `json:"status"`
	ApprovedBy          string                      `json:"approvedBy,omitempty"`
	ApprovedAt          string                      `json:"approvedAt,omitempty"`
	Kind                string                      `json:"kind"`
	Model               string                      `json:"model"`
	ModelKey            string                      `json:"modelKey"`
	Pricing             any                         `json:"pricing"`
	Note                string                      `json:"note,omitempty"`
	NodeIDs             []string                    `json:"nodeIds"`
	ProductionNodeIDs   []string                    `json:"productionNodeIds,omitempty"`
	Targets             []GenerationTarget          `json:"targets"`
	TargetViews         []GenerationOrderTargetView `json:"targetViews,omitempty"`
	SourceTurnID        string                      `json:"sourceTurnId,omitempty"`
	SessionID           string                      `json:"sessionId,omitempty"`
	EstimatedCNY        *float64                    `json:"estimatedCny,omitempty"`
	UnquotedCount       int                         `json:"unquotedCount,omitempty"`
	DismissedReason     string                      `json:"dismissedReason,omitempty"`
	TaskIDs             []string                    `json:"taskIds,omitempty"`
	Regenerate          bool                        `json:"regenerate,omitempty"`
	ContinuationID      string                      `json:"continuationId,omitempty"`
	CreatedAt           string                      `json:"createdAt"`
	UpdatedAt           string                      `json:"updatedAt"`
}

// IsOwnerConfirmed reports whether this order was confirmed by the workspace owner
// (UI confirmation, owner-authenticated CLI, or server-enforced assistant auto-budget),
// never by an external caller's auto mode.
func (o GenerationOrder) IsOwnerConfirmed() bool {
	if o.Status != GenerationOrderSubmitted {
		return false
	}
	switch strings.TrimSpace(o.ApprovedBy) {
	case "ui", "owner", "owner-cli":
		return true
	case ApprovedByAutoBudget:
		return o.CallerKind == CallerAssistant
	default:
		return false
	}
}

type AuthorizedGenerationAdmission interface {
	SubmitAuthorizedGeneration(userID, turnID, canvasID string, targets []GenerationTarget) (any, error)
}

type AuthorizedGenerationRegenerator interface {
	RegenerateAuthorizedGeneration(userID, turnID, canvasID string, targets []GenerationTarget) (any, error)
}

// External clients own execution approval; they still use the same task admission.
// releaseEnded 为 true 时按 regenerate 的规则释放节点上已经结束的结果。
type ExternalGenerationAdmission interface {
	SubmitExternalGeneration(userID, operationID, canvasID string, targets []GenerationTarget, releaseEnded bool) (any, error)
}

type GenerationOrderRecorder interface {
	RecordGenerationOrder(userID string, order GenerationOrder) error
	LookupGenerationOrder(userID, proposalID string) (*GenerationOrder, error)
}

func ResolveModelPricing(domain Domain, modelKey string) any {
	rawKey := strings.TrimSpace(modelKey)
	shortKey := rawKey
	channelID := ""
	if i := strings.Index(rawKey, "::"); i >= 0 {
		channelID = strings.TrimSpace(rawKey[:i])
		shortKey = strings.TrimSpace(rawKey[i+2:])
	}
	if reader, ok := domain.(ModelCatalogReader); ok {
		if catalog, err := reader.AgentModelCatalog(); err == nil && catalog != nil {
			for _, ch := range catalog.Channels {
				if channelID != "" && ch.ID != channelID {
					continue
				}
				for _, m := range ch.Models {
					if (m.ModelKey == shortKey || m.ID == shortKey || ch.ID+"::"+m.ModelKey == rawKey) && len(m.VideoPricing) > 0 {
						return m.VideoPricing
					}
				}
			}
		}
	}
	return "unknown"
}

func BuildGenerationOrderTargetViews(domain Domain, targets []GenerationTarget) []GenerationOrderTargetView {
	views := make([]GenerationOrderTargetView, 0, len(targets))
	for _, target := range targets {
		display := target.ModelKey
		if i := strings.LastIndex(display, "::"); i >= 0 {
			display = display[i+2:]
		}
		pricing := ResolveModelPricing(domain, target.ModelKey)
		params := target.Parameters
		if params == nil {
			params = map[string]string{}
		}
		refs := target.ReferenceNodeIDs
		if refs == nil {
			refs = []string{}
		}
		views = append(views, GenerationOrderTargetView{
			NodeID:           target.NodeID,
			Title:            target.Title,
			Kind:             target.Kind,
			Model:            display,
			ModelKey:         target.ModelKey,
			Pricing:          pricing,
			Prompt:           target.Prompt,
			Parameters:       params,
			Metadata:         target.Metadata,
			ReferenceNodeIDs: refs,
			ExternalAssets:   NormalizeExternalAssetTargetRefs(target.ExternalAssets),
		})
	}
	return views
}

const generationSubmitParams = `{"type":"object","properties":{"canvasId":{"type":"string"},"proposalId":{"type":"string"},"orderId":{"type":"string"},"nodeIds":{"type":"array","items":{"type":"string"},"minItems":1},"kind":{"type":"string","enum":["image","video","audio","mixed"]},"expectedRevision":{"type":"integer","minimum":1},"expectedModelConfigRevision":{"type":"integer","minimum":0}},"required":["canvasId","nodeIds"]}`

// generationAdmissionMode 区分两种付费受理。参数、校验和审批流程相同，
// 只有节点旧结果的释放规则不同（见 generation_resubmit.go）。
type generationAdmissionMode int

const (
	generationSubmit generationAdmissionMode = iota
	generationRegenerate
)

func registerGenerationSubmit(r *Registry) {
	r.Register(Op{ReplaySafe: true, AssistantCanvas: true, SubmitsGeneration: true, ID: "canvas.generation.submit", Summary: "凭已批准生成单执行画布生成并计费", Scope: ScopeCanvas,
		Params: json.RawMessage(generationSubmitParams), Handler: opGenerationSubmit})
}

func opGenerationSubmit(ctx *Context, raw json.RawMessage) (any, error) {
	return admitGeneration(ctx, raw, generationSubmit)
}

func admitGeneration(ctx *Context, raw json.RawMessage, mode generationAdmissionMode) (any, error) {
	var args struct {
		CanvasID                    string   `json:"canvasId"`
		ProposalID                  string   `json:"proposalId"`
		OrderID                     string   `json:"orderId"`
		NodeIDs                     []string `json:"nodeIds"`
		Kind                        string   `json:"kind"`
		ExpectedRevision            *int64   `json:"expectedRevision"`
		ExpectedModelConfigRevision *int64   `json:"expectedModelConfigRevision"`
	}
	if err := decodeParams(raw, &args); err != nil {
		return nil, err
	}
	proposalID := strings.TrimSpace(args.ProposalID)
	if proposalID == "" {
		proposalID = strings.TrimSpace(args.OrderID)
	}
	external := ctx.Caller.Kind == CallerExternal && !ctx.Caller.ReadOnly
	if !external && ctx.TurnID == "" {
		return nil, PermissionDenied("production_authorization_required", "请先确认本次制作方案")
	}
	if strings.TrimSpace(args.CanvasID) == "" || len(args.NodeIDs) == 0 {
		return nil, InvalidArg("invalid_batch", "canvasId 和至少 1 个 nodeIds 必填")
	}
	approvalMode := ctx.Caller.EffectiveApprovalMode()
	orderRecorder, hasOrderRecorder := ctx.Domain.(GenerationOrderRecorder)
	var existingOrder *GenerationOrder
	if external {
		if ctx.OperationID == "" {
			return nil, InvalidArg("generation_snapshot_required", "请先读取生成提议，并提交画布版本、模型配置版本和稳定 operationId")
		}
		if proposalID != "" && hasOrderRecorder {
			order, err := orderRecorder.LookupGenerationOrder(ctx.UserID, proposalID)
			if err != nil {
				return nil, AsError(err)
			}
			if order == nil || order.CanvasID != args.CanvasID {
				return nil, NotFound("generation_order_not_found", "生成单不存在")
			}
			if order.CallerKind == CallerAssistant || strings.TrimSpace(order.SourceTurnID) != "" {
				return nil, PermissionDenied("generation_approval_required", "内置助手的生成方案需由用户在界面确认或通过 beeftv approve 批准，外部客户端不能直接提交")
			}
			if order.Status == GenerationOrderDismissed {
				return nil, Conflict("generation_order_dismissed", "这张生成单已取消或已被新方案替换，不能继续提交，请重新提出生成单", nil)
			}
			existingOrder = order
		}
		switch approvalMode {
		case ApprovalModeAsk:
			if existingOrder == nil {
				hint := proposalID
				if hint == "" {
					hint = "<proposalId>"
				}
				return nil, PermissionDenied("generation_approval_required", "当前凭据设为「每次问我」，请先在 BeefTV 界面确认或运行 beeftv approve "+hint+" 批准生成单；Agent 自身凭据不能自批")
			}
			// owner 批准的是整张生成单，不能借一次部分节点的重做扩大成整单付费。
			if mode == generationRegenerate && !sameNodeIDSet(existingOrder.NodeIDs, args.NodeIDs) {
				return nil, InvalidArg("generation_scope_mismatch", "原地重做必须覆盖整张生成单的节点；请只为要重做的节点提出新生成单")
			}
			if existingOrder.Status == GenerationOrderSubmitted && len(existingOrder.TaskIDs) > 0 {
				if mode == generationRegenerate && !existingOrder.Regenerate {
					return nil, PermissionDenied("generation_approval_required", "这张生成单已按普通提交执行过；请重新提出生成单并由 owner 批准原地重做")
				}
				return map[string]any{
					"canvasId":     args.CanvasID,
					"orderId":      existingOrder.OrderID,
					"proposalId":   existingOrder.ProposalID,
					"approvalMode": string(existingOrder.ApprovalMode),
					"status":       string(existingOrder.Status),
					"taskIds":      existingOrder.TaskIDs,
				}, nil
			}
			if existingOrder.Status != GenerationOrderApproved && !(mode == generationRegenerate && existingOrder.Status == GenerationOrderPending) {
				hint := existingOrder.ProposalID
				return nil, PermissionDenied("generation_approval_required", "当前凭据设为「每次问我」，请先在 BeefTV 界面确认或运行 beeftv approve "+hint+" 批准生成单；Agent 自身凭据不能自批")
			}
			if mode == generationRegenerate && existingOrder.Status != GenerationOrderPending && !existingOrder.Regenerate {
				return nil, PermissionDenied("generation_approval_required", "这张生成单不是用于原地重做的；请重新提出生成单并由 owner 批准")
			}
		case ApprovalModeAuto:
			if (args.ExpectedRevision != nil && *args.ExpectedRevision < 1) || (args.ExpectedModelConfigRevision != nil && *args.ExpectedModelConfigRevision < 0) {
				return nil, InvalidArg("generation_snapshot_required", "expectedRevision 和 expectedModelConfigRevision 无效")
			}
		default:
			if args.ExpectedRevision == nil || *args.ExpectedRevision < 1 || args.ExpectedModelConfigRevision == nil || *args.ExpectedModelConfigRevision < 0 {
				return nil, InvalidArg("generation_snapshot_required", "请先读取生成提议，并提交画布版本、模型配置版本和稳定 operationId")
			}
		}
	}
	docRaw, err := ctx.Domain.UserCanvasProject(ctx.UserID, args.CanvasID)
	if err != nil {
		return nil, mapDomainError(err)
	}
	var doc map[string]any
	if err = json.Unmarshal(docRaw, &doc); err != nil {
		return nil, AsError(err)
	}
	currentRevision := canvasRevision(doc)
	if external && args.ExpectedRevision != nil && currentRevision != *args.ExpectedRevision {
		return nil, Conflict("revision_conflict", "画布已变化，请重新读取并确认生成内容", nil)
	}
	extResolver := externalAssetResolverFromContext(ctx)
	targets, err := GenerationTargetsForUser(ctx.Domain, ctx.UserID, doc, args.NodeIDs, extResolver)
	if err != nil {
		return nil, err
	}
	var modelConfigRevision int64
	var firstChoice AssistantGenerationModel
	filterKind := strings.ToLower(strings.TrimSpace(args.Kind))
	if filterKind == "mixed" {
		filterKind = ""
	}
	for i, target := range targets {
		if filterKind != "" && target.Kind != filterKind {
			return nil, InvalidArg("generation_kind_mismatch", "请按素材类型分批生成")
		}
		if external {
			choice, err := ctx.Domain.ResolveAssistantGenerationModel(target.Kind, target.ModelKey)
			if err != nil {
				return nil, AsError(err)
			}
			if args.ExpectedModelConfigRevision != nil && choice.Revision != *args.ExpectedModelConfigRevision {
				return nil, Conflict("generation_config_changed", "模型配置已变化，请重新读取生成提议", nil)
			}
			if i == 0 {
				firstChoice = choice
				modelConfigRevision = choice.Revision
			}
		}
	}
	if external && existingOrder != nil && !generationTargetsContainBatch(existingOrder.Targets, targets) {
		return nil, Conflict("generation_targets_changed", "画布上的生成参数已变化，请重新读取生成提议", nil)
	}
	nodes := map[string]map[string]any{}
	for _, v := range canvasNodes(doc) {
		n, _ := v.(map[string]any)
		nodes[dependencyString(n, "id")] = n
	}
	if err = validateGenerationDependenciesWithScope(doc, nodes, args.NodeIDs, filterKind, extResolver); err != nil {
		return nil, err
	}
	// 「每次问我」下 regenerate 不能自批：先在这张生成单上登记「原地重做」，
	// 等 owner 批准时由审批路径按原地重做的规则释放旧结果。登记与操作回执同事务提交，
	// 因此这里返回成功但不建任务、不扣费；批准后调用方应换新的 operationId 再读回任务。
	if external && mode == generationRegenerate && approvalMode == ApprovalModeAsk && existingOrder != nil && existingOrder.Status == GenerationOrderPending {
		existingOrder.Regenerate = true
		existingOrder.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
		if err := orderRecorder.RecordGenerationOrder(ctx.UserID, *existingOrder); err != nil {
			return nil, AsError(err)
		}
		return map[string]any{
			"canvasId":         args.CanvasID,
			"orderId":          existingOrder.OrderID,
			"proposalId":       existingOrder.ProposalID,
			"approvalMode":     string(approvalMode),
			"status":           "pending_approval",
			"approvalRequired": true,
			"regenerate":       true,
			"nodeIds":          existingOrder.NodeIDs,
			"nextAction": map[string]any{
				"operation":  "beeftv approve " + existingOrder.ProposalID,
				"approval":   "owner-required",
				"proposalId": existingOrder.ProposalID,
				"message":    "生成单已标记为原地重做，尚未生成或扣费。请由 owner 在 BeefTV 界面确认或运行 beeftv approve 批准；批准后请用新的 operationId 再调用 canvas.generation.regenerate 读取任务。",
			},
		}, nil
	}
	if external {
		var estimatedCNY *float64
		if db := ctx.DB(); db != nil && !(approvalMode == ApprovalModeAsk && existingOrder != nil && existingOrder.IsOwnerConfirmed()) {
			est, guardErr := CheckExternalGenerationGuardrail(db, ctx.Domain, ctx.UserID, nodes, targets, time.Now())
			if guardErr != nil {
				return nil, guardErr
			}
			estimatedCNY = est
		}
		port, ok := ctx.Domain.(ExternalGenerationAdmission)
		if !ok {
			return nil, Unsupported("generation_unavailable", "当前工作区不能提交生成")
		}
		out, err := port.SubmitExternalGeneration(ctx.UserID, ctx.OperationID, args.CanvasID, targets, mode == generationRegenerate)
		if err != nil {
			return nil, err
		}
		if outMap, ok := out.(map[string]any); ok && estimatedCNY != nil {
			outMap["estimatedCny"] = *estimatedCNY
		}
		if hasOrderRecorder {
			now := time.Now().UTC().Format(time.RFC3339)
			order := buildSubmittedExternalOrder(ctx, args.CanvasID, proposalID, currentRevision, modelConfigRevision, firstChoice, targets, existingOrder, out, now, mode == generationRegenerate)
			if estimatedCNY != nil {
				order.EstimatedCNY = estimatedCNY
			}
			if err := orderRecorder.RecordGenerationOrder(ctx.UserID, order); err != nil {
				return nil, AsError(err)
			}
			if outMap, ok := out.(map[string]any); ok {
				outMap["orderId"] = order.OrderID
				outMap["proposalId"] = order.ProposalID
				outMap["approvalMode"] = string(order.ApprovalMode)
			}
		}
		return out, nil
	}
	if out, handled, err := tryAdmitAssistantGenerationViaMandateInTx(ctx, args.CanvasID, proposalID, nodes, targets, mode == generationRegenerate); handled {
		return out, err
	}
	if mode == generationRegenerate {
		port, ok := ctx.Domain.(AuthorizedGenerationRegenerator)
		if !ok {
			return nil, Unsupported("generation_unavailable", "当前工作区不能自动原地重做")
		}
		return port.RegenerateAuthorizedGeneration(ctx.UserID, ctx.TurnID, args.CanvasID, targets)
	}
	port, ok := ctx.Domain.(AuthorizedGenerationAdmission)
	if !ok {
		return nil, Unsupported("generation_unavailable", "当前工作区不能自动执行制作")
	}
	return port.SubmitAuthorizedGeneration(ctx.UserID, ctx.TurnID, args.CanvasID, targets)
}

func generationTargetsContainBatch(planned, batch []GenerationTarget) bool {
	if len(batch) == 0 || len(planned) < len(batch) {
		return false
	}
	byID := make(map[string]GenerationTarget, len(planned))
	for _, item := range planned {
		byID[item.NodeID] = item
	}
	for _, item := range batch {
		expected, ok := byID[item.NodeID]
		if !ok || !GenerationTargetEqual(expected, item) {
			return false
		}
	}
	return true
}

// sameNodeIDSet 判断两次请求是否覆盖完全相同的节点集合。owner 批准按生成单执行整单，
// 所以 ask 模式下的原地重做不能只声明其中一个子集。
func sameNodeIDSet(left, right []string) bool {
	if len(left) != len(right) {
		return false
	}
	counts := make(map[string]int, len(left))
	for _, id := range left {
		counts[id]++
	}
	for _, id := range right {
		if counts[id] == 0 {
			return false
		}
		counts[id]--
	}
	return true
}

func buildSubmittedExternalOrder(
	ctx *Context,
	canvasID, proposalID string,
	canvasRev, modelConfigRev int64,
	choice AssistantGenerationModel,
	targets []GenerationTarget,
	existing *GenerationOrder,
	submitResult any,
	now string,
	regenerate bool,
) GenerationOrder {
	taskIDs := extractSubmittedTaskIDs(submitResult)
	if existing != nil {
		updated := *existing
		updated.Status = GenerationOrderSubmitted
		updated.Regenerate = updated.Regenerate || regenerate
		if updated.ApprovedBy == "" {
			updated.ApprovedBy = string(ctx.Caller.EffectiveApprovalMode()) + ":" + ctx.Caller.EffectiveClientLabel()
		}
		if updated.ApprovedAt == "" {
			updated.ApprovedAt = now
		}
		updated.TaskIDs = taskIDs
		updated.UpdatedAt = now
		return updated
	}
	if proposalID == "" {
		proposalID = "go-" + ctx.OperationID
	}
	nodeIDs := make([]string, 0, len(targets))
	kind := ""
	for _, target := range targets {
		nodeIDs = append(nodeIDs, target.NodeID)
		if kind == "" {
			kind = target.Kind
		}
	}
	approvalMode := ctx.Caller.EffectiveApprovalMode()
	return GenerationOrder{
		OrderID:             proposalID,
		ProposalID:          proposalID,
		CanvasID:            canvasID,
		CanvasRevision:      canvasRev,
		ModelConfigRevision: modelConfigRev,
		CallerKind:          ctx.Caller.Kind,
		CallerClient:        ctx.Caller.EffectiveClientLabel(),
		ApprovalMode:        approvalMode,
		Status:              GenerationOrderSubmitted,
		Regenerate:          regenerate,
		ApprovedBy:          string(approvalMode) + ":" + ctx.Caller.EffectiveClientLabel(),
		ApprovedAt:          now,
		Kind:                kind,
		Model:               choice.Display,
		ModelKey:            choice.ModelKey,
		Pricing:             ResolveModelPricing(ctx.Domain, choice.ModelKey),
		NodeIDs:             nodeIDs,
		Targets:             targets,
		TargetViews:         BuildGenerationOrderTargetViews(ctx.Domain, targets),
		TaskIDs:             taskIDs,
		CreatedAt:           now,
		UpdatedAt:           now,
	}
}

func extractSubmittedTaskIDs(submitResult any) []string {
	outMap, ok := submitResult.(map[string]any)
	if !ok {
		return nil
	}
	switch raw := outMap["taskIds"].(type) {
	case []string:
		return raw
	case []any:
		ids := make([]string, 0, len(raw))
		for _, v := range raw {
			if s, ok := v.(string); ok && s != "" {
				ids = append(ids, s)
			}
		}
		return ids
	}
	return nil
}

// GenerationTargets is shared by proposal, UI confirmation and submission so
// the model cannot replace approved prompt/model/quantity between those steps.
func GenerationTargets(domain Domain, doc map[string]any, ids []string) ([]GenerationTarget, error) {
	return GenerationTargetsForUser(domain, "", doc, ids, nil)
}

// GenerationTargetsForUser builds canonical generation targets while resolving
// inline @[external:<id>] references from node metadata or the verified session
// scope, running the single-source providerAsset preflight, and resolving live
// authoritative Subject Card versions from domain.OwnedAsset when userID is supplied.
func GenerationTargetsForUser(domain Domain, userID string, doc map[string]any, ids []string, scope ExternalAssetResolver) ([]GenerationTarget, error) {
	if len(ids) == 0 {
		return nil, InvalidArg("invalid_batch", "制作素材至少需要 1 项")
	}
	nodes := map[string]map[string]any{}
	graph := generationDependencyGraph{nodes: nodes, incoming: map[string][]string{}, config: map[string]string{}}
	for _, v := range canvasNodes(doc) {
		n, _ := v.(map[string]any)
		nodes[dependencyString(n, "id")] = n
	}
	if edges, ok := doc["connections"].([]any); ok {
		for _, v := range edges {
			e, _ := v.(map[string]any)
			to, from := dependencyString(e, "toNodeId"), dependencyString(e, "fromNodeId")
			graph.incoming[to] = append(graph.incoming[to], from)
		}
	}
	seen := map[string]bool{}
	targets := []GenerationTarget{}
	for _, id := range ids {
		if seen[id] {
			continue
		}
		seen[id] = true
		n := nodes[id]
		kind := nodeGenerationKind(n)
		if n == nil || (kind != "image" && kind != "video" && kind != "audio") {
			return nil, InvalidArg("invalid_generation_node", "请使用当前画布的图片、视频或音频节点")
		}
		meta := dependencyMetadata(n)
		choice, err := domain.ResolveAssistantGenerationModel(kind, nodeSelectedModel(n))
		if err != nil {
			return nil, AsError(err)
		}
		if choice.ModelKey == "" || choice.KindMismatch {
			return nil, PreconditionFailed("generation_model_unavailable", "素材模型暂不可用，请重新选择", nil)
		}
		prompt := effectiveGenerationPrompt(meta)
		isVideoTranslation := kind == "video" && isVideoTranslationTarget(choice.ModelKey, meta)
		isAudioStemSeparation := kind == "audio" && isAudioStemSeparationTarget(choice.ModelKey, meta)
		if prompt == "" && !isVideoTranslation && !isAudioStemSeparation {
			return nil, InvalidArg("missing_prompt", "制作素材缺少提示词或旁白文本")
		}
		parameters := map[string]string{}
		for _, key := range []string{"size", "quality", "count", "transparentBackground", "seconds", "vquality", "generateAudio", "watermark", "videoWebSearch", "videoScenePreset", "audioVoice", "audioEmotion", "audioFormat", "audioSampleRate", "audioSpeed", "audioPitch", "audioVolume", "audioInstructions", "audioRefText", "audioLanguage", "videoStartFrameNodeId", "videoEndFrameNodeId", "videoMiddleFrameNodeId"} {
			if v, ok := meta[key]; ok && v != nil {
				text := fmt.Sprint(v)
				if key == "videoScenePreset" {
					text = strings.ToLower(strings.TrimSpace(text))
					if text == "" || text == "none" {
						continue
					}
				}
				parameters[key] = text
			}
		}
		if kind == "image" {
			model := choice.ModelKey
			if i := strings.LastIndex(model, "::"); i >= 0 {
				model = model[i+2:]
			}
			if family := providerpreset.SeedreamFamily(model); family != "" {
				for _, key := range []string{"seedreamMode", "seedreamMaxImages", "seedreamOutputFormat", "seedreamOptimize", "seedreamWatermark"} {
					if v, ok := meta[key]; ok && v != nil {
						parameters[key] = fmt.Sprint(v)
					}
				}
				maxImages, _ := strconv.Atoi(parameters["seedreamMaxImages"])
				modern := family == "5.5" || family == "pro" || family == "flash"
				if (!modern && parameters["seedreamMode"] == "layers") || (!modern && maxImages > 1) {
					return nil, InvalidArg("production_seedream_multiple_outputs", "当前 Seedream 型号暂不支持图层拆分或组图，请改用 Seedream 5.5 / 5.0 Pro / 5.0 Flash 或单张出图。")
				}
			}
			if err := validateModelGenerationParameters(domain, kind, choice.ModelKey, parameters); err != nil {
				return nil, err
			}
		}
		if kind == "audio" {
			sanitizeAudioParametersForModel(domain, choice.ModelKey, parameters)
		}
		var metadata map[string]any
		for _, key := range []string{"videoEditOperation", "videoOperation", "videoMiddleFrameTime", "videoReferenceOrder", "videoH3Options", "videoScenePreset", "returnLastFrame", "providerOptions", "audioOperation"} {
			if value, ok := meta[key]; ok && value != nil {
				if key == "videoScenePreset" {
					preset := strings.ToLower(strings.TrimSpace(fmt.Sprint(value)))
					if preset == "" || preset == "none" {
						continue
					}
					value = preset
				}
				if metadata == nil {
					metadata = map[string]any{}
				}
				metadata[key] = value
			}
		}
		if isVideoTranslation {
			if metadata == nil {
				metadata = map[string]any{}
			}
			metadata["videoOperation"] = "video_translation"
			targetLang := strings.TrimSpace(firstNonEmptyMetaString(meta, "videoTranslationTargetLanguage", "targetLanguage"))
			if targetLang == "" {
				return nil, InvalidArg("invalid_parameter", "视频翻译必须指定目标语言（videoTranslationTargetLanguage）")
			}
			metadata["targetLanguage"] = targetLang
			if enh := strings.TrimSpace(firstNonEmptyMetaString(meta, "videoTranslationDialogueEnhancement", "dialogueEnhancement")); enh != "" {
				metadata["dialogueEnhancement"] = enh
			}
			subText := strings.TrimSpace(firstNonEmptyMetaString(meta, "videoTranslationSubtitleText", "subtitleText"))
			rawGloss := meta["videoTranslationGlossaries"]
			if rawGloss == nil {
				rawGloss = meta["glossaries"]
			}
			glossItems, _ := rawGloss.([]any)
			if subText != "" && len(glossItems) > 0 {
				return nil, InvalidArg("invalid_parameter", "自定义字幕与术语表不能同时使用")
			}
			if subText != "" {
				metadata["subtitleText"] = subText
			}
			if len(glossItems) > 0 {
				metadata["glossaries"] = glossItems
			}
		}
		if kind == "audio" {
			existingOp := strings.TrimSpace(dependencyString(metadata, "audioOperation"))
			lowerModel := strings.ToLower(choice.ModelKey)
			if isAudioStemSeparation && existingOp == "" {
				if metadata == nil {
					metadata = map[string]any{}
				}
				metadata["audioOperation"] = "stem_separation"
			} else if (strings.Contains(lowerModel, "video-dubbing") || strings.Contains(lowerModel, "video_dubbing")) && existingOp == "" {
				if metadata == nil {
					metadata = map[string]any{}
				}
				metadata["audioOperation"] = "video_dubbing"
			}
		}
		if count := parameters["count"]; count != "" && count != "1" {
			return nil, InvalidArg("production_image_count", "整片制作请为每张图片建立独立节点")
		}
		rawRefs := graph.references(id, kind)
		orderedRefs := uniqueOrderedIDs(rawRefs)
		refs := make([]string, len(orderedRefs))
		copy(refs, orderedRefs)
		sort.Strings(refs)
		externalAssets, extErr := resolveNodeExternalAssets(n, scope)
		if extErr != nil {
			return nil, extErr
		}
		if err := validateTargetProviderAssets(domain, choice.ModelKey, orderedRefs, nodes, externalAssets); err != nil {
			return nil, err
		}
		if kind == "image" && strings.EqualFold(strings.TrimSpace(parameters["seedreamMode"]), "layers") {
			imgRefCount := 0
			for _, refID := range orderedRefs {
				if refNode := nodes[refID]; refNode != nil && nodeGenerationKind(refNode) == "image" {
					imgRefCount++
				}
			}
			for _, ext := range externalAssets {
				if strings.EqualFold(strings.TrimSpace(ext.Kind), "image") {
					imgRefCount++
				}
			}
			if imgRefCount != 1 {
				return nil, InvalidArg("production_seedream_layers_requires_source_image", "Seedream 图层拆分模式（layers）需要先连入 1 张源图（不能无图直接拆层）；请先生成或上传 1 张原图并连线到此节点。")
			}
		}
		if kind == "video" && !isVideoTranslation {
			var reconcileErr error
			metadata, reconcileErr = reconcileCanvasVideoTarget(domain, choice.ModelKey, orderedRefs, externalAssets, graph, meta, parameters, metadata)
			if reconcileErr != nil {
				return nil, reconcileErr
			}
		}
		boundVersions := collectUpstreamEntityVersionSnapshots(nodes, orderedRefs, domain, userID)
		targets = append(targets, GenerationTarget{NodeID: id, Title: dependencyString(n, "title"), Kind: kind, ModelKey: choice.ModelKey, Prompt: prompt, Parameters: parameters, Metadata: metadata, ReferenceNodeIDs: refs, ExternalAssets: externalAssets, BoundEntityVersions: boundVersions})
	}
	return targets, nil
}

func isVideoTranslationTarget(modelKey string, meta map[string]any) bool {
	if strings.EqualFold(strings.TrimSpace(dependencyString(meta, "videoEditOperation")), "video_translation") ||
		strings.EqualFold(strings.TrimSpace(dependencyString(meta, "videoOperation")), "video_translation") {
		return true
	}
	lower := strings.ToLower(strings.TrimSpace(modelKey))
	return strings.Contains(lower, "video-translation") || strings.Contains(lower, "video_translation")
}

func isAudioStemSeparationTarget(modelKey string, meta map[string]any) bool {
	if strings.EqualFold(strings.TrimSpace(dependencyString(meta, "audioOperation")), "stem_separation") {
		return true
	}
	lower := strings.ToLower(strings.TrimSpace(modelKey))
	return strings.Contains(lower, "stem-separation") || strings.Contains(lower, "stem_separation")
}

func firstNonEmptyMetaString(meta map[string]any, keys ...string) string {
	for _, key := range keys {
		if val := strings.TrimSpace(dependencyString(meta, key)); val != "" {
			return val
		}
	}
	return ""
}

func uniqueOrderedIDs(ids []string) []string {
	out := make([]string, 0, len(ids))
	seen := make(map[string]bool, len(ids))
	for _, id := range ids {
		if !seen[id] {
			seen[id] = true
			out = append(out, id)
		}
	}
	return out
}

func uniqueTargetIDs(ids []string) []string {
	out := []string{}
	for _, id := range ids {
		if len(out) == 0 || out[len(out)-1] != id {
			out = append(out, id)
		}
	}
	return out
}
