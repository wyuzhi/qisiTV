package beeftv

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

// 查询原编号得到 404 只说明「查不到」，不能被当成「明确被拒」；提交得到的 404 才是被拒。
func TestQueryNotFoundIsMissingNotRejection(t *testing.T) {
	t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "true")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(`{"error":{"code":"media_task_not_found","category":"unknown","message":"not established"}}`))
	}))
	defer server.Close()
	client := &MediaClient{BaseURL: server.URL + "/v1", APIKey: "key", AllowHTTPTest: true}
	_, err := client.Query(context.Background(), "ref-1", "image")
	if !IsMediaTaskNotFound(err) || IsDefiniteMediaRejection(err) || IsTerminalMediaTaskError(err) {
		t.Fatalf("query 404 classified wrongly: missing=%v rejected=%v terminal=%v err=%v", IsMediaTaskNotFound(err), IsDefiniteMediaRejection(err), IsTerminalMediaTaskError(err), err)
	}
	if _, err := client.Collect(context.Background(), "ref-1", "image", false); !IsMediaTaskNotFound(err) {
		t.Fatalf("collect did not stop on a missing submission: %v", err)
	}
	submitErr := &MediaHTTPError{StatusCode: http.StatusNotFound}
	if !IsDefiniteMediaRejection(submitErr) || IsMediaTaskNotFound(submitErr) {
		t.Fatal("submit 404 must stay a definite rejection")
	}
}

func TestMediaWaitBacksOffAndStopsAfterConsecutive404s(t *testing.T) {
	t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "true")
	prevInterval := mediaPollInterval
	prevCap := mediaWaitMaxBackoff
	prevMax := mediaWaitMaxNotFoundMisses
	mediaPollInterval = 5 * time.Millisecond
	mediaWaitMaxBackoff = 40 * time.Millisecond
	mediaWaitMaxNotFoundMisses = 6
	t.Cleanup(func() {
		mediaPollInterval = prevInterval
		mediaWaitMaxBackoff = prevCap
		mediaWaitMaxNotFoundMisses = prevMax
	})

	// Verify backoff progression directly.
	wantDelays := []time.Duration{
		5 * time.Millisecond,
		5 * time.Millisecond,
		10 * time.Millisecond,
		20 * time.Millisecond,
		40 * time.Millisecond,
		40 * time.Millisecond,
	}
	for misses, want := range wantDelays {
		if got := mediaWaitDelay(misses, 0); got != want {
			t.Fatalf("mediaWaitDelay(%d, 0) = %v, want %v", misses, got, want)
		}
	}

	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(`{"error":{"code":"media_task_not_found","category":"unknown","message":"not established"}}`))
	}))
	defer server.Close()

	client := &MediaClient{BaseURL: server.URL + "/v1", APIKey: "key", AllowHTTPTest: true}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	started := time.Now()
	_, err := client.Wait(ctx, "ref-missing", "image", false)
	elapsed := time.Since(started)
	if !IsMediaTaskNotFound(err) {
		t.Fatalf("Wait on repeated 404 returned %v, want MediaTaskMissingError", err)
	}
	if calls.Load() != 6 {
		t.Fatalf("Wait made %d queries on consecutive 404s, want 6", calls.Load())
	}
	// 5 + 10 + 20 + 40 + 40 = 115ms minimum theoretical backoff across 5 sleeps.
	if elapsed < 90*time.Millisecond {
		t.Fatalf("Wait did not back off between 404s: elapsed=%v", elapsed)
	}
}

func TestMediaWaitResets404CounterWhenTaskAppears(t *testing.T) {
	t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "true")
	prevInterval := mediaPollInterval
	prevCap := mediaWaitMaxBackoff
	prevMax := mediaWaitMaxNotFoundMisses
	mediaPollInterval = 2 * time.Millisecond
	mediaWaitMaxBackoff = 10 * time.Millisecond
	mediaWaitMaxNotFoundMisses = 3
	t.Cleanup(func() {
		mediaPollInterval = prevInterval
		mediaWaitMaxBackoff = prevCap
		mediaWaitMaxNotFoundMisses = prevMax
	})

	// 2x 404 -> in_progress (resets 404 counter) -> 2x 404 -> completed.
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := calls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		switch n {
		case 1, 2, 4, 5:
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":{"code":"media_task_not_found","category":"unknown","message":"not established"}}`))
		case 3:
			_ = json.NewEncoder(w).Encode(MediaTask{TaskRef: "ref-flaky", MediaType: "image", Status: "in_progress", Outputs: []MediaOutput{}})
		default:
			_ = json.NewEncoder(w).Encode(MediaTask{TaskRef: "ref-flaky", MediaType: "image", Status: "completed", Outputs: []MediaOutput{{Kind: "image", URL: "https://127.0.0.1/ok.png"}}})
		}
	}))
	defer server.Close()

	client := &MediaClient{BaseURL: server.URL + "/v1", APIKey: "key", AllowHTTPTest: true}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	result, err := client.Wait(ctx, "ref-flaky", "image", false)
	if err != nil || result == nil {
		t.Fatalf("Wait failed after transient 404 recovery: result=%v err=%v calls=%d", result, err, calls.Load())
	}
	if calls.Load() != 6 {
		t.Fatalf("calls=%d, want 6", calls.Load())
	}
}
