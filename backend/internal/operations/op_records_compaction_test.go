package operations_test

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"infinite-canvas/backend/internal/app"
	"infinite-canvas/backend/internal/database"
	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/operations"
	"infinite-canvas/backend/internal/repository"
	localtask "infinite-canvas/backend/internal/task"
)

func TestCompactOpStorageKeepsLiveResponseAndReplaysCleanly(t *testing.T) {
	h := newHarness(t)

	// Make canvas large enough (> 80 KB) so stored vs live size difference is unmistakable.
	largeText := strings.Repeat("剧情描述片段", 2000)
	nodes := []any{
		map[string]any{"id": "n1", "type": "text", "title": "镜头1", "position": map[string]any{"x": 0, "y": 0}, "width": 200, "height": 120,
			"metadata": map[string]any{"content": largeText, "status": "success"}},
		map[string]any{"id": "n2", "type": "text", "title": "镜头2", "position": map[string]any{"x": 300, "y": 0}, "width": 200, "height": 120,
			"metadata": map[string]any{"content": largeText, "status": "success"}},
	}
	for i := 3; i <= 12; i++ {
		nodes = append(nodes, map[string]any{
			"id": fmt.Sprintf("n%d", i), "type": "text", "title": fmt.Sprintf("镜头%d", i),
			"position": map[string]any{"x": float64(i * 100), "y": 0}, "width": 200, "height": 120,
			"metadata": map[string]any{"content": largeText, "status": "success"},
		})
	}
	seedDoc := map[string]any{"id": h.canvasID, "title": "大画布测试", "nodes": nodes, "connections": []any{}}
	committed, err := h.execute(t, operations.ManualCaller(false), "canvas.document.commit", "seed-large-canvas", map[string]any{
		"canvasId": h.canvasID, "expectedRevision": h.revisionNow(t), "document": seedDoc,
	})
	if err != nil {
		t.Fatalf("seed large canvas: %v", err)
	}

	// 1. canvas.task.bind: live response has full canvas, stored receipt omits canvas, replay re-projects live canvas.
	task := h.seedReadyCanvasImageTask(t, "task-compact-bind", "node-compact-bind", "精简绑定节点", 10, 20)
	bindOpID := localtask.AttachNodeEffectKey(task.ID, "node-compact-bind", 0)
	bindLive, err := h.bindTask(t, task.ID, "node-compact-bind", 0)
	if err != nil {
		t.Fatalf("canvas.task.bind: %v", err)
	}
	liveBindPayload, _ := bindLive.Result.(map[string]any)
	if liveBindPayload["canvas"] == nil {
		t.Fatal("live canvas.task.bind response missing canvas")
	}
	if liveBindPayload["bindingStatus"] != "bound" {
		t.Fatalf("live bindingStatus = %v, want bound", liveBindPayload["bindingStatus"])
	}
	var bindRec model.AgentOpRecord
	if err := h.service.Database().Where("user_id = ? AND op_id = ?", h.userID, bindOpID).First(&bindRec).Error; err != nil {
		t.Fatalf("load bind op record: %v", err)
	}
	if len(bindRec.ResultJSON) > 8*1024 {
		t.Fatalf("stored canvas.task.bind result_json too large: %d bytes", len(bindRec.ResultJSON))
	}
	var storedBind map[string]any
	if err := json.Unmarshal([]byte(bindRec.ResultJSON), &storedBind); err != nil {
		t.Fatalf("unmarshal stored bind: %v", err)
	}
	if _, hasCanvas := storedBind["canvas"]; hasCanvas {
		t.Fatal("stored canvas.task.bind receipt must omit canvas")
	}
	for _, requiredKey := range []string{"applied", "canvasId", "nodeId", "taskId", "bindingStatus", "revision", "content", "assetId"} {
		if _, ok := storedBind[requiredKey]; !ok {
			t.Fatalf("stored canvas.task.bind receipt missing %q: %+v", requiredKey, storedBind)
		}
	}
	bindReplay, err := h.bindTask(t, task.ID, "node-compact-bind", 0)
	if err != nil || !bindReplay.Replayed {
		t.Fatalf("bind replay = %+v err=%v", bindReplay, err)
	}
	replayBindPayload, _ := bindReplay.Result.(map[string]any)
	if replayBindPayload["canvas"] == nil {
		t.Fatal("replayed canvas.task.bind response missing projected live canvas")
	}

	// 2. canvas.document.patch: live response has full document, stored receipt omits document,
	// replay re-projects live document when serverAdvanced is true.
	baseRev := h.revisionNow(t)
	if _, err := h.execute(t, h.assistant(), "canvas.node.update", "assistant-advance-for-patch", map[string]any{
		"canvasId": h.canvasID, "expectedRevision": baseRev, "nodeId": "n1",
		"patch": map[string]any{"title": "助手先改镜头1"},
	}); err != nil {
		t.Fatalf("assistant update: %v", err)
	}
	patchParams := map[string]any{
		"canvasId":     h.canvasID,
		"baseRevision": baseRev,
		"upsertNodes": []any{
			map[string]any{"id": "n2", "type": "text", "title": "前端改镜头2", "position": map[string]any{"x": 320, "y": 20}, "width": 200, "height": 120,
				"metadata": map[string]any{"content": "compact-n2", "status": "success"}},
		},
	}
	patchLive, err := h.execute(t, operations.ManualCaller(false), "canvas.document.patch", "compact-patch-1", patchParams)
	if err != nil {
		t.Fatalf("canvas.document.patch: %v", err)
	}
	patchLiveMap, _ := patchLive.Result.(map[string]any)
	if patchLiveMap["serverAdvanced"] != true || patchLiveMap["document"] == nil {
		t.Fatalf("live canvas.document.patch missing serverAdvanced/document: hasDoc=%v", patchLiveMap["document"] != nil)
	}
	var patchRec model.AgentOpRecord
	if err := h.service.Database().Where("user_id = ? AND op_id = ?", h.userID, "compact-patch-1").First(&patchRec).Error; err != nil {
		t.Fatalf("load patch op record: %v", err)
	}
	if len(patchRec.ResultJSON) > 2*1024 {
		t.Fatalf("stored canvas.document.patch result_json too large: %d bytes", len(patchRec.ResultJSON))
	}
	var storedPatch map[string]any
	if err := json.Unmarshal([]byte(patchRec.ResultJSON), &storedPatch); err != nil {
		t.Fatalf("unmarshal stored patch: %v", err)
	}
	if _, hasDoc := storedPatch["document"]; hasDoc {
		t.Fatal("stored canvas.document.patch receipt must omit document")
	}
	patchReplay, err := h.execute(t, operations.ManualCaller(false), "canvas.document.patch", "compact-patch-1", patchParams)
	if err != nil || !patchReplay.Replayed || patchReplay.Revision != patchLive.Revision {
		t.Fatalf("patch replay = %+v err=%v", patchReplay, err)
	}
	patchReplayMap, _ := patchReplay.Result.(map[string]any)
	if patchReplayMap["document"] == nil {
		t.Fatal("replayed canvas.document.patch with serverAdvanced=true must re-project live document")
	}

	// Non-advanced patch (no concurrent advance or media preservation) stays compact on both live and replay.
	freshPatchParams := map[string]any{
		"canvasId":     h.canvasID,
		"baseRevision": h.revisionNow(t),
		"upsertNodes": []any{
			map[string]any{"id": "n2", "type": "text", "title": "无冲突修改镜头2", "position": map[string]any{"x": 330, "y": 25}, "width": 200, "height": 120,
				"metadata": map[string]any{"content": "compact-n2-v2", "status": "success"}},
		},
	}
	freshPatch, err := h.execute(t, operations.ManualCaller(false), "canvas.document.patch", "compact-patch-2", freshPatchParams)
	if err != nil {
		t.Fatalf("fresh patch: %v", err)
	}
	if freshMap, _ := freshPatch.Result.(map[string]any); freshMap["serverAdvanced"] != false || freshMap["document"] != nil {
		t.Fatalf("non-advanced canvas.document.patch should not attach document, got %+v", freshMap)
	}
	freshReplay, err := h.execute(t, operations.ManualCaller(false), "canvas.document.patch", "compact-patch-2", freshPatchParams)
	if err != nil || !freshReplay.Replayed || freshReplay.Revision != freshPatch.Revision {
		t.Fatalf("fresh patch replay = %+v err=%v", freshReplay, err)
	}
	if freshReplayMap, _ := freshReplay.Result.(map[string]any); freshReplayMap["document"] != nil {
		t.Fatalf("non-advanced replay should not attach document, got %+v", freshReplayMap)
	}

	// 3. conversation.message.attach: live response has full conversation, stored omits conversation, replay re-projects.
	msgTask := h.seedReadyMessageImageTask(t, "task-compact-msg", "conv-compact", "msg-compact")
	// Add a bulky filler message so the conversation document is large.
	convDoc := h.conversationDocument(t, "conv-compact")
	msgs, _ := convDoc["messages"].([]any)
	msgs = append(msgs, map[string]any{"id": "filler", "role": "assistant", "content": largeText, "mode": "text"})
	convDoc["messages"] = msgs
	rawConv, _ := json.Marshal(convDoc)
	if _, err := h.conversations().Put(h.userID, "conv-compact", h.conversationRevision(t, "conv-compact"), rawConv); err != nil {
		t.Fatalf("update conversation: %v", err)
	}

	attachOpID := localtask.AttachMessageEffectKey(msgTask.ID, "msg-compact", 0)
	attachLive, err := h.attachMessage(t, "conv-compact", msgTask.ID, "msg-compact", 0)
	if err != nil {
		t.Fatalf("conversation.message.attach: %v", err)
	}
	attachLiveMap, _ := attachLive.Result.(map[string]any)
	if attachLiveMap["conversation"] == nil || attachLiveMap["message"] == nil {
		t.Fatal("live conversation.message.attach response missing conversation/message")
	}
	var attachRec model.AgentOpRecord
	if err := h.service.Database().Where("user_id = ? AND op_id = ?", h.userID, attachOpID).First(&attachRec).Error; err != nil {
		t.Fatalf("load attach op record: %v", err)
	}
	if len(attachRec.ResultJSON) > 8*1024 {
		t.Fatalf("stored conversation.message.attach result_json too large: %d bytes", len(attachRec.ResultJSON))
	}
	var storedAttach map[string]any
	if err := json.Unmarshal([]byte(attachRec.ResultJSON), &storedAttach); err != nil {
		t.Fatalf("unmarshal stored attach: %v", err)
	}
	if _, hasConv := storedAttach["conversation"]; hasConv {
		t.Fatal("stored conversation.message.attach receipt must omit conversation")
	}
	attachReplay, err := h.attachMessage(t, "conv-compact", msgTask.ID, "msg-compact", 0)
	if err != nil || !attachReplay.Replayed {
		t.Fatalf("attach replay = %+v err=%v", attachReplay, err)
	}
	attachReplayMap, _ := attachReplay.Result.(map[string]any)
	if attachReplayMap["conversation"] == nil {
		t.Fatal("replayed conversation.message.attach missing live conversation")
	}
	if hist, _ := attachReplayMap["historical"].(map[string]any); hist != nil {
		if _, leaked := hist["conversation"]; leaked {
			t.Fatal("historicalBindReceipt leaked conversation into historical")
		}
	}
	_ = committed
}

func TestExternalCanvasWriteDeltaRetentionUndoAndLegacyCompatibility(t *testing.T) {
	h := newHarness(t)
	store := operations.NewStore(h.service.Database())

	// Seed a multi-node canvas (~180 KB) so delta storage vs full snapshot is obvious.
	filler := strings.Repeat("画布节点内容", 1500)
	nodes := make([]any, 0, 12)
	for i := 1; i <= 12; i++ {
		nodes = append(nodes, map[string]any{
			"id": fmt.Sprintf("n%d", i), "type": "text", "title": fmt.Sprintf("镜头%d", i),
			"position": map[string]any{"x": float64(i * 120), "y": 0}, "width": 200, "height": 120,
			"metadata": map[string]any{"content": filler, "status": "success"},
		})
	}
	if _, err := h.execute(t, operations.ManualCaller(false), "canvas.document.commit", "seed-delta-canvas", map[string]any{
		"canvasId": h.canvasID, "expectedRevision": h.revisionNow(t),
		"document": map[string]any{"id": h.canvasID, "title": "增量外部写入画布", "nodes": nodes, "connections": []any{}},
	}); err != nil {
		t.Fatalf("seed delta canvas: %v", err)
	}

	extCaller := externalCaller("codex-delta", "Codex Delta")

	// Execute 60 consecutive external surgical updates on n1.
	var op58Rev int64
	for i := 1; i <= 60; i++ {
		res, err := h.execute(t, extCaller, "canvas.node.update", fmt.Sprintf("ext-delta-%03d", i), map[string]any{
			"canvasId":         h.canvasID,
			"nodeId":           "n1",
			"expectedRevision": h.revisionNow(t),
			"patch":            map[string]any{"title": fmt.Sprintf("标题-%03d", i)},
		})
		if err != nil {
			t.Fatalf("external write %d: %v", i, err)
		}
		if i == 58 {
			op58Rev = res.Revision
		}
	}

	// Verify retention cap = 50 and every stored row is delta v2 with tiny size (no full docs).
	var extRows []model.AgentOpRecord
	if err := h.service.Database().
		Where("user_id = ? AND op = ? AND payload_hash = ? AND status IN ?", h.userID, "canvas.external.write", h.canvasID, []string{"write:active", "write:undone"}).
		Order("created_at DESC, rowid DESC").Find(&extRows).Error; err != nil {
		t.Fatalf("query external write rows: %v", err)
	}
	if len(extRows) != 50 {
		t.Fatalf("expected external write rows pruned to 50, got %d", len(extRows))
	}
	for _, rec := range extRows {
		if len(rec.ResultJSON) > 64*1024 {
			t.Fatalf("delta external write row %s unexpectedly large: %d bytes", rec.OpID, len(rec.ResultJSON))
		}
		var w operations.ExternalCanvasWrite
		if err := json.Unmarshal([]byte(rec.ResultJSON), &w); err != nil {
			t.Fatalf("unmarshal %s: %v", rec.OpID, err)
		}
		if w.StorageVersion != 2 || len(w.BeforeDocument) != 0 || len(w.AfterDocument) != 0 {
			t.Fatalf("row %s must use v2 delta without full documents: version=%d before=%d after=%d", rec.OpID, w.StorageVersion, len(w.BeforeDocument), len(w.AfterDocument))
		}
		if len(w.BeforeNodes) != 1 || len(w.AfterNodes) != 1 {
			t.Fatalf("row %s should store only touched node n1, got before=%d after=%d", rec.OpID, len(w.BeforeNodes), len(w.AfterNodes))
		}
	}

	// PublicView / ListExternalCanvasWrites must never leak delta payloads.
	listed, err := store.ListExternalCanvasWrites(h.userID, h.canvasID)
	if err != nil || len(listed) != 50 {
		t.Fatalf("ListExternalCanvasWrites = %d err=%v", len(listed), err)
	}
	if listed[0].OpID != "ext-delta-060" || len(listed[0].BeforeNodes) != 0 || len(listed[0].AfterNodes) != 0 || listed[0].StorageVersion != 0 {
		t.Fatalf("PublicView leaked internal storage fields: %+v", listed[0])
	}

	// Undo "latest" (ext-delta-060) at latest revision -> restores title to 标题-059 and clears all delta payloads.
	undoLatest, err := store.UndoExternalCanvasWrite(context.Background(), h.service, h.userID, h.canvasID, "latest", "codex-delta")
	if err != nil {
		t.Fatalf("undo latest: %v", err)
	}
	if undoLatest.OpID != "ext-delta-060" || !undoLatest.Undone {
		t.Fatalf("unexpected undo latest result: %+v", undoLatest)
	}
	if title, _ := h.node(t, "n1")["title"].(string); title != "标题-059" {
		t.Fatalf("expected n1 title 标题-059 after undo latest, got %q", title)
	}
	var undoneRec model.AgentOpRecord
	if err := h.service.Database().Where("user_id = ? AND op_id = ?", h.userID, "external-write:ext-delta-060").First(&undoneRec).Error; err != nil {
		t.Fatalf("load undone record: %v", err)
	}
	var undoneWrite operations.ExternalCanvasWrite
	_ = json.Unmarshal([]byte(undoneRec.ResultJSON), &undoneWrite)
	if len(undoneWrite.BeforeNodes) != 0 || len(undoneWrite.AfterNodes) != 0 || len(undoneWrite.BeforeDocument) != 0 || len(undoneWrite.AfterDocument) != 0 {
		t.Fatalf("undone record must clear all undo payloads: %+v", undoneWrite)
	}

	// Surgical undo of an external write on n2 AFTER a later non-overlapping edit on n3.
	if _, err := h.execute(t, extCaller, "canvas.node.update", "ext-n2-surgical", map[string]any{
		"canvasId": h.canvasID, "nodeId": "n2", "expectedRevision": h.revisionNow(t),
		"patch": map[string]any{"title": "外部改镜头2"},
	}); err != nil {
		t.Fatalf("ext update n2: %v", err)
	}
	if _, err := h.execute(t, operations.ManualCaller(false), "canvas.node.update", "manual-n3-unrelated", map[string]any{
		"canvasId": h.canvasID, "nodeId": "n3", "expectedRevision": h.revisionNow(t),
		"patch": map[string]any{"title": "手工改镜头3"},
	}); err != nil {
		t.Fatalf("manual update n3: %v", err)
	}
	if _, err := store.UndoExternalCanvasWrite(context.Background(), h.service, h.userID, h.canvasID, "ext-n2-surgical", "codex-delta"); err != nil {
		t.Fatalf("surgical v2 undo after non-overlapping edit failed: %v", err)
	}
	if title, _ := h.node(t, "n2")["title"].(string); title != "镜头2" {
		t.Fatalf("expected n2 restored to 镜头2, got %q", title)
	}
	if title, _ := h.node(t, "n3")["title"].(string); title != "手工改镜头3" {
		t.Fatalf("expected unrelated edit on n3 preserved, got %q", title)
	}

	// Timeline write uses BeforeTimeline/HadBeforeTimeline without full doc snapshots, and undoes cleanly
	// both when removing a newly created timeline and when restoring a previous timeline.
	now := time.Now().UTC()
	if err := h.service.Database().Create(&model.Resource{
		ID: "res-tl-video", UserID: h.userID, Kind: "video", Status: model.ResourceStatusReady,
		MimeType: "video/mp4", Size: 1024, Width: 720, Height: 1280, CreatedAt: now, UpdatedAt: now,
	}).Error; err != nil {
		t.Fatalf("seed timeline resource: %v", err)
	}
	if err := h.service.Database().Create(&model.Asset{
		ID: "asset-tl-video", UserID: h.userID, Kind: "video", Title: "剪辑素材",
		PayloadJSON: `{"resourceId":"res-tl-video","storageKey":"resource:res-tl-video"}`, CreatedAt: now, UpdatedAt: now,
	}).Error; err != nil {
		t.Fatalf("seed timeline asset: %v", err)
	}
	h.addNode(t, "node-tl-vid", "video", "剪辑素材", map[string]any{"resourceId": "res-tl-video", "assetId": "asset-tl-video", "status": "success"})
	timelineV1 := map[string]any{
		"version":    2,
		"durationMs": 2000,
		"tracks":     []any{map[string]any{"id": "v", "kind": "video"}},
		"clips":      []any{map[string]any{"id": "c1", "kind": "video", "nodeId": "node-tl-vid", "trackId": "v", "startMs": 0, "durationMs": 2000, "sourceStartMs": 0}},
	}
	if _, err := h.execute(t, extCaller, "canvas.timeline.update", "ext-timeline-1", map[string]any{
		"canvasId": h.canvasID, "expectedRevision": h.revisionNow(t), "timeline": timelineV1,
	}); err != nil {
		t.Fatalf("timeline update 1: %v", err)
	}
	var tlRec model.AgentOpRecord
	if err := h.service.Database().Where("user_id = ? AND op_id = ?", h.userID, "external-write:ext-timeline-1").First(&tlRec).Error; err != nil {
		t.Fatalf("load timeline write 1: %v", err)
	}
	var tlWrite operations.ExternalCanvasWrite
	_ = json.Unmarshal([]byte(tlRec.ResultJSON), &tlWrite)
	if tlWrite.StorageVersion != 2 || !tlWrite.TimelineUpdated || tlWrite.HadBeforeTimeline || len(tlWrite.BeforeDocument) != 0 || len(tlWrite.AfterDocument) != 0 {
		t.Fatalf("unexpected timeline v2 write record 1: %+v", tlWrite)
	}
	// Second timeline update captures previous timeline in BeforeTimeline with HadBeforeTimeline=true.
	timelineV2 := map[string]any{
		"version":    2,
		"durationMs": 1500,
		"tracks":     []any{map[string]any{"id": "v", "kind": "video"}},
		"clips":      []any{map[string]any{"id": "c1", "kind": "video", "nodeId": "node-tl-vid", "trackId": "v", "startMs": 0, "durationMs": 1500, "sourceStartMs": 500}},
	}
	if _, err := h.execute(t, extCaller, "canvas.timeline.update", "ext-timeline-2", map[string]any{
		"canvasId": h.canvasID, "expectedRevision": h.revisionNow(t), "timeline": timelineV2,
	}); err != nil {
		t.Fatalf("timeline update 2: %v", err)
	}
	var tlRec2 model.AgentOpRecord
	if err := h.service.Database().Where("user_id = ? AND op_id = ?", h.userID, "external-write:ext-timeline-2").First(&tlRec2).Error; err != nil {
		t.Fatalf("load timeline write 2: %v", err)
	}
	var tlWrite2 operations.ExternalCanvasWrite
	_ = json.Unmarshal([]byte(tlRec2.ResultJSON), &tlWrite2)
	if tlWrite2.StorageVersion != 2 || !tlWrite2.TimelineUpdated || !tlWrite2.HadBeforeTimeline || len(tlWrite2.BeforeTimeline) == 0 || len(tlWrite2.BeforeDocument) != 0 {
		t.Fatalf("unexpected timeline v2 write record 2: %+v", tlWrite2)
	}
	if _, err := store.UndoExternalCanvasWrite(context.Background(), h.service, h.userID, h.canvasID, "ext-timeline-2", "codex-delta"); err != nil {
		t.Fatalf("undo timeline write 2: %v", err)
	}
	if restoredTL, _ := h.document(t)["timeline"].(map[string]any); restoredTL == nil || restoredTL["durationMs"] != float64(2000) {
		t.Fatalf("expected timeline restored to durationMs=2000, got %+v", restoredTL)
	}
	// Fresh timeline write without existing timeline -> remove timeline via direct undo.
	docNoTL := h.document(t)
	delete(docNoTL, "timeline")
	h.saveDocument(t, docNoTL)
	if _, err := h.execute(t, extCaller, "canvas.timeline.update", "ext-timeline-3", map[string]any{
		"canvasId": h.canvasID, "expectedRevision": h.revisionNow(t), "timeline": timelineV1,
	}); err != nil {
		t.Fatalf("timeline update 3: %v", err)
	}
	if _, err := store.UndoExternalCanvasWrite(context.Background(), h.service, h.userID, h.canvasID, "ext-timeline-3", "codex-delta"); err != nil {
		t.Fatalf("undo timeline write 3: %v", err)
	}
	if _, hasTimeline := h.document(t)["timeline"]; hasTimeline {
		t.Fatal("expected timeline removed after undoing first timeline write")
	}

	// External DocumentUpdated drops AfterDocument immediately and clears BeforeDocument once superseded.
	docBeforeCommit := h.document(t)
	docModified := h.document(t)
	docModified["title"] = "外部整页改名"
	commitRes, err := h.execute(t, extCaller, "canvas.document.commit", "ext-doc-commit-1", map[string]any{
		"canvasId": h.canvasID, "expectedRevision": h.revisionNow(t), "document": docModified,
	})
	if err != nil {
		t.Fatalf("external document commit: %v", err)
	}
	var docRec model.AgentOpRecord
	if err := h.service.Database().Where("user_id = ? AND op_id = ?", h.userID, "external-write:ext-doc-commit-1").First(&docRec).Error; err != nil {
		t.Fatalf("load doc commit write: %v", err)
	}
	var docWrite operations.ExternalCanvasWrite
	_ = json.Unmarshal([]byte(docRec.ResultJSON), &docWrite)
	if !docWrite.DocumentUpdated || len(docWrite.AfterDocument) != 0 || len(docWrite.BeforeDocument) == 0 {
		t.Fatalf("expected DocumentUpdated to drop AfterDocument and keep BeforeDocument while latest: after=%d before=%d", len(docWrite.AfterDocument), len(docWrite.BeforeDocument))
	}
	// A newer write supersedes ext-doc-commit-1 and clears its BeforeDocument.
	if _, err := h.execute(t, operations.ManualCaller(false), "canvas.node.update", "supersede-doc-commit", map[string]any{
		"canvasId": h.canvasID, "nodeId": "n4", "expectedRevision": commitRes.Revision,
		"patch": map[string]any{"title": "覆盖后改镜头4"},
	}); err != nil {
		t.Fatalf("supersede write: %v", err)
	}
	if err := h.service.Database().Where("user_id = ? AND op_id = ?", h.userID, "external-write:ext-doc-commit-1").First(&docRec).Error; err != nil {
		t.Fatalf("reload superseded doc commit write: %v", err)
	}
	docWrite = operations.ExternalCanvasWrite{}
	_ = json.Unmarshal([]byte(docRec.ResultJSON), &docWrite)
	if len(docWrite.BeforeDocument) != 0 {
		t.Fatalf("superseded DocumentUpdated must clear BeforeDocument, got %d bytes", len(docWrite.BeforeDocument))
	}
	_, undoSupersededErr := store.UndoExternalCanvasWrite(context.Background(), h.service, h.userID, h.canvasID, "ext-doc-commit-1", "codex-delta")
	if got := opErr(t, undoSupersededErr); got.Code != operations.CodeConflict || got.Reason != "canvas_changed_since_write" {
		t.Fatalf("expected canvas_changed_since_write for superseded DocumentUpdated, got %+v", got)
	}

	// Legacy v0 (StorageVersion == 0) record with BeforeDocument/AfterDocument still undoes cleanly.
	beforeLegacyRaw, _ := h.service.UserCanvasProject(h.userID, h.canvasID)
	legacyUpdate, err := h.execute(t, operations.ManualCaller(false), "canvas.node.update", "seed-legacy-v0-base", map[string]any{
		"canvasId": h.canvasID, "nodeId": "n5", "expectedRevision": h.revisionNow(t),
		"patch": map[string]any{"title": "旧格式修改镜头5"},
	})
	if err != nil {
		t.Fatalf("seed legacy v0 edit: %v", err)
	}
	afterLegacyRaw, _ := h.service.UserCanvasProject(h.userID, h.canvasID)
	// Add a non-overlapping edit on n6 so surgical v0 undo is exercised too.
	if _, err := h.execute(t, operations.ManualCaller(false), "canvas.node.update", "after-legacy-v0-n6", map[string]any{
		"canvasId": h.canvasID, "nodeId": "n6", "expectedRevision": legacyUpdate.Revision,
		"patch": map[string]any{"title": "保留镜头6"},
	}); err != nil {
		t.Fatalf("edit n6 after legacy: %v", err)
	}
	legacyRecord := operations.ExternalCanvasWrite{
		OpID:           "legacy-v0-op",
		CanvasID:       h.canvasID,
		Op:             "canvas.node.update",
		CallerKind:     operations.CallerExternal,
		ClientID:       "codex-delta",
		ClientLabel:    "Codex Delta",
		RevisionBefore: legacyUpdate.Revision - 1,
		RevisionAfter:  legacyUpdate.Revision,
		Summary:        "修改 镜头5",
		ChangedNodeIDs: []string{"n5"},
		UpdatedNodeIDs: []string{"n5"},
		BeforeDocument: beforeLegacyRaw,
		AfterDocument:  afterLegacyRaw,
		CreatedAt:      time.Now().UTC().Format(time.RFC3339),
		UpdatedAt:      time.Now().UTC().Format(time.RFC3339),
	}
	legacyJSON, _ := json.Marshal(legacyRecord)
	if err := h.service.Database().Create(&model.AgentOpRecord{
		UserID:      h.userID,
		OpID:        "external-write:legacy-v0-op",
		Op:          "canvas.external.write",
		PayloadHash: h.canvasID,
		Status:      "write:active",
		ResultJSON:  string(legacyJSON),
		CallerKind:  string(operations.CallerExternal),
		ClientID:    "codex-delta",
		ClientLabel: "Codex Delta",
	}).Error; err != nil {
		t.Fatalf("insert legacy v0 record: %v", err)
	}
	if _, err := store.UndoExternalCanvasWrite(context.Background(), h.service, h.userID, h.canvasID, "legacy-v0-op", "codex-delta"); err != nil {
		t.Fatalf("legacy v0 surgical undo failed: %v", err)
	}
	if title, _ := h.node(t, "n5")["title"].(string); title != "镜头5" {
		t.Fatalf("expected n5 restored by legacy v0 undo, got %q", title)
	}
	if title, _ := h.node(t, "n6")["title"].(string); title != "保留镜头6" {
		t.Fatalf("expected n6 preserved during legacy v0 undo, got %q", title)
	}

	// Internal writes retention cap = 100.
	for i := 1; i <= 110; i++ {
		if _, err := h.execute(t, operations.ManualCaller(false), "canvas.node.update", fmt.Sprintf("internal-cap-%03d", i), map[string]any{
			"canvasId": h.canvasID, "nodeId": "n7", "expectedRevision": h.revisionNow(t),
			"patch": map[string]any{"title": fmt.Sprintf("内部-%03d", i)},
		}); err != nil {
			t.Fatalf("internal write %d: %v", i, err)
		}
	}
	var internalCount int64
	if err := h.service.Database().Model(&model.AgentOpRecord{}).
		Where("user_id = ? AND op = ? AND payload_hash = ? AND status = ?", h.userID, "canvas.external.write", h.canvasID, "write:internal").
		Count(&internalCount).Error; err != nil {
		t.Fatalf("count internal writes: %v", err)
	}
	if internalCount != 100 {
		t.Fatalf("expected internal write rows pruned to 100, got %d", internalCount)
	}

	// Conflict diagnosis works cleanly without BeforeDocument fallback.
	_, staleErr := h.execute(t, extCaller, "canvas.node.update", "ext-stale-after-delta", map[string]any{
		"canvasId": h.canvasID, "nodeId": "n8", "expectedRevision": op58Rev,
		"patch": map[string]any{"title": "过期提交"},
	})
	conflict := opErr(t, staleErr)
	if conflict.Code != operations.CodeConflict || conflict.Reason != "stale_revision" {
		t.Fatalf("expected stale_revision, got %+v", conflict)
	}
	if ids, _ := conflict.Details["modifiedNodeIds"].([]string); len(ids) == 0 {
		t.Fatalf("expected modifiedNodeIds populated from ModifiedNodes, got %+v", conflict.Details)
	}
	_ = docBeforeCommit
}

func TestStartupCompactionReclaimsBloatedLegacySQLiteDatabase(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "legacy_bloated.db")
	db, err := database.Open(database.Config{Driver: "sqlite", DSN: dbPath + "?_busy_timeout=5000&_journal_mode=WAL&_foreign_keys=on"})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	t.Cleanup(func() {
		if sqlDB, err := db.DB(); err == nil {
			_ = sqlDB.Close()
		}
	})
	if err := database.ConfigurePool(db); err != nil {
		t.Fatalf("configure pool: %v", err)
	}
	if err := database.MigrateLocalSchema(db); err != nil {
		t.Fatalf("migrate: %v", err)
	}

	// Force legacy auto_vacuum = 0 (NONE) via VACUUM to reproduce pre-fix user databases.
	if err := db.Exec("PRAGMA auto_vacuum = NONE").Error; err != nil {
		t.Fatalf("set auto_vacuum=0: %v", err)
	}
	if err := db.Exec("VACUUM").Error; err != nil {
		t.Fatalf("vacuum to apply auto_vacuum=0: %v", err)
	}
	var av int
	if err := db.Raw("PRAGMA auto_vacuum").Scan(&av).Error; err != nil || av != 0 {
		t.Fatalf("expected legacy auto_vacuum=0, got %d (err=%v)", av, err)
	}

	const userID = "u-compact"
	const canvasID = "c-compact"
	// Build a ~12 MiB canvas JSON so 6 legacy rows exceed 64 MiB and trigger one-time VACUUM upgrade.
	bigText := strings.Repeat("A", 12<<20)
	beforeDoc := map[string]any{
		"id": canvasID, "revision": int64(5), "title": "旧画布",
		"nodes": []any{
			map[string]any{"id": "n1", "type": "text", "title": "旧标题", "metadata": map[string]any{"content": "short-before"}},
			map[string]any{"id": "n-big", "type": "text", "title": "大节点", "metadata": map[string]any{"content": bigText}},
		},
		"connections": []any{},
	}
	afterDoc := map[string]any{
		"id": canvasID, "revision": int64(6), "title": "旧画布",
		"nodes": []any{
			map[string]any{"id": "n1", "type": "text", "title": "新标题", "metadata": map[string]any{"content": "short-after"}},
			map[string]any{"id": "n-big", "type": "text", "title": "大节点", "metadata": map[string]any{"content": bigText}},
		},
		"connections": []any{},
	}
	beforeRaw, _ := json.Marshal(beforeDoc)
	afterRaw, _ := json.Marshal(afterDoc)

	if err := db.Create(&model.CanvasProject{
		ID: canvasID, UserID: userID, Title: "旧画布", PayloadJSON: string(afterRaw), Revision: 6,
	}).Error; err != nil {
		t.Fatalf("seed canvas project: %v", err)
	}

	now := time.Now().UTC()
	// 1. Legacy v0 active surgical external write (~24 MiB) -> should convert to tiny v2 delta.
	activeLegacyWrite := operations.ExternalCanvasWrite{
		OpID: "legacy-active-surgical", CanvasID: canvasID, Op: "canvas.node.update",
		CallerKind: operations.CallerExternal, ClientID: "cli-1", ClientLabel: "CLI",
		RevisionBefore: 5, RevisionAfter: 6, Summary: "修改 n1",
		ChangedNodeIDs: []string{"n1"}, UpdatedNodeIDs: []string{"n1"},
		BeforeDocument: beforeRaw, AfterDocument: afterRaw,
		CreatedAt: now.Format(time.RFC3339), UpdatedAt: now.Format(time.RFC3339),
	}
	activeLegacyJSON, _ := json.Marshal(activeLegacyWrite)
	// 2. Legacy undone external write (~24 MiB) -> should strip both docs.
	undoneLegacyWrite := activeLegacyWrite
	undoneLegacyWrite.OpID = "legacy-undone-write"
	undoneLegacyWrite.Undone = true
	undoneLegacyJSON, _ := json.Marshal(undoneLegacyWrite)
	// 3. Legacy superseded DocumentUpdated write (~24 MiB, rev 4 < live rev 6) -> should drop both docs.
	supersededDocWrite := operations.ExternalCanvasWrite{
		OpID: "legacy-superseded-doc", CanvasID: canvasID, Op: "canvas.document.commit",
		CallerKind: operations.CallerExternal, ClientID: "cli-1", ClientLabel: "CLI",
		RevisionBefore: 3, RevisionAfter: 4, DocumentUpdated: true,
		BeforeDocument: beforeRaw, AfterDocument: afterRaw,
		CreatedAt: now.Add(-time.Minute).Format(time.RFC3339), UpdatedAt: now.Add(-time.Minute).Format(time.RFC3339),
	}
	supersededDocJSON, _ := json.Marshal(supersededDocWrite)
	// 4. Legacy canvas.task.bind with huge "canvas" (~12 MiB).
	bindJSON, _ := json.Marshal(map[string]any{
		"applied": true, "canvasId": canvasID, "nodeId": "n1", "taskId": "t-1",
		"bindingStatus": "bound", "revision": 6, "content": "ok", "canvas": afterDoc,
	})
	// 5. Legacy canvas.document.patch with huge "document" (~12 MiB).
	patchJSON, _ := json.Marshal(map[string]any{
		"canvasId": canvasID, "revision": 6, "serverAdvanced": true, "document": afterDoc,
	})
	// 6. Legacy conversation.message.attach with huge "conversation" (~12 MiB).
	attachJSON, _ := json.Marshal(map[string]any{
		"applied": true, "conversationId": "conv-1", "messageId": "m-1", "taskId": "t-2",
		"bindingStatus": "bound", "revision": 2, "content": "ok",
		"conversation": map[string]any{"id": "conv-1", "blob": bigText},
		"historical":   map[string]any{"taskId": "t-2", "conversation": map[string]any{"id": "conv-1", "blob": "dup"}},
	})

	rows := []model.AgentOpRecord{
		{UserID: userID, OpID: "external-write:legacy-active-surgical", Op: "canvas.external.write", PayloadHash: canvasID, Status: "write:active", ResultJSON: string(activeLegacyJSON), CreatedAt: now},
		{UserID: userID, OpID: "external-write:legacy-undone-write", Op: "canvas.external.write", PayloadHash: canvasID, Status: "write:undone", ResultJSON: string(undoneLegacyJSON), CreatedAt: now.Add(-10 * time.Second)},
		{UserID: userID, OpID: "external-write:legacy-superseded-doc", Op: "canvas.external.write", PayloadHash: canvasID, Status: "write:active", ResultJSON: string(supersededDocJSON), CreatedAt: now.Add(-20 * time.Second)},
		{UserID: userID, OpID: "attach-node:t-1:n1:0", Op: "canvas.task.bind", PayloadHash: "h1", Status: "succeeded", ResultJSON: string(bindJSON), CreatedAt: now},
		{UserID: userID, OpID: "patch-legacy-1", Op: "canvas.document.patch", PayloadHash: "h2", Status: "succeeded", ResultJSON: string(patchJSON), CreatedAt: now},
		{UserID: userID, OpID: "attach-message:t-2:m-1:0", Op: "conversation.message.attach", PayloadHash: "h3", Status: "succeeded", ResultJSON: string(attachJSON), CreatedAt: now},
	}
	for _, r := range rows {
		if err := db.Create(&r).Error; err != nil {
			t.Fatalf("seed %s: %v", r.OpID, err)
		}
	}
	// Also seed 52 older undone external write rows to verify startup compaction prunes beyond cap 50.
	for i := 1; i <= 52; i++ {
		ts := now.Add(-time.Duration(i+1) * time.Minute)
		smallWrite := operations.ExternalCanvasWrite{
			OpID: fmt.Sprintf("old-ext-%03d", i), CanvasID: canvasID, Op: "canvas.node.update",
			CallerKind: operations.CallerExternal, ClientID: "cli-1", ClientLabel: "CLI",
			RevisionBefore: 1, RevisionAfter: 2, Undone: true,
			CreatedAt: ts.Format(time.RFC3339), UpdatedAt: ts.Format(time.RFC3339),
		}
		encoded, _ := json.Marshal(smallWrite)
		if err := db.Create(&model.AgentOpRecord{
			UserID: userID, OpID: fmt.Sprintf("external-write:old-ext-%03d", i),
			Op: "canvas.external.write", PayloadHash: canvasID, Status: "write:undone",
			ResultJSON: string(encoded), CreatedAt: ts,
		}).Error; err != nil {
			t.Fatalf("seed old ext %d: %v", i, err)
		}
	}
	// Checkpoint WAL so size before compaction is reflected cleanly in the DB file.
	_ = db.Exec("PRAGMA wal_checkpoint(TRUNCATE)").Error
	sizeBefore := sqliteTotalBytes(dbPath)
	if sizeBefore < 64<<20 {
		t.Fatalf("expected seeded bloated DB >= 64 MiB, got %d bytes", sizeBefore)
	}

	report, err := operations.CompactAgentOpRecordsOnStartup(db)
	if err != nil {
		t.Fatalf("CompactAgentOpRecordsOnStartup: %v", err)
	}
	if report.RowsCompacted != 6 {
		t.Fatalf("expected 6 rows compacted, got %+v", report)
	}
	if report.RowsPruned != 5 {
		t.Fatalf("expected 5 excess external writes pruned (55 -> 50), got %+v", report)
	}
	if !report.RanFullVacuum || report.AutoVacuumMode != 2 {
		t.Fatalf("expected full vacuum upgrade to auto_vacuum=2, got %+v", report)
	}

	av = 0
	if err := db.Raw("PRAGMA auto_vacuum").Scan(&av).Error; err != nil || av != 2 {
		t.Fatalf("post-compaction PRAGMA auto_vacuum = %d, want 2 (err=%v)", av, err)
	}
	sizeAfter := sqliteTotalBytes(dbPath)
	// CanvasProject itself still holds ~12 MiB of live canvas data, while >90 MiB of op bloat is gone!
	if sizeAfter >= sizeBefore/2 {
		t.Fatalf("expected DB size to shrink dramatically: before=%d after=%d", sizeBefore, sizeAfter)
	}

	// Verify converted active surgical write is v2 delta without full documents AND still undoes cleanly.
	var compactedActive model.AgentOpRecord
	if err := db.Where("user_id = ? AND op_id = ?", userID, "external-write:legacy-active-surgical").First(&compactedActive).Error; err != nil {
		t.Fatalf("reload active surgical write: %v", err)
	}
	if len(compactedActive.ResultJSON) > 8*1024 {
		t.Fatalf("compacted surgical write still too large: %d bytes", len(compactedActive.ResultJSON))
	}
	var convertedWrite operations.ExternalCanvasWrite
	if err := json.Unmarshal([]byte(compactedActive.ResultJSON), &convertedWrite); err != nil {
		t.Fatalf("unmarshal converted write: %v", err)
	}
	if convertedWrite.StorageVersion != 2 || len(convertedWrite.BeforeDocument) != 0 || len(convertedWrite.AfterDocument) != 0 || len(convertedWrite.BeforeNodes["n1"]) == 0 || len(convertedWrite.AfterNodes["n1"]) == 0 {
		t.Fatalf("unexpected converted v2 write: %+v", convertedWrite)
	}
	svc := app.NewLocal(repository.New(db), dir)
	t.Cleanup(func() { _ = svc.Close() })
	store := operations.NewStore(db)
	undoRes, err := store.UndoExternalCanvasWrite(context.Background(), svc, userID, canvasID, "legacy-active-surgical", "cli-1")
	if err != nil || !undoRes.Undone {
		t.Fatalf("converted legacy active surgical write must still undo cleanly: res=%+v err=%v", undoRes, err)
	}
	restoredRaw, err := svc.UserCanvasProject(userID, canvasID)
	if err != nil {
		t.Fatalf("read restored canvas: %v", err)
	}
	var restoredDoc map[string]any
	_ = json.Unmarshal(restoredRaw, &restoredDoc)
	restoredNodes, _ := restoredDoc["nodes"].([]any)
	restoredN1, _ := restoredNodes[0].(map[string]any)
	if restoredN1["title"] != "旧标题" {
		t.Fatalf("expected n1 restored to 旧标题 after undoing compacted legacy write, got %+v", restoredN1)
	}

	// Verify stripped task.bind / document.patch / message.attach retain essential receipt fields.
	for opID, strippedKey := range map[string]string{
		"attach-node:t-1:n1:0":     "canvas",
		"patch-legacy-1":           "document",
		"attach-message:t-2:m-1:0": "conversation",
	} {
		var rec model.AgentOpRecord
		if err := db.Where("user_id = ? AND op_id = ?", userID, opID).First(&rec).Error; err != nil {
			t.Fatalf("reload %s: %v", opID, err)
		}
		if len(rec.ResultJSON) > 4*1024 {
			t.Fatalf("compacted %s still large: %d bytes", opID, len(rec.ResultJSON))
		}
		var m map[string]any
		if err := json.Unmarshal([]byte(rec.ResultJSON), &m); err != nil {
			t.Fatalf("unmarshal %s: %v", opID, err)
		}
		if _, has := m[strippedKey]; has {
			t.Fatalf("compacted %s still has %q", opID, strippedKey)
		}
		if opID == "attach-node:t-1:n1:0" && (m["taskId"] != "t-1" || m["bindingStatus"] != "bound") {
			t.Fatalf("task.bind metadata damaged: %+v", m)
		}
		if opID == "attach-message:t-2:m-1:0" {
			if hist, _ := m["historical"].(map[string]any); hist != nil {
				if _, has := hist["conversation"]; has {
					t.Fatalf("historical.conversation not stripped: %+v", hist)
				}
			}
		}
	}

	// Subsequent compaction under auto_vacuum=2 with newly freed pages triggers incremental_vacuum.
	if err := db.Create(&model.AgentOpRecord{
		UserID: userID, OpID: "patch-legacy-inc", Op: "canvas.document.patch",
		PayloadHash: "h-inc", Status: "succeeded", ResultJSON: string(patchJSON), CreatedAt: now,
	}).Error; err != nil {
		t.Fatalf("seed incremental row: %v", err)
	}
	incReport, err := operations.CompactAgentOpRecordsOnStartup(db)
	if err != nil {
		t.Fatalf("incremental compaction: %v", err)
	}
	if incReport.RowsCompacted != 1 || incReport.RanFullVacuum || !incReport.RanIncremental || incReport.AutoVacuumMode != 2 {
		t.Fatalf("expected incremental_vacuum under auto_vacuum=2, got %+v", incReport)
	}

	// Clean DB run is a fast no-op.
	if err := db.Exec("PRAGMA incremental_vacuum").Error; err != nil {
		t.Fatalf("drain freelist: %v", err)
	}
	noop, err := operations.CompactAgentOpRecordsOnStartup(db)
	if err != nil {
		t.Fatalf("noop compaction: %v", err)
	}
	if noop.RowsCompacted != 0 || noop.RowsPruned != 0 || noop.RanFullVacuum || noop.RanIncremental {
		t.Fatalf("expected clean DB startup compaction to be no-op, got %+v", noop)
	}
}

func sqliteTotalBytes(dbPath string) int64 {
	var total int64
	for _, path := range []string{dbPath, dbPath + "-wal", dbPath + "-shm"} {
		if info, err := os.Stat(path); err == nil {
			total += info.Size()
		}
	}
	return total
}
