package modelcatalog

import (
	"encoding/json"
	"testing"
)

func TestNormalizeCatalogVideoScenePresets(t *testing.T) {
	raw := json.RawMessage(`{
		"references":{"promptMaxChars":0,"minImages":0,"maxImages":9,"maxImageBytes":31457280,"maxVideos":3,"maxVideoBytes":52428800,"maxAudios":3,"maxAudioBytes":15728640},
		"duration":{"selection":"range","min":5,"max":15,"step":1,"default":5},
		"ratios":["16:9"],"defaultRatio":"16:9",
		"resolutions":["768p"],"defaultResolution":"768p",
		"generateAudio":{"supported":false,"default":true},
		"watermark":{"supported":false,"default":false},
		"operations":["text_to_video"],"defaultOperation":"text_to_video",
		"scenePresets":[
			{"id":"auto","label":"智能匹配","shortLabel":"智能增强","description":"根据提示词自动匹配合适场景"},
			{"id":"weapon","label":"兵器武侠","description":"刀剑兵刃与武侠打斗"},
			{"id":"weapon","label":"重复项"}
		]
	}`)

	video, ok := NormalizeVersionedVideoCapability(raw, "v1")
	if !ok {
		t.Fatal("expected valid versioned video capability with scenePresets")
	}
	encoded, err := json.Marshal(video)
	if err != nil {
		t.Fatalf("marshal normalized video: %v", err)
	}
	var parsed VideoCapabilityConfig
	if err := json.Unmarshal(encoded, &parsed); err != nil {
		t.Fatalf("unmarshal VideoCapabilityConfig: %v", err)
	}
	if len(parsed.ScenePresets) != 2 {
		t.Fatalf("expected 2 deduplicated scene presets, got %d (%+v)", len(parsed.ScenePresets), parsed.ScenePresets)
	}
	if !parsed.SupportsScenePreset("auto") || !parsed.SupportsScenePreset("weapon") || parsed.SupportsScenePreset("combat") {
		t.Fatalf("unexpected SupportsScenePreset results: %+v", parsed.ScenePresets)
	}

	// Invalid preset id ("none" or bad chars) must fail validation cleanly
	bad := json.RawMessage(`{
		"references":{"promptMaxChars":0,"minImages":0,"maxImages":1,"maxImageBytes":1024,"maxVideos":0,"maxVideoBytes":0,"maxAudios":0,"maxAudioBytes":0},
		"duration":{"selection":"range","min":5,"max":10,"step":1,"default":5},
		"ratios":["16:9"],"defaultRatio":"16:9",
		"resolutions":["768p"],"defaultResolution":"768p",
		"generateAudio":{"supported":false,"default":true},
		"watermark":{"supported":false,"default":false},
		"operations":["text_to_video"],"defaultOperation":"text_to_video",
		"scenePresets":[{"id":"none","label":"原味"}]
	}`)
	if _, ok := NormalizeVersionedVideoCapability(bad, "v1"); ok {
		t.Fatal("expected reserved id 'none' in scenePresets to fail validation")
	}

	// Explicit null scenePresets must be ignored cleanly without invalidating the video capability.
	withNull := json.RawMessage(`{
		"references":{"promptMaxChars":0,"minImages":0,"maxImages":1,"maxImageBytes":1024,"maxVideos":0,"maxVideoBytes":0,"maxAudios":0,"maxAudioBytes":0},
		"duration":{"selection":"range","min":5,"max":10,"step":1,"default":5},
		"ratios":["16:9"],"defaultRatio":"16:9",
		"resolutions":["768p"],"defaultResolution":"768p",
		"generateAudio":{"supported":false,"default":true},
		"watermark":{"supported":false,"default":false},
		"operations":["text_to_video"],"defaultOperation":"text_to_video",
		"scenePresets":null
	}`)
	if normalizedNull, ok := NormalizeVersionedVideoCapability(withNull, "v1"); !ok {
		t.Fatal("expected explicit null scenePresets to be treated as omitted")
	} else if _, present := normalizedNull["scenePresets"]; present {
		t.Fatalf("expected omitted scenePresets key for null input, got %#v", normalizedNull["scenePresets"])
	}
}
