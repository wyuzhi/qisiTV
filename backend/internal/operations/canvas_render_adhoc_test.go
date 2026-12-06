package operations_test

import (
	"encoding/json"
	"strings"
	"testing"

	"infinite-canvas/backend/internal/agentops"
	"infinite-canvas/backend/internal/assistantturns"
	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/operations"
)

func TestCanvasTimelineRenderAdhocOwnershipAndIsolation(t *testing.T) {
	h := newHarness(t)

	// Seed owned image + video resources, plus a foreign user's image resource.
	ownedSlide := model.Resource{
		ID:       "res-proof-slide-1",
		UserID:   h.userID,
		Kind:     "image",
		MimeType: "image/png",
		Size:     2048,
		Width:    1080,
		Height:   1920,
		Status:   model.ResourceStatusReady,
	}
	ownedVideo := model.Resource{
		ID:         "res-proof-vid-1",
		UserID:     h.userID,
		Kind:       "video",
		MimeType:   "video/mp4",
		Size:       8192,
		Width:      1080,
		Height:     1920,
		DurationMs: 12000,
		Status:     model.ResourceStatusReady,
	}
	foreignSlide := model.Resource{
		ID:       "res-foreign-slide-1",
		UserID:   "other-user",
		Kind:     "image",
		MimeType: "image/png",
		Size:     2048,
		Width:    1080,
		Height:   1920,
		Status:   model.ResourceStatusReady,
	}
	for _, r := range []model.Resource{ownedSlide, ownedVideo, foreignSlide} {
		if err := h.service.Database().Create(&r).Error; err != nil {
			t.Fatal(err)
		}
	}

	validTimeline := map[string]any{
		"version":    2,
		"durationMs": 13000,
		"tracks": []map[string]any{
			{"id": "v1", "kind": "video", "label": "Proof"},
		},
		"clips": []map[string]any{
			{
				"id":         "slide-1",
				"trackId":    "v1",
				"kind":       "image",
				"startMs":    0,
				"durationMs": 5000,
				"directMedia": map[string]any{
					"id":         ownedSlide.ID,
					"kind":       "image",
					"storageKey": "resource:" + ownedSlide.ID,
				},
			},
			{
				"id":               "ep-1",
				"trackId":          "v1",
				"kind":             "video",
				"startMs":          5000,
				"durationMs":       8000,
				"sourceStartMs":    0,
				"sourceDurationMs": 12000,
				"directMedia": map[string]any{
					"id":         ownedVideo.ID,
					"kind":       "video",
					"storageKey": "resource:" + ownedVideo.ID,
				},
			},
		},
	}

	// 1. Assistant callers (both canvas and full-access) must be excluded from catalog AND rejected before replay.
	for _, desc := range h.registry.List(operations.ManualCaller(false)) {
		if desc.ID == "canvas.timeline.render_adhoc" && len(desc.AssistantModes) != 0 {
			t.Fatalf("expected canvas.timeline.render_adhoc to have empty AssistantModes (ExternalOnly), got %v", desc.AssistantModes)
		}
	}
	fullCatalog := h.registry.List(operations.AssistantCaller(&agentops.AssistantScope{PermissionMode: assistantturns.PermissionFullAccess, CanvasID: h.canvasID}, false))
	for _, desc := range fullCatalog {
		if desc.ID == "canvas.timeline.render_adhoc" {
			t.Fatalf("expected canvas.timeline.render_adhoc to be excluded from full-access assistant catalog")
		}
	}
	for _, mode := range []string{assistantturns.PermissionCanvas, assistantturns.PermissionFullAccess} {
		asstScope := &agentops.AssistantScope{PermissionMode: mode, CanvasID: h.canvasID}
		if _, err := h.execute(t, operations.AssistantCaller(asstScope, false), "canvas.timeline.render_adhoc", "adhoc-asst-denied-"+mode, map[string]any{
			"canvasId": h.canvasID,
			"timeline": validTimeline,
		}); err == nil || operations.AsError(err).Reason != "scope_denied" {
			t.Fatalf("expected scope_denied for assistant mode=%s, got: %v", mode, err)
		}
	}

	// 2. Foreign user's resource must be rejected.
	foreignTimeline := map[string]any{
		"version":    2,
		"durationMs": 4000,
		"tracks":     []map[string]any{{"id": "v1", "kind": "video", "label": "Foreign"}},
		"clips": []map[string]any{
			{
				"id":         "bad-slide",
				"trackId":    "v1",
				"kind":       "image",
				"startMs":    0,
				"durationMs": 4000,
				"directMedia": map[string]any{
					"id":         foreignSlide.ID,
					"kind":       "image",
					"storageKey": "resource:" + foreignSlide.ID,
				},
			},
		},
	}
	if _, err := h.execute(t, operations.ManualCaller(false), "canvas.timeline.render_adhoc", "adhoc-foreign-denied", map[string]any{
		"canvasId": h.canvasID,
		"timeline": foreignTimeline,
	}); err == nil {
		t.Fatal("expected foreign resource in ad-hoc timeline to be rejected")
	}

	// 3. Valid owned ad-hoc timeline (even with long/dotted operationId) admits local render task without mutating canvas.
	beforeRaw, err := h.service.UserCanvasProject(h.userID, h.canvasID)
	if err != nil {
		t.Fatal(err)
	}
	longOpID := "beeftv.plugin.drama-delivery:proof.render." + strings.Repeat("x", 96)
	res, err := h.execute(t, operations.ManualCaller(false), "canvas.timeline.render_adhoc", longOpID, map[string]any{
		"canvasId": h.canvasID,
		"timeline": validTimeline,
		"options":  map[string]any{"width": 1080, "height": 1920, "fps": 30},
	})
	if err != nil {
		t.Fatalf("canvas.timeline.render_adhoc failed: %v", err)
	}
	payload := res.Result.(map[string]any)
	taskID, _ := payload["taskId"].(string)
	if taskID == "" || payload["local"] != true || payload["charged"] != false {
		t.Fatalf("unexpected render_adhoc result: %#v", payload)
	}
	// Auth-before-replay: a full-access assistant MUST NOT replay the completed manual opId.
	fullScope := &agentops.AssistantScope{PermissionMode: assistantturns.PermissionFullAccess, CanvasID: h.canvasID}
	if _, err := h.execute(t, operations.AssistantCaller(fullScope, false), "canvas.timeline.render_adhoc", longOpID, map[string]any{
		"canvasId": h.canvasID,
		"timeline": validTimeline,
	}); err == nil || operations.AsError(err).Reason != "scope_denied" {
		t.Fatalf("expected full-access assistant replay of manual opId to be denied before replay, got: %v", err)
	}
	afterRaw, err := h.service.UserCanvasProject(h.userID, h.canvasID)
	if err != nil {
		t.Fatal(err)
	}
	var beforeDoc, afterDoc map[string]any
	_ = json.Unmarshal(beforeRaw, &beforeDoc)
	_ = json.Unmarshal(afterRaw, &afterDoc)
	if beforeDoc["revision"] != afterDoc["revision"] || strings.Contains(string(afterRaw), ownedSlide.ID) {
		t.Fatalf("render_adhoc must not mutate saved canvas document or timeline")
	}
}
