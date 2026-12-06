package generation

import (
	"errors"
	"testing"
	"time"

	"infinite-canvas/backend/internal/beeftv"
	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/modelcatalog"
	"infinite-canvas/backend/internal/repository"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
)

func openManagedBusyRetryTestRepo(t *testing.T) (*gorm.DB, *repository.Repository) {
	t.Helper()
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&model.Task{}, &model.RouteAttempt{}, &model.IDSequence{}); err != nil {
		t.Fatal(err)
	}
	return db, repository.New(db)
}

func TestNextRouteAttemptAfterFailureCreatesManagedBusyRetryAndResetsProviderState(t *testing.T) {
	db, repo := openManagedBusyRetryTestRepo(t)

	billing := "refunded"
	usage := "failed"
	leaseExp := time.Now().Add(time.Minute)
	task := &model.Task{
		ID:                "task-busy-1",
		UserID:            "owner",
		Type:              "canvas_video",
		Status:            model.TaskStatusRunning,
		LeaseOwner:        "worker-1",
		LeaseExpiresAt:    &leaseExp,
		RouteRun:          1,
		ProviderRequestID: "task_old_upstream",
		ImageJobID:        "job_old",
		PollStage:         "视频生成中",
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
		Status:        "failed",
		DispatchState: "accepted",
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

	// Managed credential ref must still allow verified refunded zero-charge busy retry.
	resolveManaged := func(model.Task) (Config, bool) { return Config{CredentialRef: beeftv.CredentialRef}, true }
	next, err := NextRouteAttemptAfterFailure(repo, nil, nil, modelcatalog.TaskInputCodec{}, resolveManaged, nil, task, attempt1, busyErr)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if next == nil || next.AttemptNumber != 2 || next.DispatchState != "not_sent" || next.ID == attempt1.ID {
		t.Fatalf("expected fresh attempt #2, got %#v", next)
	}
	if task.ProviderRequestID != "" || task.ImageJobID != "" || task.BeefBillingState != nil {
		t.Fatalf("in-memory task state not reset for retry: %+v", task)
	}
	persisted, err := repo.Task(task.ID)
	if err != nil {
		t.Fatal(err)
	}
	if persisted.ProviderRequestID != "" || persisted.ImageJobID != "" || persisted.BeefBillingState != nil {
		t.Fatalf("persisted task state not reset for retry: %+v", persisted)
	}

	// Settled failure must NOT create a retry attempt.
	settledErr := &beeftv.MediaTaskError{Code: "media_generation_failed", Category: "upstream", Reason: "queue_full", BillingState: "settled", ChargedQuota: &zero}
	if got, err := NextRouteAttemptAfterFailure(repo, nil, nil, modelcatalog.TaskInputCodec{}, resolveManaged, nil, task, next, settledErr); err != nil || got != nil {
		t.Fatalf("settled error must not retry: next=%#v err=%v", got, err)
	}

	// Reaching MaxManagedBusyAttempts stops retries.
	attemptMax := &model.RouteAttempt{ID: "ATTEMPT_MAX", TaskID: task.ID, RouteRun: 1, AttemptNumber: MaxManagedBusyAttempts}
	if got, err := NextRouteAttemptAfterFailure(repo, nil, nil, modelcatalog.TaskInputCodec{}, resolveManaged, nil, task, attemptMax, busyErr); err != nil || got != nil {
		t.Fatalf("attempt at cap must not retry: next=%#v err=%v", got, err)
	}
}

func TestCreateManagedBusyRetryAttemptEnforcesLeaseStatusAndRouteRunFence(t *testing.T) {
	cases := []struct {
		name      string
		mutateRow func(*gorm.DB, string) error
	}{
		{
			name: "cancelled during backoff",
			mutateRow: func(db *gorm.DB, taskID string) error {
				return db.Model(&model.Task{}).Where("id = ?", taskID).Update("status", model.TaskStatusCancelled).Error
			},
		},
		{
			name: "lease stolen by another worker",
			mutateRow: func(db *gorm.DB, taskID string) error {
				return db.Model(&model.Task{}).Where("id = ?", taskID).Update("lease_owner", "worker-2").Error
			},
		},
		{
			name: "lease expired",
			mutateRow: func(db *gorm.DB, taskID string) error {
				expired := time.Now().Add(-time.Minute)
				return db.Model(&model.Task{}).Where("id = ?", taskID).Update("lease_expires_at", &expired).Error
			},
		},
		{
			name: "route_run advanced",
			mutateRow: func(db *gorm.DB, taskID string) error {
				return db.Model(&model.Task{}).Where("id = ?", taskID).Update("route_run", 2).Error
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			db, repo := openManagedBusyRetryTestRepo(t)
			billing := "refunded"
			usage := "failed"
			leaseExp := time.Now().Add(time.Minute)
			task := &model.Task{
				ID:                "task-fence-1",
				UserID:            "owner",
				Type:              "canvas_video",
				Status:            model.TaskStatusRunning,
				LeaseOwner:        "worker-1",
				LeaseExpiresAt:    &leaseExp,
				RouteRun:          1,
				ProviderRequestID: "task_old_upstream",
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
			attempt1 := &model.RouteAttempt{ID: attempt1ID, TaskID: task.ID, RouteRun: 1, AttemptNumber: 1, Status: "failed", DispatchState: "accepted", StartedAt: time.Now()}
			if err := repo.CreateRouteAttempt(attempt1); err != nil {
				t.Fatal(err)
			}
			if err := tc.mutateRow(db, task.ID); err != nil {
				t.Fatal(err)
			}

			zero := int64(0)
			busyErr := &beeftv.MediaTaskError{
				Code:         "media_generation_failed",
				Category:     "upstream",
				Reason:       "queue_full",
				BillingState: "refunded",
				UsageState:   "failed",
				ChargedQuota: &zero,
			}
			resolveManaged := func(model.Task) (Config, bool) { return Config{CredentialRef: beeftv.CredentialRef}, true }
			next, err := NextRouteAttemptAfterFailure(repo, nil, nil, modelcatalog.TaskInputCodec{}, resolveManaged, nil, task, attempt1, busyErr)
			if !errors.Is(err, repository.ErrTaskStateConflict) || next != nil {
				t.Fatalf("expected ErrTaskStateConflict and nil next, got next=%#v err=%v", next, err)
			}
			attempts, err := repo.RouteAttempts(task.ID, 1)
			if err != nil {
				t.Fatal(err)
			}
			if len(attempts) != 1 {
				t.Fatalf("fenced retry must NOT insert a new attempt, got %d attempts", len(attempts))
			}
			persisted, err := repo.Task(task.ID)
			if err != nil {
				t.Fatal(err)
			}
			if persisted.ProviderRequestID != "task_old_upstream" || persisted.BeefBillingState == nil || *persisted.BeefBillingState != "refunded" {
				t.Fatalf("fenced retry must NOT wipe provider/billing fields, got %+v", persisted)
			}
		})
	}
}
