package modelcatalog

import (
	"encoding/json"
	"testing"
)

func TestParseLocalChannelModels(t *testing.T) {
	body := []byte(`{"channels":[{"id":"ch1","baseUrl":"https://example.com/v1","enabled":true,"models":["img","skip"],"modelProfiles":[{"model":"img","displayName":"Image","capability":"image","protocol":"openai-image"}]}]}`)
	items := ParseLocalChannelModels(body)
	if len(items) != 2 || items[0].Model != "img" || items[0].DisplayName != "Image" {
		t.Fatalf("parsed = %#v", items)
	}
}

func TestDedicatedCanvasMediaToolsProjectedAndResolved(t *testing.T) {
	body := []byte(`{
		"channels": [{
			"id": "beeftv",
			"name": "BeefTV",
			"baseUrl": "https://beeftv.cn/v1",
			"enabled": true,
			"models": [
				"seed-audio-1.5",
				"seed-audio-1.5-video-dubbing",
				"seed-audio-1.5-stem-separation",
				"seed-audio-1.5-video-translation",
				"video-subtitle-erase",
				"flashvsr-plus"
			],
			"modelProfiles": [
				{"model": "seed-audio-1.5", "displayName": "Seed Audio 1.5", "capability": "audio", "protocol": "openai-audio", "mediaCapabilitiesVersion": "v1", "mediaCapabilities": {"audio": {"operations": ["synthesize"]}}},
				{"model": "seed-audio-1.5-video-dubbing", "displayName": "Seed Audio 1.5 视频配音", "capability": "", "mediaCapabilitiesVersion": "v1", "mediaCapabilities": {"audio": {"operations": ["video_dubbing"], "reference_kinds": ["video", "audio"]}}},
				{"model": "seed-audio-1.5-stem-separation", "displayName": "Seed Audio 1.5 分轨", "capability": "", "mediaCapabilitiesVersion": "v1", "mediaCapabilities": {"audio": {"operations": ["stem_separation"], "reference_kinds": ["audio"]}}},
				{"model": "seed-audio-1.5-video-translation", "displayName": "Seed Audio 1.5 视频翻译", "capability": "", "mediaCapabilitiesVersion": "v1", "mediaCapabilities": {"video": {"operations": ["video_translation"], "controls": {"dialogue_enhancement": {"enum": ["off", "low", "medium", "high"]}}}}},
				{"model": "video-subtitle-erase", "displayName": "智能擦除", "capability": "", "mediaCapabilitiesVersion": "v1", "mediaCapabilities": {"video": {"operations": ["subtitle_erase", "watermark_erase"]}}},
				{"model": "flashvsr-plus", "displayName": "超分", "capability": "", "mediaCapabilitiesVersion": "v1", "mediaCapabilities": {"video": {"operations": ["upscale"]}}}
			]
		}]
	}`)

	catalog, err := PublicCatalogFromLocalSnapshot(body)
	if err != nil {
		t.Fatalf("PublicCatalogFromLocalSnapshot: %v", err)
	}
	if len(catalog.Channels) != 1 {
		t.Fatalf("expected 1 channel, got %d", len(catalog.Channels))
	}
	byKey := map[string]PublicChannelModel{}
	for _, m := range catalog.Channels[0].Models {
		byKey[m.ModelKey] = m
	}
	if byKey["seed-audio-1.5-video-dubbing"].Capability != "audio" {
		t.Fatalf("expected video-dubbing capability=audio, got %+v", byKey["seed-audio-1.5-video-dubbing"])
	}
	if byKey["seed-audio-1.5-stem-separation"].Capability != "audio" {
		t.Fatalf("expected stem-separation capability=audio, got %+v", byKey["seed-audio-1.5-stem-separation"])
	}
	vt, ok := byKey["seed-audio-1.5-video-translation"]
	if !ok || vt.Capability != "video" || vt.CapabilityConfig == nil {
		t.Fatalf("expected video-translation capability=video with CapabilityConfig, got %+v", vt)
	}
	if _, leaked := byKey["video-subtitle-erase"]; leaked {
		t.Fatal("video-subtitle-erase must stay hidden from generic video catalog")
	}
	if _, leaked := byKey["flashvsr-plus"]; leaked {
		t.Fatal("flashvsr-plus must stay hidden from generic video catalog")
	}

	var snap AssistantConfigSnapshot
	if err := json.Unmarshal(body, &snap); err != nil {
		t.Fatalf("unmarshal snapshot: %v", err)
	}
	if got := ResolveAssistantGenerationModel(snap, "video", "beeftv::seed-audio-1.5-video-translation"); got.ModelKey != "beeftv::seed-audio-1.5-video-translation" || got.KindMismatch {
		t.Fatalf("expected video-translation to resolve on video node, got %+v", got)
	}
	if got := ResolveAssistantGenerationModel(snap, "audio", "beeftv::seed-audio-1.5-video-translation"); !got.KindMismatch {
		t.Fatalf("expected video-translation on audio node to report KindMismatch, got %+v", got)
	}
	if got := ResolveAssistantGenerationModel(snap, "audio", "beeftv::seed-audio-1.5-video-dubbing"); got.ModelKey != "beeftv::seed-audio-1.5-video-dubbing" || got.KindMismatch {
		t.Fatalf("expected video-dubbing to resolve on audio node, got %+v", got)
	}
	if got := ResolveAssistantGenerationModel(snap, "audio", "beeftv::seed-audio-1.5-stem-separation"); got.ModelKey != "beeftv::seed-audio-1.5-stem-separation" || got.KindMismatch {
		t.Fatalf("expected stem-separation to resolve on audio node, got %+v", got)
	}
}
