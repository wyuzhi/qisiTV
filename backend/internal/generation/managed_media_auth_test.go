package generation

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"

	"infinite-canvas/backend/internal/beeftv"
)

type stubManagedMediaPort struct {
	mu          sync.Mutex
	sent        bool
	refreshFunc func(ctx context.Context, curBase, curKey string) (string, string, beeftv.CredentialRefreshStatus)
}

func (p *stubManagedMediaPort) Sent(context.Context) (bool, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.sent, nil
}

func (p *stubManagedMediaPort) Begin(*http.Request) (bool, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	prev := p.sent
	p.sent = true
	return prev, nil
}

func (p *stubManagedMediaPort) RefreshCredential(ctx context.Context, curBase, curKey string) (string, string, beeftv.CredentialRefreshStatus) {
	if p.refreshFunc == nil {
		return "", "", beeftv.CredentialRefreshNone
	}
	return p.refreshFunc(ctx, curBase, curKey)
}

func writeTestMediaDiscovery(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set(beeftv.MediaProtocolHeader, beeftv.MediaProtocolVersion)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"media_protocol": beeftv.MediaDiscovery{
			Version:              beeftv.MediaProtocolVersion,
			SupportedMediaTypes:  []string{"video", "image"},
			TaskSubmitURL:        "/v1/media/tasks",
			TaskQueryURLTemplate: "/v1/media/tasks/{task_ref}",
			UploadsURL:           "/v1/media/uploads",
		},
	})
}

func TestExecuteManagedMediaAuthErrorPostSubmitIsSubmissionUnknownNotRejection(t *testing.T) {
	t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "true")

	// Case 1: POST succeeds, then GET hits 401 and account is disconnected -> SubmissionUnknownError (recoverable).
	var getCalls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/v1/models":
			writeTestMediaDiscovery(w)
		case r.Method == http.MethodPost && r.URL.Path == "/v1/media/tasks":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(beeftv.MediaTask{
				TaskRef:   "ref-post-ok-get-401",
				MediaType: "video",
				Status:    "queued",
			})
		case r.Method == http.MethodGet:
			getCalls.Add(1)
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":{"message":"无效的令牌"}}`))
		}
	}))
	defer server.Close()

	port := &stubManagedMediaPort{}
	ctx := WithRuntime(context.Background(), Runtime{
		ManagedMedia: port,
		Endpoints:    Endpoints{BeefTVVideoBaseURL: server.URL},
	})
	client := managedMediaClient(ctx, Config{BaseURL: server.URL + "/v1", APIKey: "old-key"})
	if client.RefreshCredential == nil {
		t.Fatal("managedMediaClient did not wire MediaCredentialPort.RefreshCredential")
	}
	client.Poll = func(context.Context) error { return nil }

	_, err := executeManagedMedia(ctx, client, beeftv.MediaRequest{
		TaskRef:   "ref-post-ok-get-401",
		MediaType: "video",
		Model:     "wan3.0-video",
		Operation: "generate",
	}, nil)
	var unknown SubmissionUnknownError
	if !errors.As(err, &unknown) {
		t.Fatalf("post-submit GET 401 must wrap in SubmissionUnknownError, got %T: %v", err, err)
	}
	if !beeftv.IsMediaTaskAuthError(err) || beeftv.IsDefiniteMediaRejection(err) {
		t.Fatalf("unexpected classification: auth=%v definiteRejection=%v err=%v",
			beeftv.IsMediaTaskAuthError(err), beeftv.IsDefiniteMediaRejection(err), err)
	}
	if getCalls.Load() != 1 {
		t.Fatalf("expected 1 GET 401 before stopping, got %d", getCalls.Load())
	}

	// Case 2: POST itself returns 401 -> definite rejection (NOT SubmissionUnknownError).
	rejectServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/models" {
			writeTestMediaDiscovery(w)
			return
		}
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":{"message":"无效的令牌"}}`))
	}))
	defer rejectServer.Close()

	port2 := &stubManagedMediaPort{}
	ctx2 := WithRuntime(context.Background(), Runtime{
		ManagedMedia: port2,
		Endpoints:    Endpoints{BeefTVVideoBaseURL: rejectServer.URL},
	})
	client2 := managedMediaClient(ctx2, Config{BaseURL: rejectServer.URL + "/v1", APIKey: "bad-key"})
	_, err = executeManagedMedia(ctx2, client2, beeftv.MediaRequest{
		TaskRef:   "ref-post-401",
		MediaType: "video",
		Model:     "wan3.0-video",
		Operation: "generate",
	}, nil)
	if errors.As(err, &unknown) {
		t.Fatalf("pre-submit POST 401 must NOT be SubmissionUnknownError, got %v", err)
	}
	if !beeftv.IsDefiniteMediaRejection(err) {
		t.Fatalf("pre-submit POST 401 must remain definite rejection, got %v", err)
	}

	// Case 3: POST succeeds with old-key, GET hits 401, RefreshCredential supplies new-key -> recovers completed result.
	var keyRotatedCalls atomic.Int32
	rotateServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/v1/models":
			writeTestMediaDiscovery(w)
		case r.Method == http.MethodPost:
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(beeftv.MediaTask{
				TaskRef:   "ref-rotate-ok",
				MediaType: "video",
				Status:    "queued",
			})
		case r.Method == http.MethodGet:
			keyRotatedCalls.Add(1)
			if r.Header.Get("Authorization") != "Bearer new-key" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(beeftv.MediaTask{
				TaskRef:   "ref-rotate-ok",
				MediaType: "video",
				Status:    "completed",
				Outputs:   []beeftv.MediaOutput{{Kind: "video", URL: "https://127.0.0.1/rotated.mp4"}},
			})
		}
	}))
	defer rotateServer.Close()

	port3 := &stubManagedMediaPort{
		refreshFunc: func(_ context.Context, curBase, curKey string) (string, string, beeftv.CredentialRefreshStatus) {
			if curKey == "old-key" {
				return curBase, "new-key", beeftv.CredentialRefreshUpdated
			}
			return "", "", beeftv.CredentialRefreshNone
		},
	}
	ctx3 := WithRuntime(context.Background(), Runtime{
		ManagedMedia: port3,
		Endpoints:    Endpoints{BeefTVVideoBaseURL: rotateServer.URL},
	})
	client3 := managedMediaClient(ctx3, Config{BaseURL: rotateServer.URL + "/v1", APIKey: "old-key"})
	client3.Poll = func(context.Context) error { return nil }
	res, err := executeManagedMedia(ctx3, client3, beeftv.MediaRequest{
		TaskRef:   "ref-rotate-ok",
		MediaType: "video",
		Model:     "wan3.0-video",
		Operation: "generate",
	}, nil)
	if err != nil {
		t.Fatalf("expected seamless recovery after credential rotation, got %v", err)
	}
	videoMap, _ := res["video"].(map[string]any)
	if videoMap == nil || videoMap["url"] != "https://127.0.0.1/rotated.mp4" {
		t.Fatalf("unexpected rotated result: %#v", res)
	}
	if keyRotatedCalls.Load() != 2 {
		t.Fatalf("expected 2 GETs (old 401 + new 200), got %d", keyRotatedCalls.Load())
	}

	// Case 4: ClassifyError & ApplyAppFailureWrappers classify raw MediaTaskAuthError as CategoryAuth
	// while keeping SubmissionUnknownError-wrapped MediaTaskAuthError as CategorySubmissionUncertain with email attribution.
	rawAuthErr := &beeftv.MediaTaskAuthError{
		StatusCode:          http.StatusUnauthorized,
		RequestID:           "req-401",
		TaskAccountEmail:    "alice@example.com",
		CurrentAccountEmail: "bob@example.com",
	}
	rawFailure := ClassifyError(rawAuthErr)
	if rawFailure.Category != CategoryAuth || rawFailure.RequestID != "req-401" || rawFailure.Reason != rawAuthErr.Reason() || rawFailure.Action != rawAuthErr.Action() {
		t.Fatalf("raw MediaTaskAuthError classified wrongly: %+v", rawFailure)
	}
	wrappedAuthErr := SubmissionUnknownError{Cause: rawAuthErr}
	wrappedFailure := ApplyAppFailureWrappers(wrappedAuthErr, ClassifyError(wrappedAuthErr))
	if wrappedFailure.Category != CategorySubmissionUncertain || !wrappedFailure.Uncertain || wrappedFailure.RequestID != "req-401" || wrappedFailure.Reason != rawAuthErr.Reason() || wrappedFailure.Action != rawAuthErr.Action() {
		t.Fatalf("wrapped MediaTaskAuthError classified wrongly: %+v", wrappedFailure)
	}
}

func TestResolveManagedBeefTVSecretsStripsStaleAccountFieldsOnLocalFallback(t *testing.T) {
	input := map[string]any{
		"mode": "video",
		"config": map[string]any{
			"credentialRef":       beeftv.CredentialRef,
			"managedAccountId":    "stale-9271",
			"managedAccountEmail": "stale@example.com",
			"managedTokenId":      "stale-10902",
			"model":               "wan3.0-video",
		},
	}
	readLocal := func() ([]byte, error) {
		return []byte(`{"channels":[{"id":"beeftv","apiKey":"local-manual-key","baseUrl":"https://beeftv.cn"}]}`), nil
	}
	resolved, err := ResolveManagedBeefTVSecrets(input, nil, readLocal)
	if err != nil {
		t.Fatalf("ResolveManagedBeefTVSecrets: %v", err)
	}
	cfg, _ := resolved["config"].(map[string]any)
	if cfg["apiKey"] != "local-manual-key" {
		t.Fatalf("expected local fallback apiKey, got %#v", cfg)
	}
	for _, staleKey := range []string{"managedAccountId", "managedAccountEmail", "managedTokenId"} {
		if _, exists := cfg[staleKey]; exists {
			t.Fatalf("stale %s survived local-config fallback: %#v", staleKey, cfg)
		}
	}
}
