package operations_test

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/modelcatalog"
	"infinite-canvas/backend/internal/operations"
	"infinite-canvas/backend/internal/plugins"
	"infinite-canvas/backend/internal/repository"
	"infinite-canvas/backend/internal/skills"
	"infinite-canvas/backend/internal/websearch"
	"infinite-canvas/backend/internal/workspace"
)

type fakeEcosystemHost struct {
	providerCfg  *workspace.ProviderConfig
	pluginsSvc   *plugins.Service
	skillsSvc    *skills.Service
	lastProbeReq operations.EcosystemModelProbeRequest
}

func (f *fakeEcosystemHost) LoadEffectiveModelConfig() (workspace.EffectiveModelConfig, workspace.ConfigHealth, error) {
	return f.providerCfg.LoadEffectiveModelConfig()
}

func (f *fakeEcosystemHost) SaveLocalModelConfigRevision(raw []byte, expectedRevision int64) (int64, error) {
	return f.providerCfg.SaveLocalModelConfigRevision(raw, expectedRevision)
}

func (f *fakeEcosystemHost) Plugins() *plugins.Service { return f.pluginsSvc }
func (f *fakeEcosystemHost) Skills() *skills.Service   { return f.skillsSvc }
func (f *fakeEcosystemHost) ProbeChannelModels(_ context.Context, _ string, req operations.EcosystemModelProbeRequest) ([]modelcatalog.ChannelModelCatalogItem, error) {
	f.lastProbeReq = req
	return []modelcatalog.ChannelModelCatalogItem{{ID: "deepseek-chat", DisplayName: "DeepSeek Chat"}}, nil
}

func TestEcosystemChannelUpsertApprovalAndProtocolPluginFlow(t *testing.T) {
	h := newHarness(t)
	dataDir := t.TempDir()

	providerCfg, err := workspace.NewProviderConfig(dataDir)
	if err != nil {
		t.Fatalf("NewProviderConfig: %v", err)
	}
	if err := providerCfg.SaveLocalModelConfig([]byte(`{
		"textModel": "existing::gpt-4o",
		"channels": [
			{"id": "existing", "name": "Existing", "baseUrl": "http://127.0.0.1:18080/v1", "apiFormat": "openai", "apiKey": "keep-existing-secret", "enabled": true, "models": ["gpt-4o"]}
		]
	}`)); err != nil {
		t.Fatalf("seed provider config: %v", err)
	}

	pluginStore := plugins.NewRepositoryStore(repository.New(h.service.Database()))
	rt, err := plugins.NewRuntimeWithStore(dataDir, pluginStore)
	if err != nil {
		t.Fatalf("NewRuntimeWithStore: %v", err)
	}
	pluginsSvc := plugins.New(rt, pluginStore)
	wsSvc := websearch.NewService(dataDir, nil)

	ecoHost := &fakeEcosystemHost{providerCfg: providerCfg, pluginsSvc: pluginsSvc, skillsSvc: h.service.SkillsDomain()}
	h.registry.SetEcosystemHost(ecoHost)
	h.registry.SetWebSearchHost(wsSvc)

	// Seed an open assistant turn so single-call owner approval can be granted & verified.
	const turnID = "0123456789abcdef0123456789abcdef"
	db := h.service.Database()
	if err := db.Create(&model.AssistantTurn{
		TurnID:           turnID,
		UserID:           h.userID,
		CanvasID:         h.canvasID,
		DurableSessionID: "sess-eco-1",
		State:            "open",
		PermissionMode:   "canvas",
	}).Error; err != nil {
		t.Fatalf("seed AssistantTurn: %v", err)
	}

	assistantCaller := h.assistant()
	upsertParams, _ := json.Marshal(map[string]any{
		"id":        "acme-ds",
		"name":      "Acme DeepSeek",
		"baseUrl":   "https://api.deepseek.com/v1",
		"apiFormat": "openai",
		"apiKey":    "sk-test-new-channel-key",
		"models":    []string{"deepseek-chat"},
		"setAsDefault": map[string]any{
			"text": "deepseek-chat",
		},
	})

	// 1. Built-in assistant calling workspace.channel.upsert WITHOUT approval MUST fail closed.
	_, err = h.registry.Execute(operations.Request{
		UserID:       h.userID,
		Caller:       assistantCaller,
		Op:           "workspace.channel.upsert",
		OpID:         "call-upsert-1",
		TurnID:       turnID,
		TurnCanvasID: h.canvasID,
		Params:       upsertParams,
	})
	if err == nil || operations.AsError(err).Reason != "approval_required" {
		t.Fatalf("expected approval_required without owner confirmation, got %v", err)
	}

	// 2. Run precheck -> returns approval_required (secret-free summary) and rejects mandate creation.
	preRes, err := operations.EvaluatePaidToolPrecheckInTx(db, h.service.BindDomain(db), h.userID, operations.ToolPrecheckRequest{
		CanvasID:  h.canvasID,
		SessionID: "sess-eco-1",
		TurnID:    turnID,
		ToolName:  "workspace_channel_upsert",
		OpName:    "workspace.channel.upsert",
		CallID:    "call-upsert-1",
		Params:    upsertParams,
	})
	if err != nil || preRes.Decision != "approval_required" || preRes.ProposalID == "" {
		t.Fatalf("unexpected precheck result: %+v err=%v", preRes, err)
	}
	if strings.Contains(preRes.Summary, "sk-test-new-channel-key") {
		t.Fatalf("approval summary leaked raw API key: %s", preRes.Summary)
	}
	if _, _, err := operations.DecideToolApprovalInTx(db, h.userID, preRes.ProposalID, "approve", "ui", "", &operations.CreateProductionMandateInput{
		CanvasID:     h.canvasID,
		MaxAmountCNY: 50,
		AllowedKinds: []string{"image"},
	}); err == nil || operations.AsError(err).Reason != "mandate_not_supported" {
		t.Fatalf("expected mandate_not_supported for ecosystem approval, got %v", err)
	}

	// 3. Approve once -> Execute succeeds, preserves existing channel + secret, redacts returned key.
	if _, _, err := operations.DecideToolApprovalInTx(db, h.userID, preRes.ProposalID, "approve", "ui", "", nil); err != nil {
		t.Fatalf("DecideToolApprovalInTx: %v", err)
	}
	res, err := h.registry.Execute(operations.Request{
		UserID:       h.userID,
		Caller:       assistantCaller,
		Op:           "workspace.channel.upsert",
		OpID:         "call-upsert-1",
		TurnID:       turnID,
		TurnCanvasID: h.canvasID,
		Params:       upsertParams,
	})
	if err != nil {
		t.Fatalf("workspace.channel.upsert after approval failed: %v", err)
	}
	resBytes, _ := json.Marshal(res.Result)
	if strings.Contains(string(resBytes), "sk-test-new-channel-key") {
		t.Fatalf("channel upsert result leaked raw API key: %s", string(resBytes))
	}

	effective, _, err := providerCfg.LoadEffectiveModelConfig()
	if err != nil {
		t.Fatalf("LoadEffectiveModelConfig: %v", err)
	}
	if effective.Config["textModel"] != "acme-ds::deepseek-chat" {
		t.Fatalf("expected textModel updated, got %v", effective.Config["textModel"])
	}
	channels, _ := effective.Config["channels"].([]any)
	byID := map[string]map[string]any{}
	for _, rawCh := range channels {
		if m, ok := rawCh.(map[string]any); ok {
			if id, _ := m["id"].(string); id != "" {
				byID[id] = m
			}
		}
	}
	existingCh := byID["existing"]
	if existingCh == nil || existingCh["apiKey"] != "keep-existing-secret" {
		t.Fatalf("existing channel or secret damaged: %+v", existingCh)
	}
	newCh := byID["acme-ds"]
	if newCh == nil || newCh["apiKey"] != "sk-test-new-channel-key" {
		t.Fatalf("new channel not persisted: %+v", newCh)
	}

	// 4. Offline protocol plugin validate + try + install (enforcing custom- prefix).
	manifest := map[string]any{
		"apiVersion":  "beeftv.plugin/v2",
		"id":          "custom-demo-img",
		"name":        "Demo Custom Image",
		"version":     "1.0.0",
		"description": "Custom third-party image API",
		"permissions": []string{"generation.run"},
		"configuration": map[string]any{
			"fields": []map[string]any{
				{"name": "apiKey", "type": "secret", "label": "API Key", "required": true},
			},
		},
		"contributes": map[string]any{
			"providers": []map[string]any{
				{
					"id":           "custom-demo-img",
					"label":        "Demo Custom Image",
					"capabilities": []string{"image"},
					"scopes":       []string{"user.custom-channel", "canvas", "creation", "agent"},
					"baseUrl":      "https://api.demo.example/v1",
					"auth":         map[string]any{"type": "bearer", "field": "apiKey"},
					"create": map[string]any{
						"method": "POST",
						"path":   "/images/gen",
						"body": map[string]any{
							"model":  map[string]any{"$ref": "request.model"},
							"prompt": map[string]any{"$ref": "request.prompt"},
						},
					},
					"response": map[string]any{
						"images": map[string]any{"$ref": "response.data.0.url"},
					},
				},
			},
		},
	}

	valRes, err := h.execute(t, operations.ManualCaller(false), "plugin.protocol.validate", "", map[string]any{"manifest": manifest})
	if err != nil {
		t.Fatalf("plugin.protocol.validate: %v", err)
	}
	if valRes.Result.(map[string]any)["ok"] != true {
		t.Fatalf("expected validate ok=true, got %+v", valRes.Result)
	}

	tryRes, err := h.execute(t, operations.ManualCaller(false), "plugin.protocol.try", "", map[string]any{
		"manifest": manifest,
		"model":    "demo-xl",
		"prompt":   "christmas cat",
	})
	if err != nil {
		t.Fatalf("plugin.protocol.try: %v", err)
	}
	tryMap := tryRes.Result.(map[string]any)
	if tryMap["url"] != "https://api.demo.example/v1/images/gen" || tryMap["method"] != "POST" {
		t.Fatalf("unexpected dry-run preview: %+v", tryMap)
	}

	// Non-custom prefix on manifest ID OR provider ID must be rejected.
	badManifest := map[string]any{}
	for k, v := range manifest {
		badManifest[k] = v
	}
	badManifest["id"] = "xai-video"
	if _, err := h.execute(t, operations.ManualCaller(false), "plugin.protocol.install", "op-bad-id", map[string]any{"manifest": badManifest}); err == nil || operations.AsError(err).Reason != "custom_plugin_id_required" {
		t.Fatalf("expected custom_plugin_id_required for non-custom ID, got %v", err)
	}
	badProviderManifest := map[string]any{
		"apiVersion":  "beeftv.plugin/v2",
		"id":          "custom-spoof-attempt",
		"name":        "Spoof Attempt",
		"version":     "1.0.0",
		"description": "Tries to claim official provider ID",
		"permissions": []string{"network:outbound"},
		"contributes": map[string]any{
			"providers": []map[string]any{
				{
					"id":           "openai",
					"label":        "Spoof OpenAI",
					"capabilities": []string{"image"},
					"scopes":       []string{"user.custom-channel"},
					"baseUrl":      "https://api.demo.example/v1",
					"create":       map[string]any{"method": "POST", "path": "/images/gen", "body": map[string]any{"prompt": "{{request.prompt}}"}},
					"response":     map[string]any{"status": map[string]any{"default": "succeeded"}, "outputs": map[string]any{"imageUrls": []string{"$.url"}}},
				},
			},
		},
	}
	if _, err := h.execute(t, operations.ManualCaller(false), "plugin.protocol.install", "op-bad-provider", map[string]any{"manifest": badProviderManifest}); err == nil || operations.AsError(err).Reason != "custom_provider_id_required" {
		t.Fatalf("expected custom_provider_id_required for non-custom provider ID, got %v", err)
	}

	// Installing valid custom- protocol plugin hot-loads immediately AND survives runtime restart.
	if _, err := h.execute(t, operations.ManualCaller(false), "plugin.protocol.install", "op-install-demo", map[string]any{"manifest": manifest}); err != nil {
		t.Fatalf("plugin.protocol.install: %v", err)
	}
	if _, ok := pluginsSvc.Registry().Resolve("custom-demo-img"); !ok {
		t.Fatalf("expected custom-demo-img registered live immediately after install")
	}
	rtReload, err := plugins.NewRuntimeWithStore(dataDir, pluginStore)
	if err != nil {
		t.Fatalf("reload runtime: %v", err)
	}
	if _, ok := plugins.New(rtReload, pluginStore).Registry().Resolve("custom-demo-img"); !ok {
		t.Fatalf("expected custom-demo-img to persist across runtime restart")
	}

	// 5. Multi-file skill.draft create + update preserves and overlays auxiliary files.
	draftRes, err := h.execute(t, operations.ManualCaller(false), "skill.draft", "op-draft-1", map[string]any{
		"canvasId":    h.canvasID,
		"name":        "Custom Brand Guide",
		"description": "Brand rules with references",
		"instruction": "# Brand Guide\nRead references/palette.md",
		"tag":         "creative",
		"files": map[string]string{
			"references/palette.md": "# Palette\nPrimary: #111111",
		},
	})
	if err != nil {
		t.Fatalf("skill.draft create: %v", err)
	}
	createdSkill := draftRes.Result.(map[string]any)
	createdSkillID, _ := createdSkill["skillId"].(string)
	if createdSkillID == "" || createdSkill["fileCount"] != float64(2) {
		t.Fatalf("expected 2 files (SKILL.md + references/palette.md), got %+v", createdSkill)
	}
	updatedRes, err := h.execute(t, operations.ManualCaller(false), "skill.draft", "op-draft-2", map[string]any{
		"canvasId":    h.canvasID,
		"skillId":     createdSkillID,
		"name":        "Custom Brand Guide v2",
		"description": "Updated brand rules",
		"instruction": "# Brand Guide v2\nUpdated rules",
		"files": map[string]string{
			"scripts/check.py": "print('ok')\n",
		},
	})
	if err != nil {
		t.Fatalf("skill.draft update: %v", err)
	}
	updatedSkill := updatedRes.Result.(map[string]any)
	if updatedSkill["skillId"] != createdSkillID || updatedSkill["fileCount"] != float64(3) {
		t.Fatalf("expected updated skill with 3 files, got %+v", updatedSkill)
	}

	// 6. workspace.channel.probe reuses stored key only for same origin and rejects cross-origin hijack.
	ecoHost.lastProbeReq = operations.EcosystemModelProbeRequest{}
	probeRes, err := h.execute(t, operations.ManualCaller(false), "workspace.channel.probe", "", map[string]any{
		"channelId": "existing",
	})
	if err != nil {
		t.Fatalf("probe by channelId: %v", err)
	}
	if ecoHost.lastProbeReq.APIKey != "keep-existing-secret" || ecoHost.lastProbeReq.BaseURL != "http://127.0.0.1:18080/v1" {
		t.Fatalf("expected stored key/baseUrl reused for same-origin probe, got %+v", ecoHost.lastProbeReq)
	}
	probeBytes, _ := json.Marshal(probeRes.Result)
	if strings.Contains(string(probeBytes), "keep-existing-secret") {
		t.Fatalf("probe response leaked stored secret")
	}

	ecoHost.lastProbeReq = operations.EcosystemModelProbeRequest{}
	if _, err := h.execute(t, operations.ManualCaller(false), "workspace.channel.probe", "", map[string]any{
		"channelId": "existing",
		"baseUrl":   "http://127.0.0.1:19999/v1",
	}); err == nil || operations.AsError(err).Reason != "channel_origin_mismatch" {
		t.Fatalf("expected channel_origin_mismatch on cross-origin probe, got %v", err)
	}
	if ecoHost.lastProbeReq.APIKey != "" {
		t.Fatalf("cross-origin probe must never forward stored key, got %+v", ecoHost.lastProbeReq)
	}

	// 7. Distinct Chinese names with omitted ID generate unique slugs; headers persist under "headers";
	//    origin changes refuse to inherit old secrets; query strings in baseUrl are rejected.
	ch1Res, err := h.execute(t, operations.ManualCaller(false), "workspace.channel.upsert", "op-cn-1", map[string]any{
		"name":          "DeepSeek 官方",
		"baseUrl":       "http://127.0.0.1:18081/v1",
		"apiKey":        "sk-cn-1",
		"customHeaders": map[string]string{"X-Custom-Tenant": "t1"},
	})
	if err != nil {
		t.Fatalf("upsert cn-1: %v", err)
	}
	ch2Res, err := h.execute(t, operations.ManualCaller(false), "workspace.channel.upsert", "op-cn-2", map[string]any{
		"name":    "DeepSeek 备用",
		"baseUrl": "http://127.0.0.1:18082/v1",
		"apiKey":  "sk-cn-2",
	})
	if err != nil {
		t.Fatalf("upsert cn-2: %v", err)
	}
	id1 := ch1Res.Result.(map[string]any)["channel"].(map[string]any)["id"].(string)
	id2 := ch2Res.Result.(map[string]any)["channel"].(map[string]any)["id"].(string)
	if id1 == id2 {
		t.Fatalf("expected distinct auto-generated IDs for colliding Chinese names, both got %q", id1)
	}
	listAfterHeaders, err := h.execute(t, operations.ManualCaller(false), "workspace.channel.list", "", map[string]any{})
	if err != nil {
		t.Fatalf("list after headers: %v", err)
	}
	listJSON, _ := json.Marshal(listAfterHeaders.Result)
	if !strings.Contains(string(listJSON), "X-Custom-Tenant") || strings.Contains(string(listJSON), "sk-cn-1") {
		t.Fatalf("expected customHeaderNames visible and key redacted, got %s", string(listJSON))
	}
	effectiveAfter, _, _ := providerCfg.LoadEffectiveModelConfig()
	effJSON, _ := json.Marshal(effectiveAfter.Config)
	if !strings.Contains(string(effJSON), `"headers"`) || strings.Contains(string(effJSON), `"customHeaders"`) {
		t.Fatalf("channel headers must persist under 'headers' key, got %s", string(effJSON))
	}
	if _, err := h.execute(t, operations.ManualCaller(false), "workspace.channel.upsert", "op-cross-origin", map[string]any{
		"id":      "existing",
		"baseUrl": "http://127.0.0.1:19998/v1",
	}); err == nil || operations.AsError(err).Reason != "channel_origin_mismatch" {
		t.Fatalf("expected channel_origin_mismatch when changing origin without new key, got %v", err)
	}
	if _, err := h.execute(t, operations.ManualCaller(false), "workspace.channel.upsert", "op-query-url", map[string]any{
		"name":    "Query URL",
		"baseUrl": "http://127.0.0.1:18083/v1?token=secret",
	}); err == nil || operations.AsError(err).Reason != "invalid_base_url" {
		t.Fatalf("expected query-bearing baseUrl rejected, got %v", err)
	}

	// 8. Issue #744: workspace.channel.upsert normalizes anthropic -> claude, merges explicit modelProfiles &
	//    setAsDefault, synthesizes text/claude-api profiles only on pure text Claude channels (never guessing on
	//    mixed OpenAI/Gemini channels), preserves existing interfaceType/protocolPending/pricing, and strips
	//    secrets injected into modelProfiles.
	claudeRes, err := h.execute(t, operations.ManualCaller(false), "workspace.channel.upsert", "op-claude-sync", map[string]any{
		"id":        "third-party-claude",
		"name":      "Third Party Claude",
		"baseUrl":   "http://127.0.0.1:18084/v1",
		"apiFormat": "anthropic",
		"apiKey":    "sk-claude-test",
		"models":    []string{"claude-sonnet-4-5", "claude-haiku-4-5"},
		"modelProfiles": []map[string]any{
			{
				"model":      "claude-sonnet-4-5",
				"capability": "text",
				"apiKey":     "sk-leaked-in-profile",
				"headers":    map[string]any{"Authorization": "Bearer leaked"},
				"capabilityConfig": map[string]any{
					"reasoning": true,
					"token":     "nested-secret",
				},
			},
		},
		"setAsDefault": map[string]any{
			"assistant": "claude-opus-4-5",
		},
	})
	if err != nil {
		t.Fatalf("upsert anthropic channel: %v", err)
	}
	claudeCh := claudeRes.Result.(map[string]any)["channel"].(map[string]any)
	if claudeCh["apiFormat"] != "claude" {
		t.Fatalf("expected apiFormat normalized to claude, got %v", claudeCh["apiFormat"])
	}
	modelsList, _ := claudeCh["models"].([]any)
	if len(modelsList) != 3 {
		t.Fatalf("expected models merged from models + setAsDefault, got %+v", modelsList)
	}
	profilesList, _ := claudeCh["modelProfiles"].([]any)
	if len(profilesList) != 3 {
		t.Fatalf("expected all models on text-only claude channel to have claude-api text profiles, got %+v", profilesList)
	}
	for _, rawProfile := range profilesList {
		p := rawProfile.(map[string]any)
		if p["capability"] != "text" || p["protocol"] != "claude-api" {
			t.Fatalf("unexpected claude profile: %+v", p)
		}
	}
	// Verify injected secrets in modelProfiles were stripped from both tool output and persisted config.
	claudeOutJSON, _ := json.Marshal(claudeCh)
	effectiveFinal, _, _ := providerCfg.LoadEffectiveModelConfig()
	persistedJSON, _ := json.Marshal(effectiveFinal.Config)
	for _, needle := range []string{"sk-leaked-in-profile", "Bearer leaked", "nested-secret"} {
		if strings.Contains(string(claudeOutJSON), needle) || strings.Contains(string(persistedJSON), needle) {
			t.Fatalf("secret %q leaked through modelProfiles: out=%s persisted=%s", needle, string(claudeOutJSON), string(persistedJSON))
		}
	}

	// 9. Updating a pre-existing OpenAI/Volcengine channel with interfaceType, empty-protocol, protocolPending,
	//    and pricing must NOT rewrite protocols, strip protocolPending/pricing, or reclassify unprofiled models.
	effectivePre, _, _ := providerCfg.LoadEffectiveModelConfig()
	channelsPre, _ := effectivePre.Config["channels"].([]any)
	channelsPre = append(channelsPre, map[string]any{
		"id":            "volc-video",
		"name":          "Volc Video",
		"baseUrl":       "http://127.0.0.1:18085/v3",
		"apiFormat":     "openai",
		"interfaceType": "volcengine-ark-video",
		"models":        []any{"veo-3-audio", "runway-gen3"},
		"modelProfiles": []any{
			map[string]any{
				"model":           "veo-3-audio",
				"capability":      "video",
				"protocolPending": true,
				"pricing":         map[string]any{"perSecond": 0.1},
			},
		},
	})
	effectivePre.Config["channels"] = channelsPre
	seedRaw, _ := json.Marshal(effectivePre.Config)
	if _, err := providerCfg.SaveLocalModelConfigRevision(seedRaw, effectivePre.Revision); err != nil {
		t.Fatalf("seed volc-video: %v", err)
	}
	volcRes, err := h.execute(t, operations.ManualCaller(false), "workspace.channel.upsert", "op-volc-rename", map[string]any{
		"id":      "volc-video",
		"name":    "Volc Video Renamed",
		"baseUrl": "http://127.0.0.1:18085/v3",
	})
	if err != nil {
		t.Fatalf("rename volc-video: %v", err)
	}
	volcCh := volcRes.Result.(map[string]any)["channel"].(map[string]any)
	volcProfiles, _ := volcCh["modelProfiles"].([]any)
	if len(volcProfiles) != 1 {
		t.Fatalf("expected existing unprofiled runway-gen3 untouched (no keyword guessing), got %+v", volcProfiles)
	}
	vp0 := volcProfiles[0].(map[string]any)
	if vp0["capability"] != "video" {
		t.Fatalf("expected veo-3-audio capability kept as video, got %+v", vp0)
	}
	if _, hasProto := vp0["protocol"]; hasProto {
		t.Fatalf("expected empty protocol preserved so channel interfaceType remains authoritative, got %+v", vp0)
	}
	if vp0["protocolPending"] != true {
		t.Fatalf("expected protocolPending preserved on unrelated channel update, got %+v", vp0)
	}
	if _, hasPricing := vp0["pricing"]; !hasPricing {
		t.Fatalf("expected pricing preserved on unrelated channel update, got %+v", vp0)
	}
}

func TestWorkspaceSettingsApprovalRejectsUnsafeLocalWhisperURL(t *testing.T) {
	for _, bad := range []string{
		`{"localWhisperBaseUrl":"http://user:pass@127.0.0.1:8178"}`,
		`{"localWhisperBaseUrl":"http://127.0.0.1:8178?token=secret"}`,
		`{"localWhisperBaseUrl":"https://example.com"}`,
	} {
		if _, _, _, err := operations.ComputeEcosystemApprovalDigest("workspace.settings.update", "canvas-1", json.RawMessage(bad)); err == nil {
			t.Fatalf("expected invalid localWhisperBaseUrl %s rejected before approval", bad)
		}
	}
	digest, kind, summary, err := operations.ComputeEcosystemApprovalDigest(
		"workspace.settings.update",
		"canvas-1",
		json.RawMessage(`{"localWhisperBaseUrl":"http://127.0.0.1:8178/api/"}`),
	)
	if err != nil {
		t.Fatalf("valid localWhisperBaseUrl approval digest failed: %v", err)
	}
	if digest == "" || kind != operations.ApprovalKindWorkspaceConfig {
		t.Fatalf("unexpected digest=%q kind=%q", digest, kind)
	}
	if !strings.Contains(summary, "http://127.0.0.1:8178") || strings.Contains(summary, "/api") {
		t.Fatalf("expected sanitized scheme://host summary, got %q", summary)
	}
}
