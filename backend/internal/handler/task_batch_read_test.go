package handler

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"qisitv/backend/internal/model"
)

func TestTasksBatchReadByIDs(t *testing.T) {
	h := newRetiredAgentHarness(t)
	owner, err := h.svc.WorkspaceOwner("local")
	if err != nil {
		t.Fatal(err)
	}
	conclusion := "unrecoverable"
	opID1 := "proposal:gp-batch:n1"
	tasks := []model.Task{
		{
			ID:                "batch-t1",
			UserID:            owner.ID,
			ProjectID:         "canvas-a",
			ClientOperationID: &opID1,
			Type:              "canvas_image",
			Status:            model.TaskStatusRunning,
			InputJSON:         `{"mode":"image","config":{"apiKey":"secret-t1"},"metadata":{"nodeId":"n1"}}`,
		},
		{
			ID:              "batch-t2",
			UserID:          owner.ID,
			ProjectID:       "canvas-a",
			Type:            "canvas_image",
			Status:          model.TaskStatusFailed,
			Stage:           "submission_unknown",
			RecoveryOutcome: &conclusion,
			InputJSON:       `{"mode":"image","config":{"apiKey":"secret-t2"},"metadata":{"nodeId":"n2"}}`,
		},
		{
			ID:        "batch-t3",
			UserID:    owner.ID,
			ProjectID: "canvas-b",
			Type:      "canvas_video",
			Status:    model.TaskStatusSucceeded,
			InputJSON: `{"mode":"video","metadata":{"nodeId":"n3"}}`,
		},
		{
			ID:        "batch-other",
			UserID:    "someone-else",
			ProjectID: "canvas-a",
			Type:      "canvas_image",
			Status:    model.TaskStatusRunning,
		},
	}
	for i := range tasks {
		if err := h.db.Create(&tasks[i]).Error; err != nil {
			t.Fatalf("create task %s: %v", tasks[i].ID, err)
		}
	}

	t.Run("dedupes ids enforces ownership and hydrates public outcome without leaking secrets", func(t *testing.T) {
		resp := h.do(t, http.MethodGet, "/api/tasks?ids=batch-t1,batch-t2,batch-t2,missing,batch-other", nil)
		if resp.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s", resp.Code, resp.Body.String())
		}
		if strings.Contains(resp.Body.String(), "secret-t1") || strings.Contains(resp.Body.String(), "secret-t2") {
			t.Fatalf("batch task read leaked private credentials: %s", resp.Body.String())
		}
		var env struct {
			Data []model.Task `json:"data"`
		}
		if err := json.Unmarshal(resp.Body.Bytes(), &env); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if len(env.Data) != 2 {
			t.Fatalf("len=%d want 2: %+v", len(env.Data), env.Data)
		}
		byID := make(map[string]model.Task, len(env.Data))
		for _, item := range env.Data {
			byID[item.ID] = item
		}
		t1, ok := byID["batch-t1"]
		if !ok {
			t.Fatalf("missing batch-t1 in %+v", env.Data)
		}
		if t1.ClientOperationID == nil || *t1.ClientOperationID != opID1 {
			t.Fatalf("batch-t1 clientOperationId = %v, want %q", t1.ClientOperationID, opID1)
		}
		t2, ok := byID["batch-t2"]
		if !ok || t2.Outcome == nil || t2.Outcome.Phase != "failed" || t2.Outcome.Reason != "result_unrecoverable" {
			t.Fatalf("unexpected batch-t2 outcome projection: %+v", t2)
		}
	})

	t.Run("supports repeated ids query parameters", func(t *testing.T) {
		resp := h.do(t, http.MethodGet, "/api/tasks?ids=batch-t1&ids=batch-t2", nil)
		if resp.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s", resp.Code, resp.Body.String())
		}
		var env struct {
			Data []model.Task `json:"data"`
		}
		if err := json.Unmarshal(resp.Body.Bytes(), &env); err != nil {
			t.Fatal(err)
		}
		if len(env.Data) != 2 {
			t.Fatalf("len=%d want 2: %+v", len(env.Data), env.Data)
		}
	})

	t.Run("combines ids with projectId filter", func(t *testing.T) {
		resp := h.do(t, http.MethodGet, "/api/tasks?ids=batch-t1,batch-t3&projectId=canvas-a", nil)
		if resp.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s", resp.Code, resp.Body.String())
		}
		var env struct {
			Data []model.Task `json:"data"`
		}
		if err := json.Unmarshal(resp.Body.Bytes(), &env); err != nil {
			t.Fatal(err)
		}
		if len(env.Data) != 1 || env.Data[0].ID != "batch-t1" {
			t.Fatalf("got=%+v want only batch-t1", env.Data)
		}
	})

	t.Run("explicit empty ids parameter returns empty list instead of full task list", func(t *testing.T) {
		resp := h.do(t, http.MethodGet, "/api/tasks?ids=", nil)
		if resp.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s", resp.Code, resp.Body.String())
		}
		var env struct {
			Data []model.Task `json:"data"`
		}
		if err := json.Unmarshal(resp.Body.Bytes(), &env); err != nil {
			t.Fatal(err)
		}
		if len(env.Data) != 0 {
			t.Fatalf("expected empty list for ?ids=, got %d items", len(env.Data))
		}
	})

	t.Run("rejects more than 100 unique task ids with HTTP 400", func(t *testing.T) {
		ids := make([]string, 0, 101)
		for i := 0; i < 101; i++ {
			ids = append(ids, fmt.Sprintf("id-%03d", i))
		}
		resp := h.do(t, http.MethodGet, "/api/tasks?ids="+strings.Join(ids, ","), nil)
		if resp.Code != http.StatusBadRequest {
			t.Fatalf("status=%d want 400 body=%s", resp.Code, resp.Body.String())
		}
	})
}
