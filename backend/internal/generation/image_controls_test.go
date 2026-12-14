package generation

import (
	"testing"

	"qisitv/backend/internal/modelcatalog"
)

func TestApplyDeclaredImageControlsSkipsAspectRatioWhenSizePresetsOwnRatio(t *testing.T) {
	profile := &ImageCapabilityConfig{
		Size: modelcatalog.ImageSizeConfig{
			Parameter: "size",
			Presets: []modelcatalog.ImageSizePreset{
				{Tier: "4k", Ratio: "16:9", Size: "5440x3060", Width: 5440, Height: 3060},
			},
		},
		Controls: map[string]modelcatalog.ImageControlSpec{
			"aspect_ratio":   {Type: "string", Enum: []any{"auto", "1:1", "16:9"}},
			"thinking_level": {Type: "string", Enum: []any{"minimal", "medium", "high"}},
		},
	}
	options := map[string]any{"size": "5440x3060"}
	applyDeclaredImageControls(profile, Config{
		ImageControls: map[string]any{
			"aspect_ratio":   "1:1",
			"thinking_level": "high",
		},
	}, options)

	if _, exists := options["aspect_ratio"]; exists {
		t.Fatalf("expected aspect_ratio to be suppressed when size presets own ratio, got %#v", options)
	}
	if got := options["thinking_level"]; got != "high" {
		t.Fatalf("expected thinking_level=high, got %#v", got)
	}
}

func TestApplyDeclaredImageControlsKeepsAspectRatioWhenNoSizePresets(t *testing.T) {
	profile := &ImageCapabilityConfig{
		Size: modelcatalog.ImageSizeConfig{
			Parameter: "none",
		},
		Controls: map[string]modelcatalog.ImageControlSpec{
			"aspect_ratio": {Type: "string", Enum: []any{"1:1", "16:9"}},
		},
	}
	options := map[string]any{}
	applyDeclaredImageControls(profile, Config{
		ImageControls: map[string]any{
			"aspect_ratio": "16:9",
		},
	}, options)

	if got := options["aspect_ratio"]; got != "16:9" {
		t.Fatalf("expected aspect_ratio=16:9 when size does not own ratio, got %#v", got)
	}
}
