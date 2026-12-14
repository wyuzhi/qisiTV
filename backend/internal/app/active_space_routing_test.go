package app

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"infinite-canvas/backend/internal/beeftv"
	cw "infinite-canvas/backend/internal/canvasworkflow"
	"infinite-canvas/backend/internal/generation"
	localtask "infinite-canvas/backend/internal/task"
	"infinite-canvas/backend/internal/workspace"
)

func TestActiveSpaceRoutesAssistantProviderTaskSecretsAndCustomRelay(t *testing.T) {
	var srvURL string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/oauth/device/code":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"device_code":      "dev-space-1",
				"user_code":        "SPCE-1234",
				"verification_uri": srvURL + "/desktop-auth",
				"expires_in":       600,
				"interval":         1,
			})
		case "/api/oauth/device/token":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"api_key":        "sk-managed-space-secret",
				"base_url":       srvURL + "/v1",
				"market":         "enterprise",
				"group":          "enterprise",
				"key_name":       "BeefTV - Test",
				"token_id":       11,
				"account":        map[string]any{"id": 7, "username": "sunny", "email": "sunny@beeftv.cn"},
				"balance_cny":    "50.00",
				"quota_per_unit": 500000,
				"teams": []any{
					map[string]any{
						"team": map[string]any{
							"id":               "team_prod_99",
							"name":             "短剧二组",
							"status":           "active",
							"pool_has_balance": true,
							"balance_cny":      "300.00",
						},
						"my_role": "owner",
						"my_member": map[string]any{
							"role":   "owner",
							"status": "active",
						},
					},
				},
			})
		case "/api/oauth/device/complete":
			_ = json.NewEncoder(w).Encode(map[string]any{"success": true})
		case "/v1/beeftv/connection":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"market":         "enterprise",
				"account":        map[string]any{"id": 7, "username": "sunny", "email": "sunny@beeftv.cn"},
				"token_id":       11,
				"balance_cny":    "50.00",
				"quota_per_unit": 500000,
				"teams": []any{
					map[string]any{
						"team": map[string]any{
							"id":               "team_prod_99",
							"name":             "短剧二组",
							"status":           "active",
							"pool_has_balance": true,
							"balance_cny":      "300.00",
						},
						"my_role": "owner",
						"my_member": map[string]any{
							"role":   "owner",
							"status": "active",
						},
					},
				},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()
	srvURL = srv.URL

	dataDir := t.TempDir()
	providerCfg, err := workspace.NewProviderConfig(dataDir)
	if err != nil {
		t.Fatalf("NewProviderConfig: %v", err)
	}
	beef, err := beeftv.New(beeftv.Options{
		DataDir:    dataDir,
		Origin:     srv.URL,
		HTTPClient: srv.Client(),
		OpenURL:    func(string) error { return nil },
		Sleep:      func(time.Duration) {},
		Provider:   providerCfg,
		FetchCatalog: func(_, _ string) ([]beeftv.CatalogModel, error) {
			return []beeftv.CatalogModel{
				{
					ID:                     "deepseek-chat",
					DisplayName:            "DeepSeek Chat",
					ModelType:              "text",
					SupportedEndpointTypes: []string{"openai"},
				},
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("beeftv.New: %v", err)
	}
	defer beef.Close()

	if _, err := beef.Start(context.Background()); err != nil {
		t.Fatalf("beef.Start: %v", err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if beef.Status().State == beeftv.StateConnected {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if beef.Status().State != beeftv.StateConnected {
		t.Fatalf("expected connected state, got %+v", beef.Status())
	}
	if eff, _, err := providerCfg.LoadEffectiveModelConfig(); err == nil && eff.Config != nil {
		eff.Config["assistantModel"] = "beeftv::deepseek-chat"
		encoded, marshalErr := json.Marshal(eff.Config)
		if marshalErr != nil {
			t.Fatalf("Marshal: %v", marshalErr)
		}
		if err := providerCfg.SaveLocalModelConfig(encoded); err != nil {
			t.Fatalf("SaveLocalModelConfig: %v", err)
		}
	}

	svc := NewLocal(nil, dataDir)
	svc.SetBeefTV(beef)

	// 1. Personal space: assistant provider has NO team header, task secrets omit managedTeamId, custom relay has no teamId.
	pPersonal, err := svc.ResolveAssistantProvider()
	if err != nil {
		t.Fatalf("ResolveAssistantProvider(personal): %v", err)
	}
	for _, h := range pPersonal.Headers {
		if h.Name == beeftv.TeamIDHeader {
			t.Fatalf("personal space assistant provider must not include %s", beeftv.TeamIDHeader)
		}
	}
	resolvedPersonal, err := svc.resolveManagedBeefTVSecrets(map[string]any{
		"config": map[string]any{
			"credentialRef": beeftv.CredentialRef,
			"managedTeamId": "team_forged_client",
		},
	})
	if err != nil {
		t.Fatalf("resolveManagedBeefTVSecrets(personal): %v", err)
	}
	if got := resolvedPersonal["config"].(map[string]any)["managedTeamId"]; got != nil {
		t.Fatalf("client-forged managedTeamId must be stripped in personal space, got %v", got)
	}

	// 2. Switch to Studio Team Space -> assistant provider attaches X-BeefTV-Team-ID AND changes Fingerprint() so agent-host reloads!
	if _, err := beef.SetActiveSpace(context.Background(), "team_prod_99"); err != nil {
		t.Fatalf("SetActiveSpace(team): %v", err)
	}
	pTeam, err := svc.ResolveAssistantProvider()
	if err != nil {
		t.Fatalf("ResolveAssistantProvider(team): %v", err)
	}
	if pTeam.Fingerprint() == pPersonal.Fingerprint() {
		t.Fatalf("switching space must change assistant provider Fingerprint() so agent-host refreshes headers")
	}
	foundHeader := ""
	for _, h := range pTeam.Headers {
		if h.Name == beeftv.TeamIDHeader {
			foundHeader = h.Value
		}
	}
	if foundHeader != "team_prod_99" {
		t.Fatalf("expected %s=team_prod_99 on assistant provider, got %q", beeftv.TeamIDHeader, foundHeader)
	}

	// Task secrets snapshot managedTeamId = team_prod_99.
	resolvedTeam, err := svc.resolveManagedBeefTVSecrets(map[string]any{
		"config": map[string]any{
			"credentialRef": beeftv.CredentialRef,
			"managedTeamId": "team_other_forged",
		},
	})
	if err != nil {
		t.Fatalf("resolveManagedBeefTVSecrets(team): %v", err)
	}
	if got := resolvedTeam["config"].(map[string]any)["managedTeamId"]; got != "team_prod_99" {
		t.Fatalf("expected snapshotted managedTeamId=team_prod_99, got %v", got)
	}

	// Custom relay resolves managed credential + activeTeamID (both empty key and explicit managed key),
	// while explicit manual BYOK key stays untouched.
	managedKey, relayTeamID, isManaged, err := generation.ResolveCustomRelayCredential(srv.URL+"/v1/chat/completions", "", beef, svc.ReadLocalModelConfig)
	if err != nil || managedKey != "sk-managed-space-secret" || relayTeamID != "team_prod_99" || !isManaged {
		t.Fatalf("managed custom relay expected team_prod_99, got key=%q team=%q managed=%v err=%v", managedKey, relayTeamID, isManaged, err)
	}
	explicitManagedKey, explicitTeamID, explicitManaged, err := generation.ResolveCustomRelayCredential(srv.URL+"/v1/chat/completions", "sk-managed-space-secret", beef, svc.ReadLocalModelConfig)
	if err != nil || explicitManagedKey != "sk-managed-space-secret" || explicitTeamID != "team_prod_99" || !explicitManaged {
		t.Fatalf("explicit managed key must also carry active team routing: key=%q team=%q managed=%v err=%v", explicitManagedKey, explicitTeamID, explicitManaged, err)
	}
	manualKey, manualTeamID, manualManaged, err := generation.ResolveCustomRelayCredential(srv.URL+"/v1/chat/completions", "sk-byok-manual", beef, svc.ReadLocalModelConfig)
	if err != nil || manualKey != "sk-byok-manual" || manualTeamID != "" || manualManaged {
		t.Fatalf("manual BYOK key must never receive managed team routing: key=%q team=%q managed=%v err=%v", manualKey, manualTeamID, manualManaged, err)
	}

	// Canvas workflow retry RefreshCredentials writes managedTeamId when in Team Space,
	// clears it when back in Personal Space, and changes CredentialFingerprint across switches.
	wfInput := map[string]any{"config": map[string]any{"credentialRef": beeftv.CredentialRef}}
	if err := cw.RefreshCredentials(svc.compileHost(), wfInput, "@beeftv"); err != nil {
		t.Fatalf("RefreshCredentials(team): %v", err)
	}
	if got := wfInput["config"].(map[string]any)["managedTeamId"]; got != "team_prod_99" {
		t.Fatalf("RefreshCredentials(team) managedTeamId = %v, want team_prod_99", got)
	}
	fpTeam := cw.CredentialFingerprint(wfInput)

	// Cloud Whisper transcription client also carries X-BeefTV-Team-ID in Team Space.
	if got := svc.taskDependencies().ActiveManagedTeamID(); got != "team_prod_99" {
		t.Fatalf("taskDependencies().ActiveManagedTeamID() = %q, want team_prod_99", got)
	}
	tClient, err := localtask.ResolveTranscriptionClient(context.Background(), beef, "whisper-1")
	if err != nil && !strings.Contains(err.Error(), "不支持音视频转写") {
		t.Fatalf("unexpected ResolveTranscriptionClient err: %v", err)
	}
	_ = tClient

	// Switch back to Personal Space -> RefreshCredentials strips managedTeamId & changes fingerprint!
	if _, err := beef.SetActiveSpace(context.Background(), ""); err != nil {
		t.Fatalf("SetActiveSpace(personal): %v", err)
	}
	if err := cw.RefreshCredentials(svc.compileHost(), wfInput, "@beeftv"); err != nil {
		t.Fatalf("RefreshCredentials(personal): %v", err)
	}
	if _, exists := wfInput["config"].(map[string]any)["managedTeamId"]; exists {
		t.Fatalf("RefreshCredentials(personal) must remove managedTeamId, got %v", wfInput["config"])
	}
	if fpPersonal := cw.CredentialFingerprint(wfInput); fpPersonal == fpTeam {
		t.Fatalf("switching team -> personal must change CredentialFingerprint so frozen-team retries unblock")
	}

	// Team billing / frozen member errors preserve team reason on both ClassifyHTTP (upload 402 & member limit 403)
	// and ClassifyError (*beeftv.MediaTaskError 403).
	f402 := generation.ClassifyHTTP(http.StatusPaymentRequired, "402 Payment Required", `{"error":{"code":"insufficient_user_quota","message":"当前团队共享余额不足或已达到个人团队消费限额，请联系团队管理员或切回个人空间"}}`)
	if !strings.Contains(f402.Reason, "当前团队共享余额不足") {
		t.Fatalf("ClassifyHTTP 402 lost team reason: %+v", f402)
	}
	fLimit := generation.ClassifyHTTP(http.StatusForbidden, "403 Forbidden", `{"error":{"code":"team_member_limit_exceeded","message":"已达到你在当前团队的消费限额（个人剩余限额 ¥5.00）"}}`)
	if !strings.Contains(fLimit.Reason, "消费限额") || !strings.Contains(fLimit.Action, "切回个人空间") {
		t.Fatalf("ClassifyHTTP member limit lost team reason/action: %+v", fLimit)
	}
	fMissing := generation.ClassifyHTTP(http.StatusForbidden, "403 Forbidden", `{"error":{"code":"access_denied","message":"团队空间不存在或已解散"}}`)
	if !strings.Contains(fMissing.Reason, "团队空间不存在") {
		t.Fatalf("ClassifyHTTP missing team lost reason: %+v", fMissing)
	}
	f403 := generation.ClassifyError(&beeftv.MediaTaskError{Code: "access_denied", Message: "你的团队成员权限已被冻结，请联系团队管理员"})
	if !strings.Contains(f403.Reason, "团队成员权限已被冻结") {
		t.Fatalf("ClassifyError 403 lost team reason: %+v", f403)
	}
}
