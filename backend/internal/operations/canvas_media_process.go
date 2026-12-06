package operations

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"math"
	"strings"
	"time"

	"gorm.io/gorm"

	"infinite-canvas/backend/internal/generation"
	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/topaz"
)

const (
	mediaProcessEstimateOnlyTimeout = 60 * time.Second
	mediaProcessPrecheckTimeout     = 20 * time.Second
	mediaProcessSubmitQuoteTimeout  = 25 * time.Second
	mediaProcessCreateTimeout       = 30 * time.Second
	mediaProcessCASAttempts         = 4
)

// MediaProcessor 暴露官方超分与视频智能擦除（去字幕/去水印/隐私打码）的报价与任务创建能力，
// 由组合根直接注入 *app.Service（无需在 app 层新增包装方法）。
type MediaProcessor interface {
	MediaUpscaleCapabilities(ctx context.Context) map[string]any
	EstimateMediaUpscale(ctx context.Context, user string, request topaz.Request) (map[string]any, error)
	CreateMediaUpscale(ctx context.Context, user string, request topaz.Request) (*model.Task, error)
	VideoSubtitleEraseCapabilities(ctx context.Context) map[string]any
	EstimateVideoSubtitleErase(ctx context.Context, user string, request generation.SubtitleEraseRequest) (map[string]any, error)
	CreateVideoSubtitleErase(ctx context.Context, user string, request generation.SubtitleEraseRequest) (*model.Task, error)
}

func registerCanvasMediaProcessOps(r *Registry) {
	registerCanvasMediaUpscaleOp(r)
	registerCanvasVideoSmartEraseOp(r)
}

func mediaProcessOpNameForMandateKind(kind string) string {
	switch strings.TrimSpace(kind) {
	case model.MandateKindMediaUpscale:
		return "canvas.media.upscale"
	case model.MandateKindMediaErase:
		return "canvas.video.smart_erase"
	default:
		return ""
	}
}

// mediaProcessTaskKey 派生长 41 字符、严格满足 task.ClientOperationID 字符集 [A-Za-z0-9:_-] 的稳定幂等键。
func mediaProcessTaskKey(opName, operationID string) string {
	sum := sha256.Sum256([]byte(strings.TrimSpace(opName) + ":" + strings.TrimSpace(operationID)))
	return "agent-op:" + hex.EncodeToString(sum[:16])
}

// mediaProcessDerivedIDs 基于 opName + operationID 生成确定性的结果节点与连线 ID，
// 保障崩溃重启后的重放不会在画布上制造重复占位节点或重复连线。
func mediaProcessDerivedIDs(prefix, opName, operationID string) (nodeID string, edgeID string) {
	sum := sha256.Sum256([]byte(strings.TrimSpace(opName) + ":derived:" + strings.TrimSpace(operationID)))
	suffix := hex.EncodeToString(sum[:8])
	return "node-" + prefix + "-" + suffix, "edge-" + prefix + "-" + suffix
}

func resolveMediaProcessSourceNode(
	ctx *Context,
	canvasID, nodeID string,
	allowedTypes ...string,
) (map[string]any, map[string]any, string, string, error) {
	rawDoc, err := ctx.Domain.UserCanvasProject(ctx.UserID, canvasID)
	if err != nil {
		return nil, nil, "", "", mapDomainError(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(rawDoc, &doc); err != nil {
		return nil, nil, "", "", newError(CodeInternal, "invalid_canvas", "画布内容无法解析", nil)
	}
	sourceNode := findDocNode(doc, nodeID)
	if sourceNode == nil {
		return nil, nil, "", "", NotFound("node_not_found", "找不到源节点: "+nodeID)
	}
	nodeType := strings.ToLower(strings.TrimSpace(digestString(sourceNode, "type")))
	matched := false
	for _, allowed := range allowedTypes {
		if nodeType == allowed {
			matched = true
			break
		}
	}
	if !matched {
		return nil, nil, "", "", InvalidArg("invalid_node_type", fmt.Sprintf("该操作仅支持 %s 节点，当前节点类型为 %s", strings.Join(allowedTypes, "/"), nodeType))
	}
	resourceID, err := resolvePrimaryMediaResourceID(ctx, canvasID, nodeID, sourceNode)
	if err != nil {
		return nil, nil, "", "", err
	}
	return doc, sourceNode, nodeType, resourceID, nil
}

func extractQuoteAmountCNY(quote map[string]any) float64 {
	if quote == nil {
		return 0
	}
	for _, key := range []string{"reservation", "estimatedCostCny", "amountCny", "estimatedCny", "priceCny", "costCny", "cost"} {
		if v, ok := quote[key]; ok {
			switch n := v.(type) {
			case float64:
				if !math.IsNaN(n) && !math.IsInf(n, 0) && n > 0 {
					return roundCNY(n)
				}
			case int:
				if n > 0 {
					return roundCNY(float64(n))
				}
			case int64:
				if n > 0 {
					return roundCNY(float64(n))
				}
			}
		}
	}
	return 0
}

// PrefetchPaidToolQuote 在开启 SQLite 事务之前为付费媒体处理工具做参数规范化、目标摘要计算与云端询价，
// 避免在数据库写锁内发起外部网络请求；若本调用已有匹配摘要的已批准记录，则跳过慢速外部询价。
func PrefetchPaidToolQuote(
	ctx context.Context,
	db *gorm.DB,
	domain Domain,
	processor MediaProcessor,
	userID string,
	req *ToolPrecheckRequest,
) {
	if req == nil || domain == nil {
		return
	}
	opName := strings.TrimSpace(req.OpName)
	if opName != "canvas.media.upscale" && opName != "canvas.video.smart_erase" {
		return
	}
	if ctx == nil {
		ctx = context.Background()
	}
	opCtx, cancel := context.WithTimeout(ctx, mediaProcessPrecheckTimeout)
	defer cancel()

	switch opName {
	case "canvas.media.upscale":
		req.PrefetchedQuote = prefetchMediaUpscaleQuote(opCtx, db, domain, processor, userID, req)
	case "canvas.video.smart_erase":
		req.PrefetchedQuote = prefetchVideoSmartEraseQuote(opCtx, db, domain, processor, userID, req)
	}
}

func hasMatchingApprovedToolCall(
	db *gorm.DB,
	userID, canvasID, turnID, callID, opName, nodeID, targetDigest string,
) bool {
	if db == nil || strings.TrimSpace(callID) == "" || strings.TrimSpace(targetDigest) == "" {
		return false
	}
	var nodeIDs []string
	if strings.TrimSpace(nodeID) != "" {
		nodeIDs = []string{strings.TrimSpace(nodeID)}
	}
	approved, err := LookupApprovedToolApprovalForCallInTx(db, userID, canvasID, turnID, callID, opName, nodeIDs, targetDigest)
	return err == nil && approved != nil
}

func canvasConnections(doc map[string]any) []any {
	conns, _ := doc["connections"].([]any)
	return conns
}

func buildMediaProcessPlaceholder(
	sourceNode map[string]any,
	_ map[string]any,
	resultNodeID, nodeType, title, taskType, processingLabel, clientOpID string,
	extraMeta map[string]any,
) map[string]any {
	srcPos, _ := sourceNode["position"].(map[string]any)
	srcX, _ := srcPos["x"].(float64)
	srcY, _ := srcPos["y"].(float64)
	width := 512.0
	height := 288.0
	if w, ok := sourceNode["width"].(float64); ok && w > 0 {
		width = w
	}
	if h, ok := sourceNode["height"].(float64); ok && h > 0 {
		height = h
	}
	posX, posY := derivedFramePosition(srcX, srcY, width, height, width, height, "last", 0)
	nowISO := time.Now().UTC().Format(time.RFC3339)
	meta := map[string]any{
		"status":                    "loading",
		"generationSubmissionState": "submitting",
		"processingLabel":           processingLabel,
		"taskType":                  taskType,
		"taskClientOperationId":     clientOpID,
		"derivedFromNodeId":         digestString(sourceNode, "id"),
		"generatedFromNodeId":       digestString(sourceNode, "id"),
	}
	for k, v := range extraMeta {
		meta[k] = v
	}
	return map[string]any{
		"id":        resultNodeID,
		"type":      nodeType,
		"title":     title,
		"position":  map[string]any{"x": posX, "y": posY},
		"width":     width,
		"height":    height,
		"createdAt": nowISO,
		"updatedAt": nowISO,
		"metadata":  meta,
	}
}

func commitMediaProcessNodeAdd(
	ctx *Context,
	canvasID string,
	expectedRevision int64,
	doc map[string]any,
	sourceNodeID string,
	newNode map[string]any,
	edgeID string,
) (int64, error) {
	resultNodeID := digestString(newNode, "id")
	// 崩溃重试的幂等保护：若确定性结果节点已存在则复用，避免产生重复占位节点。
	if findDocNode(doc, resultNodeID) != nil {
		return canvasRevision(doc), nil
	}
	nodes := append([]any(nil), canvasNodes(doc)...)
	nodes = append(nodes, newNode)
	doc["nodes"] = nodes
	connections := append([]any(nil), canvasConnections(doc)...)
	edgeExists := false
	for _, raw := range connections {
		if edge, ok := raw.(map[string]any); ok {
			if digestString(edge, "id") == edgeID ||
				(digestString(edge, "fromNodeId") == sourceNodeID && digestString(edge, "toNodeId") == resultNodeID) {
				edgeExists = true
				break
			}
		}
	}
	if !edgeExists {
		connections = append(connections, map[string]any{
			"id":         edgeID,
			"fromNodeId": sourceNodeID,
			"toNodeId":   resultNodeID,
		})
	}
	doc["connections"] = connections
	encoded, err := json.Marshal(doc)
	if err != nil {
		return 0, AsError(err)
	}
	summary, _, err := ctx.Domain.CommitUserCanvasDocument(ctx.UserID, canvasID, expectedRevision, encoded)
	if err != nil {
		return 0, mapDomainError(err)
	}
	return summary.Revision, nil
}

func commitMediaProcessTaskBind(ctx *Context, canvasID, resultNodeID, taskID, taskStatus string) (int64, error) {
	var lastErr error
	for attempt := 0; attempt < mediaProcessCASAttempts; attempt++ {
		rawDoc, err := ctx.Domain.UserCanvasProject(ctx.UserID, canvasID)
		if err != nil {
			return 0, mapDomainError(err)
		}
		var doc map[string]any
		if err := json.Unmarshal(rawDoc, &doc); err != nil {
			return 0, newError(CodeInternal, "invalid_canvas", "画布内容无法解析", nil)
		}
		rev := canvasRevision(doc)
		node := findDocNode(doc, resultNodeID)
		if node == nil {
			return rev, nil
		}
		meta, _ := node["metadata"].(map[string]any)
		if meta == nil {
			meta = map[string]any{}
			node["metadata"] = meta
		}
		meta["taskId"] = taskID
		meta["taskStatus"] = taskStatus
		delete(meta, "generationSubmissionState")
		node["updatedAt"] = time.Now().UTC().Format(time.RFC3339)
		encoded, err := json.Marshal(doc)
		if err != nil {
			return rev, AsError(err)
		}
		summary, _, commitErr := ctx.Domain.CommitUserCanvasDocument(ctx.UserID, canvasID, rev, encoded)
		if commitErr == nil {
			return summary.Revision, nil
		}
		opErr := AsError(mapDomainError(commitErr))
		lastErr = opErr
		if opErr.Code != CodeConflict {
			return rev, opErr
		}
	}
	return 0, lastErr
}

func cleanupMediaProcessPlaceholder(ctx *Context, canvasID, resultNodeID, edgeID string) {
	for attempt := 0; attempt < mediaProcessCASAttempts; attempt++ {
		rawDoc, err := ctx.Domain.UserCanvasProject(ctx.UserID, canvasID)
		if err != nil {
			return
		}
		var doc map[string]any
		if err := json.Unmarshal(rawDoc, &doc); err != nil {
			return
		}
		rev := canvasRevision(doc)
		nodes := canvasNodes(doc)
		keptNodes := make([]any, 0, len(nodes))
		removed := false
		for _, raw := range nodes {
			if n, ok := raw.(map[string]any); ok && digestString(n, "id") == resultNodeID {
				removed = true
				continue
			}
			keptNodes = append(keptNodes, raw)
		}
		if !removed {
			return
		}
		conns := canvasConnections(doc)
		keptConns := make([]any, 0, len(conns))
		for _, raw := range conns {
			if e, ok := raw.(map[string]any); ok && (digestString(e, "id") == edgeID || digestString(e, "toNodeId") == resultNodeID) {
				continue
			}
			keptConns = append(keptConns, raw)
		}
		doc["nodes"] = keptNodes
		doc["connections"] = keptConns
		encoded, err := json.Marshal(doc)
		if err != nil {
			return
		}
		_, _, commitErr := ctx.Domain.CommitUserCanvasDocument(ctx.UserID, canvasID, rev, encoded)
		if commitErr == nil {
			return
		}
		if AsError(mapDomainError(commitErr)).Code != CodeConflict {
			return
		}
	}
}

type paidMediaProcessSpec struct {
	OpName           string
	MandateKind      string
	DerivedPrefix    string
	CanvasID         string
	SourceNodeID     string
	ResourceID       string
	ExpectedRevision *int64
	Doc              map[string]any
	SourceNode       map[string]any
	ResultNodeType   string
	ResultTitle      string
	TaskType         string
	ProcessingLabel  string
	TargetDigest     string
	ExtraMeta        map[string]any
	Estimate         func(ctx context.Context) (map[string]any, error)
	CreateTask       func(ctx context.Context, resultNodeID, clientOpID string) (*model.Task, error)
	ExtraResult      map[string]any
}

// executePaidMediaProcess 统一编排付费媒体处理（超分 / 智能擦除）的完整提交生命周期：
// 预检画布版本 -> 询价（fail-closed）-> 复验回合开启 -> 外部护栏/内置助手预算授权 -> 确定性占位节点提交 -> 云端任务创建 -> 绑定与即时对账 -> 异常回收。
func executePaidMediaProcess(ctx *Context, spec paidMediaProcessSpec) (map[string]any, error) {
	if spec.ExpectedRevision == nil {
		return nil, InvalidArg("missing_expected_revision", "提交任务会创建结果节点，必须传入当前画布 expectedRevision（仅询价请传 estimateOnly: true）")
	}
	if currentRev := canvasRevision(spec.Doc); currentRev != *spec.ExpectedRevision {
		return nil, Conflict("revision_conflict", fmt.Sprintf("画布版本已更新（当前 %d，传入 %d），请刷新后重试", currentRev, *spec.ExpectedRevision), map[string]any{
			"currentRevision":  currentRev,
			"expectedRevision": *spec.ExpectedRevision,
		})
	}

	estCtx, cancelEst := context.WithTimeout(ctx.Context, mediaProcessSubmitQuoteTimeout)
	quote, quoteErr := spec.Estimate(estCtx)
	cancelEst()
	if quoteErr != nil {
		return nil, mapDomainError(quoteErr)
	}
	quotedCNY := extractQuoteAmountCNY(quote)

	// 询价最多耗时 25s；在申请付费许可前复验助手回合仍处于开启状态，防止已取消回合扣费提交。
	if err := verifyTurnOpenBeforeDeriveCommit(ctx, spec.CanvasID); err != nil {
		return nil, err
	}
	// 同步复检当前画布版本未被并发修改，避免在过期版本上白白消费单次审批。
	if latestRaw, latestErr := ctx.Domain.UserCanvasProject(ctx.UserID, spec.CanvasID); latestErr == nil {
		var latestDoc map[string]any
		if json.Unmarshal(latestRaw, &latestDoc) == nil {
			if latestRev := canvasRevision(latestDoc); latestRev != *spec.ExpectedRevision {
				return nil, Conflict("revision_conflict", fmt.Sprintf("画布在询价期间已变化（当前 %d，传入 %d），请重新读取后提交", latestRev, *spec.ExpectedRevision), map[string]any{
					"currentRevision":  latestRev,
					"expectedRevision": *spec.ExpectedRevision,
				})
			}
		}
	}

	var externalEstimated *float64
	var releaseExternalInFlight func()
	if ctx.Caller.Kind == CallerExternal {
		est, release, guardErr := ReserveExternalQuotedPaidGuardrail(ctx.DB(), ctx.UserID, ctx.Caller, quotedCNY, time.Now())
		if guardErr != nil {
			return nil, guardErr
		}
		externalEstimated = est
		releaseExternalInFlight = release
		defer func() {
			if releaseExternalInFlight != nil {
				releaseExternalInFlight()
			}
		}()
	}

	var permit *paidAsyncPermit
	if ctx.Caller.Kind == CallerAssistant {
		var err error
		permit, err = acquirePaidAsyncMediaPermit(
			ctx,
			spec.CanvasID,
			spec.MandateKind,
			spec.OpName,
			spec.SourceNodeID,
			spec.TargetDigest,
			quotedCNY,
		)
		if err != nil {
			return nil, err
		}
	}

	resultNodeID, edgeID := mediaProcessDerivedIDs(spec.DerivedPrefix, spec.OpName, ctx.OperationID)
	clientOpID := mediaProcessTaskKey(spec.OpName, ctx.OperationID)
	newNode := buildMediaProcessPlaceholder(
		spec.SourceNode,
		spec.Doc,
		resultNodeID,
		spec.ResultNodeType,
		spec.ResultTitle,
		spec.TaskType,
		spec.ProcessingLabel,
		clientOpID,
		spec.ExtraMeta,
	)
	committedRev, err := commitMediaProcessNodeAdd(ctx, spec.CanvasID, *spec.ExpectedRevision, spec.Doc, spec.SourceNodeID, newNode, edgeID)
	if err != nil {
		if permit != nil {
			if relErr := permit.Release(); relErr != nil {
				log.Printf("media_process release permit after canvas commit err: %v", relErr)
			}
		}
		return nil, err
	}

	createCtx, cancelCreate := context.WithTimeout(ctx.Context, mediaProcessCreateTimeout)
	task, createErr := spec.CreateTask(createCtx, resultNodeID, clientOpID)
	cancelCreate()
	if createErr != nil {
		if permit != nil {
			if relErr := permit.Release(); relErr != nil {
				log.Printf("media_process release permit after create err: %v", relErr)
			}
		}
		cleanupMediaProcessPlaceholder(ctx, spec.CanvasID, resultNodeID, edgeID)
		return nil, mapDomainError(createErr)
	}

	if permit != nil {
		if bindErr := permit.BindTask(task.ID); bindErr != nil {
			log.Printf("media_process bind reservation task=%s err: %v", task.ID, bindErr)
		}
	}
	if nextRev, bindErr := commitMediaProcessTaskBind(ctx, spec.CanvasID, resultNodeID, task.ID, string(task.Status)); bindErr == nil && nextRev > 0 {
		committedRev = nextRev
	} else if bindErr != nil {
		log.Printf("media_process bind canvas node=%s task=%s err: %v", resultNodeID, task.ID, bindErr)
	}

	out := map[string]any{
		"canvasId":   spec.CanvasID,
		"revision":   committedRev,
		"nodeId":     resultNodeID,
		"nodeIds":    []string{resultNodeID},
		"edgeId":     edgeID,
		"taskId":     task.ID,
		"status":     string(task.Status),
		"resourceId": spec.ResourceID,
		"note":       "任务已提交并绑定到新结果节点；内置助手将自动等待结果落到画布，外部 MCP/CLI 可用 task.wait 等待完成",
	}
	for k, v := range spec.ExtraResult {
		out[k] = v
	}
	if quotedCNY > 0 {
		out["estimatedCny"] = quotedCNY
	} else if externalEstimated != nil && *externalEstimated > 0 {
		out["estimatedCny"] = *externalEstimated
	}
	if permit != nil && permit.mandateID != "" {
		out["mandateId"] = permit.mandateID
	}
	return out, nil
}
