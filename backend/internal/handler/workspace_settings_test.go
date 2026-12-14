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

	"qisitv/backend/internal/agentops"
	"qisitv/backend/internal/desktopnet"
	"qisitv/backend/internal/model"
	"qisitv/backend/internal/operations"
	"qisitv/backend/internal/workspace"
	"qisitv/backend/internal/workspacesettings"
)

func TestWorkspaceSettingsRoutesSSEAndAgentOperations(t *testing.T) {
	t.Cleanup(func() { _ = desktopnet.SetMode(desktopnet.ModeSystem) })
	_ = desktopnet.SetMode(desktopnet.ModeSystem)

	env := newAssistantTestEnv(t, nil)
	env.router.Use(WorkspaceMiddleware(workspace.Context{ID: "local", DataDir: env.service.DataDir()}))
	wsSvc := workspacesettings.NewService(env.service.DataDir())
	downloadsDir := t.TempDir()
	customDir := t.TempDir()
	wsSvc.SetDownloadsDirResolver(func() string { return downloadsDir })

	host := RegisterWorkspaceSettingsRoutes(
		env.router.Group("/api"),
		env.service,
		env.service,
		env.service.CanvasService(),
		wsSvc,
		nil,
		env.assistantHost,
		true,
	)

	// 1. GET returns defaults with backendManaged auto-download.
	getRec := env.call(t, http.MethodGet, "/workspace/settings", "")
	if getRec.Code != http.StatusOK {
		t.Fatalf("GET /workspace/settings status=%d body=%s", getRec.Code, getRec.Body.String())
	}
	initial := decodeEnvelope(t, getRec)
	prefs := initial["preferences"].(map[string]any)
	if prefs["theme"] != "dark" || prefs["videoDefaultAudio"] != "model" || prefs["autoDownloadEnabled"] != false {
		t.Fatalf("unexpected initial preferences: %#v", prefs)
	}
	autoDL := initial["autoDownload"].(map[string]any)
	if autoDL["backendManaged"] != true {
		t.Fatalf("expected backendManaged=true, got %#v", autoDL)
	}

	// 2. External client header must be rejected.
	extReq := httptest.NewRequest(http.MethodGet, "/api/workspace/settings", nil)
	extReq.RemoteAddr = "127.0.0.1:43210"
	extReq.Header.Set("X-Beeftv-Client", "external-mcp")
	extRec := httptest.NewRecorder()
	env.router.ServeHTTP(extRec, extReq)
	if extRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for external client, got %d body=%s", extRec.Code, extRec.Body.String())
	}

	// 3. PATCH updates preferences and canvasDocumentLimitMB atomically.
	patchRec := env.call(t, http.MethodPatch, "/workspace/settings", `{"theme":"light","taskCompletionSound":true,"videoDefaultAudio":"on","autoDownloadEnabled":true,"canvasDocumentLimitMB":48,"canvasMinimap":true}`)
	if patchRec.Code != http.StatusOK {
		t.Fatalf("PATCH /workspace/settings status=%d body=%s", patchRec.Code, patchRec.Body.String())
	}
	patched := decodeEnvelope(t, patchRec)
	if patched["canvasDocumentLimitMB"] != float64(48) {
		t.Fatalf("expected canvasDocumentLimitMB=48, got %#v", patched["canvasDocumentLimitMB"])
	}
	patchedPrefs := patched["preferences"].(map[string]any)
	if patchedPrefs["theme"] != "light" || patchedPrefs["videoDefaultAudio"] != "on" || patchedPrefs["autoDownloadEnabled"] != true || patchedPrefs["canvasMinimap"] != true {
		t.Fatalf("unexpected patched preferences: %#v", patchedPrefs)
	}

	// 4. SSE stream emits ready and live settings.updated on Agent updates.
	srv := httptest.NewServer(env.router)
	defer srv.Close()
	sseCtx, cancelSSE := context.WithCancel(context.Background())
	defer cancelSSE()
	sseReq, err := http.NewRequestWithContext(sseCtx, http.MethodGet, srv.URL+"/api/workspace/settings/events", nil)
	if err != nil {
		t.Fatal(err)
	}
	sseResp, err := srv.Client().Do(sseReq)
	if err != nil {
		t.Fatalf("connect SSE: %v", err)
	}
	defer sseResp.Body.Close()

	reader := bufio.NewReader(sseResp.Body)
	readSSEEvent := func() (string, string) {
		t.Helper()
		var evName, data string
		for {
			line, readErr := reader.ReadString('\n')
			if readErr != nil {
				t.Fatalf("read SSE line: %v", readErr)
			}
			line = strings.TrimRight(line, "\r\n")
			if line == "" {
				if evName != "" || data != "" {
					return evName, data
				}
				continue
			}
			if strings.HasPrefix(line, "event: ") {
				evName = strings.TrimPrefix(line, "event: ")
			} else if strings.HasPrefix(line, "data: ") {
				data = strings.TrimPrefix(line, "data: ")
			}
		}
	}

	readyEvent, _ := readSSEEvent()
	if readyEvent != "ready" {
		t.Fatalf("expected initial SSE event 'ready', got %q", readyEvent)
	}

	// 5. Built-in assistant executes safe workspace.settings.update without approval card.
	reg := operations.NewRegistry(env.service, operations.NewStore(env.service.Database()))
	operations.RegisterDefaultOps(reg)
	reg.SetWorkspaceSettingsHost(host)

	owner, err := env.service.LocalWorkspaceOwner()
	if err != nil {
		t.Fatal(err)
	}
	const testTurnID = "0123456789abcdef0123456789abcdef"
	if err := env.service.Database().Create(&model.AssistantTurn{
		TurnID:           testTurnID,
		UserID:           owner.ID,
		CanvasID:         "c-settings",
		DurableSessionID: "sess-settings-1",
		PermissionMode:   "canvas",
		State:            "open",
	}).Error; err != nil {
		t.Fatalf("seed assistant turn: %v", err)
	}
	scope := &agentops.AssistantScope{CanvasID: "c-settings", PermissionMode: "canvas"}
	assistantCaller := operations.AssistantCaller(scope, false)

	getRes, err := reg.Execute(operations.Request{
		UserID: owner.ID,
		Op:     "workspace.settings.get",
		Caller: assistantCaller,
	})
	if err != nil {
		t.Fatalf("workspace.settings.get err = %v", err)
	}
	getMap := getRes.Result.(map[string]any)
	if getMap["settings"] == nil {
		t.Fatalf("expected settings in workspace.settings.get response, got %#v", getMap)
	}

	safeParams := json.RawMessage(`{"theme":"system","videoDefaultAudio":"off","autoDownloadEnabled":false}`)
	if _, err := reg.Execute(operations.Request{
		UserID:       owner.ID,
		Op:           "workspace.settings.update",
		OpID:         "op-safe-pref-1",
		TurnID:       testTurnID,
		TurnCanvasID: "c-settings",
		Caller:       assistantCaller,
		Params:       safeParams,
	}); err != nil {
		t.Fatalf("safe workspace.settings.update err = %v", err)
	}

	updatedEv, updatedData := readSSEEvent()
	if updatedEv != "settings.updated" || !strings.Contains(updatedData, `"videoDefaultAudio":"off"`) {
		t.Fatalf("expected SSE settings.updated with videoDefaultAudio=off, got event=%q data=%s", updatedEv, updatedData)
	}

	// 6. Sensitive update (custom autoDownloadDirectory or networkProxyMode) from assistant fails closed without approval.
	sensitiveParams, _ := json.Marshal(map[string]any{
		"autoDownloadDirectory": customDir,
		"networkProxyMode":      "direct",
	})
	if _, err := reg.Execute(operations.Request{
		UserID:       owner.ID,
		Op:           "workspace.settings.update",
		OpID:         "op-sensitive-1",
		TurnID:       testTurnID,
		TurnCanvasID: "c-settings",
		Caller:       assistantCaller,
		Params:       sensitiveParams,
	}); err == nil {
		t.Fatal("expected sensitive workspace.settings.update without approval to fail closed")
	}

	// Precheck creates a pending approval; approving lets the exact call succeed.
	precheck, err := operations.EvaluatePaidToolPrecheckInTx(env.service.Database(), nil, owner.ID, operations.ToolPrecheckRequest{
		CanvasID:  "c-settings",
		SessionID: "sess-settings-1",
		TurnID:    testTurnID,
		CallID:    "op-sensitive-2",
		ToolName:  "workspace_settings_update",
		OpName:    "workspace.settings.update",
		Params:    sensitiveParams,
	})
	if err != nil {
		t.Fatalf("EvaluatePaidToolPrecheckInTx err = %v", err)
	}
	if precheck.Decision != "approval_required" || precheck.ProposalID == "" {
		t.Fatalf("expected approval_required, got %+v", precheck)
	}
	if _, _, err := operations.DecideToolApprovalInTx(env.service.Database(), owner.ID, precheck.ProposalID, "approve", "owner", "", nil); err != nil {
		t.Fatalf("DecideToolApprovalInTx err = %v", err)
	}
	if _, err := reg.Execute(operations.Request{
		UserID:       owner.ID,
		Op:           "workspace.settings.update",
		OpID:         "op-sensitive-2",
		TurnID:       testTurnID,
		TurnCanvasID: "c-settings",
		Caller:       assistantCaller,
		Params:       sensitiveParams,
	}); err != nil {
		t.Fatalf("approved sensitive workspace.settings.update err = %v", err)
	}

	// Verify directory and proxy actually persisted.
	done := make(chan struct{})
	go func() {
		defer close(done)
		evName, payload := readSSEEvent()
		if evName == "settings.updated" && strings.Contains(payload, `"mode":"direct"`) {
			return
		}
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
	}
	finalSnap, err := host.GetWorkspaceSettings(context.Background())
	if err != nil {
		t.Fatalf("final GetWorkspaceSettings err = %v", err)
	}
	if finalSnap.AutoDownload.Directory != customDir || finalSnap.NetworkProxy.Mode != "direct" {
		t.Fatalf("expected customDir=%s and proxy=direct, got %+v", customDir, finalSnap)
	}

	// 7. Paired external agents (e.g. Codex / Claude Code):
	// - read-only external caller can read workspace.settings.get and is denied workspace.settings.update;
	// - read-write external caller can read and update settings (including taskCompletionSoundPreset),
	//   while backend path safety and enum validation still apply.
	extRO := operations.ExternalCaller(true)
	if _, err := reg.Execute(operations.Request{
		UserID: owner.ID,
		Op:     "workspace.settings.get",
		Caller: extRO,
	}); err != nil {
		t.Fatalf("read-only external caller workspace.settings.get err = %v", err)
	}
	if _, err := reg.Execute(operations.Request{
		UserID: owner.ID,
		Op:     "workspace.settings.update",
		OpID:   "op-ext-ro-1",
		Caller: extRO,
		Params: json.RawMessage(`{"taskCompletionSound":true}`),
	}); err == nil {
		t.Fatal("expected read-only external caller denied on workspace.settings.update")
	}

	extRW := operations.ExternalCaller(false)
	foundGet, foundUpdate := false, false
	for _, desc := range reg.List(extRW) {
		if desc.ID == "workspace.settings.get" {
			foundGet = true
		}
		if desc.ID == "workspace.settings.update" {
			foundUpdate = true
		}
	}
	if !foundGet || !foundUpdate {
		t.Fatalf("read-write external caller should discover workspace.settings.get and update, got get=%v update=%v", foundGet, foundUpdate)
	}
	if _, err := reg.Execute(operations.Request{
		UserID: owner.ID,
		Op:     "workspace.settings.update",
		OpID:   "op-ext-rw-1",
		Caller: extRW,
		Params: json.RawMessage(`{"taskCompletionSound":true,"taskCompletionSoundPreset":"marimba","taskCompletionSoundVolume":65,"taskWorkerConcurrency":42}`),
	}); err != nil {
		t.Fatalf("read-write external caller workspace.settings.update err = %v", err)
	}
	afterExt, err := host.GetWorkspaceSettings(context.Background())
	if err != nil {
		t.Fatalf("GetWorkspaceSettings after external update err = %v", err)
	}
	if !afterExt.Preferences.TaskCompletionSound || afterExt.Preferences.TaskCompletionSoundPreset != "marimba" || afterExt.Preferences.TaskCompletionSoundVolume != 65 || afterExt.Preferences.TaskWorkerConcurrency != 42 {
		t.Fatalf("expected external update applied (sound=true, preset=marimba, volume=65, concurrency=42), got %+v", afterExt.Preferences)
	}
	// Invalid preset, out-of-range volume/concurrency, and forbidden auto-download directory from external caller must still be rejected cleanly.
	if _, err := reg.Execute(operations.Request{
		UserID: owner.ID,
		Op:     "workspace.settings.update",
		OpID:   "op-ext-rw-bad-concurrency",
		Caller: extRW,
		Params: json.RawMessage(`{"taskWorkerConcurrency":101}`),
	}); err == nil {
		t.Fatal("expected out-of-range taskWorkerConcurrency to fail validation")
	}
	if _, err := reg.Execute(operations.Request{
		UserID: owner.ID,
		Op:     "workspace.settings.update",
		OpID:   "op-ext-rw-bad-preset",
		Caller: extRW,
		Params: json.RawMessage(`{"taskCompletionSoundPreset":"airhorn"}`),
	}); err == nil {
		t.Fatal("expected invalid taskCompletionSoundPreset to fail validation")
	}
	if _, err := reg.Execute(operations.Request{
		UserID: owner.ID,
		Op:     "workspace.settings.update",
		OpID:   "op-ext-rw-bad-volume",
		Caller: extRW,
		Params: json.RawMessage(`{"taskCompletionSoundVolume":150}`),
	}); err == nil {
		t.Fatal("expected out-of-range taskCompletionSoundVolume to fail validation")
	}
	badDirParams, _ := json.Marshal(map[string]any{"autoDownloadDirectory": env.service.DataDir()})
	if _, err := reg.Execute(operations.Request{
		UserID: owner.ID,
		Op:     "workspace.settings.update",
		OpID:   "op-ext-rw-bad-dir",
		Caller: extRW,
		Params: badDirParams,
	}); err == nil {
		t.Fatal("expected forbidden workspace dataDir autoDownloadDirectory from external caller to be rejected")
	}

	// 8. Atomic preflight: combined update with an invalid default model must NOT mutate theme or preferences.
	if err := env.service.SaveLocalModelConfig([]byte(`{"videoModel":"demo::wan","channels":[{"id":"demo","enabled":true,"models":["wan"]}]}`)); err != nil {
		t.Fatalf("SaveLocalModelConfig err = %v", err)
	}
	beforeTheme := finalSnap.Preferences.Theme
	badRec := env.call(t, http.MethodPatch, "/workspace/settings", `{"theme":"system","defaultModels":{"videoModel":"demo::does-not-exist"}}`)
	if badRec.Code != http.StatusBadRequest {
		t.Fatalf("invalid combined PATCH expected 400, got %d body=%s", badRec.Code, badRec.Body.String())
	}
	afterInvalid, err := host.GetWorkspaceSettings(context.Background())
	if err != nil {
		t.Fatalf("GetWorkspaceSettings after invalid combined err = %v", err)
	}
	if afterInvalid.Preferences.Theme != beforeTheme {
		t.Fatalf("preflight failed: theme mutated from %q to %q on invalid combined update", beforeTheme, afterInvalid.Preferences.Theme)
	}
	if !afterInvalid.DefaultModels.Available || afterInvalid.DefaultModels.VideoModel != "demo::wan" {
		t.Fatalf("expected defaultModels.available=true and videoModel=demo::wan, got %+v", afterInvalid.DefaultModels)
	}
}

func TestWorkspaceSettingsDefaultModelsWithVersionedBuiltinBeefTVChannel(t *testing.T) {
	env := newAssistantTestEnv(t, nil)
	env.router.Use(WorkspaceMiddleware(workspace.Context{ID: "local", DataDir: env.service.DataDir()}))
	providerStore, err := workspace.NewProviderConfig(env.service.DataDir())
	if err != nil {
		t.Fatalf("NewProviderConfig err = %v", err)
	}
	wsSvc := workspacesettings.NewService(env.service.DataDir())

	// Wire the real VersionedProviderConfig (*workspace.ProviderConfig) just like
	// production API bootstrap does, so LoadEffectiveModelConfig merges builtin
	// preset channels (such as "beeftv") alongside custom channels.
	host := RegisterWorkspaceSettingsRoutes(
		env.router.Group("/api"),
		env.service,
		providerStore,
		env.service.CanvasService(),
		wsSvc,
		nil,
		env.assistantHost,
		true,
	)

	reg := operations.NewRegistry(env.service, operations.NewStore(env.service.Database()))
	operations.RegisterDefaultOps(reg)
	reg.SetWorkspaceSettingsHost(host)

	owner, err := env.service.LocalWorkspaceOwner()
	if err != nil {
		t.Fatal(err)
	}
	extRW := operations.ExternalCaller(false)

	// 1. With both builtin "beeftv" and a custom channel enabled, default models on
	// "beeftv" must be accepted by both workspace.settings.update and PATCH /workspace/settings.
	bothChannels := []byte(`{
		"channels": [
			{"id":"beeftv","enabled":true,"models":["qwen3.8-omni-flash","wan3.0-video-prime"]},
			{"id":"custom","enabled":true,"baseUrl":"https://example.invalid/v1","models":["demo-text"]}
		]
	}`)
	if err := providerStore.SaveLocalModelConfig(bothChannels); err != nil {
		t.Fatalf("SaveLocalModelConfig(both) err = %v", err)
	}

	if _, err := reg.Execute(operations.Request{
		UserID: owner.ID,
		Op:     "workspace.settings.update",
		OpID:   "op-beeftv-default-1",
		Caller: extRW,
		Params: json.RawMessage(`{"defaultModels":{"mediaReviewModel":"beeftv::qwen3.8-omni-flash","videoModel":"beeftv::wan3.0-video-prime"}}`),
	}); err != nil {
		t.Fatalf("workspace.settings.update for builtin beeftv models err = %v", err)
	}
	snap, err := host.GetWorkspaceSettings(context.Background())
	if err != nil {
		t.Fatalf("GetWorkspaceSettings err = %v", err)
	}
	if snap.DefaultModels.MediaReviewModel != "beeftv::qwen3.8-omni-flash" || snap.DefaultModels.VideoModel != "beeftv::wan3.0-video-prime" {
		t.Fatalf("builtin beeftv defaults not persisted: %+v", snap.DefaultModels)
	}

	patchRec := env.call(t, http.MethodPatch, "/workspace/settings", `{"defaultModels":{"textModel":"custom::demo-text","mediaReviewModel":"beeftv::qwen3.8-omni-flash"}}`)
	if patchRec.Code != http.StatusOK {
		t.Fatalf("PATCH /workspace/settings with builtin beeftv model status=%d body=%s", patchRec.Code, patchRec.Body.String())
	}

	// 2. When ONLY builtin "beeftv" has models, unknown models must still be rejected
	// (not bypassed due to an empty availableModels set).
	onlyBeefTV := []byte(`{
		"channels": [
			{"id":"beeftv","enabled":true,"models":["qwen3.8-omni-flash"]}
		]
	}`)
	if err := providerStore.SaveLocalModelConfig(onlyBeefTV); err != nil {
		t.Fatalf("SaveLocalModelConfig(onlyBeefTV) err = %v", err)
	}
	badOnlyBeefTV := env.call(t, http.MethodPatch, "/workspace/settings", `{"defaultModels":{"mediaReviewModel":"beeftv::does-not-exist"}}`)
	if badOnlyBeefTV.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for unknown model when only beeftv is configured, got %d body=%s", badOnlyBeefTV.Code, badOnlyBeefTV.Body.String())
	}

	// 3. When builtin "beeftv" is disabled while another channel is enabled, selecting
	// a disabled "beeftv" model must be rejected.
	disabledBeefTV := []byte(`{
		"channels": [
			{"id":"beeftv","enabled":false,"models":["qwen3.8-omni-flash"]},
			{"id":"custom","enabled":true,"baseUrl":"https://example.invalid/v1","models":["demo-text"]}
		]
	}`)
	if err := providerStore.SaveLocalModelConfig(disabledBeefTV); err != nil {
		t.Fatalf("SaveLocalModelConfig(disabledBeefTV) err = %v", err)
	}
	badDisabled := env.call(t, http.MethodPatch, "/workspace/settings", `{"defaultModels":{"mediaReviewModel":"beeftv::qwen3.8-omni-flash"}}`)
	if badDisabled.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for disabled builtin beeftv channel model, got %d body=%s", badDisabled.Code, badDisabled.Body.String())
	}
}
