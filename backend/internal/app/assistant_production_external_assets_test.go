package app

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"infinite-canvas/backend/internal/assistantturns"
	"infinite-canvas/backend/internal/generation"
	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/operations"
	localtask "infinite-canvas/backend/internal/task"
)

func TestProductionTaskInputProviderAssetOnlyNodeAndInlineExternalAssets(t *testing.T) {
	svc, _, _ := newAssistantTurnService(t)
	if err := svc.SaveLocalModelConfig([]byte(`{"videoModel":"ark::doubao-seedance-2-0","channels":[{"id":"ark","enabled":true,"baseUrl":"https://ark.cn-beijing.volces.com/api/v3","apiKey":"test-only","models":["doubao-seedance-2-0"],"modelProfiles":[{"model":"doubao-seedance-2-0","capability":"video","protocol":"volcengine-ark-video"}]}]}`)); err != nil {
		t.Fatal(err)
	}
	thumbURL := "https://preview.example.invalid/do-not-leak-thumbnail.jpg"
	refNode := map[string]any{
		"id":    "ext-img-node",
		"type":  "image",
		"title": "外部人物参考",
		"metadata": map[string]any{
			"status":   "success",
			"content":  thumbURL,
			"mimeType": "image/jpeg",
			"width":    float64(1024),
			"height":   float64(1536),
			"providerAsset": map[string]any{
				"uri":        "asset://ark-portrait-1",
				"protocols":  []any{"volcengine-ark-video"},
				"sourceId":   "ark-lib",
				"sourceName": "火山素材库",
			},
		},
	}
	videoNode := map[string]any{
		"id":    "vid-node",
		"type":  "video",
		"title": "主镜头",
		"metadata": map[string]any{
			"model":  "ark::doubao-seedance-2-0",
			"prompt": "参考 @图片1 和 @[external:ark-lib:audio-9] 生成镜头",
			"externalAssetReferences": map[string]any{
				"ark-lib:audio-9": map[string]any{
					"id":         "external:ark-lib:audio-9",
					"title":      "雨夜配乐",
					"kind":       "audio",
					"previewUrl": "https://preview.example.invalid/audio-thumb.png",
					"mimeType":   "audio/mpeg",
					"durationMs": float64(5000),
					"providerAsset": map[string]any{
						"uri":        "asset://ark-audio-9",
						"protocols":  []any{"volcengine-ark-video"},
						"sourceId":   "ark-lib",
						"sourceName": "火山素材库",
					},
				},
			},
		},
	}
	doc := map[string]any{
		"nodes":       []any{refNode, videoNode},
		"connections": []any{map[string]any{"id": "e1", "fromNodeId": "ext-img-node", "toNodeId": "vid-node"}},
	}
	domain := svc.BindDomain(nil).(*operationSession)
	targets, err := operations.GenerationTargets(domain, doc, []string{"vid-node"})
	if err != nil {
		t.Fatalf("GenerationTargets failed: %v", err)
	}
	if len(targets) != 1 || len(targets[0].ExternalAssets) != 1 {
		t.Fatalf("expected 1 target with 1 inline external asset, got %+v", targets)
	}

	input, err := domain.productionTaskInput("local", targets[0], map[string]map[string]any{
		"ext-img-node": refNode,
		"vid-node":     videoNode,
	})
	if err != nil {
		t.Fatalf("productionTaskInput failed: %v", err)
	}
	encoded, err := json.Marshal(input)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), thumbURL) || strings.Contains(string(encoded), "audio-thumb.png") {
		t.Fatalf("preview thumbnail leaked into productionTaskInput: %s", string(encoded))
	}

	var parsed generation.Input
	if err := json.Unmarshal(encoded, &parsed); err != nil {
		t.Fatal(err)
	}
	if len(parsed.ReferenceImages) != 1 || parsed.ReferenceImages[0].URL != "asset://ark-portrait-1" || parsed.ReferenceImages[0].StorageKey != "" {
		t.Fatalf("unexpected referenceImages: %+v", parsed.ReferenceImages)
	}
	if parsed.ReferenceImages[0].ProviderAsset == nil || parsed.ReferenceImages[0].ProviderAsset.URI != "asset://ark-portrait-1" {
		t.Fatalf("missing providerAsset on referenceImages[0]: %+v", parsed.ReferenceImages[0])
	}
	if len(parsed.ReferenceAudios) != 1 || parsed.ReferenceAudios[0].URL != "asset://ark-audio-9" || parsed.ReferenceAudios[0].ProviderAsset == nil {
		t.Fatalf("unexpected referenceAudios: %+v", parsed.ReferenceAudios)
	}
}

func TestPrepareAssistantProductionPropagatesTurnExternalAssets(t *testing.T) {
	svc, canvasID, _ := newAssistantTurnService(t)
	if err := svc.SaveLocalModelConfig([]byte(`{"imageModel":"custom::image","videoModel":"ark::doubao-seedance-2-0","channels":[{"id":"custom","enabled":true,"baseUrl":"https://example.invalid/v1","apiKey":"test-only","models":["image"],"modelProfiles":[{"model":"image","capability":"image","protocol":"openai-image"}]},{"id":"ark","enabled":true,"baseUrl":"https://ark.cn-beijing.volces.com/api/v3","apiKey":"test-only","interfaceType":"volcengine-ark-video","models":["doubao-seedance-2-0"],"modelProfiles":[{"model":"doubao-seedance-2-0","capability":"video"}]}]}`)); err != nil {
		t.Fatal(err)
	}
	raw, err := svc.UserCanvasProject("local", canvasID)
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	doc["nodes"] = []any{
		map[string]any{
			"id":    "img-root",
			"type":  "image",
			"title": "首帧图",
			"metadata": map[string]any{
				"prompt": "雨夜街角",
				"size":   "9:16",
				"count":  1,
			},
		},
		map[string]any{
			"id":    "vid-ext-cont",
			"type":  "video",
			"title": "外部素材续跑镜头",
			"metadata": map[string]any{
				"model":         "ark::doubao-seedance-2-0",
				"prompt":        "参考 @[external:ark:actor/hero-1] 生成镜头",
				"seconds":       5,
				"generateAudio": false,
			},
		},
	}
	doc["connections"] = []any{
		map[string]any{"id": "edge-1", "fromNodeId": "img-root", "toNodeId": "vid-ext-cont"},
	}
	raw, _ = json.Marshal(doc)
	if _, err := svc.UpsertUserCanvasProject("local", raw); err != nil {
		t.Fatal(err)
	}

	const sourceTurn = "aabbccdd11223344"
	extRef := assistantturns.ExternalAssetRef{
		ID:    "external:ark:actor/hero-1",
		Title: "主角参考",
		Kind:  "image",
		ProviderAsset: generation.ProviderAssetRef{
			URI:       "asset://ark-hero-1",
			Protocols: []string{"volcengine-ark-video"},
		},
	}
	if _, err := svc.BeginAssistantTurn("local", canvasID, sourceTurn, AssistantTurnInput{
		ExternalAssets: []assistantturns.ExternalAssetRef{extRef},
	}); err != nil {
		t.Fatalf("BeginAssistantTurn: %v", err)
	}
	if err := svc.AssistantTurns().BindDurableSession("local", sourceTurn, backgroundContinuationSession, false); err != nil {
		t.Fatalf("BindDurableSession: %v", err)
	}
	if err := svc.FinalizeAssistantTurn(sourceTurn); err != nil {
		t.Fatalf("FinalizeAssistantTurn: %v", err)
	}

	targets, err := operations.GenerationTargetsForUser(
		svc.BindDomain(nil),
		"local",
		doc,
		[]string{"img-root", "vid-ext-cont"},
		operations.ExternalAssetResolverForTurn(svc.Database(), "local", sourceTurn),
	)
	if err != nil {
		t.Fatalf("GenerationTargetsForUser: %v", err)
	}
	res, err := svc.ConfirmAssistantProduction("local", sourceTurn, AssistantProductionConfirmation{
		CanvasID:   canvasID,
		ProposalID: "gp-ext-cont",
		Kind:       "image",
		NodeIDs:    []string{"img-root"},
		Targets:    targets,
	})
	if err != nil {
		t.Fatalf("ConfirmAssistantProduction: %v", err)
	}
	continuationID := res.(map[string]any)["continuationId"].(string)

	// Mark upstream img-root succeeded + bound so continuation advances to vid-ext-cont.
	var imgTask model.Task
	if err := svc.Database().First(&imgTask, "client_operation_id = ?", "proposal:gp-ext-cont:img-root").Error; err != nil {
		t.Fatal(err)
	}
	if err := svc.Database().Model(&imgTask).Update("status", model.TaskStatusSucceeded).Error; err != nil {
		t.Fatal(err)
	}
	if err := svc.Database().Create(&model.Resource{ID: "res-img-root", UserID: "local", Status: model.ResourceStatusReady}).Error; err != nil {
		t.Fatal(err)
	}
	outJSON, _ := json.Marshal(localtask.CanonicalOutput{OutputIndex: 0, MediaType: "image", ResourceID: "res-img-root", TargetBinding: &localtask.TargetBinding{NodeID: "img-root"}})
	if err := svc.Database().Create(&model.Result{ID: "result-img-root", UserID: "local", TaskID: imgTask.ID, Kind: localtask.ResultKindGenerationOutput, Payload: string(outJSON)}).Error; err != nil {
		t.Fatal(err)
	}
	raw, _ = svc.UserCanvasProject("local", canvasID)
	_ = json.Unmarshal(raw, &doc)
	for _, value := range doc["nodes"].([]any) {
		node := value.(map[string]any)
		if node["id"] == "img-root" {
			meta := node["metadata"].(map[string]any)
			meta["status"], meta["taskStatus"], meta["storageKey"] = "success", "succeeded", "resource:res-img-root"
		}
	}
	raw, _ = json.Marshal(doc)
	if _, err := svc.UpsertUserCanvasProject("local", raw); err != nil {
		t.Fatal(err)
	}

	// Advancing continuation invokes prepareAssistantProduction inside a tx, which must
	// resolve session-scoped @[external:...] via ExternalAssetResolverForTurn and admit vid-ext-cont.
	_, err = svc.ClaimAssistantContinuation("local", continuationID)
	var turnErr *assistantturns.Error
	if !errors.As(err, &turnErr) || turnErr.Reason != "continuation_waiting" {
		t.Fatalf("expected continuation_waiting after admitting vid-ext-cont, got %v", err)
	}
	var vidTask model.Task
	if err := svc.Database().First(&vidTask, "client_operation_id = ?", "proposal:gp-ext-cont:vid-ext-cont").Error; err != nil {
		t.Fatalf("expected continuation to admit vid-ext-cont task: %v", err)
	}
	var parsed generation.Input
	if err := json.Unmarshal([]byte(vidTask.InputJSON), &parsed); err != nil {
		t.Fatal(err)
	}
	foundExternal := false
	for _, img := range parsed.ReferenceImages {
		if img.URL == "asset://ark-hero-1" && img.ProviderAsset != nil && img.ProviderAsset.URI == "asset://ark-hero-1" {
			foundExternal = true
		}
	}
	if !foundExternal {
		t.Fatalf("expected admitted continuation video task to include session-scoped external asset URI, got %+v", parsed.ReferenceImages)
	}
}
