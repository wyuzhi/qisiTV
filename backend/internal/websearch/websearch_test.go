package websearch

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type fakeManagedCred struct {
	ready   bool
	baseURL string
	apiKey  string
}

func (f fakeManagedCred) HasManagedCredential() bool { return f.ready }
func (f fakeManagedCred) ManagedSearchCredential() (string, string, error) {
	return f.baseURL, f.apiKey, nil
}

func TestConfigEncryptsSecretAndSurvivesRestart(t *testing.T) {
	dataDir := t.TempDir()
	svc := NewService(dataDir, nil)

	mode := "custom"
	provider := "deepseek"
	key := "sk-secret-unit-test-token"
	pub, err := svc.Save(UpdateInput{Mode: &mode, Provider: &provider, APIKey: &key})
	if err != nil {
		t.Fatalf("Save: %v", err)
	}
	if !pub.HasAPIKey || pub.EffectiveSource != "custom" || pub.DefaultBaseURL != DefaultDeepSeekBase {
		t.Fatalf("unexpected public config: %+v", pub)
	}

	rawDisk, err := os.ReadFile(filepath.Join(dataDir, ConfigFileName))
	if err != nil {
		t.Fatalf("read config file: %v", err)
	}
	if strings.Contains(string(rawDisk), key) {
		t.Fatalf("plaintext api key leaked to disk: %s", string(rawDisk))
	}

	// Re-opening on the same dataDir preserves encrypted key and updates without wiping it.
	svc2 := NewService(dataDir, nil)
	resolved, err := svc2.LoadResolved()
	if err != nil || resolved.APIKey != key {
		t.Fatalf("LoadResolved after restart: key=%q err=%v", resolved.APIKey, err)
	}
	modeAuto := "auto"
	pub2, err := svc2.Save(UpdateInput{Mode: &modeAuto})
	if err != nil || !pub2.HasAPIKey {
		t.Fatalf("expected key preserved when omitted: pub=%+v err=%v", pub2, err)
	}
	pub3, err := svc2.Save(UpdateInput{ClearAPIKey: true})
	if err != nil || pub3.HasAPIKey {
		t.Fatalf("expected key cleared: pub=%+v err=%v", pub3, err)
	}
}

func TestSearchManagedFallbackAndCustomProviders(t *testing.T) {
	var seenAuth string
	customSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenAuth = r.Header.Get("Authorization")
		if r.URL.Path == "/v1/tools/search" {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"results": []map[string]any{
					{"title": "DeepSeek Docs", "url": "https://api-docs.deepseek.com", "snippet": "API docs", "rerank_score": 2.4},
				},
			})
			return
		}
		if r.URL.Path == "/v1/tools/fetch" {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"title":   "DeepSeek Docs",
				"content": "# DeepSeek API\nHello world",
			})
			return
		}
		http.NotFound(w, r)
	}))
	defer customSrv.Close()

	managedNotReadySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.NotFound(w, r)
	}))
	defer managedNotReadySrv.Close()

	dataDir := t.TempDir()
	svc := NewService(dataDir, fakeManagedCred{ready: true, baseURL: managedNotReadySrv.URL + "/v1", apiKey: "managed-tok"})
	base := customSrv.URL + "/v1"
	key := "ds-custom-key"
	if _, err := svc.Save(UpdateInput{BaseURL: &base, APIKey: &key}); err != nil {
		t.Fatalf("Save: %v", err)
	}

	// Auto mode tries managed first -> 404 -> falls back seamlessly to custom search.
	res, err := svc.Search(context.Background(), SearchRequest{Query: "DeepSeek API", Count: 5})
	if err != nil {
		t.Fatalf("Search fallback failed: %v", err)
	}
	if res.Source != "custom" || len(res.Results) != 1 || res.Results[0].Title != "DeepSeek Docs" {
		t.Fatalf("unexpected search result: %+v", res)
	}
	if seenAuth != "Bearer ds-custom-key" {
		t.Fatalf("unexpected auth header: %q", seenAuth)
	}

	// Fetch uses remote /v1/tools/fetch without local DNS pre-check (so TUN/Fake-IP
	// or local DNS issues cannot block managed/custom remote fetch).
	fetched, err := svc.Fetch(context.Background(), FetchRequest{URL: "https://docs.nonexistent.invalid/guide"})
	if err != nil {
		t.Fatalf("Fetch remote failed: %v", err)
	}
	if fetched.Source != "custom" || !strings.Contains(fetched.Content, "# DeepSeek API") {
		t.Fatalf("unexpected remote fetch: %+v", fetched)
	}
}

func TestFetchLocalFallbackFollowsDesktopOutboundPolicy(t *testing.T) {
	docSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/redirect-meta" {
			http.Redirect(w, r, "http://169.254.169.254/latest/meta-data", http.StatusFound)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte(`<html><head><title>Acme API Guide</title><script>alert(1)</script><style>.x{}</style></head><body><h1>Auth</h1><p>Use Bearer token.</p><pre>POST /v1/gen</pre></body></html>`))
	}))
	defer docSrv.Close()

	var remoteFetchHits int
	remoteSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		remoteFetchHits++
		_ = json.NewEncoder(w).Encode(map[string]any{"title": "Remote", "content": "should not be used for local URL"})
	}))
	defer remoteSrv.Close()

	// Even with managed compute active, literal loopback docs stay local and link-local
	// metadata is rejected before hitting the remote endpoint.
	svc := NewService(t.TempDir(), fakeManagedCred{ready: true, baseURL: remoteSrv.URL + "/v1", apiKey: "managed-tok"})

	res, err := svc.Fetch(context.Background(), FetchRequest{URL: docSrv.URL})
	if err != nil {
		t.Fatalf("default desktop local Fetch failed: %v", err)
	}
	if res.Source != "local" || res.Title != "Acme API Guide" {
		t.Fatalf("unexpected fetch metadata: %+v", res)
	}
	if !strings.Contains(res.Content, "# Auth") || !strings.Contains(res.Content, "POST /v1/gen") || strings.Contains(res.Content, "alert(1)") {
		t.Fatalf("unexpected extracted HTML content: %q", res.Content)
	}
	if remoteFetchHits != 0 {
		t.Fatalf("expected literal local URL to skip remote fetch, got %d remote hits", remoteFetchHits)
	}

	// Syntax, link-local cloud metadata, and redirects to link-local metadata remain rejected.
	for _, bad := range []string{
		"file:///etc/passwd",
		"http://user:pass@example.com/doc",
		"http://169.254.169.254/latest/meta-data",
		docSrv.URL + "/redirect-meta",
	} {
		_, err := svc.Fetch(context.Background(), FetchRequest{URL: bad})
		wsErr := AsError(err)
		if wsErr == nil || wsErr.Status != http.StatusBadRequest || wsErr.Reason != "invalid_fetch_url" {
			t.Fatalf("expected 400 invalid_fetch_url for %q, got err=%v", bad, err)
		}
	}
	if remoteFetchHits != 0 {
		t.Fatalf("expected blocked URLs to never reach remote fetch, got %d remote hits", remoteFetchHits)
	}

	// Multi-tenant deployments explicitly opting into CANVAS_ALLOW_PRIVATE_UPSTREAMS=false
	// still block loopback, CGNAT/Alibaba metadata (100.100.100.200), and benchmark/Fake-IP ranges.
	t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "false")
	for _, blocked := range []string{
		docSrv.URL,
		"http://100.100.100.200/latest/meta-data",
		"http://198.18.0.1/",
	} {
		_, err = svc.Fetch(context.Background(), FetchRequest{URL: blocked})
		wsErr := AsError(err)
		if wsErr == nil || wsErr.Status != http.StatusBadRequest || wsErr.Reason != "invalid_fetch_url" {
			t.Fatalf("expected 400 invalid_fetch_url when CANVAS_ALLOW_PRIVATE_UPSTREAMS=false for %q, got err=%v", blocked, err)
		}
	}
}

func TestWebSearchProviderOriginChangeClearsKeyAndSanitizesErrors(t *testing.T) {
	dataDir := t.TempDir()
	var customHits int
	customSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		customHits++
		if strings.Contains(r.URL.Path, "/err400") {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":"invalid api key sk-secret-echo-12345"}`))
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"results": []map[string]any{{"title": "Custom OK", "url": "https://example.com"}},
		})
	}))
	defer customSrv.Close()

	managedSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"results": []map[string]any{{"title": "Managed OK", "url": "https://beeftv.app"}},
		})
	}))
	defer managedSrv.Close()

	svc := NewService(dataDir, fakeManagedCred{ready: true, baseURL: managedSrv.URL + "/v1", apiKey: "managed-tok"})
	svc.apiHTTPClient = customSrv.Client()

	modeCustom, provDS, key := "custom", "deepseek", "sk-ds-original-999"
	pub, err := svc.Save(UpdateInput{Mode: &modeCustom, Provider: &provDS, APIKey: &key})
	if err != nil || !pub.HasAPIKey {
		t.Fatalf("initial save failed: %+v %v", pub, err)
	}

	// Switching provider without passing a new API key MUST clear the stored DeepSeek key.
	provTavily := "tavily"
	pub, err = svc.Save(UpdateInput{Provider: &provTavily})
	if err != nil {
		t.Fatalf("switch provider save failed: %v", err)
	}
	if pub.HasAPIKey {
		t.Fatalf("expected old key cleared when switching provider, got %+v", pub)
	}

	// Test with explicit custom fields MUST hit custom endpoint (not managed) even in auto mode.
	baseCustom := customSrv.URL + "/v1"
	testKey := "sk-custom-test-key"
	res, err := svc.Test(context.Background(), TestInput{Provider: &provDS, BaseURL: &baseCustom, APIKey: &testKey})
	if err != nil || !res.OK || res.Source != "custom" || customHits == 0 {
		t.Fatalf("expected custom test hit, got res=%+v hits=%d err=%v", res, customHits, err)
	}

	// Upstream 400 body containing API key MUST NOT be echoed to caller.
	badBase := customSrv.URL + "/err400"
	_, err = svc.Test(context.Background(), TestInput{Provider: &provDS, BaseURL: &badBase, APIKey: &testKey})
	if err == nil || strings.Contains(err.Error(), "sk-secret-echo-12345") {
		t.Fatalf("expected sanitized 400 error without raw upstream secret, got %v", err)
	}

	// Deeply nested HTML (>150 levels) and many text nodes must extract cleanly without stack/O(n^2) issues.
	var sb strings.Builder
	sb.WriteString("<html><head><title>Deep</title></head><body>")
	for i := 0; i < 160; i++ {
		sb.WriteString("<div>")
	}
	sb.WriteString("<p>too-deep</p>")
	for i := 0; i < 160; i++ {
		sb.WriteString("</div>")
	}
	for i := 0; i < 2000; i++ {
		sb.WriteString("<span>word</span>")
	}
	sb.WriteString("</body></html>")
	title, extracted := extractReadableHTML([]byte(sb.String()))
	if title != "Deep" || !strings.Contains(extracted, "word") {
		t.Fatalf("unexpected HTML extraction: title=%q len=%d", title, len(extracted))
	}
}
