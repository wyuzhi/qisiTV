package generation

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"

	"infinite-canvas/backend/internal/modelcatalog"
)

func TestChannelCatalogCandidates(t *testing.T) {
	t.Run("unversioned base includes /v1/models, /models, and /v1beta/models", func(t *testing.T) {
		got := ChannelCatalogCandidates("https://relay.example.com", "openai")
		want := []CatalogCandidate{
			{URL: "https://relay.example.com/v1/models", AuthMode: "openai"},
			{URL: "https://relay.example.com/models", AuthMode: "openai"},
			{URL: "https://relay.example.com/v1beta/models", AuthMode: "gemini"},
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("got = %#v\nwant = %#v", got, want)
		}
	})

	t.Run("anthropic suffix strips back to root candidates", func(t *testing.T) {
		got := ChannelCatalogCandidates("https://relay.example.com/anthropic", "openai")
		want := []CatalogCandidate{
			{URL: "https://relay.example.com/anthropic/v1/models", AuthMode: "openai"},
			{URL: "https://relay.example.com/anthropic/models", AuthMode: "openai"},
			{URL: "https://relay.example.com/v1/models", AuthMode: "openai"},
			{URL: "https://relay.example.com/models", AuthMode: "openai"},
			{URL: "https://relay.example.com/anthropic/v1beta/models", AuthMode: "gemini"},
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("got = %#v\nwant = %#v", got, want)
		}
	})

	t.Run("explicit versioned base and raw # base stay single-shot", func(t *testing.T) {
		ark := ChannelCatalogCandidates("https://ark.cn-beijing.volces.com/api/v3", "openai")
		if len(ark) != 1 || ark[0].URL != "https://ark.cn-beijing.volces.com/api/v3/models" {
			t.Fatalf("ark candidates = %#v", ark)
		}
		raw := ChannelCatalogCandidates("http://127.0.0.1:8080#", "openai")
		if len(raw) != 1 || raw[0].URL != "http://127.0.0.1:8080/models" {
			t.Fatalf("raw candidates = %#v", raw)
		}
	})
}

func TestFetchChannelModelCatalogBytesFallbacks(t *testing.T) {
	t.Run("falls back from /v1/models 404 to /models", func(t *testing.T) {
		var asked []string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			asked = append(asked, r.URL.Path)
			if r.URL.Path == "/models" {
				_, _ = w.Write([]byte(`{"data":[{"id":"qwen-3"}]}`))
				return
			}
			http.NotFound(w, r)
		}))
		defer srv.Close()

		raw, err := FetchChannelModelCatalogBytes(context.Background(), srv.URL, "openai", "sk-test", nil)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		items, err := modelcatalog.ParseChannelModelCatalog(raw, "openai")
		if err != nil || len(items) != 1 || items[0].ID != "qwen-3" {
			t.Fatalf("parsed = %#v, err = %v", items, err)
		}
		if !reflect.DeepEqual(asked, []string{"/v1/models", "/models"}) {
			t.Fatalf("asked = %#v", asked)
		}
	})

	t.Run("falls back from HTML 200 on /v1/models to /v1beta/models with x-goog-api-key", func(t *testing.T) {
		var seenKey string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/models":
				_, _ = w.Write([]byte(`<html><body>not an api</body></html>`))
			case "/v1beta/models":
				seenKey = r.Header.Get("x-goog-api-key")
				_, _ = w.Write([]byte(`{"models":[{"name":"models/gemini-2.5-pro"}]}`))
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		raw, err := FetchChannelModelCatalogBytes(context.Background(), srv.URL, "openai", "gm-key-123", nil)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if seenKey != "gm-key-123" {
			t.Fatalf("expected x-goog-api-key fallback, got %q", seenKey)
		}
		items, err := modelcatalog.ParseChannelModelCatalog(raw, "openai")
		if err != nil || len(items) != 1 || items[0].ID != "gemini-2.5-pro" {
			t.Fatalf("parsed = %#v, err = %v", items, err)
		}
	})

	t.Run("retries same URL with x-api-key + anthropic-version on 401", func(t *testing.T) {
		var asked int
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			asked++
			if r.URL.Path != "/v1/models" {
				t.Fatalf("unexpected path on auth retry: %s", r.URL.Path)
			}
			if r.Header.Get("x-api-key") == "sk-ant-test" && r.Header.Get("anthropic-version") == "2023-06-01" {
				_, _ = w.Write([]byte(`{"data":[{"id":"claude-sonnet-4-5"}]}`))
				return
			}
			http.Error(w, `{"error":{"message":"invalid bearer"}}`, http.StatusUnauthorized)
		}))
		defer srv.Close()

		raw, err := FetchChannelModelCatalogBytes(context.Background(), srv.URL, "openai", "sk-ant-test", nil)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if asked != 2 {
			t.Fatalf("expected exactly 2 requests on same URL, got %d", asked)
		}
		items, err := modelcatalog.ParseChannelModelCatalog(raw, "openai")
		if err != nil || len(items) != 1 || items[0].ID != "claude-sonnet-4-5" {
			t.Fatalf("parsed = %#v, err = %v", items, err)
		}
	})

	t.Run("does not probe other URLs when auth fails on both bearer and anthropic", func(t *testing.T) {
		var paths []string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			paths = append(paths, r.URL.Path)
			http.Error(w, `{"error":{"message":"bad key"}}`, http.StatusUnauthorized)
		}))
		defer srv.Close()

		_, err := FetchChannelModelCatalogBytes(context.Background(), srv.URL, "openai", "bad-key", nil)
		if err == nil {
			t.Fatal("expected auth failure")
		}
		if !reflect.DeepEqual(paths, []string{"/v1/models", "/v1/models"}) {
			t.Fatalf("auth failure must stay on primary path, got %#v", paths)
		}
	})

	t.Run("retries /v1beta proxy with x-goog-api-key on 401 when apiFormat is openai", func(t *testing.T) {
		var paths []string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			paths = append(paths, r.URL.Path)
			if r.URL.Path == "/v1beta/models" && r.Header.Get("x-goog-api-key") == "gm-proxy-key" {
				_, _ = w.Write([]byte(`{"models":[{"name":"models/gemini-2.5-flash"}]}`))
				return
			}
			http.Error(w, `{"error":{"message":"invalid bearer"}}`, http.StatusUnauthorized)
		}))
		defer srv.Close()

		raw, err := FetchChannelModelCatalogBytes(context.Background(), srv.URL+"/v1beta", "openai", "gm-proxy-key", nil)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if !reflect.DeepEqual(paths, []string{"/v1beta/models", "/v1beta/models"}) {
			t.Fatalf("paths = %#v", paths)
		}
		items, err := modelcatalog.ParseChannelModelCatalog(raw, "openai")
		if err != nil || len(items) != 1 || items[0].ID != "gemini-2.5-flash" {
			t.Fatalf("parsed = %#v, err = %v", items, err)
		}
	})

	t.Run("does not probe fallback URLs when primary returns HTTP 200 upstream error envelope", func(t *testing.T) {
		var paths []string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			paths = append(paths, r.URL.Path)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"error":{"message":"account suspended"}}`))
		}))
		defer srv.Close()

		raw, err := FetchChannelModelCatalogBytes(context.Background(), srv.URL, "openai", "sk-test", nil)
		if err != nil {
			t.Fatalf("unexpected transport error: %v", err)
		}
		if !reflect.DeepEqual(paths, []string{"/v1/models"}) {
			t.Fatalf("upstream rejection must not trigger fallback probing, got %#v", paths)
		}
		if _, parseErr := modelcatalog.ParseChannelModelCatalog(raw, "openai"); parseErr == nil {
			t.Fatal("expected upstream rejection parse error")
		}
	})

	t.Run("discovers /v1beta/openai/models with Bearer when apiFormat is openai", func(t *testing.T) {
		var seenAuth string
		var paths []string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			paths = append(paths, r.URL.Path)
			if r.URL.Path == "/v1beta/openai/models" {
				seenAuth = r.Header.Get("Authorization")
				_, _ = w.Write([]byte(`{"data":[{"id":"gemini-2.5-pro"}]}`))
				return
			}
			http.NotFound(w, r)
		}))
		defer srv.Close()

		raw, err := FetchChannelModelCatalogBytes(context.Background(), srv.URL+"/v1beta/openai", "openai", "gm-compat-key", nil)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if seenAuth != "Bearer gm-compat-key" {
			t.Fatalf("expected Bearer auth, got %q", seenAuth)
		}
		if !reflect.DeepEqual(paths, []string{"/v1beta/openai/v1/models", "/v1beta/openai/models"}) {
			t.Fatalf("paths = %#v", paths)
		}
		items, err := modelcatalog.ParseChannelModelCatalog(raw, "openai")
		if err != nil || len(items) != 1 || items[0].ID != "gemini-2.5-pro" {
			t.Fatalf("parsed = %#v, err = %v", items, err)
		}
	})

	t.Run("retries auth with x-api-key on fallback candidate after primary 404", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/models" {
				if r.Header.Get("x-api-key") == "sk-ant-fallback" && r.Header.Get("anthropic-version") == "2023-06-01" {
					_, _ = w.Write([]byte(`{"data":[{"id":"claude-opus-4-1"}]}`))
					return
				}
				http.Error(w, `{"error":{"message":"x-api-key required"}}`, http.StatusUnauthorized)
				return
			}
			http.NotFound(w, r)
		}))
		defer srv.Close()

		raw, err := FetchChannelModelCatalogBytes(context.Background(), srv.URL+"/anthropic", "openai", "sk-ant-fallback", nil)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		items, err := modelcatalog.ParseChannelModelCatalog(raw, "openai")
		if err != nil || len(items) != 1 || items[0].ID != "claude-opus-4-1" {
			t.Fatalf("parsed = %#v, err = %v", items, err)
		}
	})

	t.Run("surfaces informative 401 from fallback candidate instead of primary 404", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/models" {
				http.Error(w, `{"error":{"message":"invalid key"}}`, http.StatusUnauthorized)
				return
			}
			http.NotFound(w, r)
		}))
		defer srv.Close()

		_, err := FetchChannelModelCatalogBytes(context.Background(), srv.URL, "openai", "bad-key", nil)
		var fetchErr modelcatalog.CatalogFetchError
		if !errors.As(err, &fetchErr) || fetchErr.StatusCode != http.StatusUnauthorized {
			t.Fatalf("expected 401 CatalogFetchError, got %v", err)
		}
	})

	t.Run("surfaces upstream rejection envelope from fallback candidate instead of primary 404", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/models" {
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte(`{"error":{"message":"quota exhausted"}}`))
				return
			}
			http.NotFound(w, r)
		}))
		defer srv.Close()

		raw, err := FetchChannelModelCatalogBytes(context.Background(), srv.URL, "openai", "sk-test", nil)
		if err != nil {
			t.Fatalf("unexpected transport error: %v", err)
		}
		var rejected modelcatalog.CatalogUpstreamRejectedError
		if _, parseErr := modelcatalog.ParseChannelModelCatalog(raw, "openai"); !errors.As(parseErr, &rejected) {
			t.Fatalf("expected CatalogUpstreamRejectedError, got %v", parseErr)
		}
	})

	t.Run("cancelled context aborts candidate request promptly", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		if _, err := FetchChannelModelCatalogBytes(ctx, "https://example.com", "openai", "sk-test", nil); err == nil {
			t.Fatal("expected cancelled context error")
		}
	})
}
