package operations

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"gorm.io/gorm"

	"qisitv/backend/internal/canvas"
	"qisitv/backend/internal/generation"
	"qisitv/backend/internal/model"
	localtask "qisitv/backend/internal/task"
	"qisitv/backend/internal/topaz"
)

type stubMediaProcessor struct {
	upscaleEstimate    map[string]any
	upscaleEstimateErr error
	upscaleEstimateHit int
	upscaleCapUserID   string
	upscaleTask        *model.Task
	upscaleCreateErr   error
	lastUpscaleReq     topaz.Request
	seedTaskDB         *gorm.DB

	eraseEstimate    map[string]any
	eraseEstimateErr error
	eraseTask        *model.Task
	eraseCreateErr   error
	lastEraseReq     generation.SubtitleEraseRequest
}

func (s *stubMediaProcessor) MediaUpscaleCapabilities(ctx context.Context) map[string]any {
	s.upscaleCapUserID = generation.CanonicalCallMeta(ctx).UserID
	// 返回真实 []topaz.Mode（与 generation.LiveUpscaleCapabilities 一致，绝不伪造 []any）。
	return map[string]any{
		"cloudProcessing": true,
		"modes":           topaz.Modes(),
	}
}

func (s *stubMediaProcessor) resolveKind(resourceID string) string {
	if strings.Contains(resourceID, "img") {
		return "image"
	}
	return "video"
}

func (s *stubMediaProcessor) EstimateMediaUpscale(_ context.Context, _ string, req topaz.Request) (map[string]any, error) {
	s.upscaleEstimateHit++
	s.lastUpscaleReq = req
	if _, err := topaz.ResolveModelID(req, s.resolveKind(req.ResourceID), topaz.Modes()); err != nil {
		return nil, InvalidArg("invalid_upscale_request", err.Error())
	}
	if s.upscaleEstimateErr != nil {
		return nil, s.upscaleEstimateErr
	}
	if s.upscaleEstimate != nil {
		return s.upscaleEstimate, nil
	}
	return map[string]any{
		"mediaType":   s.resolveKind(req.ResourceID),
		"reservation": 1.50,
		"currency":    "CNY",
	}, nil
}

func (s *stubMediaProcessor) CreateMediaUpscale(_ context.Context, userID string, req topaz.Request) (*model.Task, error) {
	s.lastUpscaleReq = req
	if _, err := topaz.ResolveModelID(req, s.resolveKind(req.ResourceID), topaz.Modes()); err != nil {
		return nil, InvalidArg("invalid_upscale_request", err.Error())
	}
	if req.ClientOperationID != "" {
		if _, err := localtask.ClientOperationID(map[string]any{"metadata": map[string]any{"clientOperationId": req.ClientOperationID}}); err != nil {
			return nil, InvalidArg("invalid_client_operation_id", err.Error())
		}
	}
	if s.upscaleCreateErr != nil {
		return nil, s.upscaleCreateErr
	}
	task := s.upscaleTask
	if task == nil {
		opID := req.ClientOperationID
		task = &model.Task{
			ID:                "task-upscale-1",
			UserID:            userID,
			ProjectID:         req.ProjectID,
			Type:              "canvas_" + s.resolveKind(req.ResourceID),
			Operation:         "media.upscale.topaz",
			Status:            model.TaskStatusQueued,
			ClientOperationID: &opID,
		}
	}
	if s.seedTaskDB != nil {
		_ = s.seedTaskDB.Save(task).Error
	}
	return task, nil
}

func (s *stubMediaProcessor) VideoSubtitleEraseCapabilities(context.Context) map[string]any {
	return map[string]any{
		"cloudProcessing":     true,
		"availableModels":     []string{generation.SubtitleEraseModelName, generation.WatermarkEraseModelName, generation.PrivacyProtectModelName},
		"supportedEraseTypes": []string{"subtitle", "watermark", "privacy"},
	}
}

func (s *stubMediaProcessor) EstimateVideoSubtitleErase(_ context.Context, _ string, req generation.SubtitleEraseRequest) (map[string]any, error) {
	s.lastEraseReq = req
	if s.eraseEstimateErr != nil {
		return nil, s.eraseEstimateErr
	}
	if s.eraseEstimate != nil {
		return s.eraseEstimate, nil
	}
	return map[string]any{
		"mediaType":   "video",
		"reservation": 0.85,
		"currency":    "CNY",
	}, nil
}

func (s *stubMediaProcessor) CreateVideoSubtitleErase(_ context.Context, userID string, req generation.SubtitleEraseRequest) (*model.Task, error) {
	s.lastEraseReq = req
	if req.ClientOperationID != "" {
		if _, err := localtask.ClientOperationID(map[string]any{"metadata": map[string]any{"clientOperationId": req.ClientOperationID}}); err != nil {
			return nil, InvalidArg("invalid_client_operation_id", err.Error())
		}
	}
	if s.eraseCreateErr != nil {
		return nil, s.eraseCreateErr
	}
	if s.eraseTask != nil {
		return s.eraseTask, nil
	}
	opID := req.ClientOperationID
	task := &model.Task{
		ID:                "task-erase-1",
		UserID:            userID,
		ProjectID:         req.ProjectID,
		Type:              "canvas_video",
		Operation:         "media.video.subtitle_erase",
		Status:            model.TaskStatusQueued,
		ClientOperationID: &opID,
	}
	if s.seedTaskDB != nil {
		_ = s.seedTaskDB.Save(task).Error
	}
	return task, nil
}

type mediaProcessTestBinder struct {
	*deriveTestDomain
	conflictCommitOnce bool
}

func (b *mediaProcessTestBinder) BindDomain(_ *gorm.DB) Domain { return b }

func (b *mediaProcessTestBinder) CommitUserCanvasDocument(userID, id string, expectedRevision int64, raw json.RawMessage) (canvas.UserDataSummary, json.RawMessage, error) {
	if b.conflictCommitOnce {
		b.conflictCommitOnce = false
		return canvas.UserDataSummary{}, nil, Conflict("revision_conflict", "simulated concurrent edit", nil)
	}
	return b.deriveTestDomain.CommitUserCanvasDocument(userID, id, expectedRevision, raw)
}

func (b *mediaProcessTestBinder) VerifyOpenAssistantTurnInTx(tx *gorm.DB, userID, turnID, canvasID string) error {
	var row model.AssistantTurn
	if err := tx.First(&row, "turn_id = ? AND user_id = ? AND canvas_id = ?", turnID, userID, canvasID).Error; err != nil {
		return PreconditionFailed("turn_not_open", "回合未打开", nil)
	}
	if row.State != "open" {
		return PreconditionFailed("turn_not_open", "回合已结束", nil)
	}
	return nil
}

func setupMediaProcessTestEnv(t *testing.T) (*Registry, *mediaProcessTestBinder, *stubMediaProcessor, *CanvasUIBridge, *gorm.DB) {
	t.Helper()
	db := openMandateTestDB(t)
	doc := map[string]any{
		"id":       "c-mp",
		"title":    "圣诞咪",
		"revision": 3,
		"nodes": []any{
			map[string]any{
				"id":       "vid-1",
				"type":     "video",
				"title":    "高潮镜",
				"position": map[string]any{"x": 100.0, "y": 200.0},
				"width":    720.0,
				"height":   405.0,
				"metadata": map[string]any{
					"storageKey": "resource:res-vid-1",
					"content":    "/api/resources/res-vid-1/file",
					"status":     "success",
					"durationMs": 5000,
				},
			},
			map[string]any{
				"id":       "img-1",
				"type":     "image",
				"title":    "首帧图",
				"position": map[string]any{"x": 100.0, "y": 700.0},
				"width":    512.0,
				"height":   288.0,
				"metadata": map[string]any{
					"storageKey": "resource:res-img-1",
					"content":    "/api/resources/res-img-1/file",
					"status":     "success",
				},
			},
		},
		"connections": []any{},
	}
	dom := &deriveTestDomain{
		doc:      doc,
		revision: 3,
		resources: map[string]*model.Resource{
			"res-vid-1": {ID: "res-vid-1", UserID: "u1", Kind: "video", MimeType: "video/mp4", Status: model.ResourceStatusReady, Width: 1344, Height: 768, DurationMs: 5000},
			"res-img-1": {ID: "res-img-1", UserID: "u1", Kind: "image", MimeType: "image/png", Status: model.ResourceStatusReady, Width: 1344, Height: 768},
		},
	}
	binder := &mediaProcessTestBinder{deriveTestDomain: dom}
	proc := &stubMediaProcessor{seedTaskDB: db}
	bridge := NewCanvasUIBridge()
	reg := NewRegistry(binder, NewStore(db))
	RegisterDefaultOps(reg)
	reg.SetMediaProcessor(proc)
	reg.SetCanvasUIBridge(bridge)
	return reg, binder, proc, bridge, db
}

func TestCanvasMediaUpscaleRealTopazContractAndApprovalFlow(t *testing.T) {
	reg, binder, proc, _, db := setupMediaProcessTestEnv(t)

	if err := db.Create(&model.AssistantTurn{
		TurnID: "turn-1", UserID: "u1", CanvasID: "c-mp", DurableSessionID: "sess-1", State: "open",
	}).Error; err != nil {
		t.Fatalf("seed turn: %v", err)
	}

	// 1. Free estimateOnly works for ALL 4 real Topaz modes (image/video x precision/generative) and binds UserID CallMeta.
	matrix := []struct {
		name      string
		nodeID    string
		mode      string
		wantModel string
	}{
		{"video_precision", "vid-1", "precision", "topaz-proteus"},
		{"video_generative", "vid-1", "generative", "topaz-starlight-fast-2"},
		{"image_precision", "img-1", "precision", "topaz-standard-v2"},
		{"image_generative", "img-1", "generative", "topaz-wonder-3.5"},
	}
	for i, tc := range matrix {
		params, _ := json.Marshal(map[string]any{
			"canvasId":     "c-mp",
			"nodeId":       tc.nodeID,
			"mode":         tc.mode,
			"estimateOnly": true,
			"scale":        2,
		})
		estRes, err := reg.Execute(Request{
			Op:     "canvas.media.upscale",
			OpID:   "op-up-est-" + tc.name + "-" + string(rune('a'+i)),
			UserID: "u1",
			Caller: Caller{Kind: CallerAssistant, Scope: allowAllScope{}},
			Params: params,
		})
		if err != nil {
			t.Fatalf("%s estimateOnly failed: %v", tc.name, err)
		}
		estMap := estRes.Result.(map[string]any)
		if estMap["model"] != tc.wantModel || estMap["estimatedCny"] != 1.5 {
			t.Fatalf("%s unexpected estimate result: %#v", tc.name, estMap)
		}
		if proc.upscaleCapUserID != "u1" {
			t.Fatalf("expected CallMeta UserID=u1 on MediaUpscaleCapabilities, got %q", proc.upscaleCapUserID)
		}
	}

	// 2. Assistant submit WITHOUT approval fails closed; precheck without prefetch also fails closed.
	_, err := reg.Execute(Request{
		Op:     "canvas.media.upscale",
		OpID:   "op-up-unapproved",
		UserID: "u1",
		TurnID: "turn-1",
		Caller: Caller{Kind: CallerAssistant, Scope: allowAllScope{}},
		Params: json.RawMessage(`{"canvasId":"c-mp","nodeId":"vid-1","expectedRevision":3,"scale":2}`),
	})
	if err == nil || AsError(err).Reason != "approval_required" {
		t.Fatalf("expected fail-closed approval_required, got %v", err)
	}
	missingPrefetchRes, err := EvaluatePaidToolPrecheckInTx(db, binder, "u1", ToolPrecheckRequest{
		CanvasID: "c-mp", SessionID: "sess-1", TurnID: "turn-1", OpName: "canvas.media.upscale", CallID: "op-no-prefetch",
		Params: json.RawMessage(`{"canvasId":"c-mp","nodeId":"vid-1","expectedRevision":3,"scale":2}`),
	})
	if err != nil || missingPrefetchRes.Decision != "deny" || missingPrefetchRes.Reason != "media_quote_unavailable" {
		t.Fatalf("expected fail-closed media_quote_unavailable without prefetch, got %#v err=%v", missingPrefetchRes, err)
	}

	// 3. PrefetchPaidToolQuote + EvaluatePaidToolPrecheckInTx parks with exact CNY quote.
	params := json.RawMessage(`{"canvasId":"c-mp","nodeId":"vid-1","expectedRevision":3,"scale":2}`)
	preReq := ToolPrecheckRequest{
		CanvasID:  "c-mp",
		SessionID: "sess-1",
		TurnID:    "turn-1",
		ToolName:  "canvas_media_upscale",
		OpName:    "canvas.media.upscale",
		CallID:    "op-up-approved-1",
		Params:    params,
	}
	PrefetchPaidToolQuote(context.Background(), db, binder, proc, "u1", &preReq)
	if preReq.PrefetchedQuote == nil || preReq.PrefetchedQuote.QuotedCNY != 1.5 {
		t.Fatalf("expected prefetched quote 1.5, got %#v", preReq.PrefetchedQuote)
	}
	preRes, err := EvaluatePaidToolPrecheckInTx(db, binder, "u1", preReq)
	if err != nil || preRes.Decision != "approval_required" || preRes.EstimatedCNY == nil || *preRes.EstimatedCNY != 1.5 {
		t.Fatalf("unexpected precheck: %#v err=%v", preRes, err)
	}

	// 4. Owner approves with budget mandate -> repeat prefetch skips slow HTTP estimate!
	_, mandate, err := DecideToolApprovalInTx(db, "u1", preRes.ProposalID, "approve", "ui", "", &CreateProductionMandateInput{
		CanvasID:     "c-mp",
		SessionID:    "sess-1",
		MaxAmountCNY: 10,
	})
	if err != nil || mandate == nil {
		t.Fatalf("decide approval with mandate failed: %v", err)
	}
	hitsBefore := proc.upscaleEstimateHit
	preReqRepeat := preReq
	preReqRepeat.PrefetchedQuote = nil
	PrefetchPaidToolQuote(context.Background(), db, binder, proc, "u1", &preReqRepeat)
	if proc.upscaleEstimateHit != hitsBefore {
		t.Fatalf("expected prefetch to skip HTTP estimate when matching approval already exists (%d -> %d)", hitsBefore, proc.upscaleEstimateHit)
	}

	// 5. Submit executes with UI recovery metadata, nodeIds, and binds TaskID even across 1 CAS conflict on bind!
	execRes, err := reg.Execute(Request{
		Op:     "canvas.media.upscale",
		OpID:   "op-up-approved-1",
		UserID: "u1",
		TurnID: "turn-1",
		Caller: Caller{Kind: CallerAssistant, Scope: allowAllScope{}},
		Params: params,
	})
	if err != nil {
		t.Fatalf("approved upscale failed: %v", err)
	}
	resMap := execRes.Result.(map[string]any)
	nodeID := resMap["nodeId"].(string)
	if resMap["taskId"] != "task-upscale-1" || nodeID == "" || resMap["edgeId"] == "" {
		t.Fatalf("unexpected execute result: %#v", resMap)
	}
	// Verify commitMediaProcessTaskBind retries transparently across revision_conflict.
	binder.conflictCommitOnce = true
	if revAfterRetry, retryErr := commitMediaProcessTaskBind(&Context{UserID: "u1", Domain: binder}, "c-mp", nodeID, "task-upscale-1", "running"); retryErr != nil || revAfterRetry <= 0 {
		t.Fatalf("expected CAS retry on commitMediaProcessTaskBind to succeed, rev=%d err=%v", revAfterRetry, retryErr)
	}
	resMap["revision"] = float64(binder.revision)
	nodeIDs, _ := resMap["nodeIds"].([]any)
	if len(nodeIDs) != 1 || nodeIDs[0] != nodeID {
		t.Fatalf("expected nodeIds=[%s] for ToolPark binding wait, got %#v", nodeID, resMap["nodeIds"])
	}
	createdNode := findDocNode(binder.doc, nodeID)
	meta := createdNode["metadata"].(map[string]any)
	wfOp, _ := meta["workflowOperation"].(map[string]any)
	if wfOp["id"] != "video.ai-upscale" || meta["generatedFromNodeId"] != "vid-1" || meta["generationMode"] != "video" || meta["taskId"] != "task-upscale-1" {
		t.Fatalf("missing UI recovery metadata on upscale node: %#v", meta)
	}

	// 6. Fast-succeeded task is reconciled immediately inside BindTask (never stuck reserved!).
	proc.upscaleTask = &model.Task{
		ID:        "task-upscale-fast-done",
		UserID:    "u1",
		ProjectID: "c-mp",
		Type:      "canvas_image",
		Operation: "media.upscale.topaz",
		Status:    model.TaskStatusSucceeded,
	}
	currentRev := int64(resMap["revision"].(float64))
	fastParams, _ := json.Marshal(map[string]any{"canvasId": "c-mp", "nodeId": "img-1", "expectedRevision": currentRev, "scale": 2})
	fastRes, err := reg.Execute(Request{
		Op:     "canvas.media.upscale",
		OpID:   "op-up-fast-done",
		UserID: "u1",
		TurnID: "turn-1",
		Caller: Caller{Kind: CallerAssistant, Scope: allowAllScope{}},
		Params: fastParams,
	})
	if err != nil {
		t.Fatalf("fast-done upscale failed: %v", err)
	}
	var settled model.AssistantMandateReservation
	if err := db.Where("mandate_id = ? AND task_id = ?", mandate.ID, "task-upscale-fast-done").First(&settled).Error; err != nil {
		t.Fatalf("expected reservation row: %v", err)
	}
	if settled.Status != model.MandateReservationStatusSpent {
		t.Fatalf("expected immediate settlement on already-succeeded task in BindTask, got %s", settled.Status)
	}

	// 7. Pre-admission error releases reservation and cleans up placeholder node (even across CAS retry!).
	proc.upscaleTask = nil
	proc.upscaleCreateErr = errors.New("upstream busy")
	currentRev = int64(fastRes.Result.(map[string]any)["revision"].(float64))
	failParams, _ := json.Marshal(map[string]any{"canvasId": "c-mp", "nodeId": "img-1", "expectedRevision": currentRev, "scale": 2})
	_, err = reg.Execute(Request{
		Op:     "canvas.media.upscale",
		OpID:   "op-up-fail-cleanup",
		UserID: "u1",
		TurnID: "turn-1",
		Caller: Caller{Kind: CallerAssistant, Scope: allowAllScope{}},
		Params: failParams,
	})
	if err == nil {
		t.Fatal("expected create failure")
	}
	var released model.AssistantMandateReservation
	if err := db.Where("mandate_id = ? AND call_id = ?", mandate.ID, "op-up-fail-cleanup").First(&released).Error; err != nil {
		t.Fatalf("expected reservation row: %v", err)
	}
	if released.Status != model.MandateReservationStatusReleased {
		t.Fatalf("expected released reservation on create failure, got %s", released.Status)
	}
	if len(canvasNodes(binder.doc)) != 4 {
		t.Fatalf("expected placeholder node cleaned up (4 nodes), got %d", len(canvasNodes(binder.doc)))
	}

	// 8. Quote failure fails closed in both PrefetchPaidToolQuote and executePaidMediaProcess (never falls back to unquoted).
	proc.upscaleCreateErr = nil
	proc.upscaleEstimateErr = errors.New("upstream quote timeout")
	quoteFailReq := ToolPrecheckRequest{
		CanvasID: "c-mp", SessionID: "sess-1", TurnID: "turn-1",
		OpName: "canvas.media.upscale", CallID: "op-up-quote-fail",
		Params: failParams,
	}
	PrefetchPaidToolQuote(context.Background(), db, binder, proc, "u1", &quoteFailReq)
	if quoteFailReq.PrefetchedQuote == nil || quoteFailReq.PrefetchedQuote.DenyReason == "" {
		t.Fatalf("expected prefetch quote error to fail closed with DenyReason, got %#v", quoteFailReq.PrefetchedQuote)
	}
	if _, err := reg.Execute(Request{
		Op: "canvas.media.upscale", OpID: "op-up-quote-fail-exec", UserID: "u1", TurnID: "turn-1",
		Caller: Caller{Kind: CallerAssistant, Scope: allowAllScope{}}, Params: failParams,
	}); err == nil {
		t.Fatal("expected executePaidMediaProcess to fail closed on quote error")
	}

	// 9. Turn closed before submit is rejected without creating a task or consuming mandate.
	proc.upscaleEstimateErr = nil
	if err := db.Model(&model.AssistantTurn{}).Where("turn_id = ?", "turn-1").Update("state", "completed").Error; err != nil {
		t.Fatal(err)
	}
	if _, err := reg.Execute(Request{
		Op: "canvas.media.upscale", OpID: "op-up-closed-turn", UserID: "u1", TurnID: "turn-1",
		Caller: Caller{Kind: CallerAssistant, Scope: allowAllScope{}}, Params: failParams,
	}); err == nil || AsError(err).Reason != "turn_not_open" {
		t.Fatalf("expected turn_not_open for closed turn, got %v", err)
	}
}

func TestExternalMediaBudgetIncludesPendingReceipts(t *testing.T) {
	_, _, _, _, db := setupMediaProcessTestEnv(t)
	_, err := SetExternalGenerationGuardrail(db, ExternalGenerationGuardrail{DailyBudgetCNY: 2})
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	for _, id := range []string{"first", "second"} {
		err = db.Create(&model.AgentOpRecord{UserID: "u1", OpID: id, Op: "canvas.media.upscale", CallerKind: string(CallerExternal), Status: "running", CreatedAt: now}).Error
		if err != nil {
			t.Fatal(err)
		}
	}
	caller := Caller{Kind: CallerExternal, ApprovalMode: ApprovalModeCaller}
	if _, err = ReserveExternalQuotedPaidGuardrail(db, "u1", "first", caller, 1.5, now); err != nil {
		t.Fatal(err)
	}
	if _, err = ReserveExternalQuotedPaidGuardrail(db, "u1", "second", caller, 1, now); err == nil || AsError(err).Reason != "external_daily_budget_exceeded" {
		t.Fatalf("expected outstanding reservation to limit second task, got %v", err)
	}
	total, err := externalEstimatedSpend(db, "u1", now, []string{"running", "succeeded"})
	if err != nil || total != 1.5 {
		t.Fatalf("expected only first reservation after rollback, got %v, %v", total, err)
	}
	spent, err := TodayExternalEstimatedSpendCNY(db, "u1", now)
	if err != nil || spent != 0 {
		t.Fatalf("pending reservations should not appear as completed spending: %v, %v", spent, err)
	}
}

func TestExternalMediaProcessGuardrailClientOpIDAndOrphanReconcile(t *testing.T) {
	reg, binder, proc, _, db := setupMediaProcessTestEnv(t)

	// 1. ApprovalModeAsk blocks external direct submit.
	_, err := reg.Execute(Request{
		Op:     "canvas.video.smart_erase",
		OpID:   "op.ext.ask.blocked/v1",
		UserID: "u1",
		Caller: Caller{Kind: CallerExternal, ApprovalMode: ApprovalModeAsk},
		Params: json.RawMessage(`{"canvasId":"c-mp","nodeId":"vid-1","expectedRevision":3,"eraseType":"subtitle"}`),
	})
	if err == nil || AsError(err).Reason != "generation_approval_required" {
		t.Fatalf("expected generation_approval_required for ApprovalModeAsk, got %v", err)
	}

	// 2. ExternalGuardrailModePropose blocks external direct submit.
	if _, err := SetExternalGenerationGuardrail(db, ExternalGenerationGuardrail{Mode: ExternalGuardrailModePropose}); err != nil {
		t.Fatal(err)
	}
	_, err = reg.Execute(Request{
		Op:     "canvas.video.smart_erase",
		OpID:   "op.ext.propose.only",
		UserID: "u1",
		Caller: Caller{Kind: CallerExternal, ApprovalMode: ApprovalModeCaller},
		Params: json.RawMessage(`{"canvasId":"c-mp","nodeId":"vid-1","expectedRevision":3,"eraseType":"subtitle"}`),
	})
	if err == nil || AsError(err).Reason != "external_generation_propose_only" {
		t.Fatalf("expected external_generation_propose_only, got %v", err)
	}

	// 3. Per-call & daily budget caps enforce against live quote & TodayExternalEstimatedSpendCNY.
	if _, err := SetExternalGenerationGuardrail(db, ExternalGenerationGuardrail{
		Mode:           ExternalGuardrailModeAllow,
		MaxPerCallCNY:  1.00,
		DailyBudgetCNY: 1.50,
	}); err != nil {
		t.Fatal(err)
	}
	// Upscale costs ¥1.50 > ¥1.00 per-call cap -> blocked!
	_, err = reg.Execute(Request{
		Op:     "canvas.media.upscale",
		OpID:   "op.ext.over.percall",
		UserID: "u1",
		Caller: Caller{Kind: CallerExternal, ApprovalMode: ApprovalModeCaller},
		Params: json.RawMessage(`{"canvasId":"c-mp","nodeId":"vid-1","expectedRevision":3,"scale":2}`),
	})
	if err == nil || AsError(err).Reason != "external_per_call_budget_exceeded" {
		t.Fatalf("expected external_per_call_budget_exceeded, got %v", err)
	}

	// Smart erase costs ¥0.85 <= ¥1.00 -> succeeds even with dots/slashes in operationId!
	longOpID := "ext.smart/erase@shot1." + strings.Repeat("a", 120)
	res, err := reg.Execute(Request{
		Op:     "canvas.video.smart_erase",
		OpID:   longOpID,
		UserID: "u1",
		Caller: Caller{Kind: CallerExternal, ApprovalMode: ApprovalModeCaller},
		Params: json.RawMessage(`{"canvasId":"c-mp","nodeId":"vid-1","expectedRevision":3,"eraseType":"subtitle"}`),
	})
	if err != nil {
		t.Fatalf("external smart_erase with special/long opId failed: %v", err)
	}
	resMap := res.Result.(map[string]any)
	if resMap["estimatedCny"] != 0.85 || proc.lastEraseReq.EraseMethod != "" {
		t.Fatalf("unexpected erase result/req: res=%#v req=%#v", resMap, proc.lastEraseReq)
	}
	createdNode := findDocNode(binder.doc, resMap["nodeId"].(string))
	meta := createdNode["metadata"].(map[string]any)
	if meta["videoSubtitleEraseSourceNodeId"] != "vid-1" || meta["videoSmartEraseType"] != "subtitle" {
		t.Fatalf("missing UI recovery metadata on smart_erase node: %#v", meta)
	}

	// Second ¥0.85 call pushes today spend to ¥1.70 > ¥1.50 daily cap -> blocked!
	nextRev := int64(resMap["revision"].(float64))
	p2, _ := json.Marshal(map[string]any{"canvasId": "c-mp", "nodeId": "vid-1", "expectedRevision": nextRev, "eraseType": "watermark"})
	_, err = reg.Execute(Request{
		Op:     "canvas.video.smart_erase",
		OpID:   "op-ext-second-over-daily",
		UserID: "u1",
		Caller: Caller{Kind: CallerExternal, ApprovalMode: ApprovalModeCaller},
		Params: p2,
	})
	if err == nil || AsError(err).Reason != "external_daily_budget_exceeded" {
		t.Fatalf("expected external_daily_budget_exceeded, got %v", err)
	}

	// 4. Orphan reservation reconciliation recovers already-admitted task by deterministic clientOperationId!
	mandate, err := CreateProductionMandateInTx(db, "u1", CreateProductionMandateInput{
		CanvasID: "c-mp", SessionID: "sess-orphan", MaxAmountCNY: 10, ApprovedBy: "ui",
	})
	if err != nil {
		t.Fatal(err)
	}
	orphanCallID := "op-crash-before-bind"
	orphanRes, _, err := ReserveMandateInTx(db, "u1", mandate.ID, MandateReserveItem{
		CallID: orphanCallID, Kind: model.MandateKindMediaUpscale, AmountCNY: 1.5,
	}, time.Now().UTC())
	if err != nil {
		t.Fatal(err)
	}
	clientOpKey := mediaProcessTaskKey("canvas.media.upscale", orphanCallID)
	if err := db.Create(&model.Task{
		ID:                "task-orphan-succeeded",
		UserID:            "u1",
		ProjectID:         "c-mp",
		Type:              "canvas_video",
		Operation:         "media.upscale.topaz",
		Status:            model.TaskStatusSucceeded,
		ClientOperationID: &clientOpKey,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := ReconcileOrphanedMandateReservations(db); err != nil {
		t.Fatal(err)
	}
	var reconciled model.AssistantMandateReservation
	if err := db.First(&reconciled, "id = ?", orphanRes.ID).Error; err != nil {
		t.Fatal(err)
	}
	if reconciled.TaskID != "task-orphan-succeeded" || reconciled.Status != model.MandateReservationStatusSpent {
		t.Fatalf("expected orphan reservation bound & settled to existing task, got %#v", reconciled)
	}
}

func TestCanvasUIControlValidationAndLiveBridge(t *testing.T) {
	reg, _, _, bridge, _ := setupMediaProcessTestEnv(t)

	// 1. No active frontend subscriber -> published: false.
	res, err := reg.Execute(Request{
		Op:     "canvas.ui.control",
		UserID: "u1",
		Caller: Caller{Kind: CallerAssistant, Scope: allowAllScope{}},
		Params: json.RawMessage(`{"canvasId":"c-mp","action":"fit_view","scope":"all"}`),
	})
	if err != nil {
		t.Fatalf("fit_view failed: %v", err)
	}
	resMap := res.Result.(map[string]any)
	if resMap["published"] != false || resMap["activeClients"] != float64(0) {
		t.Fatalf("expected published=false when no subscriber: %#v", resMap)
	}

	// 2. Active subscriber receives command; other user does not.
	sub1 := bridge.SubscribeStream("u1", "c-mp", "")
	defer sub1.Cancel()
	ch := sub1.Commands
	subOther := bridge.SubscribeStream("u2", "c-mp", "")
	defer subOther.Cancel()
	otherCh := subOther.Commands

	res, err = reg.Execute(Request{
		Op:     "canvas.ui.control",
		UserID: "u1",
		Caller: Caller{Kind: CallerAssistant, Scope: allowAllScope{}},
		Params: json.RawMessage(`{"canvasId":"c-mp","action":"seek_timeline","timeMs":7200,"play":true}`),
	})
	if err != nil {
		t.Fatalf("seek_timeline failed: %v", err)
	}
	resMap = res.Result.(map[string]any)
	if resMap["published"] != true || resMap["activeClients"] != float64(1) {
		t.Fatalf("expected published=true activeClients=1: %#v", resMap)
	}
	select {
	case cmd := <-ch:
		if cmd.Action != "seek_timeline" || cmd.TimeMs == nil || *cmd.TimeMs != 7200 || cmd.Play == nil || !*cmd.Play {
			t.Fatalf("unexpected UI command payload: %#v", cmd)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for UI command")
	}
	select {
	case leaked := <-otherCh:
		t.Fatalf("cross-user command leak: %#v", leaked)
	default:
	}

	// 3. Rejects missing node, invalid zoom, open_panel("all"), and video-only panels on image nodes.
	_, err = reg.Execute(Request{
		Op:     "canvas.ui.control",
		UserID: "u1",
		Caller: Caller{Kind: CallerExternal},
		Params: json.RawMessage(`{"canvasId":"c-mp","action":"open_panel","panel":"all"}`),
	})
	if err == nil || AsError(err).Reason != "invalid_params" {
		t.Fatalf("expected invalid_params for open_panel(all), got %v", err)
	}
	_, err = reg.Execute(Request{
		Op:     "canvas.ui.control",
		UserID: "u1",
		Caller: Caller{Kind: CallerExternal},
		Params: json.RawMessage(`{"canvasId":"c-mp","action":"open_panel","panel":"subtitle_erase","nodeId":"img-1"}`),
	})
	if err == nil || AsError(err).Reason != "invalid_node_type" {
		t.Fatalf("expected invalid_node_type for subtitle_erase on image node, got %v", err)
	}
	_, err = reg.Execute(Request{
		Op:     "canvas.ui.control",
		UserID: "u1",
		Caller: Caller{Kind: CallerExternal},
		Params: json.RawMessage(`{"canvasId":"c-mp","action":"set_zoom","scale":9.5}`),
	})
	if err == nil || AsError(err).Reason != "invalid_params" {
		t.Fatalf("expected invalid_params for out-of-range zoom, got %v", err)
	}
}

func TestOperationsWritePublishesCanvasRevisionPostCommitAndSkipsReplay(t *testing.T) {
	reg, _, _, bridge, _ := setupMediaProcessTestEnv(t)

	sub := bridge.SubscribeStream("u1", "c-mp", "desktop-win-a")
	defer sub.Cancel()

	params := json.RawMessage(`{"canvasId":"c-mp","expectedRevision":3,"document":{"title":"MCP 即时推送画布"}}`)
	res, err := reg.Execute(Request{
		Op:     "canvas.document.commit",
		OpID:   "doc-publish-1",
		UserID: "u1",
		Caller: Caller{Kind: CallerExternal},
		Params: params,
	})
	if err != nil {
		t.Fatalf("canvas.document.commit failed: %v", err)
	}
	if res.Revision != 4 {
		t.Fatalf("expected revision 4, got %d", res.Revision)
	}
	select {
	case <-sub.Revisions:
		if got := sub.LatestRev(); got != 4 {
			t.Fatalf("expected published revision 4, got %d", got)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for post-commit revision publish")
	}

	// Replaying the same opId must NOT emit a duplicate notification.
	replay, err := reg.Execute(Request{
		Op:     "canvas.document.commit",
		OpID:   "doc-publish-1",
		UserID: "u1",
		Caller: Caller{Kind: CallerExternal},
		Params: params,
	})
	if err != nil || !replay.Replayed {
		t.Fatalf("expected idempotent replay, got replay=%+v err=%v", replay, err)
	}
	select {
	case <-sub.Revisions:
		t.Fatal("idempotent replay must not re-publish revision notification")
	default:
	}

	// A new subscription with the same clientID supersedes the old one cleanly.
	sub2 := bridge.SubscribeStream("u1", "c-other", "desktop-win-a")
	defer sub2.Cancel()
	select {
	case <-sub.Superseded:
	case <-time.After(time.Second):
		t.Fatal("expected previous subscription for desktop-win-a to be superseded")
	}
	if delivered := bridge.PublishRevision("u1", "c-mp", 5); delivered != 0 {
		t.Fatalf("expected superseded c-mp subscription to be removed, delivered=%d", delivered)
	}
	if delivered := bridge.PublishRevision("u1", "c-other", 1); delivered != 1 {
		t.Fatalf("expected replacement c-other subscription active, delivered=%d", delivered)
	}
}

func TestCanvasUIControlImagePanelsAndLiveAgentActivityBroadcast(t *testing.T) {
	reg, _, _, bridge, _ := setupMediaProcessTestEnv(t)

	sub := bridge.SubscribeStream("u1", "c-mp", "desktop-live")
	defer sub.Cancel()

	// 1. Image handoff panels (mask_edit / crop / angle) succeed on image nodes and reject video nodes.
	res, err := reg.Execute(Request{
		Op:     "canvas.ui.control",
		UserID: "u1",
		Caller: Caller{Kind: CallerExternal},
		Params: json.RawMessage(`{"canvasId":"c-mp","action":"open_panel","panel":"mask_edit","nodeId":"img-1"}`),
	})
	if err != nil {
		t.Fatalf("open_panel mask_edit on image node failed: %v", err)
	}
	if published, _ := res.Result.(map[string]any)["published"].(bool); !published {
		t.Fatalf("expected mask_edit command published, got %+v", res.Result)
	}
	select {
	case cmd := <-sub.Commands:
		if cmd.Action != "open_panel" || cmd.Panel != "mask_edit" || cmd.NodeID != "img-1" {
			t.Fatalf("unexpected mask_edit UI command: %+v", cmd)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for mask_edit UI command")
	}

	if _, err := reg.Execute(Request{
		Op:     "canvas.ui.control",
		UserID: "u1",
		Caller: Caller{Kind: CallerExternal},
		Params: json.RawMessage(`{"canvasId":"c-mp","action":"open_panel","panel":"angle","nodeId":"vid-1"}`),
	}); err == nil || AsError(err).Reason != "invalid_node_type" {
		t.Fatalf("expected invalid_node_type for angle on video node, got %v", err)
	}

	// 2. Targeted read operation emits inspect activity with focusNodeIds.
	if _, err := reg.Execute(Request{
		Op:     "canvas.nodes.get",
		UserID: "u1",
		Caller: Caller{Kind: CallerAssistant, ClientLabel: "assistant-host", Scope: allowAllScope{}},
		Params: json.RawMessage(`{"canvasId":"c-mp","nodeIds":["img-1"]}`),
	}); err != nil {
		t.Fatalf("canvas.nodes.get (assistant) failed: %v", err)
	}
	select {
	case activity := <-sub.Activities:
		if activity.ClientLabel != "创作助手" {
			t.Fatalf("built-in assistant ClientLabel = %q, want 创作助手", activity.ClientLabel)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for assistant inspect activity")
	}

	if _, err := reg.Execute(Request{
		Op:     "canvas.nodes.get",
		UserID: "u1",
		Caller: Caller{Kind: CallerExternal, ClientLabel: "Codex"},
		Params: json.RawMessage(`{"canvasId":"c-mp","nodeIds":["img-1"]}`),
	}); err != nil {
		t.Fatalf("canvas.nodes.get failed: %v", err)
	}
	select {
	case activity := <-sub.Activities:
		if activity.Phase != "inspect" || activity.Op != "canvas.nodes.get" || activity.ClientLabel != "Codex" || len(activity.FocusNodeIDs) != 1 || activity.FocusNodeIDs[0] != "img-1" {
			t.Fatalf("unexpected inspect activity: %+v", activity)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for inspect activity")
	}

	// 3. Canvas write operation emits write activity with focusNodeIds and friendly summary.
	if _, err := reg.Execute(Request{
		Op:     "canvas.node.move",
		OpID:   "move-live-1",
		UserID: "u1",
		Caller: Caller{Kind: CallerExternal, ClientLabel: "Claude Code"},
		Params: json.RawMessage(`{"canvasId":"c-mp","expectedRevision":3,"nodeId":"img-1","position":{"x":420,"y":280}}`),
	}); err != nil {
		t.Fatalf("canvas.node.move failed: %v", err)
	}
	select {
	case activity := <-sub.Activities:
		if activity.Phase != "write" || activity.Op != "canvas.node.move" || activity.Revision != 4 || len(activity.FocusNodeIDs) != 1 || activity.FocusNodeIDs[0] != "img-1" {
			t.Fatalf("unexpected write activity: %+v", activity)
		}
		if strings.TrimSpace(activity.Summary) == "" || strings.Contains(activity.Summary, "canvas.node.move") {
			t.Fatalf("expected user-friendly Chinese summary, got %q", activity.Summary)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for write activity")
	}

	// 4. Delete operation broadcasts DeletedNodeIDs without putting the deleted node into FocusNodeIDs.
	if _, err := reg.Execute(Request{
		Op:     "canvas.node.delete",
		OpID:   "del-live-1",
		UserID: "u1",
		Caller: Caller{Kind: CallerExternal, ClientLabel: "Claude Code"},
		Params: json.RawMessage(`{"canvasId":"c-mp","expectedRevision":4,"nodeId":"img-1"}`),
	}); err != nil {
		t.Fatalf("canvas.node.delete failed: %v", err)
	}
	select {
	case activity := <-sub.Activities:
		if activity.Op != "canvas.node.delete" || len(activity.DeletedNodeIDs) != 1 || activity.DeletedNodeIDs[0] != "img-1" || len(activity.FocusNodeIDs) != 0 {
			t.Fatalf("delete activity should omit deleted node from FocusNodeIDs: %+v", activity)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for delete activity")
	}
}

type selfHostedStubMediaProcessor struct {
	*stubMediaProcessor
	customUpscaleModes []topaz.Mode
	customEraseCaps    map[string]any
}

func (s *selfHostedStubMediaProcessor) MediaUpscaleCapabilities(ctx context.Context) map[string]any {
	s.upscaleCapUserID = generation.CanonicalCallMeta(ctx).UserID
	return map[string]any{
		"cloudProcessing": true,
		"modes":           s.customUpscaleModes,
	}
}

func (s *selfHostedStubMediaProcessor) EstimateMediaUpscale(_ context.Context, _ string, req topaz.Request) (map[string]any, error) {
	s.upscaleEstimateHit++
	s.lastUpscaleReq = req
	if _, err := topaz.ResolveModelID(req, s.resolveKind(req.ResourceID), s.customUpscaleModes); err != nil {
		return nil, InvalidArg("invalid_upscale_request", err.Error())
	}
	return map[string]any{
		"mediaType":   s.resolveKind(req.ResourceID),
		"reservation": 0.08,
		"currency":    "CNY",
	}, nil
}

func (s *selfHostedStubMediaProcessor) VideoSubtitleEraseCapabilities(context.Context) map[string]any {
	if s.customEraseCaps != nil {
		return s.customEraseCaps
	}
	return s.stubMediaProcessor.VideoSubtitleEraseCapabilities(context.Background())
}

func TestCanvasMediaUpscalePrefersSelfHostedAndInfersMode(t *testing.T) {
	reg, _, baseProc, _, _ := setupMediaProcessTestEnv(t)
	liveModes := topaz.ModesFromUpstream([]topaz.UpstreamModel{
		{ID: "topaz-standard-v2", Label: "Standard V2", MediaType: "image", Mode: "precision"},
		{ID: "seedvr2-beeftv", Label: "SeedVR2 图片超分", MediaType: "image", Mode: "generative", BillingMode: "selfhosted_fixed_cny"},
		{ID: "topaz-proteus", Label: "Proteus", MediaType: "video", Mode: "precision"},
		{ID: "tencent-video-enhance-real", Label: "腾讯画质增强", MediaType: "video", Mode: "precision", BillingMode: "mps_video_seconds"},
		{ID: "flashvsr-plus-beeftv", Label: "FlashVSR+ 视频超分", MediaType: "video", Mode: "generative", BillingMode: "selfhosted_fixed_cny"},
	})
	proc := &selfHostedStubMediaProcessor{
		stubMediaProcessor: baseProc,
		customUpscaleModes: liveModes,
	}
	reg.SetMediaProcessor(proc)

	// 1. Omitting mode & model automatically selects selfhosted_fixed_cny (matching frontend resolveUpscaleModelChoice).
	for _, tc := range []struct {
		name      string
		nodeID    string
		wantMode  string
		wantModel string
	}{
		{"video_auto_selfhosted", "vid-1", "generative", "flashvsr-plus-beeftv"},
		{"image_auto_selfhosted", "img-1", "generative", "seedvr2-beeftv"},
	} {
		params, _ := json.Marshal(map[string]any{
			"canvasId":     "c-mp",
			"nodeId":       tc.nodeID,
			"estimateOnly": true,
			"scale":        2,
		})
		res, err := reg.Execute(Request{
			Op: "canvas.media.upscale", OpID: "op-" + tc.name, UserID: "u1",
			Caller: Caller{Kind: CallerAssistant, Scope: allowAllScope{}}, Params: params,
		})
		if err != nil {
			t.Fatalf("%s failed: %v", tc.name, err)
		}
		resMap := res.Result.(map[string]any)
		if resMap["mode"] != tc.wantMode || resMap["model"] != tc.wantModel {
			t.Fatalf("%s expected (%s, %s), got (%v, %v)", tc.name, tc.wantMode, tc.wantModel, resMap["mode"], resMap["model"])
		}
	}

	// 2. Passing only model without mode infers its real mode from capabilities instead of failing under precision.
	res, err := reg.Execute(Request{
		Op: "canvas.media.upscale", OpID: "op-infer-mode", UserID: "u1",
		Caller: Caller{Kind: CallerAssistant, Scope: allowAllScope{}},
		Params: json.RawMessage(`{"canvasId":"c-mp","nodeId":"vid-1","model":"flashvsr-plus-beeftv","estimateOnly":true,"scale":2}`),
	})
	if err != nil {
		t.Fatalf("model-only inference failed: %v", err)
	}
	resMap := res.Result.(map[string]any)
	if resMap["mode"] != "generative" || resMap["model"] != "flashvsr-plus-beeftv" {
		t.Fatalf("expected inferred (generative, flashvsr-plus-beeftv), got %#v", resMap)
	}

	// 3. Explicit mode=precision still honors precision (preferring mps_video_seconds for video).
	res, err = reg.Execute(Request{
		Op: "canvas.media.upscale", OpID: "op-explicit-precision", UserID: "u1",
		Caller: Caller{Kind: CallerAssistant, Scope: allowAllScope{}},
		Params: json.RawMessage(`{"canvasId":"c-mp","nodeId":"vid-1","mode":"precision","estimateOnly":true,"scale":2}`),
	})
	if err != nil {
		t.Fatalf("explicit precision failed: %v", err)
	}
	resMap = res.Result.(map[string]any)
	if resMap["mode"] != "precision" || resMap["model"] != "tencent-video-enhance-real" {
		t.Fatalf("expected (precision, tencent-video-enhance-real), got %#v", resMap)
	}

	// 4. PrefetchPaidToolQuote resolves the exact same self-hosted model & summary for approval gating.
	reg2, binder, _, _, db := setupMediaProcessTestEnv(t)
	_ = reg2
	preReq := ToolPrecheckRequest{
		CanvasID: "c-mp", SessionID: "sess-1", TurnID: "turn-1",
		OpName: "canvas.media.upscale", CallID: "op-prefetch-selfhosted",
		Params: json.RawMessage(`{"canvasId":"c-mp","nodeId":"vid-1","expectedRevision":3,"scale":2}`),
	}
	PrefetchPaidToolQuote(context.Background(), db, binder, proc, "u1", &preReq)
	if preReq.PrefetchedQuote == nil || preReq.PrefetchedQuote.DenyReason != "" || !strings.Contains(preReq.PrefetchedQuote.Summary, "flashvsr-plus-beeftv") {
		t.Fatalf("expected prefetch quote summary to bind flashvsr-plus-beeftv, got %#v", preReq.PrefetchedQuote)
	}
}

func TestCanvasVideoSmartEraseWatermarkRegionDefaultsCustomBasic(t *testing.T) {
	reg, _, baseProc, _, _ := setupMediaProcessTestEnv(t)
	proc := &selfHostedStubMediaProcessor{
		stubMediaProcessor: baseProc,
		customEraseCaps: map[string]any{
			"capabilitiesLoaded": true,
			"available":          true,
			"eraseTypes":         []string{"subtitle", "watermark", "privacy"},
			"eraseMethods":       []string{"auto", "custom"},
			"watermarkModels":    []string{"advanced", "basic"},
			"availableModels":    []string{generation.SubtitleEraseModelName, generation.WatermarkEraseModelName, generation.PrivacyProtectModelName},
		},
	}
	reg.SetMediaProcessor(proc)

	// 1. Supplying region without eraseMethod/watermarkModel infers custom + basic (avoiding auto silent-no-op & advanced default).
	res, err := reg.Execute(Request{
		Op: "canvas.video.smart_erase", OpID: "op-wm-region-auto", UserID: "u1",
		Caller: Caller{Kind: CallerAssistant, Scope: allowAllScope{}},
		Params: json.RawMessage(`{"canvasId":"c-mp","nodeId":"vid-1","eraseType":"watermark","region":{"x":0.66,"y":0.02,"width":0.32,"height":0.10},"estimateOnly":true}`),
	})
	if err != nil {
		t.Fatalf("watermark custom estimate failed: %v", err)
	}
	resMap := res.Result.(map[string]any)
	if resMap["eraseMethod"] != "custom" || resMap["watermarkModel"] != "basic" {
		t.Fatalf("expected eraseMethod=custom & watermarkModel=basic, got %#v", resMap)
	}
	if proc.lastEraseReq.EraseMethod != "custom" || proc.lastEraseReq.WatermarkModel != "basic" || proc.lastEraseReq.Region == nil {
		t.Fatalf("unexpected resolved erase request: %#v", proc.lastEraseReq)
	}

	// 2. When server capabilities only allow advanced, do not force basic.
	proc.customEraseCaps["watermarkModels"] = []string{"advanced"}
	res, err = reg.Execute(Request{
		Op: "canvas.video.smart_erase", OpID: "op-wm-region-adv-only", UserID: "u1",
		Caller: Caller{Kind: CallerAssistant, Scope: allowAllScope{}},
		Params: json.RawMessage(`{"canvasId":"c-mp","nodeId":"vid-1","eraseType":"watermark","region":{"x":0.66,"y":0.02,"width":0.32,"height":0.10},"estimateOnly":true}`),
	})
	if err != nil {
		t.Fatalf("watermark advanced-only estimate failed: %v", err)
	}
	resMap = res.Result.(map[string]any)
	if resMap["eraseMethod"] != "custom" || resMap["watermarkModel"] != "advanced" {
		t.Fatalf("expected fallback watermarkModel=advanced when basic unavailable, got %#v", resMap)
	}

	// 3. PrefetchPaidToolQuote uses the same region->custom+basic normalization for approval gating.
	proc.customEraseCaps["watermarkModels"] = []string{"advanced", "basic"}
	_, binder, _, _, db := setupMediaProcessTestEnv(t)
	preReq := ToolPrecheckRequest{
		CanvasID: "c-mp", SessionID: "sess-1", TurnID: "turn-1",
		OpName: "canvas.video.smart_erase", CallID: "op-prefetch-wm-custom",
		Params: json.RawMessage(`{"canvasId":"c-mp","nodeId":"vid-1","expectedRevision":3,"eraseType":"watermark","region":{"x":0.66,"y":0.02,"width":0.32,"height":0.10}}`),
	}
	PrefetchPaidToolQuote(context.Background(), db, binder, proc, "u1", &preReq)
	if preReq.PrefetchedQuote == nil || preReq.PrefetchedQuote.DenyReason != "" || proc.lastEraseReq.EraseMethod != "custom" || proc.lastEraseReq.WatermarkModel != "basic" {
		t.Fatalf("expected prefetch quote to resolve custom+basic, quote=%#v req=%#v", preReq.PrefetchedQuote, proc.lastEraseReq)
	}
}
