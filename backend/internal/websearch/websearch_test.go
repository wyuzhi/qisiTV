package websearch

import (
	"context"
	"encoding/json"
	"io"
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

	// A validated public document is routed to the configured provider.
	fetched, err := svc.Fetch(context.Background(), FetchRequest{URL: "https://93.184.216.34/guide"})
	if err != nil {
		t.Fatalf("Fetch remote failed: %v", err)
	}
	if fetched.Source != "custom" || !strings.Contains(fetched.Content, "# DeepSeek API") {
		t.Fatalf("unexpected remote fetch: %+v", fetched)
	}
}

func TestFetchRejectsNonPublicDocumentsBeforeProviderDispatch(t *testing.T) {
	remote := fakeManagedCred{ready: true, baseURL: "invalid"}
	svc := NewService(t.TempDir(), remote)
	for _, mode := range []string{"true", "false"} {
		t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", mode)
		for _, target := range []string{"http://localhost/", "https://127.0.0.1/", "http://10.0.0.1/", "file:///tmp/doc", "https://user:password@127.0.0.1/", "http://[::1]/"} {
			_, err := svc.Fetch(context.Background(), FetchRequest{URL: target})
			wsErr := AsError(err)
			if wsErr == nil || wsErr.Status != http.StatusBadRequest || wsErr.Reason != "invalid_fetch_url" {
				t.Fatalf("unexpected document access result: %v", err)
			}
		}
	}
}

func TestExtractReadableDocumentHTML(t *testing.T) {
	title, content := extractReadableHTML([]byte(`<html><head><title>Acme API Guide</title><style>.x{}</style></head><body><h1>Auth</h1><p>Use Bearer token.</p><pre>POST /v1/gen</pre></body></html>`))
	if title != "Acme API Guide" || !strings.Contains(content, "# Auth") || !strings.Contains(content, "POST /v1/gen") || strings.Contains(content, ".x{}") {
		t.Fatalf("unexpected document: %q %q", title, content)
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

	// Changing providers without a new URL drops the previous provider override for a test run, just as saving does.
	if _, err := svc.Save(UpdateInput{Provider: &provDS, BaseURL: &baseCustom}); err != nil {
		t.Fatal(err)
	}
	customProvider := "custom"
	hitsBeforeSwitch := customHits
	_, err = svc.Test(context.Background(), TestInput{Provider: &customProvider, APIKey: &testKey})
	if err == nil || customHits != hitsBeforeSwitch {
		t.Fatal("provider test reused the previous provider's endpoint")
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

type searchTestTransport func(*http.Request) (*http.Response, error)

func (f searchTestTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	return f(r)
}

func TestSearchEffectiveOriginMatchesBrowser(t *testing.T) {
	for _, pair := range [][2]string{
		{"https://EXAMPLE.com:443/v1", "https://example.com"},
		{"http://[::1]:80/path", "http://[::1]"},
		{"http://127.0.0.1:18081/v1", "http://127.0.0.1:18081"},
		{"", effectiveOrigin(ProviderDeepSeek, DefaultDeepSeekBase)},
	} {
		if got := effectiveOrigin(ProviderDeepSeek, pair[0]); got != pair[1] {
			t.Errorf("effectiveOrigin(%q) = %q, want %q", pair[0], got, pair[1])
		}
	}
}

func TestSearchSaveAndTestBindCredentialsToProviderAndOrigin(t *testing.T) {
	mode, deepseek, tavily := "custom", "deepseek", "tavily"
	originalURL, sameOrigin, differentOrigin := "http://127.0.0.1:18081/v1", "http://127.0.0.1:18081/other", "http://127.0.0.1:18082/v1"
	originalKey, replacementKey := "original-test-value", "replacement-test-value"
	for _, tc := range []struct {
		name                   string
		provider, base, newKey *string
		wantBase, wantKey      string
	}{
		{"unchanged endpoint", nil, nil, nil, originalURL, originalKey},
		{"same origin path", nil, &sameOrigin, nil, sameOrigin, originalKey},
		{"new origin without key", nil, &differentOrigin, nil, differentOrigin, ""},
		{"new origin with key", nil, &differentOrigin, &replacementKey, differentOrigin, replacementKey},
		{"new provider at same origin", &tavily, &sameOrigin, nil, sameOrigin, ""},
		{"new provider and key", &tavily, &differentOrigin, &replacementKey, differentOrigin, replacementKey},
		{"new provider uses its default", &tavily, nil, nil, DefaultTavilyBase, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			svc := NewService(t.TempDir(), nil)
			if _, err := svc.Save(UpdateInput{Mode: &mode, Provider: &deepseek, BaseURL: &originalURL, APIKey: &originalKey}); err != nil {
				t.Fatal(err)
			}
			requests := 0
			svc.apiHTTPClient = &http.Client{Transport: searchTestTransport(func(r *http.Request) (*http.Response, error) {
				requests++
				if !strings.HasPrefix(r.URL.String(), strings.TrimSuffix(tc.wantBase, "/")+"/") || r.Header.Get("Authorization") != "Bearer "+tc.wantKey {
					t.Error("test request used an unexpected endpoint or credential")
				}
				return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(`{"results":[]}`)), Header: http.Header{}}, nil
			})}
			_, err := svc.Test(context.Background(), TestInput{Provider: tc.provider, BaseURL: tc.base, APIKey: tc.newKey})
			if tc.wantKey == "" {
				if err == nil || requests != 0 {
					t.Fatal("expected an unconfigured provider, without a test request")
				}
			} else if err != nil || requests != 1 {
				t.Fatalf("expected one successful test: %v", err)
			}
			unchanged, err := svc.LoadResolved()
			if err != nil || unchanged.APIKey != originalKey || unchanged.BaseURL != originalURL || unchanged.Provider != ProviderDeepSeek {
				t.Fatal("test modified saved configuration")
			}
			if _, err := svc.Save(UpdateInput{Provider: tc.provider, BaseURL: tc.base, APIKey: tc.newKey}); err != nil {
				t.Fatal(err)
			}
			after, err := svc.LoadResolved()
			if err != nil || after.APIKey != tc.wantKey || EffectiveBaseURL(after.Provider, after.BaseURL) != tc.wantBase {
				t.Fatal("saved settings chose an unexpected endpoint or credential")
			}
		})
	}
}
