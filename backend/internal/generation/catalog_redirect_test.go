package generation

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestFetchChannelModelCatalogBytesDoesNotForwardCredentialsOnRedirect(t *testing.T) {
	var leakedHeader string
	second := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		leakedHeader = r.Header.Get("x-goog-api-key")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"models":[]}`))
	}))
	defer second.Close()

	first := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, second.URL+"/v1beta/models", http.StatusFound)
	}))
	defer first.Close()

	_, err := FetchChannelModelCatalogBytes(context.Background(), first.URL, "gemini", "gm-secret-key-999", nil)
	if err == nil {
		t.Fatal("expected redirect response not to succeed silently")
	}
	if leakedHeader != "" {
		t.Fatalf("cross-origin redirect received x-goog-api-key: %q", leakedHeader)
	}
}
