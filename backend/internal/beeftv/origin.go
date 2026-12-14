package beeftv

import (
	"encoding/json"
	"fmt"
	"infinite-canvas/backend/internal/channelurl"
	"infinite-canvas/backend/internal/outbound"
	"net"
	"net/url"
	"os"
	"strings"
)

const (
	ProductionOrigin       = channelurl.BeefTVProductionOrigin
	LegacyProductionOrigin = channelurl.BeefTVLegacyOrigin
	PreviewLocalHost       = "enterprise.localhost"
	ClientID               = "beeftv-enterprise-v1"
	ClientScope            = "inference"
	CredentialRef          = "beeftv"
	ChannelID              = "beeftv"
	TestOriginEnv          = "BEEFTV_ENTERPRISE_TEST_ORIGIN"
	WalletPath             = "/console/topup"
)

// CanonicalOrigin defaults to BeefTV (beeftv.cn), accepts the legacy beeftv.app
// production origin for existing connections, or an explicit loopback test origin.
func CanonicalOrigin(explicit string) (string, error) {
	candidate := strings.TrimRight(strings.TrimSpace(explicit), "/")
	if candidate == "" {
		candidate = strings.TrimRight(strings.TrimSpace(os.Getenv(TestOriginEnv)), "/")
	}
	if candidate == "" {
		return ProductionOrigin, nil
	}
	if official, ok := channelurl.CanonicalBeefTVOrigin(candidate); ok {
		return official, nil
	}
	origin, err := parseSafeTestOrigin(candidate)
	if err != nil {
		return "", err
	}
	return origin, nil
}

func parseSafeTestOrigin(raw string) (string, error) {
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return "", fmt.Errorf("测试企业源地址无效")
	}
	if parsed.User != nil || parsed.Opaque != "" || strings.Trim(parsed.Path, "/") != "" || parsed.RawQuery != "" || parsed.Fragment != "" {
		return "", fmt.Errorf("测试企业源地址只能是企业预览源")
	}
	if parsed.Scheme != "http" && parsed.Scheme != "https" {
		return "", fmt.Errorf("测试企业源地址只支持 HTTP 或 HTTPS")
	}
	host := parsed.Hostname()
	if !isSafeTestHost(host) {
		return "", fmt.Errorf("测试企业源地址只允许 enterprise.localhost 或 loopback")
	}
	return parsed.Scheme + "://" + parsed.Host, nil
}

func isSafeTestHost(host string) bool {
	host = strings.ToLower(strings.TrimSpace(host))
	if host == PreviewLocalHost {
		return true
	}
	return isLoopbackHost(host)
}

func isLoopbackHost(host string) bool {
	switch strings.ToLower(strings.TrimSpace(host)) {
	case "localhost", "127.0.0.1", "::1":
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func ProviderBaseURL(origin string) string {
	return strings.TrimRight(strings.TrimSpace(origin), "/")
}

func TokenBaseURL(origin string) string {
	return ProviderBaseURL(origin) + "/v1"
}

// WalletOrigin canonicalizes legacy beeftv.app connections to the official
// beeftv.cn console while preserving loopback/custom test origins.
func WalletOrigin(origin string) string {
	base := ProviderBaseURL(origin)
	if strings.EqualFold(base, LegacyProductionOrigin) {
		return ProductionOrigin
	}
	return base
}

func WalletURL(origin string) string {
	return WalletOrigin(origin) + WalletPath
}

func ValidateReturnedBaseURL(origin, baseURL string) error {
	normalized := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if normalized != TokenBaseURL(origin) {
		return fmt.Errorf("企业接口返回的服务地址无效")
	}
	return nil
}

func ValidateVerificationURL(origin, raw string) (*url.URL, error) {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return nil, fmt.Errorf("授权地址无效")
	}
	if parsed.User != nil {
		return nil, fmt.Errorf("授权地址无效")
	}
	if !strings.EqualFold(parsed.Scheme+"://"+parsed.Host, origin) {
		return nil, fmt.Errorf("授权地址不属于当前企业源")
	}
	path := parsed.EscapedPath()
	if path != "/desktop-auth" && !strings.HasPrefix(path, "/desktop-auth/") {
		return nil, fmt.Errorf("授权地址不在允许的确认页")
	}
	return parsed, nil
}

func ValidateWalletURL(origin, raw string) (*url.URL, error) {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return nil, fmt.Errorf("钱包地址无效")
	}
	if parsed.User != nil {
		return nil, fmt.Errorf("钱包地址无效")
	}
	if !strings.EqualFold(parsed.Scheme+"://"+parsed.Host, WalletOrigin(origin)) {
		return nil, fmt.Errorf("钱包地址不属于当前企业源")
	}
	if parsed.EscapedPath() != WalletPath || parsed.RawQuery != "" || parsed.Fragment != "" {
		return nil, fmt.Errorf("钱包地址不在允许的充值页")
	}
	return parsed, nil
}

func IsManagedChannel(channelID, credentialRef, _ string) bool {
	return strings.TrimSpace(credentialRef) == CredentialRef || strings.TrimSpace(channelID) == ChannelID
}

// WithTeamHeader attaches or strips X-BeefTV-Team-ID on outbound headers for
// managed official channels. Non-managed / BYOK channels are returned unchanged.
func WithTeamHeader(headers []outbound.OutboundHeader, channelID, baseURL, teamID string) []outbound.OutboundHeader {
	if !IsManagedChannel(channelID, "", baseURL) {
		return headers
	}
	out := make([]outbound.OutboundHeader, 0, len(headers)+1)
	for _, h := range headers {
		if strings.EqualFold(strings.TrimSpace(h.Name), TeamIDHeader) {
			continue
		}
		out = append(out, h)
	}
	if trimmed := strings.TrimSpace(teamID); trimmed != "" {
		out = append(out, outbound.OutboundHeader{Name: TeamIDHeader, Value: trimmed})
	}
	return out
}

func IsManagedTaskInput(inputJSON string) bool {
	var input struct {
		Config struct {
			CredentialRef string `json:"credentialRef"`
			ChannelID     string `json:"channelId"`
		} `json:"config"`
	}
	return json.Unmarshal([]byte(inputJSON), &input) == nil &&
		IsManagedChannel(input.Config.ChannelID, input.Config.CredentialRef, "")
}

func UsesManagedMediaProtocolInput(inputJSON string) bool {
	var input struct {
		Config struct {
			CredentialRef        string `json:"credentialRef"`
			ChannelID            string `json:"channelId"`
			MediaProtocolVersion string `json:"mediaProtocolVersion"`
		} `json:"config"`
	}
	if json.Unmarshal([]byte(inputJSON), &input) != nil {
		return false
	}
	return IsManagedChannel(input.Config.ChannelID, input.Config.CredentialRef, "") ||
		strings.TrimSpace(input.Config.MediaProtocolVersion) == MediaProtocolVersion
}

func ManagedTaskAccountID(inputJSON string) string {
	var input struct {
		Config struct {
			ManagedAccountID string `json:"managedAccountId"`
		} `json:"config"`
	}
	if json.Unmarshal([]byte(inputJSON), &input) != nil {
		return ""
	}
	return strings.TrimSpace(input.Config.ManagedAccountID)
}

func ManagedTaskAccountEmail(inputJSON string) string {
	var input struct {
		Config struct {
			ManagedAccountEmail string `json:"managedAccountEmail"`
		} `json:"config"`
	}
	if json.Unmarshal([]byte(inputJSON), &input) != nil {
		return ""
	}
	return strings.TrimSpace(input.Config.ManagedAccountEmail)
}

// IsManagedBaseURL reports whether baseURL targets BeefTV's official managed
// host (beeftv.cn / *.beeftv.cn, legacy beeftv.app / *.beeftv.app, preview
// localhost, or configured test origin).
func IsManagedBaseURL(baseURL string) bool {
	trimmed := strings.TrimSpace(baseURL)
	if trimmed == "" {
		return false
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Host == "" {
		return false
	}
	host := strings.ToLower(strings.TrimSpace(parsed.Hostname()))
	if host == "" {
		return false
	}
	if channelurl.IsBeefTVManagedDomain(host) || host == PreviewLocalHost {
		return true
	}
	if rawTestOrigin := strings.TrimSpace(os.Getenv(TestOriginEnv)); rawTestOrigin != "" {
		if testOrigin, err := parseSafeTestOrigin(rawTestOrigin); err == nil {
			if testParsed, err := url.Parse(testOrigin); err == nil && strings.EqualFold(parsed.Scheme+"://"+parsed.Host, testParsed.Scheme+"://"+testParsed.Host) {
				return true
			}
		}
	}
	return false
}
