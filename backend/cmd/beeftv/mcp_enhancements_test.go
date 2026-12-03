package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestMCPMediaStagerStagesVideoAndAudioAndCleansUp(t *testing.T) {
	stager := newMCPMediaStager(2)
	defer stager.Close()

	videoBytes := []byte("fake-mp4-video-stream-payload")
	audioBytes := []byte("fake-wav-audio-stream-payload")
	raw, err := json.Marshal(map[string]any{
		"op": "media.inspect",
		"result": map[string]any{
			"content": []map[string]any{
				{
					"type":     "media",
					"mimeType": "video/mp4",
					"data":     base64.StdEncoding.EncodeToString(videoBytes),
					"sha256":   "abc123",
				},
				{
					"type":     "media",
					"mimeType": "audio/wav",
					"data":     base64.StdEncoding.EncodeToString(audioBytes),
					"sha256":   "def456",
				},
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	blocks := opToolContent(raw, stager)
	if len(blocks) != 2 {
		t.Fatalf("expected 1 text block + 1 audio block, got %d", len(blocks))
	}
	textBlock, ok := blocks[0].(*mcp.TextContent)
	if !ok {
		t.Fatalf("expected TextContent first, got %T", blocks[0])
	}
	audioBlock, ok := blocks[1].(*mcp.AudioContent)
	if !ok || !bytes.Equal(audioBlock.Data, audioBytes) {
		t.Fatalf("expected native AudioContent block, got %T", blocks[1])
	}

	var parsed struct {
		Result struct {
			Content []struct {
				MimeType      string `json:"mimeType"`
				LocalFilePath string `json:"localFilePath"`
				Attached      string `json:"attached"`
				Note          string `json:"note"`
			} `json:"content"`
		} `json:"result"`
	}
	if err := json.Unmarshal([]byte(textBlock.Text), &parsed); err != nil {
		t.Fatalf("parse text block: %v", err)
	}
	if len(parsed.Result.Content) != 2 {
		t.Fatalf("expected 2 content facts, got %d", len(parsed.Result.Content))
	}
	vidPath := parsed.Result.Content[0].LocalFilePath
	audPath := parsed.Result.Content[1].LocalFilePath
	if vidPath == "" || filepath.Ext(vidPath) != ".mp4" {
		t.Fatalf("expected staged .mp4 path, got %q", vidPath)
	}
	if !strings.Contains(parsed.Result.Content[0].Note, "localFilePath") {
		t.Fatalf("expected staged video note mentioning localFilePath, got %q", parsed.Result.Content[0].Note)
	}
	if audPath == "" || filepath.Ext(audPath) != ".wav" || parsed.Result.Content[1].Attached != "audio" {
		t.Fatalf("expected audio block + staged .wav path, got %+v", parsed.Result.Content[1])
	}
	gotVid, err := os.ReadFile(vidPath)
	if err != nil || !bytes.Equal(gotVid, videoBytes) {
		t.Fatalf("staged video bytes mismatch: err=%v got=%q", err, string(gotVid))
	}
	// Evict oldest when exceeding maxFiles=2
	thirdPath, err := stager.Stage("video/webm", []byte("third-clip-bytes"))
	if err != nil || filepath.Ext(thirdPath) != ".webm" {
		t.Fatalf("stage third clip failed: err=%v path=%q", err, thirdPath)
	}
	if _, err := os.Stat(vidPath); !os.IsNotExist(err) {
		t.Fatalf("expected oldest staged file %q to be evicted", vidPath)
	}

	stagedDir := filepath.Dir(thirdPath)
	stager.Close()
	if _, err := os.Stat(stagedDir); !os.IsNotExist(err) {
		t.Fatalf("expected staged directory %q removed on Close()", stagedDir)
	}
}

func TestMCPCanvasCoordinatorRebasesParallelWritesAndPreservesIdempotencyAndConflicts(t *testing.T) {
	var mu sync.Mutex
	serverRev := int64(1)
	seenOnServer := map[string]struct {
		payload string
		rev     int64
	}{}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Path, "/ops/") {
			http.NotFound(w, r)
			return
		}
		opID := strings.TrimPrefix(r.URL.Path, "/ops/")
		var req struct {
			OpID   string          `json:"opId"`
			Params json.RawMessage `json:"params"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		var params map[string]any
		_ = json.Unmarshal(req.Params, &params)

		mu.Lock()
		defer mu.Unlock()
		if opID == "canvas.digest" {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{"op": opID, "result": map[string]any{"revision": serverRev}},
			})
			return
		}
		if prev, exists := seenOnServer[req.OpID]; exists {
			if prev.payload != string(req.Params) {
				w.WriteHeader(http.StatusConflict)
				_ = json.NewEncoder(w).Encode(map[string]any{"code": 409, "reason": "operation_id_reused", "msg": "payload mismatch"})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{"op": opID, "opId": req.OpID, "replayed": true, "revision": prev.rev, "result": map[string]any{"revision": prev.rev}},
			})
			return
		}
		exp, _ := parseJSONInt64(params["expectedRevision"])
		if exp != serverRev {
			w.WriteHeader(http.StatusConflict)
			// Match real backend core canvas mutations (canvas.nodes.create, canvas.document.commit, etc.)
			_ = json.NewEncoder(w).Encode(map[string]any{"code": 409, "reason": "stale_revision", "msg": "conflict"})
			return
		}
		// Small sleep to prove concurrent callers serialize cleanly through per-canvas lock
		time.Sleep(15 * time.Millisecond)
		serverRev++
		seenOnServer[req.OpID] = struct {
			payload string
			rev     int64
		}{payload: string(req.Params), rev: serverRev}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"code": 0,
			"data": map[string]any{"op": opID, "opId": req.OpID, "replayed": false, "revision": serverRev, "result": map[string]any{"revision": serverRev}},
		})
	}))
	defer srv.Close()

	rt := newMCPRuntime(&client{baseURL: srv.URL, fixedBaseURL: true, http: srv.Client()})
	defer rt.Close()

	createOp := opDescriptor{ID: "canvas.nodes.create", ReadOnly: false}
	ctx := context.Background()

	// 1) 3 concurrent local writes all passing expectedRevision=1 must all succeed via serialization + rebase
	var wg sync.WaitGroup
	results := make([]*mcp.CallToolResult, 3)
	for i := 0; i < 3; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			res, err := rt.callOp(ctx, nil, createOp, "parallel-op-"+string(rune('a'+idx)), map[string]any{
				"canvasId":         "c1",
				"expectedRevision": 1,
				"nodes":            []any{map[string]any{"title": "N", "type": "text"}},
			})
			if err != nil {
				t.Errorf("call %d transport err: %v", idx, err)
				return
			}
			results[idx] = res
		}(i)
	}
	wg.Wait()

	rebasedCount := 0
	for i, res := range results {
		if res == nil || res.IsError {
			t.Fatalf("parallel call %d failed: %+v", i, res)
		}
		if toolTextContains(res, `"rebasedFromRevision":1`) {
			rebasedCount++
		}
	}
	if rebasedCount != 2 {
		t.Fatalf("expected exactly 2 rebased sibling calls, got %d", rebasedCount)
	}
	if serverRev != 4 {
		t.Fatalf("expected server revision 4 after 3 writes, got %d", serverRev)
	}

	// 2) Retrying the exact same operationId with original expectedRevision=1 must replay (NOT break hash!)
	replayRes, err := rt.callOp(ctx, nil, createOp, "parallel-op-a", map[string]any{
		"canvasId":         "c1",
		"expectedRevision": 1,
		"nodes":            []any{map[string]any{"title": "N", "type": "text"}},
	})
	if err != nil || replayRes.IsError || !toolTextContains(replayRes, `"replayed":true`) {
		t.Fatalf("expected idempotent replay on retry, got err=%v res=%s", err, toolText(replayRes))
	}

	// 3) Reusing same operationId with DIFFERENT payload must still fail with operation_id_reused
	reuseErr, err := rt.callOp(ctx, nil, createOp, "parallel-op-a", map[string]any{
		"canvasId":         "c1",
		"expectedRevision": 1,
		"nodes":            []any{map[string]any{"title": "DIFFERENT", "type": "text"}},
	})
	if err != nil || !reuseErr.IsError || !toolTextContains(reuseErr, "operation_id_reused") {
		t.Fatalf("expected operation_id_reused on payload mismatch, got err=%v res=%s", err, toolText(reuseErr))
	}

	// 4) Non-rebasable write (canvas.document.commit) must NOT rebase stale revision=1 and must clear chain on stale_revision
	commitOp := opDescriptor{ID: "canvas.document.commit", ReadOnly: false}
	commitRes, err := rt.callOp(ctx, nil, commitOp, "commit-stale-1", map[string]any{
		"canvasId":         "c1",
		"expectedRevision": 1,
	})
	if err != nil || !commitRes.IsError || !toolTextContains(commitRes, "stale_revision") {
		t.Fatalf("non-rebasable commit must fail with stale_revision, got err=%v res=%s", err, toolText(commitRes))
	}

	// 5) After a conflict cleared the chain, re-seed chain 4->5, simulate human edit 5->6 on server -> next rebase must hit stale_revision and clear chain
	freshRes, err := rt.callOp(ctx, nil, createOp, "op-fresh-4", map[string]any{
		"canvasId":         "c1",
		"expectedRevision": 4,
		"nodes":            []any{map[string]any{"title": "F", "type": "text"}},
	})
	if err != nil || freshRes.IsError {
		t.Fatalf("fresh write failed: err=%v res=%s", err, toolText(freshRes))
	}
	mu.Lock()
	serverRev = 6 // human user edited canvas in desktop UI
	mu.Unlock()

	humanConflict, err := rt.callOp(ctx, nil, createOp, "op-after-human", map[string]any{
		"canvasId":         "c1",
		"expectedRevision": 4,
		"nodes":            []any{map[string]any{"title": "H", "type": "text"}},
	})
	if err != nil || !humanConflict.IsError || !toolTextContains(humanConflict, "stale_revision") {
		t.Fatalf("write after external human edit must fail with stale_revision, got err=%v res=%s", err, toolText(humanConflict))
	}
	rt.coordinator.mu.Lock()
	_, stillHasChain := rt.coordinator.chains["c1"]
	rt.coordinator.mu.Unlock()
	if stillHasChain {
		t.Fatal("stale_revision conflict must clear the canvas write chain")
	}
}

func TestMCPCanvasCoordinatorPreservesSeenOpAcrossTransportTimeoutAndReplays(t *testing.T) {
	var mu sync.Mutex
	serverRev := int64(1)
	droppedOnce := false
	seenOnServer := map[string]struct {
		payload string
		rev     int64
	}{}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		opID := strings.TrimPrefix(r.URL.Path, "/ops/")
		var req struct {
			OpID   string          `json:"opId"`
			Params json.RawMessage `json:"params"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		var params map[string]any
		_ = json.Unmarshal(req.Params, &params)

		mu.Lock()
		defer mu.Unlock()
		if opID == "canvas.digest" {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{"op": opID, "result": map[string]any{"revision": serverRev}},
			})
			return
		}
		if prev, exists := seenOnServer[req.OpID]; exists {
			if prev.payload != string(req.Params) {
				w.WriteHeader(http.StatusConflict)
				_ = json.NewEncoder(w).Encode(map[string]any{"code": 409, "reason": "operation_id_reused_with_different_payload", "msg": "payload mismatch"})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{"op": opID, "opId": req.OpID, "replayed": true, "revision": prev.rev, "result": map[string]any{"revision": prev.rev}},
			})
			return
		}
		exp, _ := parseJSONInt64(params["expectedRevision"])
		if exp != serverRev {
			w.WriteHeader(http.StatusConflict)
			_ = json.NewEncoder(w).Encode(map[string]any{"code": 409, "reason": "stale_revision", "msg": "conflict"})
			return
		}
		serverRev++
		seenOnServer[req.OpID] = struct {
			payload string
			rev     int64
		}{payload: string(req.Params), rev: serverRev}

		// Simulate server committing op-2 (rebased 1->2 => rev 3) then connection dropping before client receives response.
		if req.OpID == "op-2" && !droppedOnce {
			droppedOnce = true
			if hj, ok := w.(http.Hijacker); ok {
				if conn, _, err := hj.Hijack(); err == nil {
					_ = conn.Close()
					return
				}
			}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"code": 0,
			"data": map[string]any{"op": opID, "opId": req.OpID, "replayed": false, "revision": serverRev, "result": map[string]any{"revision": serverRev}},
		})
	}))
	defer srv.Close()

	rt := newMCPRuntime(&client{baseURL: srv.URL, fixedBaseURL: true, http: srv.Client()})
	defer rt.Close()
	createOp := opDescriptor{ID: "canvas.nodes.create", ReadOnly: false}
	digestOp := opDescriptor{ID: "canvas.digest", ReadOnly: true}
	ctx := context.Background()

	// 1) op-1 establishes chain 1->2
	r1, err := rt.callOp(ctx, nil, createOp, "op-1", map[string]any{"canvasId": "c1", "expectedRevision": 1})
	if err != nil || r1.IsError {
		t.Fatalf("op-1 failed: err=%v res=%s", err, toolText(r1))
	}

	// 2) op-2 sent with expectedRevision=1 gets rebased to 2, commits on server (rev=3), then drops connection
	r2, err := rt.callOp(ctx, nil, createOp, "op-2", map[string]any{"canvasId": "c1", "expectedRevision": 1})
	if err != nil || !r2.IsError {
		t.Fatalf("expected transport error on dropped op-2, got err=%v res=%s", err, toolText(r2))
	}

	// 3) Even after canvas.digest observes rev=3 and clears the write chain...
	dig, err := rt.callOp(ctx, nil, digestOp, "", map[string]any{"canvasId": "c1"})
	if err != nil || dig.IsError {
		t.Fatalf("digest failed: err=%v res=%s", err, toolText(dig))
	}

	// 4) ...retrying op-2 with the original expectedRevision=1 MUST still send sentRev=2 and recover replayed=true!
	r2Retry, err := rt.callOp(ctx, nil, createOp, "op-2", map[string]any{"canvasId": "c1", "expectedRevision": 1})
	if err != nil || r2Retry.IsError || !toolTextContains(r2Retry, `"replayed":true`) {
		t.Fatalf("retrying dropped rebased op-2 must replay cleanly, got err=%v res=%s", err, toolText(r2Retry))
	}
}

func TestMCPTaskWaitChunksAndEmitsProgressNotifications(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/ops/task.wait" {
			http.NotFound(w, r)
			return
		}
		n := calls.Add(1)
		time.Sleep(25 * time.Millisecond)
		pending := n < 3
		state := "running"
		if !pending {
			state = "completed"
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"code": 0,
			"data": map[string]any{
				"op": "task.wait",
				"result": map[string]any{
					"taskIds":   []string{"task-1"},
					"pending":   pending,
					"completed": !pending,
					"tasks":     []map[string]any{{"id": "task-1", "state": state}},
				},
			},
		})
	}))
	defer srv.Close()

	rt := newMCPRuntime(&client{baseURL: srv.URL, fixedBaseURL: true, http: srv.Client()})
	rt.taskChunk = 40 * time.Millisecond
	rt.taskDefault = 500 * time.Millisecond
	rt.taskMax = 900 * time.Millisecond
	defer rt.Close()

	server := mcp.NewServer(&mcp.Implementation{Name: "beeftv-test", Version: "1.0.0"}, nil)
	taskWaitOp := opDescriptor{
		ID:       "task.wait",
		ReadOnly: true,
		Summary:  "等待生成任务完成",
		Params:   json.RawMessage(`{"type":"object","properties":{"taskId":{"type":"string"},"timeoutMs":{"type":"integer","minimum":0,"maximum":25000}}}`),
	}
	desc, schema := mcpOpToolSpec(taskWaitOp)
	if !strings.Contains(string(schema), "90000") || !strings.Contains(desc, "90 秒") {
		t.Fatalf("expected enriched 90s task_wait spec, got desc=%q schema=%s", desc, string(schema))
	}
	server.AddTool(&mcp.Tool{Name: "task_wait", Description: desc, InputSchema: schema}, func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		args := map[string]any{}
		if req.Params != nil && req.Params.Arguments != nil {
			raw, _ := json.Marshal(req.Params.Arguments)
			_ = json.Unmarshal(raw, &args)
		}
		return rt.callOp(ctx, req, taskWaitOp, "", args)
	})

	t1, t2 := mcp.NewInMemoryTransports()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	serverSession, err := server.Connect(ctx, t1, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer serverSession.Close()

	var progressMu sync.Mutex
	var progressEvents []*mcp.ProgressNotificationParams
	mcpClient := mcp.NewClient(&mcp.Implementation{Name: "progress-client", Version: "1.0.0"}, &mcp.ClientOptions{
		ProgressNotificationHandler: func(_ context.Context, req *mcp.ProgressNotificationClientRequest) {
			progressMu.Lock()
			progressEvents = append(progressEvents, req.Params)
			progressMu.Unlock()
		},
	})
	clientSession, err := mcpClient.Connect(ctx, t2, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer clientSession.Close()

	params := &mcp.CallToolParams{
		Name:      "task_wait",
		Arguments: map[string]any{"taskId": "task-1", "timeoutMs": 500},
	}
	params.SetProgressToken("tok-1")
	res, err := clientSession.CallTool(ctx, params)
	if err != nil || res.IsError {
		t.Fatalf("task_wait call failed: err=%v res=%+v", err, res)
	}
	if !toolTextContains(res, `"completed":true`) || !toolTextContains(res, `"pending":false`) {
		t.Fatalf("expected settled task_wait result, got %s", toolText(res))
	}
	if calls.Load() != 3 {
		t.Fatalf("expected 3 backend chunks before settling, got %d", calls.Load())
	}
	progressMu.Lock()
	gotProgress := len(progressEvents)
	progressMu.Unlock()
	if gotProgress < 2 {
		t.Fatalf("expected at least 2 MCP progress notifications across 3 chunks, got %d", gotProgress)
	}

	// Overflow timeoutMs must be rejected cleanly without int64 wrap-around
	_, overflowErr := rt.callTaskWait(ctx, nil, map[string]any{"taskId": "task-1", "timeoutMs": float64(1e15)})
	if overflowErr == nil || !strings.Contains(overflowErr.Error(), "timeoutMs") {
		t.Fatalf("expected invalid_params on huge timeoutMs, got %v", overflowErr)
	}
}
