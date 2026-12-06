package task

import (
	"context"
	"errors"
	"testing"
	"time"

	"infinite-canvas/backend/internal/beeftv"
	"infinite-canvas/backend/internal/generation"
	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/modelcatalog"
	"infinite-canvas/backend/internal/repository"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
)

func TestExecuteRouteAttemptLoopRetriesUnbilledBusyErrorWithRealRepoAttempt(t *testing.T) {
	prevBase := managedBusyRetryBaseDelay
	managedBusyRetryBaseDelay = 5 * time.Millisecond
	defer func() { managedBusyRetryBaseDelay = prevBase }()

	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&model.Task{}, &model.RouteAttempt{}, &model.IDSequence{}, &model.ImageSubmission{}); err != nil {
		t.Fatal(err)
	}
	repo := repository.New(db)

	billing := "refunded"
	usage := "failed"
	leaseExp := time.Now().Add(time.Minute)
	task := &model.Task{
		ID:                "vid-task-real-1",
		UserID:            "owner",
		Type:              "canvas_video",
		Status:            model.TaskStatusRunning,
		LeaseOwner:        "worker-1",
		LeaseExpiresAt:    &leaseExp,
		RouteRun:          1,
		ProviderRequestID: "upstream_attempt_1",
		BeefBillingState:  &billing,
		BeefUsageState:    &usage,
	}
	if err := db.Create(task).Error; err != nil {
		t.Fatal(err)
	}
	attempt1ID, err := repo.NextPrefixedID("ATTEMPT")
	if err != nil {
		t.Fatal(err)
	}
	attempt1 := &model.RouteAttempt{
		ID:            attempt1ID,
		TaskID:        task.ID,
		RouteRun:      1,
		AttemptNumber: 1,
		Status:        "selected",
		DispatchState: "not_sent",
		StartedAt:     time.Now(),
	}
	if err := repo.CreateRouteAttempt(attempt1); err != nil {
		t.Fatal(err)
	}

	zero := int64(0)
	busyErr := &beeftv.MediaTaskError{
		Code:         "media_generation_failed",
		Category:     "upstream",
		Reason:       "queue_full",
		Message:      "当前视频生成通道繁忙，本次未扣费",
		BillingState: "refunded",
		UsageState:   "failed",
		ChargedQuota: &zero,
	}

	type subKeyCtx struct{}
	var seenKeys []string
	var seenProviderIDs []string
	var logs []string
	calls := 0
	resolveManaged := func(model.Task) (generation.Config, bool) {
		return generation.Config{CredentialRef: beeftv.CredentialRef}, true
	}

	res, err := ExecuteRouteAttemptLoop(context.Background(), RouteExecuteDeps{
		MarkDispatching: func(a *model.RouteAttempt) error {
			return repo.MarkRouteAttemptDispatching(a.ID)
		},
		WithSubKey: func(ctx context.Context, a *model.RouteAttempt) context.Context {
			return context.WithValue(ctx, subKeyCtx{}, a.ID)
		},
		Process: func(ctx context.Context, tk model.Task) (map[string]interface{}, []map[string]interface{}, error) {
			calls++
			seenKeys = append(seenKeys, ctx.Value(subKeyCtx{}).(string))
			seenProviderIDs = append(seenProviderIDs, tk.ProviderRequestID)
			if calls == 1 {
				return nil, nil, busyErr
			}
			return map[string]interface{}{"video": "ok"}, nil, nil
		},
		RefreshState: func(tk *model.Task) error {
			latest, loadErr := repo.Task(tk.ID)
			if loadErr != nil {
				return loadErr
			}
			*tk = *latest
			return nil
		},
		FinishAttempt: func(a *model.RouteAttempt, tk *model.Task, taskErr error) {
			generation.FinishTaskRouteAttempt(repo, repo, a, tk, taskErr, "")
		},
		NextAfterFailure: func(tk *model.Task, prev *model.RouteAttempt, taskErr error) (*model.RouteAttempt, error) {
			return generation.NextRouteAttemptAfterFailure(repo, nil, nil, modelcatalog.TaskInputCodec{}, resolveManaged, nil, tk, prev, taskErr)
		},
		WriteLog:        func(_, _, _, msg, _ string) error { logs = append(logs, msg); return nil },
		IsRecoveryErr:   func(error) bool { return false },
		IsVODParamErr:   func(error) bool { return false },
		IsImageThrottle: func(error) bool { return false },
	}, task, attempt1)
	if err != nil {
		t.Fatalf("unexpected state error: %v", err)
	}
	if !res.ProviderSucceeded || res.Err != nil {
		t.Fatalf("expected second attempt to succeed, got %+v", res)
	}
	if calls != 2 || len(seenKeys) != 2 || seenKeys[0] == seenKeys[1] {
		t.Fatalf("expected retry with distinct persisted attempt IDs, calls=%d keys=%v", calls, seenKeys)
	}
	if seenProviderIDs[0] != "upstream_attempt_1" || seenProviderIDs[1] != "" {
		t.Fatalf("expected second attempt to clear stale provider_request_id, got %v", seenProviderIDs)
	}
	attempts, err := repo.RouteAttempts(task.ID, 1)
	if err != nil {
		t.Fatal(err)
	}
	if len(attempts) != 2 {
		t.Fatalf("expected 2 persisted route attempts, got %d", len(attempts))
	}
	if len(logs) < 2 {
		t.Fatalf("expected retry backoff and dispatch logs, got %v", logs)
	}
}

func TestExecuteRouteAttemptLoopStopsOnCancelOrDeadlineDuringBusyBackoff(t *testing.T) {
	prevBase := managedBusyRetryBaseDelay
	managedBusyRetryBaseDelay = 200 * time.Millisecond
	defer func() { managedBusyRetryBaseDelay = prevBase }()

	zero := int64(0)
	busyErr := &beeftv.MediaTaskError{
		Code:         "media_generation_failed",
		Category:     "upstream",
		Reason:       "queue_full",
		BillingState: "refunded",
		UsageState:   "failed",
		ChargedQuota: &zero,
	}

	t.Run("deadline exceeded preserves busy error", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
		defer cancel()
		nextCalled := false
		task := &model.Task{ID: "vid-task-deadline", UserID: "owner", Type: "canvas_video", RouteRun: 1}
		attempt1 := &model.RouteAttempt{ID: "ATTEMPT_1", TaskID: task.ID, RouteRun: 1, AttemptNumber: 1}
		res, err := ExecuteRouteAttemptLoop(ctx, RouteExecuteDeps{
			MarkDispatching:  func(*model.RouteAttempt) error { return nil },
			Process:          func(context.Context, model.Task) (map[string]interface{}, []map[string]interface{}, error) { return nil, nil, busyErr },
			RefreshState:     func(*model.Task) error { return nil },
			FinishAttempt:    func(*model.RouteAttempt, *model.Task, error) {},
			NextAfterFailure: func(*model.Task, *model.RouteAttempt, error) (*model.RouteAttempt, error) { nextCalled = true; return nil, nil },
			WriteLog:         func(_, _, _, _, _ string) error { return nil },
			IsRecoveryErr:    func(error) bool { return false },
			IsVODParamErr:    func(error) bool { return false },
			IsImageThrottle:  func(error) bool { return false },
		}, task, attempt1)
		if err != nil {
			t.Fatalf("unexpected state error: %v", err)
		}
		if res.ProviderSucceeded || !errors.Is(res.Err, busyErr) || nextCalled {
			t.Fatalf("expected busyErr without retry, got res=%+v nextCalled=%v", res, nextCalled)
		}
	})

	t.Run("explicit cancel returns context.Canceled", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		go func() {
			time.Sleep(20 * time.Millisecond)
			cancel()
		}()
		nextCalled := false
		task := &model.Task{ID: "vid-task-cancel", UserID: "owner", Type: "canvas_video", RouteRun: 1}
		attempt1 := &model.RouteAttempt{ID: "ATTEMPT_1", TaskID: task.ID, RouteRun: 1, AttemptNumber: 1}
		res, err := ExecuteRouteAttemptLoop(ctx, RouteExecuteDeps{
			MarkDispatching:  func(*model.RouteAttempt) error { return nil },
			Process:          func(context.Context, model.Task) (map[string]interface{}, []map[string]interface{}, error) { return nil, nil, busyErr },
			RefreshState:     func(*model.Task) error { return nil },
			FinishAttempt:    func(*model.RouteAttempt, *model.Task, error) {},
			NextAfterFailure: func(*model.Task, *model.RouteAttempt, error) (*model.RouteAttempt, error) { nextCalled = true; return nil, nil },
			WriteLog:         func(_, _, _, _, _ string) error { return nil },
			IsRecoveryErr:    func(error) bool { return false },
			IsVODParamErr:    func(error) bool { return false },
			IsImageThrottle:  func(error) bool { return false },
		}, task, attempt1)
		if err != nil {
			t.Fatalf("unexpected state error: %v", err)
		}
		if res.ProviderSucceeded || !errors.Is(res.Err, context.Canceled) || nextCalled {
			t.Fatalf("expected context.Canceled without retry, got res=%+v nextCalled=%v", res, nextCalled)
		}
	})
}
