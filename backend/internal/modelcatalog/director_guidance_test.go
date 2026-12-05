package modelcatalog

import (
	"testing"

	"infinite-canvas/backend/internal/pricing"
)

func TestBuildDirectorGuidanceDerivesCostTierSampleResolutionAndSkills(t *testing.T) {
	lowImgPrice := 0.03
	seedream := PublicChannelModel{
		ModelKey:    "seedream-5.5",
		DisplayName: "Seedream 5.5",
		Capability:  "image",
		Pricing:     &pricing.Table{Mode: "per_request", PerRequest: &lowImgPrice},
		CapabilityConfig: map[string]any{
			"image": map[string]any{
				"references": map[string]any{"maxImages": 4},
			},
		},
	}
	gImg := BuildDirectorGuidance(seedream)
	if gImg == nil {
		t.Fatal("expected image director guidance")
	}
	if gImg.CostTier != "low" {
		t.Fatalf("expected low image tier, got %q", gImg.CostTier)
	}
	if gImg.RecommendedSkillID != "ai-drama-reference-art" {
		t.Fatalf("expected ai-drama-reference-art skill, got %q", gImg.RecommendedSkillID)
	}

	h3 := PublicChannelModel{
		ModelKey:    "minimax-h3",
		DisplayName: "MiniMax H3",
		Capability:  "video",
		Pricing: &pricing.Table{
			Mode: "per_second",
			PerSecond: map[string]float64{
				"480p": 0.25,
				"768p": 0.61,
			},
		},
		CapabilityConfig: map[string]any{
			"video": map[string]any{
				"resolutions":   []string{"480p", "768p", "1080p"},
				"operations":    []string{"t2v", "i2v", "fl2v"},
				"generateAudio": map[string]any{"supported": true},
			},
		},
	}
	gVid := BuildDirectorGuidance(h3)
	if gVid == nil {
		t.Fatal("expected video director guidance")
	}
	if gVid.CostTier != "medium" {
		t.Fatalf("expected medium tier for 0.61/s 768p, got %q", gVid.CostTier)
	}
	if gVid.SampleResolution != "480p" {
		t.Fatalf("expected 480p sampleResolution, got %q", gVid.SampleResolution)
	}
	if gVid.RecommendedSkillID != "beeftv-h3-prompt" {
		t.Fatalf("expected beeftv-h3-prompt, got %q", gVid.RecommendedSkillID)
	}

	seedance := PublicChannelModel{
		ModelKey:    "seedance-2.0-pro",
		DisplayName: "Seedance 2.0 Pro",
		Capability:  "video",
		Pricing: &pricing.Table{
			Mode: "video_official",
			VideoSeconds: []pricing.VideoSecondRate{
				{Resolution: "480p", Output: 0.45},
				{Resolution: "720p", Output: 1.10},
			},
		},
		CapabilityConfig: map[string]any{
			"video": map[string]any{
				"resolutions": []string{"480p", "720p", "1080p"},
				"operations":  []string{"image_to_video", "reference_to_video"},
				"references":  map[string]any{"maxImages": 2},
			},
		},
	}
	gSeedance := BuildDirectorGuidance(seedance)
	if gSeedance == nil || gSeedance.CostTier != "high" || gSeedance.SampleResolution != "480p" || gSeedance.RecommendedSkillID != "seedance-clip-writer" {
		t.Fatalf("unexpected seedance guidance: %#v", gSeedance)
	}
	if len(gSeedance.BestFor) < 3 {
		t.Fatalf("expected bestFor tags including ref/fl2v capabilities, got %#v", gSeedance.BestFor)
	}

	nonH3 := BuildDirectorGuidance(PublicChannelModel{
		ModelKey:    "flash3-video",
		DisplayName: "Flash3 Video",
		Capability:  "video",
	})
	if nonH3 != nil && nonH3.RecommendedSkillID == "beeftv-h3-prompt" {
		t.Fatalf("flash3 should not false-match beeftv-h3-prompt: %#v", nonH3)
	}

	if BuildDirectorGuidance(PublicChannelModel{ModelKey: "gpt-5", Capability: "text"}) != nil {
		t.Fatal("text capability should not emit media director guidance")
	}

	gWan := BuildDirectorGuidance(PublicChannelModel{ModelKey: "wan3.0-video-prime", DisplayName: "Wan 3.0 Prime", Capability: "video"})
	if gWan == nil || gWan.RecommendedSkillID != "beeftv-wan3-prompt" {
		t.Fatalf("expected beeftv-wan3-prompt for wan3, got %#v", gWan)
	}
	gKling := BuildDirectorGuidance(PublicChannelModel{ModelKey: "kling-video-v3", DisplayName: "Kling Video v3", Capability: "video"})
	if gKling == nil || gKling.RecommendedSkillID != "beeftv-kling3-prompt" {
		t.Fatalf("expected beeftv-kling3-prompt for kling v3, got %#v", gKling)
	}
	gSeedAudio := BuildDirectorGuidance(PublicChannelModel{ModelKey: "seed-audio-1.5-video-dubbing", DisplayName: "Seed Audio 1.5 Video Dubbing", Capability: "audio"})
	if gSeedAudio == nil || gSeedAudio.RecommendedSkillID != "beeftv-seed-audio-prompt" {
		t.Fatalf("expected beeftv-seed-audio-prompt for seed-audio-1.5, got %#v", gSeedAudio)
	}

	legacyQuoteModel := PublicChannelModel{
		ModelKey:    "kling-2.1",
		DisplayName: "Kling 2.1",
		Capability:  "video",
		VideoPricing: map[string]any{
			"currency": "CNY",
			"mode":     "seconds",
			"rates": map[string]any{
				"720p": map[string]any{"output": 0.55},
				"480p": map[string]any{"output": 0.20},
			},
		},
	}
	gLegacy := BuildDirectorGuidance(legacyQuoteModel)
	if gLegacy == nil || gLegacy.CostTier != "medium" {
		t.Fatalf("expected VideoPricing fallback to derive medium costTier via pricing.FromVideoQuote, got %#v", gLegacy)
	}

	// 验证多档 PerSecond map 的优先级解析完全确定（720p 优先于 default/768p）。
	multiTier := PublicChannelModel{
		ModelKey:   "veo-3",
		Capability: "video",
		Pricing: &pricing.Table{
			Mode: "per_second",
			PerSecond: map[string]float64{
				"default": 1.20,
				"768p":    0.95,
				"720p":    0.30,
			},
		},
	}
	for i := 0; i < 40; i++ {
		got := BuildDirectorGuidance(multiTier)
		if got == nil || got.CostTier != "low" {
			t.Fatalf("iteration %d: expected deterministic 720p=low tier, got %#v", i, got)
		}
	}

	musicByOp := BuildDirectorGuidance(PublicChannelModel{
		ModelKey:   "custom-audio-engine",
		Capability: "audio",
		CapabilityConfig: map[string]any{
			"audio": map[string]any{"operations": []string{"generate"}},
		},
	})
	if musicByOp == nil || len(musicByOp.BestFor) == 0 || musicByOp.BestFor[0] != "情绪背景音乐BGM" {
		t.Fatalf("expected audio generate operation to classify as BGM, got %#v", musicByOp)
	}
}
