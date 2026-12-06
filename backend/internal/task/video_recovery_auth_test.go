package task

import (
	"context"
	"net/http"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"

	"infinite-canvas/backend/internal/beeftv"
	"infinite-canvas/backend/internal/database"
	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/repository"
)

func TestRecoverFailedVideoAuthErrorKeepsRetrievableAndBacksOff15Min(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "test.db")), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatal(err)
	}
	if err := database.MigrateLocalSchema(db); err != nil {
		t.Fatal(err)
	}
	repo := repository.New(db)
	task := model.Task{
		ID:        "task-video-auth-backoff",
		UserID:    "u1",
		Type:      "canvas_video",
		Status:    model.TaskStatusFailed,
		Stage:     "submission_unknown",
		RouteRun:  1,
		CreatedAt: time.Now(),
	}
	if err := db.Create(&task).Error; err != nil {
		t.Fatal(err)
	}

	var queries atomic.Int32
	before := time.Now()
	err = RecoverFailedVideo(
		context.Background(),
		repo,
		func(*model.Task) {},
		func(context.Context, model.Task) (bool, error) { return true, nil },
		func(model.Task, time.Time) bool { return false },
		func(*model.Task, string) { t.Fatal("must not record missing") },
		func(*model.Task, string) { t.Fatal("must not record unrecoverable") },
		func(context.Context, *model.Task, string) (*ProviderTaskQueryResult, error) {
			queries.Add(1)
			return nil, &beeftv.MediaTaskAuthError{StatusCode: http.StatusUnauthorized}
		},
		func(model.Task) time.Duration { return 15 * time.Second },
		func(target *model.Task, claimUserID string, fn func(*model.Task) error) error {
			return WithFailedVideoRecoveryLease(repo, func() string { return "lease-1" }, target, claimUserID, fn)
		},
		task,
	)
	if !beeftv.IsMediaTaskAuthError(err) || queries.Load() != 1 {
		t.Fatalf("expected 1 query returning MediaTaskAuthError, got queries=%d err=%v", queries.Load(), err)
	}
	stored, loadErr := repo.Task(task.ID)
	if loadErr != nil {
		t.Fatal(loadErr)
	}
	if stored.RecoveryOutcome != nil {
		t.Fatalf("expected nil RecoveryOutcome (stay retrievable), got %q", *stored.RecoveryOutcome)
	}
	if stored.NextPollAt == nil || stored.NextPollAt.Sub(before) < 14*time.Minute {
		t.Fatalf("expected >=15m auth backoff (not 15s hot poll), got NextPollAt=%v", stored.NextPollAt)
	}
	// Verify FailedVideosForRecovery will NOT immediately re-select this task for background polling.
	candidates, err := repo.FailedVideosForRecovery("", 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(candidates) != 0 {
		t.Fatalf("expected 0 immediate background recovery candidates after 401 backoff, got %d", len(candidates))
	}
}

func TestPersistedFailureViewPreservesManagedAuthEmailAttribution(t *testing.T) {
	authErr := &beeftv.MediaTaskAuthError{
		StatusCode:          http.StatusUnauthorized,
		TaskAccountEmail:    "alice@example.com",
		CurrentAccountEmail: "bob@example.com",
	}
	msg := authErr.Error()
	gotMsg, gotCode := PersistedFailureView(msg, "submission_unknown", "submission_uncertain")
	if gotMsg != msg || gotCode != "submission_uncertain" {
		t.Fatalf("PersistedFailureView overwrote email attribution: msg=%q code=%q", gotMsg, gotCode)
	}
	out := TaskForOutput(model.Task{
		ID:        "task-auth-out",
		Status:    model.TaskStatusFailed,
		Stage:     "submission_unknown",
		Error:     msg,
		ErrorCode: "submission_uncertain",
	})
	if out.Error != msg || out.ErrorCode != "submission_uncertain" {
		t.Fatalf("TaskForOutput overwrote email attribution: err=%q code=%q", out.Error, out.ErrorCode)
	}
	sum := SummaryForOutput(model.Task{
		ID:        "task-auth-out",
		Status:    model.TaskStatusFailed,
		Stage:     "submission_unknown",
		Error:     msg,
		ErrorCode: "submission_uncertain",
	})
	if sum.Error != msg || sum.ErrorCode != "submission_uncertain" {
		t.Fatalf("SummaryForOutput overwrote email attribution: err=%q code=%q", sum.Error, sum.ErrorCode)
	}
	// Arbitrary unauthored legacy submission_unknown strings still sanitize to generic copy.
	sanitized, code := PersistedFailureView("Post https://api.example/v1: TLS handshake timeout", "submission_unknown", "submission_uncertain")
	if sanitized == "Post https://api.example/v1: TLS handshake timeout" || code != "submission_uncertain" {
		t.Fatalf("raw legacy submission_unknown was not sanitized: msg=%q code=%q", sanitized, code)
	}
}
