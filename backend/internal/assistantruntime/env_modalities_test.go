package assistantruntime

import (
	"slices"
	"strings"
	"testing"

	"infinite-canvas/backend/internal/assistant"
)

func TestBuildEnvPropagatesInputModalities(t *testing.T) {
	host := New(Options{})
	env, _ := host.buildEnvWithProxyFingerprint(assistant.Provider{
		Model:           "minimax-m4",
		BaseURL:         "https://beeftv.cn/v1",
		APIKey:          "sk-test",
		Protocol:        "chat-completion",
		InputModalities: []string{"text", "image", "video"},
	}, childPin{Port: 18500, Nonce: "n1"})

	found := ""
	for _, entry := range env {
		if strings.HasPrefix(entry, "BEEFTV_AGENT_INPUT_MODALITIES=") {
			found = strings.TrimPrefix(entry, "BEEFTV_AGENT_INPUT_MODALITIES=")
		}
	}
	if found != "text,image,video" {
		t.Fatalf("BEEFTV_AGENT_INPUT_MODALITIES=%q, want text,image,video", found)
	}

	t.Setenv("BEEFTV_AGENT_INPUT_MODALITIES", "text,image,audio,video")
	emptyEnv, _ := host.buildEnvWithProxyFingerprint(assistant.Provider{
		Model:    "deepseek-v4-pro",
		BaseURL:  "https://beeftv.cn/v1",
		APIKey:   "sk-test",
		Protocol: "chat-completion",
	}, childPin{Port: 18500, Nonce: "n2"})
	emptyFound := "MISSING"
	for _, entry := range emptyEnv {
		if strings.HasPrefix(entry, "BEEFTV_AGENT_INPUT_MODALITIES=") {
			emptyFound = strings.TrimPrefix(entry, "BEEFTV_AGENT_INPUT_MODALITIES=")
		}
	}
	if emptyFound != "" {
		t.Fatalf("inherited BEEFTV_AGENT_INPUT_MODALITIES leaked as %q, want empty", emptyFound)
	}

	t.Setenv("BEEFTV_AGENT_BASE_URL", "https://beeftv.cn/v1")
	t.Setenv("BEEFTV_AGENT_API_KEY", "sk-test")
	t.Setenv("BEEFTV_AGENT_MODEL", "qwen3.8-omni-flash")
	t.Setenv("BEEFTV_AGENT_INPUT_MODALITIES", "text, vision, audio/wav, video/mp4, bogus, text")
	resolved, reason := ResolveProvider(nil)
	if reason != "" || !slices.Equal(resolved.InputModalities, []string{"text", "image", "audio", "video"}) {
		t.Fatalf("resolved=%+v reason=%q", resolved, reason)
	}
}
