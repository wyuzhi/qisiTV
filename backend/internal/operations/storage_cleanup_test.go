package operations

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"testing"

	"infinite-canvas/backend/internal/kernel"
	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/storagecleanup"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

type stubStorageCleanupHost struct {
	preview        storagecleanup.Preview
	cleanupResult  storagecleanup.CleanupResult
	cleanupErr     error
	lastUserID     string
	lastCategories []string
	cleanupCalls   int
}

func (s *stubStorageCleanupHost) Preview(_ context.Context, userID string) (storagecleanup.Preview, error) {
	s.lastUserID = userID
	return s.preview, nil
}

func (s *stubStorageCleanupHost) Cleanup(_ context.Context, userID string, categories []string) (storagecleanup.CleanupResult, error) {
	s.lastUserID = userID
	s.lastCategories = append([]string(nil), categories...)
	s.cleanupCalls++
	if s.cleanupErr != nil {
		return storagecleanup.CleanupResult{}, s.cleanupErr
	}
	return s.cleanupResult, nil
}

type noopStorageDomain struct{ Domain }

type noopStorageBinder struct{}

func (noopStorageBinder) BindDomain(*gorm.DB) Domain { return noopStorageDomain{} }
func (noopStorageBinder) VerifyOpenAssistantTurnInTx(*gorm.DB, string, string, string) error {
	return nil
}

func openStorageOpsTestRegistry(t *testing.T, host StorageCleanupHost) (*Registry, *gorm.DB) {
	t.Helper()
	db, err := gorm.Open(sqlite.Open("file:"+t.Name()+"?mode=memory&cache=shared"), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&model.AgentOpRecord{}, &model.AssistantTurn{}); err != nil {
		t.Fatal(err)
	}
	reg := NewRegistry(noopStorageBinder{}, NewStore(db))
	RegisterDefaultOps(reg)
	reg.SetStorageCleanupHost(host)
	return reg, db
}

func TestWorkspaceStorageInspectAndCleanupContracts(t *testing.T) {
	host := &stubStorageCleanupHost{
		preview: storagecleanup.Preview{
			TotalWorkspaceBytes:     1000,
			DiskFreeBytes:           9000,
			ReclaimableBytes:        400,
			ProtectionWindowMinutes: 15,
			AutoGCWindowHours:       24,
			Categories: []storagecleanup.CategorySummary{
				{Key: storagecleanup.CategoryUnusedResources, Label: "未引用的媒体文件", FileCount: 2, Bytes: 400, DefaultSelected: true},
			},
		},
		cleanupResult: storagecleanup.CleanupResult{
			FreedBytes:   400,
			RemovedFiles: 2,
		},
	}
	reg, db := openStorageOpsTestRegistry(t, host)

	// 1. Read-only inspect succeeds for external read-only caller.
	res, err := reg.Execute(Request{
		UserID: "u1",
		Op:     "workspace.storage.inspect",
		Caller: Caller{Kind: CallerExternal, ReadOnly: true},
	})
	if err != nil {
		t.Fatalf("inspect error = %v", err)
	}
	outMap, _ := res.Result.(map[string]any)
	if outMap == nil || outMap["preview"] == nil {
		t.Fatalf("unexpected inspect output: %#v", res.Result)
	}

	// 2. Read-only external client is blocked from workspace.storage.cleanup.
	_, err = reg.Execute(Request{
		UserID: "u1",
		Op:     "workspace.storage.cleanup",
		OpID:   "op-ro-1",
		Params: json.RawMessage(`{"categories":["unused_resources"]}`),
		Caller: Caller{Kind: CallerExternal, ReadOnly: true},
	})
	var opErr *Error
	if !errors.As(err, &opErr) || opErr.Code != CodeReadOnly {
		t.Fatalf("read-only cleanup = %v, want CodeReadOnly", err)
	}

	// 3. Built-in assistant MUST obtain single-call owner confirmation before cleanup.
	cleanupParams := json.RawMessage(`{"categories":["temp_files","unused_resources"]}`)
	_, err = reg.Execute(Request{
		UserID:       "u1",
		Op:           "workspace.storage.cleanup",
		OpID:         "call-1",
		TurnID:       "turn-1",
		TurnCanvasID: "canvas-1",
		Params:       cleanupParams,
		Caller:       Caller{Kind: CallerAssistant, Scope: allowAllTestScope{}},
	})
	opErr = nil
	if !errors.As(err, &opErr) || opErr.Code != CodePermissionDenied || opErr.Reason != "approval_required" {
		t.Fatalf("unapproved assistant cleanup = %v, want approval_required", err)
	}
	if host.cleanupCalls != 0 {
		t.Fatalf("unapproved call executed cleanup %d times", host.cleanupCalls)
	}

	// Precheck creates a pending confirmation card, approve it, then execute succeeds.
	precheck, handled, err := evaluateEcosystemPrecheckInTx(db, "u1", ToolPrecheckRequest{
		CanvasID: "canvas-1",
		TurnID:   "turn-1",
		CallID:   "call-1",
		ToolName: "workspace_storage_cleanup",
		OpName:   "workspace.storage.cleanup",
		Params:   cleanupParams,
	})
	if err != nil || !handled || precheck.Decision != "approval_required" {
		t.Fatalf("precheck = (%+v, %v, %v), want approval_required", precheck, handled, err)
	}
	if precheck.Approval == nil || precheck.Summary == "" {
		t.Fatalf("missing approval summary: %+v", precheck)
	}
	precheck.Approval.Status = ToolApprovalStatusApproved
	if err := UpsertToolApprovalInTx(db, "u1", *precheck.Approval); err != nil {
		t.Fatal(err)
	}

	cleanupRes, err := reg.Execute(Request{
		UserID:       "u1",
		Op:           "workspace.storage.cleanup",
		OpID:         "call-1",
		TurnID:       "turn-1",
		TurnCanvasID: "canvas-1",
		Params:       cleanupParams,
		Caller:       Caller{Kind: CallerAssistant, Scope: allowAllTestScope{}},
	})
	if err != nil {
		t.Fatalf("approved assistant cleanup error = %v", err)
	}
	if cleanupRes.Replayed || host.cleanupCalls != 1 {
		t.Fatalf("expected 1 cleanup call, got calls=%d replayed=%v", host.cleanupCalls, cleanupRes.Replayed)
	}
	// Categories are normalized in canonical order.
	if len(host.lastCategories) != 2 || host.lastCategories[0] != storagecleanup.CategoryUnusedResources || host.lastCategories[1] != storagecleanup.CategoryTempFiles {
		t.Fatalf("unexpected normalized categories: %v", host.lastCategories)
	}

	// 4. Conflict 409 propagates cleanly with machine-readable reason.
	host.cleanupErr = &kernel.AppError{
		Status:  http.StatusConflict,
		Code:    http.StatusConflict,
		Reason:  kernel.ErrorReason(storagecleanup.ReasonCloudSyncInProgress),
		Message: "正在进行云同步传输",
	}
	_, err = reg.Execute(Request{
		UserID: "u1",
		Op:     "workspace.storage.cleanup",
		OpID:   "op-ext-conflict",
		Params: json.RawMessage(`{"categories":["temp_files"]}`),
		Caller: Caller{Kind: CallerExternal},
	})
	opErr = nil
	if !errors.As(err, &opErr) || opErr.Code != CodeConflict || opErr.Reason != storagecleanup.ReasonCloudSyncInProgress {
		t.Fatalf("conflict cleanup = %v, want CodeConflict/%s", err, storagecleanup.ReasonCloudSyncInProgress)
	}
}

type allowAllTestScope struct{}

func (allowAllTestScope) Visible(*Op) bool               { return true }
func (allowAllTestScope) Allows(*Op, json.RawMessage) error { return nil }
