package mediaattempt

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"qisitv/backend/internal/beeftv"
	"qisitv/backend/internal/generation"
	"qisitv/backend/internal/model"
)

func TestManagedTaskQueryIsolatesCustomManagedMediaV1FromOfficialCredentials(t *testing.T) {
	conns := &stubManagedConnections{
		apiKey:       "official-live-token",
		baseURL:      "https://beeftv.cn/v1",
		accountID:    "acct-official",
		accountEmail: "official@beeftv.cn",
	}
	svc, repo, secrets := newAuthTestService(t, conns)

	task := model.Task{
		ID:        "task-custom-media-v1",
		UserID:    "user-1",
		Type:      "canvas_audio",
		InputJSON: `{"mode":"audio","config":{"baseUrl":"https://gateway.example.com/v1","model":"custom-stem-v1","mediaProtocolVersion":"managed-media-v1"}}`,
	}
	if err := repo.DB().Create(&task).Error; err != nil {
		t.Fatalf("CreateTask: %v", err)
	}
	wire := WireRequest{
		URL:            "https://gateway.example.com/v1/media/tasks",
		Header:         http.Header{"Authorization": {"Bearer byok-custom-token"}, "Idempotency-Key": {"custom-idem-1"}, beeftv.MediaProtocolHeader: {beeftv.MediaProtocolVersion}},
		ReplayProtocol: beeftv.MediaProtocolVersion,
		MediaType:      "audio",
	}
	rawWire, err := json.Marshal(wire)
	if err != nil {
		t.Fatalf("marshal wire: %v", err)
	}
	encWire, err := secrets.Encrypt(string(rawWire))
	if err != nil {
		t.Fatalf("encrypt wire: %v", err)
	}
	row := &model.ImageSubmission{
		AttemptID:     "attempt-1",
		TaskID:        task.ID,
		UserID:        task.UserID,
		RequestCipher: encWire,
	}
	if err := repo.CreateImageSubmission(row); err != nil {
		t.Fatalf("CreateImageSubmission: %v", err)
	}

	ctx := generation.WithEndpoints(context.Background(), generation.Endpoints{
		BeefTVVideoBaseURL: "https://staging.beeftv.cn",
	})
	query, managed, err := svc.ManagedTaskQuery(ctx, task, row)
	if err != nil {
		t.Fatalf("ManagedTaskQuery failed: %v", err)
	}
	if !managed {
		t.Fatal("expected managed-media-v1 custom submission to be queryable via unified client")
	}
	if query.OfficialManaged {
		t.Fatal("custom managed-media-v1 query must set OfficialManaged=false")
	}
	if query.Client.APIKey != "byok-custom-token" || query.Client.BaseURL != "https://gateway.example.com/v1" {
		t.Fatalf("custom query leaked or altered credentials: base=%q key=%q", query.Client.BaseURL, query.Client.APIKey)
	}
	if query.Client.RefreshCredential != nil || query.Client.AuthAccountHint != nil {
		t.Fatal("custom managed-media-v1 recovery must never attach official RefreshCredential or AuthAccountHint")
	}
	if query.Client.AllowHTTPTest {
		t.Fatal("custom managed-media-v1 recovery must not inherit AllowHTTPTest from unrelated override")
	}

	// Verify saved QueryCipher did not overwrite wire.ChannelID to official beeftv.
	stored, err := repo.ImageSubmission(row.AttemptID, task.ID, task.UserID)
	if err != nil {
		t.Fatalf("reload submission: %v", err)
	}
	if stored.QueryCipher == "" {
		t.Fatal("expected QueryCipher to be persisted")
	}
	plain, err := secrets.Decrypt(stored.QueryCipher)
	if err != nil {
		t.Fatalf("decrypt QueryCipher: %v", err)
	}
	var savedWire WireRequest
	if err := json.Unmarshal([]byte(plain), &savedWire); err != nil {
		t.Fatalf("unmarshal saved wire: %v", err)
	}
	if savedWire.ChannelID == beeftv.ChannelID {
		t.Fatalf("custom managed-media-v1 QueryCipher must not stamp official ChannelID %q", beeftv.ChannelID)
	}
}

func TestCustomManagedMediaV1RealStateMachineBeginRecoveryAndBillingIsolation(t *testing.T) {
	var seenAuth string
	var queryCalls atomic.Int32
	wavBytes := []byte("RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x80\xbb\x00\x00\x00\xee\x02\x00\x02\x00\x10\x00data\x00\x00\x00\x00")
	billingSettled := "settled"
	usageCompleted := "completed"
	chargedQuota := int64(999)
	reconcileDeadline := int64(1893456000)

	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/media/tasks/custom-ref-1":
			queryCalls.Add(1)
			seenAuth = r.Header.Get("Authorization")
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(beeftv.MediaTask{
				TaskRef:           "custom-ref-1",
				TaskID:            "custom-job-42",
				MediaType:         "audio",
				Status:            "completed",
				BillingState:      &billingSettled,
				UsageState:        &usageCompleted,
				ChargedQuota:      &chargedQuota,
				ReconcileDeadline: &reconcileDeadline,
				Outputs: []beeftv.MediaOutput{
					{Kind: "audio", URL: srv.URL + "/out/stem.wav", Mime: "audio/wav"},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/out/stem.wav":
			w.Header().Set("Content-Type", "audio/wav")
			_, _ = w.Write(wavBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	conns := &stubManagedConnections{
		apiKey:       "official-live-token",
		baseURL:      "https://beeftv.cn/v1",
		accountID:    "acct-official",
		accountEmail: "official@beeftv.cn",
	}
	svc, repo, secrets := newAuthTestService(t, conns)

	rawInput := map[string]any{
		"mode": "audio",
		"config": map[string]any{
			"baseUrl":              srv.URL + "/v1",
			"apiKey":               "byok-secret",
			"model":                "custom-stem-v1",
			"mediaProtocolVersion": beeftv.MediaProtocolVersion,
		},
	}
	if err := secrets.Protect(rawInput); err != nil {
		t.Fatalf("Protect: %v", err)
	}
	encBytes, err := json.Marshal(rawInput)
	if err != nil {
		t.Fatalf("marshal protected input: %v", err)
	}
	encInput := string(encBytes)
	leaseUntil := time.Now().Add(time.Minute)
	task := model.Task{
		ID:             "task-real-custom-audio",
		UserID:         "user-1",
		Type:           "canvas_audio",
		Status:         model.TaskStatusRunning,
		RouteRun:       1,
		LeaseOwner:     "worker-1",
		LeaseExpiresAt: &leaseUntil,
		Stage:          "正在连接上游",
		InputJSON:      encInput,
	}
	if err := repo.DB().Create(&task).Error; err != nil {
		t.Fatalf("create task: %v", err)
	}
	attempt := model.RouteAttempt{
		ID:            "attempt-custom-1",
		TaskID:        task.ID,
		RouteRun:      1,
		AttemptNumber: 1,
		Status:        "selected",
		DispatchState: "not_sent",
	}
	if err := repo.DB().Create(&attempt).Error; err != nil {
		t.Fatalf("create attempt: %v", err)
	}

	// 1. Real managedMediaPort.Begin must accept and freeze the custom managed-media-v1 audio request.
	body, err := json.Marshal(beeftv.MediaRequest{
		TaskRef:   "custom-ref-1",
		MediaType: "audio",
		Model:     "custom-stem-v1",
		Operation: "stem_separation",
	})
	if err != nil {
		t.Fatalf("marshal MediaRequest: %v", err)
	}
	ctx := context.Background()
	ctx = context.WithValue(ctx, TaskContext{}, task)
	ctx = context.WithValue(ctx, AttemptContext{}, attempt.ID)
	ctx = context.WithValue(ctx, SubmissionKeyContext{}, "custom-ref-1")
	ctx = generation.WithEndpoints(ctx, generation.Endpoints{BeefTVVideoBaseURL: srv.URL})

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, srv.URL+"/v1/media/tasks", bytes.NewReader(body))
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Authorization", "Bearer byok-secret")
	req.Header.Set("Idempotency-Key", "custom-ref-1")
	req.Header.Set(beeftv.MediaProtocolHeader, beeftv.MediaProtocolVersion)

	port := svc.ManagedPort()
	alreadySent, err := port.Begin(req)
	if err != nil {
		t.Fatalf("real managedMediaPort.Begin rejected custom managed-media-v1 audio task: %v", err)
	}
	if alreadySent {
		t.Fatal("first Begin should report alreadySent=false")
	}

	// 2. Real RecoverImageSubmission must recover the encrypted custom audio task without touching official billing/credentials.
	result, handled, err := svc.RecoverImageSubmission(ctx, task)
	if err != nil || !handled {
		t.Fatalf("RecoverImageSubmission failed for custom managed-media-v1 audio task: handled=%v err=%v", handled, err)
	}
	if queryCalls.Load() != 1 || seenAuth != "Bearer byok-secret" {
		t.Fatalf("unexpected recovery query: calls=%d auth=%q", queryCalls.Load(), seenAuth)
	}
	if result["audio"] == nil {
		t.Fatalf("expected recovered audio payload, got %#v", result)
	}

	// 3. Official BeefTV billing & settlement fields must stay completely clean despite forged gateway fields.
	reloadedTask, err := repo.Task(task.ID)
	if err != nil {
		t.Fatalf("reload task: %v", err)
	}
	if reloadedTask.ImageJobID != "custom-job-42" {
		t.Fatalf("expected generic ImageJobID to update, got %q", reloadedTask.ImageJobID)
	}
	if reloadedTask.BeefBillingState != nil || reloadedTask.BeefUsageState != nil || reloadedTask.BeefReconcileDeadline != nil {
		t.Fatalf("custom gateway polluted official BeefTV settlement columns: billing=%v usage=%v deadline=%v",
			reloadedTask.BeefBillingState, reloadedTask.BeefUsageState, reloadedTask.BeefReconcileDeadline)
	}
	sub, err := repo.ImageSubmission(attempt.ID, task.ID, task.UserID)
	if err != nil {
		t.Fatalf("reload submission: %v", err)
	}
	if sub.SettledQuota != nil {
		t.Fatalf("custom gateway polluted official settled_quota: got %d, want nil", *sub.SettledQuota)
	}
}

func TestSyncFailedImageBeefSettlementSkipsThirdPartyCustomChannel(t *testing.T) {
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")

	var hits atomic.Int32
	thirdParty := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusNotFound)
	}))
	defer thirdParty.Close()

	svc, repo, _ := newAuthTestService(t, &stubManagedConnections{})
	task := model.Task{
		ID:                "task-third-party-img",
		UserID:            "user-1",
		Type:              "canvas_image",
		Status:            model.TaskStatusFailed,
		ImageJobID:        "img_vendor_123",
		ProviderRequestID: "img_vendor_123",
		InputJSON:         `{"mode":"image","config":{"channelId":"custom-vendor","baseUrl":"` + thirdParty.URL + `/api/external/v1","apiKey":"sk-vendor","model":"gpt-image-2.6","interfaceType":"custom-vendor-image"}}`,
	}
	if err := repo.DB().Create(&task).Error; err != nil {
		t.Fatalf("CreateTask: %v", err)
	}
	if err := svc.SyncFailedImageBeefSettlement(context.Background(), &task); err != nil {
		t.Fatalf("SyncFailedImageBeefSettlement: %v", err)
	}
	if got := hits.Load(); got != 0 {
		t.Fatalf("third-party custom channel must never be queried on /images/jobs/, got %d hits", got)
	}
}
