package mediaattempt

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"

	"infinite-canvas/backend/internal/beeftv"
	"infinite-canvas/backend/internal/database"
	"infinite-canvas/backend/internal/generation"
	"infinite-canvas/backend/internal/localcrypto"
	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/repository"
	localtask "infinite-canvas/backend/internal/task"
)

type stubManagedConnections struct {
	mu           sync.Mutex
	apiKey       string
	baseURL      string
	accountID    string
	accountEmail string
	tokenID      string
	err          error
	pending      bool
}

func (c *stubManagedConnections) SystemChannel(string) (*model.ModelChannel, error) {
	return nil, gorm.ErrRecordNotFound
}
func (c *stubManagedConnections) ReadLocalModelConfig() ([]byte, error) { return nil, nil }
func (c *stubManagedConnections) HasManagedCredential() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.apiKey != ""
}
func (c *stubManagedConnections) LookupManagedCredential() (string, string, string, string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.apiKey, c.baseURL, c.accountID, c.tokenID, c.err
}
func (c *stubManagedConnections) ResolveProviderConfig(cfg generation.Config) (generation.Config, error) {
	return cfg, nil
}
func (c *stubManagedConnections) ManagedConnectionInfo() (bool, string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.apiKey == "" {
		return c.pending, ""
	}
	return c.pending, c.accountEmail
}
func (c *stubManagedConnections) set(apiKey, baseURL, accountID, tokenID string, pending bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.apiKey = apiKey
	c.baseURL = baseURL
	c.accountID = accountID
	c.tokenID = tokenID
	c.pending = pending
}

func newAuthTestService(t *testing.T, conns Connections) (*Service, *repository.Repository, localcrypto.TaskCodec) {
	t.Helper()
	dir := t.TempDir()
	db, err := gorm.Open(sqlite.Open(filepath.Join(dir, "test.db")),
		&gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	if err := database.MigrateLocalSchema(db); err != nil {
		t.Fatalf("migrate schema: %v", err)
	}
	repo := repository.New(db)
	secrets := localcrypto.TaskCodec{DataDir: dir}
	svc := New(Dependencies{
		Repository:  repo,
		Secrets:     secrets,
		Connections: conns,
	})
	return svc, repo, secrets
}

func TestManagedTaskQueryAdoptsLiveSameAccountCredentialAndRefreshesOn401(t *testing.T) {
	t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "true")
	var seenAuth []string
	var mu sync.Mutex
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth := r.Header.Get("Authorization")
		mu.Lock()
		seenAuth = append(seenAuth, auth)
		mu.Unlock()
		if auth != "Bearer live-key-2" {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":{"message":"无效的令牌"}}`))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(beeftv.MediaTask{
			TaskRef:   "ref-same-account",
			MediaType: "video",
			Status:    "completed",
			Outputs:   []beeftv.MediaOutput{{Kind: "video", URL: "https://127.0.0.1/final.mp4"}},
		})
	}))
	defer server.Close()

	conns := &stubManagedConnections{
		apiKey:    "live-key-2",
		baseURL:   server.URL + "/v1",
		accountID: "9271",
		tokenID:   "13910",
	}
	svc, repo, secrets := newAuthTestService(t, conns)

	task := model.Task{
		ID:        "task-video-1",
		UserID:    "u1",
		Type:      "canvas_video",
		RouteRun:  1,
		InputJSON: `{"mode":"video","config":{"credentialRef":"beeftv","managedAccountId":"9271"}}`,
	}
	if err := repo.DB().Create(&task).Error; err != nil {
		t.Fatal(err)
	}
	wire := WireRequest{
		ChannelID:      beeftv.ChannelID,
		ReplayProtocol: beeftv.MediaProtocolVersion,
		MediaType:      "video",
		URL:            server.URL + "/v1/media/tasks",
		Header: http.Header{
			"Authorization":   []string{"Bearer dead-key-1"},
			"Idempotency-Key": []string{"ref-same-account"},
		},
	}
	queryCipher, err := svc.ManagedImageQueryCipher(task, wire)
	if err != nil {
		t.Fatal(err)
	}
	row := &model.ImageSubmission{
		AttemptID:   "att-1",
		TaskID:      task.ID,
		UserID:      task.UserID,
		QueryCipher: queryCipher,
		SendCount:   1,
	}

	ctx := generation.WithEndpoints(context.Background(), generation.Endpoints{BeefTVVideoBaseURL: server.URL})
	q, managed, err := svc.ManagedTaskQuery(ctx, task, row)
	if err != nil || !managed {
		t.Fatalf("ManagedTaskQuery failed: managed=%v err=%v", managed, err)
	}
	if q.Client.APIKey != "live-key-2" {
		t.Fatalf("expected live-key-2 adopted upfront, got %q", q.Client.APIKey)
	}
	if q.Client.Headers.Get("Authorization") != "" {
		t.Fatalf("expected stale Authorization stripped from Headers, got %q", q.Client.Headers.Get("Authorization"))
	}
	got, err := q.Client.Query(ctx, q.Key, q.Kind)
	if err != nil || got.Status != "completed" {
		t.Fatalf("Query failed: got=%+v err=%v", got, err)
	}
	mu.Lock()
	if len(seenAuth) != 1 || seenAuth[0] != "Bearer live-key-2" {
		mu.Unlock()
		t.Fatalf("expected single request with live-key-2, saw %v", seenAuth)
	}
	seenAuth = nil
	mu.Unlock()

	// Now simulate in-flight rotation: client starts with dead-key-1 while re-auth is pending,
	// then same-account live-key-2 appears during Wait().
	conns.set("", "", "", "", true)
	q2, _, err := svc.ManagedTaskQuery(ctx, task, row)
	if err != nil {
		t.Fatal(err)
	}
	if q2.Client.APIKey != "dead-key-1" {
		t.Fatalf("expected dead-key-1 while pending, got %q", q2.Client.APIKey)
	}
	var pollSteps atomic.Int32
	q2.Client.Poll = func(context.Context) error {
		if pollSteps.Add(1) == 1 {
			conns.set("live-key-2", server.URL+"/v1", "9271", "13910", false)
		}
		return nil
	}
	res, err := q2.Client.Wait(ctx, q2.Key, q2.Kind, false)
	if err != nil {
		t.Fatalf("Wait failed across in-flight pending->connected rotation: %v", err)
	}
	videoMap, _ := res["video"].(map[string]any)
	if videoMap == nil || videoMap["url"] != "https://127.0.0.1/final.mp4" {
		t.Fatalf("unexpected Wait result: %#v", res)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(seenAuth) != 2 || seenAuth[0] != "Bearer dead-key-1" || seenAuth[1] != "Bearer live-key-2" {
		t.Fatalf("expected [dead-key-1, live-key-2], saw %v", seenAuth)
	}
	_ = secrets
}

func TestManagedTaskQueryAndPortRefuseCrossAccountCredentialSwap(t *testing.T) {
	t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "true")
	var sawOtherKey atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") == "Bearer account-b-key" {
			sawOtherKey.Store(true)
		}
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":{"message":"无效的令牌"}}`))
	}))
	defer server.Close()

	conns := &stubManagedConnections{
		apiKey:       "account-b-key",
		baseURL:      server.URL + "/v1",
		accountID:    "8888",
		accountEmail: "bob@example.com",
		tokenID:      "20001",
	}
	svc, _, _ := newAuthTestService(t, conns)
	task := model.Task{
		ID:        "task-account-a",
		UserID:    "u1",
		Type:      "canvas_video",
		InputJSON: `{"mode":"video","config":{"credentialRef":"beeftv","managedAccountId":"9271","managedAccountEmail":"alice@example.com"}}`,
	}
	wire := WireRequest{
		ChannelID:      beeftv.ChannelID,
		ReplayProtocol: beeftv.MediaProtocolVersion,
		MediaType:      "video",
		URL:            server.URL + "/v1/media/tasks",
		Header: http.Header{
			"Authorization":   []string{"Bearer account-a-dead-key"},
			"Idempotency-Key": []string{"ref-account-a"},
		},
	}
	cipher, err := svc.ManagedImageQueryCipher(task, wire)
	if err != nil {
		t.Fatal(err)
	}
	row := &model.ImageSubmission{AttemptID: "att-a", TaskID: task.ID, UserID: task.UserID, QueryCipher: cipher}

	ctx := generation.WithEndpoints(context.Background(), generation.Endpoints{BeefTVVideoBaseURL: server.URL})
	q, managed, err := svc.ManagedTaskQuery(ctx, task, row)
	if err != nil || !managed {
		t.Fatalf("ManagedTaskQuery: managed=%v err=%v", managed, err)
	}
	if q.Client.APIKey != "account-a-dead-key" {
		t.Fatalf("cross-account key must not be adopted; got %q", q.Client.APIKey)
	}
	q.Client.Poll = func(context.Context) error { return nil }
	_, err = q.Client.Wait(ctx, q.Key, q.Kind, false)
	if !beeftv.IsMediaTaskAuthError(err) {
		t.Fatalf("expected MediaTaskAuthError, got %v", err)
	}
	if !strings.Contains(err.Error(), "alice@example.com") || !strings.Contains(err.Error(), "bob@example.com") {
		t.Fatalf("expected switched-account email guidance, got %q", err.Error())
	}
	if sawOtherKey.Load() {
		t.Fatal("account B token was sent for account A task")
	}

	// managedMediaPort.RefreshCredential also rejects mismatched, missing liveAccountID,
	// or legacy tasks without managedAccountId (fail closed on BOTH GET and POST).
	port := managedMediaPort{service: svc}
	taskCtx := context.WithValue(context.Background(), TaskContext{}, task)
	if _, _, status := port.RefreshCredential(taskCtx, server.URL+"/v1", "account-a-dead-key"); status != beeftv.CredentialRefreshNone {
		t.Fatalf("expected CredentialRefreshNone on mismatched account, got %v", status)
	}
	conns.set("key-no-account", server.URL+"/v1", "", "20002", false)
	if _, _, status := port.RefreshCredential(taskCtx, server.URL+"/v1", "account-a-dead-key"); status != beeftv.CredentialRefreshNone {
		t.Fatalf("expected CredentialRefreshNone when task has managedAccountId but liveAccountID is empty, got %v", status)
	}
	conns.set("account-b-key", server.URL+"/v1", "8888", "20001", false)
	legacyTask := model.Task{
		ID:        "task-legacy-no-account",
		UserID:    "u1",
		Type:      "canvas_video",
		InputJSON: `{"mode":"video","config":{"credentialRef":"beeftv"}}`,
	}
	legacyQ, legacyManaged, legacyErr := svc.ManagedTaskQuery(ctx, legacyTask, row)
	if legacyErr != nil || !legacyManaged {
		t.Fatalf("legacy ManagedTaskQuery: managed=%v err=%v", legacyManaged, legacyErr)
	}
	if legacyQ.Client.APIKey != "account-a-dead-key" {
		t.Fatalf("legacy task without managedAccountId must fail closed on GET, got %q", legacyQ.Client.APIKey)
	}
	legacyCtx := context.WithValue(context.Background(), TaskContext{}, legacyTask)
	if _, _, status := port.RefreshCredential(legacyCtx, server.URL+"/v1", "account-a-dead-key"); status != beeftv.CredentialRefreshNone {
		t.Fatalf("expected CredentialRefreshNone for legacy task without managedAccountId, got %v", status)
	}

	// Same key with /v1 vs bare origin on official beeftv.cn must return None (no redundant 401 retry).
	conns.set("same-live-key", "https://beeftv.cn", "9271", "13910", false)
	if _, _, status := port.RefreshCredential(taskCtx, "https://beeftv.cn/v1", "same-live-key"); status != beeftv.CredentialRefreshNone {
		t.Fatalf("expected CredentialRefreshNone for same key with bare vs /v1 origin, got %v", status)
	}
}

func TestCompatibleManagedBaseURLAndRewriteOrigin(t *testing.T) {
	if !compatibleManagedBaseURL("https://beeftv.app/v1", "https://beeftv.cn/v1") {
		t.Fatal("expected beeftv.app -> beeftv.cn compatible")
	}
	if got := rewriteManagedURLOrigin("https://beeftv.app/v1/media/tasks", "https://beeftv.cn/v1"); got != "https://beeftv.cn/v1/media/tasks" {
		t.Fatalf("unexpected rewritten URL: %q", got)
	}
	if compatibleManagedBaseURL("https://beeftv.cn/v1", "https://evil.example/v1") {
		t.Fatal("expected non-BeefTV liveBase rejected")
	}
	if compatibleManagedBaseURL("https://evil.example/v1", "https://beeftv.cn/v1") {
		t.Fatal("expected non-BeefTV curBase rejected")
	}
	if compatibleManagedBaseURL("https://evil.example/v1", "") {
		t.Fatal("expected empty liveBase with non-BeefTV curBase rejected (fail closed)")
	}
	if !compatibleManagedBaseURL("https://beeftv.cn/v1", "") {
		t.Fatal("expected empty liveBase with official BeefTV curBase allowed")
	}
	if got := rewriteManagedURLOrigin("https://evil.example/v1/media/tasks", "https://beeftv.cn/v1"); got != "https://evil.example/v1/media/tasks" {
		t.Fatalf("must not rewrite non-BeefTV URL, got %q", got)
	}
}

func TestResolveMissingManagedSubmissionAdoptsLiveKeyOnlyWhenAccountVerified(t *testing.T) {
	t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "true")
	var lastAuth atomic.Value
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lastAuth.Store(r.Header.Get("Authorization"))
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(beeftv.MediaTask{
			TaskRef:   r.Header.Get("Idempotency-Key"),
			MediaType: "video",
			Status:    "queued",
		})
	}))
	defer server.Close()

	conns := &stubManagedConnections{
		apiKey:    "live-key-verified",
		baseURL:   server.URL + "/v1",
		accountID: "9271",
		tokenID:   "13910",
	}
	svc, repo, secrets := newAuthTestService(t, conns)

	runCase := func(taskID, inputJSON, wantAuth string) {
		t.Helper()
		task := model.Task{
			ID:        taskID,
			UserID:    "u1",
			Type:      "canvas_video",
			RouteRun:  1,
			InputJSON: inputJSON,
		}
		if err := repo.DB().Create(&task).Error; err != nil {
			t.Fatal(err)
		}
		attempt := model.RouteAttempt{
			ID:            "att-" + taskID,
			TaskID:        task.ID,
			RouteRun:      1,
			AttemptNumber: 1,
			ChannelID:     beeftv.ChannelID,
			Status:        "dispatching",
		}
		if err := repo.DB().Create(&attempt).Error; err != nil {
			t.Fatal(err)
		}
		wire := WireRequest{
			ChannelID:      beeftv.ChannelID,
			ReplayProtocol: beeftv.MediaProtocolVersion,
			MediaType:      "video",
			URL:            server.URL + "/v1/media/tasks",
			Header: http.Header{
				"Authorization":   []string{"Bearer frozen-old-key"},
				"Idempotency-Key": []string{"ref-" + taskID},
			},
			Body: []byte(`{"task_ref":"ref-` + taskID + `"}`),
		}
		rawWire, _ := json.Marshal(wire)
		reqCipher, err := secrets.Encrypt(string(rawWire))
		if err != nil {
			t.Fatal(err)
		}
		queryCipher, err := svc.ManagedImageQueryCipher(task, wire)
		if err != nil {
			t.Fatal(err)
		}
		row := model.ImageSubmission{
			AttemptID:     attempt.ID,
			TaskID:        task.ID,
			UserID:        task.UserID,
			RequestCipher: reqCipher,
			QueryCipher:   queryCipher,
			CreatedAt:     time.Now(),
			SendCount:     1,
		}
		if err := repo.DB().Create(&row).Error; err != nil {
			t.Fatal(err)
		}
		ctx := localtask.WithManualRecovery(generation.WithEndpoints(context.Background(), generation.Endpoints{BeefTVVideoBaseURL: server.URL}))
		outcome, resubmitted, err := svc.ResolveMissingManagedSubmission(ctx, task)
		if err != nil || outcome != "" || !resubmitted {
			t.Fatalf("%s: outcome=%q resubmitted=%v err=%v", taskID, outcome, resubmitted, err)
		}
		if got, _ := lastAuth.Load().(string); got != wantAuth {
			t.Fatalf("%s: POST Authorization=%q, want %q", taskID, got, wantAuth)
		}
	}

	// Verified same account -> POST resubmit adopts live key.
	runCase("verified", `{"mode":"video","config":{"credentialRef":"beeftv","managedAccountId":"9271"}}`, "Bearer live-key-verified")
	// Legacy task without managedAccountId -> POST resubmit keeps frozen key (never bills unverified account).
	runCase("legacy", `{"mode":"video","config":{"credentialRef":"beeftv"}}`, "Bearer frozen-old-key")
}

func TestResolveMissingManagedSubmission401ReturnsUnrecoverableNotNoResult(t *testing.T) {
	t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "true")
	for _, statusCode := range []int{http.StatusUnauthorized, http.StatusForbidden} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(statusCode)
			_, _ = w.Write([]byte(`{"error":{"message":"无效的令牌"}}`))
		}))
		svc, repo, secrets := newAuthTestService(t, &stubManagedConnections{})
		task := model.Task{
			ID:        "task-resubmit-auth",
			UserID:    "u1",
			Type:      "canvas_video",
			RouteRun:  1,
			InputJSON: `{"mode":"video","config":{"credentialRef":"beeftv","managedAccountId":"9271"}}`,
		}
		if err := repo.DB().Create(&task).Error; err != nil {
			server.Close()
			t.Fatal(err)
		}
		attempt := model.RouteAttempt{ID: "att-auth", TaskID: task.ID, RouteRun: 1, AttemptNumber: 1, ChannelID: beeftv.ChannelID, Status: "dispatching"}
		if err := repo.DB().Create(&attempt).Error; err != nil {
			server.Close()
			t.Fatal(err)
		}
		wire := WireRequest{
			ChannelID:      beeftv.ChannelID,
			ReplayProtocol: beeftv.MediaProtocolVersion,
			MediaType:      "video",
			URL:            server.URL + "/v1/media/tasks",
			Header:         http.Header{"Authorization": []string{"Bearer dead"}, "Idempotency-Key": []string{"ref-resubmit-auth"}},
			Body:           []byte(`{"task_ref":"ref-resubmit-auth"}`),
		}
		rawWire, _ := json.Marshal(wire)
		reqCipher, _ := secrets.Encrypt(string(rawWire))
		queryCipher, _ := svc.ManagedImageQueryCipher(task, wire)
		row := model.ImageSubmission{AttemptID: attempt.ID, TaskID: task.ID, UserID: task.UserID, RequestCipher: reqCipher, QueryCipher: queryCipher, CreatedAt: time.Now(), SendCount: 1}
		if err := repo.DB().Create(&row).Error; err != nil {
			server.Close()
			t.Fatal(err)
		}
		ctx := localtask.WithManualRecovery(generation.WithEndpoints(context.Background(), generation.Endpoints{BeefTVVideoBaseURL: server.URL}))
		outcome, resubmitted, err := svc.ResolveMissingManagedSubmission(ctx, task)
		server.Close()
		if err != nil || resubmitted || outcome != localtask.RecoveryUnrecoverable {
			t.Fatalf("status=%d: expected RecoveryUnrecoverable (explicit user-confirm gate, never RecoveryNoResult), got outcome=%q resubmitted=%v err=%v", statusCode, outcome, resubmitted, err)
		}
	}
}

type noopRuntime struct{}

func (noopRuntime) IsDraining() bool                                                { return false }
func (noopRuntime) Go(fn func()) bool                                               { go fn(); return true }
func (noopRuntime) ForTask(ctx context.Context, _ model.Task) context.Context       { return ctx }
func (noopRuntime) Bind(ctx context.Context, _ generation.CallMeta) context.Context { return ctx }
func (noopRuntime) Receipts(ctx context.Context) context.Context                    { return ctx }
func (noopRuntime) HasAccounting() bool                                             { return false }

func TestRecoverFailedImage401MakesSingleHTTPRequestAndBacksOff15Min(t *testing.T) {
	t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "true")
	var httpCalls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		httpCalls.Add(1)
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":{"message":"无效的令牌"}}`))
	}))
	defer server.Close()

	dir := t.TempDir()
	db, err := gorm.Open(sqlite.Open(filepath.Join(dir, "test.db")), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatal(err)
	}
	if err := database.MigrateLocalSchema(db); err != nil {
		t.Fatal(err)
	}
	repo := repository.New(db)
	secrets := localcrypto.TaskCodec{DataDir: dir}
	svc := New(Dependencies{
		Repository:  repo,
		Secrets:     secrets,
		Connections: &stubManagedConnections{},
		Runtime:     noopRuntime{},
	})

	task := model.Task{
		ID:        "task-img-recover-401",
		UserID:    "u1",
		Type:      "canvas_image",
		Status:    model.TaskStatusFailed,
		Stage:     "submission_unknown",
		RouteRun:  1,
		InputJSON: `{"mode":"image","config":{"credentialRef":"beeftv","managedAccountId":"9271","managedAccountEmail":"alice@example.com"}}`,
	}
	if err := repo.DB().Create(&task).Error; err != nil {
		t.Fatal(err)
	}
	attempt := model.RouteAttempt{ID: "att-img-401", TaskID: task.ID, RouteRun: 1, AttemptNumber: 1, ChannelID: beeftv.ChannelID, Status: "dispatching", DispatchState: "submission_unknown"}
	if err := repo.DB().Create(&attempt).Error; err != nil {
		t.Fatal(err)
	}
	wire := WireRequest{
		ChannelID:      beeftv.ChannelID,
		ReplayProtocol: beeftv.MediaProtocolVersion,
		MediaType:      "image",
		URL:            server.URL + "/v1/media/tasks",
		Header:         http.Header{"Authorization": []string{"Bearer dead-key"}, "Idempotency-Key": []string{"ref-img-401"}},
	}
	queryCipher, err := svc.ManagedImageQueryCipher(task, wire)
	if err != nil {
		t.Fatal(err)
	}
	row := model.ImageSubmission{AttemptID: attempt.ID, TaskID: task.ID, UserID: task.UserID, QueryCipher: queryCipher, CreatedAt: time.Now(), SendCount: 1}
	if err := repo.DB().Create(&row).Error; err != nil {
		t.Fatal(err)
	}

	ctx := generation.WithEndpoints(context.Background(), generation.Endpoints{BeefTVVideoBaseURL: server.URL})
	before := time.Now()
	recErr := svc.RecoverFailedImage(ctx, task)
	if !beeftv.IsMediaTaskAuthError(recErr) {
		t.Fatalf("expected MediaTaskAuthError, got %v", recErr)
	}
	if !strings.Contains(recErr.Error(), "alice@example.com") || !strings.Contains(recErr.Error(), "连接已断开") {
		t.Fatalf("expected disconnected email guidance, got %q", recErr.Error())
	}
	if httpCalls.Load() != 1 {
		t.Fatalf("RecoverFailedImage on 401 sent %d HTTP requests, want 1 (must skip SyncFailedImageBeefSettlement)", httpCalls.Load())
	}
	stored, err := repo.Task(task.ID)
	if err != nil {
		t.Fatal(err)
	}
	if stored.RecoveryOutcome != nil {
		t.Fatalf("expected nil RecoveryOutcome (stay retrievable), got %q", *stored.RecoveryOutcome)
	}
	if stored.NextPollAt == nil || stored.NextPollAt.Sub(before) < 14*time.Minute {
		t.Fatalf("expected >=15m auth backoff, got NextPollAt=%v", stored.NextPollAt)
	}
}

func TestShouldDeferImageRecoveryStopsHotLoopOnMediaTaskAuthError(t *testing.T) {
	svc, repo, _ := newAuthTestService(t, nil)
	task := model.Task{
		ID:        "task-img-auth",
		UserID:    "u1",
		Type:      "canvas_image",
		RouteRun:  1,
		InputJSON: `{"mode":"image","config":{"credentialRef":"beeftv","managedAccountId":"9271","managedAccountEmail":"alice@example.com"}}`,
	}
	if err := repo.DB().Create(&task).Error; err != nil {
		t.Fatal(err)
	}
	attempt := model.RouteAttempt{
		ID:            "att-img-auth",
		TaskID:        task.ID,
		RouteRun:      1,
		AttemptNumber: 1,
		ChannelID:     beeftv.ChannelID,
		Status:        "dispatching",
	}
	if err := repo.DB().Create(&attempt).Error; err != nil {
		t.Fatal(err)
	}
	row := model.ImageSubmission{
		AttemptID: attempt.ID,
		TaskID:    task.ID,
		UserID:    task.UserID,
		SendCount: 1,
	}
	if err := repo.DB().Create(&row).Error; err != nil {
		t.Fatal(err)
	}

	authErr := generation.SubmissionUnknownError{Cause: &beeftv.MediaTaskAuthError{StatusCode: http.StatusUnauthorized}}
	if svc.ShouldDeferImageRecovery(task, authErr, false) {
		t.Fatal("MediaTaskAuthError must exit running defer loop into recoverable failed(submission_unknown)")
	}
	if ImageTaskEnded(authErr) {
		t.Fatal("MediaTaskAuthError must not be classified as terminal ended")
	}
}
