package handler

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/operations"
)

func TestAssistantActiveSummaryFiltersOwnershipAndMergesApprovals(t *testing.T) {
	env := newAssistantTestEnv(t, func(e *assistantTestEnv) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			if r.URL.Path == "/active-summary" && r.Method == http.MethodGet {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"sessions": []map[string]any{
						{
							"canvasId":  e.canvasID,
							"sessionId": "durable:owned-1",
							"turnId":    "turn-owned",
							"busy":      true,
							"phase":     "running",
						},
						{
							"canvasId":  "canvas-stranger-not-owned",
							"sessionId": "durable:stranger-1",
							"turnId":    "turn-stranger",
							"busy":      true,
							"phase":     "running",
						},
						{
							"canvasId":  e.canvasID,
							"sessionId": "durable:phantom-idle",
							"busy":      false,
							"phase":     "approval",
						},
					},
				})
				return
			}
			_, _ = w.Write([]byte(`{"ok":true}`))
		})
	})

	owner, err := env.service.LocalWorkspaceOwner()
	if err != nil {
		t.Fatal(err)
	}
	for _, turn := range []model.AssistantTurn{
		{TurnID: "turn-owned", UserID: owner.ID, CanvasID: env.canvasID, State: "open"},
		{TurnID: "turn-deleted", UserID: owner.ID, CanvasID: "canvas-deleted-404", State: "open"},
		{TurnID: "turn-ws", UserID: owner.ID, CanvasID: "", State: "open"},
	} {
		if err := env.service.Database().Create(&turn).Error; err != nil {
			t.Fatal(err)
		}
	}
	// 1. Owned canvas pending approval
	if err := operations.UpsertToolApprovalInTx(env.service.Database(), owner.ID, operations.ToolApprovalRecord{
		ProposalID:    "ap-owned",
		CanvasID:      env.canvasID,
		SessionID:     "durable:owned-1",
		TurnID:        "turn-owned",
		DurableTaskID: 11,
		ToolName:      "canvas_generation_submit",
		Status:        operations.ToolApprovalStatusPending,
	}); err != nil {
		t.Fatal(err)
	}
	// 2. Approval on deleted / unowned canvas (must be filtered out)
	if err := operations.UpsertToolApprovalInTx(env.service.Database(), owner.ID, operations.ToolApprovalRecord{
		ProposalID:    "ap-deleted-canvas",
		CanvasID:      "canvas-deleted-404",
		SessionID:     "durable:deleted",
		TurnID:        "turn-deleted",
		DurableTaskID: 12,
		ToolName:      "canvas_generation_submit",
		Status:        operations.ToolApprovalStatusPending,
	}); err != nil {
		t.Fatal(err)
	}
	// 3. Workspace-level approval (empty CanvasID, owned by user -> must remain visible)
	if err := operations.UpsertToolApprovalInTx(env.service.Database(), owner.ID, operations.ToolApprovalRecord{
		ProposalID:    "ap-workspace-config",
		CanvasID:      "",
		SessionID:     "durable:ws-1",
		TurnID:        "turn-ws",
		DurableTaskID: 13,
		ToolName:      "workspace_settings_update",
		Status:        operations.ToolApprovalStatusPending,
	}); err != nil {
		t.Fatal(err)
	}

	req := httptest.NewRequest(http.MethodGet, "/api/assistant/active-summary", nil)
	req.RemoteAddr = "127.0.0.1:43210"
	req.Host = "127.0.0.1:8080"
	req.Header.Set("X-Beeftv-Ui-Session", env.uiToken)
	rec := httptest.NewRecorder()
	env.router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d %s", rec.Code, rec.Body.String())
	}

	var decoded struct {
		Data struct {
			HostReachable bool `json:"hostReachable"`
			Sessions      []struct {
				CanvasID             string `json:"canvasId"`
				Phase                string `json:"phase"`
				Busy                 bool   `json:"busy"`
				PendingApprovalCount int    `json:"pendingApprovalCount"`
			} `json:"sessions"`
			PendingApprovals []struct {
				ProposalID string `json:"proposalId"`
				CanvasID   string `json:"canvasId"`
			} `json:"pendingApprovals"`
		} `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &decoded); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if !decoded.Data.HostReachable {
		t.Fatalf("expected hostReachable=true, got false")
	}
	if len(decoded.Data.Sessions) != 1 {
		t.Fatalf("expected exactly 1 owned busy session, got %+v", decoded.Data.Sessions)
	}
	gotSession := decoded.Data.Sessions[0]
	if gotSession.CanvasID != env.canvasID || gotSession.Phase != "approval" || !gotSession.Busy || gotSession.PendingApprovalCount != 1 {
		t.Fatalf("unexpected merged session: %+v", gotSession)
	}
	if len(decoded.Data.PendingApprovals) != 2 {
		t.Fatalf("expected 2 approvals (owned canvas + workspace-level), got %+v", decoded.Data.PendingApprovals)
	}
	for _, ap := range decoded.Data.PendingApprovals {
		if ap.ProposalID == "ap-deleted-canvas" {
			t.Fatalf("deleted/unowned canvas approval leaked into response: %+v", decoded.Data.PendingApprovals)
		}
	}
}

func TestAssistantActiveSummaryReportsHostUnreachableOnUpstreamFailure(t *testing.T) {
	env := newAssistantTestEnv(t, func(_ *assistantTestEnv) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/active-summary" {
				w.WriteHeader(http.StatusInternalServerError)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true}`))
		})
	})

	req := httptest.NewRequest(http.MethodGet, "/api/assistant/active-summary", nil)
	req.RemoteAddr = "127.0.0.1:43210"
	req.Host = "127.0.0.1:8080"
	req.Header.Set("X-Beeftv-Ui-Session", env.uiToken)
	rec := httptest.NewRecorder()
	env.router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 degraded summary, got %d %s", rec.Code, rec.Body.String())
	}

	var decoded struct {
		Data struct {
			HostReachable bool `json:"hostReachable"`
		} `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded.Data.HostReachable {
		t.Fatalf("expected hostReachable=false when upstream host returns 500")
	}
}

func TestAssistantActiveSummaryIncludesOwnedActiveCanvasTasks(t *testing.T) {
	env := newAssistantTestEnv(t, func(_ *assistantTestEnv) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/active-summary" {
				w.WriteHeader(http.StatusInternalServerError)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true}`))
		})
	})
	owner, err := env.service.LocalWorkspaceOwner()
	if err != nil {
		t.Fatal(err)
	}
	secondCanvasID := "canvas-second-owned"
	if _, err := env.service.UpsertUserCanvasProject(owner.ID, []byte(`{"id":"canvas-second-owned","title":"第二项目","revision":0,"nodes":[],"connections":[]}`)); err != nil {
		t.Fatal(err)
	}
	db := env.service.Database()
	for _, task := range []model.Task{
		{ID: "t-run-1", UserID: owner.ID, ProjectID: env.canvasID, Type: "canvas_video", Status: model.TaskStatusRunning},
		{ID: "t-run-2", UserID: owner.ID, ProjectID: env.canvasID, Type: "canvas_image", Status: model.TaskStatusRunning},
		{ID: "t-queue-1", UserID: owner.ID, ProjectID: env.canvasID, Type: "canvas_audio", Status: model.TaskStatusQueued},
		{ID: "t-done-1", UserID: owner.ID, ProjectID: env.canvasID, Type: "canvas_image", Status: model.TaskStatusSucceeded},
		{ID: "t-fail-1", UserID: owner.ID, ProjectID: env.canvasID, Type: "canvas_image", Status: model.TaskStatusFailed},
		{ID: "t-queue-2", UserID: owner.ID, ProjectID: secondCanvasID, Type: "canvas_video", Status: model.TaskStatusQueued},
		{ID: "t-unowned", UserID: owner.ID, ProjectID: "canvas-deleted-404", Type: "canvas_video", Status: model.TaskStatusRunning},
		{ID: "t-other-user", UserID: "other-user", ProjectID: env.canvasID, Type: "canvas_video", Status: model.TaskStatusRunning},
		{ID: "t-empty-proj", UserID: owner.ID, ProjectID: "", Type: "canvas_video", Status: model.TaskStatusRunning},
	} {
		if err := db.Create(&task).Error; err != nil {
			t.Fatal(err)
		}
	}

	req := httptest.NewRequest(http.MethodGet, "/api/assistant/active-summary", nil)
	req.RemoteAddr = "127.0.0.1:43210"
	req.Host = "127.0.0.1:8080"
	req.Header.Set("X-Beeftv-Ui-Session", env.uiToken)
	rec := httptest.NewRecorder()
	env.router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d %s", rec.Code, rec.Body.String())
	}

	var decoded struct {
		Data struct {
			HostReachable bool `json:"hostReachable"`
			ActiveTasks   []struct {
				CanvasID     string `json:"canvasId"`
				RunningCount int    `json:"runningCount"`
				QueuedCount  int    `json:"queuedCount"`
				TotalCount   int    `json:"totalCount"`
			} `json:"activeTasks"`
		} `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &decoded); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if decoded.Data.HostReachable {
		t.Fatalf("expected hostReachable=false while still returning SQLite activeTasks")
	}
	if len(decoded.Data.ActiveTasks) != 2 {
		t.Fatalf("expected 2 owned canvases with active tasks, got %+v", decoded.Data.ActiveTasks)
	}
	byID := map[string]struct{ run, queue, total int }{}
	for _, item := range decoded.Data.ActiveTasks {
		byID[item.CanvasID] = struct{ run, queue, total int }{item.RunningCount, item.QueuedCount, item.TotalCount}
	}
	if got := byID[env.canvasID]; got.run != 2 || got.queue != 1 || got.total != 3 {
		t.Fatalf("unexpected task counts for %s: %+v", env.canvasID, got)
	}
	if got := byID[secondCanvasID]; got.run != 0 || got.queue != 1 || got.total != 1 {
		t.Fatalf("unexpected task counts for %s: %+v", secondCanvasID, got)
	}
}
