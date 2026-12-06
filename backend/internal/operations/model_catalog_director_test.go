package operations

import (
	"encoding/json"
	"strings"
	"testing"

	"infinite-canvas/backend/internal/modelcatalog"
	"infinite-canvas/backend/internal/pricing"
)

type stubDirectorCatalogDomain struct {
	Domain
	catalog *modelcatalog.CatalogResponse
}

func (s stubDirectorCatalogDomain) AgentModelCatalog() (*modelcatalog.CatalogResponse, error) {
	return s.catalog, nil
}

func TestModelCatalogAttachesDirectorGuidanceAndStripsRawPricing(t *testing.T) {
	rate := 0.04
	resp := modelcatalog.NewCatalogResponse(modelcatalog.CatalogSourceSystem, nil, []modelcatalog.PublicChannelCatalog{
		{
			ID:   "beeftv",
			Name: "BeefTV",
			Models: []modelcatalog.PublicChannelModel{
				{
					ID:          "m-img",
					ModelKey:    "seedream-5.5",
					DisplayName: "Seedream 5.5",
					Capability:  "image",
					Pricing:     &pricing.Table{Mode: "per_request", PerRequest: &rate},
					Available:   true,
				},
				{
					ID:          "m-vid",
					ModelKey:    "minimax-h3",
					DisplayName: "MiniMax H3",
					Capability:  "video",
					Pricing:     &pricing.Table{Mode: "per_second", PerSecond: map[string]float64{"480p": 0.25, "768p": 0.61}},
					CapabilityConfig: map[string]any{
						"video": map[string]any{
							"resolutions":   []string{"480p", "768p"},
							"operations":    []string{"i2v", "fl2v"},
							"generateAudio": map[string]any{"supported": true},
						},
					},
					Available: true,
				},
			},
		},
	})
	registry := &Registry{}
	registerModelCatalogOp(registry)
	res, err := registry.ops["model.catalog"].Handler(&Context{Domain: stubDirectorCatalogDomain{catalog: &resp}}, json.RawMessage(`{"capabilities":["image","video"]}`))
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(res)
	if err != nil {
		t.Fatal(err)
	}
	body := string(raw)
	if strings.Contains(body, `"pricing"`) {
		t.Fatalf("model.catalog should strip raw pricing rows, got: %s", body)
	}
	for _, want := range []string{`"directorGuidance"`, `"sampleResolution":"480p"`, `"recommendedSkillId":"beeftv-h3-prompt"`, `"recommendedSkillId":"ai-drama-reference-art"`, `"costTier":"medium"`} {
		if !strings.Contains(body, want) {
			t.Fatalf("expected %s in model.catalog output, got: %s", want, body)
		}
	}
}

func TestModelCatalogCompactListAvoidsTruncationAndSupportsModelDetailFilter(t *testing.T) {
	// Build a realistic multi-channel catalog (2 channels, 34 models) where
	// every image model carries a 30-entry size.presets matrix and audio models
	// carry 24 voices, plus verify deterministic budget enforcement on 80 models.
	presets := make([]any, 0, 30)
	for i := 0; i < 30; i++ {
		presets = append(presets, map[string]any{
			"tier": "2K", "ratio": "9:16", "size": "1440x2560", "width": 1440, "height": 2560,
		})
	}
	voices := make([]modelcatalog.AudioVoiceOption, 0, 24)
	for i := 0; i < 24; i++ {
		voices = append(voices, modelcatalog.AudioVoiceOption{
			ID: "voice-" + string(rune('a'+i)), Name: "音色 " + string(rune('A'+i)),
		})
	}
	models := make([]modelcatalog.PublicChannelModel, 0, 26)
	expectedKeys := make([]string, 0, 34)
	for i := 0; i < 14; i++ {
		key := "seedream-variant-" + string(rune('a'+i))
		expectedKeys = append(expectedKeys, key)
		models = append(models, modelcatalog.PublicChannelModel{
			ID: "img-" + string(rune('a'+i)), ModelKey: key,
			DisplayName: "Seedream Variant", Capability: "image", Available: true,
			CapabilityConfig: map[string]any{
				"image": map[string]any{
					"size":                  map[string]any{"parameter": "aspect_ratio", "default": "1:1", "allowCustom": false, "values": []string{"1:1", "9:16", "16:9"}, "presets": presets},
					"quality":               map[string]any{"supported": false, "values": []string{}, "default": "auto"},
					"transparentBackground": map[string]any{"supported": false, "default": false},
					"sequentialGeneration":  map[string]any{"supported": false, "default": false},
					"responseFormat":        map[string]any{"supported": false},
					"outputFormat":          map[string]any{"supported": false},
					"references":            map[string]any{"maxImages": 4, "maxImageBytes": 0, "promptMaxChars": 0, "maskSupported": false},
					"maxOutputs":            1,
				},
			},
		})
	}
	for _, key := range []string{"minimax-h3", "kling-video-v3", "wan3.0-video", "seedance-2.0-mini", "seedance-2.0-fast", "seedance-2.0"} {
		expectedKeys = append(expectedKeys, key)
		models = append(models, modelcatalog.PublicChannelModel{
			ID: key, ModelKey: key, DisplayName: key, Capability: "video", Available: true,
			CapabilityConfig: map[string]any{
				"video": map[string]any{
					"operations":    []string{"text_to_video", "image_to_video", "reference_to_video"},
					"ratios":        []string{"16:9", "9:16"},
					"resolutions":   []string{"480p", "720p"},
					"generateAudio": map[string]any{"supported": true, "default": true},
					"watermark":     map[string]any{"supported": false, "default": false},
					"draft":         map[string]any{"supported": false, "default": false},
					"webSearch":     map[string]any{"supported": false, "default": false},
					"references":    map[string]any{"maxImages": 9, "maxVideos": 3, "maxAudios": 3, "maxImageBytes": 0, "minImageWidth": 0},
					"scenePresets": []any{
						map[string]any{"id": "cinematic", "label": "电影质感", "description": strings.Repeat("很长的场景说明", 20)},
					},
				},
			},
		})
	}
	for _, key := range []string{"minimax-speech-2.8-hd", "seed-audio-1.5"} {
		expectedKeys = append(expectedKeys, key)
		models = append(models, modelcatalog.PublicChannelModel{
			ID: key, ModelKey: key, DisplayName: key, Capability: "audio", Available: true,
			AudioOptions: &modelcatalog.AudioGenerationOptions{
				DefaultVoice: "voice-a", Voices: voices,
			},
		})
	}
	secondChannelModels := make([]modelcatalog.PublicChannelModel, 0, 12)
	for i := 0; i < 12; i++ {
		key := "byok-video-" + string(rune('a'+i))
		expectedKeys = append(expectedKeys, key)
		secondChannelModels = append(secondChannelModels, modelcatalog.PublicChannelModel{
			ID: key, ModelKey: key, DisplayName: key, Capability: "video", Available: true,
			CapabilityConfig: map[string]any{
				"video": map[string]any{
					"operations":  []string{"text_to_video", "image_to_video"},
					"ratios":      []string{"16:9", "9:16"},
					"resolutions": []string{"720p"},
					"references":  map[string]any{"maxImages": 2, "maxVideos": 0, "maxAudios": 0},
				},
			},
		})
	}
	resp := modelcatalog.NewCatalogResponse(modelcatalog.CatalogSourceSystem, nil, []modelcatalog.PublicChannelCatalog{
		{ID: "beeftv", Name: "BeefTV", Models: models},
		{ID: "studio-byok", Name: "Studio BYOK", Models: secondChannelModels},
	})
	registry := &Registry{}
	registerModelCatalogOp(registry)

	// 1. Multi-channel listing stays under Pi's 50KiB tool output cap AND retains every single modelKey.
	listRes, err := registry.ops["model.catalog"].Handler(&Context{Domain: stubDirectorCatalogDomain{catalog: &resp}}, json.RawMessage(`{"capabilities":["image","video","audio"]}`))
	if err != nil {
		t.Fatal(err)
	}
	listRaw, err := json.Marshal(listRes)
	if err != nil {
		t.Fatal(err)
	}
	if len(listRaw) >= 50*1024 {
		t.Fatalf("compact multi-channel model.catalog exceeded 50KiB (%d bytes)", len(listRaw))
	}
	listBody := string(listRaw)
	if strings.Contains(listBody, `"presets"`) {
		t.Fatalf("compact list should strip verbose image size presets")
	}
	for _, key := range expectedKeys {
		if !strings.Contains(listBody, `"`+key+`"`) {
			t.Fatalf("compact catalog dropped modelKey %s", key)
		}
	}

	// 2. Single-model detail query restores full presets without mutating cached catalog.
	detailRes, err := registry.ops["model.catalog"].Handler(&Context{Domain: stubDirectorCatalogDomain{catalog: &resp}}, json.RawMessage(`{"model":"beeftv::seedream-variant-a"}`))
	if err != nil {
		t.Fatal(err)
	}
	detailRaw, err := json.Marshal(detailRes)
	if err != nil {
		t.Fatal(err)
	}
	detailBody := string(detailRaw)
	if !strings.Contains(detailBody, `"presets"`) || !strings.Contains(detailBody, `"seedream-variant-a"`) {
		t.Fatalf("single-model detail query should include full presets, got: %s", detailBody)
	}
	if strings.Contains(detailBody, `"seedance-2.0-mini"`) {
		t.Fatalf("single-model filter leaked other models: %s", detailBody)
	}

	// 3. Extreme 80-model catalog triggers progressive byte budget compaction and still keeps all 80 modelKeys under 50KiB.
	hugeModels := make([]modelcatalog.PublicChannelModel, 0, 80)
	for i := 0; i < 80; i++ {
		key := "huge-model-" + string(rune('a'+i/26)) + string(rune('a'+i%26))
		hugeModels = append(hugeModels, modelcatalog.PublicChannelModel{
			ID: key, ModelKey: key, DisplayName: key, Capability: "video", Available: true,
			CapabilityConfig: map[string]any{
				"video": map[string]any{
					"operations":   []string{"text_to_video", "image_to_video", "reference_to_video"},
					"ratios":       []string{"16:9", "9:16", "1:1"},
					"resolutions":  []string{"480p", "720p", "1080p"},
					"controls":     map[string]any{"seed": true, "promptExpansionModes": []string{"balanced", "quality", "disabled"}},
					"scenePresets": []any{map[string]any{"id": "p1", "label": "预设1", "description": strings.Repeat("说明", 40)}},
				},
			},
		})
	}
	hugeResp := modelcatalog.NewCatalogResponse(modelcatalog.CatalogSourceSystem, nil, []modelcatalog.PublicChannelCatalog{
		{ID: "beeftv", Name: "BeefTV", Models: hugeModels},
	})
	hugeRes, err := registry.ops["model.catalog"].Handler(&Context{Domain: stubDirectorCatalogDomain{catalog: &hugeResp}}, json.RawMessage(`{"capability":"video"}`))
	if err != nil {
		t.Fatal(err)
	}
	hugeRaw, err := json.Marshal(hugeRes)
	if err != nil {
		t.Fatal(err)
	}
	if len(hugeRaw) >= 50*1024 {
		t.Fatalf("80-model catalog exceeded 50KiB budget (%d bytes)", len(hugeRaw))
	}
	hugeBody := string(hugeRaw)
	for _, m := range hugeModels {
		if !strings.Contains(hugeBody, `"`+m.ModelKey+`"`) {
			t.Fatalf("80-model budgeted catalog dropped %s", m.ModelKey)
		}
	}
}
