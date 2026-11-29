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
