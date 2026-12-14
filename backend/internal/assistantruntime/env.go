package assistantruntime

import (
	"encoding/json"
	"os"
	"strconv"
	"strings"

	"qisitv/backend/internal/assistant"
	"qisitv/backend/internal/channelurl"
	"qisitv/backend/internal/desktopnet"
)

type childPin struct {
	Port       int
	Nonce      string
	ListenFD   string
	ListenPipe string
	OpsPipe    string
	Lifetime   bool
	OpsURL     string
	DesktopTok string
}

func (h *Host) proxyFingerprint(provider assistant.Provider) string {
	return desktopnet.NodeProxyFingerprint(filterInheritedEnv(h.environ()), channelurl.CleanBase(provider.BaseURL))
}

func (h *Host) buildEnvWithProxyFingerprint(provider assistant.Provider, pin childPin) ([]string, string) {
	env := desktopnet.NodeProxyEnvironment(filterInheritedEnv(h.environ()), channelurl.CleanBase(provider.BaseURL))
	proxyFingerprint := desktopnet.NodeProxyFingerprintFromEnv(env)
	set := func(key, value string) {
		env = setEnvValue(env, key, value)
	}
	set("BEEFTV_AGENT_DATA_DIR", h.dataDir())
	set("BEEFTV_AGENT_MODEL", provider.Model)
	set("BEEFTV_AGENT_BASE_URL", hostBaseURL(provider.BaseURL, provider.Protocol))
	set("BEEFTV_AGENT_API", hostAPI(provider.Protocol))
	set("BEEFTV_OPS_URL", opsBaseURL(pin.OpsURL, h.backendAddr()))
	set("BEEFTV_AGENT_HOST_TOKEN", h.hostToken())
	set("BEEFTV_AGENT_DESKTOP_TOKEN", pin.DesktopTok)
	set("BEEFTV_AGENT_API_KEY", provider.APIKey)
	if len(provider.Headers) > 0 {
		if encoded, err := json.Marshal(provider.Headers); err == nil {
			set("BEEFTV_AGENT_HEADERS", string(encoded))
		} else {
			set("BEEFTV_AGENT_HEADERS", "")
		}
	} else {
		set("BEEFTV_AGENT_HEADERS", "")
	}
	if provider.ContextWindow > 0 {
		set("BEEFTV_AGENT_CONTEXT_WINDOW", strconv.Itoa(provider.ContextWindow))
	}
	if provider.MaxTokens > 0 {
		set("BEEFTV_AGENT_MAX_TOKENS", strconv.Itoa(provider.MaxTokens))
	}
	if len(provider.InputModalities) > 0 {
		set("BEEFTV_AGENT_INPUT_MODALITIES", strings.Join(provider.InputModalities, ","))
	} else {
		set("BEEFTV_AGENT_INPUT_MODALITIES", "")
	}
	if len(provider.ReasoningEfforts) > 0 {
		set("BEEFTV_AGENT_REASONING_EFFORTS", strings.Join(provider.ReasoningEfforts, ","))
	} else {
		set("BEEFTV_AGENT_REASONING_EFFORTS", "")
	}
	if pin.Port > 0 {
		set("BEEFTV_AGENT_PORT", strconv.Itoa(pin.Port))
	} else {
		set("BEEFTV_AGENT_PORT", "")
	}
	set("BEEFTV_AGENT_INSTANCE_NONCE", pin.Nonce)
	set("BEEFTV_AGENT_LISTEN_FD", pin.ListenFD)
	set("BEEFTV_AGENT_PIPE", strings.TrimSpace(pin.ListenPipe))
	set("BEEFTV_OPS_PIPE", strings.TrimSpace(pin.OpsPipe))
	if pin.Lifetime {
		set("BEEFTV_AGENT_LIFETIME_STDIN", "1")
	} else {
		set("BEEFTV_AGENT_LIFETIME_STDIN", "")
	}
	set("BEEFTV_OWNER_TOKEN", "")
	set("BEEFTV_AGENT_HOST_URL", "")
	return env, proxyFingerprint
}

func filterInheritedEnv(inherited []string) []string {
	out := make([]string, 0, len(inherited))
	for _, entry := range inherited {
		key, _, found := strings.Cut(entry, "=")
		if !found {
			continue
		}
		if stripInheritedKey(key) {
			continue
		}
		out = append(out, entry)
	}
	return out
}

func stripInheritedKey(key string) bool {
	upper := strings.ToUpper(strings.TrimSpace(key))
	switch upper {
	case "BEEFTV_OWNER_TOKEN", "BEEFTV_OPS_URL", "BEEFTV_OPS_PIPE", "BEEFTV_AGENT_HOST_URL":
		return true
	case "OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENAI_API_BASE", "OPENAI_ORG_ID", "OPENAI_ORGANIZATION":
		return true
	case "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN":
		return true
	case "GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY":
		return true
	case "AZURE_OPENAI_API_KEY", "AZURE_OPENAI_ENDPOINT":
		return true
	case "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN":
		return true
	case "XAI_API_KEY", "GROQ_API_KEY", "MISTRAL_API_KEY", "TOGETHER_API_KEY",
		"FIREWORKS_API_KEY", "DEEPSEEK_API_KEY", "COHERE_API_KEY", "PERPLEXITY_API_KEY",
		"CLAUDE_API_KEY", "NPM_TOKEN", "NODE_AUTH_TOKEN":
		return true
	}
	if strings.HasPrefix(upper, "BEEFTV_AGENT_") {
		return !agentTunableKey(upper)
	}
	return false
}

// agentTunableKey is a non-authority child setting (timeouts, budgets, origin).
// Credentials, listen identity, model, and ops URL are never tunables.
func agentTunableKey(upper string) bool {
	switch upper {
	case "BEEFTV_AGENT_MAX_TOKENS", "BEEFTV_AGENT_CONTEXT_WINDOW",
		"BEEFTV_AGENT_TURN_TIMEOUT_MS", "BEEFTV_AGENT_MAX_REQUESTS_PER_TURN",
		"BEEFTV_AGENT_MAX_TOOL_STEPS_PER_TURN", "BEEFTV_AGENT_TOTAL_REQUEST_BUDGET",
		"BEEFTV_AGENT_ALLOWED_ORIGIN", "BEEFTV_AGENT_READ_ONLY",
		"BEEFTV_AGENT_MAX_REQUESTS", "BEEFTV_AGENT_THINKING",
		"BEEFTV_AGENT_CACHE_RETENTION":
		return true
	}
	return false
}

func setEnvValue(env []string, key, value string) []string {
	prefix := key + "="
	kept := make([]string, 0, len(env)+1)
	for _, entry := range env {
		if strings.HasPrefix(entry, prefix) {
			continue
		}
		kept = append(kept, entry)
	}
	return append(kept, key+"="+value)
}

// hostAPI 把渠道协议映射成 pi-ai 的 API 适配器名；宿主按它构造模型定义。
func hostAPI(protocol string) string {
	switch protocol {
	case "claude-api", "anthropic-messages", "claude-messages":
		return "anthropic-messages"
	case "responses", "openai-response", "openai-responses":
		return "openai-responses"
	case "gemini-generate-content", "google-gemini-generate-content":
		return "google-generative-ai"
	default:
		return "openai-completions"
	}
}

// hostBaseURL 按适配器约定整理接口地址：
// OpenAI 兼容 SDK 会在 baseURL 后直接拼 /chat/completions 或 /responses，所以 baseURL 要带好版本前缀；
// 版本前缀与生成任务共用 channelurl 的判断（/v1、/api/v3、/v4 等原样保留，没写版本才补 /v1），
// 助手和生成任务对同一渠道打到同一个地址。Anthropic SDK 自己拼 /v1/messages，所以要去掉 /v1。
// Gemini SDK 直接在 baseURL 后拼 /models/{model}:streamGenerateContent，因此统一补齐到 /v1beta（末尾带 # 则保留原路径）。
func hostBaseURL(baseURL, protocol string) string {
	clean := channelurl.CleanBase(baseURL)
	if clean == "" {
		return ""
	}
	if hostAPI(protocol) == "anthropic-messages" {
		if channelurl.IsRawBase(baseURL) {
			return clean + "#"
		}
		return strings.TrimSuffix(clean, "/v1")
	}
	if hostAPI(protocol) == "google-generative-ai" {
		return strings.TrimSuffix(channelurl.Join(channelurl.NormalizeBase(baseURL), "/v1beta/models", "/v1beta"), "/models")
	}
	endpoint := "/chat/completions"
	if hostAPI(protocol) == "openai-responses" {
		endpoint = "/responses"
	}
	return strings.TrimSuffix(channelurl.Join(channelurl.NormalizeBase(baseURL), endpoint, "/v1"), endpoint)
}

// opsBaseURL 规范化操作层基址：显式传入的（真实监听地址/请求地址）优先，
// 没有时退回环境变量推导，保证既有部署方式不被打断。
func opsBaseURL(explicit, backendAddr string) string {
	trimmed := strings.TrimRight(strings.TrimSpace(explicit), "/")
	if trimmed == "" {
		return "http://127.0.0.1:" + strconv.Itoa(backendPort(backendAddr)) + "/api"
	}
	if !strings.HasSuffix(trimmed, "/api") {
		trimmed += "/api"
	}
	return trimmed
}

func backendPort(backendAddr string) int {
	if value := strings.TrimSpace(backendAddr); value != "" {
		if idx := strings.LastIndex(value, ":"); idx >= 0 {
			if port, err := strconv.Atoi(value[idx+1:]); err == nil {
				return port
			}
		}
	}
	return 8080
}

func (h *Host) environ() []string {
	if h != nil && h.opts.Environ != nil {
		return append([]string{}, h.opts.Environ()...)
	}
	return os.Environ()
}

func (h *Host) backendAddr() string {
	if h != nil && h.opts.BackendAddr != nil {
		return h.opts.BackendAddr()
	}
	return os.Getenv("CANVAS_BACKEND_ADDR")
}

func (h *Host) hostToken() string {
	if h != nil && h.opts.HostToken != nil {
		return strings.TrimSpace(h.opts.HostToken())
	}
	return ReadHostToken(h.dataDir())
}
