package modelcatalog

import (
	"slices"
	"testing"
)

func TestResolveAssistantChannelModelPropagatesInputModalities(t *testing.T) {
	snapshot := AssistantConfigSnapshot{
		AssistantModel: "beeftv::qwen3.8-omni-flash",
		Channels: []AssistantChannel{
			{
				ID:      "beeftv",
				Name:    "BeefTV",
				BaseURL: "https://beeftv.cn/v1",
				APIKey:  "sk-test",
				Enabled: true,
				Models:  []string{"qwen3.8-omni-flash", "minimax-m4", "deepseek-v4-pro"},
				ModelProfiles: []AssistantModelProfile{
					{Model: "qwen3.8-omni-flash", Capability: "text", Protocol: "chat-completion", InputModalities: []string{"text", "image", "audio", "video"}},
					{Model: "minimax-m4", Capability: "text", Protocol: "chat-completion", InputModalities: []string{"text", "image", "video"}},
					{Model: "deepseek-v4-pro", Capability: "text", Protocol: "chat-completion", InputModalities: []string{"text"}},
				},
			},
		},
	}

	omni, reason := ResolveAssistantChannelModel(snapshot, "beeftv::qwen3.8-omni-flash", nil)
	if reason != "" || !slices.Equal(omni.InputModalities, []string{"text", "image", "audio", "video"}) {
		t.Fatalf("omni provider=%+v reason=%q", omni, reason)
	}

	m4, reason := ResolveAssistantChannelModel(snapshot, "beeftv::minimax-m4", nil)
	if reason != "" || !slices.Equal(m4.InputModalities, []string{"text", "image", "video"}) {
		t.Fatalf("m4 provider=%+v reason=%q", m4, reason)
	}

	pro, reason := ResolveAssistantChannelModel(snapshot, "beeftv::deepseek-v4-pro", nil)
	if reason != "" || !slices.Equal(pro.InputModalities, []string{"text"}) {
		t.Fatalf("pro provider=%+v reason=%q", pro, reason)
	}

	// Fingerprint must change when InputModalities change so agent-host restarts cleanly.
	withVideo := pro
	withVideo.InputModalities = []string{"text", "image", "video"}
	if pro.Fingerprint() == withVideo.Fingerprint() {
		t.Fatalf("expected fingerprint to change when InputModalities change")
	}
}
