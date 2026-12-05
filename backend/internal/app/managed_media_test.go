package app

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"infinite-canvas/backend/internal/beeftv"
	"infinite-canvas/backend/internal/generation"
	"infinite-canvas/backend/internal/model"
	localtask "infinite-canvas/backend/internal/task"
)

func TestManagedImageOldLocalConclusionMustBeCheckedWithAPI(t *testing.T) {
	for _, state := range []string{"failed", "404", "identity-missing"} {
		t.Run(state, func(t *testing.T) {
			svc, db, task, row, _ := imageSubmissionFixture(t, false)
			task.Status, task.InputJSON = model.TaskStatusFailed, `{"config":{"channelId":"beeftv","credentialRef":"beeftv"}}`
			old := localtask.RecoveryUnrecoverable
			task.RecoveryOutcome = &old
			if err := db.Save(&task).Error; err != nil {
				t.Fatal(err)
			}
			attempt, _ := svc.repo.LatestRouteAttempt(task.ID)
			attempt.ChannelID = beeftv.ChannelID
			if err := svc.repo.SaveRouteAttempt(attempt); err != nil {
				t.Fatal(err)
			}
			posts, gets := 0, 0
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != http.MethodGet {
					posts++
					w.WriteHeader(500)
					return
				}
				gets++
				if state == "404" {
					http.NotFound(w, r)
					return
				}
				ref := strings.TrimPrefix(r.URL.Path, "/v1/media/tasks/")
				_ = json.NewEncoder(w).Encode(map[string]any{"task_ref": ref, "media_type": "image", "task_id": "original-job", "status": "failed", "outputs": []any{}, "billing_state": "settled", "error": map[string]any{"code": "provider_failed", "category": "async_failed", "message": "original task failed"}})
			}))
			defer server.Close()
			wire, _ := svc.imageSubmissionWire(row)
			wire.URL, wire.ChannelID = server.URL+"/v1/images/generations", beeftv.ChannelID
			row.QueryCipher, _ = svc.managedImageQueryCipher(task, wire)
			row.RequestCipher, row.SendCount = "", 1
			if state == "identity-missing" {
				row.QueryCipher = ""
			}
			if err := db.Save(row).Error; err != nil {
				t.Fatal(err)
			}
			candidates, err := svc.repo.FailedImagesForRecovery("", 8)
			if err != nil || len(candidates) != 1 {
				t.Fatalf("old managed task omitted: %v %d", err, len(candidates))
			}
			ctx, cancel := context.WithTimeout(generation.WithEndpoints(context.Background(), generation.Endpoints{BeefTVVideoBaseURL: server.URL}), 100*time.Millisecond)
			defer cancel()
			err = svc.recoverFailedImage(ctx, task)
			latest, _ := svc.repo.Task(task.ID)
			if posts != 0 {
				t.Fatal("recovery created a new task")
			}
			if state == "failed" {
				if err != nil || gets != 1 || latest.RecoveryOutcome == nil || *latest.RecoveryOutcome != localtask.RecoveryNoResult || latest.BeefBillingState == nil || *latest.BeefBillingState != "settled" {
					t.Fatalf("API failure not retained: err=%v gets=%d task=%+v", err, gets, latest)
				}
			} else if state == "404" {
				// 原请求已过保存期，用原 Key 仍查不到原编号：既不能补交也无法确认，
				// 结论为「无法取回」（重新生成前确认），同轮只查 1 次并留出间隔继续向 BeefTV 复查。
				if gets != 1 || latest.RecoveryOutcome == nil || *latest.RecoveryOutcome != localtask.RecoveryUnrecoverable || latest.NextPollAt == nil || time.Until(*latest.NextPollAt) < 30*time.Minute {
					t.Fatalf("missing expired submission not concluded cleanly: err=%v gets=%d task=%+v", err, gets, latest)
				}
			} else if err == nil || latest.RecoveryOutcome != nil || latest.NextPollAt == nil {
				t.Fatalf("unknown task retained local terminal conclusion: err=%v task=%+v", err, latest)
			}
		})
	}
}

func TestManagedImageManualAndCredentialOnlyOldConclusionQueriesOriginalTask(t *testing.T) {
	for _, mode := range []string{"manual", "credential-only-scan", "third-party-same-host"} {
		t.Run(mode, func(t *testing.T) {
			svc, db, task, row, _ := imageSubmissionFixture(t, false)
			task.Status, task.InputJSON = model.TaskStatusFailed, `{"config":{"credentialRef":"beeftv"}}`
			if mode == "third-party-same-host" {
				task.InputJSON = `{"config":{"baseUrl":"https://beeftv.app","apiKey":"third-party"}}`
			}
			old := localtask.RecoveryUnrecoverable
			task.RecoveryOutcome = &old
			if err := db.Save(&task).Error; err != nil {
				t.Fatal(err)
			}
			attempt, _ := svc.repo.LatestRouteAttempt(task.ID)
			attempt.ChannelID = ""
			if err := svc.repo.SaveRouteAttempt(attempt); err != nil {
				t.Fatal(err)
			}
			gets, posts := 0, 0
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != http.MethodGet {
					posts++
					w.WriteHeader(500)
					return
				}
				gets++
				ref := strings.TrimPrefix(r.URL.Path, "/v1/media/tasks/")
				_ = json.NewEncoder(w).Encode(map[string]any{"task_ref": ref, "media_type": "image", "task_id": "historical-job", "status": "failed", "outputs": []any{}, "billing_state": "refunded"})
			}))
			defer server.Close()
			wire, _ := svc.imageSubmissionWire(row)
			wire.URL, wire.ChannelID = server.URL+"/v1/images/generations", ""
			raw, _ := json.Marshal(wire)
			row.RequestCipher, _ = svc.encryptSettingSecret(string(raw))
			row.QueryCipher, row.SendCount = "", 1
			if mode == "third-party-same-host" {
				row.QueryCipher, _ = svc.managedImageQueryCipher(task, wire)
			}
			if err := db.Save(row).Error; err != nil {
				t.Fatal(err)
			}
			ctx := generation.WithEndpoints(context.Background(), generation.Endpoints{BeefTVVideoBaseURL: server.URL})
			if mode == "credential-only-scan" {
				if err := svc.recoverFailedImages(ctx, 8); err != nil {
					t.Fatal(err)
				}
			} else if _, err := svc.recoverFailedImageForUser(ctx, task.UserID, task.ID); err != nil {
				t.Fatal(err)
			}
			latest, _ := svc.repo.Task(task.ID)
			if posts != 0 {
				t.Fatal("recovery submitted a generation")
			}
			if mode == "third-party-same-host" {
				if gets != 0 || latest.RecoveryOutcome == nil || *latest.RecoveryOutcome != old {
					t.Fatalf("third-party task adopted as managed: gets=%d task=%+v", gets, latest)
				}
			} else if gets != 1 || latest.RecoveryOutcome == nil || *latest.RecoveryOutcome != localtask.RecoveryNoResult || latest.BeefBillingState == nil || *latest.BeefBillingState != "refunded" {
				t.Fatalf("original query lost: gets=%d task=%+v", gets, latest)
			}
		})
	}
}

func TestManagedImageExpiredRequestKeepsOnlySmallQueryIdentity(t *testing.T) {
	for _, mode := range []string{"new-protocol", "legacy-wire", "already-missing"} {
		t.Run(mode, func(t *testing.T) {
			svc, db, task, row, _ := imageSubmissionFixture(t, false)
			task.InputJSON = `{"mode":"image","config":{"channelId":"beeftv"}}`
			if err := db.Save(&task).Error; err != nil {
				t.Fatal(err)
			}
			wire, _ := svc.imageSubmissionWire(row)
			gets, posts := 0, 0
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != http.MethodGet {
					posts++
					w.WriteHeader(500)
					return
				}
				gets++
				ref := strings.TrimPrefix(r.URL.Path, "/v1/media/tasks/")
				_ = json.NewEncoder(w).Encode(beeftv.MediaTask{TaskRef: ref, MediaType: "image", Status: "completed", Outputs: []beeftv.MediaOutput{{Kind: "image", URL: "https://127.0.0.1/image.png"}}})
			}))
			defer server.Close()
			wire.URL, wire.ChannelID = server.URL+"/v1/images/generations", beeftv.ChannelID
			wire.Body = []byte(strings.Repeat("large-original-media", 1<<18))
			if mode == "new-protocol" {
				wire.URL, wire.ReplayProtocol = server.URL+"/v1/media/tasks", beeftv.MediaProtocolVersion
			}
			raw, _ := json.Marshal(wire)
			row.RequestCipher, _ = svc.encryptSettingSecret(string(raw))
			row.QueryCipher, row.CreatedAt, row.SendCount = "", time.Now().Add(-48*time.Hour), 1
			if mode == "new-protocol" {
				row.QueryCipher, _ = svc.managedImageQueryCipher(task, wire)
			}
			if mode == "already-missing" {
				row.RequestCipher = ""
			}
			if err := db.Save(row).Error; err != nil {
				t.Fatal(err)
			}
			if err := svc.expireImageSubmissionRequests(); err != nil {
				t.Fatal(err)
			}
			row, _ = svc.repo.ImageSubmission(row.AttemptID, task.ID, task.UserID)
			if row.RequestCipher != "" || row.SendCount != 1 {
				t.Fatal("large request/send fence changed")
			}
			if mode != "already-missing" {
				plain, err := svc.decryptSettingSecret(row.QueryCipher)
				if err != nil || len(plain) > 4096 || strings.Contains(plain, "large-original-media") {
					t.Fatalf("query retained body: len=%d err=%v", len(plain), err)
				}
			}
			ctx, cancel := context.WithTimeout(generation.WithEndpoints(context.Background(), generation.Endpoints{BeefTVVideoBaseURL: server.URL}), time.Second)
			defer cancel()
			result, handled, err := svc.collectManagedImage(ctx, task, row)
			if !handled || posts != 0 {
				t.Fatal("managed request fell through to resend")
			}
			if mode == "already-missing" {
				if err == nil || gets != 0 {
					t.Fatal("missing identity invented a result")
				}
			} else if err != nil || result == nil || gets != 1 {
				t.Fatalf("GET recovery failed: %v gets=%d", err, gets)
			}
		})
	}
}

func TestManagedRouteRestartCannotCreateReplacementAttempt(t *testing.T) {
	for _, media := range []string{"canvas_image", "canvas_video", "canvas_audio"} {
		svc, db, task, _, _ := imageSubmissionFixture(t, false)
		task.Type, task.LogicalModelID, task.InputJSON = media, "logical-fixture", `{"config":{"channelId":"beeftv"}}`
		if err := db.Save(&task).Error; err != nil {
			t.Fatal(err)
		}
		attempt, _ := svc.repo.LatestRouteAttempt(task.ID)
		attempt.DispatchState = "rejected_no_job"
		if err := svc.repo.SaveRouteAttempt(attempt); err != nil {
			t.Fatal(err)
		}
		if next, err := svc.beginTaskRouteAttempt(&task); next != nil || err == nil {
			t.Fatalf("%s created replacement: %+v %v", media, next, err)
		}
		all, _ := svc.repo.RouteAttempts(task.ID, task.RouteRun)
		if len(all) != 1 {
			t.Fatal("new attempt persisted")
		}
	}
}

func TestManagedImageDeliveryKeepsPublicPolicyAfterInputRedaction(t *testing.T) {
	t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "true")
	svc, db, _, _ := creationTestService(t)
	for _, managed := range []bool{true, false} {
		id := "byok-delivery"
		ref := ""
		if managed {
			id, ref = "managed-delivery", beeftv.CredentialRef
		}
		input, _ := json.Marshal(map[string]any{"mode": "image", "config": map[string]any{"credentialRef": ref, "apiKey": "original-secret", "baseUrl": "https://127.0.0.1", "interfaceType": "openai-image", "headers": []any{map[string]any{"name": "X-Private", "value": "provider-secret"}}}})
		task := model.Task{ID: id, UserID: "user", Type: "canvas_image", Status: model.TaskStatusSucceeded, InputJSON: string(input)}
		redacted, err := svc.completionInputJSON(task, []byte(`{"images":[{"url":"https://127.0.0.1/image.png"}]}`))
		if err != nil {
			t.Fatal(err)
		}
		task.InputJSON = redacted
		if err := db.Create(&task).Error; err != nil {
			t.Fatal(err)
		}
		adapter := generationDeliveryMediaAdapter{service: svc}
		got, err := adapter.managedArtifact(task.UserID, task.ID+":0")
		if err != nil || got != managed {
			t.Fatalf("redacted managed=%v err=%v", got, err)
		}
		headers, err := adapter.imageDownloadHeaders(task.UserID, task.ID+":0", "image", "https://127.0.0.1/image.png")
		if err != nil || managed && len(headers) != 0 || !managed && headers.Get("Authorization") != "Bearer original-secret" {
			t.Fatalf("headers policy: managed=%v headers=%v err=%v", managed, headers, err)
		}
		if managed {
			if _, _, _, _, _, _, _, err := adapter.decodeGenerationArtifact(task.UserID, task.ID+":0", "image", "https://127.0.0.1/image.png"); err == nil {
				t.Fatal("redacted managed delivery allowed private storage")
			}
		}
	}
}

func TestManagedMediaSQLiteRestartQueriesOriginalAttemptOnly(t *testing.T) {
	t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "true")
	for _, mode := range []string{"429", "lost-response"} {
		t.Run(mode, func(t *testing.T) {
			var ready atomic.Bool
			var posts, gets, models atomic.Int32
			firstCtx, cancelFirst := context.WithCancel(context.Background())
			defer cancelFirst()
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case r.URL.Path == "/v1/models":
					models.Add(1)
					w.Header().Set(beeftv.MediaProtocolHeader, beeftv.MediaProtocolVersion)
					_ = json.NewEncoder(w).Encode(map[string]any{"media_protocol": beeftv.MediaDiscovery{Version: beeftv.MediaProtocolVersion, SupportedMediaTypes: []string{"image"}, TaskSubmitURL: "/v1/media/tasks", TaskQueryURLTemplate: "/v1/media/tasks/{task_ref}", UploadsURL: "/v1/media/uploads"}})
				case r.Method == http.MethodPost && r.URL.Path == "/v1/media/tasks":
					posts.Add(1)
					if mode == "lost-response" {
						conn, _, _ := w.(http.Hijacker).Hijack()
						_ = conn.Close()
						return
					}
					w.WriteHeader(http.StatusTooManyRequests)
				case r.Method == http.MethodGet:
					gets.Add(1)
					if !ready.Load() {
						http.NotFound(w, r)
						cancelFirst()
						return
					}
					ref := r.URL.Path[len("/v1/media/tasks/"):]
					_ = json.NewEncoder(w).Encode(map[string]any{"task_ref": ref, "media_type": "image", "status": "completed", "outputs": []any{map[string]any{"kind": "image", "url": "https://127.0.0.1/result.png", "metadata": map[string]any{"name": "kept", "z_index": 1}}}, "usage": map[string]any{"tokens": 8}, "billing_state": "settled"})
				default:
					t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
				}
			}))
			defer server.Close()
			path, dataDir := filepath.Join(t.TempDir(), "workspace.db"), t.TempDir()
			svc, db := newManagedImageDirectService(t, path, dataDir)
			input := generation.Input{Mode: "image", Prompt: "fixture", Config: generation.Config{CredentialRef: beeftv.CredentialRef, APIKey: "fixture", BaseURL: server.URL, Model: "unlisted-future-model", InterfaceType: "unlisted-future-protocol"}}
			body, _ := json.Marshal(input)
			task := model.Task{ID: "restart-task", UserID: "user-1", Type: "canvas_image", Status: model.TaskStatusRunning, LeaseOwner: "owner", InputJSON: string(body)}
			expires := time.Now().Add(time.Hour)
			task.LeaseExpiresAt = &expires
			attempt := &model.RouteAttempt{ID: "restart-attempt", TaskID: task.ID, ChannelID: beeftv.ChannelID, Status: "dispatching", DispatchState: "submission_unknown", StartedAt: time.Now()}
			for _, row := range []any{&task, attempt} {
				if err := db.Create(row).Error; err != nil {
					t.Fatal(err)
				}
			}
			bind := func(ctx context.Context) context.Context {
				ctx = generation.WithEndpoints(ctx, generation.Endpoints{BeefTVVideoBaseURL: server.URL})
				ctx = svc.bindGenerationRuntime(ctx, generation.CallMeta{UserID: task.UserID, TaskID: task.ID, TaskType: task.Type})
				return context.WithValue(withProviderSubmissionKey(ctx, attempt), imageTaskContext{}, task)
			}
			_, err := generation.Execute(bind(firstCtx), input)
			if err == nil || posts.Load() != 1 {
				t.Fatalf("first create err=%v posts=%d", err, posts.Load())
			}
			row, err := svc.repo.ImageSubmission(attempt.ID, task.ID, task.UserID)
			if err != nil || row.SendCount != 1 {
				t.Fatalf("send fence=%+v err=%v", row, err)
			}
			closeDB(t, db)
			svc, db = newManagedImageDirectService(t, path, dataDir)
			defer closeDB(t, db)
			ready.Store(true)
			ctx, cancel := context.WithTimeout(bind(context.Background()), time.Second)
			defer cancel()
			result, handled, err := svc.recoverImageSubmission(ctx, task)
			if err != nil || !handled || result == nil || posts.Load() != 1 || models.Load() != 1 {
				t.Fatalf("restart err=%v handled=%v posts=%d models=%d", err, handled, posts.Load(), models.Load())
			}
			stored, _ := svc.repo.Task(task.ID)
			if stored.BeefBillingState == nil || *stored.BeefBillingState != "settled" {
				t.Fatal("settlement lost after restart")
			}
			attempt.DispatchState = "rejected_no_job"
			if err := svc.repo.SaveRouteAttempt(attempt); err != nil {
				t.Fatal(err)
			}
			if next, err := svc.retryRejectedImageAttempt(&task, attempt, providerHTTPError{StatusCode: 429, Body: `{"error":{"code":"rate_limit_exceeded"}}`}); err != nil || next != nil {
				t.Fatal("managed throttle created a replacement attempt")
			}
			t.Logf("post_count=%d query_count=%d models_count=%d persisted_send_count=%d", posts.Load(), gets.Load(), models.Load(), row.SendCount)
		})
	}
}

func TestManagedLegacyFrozenImageRecoveryOnlyGET(t *testing.T) {
	t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "true")
	svc, _, task, row, _ := imageSubmissionFixture(t, false)
	wire, err := svc.imageSubmissionWire(row)
	if err != nil {
		t.Fatal(err)
	}
	ref := wire.Header.Get("Idempotency-Key")
	posts, gets := 0, 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			posts++
			t.Error("legacy recovery attempted mutation")
			w.WriteHeader(500)
			return
		}
		gets++
		if r.URL.Path != "/v1/media/tasks/"+ref {
			t.Error("legacy key changed")
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"task_ref": ref, "media_type": "image", "status": "completed", "outputs": []any{map[string]any{"kind": "image", "url": "https://127.0.0.1/image.png", "metadata": map[string]any{"z_index": 4, "name": "original"}}}, "usage": map[string]any{"count": 1}})
	}))
	defer server.Close()
	wire.URL = server.URL + "/v1/images/generations"
	wire.ChannelID = ""
	protected := map[string]any{"mode": "image", "config": map[string]any{"credentialRef": beeftv.CredentialRef, "apiKey": "sensitive-fixture", "headers": []any{map[string]any{"name": "X-Private", "value": "sensitive-header"}}}}
	if err := svc.protectTaskSecrets(protected); err != nil {
		t.Fatal(err)
	}
	inputBytes, _ := json.Marshal(protected)
	task.InputJSON = string(inputBytes)
	raw, _ := json.Marshal(wire)
	row.RequestCipher, err = svc.encryptSettingSecret(string(raw))
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.repo.DB().Save(row).Error; err != nil {
		t.Fatal(err)
	}
	ctx := generation.WithEndpoints(context.Background(), generation.Endpoints{BeefTVVideoBaseURL: server.URL})
	ctx = context.WithValue(withProviderAnalytics(ctx, svc, task), imageTaskContext{}, task)
	result, handled, err := svc.collectManagedImage(ctx, task, row)
	if err != nil || !handled || posts != 0 || gets != 1 || result["imageLayers"].([]map[string]any)[0]["name"] != "original" {
		t.Fatalf("err=%v handled=%v posts=%d gets=%d result=%#v", err, handled, posts, gets, result)
	}
}

func TestManagedImageEndedTaskDoesNotEnterRecovery(t *testing.T) {
	svc, _, task, _, _ := imageSubmissionFixture(t, false)
	attempt, _ := svc.repo.LatestRouteAttempt(task.ID)
	attempt.ChannelID = beeftv.ChannelID
	if err := svc.repo.SaveRouteAttempt(attempt); err != nil {
		t.Fatal(err)
	}
	// Missing task_ref (404) must exit active running defer loop into failed(submission_unknown)
	// without concluding no_result, so user can trigger safe idempotent recovery.
	missingErr := generation.SubmissionUnknownError{Cause: &beeftv.MediaTaskMissingError{Code: "media_task_not_found"}}
	if svc.shouldDeferImageRecovery(task, missingErr, false) {
		t.Fatal("missing managed task_ref (404) should not stay deferred in running loop")
	}
	if imageTaskEnded(missingErr) {
		t.Fatal("missing managed task_ref (404) must not be classified as terminal no_result")
	}
	missingCandidate := task
	missingCandidate.Status = model.TaskStatusRunning
	missingCandidate.RecoveryOutcome = nil
	if err := svc.repo.DB().Save(&missingCandidate).Error; err != nil {
		t.Fatal(err)
	}
	missingOutcome := executionFailureOutcome(svc.terminalCoordinator(), &missingCandidate, missingErr, false, false, false)
	if !missingOutcome.Applied || missingCandidate.RecoveryOutcome != nil || missingCandidate.Stage != "submission_unknown" {
		t.Fatalf("missing 404 failure outcome wrong: Applied=%v Stage=%q RecoveryOutcome=%v", missingOutcome.Applied, missingCandidate.Stage, missingCandidate.RecoveryOutcome)
	}
	projectedMissing := localtask.ComputeOutcome(missingCandidate, "", localtask.OutcomeFacts{HasImageReceipt: true, DispatchState: "submission_unknown"})
	if projectedMissing.Phase != "retrievable" || projectedMissing.Regenerate != "blocked" {
		t.Fatalf("missing 404 projected outcome = %+v, want phase=retrievable regenerate=blocked", projectedMissing)
	}
	cases := []struct {
		name     string
		err      error
		deferred bool
	}{
		{"api reported failure", &beeftv.MediaTaskError{Code: "media_generation_failed", Category: "upstream", Message: "failed"}, false},
		{"result unknown keeps recovery active", &beeftv.MediaTaskError{Code: "media_result_unknown", Category: "unknown", Message: "unknown"}, true},
		{"delivery pending keeps recovery active", &beeftv.MediaTaskError{Code: "media_delivery_pending", Category: "pending", Message: "pending"}, true},
		{"failed before sending", generation.RequestPreparationError{Cause: context.DeadlineExceeded}, false},
		{"submission rejected", &beeftv.MediaHTTPError{StatusCode: http.StatusBadRequest}, false},
		{"throttled", &beeftv.MediaHTTPError{StatusCode: http.StatusTooManyRequests}, true},
		{"timed out", context.DeadlineExceeded, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := svc.shouldDeferImageRecovery(task, tc.err, false); got != tc.deferred {
				t.Fatalf("defer=%v, want %v", got, tc.deferred)
			}
			if !tc.deferred {
				info := routeFailureInfo(tc.err)
				if !info.TerminalProviderFailure && !info.ExplicitRejection && !info.PreparationFailed {
					t.Fatalf("ended error must not fall into submission_unknown route state: %+v", info)
				}
				candidate := task
				candidate.Status = model.TaskStatusRunning
				candidate.RecoveryOutcome = nil
				if err := svc.repo.DB().Save(&candidate).Error; err != nil {
					t.Fatal(err)
				}
				outcomeResult := executionFailureOutcome(svc.terminalCoordinator(), &candidate, tc.err, false, false, false)
				if !outcomeResult.Applied || candidate.RecoveryOutcome == nil || *candidate.RecoveryOutcome != localtask.RecoveryNoResult || candidate.Stage != "任务失败" {
					t.Fatalf("Applied=%v Stage=%q RecoveryOutcome=%v, want Applied=true Stage=任务失败 RecoveryOutcome=%q", outcomeResult.Applied, candidate.Stage, candidate.RecoveryOutcome, localtask.RecoveryNoResult)
				}
				failed := candidate
				failed.LeaseOwner = ""
				if err := svc.repo.FinishFailedImageRecovery(failed, candidate.RecoveryOutcome, nil); err != nil {
					t.Fatal(err)
				}
				stored, err := svc.repo.Task(candidate.ID)
				if err != nil || stored.RecoveryOutcome == nil || *stored.RecoveryOutcome != localtask.RecoveryNoResult {
					t.Fatalf("stored RecoveryOutcome=%v err=%v", stored.RecoveryOutcome, err)
				}
				outcome := localtask.ComputeOutcome(*stored, "", localtask.OutcomeFacts{HasImageReceipt: true, DispatchState: "accepted"})
				if outcome.Phase != "failed" || outcome.Reason != "no_result" {
					t.Fatalf("outcome=%+v, want phase=failed reason=no_result", outcome)
				}
			}
		})
	}
}

func TestCustomBYOKOnEnterpriseOriginSendsImageGenerationAndReplaysSameKey(t *testing.T) {
	s, db, _, _ := creationTestService(t)
	s.workerID = newID()
	localCfg, _ := json.Marshal(map[string]any{
		"channels": []any{
			map[string]any{"id": beeftv.ChannelID, "enabled": true, "baseUrl": "https://beeftv.app/v1", "apiKey": "disk-managed-secret"},
			map[string]any{"id": "custom-byok", "enabled": true, "baseUrl": "https://beeftv.app/v1", "apiKey": "sk-custom-byok"},
		},
	})
	if err := s.SaveLocalModelConfig(localCfg); err != nil {
		t.Fatal(err)
	}
	rawInput := map[string]any{
		"mode": "image",
		"config": map[string]any{
			"baseUrl":       "https://beeftv.app/v1",
			"apiKey":        "sk-custom-byok",
			"model":         "gpt-image-2",
			"interfaceType": "openai-image",
		},
	}
	resolved, err := s.resolveManagedBeefTVSecrets(rawInput)
	if err != nil {
		t.Fatal(err)
	}
	resolvedCfg := resolved["config"].(map[string]any)
	if resolvedCfg["apiKey"] != "sk-custom-byok" || resolvedCfg["baseUrl"] != "https://beeftv.app/v1" || resolvedCfg["credentialRef"] != nil {
		t.Fatalf("BYOK config was rewritten to managed credential: %#v", resolvedCfg)
	}
	catalogReq := ChannelModelsRequest{ChannelID: "custom-byok", BaseURL: "https://beeftv.app/v1", APIKey: "sk-custom-byok"}
	if err := s.resolveChannelModelsRequest(&catalogReq); err != nil {
		t.Fatal(err)
	}
	if catalogReq.APIKey != "sk-custom-byok" || catalogReq.BaseURL != "https://beeftv.app/v1" || catalogReq.CredentialRef != "" {
		t.Fatalf("BYOK channel catalog request was rewritten: %+v", catalogReq)
	}
	inputBytes, _ := json.Marshal(resolved)
	expires := time.Now().Add(time.Hour)
	task := model.Task{
		ID:             "byok-enterprise-image",
		UserID:         "user",
		Type:           "canvas_image",
		Status:         model.TaskStatusRunning,
		LeaseOwner:     "owner",
		LeaseExpiresAt: &expires,
		InputJSON:      string(inputBytes),
	}
	attempt := &model.RouteAttempt{ID: "byok-attempt", TaskID: task.ID, Status: "dispatching", DispatchState: "submission_unknown", StartedAt: time.Now()}
	for _, row := range []any{&task, attempt} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	body := `{"model":"gpt-image-2","prompt":"draw a cat","n":1}`
	ctx := withProviderSubmissionKey(withProviderAnalytics(context.Background(), s, task), attempt)
	ctx = generation.WithImageReplayProtocol(ctx, generation.ImageReplayProtocol)
	ctx = context.WithValue(ctx, imageTaskContext{}, task)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "https://beeftv.app/v1/images/generations", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer sk-custom-byok")
	row, handled, err := prepareImageSubmission(s, req)
	if err != nil || !handled {
		t.Fatalf("prepare: handled=%v err=%v", handled, err)
	}
	if row.QueryCipher != "" {
		t.Fatalf("BYOK request acquired managed QueryCipher: %q", row.QueryCipher)
	}
	wire, err := s.imageSubmissionWire(row)
	if err != nil {
		t.Fatal(err)
	}
	if wire.ChannelID != "custom-byok" {
		t.Fatalf("wire.ChannelID=%q, want custom-byok", wire.ChannelID)
	}
	sends := 0
	firstKey := ""
	data, _, err := s.sendImageSubmissionWith(context.Background(), task, row, func(r *http.Request, admit func() error) ([]byte, string, error) {
		if err := admit(); err != nil {
			return nil, "", err
		}
		sends++
		sentBody, readErr := io.ReadAll(r.Body)
		if readErr != nil {
			t.Fatal(readErr)
		}
		key := r.Header.Get("Idempotency-Key")
		if sends == 1 {
			firstKey = key
		}
		if key == "" || key != firstKey || r.URL.String() != "https://beeftv.app/v1/images/generations" || r.Header.Get("Authorization") != "Bearer sk-custom-byok" || string(sentBody) != body {
			t.Fatalf("send %d altered identity: url=%q auth=%q key=%q body=%q", sends, r.URL.String(), r.Header.Get("Authorization"), key, string(sentBody))
		}
		if sends == 1 {
			return nil, "", io.ErrUnexpectedEOF
		}
		return []byte(`{"data":[{"url":"https://example.invalid/cat.png"}]}`), "application/json", nil
	}, noImageWait)
	if err != nil || sends != 2 || len(data) == 0 {
		t.Fatalf("sends=%d len=%d err=%v", sends, len(data), err)
	}
	disabledCfg, _ := json.Marshal(map[string]any{
		"channels": []any{
			map[string]any{"id": "custom-byok", "enabled": false, "baseUrl": "https://beeftv.app/v1", "apiKey": "sk-custom-byok"},
		},
	})
	if err := s.SaveLocalModelConfig(disabledCfg); err != nil {
		t.Fatal(err)
	}
	row.ResponseAccepted = false
	if err := db.Save(row).Error; err != nil {
		t.Fatal(err)
	}
	_, _, err = s.sendImageSubmissionWith(context.Background(), task, row, func(_ *http.Request, admit func() error) ([]byte, string, error) {
		if err := admit(); err != nil {
			return nil, "", err
		}
		sends++
		return []byte(`{"data":[{"url":"https://example.invalid/cat.png"}]}`), "application/json", nil
	}, noImageWait)
	if !errors.Is(err, errImageRecoveryIdentityUnavailable) || sends != 2 {
		t.Fatalf("disabled custom channel still replayed: sends=%d err=%v", sends, err)
	}
}

func TestManagedImageBackground404QueriesOnceAndBacksOffByAge(t *testing.T) {
	t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "true")
	var gets atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			t.Errorf("unexpected %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		gets.Add(1)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(`{"error":{"code":"media_task_not_found","category":"unknown","message":"not established"}}`))
	}))
	defer server.Close()

	svc, db, task, _ := managedMissingImageFixture(t, server.URL)
	attempt, _ := svc.repo.LatestRouteAttempt(task.ID)
	row, err := svc.repo.ImageSubmission(attempt.ID, task.ID, task.UserID)
	if err != nil {
		t.Fatal(err)
	}
	row.CreatedAt = time.Now().Add(-3 * time.Hour)
	if err := db.Save(row).Error; err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(generation.WithEndpoints(context.Background(), generation.Endpoints{BeefTVVideoBaseURL: server.URL}), 2*time.Second)
	defer cancel()
	_ = svc.recoverFailedImage(ctx, task)

	if gets.Load() != 1 {
		t.Fatalf("background 404 pass made %d GETs, want 1 (no duplicate settlement query)", gets.Load())
	}
	latest, _ := svc.repo.Task(task.ID)
	if latest.RecoveryOutcome != nil {
		t.Fatalf("unexpired missing submission should not conclude early: %+v", latest.RecoveryOutcome)
	}
	if latest.NextPollAt == nil || time.Until(*latest.NextPollAt) < 10*time.Minute {
		t.Fatalf("aged missing submission did not back off: next_poll_at=%v", latest.NextPollAt)
	}
}

func TestLegacyImageUnrecoverableStillHydratesReceiptJobIDForSettlement(t *testing.T) {
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	s, db, _, _ := creationTestService(t)
	var polls atomic.Int32
	gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/v1/images/jobs/job-legacy-receipt-1" {
			t.Errorf("unexpected request: %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
			return
		}
		polls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"id":            "job-legacy-receipt-1",
			"status":        "failed",
			"billing_state": "refunded",
		})
	}))
	defer gateway.Close()

	inputJSON, _ := json.Marshal(canvasGenerationInput{
		Mode: "image",
		Config: providerConfig{
			BaseURL: gateway.URL,
			APIKey:  "test-key",
			Model:   "gpt-image-1",
		},
	})
	now := time.Now()
	task := model.Task{
		ID:        "legacy-img-receipt-settle",
		UserID:    "user",
		Type:      "canvas_image",
		Status:    model.TaskStatusFailed,
		Stage:     "submission_unknown",
		InputJSON: string(inputJSON),
		CreatedAt: now,
		UpdatedAt: now,
	}
	receipt := model.ApiCallLog{
		ID:           "receipt-legacy-1",
		UserID:       task.UserID,
		TaskID:       task.ID,
		Capability:   "image",
		RequestKind:  "create",
		Method:       http.MethodPost,
		StatusCode:   http.StatusBadGateway,
		ResponseBody: `{"error":{"code":"image_result_expired","message":"expired"},"job_id":"job-legacy-receipt-1"}`,
		StartedAt:    now,
		CreatedAt:    now,
	}
	for _, row := range []any{&task, &receipt} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}

	ctx := generation.WithEndpoints(context.Background(), generation.Endpoints{BeefTVVideoBaseURL: gateway.URL})
	if err := s.recoverFailedImage(ctx, task); err != nil {
		t.Fatal(err)
	}
	updated, err := s.Task("user", task.ID)
	if err != nil {
		t.Fatal(err)
	}
	if polls.Load() != 1 {
		t.Fatalf("legacy settlement polls = %d, want 1", polls.Load())
	}
	if updated.ImageJobID != "job-legacy-receipt-1" {
		t.Fatalf("ImageJobID = %q, want job-legacy-receipt-1", updated.ImageJobID)
	}
	if updated.BeefBillingState == nil || *updated.BeefBillingState != "refunded" {
		t.Fatalf("BeefBillingState = %v, want refunded", updated.BeefBillingState)
	}
}

func TestManagedImageUnrecoverableStopsBackgroundRecheckAfter24Hours(t *testing.T) {
	svc, db, task, row, _ := imageSubmissionFixture(t, false)
	expiredAt := time.Now().Add(-25 * time.Hour)
	task.Status = model.TaskStatusFailed
	task.InputJSON = `{"config":{"channelId":"beeftv","credentialRef":"beeftv"}}`
	old := localtask.RecoveryUnrecoverable
	task.RecoveryOutcome = &old
	task.CreatedAt = expiredAt
	if err := db.Save(&task).Error; err != nil {
		t.Fatal(err)
	}
	attempt, _ := svc.repo.LatestRouteAttempt(task.ID)
	attempt.ChannelID = beeftv.ChannelID
	attempt.StartedAt = expiredAt
	if err := svc.repo.SaveRouteAttempt(attempt); err != nil {
		t.Fatal(err)
	}

	var gets atomic.Int32
	var statusCode atomic.Int32
	statusCode.Store(http.StatusNotFound)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gets.Add(1)
		w.WriteHeader(int(statusCode.Load()))
	}))
	defer server.Close()

	wire, _ := svc.imageSubmissionWire(row)
	wire.URL, wire.ChannelID = server.URL+"/v1/images/generations", beeftv.ChannelID
	row.QueryCipher, _ = svc.managedImageQueryCipher(task, wire)
	row.RequestCipher, row.SendCount, row.CreatedAt = "", 1, expiredAt
	if err := db.Save(row).Error; err != nil {
		t.Fatal(err)
	}

	if svc.mediaAttempts().ManagedImageNeedsRecheck(task) {
		t.Fatal("25h-old unrecoverable managed task should stop background recheck")
	}
	candidates, err := svc.repo.FailedImagesForRecovery("", 8)
	if err != nil {
		t.Fatal(err)
	}
	if len(candidates) != 0 {
		t.Fatalf("expected 0 background recovery candidates for 25h-old task, got %d", len(candidates))
	}

	// Cross-offset UTC vs +08:00 timestamp comparison in SQLite must stay aligned with Go instant age.
	utcExpired := time.Now().UTC().Add(-25 * time.Hour)
	if err := db.Model(&model.ImageSubmission{}).Where("attempt_id = ?", row.AttemptID).Update("created_at", utcExpired).Error; err != nil {
		t.Fatal(err)
	}
	if candidates, err := svc.repo.FailedImagesForRecovery("", 8); err != nil || len(candidates) != 0 {
		t.Fatalf("UTC 25h-old task leaked into FailedImagesForRecovery: err=%v len=%d", err, len(candidates))
	}
	fixedPlus8 := time.FixedZone("UTC+8", 8*3600)
	plus8Expired := time.Now().In(fixedPlus8).Add(-25 * time.Hour)
	if err := db.Model(&model.ImageSubmission{}).Where("attempt_id = ?", row.AttemptID).Update("created_at", plus8Expired).Error; err != nil {
		t.Fatal(err)
	}
	if candidates, err := svc.repo.FailedImagesForRecovery("", 8); err != nil || len(candidates) != 0 {
		t.Fatalf("+08:00 25h-old task leaked into FailedImagesForRecovery: err=%v len=%d", err, len(candidates))
	}
	utcRecent := time.Now().UTC().Add(-23 * time.Hour)
	if err := db.Model(&model.ImageSubmission{}).Where("attempt_id = ?", row.AttemptID).Update("created_at", utcRecent).Error; err != nil {
		t.Fatal(err)
	}
	if candidates, err := svc.repo.FailedImagesForRecovery("", 8); err != nil || len(candidates) != 1 || candidates[0].ID != task.ID {
		t.Fatalf("UTC 23h-old task omitted from FailedImagesForRecovery: err=%v candidates=%+v", err, candidates)
	}
	if err := db.Model(&model.ImageSubmission{}).Where("attempt_id = ?", row.AttemptID).Update("created_at", expiredAt).Error; err != nil {
		t.Fatal(err)
	}

	// Background recovery does not hit API for expired unrecoverable task.
	ctx := generation.WithEndpoints(context.Background(), generation.Endpoints{BeefTVVideoBaseURL: server.URL})
	if err := svc.recoverFailedImage(ctx, task); err != nil {
		t.Fatalf("background recoverFailedImage returned unexpected error: %v", err)
	}
	if gets.Load() != 0 {
		t.Fatalf("background recovery queried API %d times for 25h-old task, want 0", gets.Load())
	}

	// End-to-end manual recovery via RecoverTask still queries API on demand, and keeps NextPollAt nil when still 404.
	if _, err := svc.RecoverTask(localtask.WithManualRecovery(ctx), task.UserID, task.ID); err != nil {
		t.Fatalf("manual RecoverTask(404) returned unexpected error: %v", err)
	}
	if gets.Load() != 1 {
		t.Fatalf("manual RecoverTask(404) queried API %d times, want 1", gets.Load())
	}
	afterManual, err := svc.repo.Task(task.ID)
	if err != nil {
		t.Fatal(err)
	}
	if afterManual.RecoveryOutcome == nil || *afterManual.RecoveryOutcome != localtask.RecoveryUnrecoverable {
		t.Fatalf("manual 404 changed RecoveryOutcome: %+v", afterManual.RecoveryOutcome)
	}
	if afterManual.NextPollAt != nil {
		t.Fatalf("manual 404 re-armed background NextPollAt for 25h-old task: %v", afterManual.NextPollAt)
	}

	// Manual recovery hitting transient 502 on a 25h-old task surfaces error without clearing RecoveryOutcome or re-arming polling.
	statusCode.Store(http.StatusBadGateway)
	transientCtx, cancelTransient := context.WithTimeout(localtask.WithManualRecovery(ctx), 250*time.Millisecond)
	defer cancelTransient()
	transientRes, err := svc.RecoverTask(transientCtx, task.UserID, task.ID)
	if err != nil {
		t.Fatalf("manual RecoverTask(502) returned unexpected error: %v", err)
	}
	if gets.Load() < 2 {
		t.Fatalf("manual RecoverTask(502) queried API %d times, want >= 2", gets.Load())
	}
	if transientRes == nil || transientRes.RecoveryLastError == "" {
		t.Fatalf("manual RecoverTask(502) omitted RecoveryLastError: %+v", transientRes)
	}
	afterTransient, err := svc.repo.Task(task.ID)
	if err != nil {
		t.Fatal(err)
	}
	if afterTransient.RecoveryOutcome == nil || *afterTransient.RecoveryOutcome != localtask.RecoveryUnrecoverable {
		t.Fatalf("manual 502 cleared RecoveryOutcome: %+v", afterTransient.RecoveryOutcome)
	}
	if afterTransient.NextPollAt != nil {
		t.Fatalf("manual 502 re-armed NextPollAt: %v", afterTransient.NextPollAt)
	}
	if candidates, err := svc.repo.FailedImagesForRecovery("", 8); err != nil || len(candidates) != 0 {
		t.Fatalf("manual 502 leaked 25h-old task back into background recovery: err=%v len=%d", err, len(candidates))
	}

	// Retried route_run with a fresh submission (<24h) must still get automatic recheck even when task.CreatedAt > 24h.
	task.RouteRun = 2
	if err := db.Save(&task).Error; err != nil {
		t.Fatal(err)
	}
	freshAt := time.Now().Add(-time.Hour)
	retryAttempt := &model.RouteAttempt{
		ID:            "retry-attempt-2",
		TaskID:        task.ID,
		RouteRun:      2,
		AttemptNumber: 1,
		ChannelID:     beeftv.ChannelID,
		Status:        "dispatching",
		DispatchState: "submission_unknown",
		StartedAt:     freshAt,
	}
	if err := db.Create(retryAttempt).Error; err != nil {
		t.Fatal(err)
	}
	retryRow := &model.ImageSubmission{
		AttemptID:   retryAttempt.ID,
		TaskID:      task.ID,
		UserID:      task.UserID,
		QueryCipher: row.QueryCipher,
		SendCount:   1,
		CreatedAt:   freshAt,
	}
	if err := db.Create(retryRow).Error; err != nil {
		t.Fatal(err)
	}
	if !svc.mediaAttempts().ManagedImageNeedsRecheck(task) {
		t.Fatal("retried task with fresh 1h-old submission should still auto-recheck")
	}
	candidates, err = svc.repo.FailedImagesForRecovery("", 8)
	if err != nil || len(candidates) != 1 || candidates[0].ID != task.ID {
		t.Fatalf("retried task missing from FailedImagesForRecovery: err=%v candidates=%+v", err, candidates)
	}
}
