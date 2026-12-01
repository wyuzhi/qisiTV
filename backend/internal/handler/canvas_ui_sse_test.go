package handler

import (
	"bufio"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"infinite-canvas/backend/internal/operations"
)

func TestCanvasEventsSSEStreamsUICommandInstantly(t *testing.T) {
	env := newAssistantTestEnv(t, nil)
	owner, err := env.service.LocalWorkspaceOwner()
	if err != nil {
		t.Fatalf("resolve owner: %v", err)
	}
	bridge := operations.NewCanvasUIBridge()
	api := env.router.Group("/api")
	RegisterDesktopUserDataRoutes(
		api,
		env.service,
		env.service.CanvasService(),
		env.service.PromptService(),
		env.service.AssetLibraryService(),
		env.service.ResourceService(),
		env.service.PlaybackService(),
		env.service,
		env.service,
		env.service,
		bridge,
	)

	server := httptest.NewServer(env.router)
	defer server.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, server.URL+"/api/canvas-projects/"+env.canvasID+"/events", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("connect SSE: %v", err)
	}
	defer resp.Body.Close()

	reader := bufio.NewReader(resp.Body)
	// Read initial event: ready frame.
	for {
		line, readErr := reader.ReadString('\n')
		if readErr != nil {
			t.Fatalf("read ready frame: %v", readErr)
		}
		if strings.TrimSpace(line) == "" {
			break
		}
	}

	// Publish a UI command on the bridge and confirm SSE delivers it immediately.
	timeMs := int64(5200)
	delivered := bridge.Publish(owner.ID, env.canvasID, operations.CanvasUICommand{
		ID:       "ui-test-1",
		CanvasID: env.canvasID,
		Action:   "seek_timeline",
		TimeMs:   &timeMs,
	})
	if delivered != 1 {
		t.Fatalf("expected 1 active SSE subscriber, got %d", delivered)
	}

	var eventName, dataLine string
	for {
		line, readErr := reader.ReadString('\n')
		if readErr != nil {
			t.Fatalf("read ui_command frame: %v", readErr)
		}
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			break
		}
		if strings.HasPrefix(trimmed, "event:") {
			eventName = strings.TrimSpace(strings.TrimPrefix(trimmed, "event:"))
		} else if strings.HasPrefix(trimmed, "data:") {
			dataLine = strings.TrimSpace(strings.TrimPrefix(trimmed, "data:"))
		}
	}
	if eventName != "canvas.ui_command" {
		t.Fatalf("expected event canvas.ui_command, got %q", eventName)
	}
	var got operations.CanvasUICommand
	if err := json.Unmarshal([]byte(dataLine), &got); err != nil {
		t.Fatalf("decode ui_command JSON: %v (%s)", err, dataLine)
	}
	if got.ID != "ui-test-1" || got.Action != "seek_timeline" || got.TimeMs == nil || *got.TimeMs != 5200 {
		t.Fatalf("unexpected SSE command payload: %#v", got)
	}
}

func readSSEFrame(t *testing.T, reader *bufio.Reader) (string, string, error) {
	t.Helper()
	var eventName, dataLine string
	for {
		line, err := reader.ReadString('\n')
		if err != nil {
			return eventName, dataLine, err
		}
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			return eventName, dataLine, nil
		}
		if strings.HasPrefix(trimmed, "event:") {
			eventName = strings.TrimSpace(strings.TrimPrefix(trimmed, "event:"))
		} else if strings.HasPrefix(trimmed, "data:") {
			dataLine = strings.TrimSpace(strings.TrimPrefix(trimmed, "data:"))
		}
	}
}

func TestCanvasEventsSSEInstantRevisionPushAndClientSupersede(t *testing.T) {
	env := newAssistantTestEnv(t, nil)
	owner, err := env.service.LocalWorkspaceOwner()
	if err != nil {
		t.Fatalf("resolve owner: %v", err)
	}
	bridge := operations.NewCanvasUIBridge()
	env.service.SetOnCanvasChanged(func(userID, canvasID string, revision int64) {
		bridge.PublishRevision(userID, canvasID, revision)
	})
	api := env.router.Group("/api")
	RegisterDesktopUserDataRoutes(
		api,
		env.service,
		env.service.CanvasService(),
		env.service.PromptService(),
		env.service.AssetLibraryService(),
		env.service.ResourceService(),
		env.service.PlaybackService(),
		env.service,
		env.service,
		env.service,
		bridge,
	)

	server := httptest.NewServer(env.router)
	defer server.Close()

	openStream := func(clientID string) (*http.Response, *bufio.Reader, context.CancelFunc) {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		req, reqErr := http.NewRequestWithContext(ctx, http.MethodGet, server.URL+"/api/canvas-projects/"+env.canvasID+"/events", nil)
		if reqErr != nil {
			t.Fatal(reqErr)
		}
		if clientID != "" {
			req.Header.Set("X-Canvas-Stream-Client", clientID)
		}
		resp, doErr := http.DefaultClient.Do(req)
		if doErr != nil {
			t.Fatalf("connect SSE: %v", doErr)
		}
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("expected 200 for SSE, got %d", resp.StatusCode)
		}
		reader := bufio.NewReader(resp.Body)
		ev, _, frameErr := readSSEFrame(t, reader)
		if frameErr != nil || ev != "ready" {
			t.Fatalf("expected initial ready event, got %q err=%v", ev, frameErr)
		}
		return resp, reader, cancel
	}

	// 1. Open stream for window-1 and confirm a real document commit pushes canvas.updated
	// immediately (< 500ms, well below the 5s safety-net ticker).
	resp1, reader1, cancel1 := openStream("win-1")
	defer cancel1()
	defer resp1.Body.Close()

	beforeRev, err := env.service.CanvasService().UserCanvasProjectRevision(owner.ID, env.canvasID)
	if err != nil {
		t.Fatalf("read initial revision: %v", err)
	}
	started := time.Now()
	summary, _, err := env.service.CanvasService().CommitUserCanvasDocument(owner.ID, env.canvasID, beforeRev, json.RawMessage(`{"title":"即时推送测试"}`))
	if err != nil {
		t.Fatalf("commit canvas: %v", err)
	}
	ev, data, err := readSSEFrame(t, reader1)
	if err != nil {
		t.Fatalf("read pushed canvas.updated frame: %v", err)
	}
	elapsed := time.Since(started)
	if ev != "canvas.updated" {
		t.Fatalf("expected canvas.updated, got %q (%s)", ev, data)
	}
	if elapsed > 1500*time.Millisecond {
		t.Fatalf("expected instant push (<1.5s), took %v", elapsed)
	}
	var payload struct {
		Revision int64 `json:"revision"`
	}
	if err := json.Unmarshal([]byte(data), &payload); err != nil || payload.Revision != summary.Revision {
		t.Fatalf("expected revision %d, got data=%q err=%v", summary.Revision, data, err)
	}

	// 2. A 404 request with the same client ID must NOT supersede the active stream.
	badReq, _ := http.NewRequest(http.MethodGet, server.URL+"/api/canvas-projects/does-not-exist/events", nil)
	badReq.Header.Set("X-Canvas-Stream-Client", "win-1")
	badResp, err := http.DefaultClient.Do(badReq)
	if err != nil {
		t.Fatalf("404 request failed: %v", err)
	}
	_ = badResp.Body.Close()
	if badResp.StatusCode == http.StatusOK {
		t.Fatalf("expected non-200 for missing canvas")
	}
	if got := bridge.PublishRevision(owner.ID, env.canvasID, summary.Revision); got != 1 {
		t.Fatalf("404 request must not drop active stream, got delivered=%d", got)
	}

	// 3. A second window (win-2) coexists independently without dropping win-1.
	resp2, _, cancel2 := openStream("win-2")
	defer cancel2()
	defer resp2.Body.Close()
	if got := bridge.PublishRevision(owner.ID, env.canvasID, summary.Revision); got != 2 {
		t.Fatalf("expected 2 independent windows, got delivered=%d", got)
	}

	// 4. Reconnecting with win-1 immediately supersedes and closes stream 1 so leaked
	// connections from the same desktop window can never accumulate.
	resp1Next, _, cancel1Next := openStream("win-1")
	defer cancel1Next()
	defer resp1Next.Body.Close()

	doneOld := make(chan error, 1)
	go func() {
		_, _, readErr := readSSEFrame(t, reader1)
		doneOld <- readErr
	}()
	select {
	case readErr := <-doneOld:
		if readErr == nil {
			t.Fatalf("expected superseded stream 1 to close with EOF")
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("superseded stream 1 did not close promptly")
	}
	if got := bridge.PublishRevision(owner.ID, env.canvasID, summary.Revision); got != 2 {
		t.Fatalf("expected active streams to stay 2 (win-1 replacement + win-2), got delivered=%d", got)
	}

	// 5. PublishActivity streams canvas.agent_activity immediately to active SSE clients.
	respAct, readerAct, cancelAct := openStream("win-act")
	defer cancelAct()
	defer respAct.Body.Close()

	if delivered := bridge.PublishActivity(owner.ID, env.canvasID, operations.CanvasAgentActivity{
		CanvasID:       env.canvasID,
		Op:             "canvas.node.update",
		Phase:          "write",
		CallerKind:     string(operations.CallerAssistant),
		ClientLabel:    "创作助手",
		Revision:       summary.Revision,
		Summary:        "修改 镜1首帧",
		FocusNodeIDs:   []string{"node-1"},
		UpdatedNodeIDs: []string{"node-1"},
	}); delivered < 1 {
		t.Fatalf("expected activity delivered to active SSE clients, got %d", delivered)
	}
	actEv, actData, err := readSSEFrame(t, readerAct)
	if err != nil || actEv != "canvas.agent_activity" {
		t.Fatalf("expected canvas.agent_activity SSE frame, got %q err=%v data=%q", actEv, err, actData)
	}
	var gotActivity operations.CanvasAgentActivity
	if err := json.Unmarshal([]byte(actData), &gotActivity); err != nil {
		t.Fatalf("decode activity frame: %v", err)
	}
	if gotActivity.Summary != "修改 镜1首帧" || len(gotActivity.FocusNodeIDs) != 1 || gotActivity.FocusNodeIDs[0] != "node-1" {
		t.Fatalf("unexpected streamed activity payload: %+v", gotActivity)
	}
}
