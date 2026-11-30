package handler

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"

	"qisitv/backend/internal/beeftv"
	"qisitv/backend/internal/websearch"
)

type stubWebSearchRouteService struct {
	dataDir string
	local   bool
}

func (s stubWebSearchRouteService) IsLocalMode() bool       { return s.local }
func (s stubWebSearchRouteService) BeefTV() *beeftv.Service { return nil }
func (s stubWebSearchRouteService) DataDir() string         { return s.dataDir }

func TestWebSearchConfigRoutesLifecycleAndGuards(t *testing.T) {
	gin.SetMode(gin.TestMode)
	dataDir := t.TempDir()
	ws := websearch.NewService(dataDir, nil)

	router := gin.New()
	RegisterWebSearchRoutes(router.Group("/api"), stubWebSearchRouteService{dataDir: dataDir, local: true}, ws)

	newLoopbackReq := func(method, target string, body *bytes.Reader) *http.Request {
		var r *http.Request
		if body != nil {
			r = httptest.NewRequest(method, target, body)
		} else {
			r = httptest.NewRequest(method, target, nil)
		}
		r.Host = "127.0.0.1:8080"
		r.RemoteAddr = "127.0.0.1:43210"
		return r
	}

	// 1. Default GET returns public status without raw secrets.
	req := newLoopbackReq(http.MethodGet, "/api/workspace/web-search-config", nil)
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET status = %d, body = %s", rec.Code, rec.Body.String())
	}
	if rec.Header().Get("Cache-Control") != "private, no-store" {
		t.Fatalf("Cache-Control = %q, want private, no-store", rec.Header().Get("Cache-Control"))
	}
	var env struct {
		Data websearch.PublicConfig `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil {
		t.Fatalf("decode GET response: %v", err)
	}
	if env.Data.Mode != websearch.ModeAuto || env.Data.HasAPIKey {
		t.Fatalf("unexpected default config: %+v", env.Data)
	}

	// 2. PUT saves key encrypted on disk and never echoes raw key.
	const testKey = "sk-handler-secret-987654"
	req = newLoopbackReq(http.MethodPut, "/api/workspace/web-search-config", bytes.NewReader([]byte(`{"mode":"custom","provider":"deepseek","apiKey":"`+testKey+`"}`)))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT status = %d, body = %s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), testKey) {
		t.Fatalf("PUT response leaked raw API key: %s", rec.Body.String())
	}
	rawDisk, err := os.ReadFile(filepath.Join(dataDir, "web-search-config.json"))
	if err != nil {
		t.Fatalf("read persisted config: %v", err)
	}
	if strings.Contains(string(rawDisk), testKey) {
		t.Fatalf("disk config stored plaintext API key: %s", string(rawDisk))
	}

	// 3. Updating mode without apiKey preserves stored key; clearApiKey wipes it.
	req = newLoopbackReq(http.MethodPut, "/api/workspace/web-search-config", bytes.NewReader([]byte(`{"mode":"auto"}`)))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT preserve status = %d, body = %s", rec.Code, rec.Body.String())
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &env)
	if !env.Data.HasAPIKey || env.Data.EffectiveSource != "custom" {
		t.Fatalf("expected stored key preserved, got %+v", env.Data)
	}

	req = newLoopbackReq(http.MethodPut, "/api/workspace/web-search-config", bytes.NewReader([]byte(`{"clearApiKey":true}`)))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT clear status = %d, body = %s", rec.Code, rec.Body.String())
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &env)
	if env.Data.HasAPIKey {
		t.Fatalf("expected apiKey cleared, got %+v", env.Data)
	}

	// 4. External client header and non-loopback requests are rejected.
	req = newLoopbackReq(http.MethodGet, "/api/workspace/web-search-config", nil)
	req.Header.Set("X-Beeftv-Client", "external-mcp")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("external client status = %d, want 403", rec.Code)
	}

	req = newLoopbackReq(http.MethodGet, "/api/workspace/web-search-config", nil)
	req.RemoteAddr = "198.51.100.12:43210"
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("non-loopback status = %d, want 403", rec.Code)
	}

	req = newLoopbackReq(http.MethodPost, "/api/workspace/web-search-config/test", bytes.NewReader([]byte("{")))
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("malformed search test should fail before provider dispatch, got %d", rec.Code)
	}

	// 5. POST /test works against a mock DeepSeek-compatible endpoint.
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/tools/search" {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("Authorization") != "Bearer "+testKey {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"results": []map[string]any{
				{"title": "DeepSeek API Docs", "url": "https://api-docs.deepseek.com/", "snippet": "Official docs"},
			},
		})
	}))
	defer upstream.Close()

	testPayload, _ := json.Marshal(map[string]any{
		"mode":     "custom",
		"provider": "deepseek",
		"baseUrl":  upstream.URL + "/v1",
		"apiKey":   testKey,
		"query":    "DeepSeek",
	})
	req = newLoopbackReq(http.MethodPost, "/api/workspace/web-search-config/test", bytes.NewReader(testPayload))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /test status = %d, body = %s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), testKey) {
		t.Fatalf("POST /test response leaked raw API key")
	}
	var testEnv struct {
		Data websearch.TestResult `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &testEnv); err != nil {
		t.Fatalf("decode test response: %v", err)
	}
	if !testEnv.Data.OK || testEnv.Data.ResultCount != 1 {
		t.Fatalf("unexpected test result: %+v", testEnv.Data)
	}
}
