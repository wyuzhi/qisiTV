package handler

import (
	"bytes"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"qisitv/backend/internal/app"
	"qisitv/backend/internal/assistantturns"
)

func TestAssistantSteerScopeAndNoNewTurn(t *testing.T) {
	hits := 0
	env := newAssistantTestEnv(t, func(env *assistantTestEnv) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/steer" {
				t.Errorf("unexpected host route %s", r.URL.Path)
				return
			}
			hits++
			var body map[string]string
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Error(err)
			}
			if body["canvasId"] != env.canvasID || body["sessionId"] != "s1" || body["message"] != "只改结尾" || len(body) != 3 {
				t.Errorf("bad scope %#v", body)
			}
			w.WriteHeader(http.StatusAccepted)
			_, _ = w.Write([]byte(`{"accepted":true}`))
		})
	})
	body := `{"canvasId":"` + env.canvasID + `","sessionId":"s1","message":"只改结尾"}`
	rejected := env.callWithHeaders(t, http.MethodPost, "/assistant/steer", body, map[string]string{"X-Beeftv-Ui-Session": "expired"})
	if rejected.Code != http.StatusForbidden || hits != 0 {
		t.Fatalf("unauthorized forwarded: %d hits=%d", rejected.Code, hits)
	}
	for _, bad := range []string{
		`{"canvasId":"missing","sessionId":"s1","message":"x"}`,
		`{"canvasId":"` + env.canvasID + `","message":"x"}`,
		`{"canvasId":"` + env.canvasID + `","sessionId":"s1","message":" "}`,
		`{"canvasId":"` + env.canvasID + `","sessionId":"s1","message":"x","references":[{"kind":"asset","id":"other"}]}`,
		`{"canvasId":"` + env.canvasID + `","sessionId":"s1","message":"` + strings.Repeat("x", 20001) + `"}`,
	} {
		resp := env.call(t, http.MethodPost, "/assistant/steer", bad)
		if resp.Code < 400 || hits != 0 {
			t.Fatalf("invalid supplement forwarded: %d hits=%d", resp.Code, hits)
		}
	}
	resp := env.call(t, http.MethodPost, "/assistant/steer", body)
	if resp.Code != http.StatusOK || hits != 1 || !strings.Contains(resp.Body.String(), `"accepted":true`) {
		t.Fatalf("accepted supplement missing: %d %s hits=%d", resp.Code, resp.Body.String(), hits)
	}
}

func TestAssistantSteerResourceOnlyAttachmentExtendsTurnScope(t *testing.T) {
	const turnID = "abcdef0123456789"
	var env *assistantTestEnv
	env = newAssistantTestEnv(t, func(e *assistantTestEnv) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/active":
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"sessionId":"s-steer","turnId":"` + turnID + `","busy":true}`))
			case "/steer":
				w.WriteHeader(http.StatusAccepted)
				_, _ = w.Write([]byte(`{"accepted":true}`))
			default:
				t.Errorf("unexpected host route %s", r.URL.Path)
			}
		})
	})
	// 1x1 PNG bytes so ValidateAssistantAttachments + media.overview can probe cleanly.
	pngBytes := []byte{
		0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
		0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
		0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
		0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
		0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
		0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
		0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
		0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
		0x42, 0x60, 0x82,
	}
	owner, err := env.service.LocalWorkspaceOwner()
	if err != nil {
		t.Fatal(err)
	}
	attached, err := env.service.UploadResourceFile(owner.ID, "steer-ref.png", int64(len(pngBytes)), "image", 1, 1, 0, bytes.NewReader(pngBytes))
	if err != nil {
		t.Fatal(err)
	}
	unattached, err := env.service.UploadResourceFile(owner.ID, "other-ref.png", int64(len(pngBytes)), "image", 1, 1, 0, bytes.NewReader(pngBytes))
	if err != nil {
		t.Fatal(err)
	}
	rawDoc, err := env.service.UserCanvasProject(owner.ID, env.canvasID)
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(rawDoc, &doc); err != nil {
		t.Fatal(err)
	}
	doc["nodes"] = append(doc["nodes"].([]any), map[string]any{
		"id":       "img-ref-1",
		"type":     "image",
		"title":    "steer-ref.png",
		"position": map[string]any{"x": 10, "y": 10},
		"metadata": map[string]any{"storageKey": "resource:" + attached.ID, "content": "/api/resources/" + attached.ID + "/file"},
	})
	encodedDoc, _ := json.Marshal(doc)
	if _, err := env.service.UpsertUserCanvasProject(owner.ID, encodedDoc); err != nil {
		t.Fatal(err)
	}
	if _, err := env.service.BeginAssistantTurn(owner.ID, env.canvasID, turnID, app.AssistantTurnInput{PermissionMode: assistantturns.PermissionCanvas}); err != nil {
		t.Fatal(err)
	}

	steerPayload := `{"canvasId":"` + env.canvasID + `","sessionId":"s-steer","message":"补充这张参考图","attachments":[{"kind":"image","nodeId":"img-ref-1","resourceId":"` + attached.ID + `","name":"steer-ref.png","purpose":"analysis"}]}`
	resp := env.call(t, http.MethodPost, "/assistant/steer", steerPayload)
	if resp.Code != http.StatusOK {
		t.Fatalf("expected steer with resource-only attachment to succeed, got %d %s", resp.Code, resp.Body.String())
	}

	scope, ok, err := env.service.AssistantTurns().ScopeForHost(owner.ID, turnID)
	if err != nil || !ok {
		t.Fatalf("scope missing after steer: ok=%v err=%v", ok, err)
	}
	found := false
	for _, rid := range scope.ResourceIDs {
		if rid == attached.ID {
			found = true
		}
		if rid == unattached.ID {
			t.Fatalf("unattached resource unexpectedly entered steer scope: %v", scope.ResourceIDs)
		}
	}
	if !found {
		t.Fatalf("expected steer attachment resourceId %s in scope, got %v", attached.ID, scope.ResourceIDs)
	}
}
