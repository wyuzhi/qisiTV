package handler

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"

	"infinite-canvas/backend/internal/agentops"
	"infinite-canvas/backend/internal/operations"
)

func TestOpsListingKeepsOwnerAndExternalCatalogFull(t *testing.T) {
	env := newAssistantTestEnv(t, nil)
	owner, err := agentops.EnsureOwnerToken(env.service.DataDir())
	if err != nil {
		t.Fatal(err)
	}

	ownerListing := getOps(t, env, map[string]string{"X-Beeftv-Owner": owner})
	registry := operations.NewRegistry(nil, nil)
	operations.RegisterDefaultOps(registry)
	want := make([]string, 0)
	for _, descriptor := range registry.List(operations.ManualCaller(false)) {
		want = append(want, descriptor.ID)
	}
	if !reflect.DeepEqual(ownerListing, want) {
		t.Fatalf("owner 能力发现应为 %v，得到 %v", want, ownerListing)
	}
	if !listingHas(ownerListing, "canvas.document.commit") {
		t.Fatalf("owner 应包含文档提交: %v", ownerListing)
	}
	if !listingHas(ownerListing, "asset.list") || !listingHas(ownerListing, "canvas.search") {
		t.Fatalf("owner 应包含工作区级操作: %v", ownerListing)
	}
	if !listingHas(ownerListing, "task.wait") {
		t.Fatalf("owner 应包含等待任务操作: %v", ownerListing)
	}
	if !listingHas(ownerListing, "workspace.settings.get") || !listingHas(ownerListing, "workspace.settings.update") {
		t.Fatalf("owner 应包含本地工作区设置操作: %v", ownerListing)
	}

	reg, token, err := env.clients.RegisterKind("codex", "cli", agentops.ClientReadWrite)
	if err != nil {
		t.Fatal(err)
	}
	externalListing := getOps(t, env, map[string]string{"X-Beeftv-Client": reg.ID, "Authorization": "Bearer " + token})
	wantExternal := make([]string, 0)
	for _, descriptor := range registry.List(operations.ExternalCaller(false)) {
		wantExternal = append(wantExternal, descriptor.ID)
	}
	if !reflect.DeepEqual(externalListing, wantExternal) {
		t.Fatalf("外部客户端能力发现应为 %v，得到 %v", wantExternal, externalListing)
	}
	if !listingHas(externalListing, "task.wait") {
		t.Fatalf("外部客户端应能看到等待任务操作: %v", externalListing)
	}
	if !listingHas(externalListing, "workspace.settings.get") || !listingHas(externalListing, "workspace.settings.update") {
		t.Fatalf("外部读写客户端应能发现 workspace.settings.get 与 workspace.settings.update: %v", externalListing)
	}

	hostListing := getOps(t, env, map[string]string{"X-Beeftv-Agent-Token": assistantTestHostToken})
	wantHost := make([]string, 0)
	for _, descriptor := range registry.List(operations.AssistantCaller(&agentops.AssistantScope{PermissionMode: "full-access"}, false)) {
		wantHost = append(wantHost, descriptor.ID)
	}
	if !reflect.DeepEqual(hostListing, wantHost) {
		t.Fatalf("宿主回合外能力发现应为 %v，得到 %v", wantHost, hostListing)
	}
	if !listingHas(hostListing, "asset.list") || !listingHas(hostListing, "canvas.search") || !listingHas(hostListing, "canvas.document.commit") || !listingHas(hostListing, "business.list") || !listingHas(hostListing, "business.call") || !listingHas(hostListing, "workspace.settings.get") || !listingHas(hostListing, "workspace.settings.update") {
		t.Fatalf("宿主应能装载完整助手能力，回合内再按Go权限选择: %v", hostListing)
	}
	if listingHas(externalListing, "business.list") || listingHas(externalListing, "business.call") {
		t.Fatalf("外部客户端不应看到内置助手专属的 business 网关操作: %v", externalListing)
	}
}

func getOps(t *testing.T, env *assistantTestEnv, headers map[string]string) []string {
	t.Helper()
	request := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:18090/api/ops", nil)
	request.Host = "127.0.0.1:18090"
	request.RemoteAddr = "127.0.0.1:12345"
	for key, value := range headers {
		request.Header.Set(key, value)
	}
	recorder := httptest.NewRecorder()
	env.router.ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("GET /ops = %d %s", recorder.Code, recorder.Body.String())
	}
	var envelope struct {
		Data struct {
			Ops []struct {
				ID string `json:"id"`
			} `json:"ops"`
		} `json:"data"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &envelope); err != nil {
		t.Fatal(err)
	}
	ids := make([]string, 0, len(envelope.Data.Ops))
	for _, op := range envelope.Data.Ops {
		ids = append(ids, op.ID)
	}
	return ids
}

func listingHas(ids []string, want string) bool {
	for _, id := range ids {
		if id == want {
			return true
		}
	}
	return false
}

func TestExternalWritesListAndUndoRoutes(t *testing.T) {
	env := newAssistantTestEnv(t, nil)
	owner, err := env.service.LocalWorkspaceOwner()
	if err != nil {
		t.Fatal(err)
	}
	canvasID := env.canvasID
	storedRaw, err := env.service.UserCanvasProject(owner.ID, canvasID)
	if err != nil {
		t.Fatal(err)
	}
	var storedDoc map[string]any
	if err := json.Unmarshal(storedRaw, &storedDoc); err != nil {
		t.Fatal(err)
	}
	rev0 := int64(storedDoc["revision"].(float64))

	reg, token, err := env.clients.RegisterKind("cli", "codex-test", agentops.ClientReadWrite)
	if err != nil {
		t.Fatal(err)
	}
	extHeaders := map[string]string{
		"X-Beeftv-Client": reg.ID,
		"Authorization":   "Bearer " + token,
		"Content-Type":    "application/json",
	}

	updateBody, _ := json.Marshal(map[string]any{
		"opId": "ext-http-op-1",
		"params": map[string]any{
			"canvasId":         canvasID,
			"nodeId":           "n1",
			"expectedRevision": rev0,
			"patch":            map[string]any{"title": "Codex 改过的镜头"},
		},
	})
	req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:18090/api/ops/canvas.node.update", bytes.NewReader(updateBody))
	req.Host = "127.0.0.1:18090"
	req.RemoteAddr = "127.0.0.1:12345"
	for k, v := range extHeaders {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	env.router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /api/ops/canvas.node.update = %d %s", rec.Code, rec.Body.String())
	}

	listReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:18090/api/ops/external-writes?canvasId="+canvasID, nil)
	listReq.Host = "127.0.0.1:18090"
	listReq.RemoteAddr = "127.0.0.1:12345"
	for k, v := range extHeaders {
		listReq.Header.Set(k, v)
	}
	listRec := httptest.NewRecorder()
	env.router.ServeHTTP(listRec, listReq)
	if listRec.Code != http.StatusOK {
		t.Fatalf("GET /api/ops/external-writes = %d %s", listRec.Code, listRec.Body.String())
	}
	var listEnv struct {
		Data struct {
			Writes []agentops.ExternalCanvasWrite `json:"writes"`
		} `json:"data"`
	}
	if err := json.Unmarshal(listRec.Body.Bytes(), &listEnv); err != nil {
		t.Fatal(err)
	}
	if len(listEnv.Data.Writes) != 1 || listEnv.Data.Writes[0].OpID != "ext-http-op-1" || listEnv.Data.Writes[0].ClientLabel != "codex-test" {
		t.Fatalf("unexpected external writes response: %+v", listEnv.Data.Writes)
	}

	undoBody, _ := json.Marshal(map[string]any{"canvasId": canvasID})
	undoReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:18090/api/ops/external-writes/ext-http-op-1/undo", bytes.NewReader(undoBody))
	undoReq.Host = "127.0.0.1:18090"
	undoReq.RemoteAddr = "127.0.0.1:12345"
	for k, v := range extHeaders {
		undoReq.Header.Set(k, v)
	}
	undoRec := httptest.NewRecorder()
	env.router.ServeHTTP(undoRec, undoReq)
	if undoRec.Code != http.StatusOK {
		t.Fatalf("POST /api/ops/external-writes/:opId/undo = %d %s", undoRec.Code, undoRec.Body.String())
	}
	var undoEnv struct {
		Data agentops.ExternalCanvasWriteUndoResult `json:"data"`
	}
	if err := json.Unmarshal(undoRec.Body.Bytes(), &undoEnv); err != nil {
		t.Fatal(err)
	}
	if !undoEnv.Data.Undone || undoEnv.Data.OpID != "ext-http-op-1" {
		t.Fatalf("unexpected undo response: %+v", undoEnv.Data)
	}
}

func TestTaskWaitHTTPRejectsMissingTasks(t *testing.T) {
	env := newAssistantTestEnv(t, nil)
	owner, err := agentops.EnsureOwnerToken(env.service.DataDir())
	if err != nil {
		t.Fatal(err)
	}
	response := env.callWithHeaders(t, http.MethodPost, "/ops/task.wait",
		`{"params":{"taskIds":["missing-task"],"timeoutMs":0}}`,
		map[string]string{"X-Beeftv-Owner": owner})
	if response.Code != http.StatusNotFound {
		t.Fatalf("task.wait = %d %s", response.Code, response.Body.String())
	}
	var payload struct {
		Code    int            `json:"code"`
		Reason  string         `json:"reason"`
		Details map[string]any `json:"details"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if payload.Code != http.StatusNotFound || payload.Reason != "task_not_found" {
		t.Fatalf("task.wait 错误 = %+v: %s", payload, response.Body.String())
	}
	missing, _ := payload.Details["taskIds"].([]any)
	if len(missing) != 1 || missing[0] != "missing-task" {
		t.Fatalf("details.taskIds = %v", payload.Details["taskIds"])
	}
}
