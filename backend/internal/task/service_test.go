package task

import (
	"strings"
	"testing"

	"infinite-canvas/backend/internal/model"
)

func TestNewServiceAdmitsWithoutFacade(t *testing.T) {
	store := newMemStore()
	svc := domainService(store, nil)
	task, err := svc.CreateTask("user", imageReq("a cat", "proposal:gp-1:facade"))
	if err != nil {
		t.Fatal(err)
	}
	if task.ID == "" || task.Status != model.TaskStatusQueued {
		t.Fatalf("admitted = %+v", task)
	}
	listed, err := svc.TasksWithOptions("user", ListOptions{Limit: 10})
	if err != nil || len(listed) != 1 || listed[0].ID != task.ID {
		t.Fatalf("list = %#v err=%v", listed, err)
	}
}

func TestRetryOfRejectsNonStringAndPreservesStringContract(t *testing.T) {
	store := newMemStore()
	svc := domainService(store, nil)
	parent, err := svc.CreateTask("user", imageReq("a cat", "proposal:gp-1:parent"))
	if err != nil {
		t.Fatal(err)
	}

	for _, raw := range []any{1, 1.5, true, []any{"id"}, map[string]any{"id": parent.ID}} {
		_, err := svc.CreateTask("user", CreateRequest{
			Type: "canvas_image", Prompt: "retry", ProjectID: "canvas-1",
			Input: map[string]any{"metadata": map[string]any{"retryOf": raw, "clientOperationId": "proposal:gp-1:bad-retry"}},
		})
		if err == nil || !strings.Contains(err.Error(), "retryOf 必须是字符串") {
			t.Fatalf("non-string retryOf %T (%v) error = %v", raw, raw, err)
		}
	}
	if listed, _ := store.List("user", 10, "", false); len(listed) != 1 {
		t.Fatalf("non-string retryOf persisted extra tasks: %+v", listed)
	}

	created, err := svc.CreateTask("user", CreateRequest{
		Type: "canvas_image", Prompt: "retry", ProjectID: "canvas-1",
		Input: map[string]any{"metadata": map[string]any{"retryOf": parent.ID, "clientOperationId": "proposal:gp-1:string-retry"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if created.ID == parent.ID {
		t.Fatal("string retryOf reused the parent instead of creating a new task")
	}

	for _, raw := range []any{nil, ""} {
		task, err := svc.CreateTask("user", CreateRequest{
			Type: "canvas_image", Prompt: "plain", ProjectID: "canvas-1",
			Input: map[string]any{"metadata": map[string]any{"retryOf": raw}},
		})
		if err != nil {
			t.Fatalf("absent retryOf %v error = %v", raw, err)
		}
		if task.ID == "" {
			t.Fatal("absent retryOf did not admit")
		}
	}

	_, err = svc.CreateTask("user", CreateRequest{
		Type: "canvas_video", Prompt: "retry", ProjectID: "canvas-1",
		Input: map[string]any{"metadata": map[string]any{"retryOf": parent.ID}},
	})
	if err == nil || !strings.Contains(err.Error(), "任务类型不一致") {
		t.Fatalf("cross-type retryOf error = %v", err)
	}
}

func TestDraftToFinalAllowsEmptyPromptWhileStandardVideoRequiresPrompt(t *testing.T) {
	store := newMemStore()
	svc := domainService(store, nil)

	if _, err := svc.CreateTask("user", CreateRequest{
		Type: "canvas_video", Prompt: "", ProjectID: "canvas-1",
		Input: map[string]any{"metadata": map[string]any{"clientOperationId": "proposal:gp-1:empty-prompt"}},
	}); err == nil || !strings.Contains(err.Error(), PromptRequiredMessage) {
		t.Fatalf("expected empty prompt error for normal video task, got %v", err)
	}

	if _, err := svc.CreateTask("user", CreateRequest{
		Type: "canvas_image", Prompt: "", ProjectID: "canvas-1",
		Input: map[string]any{"metadata": map[string]any{
			"clientOperationId": "proposal:gp-1:non-video-draft-id",
			"videoDraftTaskId":  "cgt-draft-123",
		}},
	}); err == nil || !strings.Contains(err.Error(), PromptRequiredMessage) {
		t.Fatalf("expected empty prompt error for non-video task even with videoDraftTaskId, got %v", err)
	}

	task, err := svc.CreateTask("user", CreateRequest{
		Type: "canvas_video", Prompt: "", ProjectID: "canvas-1",
		Input: map[string]any{"metadata": map[string]any{
			"clientOperationId":  "proposal:gp-1:draft-to-final",
			"videoEditOperation": "draft_to_final",
			"videoDraftTaskId":   "cgt-draft-123",
		}},
	})
	if err != nil {
		t.Fatalf("expected draft_to_final task with empty prompt to be admitted, got %v", err)
	}
	if task.ID == "" || task.Status != model.TaskStatusQueued {
		t.Fatalf("unexpected draft_to_final task state: %+v", task)
	}
}

func TestReferenceOnlyNoneSizeImageAllowsEmptyPromptAtAdmission(t *testing.T) {
	store := newMemStore()
	var validatedInputs []map[string]any
	svc := domainService(store, func(deps *Dependencies) {
		deps.Catalog = recordingValidateCatalog{
			validate: func(input map[string]any) error {
				validatedInputs = append(validatedInputs, input)
				if mode, _ := input["mode"].(string); mode != "image" {
					t.Fatalf("expected mode=image in deferred validation, got %q", mode)
				}
				if p, _ := input["prompt"].(string); p != "" {
					t.Fatalf("expected smuggled prompt cleared before ValidateCapability, got %q", p)
				}
				return nil
			},
		}
	})

	// Reference-bearing image task without maskEditMode defers to Catalog.ValidateCapability
	// and strips any smuggled input["prompt"].
	admitted, err := svc.CreateTask("user", CreateRequest{
		Type: "canvas_image", Prompt: "", ProjectID: "canvas-1",
		Input: map[string]any{
			"prompt":          "smuggled-prompt",
			"referenceImages": []any{map[string]any{"storageKey": "resource:img-1"}},
			"config":          map[string]any{"model": "reference-matting"},
			"metadata":        map[string]any{"clientOperationId": "matting-ok"},
		},
	})
	if err != nil {
		t.Fatalf("expected reference-bearing image task to defer to ValidateCapability, got %v", err)
	}
	if admitted.ID == "" || admitted.Status != model.TaskStatusQueued || len(validatedInputs) != 1 {
		t.Fatalf("unexpected admitted task=%+v validated=%d", admitted, len(validatedInputs))
	}

	// Missing referenceImages fails fast before Catalog.ValidateCapability.
	if _, err := svc.CreateTask("user", CreateRequest{
		Type: "canvas_image", Prompt: "", ProjectID: "canvas-1",
		Input: map[string]any{
			"mode":     "image",
			"config":   map[string]any{"model": "reference-matting"},
			"metadata": map[string]any{"clientOperationId": "matting-no-ref"},
		},
	}); err == nil || !strings.Contains(err.Error(), PromptRequiredMessage) {
		t.Fatalf("expected missing-ref image task to require prompt, got %v", err)
	}

	// Empty prompt maskEditMode fails fast even with referenceImages.
	if _, err := svc.CreateTask("user", CreateRequest{
		Type: "canvas_image", Prompt: "", ProjectID: "canvas-1",
		Input: map[string]any{
			"mode":            "image",
			"referenceImages": []any{map[string]any{"storageKey": "resource:img-1"}},
			"config":          map[string]any{"model": "reference-matting"},
			"metadata":        map[string]any{"clientOperationId": "matting-mask", "maskEditMode": "local-composite"},
		},
	}); err == nil || !strings.Contains(err.Error(), PromptRequiredMessage) {
		t.Fatalf("expected maskEditMode image task to require prompt, got %v", err)
	}
}

type recordingValidateCatalog struct {
	passCatalog
	validate func(map[string]any) error
}

func (c recordingValidateCatalog) ValidateCapability(input map[string]any) error {
	if c.validate != nil {
		return c.validate(input)
	}
	return nil
}
