package generation

import (
	"net/url"
	"strings"

	"qisitv/backend/internal/channelurl"
	"qisitv/backend/internal/model"
)

func APIURL(baseURL string, path string) string {
	return channelurl.Join(baseURL, path, "/v1")
}

func ChannelAPIURL(baseURL string, path string) string {
	return APIURL(baseURL, path)
}

// ChannelAPIURLForProtocol 把协议默认版本收敛在传输边界：Gemini 默认 v1beta，
// OpenAI 兼容协议默认 v1；baseURL 或 path 中显式出现的版本始终优先。
func ChannelAPIURLForProtocol(baseURL string, path string, interfaceType model.ChannelInterfaceType) string {
	if interfaceType == model.ChannelInterfaceAgnesVideo && strings.HasPrefix(strings.TrimSpace(path), "/agnesapi") {
		base, err := url.Parse(channelurl.CleanBase(baseURL))
		requestPath, pathErr := url.Parse(strings.TrimSpace(path))
		if err == nil && pathErr == nil && base.Scheme != "" && base.Host != "" && strings.HasPrefix(requestPath.Path, "/") {
			base.Path = requestPath.Path
			base.RawPath = requestPath.RawPath
			base.RawQuery = requestPath.RawQuery
			base.Fragment = ""
			return base.String()
		}
	}
	defaultPrefix := "/v1"
	if interfaceType == model.ChannelInterfaceGeminiVeo || interfaceType == model.ChannelInterfaceGeminiImage {
		defaultPrefix = "/v1beta"
	}
	return channelurl.Join(baseURL, path, defaultPrefix)
}

func GeminiURL(baseURL string, path string) string {
	return channelurl.Join(baseURL, path, "/v1beta")
}

// 文本接口格式在 Base URL 后拼的路径。文本任务、Agent 请求和设置页展示的地址都从这里取。
const (
	ChatCompletionsPath = "/chat/completions"
	ResponsesPath       = "/responses"
	MessagesPath        = "/messages"
)

// TextRequestURL 是文本任务按接口格式实际请求的地址；不是这三种文本接口格式时返回空串。
func TextRequestURL(baseURL string, interfaceType model.ChannelInterfaceType) string {
	path := ""
	switch interfaceType {
	case model.ChannelInterfaceChatCompletion:
		path = ChatCompletionsPath
	case model.ChannelInterfaceOpenAIResponse:
		path = ResponsesPath
	case model.ChannelInterfaceClaudeAPI:
		path = MessagesPath
	}
	if path == "" || channelurl.CleanBase(baseURL) == "" {
		return ""
	}
	return APIURL(baseURL, path)
}

// ChannelCatalogURL 是读取渠道模型目录时请求的地址。
func ChannelCatalogURL(baseURL, apiFormat string) string {
	if apiFormat == "likeai" {
		return channelurl.Join(baseURL, likeAICatalogPath, "")
	}
	if apiFormat == "gemini" {
		if channelurl.IsRawBase(baseURL) {
			return GeminiURL(baseURL, "/models")
		}
		if !strings.HasSuffix(strings.ToLower(baseURL), "/v1beta") {
			baseURL += "/v1beta"
		}
		return baseURL + "/models"
	}
	return APIURL(baseURL, "/models")
}

// CatalogCandidate 表示读取渠道模型目录时按顺序尝试的候选请求地址与鉴权方式。
type CatalogCandidate struct {
	URL      string
	AuthMode string // "openai" | "anthropic" | "gemini"
}

// ChannelCatalogCandidates 返回读取模型目录时的候选路径列表：
// 首项始终为 ChannelCatalogURL，保证常规服务 1 次请求命中；未用 `#` 锁定原路径且基础地址
// 未显式带版本段时，依次补充常见兼容目录地址（/models、去后缀 root 路径与 /v1beta/models）。
func ChannelCatalogCandidates(baseURL, apiFormat string) []CatalogCandidate {
	primaryAuth := "openai"
	if apiFormat == "gemini" {
		primaryAuth = "gemini"
	}
	primaryURL := ChannelCatalogURL(baseURL, apiFormat)
	candidates := []CatalogCandidate{{URL: primaryURL, AuthMode: primaryAuth}}
	if channelurl.IsRawBase(baseURL) {
		return candidates
	}
	clean := channelurl.CleanBase(baseURL)
	if clean == "" {
		return candidates
	}
	add := func(target, authMode string) {
		if target == "" {
			return
		}
		for _, existing := range candidates {
			if existing.URL == target && existing.AuthMode == authMode {
				return
			}
		}
		candidates = append(candidates, CatalogCandidate{URL: target, AuthMode: authMode})
	}
	if apiFormat == "gemini" {
		add(clean+"/models", "gemini")
		return candidates
	}
	if channelurl.BasePrefix(clean) != "" {
		return candidates
	}
	add(clean+"/models", "openai")
	lowerClean := strings.ToLower(clean)
	for _, suffix := range []string{"/api/anthropic", "/apps/anthropic", "/anthropic", "/api"} {
		if strings.HasSuffix(lowerClean, suffix) {
			root := strings.TrimRight(clean[:len(clean)-len(suffix)], "/")
			if parsed, err := url.Parse(root); err == nil && (parsed.Scheme == "http" || parsed.Scheme == "https") && parsed.Host != "" {
				add(root+"/v1/models", "openai")
				add(root+"/models", "openai")
			}
			break
		}
	}
	add(clean+"/v1beta/models", "gemini")
	return candidates
}

func ProviderDownloadURL(baseURL string, rawURL string) string {
	base, baseErr := url.Parse(channelurl.CleanBase(baseURL))
	target, targetErr := url.Parse(strings.TrimSpace(rawURL))
	// A completed task may return a root-relative authenticated media endpoint.
	// Resolve only a single-slash path, never a scheme-relative external host or
	// an arbitrary status string, and leave network validation to the transport.
	if baseErr == nil && targetErr == nil && base.Host != "" && base.User == nil && (base.Scheme == "https" || base.Scheme == "http") && target.Scheme == "" && target.Host == "" && strings.HasPrefix(target.Path, "/") && !strings.HasPrefix(strings.TrimSpace(rawURL), "//") && target.Fragment == "" && !strings.Contains(target.Path, "\\") {
		return base.ResolveReference(target).String()
	}
	if baseErr != nil || targetErr != nil || !strings.EqualFold(base.Scheme, "https") || !strings.EqualFold(target.Scheme, "https") {
		return rawURL
	}
	if isBeefTVHost(base.Hostname()) && isBeefTVHost(target.Hostname()) {
		target.Scheme = base.Scheme
		target.Host = base.Host
		return target.String()
	}
	return rawURL
}

func isBeefTVHost(host string) bool {
	return channelurl.IsBeefTVHost(host)
}

func SameProviderOrigin(baseURL string, rawURL string) bool {
	base, baseErr := url.Parse(channelurl.CleanBase(baseURL))
	target, targetErr := url.Parse(strings.TrimSpace(rawURL))
	if baseErr != nil || targetErr != nil || base.Scheme == "" || base.Host == "" || target.Scheme == "" || target.Host == "" {
		return false
	}
	return strings.EqualFold(base.Scheme, target.Scheme) && strings.EqualFold(base.Host, target.Host)
}
