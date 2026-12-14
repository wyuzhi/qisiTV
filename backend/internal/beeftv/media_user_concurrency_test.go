package beeftv

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func withFastUserConcurrencyRetry(t *testing.T, base, maxDelay, maxWait time.Duration) {
	t.Helper()
	prevBase := mediaUserConcurrencyBaseDelay
	prevMax := mediaUserConcurrencyMaxDelay
	prevWait := mediaUserConcurrencyMaxWait
	prevJitter := mediaUserConcurrencyJitter
	mediaUserConcurrencyBaseDelay = base
	mediaUserConcurrencyMaxDelay = maxDelay
	mediaUserConcurrencyMaxWait = maxWait
	mediaUserConcurrencyJitter = func(d time.Duration) time.Duration { return d }
	t.Cleanup(func() {
		mediaUserConcurrencyBaseDelay = prevBase
		mediaUserConcurrencyMaxDelay = prevMax
		mediaUserConcurrencyMaxWait = prevWait
		mediaUserConcurrencyJitter = prevJitter
	})
}

func makeImageMediaRequest(ref, prompt string) MediaRequest {
	req := MediaRequest{
		TaskRef:   ref,
		MediaType: "image",
		Model:     "seedream-4",
		Operation: "text_to_image",
	}
	req.Input.Prompt = prompt
	return req
}

func TestMediaSubmitQueuesAndRetriesUserConcurrencyLimitWithSameIdempotencyKey(t *testing.T) {
	t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "true")
	withFastUserConcurrencyRetry(t, 5*time.Millisecond, 15*time.Millisecond, 2*time.Second)

	var posts, gets atomic.Int32
	var mu sync.Mutex
	var keys []string
	var bodies []string

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/models":
			writeMediaDiscovery(w)
		case r.Method == http.MethodPost && r.URL.Path == "/v1/media/tasks":
			n := posts.Add(1)
			raw, _ := io.ReadAll(r.Body)
			mu.Lock()
			keys = append(keys, r.Header.Get("Idempotency-Key"))
			bodies = append(bodies, string(raw))
			mu.Unlock()
			if n <= 3 {
				w.Header().Set("Content-Type", "application/json")
				w.Header().Set("X-BeefAPI-Limit-Scope", "relay-user")
				w.WriteHeader(http.StatusTooManyRequests)
				_, _ = w.Write([]byte(`{"error":{"code":"user_concurrency_limit_reached","category":"rate_limit","message":"当前账号最多允许 50 个并发请求，请稍后重试"}}`))
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"task_ref":      r.Header.Get("Idempotency-Key"),
				"media_type":    "image",
				"status":        "completed",
				"billing_state": "settled",
				"outputs":       []any{map[string]any{"kind": "image", "url": "https://example.com/out.png"}},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/media/tasks/ref-queue-1":
			gets.Add(1)
			http.NotFound(w, r)
		default:
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	client := &MediaClient{
		BaseURL:       server.URL + "/v1",
		APIKey:        "test-key",
		State:         &mediaMemoryFence{},
		AllowHTTPTest: true,
	}
	res, err := client.Execute(context.Background(), makeImageMediaRequest("ref-queue-1", "并发排队测试"), nil)
	if err != nil {
		t.Fatalf("Execute failed: %v", err)
	}
	if res == nil {
		t.Fatal("expected non-nil result")
	}
	if posts.Load() != 4 {
		t.Fatalf("posts = %d, want 4", posts.Load())
	}
	if gets.Load() != 0 {
		t.Fatalf("expected 0 GET 404 polls during concurrency queue retries, got %d", gets.Load())
	}
	mu.Lock()
	defer mu.Unlock()
	for i, key := range keys {
		if key != "ref-queue-1" {
			t.Fatalf("attempt %d Idempotency-Key = %q, want ref-queue-1", i, key)
		}
		if bodies[i] != bodies[0] {
			t.Fatalf("attempt %d body differed from attempt 0", i)
		}
	}
}

func TestMediaSubmitStopsUserConcurrencyRetryOnContextCancel(t *testing.T) {
	t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "true")
	withFastUserConcurrencyRetry(t, 40*time.Millisecond, 100*time.Millisecond, 5*time.Second)

	ctx, cancel := context.WithCancel(context.Background())
	var posts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/models":
			writeMediaDiscovery(w)
		case r.Method == http.MethodPost && r.URL.Path == "/v1/media/tasks":
			if posts.Add(1) == 2 {
				cancel()
			}
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("X-BeefAPI-Limit-Scope", "relay-user")
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = w.Write([]byte(`{"error":{"code":"user_concurrency_limit_reached","category":"rate_limit","message":"当前账号最多允许 50 个并发请求"}}`))
		default:
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	client := &MediaClient{
		BaseURL:       server.URL + "/v1",
		APIKey:        "test-key",
		State:         &mediaMemoryFence{},
		AllowHTTPTest: true,
	}
	_, err := client.Execute(ctx, makeImageMediaRequest("ref-cancel-1", "取消测试"), nil)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want context.Canceled", err)
	}
}

func TestMediaSubmitReturnsUserConcurrencyErrorAfterMaxWaitWithoutNotFoundLoop(t *testing.T) {
	t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "true")
	withFastUserConcurrencyRetry(t, 10*time.Millisecond, 20*time.Millisecond, 35*time.Millisecond)

	var posts, gets atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/models":
			writeMediaDiscovery(w)
		case r.Method == http.MethodPost && r.URL.Path == "/v1/media/tasks":
			posts.Add(1)
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("X-BeefAPI-Limit-Scope", "relay-user")
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = w.Write([]byte(`{"error":{"code":"user_concurrency_limit_reached","category":"rate_limit","message":"当前账号最多允许 50 个并发请求"}}`))
		case r.Method == http.MethodGet:
			gets.Add(1)
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	client := &MediaClient{
		BaseURL:       server.URL + "/v1",
		APIKey:        "test-key",
		State:         &mediaMemoryFence{},
		AllowHTTPTest: true,
	}
	_, err := client.Execute(context.Background(), makeImageMediaRequest("ref-timeout-1", "超时退回"), nil)
	if !IsUserConcurrencyLimitError(err) {
		t.Fatalf("err = %v, want IsUserConcurrencyLimitError", err)
	}
	if posts.Load() < 2 {
		t.Fatalf("expected retries before maxWait, got %d posts", posts.Load())
	}
	if gets.Load() != 0 {
		t.Fatalf("expected 0 GET polls after user concurrency limit wait exhaustion, got %d", gets.Load())
	}
}

func TestMediaSubmitBare429StillObservesByQueryWithoutReposting(t *testing.T) {
	t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "true")
	withFastUserConcurrencyRetry(t, 5*time.Millisecond, 10*time.Millisecond, time.Second)

	var posts, gets atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/models":
			writeMediaDiscovery(w)
		case r.Method == http.MethodPost && r.URL.Path == "/v1/media/tasks":
			posts.Add(1)
			w.WriteHeader(http.StatusTooManyRequests)
		case r.Method == http.MethodGet && r.URL.Path == "/v1/media/tasks/ref-bare-429":
			gets.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"task_ref":      "ref-bare-429",
				"media_type":    "image",
				"status":        "completed",
				"billing_state": "settled",
				"outputs":       []any{map[string]any{"kind": "image", "url": "https://example.com/out.png"}},
			})
		default:
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	client := &MediaClient{
		BaseURL:       server.URL + "/v1",
		APIKey:        "test-key",
		State:         &mediaMemoryFence{},
		AllowHTTPTest: true,
	}
	if _, err := client.Execute(context.Background(), makeImageMediaRequest("ref-bare-429", "裸429不重投"), nil); err != nil {
		t.Fatalf("Execute failed: %v", err)
	}
	if posts.Load() != 1 || gets.Load() != 1 {
		t.Fatalf("posts=%d gets=%d, want 1/1", posts.Load(), gets.Load())
	}
}

func TestMediaSubmitBurst80Against50UserConcurrencyCapQueuesCleanly(t *testing.T) {
	t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "true")
	withFastUserConcurrencyRetry(t, 15*time.Millisecond, 40*time.Millisecond, 5*time.Second)

	const totalTasks = 80
	const serverCap = 50

	var (
		mu             sync.Mutex
		activeInFlight int
		peakInFlight   int
		acceptedKeys   = map[string]int{}
		rejected429    atomic.Int32
		getNotFound    atomic.Int32
	)

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/models":
			writeMediaDiscovery(w)
		case r.Method == http.MethodPost && r.URL.Path == "/v1/media/tasks":
			mu.Lock()
			if activeInFlight >= serverCap {
				mu.Unlock()
				rejected429.Add(1)
				w.Header().Set("Content-Type", "application/json")
				w.Header().Set("X-BeefAPI-Limit-Scope", "relay-user")
				w.WriteHeader(http.StatusTooManyRequests)
				_, _ = w.Write([]byte(`{"error":{"code":"user_concurrency_limit_reached","category":"rate_limit","message":"当前账号最多允许 50 个并发请求，请稍后重试或联系管理员提升并发配额"}}`))
				return
			}
			activeInFlight++
			if activeInFlight > peakInFlight {
				peakInFlight = activeInFlight
			}
			key := r.Header.Get("Idempotency-Key")
			acceptedKeys[key]++
			mu.Unlock()

			time.Sleep(60 * time.Millisecond)

			mu.Lock()
			activeInFlight--
			mu.Unlock()

			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"task_ref":      key,
				"media_type":    "image",
				"status":        "completed",
				"billing_state": "settled",
				"outputs":       []any{map[string]any{"kind": "image", "url": "https://example.com/out-" + key + ".png"}},
			})
		case r.Method == http.MethodGet:
			getNotFound.Add(1)
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	var wg sync.WaitGroup
	errs := make(chan error, totalTasks)
	for i := 0; i < totalTasks; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			ref := fmt.Sprintf("ref-burst-%03d", idx)
			client := &MediaClient{
				BaseURL:       server.URL + "/v1",
				APIKey:        "test-key",
				State:         &mediaMemoryFence{},
				AllowHTTPTest: true,
			}
			res, err := client.Execute(context.Background(), makeImageMediaRequest(ref, fmt.Sprintf("并发压测 %d", idx)), nil)
			if err != nil {
				errs <- fmt.Errorf("%s: %w", ref, err)
				return
			}
			if res["url"] == "" {
				errs <- fmt.Errorf("%s: empty url", ref)
			}
		}(i)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}

	mu.Lock()
	gotPeak := peakInFlight
	gotUnique := len(acceptedKeys)
	duplicates := 0
	for _, n := range acceptedKeys {
		if n > 1 {
			duplicates++
		}
	}
	mu.Unlock()

	if gotPeak != serverCap {
		t.Fatalf("peakInFlight = %d, want %d", gotPeak, serverCap)
	}
	if rejected429.Load() == 0 {
		t.Fatalf("expected >= 1 user_concurrency_limit_reached 429 rejections under 80-vs-50 burst")
	}
	if getNotFound.Load() != 0 {
		t.Fatalf("expected 0 GET 404 polls, got %d", getNotFound.Load())
	}
	if gotUnique != totalTasks || duplicates != 0 {
		t.Fatalf("accepted unique=%d duplicates=%d, want %d/0", gotUnique, duplicates, totalTasks)
	}
}

func TestIsUserConcurrencyLimitErrorCoversAccountAndExternalKeyLimits(t *testing.T) {
	mk := func(status int, code, scope string) error {
		return &MediaHTTPError{StatusCode: status, TaskError: MediaTaskError{Code: code}, LimitScope: scope}
	}
	for _, tc := range []struct {
		name string
		err  error
		want bool
	}{
		{"account code", mk(429, "user_concurrency_limit_reached", ""), true},
		{"account scope", mk(429, "", "relay-user"), true},
		{"external key code", mk(429, "external_api_concurrency_limit_reached", ""), true},
		{"external key scope", mk(429, "", "external-api-concurrency"), true},
		{"ipm is not queued", mk(429, "external_api_ipm_limit_reached", "external-api-ipm"), false},
		{"rpm is not queued", mk(429, "external_api_rpm_limit_reached", "external-api-rpm"), false},
		{"ipm code beats conflicting concurrency scope", mk(429, "external_api_ipm_limit_reached", "external-api-concurrency"), false},
		{"rpm code beats conflicting concurrency scope", mk(429, "external_api_rpm_limit_reached", "external-api-concurrency"), false},
		{"bare 429", mk(429, "", ""), false},
		{"wrong status", mk(503, "external_api_concurrency_limit_reached", ""), false},
	} {
		if got := IsUserConcurrencyLimitError(tc.err); got != tc.want {
			t.Errorf("%s: got %v want %v", tc.name, got, tc.want)
		}
	}

	if !IsExternalAPIRateLimitError(mk(429, "external_api_ipm_limit_reached", "external-api-concurrency")) {
		t.Fatal("expected external_api_ipm_limit_reached to match IsExternalAPIRateLimitError")
	}
	if !IsExternalAPIRateLimitError(mk(429, "external_api_rpm_limit_reached", "")) {
		t.Fatal("expected external_api_rpm_limit_reached to match IsExternalAPIRateLimitError")
	}
	if IsExternalAPIRateLimitError(mk(429, "external_api_concurrency_limit_reached", "external-api-rpm")) {
		t.Fatal("concurrency code must not match IsExternalAPIRateLimitError")
	}
	if !IsPreHandlerMediaLimitError(mk(429, "external_api_rpm_limit_reached", "")) {
		t.Fatal("expected external_api_rpm_limit_reached to match IsPreHandlerMediaLimitError")
	}
}

func TestMediaSubmitFlatConcurrencyBodyQueuesAndRateLimitSkipsGetPoll(t *testing.T) {
	t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "true")
	withFastUserConcurrencyRetry(t, 10*time.Millisecond, 20*time.Millisecond, 2*time.Second)

	var flatPosts, flatGets atomic.Int32
	var seenKeys []string
	var mu sync.Mutex

	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/models":
			writeMediaDiscovery(w)
		case r.Method == http.MethodGet && r.URL.Path == "/out.png":
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write([]byte("pngdata"))
		case r.Method == http.MethodPost && r.URL.Path == "/v1/media/tasks":
			var req struct {
				TaskRef string `json:"task_ref"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			if req.TaskRef == "flat_conc_ref" {
				n := flatPosts.Add(1)
				mu.Lock()
				seenKeys = append(seenKeys, r.Header.Get("Idempotency-Key"))
				mu.Unlock()
				if n == 1 {
					// Flat TaskError payload with NO X-BeefAPI-Limit-Scope header.
					w.Header().Set("Content-Type", "application/json")
					w.Header().Set("Retry-After", "0")
					w.WriteHeader(http.StatusTooManyRequests)
					_, _ = w.Write([]byte(`{"code":"external_api_concurrency_limit_reached","message":"外部 API Key 已达到并发上限，请稍后重试"}`))
					return
				}
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"task_ref":      "flat_conc_ref",
					"media_type":    "image",
					"status":        "completed",
					"billing_state": "settled",
					"outputs":       []any{map[string]any{"kind": "image", "url": server.URL + "/out.png"}},
				})
				return
			}
			// IPM/RPM 429: must return immediately without queueing or GET 404 polling.
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("X-BeefAPI-Limit-Scope", "external-api-rpm")
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = w.Write([]byte(`{"error":{"code":"external_api_rpm_limit_reached","category":"rate_limit","message":"外部 API Key 调用频率已达上限，请 10 秒后重试"}}`))
		case r.Method == http.MethodGet:
			flatGets.Add(1)
			w.WriteHeader(http.StatusNotFound)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()

	// 1. Flat concurrency 429 queues and retries with the same frozen Idempotency-Key and 0 GET polls.
	flatClient := &MediaClient{
		Client:        server.Client(),
		BaseURL:       server.URL + "/v1",
		APIKey:        "sk-test",
		State:         &mediaMemoryFence{},
		AllowHTTPTest: true,
	}
	res, err := flatClient.Execute(context.Background(), makeImageMediaRequest("flat_conc_ref", "test"), nil)
	if err != nil {
		t.Fatalf("flat concurrency execute failed: %v", err)
	}
	if res == nil {
		t.Fatalf("expected non-nil result")
	}
	if flatPosts.Load() != 2 || flatGets.Load() != 0 {
		t.Fatalf("posts=%d gets=%d, want 2/0", flatPosts.Load(), flatGets.Load())
	}
	if len(seenKeys) != 2 || seenKeys[0] == "" || seenKeys[0] != seenKeys[1] {
		t.Fatalf("expected identical Idempotency-Key across retry, got %v", seenKeys)
	}

	// 2. RPM 429 fails immediately with MediaHTTPError and 0 GET polls.
	rpmClient := &MediaClient{
		Client:        server.Client(),
		BaseURL:       server.URL + "/v1",
		APIKey:        "sk-test",
		State:         &mediaMemoryFence{},
		AllowHTTPTest: true,
	}
	_, err = rpmClient.Execute(context.Background(), makeImageMediaRequest("rpm_ref", "test"), nil)
	if !IsExternalAPIRateLimitError(err) {
		t.Fatalf("expected IsExternalAPIRateLimitError, got %v", err)
	}
	if flatGets.Load() != 0 {
		t.Fatalf("IPM/RPM 429 must not fall into GET 404 poll loop, got %d GETs", flatGets.Load())
	}
}
