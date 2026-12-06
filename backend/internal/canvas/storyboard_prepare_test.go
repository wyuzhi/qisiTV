package canvas

import (
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"reflect"
	"strconv"
	"testing"

	"infinite-canvas/backend/internal/kernel"
)

func preparationFixture(t *testing.T) (*Service, string, int64, []string) {
	t.Helper()
	svc, id, nodeID, revision := storyboardFixture(t)
	summary, rows, err := svc.AppendUserCanvasStoryboardRows("owner", id, nodeID, []StoryboardRowDraft{
		{DurationSeconds: floatPtr(5), ImageGenerationPrompt: strPtr("first frame"), VideoMotionPrompt: strPtr("first motion")},
		{DurationSeconds: floatPtr(7), ImageGenerationPrompt: strPtr("second frame"), VideoMotionPrompt: strPtr("second motion")},
	}, revision)
	if err != nil {
		t.Fatal(err)
	}
	return svc, id, summary.Revision, []string{rows[0].ID, rows[1].ID}
}

func TestPrepareStoryboardAtomicGraphAndPreservation(t *testing.T) {
	svc, id, revision, rows := preparationFixture(t)
	before, _ := svc.loadCanvasDoc("owner", id)
	summary, result, err := svc.PrepareUserCanvasStoryboard("owner", id, "script", StoryboardPreparation{RowIDs: rows, Image: map[string]any{"model": "image-model", "size": "9:16"}, Video: map[string]any{"model": "video-model", "generateAudio": "true"}}, revision)
	if err != nil {
		t.Fatal(err)
	}
	if summary.Revision != revision+1 || len(result.Created) != 4 || len(result.CreatedEdgeIDs) != 6 || len(result.Shots) != 2 {
		t.Fatalf("incomplete result: %#v %#v", summary, result)
	}
	doc, _ := svc.loadCanvasDoc("owner", id)
	if !reflect.DeepEqual(findCanvasNode(before, "txt"), findCanvasNode(doc, "txt")) {
		t.Fatal("unrelated node modified")
	}
	for i, shot := range result.Shots {
		row := findStoryboardRow(docStoryboardForTest(doc), rows[i])
		image := findCanvasNode(doc, shot.ImageNodeID)
		video := findCanvasNode(doc, shot.VideoNodeID)
		if row["imageNodeId"] != image["id"] || row["videoNodeId"] != video["id"] {
			t.Fatal("row binding lost")
		}
		im := image["metadata"].(map[string]any)
		vm := video["metadata"].(map[string]any)
		if im["count"] != float64(1) || vm["videoEditOperation"] != "image_to_video" || vm["videoStartFrameNodeId"] != shot.ImageNodeID {
			t.Fatal("draft must pin one image and its explicit video first frame")
		}
		if im["composerContent"] != row["imageGenerationPrompt"] || vm["composerContent"] != row["videoMotionPrompt"] || vm["generateAudio"] != "true" {
			t.Fatal("draft lost source content or sound")
		}
		if vm["seconds"] != []string{"5", "7"}[i] {
			t.Fatal("row duration not used")
		}
	}
	stable, _ := svc.UserCanvasProject("owner", id)
	if _, _, err := svc.PrepareUserCanvasStoryboard("owner", id, "script", StoryboardPreparation{RowIDs: rows, Image: map[string]any{"model": "different"}}, summary.Revision); err == nil {
		t.Fatal("existing bound output overwritten")
	}
	after, _ := svc.UserCanvasProject("owner", id)
	if string(stable) != string(after) {
		t.Fatal("rejected preparation changed canvas")
	}
}

func TestPrepareStoryboardDraftTitlesFollowOptionalTemplate(t *testing.T) {
	svc, id, revision, rows := preparationFixture(t)
	_, result, err := svc.PrepareUserCanvasStoryboard("owner", id, "script", StoryboardPreparation{
		RowIDs:     rows,
		Image:      map[string]any{"model": "image-model"},
		Video:      map[string]any{"model": "video-model", "generateAudio": "true"},
		ImageTitle: "镜 {n} 首帧",
		VideoTitle: "镜 {n} 视频",
	}, revision)
	if err != nil {
		t.Fatal(err)
	}
	doc, _ := svc.loadCanvasDoc("owner", id)
	for i, shot := range result.Shots {
		imageTitle := []string{"镜 1 首帧", "镜 2 首帧"}[i]
		videoTitle := []string{"镜 1 视频", "镜 2 视频"}[i]
		if got := findCanvasNode(doc, shot.ImageNodeID)["title"]; got != imageTitle {
			t.Fatalf("image title = %v, want %s", got, imageTitle)
		}
		if got := findCanvasNode(doc, shot.VideoNodeID)["title"]; got != videoTitle {
			t.Fatalf("video title = %v, want %s", got, videoTitle)
		}
	}
}

func TestPrepareStoryboardDraftTitlesKeepDefaultWhenOmitted(t *testing.T) {
	svc, id, revision, rows := preparationFixture(t)
	_, result, err := svc.PrepareUserCanvasStoryboard("owner", id, "script", StoryboardPreparation{
		RowIDs: rows,
		Image:  map[string]any{"model": "image-model"},
		Video:  map[string]any{"model": "video-model", "generateAudio": "true"},
	}, revision)
	if err != nil {
		t.Fatal(err)
	}
	doc, _ := svc.loadCanvasDoc("owner", id)
	for _, shot := range result.Shots {
		image := findCanvasNode(doc, shot.ImageNodeID)
		video := findCanvasNode(doc, shot.VideoNodeID)
		shotNumber := int(findStoryboardRow(docStoryboardForTest(doc), shot.RowID)["shotNumber"].(float64))
		if want := "镜头 " + strconv.Itoa(shotNumber) + " · 首帧"; image["title"] != want {
			t.Fatalf("image title = %v, want %s", image["title"], want)
		}
		if want := "镜头 " + strconv.Itoa(shotNumber) + " · 视频"; video["title"] != want {
			t.Fatalf("video title = %v, want %s", video["title"], want)
		}
	}
}

func docStoryboardForTest(doc map[string]any) []any {
	return findCanvasNode(doc, "script")["metadata"].(map[string]any)["storyboard"].(map[string]any)["rows"].([]any)
}

func TestPrepareStoryboardKeepsPerRowReferences(t *testing.T) {
	svc, id, revision, rows := preparationFixture(t)
	doc, _ := svc.loadCanvasDoc("owner", id)
	for _, nodeID := range []string{"style", "prop", "character", "row-input"} {
		metadata := map[string]any{}
		if nodeID == "character" {
			metadata["workflowKind"] = "character"
			metadata["characterAssetId"] = "actor"
		}
		doc["nodes"] = append(canvasDocNodes(doc), map[string]any{"id": nodeID, "type": "image", "title": nodeID, "metadata": metadata})
	}
	storyboard := findCanvasNode(doc, "script")["metadata"].(map[string]any)["storyboard"].(map[string]any)
	storyboard["referenceNodeIds"] = []any{"style"}
	row := findStoryboardRow(docStoryboardForTest(doc), rows[0])
	row["assetBindings"] = []any{map[string]any{"nodeId": "prop"}}
	row["characters"] = []any{map[string]any{"characterAssetId": "actor"}}
	doc["connections"] = []any{map[string]any{"id": "row-ref", "fromNodeId": "row-input", "toNodeId": "script", "toHandleId": "row:" + rows[0]}}
	summary, err := svc.saveCanvasDocWithRevision("owner", id, doc, revision)
	if err != nil {
		t.Fatal(err)
	}
	_, prepared, err := svc.PrepareUserCanvasStoryboard("owner", id, "script", StoryboardPreparation{RowIDs: rows, Image: map[string]any{"model": "image"}}, summary.Revision)
	if err != nil {
		t.Fatal(err)
	}
	after, _ := svc.loadCanvasDoc("owner", id)
	for i, shot := range prepared.Shots {
		refs := map[string]bool{}
		for _, raw := range after["connections"].([]any) {
			edge := raw.(map[string]any)
			if edge["toNodeId"] == shot.ImageNodeID && edge["relation"] == "storyboard-asset-reference" {
				refs[edge["fromNodeId"].(string)] = true
			}
		}
		want := map[string]bool{"style": true}
		if i == 0 {
			want["prop"] = true
			want["character"] = true
			want["row-input"] = true
		}
		if !reflect.DeepEqual(refs, want) {
			t.Fatalf("row %d references %v want %v", i, refs, want)
		}
	}
}

func TestPrepareStoryboardValidationAndConflictLeaveNoPartialWrites(t *testing.T) {
	for _, tc := range []string{"missing-last-row", "duplicate-row", "foreign-reference", "invalid-last-kind", "stale", "foreign-owner"} {
		t.Run(tc, func(t *testing.T) {
			svc, id, revision, rows := preparationFixture(t)
			input := StoryboardPreparation{RowIDs: rows, Image: map[string]any{"model": "image"}, Video: map[string]any{"model": "video"}}
			owner := "owner"
			switch tc {
			case "missing-last-row":
				input.RowIDs[1] = "missing"
			case "duplicate-row":
				input.RowIDs[1] = rows[0]
			case "foreign-reference":
				input.ReferenceNodeIDs = []string{"other-image"}
			case "invalid-last-kind":
				input.Video["taskId"] = "forged"
			case "stale":
				revision--
			case "foreign-owner":
				owner = "other"
			}
			before, _ := svc.UserCanvasProject("owner", id)
			if _, _, err := svc.PrepareUserCanvasStoryboard(owner, id, "script", input, revision); err == nil {
				t.Fatal("invalid preparation accepted")
			}
			after, _ := svc.UserCanvasProject("owner", id)
			if string(before) != string(after) {
				t.Fatal("partial graph persisted")
			}
		})
	}
}

func TestPrepareVideoUsesExistingImageAndReferenceIsNotVideoFirstFrame(t *testing.T) {
	svc, id, revision, rows := preparationFixture(t)
	summary, refs, err := svc.CreateUserCanvasNodes("owner", id, []NodeDraft{{Title: "character", Type: "image"}}, revision)
	if err != nil {
		t.Fatal(err)
	}
	summary, images, err := svc.PrepareUserCanvasStoryboard("owner", id, "script", StoryboardPreparation{RowIDs: rows, ReferenceNodeIDs: []string{refs[0].ID}, Image: map[string]any{"model": "image", "size": "9:16"}}, summary.Revision)
	if err != nil {
		t.Fatal(err)
	}
	_, videos, err := svc.PrepareUserCanvasStoryboard("owner", id, "script", StoryboardPreparation{RowIDs: rows, Video: map[string]any{"model": "video"}}, summary.Revision)
	if err != nil {
		t.Fatal(err)
	}
	doc, _ := svc.loadCanvasDoc("owner", id)
	for i, shot := range videos.Shots {
		if shot.ImageNodeID != images.Shots[i].ImageNodeID {
			t.Fatal("lost existing image")
		}
		video := findCanvasNode(doc, shot.VideoNodeID)
		width, height := video["width"].(float64), video["height"].(float64)
		if width < 420 || math.Abs(width/height-9.0/16) > 0.001 {
			t.Fatal("video without explicit size must preserve its readable portrait frame geometry")
		}
		if i > 0 {
			previous := findCanvasNode(doc, videos.Shots[i-1].VideoNodeID)
			gap := video["position"].(map[string]any)["y"].(float64) - previous["position"].(map[string]any)["y"].(float64) - previous["height"].(float64)
			if gap < 79.99 {
				t.Fatalf("portrait result would overlap its neighbour: gap %g", gap)
			}
		}
		matches := 0
		for _, raw := range doc["connections"].([]any) {
			edge := raw.(map[string]any)
			if edge["toNodeId"] == shot.VideoNodeID && edge["fromNodeId"] != "script" {
				if edge["fromNodeId"] != shot.ImageNodeID {
					t.Fatal("character reference incorrectly used as video frame")
				}
				matches++
			}
		}
		if matches != 1 {
			t.Fatalf("video frame count %d", matches)
		}
	}
	encoded, _ := json.Marshal(doc)
	if len(encoded) == 0 {
		t.Fatal("invalid graph")
	}
}

func TestPrepareStoryboardScriptOnlyCreation(t *testing.T) {
	svc, id, _, revision := storyboardFixture(t)
	summary, result, err := svc.PrepareUserCanvasStoryboard("owner", id, "", StoryboardPreparation{
		Script: &StoryboardDraft{
			Title: "三镜分镜",
			Rows: []StoryboardRowDraft{
				{DurationSeconds: floatPtr(5), PlotDescription: strPtr("第一镜"), ImageGenerationPrompt: strPtr("镜1首帧"), VideoMotionPrompt: strPtr("镜1运镜")},
				{DurationSeconds: floatPtr(6), PlotDescription: strPtr("第二镜"), ImageGenerationPrompt: strPtr("镜2首帧"), VideoMotionPrompt: strPtr("镜2运镜")},
			},
		},
	}, revision)
	if err != nil {
		t.Fatalf("只建分镜应成功: %v", err)
	}
	if summary.Revision != revision+1 || result.ScriptNodeID == "" || len(result.Created) != 1 || len(result.Shots) != 2 || len(result.CreatedEdgeIDs) != 0 {
		t.Fatalf("只建分镜返回不符预期: %#v %#v", summary, result)
	}
	rows := storyboardRowsOf(t, svc, id, result.ScriptNodeID)
	if len(rows) != 2 || rows[0]["imageGenerationPrompt"] != "镜1首帧" || rows[1]["videoMotionPrompt"] != "镜2运镜" {
		t.Fatalf("分镜行内容不符预期: %#v", rows)
	}
	if _, _, err := svc.PrepareUserCanvasStoryboard("owner", id, result.ScriptNodeID, StoryboardPreparation{RowIDs: []string{result.Shots[0].RowID}}, summary.Revision); err == nil {
		t.Fatal("已有分镜且不传 image/video 参数应被拒绝")
	}
}

func TestPrepareStoryboardMinimalEssentialFieldsBackfill(t *testing.T) {
	svc, id, _, revision := storyboardFixture(t)
	summary, result, err := svc.PrepareUserCanvasStoryboard("owner", id, "", StoryboardPreparation{
		Script: &StoryboardDraft{
			Title: "精简分镜",
			Rows: []StoryboardRowDraft{
				{PlotDescription: strPtr("雨夜巷口主角撑伞回头"), VideoMotionPrompt: strPtr("镜头缓慢推近主角眼神")},
				{ImageGenerationPrompt: strPtr("霓虹灯牌下黑衣人闪身入巷"), VideoMotionPrompt: strPtr("跟拍黑衣人背影消失")},
			},
		},
		Image: map[string]any{"model": "image-model", "size": "9:16"},
		Video: map[string]any{"model": "video-model", "generateAudio": "true"},
	}, revision)
	if err != nil {
		t.Fatalf("只填核心字段应成功准备: %v", err)
	}
	if summary.Revision != revision+1 || len(result.Shots) != 2 {
		t.Fatalf("准备结果不符预期: %#v %#v", summary, result)
	}
	rows := storyboardRowsOf(t, svc, id, result.ScriptNodeID)
	if rows[0]["imageGenerationPrompt"] != "雨夜巷口主角撑伞回头" || rows[1]["plotDescription"] != "霓虹灯牌下黑衣人闪身入巷" {
		t.Fatalf("缺失的 plotDescription / imageGenerationPrompt 应互为兜底: %#v", rows)
	}
	if _, _, err := svc.PrepareUserCanvasStoryboard("owner", id, "", StoryboardPreparation{
		Script: &StoryboardDraft{
			Title: "仅运镜分镜",
			Rows: []StoryboardRowDraft{
				{VideoMotionPrompt: strPtr("镜头缓慢拉远")},
			},
		},
		Image: map[string]any{"model": "image-model", "size": "9:16"},
	}, summary.Revision); err == nil {
		t.Fatal("仅填 videoMotionPrompt 不应误作首帧画面提示词")
	}
}

// 模板标题与普通建节点同一套重名规则：同批重复或撞上已有标题时整批拒绝，画布不变。
func TestPrepareStoryboardTemplateTitlesRejectDuplicates(t *testing.T) {
	svc, id, revision, rows := preparationFixture(t)
	_, _, err := svc.PrepareUserCanvasStoryboard("owner", id, "script", StoryboardPreparation{
		RowIDs: rows, Image: map[string]any{"model": "image-model"}, Video: map[string]any{"model": "video-model", "generateAudio": "true"},
		ImageTitle: "镜 {n}", VideoTitle: "镜 {n}",
	}, revision)
	if err == nil {
		t.Fatal("首帧与视频模板相同时应拒绝")
	}
	summary, _, err := svc.PrepareUserCanvasStoryboard("owner", id, "script", StoryboardPreparation{
		RowIDs: rows, Image: map[string]any{"model": "image-model"}, ImageTitle: "镜 {n} 首帧",
	}, revision)
	if err != nil {
		t.Fatal(err)
	}
	before, _ := svc.loadCanvasDoc("owner", id)
	_, _, err = svc.PrepareUserCanvasStoryboard("owner", id, "script", StoryboardPreparation{
		RowIDs: rows, Video: map[string]any{"model": "video-model", "generateAudio": "true"}, VideoTitle: "镜 {n} 首帧",
	}, summary.Revision)
	if err == nil {
		t.Fatal("模板标题撞上已有节点时应拒绝")
	}
	var dupErr *kernel.AppError
	if !errors.As(err, &dupErr) || dupErr.Status != http.StatusConflict || dupErr.Reason != kernel.ReasonDuplicateNodeTitle {
		t.Fatalf("模板重名冲突应返回 409 + duplicate_node_title，得到 %#v", err)
	}
	if isCanvasRevisionConflict(err) {
		t.Fatalf("模板重名冲突不应被误判为画布版本冲突: %v", err)
	}
	after, _ := svc.loadCanvasDoc("owner", id)
	if len(canvasDocNodes(after)) != len(canvasDocNodes(before)) {
		t.Fatal("拒绝后画布不应新增节点")
	}
}

// 模板标题撞上同批的默认标题时同样拒绝，无论模板在首帧还是视频一侧。
func TestPrepareStoryboardTemplateTitleRejectsBatchDefaultCollision(t *testing.T) {
	for _, input := range []StoryboardPreparation{
		{Image: map[string]any{"model": "image-model"}, Video: map[string]any{"model": "video-model", "generateAudio": "true"}, VideoTitle: "镜头 {n} · 首帧"},
		{Image: map[string]any{"model": "image-model"}, Video: map[string]any{"model": "video-model", "generateAudio": "true"}, ImageTitle: "镜头 {n} · 视频"},
	} {
		svc, id, revision, rows := preparationFixture(t)
		input.RowIDs = rows
		before, _ := svc.loadCanvasDoc("owner", id)
		if _, _, err := svc.PrepareUserCanvasStoryboard("owner", id, "script", input, revision); err == nil {
			t.Fatalf("模板与同批默认标题重名应拒绝: %+v", input)
		}
		after, _ := svc.loadCanvasDoc("owner", id)
		if len(canvasDocNodes(after)) != len(canvasDocNodes(before)) {
			t.Fatal("拒绝后画布不应新增节点")
		}
	}
}

func TestPrepareStoryboardCompilesDialogueIntoAudioVideoPrompt(t *testing.T) {
	svc, id, _, revision := storyboardFixture(t)
	_, preparedAudio, err := svc.PrepareUserCanvasStoryboard("owner", id, "", StoryboardPreparation{
		Script: &StoryboardDraft{
			Title: "有声短剧",
			Rows: []StoryboardRowDraft{
				{DurationSeconds: floatPtr(6), ImageGenerationPrompt: strPtr("值班室首帧"), VideoMotionPrompt: strPtr("陈默猛地抬头惊醒"), Dialogue: strPtr("又是……这里？")},
				{DurationSeconds: floatPtr(7), ImageGenerationPrompt: strPtr("门外首帧"), VideoMotionPrompt: strPtr("周伯提灯轻敲玻璃门"), Dialogue: strPtr("周伯：小陈，开门。")},
				{DurationSeconds: floatPtr(8), ImageGenerationPrompt: strPtr("站台首帧"), VideoMotionPrompt: strPtr("苏晴拍窗大喊：“开门！求你开门——”"), Dialogue: strPtr("开门！求你开门——")},
				{DurationSeconds: floatPtr(5), ImageGenerationPrompt: strPtr("走廊空镜"), VideoMotionPrompt: strPtr("灯光微微闪烁"), Dialogue: strPtr("无对白")},
				{DurationSeconds: floatPtr(5), ImageGenerationPrompt: strPtr("门口特写"), VideoMotionPrompt: strPtr("周伯上前准备开门"), Dialogue: strPtr("周伯：开门")},
				{DurationSeconds: floatPtr(5), ImageGenerationPrompt: strPtr("已带前缀"), VideoMotionPrompt: strPtr("陈默停住脚步"), Dialogue: strPtr("对白：陈默：“别动。”")},
			},
		},
		Image: map[string]any{"model": "image-model"},
		Video: map[string]any{"model": "video-model", "generateAudio": "true"},
	}, revision)
	if err != nil {
		t.Fatal(err)
	}
	doc, _ := svc.loadCanvasDoc("owner", id)
	wants := []string{
		"陈默猛地抬头惊醒\n对白：“又是……这里？”",
		"周伯提灯轻敲玻璃门\n对白：周伯：“小陈，开门。”",
		"苏晴拍窗大喊：“开门！求你开门——”",
		"灯光微微闪烁",
		"周伯上前准备开门\n对白：周伯：“开门”",
		"陈默停住脚步\n对白：陈默：“别动。”",
	}
	for i, shot := range preparedAudio.Shots {
		vm := findCanvasNode(doc, shot.VideoNodeID)["metadata"].(map[string]any)
		if vm["composerContent"] != wants[i] || vm["prompt"] != wants[i] {
			t.Fatalf("shot %d video prompt = %q (prompt=%q), want %q", i+1, vm["composerContent"], vm["prompt"], wants[i])
		}
	}

	// generateAudio=false 时绝不把台词写进静音视频草稿。
	svc2, id2, _, rev2 := storyboardFixture(t)
	_, preparedSilent, err := svc2.PrepareUserCanvasStoryboard("owner", id2, "", StoryboardPreparation{
		Script: &StoryboardDraft{
			Title: "静音短片",
			Rows: []StoryboardRowDraft{
				{DurationSeconds: floatPtr(6), ImageGenerationPrompt: strPtr("首帧"), VideoMotionPrompt: strPtr("镜头缓慢推进"), Dialogue: strPtr("不应出现在静音视频提示词里")},
			},
		},
		Image: map[string]any{"model": "image-model"},
		Video: map[string]any{"model": "video-model", "generateAudio": "false"},
	}, rev2)
	if err != nil {
		t.Fatal(err)
	}
	doc2, _ := svc2.loadCanvasDoc("owner", id2)
	vm2 := findCanvasNode(doc2, preparedSilent.Shots[0].VideoNodeID)["metadata"].(map[string]any)
	if vm2["composerContent"] != "镜头缓慢推进" {
		t.Fatalf("silent video should not inject dialogue, got %q", vm2["composerContent"])
	}
}
