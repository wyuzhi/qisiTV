package handler

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"infinite-canvas/backend/internal/app"
	"infinite-canvas/backend/internal/beeftv"

	"github.com/gin-gonic/gin"
)

func TestCustomRelayForwardsOpenAIRequestWithoutBrowserHeaders(t *testing.T) {
	gin.SetMode(gin.TestMode)
	const apiKey = "relay-secret-key"
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+apiKey {
			t.Errorf("Authorization = %q", r.Header.Get("Authorization"))
		}
		if r.Header.Get("User-Agent") != "Custom Relay Agent" {
			t.Errorf("User-Agent = %q", r.Header.Get("User-Agent"))
		}
		if r.Header.Get("X-Gateway-Tenant") != "tenant-a" {
			t.Errorf("X-Gateway-Tenant = %q", r.Header.Get("X-Gateway-Tenant"))
		}
		for _, name := range []string{"Cookie", "Origin", "Referer", "X-Canvas-Upstream-URL", "X-Forwarded-For"} {
			if value := r.Header.Get(name); value != "" {
				t.Errorf("upstream received %s = %q", name, value)
			}
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Set-Cookie", "upstream=unsafe")
		_, _ = io.WriteString(w, `{"data":[]}`)
	}))
	defer upstream.Close()
	useCustomRelayTestClient(t, upstream.Client())
	t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "true")
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")

	request := httptest.NewRequest(http.MethodGet, "/api/ai/custom", nil)
	request.Header.Set("Authorization", "Bearer "+apiKey)
	request.Header.Set("X-Canvas-Upstream-URL", upstream.URL+"/v1/models")
	request.Header.Set("X-Canvas-Upstream-Format", "openai")
	prepareRelayTestRequest(t, request)
	request.Header.Set(app.CustomRelayHeadersHeader, base64.StdEncoding.EncodeToString([]byte(`[{"name":"User-Agent","value":"Custom Relay Agent"},{"name":"X-Gateway-Tenant","value":"tenant-a"}]`)))
	request.Header.Set("Cookie", "browser=session")
	request.Header.Set("Origin", "https://canvas.example.com")
	response := httptest.NewRecorder()
	context, _ := gin.CreateTestContext(response)
	context.Request = request

	proxyCustomRelayRequest(context, defaultCustomRelayTestPolicy())
	if response.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", response.Code, response.Body.String())
	}
	if response.Header().Get("Set-Cookie") != "" {
		t.Fatal("upstream Set-Cookie should not be forwarded")
	}
	if strings.Contains(response.Body.String(), apiKey) {
		t.Fatal("response leaked API key")
	}
}

func TestCustomRelayReturnsVideoContent(t *testing.T) {
	gin.SetMode(gin.TestMode)
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write([]byte("video-content"))
	}))
	defer upstream.Close()
	useCustomRelayTestClient(t, upstream.Client())
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")

	request := httptest.NewRequest(http.MethodGet, "/api/ai/custom", nil)
	request.Header.Set("Authorization", "Bearer test-key")
	request.Header.Set("X-Canvas-Upstream-URL", upstream.URL+"/v1/videos/task-1/content")
	request.Header.Set("X-Canvas-Upstream-Format", "openai")
	prepareRelayTestRequest(t, request)
	response := httptest.NewRecorder()
	context, _ := gin.CreateTestContext(response)
	context.Request = request

	proxyCustomRelayRequest(context, defaultCustomRelayTestPolicy())
	if response.Code != http.StatusOK || response.Header().Get("Content-Type") != "video/mp4" || response.Body.String() != "video-content" {
		t.Fatalf("status = %d, content-type = %q, body = %q", response.Code, response.Header().Get("Content-Type"), response.Body.String())
	}
}

func TestCustomRelayConvertsGeminiAuthentication(t *testing.T) {
	gin.SetMode(gin.TestMode)
	const apiKey = "gemini-secret-key"
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("x-goog-api-key") != apiKey {
			t.Errorf("x-goog-api-key = %q", r.Header.Get("x-goog-api-key"))
		}
		if r.Header.Get("Authorization") != "" {
			t.Errorf("Authorization should not be forwarded, got %q", r.Header.Get("Authorization"))
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"candidates":[]}`)
	}))
	defer upstream.Close()
	useCustomRelayTestClient(t, upstream.Client())
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")

	request := httptest.NewRequest(http.MethodPost, "/api/ai/custom", strings.NewReader(`{"contents":[]}`))
	request.Header.Set("Authorization", "Bearer "+apiKey)
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("X-Canvas-Upstream-URL", upstream.URL+"/v1beta/models/gemini-test:generateContent")
	request.Header.Set("X-Canvas-Upstream-Format", "gemini")
	prepareRelayTestRequest(t, request)
	response := httptest.NewRecorder()
	context, _ := gin.CreateTestContext(response)
	context.Request = request

	proxyCustomRelayRequest(context, defaultCustomRelayTestPolicy())
	if response.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", response.Code, response.Body.String())
	}
}

func TestCustomRelayConvertsClaudeAuthentication(t *testing.T) {
	gin.SetMode(gin.TestMode)
	const apiKey = "claude-secret-key"
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/messages" {
			t.Errorf("path = %q", r.URL.Path)
		}
		if r.Header.Get("x-api-key") != apiKey {
			t.Errorf("x-api-key = %q", r.Header.Get("x-api-key"))
		}
		if r.Header.Get("Authorization") != "" {
			t.Errorf("Authorization should not be forwarded, got %q", r.Header.Get("Authorization"))
		}
		if r.Header.Get("anthropic-version") != "2023-06-01" {
			t.Errorf("anthropic-version = %q", r.Header.Get("anthropic-version"))
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"content":[{"type":"text","text":"claude relay works"}]}`)
	}))
	defer upstream.Close()
	useCustomRelayTestClient(t, upstream.Client())
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")

	request := httptest.NewRequest(http.MethodPost, "/api/ai/custom", strings.NewReader(`{"model":"claude-test","messages":[]}`))
	request.Header.Set("Authorization", "Bearer "+apiKey)
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("X-Canvas-Upstream-URL", upstream.URL+"/v1/messages")
	request.Header.Set("X-Canvas-Upstream-Format", "claude")
	prepareRelayTestRequest(t, request)
	response := httptest.NewRecorder()
	context, _ := gin.CreateTestContext(response)
	context.Request = request

	proxyCustomRelayRequest(context, defaultCustomRelayTestPolicy())
	if response.Code != http.StatusOK || !strings.Contains(response.Body.String(), "claude relay works") {
		t.Fatalf("status = %d, body = %s", response.Code, response.Body.String())
	}
}

func TestCustomRelayStreamsBeforeUpstreamCompletes(t *testing.T) {
	gin.SetMode(gin.TestMode)
	const apiKey = "stream-secret"
	release := make(chan struct{})
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, "data: first\n\n")
		w.(http.Flusher).Flush()
		<-release
		_, _ = io.WriteString(w, "data: second\n\n")
	}))
	defer upstream.Close()
	useCustomRelayTestClient(t, upstream.Client())
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")

	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		context, _ := gin.CreateTestContext(w)
		context.Request = r
		proxyCustomRelayRequest(context, defaultCustomRelayTestPolicy())
	}))
	defer proxy.Close()
	request, _ := http.NewRequest(http.MethodPost, proxy.URL, strings.NewReader(`{"model":"test"}`))
	request.Header.Set("Authorization", "Bearer "+apiKey)
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Accept", "text/event-stream")
	request.Header.Set("X-Canvas-Upstream-URL", upstream.URL+"/v1/responses")
	request.Header.Set("X-Canvas-Upstream-Format", "openai")
	prepareRelayTestRequest(t, request)
	client := &http.Client{Timeout: 3 * time.Second}
	response, err := client.Do(request)
	if err != nil {
		close(release)
		t.Fatal(err)
	}
	reader := bufio.NewReader(response.Body)
	line, err := reader.ReadString('\n')
	if err != nil {
		close(release)
		_ = response.Body.Close()
		t.Fatal(err)
	}
	if line != "data: first\n" {
		close(release)
		_ = response.Body.Close()
		t.Fatalf("first streamed line = %q", line)
	}
	close(release)
	_ = response.Body.Close()
}

func TestRelayStreamRedactorHandlesSplitSecret(t *testing.T) {
	redactor := newRelayStreamRedactor("split-secret")
	output := append(redactor.Push([]byte("before split-"), false), redactor.Push([]byte("secret after"), true)...)
	if bytes.Contains(output, []byte("split-secret")) || !bytes.Contains(output, []byte("[REDACTED]")) {
		t.Fatalf("redacted output = %q", output)
	}
}

func TestCustomRelayRejectsOversizedDeclaredBodyBeforeConnecting(t *testing.T) {
	gin.SetMode(gin.TestMode)
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	connected := false
	previous := customRelayClient
	customRelayClient = func(time.Duration) *http.Client {
		connected = true
		return http.DefaultClient
	}
	t.Cleanup(func() { customRelayClient = previous })

	request := httptest.NewRequest(http.MethodPost, "/api/ai/custom", strings.NewReader(`{"model":"test"}`))
	request.ContentLength = (defaultCustomRelayTestPolicy().CustomRelayRequestMB << 20) + 1
	request.Header.Set("Authorization", "Bearer test-key")
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("X-Canvas-Upstream-URL", "https://127.0.0.1/v1/responses")
	request.Header.Set("X-Canvas-Upstream-Format", "openai")
	prepareRelayTestRequest(t, request)
	response := httptest.NewRecorder()
	context, _ := gin.CreateTestContext(response)
	context.Request = request

	proxyCustomRelayRequest(context, defaultCustomRelayTestPolicy())
	if response.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("status = %d, body = %s", response.Code, response.Body.String())
	}
	if connected {
		t.Fatal("oversized request should not create an upstream client")
	}
}

func TestCustomRelayReportsProviderFailureCategory(t *testing.T) {
	gin.SetMode(gin.TestMode)
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = io.WriteString(w, `{"error":{"code":"billing_hard_limit_reached","message":"billing hard limit reached"}}`)
	}))
	defer upstream.Close()
	useCustomRelayTestClient(t, upstream.Client())
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")

	request := httptest.NewRequest(http.MethodPost, "/api/ai/custom", strings.NewReader(`{"model":"test"}`))
	request.Header.Set("Authorization", "Bearer test-key")
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("X-Canvas-Upstream-URL", upstream.URL+"/v1/responses")
	request.Header.Set("X-Canvas-Upstream-Format", "openai")
	prepareRelayTestRequest(t, request)
	response := httptest.NewRecorder()
	context, _ := gin.CreateTestContext(response)
	context.Request = request

	proxyCustomRelayRequestWithService(context, defaultCustomRelayTestPolicy(), relayCategoryStub{})
	if response.Code != http.StatusTooManyRequests {
		t.Fatalf("status = %d, body = %s", response.Code, response.Body.String())
	}
	if category := response.Header().Get("X-Canvas-Failure-Category"); category != "quota_upstream" {
		t.Fatalf("X-Canvas-Failure-Category = %q, body = %s", category, response.Body.String())
	}
	if !strings.Contains(response.Body.String(), "billing_hard_limit_reached") {
		t.Fatalf("upstream body should be forwarded, got %s", response.Body.String())
	}
}

func TestCustomRelayActiveTeamHeaderRoutingAndBYOKStripping(t *testing.T) {
	gin.SetMode(gin.TestMode)
	var lastMethod, lastPath, lastAuth, lastTeamHeader string
	var srvURL string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/oauth/device/code":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"device_code": "dev-relay-1", "user_code": "RLY-1234",
				"verification_uri": srvURL + "/desktop-auth", "expires_in": 600, "interval": 1,
			})
		case "/api/oauth/device/token":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"api_key": "sk-managed-relay-key", "base_url": srvURL + "/v1",
				"market": "enterprise", "group": "enterprise", "key_name": "BeefTV - Test",
				"token_id": 11, "quota_per_unit": 500000, "balance_cny": "50.00",
				"account": map[string]any{"id": 7, "username": "sunny", "email": "r@beeftv.cn"},
				"teams": []map[string]any{{
					"team":      map[string]any{"id": "team_relay_77", "name": "中转团队", "status": "active", "pool_has_balance": true, "balance_cny": "300.00"},
					"my_role":   "owner",
					"my_member": map[string]any{"role": "owner", "status": "active", "limit_mode": "unlimited"},
				}},
			})
		case "/api/oauth/device/complete":
			_ = json.NewEncoder(w).Encode(map[string]any{"success": true})
		case "/v1/beeftv/connection":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"connected": true, "token_id": 11, "quota_per_unit": 500000, "balance_cny": "50.00",
				"account": map[string]any{"id": 7, "username": "sunny", "email": "r@beeftv.cn"},
				"teams": []map[string]any{{
					"team":      map[string]any{"id": "team_relay_77", "name": "中转团队", "status": "active", "pool_has_balance": true, "balance_cny": "300.00"},
					"my_role":   "owner",
					"my_member": map[string]any{"role": "owner", "status": "active", "limit_mode": "unlimited"},
				}},
			})
		default:
			lastMethod, lastPath = r.Method, r.URL.Path
			lastAuth = r.Header.Get("Authorization")
			lastTeamHeader = r.Header.Get(beeftv.TeamIDHeader)
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"ok":true}`)
		}
	}))
	defer upstream.Close()
	srvURL = upstream.URL
	useCustomRelayTestClient(t, upstream.Client())
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")

	svc := app.NewLocal(nil, t.TempDir())
	beef, err := beeftv.New(beeftv.Options{
		DataDir:    svc.DataDir(),
		Origin:     srvURL,
		HTTPClient: upstream.Client(),
		OpenURL:    func(string) error { return nil },
		Sleep:      func(time.Duration) {},
		FetchCatalog: func(string, string) ([]beeftv.CatalogModel, error) {
			return []beeftv.CatalogModel{{ID: "gpt-4o", ModelType: "text", SupportedEndpointTypes: []string{"openai"}}}, nil
		},
	})
	if err != nil {
		t.Fatalf("beeftv.New: %v", err)
	}
	defer beef.Close()
	svc.SetBeefTV(beef)
	if _, err := beef.Start(context.Background()); err != nil {
		t.Fatalf("beef.Start: %v", err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for beef.Status().State != beeftv.StateConnected {
		if time.Now().After(deadline) {
			t.Fatalf("did not connect: %+v", beef.Status())
		}
		time.Sleep(15 * time.Millisecond)
	}
	if _, err := beef.SetActiveSpace(context.Background(), "team_relay_77"); err != nil {
		t.Fatalf("SetActiveSpace: %v", err)
	}

	callRelay := func(method, path, authHeader, customHeadersB64 string) *httptest.ResponseRecorder {
		lastMethod, lastPath, lastAuth, lastTeamHeader = "", "", "", ""
		var body io.Reader
		if method == http.MethodPost {
			body = strings.NewReader(`{"model":"gpt-4o","messages":[]}`)
		}
		req := httptest.NewRequest(method, "/api/ai/custom", body)
		if authHeader != "" {
			req.Header.Set("Authorization", authHeader)
		}
		if method == http.MethodPost {
			req.Header.Set("Content-Type", "application/json")
		}
		req.Header.Set("X-Canvas-Upstream-URL", srvURL+path)
		req.Header.Set("X-Canvas-Upstream-Format", "openai")
		if customHeadersB64 != "" {
			req.Header.Set(app.CustomRelayHeadersHeader, customHeadersB64)
		}
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = req
		proxyCustomRelayRequestWithService(c, defaultCustomRelayTestPolicy(), svc)
		return rec
	}

	// 1. Managed POST with empty Authorization -> injects managed key + X-BeefTV-Team-ID
	rec := callRelay(http.MethodPost, "/v1/chat/completions", "", "")
	if rec.Code != http.StatusOK || lastAuth != "Bearer sk-managed-relay-key" || lastTeamHeader != "team_relay_77" {
		t.Fatalf("managed POST failed: code=%d auth=%q team=%q body=%s", rec.Code, lastAuth, lastTeamHeader, rec.Body.String())
	}

	// 2. Managed GET /v1/models -> omits X-BeefTV-Team-ID
	rec = callRelay(http.MethodGet, "/v1/models", "", "")
	if rec.Code != http.StatusOK || lastMethod != http.MethodGet || lastPath != "/v1/models" || lastTeamHeader != "" {
		t.Fatalf("managed GET /models must omit team header: code=%d team=%q", rec.Code, lastTeamHeader)
	}

	// 3. Manual BYOK key with client-forged X-BeefTV-Team-ID -> MUST strip X-BeefTV-Team-ID!
	forgedHeaders := base64.StdEncoding.EncodeToString([]byte(`[{"name":"X-BeefTV-Team-ID","value":"team_forged"}]`))
	rec = callRelay(http.MethodPost, "/v1/chat/completions", "Bearer sk-user-byok-key", forgedHeaders)
	if rec.Code != http.StatusOK || lastAuth != "Bearer sk-user-byok-key" || lastTeamHeader != "" {
		t.Fatalf("BYOK POST leaked team header: code=%d auth=%q team=%q", rec.Code, lastAuth, lastTeamHeader)
	}

	// 4. Managed Personal Space with client-forged X-BeefTV-Team-ID -> MUST strip!
	if _, err := beef.SetActiveSpace(context.Background(), ""); err != nil {
		t.Fatalf("SetActiveSpace(personal): %v", err)
	}
	rec = callRelay(http.MethodPost, "/v1/chat/completions", "", forgedHeaders)
	if rec.Code != http.StatusOK || lastAuth != "Bearer sk-managed-relay-key" || lastTeamHeader != "" {
		t.Fatalf("Personal Space POST leaked forged team header: code=%d auth=%q team=%q", rec.Code, lastAuth, lastTeamHeader)
	}
}

// relayCategoryStub supplies only the relay methods used by the proxy error path
// and delegates classification to the real Service implementation.
type relayCategoryStub struct {
	customRelays
}

func (relayCategoryStub) ResolveCustomRelayAPIKey(_ string, incoming string) (string, error) {
	return incoming, nil
}

func useCustomRelayTestClient(t *testing.T, client *http.Client) {
	t.Helper()
	previous := customRelayClient
	customRelayClient = func(time.Duration) *http.Client { return client }
	t.Cleanup(func() { customRelayClient = previous })
}

func prepareRelayTestRequest(t *testing.T, request *http.Request) {
	t.Helper()
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")
	_ = request
}

func defaultCustomRelayTestPolicy() app.RuntimeRequestPolicy {
	return app.RuntimeRequestPolicy{
		CustomRelayRequestMB: 32, CustomRelayResponseMB: 32, CustomRelayTimeoutMinutes: 10,
	}
}
