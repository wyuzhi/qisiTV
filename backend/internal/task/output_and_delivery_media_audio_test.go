package task

import (
	"testing"

	"infinite-canvas/backend/internal/model"
)

func TestSummaryForOutputRecognizesAudioAndMultiAudios(t *testing.T) {
	single := SummaryForOutput(model.Task{
		ID:         "task-aud-1",
		Type:       "audio",
		Status:     model.TaskStatusSucceeded,
		ResultJSON: `{"mode":"audio","audio":{"url":"https://example.com/out.mp3","storageKey":"resource:res-aud-1","mimeType":"audio/mpeg","durationMs":4200}}`,
	})
	if single.PreviewKind != "audio" || single.PreviewURL == "" {
		t.Fatalf("single audio summary mismatch: %+v", single)
	}

	multi := SummaryForOutput(model.Task{
		ID:         "task-aud-2",
		Type:       "audio",
		Status:     model.TaskStatusSucceeded,
		ResultJSON: `{"mode":"audio","audios":[{"url":"https://example.com/stem0.wav","storageKey":"resource:res-stem-0","mimeType":"audio/wav"},{"url":"https://example.com/stem1.wav","storageKey":"resource:res-stem-1","mimeType":"audio/wav"}]}`,
	})
	if multi.PreviewKind != "audio" || multi.PreviewURL == "" {
		t.Fatalf("multi audio summary mismatch: %+v", multi)
	}
}
