package handler

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"qisitv/backend/internal/agentops"
	"qisitv/backend/internal/assistantruntime"
)

func TestAssistantMCPManagementRequiresInteractiveUI(t *testing.T) {
	env := newAssistantTestEnv(t, nil)
	registration, token, err := env.clients.Register("ui-session", agentops.ClientReadWrite)
	if err != nil {
		t.Fatal(err)
	}
	headers := map[string]string{"X-Beeftv-Client": registration.ID, "Authorization": "Bearer " + token}
	for _, req := range []struct{ method, path string }{
		{http.MethodGet, "/assistant/mcp-servers"},
		{http.MethodPut, "/assistant/mcp-servers/demo"},
		{http.MethodPost, "/assistant/mcp-servers/demo/test"},
		{http.MethodPost, "/assistant/mcp-servers/reload"},
		{http.MethodDelete, "/assistant/mcp-servers/demo"},
	} {
		res := env.callWithHeaders(t, req.method, req.path, "{}", headers)
		if res.Code != http.StatusForbidden || !strings.Contains(res.Body.String(), "ui_session_required") {
			t.Errorf("%s %s = %d: %s", req.method, req.path, res.Code, res.Body.String())
		}
	}
}

func TestAssistantMCPRoutesAuthAndRedaction(t *testing.T) {
	env := newAssistantTestEnv(t, nil)

	// Unauthenticated UI read must be rejected.
	res := env.callWithHeaders(t, http.MethodGet, "/assistant/mcp-servers", "", map[string]string{})
	if res.Code != http.StatusForbidden {
		t.Fatalf("expected 403 without UI session, got %d: %s", res.Code, res.Body.String())
	}

	// Runtime endpoint must reject UI sessions without host token.
	res = env.call(t, http.MethodGet, "/assistant/runtime/mcp-servers", "")
	if res.Code != http.StatusForbidden {
		t.Fatalf("expected 403 on runtime endpoint for UI session, got %d: %s", res.Code, res.Body.String())
	}

	// Invalid approvalPolicy must be rejected.
	res = env.call(t, http.MethodPut, "/assistant/mcp-servers/exa", `{"name":"exa","transport":"http","url":"https://mcp.exa.ai/mcp","approvalPolicy":"unsafe"}`)
	if res.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid approvalPolicy, got %d: %s", res.Code, res.Body.String())
	}

	// Save an HTTP MCP server via UI session with description, approvalPolicy, and readOnlyTools.
	saveBody := `{"name":"exa","description":"外部联网搜索","approvalPolicy":"ask_writes","readOnlyTools":["web_search","fetch_doc","web_search"],"transport":"http","url":"https://mcp.exa.ai/mcp","headers":{"Authorization":"Bearer top-secret-key"}}`
	res = env.call(t, http.MethodPut, "/assistant/mcp-servers/exa", saveBody)
	if res.Code != http.StatusOK {
		t.Fatalf("expected 200 saving MCP server, got %d: %s", res.Code, res.Body.String())
	}
	if strings.Contains(res.Body.String(), "top-secret-key") {
		t.Fatalf("save response leaked secret header: %s", res.Body.String())
	}

	// List via UI session must redact secret values and expose description + approvalPolicy + readOnlyTools.
	res = env.call(t, http.MethodGet, "/assistant/mcp-servers", "")
	if res.Code != http.StatusOK {
		t.Fatalf("expected 200 listing MCP servers, got %d: %s", res.Code, res.Body.String())
	}
	if strings.Contains(res.Body.String(), "top-secret-key") {
		t.Fatalf("list response leaked secret header: %s", res.Body.String())
	}
	var listEnv struct {
		Data struct {
			Servers []struct {
				Name           string   `json:"name"`
				Description    string   `json:"description"`
				ApprovalPolicy string   `json:"approvalPolicy"`
				ReadOnlyTools  []string `json:"readOnlyTools"`
			} `json:"servers"`
		} `json:"data"`
	}
	if err := json.Unmarshal(res.Body.Bytes(), &listEnv); err != nil {
		t.Fatalf("unmarshal list response failed: %v", err)
	}
	if len(listEnv.Data.Servers) != 1 || listEnv.Data.Servers[0].Description != "外部联网搜索" || listEnv.Data.Servers[0].ApprovalPolicy != "ask_writes" || len(listEnv.Data.Servers[0].ReadOnlyTools) != 2 || listEnv.Data.Servers[0].ReadOnlyTools[0] != "fetch_doc" {
		t.Fatalf("unexpected list view: %+v", listEnv.Data.Servers)
	}

	// Host token can read decrypted config via /assistant/runtime/mcp-servers.
	res = env.callWithHeaders(t, http.MethodGet, "/assistant/runtime/mcp-servers", "", map[string]string{
		"X-Beeftv-Agent-Token": assistantTestHostToken,
	})
	if res.Code != http.StatusOK {
		t.Fatalf("expected 200 for host runtime read, got %d: %s", res.Code, res.Body.String())
	}
	var rtEnv struct {
		Data struct {
			Fingerprint string `json:"fingerprint"`
			Servers     []struct {
				Name           string            `json:"name"`
				Description    string            `json:"description"`
				ApprovalPolicy string            `json:"approvalPolicy"`
				ReadOnlyTools  []string          `json:"readOnlyTools"`
				Headers        map[string]string `json:"headers"`
			} `json:"servers"`
		} `json:"data"`
	}
	if err := json.Unmarshal(res.Body.Bytes(), &rtEnv); err != nil {
		t.Fatalf("unmarshal runtime response failed: %v", err)
	}
	if len(rtEnv.Data.Servers) != 1 || rtEnv.Data.Servers[0].Headers["Authorization"] != "Bearer top-secret-key" || rtEnv.Data.Servers[0].Description != "外部联网搜索" || rtEnv.Data.Servers[0].ApprovalPolicy != "ask_writes" || len(rtEnv.Data.Servers[0].ReadOnlyTools) != 2 {
		t.Fatalf("expected decrypted header, description, approvalPolicy and readOnlyTools in host runtime response, got %+v", rtEnv.Data)
	}

	// Delete removes the server.
	res = env.call(t, http.MethodDelete, "/assistant/mcp-servers/exa", "")
	if res.Code != http.StatusOK {
		t.Fatalf("expected 200 deleting MCP server, got %d: %s", res.Code, res.Body.String())
	}
}

func TestAssistantMCPTestAutoStartsHostWhenIdle(t *testing.T) {
	env := newAssistantTestEnv(t, nil)
	useLifecycleProvider(t)

	// Tiny fake agent-host that passes /health instance proof and handles /mcp-servers/:name/test.
	scriptPath := filepath.Join(t.TempDir(), "fake-mcp-host.mjs")
	script := `
import http from 'node:http';
import crypto from 'node:crypto';
const listenFd = Number(process.env.BEEFTV_AGENT_LISTEN_FD || 0);
const pipePath = String(process.env.BEEFTV_AGENT_PIPE || '').trim();
const port = Number(process.env.BEEFTV_AGENT_PORT || 0);
const nonce = process.env.BEEFTV_AGENT_INSTANCE_NONCE || '';
const proof = nonce ? crypto.createHash('sha256').update(nonce).digest('hex').slice(0, 16) : '';
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, instance: proof, model: 'm' }));
      return;
    }
    if (req.method === 'POST' && req.url && req.url.endsWith('/test')) {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        name: body?.server?.name || '',
        state: 'connected',
        toolCount: 2,
        tools: [{ name: 'list_comments', toolName: 'mcp__feishu__list_comments' }],
      }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, servers: [] }));
  });
});
if (listenFd > 0) server.listen({ fd: listenFd });
else if (pipePath) server.listen(pipePath);
else server.listen(port, '127.0.0.1');
process.once('SIGTERM', () => server.close(() => process.exit(0)));
`
	if err := os.WriteFile(scriptPath, []byte(script), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := env.assistantHost.WriteConfig(assistantruntime.HostConfig{
		HostCommand: ownedListenerNode(t),
		HostArgs:    []string{scriptPath},
	}); err != nil {
		t.Fatal(err)
	}

	// Save server while host has not been started yet (simulates user visiting /agents directly).
	saveRec := env.call(t, http.MethodPut, "/assistant/mcp-servers/feishu", `{"name":"feishu","transport":"stdio","command":"npx","args":["-y","@larksuiteoapi/lark-mcp","mcp"],"approvalPolicy":"ask_writes"}`)
	if saveRec.Code != http.StatusOK {
		t.Fatalf("save status = %d body=%s", saveRec.Code, saveRec.Body.String())
	}
	if env.assistantHost.Running() {
		t.Fatal("host should not be running before testing connection")
	}

	// Testing connection must lazily start host and return test result without opening Canvas first.
	testRec := env.call(t, http.MethodPost, "/assistant/mcp-servers/feishu/test", `{}`)
	if testRec.Code != http.StatusOK {
		t.Fatalf("expected 200 auto-starting host for MCP test, got %d: %s", testRec.Code, testRec.Body.String())
	}
	if !env.assistantHost.Running() {
		t.Fatal("expected host to be running after MCP test")
	}
	if !strings.Contains(testRec.Body.String(), `"toolCount":2`) || !strings.Contains(testRec.Body.String(), `"connected"`) {
		t.Fatalf("unexpected test response: %s", testRec.Body.String())
	}
}
