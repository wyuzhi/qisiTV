package repository

import (
	"context"
	"errors"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"infinite-canvas/backend/internal/model"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
)

func TestTaskAdmissionWithinCreationTransactionRollsBack(t *testing.T) {
	repo, db := newAdmissionRepo(t)
	pool, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	pool.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = pool.Close() })
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	rollback := errors.New("approval receipt failed")
	err = db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		task := model.Task{ID: "nested", UserID: "user", Type: "canvas_image", Status: model.TaskStatusQueued, InputJSON: `{}`}
		if err := repo.WithTx(tx).CreateTaskWithActiveLimit(&task, 10); err != nil {
			return err
		}
		return rollback
	})
	if !errors.Is(err, rollback) {
		t.Fatalf("nested admission failed: %v", err)
	}
	var count int64
	if err := db.Model(&model.Task{}).Where("id = ?", "nested").Count(&count).Error; err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatal("task escaped failed approval transaction")
	}
}

func newAdmissionRepo(t *testing.T) (*Repository, *gorm.DB) {
	t.Helper()
	db, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "admission.db")+"?_busy_timeout=5000&_journal_mode=WAL&_foreign_keys=on"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(
		&model.Task{}, &model.TaskLog{}, &model.Result{}, &model.TaskTextDelta{},
		&model.Resource{}, &model.UserDailyUploadUsage{}, &model.UserUploadReservation{},
		&model.Asset{}, &model.CanvasProject{},
		&model.AssetRepresentation{}, &model.VoiceProfile{}, &model.ShotArtifact{},
		&model.ArkPrivateAssetBinding{}, &model.ResourceDeletionJob{}, &model.AgentOpRecord{},
	); err != nil {
		t.Fatal(err)
	}
	return New(db), db
}

func seedReadyResource(t *testing.T, db *gorm.DB, id, userID string) model.Resource {
	t.Helper()
	resource := model.Resource{ID: id, UserID: userID, Kind: "image", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "users/" + userID + "/image/" + id + ".png"}
	if err := db.Create(&resource).Error; err != nil {
		t.Fatal(err)
	}
	return resource
}

func mustTaskInputResourceIDs(t *testing.T, input string) []string {
	t.Helper()
	ids, err := taskInputResourceIDs(input)
	if err != nil {
		t.Fatalf("taskInputResourceIDs(%s) err=%v", input, err)
	}
	return ids
}

func TestTaskInputResourceIDsCollectsProductFieldsAndIgnoresPublicSecrets(t *testing.T) {
	if ids := mustTaskInputResourceIDs(t, ""); len(ids) != 0 {
		t.Fatalf("empty = %v", ids)
	}
	if ids := mustTaskInputResourceIDs(t, `{"prompt":"plain text"}`); len(ids) != 0 {
		t.Fatalf("text = %v", ids)
	}
	if ids := mustTaskInputResourceIDs(t, `{"prompt":"a cat","url":"https://cdn.example/a.png","content":"https://example.com/file.mp4"}`); len(ids) != 0 {
		t.Fatalf("public urls = %v", ids)
	}
	if ids := mustTaskInputResourceIDs(t, `{"config":{"apiKey":"enc:v1:secret","headers":{"Authorization":"enc:v1:hdr"}},"prompt":"hi"}`); len(ids) != 0 {
		t.Fatalf("encrypted blobs = %v", ids)
	}
	got := mustTaskInputResourceIDs(t, `{"storageKey":"resource:res-storage","url":"/api/resources/res-file/file","resourceId":"res-field","resourceIds":["res-multi"],"sampleResourceId":"res-sample"}`)
	want := []string{"res-field", "res-file", "res-multi", "res-sample", "res-storage"}
	if len(got) != len(want) {
		t.Fatalf("got %v want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("got %v want %v", got, want)
		}
	}
	if ids := mustTaskInputResourceIDs(t, "resource:bare-id"); len(ids) != 1 || ids[0] != "bare-id" {
		t.Fatalf("bare resource = %v", ids)
	}
	if ids := mustTaskInputResourceIDs(t, "/api/resources/url-id/file"); len(ids) != 1 || ids[0] != "url-id" {
		t.Fatalf("bare file url = %v", ids)
	}
}

func TestTaskInputResourceIDsInvalidJSONFailsClosedAndPromptIsNotMedia(t *testing.T) {
	ids, err := taskInputResourceIDs(`{"prompt":"use resource:res-storage and /api/resources/res-file/file"}`)
	if err != nil || len(ids) != 0 {
		t.Fatalf("prompt syntax ids=%v err=%v", ids, err)
	}
	if ids, err := taskInputResourceIDs(`{not-json`); !errors.Is(err, ErrTaskInputInvalid) || ids != nil {
		t.Fatalf("invalid json ids=%v err=%v", ids, err)
	}
	if ids, err := taskInputResourceIDs(`please use resource:res-storage`); !errors.Is(err, ErrTaskInputInvalid) || ids != nil {
		t.Fatalf("plain prompt ids=%v err=%v", ids, err)
	}
}

func TestCreateTaskWithActiveLimitRejectsInvalidJSON(t *testing.T) {
	repo, db := newAdmissionRepo(t)
	task := &model.Task{ID: "task-bad-json", UserID: "user-1", Type: "canvas_image", Status: model.TaskStatusQueued, InputJSON: `{not-json`}
	if err := repo.CreateTaskWithActiveLimit(task, 8); !errors.Is(err, ErrTaskInputInvalid) {
		t.Fatalf("invalid json error = %v", err)
	}
	var count int64
	if err := db.Model(&model.Task{}).Where("id = ?", task.ID).Count(&count).Error; err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatal("invalid json inserted a row")
	}
}

func TestCreateTaskWithActiveLimitIgnoresPromptEmbeddedResourceSyntax(t *testing.T) {
	repo, _ := newAdmissionRepo(t)
	task := &model.Task{
		ID: "task-prompt-syntax", UserID: "user-1", Type: "canvas_image", Status: model.TaskStatusQueued,
		InputJSON: `{"prompt":"use resource:res-storage and /api/resources/res-file/file"}`,
	}
	if err := repo.CreateTaskWithActiveLimit(task, 8); err != nil {
		t.Fatalf("prompt syntax treated as media: %v", err)
	}
}

func TestRetryTaskRejectsInvalidJSON(t *testing.T) {
	repo, db := newAdmissionRepo(t)
	failed := &model.Task{ID: "task-retry-bad-json", UserID: "user-1", Type: "canvas_image", Status: model.TaskStatusFailed, InputJSON: `{"prompt":"ok"}`}
	if err := db.Create(failed).Error; err != nil {
		t.Fatal(err)
	}
	failed.InputJSON = `{not-json`
	if _, err := repo.RetryTask("user-1", failed, 8); !errors.Is(err, ErrTaskInputInvalid) {
		t.Fatalf("retry invalid json error = %v", err)
	}
	var still model.Task
	if err := db.First(&still, "id = ?", failed.ID).Error; err != nil || still.Status != model.TaskStatusFailed {
		t.Fatalf("retry mutated failed task: %#v err=%v", still, err)
	}
}

func TestCreateTaskWithActiveLimitAdmitsOrdinaryInputs(t *testing.T) {
	repo, _ := newAdmissionRepo(t)
	for _, item := range []struct {
		id    string
		input string
	}{
		{"task-text", `{"prompt":"hello"}`},
		{"task-media", `{"prompt":"a cat","mode":"image"}`},
		{"task-https", `{"url":"https://cdn.example/ref.png"}`},
		{"task-secret", `{"apiKey":"enc:v1:blob","headers":{"X-Key":"enc:v1:hdr"}}`},
	} {
		task := &model.Task{ID: item.id, UserID: "user-1", Type: "canvas_image", Status: model.TaskStatusQueued, InputJSON: item.input}
		if err := repo.CreateTaskWithActiveLimit(task, 8); err != nil {
			t.Fatalf("%s: %v", item.id, err)
		}
	}
}

func TestCreateTaskWithActiveLimitRejectsUnreadyReferences(t *testing.T) {
	repo, db := newAdmissionRepo(t)
	ready := seedReadyResource(t, db, "res-ready", "user-1")
	pending := model.Resource{ID: "res-pending", UserID: "user-1", Kind: "image", Status: model.ResourceStatusPending, Provider: "local", ObjectKey: "users/user-1/image/pending.png"}
	failed := model.Resource{ID: "res-failed", UserID: "user-1", Kind: "image", Status: model.ResourceStatusFailed, Provider: "local", ObjectKey: "users/user-1/image/failed.png"}
	foreign := seedReadyResource(t, db, "res-foreign", "user-2")
	for _, item := range []any{&pending, &failed} {
		if err := db.Create(item).Error; err != nil {
			t.Fatal(err)
		}
	}
	admitted := &model.Task{ID: "task-ready-ref", UserID: "user-1", Type: "canvas_image", Status: model.TaskStatusQueued, InputJSON: `{"storageKey":"resource:` + ready.ID + `"}`}
	if err := repo.CreateTaskWithActiveLimit(admitted, 8); err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		id    string
		input string
	}{
		{"task-pending", `{"resourceId":"` + pending.ID + `"}`},
		{"task-failed", `{"url":"/api/resources/` + failed.ID + `/file"}`},
		{"task-missing", `{"storageKey":"resource:res-missing"}`},
		{"task-foreign", `{"referenceResourceId":"` + foreign.ID + `"}`},
	}
	for _, item := range cases {
		task := &model.Task{ID: item.id, UserID: "user-1", Type: "canvas_image", Status: model.TaskStatusQueued, InputJSON: item.input}
		if err := repo.CreateTaskWithActiveLimit(task, 8); !errors.Is(err, ErrResourceNotReadyForAdmission) {
			t.Fatalf("%s error = %v", item.id, err)
		}
		var count int64
		if err := db.Model(&model.Task{}).Where("id = ?", item.id).Count(&count).Error; err != nil {
			t.Fatal(err)
		}
		if count != 0 {
			t.Fatalf("%s inserted a row", item.id)
		}
	}
}

func TestRetryTaskRequiresReadyOwnedResources(t *testing.T) {
	repo, db := newAdmissionRepo(t)
	ready := seedReadyResource(t, db, "res-retry-ready", "user-1")
	pending := model.Resource{ID: "res-retry-pending", UserID: "user-1", Kind: "image", Status: model.ResourceStatusPending, Provider: "local", ObjectKey: "users/user-1/image/retry-pending.png"}
	if err := db.Create(&pending).Error; err != nil {
		t.Fatal(err)
	}
	failed := &model.Task{ID: "task-retry", UserID: "user-1", Type: "canvas_image", Status: model.TaskStatusFailed, InputJSON: `{"resourceId":"` + pending.ID + `"}`}
	if err := db.Create(failed).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := repo.RetryTask("user-1", failed, 8); !errors.Is(err, ErrResourceNotReadyForAdmission) {
		t.Fatalf("pending retry error = %v", err)
	}
	var still model.Task
	if err := db.First(&still, "id = ?", failed.ID).Error; err != nil || still.Status != model.TaskStatusFailed {
		t.Fatalf("retry mutated failed task: %#v err=%v", still, err)
	}
	failed.InputJSON = `{"resourceId":"` + ready.ID + `"}`
	retried, err := repo.RetryTask("user-1", failed, 8)
	if err != nil || retried.Status != model.TaskStatusQueued {
		t.Fatalf("ready retry = %#v err=%v", retried, err)
	}
}

func TestCreateTaskAndDeleteDetachedDoNotDropQueuedMaterial(t *testing.T) {
	repo, db := newAdmissionRepo(t)
	resource := seedReadyResource(t, db, "res-race", "user-1")
	task := &model.Task{
		ID: "task-race", UserID: "user-1", Type: "canvas_image", Status: model.TaskStatusQueued,
		InputJSON: `{"storageKey":"resource:` + resource.ID + `"}`,
	}
	var createErr, deleteErr error
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		createErr = repo.CreateTaskWithActiveLimit(task, 8)
	}()
	go func() {
		defer wg.Done()
		deleteErr = repo.DeleteDetachedResources([]model.Resource{resource}, nil)
	}()
	wg.Wait()
	if deleteErr != nil && !errors.Is(deleteErr, ErrResourceCleanupStillReferenced) && !errors.Is(deleteErr, ErrResourceCleanupSetChanged) {
		t.Fatalf("delete: %v", deleteErr)
	}
	if createErr != nil && !errors.Is(createErr, ErrResourceNotReadyForAdmission) {
		t.Fatalf("create: %v", createErr)
	}
	if deleteErr == nil && createErr == nil {
		t.Fatal("delete and admission both committed")
	}
	var resourceCount, taskCount int64
	if err := db.Model(&model.Resource{}).Where("id = ?", resource.ID).Count(&resourceCount).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.Task{}).Where("id = ?", task.ID).Count(&taskCount).Error; err != nil {
		t.Fatal(err)
	}
	if taskCount == 1 && resourceCount == 0 {
		t.Fatal("queued task lost its material")
	}
	if createErr == nil && resourceCount != 1 {
		t.Fatalf("admitted task but resource count=%d", resourceCount)
	}
}

func TestRetryTaskAndDeleteDetachedDoNotDropMaterial(t *testing.T) {
	repo, db := newAdmissionRepo(t)
	resource := seedReadyResource(t, db, "res-retry-race", "user-1")
	failed := &model.Task{
		ID: "task-retry-race", UserID: "user-1", Type: "canvas_image", Status: model.TaskStatusFailed,
		InputJSON: `{"storageKey":"resource:` + resource.ID + `"}`,
	}
	if err := db.Create(failed).Error; err != nil {
		t.Fatal(err)
	}
	var retryErr, deleteErr error
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		_, retryErr = repo.RetryTask("user-1", failed, 8)
	}()
	go func() {
		defer wg.Done()
		deleteErr = repo.DeleteDetachedResources([]model.Resource{resource}, nil)
	}()
	wg.Wait()
	if deleteErr != nil && !errors.Is(deleteErr, ErrResourceCleanupStillReferenced) && !errors.Is(deleteErr, ErrResourceCleanupSetChanged) {
		t.Fatalf("delete: %v", deleteErr)
	}
	if retryErr != nil && !errors.Is(retryErr, ErrResourceNotReadyForAdmission) && !errors.Is(retryErr, ErrTaskNotRetryable) {
		t.Fatalf("retry: %v", retryErr)
	}
	if deleteErr == nil && retryErr == nil {
		t.Fatal("delete and retry both committed")
	}
	var resourceCount int64
	if err := db.Model(&model.Resource{}).Where("id = ?", resource.ID).Count(&resourceCount).Error; err != nil {
		t.Fatal(err)
	}
	var task model.Task
	if err := db.First(&task, "id = ?", failed.ID).Error; err != nil {
		t.Fatal(err)
	}
	if retryErr == nil && (task.Status != model.TaskStatusQueued || resourceCount != 1) {
		t.Fatalf("retried task lost material status=%s resource=%d", task.Status, resourceCount)
	}
	if errors.Is(deleteErr, ErrResourceCleanupStillReferenced) && resourceCount != 1 {
		t.Fatalf("blocked delete dropped resource count=%d", resourceCount)
	}
}

func TestDeleteDetachedResourcesInspectsActiveVsSettledTerminalTasks(t *testing.T) {
	repo, db := newAdmissionRepo(t)
	queuedRes := seedReadyResource(t, db, "res-queued", "user-1")
	deliveringRes := seedReadyResource(t, db, "res-delivering", "user-1")
	completedInputRes := seedReadyResource(t, db, "res-completed-input", "user-1")
	completedOutputRes := seedReadyResource(t, db, "res-completed-output", "user-1")
	orphan := seedReadyResource(t, db, "res-orphan", "user-1")
	if err := db.Create(&model.Task{
		ID: "task-queued-ref", UserID: "user-1", Type: "canvas_image", Status: model.TaskStatusQueued,
		InputJSON: `{"storageKey":"resource:` + queuedRes.ID + `"}`,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.Task{
		ID: "task-delivering-ref", UserID: "user-1", Type: "canvas_image", Status: model.TaskStatusSucceeded,
		Stage:      model.TaskStageDeliveryPaused,
		ResultJSON: `{"images":[{"resourceId":"` + deliveringRes.ID + `"}]}`,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.Task{
		ID: "task-completed-ref", UserID: "user-1", Type: "canvas_image", Status: model.TaskStatusSucceeded,
		InputJSON:  `{"storageKey":"resource:` + completedInputRes.ID + `"}`,
		ResultJSON: `{"images":[{"resourceId":"` + completedOutputRes.ID + `"}]}`,
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := repo.DeleteDetachedResources([]model.Resource{queuedRes}, nil); !errors.Is(err, ErrResourceCleanupStillReferenced) {
		t.Fatalf("queued delete = %v, want ErrResourceCleanupStillReferenced", err)
	}
	if err := repo.DeleteDetachedResources([]model.Resource{deliveringRes}, nil); !errors.Is(err, ErrResourceCleanupStillReferenced) {
		t.Fatalf("delivering delete = %v, want ErrResourceCleanupStillReferenced", err)
	}
	if err := repo.DeleteDetachedResources([]model.Resource{completedInputRes, completedOutputRes, orphan}, nil); err != nil {
		t.Fatalf("settled terminal task & orphan delete = %v, want nil", err)
	}
	var leftover int64
	if err := db.Model(&model.Resource{}).Where("id IN ?", []string{completedInputRes.ID, completedOutputRes.ID, orphan.ID}).Count(&leftover).Error; err != nil || leftover != 0 {
		t.Fatalf("settled terminal / orphan resources remained count=%d err=%v", leftover, err)
	}
}

func TestRetryTaskResetsAttemptsForNewRouteRun(t *testing.T) {
	repo, db := newAdmissionRepo(t)
	task := &model.Task{
		ID: "task-retry-attempts", UserID: "user-1", Type: "canvas_video",
		Status: model.TaskStatusFailed, Attempts: 1, RouteRun: 1, InputJSON: `{"mode":"video"}`,
	}
	if err := db.Create(task).Error; err != nil {
		t.Fatal(err)
	}
	retried, err := repo.RetryTask("user-1", task, 8)
	if err != nil {
		t.Fatalf("retry: %v", err)
	}
	if retried.Status != model.TaskStatusQueued || retried.RouteRun != 2 || retried.Attempts != 0 {
		t.Fatalf("retried task = status:%s routeRun:%d attempts:%d", retried.Status, retried.RouteRun, retried.Attempts)
	}
	claimed, err := repo.ClaimNextTask("worker-1", time.Minute)
	if err != nil || claimed == nil {
		t.Fatalf("claim retried task: %#v err=%v", claimed, err)
	}
	if claimed.Attempts != 1 || claimed.RouteRun != 2 {
		t.Fatalf("claimed retried task = attempts:%d routeRun:%d", claimed.Attempts, claimed.RouteRun)
	}
	// Lease expiry without manual retry must still increment attempts for duplicate-dispatch protection.
	expired := time.Now().Add(-time.Minute)
	if err := db.Model(&model.Task{}).Where("id = ?", task.ID).Update("lease_expires_at", &expired).Error; err != nil {
		t.Fatal(err)
	}
	reclaimed, err := repo.ClaimNextTask("worker-2", time.Minute)
	if err != nil || reclaimed == nil {
		t.Fatalf("reclaim expired task: %#v err=%v", reclaimed, err)
	}
	if reclaimed.Attempts != 2 || reclaimed.RouteRun != 2 {
		t.Fatalf("reclaimed task = attempts:%d routeRun:%d", reclaimed.Attempts, reclaimed.RouteRun)
	}
}

func TestCleanupCandidatesRespectMixedTimezoneTimestamps(t *testing.T) {
	repo, db := newAdmissionRepo(t)
	nowUTC := time.Now().UTC()
	plus8 := time.FixedZone("UTC+8", 8*3600)
	oldLocal := nowUTC.Add(-2 * time.Hour).In(plus8).Format("2006-01-02 15:04:05.000+08:00")
	oldRFC3339 := nowUTC.Add(-2 * time.Hour).Format(time.RFC3339)
	freshLocal := nowUTC.Add(-2 * time.Minute).In(plus8).Format("2006-01-02 15:04:05.000+08:00")

	insertRaw := func(id, ts string) {
		t.Helper()
		if err := db.Exec(
			`INSERT INTO resources (id, user_id, kind, status, provider, bucket, object_key, mime_type, size, created_at, updated_at)
			 VALUES (?, 'user-1', 'image', 'ready', 'local', 'local', ?, 'image/png', 100, ?, ?)`,
			id, "users/user-1/image/"+id+".png", ts, ts,
		).Error; err != nil {
			t.Fatal(err)
		}
	}
	insertRaw("res-tz-local-old", oldLocal)
	insertRaw("res-tz-utc-old", oldRFC3339)
	insertRaw("res-tz-fresh", freshLocal)

	cutoff := nowUTC.Add(-15 * time.Minute)
	got, err := repo.ManualResourceCleanupCandidatesAfter("user-1", cutoff, "", 50)
	if err != nil {
		t.Fatalf("ManualResourceCleanupCandidatesAfter() = %v", err)
	}
	gotIDs := map[string]bool{}
	for _, r := range got {
		gotIDs[r.ID] = true
	}
	if !gotIDs["res-tz-local-old"] || !gotIDs["res-tz-utc-old"] || gotIDs["res-tz-fresh"] {
		t.Fatalf("unexpected mixed-timezone candidates: %+v", gotIDs)
	}
}

func TestLocalTrackedObjectKeysNormalizesSlashDotAndProviderCase(t *testing.T) {
	repo, db := newAdmissionRepo(t)
	now := time.Now().UTC()
	for _, row := range []model.Resource{
		{ID: "r-win", UserID: "u1", Kind: "image", Status: model.ResourceStatusReady, Provider: "LOCAL", ObjectKey: `users\u1\image\a.png`, CreatedAt: now, UpdatedAt: now},
		{ID: "r-dot", UserID: "u1", Kind: "image", Status: model.ResourceStatusReady, Provider: " Local ", ObjectKey: "./users/u1//image/b.png", CreatedAt: now, UpdatedAt: now},
		{ID: "r-empty-prov", UserID: "u1", Kind: "image", Status: model.ResourceStatusReady, Provider: "", ObjectKey: "users/u1/image/c.png", CreatedAt: now, UpdatedAt: now},
		{ID: "r-remote", UserID: "u1", Kind: "image", Status: model.ResourceStatusReady, Provider: "s3", ObjectKey: "users/u1/image/remote.png", CreatedAt: now, UpdatedAt: now},
		{ID: "r-escape", UserID: "u1", Kind: "image", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "../outside.png", CreatedAt: now, UpdatedAt: now},
	} {
		if err := db.Create(&row).Error; err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Create(&model.ResourceDeletionJob{
		ID: "job-win", UserID: "u1", ResourceID: "r-job", Provider: "LOCAL",
		ObjectKey: `users\u1\image\job.png`, Status: model.ResourceDeletionStatusPending,
		NextAttemptAt: now, CreatedAt: now, UpdatedAt: now,
	}).Error; err != nil {
		t.Fatal(err)
	}
	keys, err := repo.LocalTrackedObjectKeys()
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"users/u1/image/a.png", "users/u1/image/b.png", "users/u1/image/c.png", "users/u1/image/job.png"} {
		if _, ok := keys[want]; !ok {
			t.Fatalf("expected tracked key %q in %+v", want, keys)
		}
	}
	for _, reject := range []string{"users/u1/image/remote.png", "../outside.png"} {
		if _, ok := keys[reject]; ok {
			t.Fatalf("unexpected tracked key %q in %+v", reject, keys)
		}
	}
}

func TestHasAnyActiveGenerationTasksIsWorkspaceWideAndCoversRecoverableStages(t *testing.T) {
	repo, db := newAdmissionRepo(t)
	active, err := repo.HasAnyActiveGenerationTasks()
	if err != nil || active {
		t.Fatalf("empty db HasAnyActiveGenerationTasks() = (%v, %v), want (false, nil)", active, err)
	}
	for _, tc := range []struct {
		name   string
		task   model.Task
		active bool
	}{
		{
			name:   "other user running task",
			task:   model.Task{ID: "t-other-run", UserID: "other-user", Type: "timeline_render", Status: model.TaskStatusRunning},
			active: true,
		},
		{
			name:   "failed submission_unknown stage",
			task:   model.Task{ID: "t-sub-unk", UserID: "u1", Type: "canvas_video", Status: model.TaskStatusFailed, Stage: "submission_unknown"},
			active: true,
		},
		{
			name:   "failed manual resume paused stage",
			task:   model.Task{ID: "t-manual-pause", UserID: "u1", Type: "canvas_video", Status: model.TaskStatusFailed, Stage: "已暂停，等待手动继续"},
			active: true,
		},
		{
			name:   "settled succeeded task",
			task:   model.Task{ID: "t-done", UserID: "u1", Type: "canvas_image", Status: model.TaskStatusSucceeded},
			active: false,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if err := db.Exec("DELETE FROM tasks").Error; err != nil {
				t.Fatal(err)
			}
			if err := db.Create(&tc.task).Error; err != nil {
				t.Fatal(err)
			}
			got, err := repo.HasAnyActiveGenerationTasks()
			if err != nil || got != tc.active {
				t.Fatalf("HasAnyActiveGenerationTasks() = (%v, %v), want (%v, nil)", got, err, tc.active)
			}
		})
	}
}
