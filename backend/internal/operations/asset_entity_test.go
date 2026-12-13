package operations_test

import (
	"encoding/json"
	"strings"
	"testing"

	"infinite-canvas/backend/internal/agentops"
	"infinite-canvas/backend/internal/app"
	"infinite-canvas/backend/internal/assistantturns"
	"infinite-canvas/backend/internal/canvas"
	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/modelcatalog"
	"infinite-canvas/backend/internal/operations"
)

type catalogDomainWrapper struct {
	operations.Domain
	catalog *modelcatalog.CatalogResponse
}

func (c catalogDomainWrapper) AgentModelCatalog() (*modelcatalog.CatalogResponse, error) {
	return c.catalog, nil
}

func (c catalogDomainWrapper) ResolveAssistantGenerationModel(kind, selected string) (operations.AssistantGenerationModel, error) {
	if selected != "" {
		return operations.AssistantGenerationModel{ModelKey: selected, Display: selected, Revision: 1}, nil
	}
	return c.Domain.ResolveAssistantGenerationModel(kind, selected)
}

func TestAssetEntityUpsertAndBindAndHydrate(t *testing.T) {
	h := newHarness(t)

	// Seed owned ready image & audio resources for testing.
	imgRes1 := model.Resource{
		ID:       "res-char-img-1",
		UserID:   h.userID,
		Kind:     "image",
		MimeType: "image/png",
		Size:     2048,
		Width:    1024,
		Height:   1536,
		Status:   model.ResourceStatusReady,
	}
	imgRes2 := model.Resource{
		ID:       "res-char-img-2",
		UserID:   h.userID,
		Kind:     "image",
		MimeType: "image/png",
		Size:     2048,
		Width:    1024,
		Height:   1536,
		Status:   model.ResourceStatusReady,
	}
	imgRes3 := model.Resource{
		ID:       "res-char-img-3",
		UserID:   h.userID,
		Kind:     "image",
		MimeType: "image/png",
		Size:     2048,
		Width:    1024,
		Height:   1536,
		Status:   model.ResourceStatusReady,
	}
	audRes := model.Resource{
		ID:         "res-char-aud-1",
		UserID:     h.userID,
		Kind:       "audio",
		MimeType:   "audio/mpeg",
		Size:       4096,
		DurationMs: 6500,
		Status:     model.ResourceStatusReady,
	}
	for _, r := range []model.Resource{imgRes1, imgRes2, imgRes3, audRes} {
		if err := h.service.Database().Create(&r).Error; err != nil {
			t.Fatal(err)
		}
	}

	// 1. Create a unified Character Card + place on canvas in one call.
	rev0 := h.revision
	createdRes, err := h.execute(t, operations.ManualCaller(false), "asset.entity.upsert", "entity-create-1", map[string]any{
		"canvasId":         h.canvasID,
		"expectedRevision": rev0,
		"placeOnCanvas":    true,
		"category":         "character",
		"title":            "林晚",
		"definition": map[string]any{
			"role":       "深夜咖啡馆女主",
			"appearance": "26岁，齐肩黑发微卷",
			"clothing":   "米白色风衣",
		},
		"representations": []map[string]any{
			{"resourceId": imgRes1.ID, "role": "primary", "label": "定妆主图"},
			{"resourceId": imgRes2.ID, "role": "turnaround_sheet", "label": "三视图"},
			{"resourceId": imgRes3.ID, "role": "side", "label": "侧面"},
		},
		"voice": map[string]any{
			"voiceName":        "林晚低沉声线",
			"timbre":           "克制冷静",
			"sampleResourceId": audRes.ID,
			"instructions":     "语速偏慢",
		},
		"tags": []string{"女主", "雨夜"},
	})
	if err != nil {
		t.Fatalf("asset.entity.upsert create failed: %v", err)
	}
	payload := createdRes.Result.(map[string]any)
	assetID, _ := payload["assetId"].(string)
	nodeID, _ := payload["nodeId"].(string)
	if assetID == "" || nodeID == "" || payload["placedOnCanvas"] != true || payload["nodeCreated"] != true || payload["hasVoice"] != true {
		t.Fatalf("unexpected create payload: %#v", payload)
	}

	// Verify stored Asset is unified (primary_version_id == "").
	stored, err := h.service.BindDomain(nil).OwnedAsset(h.userID, assetID)
	if err != nil || stored == nil {
		t.Fatalf("stored asset missing: err=%v", err)
	}
	if stored.Kind != "entity" || stored.PrimaryVersionID != "" || stored.Title != "林晚" {
		t.Fatalf("unexpected stored asset: %#v", stored)
	}

	// Verify canvas node has canonical Subject Card metadata.
	node := h.node(t, nodeID)
	meta := nodeMeta(node)
	if node["type"] != "text" || meta["workflowKind"] != "character" || meta["characterAssetId"] != assetID {
		t.Fatalf("unexpected canvas entity node: %#v", node)
	}
	if meta["characterVisualStatus"] != "ready" || meta["characterVoiceStatus"] != "ready" {
		t.Fatalf("visual/voice status not ready: %#v", meta)
	}

	// 2. Updating the same entity with placeOnCanvas: true updates in place (nodeCreated=false) without duplicating.
	rev1 := createdRes.Revision
	updatedRes, err := h.execute(t, operations.ManualCaller(false), "asset.entity.upsert", "entity-update-1", map[string]any{
		"id":               assetID,
		"canvasId":         h.canvasID,
		"expectedRevision": rev1,
		"placeOnCanvas":    true,
		"definition":       map[string]any{"props": "旧黄铜怀表"},
	})
	if err != nil {
		t.Fatalf("asset.entity.upsert update failed: %v", err)
	}
	updatedPayload := updatedRes.Result.(map[string]any)
	if updatedPayload["nodeId"] != nodeID || updatedPayload["created"] != false || updatedPayload["nodeCreated"] != false {
		t.Fatalf("expected in-place update on node %s, got %#v", nodeID, updatedPayload)
	}
	updatedMeta := nodeMeta(h.node(t, nodeID))
	if promptStr, _ := updatedMeta["characterPrompt"].(string); !strings.Contains(promptStr, "旧黄铜怀表") || !strings.Contains(promptStr, "米白色风衣") {
		t.Fatalf("expected merged definition fields in prompt, got: %s", promptStr)
	}

	// 3. Updating an existing entity preserves folderId, status, voice.profileId, and unknown extension fields (DSH #2).
	folder := model.AssetFolder{ID: "folder-cast", UserID: h.userID, Name: "主演"}
	if err := h.service.Database().Create(&folder).Error; err != nil {
		t.Fatal(err)
	}
	preExistingRaw := `{"id":"entity-keep-fields","folderId":"folder-cast","status":"draft","kind":"entity","category":"character","title":"陆沉","coverUrl":"","tags":["男主"],"customExt":"keep-me","data":{"definition":{"role":"侦探"},"voice":{"profileId":"vp-123","voiceKey":"male-calm","instructions":"低沉"}},"createdAt":"2026-12-01T00:00:00Z","updatedAt":"2026-12-01T00:00:00Z"}`
	if _, err := h.service.UpsertUserAsset(h.userID, json.RawMessage(preExistingRaw)); err != nil {
		t.Fatal(err)
	}
	if _, err := h.execute(t, operations.ManualCaller(false), "asset.entity.upsert", "entity-preserve-1", map[string]any{
		"id":         "entity-keep-fields",
		"definition": map[string]any{"clothing": "深灰色长风衣"},
	}); err != nil {
		t.Fatalf("update existing entity with folder/status/profileId failed: %v", err)
	}
	keptAsset, err := h.service.BindDomain(nil).OwnedAsset(h.userID, "entity-keep-fields")
	if err != nil || keptAsset == nil {
		t.Fatalf("re-read preserved asset failed: %v", err)
	}
	if keptAsset.FolderID != "folder-cast" || keptAsset.Status != model.AssetVersionStatusDraft {
		t.Fatalf("expected folderId=folder-cast status=draft, got folder=%q status=%q", keptAsset.FolderID, keptAsset.Status)
	}
	var keptJSON map[string]any
	if err := json.Unmarshal([]byte(keptAsset.PayloadJSON), &keptJSON); err != nil {
		t.Fatal(err)
	}
	if keptJSON["customExt"] != "keep-me" {
		t.Fatalf("expected customExt preserved, got %#v", keptJSON["customExt"])
	}
	keptVoice := keptJSON["data"].(map[string]any)["voice"].(map[string]any)
	if keptVoice["profileId"] != "vp-123" || keptVoice["voiceKey"] != "male-calm" {
		t.Fatalf("expected voice.profileId and voiceKey preserved, got %#v", keptVoice)
	}

	// 3b. Partial voice update (instructions only) preserves voiceKey & profileId; switching voiceKey clears stale profileId.
	if _, err := h.execute(t, operations.ManualCaller(false), "asset.entity.upsert", "entity-voice-partial-1", map[string]any{
		"id":    "entity-keep-fields",
		"voice": map[string]any{"instructions": "语速沉稳缓慢"},
	}); err != nil {
		t.Fatalf("partial voice update failed: %v", err)
	}
	afterPartial, _ := h.service.BindDomain(nil).OwnedAsset(h.userID, "entity-keep-fields")
	var partialJSON map[string]any
	_ = json.Unmarshal([]byte(afterPartial.PayloadJSON), &partialJSON)
	partialVoice := partialJSON["data"].(map[string]any)["voice"].(map[string]any)
	if partialVoice["voiceKey"] != "male-calm" || partialVoice["profileId"] != "vp-123" || partialVoice["instructions"] != "语速沉稳缓慢" {
		t.Fatalf("expected partial voice update to preserve voiceKey/profileId and update instructions, got %#v", partialVoice)
	}
	if _, err := h.execute(t, operations.ManualCaller(false), "asset.entity.upsert", "entity-voice-switch-1", map[string]any{
		"id":    "entity-keep-fields",
		"voice": map[string]any{"voiceKey": "male-sharp"},
	}); err != nil {
		t.Fatalf("voiceKey switch failed: %v", err)
	}
	afterSwitch, _ := h.service.BindDomain(nil).OwnedAsset(h.userID, "entity-keep-fields")
	var switchJSON map[string]any
	_ = json.Unmarshal([]byte(afterSwitch.PayloadJSON), &switchJSON)
	switchVoice := switchJSON["data"].(map[string]any)["voice"].(map[string]any)
	if switchVoice["voiceKey"] != "male-sharp" {
		t.Fatalf("expected voiceKey=male-sharp, got %#v", switchVoice)
	}
	if _, staleProfile := switchVoice["profileId"]; staleProfile {
		t.Fatalf("expected stale profileId cleared when switching voiceKey, got %#v", switchVoice)
	}
	// Restore original voiceKey so downstream preset-voice test keeps working.
	if _, err := h.execute(t, operations.ManualCaller(false), "asset.entity.upsert", "entity-voice-restore-1", map[string]any{
		"id":    "entity-keep-fields",
		"voice": map[string]any{"voiceKey": "male-calm", "instructions": "低沉"},
	}); err != nil {
		t.Fatalf("voice restore failed: %v", err)
	}

	// 4. Reject voice on non-character category, non-image rep, non-audio voice sample.
	if _, err := h.execute(t, operations.ManualCaller(false), "asset.entity.upsert", "entity-prop-voice", map[string]any{
		"category": "prop", "title": "怀表", "voice": map[string]any{"voiceName": "bad"},
	}); err == nil {
		t.Fatal("expected prop with voice to fail")
	}
	if _, err := h.execute(t, operations.ManualCaller(false), "asset.entity.upsert", "entity-bad-rep", map[string]any{
		"category": "character", "title": "错图角色", "representations": []map[string]any{{"resourceId": audRes.ID}},
	}); err == nil {
		t.Fatal("expected audio resource in representations to fail")
	}
	if _, err := h.execute(t, operations.ManualCaller(false), "asset.entity.upsert", "entity-bad-voice", map[string]any{
		"category": "character", "title": "错音角色", "voice": map[string]any{"sampleResourceId": imgRes1.ID},
	}); err == nil {
		t.Fatal("expected image resource in voice sample to fail")
	}

	// 5. canvas.nodes.create with inline content, whitespace content fallback (DSH #7), and conflict check.
	rev2 := updatedRes.Revision
	batchRes, err := h.execute(t, operations.ManualCaller(false), "canvas.nodes.create", "nodes-create-content", map[string]any{
		"canvasId":         h.canvasID,
		"expectedRevision": rev2,
		"nodes": []map[string]any{
			{"type": "text", "title": "分镜正文", "content": "雨夜咖啡馆推门特写"},
			{"type": "image", "title": "首帧图", "content": "9:16 竖屏特写，林晚回头"},
			{"type": "image", "title": "空白回退", "content": "   ", "prompt": "回退到prompt"},
			{"type": "text", "title": "空角色槽"},
		},
	})
	if err != nil {
		t.Fatalf("canvas.nodes.create with content failed: %v", err)
	}
	createdNodes := batchRes.Result.(map[string]any)["created"].([]any)
	textNodeID := createdNodes[0].(map[string]any)["id"].(string)
	imgNodeID := createdNodes[1].(map[string]any)["id"].(string)
	wsNodeID := createdNodes[2].(map[string]any)["id"].(string)
	slotNodeID := createdNodes[3].(map[string]any)["id"].(string)

	textMeta := nodeMeta(h.node(t, textNodeID))
	if textMeta["content"] != "雨夜咖啡馆推门特写" {
		t.Fatalf("expected text metadata.content populated, got %#v", textMeta)
	}
	if _, hasPrompt := textMeta["prompt"]; hasPrompt {
		t.Fatalf("expected text node without redundant metadata.prompt, got %#v", textMeta)
	}
	if nodeMeta(h.node(t, imgNodeID))["prompt"] != "9:16 竖屏特写，林晚回头" {
		t.Fatalf("expected image metadata.prompt populated from content")
	}
	if nodeMeta(h.node(t, wsNodeID))["prompt"] != "回退到prompt" {
		t.Fatalf("expected whitespace content to fall back to prompt, got %#v", nodeMeta(h.node(t, wsNodeID)))
	}
	if _, err := h.execute(t, operations.ManualCaller(false), "canvas.nodes.create", "nodes-create-conflict", map[string]any{
		"canvasId":         h.canvasID,
		"expectedRevision": batchRes.Revision,
		"nodes":            []map[string]any{{"type": "text", "title": "冲突", "prompt": "A", "content": "B"}},
	}); err == nil {
		t.Fatal("expected conflicting prompt and content to fail")
	}

	// 6. Bind unified entity onto text node; reject binding legacy versioned project_character (B5).
	bindRes, err := h.execute(t, operations.ManualCaller(false), "canvas.node.bind_asset", "bind-entity-1", map[string]any{
		"canvasId":         h.canvasID,
		"nodeId":           slotNodeID,
		"assetId":          assetID,
		"expectedRevision": batchRes.Revision,
	})
	if err != nil {
		t.Fatalf("canvas.node.bind_asset for entity failed: %v", err)
	}
	if bindRes.Result.(map[string]any)["category"] != "character" || nodeMeta(h.node(t, slotNodeID))["characterAssetId"] != assetID {
		t.Fatalf("unexpected bind entity result: %#v", bindRes.Result)
	}
	legacyAsset := model.Asset{
		ID:               "legacy-char-1",
		UserID:           h.userID,
		Kind:             "entity",
		Category:         model.AssetCategoryCharacter,
		Status:           model.AssetVersionStatusConfirmed,
		PrimaryVersionID: "ver-legacy-1",
		Title:            "旧版本化角色",
		PayloadJSON:      `{"id":"legacy-char-1","kind":"entity","category":"character","title":"旧版本化角色","coverUrl":"","tags":[],"data":{"definition":{}}}`,
	}
	if err := h.service.Database().Create(&legacyAsset).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := h.execute(t, operations.ManualCaller(false), "canvas.node.bind_asset", "bind-legacy-denied", map[string]any{
		"canvasId":         h.canvasID,
		"nodeId":           slotNodeID,
		"assetId":          legacyAsset.ID,
		"expectedRevision": bindRes.Revision,
	}); err == nil {
		t.Fatal("expected canvas.node.bind_asset to reject legacy versioned character")
	}

	// 7. AppendProductionReferenceMedia:
	// 7a. Audio target: injects referenceAudios, skips portrait images, prepends voice binding, and NEVER injects visual appearance (B3).
	domain := h.service.BindDomain(nil)
	lookupRes := func(rid string) (*model.Resource, error) {
		return domain.OwnedReadyResource(h.userID, rid)
	}
	nodesMap := map[string]map[string]any{nodeID: h.node(t, nodeID)}

	audioInput := map[string]any{"prompt": "林晚说：你来晚了。", "config": map[string]any{}}
	if err := operations.AppendProductionReferenceMedia(
		audioInput,
		h.userID,
		operations.GenerationTarget{Kind: "audio", ReferenceNodeIDs: []string{nodeID}},
		nodesMap,
		lookupRes,
		domain,
	); err != nil {
		t.Fatalf("AppendProductionReferenceMedia audio failed: %v", err)
	}
	if auds, _ := audioInput["referenceAudios"].([]any); len(auds) != 1 {
		t.Fatalf("expected 1 hydrated referenceAudio, got %#v", audioInput["referenceAudios"])
	}
	if imgs, _ := audioInput["referenceImages"].([]any); len(imgs) != 0 {
		t.Fatalf("expected audio target to skip portrait referenceImages when voice sample exists, got %#v", imgs)
	}
	audioPrompt := audioInput["prompt"].(string)
	if strings.Contains(audioPrompt, "@角色1") || strings.Contains(audioPrompt, "【角色音色参考】") {
		t.Fatalf("single-speaker audio prompt MUST NOT leak @角色1 binding header: %s", audioPrompt)
	}
	if strings.Contains(audioPrompt, "米白色风衣") || strings.Contains(audioPrompt, "齐肩黑发") {
		t.Fatalf("audio prompt MUST NOT contain visual character appearance: %s", audioPrompt)
	}

	// 7a-multi. Two voice-sampled characters on a multi-ref audio target DO prepend voice binding lines.
	multiVoiceNode2 := map[string]any{
		"id": "char-voice-2", "type": "text", "title": "林晚分身",
		"metadata": map[string]any{"workflowKind": "character", "characterAssetId": assetID},
	}
	multiAudioInput := map[string]any{"prompt": "林晚：你来晚了。\n对方：路上堵车。", "config": map[string]any{}}
	if err := operations.AppendProductionReferenceMedia(
		multiAudioInput,
		h.userID,
		operations.GenerationTarget{Kind: "audio", ReferenceNodeIDs: []string{nodeID, "char-voice-2"}},
		map[string]map[string]any{nodeID: nodesMap[nodeID], "char-voice-2": multiVoiceNode2},
		lookupRes,
		domain,
	); err != nil {
		t.Fatalf("multi-character audio hydration failed: %v", err)
	}
	if !strings.Contains(multiAudioInput["prompt"].(string), "@角色1（「林晚」）音色参考 @音频1。") {
		t.Fatalf("expected multi-character audio binding header, got: %s", multiAudioInput["prompt"])
	}

	// 7b. Single-character preset voiceKey applied to audio config without leaking visual text (B3).
	presetNode := map[string]any{
		"id": "preset-char-node", "type": "text", "title": "陆沉",
		"metadata": map[string]any{"workflowKind": "character", "characterAssetId": "entity-keep-fields"},
	}
	presetAudioInput := map[string]any{"prompt": "台词", "config": map[string]any{}}
	if err := operations.AppendProductionReferenceMedia(
		presetAudioInput,
		h.userID,
		operations.GenerationTarget{Kind: "audio", ReferenceNodeIDs: []string{"preset-char-node"}},
		map[string]map[string]any{"preset-char-node": presetNode},
		lookupRes,
		domain,
	); err != nil {
		t.Fatalf("preset voice audio hydration failed: %v", err)
	}
	if cfg := presetAudioInput["config"].(map[string]any); cfg["audioVoice"] != "male-calm" || cfg["audioInstructions"] != "低沉" {
		t.Fatalf("expected preset voiceKey/instructions applied to audio config, got %#v", cfg)
	}

	// 7c. Model-limit clamping for 2-image / 0-audio image_to_video model (DSH #1).
	limitedCatalog := &modelcatalog.CatalogResponse{
		Channels: []modelcatalog.PublicChannelCatalog{
			{
				ID: "beeftv",
				Models: []modelcatalog.PublicChannelModel{
					{
						ID:         "frame2-video",
						ModelKey:   "frame2-video",
						Capability: "video",
						Available:  true,
						CapabilityConfig: map[string]any{
							"version": 1,
							"video": map[string]any{
								"operations": []string{"image_to_video"},
								"references": map[string]any{"maxImages": 2, "maxVideos": 0, "maxAudios": 0},
							},
						},
					},
					{
						ID:         "ref-video",
						ModelKey:   "ref-video",
						Capability: "video",
						Available:  true,
						CapabilityConfig: map[string]any{
							"version": 1,
							"video": map[string]any{
								"operations": []string{"reference_to_video", "audio_to_video"},
								"references": map[string]any{"maxImages": 9, "maxVideos": 3, "maxAudios": 3},
								"operationReferences": map[string]any{
									"reference_to_video": map[string]any{"maxImages": 2, "maxAudios": 1},
									"audio_to_video":     map[string]any{"maxImages": 0, "maxAudios": 1},
								},
							},
						},
					},
				},
			},
		},
	}
	wrappedDomain := catalogDomainWrapper{Domain: domain, catalog: limitedCatalog}
	limitedVideoInput := map[string]any{"prompt": "林晚抬头看雨"}
	if err := operations.AppendProductionReferenceMedia(
		limitedVideoInput,
		h.userID,
		operations.GenerationTarget{Kind: "video", ModelKey: "beeftv::frame2-video", ReferenceNodeIDs: []string{nodeID}, Metadata: map[string]any{"videoEditOperation": "image_to_video"}},
		nodesMap,
		lookupRes,
		wrappedDomain,
	); err != nil {
		t.Fatalf("AppendProductionReferenceMedia frame2 video failed: %v", err)
	}
	if imgs, _ := limitedVideoInput["referenceImages"].([]any); len(imgs) != 2 {
		t.Fatalf("expected frame2-video capped at 2 referenceImages (out of 3), got %d", len(imgs))
	}
	if auds, _ := limitedVideoInput["referenceAudios"].([]any); len(auds) != 0 {
		t.Fatalf("expected 0-audio frame2-video to skip voice sample injection, got %#v", auds)
	}
	if !strings.Contains(limitedVideoInput["prompt"].(string), "米白色风衣") {
		t.Fatalf("expected video prompt to include character card description, got: %s", limitedVideoInput["prompt"])
	}

	// 7d. reference_to_video with nil Metadata falls back to operationReferences (maxImages=2, maxAudios=1), NOT global 9!
	refVideoInput := map[string]any{"prompt": "林晚抬头看雨"}
	if err := operations.AppendProductionReferenceMedia(
		refVideoInput,
		h.userID,
		operations.GenerationTarget{Kind: "video", ModelKey: "beeftv::ref-video", ReferenceNodeIDs: []string{nodeID}},
		nodesMap,
		lookupRes,
		wrappedDomain,
	); err != nil {
		t.Fatalf("AppendProductionReferenceMedia ref-video failed: %v", err)
	}
	if imgs, _ := refVideoInput["referenceImages"].([]any); len(imgs) != 2 {
		t.Fatalf("expected operationReferences maxImages=2 honored on nil Metadata, got %d", len(imgs))
	}
	if auds, _ := refVideoInput["referenceAudios"].([]any); len(auds) != 1 {
		t.Fatalf("expected ref-video to receive 1 voice audio, got %#v", auds)
	}
	if !strings.Contains(refVideoInput["prompt"].(string), "米白色风衣") {
		t.Fatalf("expected ref-video prompt to include character card description, got: %s", refVideoInput["prompt"])
	}

	// 7d2. audio_to_video injects 0 images and 1 voice sample.
	a2vInput := map[string]any{"prompt": "林晚独白"}
	if err := operations.AppendProductionReferenceMedia(
		a2vInput,
		h.userID,
		operations.GenerationTarget{Kind: "video", ModelKey: "beeftv::ref-video", ReferenceNodeIDs: []string{nodeID}, Metadata: map[string]any{"videoEditOperation": "audio_to_video"}},
		nodesMap,
		lookupRes,
		wrappedDomain,
	); err != nil {
		t.Fatalf("AppendProductionReferenceMedia audio_to_video failed: %v", err)
	}
	if imgs, _ := a2vInput["referenceImages"].([]any); len(imgs) != 0 {
		t.Fatalf("expected audio_to_video to inject 0 referenceImages, got %d", len(imgs))
	}
	if auds, _ := a2vInput["referenceAudios"].([]any); len(auds) != 1 {
		t.Fatalf("expected audio_to_video to inject 1 referenceAudio, got %#v", auds)
	}

	// 7e. Legacy versioned character node falls back to metadata.characterPrompt without being treated as empty unified doc (B5).
	legacyNode := map[string]any{
		"id": "legacy-node", "type": "text", "title": "旧角色",
		"metadata": map[string]any{"workflowKind": "character", "characterAssetId": legacyAsset.ID, "characterPrompt": "【旧角色设定保留】"},
	}
	legacyImgInput := map[string]any{"prompt": "镜头"}
	if err := operations.AppendProductionReferenceMedia(
		legacyImgInput,
		h.userID,
		operations.GenerationTarget{Kind: "image", ReferenceNodeIDs: []string{"legacy-node"}},
		map[string]map[string]any{"legacy-node": legacyNode},
		lookupRes,
		domain,
	); err != nil {
		t.Fatalf("legacy character fallback failed: %v", err)
	}
	if !strings.Contains(legacyImgInput["prompt"].(string), "【旧角色设定保留】") {
		t.Fatalf("expected legacy character metadata.characterPrompt preserved, got %#v", legacyImgInput["prompt"])
	}
}

func TestAssetEntityAssistantScopeAndUndo(t *testing.T) {
	h := newHarness(t)

	// Seed an out-of-scope entity card and an out-of-scope resource.
	foreignRes := model.Resource{
		ID: "res-foreign-img", UserID: h.userID, Kind: "image", MimeType: "image/png", Size: 1024, Width: 512, Height: 512, Status: model.ResourceStatusReady,
	}
	if err := h.service.Database().Create(&foreignRes).Error; err != nil {
		t.Fatal(err)
	}
	foreignRaw := `{"id":"entity-other-canvas","kind":"entity","category":"character","title":"其他画布角色","coverUrl":"","tags":[],"data":{"definition":{"role":"机密"}}}`
	if _, err := h.service.UpsertUserAsset(h.userID, json.RawMessage(foreignRaw)); err != nil {
		t.Fatal(err)
	}

	// 1. read-only assistant is denied.
	roScope := &agentops.AssistantScope{PermissionMode: assistantturns.PermissionReadOnly, CanvasID: h.canvasID}
	if _, err := h.execute(t, operations.AssistantCaller(roScope, false), "asset.entity.upsert", "ro-denied", map[string]any{
		"canvasId": h.canvasID, "title": "只读禁写",
	}); err == nil {
		t.Fatal("expected read-only assistant to be denied asset.entity.upsert")
	}

	// 2. canvas-mode assistant cannot overwrite or read an out-of-scope entity ID (B1).
	canvasScope := &agentops.AssistantScope{PermissionMode: assistantturns.PermissionCanvas, CanvasID: h.canvasID, AssetIDs: map[string]bool{}}
	if _, err := h.execute(t, operations.AssistantCaller(canvasScope, false), "asset.entity.upsert", "canvas-foreign-id", map[string]any{
		"id": "entity-other-canvas", "canvasId": h.canvasID, "title": "越权修改",
	}); err == nil {
		t.Fatal("expected canvas-mode assistant updating out-of-scope entity ID to be denied")
	}

	// 3. canvas-mode assistant cannot attach an out-of-scope resourceId not on current canvas (B1).
	if _, err := h.execute(t, operations.AssistantCaller(canvasScope, false), "asset.entity.upsert", "canvas-foreign-res", map[string]any{
		"canvasId":        h.canvasID,
		"title":           "越权引用资源",
		"representations": []map[string]any{{"resourceId": foreignRes.ID}},
	}); err == nil {
		t.Fatal("expected canvas-mode assistant attaching out-of-scope resourceId to be denied")
	}

	// 4. Full assistant turn lifecycle: Begin -> create+placeOnCanvas + library-only upsert + in-place update -> Finalize -> Undo (B2).
	turnID := "aabbccddeeff1122"
	revBefore, err := h.service.BeginAssistantTurn(h.userID, h.canvasID, turnID, app.AssistantTurnInput{
		PermissionMode: assistantturns.PermissionCanvas,
	})
	if err != nil {
		t.Fatalf("BeginAssistantTurn failed: %v", err)
	}
	turnScope := &agentops.AssistantScope{PermissionMode: assistantturns.PermissionCanvas, CanvasID: h.canvasID, AssetIDs: map[string]bool{}}
	execInTurn := func(opID string, params map[string]any) operations.Result {
		t.Helper()
		raw, _ := json.Marshal(params)
		res, execErr := h.registry.Execute(operations.Request{
			Op:           "asset.entity.upsert",
			OpID:         opID,
			UserID:       h.userID,
			TurnID:       turnID,
			TurnCanvasID: h.canvasID,
			Caller:       operations.AssistantCaller(turnScope, false),
			Params:       raw,
		})
		if execErr != nil {
			t.Fatalf("op %s failed: %v", opID, execErr)
		}
		return res
	}

	// Step A: create + place on canvas (nodeCreated=true)
	resA := execInTurn("turn-entity-1", map[string]any{
		"canvasId": h.canvasID, "expectedRevision": revBefore, "placeOnCanvas": true,
		"category": "character", "title": "林晚", "definition": map[string]any{"role": "女主"},
	})
	entityID := resA.Result.(map[string]any)["assetId"].(string)
	placedNodeID := resA.Result.(map[string]any)["nodeId"].(string)
	turnScope.AssetIDs[entityID] = true

	// Step B: library-only create (placeOnCanvas=false) in same turn must not break Finalize/Undo.
	_ = execInTurn("turn-entity-2", map[string]any{
		"canvasId": h.canvasID, "placeOnCanvas": false,
		"category": "prop", "title": "怀表", "definition": map[string]any{"material": "黄铜"},
	})

	// Step C: in-place update on canvas (nodeCreated=false)
	_ = execInTurn("turn-entity-3", map[string]any{
		"id": entityID, "canvasId": h.canvasID, "expectedRevision": resA.Revision, "placeOnCanvas": true,
		"definition": map[string]any{"clothing": "米白色风衣"},
	})

	if err := h.service.FinalizeAssistantTurn(turnID); err != nil {
		t.Fatalf("FinalizeAssistantTurn failed after asset.entity.upsert: %v", err)
	}
	finalized, err := h.service.AssistantTurns().Load(turnID)
	if err != nil {
		t.Fatalf("Load finalized turn failed: %v", err)
	}
	if finalized.Change == nil || len(finalized.Change.CreatedNodeIDs) != 1 || finalized.Change.CreatedNodeIDs[0] != placedNodeID {
		t.Fatalf("expected CreatedNodeIDs=[%s], got %+v", placedNodeID, finalized.Change)
	}

	if _, err := h.service.AssistantTurns().Undo(h.userID, h.canvasID, turnID); err != nil {
		t.Fatalf("Undo failed after asset.entity.upsert: %v", err)
	}
	afterRaw, err := h.service.UserCanvasProject(h.userID, h.canvasID)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(afterRaw), placedNodeID) {
		t.Fatalf("expected node %s to be removed after Undo", placedNodeID)
	}
}

func TestAssetEntityVersionLockSingleWriterAndStaleShots(t *testing.T) {
	h := newHarness(t)

	// 1. Create card v1 and place on canvas.
	rev := h.revision
	created, err := h.execute(t, operations.ManualCaller(false), "asset.entity.upsert", "lock-create-1", map[string]any{
		"canvasId":         h.canvasID,
		"expectedRevision": rev,
		"placeOnCanvas":    true,
		"category":         "character",
		"title":            "沈砚",
		"definition":       map[string]any{"role": "当铺掌柜", "appearance": "30岁清瘦青年，戴金丝眼镜"},
	})
	if err != nil {
		t.Fatalf("create card failed: %v", err)
	}
	resMap := created.Result.(map[string]any)
	assetID := resMap["assetId"].(string)
	cardNodeID := resMap["nodeId"].(string)
	numVal := func(m map[string]any, k string) int {
		switch v := m[k].(type) {
		case int:
			return v
		case float64:
			return int(v)
		default:
			return -1
		}
	}
	if numVal(resMap, "version") != 1 || resMap["versionLabel"] != "v1" || resMap["locked"] != false {
		t.Fatalf("expected v1 unlocked, got %#v", resMap)
	}
	cardMeta := nodeMeta(h.node(t, cardNodeID))
	if cardMeta["characterVersionId"] != "v1" || int(cardMeta["entityVersion"].(float64)) != 1 {
		t.Fatalf("expected canvas card version v1, got %#v", cardMeta)
	}

	// 2. Single-writer guard: direct canvas.node.update content/title/prompt on bound Subject Card is rejected,
	//    while pluginData-only metadata update is still permitted.
	if _, err := h.execute(t, operations.ManualCaller(false), "canvas.node.update", "sw-reject-title", map[string]any{
		"canvasId":         h.canvasID,
		"expectedRevision": created.Revision,
		"nodeId":           cardNodeID,
		"patch":            map[string]any{"title": "私自改名"},
	}); err == nil || !strings.Contains(err.Error(), "主体卡节点") {
		t.Fatalf("expected single-writer rejection on title edit, got: %v", err)
	}
	if _, err := h.execute(t, operations.ManualCaller(false), "canvas.node.update", "sw-reject-prompt", map[string]any{
		"canvasId":         h.canvasID,
		"expectedRevision": created.Revision,
		"nodeId":           cardNodeID,
		"patch":            map[string]any{"prompt": "私自改设定"},
	}); err == nil || !strings.Contains(err.Error(), "主体卡节点") {
		t.Fatalf("expected single-writer rejection on prompt edit, got: %v", err)
	}
	moved, err := h.execute(t, operations.ManualCaller(false), "canvas.node.update", "sw-allow-plugindata", map[string]any{
		"canvasId":         h.canvasID,
		"expectedRevision": created.Revision,
		"nodeId":           cardNodeID,
		"patch":            map[string]any{"pluginData": map[string]any{"tag": "verified"}},
	})
	if err != nil {
		t.Fatalf("expected pluginData-only update on Subject Card to succeed, got: %v", err)
	}

	// 3. Create a shot node referencing the Subject Card v1 and verify GenerationTargetsWithScope stamps boundEntityVersions.
	shotCreate, err := h.execute(t, operations.ManualCaller(false), "canvas.nodes.create", "shot-create", map[string]any{
		"canvasId":         h.canvasID,
		"expectedRevision": moved.Revision,
		"nodes": []map[string]any{
			{"type": "image", "title": "当铺门外镜头", "prompt": "沈砚推开当铺木门"},
		},
	})
	if err != nil {
		t.Fatalf("create shot failed: %v", err)
	}
	shotNodeID := shotCreate.Result.(map[string]any)["created"].([]any)[0].(map[string]any)["id"].(string)
	connRes, err := h.execute(t, operations.ManualCaller(false), "canvas.edge.create", "shot-conn", map[string]any{
		"canvasId":         h.canvasID,
		"expectedRevision": shotCreate.Revision,
		"fromNodeId":       cardNodeID,
		"toNodeId":         shotNodeID,
	})
	if err != nil {
		t.Fatalf("connect card->shot failed: %v", err)
	}
	rawDoc, err := h.service.UserCanvasProject(h.userID, h.canvasID)
	if err != nil {
		t.Fatal(err)
	}
	var docMap map[string]any
	if err := json.Unmarshal(rawDoc, &docMap); err != nil {
		t.Fatal(err)
	}
	for _, rawN := range docMap["nodes"].([]any) {
		n := rawN.(map[string]any)
		if n["id"] == shotNodeID {
			n["metadata"].(map[string]any)["model"] = "beeftv::test-img"
		}
	}
	imgCatalog := &modelcatalog.CatalogResponse{
		Channels: []modelcatalog.PublicChannelCatalog{
			{
				ID: "beeftv",
				Models: []modelcatalog.PublicChannelModel{
					{ID: "test-img", ModelKey: "test-img", Capability: "image", Available: true},
				},
			},
		},
	}
	targets, err := operations.GenerationTargetsForUser(catalogDomainWrapper{Domain: h.service.BindDomain(nil), catalog: imgCatalog}, h.userID, docMap, []string{shotNodeID}, nil)
	if err != nil || len(targets) != 1 {
		t.Fatalf("GenerationTargetsForUser failed: len=%d err=%v", len(targets), err)
	}
	if len(targets[0].BoundEntityVersions) != 1 || targets[0].BoundEntityVersions[0].AssetID != assetID || targets[0].BoundEntityVersions[0].Version != 1 {
		t.Fatalf("expected BoundEntityVersions=[v1], got %#v", targets[0].BoundEntityVersions)
	}
	// JSON round-trip MUST preserve GenerationTargetsEqual (prevents approval-card hash mismatch).
	encodedTargets, err := json.Marshal(targets)
	if err != nil {
		t.Fatal(err)
	}
	var decodedTargets []operations.GenerationTarget
	if err := json.Unmarshal(encodedTargets, &decodedTargets); err != nil {
		t.Fatal(err)
	}
	if !operations.GenerationTargetsEqual(targets, decodedTargets) {
		t.Fatalf("expected GenerationTargetsEqual to pass across JSON round-trip: orig=%#v decoded=%#v", targets, decodedTargets)
	}
	// Persist simulated completed shot with boundEntityVersions v1 so digest stale detection sees it.
	for _, rawN := range docMap["nodes"].([]any) {
		n := rawN.(map[string]any)
		if n["id"] == shotNodeID {
			m := n["metadata"].(map[string]any)
			m["storageKey"] = "resource:res-shot-1"
			operations.ApplySubmittedTargetMetadata(m, targets[0])
		}
	}
	// ApplySubmittedTargetMetadata clears stale boundEntityVersions when regenerated target has none.
	probeMeta := map[string]any{"boundEntityVersions": targets[0].BoundEntityVersions}
	operations.ApplySubmittedTargetMetadata(probeMeta, operations.GenerationTarget{NodeID: shotNodeID, Kind: "image"})
	if _, stillPresent := probeMeta["boundEntityVersions"]; stillPresent {
		t.Fatalf("expected ApplySubmittedTargetMetadata to delete stale boundEntityVersions when target has none")
	}

	// Single-writer guard also blocks direct canvas.document.patch mutation of bound Subject Card by non-manual callers.
	if _, err := h.execute(t, operations.ExternalCaller(false), "canvas.document.patch", "sw-doc-patch-reject", map[string]any{
		"canvasId":     h.canvasID,
		"baseRevision": connRes.Revision,
		"upsertNodes": []map[string]any{
			{
				"id":       cardNodeID,
				"type":     "text",
				"title":    "绕过单源篡改标题",
				"position": map[string]any{"x": 0, "y": 0},
				"width":    280,
				"height":   320,
				"metadata": cardMeta,
			},
		},
	}); err == nil || operations.AsError(err).Reason != "entity_card_single_writer" {
		t.Fatalf("expected canvas.document.patch direct edit on bound Subject Card to be rejected, got: %v", err)
	}

	updatedDocBytes, _ := json.Marshal(docMap)
	if _, err := h.service.UpsertUserCanvasProject(h.userID, updatedDocBytes); err != nil {
		t.Fatal(err)
	}
	latestRev := connRes.Revision + 1

	// 4. Lock card + mark projectExclusive: version must stay v1 (no bump).
	// Also passing empty representations:[] is a canonical no-op and must not falsely bump.
	lockedRes, err := h.execute(t, operations.ManualCaller(false), "asset.entity.upsert", "lock-card-1", map[string]any{
		"id":               assetID,
		"canvasId":         h.canvasID,
		"expectedRevision": latestRev,
		"placeOnCanvas":    true,
		"locked":           true,
		"projectExclusive": true,
		"representations":  []map[string]any{},
	})
	if err != nil {
		t.Fatalf("lock card failed: %v", err)
	}
	lockedMap := lockedRes.Result.(map[string]any)
	if numVal(lockedMap, "version") != 1 || lockedMap["versionBumped"] != false || lockedMap["locked"] != true || lockedMap["projectExclusive"] != true {
		t.Fatalf("expected locked v1 without bump, got %#v", lockedMap)
	}
	if lockedAsset, ok := lockedMap["asset"].(map[string]any); ok {
		if assetMeta, _ := lockedAsset["metadata"].(map[string]any); assetMeta == nil || assetMeta["canvasId"] != h.canvasID {
			t.Fatalf("expected asset.entity.upsert with canvasId to record metadata.canvasId=%q, got %#v", h.canvasID, assetMeta)
		}
	}

	// 5. Locked card blocks content mutation, allows read-only placeOnCanvas, and strictly blocks assistant & external unlock/edit.
	if _, err := h.execute(t, operations.ManualCaller(false), "asset.entity.upsert", "locked-edit-denied", map[string]any{
		"id":         assetID,
		"definition": map[string]any{"appearance": "改成长发"},
	}); err == nil || operations.AsError(err).Reason != "entity_card_locked" {
		t.Fatalf("expected entity_card_locked rejection, got: %v", err)
	}
	placedRes, err := h.execute(t, operations.ManualCaller(false), "asset.entity.upsert", "locked-place-ok", map[string]any{
		"id":               assetID,
		"canvasId":         h.canvasID,
		"expectedRevision": lockedRes.Revision,
		"placeOnCanvas":    true,
	})
	if err != nil {
		t.Fatalf("expected read-only placeOnCanvas on locked card to succeed, got: %v", err)
	}
	asstScope := &agentops.AssistantScope{PermissionMode: assistantturns.PermissionCanvas, CanvasID: h.canvasID, AssetIDs: map[string]bool{assetID: true}}
	if _, err := h.execute(t, operations.AssistantCaller(asstScope, false), "asset.entity.upsert", "asst-unlock-denied", map[string]any{
		"id":           assetID,
		"canvasId":     h.canvasID,
		"locked":       false,
		"changeReason": "试图自行解锁",
	}); err == nil || operations.AsError(err).Reason != "entity_card_locked" {
		t.Fatalf("expected assistant unlock on locked card to be rejected with entity_card_locked, got: %v", err)
	}
	if _, err := h.execute(t, operations.ExternalCaller(false), "asset.entity.upsert", "ext-unlock-denied", map[string]any{
		"id":           assetID,
		"locked":       false,
		"changeReason": "外部客户端试图解锁",
	}); err == nil || operations.AsError(err).Reason != "entity_card_locked" {
		t.Fatalf("expected external caller unlock on locked card to be rejected with entity_card_locked, got: %v", err)
	}
	if _, err := h.execute(t, operations.ManualCaller(false), "asset.entity.upsert", "cas-mismatch", map[string]any{
		"id":              assetID,
		"expectedVersion": 99,
		"locked":          false,
	}); err == nil || operations.AsError(err).Reason != "entity_version_conflict" {
		t.Fatalf("expected entity_version_conflict CAS conflict, got: %v", err)
	}
	if _, err := h.execute(t, operations.ManualCaller(false), "asset.entity.upsert", "cas-missing-card", map[string]any{
		"title":           "新建却传期望版本",
		"expectedVersion": 1,
	}); err == nil || operations.AsError(err).Reason != "entity_version_conflict" {
		t.Fatalf("expected expectedVersion on brand-new entity to fail with entity_version_conflict, got: %v", err)
	}
	if _, err := h.execute(t, operations.ManualCaller(false), "asset.entity.upsert", "cas-nonexistent-id", map[string]any{
		"id":              "entity-does-not-exist",
		"title":           "不存在",
		"expectedVersion": 1,
	}); err == nil {
		t.Fatalf("expected non-existent entity id to fail")
	}

	// 6. Manual creator unlock & update core appearance WITHOUT placeOnCanvas -> bumps v1 -> v2 in DB;
	//    GenerationTargetsForUser resolves LIVE v2 from DB even while canvas card node still holds v1,
	//    and canvas.digest reports staleEntityShots for the earlier v1 shot!
	bumped, err := h.execute(t, operations.ManualCaller(false), "asset.entity.upsert", "manual-unlock-and-bump", map[string]any{
		"id":              assetID,
		"expectedVersion": 1,
		"locked":          false,
		"changeReason":    "创作者确认将眼镜改为无框圆镜",
		"definition":      map[string]any{"appearance": "30岁清瘦青年，戴无框圆镜"},
	})
	if err != nil {
		t.Fatalf("manual unlock and bump failed: %v", err)
	}
	bumpedMap := bumped.Result.(map[string]any)
	if numVal(bumpedMap, "version") != 2 || bumpedMap["versionLabel"] != "v2" || numVal(bumpedMap, "previousVersion") != 1 || bumpedMap["versionBumped"] != true {
		t.Fatalf("expected bump v1->v2, got %#v", bumpedMap)
	}
	// Live DB lookup resolves v2 even though canvas card node has not been refreshed from v1 yet.
	liveTargets, err := operations.GenerationTargetsForUser(catalogDomainWrapper{Domain: h.service.BindDomain(nil), catalog: imgCatalog}, h.userID, docMap, []string{shotNodeID}, nil)
	if err != nil || len(liveTargets) != 1 || len(liveTargets[0].BoundEntityVersions) != 1 || liveTargets[0].BoundEntityVersions[0].Version != 2 {
		t.Fatalf("expected live DB BoundEntityVersions=[v2] without placeOnCanvas, got targets=%#v err=%v", liveTargets, err)
	}
	digestRes, err := h.execute(t, operations.ManualCaller(false), "canvas.digest", "", map[string]any{
		"canvasId": h.canvasID,
	})
	if err != nil {
		t.Fatalf("canvas.digest failed: %v", err)
	}
	digestMap := digestRes.Result.(map[string]any)
	staleList, ok := digestMap["staleEntityShots"].([]any)
	if !ok || len(staleList) != 1 {
		t.Fatalf("expected 1 staleEntityShot for %s, got %#v", shotNodeID, digestMap["staleEntityShots"])
	}
	firstStale := staleList[0].(map[string]any)
	if firstStale["nodeId"] != shotNodeID || numVal(firstStale, "usedVersion") != 1 || numVal(firstStale, "currentVersion") != 2 {
		t.Fatalf("expected staleEntityShot v1->v2 for %s, got %#v", shotNodeID, firstStale)
	}
	_ = placedRes

	// 7. Creative Bible lock guard via project.bible.update: locked bible blocks assistant & external overwrites/unlocks, allows manual unlock.
	rev0 := int64(0)
	bibleInit, err := h.execute(t, operations.ManualCaller(false), "project.bible.update", "bible-lock-init", map[string]any{
		"canvasId":         h.canvasID,
		"expectedRevision": rev0,
		"title":            "雨夜当铺",
		"visualStyle":      "胶片雨夜冷暖对比",
		"locked":           true,
		"lockNote":         "导演定稿",
	})
	if err != nil {
		t.Fatalf("bible lock init failed: %v", err)
	}
	if digestStr, _ := bibleInit.Result.(map[string]any)["digest"].(string); !strings.Contains(digestStr, "导演定稿") {
		t.Fatalf("expected locked bible digest to include lockNote, got: %s", digestStr)
	}
	bibleRev1 := bibleInit.Result.(map[string]any)["bible"].(map[string]any)["revision"]
	if _, err := h.execute(t, operations.AssistantCaller(asstScope, false), "project.bible.update", "bible-asst-blocked-1", map[string]any{
		"canvasId":         h.canvasID,
		"expectedRevision": bibleRev1,
		"visualStyle":      "赛博霓虹",
	}); err == nil || !strings.Contains(err.Error(), "已定稿锁定") {
		t.Fatalf("expected locked bible to block assistant content edit, got: %v", err)
	}
	if _, err := h.execute(t, operations.AssistantCaller(asstScope, false), "project.bible.update", "bible-asst-blocked-unlock", map[string]any{
		"canvasId":         h.canvasID,
		"expectedRevision": bibleRev1,
		"locked":           false,
	}); err == nil || !strings.Contains(err.Error(), "已定稿锁定") {
		t.Fatalf("expected locked bible to block assistant self-unlock, got: %v", err)
	}
	if _, err := h.execute(t, operations.ExternalCaller(false), "project.bible.update", "bible-ext-blocked-unlock", map[string]any{
		"canvasId":         h.canvasID,
		"expectedRevision": bibleRev1,
		"locked":           false,
	}); err == nil || !strings.Contains(err.Error(), "已定稿锁定") {
		t.Fatalf("expected locked bible to block external caller self-unlock, got: %v", err)
	}
	unlockedBible, err := h.execute(t, operations.ManualCaller(false), "project.bible.update", "bible-manual-unlock", map[string]any{
		"canvasId":         h.canvasID,
		"expectedRevision": bibleRev1,
		"locked":           false,
	})
	if err != nil {
		t.Fatalf("expected manual unlock of bible to succeed, got: %v", err)
	}
	if unlockedBible.Result.(map[string]any)["bible"].(map[string]any)["locked"] == true {
		t.Fatalf("expected bible unlocked after manual unlock")
	}

	// 8. Chinese definition keys from Agent normalize into canonical English keys at the Go write boundary,
	//    and metadata.canvasId is only stamped when the canvas belongs to the user.
	cnRes, err := h.execute(t, operations.ManualCaller(false), "asset.entity.upsert", "cn-def-normalize", map[string]any{
		"canvasId": h.canvasID,
		"category": "character",
		"title":    "沈清歌",
		"definition": map[string]any{
			"身份":  "28岁古董钟表修复师",
			"脸型":  "清冷鹅蛋脸",
			"发型":  "低丸子头",
			"服装":  "藏青灯芯绒外套",
			"一致性": "保持银框眼镜与黄铜耳钉",
		},
	})
	if err != nil {
		t.Fatalf("cn-def-normalize failed: %v", err)
	}
	cnAsset := cnRes.Result.(map[string]any)["asset"].(map[string]any)
	cnDef := cnAsset["data"].(map[string]any)["definition"].(map[string]any)
	if cnDef["role"] != "28岁古董钟表修复师" || cnDef["appearance"] != "清冷鹅蛋脸；低丸子头" || cnDef["clothing"] != "藏青灯芯绒外套" || cnDef["consistencyPrompt"] != "保持银框眼镜与黄铜耳钉" {
		t.Fatalf("expected canonical English definition keys, got: %#v", cnDef)
	}
	if _, hasCN := cnDef["脸型"]; hasCN {
		t.Fatalf("expected Chinese alias key to be normalized away, got: %#v", cnDef)
	}
	cnMeta, _ := cnAsset["metadata"].(map[string]any)
	if cnMeta["canvasId"] != h.canvasID {
		t.Fatalf("expected owned canvasId %q stamped in metadata, got: %#v", h.canvasID, cnMeta)
	}

	bogusCanvasRes, err := h.execute(t, operations.ManualCaller(false), "asset.entity.upsert", "bogus-canvas-no-stamp", map[string]any{
		"canvasId": "canvas-does-not-exist",
		"category": "prop",
		"title":    "无主怀表",
		"definition": map[string]any{
			"外观": "做旧黄铜怀表",
		},
	})
	if err != nil {
		t.Fatalf("bogus-canvas-no-stamp failed: %v", err)
	}
	bogusAsset := bogusCanvasRes.Result.(map[string]any)["asset"].(map[string]any)
	if bogusMeta, _ := bogusAsset["metadata"].(map[string]any); bogusMeta != nil && bogusMeta["canvasId"] != nil {
		t.Fatalf("expected non-existent canvasId NOT to be stamped in metadata, got: %#v", bogusMeta)
	}
	bogusDef := bogusAsset["data"].(map[string]any)["definition"].(map[string]any)
	if bogusDef["description"] != "做旧黄铜怀表" {
		t.Fatalf("expected prop 外观 normalized to description, got: %#v", bogusDef)
	}
}

func TestAssetEntityUpsertPlaceOnCanvasErrorDoesNotAskForHiddenCanvasID(t *testing.T) {
	h := newHarness(t)
	scope := &agentops.AssistantScope{PermissionMode: assistantturns.PermissionCanvas, CanvasID: h.canvasID}
	raw, _ := json.Marshal(map[string]any{
		"canvasId":      h.canvasID,
		"category":      "character",
		"title":         "沈砚",
		"placeOnCanvas": true,
	})
	_, err := h.registry.Execute(operations.Request{
		Op:           "asset.entity.upsert",
		OpID:         "entity-missing-rev",
		UserID:       h.userID,
		TurnCanvasID: h.canvasID,
		Caller:       operations.AssistantCaller(scope, false),
		Params:       raw,
	})
	if err == nil {
		t.Fatal("expected error when placeOnCanvas=true without expectedRevision")
	}
	if !strings.Contains(err.Error(), "expectedRevision") {
		t.Fatalf("expected error to mention expectedRevision, got: %v", err)
	}
	if strings.Contains(err.Error(), "canvasId") {
		t.Fatalf("error must not ask assistant for hidden canvasId when TurnCanvasID is already bound: %v", err)
	}
}

func TestStoryboardPrepareAssetBindingsStampsBoundEntityVersions(t *testing.T) {
	h := newHarness(t)
	created, err := h.execute(t, operations.ManualCaller(false), "asset.entity.upsert", "sb-card-create", map[string]any{
		"canvasId":         h.canvasID,
		"expectedRevision": 1,
		"category":         "character",
		"title":            "林晚",
		"placeOnCanvas":    true,
		"definition":       map[string]any{"appearance": "冷峻东方女性，墨绿丝绒旗袍"},
	})
	if err != nil {
		t.Fatalf("create Subject Card: %v", err)
	}
	resMap := created.Result.(map[string]any)
	assetID := resMap["assetId"].(string)
	cardNodeID := resMap["nodeId"].(string)

	// 1. Create script with per-row assetBindings via canvas.script.prepare op JSON contract.
	prepared, err := h.execute(t, operations.ManualCaller(false), "canvas.script.prepare", "sb-prepare-with-entity", map[string]any{
		"canvasId":         h.canvasID,
		"expectedRevision": created.Revision,
		"script": map[string]any{
			"title": "主体卡绑定分镜",
			"rows": []map[string]any{
				{
					"durationSeconds":       5,
					"imageGenerationPrompt": "林晚站在雨夜当铺柜台前",
					"assetBindings":         []map[string]any{{"nodeId": cardNodeID}},
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("canvas.script.prepare with Subject Card assetBindings failed: %v", err)
	}
	prepMap := prepared.Result.(map[string]any)
	scriptNodeID := prepMap["nodeId"].(string)
	shots := prepMap["shots"].([]any)
	if len(shots) != 1 {
		t.Fatalf("expected 1 prepared shot, got %#v", prepMap)
	}
	rowID := shots[0].(map[string]any)["rowId"].(string)

	// 2. Append and update rows with assetBindings via ops JSON contract.
	appended, err := h.execute(t, operations.ManualCaller(false), "canvas.script.rows.append", "sb-append-with-entity", map[string]any{
		"canvasId":         h.canvasID,
		"nodeId":           scriptNodeID,
		"expectedRevision": prepared.Revision,
		"rows": []map[string]any{
			{
				"durationSeconds":       5,
				"imageGenerationPrompt": "林晚特写",
				"assetBindings":         []map[string]any{{"nodeId": cardNodeID, "role": "character"}},
			},
		},
	})
	if err != nil {
		t.Fatalf("canvas.script.rows.append with assetBindings failed: %v", err)
	}
	updated, err := h.execute(t, operations.ManualCaller(false), "canvas.script.row.update", "sb-update-with-entity", map[string]any{
		"canvasId":         h.canvasID,
		"nodeId":           scriptNodeID,
		"expectedRevision": appended.Revision,
		"patches": []map[string]any{
			{
				"rowId":         rowID,
				"assetBindings": []map[string]any{{"nodeId": cardNodeID, "role": "character"}},
			},
		},
	})
	if err != nil {
		t.Fatalf("canvas.script.row.update with assetBindings failed: %v", err)
	}

	// 3. Prepare first-frame image draft from the Subject-Card-bound row and verify BoundEntityVersions=[v1].
	prepImgSummary, prepImg, err := h.service.BindDomain(nil).PrepareUserCanvasStoryboard(h.userID, h.canvasID, scriptNodeID, canvas.StoryboardPreparation{
		RowIDs: []string{rowID},
		Image:  map[string]any{"model": "beeftv::test-img", "size": "9:16"},
	}, updated.Revision)
	if err != nil {
		t.Fatalf("PrepareUserCanvasStoryboard for Subject-Card-bound row failed: %v", err)
	}
	shotImageID := prepImg.Shots[0].ImageNodeID

	rawDoc, err := h.service.UserCanvasProject(h.userID, h.canvasID)
	if err != nil {
		t.Fatal(err)
	}
	var docMap map[string]any
	if err := json.Unmarshal(rawDoc, &docMap); err != nil {
		t.Fatal(err)
	}
	imgCatalog := &modelcatalog.CatalogResponse{
		Channels: []modelcatalog.PublicChannelCatalog{
			{
				ID: "beeftv",
				Models: []modelcatalog.PublicChannelModel{
					{ID: "test-img", ModelKey: "test-img", Capability: "image", Available: true},
				},
			},
		},
	}
	targets, err := operations.GenerationTargetsForUser(
		catalogDomainWrapper{Domain: h.service.BindDomain(nil), catalog: imgCatalog},
		h.userID,
		docMap,
		[]string{shotImageID},
		nil,
	)
	if err != nil || len(targets) != 1 {
		t.Fatalf("GenerationTargetsForUser failed: len=%d err=%v", len(targets), err)
	}
	if len(targets[0].BoundEntityVersions) != 1 || targets[0].BoundEntityVersions[0].AssetID != assetID || targets[0].BoundEntityVersions[0].Version != 1 {
		t.Fatalf("expected storyboard-bound Subject Card to stamp BoundEntityVersions=[%s v1], got %#v", assetID, targets[0].BoundEntityVersions)
	}

	// 4. Create a second Subject Card, simulate UI-materialized header + row edge, swap via canvas.script.row.update,
	// and verify GenerationTargetsForUser switches BoundEntityVersions from card1 -> card2.
	upserted2, err := h.execute(t, operations.ManualCaller(false), "asset.entity.upsert", "ent-sb-2", map[string]any{
		"canvasId":         h.canvasID,
		"expectedRevision": prepImgSummary.Revision,
		"title":            "雨夜当铺",
		"category":         "environment",
		"definition":       map[string]any{"appearance": "青砖当铺柜台"},
		"placeOnCanvas":    true,
	})
	if err != nil {
		t.Fatalf("asset.entity.upsert card2 failed: %v", err)
	}
	upMap2 := upserted2.Result.(map[string]any)
	card2NodeID := upMap2["nodeId"].(string)
	asset2ID := upMap2["assetId"].(string)

	rawDoc, _ = h.service.UserCanvasProject(h.userID, h.canvasID)
	docMap = map[string]any{}
	_ = json.Unmarshal(rawDoc, &docMap)
	for _, raw := range docMap["nodes"].([]any) {
		n := raw.(map[string]any)
		if n["id"] == shotImageID {
			n["metadata"].(map[string]any)["composerContent"] = "参考资产：@[node:" + cardNodeID + "]\n林晚推门走进雨夜当铺"
		}
	}
	docMap["connections"] = append(docMap["connections"].([]any), map[string]any{
		"id": "ui-row-in", "fromNodeId": cardNodeID, "toNodeId": scriptNodeID, "toHandleId": "row:" + rowID,
	})
	encoded, _ := json.Marshal(docMap)
	saved, err := h.service.UpsertUserCanvasProject(h.userID, encoded)
	if err != nil {
		t.Fatalf("UpsertUserCanvasProject failed: %v", err)
	}

	swapped, err := h.execute(t, operations.ManualCaller(false), "canvas.script.row.update", "sb-swap-entity", map[string]any{
		"canvasId":         h.canvasID,
		"nodeId":           scriptNodeID,
		"expectedRevision": saved.Revision,
		"patches": []map[string]any{
			{
				"rowId":         rowID,
				"assetBindings": []map[string]any{{"nodeId": card2NodeID, "role": "environment"}},
			},
		},
	})
	if err != nil {
		t.Fatalf("canvas.script.row.update swap failed: %v", err)
	}
	_ = swapped

	rawDoc, _ = h.service.UserCanvasProject(h.userID, h.canvasID)
	docMap = map[string]any{}
	_ = json.Unmarshal(rawDoc, &docMap)
	targets2, err := operations.GenerationTargetsForUser(
		catalogDomainWrapper{Domain: h.service.BindDomain(nil), catalog: imgCatalog},
		h.userID,
		docMap,
		[]string{shotImageID},
		nil,
	)
	if err != nil || len(targets2) != 1 {
		t.Fatalf("GenerationTargetsForUser after swap failed: len=%d err=%v", len(targets2), err)
	}
	if len(targets2[0].BoundEntityVersions) != 1 || targets2[0].BoundEntityVersions[0].AssetID != asset2ID || targets2[0].BoundEntityVersions[0].Version != 1 {
		t.Fatalf("expected swapped Subject Card to stamp BoundEntityVersions=[%s v1], got %#v", asset2ID, targets2[0].BoundEntityVersions)
	}
}
