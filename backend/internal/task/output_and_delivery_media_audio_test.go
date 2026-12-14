package task

import (
	"encoding/json"
	"testing"

	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/modelcatalog"
)

func TestPublicTaskInputJSONPreservesExplicitFalseTaskTypeConstraints(t *testing.T) {
	capCfg := modelcatalog.DefaultModelCapabilityConfigForModel("newapi", "seedance-2.0-fast")
	if capCfg == nil || capCfg.Video == nil || capCfg.Video.TaskTypeConstraints {
		t.Fatalf("expected seedance-2.0-fast default capability with TaskTypeConstraints=false, got %+v", capCfg)
	}
	raw, err := json.Marshal(map[string]any{
		"mode": "video",
		"config": map[string]any{
			"model":            "seedance-2.0-fast",
			"size":             "16:9",
			"capabilityConfig": capCfg,
		},
	})
	if err != nil {
		t.Fatalf("marshal input: %v", err)
	}
	publicRaw := PublicTaskInputJSON(string(raw))
	var parsed struct {
		VideoParameters map[string]any `json:"videoParameters"`
	}
	if err := json.Unmarshal([]byte(publicRaw), &parsed); err != nil {
		t.Fatalf("unmarshal public input: %v (%s)", err, publicRaw)
	}
	value, exists := parsed.VideoParameters["taskTypeConstraints"]
	if !exists {
		t.Fatalf("expected videoParameters.taskTypeConstraints to be preserved when false, got %s", publicRaw)
	}
	if constrained, ok := value.(bool); !ok || constrained {
		t.Fatalf("expected videoParameters.taskTypeConstraints === false, got %#v (%s)", value, publicRaw)
	}
}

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
