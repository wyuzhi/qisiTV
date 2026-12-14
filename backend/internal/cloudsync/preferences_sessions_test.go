package cloudsync

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"infinite-canvas/backend/internal/assistantpersonalization"
	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/workspacesettings"
)

func strPtr(s string) *string { return &s }
func boolPtr(b bool) *bool    { return &b }
func intPtr(i int) *int       { return &i }

func TestPreferencesSyncAllowlistNeverLeaksSecretsOrLocalPaths(t *testing.T) {
	var (
		mu              sync.Mutex
		storedPrefsJSON string
		storedRev       int64
		storedHash      string
		storedDevice    string
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path != "/v1/beeftv/sync/preferences" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if r.Header.Get("X-BeefTV-Team-Id") != "" {
			t.Errorf("preferences request must never include X-BeefTV-Team-Id header")
		}
		mu.Lock()
		defer mu.Unlock()
		switch r.Method {
		case http.MethodGet:
			if storedRev == 0 {
				_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "data": map[string]any{"exists": false}})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"success": true,
				"data": map[string]any{
					"exists":           true,
					"revision":         storedRev,
					"content_hash":     storedHash,
					"preferences":      json.RawMessage(storedPrefsJSON),
					"last_device_name": storedDevice,
					"updated_at":       1765620000,
				},
			})
		case http.MethodPut:
			var req PutPreferencesRequest
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			storedPrefsJSON = string(req.Preferences)
			storedRev++
			sum := sha256.Sum256(req.Preferences)
			storedHash = hex.EncodeToString(sum[:])
			storedDevice = req.DeviceName
			_ = json.NewEncoder(w).Encode(map[string]any{
				"success": true,
				"data": map[string]any{
					"exists":           true,
					"revision":         storedRev,
					"content_hash":     storedHash,
					"preferences":      json.RawMessage(storedPrefsJSON),
					"last_device_name": storedDevice,
					"updated_at":       1765620000,
				},
			})
		}
	}))
	defer srv.Close()

	// Device A: set both SAFE UX/assistant settings AND DEVICE-LOCAL settings (paths, whisper URL, concurrency).
	dirA := t.TempDir()
	wsA := workspacesettings.NewService(dirA)
	dlDirA := filepath.Join(t.TempDir(), "secret-downloads-a")
	if err := os.MkdirAll(dlDirA, 0o755); err != nil {
		t.Fatal(err)
	}
	_, err := wsA.Update(workspacesettings.Patch{
		Theme:                     strPtr("light"),
		TaskCompletionSound:       boolPtr(true),
		TaskCompletionSoundPreset: strPtr("marimba"),
		TaskCompletionSoundVolume: intPtr(65),
		VideoDefaultAudio:         strPtr("on"),
		CanvasMinimap:             boolPtr(true),
		CanvasSnapToGrid:          boolPtr(true),
		CanvasShowConnections:     boolPtr(false),
		CanvasWheelBehavior:       strPtr("pan"),
		CanvasAgentFollow:         boolPtr(false),
		AutoDownloadEnabled:       boolPtr(true),
		AutoDownloadCustomDir:     strPtr(dlDirA),
		CloseWindowBehavior:       strPtr(workspacesettings.CloseWindowBehaviorQuit),
		LocalWhisperBaseURL:       strPtr("http://127.0.0.1:9876/whisper"),
		TaskWorkerConcurrency:     intPtr(77),
		CloudSyncConcurrency:      intPtr(11),
		CanvasMediaPerformance:    strPtr("performance"),
	})
	if err != nil {
		t.Fatalf("wsA.Update: %v", err)
	}
	apA := assistantpersonalization.NewService(dirA)
	if _, err := apA.SaveInstructions("Prefer cinematic 2.39:1 framing."); err != nil {
		t.Fatalf("apA.SaveInstructions: %v", err)
	}
	if _, err := apA.SavePrompt("storyboard", "分镜拆解", "把剧本拆成 8 个分镜", true); err != nil {
		t.Fatalf("apA.SavePrompt: %v", err)
	}

	svcA := NewService(nil, nil, nil, StaticCredentialProvider{Origin: srv.URL, APIKey: "sk-test"}, "Device-A")
	svcA.SetPreferencesSources(dirA, wsA, apA)

	pushStatus, err := svcA.PushPreferences(context.Background(), true)
	if err != nil {
		t.Fatalf("PushPreferences: %v", err)
	}
	if pushStatus.SyncState != SyncStateSynced || pushStatus.CloudRevision != 1 || pushStatus.PromptCount != 1 || !pushStatus.HasInstructions {
		t.Fatalf("unexpected push status: %+v", pushStatus)
	}

	// Verify wire JSON strictly excludes local paths, whisper URL, concurrency, and media performance.
	mu.Lock()
	wire := storedPrefsJSON
	mu.Unlock()
	for _, forbidden := range []string{
		"secret-downloads-a",
		"127.0.0.1:9876",
		"autoDownloadEnabled",
		"autoDownloadCustomDir",
		"autoDownloadUpdates",
		"closeWindowBehavior",
		"localWhisperBaseUrl",
		"taskWorkerConcurrency",
		"cloudSyncConcurrency",
		"canvasMediaPerformance",
		"77",
	} {
		if strings.Contains(wire, forbidden) {
			t.Fatalf("wire preferences payload leaked forbidden device-local field %q: %s", forbidden, wire)
		}
	}

	// Device B: starts with its own distinct local paths & concurrency, then pulls cloud preferences.
	dirB := t.TempDir()
	wsB := workspacesettings.NewService(dirB)
	dlDirB := filepath.Join(t.TempDir(), "device-b-downloads")
	if err := os.MkdirAll(dlDirB, 0o755); err != nil {
		t.Fatal(err)
	}
	_, err = wsB.Update(workspacesettings.Patch{
		Theme:                 strPtr("dark"),
		AutoDownloadEnabled:   boolPtr(false),
		AutoDownloadCustomDir: strPtr(dlDirB),
		CloseWindowBehavior:   strPtr(workspacesettings.CloseWindowBehaviorTray),
		LocalWhisperBaseURL:   strPtr("http://127.0.0.1:18888/local"),
		TaskWorkerConcurrency: intPtr(12),
		CloudSyncConcurrency:  intPtr(3),
	})
	if err != nil {
		t.Fatalf("wsB.Update: %v", err)
	}
	apB := assistantpersonalization.NewService(dirB)
	if _, err := apB.SavePrompt("stale_prompt", "old", "should be replaced", true); err != nil {
		t.Fatalf("apB.SavePrompt: %v", err)
	}

	svcB := NewService(nil, nil, nil, StaticCredentialProvider{Origin: srv.URL, APIKey: "sk-test"}, "Device-B")
	svcB.SetPreferencesSources(dirB, wsB, apB)

	pullStatus, err := svcB.PullPreferences(context.Background())
	if err != nil {
		t.Fatalf("PullPreferences: %v", err)
	}
	if pullStatus.SyncState != SyncStateSynced || pullStatus.PromptCount != 1 || !pullStatus.HasInstructions {
		t.Fatalf("unexpected pull status: %+v", pullStatus)
	}

	snapB, err := wsB.Get()
	if err != nil {
		t.Fatalf("wsB.Get: %v", err)
	}
	// Synced UX preferences took effect:
	if snapB.Preferences.Theme != "light" || !snapB.Preferences.TaskCompletionSound || snapB.Preferences.TaskCompletionSoundPreset != "marimba" ||
		snapB.Preferences.TaskCompletionSoundVolume != 65 || !snapB.Preferences.CanvasMinimap || snapB.Preferences.CanvasWheelBehavior != "pan" {
		t.Fatalf("UX prefs not applied on Device B: %+v", snapB.Preferences)
	}
	// Device-local fields stayed 100% intact on Device B:
	if snapB.Preferences.AutoDownloadCustomDir != dlDirB || snapB.Preferences.LocalWhisperBaseURL != "http://127.0.0.1:18888/local" ||
		snapB.Preferences.TaskWorkerConcurrency != 12 || snapB.Preferences.CloudSyncConcurrency != 3 ||
		snapB.Preferences.CloseWindowBehavior != workspacesettings.CloseWindowBehaviorTray {
		t.Fatalf("Device B local settings were unexpectedly overwritten: %+v", snapB.Preferences)
	}

	apSnapB, err := apB.Get()
	if err != nil {
		t.Fatalf("apB.Get: %v", err)
	}
	if apSnapB.Instructions != "Prefer cinematic 2.39:1 framing." || len(apSnapB.Prompts) != 1 || apSnapB.Prompts[0].Name != "storyboard" {
		t.Fatalf("Assistant personalization not synced cleanly on Device B: %+v", apSnapB)
	}
}

type fakeSessionBridge struct {
	mu          sync.Mutex
	exported    []PortableSessionExport
	imported    []PortableSessionExport
	exportErr   error
	importErr   error
}

func (f *fakeSessionBridge) ExportCanvasSessions(_ context.Context, _ string, _ int) ([]PortableSessionExport, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.exportErr != nil {
		return nil, f.exportErr
	}
	return f.exported, nil
}

func (f *fakeSessionBridge) ImportCanvasSessions(_ context.Context, _ string, sessions []PortableSessionExport) (PortableSessionImportResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.importErr != nil {
		return PortableSessionImportResult{}, f.importErr
	}
	f.imported = append([]PortableSessionExport(nil), sessions...)
	return PortableSessionImportResult{Imported: len(sessions)}, nil
}

func TestCanvasPushPullSyncsAssistantSessionsAndDegradesGracefully(t *testing.T) {
	var (
		mu             sync.Mutex
		remoteSessions = map[string]RemoteCanvasSessionItem{}
		remoteCanvas   string
		remoteRev      int64
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		mu.Lock()
		defer mu.Unlock()
		switch {
		case r.Method == http.MethodPut && r.URL.Path == "/v1/beeftv/sync/canvases/cv_sess_1":
			var req PutCanvasRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			remoteCanvas = req.PayloadJSON
			remoteRev++
			_ = json.NewEncoder(w).Encode(map[string]any{
				"success": true,
				"data": map[string]any{
					"canvas_id":      "cv_sess_1",
					"cloud_revision": remoteRev,
					"content_hash":   "hash1",
					"updated_at":     1765620000,
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/beeftv/sync/canvases/cv_sess_1":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"success": true,
				"data": map[string]any{
					"canvas_id":      "cv_sess_1",
					"title":          "Session Test Canvas",
					"cloud_revision": remoteRev,
					"content_hash":   "hash1",
					"payload_json":   remoteCanvas,
					"drawings":       []any{},
					"resources":      []any{},
					"updated_at":     1765620000,
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/beeftv/sync/canvases/cv_sess_1/sessions":
			includePayload := r.URL.Query().Get("include_payload") == "1"
			items := make([]RemoteCanvasSessionItem, 0, len(remoteSessions))
			for _, it := range remoteSessions {
				cp := it
				if !includePayload {
					cp.Payload = nil
				}
				items = append(items, cp)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"success": true,
				"data":    map[string]any{"canvas_id": "cv_sess_1", "items": items},
			})
		case r.Method == http.MethodPut && strings.HasPrefix(r.URL.Path, "/v1/beeftv/sync/canvases/cv_sess_1/sessions/"):
			sid := strings.TrimPrefix(r.URL.Path, "/v1/beeftv/sync/canvases/cv_sess_1/sessions/")
			var req PutCanvasSessionRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			sum := sha256.Sum256(req.Payload)
			item := RemoteCanvasSessionItem{
				SessionID:   sid,
				IsCurrent:   req.IsCurrent,
				Title:       req.Title,
				TurnCount:   req.TurnCount,
				Revision:    1,
				ContentHash: hex.EncodeToString(sum[:]),
				Payload:     req.Payload,
			}
			remoteSessions[sid] = item
			_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "data": item})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	svc, db, _, _ := setupTestDevice(t, srv.URL, "sk-test", "Mac-A")
	if err := db.Create(&model.CanvasProject{
		ID:          "cv_sess_1",
		UserID:      "u1",
		Title:       "Session Test Canvas",
		PayloadJSON: `{"nodes":[],"connections":[]}`,
		Revision:    1,
	}).Error; err != nil {
		t.Fatal(err)
	}
	rawPayload := json.RawMessage(`{"schemaVersion":1,"turns":[{"turnId":"t1"}]}`)
	sum := sha256.Sum256(rawPayload)
	bridge := &fakeSessionBridge{
		exported: []PortableSessionExport{{
			SessionID:   "durable:11111111-1111-1111-1111-111111111111",
			IsCurrent:   true,
			Title:       "镜头拆分对话",
			TurnCount:   1,
			ContentHash: hex.EncodeToString(sum[:]),
			Payload:     rawPayload,
		}},
	}
	svc.SetSessionBridge(bridge)

	// 1. PushCanvas uploads the canvas AND syncs 1 assistant session.
	pushRes, err := svc.PushCanvas(context.Background(), "u1", "cv_sess_1", PushOptions{AutoResolve: true})
	if err != nil {
		t.Fatalf("PushCanvas: %v", err)
	}
	if pushRes.SyncedSessions != 1 || pushRes.SessionSyncWarning != "" {
		t.Fatalf("expected 1 synced session with no warning, got %+v", pushRes)
	}

	// 2. PullCanvas restores the synced session into the bridge.
	pullRes, err := svc.PullCanvas(context.Background(), "u1", "cv_sess_1", PullOptions{ForceOverwrite: true})
	if err != nil {
		t.Fatalf("PullCanvas: %v", err)
	}
	if pullRes.SyncedSessions != 1 || len(bridge.imported) != 1 || bridge.imported[0].SessionID != "durable:11111111-1111-1111-1111-111111111111" {
		t.Fatalf("expected 1 pulled session, got res=%+v imported=%+v", pullRes, bridge.imported)
	}

	// 3. When agent-host bridge is unavailable, PullCanvas still succeeds with a soft warning.
	bridge.importErr = errors.New("host stopped")
	pullDegraded, err := svc.PullCanvas(context.Background(), "u1", "cv_sess_1", PullOptions{ForceOverwrite: true})
	if err != nil {
		t.Fatalf("PullCanvas must not fail when assistant host is offline: %v", err)
	}
	if pullDegraded.SyncedSessions != 0 || pullDegraded.SessionSyncWarning == "" {
		t.Fatalf("expected graceful degradation warning, got %+v", pullDegraded)
	}

	// 4. HTML chars (<, >, &) produce matching canonical hash (no duplicate upload),
	//    AND older local session (TurnCount=1) never overwrites newer cloud session (TurnCount=8).
	htmlPayload := json.RawMessage(`{"turns":[{"text":"<canvas_changes> & ready"}],"schemaVersion":1}`)
	canonicalHTML, canonicalHash, err := canonicalizeJSONObjectBytes(htmlPayload)
	if err != nil {
		t.Fatalf("canonicalizeJSONObjectBytes: %v", err)
	}
	if strings.Contains(string(canonicalHTML), `\u003c`) {
		t.Fatalf("canonical JSON must not HTML-escape '<': %s", string(canonicalHTML))
	}
	mu.Lock()
	remoteSessions["durable:11111111-1111-1111-1111-111111111111"] = RemoteCanvasSessionItem{
		SessionID:   "durable:11111111-1111-1111-1111-111111111111",
		IsCurrent:   true,
		Title:       "镜头拆分对话",
		TurnCount:   1,
		Revision:    2,
		ContentHash: canonicalHash,
		Payload:     canonicalHTML,
	}
	remoteSessions["durable:22222222-2222-2222-2222-222222222222"] = RemoteCanvasSessionItem{
		SessionID:   "durable:22222222-2222-2222-2222-222222222222",
		IsCurrent:   false,
		Title:       "云端较新对话",
		TurnCount:   8,
		Revision:    3,
		ContentHash: "remote-newer-hash",
		Payload:     json.RawMessage(`{"schemaVersion":1,"turns":[1,2,3,4,5,6,7,8]}`),
	}
	mu.Unlock()

	bridge.importErr = nil
	bridge.exported = []PortableSessionExport{
		{
			SessionID:   "durable:11111111-1111-1111-1111-111111111111",
			IsCurrent:   true,
			Title:       "镜头拆分对话",
			TurnCount:   1,
			ContentHash: "mismatched-js-hash-ignored-by-go-canonicalizer",
			Payload:     htmlPayload,
		},
		{
			SessionID:   "durable:22222222-2222-2222-2222-222222222222",
			IsCurrent:   false,
			Title:       "本地旧对话",
			TurnCount:   3,
			ContentHash: "local-older-hash",
			Payload:     json.RawMessage(`{"schemaVersion":1,"turns":[1,2,3]}`),
		},
	}
	pushNoop, err := svc.PushCanvas(context.Background(), "u1", "cv_sess_1", PushOptions{AutoResolve: true})
	if err != nil {
		t.Fatalf("PushCanvas noop/newer guard: %v", err)
	}
	if pushNoop.SyncedSessions != 0 {
		t.Fatalf("expected 0 uploaded sessions (unchanged HTML hash + newer cloud session guarded), got %d", pushNoop.SyncedSessions)
	}
	mu.Lock()
	guardedRemote := remoteSessions["durable:22222222-2222-2222-2222-222222222222"]
	mu.Unlock()
	if guardedRemote.TurnCount != 8 {
		t.Fatalf("newer remote session was clobbered: got TurnCount=%d", guardedRemote.TurnCount)
	}
}

func TestApplySafePreferencesReplacesAtMaxPromptLimit(t *testing.T) {
	dir := t.TempDir()
	ap := assistantpersonalization.NewService(dir)
	for i := 0; i < assistantpersonalization.MaxPromptTemplates; i++ {
		name := fmt.Sprintf("prompt_%02d", i)
		if _, err := ap.SavePrompt(name, "desc", "old body", true); err != nil {
			t.Fatalf("seed prompt %s: %v", name, err)
		}
	}
	// Replace prompt_00 with prompt_new while staying at 64 total prompts.
	desired := make([]SafeAssistantPrompt, 0, assistantpersonalization.MaxPromptTemplates)
	for i := 1; i < assistantpersonalization.MaxPromptTemplates; i++ {
		desired = append(desired, SafeAssistantPrompt{
			Name:        fmt.Sprintf("prompt_%02d", i),
			Description: "desc",
			Content:     "kept body",
		})
	}
	desired = append(desired, SafeAssistantPrompt{
		Name:        "prompt_new",
		Description: "fresh",
		Content:     "brand new body",
	})

	err := ApplySafePreferencesPayload(nil, ap, SafePreferencesPayload{
		SchemaVersion: SafePreferencesSchemaVersion,
		Assistant: SafeAssistantPersonalization{
			Instructions: "keep sharp",
			Prompts:      desired,
		},
	})
	if err != nil {
		t.Fatalf("ApplySafePreferencesPayload at 64-prompt cap failed: %v", err)
	}
	snap, err := ap.Get()
	if err != nil {
		t.Fatalf("ap.Get: %v", err)
	}
	if len(snap.Prompts) != assistantpersonalization.MaxPromptTemplates {
		t.Fatalf("expected %d prompts, got %d", assistantpersonalization.MaxPromptTemplates, len(snap.Prompts))
	}
	foundNew := false
	for _, p := range snap.Prompts {
		if p.Name == "prompt_00" {
			t.Fatalf("obsolete prompt_00 should have been deleted")
		}
		if p.Name == "prompt_new" {
			foundNew = true
		}
	}
	if !foundNew {
		t.Fatalf("expected prompt_new to be saved")
	}
}

func TestSafePreferencesRejectsTruncatedPersonalizationAndInvalidRemoteBeforeMutating(t *testing.T) {
	dir := t.TempDir()
	ap := assistantpersonalization.NewService(dir)
	if _, err := ap.SavePrompt("keep_me", "desc", "precious local prompt", true); err != nil {
		t.Fatalf("seed keep_me: %v", err)
	}

	// 1. Applying a remote payload containing an invalid prompt name must fail BEFORE deleting keep_me!
	err := ApplySafePreferencesPayload(nil, ap, SafePreferencesPayload{
		SchemaVersion: SafePreferencesSchemaVersion,
		Assistant: SafeAssistantPersonalization{
			Instructions: "should not be written",
			Prompts: []SafeAssistantPrompt{
				{Name: "../escape", Description: "bad", Content: "bad body"},
			},
		},
	})
	if err == nil {
		t.Fatalf("expected invalid remote prompt name to be rejected")
	}
	snap, err := ap.Get()
	if err != nil {
		t.Fatalf("ap.Get: %v", err)
	}
	if len(snap.Prompts) != 1 || snap.Prompts[0].Name != "keep_me" {
		t.Fatalf("local prompt keep_me was unexpectedly deleted on invalid remote payload: %+v", snap.Prompts)
	}

	// 2. Oversized AGENTS.md on disk (truncated by assistantpersonalization.Get) must be refused on BuildSafePreferencesPayload.
	agentsPath := filepath.Join(dir, "assistant", "AGENTS.md")
	if err := os.MkdirAll(filepath.Dir(agentsPath), 0o700); err != nil {
		t.Fatal(err)
	}
	oversized := strings.Repeat("x", assistantpersonalization.MaxInstructionsBytes+1024)
	if err := os.WriteFile(agentsPath, []byte(oversized), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := BuildSafePreferencesPayload(nil, ap); err == nil {
		t.Fatalf("expected truncated AGENTS.md to be rejected from preferences upload")
	}
}
