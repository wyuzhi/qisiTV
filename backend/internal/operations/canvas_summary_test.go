package operations_test

import (
	"testing"

	"infinite-canvas/backend/internal/agentops"
	"infinite-canvas/backend/internal/operations"
)

func TestExternalCanvasWritesIncludeCanvasSummaryWhileAssistantAndReadsOmitIt(t *testing.T) {
	h := newHarness(t)
	agy := externalCaller("client-agy", "Antigravity")

	// 1) External canvas.nodes.create returns compact CanvasSummary
	createRes, err := h.execute(t, agy, "canvas.nodes.create", "ext-summary-create-1", map[string]any{
		"canvasId":         h.canvasID,
		"expectedRevision": h.revisionNow(t),
		"nodes": []map[string]any{
			{"title": "提示词", "type": "text", "prompt": "测试"},
			{"title": "参考图", "type": "image", "prompt": "测试图"},
		},
	})
	if err != nil {
		t.Fatalf("external create failed: %v", err)
	}
	if createRes.CanvasSummary == nil {
		t.Fatalf("expected CanvasSummary on external canvas write, got nil (res=%+v)", createRes)
	}
	if createRes.CanvasSummary.CanvasID != h.canvasID || createRes.CanvasSummary.Revision != createRes.Revision {
		t.Fatalf("summary canvasId/revision mismatch: summary=%+v res.rev=%d", createRes.CanvasSummary, createRes.Revision)
	}
	if createRes.CanvasSummary.NodeCount < 3 || createRes.CanvasSummary.CountsByType["text"] < 1 || createRes.CanvasSummary.CountsByType["image"] < 1 {
		t.Fatalf("unexpected create summary counts: %+v", createRes.CanvasSummary)
	}
	countAfterCreate := createRes.CanvasSummary.NodeCount

	// 2) External read-only canvas.digest omits CanvasSummary
	readRes, err := h.execute(t, agy, "canvas.digest", "", map[string]any{"canvasId": h.canvasID})
	if err != nil {
		t.Fatalf("external digest failed: %v", err)
	}
	if readRes.CanvasSummary != nil {
		t.Fatalf("read-only op must not attach CanvasSummary, got %+v", readRes.CanvasSummary)
	}

	// 3) External undo OMITTING optional canvasId still returns updated CanvasSummary
	undoRes, err := h.execute(t, agy, "canvas.external.write.undo", "ext-summary-undo-1", map[string]any{
		"writeOpId": "ext-summary-create-1",
	})
	if err != nil {
		t.Fatalf("external undo failed: %v", err)
	}
	if undoRes.CanvasSummary == nil || undoRes.CanvasSummary.CanvasID != h.canvasID || undoRes.CanvasSummary.NodeCount != countAfterCreate-2 {
		t.Fatalf("expected post-undo summary with canvasId=%s and %d nodes, got %+v", h.canvasID, countAfterCreate-2, undoRes.CanvasSummary)
	}

	// 4) Built-in assistant write omits CanvasSummary (assistant already receives <beeftv_studio>)
	asst := operations.AssistantCaller(&agentops.AssistantScope{CanvasID: h.canvasID, PermissionMode: "canvas"}, false)
	asstRes, err := h.execute(t, asst, "canvas.nodes.create", "asst-summary-create-1", map[string]any{
		"canvasId":         h.canvasID,
		"expectedRevision": h.revisionNow(t),
		"nodes":            []map[string]any{{"title": "内置节点", "type": "text", "prompt": "内部"}},
	})
	if err != nil {
		t.Fatalf("assistant create failed: %v", err)
	}
	if asstRes.CanvasSummary != nil {
		t.Fatalf("assistant write must omit CanvasSummary, got %+v", asstRes.CanvasSummary)
	}
}
