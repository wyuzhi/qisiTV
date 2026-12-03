package assistantmcp

import (
	"fmt"
	"net/netip"
	"net/url"
	"os"
	"sort"
	"strings"
	"unicode"
	"unicode/utf8"

	"infinite-canvas/backend/internal/kernel"
	"infinite-canvas/backend/internal/outbound"
)

// NormalizeApprovalPolicy normalizes and validates an MCP approval policy value.
func NormalizeApprovalPolicy(raw string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", ApprovalPolicyAskWrites:
		return ApprovalPolicyAskWrites, nil
	case ApprovalPolicyAskAll:
		return ApprovalPolicyAskAll, nil
	case ApprovalPolicyTrust:
		return ApprovalPolicyTrust, nil
	default:
		return "", kernel.BadAuthRequest("MCP 确认策略只支持 ask_writes、ask_all 或 trust")
	}
}

// ValidateServerConfig validates syntax, limits, and static SSRF guardrails
// without performing live DNS lookups so offline config saves always succeed.
func ValidateServerConfig(cfg *ServerConfig) error {
	if cfg == nil {
		return kernel.BadAuthRequest("MCP 配置不能为空")
	}
	cfg.Name = strings.TrimSpace(cfg.Name)
	if !serverNamePattern.MatchString(cfg.Name) {
		return kernel.BadAuthRequest("MCP 服务名称只支持字母、数字、下划线和连字符，且需以字母或数字开头（最多 64 位）")
	}
	cfg.Description = strings.TrimSpace(cfg.Description)
	if utf8.RuneCountInString(cfg.Description) > maxDescriptionRunes {
		return kernel.BadAuthRequest(fmt.Sprintf("MCP 服务说明不能超过 %d 个字符", maxDescriptionRunes))
	}
	for _, r := range cfg.Description {
		if unicode.IsControl(r) {
			return kernel.BadAuthRequest("MCP 服务说明不能包含控制字符")
		}
	}
	policy, err := NormalizeApprovalPolicy(cfg.ApprovalPolicy)
	if err != nil {
		return err
	}
	cfg.ApprovalPolicy = policy
	readOnlyTools, err := normalizeReadOnlyTools(cfg.ReadOnlyTools)
	if err != nil {
		return err
	}
	cfg.ReadOnlyTools = readOnlyTools
	cfg.Transport = strings.ToLower(strings.TrimSpace(cfg.Transport))
	if cfg.Transport == "streamable-http" {
		cfg.Transport = "http"
	}
	if cfg.TimeoutSec == 0 {
		cfg.TimeoutSec = defaultTimeoutSec
	}
	if cfg.TimeoutSec < minTimeoutSec || cfg.TimeoutSec > maxTimeoutSec {
		return kernel.BadAuthRequest(fmt.Sprintf("超时时间需在 %d 到 %d 秒之间", minTimeoutSec, maxTimeoutSec))
	}

	switch cfg.Transport {
	case "stdio":
		cfg.Command = strings.TrimSpace(cfg.Command)
		if cfg.Command == "" {
			return kernel.BadAuthRequest("本地命令（command）不能为空")
		}
		if len(cfg.Command) > maxCommandBytes || strings.ContainsAny(cfg.Command, "\x00\r\n") {
			return kernel.BadAuthRequest("本地命令格式无效或过长")
		}
		if len(cfg.Args) > maxArgsCount {
			return kernel.BadAuthRequest(fmt.Sprintf("命令参数最多支持 %d 项", maxArgsCount))
		}
		for _, arg := range cfg.Args {
			if len(arg) > maxArgBytes || strings.ContainsRune(arg, '\x00') {
				return kernel.BadAuthRequest("命令参数格式无效或过长")
			}
		}
		cfg.Cwd = strings.TrimSpace(cfg.Cwd)
		if len(cfg.Cwd) > maxCwdBytes || strings.ContainsAny(cfg.Cwd, "\x00\r\n") {
			return kernel.BadAuthRequest("工作目录路径无效")
		}
		if len(cfg.Env) > maxEnvEntries {
			return kernel.BadAuthRequest(fmt.Sprintf("环境变量最多支持 %d 项", maxEnvEntries))
		}
		for k, v := range cfg.Env {
			if !envKeyPattern.MatchString(k) {
				return kernel.BadAuthRequest("环境变量名称无效：" + k)
			}
			if strings.HasPrefix(strings.ToUpper(k), "BEEFTV_AGENT_") {
				return kernel.BadAuthRequest("环境变量 " + k + " 由系统保留，不允许配置")
			}
			if len(v) > maxEnvValueBytes || strings.ContainsRune(v, '\x00') {
				return kernel.BadAuthRequest("环境变量值无效或过长：" + k)
			}
		}
		return nil

	case "http":
		if err := validateHTTPURL(cfg.URL); err != nil {
			return err
		}
		if err := validateHTTPHeaders(cfg.Headers); err != nil {
			return err
		}
		return nil

	default:
		return kernel.BadAuthRequest("传输方式只支持 stdio（本地命令）或 http（Streamable HTTP）")
	}
}

func validateHTTPURL(raw string) error {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 4096 {
		return kernel.BadAuthRequest("MCP 服务地址无效或过长")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || !parsed.IsAbs() || parsed.Hostname() == "" {
		return kernel.BadAuthRequest("请填写完整的 http:// 或 https:// MCP 地址")
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "https" && scheme != "http" {
		return kernel.BadAuthRequest("MCP 地址只支持 http/https")
	}
	if parsed.User != nil {
		return kernel.BadAuthRequest("MCP 地址不允许内嵌账号密码，请改用自定义请求头")
	}
	if parsed.Fragment != "" {
		return kernel.BadAuthRequest("MCP 地址不允许包含 # 片段")
	}
	host := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(parsed.Hostname())), ".")
	allowPrivate := allowPrivateMCPUpstreams() || outbound.AllowedPrivateUpstreamHost(host)
	if scheme == "http" && !allowPrivate {
		return kernel.BadAuthRequest("当前环境要求远程 MCP 使用 HTTPS（或配置可信私网白名单）")
	}
	if !allowPrivate && (host == "localhost" || strings.HasSuffix(host, ".localhost")) {
		return kernel.BadAuthRequest("当前环境禁止访问本机 MCP 地址")
	}
	if addr, parseErr := netip.ParseAddr(host); parseErr == nil {
		addr = addr.Unmap()
		if addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast() || addr.IsUnspecified() || addr.IsMulticast() || zeroNetPrefix.Contains(addr) {
			return kernel.BadAuthRequest("不允许访问链路本地、未指定或组播地址")
		}
		if !allowPrivate && (addr.IsLoopback() || addr.IsPrivate() || cgnatPrefix.Contains(addr)) {
			return kernel.BadAuthRequest("当前环境禁止访问本机或内网 MCP 地址")
		}
	}
	return nil
}

func validateHTTPHeaders(headers map[string]string) error {
	if len(headers) > maxHeaderEntries {
		return kernel.BadAuthRequest(fmt.Sprintf("请求头最多支持 %d 项", maxHeaderEntries))
	}
	total := 0
	for k, v := range headers {
		name := strings.TrimSpace(k)
		if name == "" || len(name) > maxHeaderNameBytes || !validHeaderName(name) {
			return kernel.BadAuthRequest("请求头名称无效：" + k)
		}
		lower := strings.ToLower(name)
		if blockedMCPHeader(lower) {
			return kernel.BadAuthRequest("请求头 " + name + " 由系统管理，不允许自定义")
		}
		if len(v) > maxHeaderValBytes || !validHeaderValue(v) {
			return kernel.BadAuthRequest("请求头值仅支持标准 ASCII 可见字符：" + name)
		}
		total += len(name) + len(v)
		if total > maxHeaderTotal {
			return kernel.BadAuthRequest("请求头总大小不能超过 16KB")
		}
	}
	return nil
}

func blockedMCPHeader(lower string) bool {
	switch lower {
	case "host", "content-length", "transfer-encoding", "connection", "proxy-connection",
		"keep-alive", "te", "trailer", "upgrade", "proxy-authorization",
		"x-beeftv-agent-token", "x-desktop-token", "x-beeftv-owner", "x-beeftv-ui-session":
		return true
	}
	return strings.HasPrefix(lower, "x-canvas-") || strings.HasPrefix(lower, "x-beeftv-")
}

func validHeaderName(name string) bool {
	for i := 0; i < len(name); i++ {
		c := name[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || strings.ContainsRune("!#$%&'*+-.^_`|~", rune(c)) {
			continue
		}
		return false
	}
	return true
}

func validHeaderValue(value string) bool {
	for i := 0; i < len(value); i++ {
		c := value[i]
		if c == '\t' || (c >= 32 && c <= 126) {
			continue
		}
		return false
	}
	return true
}

func allowPrivateMCPUpstreams() bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS"))) {
	case "0", "false", "no":
		return false
	default:
		return true
	}
}

func normalizeReadOnlyTools(raw []string) ([]string, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	seen := make(map[string]struct{}, len(raw))
	out := make([]string, 0, len(raw))
	for _, entry := range raw {
		name := strings.TrimSpace(entry)
		if name == "" || len(name) > maxReadOnlyToolBytes {
			return nil, kernel.BadAuthRequest("只读工具白名单名称不能为空且不能超过 128 字节")
		}
		for _, r := range name {
			if unicode.IsControl(r) || unicode.IsSpace(r) {
				return nil, kernel.BadAuthRequest("只读工具白名单名称不能包含空白或控制字符：" + name)
			}
		}
		if _, dup := seen[name]; dup {
			continue
		}
		seen[name] = struct{}{}
		out = append(out, name)
	}
	if len(out) > maxReadOnlyTools {
		return nil, kernel.BadAuthRequest(fmt.Sprintf("只读工具白名单最多支持 %d 项", maxReadOnlyTools))
	}
	sort.Strings(out)
	return out, nil
}
