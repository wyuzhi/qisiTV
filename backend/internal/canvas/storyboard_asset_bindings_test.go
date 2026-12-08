package canvas

import (
	"reflect"
	"testing"
)

func addEntityCardToDoc(doc map[string]any, id, title, category, assetID string, version int) {
	doc["nodes"] = append(canvasDocNodes(doc), map[string]any{
		"id":    id,
		"type":  "text",
		"title": title,
		"metadata": map[string]any{
			"workflowKind":       "character",
			"entityCategory":     category,
			"characterAssetId":   assetID,
			"entityVersion":      float64(version),
			"characterVersionId": "v1",
			"storageKey":         "resource:res-" + id,
		},
	})
}

func TestPrepareStoryboardWithSubjectCardsAndAudioBindings(t *testing.T) {
	svc, id, _, revision := storyboardFixture(t)
	doc, _ := svc.loadCanvasDoc("owner", id)
	addEntityCardToDoc(doc, "card-linwan", "林晚", "character", "ent-linwan", 1)
	addEntityCardToDoc(doc, "card-pawnshop", "雨夜当铺", "environment", "ent-pawnshop", 1)
	doc["nodes"] = append(canvasDocNodes(doc),
		map[string]any{"id": "img-watch", "type": "image", "title": "裂纹怀表", "metadata": map[string]any{"assetCategory": "prop"}},
		map[string]any{"id": "aud-rain", "type": "audio", "title": "雨夜环境音", "metadata": map[string]any{}},
	)
	summary, err := svc.saveCanvasDocWithRevision("owner", id, doc, revision)
	if err != nil {
		t.Fatal(err)
	}

	bindingsShot1 := []StoryboardAssetBinding{
		{NodeID: "card-linwan"},
		{NodeID: "card-pawnshop"},
		{NodeID: "img-watch", Role: "prop"},
		{NodeID: "aud-rain"},
	}
	bindingsShot2 := []StoryboardAssetBinding{
		{NodeID: "img-watch"},
	}
	summary, prepared, err := svc.PrepareUserCanvasStoryboard("owner", id, "", StoryboardPreparation{
		Script: &StoryboardDraft{
			Title: "雨夜当铺分镜",
			Rows: []StoryboardRowDraft{
				{
					DurationSeconds:       floatPtr(5),
					ImageGenerationPrompt: strPtr("林晚走进雨夜当铺"),
					VideoMotionPrompt:     strPtr("林晚推门走近柜台"),
					AssetBindings:         &bindingsShot1,
				},
				{
					DurationSeconds:       floatPtr(5),
					ImageGenerationPrompt: strPtr("怀表特写"),
					VideoMotionPrompt:     strPtr("怀表弹开"),
					AssetBindings:         &bindingsShot2,
				},
			},
		},
		Image: map[string]any{"model": "seedream-5-0-flash", "size": "9:16"},
		Video: map[string]any{"model": "seedance-2.0-mini", "generateAudio": "true"},
	}, summary.Revision)
	if err != nil {
		t.Fatalf("PrepareUserCanvasStoryboard with Subject Cards & audio failed: %v", err)
	}

	after, _ := svc.loadCanvasDoc("owner", id)
	rows := storyboardRowsOf(t, svc, id, prepared.ScriptNodeID)
	gotBindings1, _ := rows[0]["assetBindings"].([]any)
	if len(gotBindings1) != 4 {
		t.Fatalf("expected 4 assetBindings on row 1, got %#v", gotBindings1)
	}
	wantRoles := []string{"character", "environment", "prop", "audio"}
	wantPriorities := []float64{100, 90, 80, 70}
	for i := range wantRoles {
		b := gotBindings1[i].(map[string]any)
		if b["role"] != wantRoles[i] || b["priority"] != wantPriorities[i] {
			t.Fatalf("binding %d = %#v, want role=%s priority=%v", i, b, wantRoles[i], wantPriorities[i])
		}
	}

	// Shot 1 image draft receives visual refs (character card, environment card, prop image) but NOT audio node.
	shot1ImgRefs := map[string]bool{}
	shot1VidRefs := map[string]bool{}
	for _, raw := range after["connections"].([]any) {
		edge := raw.(map[string]any)
		if edge["toNodeId"] == prepared.Shots[0].ImageNodeID && edge["relation"] == "storyboard-asset-reference" {
			shot1ImgRefs[edge["fromNodeId"].(string)] = true
		}
		if edge["toNodeId"] == prepared.Shots[0].VideoNodeID && edge["relation"] == "storyboard-asset-reference" {
			shot1VidRefs[edge["fromNodeId"].(string)] = true
		}
	}
	wantShot1Img := map[string]bool{"card-linwan": true, "card-pawnshop": true, "img-watch": true}
	if !reflect.DeepEqual(shot1ImgRefs, wantShot1Img) {
		t.Fatalf("shot 1 image refs = %v, want %v", shot1ImgRefs, wantShot1Img)
	}
	wantShot1Vid := map[string]bool{prepared.Shots[0].ImageNodeID: true}
	if !reflect.DeepEqual(shot1VidRefs, wantShot1Vid) {
		t.Fatalf("shot 1 video refs = %v, want only first frame %v", shot1VidRefs, wantShot1Vid)
	}

	// Global ReferenceNodeIDs also accepts a text-typed Subject Card node.
	summary2, rows2, err := svc.AppendUserCanvasStoryboardRows("owner", id, prepared.ScriptNodeID, []StoryboardRowDraft{
		{DurationSeconds: floatPtr(5), ImageGenerationPrompt: strPtr("第三镜首帧")},
	}, summary.Revision)
	if err != nil {
		t.Fatalf("AppendUserCanvasStoryboardRows: %v", err)
	}
	if _, _, err := svc.PrepareUserCanvasStoryboard("owner", id, prepared.ScriptNodeID, StoryboardPreparation{
		RowIDs:           []string{rows2[0].ID},
		ReferenceNodeIDs: []string{"card-linwan"},
		Image:            map[string]any{"model": "seedream-5-0-flash", "size": "9:16"},
	}, summary2.Revision); err != nil {
		t.Fatalf("global ReferenceNodeIDs should accept Subject Card node: %v", err)
	}
}

func TestUpdateStoryboardRowAssetBindingsReconcilesEdgesAndValidates(t *testing.T) {
	svc, id, revision, rows := preparationFixture(t)
	doc, _ := svc.loadCanvasDoc("owner", id)
	addEntityCardToDoc(doc, "card-a", "角色A", "character", "ent-a", 1)
	addEntityCardToDoc(doc, "card-b", "角色B", "character", "ent-b", 1)
	doc["nodes"] = append(canvasDocNodes(doc), map[string]any{"id": "img-ref", "type": "image", "title": "参考图", "metadata": map[string]any{}})
	summary, err := svc.saveCanvasDocWithRevision("owner", id, doc, revision)
	if err != nil {
		t.Fatal(err)
	}

	// Bind card-a first, prepare image draft, then add a manual edge to verify manual edges survive reconciliation.
	bindA := []StoryboardAssetBinding{{NodeID: "card-a"}}
	summary, _, err = svc.UpdateUserCanvasStoryboardRows("owner", id, "script", []StoryboardRowPatch{
		{RowID: rows[0], StoryboardRowDraft: StoryboardRowDraft{AssetBindings: &bindA}},
	}, summary.Revision)
	if err != nil {
		t.Fatalf("initial bind card-a: %v", err)
	}
	summary, prepared, err := svc.PrepareUserCanvasStoryboard("owner", id, "script", StoryboardPreparation{
		RowIDs: []string{rows[0]},
		Image:  map[string]any{"model": "seedream-5-0-flash"},
	}, summary.Revision)
	if err != nil {
		t.Fatalf("prepare image: %v", err)
	}
	imgID := prepared.Shots[0].ImageNodeID
	doc, _ = svc.loadCanvasDoc("owner", id)
	doc["connections"] = append(doc["connections"].([]any), map[string]any{"id": "manual-edge", "fromNodeId": "img-ref", "toNodeId": imgID})
	summary, err = svc.saveCanvasDocWithRevision("owner", id, doc, summary.Revision)
	if err != nil {
		t.Fatal(err)
	}

	// Switch binding from card-a -> card-b: deletes old card-a storyboard edge, adds card-b edge, preserves manual-edge.
	bindB := []StoryboardAssetBinding{{NodeID: "card-b"}}
	summary, upd, err := svc.UpdateUserCanvasStoryboardRows("owner", id, "script", []StoryboardRowPatch{
		{RowID: rows[0], StoryboardRowDraft: StoryboardRowDraft{AssetBindings: &bindB}},
	}, summary.Revision)
	if err != nil {
		t.Fatalf("rebind to card-b: %v", err)
	}
	if len(upd.CreatedEdgeIDs) != 1 || len(upd.DeletedEdgeIDs) != 1 {
		t.Fatalf("expected 1 created and 1 deleted edge, got %+v", upd)
	}
	doc, _ = svc.loadCanvasDoc("owner", id)
	hasCardB, hasCardA, hasManual := false, false, false
	for _, raw := range doc["connections"].([]any) {
		e := raw.(map[string]any)
		if e["toNodeId"] == imgID {
			if e["fromNodeId"] == "card-b" && e["relation"] == "storyboard-asset-reference" {
				hasCardB = true
			}
			if e["fromNodeId"] == "card-a" {
				hasCardA = true
			}
			if e["id"] == "manual-edge" {
				hasManual = true
			}
		}
	}
	if !hasCardB || hasCardA || !hasManual {
		t.Fatalf("edge reconciliation mismatch: cardB=%v cardA=%v manual=%v", hasCardB, hasCardA, hasManual)
	}

	// Clearing bindings with empty slice removes card-b edge while keeping manual-edge.
	empty := []StoryboardAssetBinding{}
	summary, cleared, err := svc.UpdateUserCanvasStoryboardRows("owner", id, "script", []StoryboardRowPatch{
		{RowID: rows[0], StoryboardRowDraft: StoryboardRowDraft{AssetBindings: &empty}},
	}, summary.Revision)
	if err != nil || len(cleared.DeletedEdgeIDs) != 1 {
		t.Fatalf("clear bindings failed: upd=%+v err=%v", cleared, err)
	}

	// Validation errors: plain text note, unlinked character text node, missing node, duplicate node, script self, invalid role.
	doc, _ = svc.loadCanvasDoc("owner", id)
	doc["nodes"] = append(canvasDocNodes(doc), map[string]any{
		"id":       "card-no-asset",
		"type":     "text",
		"title":    "游离角色文本",
		"metadata": map[string]any{"workflowKind": "character"},
	})
	summary, err = svc.saveCanvasDocWithRevision("owner", id, doc, summary.Revision)
	if err != nil {
		t.Fatal(err)
	}
	for name, bad := range map[string][]StoryboardAssetBinding{
		"plain-text":       {{NodeID: "txt"}},
		"no-asset-id-card": {{NodeID: "card-no-asset"}},
		"missing":          {{NodeID: "does-not-exist"}},
		"duplicate":        {{NodeID: "card-a"}, {NodeID: "card-a"}},
		"self":             {{NodeID: "script"}},
		"bad-role":         {{NodeID: "card-a", Role: "invalid"}},
	} {
		b := bad
		if _, _, err := svc.UpdateUserCanvasStoryboardRows("owner", id, "script", []StoryboardRowPatch{
			{RowID: rows[0], StoryboardRowDraft: StoryboardRowDraft{AssetBindings: &b}},
		}, summary.Revision); err == nil {
			t.Fatalf("case %s: expected error for invalid assetBindings", name)
		}
	}
}

func TestUpdateStoryboardRowAssetBindingsCleansUIRowEdgeRewritesHeaderAndToleratesStaleScriptRefs(t *testing.T) {
	svc, id, revision, rows := preparationFixture(t)
	doc, _ := svc.loadCanvasDoc("owner", id)
	addEntityCardToDoc(doc, "card-a", "角色A", "character", "ent-a", 1)
	addEntityCardToDoc(doc, "card-b", "角色B", "character", "ent-b", 1)
	doc["nodes"] = append(canvasDocNodes(doc),
		map[string]any{"id": "img-manual", "type": "image", "title": "手连图", "metadata": map[string]any{}},
	)
	// Simulate stale storyboard-level referenceNodeIds that should not break row.update.
	scriptNode := findCanvasNode(doc, "script")
	scriptMeta := scriptNode["metadata"].(map[string]any)
	scriptMeta["storyboard"].(map[string]any)["referenceNodeIds"] = []any{"deleted-legacy-ref"}
	summary, err := svc.saveCanvasDocWithRevision("owner", id, doc, revision)
	if err != nil {
		t.Fatal(err)
	}

	// Bind card-a and prepare image draft, then simulate UI state:
	// 1) UI-drawn row inbound edge (card-a -> script, toHandleId: "row:<rowId>")
	// 2) UI-materialized composerContent header `参考资产：@[node:card-a]\n<oldPrompt>`
	// 3) User manual edge (img-manual -> imgID)
	bindA := []StoryboardAssetBinding{{NodeID: "card-a"}}
	summary, _, err = svc.UpdateUserCanvasStoryboardRows("owner", id, "script", []StoryboardRowPatch{
		{RowID: rows[0], StoryboardRowDraft: StoryboardRowDraft{AssetBindings: &bindA, ImageGenerationPrompt: strPtr("旧首帧提示")}},
	}, summary.Revision)
	if err != nil {
		t.Fatalf("bind card-a: %v", err)
	}
	// Clear stale ref temporarily for strict Prepare, then restore stale ref before row.update.
	doc, _ = svc.loadCanvasDoc("owner", id)
	findCanvasNode(doc, "script")["metadata"].(map[string]any)["storyboard"].(map[string]any)["referenceNodeIds"] = []any{}
	summary, err = svc.saveCanvasDocWithRevision("owner", id, doc, summary.Revision)
	if err != nil {
		t.Fatal(err)
	}
	summary, prepared, err := svc.PrepareUserCanvasStoryboard("owner", id, "script", StoryboardPreparation{
		RowIDs: []string{rows[0]},
		Image:  map[string]any{"model": "seedream-5-0-flash"},
	}, summary.Revision)
	if err != nil {
		t.Fatalf("prepare: %v", err)
	}
	imgID := prepared.Shots[0].ImageNodeID
	doc, _ = svc.loadCanvasDoc("owner", id)
	findCanvasNode(doc, "script")["metadata"].(map[string]any)["storyboard"].(map[string]any)["referenceNodeIds"] = []any{"deleted-legacy-ref"}
	doc["connections"] = append(doc["connections"].([]any),
		map[string]any{"id": "ui-row-edge", "fromNodeId": "card-a", "toNodeId": "script", "toHandleId": "row:" + rows[0]},
		map[string]any{"id": "manual-edge", "fromNodeId": "img-manual", "toNodeId": imgID},
	)
	imgNode := findCanvasNode(doc, imgID)
	imgNode["metadata"].(map[string]any)["composerContent"] = "参考资产：@[node:card-a] @[node:img-manual]\n旧首帧提示"
	summary, err = svc.saveCanvasDocWithRevision("owner", id, doc, summary.Revision)
	if err != nil {
		t.Fatal(err)
	}

	// Swap card-a -> card-b AND update imageGenerationPrompt in the same patch.
	bindB := []StoryboardAssetBinding{{NodeID: "card-b"}}
	summary, upd, err := svc.UpdateUserCanvasStoryboardRows("owner", id, "script", []StoryboardRowPatch{
		{
			RowID: rows[0],
			StoryboardRowDraft: StoryboardRowDraft{
				AssetBindings:         &bindB,
				ImageGenerationPrompt: strPtr("新首帧提示"),
			},
		},
	}, summary.Revision)
	if err != nil {
		t.Fatalf("swap card-a -> card-b failed: %v", err)
	}
	// Deleted edges should include both ui-row-edge AND old card-a storyboard-asset-reference edge.
	if len(upd.DeletedEdgeIDs) != 2 || len(upd.CreatedEdgeIDs) != 1 {
		t.Fatalf("expected 2 deleted (ui-row-edge + old ref) and 1 created edge, got %+v", upd)
	}
	doc, _ = svc.loadCanvasDoc("owner", id)
	for _, raw := range doc["connections"].([]any) {
		e := raw.(map[string]any)
		if e["id"] == "ui-row-edge" {
			t.Fatalf("expected ui-row-edge to be deleted, still present")
		}
		if e["toNodeId"] == imgID && e["fromNodeId"] == "card-a" {
			t.Fatalf("card-a edge to image node resurrected: %#v", e)
		}
	}
	gotComposer := findCanvasNode(doc, imgID)["metadata"].(map[string]any)["composerContent"].(string)
	wantComposer := "参考资产：@[node:img-manual] @[node:card-b]\n新首帧提示"
	if gotComposer != wantComposer {
		t.Fatalf("composerContent = %q, want %q", gotComposer, wantComposer)
	}

	// Clearing bindings strips card-b while keeping img-manual in the header; hand-written header must not be overwritten.
	empty := []StoryboardAssetBinding{}
	summary, _, err = svc.UpdateUserCanvasStoryboardRows("owner", id, "script", []StoryboardRowPatch{
		{RowID: rows[0], StoryboardRowDraft: StoryboardRowDraft{AssetBindings: &empty}},
	}, summary.Revision)
	if err != nil {
		t.Fatalf("clear bindings: %v", err)
	}
	doc, _ = svc.loadCanvasDoc("owner", id)
	gotAfterClear := findCanvasNode(doc, imgID)["metadata"].(map[string]any)["composerContent"].(string)
	if gotAfterClear != "参考资产：@[node:img-manual]\n新首帧提示" {
		t.Fatalf("composerContent after clear = %q", gotAfterClear)
	}

	// Custom hand-written `参考资产：` line must remain untouched.
	findCanvasNode(doc, imgID)["metadata"].(map[string]any)["composerContent"] = "参考资产：手写说明不要改\n新首帧提示"
	summary, err = svc.saveCanvasDocWithRevision("owner", id, doc, summary.Revision)
	if err != nil {
		t.Fatal(err)
	}
	summary, _, err = svc.UpdateUserCanvasStoryboardRows("owner", id, "script", []StoryboardRowPatch{
		{RowID: rows[0], StoryboardRowDraft: StoryboardRowDraft{AssetBindings: &bindA}},
	}, summary.Revision)
	if err != nil {
		t.Fatalf("rebind with custom header: %v", err)
	}
	doc, _ = svc.loadCanvasDoc("owner", id)
	gotCustom := findCanvasNode(doc, imgID)["metadata"].(map[string]any)["composerContent"].(string)
	if gotCustom != "参考资产：手写说明不要改\n新首帧提示" {
		t.Fatalf("hand-written header was modified: %q", gotCustom)
	}
}
