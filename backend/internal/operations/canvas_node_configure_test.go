package operations

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"

	"qisitv/backend/internal/canvas"
	"qisitv/backend/internal/canvas/capability"
	"qisitv/backend/internal/modelcatalog"
)

type configureProbe struct {
	proposeProbe
	writes int
}

func (p *configureProbe) UpdateUserCanvasNodeFields(_ string, _ string, nodeID string, patch map[string]any, expected int64) (canvas.UserDataSummary, error) {
	var doc map[string]any
	json.Unmarshal(p.doc, &doc)
	node := findDocNode(doc, nodeID)
	descriptor, _ := capability.BuiltinRegistry().Resolve(node["type"].(string))
	if err := descriptor.ApplyPatch(node, patch); err != nil {
		return canvas.UserDataSummary{}, err
	}
	doc["revision"] = expected + 1
	p.doc, _ = json.Marshal(doc)
	p.writes++
	return canvas.UserDataSummary{Revision: expected + 1}, nil
}
func configureFixture(t *testing.T, kind string) *configureProbe {
	p := &configureProbe{proposeProbe: proposeProbe{doc: proposeCanvas(t, []map[string]any{{"id": "n", "type": kind, "title": "keep",
		"metadata": map[string]any{"prompt": "submitted", "composerContent": "draft", "taskId": "existing", "status": "success", "custom": "keep"}}})}}
	return p
}
func TestConfigurePreservesExistingMediaAndValidatesModelSelection(t *testing.T) {
	for kind, patch := range map[string]map[string]any{
		"image": {"model": "chosen", "size": "16:9", "quality": "high", "count": 2, "transparentBackground": "false"},
		"video": {"model": "chosen", "size": "16:9", "seconds": "10", "vquality": "720p", "generateAudio": "true", "watermark": "false", "videoEditOperation": "replace_element"},
		"audio": {"model": "chosen", "audioVoice": "narrator", "audioFormat": "wav", "audioSpeed": "1.25", "audioPitch": "-2", "audioVolume": "0", "audioInstructions": "warm"},
	} {
		t.Run(kind, func(t *testing.T) {
			p := configureFixture(t, kind)
			p.resolve = func(gotKind, selected string) (AssistantGenerationModel, error) {
				if gotKind != kind || selected != "chosen" {
					t.Fatal("wrong model lookup")
				}
				return AssistantGenerationModel{Display: "available", ModelKey: "channel::chosen"}, nil
			}
			raw, _ := json.Marshal(map[string]any{"canvasId": "c1", "nodeId": "n", "kind": kind, "expectedRevision": 4, "patch": patch})
			result, err := opCanvasNodeConfigure(&Context{UserID: "owner", Domain: p}, raw)
			if err != nil {
				t.Fatal(err)
			}
			metadata := result.(map[string]any)["node"].(map[string]any)["metadata"].(map[string]any)
			for key, value := range map[string]any{"prompt": "submitted", "composerContent": "draft", "taskId": "existing", "status": "success", "custom": "keep"} {
				if metadata[key] != value {
					t.Fatalf("overwrote %s", key)
				}
			}
			if metadata["model"] != "channel::chosen" || p.writes != 1 {
				t.Fatal("model not canonical")
			}
		})
	}
	p := configureFixture(t, "image")
	raw, _ := json.Marshal(map[string]any{"canvasId": "c1", "nodeId": "n", "kind": "image", "expectedRevision": 4, "patch": map[string]any{"prompt": "next draft prompt"}})
	result, err := opCanvasNodeConfigure(&Context{UserID: "owner", Domain: p}, raw)
	if err != nil {
		t.Fatal(err)
	}
	metadata := result.(map[string]any)["node"].(map[string]any)["metadata"].(map[string]any)
	if metadata["composerContent"] != "next draft prompt" || metadata["prompt"] != "submitted" {
		t.Fatalf("configure prompt should update composerContent and preserve historical prompt: %#v", metadata)
	}
}

type configureCatalogProbe struct {
	*configureProbe
	catalog *modelcatalog.CatalogResponse
}

func (p *configureCatalogProbe) AgentModelCatalog() (*modelcatalog.CatalogResponse, error) {
	return p.catalog, nil
}

func videoResolutionCatalog(resolutions ...string) *modelcatalog.CatalogResponse {
	values := make([]any, 0, len(resolutions))
	for _, value := range resolutions {
		values = append(values, value)
	}
	response := modelcatalog.NewCatalogResponse(modelcatalog.CatalogSourceSystem, nil, []modelcatalog.PublicChannelCatalog{
		{ID: "custom", Models: []modelcatalog.PublicChannelModel{{ID: "video-model", ModelKey: "video-model", Capability: "video",
			CapabilityConfig: map[string]any{"video": map[string]any{"resolutions": values, "defaultResolution": resolutions[0]}}}}},
	})
	return &response
}

// 分辨率取值来自模型目录，写进节点 metadata 后还要原样进入生成目标参数；
// 目录里没有的档位在写草稿前拒绝，不能等到付费提交才被上游打回。
func TestConfigureVideoResolutionUsesModelCatalogAndReachesGenerationParameters(t *testing.T) {
	newProbe := func() *configureCatalogProbe {
		probe := &configureCatalogProbe{configureProbe: configureFixture(t, "video"), catalog: videoResolutionCatalog("480p", "720p")}
		probe.resolve = func(kind, selected string) (AssistantGenerationModel, error) {
			if kind != "video" || (selected != "video-model" && selected != "custom::video-model") {
				t.Fatalf("unexpected model lookup kind=%s selected=%s", kind, selected)
			}
			return AssistantGenerationModel{Display: "video-model", ModelKey: "custom::video-model", Revision: 1}, nil
		}
		return probe
	}

	p := newProbe()
	raw, _ := json.Marshal(map[string]any{"canvasId": "c1", "nodeId": "n", "kind": "video", "expectedRevision": 4,
		"patch": map[string]any{"model": "video-model", "vquality": "720p", "seconds": "5", "generateAudio": "false"}})
	result, err := opCanvasNodeConfigure(&Context{UserID: "owner", Domain: p}, raw)
	if err != nil {
		t.Fatal(err)
	}
	metadata := result.(map[string]any)["node"].(map[string]any)["metadata"].(map[string]any)
	if metadata["vquality"] != "720p" {
		t.Fatalf("node metadata lost video resolution: %#v", metadata)
	}
	proposal, err := opCanvasGenerationPropose(&Context{UserID: "owner", Domain: p}, json.RawMessage(`{"canvasId":"c1","nodeIds":["n"],"kind":"video"}`))
	if err != nil {
		t.Fatal(err)
	}
	targets := proposal.(map[string]any)["targets"].([]map[string]any)
	parameters := targets[0]["parameters"].(map[string]string)
	if parameters["vquality"] != "720p" || parameters["generateAudio"] != "false" {
		t.Fatalf("generation target lost configured parameters: %#v", parameters)
	}

	invalid := newProbe()
	raw, _ = json.Marshal(map[string]any{"canvasId": "c1", "nodeId": "n", "kind": "video", "expectedRevision": 4,
		"patch": map[string]any{"model": "video-model", "vquality": "1080p"}})
	if _, err := opCanvasNodeConfigure(&Context{UserID: "owner", Domain: invalid}, raw); err == nil {
		t.Fatal("resolution outside the model catalog was accepted")
	} else if reason := AsError(err).Reason; reason != "invalid_parameter" {
		t.Fatalf("reason=%q, want invalid_parameter", reason)
	}
	if invalid.writes != 0 {
		t.Fatal("invalid resolution changed the canvas")
	}
}

func TestConfigureKeepsAutomaticVideoResolution(t *testing.T) {
	for _, patch := range []map[string]any{{"prompt": "next"}, {"generateAudio": "false"}, {"vquality": "auto"}} {
		p := &configureCatalogProbe{
			configureProbe: &configureProbe{proposeProbe: proposeProbe{doc: proposeCanvas(t, []map[string]any{{"id": "n", "type": "video", "title": "keep",
				"metadata": map[string]any{"model": "custom::video-model", "vquality": "auto", "prompt": "submitted"}}})}},
			catalog: videoResolutionCatalog("480p", "720p"),
		}
		p.resolve = func(string, string) (AssistantGenerationModel, error) {
			return AssistantGenerationModel{Display: "video-model", ModelKey: "custom::video-model", Revision: 1}, nil
		}
		raw, _ := json.Marshal(map[string]any{"canvasId": "c1", "nodeId": "n", "kind": "video", "expectedRevision": 4, "patch": patch})
		if _, err := opCanvasNodeConfigure(&Context{UserID: "owner", Domain: p}, raw); err != nil {
			t.Fatalf("automatic resolution blocked %+v: %v", patch, err)
		}
		if p.writes != 1 {
			t.Fatalf("patch %+v writes=%d, want 1", patch, p.writes)
		}
	}
}

func TestConfigureRejectsForeignKindUnknownFieldsAndMalformedValues(t *testing.T) {
	for _, target := range []struct{ nodeID, kind string }{{"n", "audio"}, {"missing", "video"}} {
		p := configureFixture(t, "video")
		raw, _ := json.Marshal(map[string]any{"canvasId": "c1", "nodeId": target.nodeID, "kind": target.kind, "expectedRevision": 4, "patch": map[string]any{"model": "chosen"}})
		if _, err := opCanvasNodeConfigure(&Context{UserID: "owner", Domain: p}, raw); err == nil || p.writes != 0 {
			t.Fatal("missing or mismatched target accepted")
		}
	}
	for _, patch := range []map[string]any{{"taskId": "new"}, {"content": "overwrite"}, {"audioSpeed": "1"}, {"seconds": "NaN"}, {"seconds": "0"}, {"generateAudio": true}, {"watermark": "yes"}, {"model": nil}, {"quality": "wrongkind"}, {"count": 9}} {
		p := configureFixture(t, "video")
		before := append(json.RawMessage{}, p.doc...)
		raw, _ := json.Marshal(map[string]any{"canvasId": "c1", "nodeId": "n", "kind": "video", "expectedRevision": 4, "patch": patch})
		if _, err := opCanvasNodeConfigure(&Context{UserID: "owner", Domain: p}, raw); err == nil {
			t.Fatalf("accepted %+v", patch)
		}
		if p.writes != 0 || !reflect.DeepEqual(before, p.doc) {
			t.Fatal("invalid patch changed canvas")
		}
	}
	for _, choice := range []AssistantGenerationModel{{KindMismatch: true}, {}} {
		p := configureFixture(t, "image")
		p.resolve = func(string, string) (AssistantGenerationModel, error) { return choice, nil }
		if _, err := opCanvasNodeConfigure(&Context{UserID: "owner", Domain: p}, json.RawMessage(`{"canvasId":"c1","nodeId":"n","kind":"image","expectedRevision":4,"patch":{"model":"unavailable"}}`)); err == nil || p.writes != 0 {
			t.Fatal("unavailable or wrong-kind model accepted")
		}
	}
}

type prepareProbe struct {
	*configureProbe
	prepared bool
	input    canvas.StoryboardPreparation
}

func (p *prepareProbe) PrepareUserCanvasStoryboard(_ string, _ string, _ string, input canvas.StoryboardPreparation, expected int64) (canvas.UserDataSummary, canvas.StoryboardPreparationResult, error) {
	p.prepared = true
	p.input = input
	return canvas.UserDataSummary{Revision: expected + 1}, canvas.StoryboardPreparationResult{}, nil
}

// 火山官方的 size 规则按型号族区分档位，并用总像素与宽高比限制自定义尺寸。
// 预检在 configure、prepare（分镜准备）和 propose（整片制作）三个真实入口都要
// 用同一份规则，既不能误拦 4.0 的 1600x600，也不能放过 4.5 的 1500x1500 与 1K。
func TestSeedreamSizePrecheckCoversConfigurePrepareAndPropose(t *testing.T) {
	for _, item := range []struct {
		model, size string
		ok          bool
		// wantCopy 是画布上会原样显示的那句话，用来钉住用户能直接照做的说法。
		wantCopy string
	}{
		{"doubao-seedream-4-0-250828", "1600x600", true, ""},
		{"seedream-4-5-251128", "5504x3040", true, ""},
		{"doubao-seedream-5-0-pro-260628", "1.5K", true, ""},
		{"doubao-seedream-5-0-260128", "16:9", true, ""},
		{"seedream-4-5-251128", "1500x1500", false, "Seedream 4.5 的图片至少要 2560x1440（369 万像素），1500x1500 只有 225 万像素"},
		{"seedream-4-5-251128", "1K", false, "Seedream 4.5 没有 1K 档位，请改选 2K、4K，或直接填宽x高像素（例如 2560x1440）"},
		{"dola-seedream-5-0-pro-260628", "4K", false, "Seedream 5.0 Pro 没有 4K 档位，请改选 1K、1.5K、2K，或直接填宽x高像素（例如 1280x720）"},
		{"doubao-seedream-5-0-pro-260628", "4K", false, "Seedream 5.0 Pro 没有 4K 档位，请改选 1K、1.5K、2K，或直接填宽x高像素（例如 1280x720）"},
	} {
		modelKey := "beeftv::" + item.model
		resolve := func(string, string) (AssistantGenerationModel, error) {
			return AssistantGenerationModel{Display: item.model, ModelKey: modelKey, Revision: 1}, nil
		}
		expect := func(stage string, err error) {
			t.Helper()
			if item.ok {
				if err != nil {
					t.Fatalf("%s rejected %s for %s: %v", stage, item.size, item.model, err)
				}
				return
			}
			if err == nil {
				t.Fatalf("%s accepted %s for %s", stage, item.size, item.model)
			}
			if reason := AsError(err).Reason; reason != "invalid_parameter" {
				t.Fatalf("%s reason for %s = %q, want invalid_parameter", stage, item.size, reason)
			}
			message := AsError(err).Message
			if !strings.Contains(message, "Seedream") || strings.Contains(message, "总像素") {
				t.Fatalf("%s message for %s = %q, want user-facing Seedream copy", stage, item.size, message)
			}
			if item.wantCopy != "" && !strings.Contains(message, item.wantCopy) {
				t.Fatalf("%s message for %s = %q, want %q", stage, item.size, message, item.wantCopy)
			}
		}

		configure := configureFixture(t, "image")
		configure.resolve = resolve
		raw, _ := json.Marshal(map[string]any{"canvasId": "c1", "nodeId": "n", "kind": "image", "expectedRevision": 4, "patch": map[string]any{"model": item.model, "size": item.size}})
		_, err := opCanvasNodeConfigure(&Context{UserID: "owner", Domain: configure}, raw)
		expect("configure", err)

		// 只改 size 时 patch 里没有 model，用节点当前模型照样要校验。
		sizeOnly := &configureProbe{proposeProbe: proposeProbe{doc: proposeCanvas(t, []map[string]any{{"id": "n", "type": "image", "title": "n", "metadata": map[string]any{"model": modelKey}}})}}
		sizeOnly.resolve = resolve
		raw, _ = json.Marshal(map[string]any{"canvasId": "c1", "nodeId": "n", "kind": "image", "expectedRevision": 4, "patch": map[string]any{"size": item.size}})
		_, err = opCanvasNodeConfigure(&Context{UserID: "owner", Domain: sizeOnly}, raw)
		expect("configure size-only", err)

		prepare := &prepareProbe{configureProbe: configureFixture(t, "image")}
		prepare.resolve = resolve
		raw, _ = json.Marshal(map[string]any{"canvasId": "c1", "nodeId": "n", "expectedRevision": 4, "image": map[string]any{"model": item.model, "size": item.size}})
		_, err = opStoryboardPrepare(&Context{UserID: "owner", Domain: prepare}, raw)
		expect("prepare", err)
		if prepare.prepared != item.ok {
			t.Fatalf("prepare reached storyboard creation = %v for %s %s, want %v", prepare.prepared, item.model, item.size, item.ok)
		}

		propose := &proposeProbe{doc: proposeCanvas(t, []map[string]any{{"id": "n", "type": "image", "title": "n", "metadata": map[string]any{"model": modelKey, "prompt": "p", "size": item.size}}})}
		propose.resolve = resolve
		raw, _ = json.Marshal(map[string]any{"canvasId": "c1", "nodeIds": []string{"n"}, "kind": "image", "productionNodeIds": []string{"n"}})
		_, err = opCanvasGenerationPropose(&Context{UserID: "owner", Domain: propose}, raw)
		expect("propose", err)
	}
}

// 图层拆分和普通生图共用 size 字段，但官方规则不同。只改 size 时 patch 里没有
// seedreamMode，预检必须用节点现状判断这次是不是在拆图层，否则图层节点会放过官方
// 不支持的显式像素尺寸，普通生图的 auto 也说不清该按哪个场景解释。
func TestSeedreamSizePrecheckReadsNodeLayerModeWhenPatchOmitsIt(t *testing.T) {
	const modelKey = "beeftv::doubao-seedream-5-0-pro-260628"
	for _, item := range []struct {
		name      string
		nodeMode  string
		patch     map[string]any
		withModel bool
		ok        bool
		wantCopy  string
	}{
		{name: "图层节点只改尺寸为像素", nodeMode: "layers", patch: map[string]any{"size": "2048x2048"},
			wantCopy: "Seedream 5.0 Pro 的图层拆分不支持 2048x2048，请改选 1K、1.5K、2K 档位，或选「跟随原图」"},
		{name: "图层节点换模型并改像素", nodeMode: "layers", patch: map[string]any{"model": "doubao-seedream-5-0-pro-260628", "size": "2048x2048"}, withModel: true,
			wantCopy: "Seedream 5.0 Pro 的图层拆分不支持 2048x2048，请改选 1K、1.5K、2K 档位，或选「跟随原图」"},
		{name: "图层节点改跟随原图", nodeMode: "layers", patch: map[string]any{"size": "auto"}, ok: true},
		{name: "图层节点改档位", nodeMode: "layers", patch: map[string]any{"size": "1.5K"}, ok: true},
		{name: "普通生图节点用像素", nodeMode: "image", patch: map[string]any{"size": "2048x2048"}, ok: true},
		{name: "普通生图节点用 auto", nodeMode: "image", patch: map[string]any{"size": "auto"}, ok: true},
		{name: "普通生图节点像素过小", nodeMode: "image", patch: map[string]any{"size": "512x512"},
			wantCopy: "Seedream 5.0 Pro 的图片至少要 1280x720（92 万像素），512x512 只有 26 万像素"},
	} {
		t.Run(item.name, func(t *testing.T) {
			p := &configureProbe{proposeProbe: proposeProbe{doc: proposeCanvas(t, []map[string]any{{"id": "n", "type": "image", "title": "n",
				"metadata": map[string]any{"model": modelKey, "seedreamMode": item.nodeMode, "size": "2K", "prompt": "p"}}})}}
			if item.withModel {
				p.resolve = func(string, string) (AssistantGenerationModel, error) {
					return AssistantGenerationModel{Display: "doubao-seedream-5-0-pro-260628", ModelKey: modelKey, Revision: 1}, nil
				}
			}
			raw, _ := json.Marshal(map[string]any{"canvasId": "c1", "nodeId": "n", "kind": "image", "expectedRevision": 4, "patch": item.patch})
			_, err := opCanvasNodeConfigure(&Context{UserID: "owner", Domain: p}, raw)
			if item.ok {
				if err != nil {
					t.Fatalf("rejected %+v: %v", item.patch, err)
				}
				if p.writes != 1 {
					t.Fatalf("writes=%d, want 1", p.writes)
				}
				return
			}
			if err == nil {
				t.Fatalf("accepted %+v", item.patch)
			}
			if reason := AsError(err).Reason; reason != "invalid_parameter" {
				t.Fatalf("reason=%q, want invalid_parameter", reason)
			}
			if message := AsError(err).Message; message != item.wantCopy {
				t.Fatalf("message=%q, want %q", message, item.wantCopy)
			}
			if p.writes != 0 {
				t.Fatalf("writes=%d, want 0", p.writes)
			}
		})
	}
}

func TestConfigureVideoH3ControlsMiddleFrameTimeAndSeedreamOptimize(t *testing.T) {
	seedSupported := true
	middleFrameSupported := true
	catalog := modelcatalog.NewCatalogResponse(modelcatalog.CatalogSourceSystem, nil, []modelcatalog.PublicChannelCatalog{
		{
			ID: "beeftv",
			Models: []modelcatalog.PublicChannelModel{
				{
					ID:         "h3-max",
					ModelKey:   "h3-max",
					Capability: "video",
					CapabilityConfig: map[string]any{
						"video": map[string]any{
							"resolutions": []any{"480p", "768p"},
							"middleFrame": middleFrameSupported,
							"controls": map[string]any{
								"seed":                 seedSupported,
								"promptExpansionModes": []any{"balanced", "quality", "fast", "disabled"},
								"damageLevels":         []any{"light", "medium", "heavy"},
							},
						},
					},
				},
				{
					ID:         "plain-video",
					ModelKey:   "plain-video",
					Capability: "video",
					CapabilityConfig: map[string]any{
						"video": map[string]any{
							"resolutions": []any{"720p"},
							"middleFrame": false,
							"controls":    map[string]any{},
						},
					},
				},
			},
		},
	})

	p := &configureCatalogProbe{configureProbe: configureFixture(t, "video"), catalog: &catalog}
	p.resolve = func(kind, selected string) (AssistantGenerationModel, error) {
		if strings.Contains(selected, "plain-video") {
			return AssistantGenerationModel{Display: "plain-video", ModelKey: "beeftv::plain-video", Revision: 1}, nil
		}
		return AssistantGenerationModel{Display: "h3-max", ModelKey: "beeftv::h3-max", Revision: 1}, nil
	}

	raw, _ := json.Marshal(map[string]any{
		"canvasId": "c1", "nodeId": "n", "kind": "video", "expectedRevision": 4,
		"patch": map[string]any{
			"model":                "h3-max",
			"promptExpansionMode":  "quality",
			"seed":                 123456789,
			"damageLevel":          "light",
			"videoMiddleFrameTime": 2.5,
			"returnLastFrame":      "true",
			"videoWebSearch":       "false",
		},
	})
	result, err := opCanvasNodeConfigure(&Context{UserID: "owner", Domain: p}, raw)
	if err != nil {
		t.Fatalf("H3 controls configure failed: %v", err)
	}
	meta := result.(map[string]any)["node"].(map[string]any)["metadata"].(map[string]any)
	h3, _ := meta["videoH3Options"].(map[string]any)
	if h3["prompt_expansion_mode"] != "quality" || h3["seed"] != float64(123456789) || h3["damage_level"] != "light" {
		t.Fatalf("videoH3Options not written cleanly: %#v", h3)
	}
	if meta["videoMiddleFrameTime"] != 2.5 || meta["returnLastFrame"] != "true" || meta["videoWebSearch"] != "false" {
		t.Fatalf("video extra params missing: %#v", meta)
	}

	// 大整数 seed 在 propose 摘要中应保持十进制整数格式，不能变成科学计数法。
	proposalWithSeed, err := opCanvasGenerationPropose(&Context{UserID: "owner", Domain: p}, json.RawMessage(`{"canvasId":"c1","nodeIds":["n"],"kind":"video"}`))
	if err != nil {
		t.Fatalf("propose with seed failed: %v", err)
	}
	seedParams := proposalWithSeed.(map[string]any)["targets"].([]map[string]any)[0]["parameters"].(map[string]string)
	if seedParams["seed"] != "123456789" {
		t.Fatalf("proposal seed = %q, want 123456789 (no scientific notation)", seedParams["seed"])
	}

	// 清空 seed 后应保留其余 videoH3Options 子项；并检查 digest 与 propose 透出。
	clearRaw, _ := json.Marshal(map[string]any{
		"canvasId": "c1", "nodeId": "n", "kind": "video", "expectedRevision": 5,
		"patch": map[string]any{"seed": nil},
	})
	cleared, err := opCanvasNodeConfigure(&Context{UserID: "owner", Domain: p}, clearRaw)
	if err != nil {
		t.Fatalf("clearing seed failed: %v", err)
	}
	clearedH3 := cleared.(map[string]any)["node"].(map[string]any)["metadata"].(map[string]any)["videoH3Options"].(map[string]any)
	if _, exists := clearedH3["seed"]; exists || clearedH3["prompt_expansion_mode"] != "quality" {
		t.Fatalf("seed should be cleared while keeping prompt_expansion_mode: %#v", clearedH3)
	}

	digest, err := opCanvasDigest(&Context{UserID: "owner", Domain: p}, json.RawMessage(`{"canvasId":"c1"}`))
	if err != nil {
		t.Fatalf("digest failed: %v", err)
	}
	digestNode := digest.(map[string]any)["nodes"].([]map[string]any)[0]
	if digestNode["promptExpansionMode"] != "quality" || digestNode["damageLevel"] != "light" || digestNode["videoMiddleFrameTime"] != 2.5 {
		t.Fatalf("digest missing H3 options: %#v", digestNode)
	}

	proposal, err := opCanvasGenerationPropose(&Context{UserID: "owner", Domain: p}, json.RawMessage(`{"canvasId":"c1","nodeIds":["n"],"kind":"video"}`))
	if err != nil {
		t.Fatalf("propose failed: %v", err)
	}
	params := proposal.(map[string]any)["targets"].([]map[string]any)[0]["parameters"].(map[string]string)
	if params["promptExpansionMode"] != "quality" || params["videoMiddleFrameTime"] != "2.5" || params["returnLastFrame"] != "true" {
		t.Fatalf("proposal parameters missing H3 controls: %#v", params)
	}

	// 不支持提示词增强和中间帧的模型在写草稿阶段即应被拒绝。
	for _, patch := range []map[string]any{
		{"model": "plain-video", "promptExpansionMode": "quality"},
		{"model": "plain-video", "videoMiddleFrameTime": 1.5},
	} {
		invalid := &configureCatalogProbe{configureProbe: configureFixture(t, "video"), catalog: &catalog}
		invalid.resolve = p.resolve
		badRaw, _ := json.Marshal(map[string]any{"canvasId": "c1", "nodeId": "n", "kind": "video", "expectedRevision": 4, "patch": patch})
		if _, err := opCanvasNodeConfigure(&Context{UserID: "owner", Domain: invalid}, badRaw); err == nil {
			t.Fatalf("unsupported model control %+v was accepted", patch)
		}
	}

	// 图片节点支持 Seedream 提示词优化参数。
	imgProbe := configureFixture(t, "image")
	imgRaw, _ := json.Marshal(map[string]any{
		"canvasId": "c1", "nodeId": "n", "kind": "image", "expectedRevision": 4,
		"patch": map[string]any{"seedreamOptimize": "fast", "seedreamOutputFormat": "webp", "seedreamWatermark": "false"},
	})
	imgRes, err := opCanvasNodeConfigure(&Context{UserID: "owner", Domain: imgProbe}, imgRaw)
	if err != nil {
		t.Fatalf("seedream image params failed: %v", err)
	}
	imgMeta := imgRes.(map[string]any)["node"].(map[string]any)["metadata"].(map[string]any)
	if imgMeta["seedreamOptimize"] != "fast" || imgMeta["seedreamOutputFormat"] != "webp" || imgMeta["seedreamWatermark"] != "false" {
		t.Fatalf("seedream params not applied: %#v", imgMeta)
	}
}

func TestConfigureSeedreamLayersSeedAudioAndRecommendedSkill(t *testing.T) {
	seedreamCatalog := modelcatalog.NewCatalogResponse(modelcatalog.CatalogSourceSystem, nil, []modelcatalog.PublicChannelCatalog{
		{ID: "beeftv", Models: []modelcatalog.PublicChannelModel{
			{ID: "dola-seedream-5-5-261028", ModelKey: "dola-seedream-5-5-261028", DisplayName: "Seedream 5.5", Capability: "image"},
			{ID: "seedream-4-5-251128", ModelKey: "seedream-4-5-251128", DisplayName: "Seedream 4.5", Capability: "image"},
			{ID: "seed-audio-1.5-video-translation", ModelKey: "seed-audio-1.5-video-translation", DisplayName: "Seed Audio 1.5 视频翻译", Capability: "video"},
			{ID: "seed-audio-1.5", ModelKey: "seed-audio-1.5", DisplayName: "Seed Audio 1.5", Capability: "audio", MediaCapabilities: []byte(`{"audio":{"operations":["synthesize"]}}`)},
			{ID: "seed-audio-1.5-video-dubbing", ModelKey: "seed-audio-1.5-video-dubbing", DisplayName: "Seed Audio 1.5 视频配音", Capability: "audio", MediaCapabilities: []byte(`{"audio":{"operations":["video_dubbing"]}}`)},
		}},
	})

	// 1. Seedream 5.5 accepts seedreamMode=layers and emits recommendedSkillId=qisitv-seedream-prompt.
	imgP := &configureCatalogProbe{configureProbe: configureFixture(t, "image"), catalog: &seedreamCatalog}
	imgP.resolve = func(_, selected string) (AssistantGenerationModel, error) {
		return AssistantGenerationModel{Display: selected, ModelKey: "beeftv::" + selected}, nil
	}
	raw, _ := json.Marshal(map[string]any{
		"canvasId": "c1", "nodeId": "n", "kind": "image", "expectedRevision": 4,
		"patch": map[string]any{"model": "dola-seedream-5-5-261028", "seedreamMode": "layers", "size": "2K", "transparentBackground": "false"},
	})
	res, err := opCanvasNodeConfigure(&Context{UserID: "owner", Domain: imgP}, raw)
	if err != nil {
		t.Fatalf("seedream 5.5 layers configure failed: %v", err)
	}
	resMap := res.(map[string]any)
	if resMap["recommendedSkillId"] != "qisitv-seedream-prompt" {
		t.Fatalf("expected recommendedSkillId=qisitv-seedream-prompt, got %#v", resMap["recommendedSkillId"])
	}
	if resMap["node"].(map[string]any)["metadata"].(map[string]any)["seedreamMode"] != "layers" {
		t.Fatalf("seedreamMode=layers not persisted")
	}

	// 2. Legacy Seedream 4.5 rejects seedreamMode=layers.
	badImgP := &configureCatalogProbe{configureProbe: configureFixture(t, "image"), catalog: &seedreamCatalog}
	badImgP.resolve = imgP.resolve
	badRaw, _ := json.Marshal(map[string]any{
		"canvasId": "c1", "nodeId": "n", "kind": "image", "expectedRevision": 4,
		"patch": map[string]any{"model": "seedream-4-5-251128", "seedreamMode": "layers"},
	})
	if _, err := opCanvasNodeConfigure(&Context{UserID: "owner", Domain: badImgP}, badRaw); err == nil {
		t.Fatal("expected legacy seedream-4-5 to reject seedreamMode=layers")
	}

	// 3. Audio node accepts audioOperation + audioSampleRate and emits qisitv-seed-audio-prompt.
	audP := &configureCatalogProbe{configureProbe: configureFixture(t, "audio"), catalog: &seedreamCatalog}
	audP.resolve = imgP.resolve
	audRaw, _ := json.Marshal(map[string]any{
		"canvasId": "c1", "nodeId": "n", "kind": "audio", "expectedRevision": 4,
		"patch": map[string]any{"model": "seed-audio-1.5-video-dubbing", "audioOperation": "video_dubbing", "audioFormat": "wav", "audioSampleRate": "48000"},
	})
	audRes, err := opCanvasNodeConfigure(&Context{UserID: "owner", Domain: audP}, audRaw)
	if err != nil {
		t.Fatalf("audio video_dubbing configure failed: %v", err)
	}
	if audRes.(map[string]any)["recommendedSkillId"] != "qisitv-seed-audio-prompt" {
		t.Fatalf("expected qisitv-seed-audio-prompt, got %#v", audRes.(map[string]any)["recommendedSkillId"])
	}
	audMeta := audRes.(map[string]any)["node"].(map[string]any)["metadata"].(map[string]any)
	if audMeta["audioOperation"] != "video_dubbing" || audMeta["audioSampleRate"] != "48000" {
		t.Fatalf("audio params not persisted: %#v", audMeta)
	}
	// Synthesize-only seed-audio-1.5 must reject audioOperation=video_dubbing.
	badAudRaw, _ := json.Marshal(map[string]any{
		"canvasId": "c1", "nodeId": "n", "kind": "audio", "expectedRevision": 5,
		"patch": map[string]any{"model": "seed-audio-1.5", "audioOperation": "video_dubbing"},
	})
	if _, err := opCanvasNodeConfigure(&Context{UserID: "owner", Domain: audP}, badAudRaw); err == nil {
		t.Fatal("expected synthesize-only seed-audio-1.5 to reject audioOperation=video_dubbing")
	}

	// 4. Video node accepts video_translation params and enforces glossaries vs subtitleText mutual exclusion.
	vidP := &configureCatalogProbe{configureProbe: configureFixture(t, "video"), catalog: &seedreamCatalog}
	vidP.resolve = imgP.resolve
	vidRaw, _ := json.Marshal(map[string]any{
		"canvasId": "c1", "nodeId": "n", "kind": "video", "expectedRevision": 4,
		"patch": map[string]any{
			"model":                               "seed-audio-1.5-video-translation",
			"videoEditOperation":                  "video_translation",
			"videoTranslationTargetLanguage":      "ja",
			"videoTranslationDialogueEnhancement": "medium",
			"videoTranslationGlossaries":          []map[string]string{{"source": "当铺", "target": "質屋"}},
		},
	})
	vidRes, err := opCanvasNodeConfigure(&Context{UserID: "owner", Domain: vidP}, vidRaw)
	if err != nil {
		t.Fatalf("video_translation configure failed: %v", err)
	}
	if vidRes.(map[string]any)["recommendedSkillId"] != "qisitv-seed-audio-prompt" {
		t.Fatalf("expected qisitv-seed-audio-prompt for video_translation, got %#v", vidRes.(map[string]any)["recommendedSkillId"])
	}
	// Invalid dialogue enhancement value must be rejected.
	badEnhRaw, _ := json.Marshal(map[string]any{
		"canvasId": "c1", "nodeId": "n", "kind": "video", "expectedRevision": 5,
		"patch": map[string]any{"videoTranslationDialogueEnhancement": "enhanced"},
	})
	if _, err := opCanvasNodeConfigure(&Context{UserID: "owner", Domain: vidP}, badEnhRaw); err == nil {
		t.Fatal("expected invalid videoTranslationDialogueEnhancement=enhanced to be rejected")
	}
	// Adding subtitleText while glossaries exist must fail mutual exclusion.
	conflictRaw, _ := json.Marshal(map[string]any{
		"canvasId": "c1", "nodeId": "n", "kind": "video", "expectedRevision": 5,
		"patch": map[string]any{"videoTranslationSubtitleText": "1\n00:00:00,000 --> 00:00:02,000\nテスト"},
	})
	if _, err := opCanvasNodeConfigure(&Context{UserID: "owner", Domain: vidP}, conflictRaw); err == nil {
		t.Fatal("expected glossaries + subtitleText mutual exclusion error")
	}
}
