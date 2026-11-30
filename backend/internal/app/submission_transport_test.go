package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"

	"infinite-canvas/backend/internal/beeftv"
	"infinite-canvas/backend/internal/generation"
	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/platform"
)

func runningVideoTaskFixture(t *testing.T) (*Service, model.Task) {
	t.Helper()
	s, db := newTimelineTaskTestService(t)
	s.coordinator = platform.NewLocalCoordinator()
	expires := time.Now().Add(time.Hour)
	task := model.Task{
		ID:             "paid-video-task",
		UserID:         "user",
		Type:           "canvas_video",
		Status:         model.TaskStatusRunning,
		LeaseOwner:     "owner",
		LeaseExpiresAt: &expires,
		InputJSON:      `{"mode":"video"}`,
	}
	if err := db.Create(&task).Error; err != nil {
		t.Fatal(err)
	}
	return s, task
}

func TestRejectedModelSubmissionSurvivesPersistenceWithoutRetryLock(t *testing.T) {
	s, task := runningVideoTaskFixture(t)
	cause := generation.UncertainVideoSubmission(context.Background(), generation.HTTPError{
		StatusCode: http.StatusServiceUnavailable,
		Body:       `{"error":{"code":"model_not_found","message":"分组 企业 下模型 grok-imagine-video-1.5 无可用渠道（distributor）"}}`,
	})
	_ = s.terminalCoordinator().HandleExecutionFailure(&task, cause, false, false)
	stored, err := s.repo.Task(task.ID)
	if err != nil {
		t.Fatal(err)
	}
	if stored.Status != model.TaskStatusFailed || stored.Stage == "submission_unknown" || persistedFailureBlocksRetry(stored.Error, stored.Stage, stored.ErrorCode) {
		t.Fatalf("explicit rejection remained uncertain: %+v", stored)
	}
	if code := taskForOutput(*stored).ErrorCode; code != "provider_unavailable" {
		t.Fatalf("code = %q", code)
	}
}

func TestUnsentVideoFailureSurvivesPersistenceWithoutRetryLock(t *testing.T) {
	s, task := runningVideoTaskFixture(t)
	task.FailureDiagnostics = &model.TaskFailureDiagnostics{Requests: []model.TaskRequestEvidence{{
		Operation: "submit", Method: "POST", Outcome: "not_dispatched", TransportPhase: "tls", TransportRoute: "direct",
	}}}
	cause := generation.UncertainVideoSubmission(context.Background(), generation.RequestNotSentError{Cause: context.DeadlineExceeded})
	if err := s.terminalCoordinator().HandleExecutionFailure(&task, cause, false, false); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
	stored, err := s.repo.Task(task.ID)
	if err != nil {
		t.Fatal(err)
	}
	if stored.Stage == "submission_unknown" || persistedFailureBlocksRetry(stored.Error, stored.Stage, stored.ErrorCode) {
		t.Fatalf("unsent task remained locked: %+v", stored)
	}
	for _, code := range []string{taskSummaryForOutput(*stored).ErrorCode, taskForOutput(*stored).ErrorCode} {
		if code != "request_not_sent" {
			t.Fatalf("restored code = %q", code)
		}
	}
	d := taskSummaryForOutput(*stored).FailureDiagnostics
	if d == nil || len(d.Requests) != 1 || d.Requests[0].TransportPhase != "tls" || d.Requests[0].TransportRoute != "direct" {
		t.Fatalf("transport evidence lost: %+v", d)
	}
}

func TestLegacyUnknownSubmissionStillRequiresProof(t *testing.T) {
	// A legacy error string does not tell us whether a previous redirect or
	// attempt reached the service. Do not unlock it merely by matching TLS text.
	if !persistedFailureBlocksRetry("Post: net/http: TLS handshake timeout", "submission_unknown", "") {
		t.Fatal("legacy task unlocked without transport evidence")
	}
}

func TestDirectVideoTaskManualRetryExecutesNewRouteRunWithRefreshedManagedCredential(t *testing.T) {
	s, db, _, _ := creationTestService(t)
	if err := s.SaveLocalModelConfig([]byte(`{"channels":[{"id":"beeftv","baseUrl":"https://beeftv.cn","apiKey":"new-official-key"}]}`)); err != nil {
		t.Fatal(err)
	}
	oldInput := map[string]any{
		"mode": "video",
		"config": map[string]any{
			"credentialRef": beeftv.CredentialRef,
			"baseUrl":       beeftv.LegacyProductionOrigin,
			"apiKey":        "old-revoked-key",
			"model":         "seedance-2.0-fast",
			"protocol":      "openai-videos",
		},
	}
	if err := s.protectTaskSecrets(oldInput); err != nil {
		t.Fatal(err)
	}
	encodedInput, err := json.Marshal(oldInput)
	if err != nil {
		t.Fatal(err)
	}
	task := model.Task{
		ID:        "direct-video-retry",
		UserID:    "user",
		Type:      "canvas_video",
		Status:    model.TaskStatusFailed,
		Stage:     "任务失败",
		Error:     "安全证书校验失败，本次请求尚未提交。电脑系统日期或时间可能不准确，请开启自动同步时间后重试。",
		ErrorCode: string(generation.CategoryRequestNotSent),
		Attempts:  1,
		RouteRun:  1,
		Model:     "beeftv::seedance-2.0-fast",
		InputJSON: string(encodedInput),
	}
	if err := db.Create(&task).Error; err != nil {
		t.Fatal(err)
	}

	retried, err := s.RetryTask("user", task.ID)
	if err != nil {
		t.Fatalf("RetryTask failed: %v", err)
	}
	if retried.Status != model.TaskStatusQueued || retried.RouteRun != 2 || retried.Attempts != 0 {
		t.Fatalf("unexpected retried state: status=%s routeRun=%d attempts=%d", retried.Status, retried.RouteRun, retried.Attempts)
	}

	claimed, err := s.repo.ClaimNextTask("worker-retry-test", time.Minute)
	if err != nil || claimed == nil || claimed.ID != task.ID {
		t.Fatalf("ClaimNextTask = %#v err=%v", claimed, err)
	}
	if claimed.Attempts != 1 || claimed.RouteRun != 2 {
		t.Fatalf("unexpected claimed state: attempts=%d routeRun=%d", claimed.Attempts, claimed.RouteRun)
	}
	decrypted, err := s.decryptTaskInputJSON(claimed.InputJSON)
	if err != nil {
		t.Fatal(err)
	}
	var refreshed map[string]any
	if err := json.Unmarshal([]byte(decrypted), &refreshed); err != nil {
		t.Fatal(err)
	}
	cfg, _ := refreshed["config"].(map[string]any)
	if cfg["baseUrl"] != beeftv.ProductionOrigin || cfg["apiKey"] != "new-official-key" {
		t.Fatalf("retry did not refresh managed credentials: %#v", cfg)
	}

	attempt, err := s.beginTaskRouteAttempt(claimed)
	if err != nil || attempt == nil {
		t.Fatalf("direct task retry blocked on new route_run: attempt=%#v err=%v", attempt, err)
	}
	if attempt.RouteRun != 2 || attempt.DispatchState != "not_sent" {
		t.Fatalf("unexpected route attempt: %+v", attempt)
	}

	// Lease-reclaimed direct task without a RouteAttempt record must still fail closed.
	reclaimed := &model.Task{
		ID:        "direct-video-reclaimed",
		UserID:    "user",
		Type:      "canvas_video",
		Status:    model.TaskStatusRunning,
		Attempts:  2,
		RouteRun:  1,
		InputJSON: string(encodedInput),
	}
	if err := db.Create(reclaimed).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := s.beginTaskRouteAttempt(reclaimed); err == nil || !strings.Contains(err.Error(), "缺少提交记录") {
		t.Fatalf("expected reclaimed direct task without receipt to block, got %v", err)
	}

	// Disconnecting BeefTV must block retrying an unsubmitted managed task instead of resurrecting the old key.
	if err := s.SaveLocalModelConfig([]byte(`{"channels":[{"id":"beeftv","baseUrl":"https://beeftv.cn","apiKey":""}]}`)); err != nil {
		t.Fatal(err)
	}
	disconnectedTask := model.Task{
		ID:        "direct-video-retry-disconnected",
		UserID:    "user",
		Type:      "canvas_video",
		Status:    model.TaskStatusFailed,
		Stage:     "任务失败",
		Error:     "安全证书校验失败，本次请求尚未提交。电脑系统日期或时间可能不准确，请开启自动同步时间后重试。",
		ErrorCode: string(generation.CategoryRequestNotSent),
		Attempts:  1,
		RouteRun:  1,
		Model:     "beeftv::seedance-2.0-fast",
		InputJSON: string(encodedInput),
	}
	if err := db.Create(&disconnectedTask).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := s.RetryTask("user", disconnectedTask.ID); err == nil || !strings.Contains(err.Error(), "重新连接") {
		t.Fatalf("expected disconnected BeefTV retry to reject, got %v", err)
	}
}
