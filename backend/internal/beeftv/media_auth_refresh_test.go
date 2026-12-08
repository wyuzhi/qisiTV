package beeftv

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

func TestQueryAuthErrorIsNotDefiniteRejection(t *testing.T) {
	t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "true")
	for _, status := range []int{http.StatusUnauthorized, http.StatusForbidden} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("X-Request-Id", "req-auth-1")
			w.WriteHeader(status)
			_, _ = w.Write([]byte(`{"error":{"code":"invalid_token","message":"token revoked"}}`))
		}))
		client := &MediaClient{BaseURL: server.URL + "/v1", APIKey: "dead-key", AllowHTTPTest: true}
		_, err := client.Query(context.Background(), "ref-auth", "video")
		server.Close()

		if !IsMediaTaskAuthError(err) {
			t.Fatalf("status=%d: expected MediaTaskAuthError, got %v", status, err)
		}
		if IsDefiniteMediaRejection(err) || IsTerminalMediaTaskError(err) || IsMediaTaskNotFound(err) {
			t.Fatalf("status=%d: query auth error misclassified: rejected=%v terminal=%v missing=%v err=%v",
				status, IsDefiniteMediaRejection(err), IsTerminalMediaTaskError(err), IsMediaTaskNotFound(err), err)
		}
		submitErr := &MediaHTTPError{StatusCode: status}
		if !IsDefiniteMediaRejection(submitErr) || IsMediaTaskAuthError(submitErr) {
			t.Fatalf("status=%d: submit auth error must remain definite rejection", status)
		}
	}
}

func TestWaitAuthRefreshStopsFastWhenDisconnected(t *testing.T) {
	t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "true")
	prevPoll, prevGrace, prevMax := mediaPollInterval, mediaWaitAuthSwitchGrace, mediaWaitAuthPendingMax
	mediaPollInterval = 5 * time.Millisecond
	mediaWaitAuthSwitchGrace = 10 * time.Millisecond
	mediaWaitAuthPendingMax = 80 * time.Millisecond
	t.Cleanup(func() {
		mediaPollInterval, mediaWaitAuthSwitchGrace, mediaWaitAuthPendingMax = prevPoll, prevGrace, prevMax
	})

	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":{"message":"无效的令牌"}}`))
	}))
	defer server.Close()

	// Case 1: no RefreshCredential callback -> immediate stop on 1st 401.
	calls.Store(0)
	c1 := &MediaClient{BaseURL: server.URL + "/v1", APIKey: "dead-key", AllowHTTPTest: true}
	_, err := c1.Wait(context.Background(), "ref-1", "video", false)
	if !IsMediaTaskAuthError(err) || calls.Load() != 1 {
		t.Fatalf("nil refresh: calls=%d err=%v, want calls=1 MediaTaskAuthError", calls.Load(), err)
	}

	// Case 2: disconnected (RefreshCredential always returns None) -> 1 grace wait, still only 1 HTTP call.
	calls.Store(0)
	var refreshCalls atomic.Int32
	c2 := &MediaClient{
		BaseURL:       server.URL + "/v1",
		APIKey:        "dead-key",
		AllowHTTPTest: true,
		RefreshCredential: func(context.Context, string, string) (string, string, CredentialRefreshStatus) {
			refreshCalls.Add(1)
			return "", "", CredentialRefreshNone
		},
	}
	_, err = c2.Wait(context.Background(), "ref-2", "video", false)
	if !IsMediaTaskAuthError(err) || calls.Load() != 1 || refreshCalls.Load() != 2 {
		t.Fatalf("disconnected: httpCalls=%d refreshCalls=%d err=%v, want httpCalls=1 refreshCalls=2", calls.Load(), refreshCalls.Load(), err)
	}

	// Case 3: RefreshCredential returns identical baseURL + key -> no loop, 1 HTTP call.
	calls.Store(0)
	c3 := &MediaClient{
		BaseURL:       server.URL + "/v1",
		APIKey:        "same-key",
		AllowHTTPTest: true,
		RefreshCredential: func(_ context.Context, curBase, curKey string) (string, string, CredentialRefreshStatus) {
			return curBase, curKey, CredentialRefreshUpdated
		},
	}
	_, err = c3.Wait(context.Background(), "ref-3", "video", false)
	if !IsMediaTaskAuthError(err) || calls.Load() != 1 {
		t.Fatalf("unchanged key: calls=%d err=%v, want calls=1 MediaTaskAuthError", calls.Load(), err)
	}
}

func TestWaitAuthRefreshRecoversAcrossDisconnectGapAndPendingOAuth(t *testing.T) {
	t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "true")
	prevPoll, prevGrace, prevMax := mediaPollInterval, mediaWaitAuthSwitchGrace, mediaWaitAuthPendingMax
	mediaPollInterval = 5 * time.Millisecond
	mediaWaitAuthSwitchGrace = 10 * time.Millisecond
	mediaWaitAuthPendingMax = 200 * time.Millisecond
	t.Cleanup(func() {
		mediaPollInterval, mediaWaitAuthSwitchGrace, mediaWaitAuthPendingMax = prevPoll, prevGrace, prevMax
	})

	var oldCalls atomic.Int32
	oldServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		oldCalls.Add(1)
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":{"message":"无效的令牌"}}`))
	}))
	defer oldServer.Close()

	var newCalls atomic.Int32
	newServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		newCalls.Add(1)
		if r.Header.Get("Authorization") != "Bearer new-live-key" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(MediaTask{
			TaskRef:   "ref-rotated",
			MediaType: "video",
			Status:    "completed",
			Outputs:   []MediaOutput{{Kind: "video", URL: "https://127.0.0.1/video.mp4"}},
		})
	}))
	defer newServer.Close()

	// Sequence mirrors real handleSwitchAccount timeline:
	// 1st check (317ms after DELETE): None (disconnect->connect gap)
	// 2nd & 3rd checks: Pending (browser OAuth in progress; zero HTTP 401s)
	// 4th check: Updated (new server + new key)
	var step atomic.Int32
	client := &MediaClient{
		BaseURL:       oldServer.URL + "/v1",
		APIKey:        "revoked-key",
		AllowHTTPTest: true,
		RefreshCredential: func(_ context.Context, curBase, curKey string) (string, string, CredentialRefreshStatus) {
			switch step.Add(1) {
			case 1:
				return "", "", CredentialRefreshNone
			case 2, 3:
				return "", "", CredentialRefreshPending
			default:
				return newServer.URL + "/v1", "new-live-key", CredentialRefreshUpdated
			}
		},
	}

	result, err := client.Wait(context.Background(), "ref-rotated", "video", false)
	if err != nil {
		t.Fatalf("Wait failed to recover after token rotation: %v", err)
	}
	videoMap, _ := result["video"].(map[string]any)
	if videoMap == nil || videoMap["url"] != "https://127.0.0.1/video.mp4" {
		t.Fatalf("unexpected result: %#v", result)
	}
	if oldCalls.Load() != 1 || newCalls.Load() != 1 {
		t.Fatalf("expected 1 call to old server and 1 call to new server, got old=%d new=%d", oldCalls.Load(), newCalls.Load())
	}
	if client.APIKey != "new-live-key" || client.BaseURL != newServer.URL+"/v1" {
		t.Fatalf("client not updated: base=%q key=%q", client.BaseURL, client.APIKey)
	}
}

func TestWaitAuthRefreshStopsWhenRotatedKeyStill401AndRespectsPendingTimeoutOrCancel(t *testing.T) {
	t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "true")
	prevPoll, prevGrace, prevMax := mediaPollInterval, mediaWaitAuthSwitchGrace, mediaWaitAuthPendingMax
	mediaPollInterval = 5 * time.Millisecond
	mediaWaitAuthSwitchGrace = 5 * time.Millisecond
	mediaWaitAuthPendingMax = 25 * time.Millisecond
	t.Cleanup(func() {
		mediaPollInterval, mediaWaitAuthSwitchGrace, mediaWaitAuthPendingMax = prevPoll, prevGrace, prevMax
	})

	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":{"message":"token rejected"}}`))
	}))
	defer server.Close()

	// Rotated key also 401 -> tries key1 once, key2 once, then stops.
	c1 := &MediaClient{
		BaseURL:       server.URL + "/v1",
		APIKey:        "key-1",
		AllowHTTPTest: true,
		RefreshCredential: func(_ context.Context, curBase, curKey string) (string, string, CredentialRefreshStatus) {
			if curKey == "key-1" {
				return curBase, "key-2", CredentialRefreshUpdated
			}
			return "", "", CredentialRefreshNone
		},
	}
	_, err := c1.Wait(context.Background(), "ref-still-401", "video", false)
	if !IsMediaTaskAuthError(err) || calls.Load() != 2 {
		t.Fatalf("rotated 401: calls=%d err=%v, want calls=2 MediaTaskAuthError", calls.Load(), err)
	}

	// Pending OAuth timeout -> stops after deadline with 1 HTTP call total.
	calls.Store(0)
	c2 := &MediaClient{
		BaseURL:       server.URL + "/v1",
		APIKey:        "key-1",
		AllowHTTPTest: true,
		RefreshCredential: func(context.Context, string, string) (string, string, CredentialRefreshStatus) {
			return "", "", CredentialRefreshPending
		},
	}
	_, err = c2.Wait(context.Background(), "ref-pending-timeout", "video", false)
	if !IsMediaTaskAuthError(err) || calls.Load() != 1 {
		t.Fatalf("pending timeout: calls=%d err=%v, want calls=1 MediaTaskAuthError", calls.Load(), err)
	}

	// Context cancellation during pending OAuth returns context.Canceled.
	calls.Store(0)
	ctx, cancel := context.WithCancel(context.Background())
	var pendingChecks atomic.Int32
	c3 := &MediaClient{
		BaseURL:       server.URL + "/v1",
		APIKey:        "key-1",
		AllowHTTPTest: true,
		RefreshCredential: func(context.Context, string, string) (string, string, CredentialRefreshStatus) {
			if pendingChecks.Add(1) == 2 {
				cancel()
			}
			return "", "", CredentialRefreshPending
		},
	}
	_, err = c3.Wait(ctx, "ref-pending-cancel", "video", false)
	if !errors.Is(err, context.Canceled) || calls.Load() != 1 {
		t.Fatalf("pending cancel: calls=%d err=%v, want calls=1 context.Canceled", calls.Load(), err)
	}
}

func TestMediaTaskAuthErrorAccountEmailAttributionAndSwitchRefresh(t *testing.T) {
	t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "true")
	prevPoll, prevGrace, prevMax := mediaPollInterval, mediaWaitAuthSwitchGrace, mediaWaitAuthPendingMax
	mediaPollInterval = 5 * time.Millisecond
	mediaWaitAuthSwitchGrace = 10 * time.Millisecond
	mediaWaitAuthPendingMax = 80 * time.Millisecond
	t.Cleanup(func() {
		mediaPollInterval, mediaWaitAuthSwitchGrace, mediaWaitAuthPendingMax = prevPoll, prevGrace, prevMax
	})

	if got := AccountLabel(&Account{Email: "alice@example.com", DisplayName: "Alice", Username: "alice"}); got != "alice@example.com" {
		t.Fatalf("AccountLabel email = %q", got)
	}
	if got := AccountLabel(&Account{DisplayName: "Alice", Username: "alice"}); got != "Alice" {
		t.Fatalf("AccountLabel displayName = %q", got)
	}
	if got := AccountLabel(&Account{Username: "alice"}); got != "alice" {
		t.Fatalf("AccountLabel username = %q", got)
	}

	switched := &MediaTaskAuthError{TaskAccountEmail: "alice@example.com", CurrentAccountEmail: "bob@example.com"}
	if got := switched.Error(); got != "该任务属于账号 alice@example.com（当前已切换为 bob@example.com），无法跨账号取回。请切回 alice@example.com 后点击继续取回，或前往 beeftv.cn 网页工作台查看已生成的结果" {
		t.Fatalf("switched copy = %q", got)
	}
	disconnected := &MediaTaskAuthError{TaskAccountEmail: "alice@example.com"}
	if got := disconnected.Error(); got != "该任务属于账号 alice@example.com，当前 BeefTV 官方算力连接已断开。请重新连接 alice@example.com 后点击继续取回，或前往 beeftv.cn 网页工作台查看已生成的结果" {
		t.Fatalf("disconnected copy = %q", got)
	}
	sameRevoked := &MediaTaskAuthError{TaskAccountEmail: "alice@example.com", CurrentAccountEmail: "ALICE@example.com"}
	if got := sameRevoked.Reason(); got != "该任务属于账号 alice@example.com，当前连接凭据已失效" {
		t.Fatalf("same-account revoked reason = %q", got)
	}
	legacy := &MediaTaskAuthError{}
	if got := legacy.Reason(); got != "BeefTV 官方算力连接已断开或已切换账号，无法继续查询原任务" {
		t.Fatalf("legacy reason = %q", got)
	}

	// Simulate disconnect gap -> user finishes switching to bob@example.com during grace wait:
	// Wait() refreshes AuthAccountHint after refreshOnAuthRejection gives up so the error names bob@example.com.
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":{"message":"无效的令牌"}}`))
	}))
	defer server.Close()

	var currentEmail atomic.Value
	currentEmail.Store("")
	var refreshChecks atomic.Int32
	client := &MediaClient{
		BaseURL:       server.URL + "/v1",
		APIKey:        "alice-dead-key",
		AllowHTTPTest: true,
		RefreshCredential: func(context.Context, string, string) (string, string, CredentialRefreshStatus) {
			if refreshChecks.Add(1) >= 2 {
				currentEmail.Store("bob@example.com")
			}
			return "", "", CredentialRefreshNone
		},
		AuthAccountHint: func(context.Context) (string, string) {
			cur, _ := currentEmail.Load().(string)
			return "alice@example.com", cur
		},
	}
	_, err := client.Wait(context.Background(), "ref-switched", "video", false)
	var authErr *MediaTaskAuthError
	if !errors.As(err, &authErr) || authErr.TaskAccountEmail != "alice@example.com" || authErr.CurrentAccountEmail != "bob@example.com" {
		t.Fatalf("expected refreshed switched-account hint, got %#v (err=%v)", authErr, err)
	}
}
