package beeftv

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func testPNGBytes(t *testing.T, r, g, b uint8) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 2, 2))
	img.Set(0, 0, color.RGBA{R: r, G: g, B: b, A: 255})
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("encode png: %v", err)
	}
	return buf.Bytes()
}

func TestUploadCacheDeduplicatesConcurrentBurstAndRespectsIsolation(t *testing.T) {
	images := make([][]byte, 6)
	sizeBySHA := map[string]int64{}
	for i := range images {
		images[i] = testPNGBytes(t, uint8(10+i*20), uint8(20+i*15), uint8(30+i*10))
		sum := sha256.Sum256(images[i])
		sizeBySHA[hex.EncodeToString(sum[:])] = int64(len(images[i]))
	}

	var createCalls, putCalls, completeCalls atomic.Int32
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/media/uploads":
			createCalls.Add(1)
			var req UploadRequest
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				http.Error(w, "bad json", http.StatusBadRequest)
				return
			}
			time.Sleep(15 * time.Millisecond)
			_ = json.NewEncoder(w).Encode(UploadSession{
				UploadURL:    srv.URL + "/put/" + req.SHA256,
				UploadMethod: http.MethodPut,
				Ticket:       req.Kind + "|" + req.Purpose + "|" + req.SHA256 + "|" + r.Header.Get("Authorization"),
			})
		case r.Method == http.MethodPut && bytes.HasPrefix([]byte(r.URL.Path), []byte("/put/")):
			putCalls.Add(1)
			_, _ = io.Copy(io.Discard, r.Body)
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodPost && r.URL.Path == "/v1/media/uploads/complete":
			completeCalls.Add(1)
			var body struct {
				Ticket string `json:"ticket"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			parts := strings.Split(body.Ticket, "|")
			kind, purpose, sha, auth := parts[0], parts[1], parts[2], parts[3]
			_ = json.NewEncoder(w).Encode(UploadedMedia{
				URL:       srv.URL + "/v1/media/refs/" + sha[:12] + "." + purpose + "." + auth[len(auth)-4:],
				Kind:      kind,
				Mime:      "image/png",
				Bytes:     sizeBySHA[sha],
				SHA256:    sha,
				ExpiresAt: time.Now().UTC().Add(24 * time.Hour),
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	cache := NewUploadCache(64, 30*time.Minute)
	openFor := func(data []byte) func(context.Context, string) (io.ReadCloser, string, int64, error) {
		return func(context.Context, string) (io.ReadCloser, string, int64, error) {
			return io.NopCloser(bytes.NewReader(data)), "image/png", int64(len(data)), nil
		}
	}

	// Simulate the exact reported failure scenario: 19 concurrent tasks each uploading the same 6 images.
	const taskCount = 19
	var wg sync.WaitGroup
	errCh := make(chan error, taskCount*len(images))
	urlsByImage := make([]sync.Map, len(images))
	for task := 0; task < taskCount; task++ {
		for imgIdx, imgBytes := range images {
			wg.Add(1)
			go func(idx int, data []byte) {
				defer wg.Done()
				client := &MediaClient{
					BaseURL:       srv.URL,
					APIKey:        "sk-user-alpha",
					AllowHTTPTest: true,
					UploadCache:   cache,
					Open:          openFor(data),
				}
				u, err := client.UploadReference(context.Background(), LocalMediaReference{
					MediaReference: MediaReference{Kind: "image", Role: "reference"},
					StorageKey:     "resource:img",
					MIME:           "image/png",
				})
				if err != nil {
					errCh <- err
					return
				}
				urlsByImage[idx].Store(u, struct{}{})
			}(imgIdx, imgBytes)
		}
	}
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatalf("unexpected upload error: %v", err)
	}
	if got := createCalls.Load(); got != 6 {
		t.Fatalf("expected exactly 6 create calls for 19x6 burst, got %d", got)
	}
	if got := putCalls.Load(); got != 6 {
		t.Fatalf("expected exactly 6 PUT calls for 19x6 burst, got %d", got)
	}
	if got := completeCalls.Load(); got != 6 {
		t.Fatalf("expected exactly 6 complete calls for 19x6 burst, got %d", got)
	}
	for idx := range urlsByImage {
		distinct := 0
		urlsByImage[idx].Range(func(k, _ any) bool {
			if strings.TrimSpace(k.(string)) == "" {
				t.Fatalf("image %d returned empty URL", idx)
			}
			distinct++
			return true
		})
		if distinct != 1 {
			t.Fatalf("image %d returned %d distinct URLs, want 1", idx, distinct)
		}
	}

	// Different API key must NOT reuse another account's cached private reference URL.
	otherClient := &MediaClient{
		BaseURL:       srv.URL,
		APIKey:        "sk-user-bravo",
		AllowHTTPTest: true,
		UploadCache:   cache,
		Open:          openFor(images[0]),
	}
	otherURL, err := otherClient.UploadReference(context.Background(), LocalMediaReference{
		MediaReference: MediaReference{Kind: "image", Role: "reference"},
		StorageKey:     "resource:img",
		MIME:           "image/png",
	})
	if err != nil {
		t.Fatalf("other account upload failed: %v", err)
	}
	if got := createCalls.Load(); got != 7 {
		t.Fatalf("expected different API key to bypass first account cache, createCalls=%d", got)
	}
	if !strings.Contains(otherURL, "ravo") {
		t.Fatalf("expected other account URL to be minted with its own token, got %s", otherURL)
	}

	// Different purpose must NOT share a cache entry.
	purposeClient := &MediaClient{
		BaseURL:       srv.URL,
		APIKey:        "sk-user-alpha",
		AllowHTTPTest: true,
		UploadCache:   cache,
		Open:          openFor(images[0]),
	}
	if _, err := purposeClient.UploadReference(context.Background(), LocalMediaReference{
		MediaReference: MediaReference{Kind: "image", Role: "reference"},
		Purpose:        UploadPurposeMediaTool,
		StorageKey:     "resource:img",
		MIME:           "image/png",
	}); err != nil {
		t.Fatalf("different purpose upload failed: %v", err)
	}
	if got := createCalls.Load(); got != 8 {
		t.Fatalf("expected different purpose to miss cache, createCalls=%d", got)
	}

	// Verify key isolation for origin/kind and ExpiresAt honoring.
	now := time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)
	isolated := NewUploadCache(8, 30*time.Minute)
	isolated.now = func() time.Time { return now }
	kOriginA := buildUploadCacheKey("https://beeftv.cn", "sk-1", "image", "", "sha1", 10)
	kOriginB := buildUploadCacheKey("https://other.beeftv.cn", "sk-1", "image", "", "sha1", 10)
	kVideo := buildUploadCacheKey("https://beeftv.cn", "sk-1", "video", "", "sha1", 10)
	if kOriginA == kOriginB || kOriginA == kVideo {
		t.Fatal("cache keys must isolate origin and kind")
	}
	var calls atomic.Int32
	_, err = isolated.Do(context.Background(), kOriginA, func(context.Context) (UploadedMedia, error) {
		calls.Add(1)
		return UploadedMedia{URL: "https://beeftv.cn/v1/media/refs/short.k1.sig", ExpiresAt: now.Add(10 * time.Minute)}, nil
	})
	if err != nil {
		t.Fatalf("short expiry store failed: %v", err)
	}
	// Still valid at +4m (expiresAt - 5m buffer = +5m).
	now = now.Add(4 * time.Minute)
	_, err = isolated.Do(context.Background(), kOriginA, func(context.Context) (UploadedMedia, error) {
		calls.Add(1)
		return UploadedMedia{URL: "unexpected"}, nil
	})
	if err != nil || calls.Load() != 1 {
		t.Fatalf("expected cache hit before server ExpiresAt buffer, calls=%d err=%v", calls.Load(), err)
	}
	// Expired at +6m (past ExpiresAt - 5m buffer).
	now = now.Add(2 * time.Minute)
	_, err = isolated.Do(context.Background(), kOriginA, func(context.Context) (UploadedMedia, error) {
		calls.Add(1)
		return UploadedMedia{URL: "https://beeftv.cn/v1/media/refs/refreshed.k1.sig", ExpiresAt: now.Add(24 * time.Hour)}, nil
	})
	if err != nil || calls.Load() != 2 {
		t.Fatalf("expected cache miss past server ExpiresAt buffer, calls=%d err=%v", calls.Load(), err)
	}
}

func TestUploadReferenceLeaderCancelKeepsFileOpenForWaiterAndEvictsOrphanFlight(t *testing.T) {
	pngData := testPNGBytes(t, 99, 88, 77)
	sum := sha256.Sum256(pngData)
	shaHex := hex.EncodeToString(sum[:])

	tmpPath := filepath.Join(t.TempDir(), "ref.png")
	if err := os.WriteFile(tmpPath, pngData, 0o600); err != nil {
		t.Fatalf("write temp png: %v", err)
	}

	createEntered := make(chan struct{})
	releaseCreate := make(chan struct{})
	var putBytes atomic.Int64
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/media/uploads":
			select {
			case <-createEntered:
			default:
				close(createEntered)
			}
			<-releaseCreate
			_ = json.NewEncoder(w).Encode(UploadSession{
				UploadURL:    srv.URL + "/put",
				UploadMethod: http.MethodPut,
				Ticket:       "ticket-file-handoff",
			})
		case "/put":
			n, _ := io.Copy(io.Discard, r.Body)
			putBytes.Store(n)
			w.WriteHeader(http.StatusOK)
		case "/v1/media/uploads/complete":
			_ = json.NewEncoder(w).Encode(UploadedMedia{
				URL:       srv.URL + "/v1/media/refs/fileok.k1.sig",
				Kind:      "image",
				Mime:      "image/png",
				Bytes:     int64(len(pngData)),
				SHA256:    shaHex,
				ExpiresAt: time.Now().UTC().Add(24 * time.Hour),
			})
		}
	}))
	defer srv.Close()

	cache := NewUploadCache(8, 30*time.Minute)
	openFile := func(context.Context, string) (io.ReadCloser, string, int64, error) {
		f, err := os.Open(tmpPath)
		if err != nil {
			return nil, "", 0, err
		}
		return f, "image/png", int64(len(pngData)), nil
	}

	ctxA, cancelA := context.WithCancel(context.Background())
	var wg sync.WaitGroup
	var errA, errB error
	var urlB string

	// Leader A opens a real *os.File and starts the singleflight upload.
	wg.Add(1)
	go func() {
		defer wg.Done()
		clientA := &MediaClient{BaseURL: srv.URL, APIKey: "sk-1", AllowHTTPTest: true, UploadCache: cache, Open: openFile}
		_, errA = clientA.UploadReference(WithUploadTarget(ctxA, "image", 1), LocalMediaReference{
			MediaReference: MediaReference{Kind: "image", Role: "reference"},
			StorageKey:     "resource:file",
			MIME:           "image/png",
		})
	}()
	<-createEntered

	// Waiter B joins the same in-flight upload.
	wg.Add(1)
	go func() {
		defer wg.Done()
		clientB := &MediaClient{BaseURL: srv.URL, APIKey: "sk-1", AllowHTTPTest: true, UploadCache: cache, Open: openFile}
		urlB, errB = clientB.UploadReference(WithUploadTarget(context.Background(), "image", 2), LocalMediaReference{
			MediaReference: MediaReference{Kind: "image", Role: "reference"},
			StorageKey:     "resource:file",
			MIME:           "image/png",
		})
	}()
	time.Sleep(20 * time.Millisecond)

	// Cancel leader A BEFORE /put reads from leader A's *os.File.
	cancelA()
	time.Sleep(20 * time.Millisecond)
	close(releaseCreate)
	wg.Wait()

	if !errors.Is(errA, context.Canceled) {
		t.Fatalf("expected leader A canceled, got %v", errA)
	}
	if errB != nil || urlB == "" || putBytes.Load() != int64(len(pngData)) {
		t.Fatalf("expected waiter B to succeed using handed-off file handle, url=%q err=%v putBytes=%d", urlB, errB, putBytes.Load())
	}

	// Verify last waiter canceling immediately evicts inflight so a fresh caller
	// arriving during slow abort/teardown starts a brand-new flight and succeeds.
	keyEvict := buildUploadCacheKey("https://beeftv.cn", "sk-1", "image", "", "evict-sha", 10)
	firstStarted := make(chan struct{})
	firstTeardown := make(chan struct{})
	firstDone := make(chan error, 1)
	ctx1, cancel1 := context.WithCancel(context.Background())
	go func() {
		_, err := cache.Do(ctx1, keyEvict, func(flightCtx context.Context) (UploadedMedia, error) {
			close(firstStarted)
			<-flightCtx.Done()
			// Simulate slow abort cleanup after cancel.
			<-firstTeardown
			return UploadedMedia{}, flightCtx.Err()
		})
		firstDone <- err
	}()
	<-firstStarted
	cancel1()
	if err1 := <-firstDone; !errors.Is(err1, context.Canceled) {
		t.Fatalf("expected first caller canceled, got %v", err1)
	}

	gotFresh, errFresh := cache.Do(context.Background(), keyEvict, func(context.Context) (UploadedMedia, error) {
		return UploadedMedia{URL: "https://beeftv.cn/v1/media/refs/fresh.k1.sig"}, nil
	})
	close(firstTeardown)
	if errFresh != nil || gotFresh.URL != "https://beeftv.cn/v1/media/refs/fresh.k1.sig" {
		t.Fatalf("fresh caller after last-waiter cancel must not inherit canceled flight: got=%+v err=%v", gotFresh, errFresh)
	}
}

func TestUploadReferenceSharedFailurePreservesCallerIndex(t *testing.T) {
	pngData := testPNGBytes(t, 12, 34, 56)
	entered := make(chan struct{})
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-entered:
		default:
			close(entered)
		}
		<-release
		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte(`{"error":{"code":"invalid_request","message":"bad ref"}}`))
	}))
	defer srv.Close()

	cache := NewUploadCache(8, 30*time.Minute)
	openBytes := func(context.Context, string) (io.ReadCloser, string, int64, error) {
		return io.NopCloser(bytes.NewReader(pngData)), "image/png", int64(len(pngData)), nil
	}

	var err1, err3 error
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		c := &MediaClient{BaseURL: srv.URL, APIKey: "sk-1", AllowHTTPTest: true, UploadCache: cache, Open: openBytes}
		_, err1 = c.UploadReference(WithUploadTarget(context.Background(), "image", 1), LocalMediaReference{
			MediaReference: MediaReference{Kind: "image", Role: "reference"}, StorageKey: "resource:a", MIME: "image/png",
		})
	}()
	<-entered
	go func() {
		defer wg.Done()
		c := &MediaClient{BaseURL: srv.URL, APIKey: "sk-1", AllowHTTPTest: true, UploadCache: cache, Open: openBytes}
		_, err3 = c.UploadReference(WithUploadTarget(context.Background(), "image", 3), LocalMediaReference{
			MediaReference: MediaReference{Kind: "image", Role: "reference"}, StorageKey: "resource:a", MIME: "image/png",
		})
	}()
	time.Sleep(15 * time.Millisecond)
	close(release)
	wg.Wait()

	var u1, u3 *UploadError
	if !errors.As(err1, &u1) || u1.Meta.Index != 1 {
		t.Fatalf("caller 1 lost index 1: %+v", err1)
	}
	if !errors.As(err3, &u3) || u3.Meta.Index != 3 {
		t.Fatalf("caller 3 inherited leader index instead of 3: %+v", err3)
	}
}

func TestCreateUploadAndConfirmRetryOn429HonoringRetryAfter(t *testing.T) {
	prevMin := uploadPauseMin
	uploadPauseMin = 5 * time.Millisecond
	t.Cleanup(func() { uploadPauseMin = prevMin })

	// Verify Retry-After parsing (seconds and HTTP-date), clamping, 501 non-retry, 52x retry, and 24h guard fail-fast.
	now := time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)
	if d := parseRetryAfterHeader("7", now); d != 7*time.Second {
		t.Fatalf("expected 7s, got %v", d)
	}
	if d := parseRetryAfterHeader(now.Add(12*time.Second).Format(http.TimeFormat), now); d != 12*time.Second {
		t.Fatalf("expected 12s from HTTP-date, got %v", d)
	}
	if d := uploadPauseDuration(0, &MediaHTTPError{StatusCode: 429, RetryAfter: 2 * time.Second}); d != 2*time.Second {
		t.Fatalf("expected 2s Retry-After delay, got %v", d)
	}
	if retryUploadControl(&MediaHTTPError{StatusCode: 429, TaskError: MediaTaskError{Code: "upload_without_usage_limit"}, RetryAfter: time.Hour}) {
		t.Fatal("24h upload_without_usage_limit guard must not retry")
	}
	if retryUploadControl(&MediaHTTPError{StatusCode: http.StatusNotImplemented}) {
		t.Fatal("501 Not Implemented must not retry")
	}
	if !retryUploadControl(&MediaHTTPError{StatusCode: 522}) {
		t.Fatal("CDN 522 must remain retryable")
	}

	var createAttempts, completeAttempts atomic.Int32
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/media/uploads":
			if createAttempts.Add(1) < 3 {
				w.WriteHeader(http.StatusTooManyRequests)
				_, _ = w.Write([]byte(`{"error":{"code":"throttled","message":"too many requests"}}`))
				return
			}
			_ = json.NewEncoder(w).Encode(UploadSession{
				UploadURL:    srv.URL + "/put",
				UploadMethod: http.MethodPut,
				Ticket:       "ticket-429",
			})
		case "/put":
			_, _ = io.Copy(io.Discard, r.Body)
			w.WriteHeader(http.StatusOK)
		case "/v1/media/uploads/complete":
			if completeAttempts.Add(1) == 1 {
				w.WriteHeader(http.StatusTooManyRequests)
				_, _ = w.Write([]byte(`{"error":{"code":"throttled","message":"too many requests"}}`))
				return
			}
			_ = json.NewEncoder(w).Encode(UploadedMedia{
				URL:    srv.URL + "/v1/media/refs/ok.k1.sig",
				Kind:   "image",
				Mime:   "image/png",
				Bytes:  4,
				SHA256: "aaaa",
			})
		}
	}))
	defer srv.Close()

	client := &MediaClient{BaseURL: srv.URL, APIKey: "sk-test", AllowHTTPTest: true}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	session, err := client.CreateUpload(ctx, UploadRequest{Kind: "image", Bytes: 4, SHA256: "aaaa", Mime: "image/png"})
	if err != nil {
		t.Fatalf("CreateUpload should succeed after 429 retries, got %v", err)
	}
	if createAttempts.Load() != 3 {
		t.Fatalf("expected 3 create attempts, got %d", createAttempts.Load())
	}
	uploaded, err := client.CompleteUpload(ctx, session, []byte("test"), "参考图片")
	if err != nil {
		t.Fatalf("CompleteUpload should succeed after 429 retry, got %v", err)
	}
	if completeAttempts.Load() != 2 || uploaded.URL == "" {
		t.Fatalf("expected 2 complete attempts and valid URL, got attempts=%d url=%q", completeAttempts.Load(), uploaded.URL)
	}
}
