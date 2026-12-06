package beeftv

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strings"
	"testing"

	"infinite-canvas/backend/internal/workspace"
)

type brandTransport func(*http.Request) (*http.Response, error)

func (f brandTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestBrandUpgradeMigratesLegacyConnectedIssuerAndRedactsUI(t *testing.T) {
	for _, origin := range []string{ProductionOrigin, LegacyProductionOrigin} {
		t.Run(origin, func(t *testing.T) {
			t.Setenv(TestOriginEnv, "")
			dir := t.TempDir()
			encrypted, err := encryptSecret(dir, "upgrade-secret")
			if err != nil {
				t.Fatal(err)
			}
			if err := saveState(dir, persistedState{Status: StateConnected, EncryptedAPIKey: encrypted, ProviderBaseURL: origin, Acked: true, CatalogOK: true}); err != nil {
				t.Fatal(err)
			}
			var requested, opened string
			svc, err := New(Options{DataDir: dir, OpenURL: func(url string) error { opened = url; return nil }, HTTPClient: &http.Client{Transport: brandTransport(func(r *http.Request) (*http.Response, error) {
				if r.URL.Path == "/api/enterprise/catalog" {
					t.Errorf("unexpected legacy price catalog request: %s", r.URL.String())
					return &http.Response{StatusCode: 404, Body: io.NopCloser(strings.NewReader("")), Header: make(http.Header)}, nil
				}
				requested = r.URL.String()
				if r.Method != http.MethodPost && r.Header.Get("Authorization") != "Bearer upgrade-secret" {
					t.Error("missing backend credential")
				}
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"data":[]}`)), Header: make(http.Header)}, nil
			})}})
			if err != nil {
				t.Fatal(err)
			}
			defer svc.Close()
			credential, err := svc.Resolve()
			if err != nil || credential.APIKey != "upgrade-secret" || credential.BaseURL != ProductionOrigin {
				t.Fatalf("credential migration: %#v %v", credential, err)
			}
			if _, err := svc.fetchModels(credential.APIKey); err != nil {
				t.Fatal(err)
			}
			if requested != ProductionOrigin+"/v1/models" {
				t.Fatalf("expected canonical beeftv.cn models endpoint, got: %s", requested)
			}
			config := svc.RedactConfig(map[string]any{"channels": []any{map[string]any{"id": ChannelID, "apiKey": "upgrade-secret", "baseUrl": origin}}})
			body, _ := json.Marshal(config)
			if strings.Contains(string(body), "upgrade-secret") || !strings.Contains(string(body), ProductionOrigin) {
				t.Fatalf("unsafe UI projection: %s", body)
			}
			if err := svc.OpenWallet(); err != nil {
				t.Fatal(err)
			}
			if opened != ProductionOrigin+WalletPath {
				t.Fatalf("wallet = %s, want %s", opened, ProductionOrigin+WalletPath)
			}
			if gotSummaryWallet := svc.Status().WalletURL; gotSummaryWallet != ProductionOrigin+WalletPath {
				t.Fatalf("summary wallet = %s, want %s", gotSummaryWallet, ProductionOrigin+WalletPath)
			}
			reloaded, err := loadState(dir)
			if err != nil || reloaded.EncryptedAPIKey != encrypted {
				t.Fatal("upgrade rewrote encrypted credential")
			}
			if reloaded.ProviderBaseURL != ProductionOrigin || (origin == LegacyProductionOrigin && reloaded.AuthorizationOrigin != ProductionOrigin) {
				t.Fatalf("migrated state did not persist canonical origin: %+v", reloaded)
			}
			if _, err := svc.Disconnect(context.Background()); err != nil {
				t.Fatal(err)
			}
			if requested != ProductionOrigin+"/v1/beeftv/connection" {
				t.Fatalf("revoke issuer = %s", requested)
			}
			// The empty device response intentionally stops before polling.
			_, _ = svc.Start(context.Background())
			if requested != ProductionOrigin+"/api/oauth/device/code" {
				t.Fatalf("new authorization origin = %s", requested)
			}
		})
	}
}

func TestSavedOriginsRejectCrossOriginAndRestoreLegacyPending(t *testing.T) {
	for _, origin := range []string{ProductionOrigin, LegacyProductionOrigin} {
		if got, err := savedOrigin(persistedState{Device: &persistedDevice{VerificationURI: origin + "/desktop-auth"}}, ProductionOrigin); err != nil || got != origin {
			t.Fatalf("pending origin = %s %v", got, err)
		}
		if _, err := CanonicalOrigin(origin); err != nil {
			t.Fatal(err)
		}
	}
	for _, origin := range []string{"https://legacy-enterprise.example.com", "https://legacy.example.com", "https://beeftv.app.evil.test", "http://beeftv.app", "https://beeftv.app:8443", "https://evil.test", "https://user@beeftv.app"} {
		if _, err := savedOrigin(persistedState{ProviderBaseURL: origin}, ProductionOrigin); err == nil {
			t.Fatalf("trusted saved origin %s", origin)
		}
		if _, err := CanonicalOrigin(origin); err == nil {
			t.Fatalf("trusted canonical origin %s", origin)
		}
	}
	if _, err := savedOrigin(persistedState{AuthorizationOrigin: ProductionOrigin, ProviderBaseURL: "https://evil.test"}, ProductionOrigin); err == nil {
		t.Fatal("accepted mismatched provider")
	}
}

func TestLegacyPendingAuthUpgradesToCanonicalOriginOnFinalize(t *testing.T) {
	t.Setenv(TestOriginEnv, "")
	dir := t.TempDir()
	store, err := workspace.NewProviderConfig(dir)
	if err != nil {
		t.Fatal(err)
	}
	encrypted, err := encryptSecret(dir, "pending-secret")
	if err != nil {
		t.Fatal(err)
	}
	if err := saveState(dir, persistedState{
		Status:              StatePending,
		AuthorizationOrigin: LegacyProductionOrigin,
		ProviderBaseURL:     LegacyProductionOrigin,
		EncryptedAPIKey:     encrypted,
		Device:              &persistedDevice{DeviceCode: "dev-legacy", VerificationURI: LegacyProductionOrigin + "/desktop-auth"},
		Acked:               false,
		CatalogOK:           false,
	}); err != nil {
		t.Fatal(err)
	}
	var modelsOrigin string
	svc, err := New(Options{
		DataDir:  dir,
		Provider: store,
		HTTPClient: &http.Client{Transport: brandTransport(func(r *http.Request) (*http.Response, error) {
			switch r.URL.Path {
			case "/api/oauth/device/complete":
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"success":true}`)), Header: make(http.Header)}, nil
			case "/v1/models":
				modelsOrigin = r.URL.Scheme + "://" + r.URL.Host
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"data":[]}`)), Header: make(http.Header)}, nil
			default:
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{}`)), Header: make(http.Header)}, nil
			}
		})},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()
	if svc.Origin() != LegacyProductionOrigin {
		t.Fatalf("pending legacy auth must preserve issuer before ack, got %q", svc.Origin())
	}
	if err := svc.finalizeSavedCredential(context.Background(), ""); err != nil {
		t.Fatalf("finalizeSavedCredential failed: %v", err)
	}
	if svc.Origin() != ProductionOrigin {
		t.Fatalf("Origin() after finalize = %q, want %q", svc.Origin(), ProductionOrigin)
	}
	cred, err := svc.Resolve()
	if err != nil || cred.BaseURL != ProductionOrigin || cred.APIKey != "pending-secret" {
		t.Fatalf("Resolve() after finalize = %+v, err=%v", cred, err)
	}
	if modelsOrigin != ProductionOrigin {
		t.Fatalf("catalog refresh after finalize used %q, want %q", modelsOrigin, ProductionOrigin)
	}
	reloaded, err := loadState(dir)
	if err != nil || reloaded.EncryptedAPIKey != encrypted || reloaded.AuthorizationOrigin != ProductionOrigin || reloaded.ProviderBaseURL != ProductionOrigin {
		t.Fatalf("persisted state after finalize = %+v, err=%v", reloaded, err)
	}
}

func TestDisconnectAndCatalogSyncUpdatePersistedBaseURL(t *testing.T) {
	t.Setenv(TestOriginEnv, "")
	dir := t.TempDir()
	store, err := workspace.NewProviderConfig(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.SaveLocalModelConfig([]byte(`{"channels":[{"id":"beeftv","name":"BeefTV","baseUrl":"https://beeftv.app","apiKey":"","credentialRef":"beeftv","enabled":true,"models":["seedance-2.0-fast"]}]}`)); err != nil {
		t.Fatal(err)
	}
	encrypted, err := encryptSecret(dir, "legacy-secret")
	if err != nil {
		t.Fatal(err)
	}
	if err := saveState(dir, persistedState{
		Status: StateConnected, EncryptedAPIKey: encrypted,
		AuthorizationOrigin: LegacyProductionOrigin, ProviderBaseURL: LegacyProductionOrigin,
		Acked: true, CatalogOK: true,
	}); err != nil {
		t.Fatal(err)
	}
	svc, err := New(Options{
		DataDir:  dir,
		Provider: store,
		HTTPClient: &http.Client{Transport: brandTransport(func(r *http.Request) (*http.Response, error) {
			return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{}`)), Header: make(http.Header)}, nil
		})},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()

	readBeefBaseURL := func() string {
		t.Helper()
		raw, readErr := store.ReadLocalModelConfig()
		if readErr != nil {
			t.Fatal(readErr)
		}
		var cfg map[string]any
		if unmarshalErr := json.Unmarshal(raw, &cfg); unmarshalErr != nil {
			t.Fatal(unmarshalErr)
		}
		channels, _ := cfg["channels"].([]any)
		ch := findChannel(channels, ChannelID)
		if ch == nil {
			t.Fatalf("missing beeftv channel in %s", raw)
		}
		base, _ := ch["baseUrl"].(string)
		return base
	}

	if _, err := svc.Disconnect(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := readBeefBaseURL(); got != ProductionOrigin {
		t.Fatalf("baseUrl after disconnect = %q, want %q", got, ProductionOrigin)
	}

	if _, _, err := applyCatalogSnapshot(store, LegacyProductionOrigin, []CatalogModel{{ID: "seedance-2.0-fast"}}, "", "42", ""); err != nil {
		t.Fatal(err)
	}
	if got := readBeefBaseURL(); got != LegacyProductionOrigin {
		t.Fatalf("baseUrl after legacy sync = %q, want %q", got, LegacyProductionOrigin)
	}

	if _, _, err := applyCatalogSnapshot(store, ProductionOrigin, []CatalogModel{{ID: "seedance-2.0-fast"}}, "42", "42", ""); err != nil {
		t.Fatal(err)
	}
	if got := readBeefBaseURL(); got != ProductionOrigin {
		t.Fatalf("baseUrl after production sync = %q, want %q", got, ProductionOrigin)
	}
}

func TestNotModifiedCatalogSyncRepairsPersistedLegacyBaseURL(t *testing.T) {
	t.Setenv(TestOriginEnv, "")
	dir := t.TempDir()
	store, err := workspace.NewProviderConfig(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.SaveLocalModelConfig([]byte(`{"channels":[{"id":"beeftv","name":"BeefTV","baseUrl":"https://beeftv.app","apiKey":"","credentialRef":"beeftv","enabled":true,"models":["seedance-2.0-fast"]}]}`)); err != nil {
		t.Fatal(err)
	}
	encrypted, err := encryptSecret(dir, "cn-secret")
	if err != nil {
		t.Fatal(err)
	}
	if err := saveState(dir, persistedState{
		Status: StateConnected, EncryptedAPIKey: encrypted,
		AuthorizationOrigin: ProductionOrigin, ProviderBaseURL: ProductionOrigin,
		Acked: true, CatalogOK: true, CatalogETag: `"etag-v1"`, CatalogClientVersion: "v2.6.2",
	}); err != nil {
		t.Fatal(err)
	}
	svc, err := New(Options{
		DataDir:       dir,
		Provider:      store,
		ClientVersion: "v2.6.2",
		HTTPClient: &http.Client{Transport: brandTransport(func(r *http.Request) (*http.Response, error) {
			if r.Header.Get("If-None-Match") != `"etag-v1"` {
				t.Fatalf("expected ETag header, got %q", r.Header.Get("If-None-Match"))
			}
			h := make(http.Header)
			h.Set("ETag", `"etag-v1"`)
			return &http.Response{StatusCode: http.StatusNotModified, Body: io.NopCloser(strings.NewReader("")), Header: h}, nil
		})},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()

	summary1, err := svc.SyncCatalogIfNeeded(context.Background(), CatalogSyncOptions{Force: true})
	if err != nil {
		t.Fatalf("304 sync failed: %v", err)
	}
	raw, err := store.ReadLocalModelConfig()
	if err != nil {
		t.Fatal(err)
	}
	var cfg map[string]any
	if err := json.Unmarshal(raw, &cfg); err != nil {
		t.Fatal(err)
	}
	ch := findChannel(cfg["channels"].([]any), ChannelID)
	if ch == nil || ch["baseUrl"] != ProductionOrigin {
		t.Fatalf("304 sync left stale baseUrl: %#v", ch)
	}
	summary2, err := svc.SyncCatalogIfNeeded(context.Background(), CatalogSyncOptions{Force: true})
	if err != nil {
		t.Fatalf("second 304 sync failed: %v", err)
	}
	if summary2.CatalogConfigRevision != summary1.CatalogConfigRevision {
		t.Fatalf("second 304 bumped catalogConfigRevision: %d -> %d", summary1.CatalogConfigRevision, summary2.CatalogConfigRevision)
	}
}

func TestBeefTVClientSurfacesCertificateTimeHint(t *testing.T) {
	t.Setenv(TestOriginEnv, "")
	tlsExpired := &url.Error{
		Op:  "Get",
		URL: "https://beeftv.cn/v1/models",
		Err: &tls.CertificateVerificationError{Err: x509.CertificateInvalidError{Reason: x509.Expired}},
	}
	failingClient := &http.Client{Transport: brandTransport(func(*http.Request) (*http.Response, error) {
		return nil, tlsExpired
	})}

	t.Run("device code start", func(t *testing.T) {
		svc, err := New(Options{DataDir: t.TempDir(), HTTPClient: failingClient})
		if err != nil {
			t.Fatal(err)
		}
		defer svc.Close()
		summary, err := svc.Start(context.Background())
		if err == nil || !strings.Contains(err.Error(), "系统日期或时间") || !strings.Contains(summary.ErrorReason, "系统日期或时间") {
			t.Fatalf("Start() = summary:%+v err:%v", summary, err)
		}
	})

	t.Run("catalog and balance refresh", func(t *testing.T) {
		dir := t.TempDir()
		store, err := workspace.NewProviderConfig(dir)
		if err != nil {
			t.Fatal(err)
		}
		encrypted, err := encryptSecret(dir, "secret")
		if err != nil {
			t.Fatal(err)
		}
		if err := saveState(dir, persistedState{
			Status: StateConnected, EncryptedAPIKey: encrypted,
			AuthorizationOrigin: ProductionOrigin, ProviderBaseURL: ProductionOrigin,
			Acked: true, CatalogOK: true,
		}); err != nil {
			t.Fatal(err)
		}
		svc, err := New(Options{DataDir: dir, Provider: store, HTTPClient: failingClient})
		if err != nil {
			t.Fatal(err)
		}
		defer svc.Close()
		if _, err := svc.RefreshCatalog(context.Background()); err == nil || !strings.Contains(err.Error(), "系统日期或时间") {
			t.Fatalf("RefreshCatalog() err = %v", err)
		}
		if _, err := svc.RefreshBalance(context.Background()); err == nil || !strings.Contains(err.Error(), "系统日期或时间") {
			t.Fatalf("RefreshBalance() err = %v", err)
		}
	})
}
