package operations_test

import (
	"encoding/json"
	"fmt"
	"reflect"
	"strings"
	"testing"

	"infinite-canvas/backend/internal/operations"
)

func editDocument(t *testing.T, h *harness) map[string]any {
	t.Helper()
	raw, err := h.service.UserCanvasProject(h.userID, h.canvasID)
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	return doc
}

func TestCanvasMovePreservesContentAndRejectsStaleOrMissingCoordinates(t *testing.T) {
	h := newHarness(t)
	before := editDocument(t, h)
	params := map[string]any{"canvasId": h.canvasID, "nodeId": "n1", "expectedRevision": h.revisionNow(t), "position": map[string]any{"x": 0, "y": -45}}
	first, err := h.execute(t, operations.ExternalCaller(false), "canvas.node.move", "move-once", params)
	if err != nil {
		t.Fatal(err)
	}
	after := editDocument(t, h)
	oldNode := before["nodes"].([]any)[0].(map[string]any)
	newNode := after["nodes"].([]any)[0].(map[string]any)
	if !reflect.DeepEqual(newNode["position"], map[string]any{"x": float64(0), "y": float64(-45)}) {
		t.Fatalf("position: %v", newNode)
	}
	delete(oldNode, "position")
	delete(newNode, "position")
	if !reflect.DeepEqual(oldNode, newNode) {
		t.Fatalf("move changed content: before=%v after=%v", oldNode, newNode)
	}
	replay, err := h.execute(t, operations.ExternalCaller(false), "canvas.node.move", "move-once", params)
	if err != nil || !replay.Replayed || replay.Revision != first.Revision {
		t.Fatalf("replay=%+v err=%v", replay, err)
	}
	if _, err := h.execute(t, operations.ExternalCaller(false), "canvas.node.move", "stale-move", params); err == nil {
		t.Fatal("stale move accepted")
	}
	for i, position := range []map[string]any{{"x": 2}, {"x": 2, "y": 1e8}} {
		params["position"] = position
		params["expectedRevision"] = h.revisionNow(t)
		if _, err := h.execute(t, operations.ExternalCaller(false), "canvas.node.move", []string{"missing-y", "out-of-range"}[i], params); err == nil {
			t.Fatal("invalid position accepted")
		}
	}
}

func TestCanvasDeleteRemovesOnlyTargetAndConnectedEdges(t *testing.T) {
	h := newHarness(t)
	_, err := h.execute(t, operations.ExternalCaller(false), "canvas.edge.create", "edge-for-delete", map[string]any{"canvasId": h.canvasID, "fromNodeId": "n1", "toNodeId": "n2", "expectedRevision": h.revisionNow(t)})
	if err != nil {
		t.Fatal(err)
	}
	before := editDocument(t, h)
	params := map[string]any{"canvasId": h.canvasID, "nodeId": "n1", "expectedRevision": h.revisionNow(t)}
	result, err := h.execute(t, operations.ExternalCaller(false), "canvas.node.delete", "delete-once", params)
	if err != nil {
		t.Fatal(err)
	}
	after := editDocument(t, h)
	nodes := after["nodes"].([]any)
	if len(nodes) != 1 || !reflect.DeepEqual(nodes[0], before["nodes"].([]any)[1]) || len(after["connections"].([]any)) != 0 {
		t.Fatalf("delete damaged other node: %v", after)
	}
	replay, err := h.execute(t, operations.ExternalCaller(false), "canvas.node.delete", "delete-once", params)
	if err != nil || !replay.Replayed || replay.Revision != result.Revision {
		t.Fatalf("replay=%+v err=%v", replay, err)
	}
	params["nodeId"] = "foreign-node"
	params["expectedRevision"] = h.revisionNow(t)
	if _, err := h.execute(t, operations.ExternalCaller(false), "canvas.node.delete", "foreign-delete", params); err == nil {
		t.Fatal("foreign node accepted")
	}
	if !reflect.DeepEqual(after, editDocument(t, h)) {
		t.Fatal("failed delete changed document")
	}
}

func TestCanvasEdgeDeletePreservesBothNodesAndReadOnlyDeniesWrites(t *testing.T) {
	h := newHarness(t)
	created, err := h.execute(t, operations.ExternalCaller(false), "canvas.edge.create", "edge-for-unlink", map[string]any{"canvasId": h.canvasID, "fromNodeId": "n1", "toNodeId": "n2", "expectedRevision": h.revisionNow(t)})
	if err != nil {
		t.Fatal(err)
	}
	edgeID := created.Result.(map[string]any)["edgeId"]
	before := editDocument(t, h)
	params := map[string]any{"canvasId": h.canvasID, "edgeId": edgeID, "expectedRevision": h.revisionNow(t)}
	if _, err := h.execute(t, operations.ExternalCaller(true), "canvas.edge.delete", "readonly-unlink", params); err == nil {
		t.Fatal("readonly write accepted")
	}
	if _, err := h.execute(t, operations.ExternalCaller(false), "canvas.edge.delete", "unlink", params); err != nil {
		t.Fatal(err)
	}
	after := editDocument(t, h)
	if len(after["connections"].([]any)) != 0 || !reflect.DeepEqual(before["nodes"], after["nodes"]) {
		t.Fatalf("unlink damaged nodes: %v", after)
	}
}

func TestCanvasNodesCreateAcceptsLargeBatch(t *testing.T) {
	h := newHarness(t)
	before := h.revisionNow(t)
	nodes := make([]map[string]any, 0, 40)
	for i := 1; i <= 40; i++ {
		nodes = append(nodes, map[string]any{
			"type":  "image",
			"title": fmt.Sprintf("批量图 %d", i),
		})
	}
	res, err := h.execute(t, h.assistant(), "canvas.nodes.create", "create-40", map[string]any{
		"canvasId":         h.canvasID,
		"expectedRevision": before,
		"nodes":            nodes,
	})
	if err != nil {
		t.Fatalf("一次创建 40 个节点应成功: %v", err)
	}
	if res.Revision != before+1 {
		t.Fatalf("批量创建应只推进一次版本: got %d want %d", res.Revision, before+1)
	}
	payload, _ := res.Result.(map[string]any)
	created, _ := payload["created"].([]any)
	if len(created) != 40 {
		t.Fatalf("应返回 40 个新建节点，得到 %d", len(created))
	}
}

func TestCanvasNodesCreateDuplicateTitleReturnsDistinctReasonWithoutStaleRevision(t *testing.T) {
	h := newHarness(t)
	first, err := h.execute(t, h.assistant(), "canvas.nodes.create", "create-b-initial", map[string]any{
		"canvasId":         h.canvasID,
		"expectedRevision": h.revisionNow(t),
		"nodes":            []map[string]any{{"type": "video", "title": "镜头 B · 视频"}},
	})
	if err != nil {
		t.Fatalf("首次创建节点应成功: %v", err)
	}

	// 使用最新 revision 再次创建同名节点：必须返回 duplicate_node_title，不能误映成 stale_revision。
	_, err = h.execute(t, h.assistant(), "canvas.nodes.create", "create-b-dup", map[string]any{
		"canvasId":         h.canvasID,
		"expectedRevision": first.Revision,
		"nodes":            []map[string]any{{"type": "video", "title": "镜头 B · 视频"}},
	})
	dupErr := opErr(t, err)
	if dupErr.Code != operations.CodeConflict {
		t.Fatalf("重名冲突 code 应为 conflict，得到 %+v", dupErr)
	}
	if dupErr.Reason != "duplicate_node_title" {
		t.Fatalf("重名冲突 reason 应为 duplicate_node_title，不能误报为 stale_revision，得到 %+v", dupErr)
	}
	if !strings.Contains(dupErr.Message, "标题已存在") || !strings.Contains(dupErr.Message, "镜头 B · 视频") {
		t.Fatalf("重名冲突应保留原始标题提示，得到 %+v", dupErr)
	}
	if dupErr.Details != nil {
		t.Fatalf("重名冲突不应附带 stale_revision 的详情: %+v", dupErr.Details)
	}

	// 同一个 revision 换新标题应立即成功，证明画布版本并未漂移。
	renamed, err := h.execute(t, h.assistant(), "canvas.nodes.create", "create-b-renamed", map[string]any{
		"canvasId":         h.canvasID,
		"expectedRevision": first.Revision,
		"nodes":            []map[string]any{{"type": "video", "title": "镜头 B2 · 视频"}},
	})
	if err != nil {
		t.Fatalf("同 revision 换新标题创建应成功: %v", err)
	}
	if renamed.Revision != first.Revision+1 {
		t.Fatalf("换名创建后 revision = %d, want %d", renamed.Revision, first.Revision+1)
	}

	// 真正的旧 revision 写入仍返回 stale_revision（包括 canvas.nodes.create 与幂等已存在连线路径）。
	_, err = h.execute(t, h.assistant(), "canvas.nodes.create", "create-stale-rev", map[string]any{
		"canvasId":         h.canvasID,
		"expectedRevision": first.Revision,
		"nodes":            []map[string]any{{"type": "video", "title": "镜头 C · 视频"}},
	})
	staleErr := opErr(t, err)
	if staleErr.Code != operations.CodeConflict || staleErr.Reason != "stale_revision" {
		t.Fatalf("真正陈旧 revision 应返回 stale_revision，得到 %+v", staleErr)
	}

	edgeRes, err := h.execute(t, h.assistant(), "canvas.edge.create", "edge-initial", map[string]any{
		"canvasId":         h.canvasID,
		"fromNodeId":       "n1",
		"toNodeId":         "n2",
		"expectedRevision": renamed.Revision,
	})
	if err != nil {
		t.Fatalf("建立初始连线应成功: %v", err)
	}
	_, err = h.execute(t, h.assistant(), "canvas.edge.create", "edge-existing-stale", map[string]any{
		"canvasId":         h.canvasID,
		"fromNodeId":       "n1",
		"toNodeId":         "n2",
		"expectedRevision": edgeRes.Revision - 1,
	})
	edgeStaleErr := opErr(t, err)
	if edgeStaleErr.Code != operations.CodeConflict || edgeStaleErr.Reason != "stale_revision" {
		t.Fatalf("已存在连线路径遇到陈旧 revision 应返回 stale_revision，得到 %+v", edgeStaleErr)
	}
}
