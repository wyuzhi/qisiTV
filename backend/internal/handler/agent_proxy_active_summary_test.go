package handler

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"qisitv/backend/internal/model"
	"qisitv/backend/internal/operations"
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
	// 4. Seed one owned assistant turn + one unowned turn to verify conversationCanvasIds ownership filtering.
	if err := env.service.Database().Create(&model.AssistantTurn{
		TurnID: "turn-owned-conv", UserID: owner.ID, CanvasID: env.canvasID, PermissionMode: "canvas",
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := env.service.Database().Create(&model.AssistantTurn{
		TurnID: "turn-foreign-conv", UserID: owner.ID, CanvasID: "foreign-canvas", PermissionMode: "canvas",
	}).Error; err != nil {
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
			ConversationCanvasIDs []string `json:"conversationCanvasIds"`
		} `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &decoded); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if len(decoded.Data.ConversationCanvasIDs) != 1 || decoded.Data.ConversationCanvasIDs[0] != env.canvasID {
		t.Fatalf("expected conversationCanvasIds=[%s], got %+v", env.canvasID, decoded.Data.ConversationCanvasIDs)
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

func TestAssistantActiveSummaryIncludesPendingGenerationOrdersAndPersistsDismissal(t *testing.T) {
	env := newAssistantTestEnv(t, func(_ *assistantTestEnv) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			if r.URL.Path == "/active-summary" {
				_, _ = w.Write([]byte(`{"sessions":[]}`))
				return
			}
			_, _ = w.Write([]byte(`{"ok":true}`))
		})
	})
	owner, err := env.service.LocalWorkspaceOwner()
	if err != nil {
		t.Fatal(err)
	}
	liveRev, err := env.service.CanvasService().UserCanvasProjectRevision(owner.ID, env.canvasID)
	if err != nil {
		t.Fatal(err)
	}
	turnID := "turn-gen-order-1"
	if err := env.service.Database().Create(&model.AssistantTurn{
		TurnID:           turnID,
		UserID:           owner.ID,
		CanvasID:         env.canvasID,
		PermissionMode:   "canvas",
		State:            "settled",
		DurableSessionID: "durable:11111111-2222-3333-4444-555555555555",
	}).Error; err != nil {
		t.Fatal(err)
	}
	est := 0.36
	// Seed live pending order, stale-revision order, and older order to supersede.
	if err := operations.UpsertGenerationOrderInTx(env.service.Database(), owner.ID, operations.GenerationOrder{
		OrderID:        "gp-old-pending",
		ProposalID:     "gp-old-pending",
		CanvasID:       env.canvasID,
		CanvasRevision: liveRev,
		CallerKind:     operations.CallerAssistant,
		Status:         operations.GenerationOrderPending,
		Kind:           "image",
		NodeIDs:        []string{"n1"},
		SourceTurnID:   turnID,
		EstimatedCNY:   &est,
	}); err != nil {
		t.Fatal(err)
	}
	if err := operations.SupersedePendingGenerationOrdersInTx(env.service.Database(), owner.ID, env.canvasID, operations.CallerAssistant, "gp-live-order"); err != nil {
		t.Fatal(err)
	}
	if err := operations.UpsertGenerationOrderInTx(env.service.Database(), owner.ID, operations.GenerationOrder{
		OrderID:        "gp-live-order",
		ProposalID:     "gp-live-order",
		CanvasID:       env.canvasID,
		CanvasRevision: liveRev,
		CallerKind:     operations.CallerAssistant,
		Status:         operations.GenerationOrderPending,
		Kind:           "image",
		Model:          "doubao-seedream-5.0-lite",
		Note:           "生成 2 张耳机产品图",
		NodeIDs:        []string{"n1", "n2"},
		SourceTurnID:   turnID,
		EstimatedCNY:   &est,
	}); err != nil {
		t.Fatal(err)
	}
	if err := operations.UpsertGenerationOrderInTx(env.service.Database(), owner.ID, operations.GenerationOrder{
		OrderID:        "gp-stale-rev",
		ProposalID:     "gp-stale-rev",
		CanvasID:       env.canvasID,
		CanvasRevision: liveRev + 99,
		CallerKind:     operations.CallerAssistant,
		Status:         operations.GenerationOrderPending,
		Kind:           "image",
		NodeIDs:        []string{"n1"},
		SourceTurnID:   turnID,
	}); err != nil {
		t.Fatal(err)
	}

	readSummary := func() (approvals []operations.ToolApprovalRecord, fingerprint string) {
		req := httptest.NewRequest(http.MethodGet, "/api/assistant/active-summary", nil)
		req.RemoteAddr = "127.0.0.1:43210"
		req.Host = "127.0.0.1:8080"
		req.Header.Set("X-Beeftv-Ui-Session", env.uiToken)
		rec := httptest.NewRecorder()
		env.router.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("active-summary status=%d body=%s", rec.Code, rec.Body.String())
		}
		var decoded struct {
			Data struct {
				PendingApprovals    []operations.ToolApprovalRecord `json:"pendingApprovals"`
				ProjectsFingerprint string                          `json:"projectsFingerprint"`
			} `json:"data"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &decoded); err != nil {
			t.Fatal(err)
		}
		return decoded.Data.PendingApprovals, decoded.Data.ProjectsFingerprint
	}

	approvals, fp1 := readSummary()
	if fp1 == "" {
		t.Fatal("expected non-empty projectsFingerprint")
	}
	if len(approvals) != 1 || approvals[0].ProposalID != "gp-live-order" || approvals[0].OpName != "canvas.generation.order" {
		t.Fatalf("expected only gp-live-order in pendingApprovals, got %+v", approvals)
	}
	if approvals[0].EstimatedCNY == nil || *approvals[0].EstimatedCNY != est {
		t.Fatalf("expected estimatedCny=%.2f, got %+v", est, approvals[0].EstimatedCNY)
	}
	if approvals[0].SessionID != "durable:11111111-2222-3333-4444-555555555555" {
		t.Fatalf("expected sessionId enriched from owning turn, got %q", approvals[0].SessionID)
	}

	// Agent client header cannot reject/approve generation orders.
	agentRejectReq := httptest.NewRequest(http.MethodPost, "/api/assistant/approvals/gp-live-order/decide", bytes.NewReader([]byte(`{"decision":"reject"}`)))
	agentRejectReq.RemoteAddr = "127.0.0.1:43210"
	agentRejectReq.Host = "127.0.0.1:8080"
	agentRejectReq.Header.Set("Content-Type", "application/json")
	agentRejectReq.Header.Set("X-Beeftv-Ui-Session", env.uiToken)
	agentRejectReq.Header.Set("X-Beeftv-Client", "external-agent")
	agentRec := httptest.NewRecorder()
	env.router.ServeHTTP(agentRec, agentRejectReq)
	if agentRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for agent token decision, got %d %s", agentRec.Code, agentRec.Body.String())
	}

	// UI owner rejects gp-live-order -> persists order:dismissed and disappears from active-summary.
	rejectReq := httptest.NewRequest(http.MethodPost, "/api/assistant/approvals/gp-live-order/decide", bytes.NewReader([]byte(`{"decision":"reject","canvasId":"`+env.canvasID+`"}`)))
	rejectReq.RemoteAddr = "127.0.0.1:43210"
	rejectReq.Host = "127.0.0.1:8080"
	rejectReq.Header.Set("Content-Type", "application/json")
	rejectReq.Header.Set("X-Beeftv-Ui-Session", env.uiToken)
	rejectRec := httptest.NewRecorder()
	env.router.ServeHTTP(rejectRec, rejectReq)
	if rejectRec.Code != http.StatusOK {
		t.Fatalf("expected 200 for UI reject, got %d %s", rejectRec.Code, rejectRec.Body.String())
	}
	stored, err := operations.LookupGenerationOrderInTx(env.service.Database(), owner.ID, "gp-live-order")
	if err != nil || stored == nil || stored.Status != operations.GenerationOrderDismissed {
		t.Fatalf("expected dismissed order in DB, got %+v err=%v", stored, err)
	}
	afterReject, _ := readSummary()
	if len(afterReject) != 0 {
		t.Fatalf("expected 0 pending approvals after dismissal, got %+v", afterReject)
	}

	// Approving an already dismissed order via /decide MUST fail with 409 generation_order_dismissed.
	approveDismissedReq := httptest.NewRequest(http.MethodPost, "/api/assistant/approvals/gp-live-order/decide", bytes.NewReader([]byte(`{"decision":"approve","canvasId":"`+env.canvasID+`"}`)))
	approveDismissedReq.RemoteAddr = "127.0.0.1:43210"
	approveDismissedReq.Host = "127.0.0.1:8080"
	approveDismissedReq.Header.Set("Content-Type", "application/json")
	approveDismissedReq.Header.Set("X-Beeftv-Ui-Session", env.uiToken)
	approveDismissedRec := httptest.NewRecorder()
	env.router.ServeHTTP(approveDismissedRec, approveDismissedReq)
	if approveDismissedRec.Code != http.StatusConflict {
		t.Fatalf("expected 409 approving dismissed order, got %d %s", approveDismissedRec.Code, approveDismissedRec.Body.String())
	}

	// Approving an already-submitted order with createMandate MUST short-circuit without creating a mandate.
	if err := operations.UpsertGenerationOrderInTx(env.service.Database(), owner.ID, operations.GenerationOrder{
		OrderID:        "gp-already-sub",
		ProposalID:     "gp-already-sub",
		CanvasID:       env.canvasID,
		CanvasRevision: liveRev,
		CallerKind:     operations.CallerAssistant,
		Status:         operations.GenerationOrderSubmitted,
		ApprovedBy:     "ui",
		Kind:           "image",
		NodeIDs:        []string{"n1"},
		SourceTurnID:   turnID,
		TaskIDs:        []string{"task-existing-1"},
	}); err != nil {
		t.Fatal(err)
	}
	subReq := httptest.NewRequest(http.MethodPost, "/api/assistant/approvals/gp-already-sub/decide", bytes.NewReader([]byte(`{"decision":"approve","canvasId":"`+env.canvasID+`","createMandate":{"canvasId":"`+env.canvasID+`","maxAmountCny":10}}`)))
	subReq.RemoteAddr = "127.0.0.1:43210"
	subReq.Host = "127.0.0.1:8080"
	subReq.Header.Set("Content-Type", "application/json")
	subReq.Header.Set("X-Beeftv-Ui-Session", env.uiToken)
	subRec := httptest.NewRecorder()
	env.router.ServeHTTP(subRec, subReq)
	if subRec.Code != http.StatusOK {
		t.Fatalf("expected 200 idempotent approval on submitted order, got %d %s", subRec.Code, subRec.Body.String())
	}
	mandates, err := operations.ListProductionMandatesInTx(env.service.Database(), owner.ID, env.canvasID, "", "")
	if err != nil || len(mandates) != 0 {
		t.Fatalf("expected 0 mandates created on already-submitted order retry, got %+v err=%v", mandates, err)
	}

	// Creating a new project changes projectsFingerprint for sibling window sync.
	if _, err := env.service.UpsertUserCanvasProject(owner.ID, []byte(`{"id":"canvas-new-sibling","title":"跨窗口新项目","revision":0,"nodes":[],"connections":[]}`)); err != nil {
		t.Fatal(err)
	}
	_, fp2 := readSummary()
	if fp2 == "" || fp2 == fp1 {
		t.Fatalf("expected projectsFingerprint to change after new project creation: before=%q after=%q", fp1, fp2)
	}
}
