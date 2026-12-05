package handler

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"infinite-canvas/backend/internal/model"
)

func TestAssistantUISessionExpiryAndOwner(t *testing.T) {
	now := time.Date(2026, 10, 2, 0, 0, 0, 0, time.UTC)
	store := newUISessionStore()
	store.now = func() time.Time { return now }
	issued := store.issue("owner")
	if _, ok := store.verify(issued.Token, "other"); ok {
		t.Fatal("session accepted for another owner")
	}
	now = issued.ExpiresAt.Add(-time.Nanosecond)
	if _, ok := store.verify(issued.Token, "owner"); !ok {
		t.Fatal("session expired early")
	}
	now = issued.ExpiresAt
	if _, ok := store.verify(issued.Token, "owner"); ok {
		t.Fatal("session accepted at expiry")
	}
	renewed := store.issue("owner")
	if renewed.Token == issued.Token {
		t.Fatal("renewal reused expired token")
	}
	if _, ok := store.verify(renewed.Token, "owner"); !ok {
		t.Fatal("renewed session rejected")
	}
}

func TestAssistantAdmissionRejectionAndHostFailure(t *testing.T) {
	chatHits := 0
	env := newAssistantTestEnv(t, func(env *assistantTestEnv) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/chat" {
				chatHits++
				w.WriteHeader(http.StatusForbidden)
				_, _ = w.Write([]byte(`{"reason":"unauthenticated"}`))
				return
			}
			_, _ = w.Write([]byte(`{"turns":[]}`))
		})
	})
	body := `{"canvasId":"` + env.canvasID + `","message":"hello"}`
	rejected := env.callWithHeaders(t, http.MethodPost, "/assistant/chat", body, map[string]string{"X-Beeftv-Ui-Session": "expired"})
	if rejected.Code != http.StatusForbidden || rejected.Header().Get("X-Beeftv-Turn-Admission") != "rejected" || chatHits != 0 {
		t.Fatalf("authentication rejection incorrectly admitted: %d %v hits=%d", rejected.Code, rejected.Header(), chatHits)
	}
	forwarded := env.call(t, http.MethodPost, "/assistant/chat", body)
	if forwarded.Code != http.StatusForbidden || forwarded.Header().Get("X-Beeftv-Turn-Admission") != "admitted" || chatHits != 1 {
		t.Fatalf("post-admission host failure lost uncertainty: %d %v hits=%d", forwarded.Code, forwarded.Header(), chatHits)
	}
}

func TestAssistantInvalidSkillIsNotAdmitted(t *testing.T) {
	hits := 0
	env := newAssistantTestEnv(t, func(env *assistantTestEnv) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { hits++; _, _ = w.Write([]byte(`{}`)) })
	})
	body := `{"canvasId":"` + env.canvasID + `","message":"hello","skills":[{"skillId":"missing","versionId":"v1","contentHash":"bad"}]}`
	response := env.call(t, http.MethodPost, "/assistant/chat", body)
	if response.Code != 400 || response.Header().Get("X-Beeftv-Turn-Admission") != "rejected" || hits != 0 {
		t.Fatalf("invalid skill left an unknown turn: %d %v hits=%d", response.Code, response.Header(), hits)
	}
}

func TestAssistantHostBodyRejectionIsNotAdmitted(t *testing.T) {
	env := newAssistantTestEnv(t, func(env *assistantTestEnv) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusRequestEntityTooLarge)
			_, _ = w.Write([]byte(`{"reason":"body_too_large"}`))
		})
	})
	response := env.call(t, http.MethodPost, "/assistant/chat", `{"canvasId":"`+env.canvasID+`","message":"hello"}`)
	if response.Code != 413 || response.Header().Get("X-Beeftv-Turn-Admission") != "rejected" {
		t.Fatalf("body rejection: %d %v", response.Code, response.Header())
	}
}

func TestAssistantSnapshotFailureIsRejectedAndCanRetry(t *testing.T) {
	hits := 0
	env := newAssistantTestEnv(t, func(env *assistantTestEnv) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			hits++
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"reason":"unauthenticated"}`))
		})
	})
	db := env.service.Database()
	if err := db.Exec(`CREATE TRIGGER reject_turn BEFORE INSERT ON assistant_turns BEGIN SELECT RAISE(ABORT, 'test write failure'); END`).Error; err != nil {
		t.Fatal(err)
	}
	body := `{"canvasId":"` + env.canvasID + `","message":"hello"}`
	response := env.call(t, http.MethodPost, "/assistant/chat", body)
	if response.Code < 400 || response.Header().Get("X-Beeftv-Turn-Admission") != "rejected" || hits != 0 {
		t.Fatalf("snapshot failure left recovery pending: %d %v hits=%d", response.Code, response.Header(), hits)
	}
	if err := db.Exec(`DROP TRIGGER reject_turn`).Error; err != nil {
		t.Fatal(err)
	}
	response = env.call(t, http.MethodPost, "/assistant/chat", body)
	if response.Header().Get("X-Beeftv-Turn-Admission") != "admitted" || hits != 1 {
		t.Fatalf("retry not admitted: %d %v hits=%d", response.Code, response.Header(), hits)
	}
}

func TestAssistantDetachObserverModeReturnsImmediatelyWithoutBlockingOnHostStream(t *testing.T) {
	releaseStream := make(chan struct{})
	streamClosed := make(chan struct{})
	turnIDCh := make(chan string, 1)
	env := newAssistantTestEnv(t, func(env *assistantTestEnv) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/chat" {
				_, _ = w.Write([]byte(`{"turns":[]}`))
				return
			}
			raw, _ := io.ReadAll(r.Body)
			var req struct {
				TurnID string `json:"turnId"`
			}
			_ = json.Unmarshal(raw, &req)
			turnIDCh <- req.TurnID
			w.Header().Set("Content-Type", "application/x-ndjson")
			w.WriteHeader(http.StatusOK)
			if flusher, ok := w.(http.Flusher); ok {
				flusher.Flush()
			}
			<-releaseStream
			_, _ = w.Write([]byte(`{"type":"turn_end","turnId":"` + req.TurnID + `","reply":"done"}` + "\n"))
			close(streamClosed)
		})
	})

	body := `{"canvasId":"` + env.canvasID + `","message":"hello"}`
	started := time.Now()
	response := env.callWithHeaders(t, http.MethodPost, "/assistant/chat", body, map[string]string{
		"X-Beeftv-Ui-Session":    env.uiToken,
		"X-Beeftv-Observer-Mode": "detach",
	})
	if response.Code != http.StatusOK || response.Header().Get("X-Beeftv-Turn-Admission") != "admitted" || !strings.HasPrefix(response.Header().Get("Content-Type"), "application/x-ndjson") {
		close(releaseStream)
		t.Fatalf("detach status=%d headers=%v body=%s", response.Code, response.Header(), response.Body.String())
	}
	if time.Since(started) > 500*time.Millisecond {
		close(releaseStream)
		t.Fatalf("detach observer blocked on upstream stream: %v", time.Since(started))
	}
	if !strings.Contains(response.Body.String(), `"type":"observer_error"`) || !strings.Contains(response.Body.String(), `"reason":"buffered_transport"`) {
		close(releaseStream)
		t.Fatalf("unexpected detach response body: %s", response.Body.String())
	}
	turnID := <-turnIDCh
	close(releaseStream)
	select {
	case <-streamClosed:
	case <-time.After(2 * time.Second):
		t.Fatal("background stream drainer did not finish reading upstream response")
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		var state string
		if err := env.service.Database().Raw(`SELECT state FROM assistant_turns WHERE turn_id = ?`, turnID).Scan(&state).Error; err == nil && state != "" && state != "open" {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("background drainer did not settle turn %s", turnID)
}

func TestAssistantTurnsCommandAndStreamObservation(t *testing.T) {
	var seenTurnID, seenRequestID string
	env := newAssistantTestEnv(t, func(env *assistantTestEnv) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/turns":
				raw, _ := io.ReadAll(r.Body)
				var req struct {
					TurnID    string `json:"turnId"`
					RequestID string `json:"requestId"`
				}
				_ = json.Unmarshal(raw, &req)
				seenTurnID = req.TurnID
				seenRequestID = req.RequestID
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"admitted":true,"sessionId":"durable:s1","turnId":"` + req.TurnID + `","requestId":"` + req.RequestID + `","submissionId":"sub-1","status":"running"}`))
			case "/turns/stream":
				if r.URL.Query().Get("turnId") != seenTurnID || r.URL.Query().Get("requestId") != seenRequestID {
					w.WriteHeader(http.StatusNotFound)
					_, _ = w.Write([]byte(`{"reason":"turn_not_found"}`))
					return
				}
				w.Header().Set("Content-Type", "application/x-ndjson")
				_, _ = w.Write([]byte(`{"type":"session","sessionId":"durable:s1","turnId":"` + seenTurnID + `"}` + "\n"))
				_, _ = w.Write([]byte(`{"type":"text_delta","delta":"你好"}` + "\n"))
				_, _ = w.Write([]byte(`{"type":"turn_end","turnId":"` + seenTurnID + `","requestId":"` + seenRequestID + `","sessionId":"durable:s1","reply":"你好","toolCalls":[],"error":null,"cancelled":false}` + "\n"))
			case "/history":
				gotReqID := r.URL.Query().Get("requestId")
				w.Header().Set("Content-Type", "application/json")
				if gotReqID == "req-missing" {
					_, _ = w.Write([]byte(`{"sessionId":"durable:s1","turns":[],"requestStatus":"not_found"}`))
					return
				}
				_, _ = w.Write([]byte(`{"sessionId":"durable:s1","turns":[],"requestStatus":"settled"}`))
			default:
				_, _ = w.Write([]byte(`{"turns":[]}`))
			}
		})
	})

	submit := env.call(t, http.MethodPost, "/assistant/turns", `{"canvasId":"`+env.canvasID+`","message":"hello","requestId":"req-cmd-1"}`)
	if submit.Code != http.StatusOK || submit.Header().Get("X-Beeftv-Turn-Admission") != "admitted" {
		t.Fatalf("POST /assistant/turns status=%d headers=%v body=%s", submit.Code, submit.Header(), submit.Body.String())
	}
	var submitResp struct {
		Code int `json:"code"`
		Data struct {
			Admitted  bool   `json:"admitted"`
			SessionID string `json:"sessionId"`
			TurnID    string `json:"turnId"`
			RequestID string `json:"requestId"`
			Status    string `json:"status"`
		} `json:"data"`
	}
	if err := json.Unmarshal(submit.Body.Bytes(), &submitResp); err != nil {
		t.Fatalf("decode /assistant/turns response: %v", err)
	}
	if !submitResp.Data.Admitted || submitResp.Data.Status != "running" || submitResp.Data.TurnID != seenTurnID || submitResp.Data.RequestID != "req-cmd-1" {
		t.Fatalf("unexpected /assistant/turns data: %+v", submitResp.Data)
	}

	stream := env.call(t, http.MethodGet, "/assistant/turns/"+seenTurnID+"/stream?canvasId="+env.canvasID+"&sessionId=durable:s1&requestId=req-cmd-1", "")
	if stream.Code != http.StatusOK || !strings.HasPrefix(stream.Header().Get("Content-Type"), "application/x-ndjson") {
		t.Fatalf("GET /assistant/turns/:turnId/stream status=%d body=%s", stream.Code, stream.Body.String())
	}
	if !strings.Contains(stream.Body.String(), `"type":"turn_end"`) {
		t.Fatalf("expected turn_end in stream body, got: %s", stream.Body.String())
	}
	var state string
	if err := env.service.Database().Raw(`SELECT state FROM assistant_turns WHERE turn_id = ?`, seenTurnID).Scan(&state).Error; err != nil || state == "open" {
		t.Fatalf("expected turn %s settled after stream turn_end, state=%q err=%v", seenTurnID, state, err)
	}

	hist := env.call(t, http.MethodGet, "/assistant/history?canvasId="+env.canvasID+"&requestId=req-missing", "")
	if hist.Code != http.StatusOK || !strings.Contains(hist.Body.String(), `"requestStatus":"not_found"`) {
		t.Fatalf("GET /assistant/history?requestId=req-missing status=%d body=%s", hist.Code, hist.Body.String())
	}
	badHist := env.call(t, http.MethodGet, "/assistant/history?canvasId="+env.canvasID+"&requestId=bad%20id!", "")
	if badHist.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 on invalid requestId, got %d body=%s", badHist.Code, badHist.Body.String())
	}
}

func TestAssistantTurnsPreCommitRejectionPropagatesHeaderAndSettlesUnusedTurn(t *testing.T) {
	var seenTurnID string
	env := newAssistantTestEnv(t, func(env *assistantTestEnv) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/turns" {
				raw, _ := io.ReadAll(r.Body)
				var req struct {
					TurnID string `json:"turnId"`
				}
				_ = json.Unmarshal(raw, &req)
				seenTurnID = req.TurnID
				w.Header().Set("X-Beeftv-Turn-Admission", "rejected")
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusConflict)
				_, _ = w.Write([]byte(`{"code":409,"reason":"session_busy"}`))
				return
			}
			_, _ = w.Write([]byte(`{"turns":[]}`))
		})
	})

	resp := env.call(t, http.MethodPost, "/assistant/turns", `{"canvasId":"`+env.canvasID+`","message":"hello","requestId":"req-busy"}`)
	if resp.Code != http.StatusConflict || resp.Header().Get("X-Beeftv-Turn-Admission") != "rejected" {
		t.Fatalf("expected 409 + rejected admission header, got status=%d headers=%v body=%s", resp.Code, resp.Header(), resp.Body.String())
	}
	var state string
	if err := env.service.Database().Raw(`SELECT state FROM assistant_turns WHERE turn_id = ?`, seenTurnID).Scan(&state).Error; err != nil || state == "open" {
		t.Fatalf("expected rejected turn %s settled in Go DB, state=%q err=%v", seenTurnID, state, err)
	}
}

func TestAssistantTurnsSettledResponseEnrichesAuthoritativeFieldsAndSettlesSynchronously(t *testing.T) {
	var seenTurnID string
	env := newAssistantTestEnv(t, func(env *assistantTestEnv) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/turns" {
				raw, _ := io.ReadAll(r.Body)
				var req struct {
					TurnID    string `json:"turnId"`
					RequestID string `json:"requestId"`
				}
				_ = json.Unmarshal(raw, &req)
				seenTurnID = req.TurnID
				w.Header().Set("Content-Type", "application/json")
				// Host attempts to inject forged outputs + proposalsInvalidated; Go must overwrite both authoritatively.
				_, _ = w.Write([]byte(`{"admitted":true,"sessionId":"durable:s1","turnId":"` + req.TurnID + `","requestId":"` + req.RequestID + `","status":"settled","record":{"turnId":"` + req.TurnID + `","reply":"ok","outputs":[{"taskId":"forged","kind":"video"}],"proposalsInvalidated":true}}`))
				return
			}
			_, _ = w.Write([]byte(`{"turns":[]}`))
		})
	})

	resp := env.call(t, http.MethodPost, "/assistant/turns", `{"canvasId":"`+env.canvasID+`","message":"hello","requestId":"req-settled"}`)
	if resp.Code != http.StatusOK {
		t.Fatalf("POST /assistant/turns settled status=%d body=%s", resp.Code, resp.Body.String())
	}
	if strings.Contains(resp.Body.String(), `"forged"`) {
		t.Fatalf("host-forged outputs were not stripped by Go authority: %s", resp.Body.String())
	}
	if !strings.Contains(resp.Body.String(), `"proposalsInvalidated":false`) {
		t.Fatalf("expected Go-authoritative proposalsInvalidated=false, got: %s", resp.Body.String())
	}
	var state string
	if err := env.service.Database().Raw(`SELECT state FROM assistant_turns WHERE turn_id = ?`, seenTurnID).Scan(&state).Error; err != nil || state == "open" {
		t.Fatalf("expected settled turn %s finalized synchronously before HTTP 200, state=%q err=%v", seenTurnID, state, err)
	}
}

func TestAssistantTurnsSettledIdempotentReplayUsesOriginalTurnAuthority(t *testing.T) {
	originalTurnID := "1111abcd2222abcd"
	env := newAssistantTestEnv(t, func(env *assistantTestEnv) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/turns" {
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"admitted":true,"sessionId":"durable:s1","turnId":"` + originalTurnID + `","requestId":"req-replay","status":"settled","record":{"turnId":"` + originalTurnID + `","reply":"replayed","outputs":[{"taskId":"forged","kind":"video"}]}}`))
				return
			}
			_, _ = w.Write([]byte(`{"turns":[]}`))
		})
	})
	owner, err := env.service.LocalWorkspaceOwner()
	if err != nil {
		t.Fatal(err)
	}
	env.beginTurn(t, originalTurnID, assistantTurnInput(nil, nil))
	clientOpID := "assistant-render:op-replay-1"
	payload, _ := json.Marshal(map[string]any{"taskId": "real-task-1", "canvasId": env.canvasID, "sourceRevision": 1})
	if err := env.service.Database().Create(&model.AgentOpRecord{
		UserID: owner.ID, TurnID: originalTurnID, OpID: "op-replay-1", Op: "canvas.timeline.render", Status: "succeeded", ResultJSON: string(payload), CreatedAt: time.Now().UTC(),
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := env.service.Database().Create(&model.Task{
		ID: "real-task-1", UserID: owner.ID, ProjectID: env.canvasID, ClientOperationID: &clientOpID, Type: model.TaskTypeTimelineRender, Status: model.TaskStatusSucceeded, Provider: "local",
	}).Error; err != nil {
		t.Fatal(err)
	}
	settleAssistantTurn(originalTurnID, env.service)

	resp := env.call(t, http.MethodPost, "/assistant/turns", `{"canvasId":"`+env.canvasID+`","message":"hello","requestId":"req-replay"}`)
	if resp.Code != http.StatusOK {
		t.Fatalf("POST /assistant/turns replay status=%d body=%s", resp.Code, resp.Body.String())
	}
	if strings.Contains(resp.Body.String(), `"forged"`) {
		t.Fatalf("forged outputs were not replaced: %s", resp.Body.String())
	}
	if !strings.Contains(resp.Body.String(), `"real-task-1"`) {
		t.Fatalf("expected original turn authoritative output real-task-1 preserved on replay, got: %s", resp.Body.String())
	}
}

func TestAssistantLargePromptAcceptedAndOversizedRejectedWithBodyTooLarge(t *testing.T) {
	var seenMessages []string
	env := newAssistantTestEnv(t, func(env *assistantTestEnv) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/turns" {
				var req struct {
					TurnID  string `json:"turnId"`
					Message string `json:"message"`
				}
				if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
					t.Errorf("decode /turns body: %v", err)
				}
				seenMessages = append(seenMessages, req.Message)
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"admitted":true,"sessionId":"durable:s1","turnId":"` + req.TurnID + `","requestId":"req-large","status":"settled","record":{"turnId":"` + req.TurnID + `","reply":"ok"}}`))
				return
			}
			_, _ = w.Write([]byte(`{"turns":[]}`))
		})
	})

	// ~120 KiB UTF-8 prompt (>64 KiB old limit, well under 8 MiB turn limit) must succeed.
	largePrompt := strings.Repeat("整集剧本指令", 6500)
	largeBody, err := json.Marshal(map[string]any{
		"canvasId":  env.canvasID,
		"message":   largePrompt,
		"requestId": "req-large",
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(largeBody) <= agentProxyMaxBody {
		t.Fatalf("fixture must exceed old 64 KiB limit, got %d bytes", len(largeBody))
	}
	resp := env.call(t, http.MethodPost, "/assistant/turns", string(largeBody))
	if resp.Code != http.StatusOK {
		t.Fatalf("expected >64 KiB prompt to succeed, got status=%d body=%s", resp.Code, resp.Body.String())
	}
	if len(seenMessages) != 1 || seenMessages[0] != largePrompt {
		t.Fatalf("forwarded large prompt mismatch: count=%d len=%d", len(seenMessages), len(seenMessages[0]))
	}

	// Over 8 MiB must be rejected before hitting host with 413 + body_too_large + rejected admission header.
	oversized := `{"canvasId":"` + env.canvasID + `","message":"` + strings.Repeat("a", agentAssistantTurnMaxBody+64) + `"}`
	tooBig := env.call(t, http.MethodPost, "/assistant/turns", oversized)
	if tooBig.Code != http.StatusRequestEntityTooLarge || tooBig.Header().Get("X-Beeftv-Turn-Admission") != "rejected" {
		t.Fatalf("expected 413 rejected, got status=%d header=%q body=%s", tooBig.Code, tooBig.Header().Get("X-Beeftv-Turn-Admission"), tooBig.Body.String())
	}
	var rejection struct {
		Code   int    `json:"code"`
		Reason string `json:"reason"`
	}
	if err := json.Unmarshal(tooBig.Body.Bytes(), &rejection); err != nil {
		t.Fatalf("unmarshal 413 response: %v (%s)", err, tooBig.Body.String())
	}
	if rejection.Code != http.StatusRequestEntityTooLarge || rejection.Reason != "body_too_large" {
		t.Fatalf("expected reason=body_too_large, got %+v", rejection)
	}
	if len(seenMessages) != 1 {
		t.Fatalf("oversized request should never reach host, hits=%d", len(seenMessages))
	}
}

func TestAssistantTurnsEchoingOver4MiBSettledRecordSucceedsAndNoHTMLEscapeBloat(t *testing.T) {
	var forwardedRawLen int
	var seenTurnID string
	env := newAssistantTestEnv(t, func(env *assistantTestEnv) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/turns" {
				raw, err := io.ReadAll(r.Body)
				if err != nil {
					t.Errorf("read /turns body: %v", err)
				}
				forwardedRawLen = len(raw)
				var req struct {
					TurnID  string `json:"turnId"`
					Message string `json:"message"`
				}
				if err := json.Unmarshal(raw, &req); err != nil {
					t.Errorf("unmarshal /turns body: %v", err)
				}
				seenTurnID = req.TurnID
				respPayload, _ := json.Marshal(map[string]any{
					"admitted":  true,
					"sessionId": "durable:s1",
					"turnId":    req.TurnID,
					"requestId": "req-5mb",
					"status":    "settled",
					"record": map[string]any{
						"turnId":   req.TurnID,
						"userText": req.Message,
						"reply":    "ok",
					},
				})
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write(respPayload)
				return
			}
			_, _ = w.Write([]byte(`{"turns":[]}`))
		})
	})

	// ~4.5 MiB markup-heavy prompt (>4 MiB old response cap, <8 MiB limit) must neither expand via HTML escaping
	// nor get truncated when Node echoes userText in a settled/replayed /turns response.
	markupPrompt := strings.Repeat("<scene>&shot</scene>", 230_000)
	reqBody, err := json.Marshal(map[string]any{
		"canvasId":  env.canvasID,
		"message":   markupPrompt,
		"requestId": "req-5mb",
	})
	if err != nil {
		t.Fatal(err)
	}
	// Send unescaped raw JSON just like browser JSON.stringify.
	unescapedBody := strings.ReplaceAll(strings.ReplaceAll(strings.ReplaceAll(string(reqBody), `\u003c`, "<"), `\u003e`, ">"), `\u0026`, "&")
	if len(unescapedBody) <= 4<<20 || len(unescapedBody) >= agentAssistantTurnMaxBody {
		t.Fatalf("fixture size out of expected (4 MiB, 8 MiB) range: %d", len(unescapedBody))
	}

	resp := env.call(t, http.MethodPost, "/assistant/turns", unescapedBody)
	if resp.Code != http.StatusOK {
		t.Fatalf("expected 200 on >4 MiB settled turn response, got %d: %s", resp.Code, resp.Body.String())
	}
	if forwardedRawLen > len(unescapedBody)+4096 {
		t.Fatalf("forwarded JSON unexpectedly bloated (HTML-escaped?): input=%d forwarded=%d", len(unescapedBody), forwardedRawLen)
	}
	var state string
	if err := env.service.Database().Raw(`SELECT state FROM assistant_turns WHERE turn_id = ?`, seenTurnID).Scan(&state).Error; err != nil || state == "open" {
		t.Fatalf("expected settled turn %s finalized, state=%q err=%v", seenTurnID, state, err)
	}
}
