package beeftv

import (
	"testing"

	"infinite-canvas/backend/internal/localcrypto"
)

func TestManagedSearchCredentialAppendsV1BasePath(t *testing.T) {
	dataDir := t.TempDir()
	enc, err := localcrypto.Encrypt(dataDir, "sk-managed-test-token")
	if err != nil {
		t.Fatalf("Encrypt: %v", err)
	}
	svc := &Service{
		dataDir: dataDir,
		state: persistedState{
			Status:              StateConnected,
			AuthorizationOrigin: "https://beeftv.cn",
			ProviderBaseURL:     "https://beeftv.cn",
			EncryptedAPIKey:     enc,
		},
	}
	baseURL, token, err := svc.ManagedSearchCredential()
	if err != nil {
		t.Fatalf("ManagedSearchCredential: %v", err)
	}
	if baseURL != "https://beeftv.cn/v1" {
		t.Fatalf("baseURL = %q, want https://beeftv.cn/v1", baseURL)
	}
	if token != "sk-managed-test-token" {
		t.Fatalf("unexpected token")
	}
}
