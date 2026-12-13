package operations

import (
	"encoding/json"
	"testing"

	"infinite-canvas/backend/internal/modelcatalog"
)

func TestWeightedSpeechCharacters(t *testing.T) {
	if got := weightedSpeechCharacters("你好AB"); got != 6 {
		t.Fatalf("weightedSpeechCharacters(你好AB) = %d, want 6", got)
	}
	if got := weightedSpeechCharacters("hello world"); got != 11 {
		t.Fatalf("weightedSpeechCharacters(hello world) = %d, want 11", got)
	}
}

func TestSanitizeAudioParametersForModel(t *testing.T) {
	catalog := modelcatalog.NewCatalogResponse(modelcatalog.CatalogSourceSystem, nil, []modelcatalog.PublicChannelCatalog{
		{
			ID: "beeftv",
			Models: []modelcatalog.PublicChannelModel{
				{
					ID:         "minimax-speech-2.8-hd",
					ModelKey:   "minimax-speech-2.8-hd",
					Capability: "audio",
					MediaCapabilities: json.RawMessage(`{
						"audio":{
							"operations":["synthesize"],
							"options":["voice","speed","pitch","volume","emotion"],
							"outputFormats":["mp3","wav"],
							"controls":{
								"voice":{"type":"string","enum":["male-qn-qingse","female-shaonv"],"default":"male-qn-qingse","required":true},
								"emotion":{"type":"string","enum":["happy","calm"]}
							}
						}
					}`),
				},
				{
					ID:         "qwen3-tts-beeftv",
					ModelKey:   "qwen3-tts-beeftv",
					Capability: "audio",
					MediaCapabilities: json.RawMessage(`{
						"audio":{
							"operations":["synthesize"],
							"options":["voice","speed","instructions","ref_text","language"],
							"referenceKinds":["audio"],
							"output_formats":["mp3"],
							"controls":{
								"voice":{"type":"string","enum":["auto","vivian","serena"],"default":"vivian"},
								"language":{"type":"string","enum":["Chinese","English"]}
							}
						}
					}`),
				},
			},
		},
	})
	probe := &estimateProbe{catalog: &catalog}

	minimaxParams := map[string]string{
		"audioVoice":        "vivian",
		"audioEmotion":      "happy",
		"audioInstructions": "slow and warm",
		"audioRefText":      "ref",
		"audioLanguage":     "Chinese",
		"audioFormat":       "ogg_opus",
		"audioSpeed":        "1.2",
	}
	sanitizeAudioParametersForModel(probe, "beeftv::minimax-speech-2.8-hd", minimaxParams)
	if minimaxParams["audioVoice"] != "male-qn-qingse" {
		t.Fatalf("stale Qwen voice must fall back to required MiniMax default voice: %#v", minimaxParams)
	}
	if _, exists := minimaxParams["audioInstructions"]; exists {
		t.Fatalf("unsupported instructions must be stripped for MiniMax: %#v", minimaxParams)
	}
	if _, exists := minimaxParams["audioRefText"]; exists {
		t.Fatalf("unsupported ref_text must be stripped for MiniMax: %#v", minimaxParams)
	}
	if _, exists := minimaxParams["audioLanguage"]; exists {
		t.Fatalf("unsupported language must be stripped for MiniMax: %#v", minimaxParams)
	}
	if _, exists := minimaxParams["audioFormat"]; exists {
		t.Fatalf("unsupported format ogg_opus must be stripped for camelCase outputFormats: %#v", minimaxParams)
	}
	if minimaxParams["audioEmotion"] != "happy" || minimaxParams["audioSpeed"] != "1.2" {
		t.Fatalf("valid MiniMax params must remain intact: %#v", minimaxParams)
	}

	// Custom / cloned voice IDs (including ones sharing common prefixes like female-/zh_/en_) must be preserved 1:1 with Web.
	for _, customID := range []string{"my_custom_cloned_voice_01", "female-custom-01", "zh_custom_01", "en_custom_01"} {
		customVoiceParams := map[string]string{
			"audioVoice":  customID,
			"audioFormat": "wav",
		}
		sanitizeAudioParametersForModel(probe, "beeftv::minimax-speech-2.8-hd", customVoiceParams)
		if customVoiceParams["audioVoice"] != customID || customVoiceParams["audioFormat"] != "wav" {
			t.Fatalf("custom cloned voice %q and valid camelCase format must be preserved: %#v", customID, customVoiceParams)
		}
	}
	// Seed Audio bigtts/ICL presets must still be rejected on MiniMax.
	seedVoiceParams := map[string]string{"audioVoice": "zh_female_cancan_uranus_bigtts"}
	sanitizeAudioParametersForModel(probe, "beeftv::minimax-speech-2.8-hd", seedVoiceParams)
	if seedVoiceParams["audioVoice"] != "male-qn-qingse" {
		t.Fatalf("stale Seed Audio _bigtts preset must fall back to MiniMax default: %#v", seedVoiceParams)
	}

	// Empty required voice must default to controls.voice.default so Agent submissions succeed 1:1 with Web.
	emptyVoiceParams := map[string]string{}
	sanitizeAudioParametersForModel(probe, "beeftv::minimax-speech-2.8-hd", emptyVoiceParams)
	if emptyVoiceParams["audioVoice"] != "male-qn-qingse" {
		t.Fatalf("empty required voice must populate default voice: %#v", emptyVoiceParams)
	}

	qwenParams := map[string]string{
		"audioVoice":        "vivian",
		"audioEmotion":      "happy",
		"audioPitch":        "2",
		"audioVolume":       "1.5",
		"audioRefText":      "参考音频原话",
		"audioLanguage":     "Chinese",
		"audioInstructions": "自然语速",
	}
	sanitizeAudioParametersForModel(probe, "beeftv::qwen3-tts-beeftv", qwenParams)
	if qwenParams["audioVoice"] != "vivian" || qwenParams["audioRefText"] != "参考音频原话" || qwenParams["audioLanguage"] != "Chinese" {
		t.Fatalf("valid Qwen3 params must remain intact: %#v", qwenParams)
	}
	if _, exists := qwenParams["audioEmotion"]; exists {
		t.Fatalf("unsupported emotion must be stripped for Qwen3: %#v", qwenParams)
	}
	if _, exists := qwenParams["audioPitch"]; exists {
		t.Fatalf("unsupported pitch must be stripped for Qwen3: %#v", qwenParams)
	}
}
