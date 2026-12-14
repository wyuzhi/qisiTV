package protocol

import (
	"slices"
	"strings"
	"testing"
)

func TestManifestProviderOperationsValidationAndNormalization(t *testing.T) {
	t.Run("valid audio and video operations normalize and deduplicate", func(t *testing.T) {
		raw := []byte(`{
			"apiVersion": "beeftv.plugin/v2",
			"id": "custom-audio-tools",
			"name": "Custom Audio Tools",
			"version": "1.0.0",
			"contributes": {
				"providers": [{
					"id": "custom-stem-provider",
					"label": "Custom Stem Provider",
					"capabilities": ["audio", "video"],
					"scopes": ["user.custom-channel", "canvas"],
					"operations": ["  Stem_Separation ", "video_dubbing", "stem_separation", "video_translation", "depth_capture"],
					"create": { "method": "POST", "path": "/v1/tools/run" },
					"response": { "resultKind": "audio", "resultPaths": ["$.data.url"] }
				}]
			}
		}`)
		adapters, err := LoadInstalledProviders(raw)
		if err != nil {
			t.Fatalf("LoadInstalledProviders failed: %v", err)
		}
		if len(adapters) != 1 {
			t.Fatalf("expected 1 adapter, got %d", len(adapters))
		}
		got := adapters[0].Metadata().Operations
		want := []string{"stem_separation", "video_dubbing", "video_translation", "depth_capture"}
		if !slices.Equal(got, want) {
			t.Fatalf("normalized operations = %v, want %v", got, want)
		}
	})

	t.Run("unknown operation is rejected", func(t *testing.T) {
		raw := []byte(`{
			"apiVersion": "beeftv.plugin/v2",
			"id": "custom-audio-tools",
			"name": "Custom Audio Tools",
			"version": "1.0.0",
			"contributes": {
				"providers": [{
					"id": "bad-op-provider",
					"label": "Bad Op",
					"capabilities": ["audio"],
					"scopes": ["user.custom-channel"],
					"operations": ["nonexistent_op"],
					"create": { "method": "POST", "path": "/v1/run" },
					"response": { "resultKind": "audio", "resultPaths": ["$.url"] }
				}]
			}
		}`)
		_, err := LoadInstalledProviders(raw)
		if err == nil || !strings.Contains(err.Error(), "unsupported protocol operation") {
			t.Fatalf("expected unsupported protocol operation error, got %v", err)
		}
	})

	t.Run("capability mismatch is rejected", func(t *testing.T) {
		raw := []byte(`{
			"apiVersion": "beeftv.plugin/v2",
			"id": "custom-audio-tools",
			"name": "Custom Audio Tools",
			"version": "1.0.0",
			"contributes": {
				"providers": [{
					"id": "mismatch-op-provider",
					"label": "Mismatch Op",
					"capabilities": ["audio"],
					"scopes": ["user.custom-channel"],
					"operations": ["video_translation"],
					"create": { "method": "POST", "path": "/v1/run" },
					"response": { "resultKind": "audio", "resultPaths": ["$.url"] }
				}]
			}
		}`)
		_, err := LoadInstalledProviders(raw)
		if err == nil || !strings.Contains(err.Error(), "incompatible with capabilities") {
			t.Fatalf("expected incompatible capability error, got %v", err)
		}
	})

	t.Run("module provider validates and preserves operations", func(t *testing.T) {
		raw := []byte(`{
			"apiVersion": "beeftv.plugin/v2",
			"id": "custom-module-tools",
			"name": "Custom Module Tools",
			"version": "1.0.0",
			"contributes": {
				"providers": [{
					"id": "custom-module-stem",
					"label": "Module Stem",
					"capabilities": ["audio"],
					"scopes": ["user.custom-channel"],
					"operations": ["stem_separation"],
					"module": "provider.mjs"
				}]
			}
		}`)
		adapters, err := LoadInstalledProviders(raw)
		if err != nil {
			t.Fatalf("module provider with operations failed: %v", err)
		}
		if got := adapters[0].Metadata().Operations; !slices.Equal(got, []string{"stem_separation"}) {
			t.Fatalf("module operations = %v, want [stem_separation]", got)
		}
	})
}
