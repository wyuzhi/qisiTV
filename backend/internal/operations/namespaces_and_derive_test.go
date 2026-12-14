package operations

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	localasset "qisitv/backend/internal/asset"
	"qisitv/backend/internal/canvas"
	"qisitv/backend/internal/mediatools"
	"qisitv/backend/internal/model"
)

type fakeMediaDeriver struct {
	extractCalls   []localasset.ExtractVideoFramesRequest
	separateCalls  []string
	labelCalls     []mediatools.VideoLabelOptions
	splitGridCalls []mediatools.ImageGridSplitOptions
	splitShotCalls []mediatools.VideoShotSplitOptions
}

func (f *fakeMediaDeriver) ExtractVideoFrames(_ context.Context, _ string, _ string, req localasset.ExtractVideoFramesRequest, _ string) (*localasset.ExtractVideoFramesResult, error) {
	f.extractCalls = append(f.extractCalls, req)
	switch req.Preset {
	case "first":
		return &localasset.ExtractVideoFramesResult{
			DurationMs: 5000,
			Frames: []localasset.ExtractedFrameResource{{
				TimeMs: 0,
				Resource: model.Resource{
					ID: "res-frame-first", MimeType: "image/png", Size: 1024, Width: 1280, Height: 720,
				},
			}},
		}, nil
	case "last":
		return &localasset.ExtractVideoFramesResult{
			DurationMs: 5000,
			Frames: []localasset.ExtractedFrameResource{{
				TimeMs: 4999,
				Resource: model.Resource{
					ID: "res-frame-last", MimeType: "image/png", Size: 1088, Width: 1280, Height: 720,
				},
			}},
		}, nil
	default:
		out := make([]localasset.ExtractedFrameResource, 0, len(req.TimesMs))
		for _, ms := range req.TimesMs {
			out = append(out, localasset.ExtractedFrameResource{
				TimeMs: ms,
				Resource: model.Resource{
					ID: "res-frame-custom", MimeType: "image/png", Size: 900, Width: 1280, Height: 720,
				},
			})
		}
		return &localasset.ExtractVideoFramesResult{DurationMs: 5000, Frames: out}, nil
	}
}

func (f *fakeMediaDeriver) SeparateVideoAudio(_ context.Context, _ string, resourceID string, _ string) (*localasset.SeparateVideoAudioResult, error) {
	f.separateCalls = append(f.separateCalls, resourceID)
	return &localasset.SeparateVideoAudioResult{
		DurationMs: 5000,
		Audio:      model.Resource{ID: "res-sep-audio", MimeType: "audio/wav", Size: 4096, DurationMs: 5000},
		MutedVideo: model.Resource{ID: "res-sep-video", MimeType: "video/mp4", Size: 8192, Width: 1280, Height: 720, DurationMs: 5000},
	}, nil
}

func (f *fakeMediaDeriver) AddVideoLabel(_ context.Context, _ string, _ string, opts mediatools.VideoLabelOptions, _ string) (*localasset.DerivedVideoResult, error) {
	f.labelCalls = append(f.labelCalls, opts)
	return &localasset.DerivedVideoResult{
		DurationMs: 5000,
		Video:      model.Resource{ID: "res-labeled-video", MimeType: "video/mp4", Size: 9216, Width: 1280, Height: 720, DurationMs: 5000},
	}, nil
}

func (f *fakeMediaDeriver) SplitImageGrid(_ context.Context, _ string, _ string, opts mediatools.ImageGridSplitOptions, _ string) (*localasset.SplitImageGridResult, error) {
	f.splitGridCalls = append(f.splitGridCalls, opts)
	cells := make([]localasset.SplitImageGridCellResource, 0, len(opts.Cells))
	for _, idx := range opts.Cells {
		zero := idx - 1
		row := zero / opts.Columns
		col := zero % opts.Columns
		cells = append(cells, localasset.SplitImageGridCellResource{
			Index:  idx,
			Row:    row,
			Column: col,
			Resource: model.Resource{
				ID:       fmt.Sprintf("res-grid-%d", idx),
				MimeType: "image/png",
				Size:     2048,
				Width:    600 - opts.TrimBorderPx*2,
				Height:   800 - opts.TrimBorderPx*2,
			},
		})
	}
	return &localasset.SplitImageGridResult{
		SourceWidth:  1200,
		SourceHeight: 1600,
		Rows:         opts.Rows,
		Columns:      opts.Columns,
		Cells:        cells,
	}, nil
}

func (f *fakeMediaDeriver) SplitVideoShots(_ context.Context, _ string, _ string, opts mediatools.VideoShotSplitOptions, _ string) (*localasset.SplitVideoShotsResult, error) {
	f.splitShotCalls = append(f.splitShotCalls, opts)
	mode := "auto_scene"
	cuts := []int64{3700, 8200}
	if len(opts.CutsMs) > 0 {
		mode = "explicit_cuts"
		cuts = opts.CutsMs
	}
	ranges, finalCuts := mediatools.MergeSceneCutsToShots(cuts, 12000, 500, 12)
	shots := make([]localasset.SplitVideoShotResource, 0, len(ranges))
	for _, r := range ranges {
		item := localasset.SplitVideoShotResource{
			ShotNumber:     r.ShotNumber,
			StartMs:        r.StartMs,
			EndMs:          r.EndMs,
			DurationMs:     r.DurationMs,
			KeyframeTimeMs: r.KeyframeTimeMs,
		}
		if opts.CreateVideoClips {
			item.Video = &model.Resource{
				ID:         fmt.Sprintf("res-shot-vid-%d", r.ShotNumber),
				MimeType:   "video/mp4",
				Size:       40960,
				Width:      1280,
				Height:     720,
				DurationMs: r.DurationMs,
			}
		}
		if opts.CreateKeyframes {
			item.Keyframe = &model.Resource{
				ID:       fmt.Sprintf("res-shot-kf-%d", r.ShotNumber),
				MimeType: "image/png",
				Size:     8192,
				Width:    1280,
				Height:   720,
			}
		}
		shots = append(shots, item)
	}
	return &localasset.SplitVideoShotsResult{
		DurationMs:    12000,
		DetectionMode: mode,
		RawCutCount:   len(cuts),
		CutsMs:        finalCuts,
		Shots:         shots,
	}, nil
}

type deriveTestDomain struct {
	Domain
	doc       map[string]any
	revision  int64
	resources map[string]*model.Resource
}

func (d *deriveTestDomain) UserCanvasProject(_ string, _ string) (json.RawMessage, error) {
	d.doc["revision"] = d.revision
	raw, err := json.Marshal(d.doc)
	return raw, err
}

func (d *deriveTestDomain) OwnedReadyResource(_ string, id string) (*model.Resource, error) {
	if res, ok := d.resources[id]; ok {
		return res, nil
	}
	return nil, NotFound("resource_not_found", "resource not found")
}

func (d *deriveTestDomain) CommitUserCanvasDocument(_ string, id string, expectedRevision int64, raw json.RawMessage) (canvas.UserDataSummary, json.RawMessage, error) {
	if expectedRevision != d.revision {
		return canvas.UserDataSummary{}, nil, Conflict("revision_conflict", "revision mismatch", nil)
	}
	var next map[string]any
	if err := json.Unmarshal(raw, &next); err != nil {
		return canvas.UserDataSummary{}, nil, err
	}
	d.revision++
	next["revision"] = d.revision
	d.doc = next
	encoded, _ := json.Marshal(next)
	return canvas.UserDataSummary{ID: id, Revision: d.revision}, encoded, nil
}

func TestDefaultNamespacesCoverAllRegisteredOps(t *testing.T) {
	reg := NewRegistry(nil, nil)
	RegisterDefaultOps(reg)

	known := map[string]bool{}
	for _, ns := range DefaultNamespaces() {
		if ns.Name == "" || ns.Description == "" {
			t.Fatalf("invalid namespace entry: %+v", ns)
		}
		known[ns.Name] = true
	}
	if len(known) != 7 {
		t.Fatalf("expected 7 canonical namespaces, got %d", len(known))
	}

	listed := reg.List(ManualCaller(false))
	if len(listed) == 0 {
		t.Fatal("expected registered ops")
	}
	for _, desc := range listed {
		if !known[desc.Category] {
			t.Fatalf("op %s has unknown category %q", desc.ID, desc.Category)
		}
	}
}

func TestCanvasDigestAndVideoDeriveOperations(t *testing.T) {
	domain := &deriveTestDomain{
		revision: 3,
		resources: map[string]*model.Resource{
			"res-climax-vid": {ID: "res-climax-vid", MimeType: "video/mp4", Size: 2048, Width: 1280, Height: 720, DurationMs: 5000},
		},
		doc: map[string]any{
			"id":    "canvas-1",
			"title": "圣诞咪短片",
			"nodes": []any{
				map[string]any{
					"id":       "vid-climax",
					"type":     "video",
					"title":    "高潮镜头",
					"position": map[string]any{"x": 600.0, "y": 200.0},
					"width":    720.0,
					"height":   405.0,
					"metadata": map[string]any{
						"resourceId":      "res-climax-vid",
						"storageKey":      "resource:res-climax-vid",
						"posterKey":       "resource:res-old-poster",
						"status":          "success",
						"durationMs":      5000,
						"composerContent": "A fluffy ginger cat leaps onto a glowing Christmas tree branch",
					},
				},
				map[string]any{
					"id":    "script-1",
					"type":  "script",
					"title": "分镜表",
					"metadata": map[string]any{
						"storyboard": map[string]any{
							"rows": []any{
								map[string]any{"id": "row-1"},
								map[string]any{"id": "row-2"},
								map[string]any{"id": "row-3"},
							},
						},
					},
				},
			},
			"connections": []any{},
			"timeline": map[string]any{
				"version":    2,
				"durationMs": 15000,
				"tracks": []any{
					map[string]any{"id": "v1", "kind": "video"},
					map[string]any{"id": "s1", "kind": "subtitle"},
				},
				"clips": []any{
					map[string]any{"id": "c1", "kind": "video", "trackId": "v1", "startMs": 0, "durationMs": 5000},
					map[string]any{"id": "sub1", "kind": "subtitle", "trackId": "s1", "startMs": 0, "durationMs": 4000, "text": "圣诞咪"},
					map[string]any{"id": "sub2", "kind": "subtitle", "trackId": "s1", "startMs": 5000, "durationMs": 4000, "text": "点亮星星"},
				},
			},
		},
	}
	deriver := &fakeMediaDeriver{}
	ctx := &Context{
		Context:      context.Background(),
		UserID:       "local",
		OperationID:  "op-derive-1",
		Domain:       domain,
		MediaDeriver: deriver,
	}

	// 1. canvas.digest returns compact summary with real storyboard row count & v2 timeline subtitle count
	digestRaw, err := opCanvasDigest(ctx, json.RawMessage(`{"canvasId":"canvas-1"}`))
	if err != nil {
		t.Fatalf("opCanvasDigest: %v", err)
	}
	digest := digestRaw.(map[string]any)
	if digest["nodeCount"].(int) != 2 || digest["revision"].(int64) != 3 {
		t.Fatalf("unexpected digest: %+v", digest)
	}
	digestNodes := digest["nodes"].([]map[string]any)
	if digestNodes[1]["storyboardRowCount"] != 3 {
		t.Fatalf("expected storyboardRowCount=3 from meta.storyboard.rows, got %+v", digestNodes[1])
	}
	tlSummary := digest["timeline"].(map[string]any)
	if tlSummary["clipCount"] != 3 || tlSummary["subtitleCount"] != 2 {
		t.Fatalf("expected clipCount=3 subtitleCount=2 for v2 timeline, got %+v", tlSummary)
	}

	// 2. canvas.video.extract_frames(first_last) extracts both frames on a multi-resource video node,
	// sets valid width/height/timestamps, and places them without overlapping the source node.
	extRaw, err := opCanvasVideoExtractFrames(ctx, json.RawMessage(`{"canvasId":"canvas-1","nodeId":"vid-climax","expectedRevision":3,"preset":"first_last"}`))
	if err != nil {
		t.Fatalf("opCanvasVideoExtractFrames: %v", err)
	}
	ext := extRaw.(map[string]any)
	frames := ext["frames"].([]map[string]any)
	if len(frames) != 2 || frames[0]["label"] != "first" || frames[1]["label"] != "last" {
		t.Fatalf("unexpected extracted frames: %+v", frames)
	}
	if ext["revision"].(int64) != 4 {
		t.Fatalf("expected revision 4, got %v", ext["revision"])
	}
	if len(deriver.extractCalls) != 2 {
		t.Fatalf("expected 2 extract calls for first_last, got %d", len(deriver.extractCalls))
	}
	firstFrameNodeID := frames[0]["nodeId"].(string)
	lastFrameNodeID := frames[1]["nodeId"].(string)
	firstNode := findDocNode(domain.doc, firstFrameNodeID)
	lastNode := findDocNode(domain.doc, lastFrameNodeID)
	for _, derived := range []map[string]any{firstNode, lastNode} {
		w, _ := derived["width"].(float64)
		h, _ := derived["height"].(float64)
		if w <= 0 || h <= 0 || derived["createdAt"] == "" || derived["updatedAt"] == "" {
			t.Fatalf("derived node missing geometry/timestamps: %+v", derived)
		}
	}
	firstPos := firstNode["position"].(map[string]any)
	lastPos := lastNode["position"].(map[string]any)
	if firstPos["x"].(float64)+firstNode["width"].(float64) > 600.0 || lastPos["x"].(float64) < 600.0+720.0 {
		t.Fatalf("derived frame nodes overlap source video node: first=%+v last=%+v", firstNode, lastNode)
	}

	// 3. validateVideoFrameNodeBindings allows binding extracted image node as videoEndFrameNodeId (L2V) and rejects non-image nodes
	patch := map[string]any{"videoEndFrameNodeId": firstFrameNodeID}
	if err := validateVideoFrameNodeBindings(domain.doc, "vid-prev", patch); err != nil {
		t.Fatalf("valid L2V binding rejected: %v", err)
	}
	if err := validateVideoFrameNodeBindings(domain.doc, "vid-prev", map[string]any{"videoEndFrameNodeId": "vid-climax"}); err == nil {
		t.Fatal("expected video node as frame target to be rejected")
	}
	if err := validateVideoFrameNodeBindings(domain.doc, "vid-prev", map[string]any{"videoStartFrameNodeId": "missing-id"}); err == nil {
		t.Fatal("expected missing frame node to be rejected")
	}

	// 4. canvas.video.separate_audio creates audio + muted video nodes cleanly
	sepRaw, err := opCanvasVideoSeparateAudio(ctx, json.RawMessage(`{"canvasId":"canvas-1","nodeId":"vid-climax","expectedRevision":4}`))
	if err != nil {
		t.Fatalf("opCanvasVideoSeparateAudio: %v", err)
	}
	sep := sepRaw.(map[string]any)
	if !strings.HasPrefix(sep["audioNodeId"].(string), "node-audio-") || !strings.HasPrefix(sep["mutedVideoNodeId"].(string), "node-muted-") {
		t.Fatalf("unexpected separate_audio output: %+v", sep)
	}
	if sep["revision"].(int64) != 5 {
		t.Fatalf("expected revision 5, got %v", sep["revision"])
	}

	// 5. canvas.video.add_label creates a free local labeled video node next to the source without mutating source
	labelRaw, err := opCanvasVideoAddLabel(ctx, json.RawMessage(`{"canvasId":"canvas-1","nodeId":"vid-climax","expectedRevision":5,"text":"AI辅助制作","position":"bottom-right","style":"minimal","opacity":0.85,"scale":"md"}`))
	if err != nil {
		t.Fatalf("opCanvasVideoAddLabel: %v", err)
	}
	lbl := labelRaw.(map[string]any)
	labeledNodeID := lbl["nodeId"].(string)
	if !strings.HasPrefix(labeledNodeID, "node-label-") {
		t.Fatalf("unexpected labeled node id: %+v", lbl)
	}
	if lbl["revision"].(int64) != 6 || lbl["local"] != true || lbl["charged"] != false || lbl["resourceId"] != "res-labeled-video" {
		t.Fatalf("unexpected add_label output: %+v", lbl)
	}
	labelMeta := lbl["label"].(map[string]any)
	if labelMeta["text"] != "AI辅助制作" || labelMeta["position"] != "bottom-right" || labelMeta["style"] != "minimal" || labelMeta["scale"] != "md" {
		t.Fatalf("unexpected label metadata: %+v", labelMeta)
	}
	if len(deriver.labelCalls) != 1 || deriver.labelCalls[0].Text != "AI辅助制作" || deriver.labelCalls[0].Opacity != 0.85 {
		t.Fatalf("unexpected AddVideoLabel calls: %+v", deriver.labelCalls)
	}
	labeledNode := findDocNode(domain.doc, labeledNodeID)
	if labeledNode == nil || labeledNode["type"] != "video" || labeledNode["title"] != "高潮镜头 · AI辅助制作" {
		t.Fatalf("unexpected labeled canvas node: %+v", labeledNode)
	}
	labeledPos := labeledNode["position"].(map[string]any)
	if labeledPos["x"].(float64) < 600.0+720.0 {
		t.Fatalf("labeled node overlaps source node: %+v", labeledNode)
	}
	// Reject out-of-range opacity and newline text
	if _, err := opCanvasVideoAddLabel(ctx, json.RawMessage(`{"canvasId":"canvas-1","nodeId":"vid-climax","expectedRevision":6,"opacity":0.1}`)); err == nil {
		t.Fatal("expected opacity 0.1 to be rejected")
	}
	if _, err := opCanvasVideoAddLabel(ctx, json.RawMessage(`{"canvasId":"canvas-1","nodeId":"vid-climax","expectedRevision":6,"text":"AI\n生成"}`)); err == nil {
		t.Fatal("expected newline text to be rejected")
	}

	// 6. canvas.image.split_grid splits an image node into individual canvas image nodes
	domain.resources["res-sheet-1"] = &model.Resource{ID: "res-sheet-1", UserID: "user-1", Kind: "image", Status: model.ResourceStatusReady, MimeType: "image/png", Width: 1200, Height: 1600}
	domain.doc["nodes"] = append(canvasNodes(domain.doc), map[string]any{
		"id":       "img-sheet",
		"type":     "image",
		"title":    "林晚四宫格定妆",
		"position": map[string]any{"x": 100.0, "y": 50.0},
		"width":    480.0,
		"height":   640.0,
		"metadata": map[string]any{"storageKey": "resource:res-sheet-1"},
	})
	splitRaw, err := opCanvasImageSplitGrid(ctx, json.RawMessage(`{"canvasId":"canvas-1","nodeId":"img-sheet","expectedRevision":6,"rows":2,"columns":2,"cells":[1,4],"trimBorderPx":8,"titles":["林晚正面特写","林晚背面全身"]}`))
	if err != nil {
		t.Fatalf("opCanvasImageSplitGrid: %v", err)
	}
	split := splitRaw.(map[string]any)
	if split["revision"].(int64) != 7 || split["local"] != true || split["charged"] != false {
		t.Fatalf("unexpected split_grid output: %+v", split)
	}
	cells := split["cells"].([]map[string]any)
	if len(cells) != 2 || cells[0]["index"] != 1 || cells[0]["title"] != "林晚正面特写" || cells[1]["index"] != 4 || cells[1]["title"] != "林晚背面全身" {
		t.Fatalf("unexpected split cells: %+v", cells)
	}
	if len(deriver.splitGridCalls) != 1 || deriver.splitGridCalls[0].TrimBorderPx != 8 {
		t.Fatalf("unexpected SplitImageGrid calls: %+v", deriver.splitGridCalls)
	}
	cell1Node := findDocNode(domain.doc, cells[0]["nodeId"].(string))
	if cell1Node == nil || cell1Node["type"] != "image" {
		t.Fatalf("expected created image node, got %+v", cell1Node)
	}
	if cell1Node["position"].(map[string]any)["x"].(float64) < 100.0+480.0 {
		t.Fatalf("split cell overlaps source node: %+v", cell1Node)
	}
	// Reject non-image source node, 1x1 grid, explicit empty cells, and stale revision
	if _, err := opCanvasImageSplitGrid(ctx, json.RawMessage(`{"canvasId":"canvas-1","nodeId":"vid-climax","expectedRevision":7,"rows":2,"columns":2}`)); err == nil {
		t.Fatal("expected video node to be rejected by split_grid")
	}
	if _, err := opCanvasImageSplitGrid(ctx, json.RawMessage(`{"canvasId":"canvas-1","nodeId":"img-sheet","expectedRevision":7,"rows":1,"columns":1}`)); err == nil {
		t.Fatal("expected 1x1 grid to be rejected")
	}
	if _, err := opCanvasImageSplitGrid(ctx, json.RawMessage(`{"canvasId":"canvas-1","nodeId":"img-sheet","expectedRevision":7,"rows":2,"columns":2,"cells":[]}`)); err == nil {
		t.Fatal("expected explicit empty cells array to be rejected")
	}
	if _, err := opCanvasImageSplitGrid(ctx, json.RawMessage(`{"canvasId":"canvas-1","nodeId":"img-sheet","expectedRevision":5,"rows":2,"columns":2}`)); err == nil {
		t.Fatal("expected stale revision conflict to be rejected")
	}

	// 7. canvas.video.split_shots creates shot sub-clip video nodes, keyframe image nodes, and a linked storyboard table
	if CategoryForOp("canvas.video.split_shots") != "media" {
		t.Fatalf("expected canvas.video.split_shots in media namespace, got %s", CategoryForOp("canvas.video.split_shots"))
	}
	shotsRaw, err := opCanvasVideoSplitShots(ctx, json.RawMessage(`{"canvasId":"canvas-1","nodeId":"vid-climax","expectedRevision":7,"sceneThreshold":0.28,"minShotMs":1500,"maxShots":10}`))
	if err != nil {
		t.Fatalf("opCanvasVideoSplitShots: %v", err)
	}
	shotsRes := shotsRaw.(map[string]any)
	if shotsRes["revision"].(int64) != 8 || shotsRes["local"] != true || shotsRes["charged"] != false || shotsRes["shotCount"].(int) != 3 {
		t.Fatalf("unexpected split_shots result: %+v", shotsRes)
	}
	sbID, _ := shotsRes["storyboardNodeId"].(string)
	sbNode := findDocNode(domain.doc, sbID)
	if sbNode == nil || sbNode["type"] != "script" {
		t.Fatalf("expected created storyboard script node, got %+v", sbNode)
	}
	sbMeta := sbNode["metadata"].(map[string]any)["storyboard"].(map[string]any)
	sbRows := sbMeta["rows"].([]any)
	if len(sbRows) != 3 {
		t.Fatalf("expected 3 storyboard rows, got %d", len(sbRows))
	}
	firstRow := sbRows[0].(map[string]any)
	// Storyboard row durationSeconds must be an integer (3.7s -> 4) for UI & canvas.script.prepare compatibility.
	if gotDur, _ := firstRow["durationSeconds"].(float64); gotDur != 4 {
		t.Fatalf("expected integer rounded durationSeconds=4 on storyboard row, got %v", firstRow["durationSeconds"])
	}
	firstBindings := firstRow["assetBindings"].([]any)
	if len(firstBindings) != 1 || firstBindings[0].(map[string]any)["role"] != "motion" {
		t.Fatalf("expected shot video clip bound as motion on storyboard row, got %+v", firstBindings)
	}
	if len(shotsRes["createdNodeIds"].([]string)) != 7 { // 3 video clips + 3 keyframes + 1 storyboard
		t.Fatalf("expected 7 createdNodeIds, got %+v", shotsRes["createdNodeIds"])
	}
	// Reject non-video node, all outputs disabled, empty cutsMs, explicit zero threshold, overlong title, and stale revision
	if _, err := opCanvasVideoSplitShots(ctx, json.RawMessage(`{"canvasId":"canvas-1","nodeId":"img-sheet","expectedRevision":8}`)); err == nil {
		t.Fatal("expected image node to be rejected by split_shots")
	}
	if _, err := opCanvasVideoSplitShots(ctx, json.RawMessage(`{"canvasId":"canvas-1","nodeId":"vid-climax","expectedRevision":8,"createVideoClips":false,"createKeyframes":false,"createStoryboard":false}`)); err == nil {
		t.Fatal("expected all-false outputs to be rejected")
	}
	if _, err := opCanvasVideoSplitShots(ctx, json.RawMessage(`{"canvasId":"canvas-1","nodeId":"vid-climax","expectedRevision":8,"cutsMs":[]}`)); err == nil {
		t.Fatal("expected explicit empty cutsMs to be rejected")
	}
	if _, err := opCanvasVideoSplitShots(ctx, json.RawMessage(`{"canvasId":"canvas-1","nodeId":"vid-climax","expectedRevision":8,"sceneThreshold":0}`)); err == nil {
		t.Fatal("expected explicit sceneThreshold=0 to be rejected")
	}
	if _, err := opCanvasVideoSplitShots(ctx, json.RawMessage(`{"canvasId":"canvas-1","nodeId":"vid-climax","expectedRevision":8,"storyboardTitle":"`+strings.Repeat("镜", 81)+`"}`)); err == nil {
		t.Fatal("expected >80 rune storyboardTitle to be rejected")
	}
	if _, err := opCanvasVideoSplitShots(ctx, json.RawMessage(`{"canvasId":"canvas-1","nodeId":"vid-climax","expectedRevision":6}`)); err == nil {
		t.Fatal("expected stale revision conflict to be rejected")
	}
}
