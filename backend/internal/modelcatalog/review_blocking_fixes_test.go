package modelcatalog

import (
	"encoding/json"
	"testing"

	"infinite-canvas/backend/internal/protocol"
)

func TestImageControlsAndOutputFormatValidation(t *testing.T) {
	base := DefaultImageCapabilityConfig("openai-image", "gpt-image-2.6")
	base.OutputFormat = ParameterSupport{Supported: true, Values: []string{"png", "svg"}, Default: "gif"}
	if err := ValidateImageCapabilityConfig(base); err == nil {
		t.Fatalf("expected mismatched outputFormat default to fail validation")
	}

	base.OutputFormat = ParameterSupport{Supported: true, Values: []string{"png", "svg"}, Default: "png"}
	half := 0.5
	base.Controls = map[string]ImageControlSpec{
		"frame_count": {Type: "integer", Step: &half},
	}
	if err := ValidateImageCapabilityConfig(base); err == nil {
		t.Fatalf("expected fractional step on integer control to fail validation")
	}

	rawBadCatalog := json.RawMessage(`{
		"references": {"promptMaxChars": 1000, "maxImages": 1, "maxImageBytes": 1024, "maskSupported": false},
		"size": {"parameter": "size", "values": ["1024x1024"], "default": "1024x1024", "allowCustom": false},
		"quality": {"supported": false, "values": [], "default": "auto"},
		"transparentBackground": {"supported": false, "default": false},
		"responseFormat": {"supported": true},
		"outputFormat": {"supported": true, "values": ["png"], "default": "png"},
		"controls": {"bad": {"type": "unsupported_kind"}},
		"maxOutputs": 1
	}`)
	if _, ok := NormalizeCatalogImageCapability(rawBadCatalog); ok {
		t.Fatalf("expected NormalizeCatalogImageCapability to reject unsupported control type")
	}
}

func TestWorkflowCapabilityProfilePresenceAwareMerge(t *testing.T) {
	lookup := func(providerID string, cap protocol.Capability, modelID string) (protocol.ManifestWorkflow, bool) {
		switch cap {
		case protocol.CapabilityImage:
			return protocol.ManifestWorkflow{
				ID:         "t2i-only",
				ProviderID: providerID,
				Capability: cap,
				CapabilityProfile: map[string]any{
					"references": map[string]any{"maxImages": 0, "maskSupported": false},
					"quality":    map[string]any{"supported": false, "values": []string{}, "default": "auto"},
					"outputFormat": map[string]any{
						"supported": true,
						"values":    []string{"png", "webp"},
						"default":   "webp",
					},
				},
			}, true
		case protocol.CapabilityVideo:
			return protocol.ManifestWorkflow{
				ID:         "video-custom",
				ProviderID: providerID,
				Capability: cap,
				Parameters: []protocol.Parameter{
					{Name: "resolution", Type: "string", Values: []string{"720p", "1080p"}},
				},
				CapabilityProfile: map[string]any{
					"ratios":       []string{"16:9", "9:16", "21:9"},
					"defaultRatio": "21:9",
					"webSearch":    map[string]any{"supported": true, "default": false},
				},
			}, true
		case protocol.CapabilityAudio:
			return protocol.ManifestWorkflow{
				ID:         "audio-custom",
				ProviderID: providerID,
				Capability: cap,
				CapabilityProfile: map[string]any{
					"operations":    []string{"synthesize"},
					"voices":        []string{"studio_host"},
					"defaultVoice":  "studio_host",
					"formats":       []string{"mp3", "flac"},
					"defaultFormat": "flac",
					"supportsPitch": true,
				},
			}, true
		}
		return protocol.ManifestWorkflow{}, false
	}

	imgCfg, err := NormalizeModelCapabilityDraft(ModelCapabilityDraft{
		Model:      "custom-t2i",
		Protocol:   "openai-image",
		Capability: "image",
	}, lookup)
	if err != nil {
		t.Fatalf("image draft failed: %v", err)
	}
	if imgCfg.Image.References.MaxImages != 0 || imgCfg.Image.References.MaskSupported {
		t.Fatalf("expected explicit zero maxImages=0 and maskSupported=false to be honored, got %+v", imgCfg.Image.References)
	}
	if imgCfg.Image.Quality.Supported {
		t.Fatalf("expected explicit quality.supported=false to be honored")
	}
	if imgCfg.Image.OutputFormat.Default != "webp" {
		t.Fatalf("expected outputFormat.default=webp, got %+v", imgCfg.Image.OutputFormat)
	}

	vidCfg, err := NormalizeModelCapabilityDraft(ModelCapabilityDraft{
		Model:      "custom-video",
		Protocol:   "volcengine-ark-video",
		Capability: "video",
	}, lookup)
	if err != nil {
		t.Fatalf("video draft failed: %v", err)
	}
	if len(vidCfg.Video.Ratios) != 3 || vidCfg.Video.DefaultRatio != "21:9" {
		t.Fatalf("expected workflow capabilityProfile ratios to survive resolution param inference, got %+v", vidCfg.Video.Ratios)
	}
	if !vidCfg.Video.WebSearch.Supported {
		t.Fatalf("expected workflow capabilityProfile webSearch.supported=true")
	}

	audCfg, err := NormalizeModelCapabilityDraft(ModelCapabilityDraft{
		Model:      "custom-tts",
		Protocol:   "openai-audio",
		Capability: "audio",
	}, lookup)
	if err != nil {
		t.Fatalf("audio draft failed: %v", err)
	}
	if audCfg.Audio == nil || audCfg.Audio.DefaultFormat != "flac" || !audCfg.Audio.SupportsPitch || len(audCfg.Audio.Voices) != 1 || audCfg.Audio.Voices[0] != "studio_host" {
		t.Fatalf("expected audio workflow capabilityProfile to apply cleanly, got %+v", audCfg.Audio)
	}
}
