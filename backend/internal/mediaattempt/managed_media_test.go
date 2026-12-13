package mediaattempt

import (
	"context"
	"encoding/json"
	"infinite-canvas/backend/internal/beeftv"
	"infinite-canvas/backend/internal/database"
	"infinite-canvas/backend/internal/generation"
	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/repository"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

func TestManagedMediaActiveStageAndObserveTiming(t *testing.T) {
	t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "true")
	db, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "test.db")),
		&gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	if err := database.MigrateLocalSchema(db); err != nil {
		t.Fatalf("migrate schema: %v", err)
	}
	repo := repository.New(db)

	now := time.Now()
	leaseExp := now.Add(5 * time.Minute)
	task := model.Task{
		ID:             "task-sub-erase",
		UserID:         "u1",
		Type:           "canvas_video",
		Operation:      "media.video.subtitle_erase",
		Status:         model.TaskStatusRunning,
		Stage:          "正在连接上游",
		LeaseOwner:     "worker-1",
		LeaseExpiresAt: &leaseExp,
		CreatedAt:      now,
		UpdatedAt:      now,
	}
	if err := db.Create(&task).Error; err != nil {
		t.Fatalf("create task: %v", err)
	}

	port := managedMediaPort{service: &Service{repo: repo}}
	ctx := context.WithValue(context.Background(), TaskContext{}, task)
	port.Project(ctx, beeftv.MediaTask{TaskID: "remote-1", MediaType: "video", Status: "in_progress"})

	stored, err := repo.Task(task.ID)
	if err != nil || stored == nil {
		t.Fatalf("load task: %v", err)
	}
	if stored.Stage != "正在消除视频字幕" {
		t.Fatalf("expected stage 正在消除视频字幕, got %q", stored.Stage)
	}

	// Once stage advances further (e.g., 正在取回生成结果), subsequent polls must not overwrite it back.
	if err := repo.UpdateTaskStageForLease(task.ID, task.LeaseOwner, "正在取回生成结果"); err != nil {
		t.Fatalf("advance stage: %v", err)
	}
	port.Project(ctx, beeftv.MediaTask{TaskID: "remote-1", MediaType: "video", Status: "in_progress"})
	stored, err = repo.Task(task.ID)
	if err != nil || stored.Stage != "正在取回生成结果" {
		t.Fatalf("expected stage 正在取回生成结果 preserved, got %q (err=%v)", stored.Stage, err)
	}

	// Legacy subtitle-erase tasks with empty Operation but InputJSON subtitleErase also map to 正在消除视频字幕.
	legacyTask := model.Task{
		ID:             "task-sub-erase-legacy",
		UserID:         "u1",
		Type:           "canvas_video",
		Status:         model.TaskStatusRunning,
		Stage:          "正在连接上游",
		InputJSON:      `{"mode":"video","subtitleErase":{"eraseMethod":"auto"}}`,
		LeaseOwner:     "worker-1",
		LeaseExpiresAt: &leaseExp,
		CreatedAt:      now,
		UpdatedAt:      now,
	}
	if err := db.Create(&legacyTask).Error; err != nil {
		t.Fatalf("create legacy task: %v", err)
	}
	port.Project(context.WithValue(context.Background(), TaskContext{}, legacyTask), beeftv.MediaTask{TaskID: "remote-legacy", MediaType: "video", Status: "in_progress"})
	storedLegacy, err := repo.Task(legacyTask.ID)
	if err != nil || storedLegacy == nil || storedLegacy.Stage != "正在消除视频字幕" {
		t.Fatalf("expected legacy task stage 正在消除视频字幕, got %+v (err=%v)", storedLegacy, err)
	}

	// Verify MediaClient.Observe receives pre-flight startedAt so durationMs > 0.
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(25 * time.Millisecond)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(beeftv.MediaTask{
			TaskRef:   "remote-1",
			MediaType: "video",
			Status:    "in_progress",
			Outputs:   []beeftv.MediaOutput{},
		})
	}))
	defer server.Close()

	var observedElapsed time.Duration
	client := &beeftv.MediaClient{
		BaseURL:       server.URL,
		APIKey:        "test-key",
		AllowHTTPTest: true,
		Client:        server.Client(),
		Observe: func(_ *http.Request, _ *http.Response, _ []byte, startedAt time.Time, _ error) {
			observedElapsed = time.Since(startedAt)
		},
	}
	if _, err := client.Query(context.Background(), "remote-1", "video"); err != nil {
		t.Fatalf("Query: %v", err)
	}
	if observedElapsed < 20*time.Millisecond {
		t.Fatalf("expected observedElapsed >= 20ms, got %v", observedElapsed)
	}
}

func TestUserConcurrencyLimitDoesNotDeferImageRecoveryWhileBare429Does(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "test.db")),
		&gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	if err := database.MigrateLocalSchema(db); err != nil {
		t.Fatalf("migrate schema: %v", err)
	}
	repo := repository.New(db)
	now := time.Now()
	task := model.Task{
		ID:        "task-img-concurrency",
		UserID:    "u1",
		Type:      "canvas_image",
		Status:    model.TaskStatusRunning,
		CreatedAt: now,
		UpdatedAt: now,
	}
	if err := db.Create(&task).Error; err != nil {
		t.Fatalf("create task: %v", err)
	}
	attempt := model.RouteAttempt{
		ID:            "attempt-img-1",
		TaskID:        task.ID,
		RouteRun:      1,
		AttemptNumber: 1,
		ChannelID:     beeftv.ChannelID,
		Status:        "running",
		StartedAt:     now,
	}
	if err := db.Create(&attempt).Error; err != nil {
		t.Fatalf("create attempt: %v", err)
	}
	sub := model.ImageSubmission{
		AttemptID: attempt.ID,
		TaskID:    task.ID,
		UserID:    task.UserID,
		SendCount: 1,
		CreatedAt: now,
	}
	if err := db.Create(&sub).Error; err != nil {
		t.Fatalf("create image submission: %v", err)
	}

	svc := &Service{repo: repo}
	concurrencyErr := &beeftv.MediaHTTPError{
		StatusCode: http.StatusTooManyRequests,
		LimitScope: "relay-user",
		TaskError: beeftv.MediaTaskError{
			Code:     "user_concurrency_limit_reached",
			Category: "rate_limit",
			Message:  "当前账号最多允许 50 个并发请求，请稍后重试",
		},
	}
	if !ImageTaskEnded(concurrencyErr) {
		t.Fatalf("expected ImageTaskEnded=true for user_concurrency_limit_reached")
	}
	if svc.ShouldDeferImageRecovery(task, concurrencyErr, false) {
		t.Fatalf("user_concurrency_limit_reached must not defer image recovery into GET 404 loop")
	}

	bare429 := &beeftv.MediaHTTPError{
		StatusCode: http.StatusTooManyRequests,
		Body:       `{"error":{"message":"rate limited"}}`,
	}
	if ImageTaskEnded(bare429) {
		t.Fatalf("expected ImageTaskEnded=false for bare 429")
	}
	if !svc.ShouldDeferImageRecovery(task, bare429, false) {
		t.Fatalf("bare 429 must still defer managed image recovery to protect billing safety")
	}

	for _, code := range []string{"external_api_concurrency_limit_reached", "external_api_ipm_limit_reached", "external_api_rpm_limit_reached"} {
		limitErr := &beeftv.MediaHTTPError{
			StatusCode: http.StatusTooManyRequests,
			TaskError:  beeftv.MediaTaskError{Code: code, Category: "rate_limit", Message: "limit reached"},
		}
		if !ImageTaskEnded(limitErr) {
			t.Fatalf("expected ImageTaskEnded=true for %s", code)
		}
		if svc.ShouldDeferImageRecovery(task, limitErr, false) {
			t.Fatalf("%s must not defer image recovery into GET 404 loop", code)
		}
	}

	// Non-managed/BYOK image 429 concurrency retry accepts ONLY proven pre-handler BeefTV
	// concurrency signals carrying no job/task id, never arbitrary upstream concurrency codes.
	for _, positive := range []generation.HTTPError{
		{
			StatusCode: http.StatusTooManyRequests,
			Body:       `{"error":{"code":"external_api_concurrency_limit_reached","message":"外部 API Key 已达到并发上限，请稍后重试"}}`,
		},
		{
			StatusCode: http.StatusTooManyRequests,
			Body:       `{"error":{"code":"user_concurrency_limit_reached","message":"当前账号已达到并发上限，请稍后重试"}}`,
		},
		{
			StatusCode: http.StatusTooManyRequests,
			Body:       `{"error":{"code":"","message":"外部 API Key 已达到并发上限，请稍后重试"}}`,
			LimitScope: "external-api-concurrency",
		},
	} {
		if !DefiniteImageThrottle(positive) {
			t.Fatalf("expected DefiniteImageThrottle=true for proven pre-handler BeefTV concurrency 429: %+v", positive)
		}
	}
	for _, negative := range []generation.HTTPError{
		{
			StatusCode: http.StatusTooManyRequests,
			Body:       `{"error":{"code":"InflightBatchsizeExceeded","message":"too many inflight requests"}}`,
		},
		{
			StatusCode: http.StatusTooManyRequests,
			Body:       `{"error":{"code":"media_request_capacity_exceeded","message":"capacity exceeded"}}`,
		},
		{
			StatusCode: http.StatusTooManyRequests,
			Body:       `{"task_id":"job-123","error":{"code":"external_api_concurrency_limit_reached","message":"limit reached"}}`,
		},
	} {
		if DefiniteImageThrottle(negative) {
			t.Fatalf("expected DefiniteImageThrottle=false for unproven/job-bearing concurrency 429: %+v", negative)
		}
	}
}
