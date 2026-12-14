package modelcatalog

import (
	"slices"
	"testing"

	"qisitv/backend/internal/assistant"
)

func TestParseChannelModelCatalogExtractsReasoningEfforts(t *testing.T) {
	raw := []byte(`{
		"object": "list",
		"data": [
			{
				"id": "deepseek-v4-pro",
				"supported_endpoint_types": ["openai"],
				"input_modalities": ["text"],
				"supports_reasoning_effort": true,
				"reasoning_effort": "low",
				"reasoning_efforts": [
					{"id": "none", "value": "none", "label": "关闭", "default": false},
					{"id": "minimal", "value": "minimal", "label": "极简", "default": false},
					{"id": "low", "value": "low", "label": "轻量", "default": true},
					{"id": "medium", "value": "medium", "label": "标准", "default": false},
					{"id": "high", "value": "high", "label": "深度", "default": false}
				]
			},
			{
				"id": "glm-5.3-flash",
				"supported_endpoint_types": ["openai"],
				"reasoning_efforts": ["high", "low", "minimal", "medium", "unknown"]
			},
			{
				"id": "custom-off-alias",
				"supported_endpoint_types": ["openai"],
				"reasoningEfforts": ["off", "high"]
			}
		]
	}`)

	items, err := ParseChannelModelCatalog(raw, "openai")
	if err != nil {
		t.Fatalf("ParseChannelModelCatalog failed: %v", err)
	}
	byID := map[string]ChannelModelCatalogItem{}
	for _, item := range items {
		byID[item.ID] = item
	}

	wantDS := []string{"none", "minimal", "low", "medium", "high"}
	if !slices.Equal(byID["deepseek-v4-pro"].ReasoningEfforts, wantDS) {
		t.Fatalf("deepseek-v4-pro efforts = %v, want %v", byID["deepseek-v4-pro"].ReasoningEfforts, wantDS)
	}
	wantGLM := []string{"minimal", "low", "medium", "high"}
	if !slices.Equal(byID["glm-5.3-flash"].ReasoningEfforts, wantGLM) {
		t.Fatalf("glm-5.3-flash efforts = %v, want %v", byID["glm-5.3-flash"].ReasoningEfforts, wantGLM)
	}
	wantAlias := []string{"none", "high"}
	if !slices.Equal(byID["custom-off-alias"].ReasoningEfforts, wantAlias) {
		t.Fatalf("custom-off-alias efforts = %v, want %v", byID["custom-off-alias"].ReasoningEfforts, wantAlias)
	}
}

func TestResolveAssistantChannelModelPropagatesReasoningEffortsAndFingerprint(t *testing.T) {
	snapshot := AssistantConfigSnapshot{
		Channels: []AssistantChannel{
			{
				ID:      "beeftv",
				Name:    "BeefTV",
				BaseURL: "https://beeftv.cn/v1",
				APIKey:  "sk-test",
				Enabled: true,
				Models:  []string{"deepseek-v4-pro", "glm-5.3-flash"},
				ModelProfiles: []AssistantModelProfile{
					{
						Model:            "deepseek-v4-pro",
						Capability:       "text",
						Protocol:         "chat-completion",
						ReasoningEfforts: []string{"off", "minimal", "low", "medium", "high"},
					},
					{
						Model:            "glm-5.3-flash",
						Capability:       "text",
						Protocol:         "chat-completion",
						ReasoningEfforts: []string{"minimal", "low", "medium", "high"},
					},
				},
			},
		},
	}

	pro, reason := ResolveAssistantChannelModel(snapshot, "beeftv::deepseek-v4-pro", nil)
	if reason != "" {
		t.Fatalf("unexpected reason: %s", reason)
	}
	wantPro := []string{"none", "minimal", "low", "medium", "high"}
	if !slices.Equal(pro.ReasoningEfforts, wantPro) {
		t.Fatalf("pro ReasoningEfforts = %v, want %v", pro.ReasoningEfforts, wantPro)
	}

	withoutEfforts := assistant.Provider{
		ChannelID: pro.ChannelID, Model: pro.Model, BaseURL: pro.BaseURL,
		Protocol: pro.Protocol, APIKey: pro.APIKey,
	}
	if pro.Fingerprint() == withoutEfforts.Fingerprint() {
		t.Fatalf("Provider.Fingerprint() must change when ReasoningEfforts changes")
	}

	glm, reason := ResolveAssistantChannelModel(snapshot, "beeftv::glm-5.3-flash", nil)
	if reason != "" {
		t.Fatalf("unexpected reason: %s", reason)
	}
	wantGLM := []string{"minimal", "low", "medium", "high"}
	if !slices.Equal(glm.ReasoningEfforts, wantGLM) {
		t.Fatalf("glm ReasoningEfforts = %v, want %v", glm.ReasoningEfforts, wantGLM)
	}
}
