package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strings"
	"sync"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const (
	mcpTaskWaitDefaultTimeout = 60 * time.Second
	mcpTaskWaitMaxTimeout     = 90 * time.Second
	mcpTaskWaitChunkMax       = 25 * time.Second
	mcpWriteChainTTL          = 5 * time.Minute
	mcpMaxSeenOpIDs           = 256
)

// rebasableCanvasWrites mirrors agent-host/operation-bridge.mjs REBASABLE_WRITES:
// local canvas mutations whose parallel calls from the same read revision can
// safely rebase onto this session's own write-chain head. Full-document writes
// (canvas.document.commit / canvas.document.patch) and undo are never rebased.
var rebasableCanvasWrites = map[string]bool{
	"canvas.nodes.create":         true,
	"canvas.edge.create":          true,
	"canvas.node.update":          true,
	"canvas.node.configure":       true,
	"canvas.nodes.configure":      true,
	"canvas.node.move":            true,
	"canvas.video.extract_frames": true,
	"canvas.video.separate_audio": true,
	"canvas.video.add_label":      true,
	"canvas.video.split_shots":    true,
	"canvas.image.split_grid":     true,
	"canvas.media.upscale":        true,
	"canvas.video.smart_erase":    true,
	"canvas.script.rows.append":   true,
	"canvas.script.row.update":    true,
	"canvas.script.row.remove":    true,
}

type mcpWriteChain struct {
	start     int64
	head      int64
	updatedAt time.Time
}

type mcpSeenOp struct {
	requestedRev int64
	sentRev      int64
}

// mcpCanvasCoordinator serializes concurrent writes per canvas within an MCP
// session (respecting context cancellation) and safely rebases parallel local
// mutations from the same base revision onto this session's latest head while
// preserving exact payload hashes for idempotent operationId retries across
// timeouts/disconnects.
type mcpCanvasCoordinator struct {
	mu       sync.Mutex
	locks    map[string]chan struct{}
	chains   map[string]*mcpWriteChain
	seenOp   map[string]mcpSeenOp
	seenList []string
	now      func() time.Time
}

func newMCPCanvasCoordinator() *mcpCanvasCoordinator {
	return &mcpCanvasCoordinator{
		locks:  map[string]chan struct{}{},
		chains: map[string]*mcpWriteChain{},
		seenOp: map[string]mcpSeenOp{},
		now:    time.Now,
	}
}

func (co *mcpCanvasCoordinator) acquireCanvasLock(ctx context.Context, canvasID string) (func(), error) {
	co.mu.Lock()
	sem, ok := co.locks[canvasID]
	if !ok {
		sem = make(chan struct{}, 1)
		co.locks[canvasID] = sem
	}
	co.mu.Unlock()
	select {
	case sem <- struct{}{}:
		return func() { <-sem }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func seenOpKey(canvasID, opID, reqID string) string {
	return canvasID + "\x00" + opID + "\x00" + reqID
}

// prepareRevisionLocked resolves the expectedRevision to send and records
// seenOp BEFORE issuing the HTTP request so a timeout/EOF after server commit
// still replays with the exact same payload hash on retry.
func (co *mcpCanvasCoordinator) prepareRevisionLocked(canvasID, opID, reqID string, expectedRev int64) (sentRev int64, rebasedFrom int64, rebased bool, newlyRecorded bool) {
	if reqID != "" {
		if prev, ok := co.seenOp[seenOpKey(canvasID, opID, reqID)]; ok {
			if expectedRev == prev.requestedRev && prev.sentRev != expectedRev && rebasableCanvasWrites[opID] {
				return prev.sentRev, expectedRev, true, false
			}
			return expectedRev, 0, false, false
		}
	}
	sentRev = expectedRev
	if rebasableCanvasWrites[opID] {
		if chain := co.chains[canvasID]; chain != nil {
			if co.now().Sub(chain.updatedAt) > mcpWriteChainTTL {
				delete(co.chains, canvasID)
			} else if chain.start <= expectedRev && expectedRev < chain.head {
				sentRev = chain.head
				rebasedFrom = expectedRev
				rebased = true
			}
		}
	}
	if reqID != "" {
		co.recordSeenOpLocked(canvasID, opID, reqID, expectedRev, sentRev)
		newlyRecorded = true
	}
	return sentRev, rebasedFrom, rebased, newlyRecorded
}

func (co *mcpCanvasCoordinator) recordSeenOpLocked(canvasID, opID, reqID string, requestedRev, sentRev int64) {
	key := seenOpKey(canvasID, opID, reqID)
	if _, exists := co.seenOp[key]; exists {
		return
	}
	co.seenOp[key] = mcpSeenOp{requestedRev: requestedRev, sentRev: sentRev}
	co.seenList = append(co.seenList, key)
	for len(co.seenList) > mcpMaxSeenOpIDs {
		oldest := co.seenList[0]
		co.seenList = co.seenList[1:]
		delete(co.seenOp, oldest)
	}
}

func (co *mcpCanvasCoordinator) forgetSeenOpLocked(canvasID, opID, reqID string) {
	if reqID == "" {
		return
	}
	key := seenOpKey(canvasID, opID, reqID)
	if _, exists := co.seenOp[key]; !exists {
		return
	}
	delete(co.seenOp, key)
	for i, item := range co.seenList {
		if item == key {
			co.seenList = append(co.seenList[:i], co.seenList[i+1:]...)
			return
		}
	}
}

func isCanvasRevisionConflict(ce *cliError) bool {
	if ce == nil {
		return false
	}
	switch ce.reason {
	case "revision_conflict", "stale_revision", "stale_write", "canvas_changed_since_write":
		return true
	default:
		return false
	}
}

// isDefinitivePreCommitRejection reports whether err proves the backend
// rejected the call before committing an agent_op_records entry. Transport
// failures, timeouts, internal errors, operation_in_progress, and
// operation_id_reused* keep seenOp intact so retries preserve the payload hash.
func isDefinitivePreCommitRejection(err error) bool {
	var ce *cliError
	if !errors.As(err, &ce) || ce == nil {
		return false
	}
	if isCanvasRevisionConflict(ce) {
		return true
	}
	switch ce.reason {
	case "operation_in_progress", "operation_id_reused", "operation_id_reused_with_different_payload", "operation_superseded":
		return false
	}
	switch ce.code {
	case exitUsage, exitNotFound, exitPrecondition, exitForbidden, exitUnsupported, exitBadRequest:
		return true
	default:
		return false
	}
}

func (co *mcpCanvasCoordinator) recordWriteOutcome(canvasID, opID, reqID string, sentRev int64, hasExpected, newlyRecorded bool, newRev int64, replayed bool, callErr error) {
	co.mu.Lock()
	defer co.mu.Unlock()
	if callErr != nil {
		var ce *cliError
		if errors.As(callErr, &ce) && isCanvasRevisionConflict(ce) {
			delete(co.chains, canvasID)
		}
		if newlyRecorded && isDefinitivePreCommitRejection(callErr) {
			co.forgetSeenOpLocked(canvasID, opID, reqID)
		}
		return
	}
	if !rebasableCanvasWrites[opID] {
		delete(co.chains, canvasID)
		return
	}
	if !hasExpected || newRev <= sentRev {
		return
	}
	now := co.now()
	chain := co.chains[canvasID]
	if replayed {
		if chain != nil && now.Sub(chain.updatedAt) <= mcpWriteChainTTL && sentRev == chain.head {
			chain.head = newRev
			chain.updatedAt = now
		}
		return
	}
	if chain != nil && now.Sub(chain.updatedAt) <= mcpWriteChainTTL && sentRev == chain.head {
		chain.head = newRev
		chain.updatedAt = now
		return
	}
	co.chains[canvasID] = &mcpWriteChain{start: sentRev, head: newRev, updatedAt: now}
}

func (co *mcpCanvasCoordinator) clearChain(canvasID string) {
	if co == nil || strings.TrimSpace(canvasID) == "" {
		return
	}
	co.mu.Lock()
	delete(co.chains, strings.TrimSpace(canvasID))
	co.mu.Unlock()
}

func (co *mcpCanvasCoordinator) observeRead(canvasID string, raw json.RawMessage) {
	if co == nil || canvasID == "" {
		return
	}
	observedRev := extractCanvasRevisionFromRead(raw)
	if observedRev <= 0 {
		return
	}
	co.mu.Lock()
	defer co.mu.Unlock()
	if chain := co.chains[canvasID]; chain != nil && chain.head != observedRev {
		delete(co.chains, canvasID)
	}
}

type mcpRuntime struct {
	client      *client
	stager      *mcpMediaStager
	coordinator *mcpCanvasCoordinator
	taskChunk   time.Duration
	taskDefault time.Duration
	taskMax     time.Duration
	now         func() time.Time
}

func newMCPRuntime(c *client) *mcpRuntime {
	return &mcpRuntime{
		client:      c,
		stager:      newMCPMediaStager(maxStagedMediaFiles),
		coordinator: newMCPCanvasCoordinator(),
		taskChunk:   mcpTaskWaitChunkMax,
		taskDefault: mcpTaskWaitDefaultTimeout,
		taskMax:     mcpTaskWaitMaxTimeout,
		now:         time.Now,
	}
}

func (rt *mcpRuntime) Close() {
	if rt != nil && rt.stager != nil {
		rt.stager.Close()
	}
}

func (rt *mcpRuntime) callOp(ctx context.Context, req *mcp.CallToolRequest, op opDescriptor, reqID string, args map[string]any) (*mcp.CallToolResult, error) {
	if op.ID == "task.wait" {
		raw, err := rt.callTaskWait(ctx, req, args)
		if err != nil {
			return toolError(err), nil
		}
		return &mcp.CallToolResult{Content: opToolContent(raw, rt.stager)}, nil
	}

	canvasID, _ := args["canvasId"].(string)
	canvasID = strings.TrimSpace(canvasID)
	isCanvasWrite := !op.ReadOnly && strings.HasPrefix(op.ID, "canvas.") && canvasID != ""

	var sentRev int64
	var rebasedFrom int64
	var hasExpected bool
	var rebased bool
	var newlyRecorded bool

	if isCanvasWrite && rt.coordinator != nil {
		unlock, err := rt.coordinator.acquireCanvasLock(ctx, canvasID)
		if err != nil {
			return toolError(err), nil
		}
		defer unlock()

		if err := ctx.Err(); err != nil {
			return toolError(err), nil
		}
		if origRev, ok := parseJSONInt64(args["expectedRevision"]); ok {
			hasExpected = true
			rt.coordinator.mu.Lock()
			sentRev, rebasedFrom, rebased, newlyRecorded = rt.coordinator.prepareRevisionLocked(canvasID, op.ID, reqID, origRev)
			rt.coordinator.mu.Unlock()
			if rebased {
				args["expectedRevision"] = sentRev
			}
		}
	}

	encodedArgs, err := json.Marshal(args)
	if err != nil {
		if isCanvasWrite && rt.coordinator != nil && newlyRecorded {
			rt.coordinator.mu.Lock()
			rt.coordinator.forgetSeenOpLocked(canvasID, op.ID, reqID)
			rt.coordinator.mu.Unlock()
		}
		return toolError(&cliError{code: exitInternal, reason: "encode_failed", msg: err.Error()}), nil
	}
	raw, err := rt.client.callOpCtx(ctx, op.ID, reqID, encodedArgs)
	if isCanvasWrite && rt.coordinator != nil {
		newRev, replayed := extractWriteEnvelopeMeta(raw)
		rt.coordinator.recordWriteOutcome(canvasID, op.ID, reqID, sentRev, hasExpected, newlyRecorded, newRev, replayed, err)
	} else if err == nil && op.ID == "canvas.external.write.undo" && canvasID == "" && rt.coordinator != nil {
		rt.coordinator.clearChain(extractCanvasIDFromResult(raw))
	}
	if err != nil {
		return toolError(err), nil
	}
	if op.ReadOnly && (op.ID == "canvas.digest" || op.ID == "canvas.get" || op.ID == "canvas.nodes.get") && canvasID != "" && rt.coordinator != nil {
		rt.coordinator.observeRead(canvasID, raw)
	}
	if rebased {
		raw = annotateRebasedEnvelope(raw, rebasedFrom)
	}
	return &mcp.CallToolResult{Content: opToolContent(raw, rt.stager)}, nil
}

func (rt *mcpRuntime) callTaskWait(ctx context.Context, req *mcp.CallToolRequest, args map[string]any) (json.RawMessage, error) {
	timeout := rt.taskDefault
	if rawTimeout, provided := args["timeoutMs"]; provided && rawTimeout != nil {
		ms, ok := parseJSONInt64(rawTimeout)
		maxMs := rt.taskMax.Milliseconds()
		if !ok || ms < 0 || ms > maxMs {
			return nil, &cliError{
				code:   exitBadRequest,
				reason: "invalid_params",
				msg:    fmt.Sprintf("timeoutMs 必须是 0 到 %d 之间的整数毫秒", maxMs),
			}
		}
		timeout = time.Duration(ms) * time.Millisecond
	}
	start := rt.now()
	deadline := start.Add(timeout)

	var progressToken any
	if req != nil && req.Params != nil {
		progressToken = req.Params.GetProgressToken()
	}

	maxChunks := 1
	if timeout > 0 && rt.taskChunk > 0 {
		maxChunks = int(math.Ceil(float64(timeout)/float64(rt.taskChunk))) + 3
	}

	var lastRaw json.RawMessage
	for attempt := 0; attempt < maxChunks; attempt++ {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		chunk := timeout
		if timeout > 0 {
			remaining := deadline.Sub(rt.now())
			if remaining <= 0 {
				chunk = 0
			} else if remaining < rt.taskChunk {
				chunk = remaining
			} else {
				chunk = rt.taskChunk
			}
		}
		chunkArgs := make(map[string]any, len(args)+1)
		for k, v := range args {
			chunkArgs[k] = v
		}
		chunkArgs["timeoutMs"] = chunk.Milliseconds()
		encoded, err := json.Marshal(chunkArgs)
		if err != nil {
			return nil, &cliError{code: exitInternal, reason: "encode_failed", msg: err.Error()}
		}
		raw, err := rt.client.callOpCtx(ctx, "task.wait", "", encoded)
		if err != nil {
			return nil, err
		}
		lastRaw = raw
		pending, obsFailed, cancelled, summary := inspectTaskWaitResponse(raw)
		now := rt.now()
		if !pending || obsFailed || cancelled || timeout == 0 || attempt+1 >= maxChunks || !now.Before(deadline) || deadline.Sub(now) < 50*time.Millisecond {
			return raw, nil
		}
		if progressToken != nil && req != nil && req.Session != nil {
			elapsedSec := math.Round(now.Sub(start).Seconds()*10) / 10
			totalSec := math.Round(timeout.Seconds()*10) / 10
			msg := fmt.Sprintf("任务进行中（已等 %.0fs / %.0fs）", elapsedSec, totalSec)
			if summary != "" {
				msg = fmt.Sprintf("%s（已等 %.0fs / %.0fs）", summary, elapsedSec, totalSec)
			}
			_ = req.Session.NotifyProgress(ctx, &mcp.ProgressNotificationParams{
				ProgressToken: progressToken,
				Progress:      elapsedSec,
				Total:         totalSec,
				Message:       msg,
			})
		}
	}
	return lastRaw, nil
}

func inspectTaskWaitResponse(raw json.RawMessage) (pending, observationFailed, cancelled bool, summary string) {
	var env struct {
		Result struct {
			Pending           bool `json:"pending"`
			ObservationFailed bool `json:"observationFailed"`
			Cancelled         bool `json:"cancelled"`
			Tasks             []struct {
				State string `json:"state"`
			} `json:"tasks"`
		} `json:"result"`
	}
	if json.Unmarshal(raw, &env) != nil {
		return false, false, false, ""
	}
	done := 0
	for _, t := range env.Result.Tasks {
		if t.State == "completed" || t.State == "failed" {
			done++
		}
	}
	if len(env.Result.Tasks) > 0 {
		summary = fmt.Sprintf("等待任务中（%d/%d 已结束）", done, len(env.Result.Tasks))
	}
	return env.Result.Pending, env.Result.ObservationFailed, env.Result.Cancelled, summary
}

// mcpOpToolSpec enriches MCP tool descriptions and schema limits where the
// local MCP server extends backend HTTP defaults (such as chunked 90s task_wait
// with progress notifications and staged localFilePath for video clips).
func mcpOpToolSpec(op opDescriptor) (description string, schema json.RawMessage) {
	description = op.Summary
	schema = op.Params
	switch op.ID {
	case "task.wait":
		description = "等待生成或渲染任务完成（自动分段轮询并发送 MCP 进度通知，单次最长等 90 秒，默认 60 秒；任务结束立即返回，超时返回 pending 和原 taskId）"
		var parsed map[string]any
		if json.Unmarshal(op.Params, &parsed) == nil {
			if props, ok := parsed["properties"].(map[string]any); ok {
				if timeoutProp, ok := props["timeoutMs"].(map[string]any); ok {
					timeoutProp["maximum"] = int(mcpTaskWaitMaxTimeout.Milliseconds())
					timeoutProp["description"] = "最多等 90000 毫秒，默认 60000（按 25 秒分段向工作区轮询并在等待期间发送进度通知）"
				}
			}
			if encoded, err := json.Marshal(parsed); err == nil {
				schema = encoded
			}
		}
	case "media.inspect":
		description = op.Summary + "；mode=video 时会在返回中附带本机只读临时视频路径 localFilePath（会话退出自动清理），支持读本地视频的客户端可直接打开观看"
	}
	return description, schema
}

func parseJSONInt64(v any) (int64, bool) {
	switch n := v.(type) {
	case int:
		return int64(n), true
	case int64:
		return n, true
	case float64:
		if math.IsNaN(n) || math.IsInf(n, 0) || math.Trunc(n) != n {
			return 0, false
		}
		if n < math.MinInt64 || n >= float64(math.MaxInt64) {
			return 0, false
		}
		return int64(n), true
	case json.Number:
		parsed, err := n.Int64()
		if err != nil {
			return 0, false
		}
		return parsed, true
	default:
		return 0, false
	}
}

func extractWriteEnvelopeMeta(raw json.RawMessage) (revision int64, replayed bool) {
	var env struct {
		Revision int64 `json:"revision"`
		Replayed bool  `json:"replayed"`
	}
	if json.Unmarshal(raw, &env) != nil {
		return 0, false
	}
	return env.Revision, env.Replayed
}

func extractCanvasIDFromResult(raw json.RawMessage) string {
	var env struct {
		Result struct {
			CanvasID string `json:"canvasId"`
		} `json:"result"`
	}
	if json.Unmarshal(raw, &env) != nil {
		return ""
	}
	return strings.TrimSpace(env.Result.CanvasID)
}

func extractCanvasRevisionFromRead(raw json.RawMessage) int64 {
	var env struct {
		Result struct {
			Revision int64 `json:"revision"`
			Canvas   struct {
				Revision int64 `json:"revision"`
			} `json:"canvas"`
		} `json:"result"`
	}
	if json.Unmarshal(raw, &env) != nil {
		return 0
	}
	if env.Result.Revision > 0 {
		return env.Result.Revision
	}
	return env.Result.Canvas.Revision
}

func annotateRebasedEnvelope(raw json.RawMessage, fromRev int64) json.RawMessage {
	var env map[string]json.RawMessage
	if json.Unmarshal(raw, &env) != nil {
		return raw
	}
	encodedFrom, err := json.Marshal(fromRev)
	if err != nil {
		return raw
	}
	env["rebasedFromRevision"] = encodedFrom
	updated, err := json.Marshal(env)
	if err != nil {
		return raw
	}
	return updated
}
