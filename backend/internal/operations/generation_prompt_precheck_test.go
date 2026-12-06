package operations

import (
	"encoding/json"
	"path/filepath"
	"testing"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"

	"infinite-canvas/backend/internal/canvas"
	"infinite-canvas/backend/internal/creativebible"
	"infinite-canvas/backend/internal/database"
	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/modelcatalog"
)

func hasWarningCode(warnings []PromptPrecheckWarning, code string) bool {
	for _, w := range warnings {
		if w.Code == code {
			return true
		}
	}
	return false
}

func testPrecheckCatalog() *modelcatalog.CatalogResponse {
	return &modelcatalog.CatalogResponse{
		Channels: []modelcatalog.PublicChannelCatalog{
			{
				ID: "beeftv",
				Models: []modelcatalog.PublicChannelModel{
					{
						ModelKey:   "seedance-2.0-fast",
						Capability: "video",
						CapabilityConfig: map[string]any{
							"video": map[string]any{
								"duration":   map[string]any{"selection": "range", "min": 4, "max": 15, "default": 6},
								"references": map[string]any{"maxImages": 9, "maxVideos": 3, "maxAudios": 3},
							},
						},
					},
					{
						ModelKey:   "doubao-seedream-5-0-260128",
						Capability: "image",
						CapabilityConfig: map[string]any{
							"image": map[string]any{
								"references": map[string]any{"maxImages": 14},
							},
						},
					},
					{
						ModelKey:   "minimax-h3",
						Capability: "video",
						CapabilityConfig: map[string]any{
							"video": map[string]any{
								"duration":   map[string]any{"selection": "enum", "values": []int{4, 6, 8, 10}, "default": 6},
								"references": map[string]any{"maxImages": 9, "maxVideos": 3, "maxAudios": 3},
							},
						},
					},
				},
			},
		},
	}
}

func TestGenerationPromptPrecheckSeedance20AndMiniRules(t *testing.T) {
	bad := evaluateGenerationPromptWarnings(promptPrecheckInput{
		NodeID:   "v1",
		Kind:     "video",
		ModelKey: "beeftv::seedance-2.0-mini",
		Prompt:   "0-3s 镜头微推，沈清轻呼半口气看向老牌匾“永安当铺”。3-6s 窗外一道雷光闪过。1.5s：眨眼。无背景音乐。",
		Parameters: map[string]string{
			"seconds":       "6",
			"generateAudio": "true",
		},
	}, nil, nil, nil)
	for _, want := range []string{
		"seedance_decimal_timestamp",
		"seedance20_timestamp_unstable",
		"seedance20_literal_breath_risk",
		"seedance20_plaque_direction_missing",
		"seedance20_mini_literal_lightning",
	} {
		if !hasWarningCode(bad, want) {
			t.Fatalf("expected warning %q, got %+v", want, bad)
		}
	}

	// Compliant Seedance 2.0 Fast prompt with action-duration phrases ("停顿0.5s" / "停顿1-2秒" / "停留2-3秒") must NOT false-trigger.
	clean := evaluateGenerationPromptWarnings(promptPrecheckInput{
		NodeID:   "v2",
		Kind:     "video",
		ModelKey: "beeftv::seedance-2.0-fast",
		Prompt:   "镜头1（平稳微推）：沈清肩线微沉、停顿0.5s后抬眼，老牌匾从左到右横排书写“永安当铺”，窗面掠过一丝淡冷反光。镜头2：她停顿1-2秒后冷静说：“陆先生，这枚玉印三年前就被封存了。”停留2-3秒后转身。声音：窗外细雨与冷静女声对白，无背景音乐（无BGM）。",
		Parameters: map[string]string{
			"seconds":       "8",
			"generateAudio": "true",
		},
	}, nil, nil, nil)
	if len(clean) != 0 {
		t.Fatalf("expected zero warnings for compliant seedance-2.0-fast prompt with action duration phrases, got %+v", clean)
	}
}

func TestGenerationPromptPrecheckWan3AndDialoguePaceRules(t *testing.T) {
	badWan := evaluateGenerationPromptWarnings(promptPrecheckInput{
		NodeID:   "w1",
		Kind:     "video",
		ModelKey: "beeftv::wan3.0-video",
		Prompt:   "0-2s 中近景推进。4-6s 陆承摘下食指古铜印戒轻叩木桌，低声说：“沈小姐，你真的以为三年前那场雨夜拍卖行里发生过的所有交易记录全都被烧毁了吗，其实每一页封条背后都盖着我自己的章，今天晚上你绝对走不出这扇门。”",
		Parameters: map[string]string{
			"seconds":       "6",
			"generateAudio": "true",
		},
	}, nil, nil, nil)
	for _, want := range []string{
		"wan3_non_contiguous_timeline",
		"wan3_missing_no_bgm",
		"wan3_jewelry_clone_risk",
		"dialogue_pace_too_fast",
	} {
		if !hasWarningCode(badWan, want) {
			t.Fatalf("expected wan3 warning %q, got %+v", want, badWan)
		}
	}

	// Compliant Wan 3.0 prompt with action duration ("停顿1-2秒"), colon sign ("封条字样：“民国廿七年·赝品封存”"), and parallel audio timeline.
	cleanWan := evaluateGenerationPromptWarnings(promptPrecheckInput{
		NodeID:   "w2",
		Kind:     "video",
		ModelKey: "beeftv::wan3.0-video",
		Prompt:   "0-3s 沈清稳扶暗红木匣轻推，停顿1-2秒后盒盖封条字样：“民国廿七年·赝品封存”清晰端正。3-6s 她抬眼冷静说：“陆先生，这枚玉印，三年前就被封存了。”声音设计：0-3s 窗外细雨与木匣轻擦声；3-6s 清晰冷静女声普通话对白。无背景音乐（无BGM）。",
		Parameters: map[string]string{
			"seconds":       "6",
			"generateAudio": "true",
		},
	}, nil, nil, nil)
	if len(cleanWan) != 0 {
		t.Fatalf("expected zero warnings for compliant wan3 prompt, got %+v", cleanWan)
	}
	if chars := countQuotedDialogueCJK("特写可见盒盖封条字样：“民国廿七年·赝品封存”"); chars != 0 {
		t.Fatalf("visual sign with colon must not count as spoken dialogue, got %d chars", chars)
	}
}

func TestGenerationPromptPrecheckCatalogDrivenLimitsAndEmptyPromptChecks(t *testing.T) {
	cat := testPrecheckCatalog()

	// Seedream 5.0 Lite declares maxImages=14 in catalog: 12 refs must pass, 15 refs must warn.
	owned12 := map[string]map[string]any{}
	refs12 := make([]string, 0, 12)
	for i := 0; i < 12; i++ {
		id := "img-" + string(rune('a'+i))
		owned12[id] = map[string]any{"id": id, "type": "image"}
		refs12 = append(refs12, id)
	}
	if w := evaluateGenerationPromptWarnings(promptPrecheckInput{
		NodeID:           "i-ok",
		Kind:             "image",
		ModelKey:         "beeftv::doubao-seedream-5-0-260128",
		Prompt:           "",
		ReferenceNodeIDs: refs12,
	}, owned12, nil, cat); hasWarningCode(w, "image_ref_limit_exceeded") {
		t.Fatalf("seedream 5.0 lite with 12 refs (catalog max 14) must not warn, got %+v", w)
	}
	ext3 := []ExternalAssetTargetRef{{Kind: "image"}, {Kind: "image"}, {Kind: "image"}}
	if w := evaluateGenerationPromptWarnings(promptPrecheckInput{
		NodeID:           "i-over",
		Kind:             "image",
		ModelKey:         "beeftv::doubao-seedream-5-0-260128",
		Prompt:           "",
		ReferenceNodeIDs: refs12,
		ExternalAssets:   ext3,
	}, owned12, nil, cat); !hasWarningCode(w, "image_ref_limit_exceeded") {
		t.Fatalf("seedream 5.0 lite with 15 total refs (12 nodes + 3 external) must warn, got %+v", w)
	}

	// Non-prompt checks run even when prompt is empty:
	// 1) Seedream 5.0 transparentBackground with external image asset does NOT false-warn.
	if w := evaluateGenerationPromptWarnings(promptPrecheckInput{
		NodeID:         "i-alpha-ext",
		Kind:           "image",
		ModelKey:       "beeftv::doubao-seedream-5-0-260128",
		Prompt:         "",
		Parameters:     map[string]string{"transparentBackground": "true"},
		ExternalAssets: []ExternalAssetTargetRef{{Kind: "image"}},
	}, nil, nil, cat); hasWarningCode(w, "seedream50_transparent_requires_alpha") {
		t.Fatalf("external image ref should satisfy seedream50 alpha requirement, got %+v", w)
	}
	// 2) Seedream 5.0 transparentBackground with zero refs warns even with empty prompt.
	if w := evaluateGenerationPromptWarnings(promptPrecheckInput{
		NodeID:     "i-alpha-none",
		Kind:       "image",
		ModelKey:   "beeftv::doubao-seedream-5-0-260128",
		Prompt:     "",
		Parameters: map[string]string{"transparentBackground": "true"},
	}, nil, nil, cat); !hasWarningCode(w, "seedream50_transparent_requires_alpha") {
		t.Fatalf("expected seedream50_transparent_requires_alpha on empty prompt, got %+v", w)
	}
	// 3) Video duration limit from catalog runs even with empty prompt.
	if w := evaluateGenerationPromptWarnings(promptPrecheckInput{
		NodeID:     "v-over-dur",
		Kind:       "video",
		ModelKey:   "beeftv::seedance-2.0-fast",
		Prompt:     "",
		Parameters: map[string]string{"seconds": "20"},
	}, nil, nil, cat); !hasWarningCode(w, "video_duration_exceeded") {
		t.Fatalf("expected catalog-driven video_duration_exceeded on empty prompt, got %+v", w)
	}
	// 4) Video enum duration from catalog catches unsupported value (e.g. 12s when enum is 4/6/8/10).
	if w := evaluateGenerationPromptWarnings(promptPrecheckInput{
		NodeID:     "v-enum-dur",
		Kind:       "video",
		ModelKey:   "beeftv::minimax-h3",
		Prompt:     "",
		Parameters: map[string]string{"seconds": "12"},
	}, nil, nil, cat); !hasWarningCode(w, "video_duration_out_of_range") {
		t.Fatalf("expected catalog-driven video_duration_out_of_range for enum duration, got %+v", w)
	}
	// 5) Seed Audio 1.5 audioVoice & mixed refs check runs even with empty prompt (counting character card as image).
	ownedMix := map[string]map[string]any{
		"char-1": {"id": "char-1", "type": "image", "metadata": map[string]any{"workflowKind": "character", "characterAssetId": "ent-1"}},
		"aud-1":  {"id": "aud-1", "type": "audio"},
	}
	wAud := evaluateGenerationPromptWarnings(promptPrecheckInput{
		NodeID:           "a1",
		Kind:             "audio",
		ModelKey:         "beeftv::seed-audio-1.5",
		Prompt:           "",
		Parameters:       map[string]string{"audioVoice": "female-1"},
		ReferenceNodeIDs: []string{"char-1", "aud-1"},
	}, ownedMix, nil, cat)
	if !hasWarningCode(wAud, "seed_audio_forbidden_voice_field") || !hasWarningCode(wAud, "seed_audio_mixed_image_audio_refs") {
		t.Fatalf("expected seed-audio-1.5 non-prompt checks to fire, got %+v", wAud)
	}
}

func TestGenerationPromptPrecheckCreativeBibleModelLockAndChainedDerivedFrame(t *testing.T) {
	firstHand := true
	bible := &creativebible.Bible{
		Title: "雨夜拍卖行",
		ProductionPolicy: &creativebible.ProductionPolicy{
			PrimaryVideoModel:    "beeftv::seedance-2.0-fast",
			DraftVideoModel:      "beeftv::seedance-2.0-mini",
			FirstHandAnchorsOnly: &firstHand,
		},
	}

	// Primary and draft models match bible without drift warning.
	if w := evaluateGenerationPromptWarnings(promptPrecheckInput{
		NodeID: "v-draft", Kind: "video", ModelKey: "beeftv::seedance-2.0-mini", Prompt: "镜头1：推近，无背景音乐。",
		Parameters: map[string]string{"seconds": "6", "generateAudio": "true"},
	}, nil, bible, nil); hasWarningCode(w, "bible_video_model_drift") {
		t.Fatalf("draft model should not trigger drift warning: %+v", w)
	}

	// Switching to a third-party/different primary model triggers drift warning.
	drift := evaluateGenerationPromptWarnings(promptPrecheckInput{
		NodeID: "v-drift", Kind: "video", ModelKey: "beeftv::kling-video-v3", Prompt: "中近景推进，无背景音乐。",
		Parameters: map[string]string{"seconds": "6", "generateAudio": "true"},
	}, nil, bible, nil)
	if !hasWarningCode(drift, "bible_video_model_drift") {
		t.Fatalf("expected bible_video_model_drift warning, got %+v", drift)
	}

	// Image node referencing a video-extracted frame (derivedKind="video_frame" / derivedFromNodeId) violates firstHandAnchorsOnly.
	owned := map[string]map[string]any{
		"vid-prev": {"id": "vid-prev", "type": "video"},
		"frame-1": {
			"id":   "frame-1",
			"type": "image",
			"metadata": map[string]any{
				"resultOrigin":      "derived",
				"derivedKind":       "video_frame",
				"derivedFromNodeId": "vid-prev",
			},
		},
		"img-next": {"id": "img-next", "type": "image"},
	}
	chained := evaluateGenerationPromptWarnings(promptPrecheckInput{
		NodeID:           "img-next",
		Kind:             "image",
		ModelKey:         "beeftv::dola-seedream-5-0-flash-260915",
		Prompt:           "延续画面",
		ReferenceNodeIDs: []string{"frame-1"},
	}, owned, bible, nil)
	if !hasWarningCode(chained, "bible_chained_video_ref") {
		t.Fatalf("expected bible_chained_video_ref warning on video-extracted frame, got %+v", chained)
	}
}

type precheckUpdateProbe struct {
	*proposeProbe
}

func (p *precheckUpdateProbe) UpdateUserCanvasNodeFields(_ string, _ string, nodeID string, patch map[string]any, expected int64) (canvas.UserDataSummary, error) {
	var doc map[string]any
	if err := json.Unmarshal(p.doc, &doc); err != nil {
		return canvas.UserDataSummary{}, err
	}
	if node := findDocNode(doc, nodeID); node != nil {
		meta, _ := node["metadata"].(map[string]any)
		if meta == nil {
			meta = map[string]any{}
			node["metadata"] = meta
		}
		if content, ok := patch["content"].(string); ok {
			meta["prompt"] = content
		}
		if prompt, ok := patch["prompt"].(string); ok {
			meta["prompt"] = prompt
		}
	}
	doc["revision"] = expected + 1
	encoded, err := json.Marshal(doc)
	if err != nil {
		return canvas.UserDataSummary{}, err
	}
	p.doc = encoded
	return canvas.UserDataSummary{Revision: expected + 1}, nil
}

func TestOpGenerationProposeAndNodeUpdateEmitAdvisoryPromptWarnings(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "propose_warn.db")), &gorm.Config{
		Logger: logger.Default.LogMode(logger.Silent),
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := database.MigrateLocalSchema(db); err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.CanvasProject{ID: "c1", UserID: "owner", Title: "雨夜拍卖行", PayloadJSON: "{}"}).Error; err != nil {
		t.Fatal(err)
	}
	primary := "beeftv::seedance-2.0-fast"
	rev0 := int64(0)
	if _, err := creativebible.SaveForCanvas(db, "owner", "c1", creativebible.UpdateInput{
		ExpectedRevision: &rev0,
		ProductionPolicy: &creativebible.ProductionPolicyUpdate{PrimaryVideoModel: &primary},
	}); err != nil {
		t.Fatal(err)
	}

	videoNode := map[string]any{
		"id":    "v1",
		"type":  "video",
		"title": "镜1",
		"metadata": map[string]any{
			"prompt":        "0-3s 沈清推盒。3-6s 轻呼半口气开口。",
			"model":         "beeftv::seedance-2.0-fast",
			"seconds":       "6",
			"generateAudio": "true",
		},
	}
	driftNode := map[string]any{
		"id":    "v2",
		"type":  "video",
		"title": "镜2",
		"metadata": map[string]any{
			"prompt":        "0-6s 陆承冷笑反打，无背景音乐。",
			"model":         "beeftv::wan3.0-video",
			"seconds":       "6",
			"generateAudio": "true",
		},
	}
	probe := &precheckUpdateProbe{proposeProbe: &proposeProbe{doc: proposeCanvas(t, []map[string]any{videoNode, driftNode})}}
	probe.resolve = func(kind, selected string) (AssistantGenerationModel, error) {
		return AssistantGenerationModel{Display: selected, ModelKey: selected, Revision: 1}, nil
	}
	ctx := &Context{UserID: "owner", Domain: probe, Tx: db}

	// 1) canvas.generation.propose emits advisory warnings.
	res, err := opCanvasGenerationPropose(ctx, json.RawMessage(`{"canvasId":"c1","nodeIds":["v1","v2"],"kind":"video"}`))
	if err != nil {
		t.Fatalf("propose should succeed with advisory warnings, got err=%v", err)
	}
	payload := res.(map[string]any)
	topWarnings, ok := payload["promptWarnings"].([]PromptPrecheckWarning)
	if !ok || !hasWarningCode(topWarnings, "seedance20_timestamp_unstable") || !hasWarningCode(topWarnings, "seedance20_literal_breath_risk") || !hasWarningCode(topWarnings, "bible_video_model_drift") {
		t.Fatalf("expected top-level promptWarnings (including bible drift) in proposal, got %#v", payload["promptWarnings"])
	}
	targets := payload["targets"].([]map[string]any)
	if _, hasTargetWarnings := targets[0]["promptWarnings"]; !hasTargetWarnings {
		t.Fatalf("expected per-target promptWarnings on v1, got %#v", targets[0])
	}
	if _, hasTargetWarnings := targets[1]["promptWarnings"]; !hasTargetWarnings {
		t.Fatalf("expected per-target promptWarnings on v2, got %#v", targets[1])
	}

	// 2) canvas.node.update writing media content emits promptWarnings directly so built-in agent can fix before propose.
	updRes, err := opCanvasNodeUpdate(ctx, json.RawMessage(`{"canvasId":"c1","nodeId":"v1","expectedRevision":1,"patch":{"content":"0-3s 镜头微推。3-6s 沈清轻呼半口气。"}}`))
	if err != nil {
		t.Fatalf("canvas.node.update failed: %v", err)
	}
	updMap := updRes.(map[string]any)
	updWarnings, ok := updMap["promptWarnings"].([]PromptPrecheckWarning)
	if !ok || !hasWarningCode(updWarnings, "seedance20_timestamp_unstable") {
		t.Fatalf("expected promptWarnings from canvas.node.update, got %#v", updMap["promptWarnings"])
	}
}
