package task

import (
	"encoding/json"
	"testing"

	"infinite-canvas/backend/internal/model"
)

func TestCanonicalOutputsSeedAudio15(t *testing.T) {
	t.Run("multi-stem audios extracts every stem", func(t *testing.T) {
		raw, _ := json.Marshal(map[string]any{
			"audio": map[string]any{"url": "https://cdn.example/vocals.mp3", "mimeType": "audio/mpeg", "stem_type": "vocals"},
			"audios": []map[string]any{
				{"url": "https://cdn.example/vocals.mp3", "mimeType": "audio/mpeg", "stem_type": "vocals"},
				{"url": "https://cdn.example/sfx.mp3", "mimeType": "audio/mpeg", "stem_type": "sfx"},
				{"url": "https://cdn.example/bgm.mp3", "mimeType": "audio/mpeg", "stem_type": "bgm"},
			},
		})
		outputs := CanonicalOutputs(string(raw), "canvas_audio")
		if len(outputs) != 3 {
			t.Fatalf("len(outputs) = %d, want 3: %+v", len(outputs), outputs)
		}
		for i, wantURL := range []string{"https://cdn.example/vocals.mp3", "https://cdn.example/sfx.mp3", "https://cdn.example/bgm.mp3"} {
			if outputs[i].MediaType != "audio" || outputs[i].ProviderArtifactRef != wantURL || outputs[i].OutputIndex != i {
				t.Fatalf("outputs[%d] = %+v, want audio %s", i, outputs[i], wantURL)
			}
		}
	})

	t.Run("video translation extracts video at index 0 and companion audio at index 1", func(t *testing.T) {
		raw, _ := json.Marshal(map[string]any{
			"video": map[string]any{"url": "https://cdn.example/translated.mp4", "mimeType": "video/mp4"},
			"audio": map[string]any{"url": "https://cdn.example/dub.wav", "mimeType": "audio/wav"},
			"metadata": map[string]any{
				"subtitles": map[string]any{"target_lang": "en", "format": "srt"},
			},
		})
		outputs := CanonicalOutputs(string(raw), "canvas_video")
		if len(outputs) != 2 {
			t.Fatalf("len(outputs) = %d, want 2: %+v", len(outputs), outputs)
		}
		if outputs[0].MediaType != "video" || outputs[0].ProviderArtifactRef != "https://cdn.example/translated.mp4" || outputs[0].OutputIndex != 0 {
			t.Fatalf("outputs[0] = %+v", outputs[0])
		}
		if outputs[1].MediaType != "audio" || outputs[1].ProviderArtifactRef != "https://cdn.example/dub.wav" || outputs[1].OutputIndex != 1 {
			t.Fatalf("outputs[1] = %+v", outputs[1])
		}
	})
}

func TestAllowsEmptyPromptSeedAudio15(t *testing.T) {
	if !allowsEmptyPrompt("canvas_video", map[string]any{"metadata": map[string]any{"videoOperation": "video_translation"}}) {
		t.Fatal("expected video_translation to allow empty prompt")
	}
	if !allowsEmptyPrompt("canvas_video", map[string]any{"metadata": map[string]any{"videoOperation": "depth_capture"}}) {
		t.Fatal("expected depth_capture to allow empty prompt")
	}
	if !allowsEmptyPrompt("canvas_audio", map[string]any{"metadata": map[string]any{"audioOperation": "stem_separation"}}) {
		t.Fatal("expected stem_separation to allow empty prompt")
	}
	if allowsEmptyPrompt("canvas_audio", map[string]any{"metadata": map[string]any{"audioOperation": "video_dubbing"}}) {
		t.Fatal("expected video_dubbing to require prompt")
	}
	if allowsEmptyPrompt("canvas_audio", map[string]any{"metadata": map[string]any{}}) {
		t.Fatal("expected ordinary audio synthesis to require prompt")
	}
	if allowsEmptyPrompt("canvas_video", map[string]any{"metadata": map[string]any{}}) {
		t.Fatal("expected ordinary video generation to require prompt")
	}
}

func TestOutputBindingDoesNotOverwritePrimaryNodeWithSecondaryMediaToolOutputs(t *testing.T) {
	trans := model.Task{
		ID:        "task-trans",
		Type:      "canvas_video",
		Operation: "video_translation",
		InputJSON: `{"metadata":{"nodeId":"video-node-1","videoOperation":"video_translation"}}`,
	}
	if got := OutputBinding(trans, 0).NodeID; got != "video-node-1" {
		t.Fatalf("video_translation output 0 NodeID = %q, want video-node-1", got)
	}
	if got := OutputBinding(trans, 1).NodeID; got != "" {
		t.Fatalf("video_translation companion audio output 1 NodeID = %q, want empty", got)
	}

	stem := model.Task{
		ID:        "task-stem",
		Type:      "canvas_audio",
		Operation: "stem_separation",
		InputJSON: `{"metadata":{"nodeId":"stem-node-0","audioOperation":"stem_separation"}}`,
	}
	if got := OutputBinding(stem, 0).NodeID; got != "stem-node-0" {
		t.Fatalf("stem_separation output 0 NodeID = %q, want stem-node-0", got)
	}
	if got := OutputBinding(stem, 1).NodeID; got != "" {
		t.Fatalf("stem_separation extra stem output 1 NodeID = %q, want empty", got)
	}
}
