package app

import (
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"qisitv/backend/internal/model"
	"qisitv/backend/internal/operations"
	"qisitv/backend/internal/repository"
	localtask "qisitv/backend/internal/task"
)

func TestSeedreamDeliveryRecoversAllOutputsWithoutResubmitting(t *testing.T) {
	svc, canvasID, revision := newAssistantTurnService(t)
	db := svc.repo.DB()
	task := model.Task{ID: "seedream-paid", UserID: "local", ProjectID: canvasID, Type: "canvas_image", Model: "channel::dola-seedream-5-0-pro-260628", Status: model.TaskStatusSucceeded,
		InputJSON: `{"metadata":{"nodeId":"root"}}`, CreatedAt: time.Now(), UpdatedAt: time.Now()}
	images := []map[string]any{}
	for i := 0; i < 3; i++ {
		id := fmt.Sprintf("seedream-resource-%d", i)
		if err := db.Create(&model.Resource{ID: id, UserID: "local", Kind: "image", MimeType: "image/png", Status: model.ResourceStatusReady, Width: 512, Height: 512, Size: 100}).Error; err != nil {
			t.Fatal(err)
		}
		images = append(images, map[string]any{"resourceId": id, "storageKey": "resource:" + id})
	}
	result, _ := json.Marshal(map[string]any{"images": images, "imageLayers": []any{map[string]any{"imageIndex": 1, "name": "Plant", "z_index": 1, "bounding_box": map[string]any{"absolute": []int{1, 2, 3, 4}}}}})
	task.ResultJSON = string(result)
	if err := db.Create(&task).Error; err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(map[string]any{
		"id": canvasID, "title": "Seedream", "revision": revision,
		"nodes": []any{
			map[string]any{"id": "source", "type": "image", "position": map[string]any{"x": 0, "y": 0}},
			map[string]any{"id": "root", "type": "image", "position": map[string]any{"x": 440, "y": 0},
				"metadata": map[string]any{"taskId": task.ID, "seedreamMode": "layers", "content": "previous-last-output"}},
		},
		"connections": []any{map[string]any{"id": "source-link", "fromNodeId": "source", "toNodeId": "root"}},
	})
	if _, err := svc.UpsertUserCanvasProject("local", raw); err != nil {
		t.Fatal(err)
	}
	if err := svc.DeliverSucceededTask(task); err != nil {
		t.Fatal(err)
	}
	read := func(s *Service) map[string]any {
		t.Helper()
		raw, err := s.UserCanvasProject("local", canvasID)
		if err != nil {
			t.Fatal(err)
		}
		var doc map[string]any
		if err := json.Unmarshal(raw, &doc); err != nil {
			t.Fatal(err)
		}
		return doc
	}
	doc := read(svc)
	nodes := doc["nodes"].([]any)
	if len(nodes) != 4 {
		t.Fatalf("got %d nodes, want source and all three outputs", len(nodes))
	}
	edges := doc["connections"].([]any)
	if len(edges) != 3 {
		t.Fatalf("got %d edges, want one per layer output", len(edges))
	}
	for i, rawNode := range nodes[1:] {
		node := rawNode.(map[string]any)
		meta := node["metadata"].(map[string]any)
		if node["id"] != localtask.SeedreamOutputNodeID(task, i) || meta["storageKey"] != fmt.Sprintf("resource:seedream-resource-%d", i) || meta["taskOutputIndex"] != float64(i) {
			t.Fatalf("output %d bound incorrectly: %#v", i, node)
		}
		if i == 1 && (node["title"] != "Plant" || meta["imageLayer"] == nil) {
			t.Fatal("layer metadata lost")
		}
		edge := edges[i].(map[string]any)
		if edge["fromNodeId"] != "source" || edge["toNodeId"] != node["id"] {
			t.Fatalf("output %d not connected to original image: %v", i, edge)
		}
	}
	// A new service has no in-memory effect registry. Recovery must rely on the
	// persisted identities and never need an upstream HTTP client.
	restarted := NewLocal(repository.New(db), svc.dataDir)
	if err := restarted.recoverCanvasTaskBindings(task); err != nil {
		t.Fatal(err)
	}
	if got := read(restarted); got["revision"] != doc["revision"] || len(got["nodes"].([]any)) != 4 {
		t.Fatal("restart duplicated or rewrote delivered outputs")
	}
	doc["nodes"] = []any{nodes[0], nodes[1], nodes[3]}
	doc["connections"] = []any{edges[0], edges[2]}
	deleted, _ := json.Marshal(doc)
	if _, err := restarted.UpsertUserCanvasProject("local", deleted); err != nil {
		t.Fatal(err)
	}
	if err := restarted.recoverCanvasTaskBindings(task); err != nil {
		t.Fatal(err)
	}
	if got := read(restarted); len(got["nodes"].([]any)) != 3 || len(got["connections"].([]any)) != 2 {
		t.Fatal("deleted output or edge resurrected")
	}
}

func TestNanoBanana3MultiImageAndSVGAutoExpandCanvasNodes(t *testing.T) {
	t.Run("autonomous_5_image_output_expands_on_live_canvas_bind", func(t *testing.T) {
		svc, canvasID, revision := newAssistantTurnService(t)
		db := svc.repo.DB()
		task := model.Task{
			ID: "nb3-multi-5", UserID: "local", ProjectID: canvasID, Type: "canvas_image",
			Model: "beeftv::nano-banana-3", Status: model.TaskStatusSucceeded,
			InputJSON: `{"metadata":{"nodeId":"root"}}`, CreatedAt: time.Now(), UpdatedAt: time.Now(),
		}
		images := make([]map[string]any, 0, 5)
		for i := 0; i < 5; i++ {
			id := fmt.Sprintf("nb3-res-%d", i)
			mime := "image/png"
			if i == 0 {
				mime = "image/jpeg"
			}
			if err := db.Create(&model.Resource{ID: id, UserID: "local", Kind: "image", MimeType: mime, Status: model.ResourceStatusReady, Width: 1792, Height: 2400, Size: 100}).Error; err != nil {
				t.Fatal(err)
			}
			images = append(images, map[string]any{"resourceId": id, "storageKey": "resource:" + id})
		}
		result, _ := json.Marshal(map[string]any{"images": images})
		task.ResultJSON = string(result)
		if err := db.Create(&task).Error; err != nil {
			t.Fatal(err)
		}
		// Deliver outputs BEFORE root has taskId persisted on canvas (simulating live race before frontend persistDocument).
		if err := svc.DeliverSucceededTask(task); err != nil {
			t.Fatal(err)
		}
		raw, _ := json.Marshal(map[string]any{
			"id": canvasID, "title": "NB3 Multi", "revision": revision,
			"nodes": []any{
				map[string]any{"id": "root", "type": "image", "title": "拆海报元素", "position": map[string]any{"x": 100, "y": 100}, "width": 340, "height": 456,
					"metadata": map[string]any{"taskId": task.ID, "status": "loading"}},
			},
			"connections": []any{},
		})
		if _, err := svc.UpsertUserCanvasProject("local", raw); err != nil {
			t.Fatal(err)
		}
		// Frontend invokes canvas.task.bind for outputIndex=0; receipt.canvas must immediately contain all 5 nodes!
		params, _ := json.Marshal(map[string]any{"canvasId": canvasID, "taskId": task.ID, "nodeId": "root", "outputIndex": 0})
		res, err := svc.workspaceOperations().Execute(operations.Request{
			Op:     "canvas.task.bind",
			OpID:   localtask.AttachNodeEffectKey(task.ID, "root", 0),
			UserID: "local",
			Caller: operations.ManualCaller(false),
			Params: params,
		})
		if err != nil {
			t.Fatalf("canvas.task.bind failed: %v", err)
		}
		receipt, _ := res.Result.(map[string]any)
		canvasDoc, _ := receipt["canvas"].(map[string]any)
		nodes, _ := canvasDoc["nodes"].([]any)
		if len(nodes) != 5 {
			t.Fatalf("expected 5 nodes in live bind receipt.canvas, got %d", len(nodes))
		}
		for i, rawNode := range nodes {
			node := rawNode.(map[string]any)
			meta := node["metadata"].(map[string]any)
			if node["id"] != localtask.SeedreamOutputNodeID(task, i) {
				t.Fatalf("node[%d].id = %v, want %s", i, node["id"], localtask.SeedreamOutputNodeID(task, i))
			}
			if meta["storageKey"] != fmt.Sprintf("resource:nb3-res-%d", i) {
				t.Fatalf("node[%d].storageKey = %v, want resource:nb3-res-%d", i, meta["storageKey"], i)
			}
			if history, ok := meta["imageHistory"].([]any); ok && len(history) != 1 {
				t.Fatalf("node[%d].imageHistory len = %d, want 1 (must not inherit root history)", i, len(history))
			}
		}
	})

	t.Run("svg_plus_png_pair_expands_into_two_distinct_nodes", func(t *testing.T) {
		svc, canvasID, revision := newAssistantTurnService(t)
		db := svc.repo.DB()
		task := model.Task{
			ID: "nb3-svg-pair", UserID: "local", ProjectID: canvasID, Type: "canvas_image",
			Model: "beeftv::nano-banana-3", Status: model.TaskStatusSucceeded,
			InputJSON: `{"metadata":{"nodeId":"root"}}`, CreatedAt: time.Now(), UpdatedAt: time.Now(),
		}
		if err := db.Create(&model.Resource{ID: "nb3-svg-0", UserID: "local", Kind: "image", MimeType: "image/svg+xml", Status: model.ResourceStatusReady, Width: 0, Height: 0, Size: 2048}).Error; err != nil {
			t.Fatal(err)
		}
		if err := db.Create(&model.Resource{ID: "nb3-png-1", UserID: "local", Kind: "image", MimeType: "image/png", Status: model.ResourceStatusReady, Width: 2048, Height: 2048, Size: 4096}).Error; err != nil {
			t.Fatal(err)
		}
		result, _ := json.Marshal(map[string]any{"images": []map[string]any{
			{"resourceId": "nb3-svg-0", "storageKey": "resource:nb3-svg-0"},
			{"resourceId": "nb3-png-1", "storageKey": "resource:nb3-png-1"},
		}})
		task.ResultJSON = string(result)
		if err := db.Create(&task).Error; err != nil {
			t.Fatal(err)
		}
		raw, _ := json.Marshal(map[string]any{
			"id": canvasID, "title": "NB3 SVG", "revision": revision,
			"nodes": []any{
				map[string]any{"id": "root", "type": "image", "title": "分层海报", "position": map[string]any{"x": 0, "y": 0}, "width": 340, "height": 340,
					"metadata": map[string]any{"taskId": task.ID, "status": "loading"}},
			},
			"connections": []any{},
		})
		if _, err := svc.UpsertUserCanvasProject("local", raw); err != nil {
			t.Fatal(err)
		}
		if err := svc.DeliverSucceededTask(task); err != nil {
			t.Fatal(err)
		}
		gotRaw, err := svc.UserCanvasProject("local", canvasID)
		if err != nil {
			t.Fatal(err)
		}
		var doc map[string]any
		if err := json.Unmarshal(gotRaw, &doc); err != nil {
			t.Fatal(err)
		}
		nodes := doc["nodes"].([]any)
		if len(nodes) != 2 {
			t.Fatalf("expected 2 nodes for SVG+PNG pair, got %d", len(nodes))
		}
		meta0 := nodes[0].(map[string]any)["metadata"].(map[string]any)
		meta1 := nodes[1].(map[string]any)["metadata"].(map[string]any)
		if meta0["mimeType"] != "image/svg+xml" || meta1["mimeType"] != "image/png" {
			t.Fatalf("unexpected mime types: node0=%v node1=%v", meta0["mimeType"], meta1["mimeType"])
		}
	})

	t.Run("siblings_strip_preview_layer_provider_meta_and_refresh_bind_receipt", func(t *testing.T) {
		svc, canvasID, revision := newAssistantTurnService(t)
		db := svc.repo.DB()
		task := model.Task{
			ID: "nb3-clean-meta", UserID: "local", ProjectID: canvasID, Type: "canvas_image",
			Model: "beeftv::nano-banana-3", Prompt: "clean sibling metadata", Status: model.TaskStatusSucceeded,
			InputJSON: `{"metadata":{"nodeId":"root"},"config":{"size":"2048x2048","quality":"2k"}}`,
			CreatedAt: time.Now(), UpdatedAt: time.Now(),
		}
		images := make([]map[string]any, 0, 2)
		for i := 0; i < 2; i++ {
			resID := fmt.Sprintf("nb3-meta-res-%d", i)
			if err := db.Create(&model.Resource{ID: resID, UserID: "local", Kind: "image", MimeType: "image/png", Status: model.ResourceStatusReady, Width: 2048, Height: 2048, Size: 2048}).Error; err != nil {
				t.Fatal(err)
			}
			images = append(images, map[string]any{"resourceId": resID, "storageKey": "resource:" + resID})
		}
		resultJSON, _ := json.Marshal(map[string]any{"images": images})
		task.ResultJSON = string(resultJSON)
		if err := db.Create(&task).Error; err != nil {
			t.Fatal(err)
		}
		// Materialize outputs before root carries taskId on canvas (simulating live bind race).
		if err := svc.DeliverSucceededTask(task); err != nil {
			t.Fatal(err)
		}
		raw, _ := json.Marshal(map[string]any{
			"id": canvasID, "title": "NB3 Clean Meta", "revision": revision,
			"nodes": []any{
				map[string]any{
					"id": "root", "type": "image", "title": "原图节点",
					"position": map[string]any{"x": 100, "y": 100}, "width": 340, "height": 340,
					"metadata": map[string]any{
						"taskId":         task.ID,
						"status":         "loading",
						"previewContent": "/api/files/old-preview-image",
						"imageLayer":     map[string]any{"name": "stale-layer", "imageIndex": 0},
						"providerAsset":  map[string]any{"id": "stale-provider-asset"},
					},
				},
			},
			"connections": []any{},
		})
		if _, err := svc.UpsertUserCanvasProject("local", raw); err != nil {
			t.Fatal(err)
		}
		params, _ := json.Marshal(map[string]any{
			"canvasId": canvasID, "nodeId": "root", "taskId": task.ID, "outputIndex": 0,
		})
		res, err := svc.workspaceOperations().Execute(operations.Request{
			Op:     "canvas.task.bind",
			OpID:   localtask.AttachNodeEffectKey(task.ID, "root", 0),
			UserID: "local",
			Caller: operations.ManualCaller(false),
			Params: params,
		})
		if err != nil {
			t.Fatalf("canvas.task.bind failed: %v", err)
		}
		receipt := res.Result.(map[string]any)
		canvasDoc := receipt["canvas"].(map[string]any)
		nodes := canvasDoc["nodes"].([]any)
		if len(nodes) != 2 {
			t.Fatalf("expected 2 nodes, got %d", len(nodes))
		}
		siblingMeta := nodes[1].(map[string]any)["metadata"].(map[string]any)
		for _, forbidden := range []string{"previewContent", "imageLayer", "providerAsset"} {
			if _, exists := siblingMeta[forbidden]; exists {
				t.Fatalf("sibling node must not inherit %s from root", forbidden)
			}
		}
		history, _ := siblingMeta["imageHistory"].([]any)
		if len(history) != 1 {
			t.Fatalf("expected 1 imageHistory entry on sibling, got %d", len(history))
		}
		entry, _ := history[0].(map[string]any)
		if entry["prompt"] != "clean sibling metadata" || entry["model"] != "beeftv::nano-banana-3" {
			t.Fatalf("expected sibling imageHistory[0] to include task prompt/model, got prompt=%v model=%v", entry["prompt"], entry["model"])
		}
		// Operation receipt revision and bound root node must match the post-expansion canvas revision.
		if gotRev, ok := receipt["revision"].(int64); ok && gotRev != int64(canvasDoc["revision"].(float64)) {
			t.Fatalf("receipt revision %d != canvas revision %v", gotRev, canvasDoc["revision"])
		}
		if boundNode, ok := receipt["node"].(map[string]any); ok {
			boundMeta, _ := boundNode["metadata"].(map[string]any)
			outputIDs, _ := boundMeta["generationOutputNodeIds"].([]any)
			if len(outputIDs) != 2 {
				t.Fatalf("receipt root node generationOutputNodeIds len = %d, want 2", len(outputIDs))
			}
		}
	})

	t.Run("missing_sibling_asset_does_not_rollback_primary_bind", func(t *testing.T) {
		svc, canvasID, revision := newAssistantTurnService(t)
		db := svc.repo.DB()
		task := model.Task{
			ID: "nb3-missing-sibling", UserID: "local", ProjectID: canvasID, Type: "canvas_image",
			Model: "beeftv::nano-banana-3", Status: model.TaskStatusSucceeded,
			InputJSON: `{"metadata":{"nodeId":"root"}}`, CreatedAt: time.Now(), UpdatedAt: time.Now(),
		}
		images := make([]map[string]any, 0, 3)
		for i := 0; i < 3; i++ {
			resID := fmt.Sprintf("nb3-miss-res-%d", i)
			if err := db.Create(&model.Resource{ID: resID, UserID: "local", Kind: "image", MimeType: "image/png", Status: model.ResourceStatusReady, Width: 1024, Height: 1024, Size: 1024}).Error; err != nil {
				t.Fatal(err)
			}
			images = append(images, map[string]any{"resourceId": resID, "storageKey": "resource:" + resID})
		}
		resultJSON, _ := json.Marshal(map[string]any{"images": images})
		task.ResultJSON = string(resultJSON)
		if err := db.Create(&task).Error; err != nil {
			t.Fatal(err)
		}
		if err := svc.DeliverSucceededTask(task); err != nil {
			t.Fatal(err)
		}
		raw, _ := json.Marshal(map[string]any{
			"id": canvasID, "title": "NB3 Missing Sibling", "revision": revision,
			"nodes": []any{
				map[string]any{"id": "root", "type": "image", "title": "生图", "position": map[string]any{"x": 0, "y": 0}, "width": 340, "height": 340,
					"metadata": map[string]any{"taskId": task.ID, "status": "loading"}},
			},
			"connections": []any{},
		})
		if _, err := svc.UpsertUserCanvasProject("local", raw); err != nil {
			t.Fatal(err)
		}
		outputs, err := svc.generationDeliverer().LoadedOutputs(task.ID)
		if err != nil {
			t.Fatal(err)
		}
		// Delete sibling output 1's asset to simulate user deleting it from the library before bind.
		if err := db.Where("id = ?", outputs[1].MaterializedAssetID).Delete(&model.Asset{}).Error; err != nil {
			t.Fatal(err)
		}
		params, _ := json.Marshal(map[string]any{
			"canvasId": canvasID, "nodeId": "root", "taskId": task.ID, "outputIndex": 0,
		})
		res, err := svc.workspaceOperations().Execute(operations.Request{
			Op:     "canvas.task.bind",
			OpID:   localtask.AttachNodeEffectKey(task.ID, "root", 0),
			UserID: "local",
			Caller: operations.ManualCaller(false),
			Params: params,
		})
		if err != nil {
			t.Fatalf("canvas.task.bind must not fail when one sibling asset is missing: %v", err)
		}
		receipt := res.Result.(map[string]any)
		nodes := receipt["canvas"].(map[string]any)["nodes"].([]any)
		if len(nodes) != 2 {
			t.Fatalf("expected 2 surviving ready nodes (root + output 2), got %d", len(nodes))
		}
		if nodes[1].(map[string]any)["id"] != localtask.SeedreamOutputNodeID(task, 2) {
			t.Fatalf("expected surviving sibling output index 2, got %v", nodes[1].(map[string]any)["id"])
		}
	})
}
