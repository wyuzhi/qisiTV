package assistantruntime

import (
	"errors"
	"os"
	"strings"

	"qisitv/backend/internal/assistant"
	"qisitv/backend/internal/channelurl"
)

// ProviderService 是宿主解析模型/凭据时需要的窄端口；*app.Service 满足该接口。
type ProviderService interface {
	DataDir() string
	ResolveAssistantProvider() (assistant.Provider, error)
}

// ResolveProvider 允许显式环境变量覆盖渠道解析（开发与受控测试路径）。
// 实际渠道选择算法仍由 app 拥有，通过 resolve 注入。
//
// 失败时返回的 reason 直接就是 /assistant/status 契约里的机器可读原因。
func ResolveProvider(resolve func() (assistant.Provider, error)) (assistant.Provider, string) {
	override := assistant.Provider{
		BaseURL:  strings.TrimSpace(os.Getenv("BEEFTV_AGENT_BASE_URL")),
		APIKey:   strings.TrimSpace(os.Getenv("BEEFTV_AGENT_API_KEY")),
		Model:    strings.TrimSpace(os.Getenv("BEEFTV_AGENT_MODEL")),
		Protocol: strings.TrimSpace(os.Getenv("BEEFTV_AGENT_PROTOCOL")),
	}
	if rawModalities := strings.TrimSpace(os.Getenv("BEEFTV_AGENT_INPUT_MODALITIES")); rawModalities != "" {
		override.InputModalities = normalizeEnvInputModalities(rawModalities)
	}
	if rawEfforts := strings.TrimSpace(os.Getenv("BEEFTV_AGENT_REASONING_EFFORTS")); rawEfforts != "" {
		override.ReasoningEfforts = normalizeEnvReasoningEfforts(rawEfforts)
	}
	if override.BaseURL != "" && override.APIKey != "" && override.Model != "" {
		if override.Protocol == "" {
			override.Protocol = "chat-completion"
		}
		override.ChannelID = "env"
		override.ChannelName = "环境变量"
		override.ModelKey = override.Model
		if channelurl.IsPlaintextLikeAI(override.BaseURL) {
			return assistant.Provider{}, assistant.ReasonModelNotConfigured
		}
		return override, ""
	}
	if resolve == nil {
		return assistant.Provider{}, assistant.ReasonModelNotConfigured
	}
	provider, err := resolve()
	if err != nil {
		var unavailable *assistant.UnavailableError
		if errors.As(err, &unavailable) {
			return assistant.Provider{}, unavailable.Reason
		}
		return assistant.Provider{}, assistant.ReasonModelNotConfigured
	}
	if channelurl.IsPlaintextLikeAI(provider.BaseURL) {
		return assistant.Provider{}, assistant.ReasonModelNotConfigured
	}
	return provider, ""
}

func normalizeEnvInputModalities(raw string) []string {
	var out []string
	seen := make(map[string]struct{}, 4)
	for _, item := range strings.Split(raw, ",") {
		val := strings.ToLower(strings.TrimSpace(item))
		switch {
		case val == "vision" || strings.HasPrefix(val, "image/"):
			val = "image"
		case strings.HasPrefix(val, "video/"):
			val = "video"
		case strings.HasPrefix(val, "audio/"):
			val = "audio"
		}
		switch val {
		case "text", "image", "video", "audio":
			if _, ok := seen[val]; ok {
				continue
			}
			seen[val] = struct{}{}
			out = append(out, val)
		}
	}
	return out
}

func normalizeEnvReasoningEfforts(raw string) []string {
	canonical := []string{"none", "minimal", "low", "medium", "high", "xhigh", "max"}
	present := make(map[string]bool, len(canonical))
	for _, item := range strings.Split(raw, ",") {
		val := strings.ToLower(strings.TrimSpace(item))
		switch val {
		case "off", "disabled", "none":
			present["none"] = true
		case "minimal", "low", "medium", "high", "xhigh", "max":
			present[val] = true
		}
	}
	if len(present) == 0 {
		return nil
	}
	out := make([]string, 0, len(present))
	for _, effort := range canonical {
		if present[effort] {
			out = append(out, effort)
		}
	}
	return out
}

func (h *Host) ResolveProvider() (assistant.Provider, string) {
	if h != nil && h.opts.ResolveProvider != nil {
		return h.opts.ResolveProvider()
	}
	return ResolveProvider(nil)
}
