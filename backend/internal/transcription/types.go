package transcription

import (
	"context"
	"errors"
	"io"
	"net"
	"net/url"
	"os"
	"strings"
	"sync"
)

const BaseURLEnv = "CANVAS_WHISPER_BASE_URL"

const LocalWhisperUnconfiguredMessage = "未配置语音转写服务：请在字幕设置中选择可用的云端转写模型，或在「设置 → 通用设置 → 本地 Whisper 字幕服务」中填写本机 whisper.cpp 地址"

var (
	localWhisperProviderMu sync.RWMutex
	localWhisperProvider   func() string
)

// SetLocalWhisperBaseURLProvider binds the persisted workspace preference lookup
// for local whisper.cpp. Passing nil restores env-only lookup (useful in tests).
func SetLocalWhisperBaseURLProvider(fn func() string) {
	localWhisperProviderMu.Lock()
	localWhisperProvider = fn
	localWhisperProviderMu.Unlock()
}

// ValidateLocalWhisperBaseURL validates and normalizes a user-configured local
// whisper.cpp server URL. Only http/https endpoints on loopback or private LAN
// hosts are permitted (blocks cloud metadata / link-local / arbitrary public SSRF).
func ValidateLocalWhisperBaseURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return "", errors.New("本地 Whisper 地址格式无效，请填写如 http://127.0.0.1:8178 的地址")
	}
	scheme := strings.ToLower(strings.TrimSpace(parsed.Scheme))
	if scheme != "http" && scheme != "https" {
		return "", errors.New("本地 Whisper 地址仅支持 http:// 或 https://")
	}
	if parsed.User != nil {
		return "", errors.New("本地 Whisper 地址不能包含用户名或密码")
	}
	if parsed.RawQuery != "" || parsed.Fragment != "" {
		return "", errors.New("本地 Whisper 地址不能包含查询参数或锚点")
	}
	host := strings.ToLower(strings.TrimSpace(parsed.Hostname()))
	if host == "" {
		return "", errors.New("本地 Whisper 地址缺少主机名")
	}
	if !localWhisperPrivateUpstreamsAllowed() {
		return "", errors.New("当前部署已禁止访问本机或局域网转写服务")
	}
	if !isAllowedLocalWhisperHost(host) {
		return "", errors.New("本地 Whisper 仅允许填写本机（127.0.0.1 / localhost）或局域网地址")
	}
	parsed.Scheme = scheme
	parsed.Path = strings.TrimRight(parsed.Path, "/")
	return strings.TrimRight(parsed.String(), "/"), nil
}

func localWhisperPrivateUpstreamsAllowed() bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS"))) {
	case "0", "false", "no":
		return false
	default:
		return true
	}
}

func isValidLocalMDNSHost(host string) bool {
	if !strings.HasSuffix(host, ".local") {
		return false
	}
	prefix := strings.TrimSuffix(host, ".local")
	if prefix == "" || len(prefix) > 247 {
		return false
	}
	for _, label := range strings.Split(prefix, ".") {
		if len(label) == 0 || len(label) > 63 {
			return false
		}
		if label[0] == '-' || label[len(label)-1] == '-' {
			return false
		}
		for i := 0; i < len(label); i++ {
			ch := label[i]
			if (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch == '-' {
				continue
			}
			return false
		}
	}
	return true
}

func isAllowedLocalWhisperIP(ip net.IP) bool {
	if ip == nil {
		return false
	}
	if ip.IsUnspecified() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsMulticast() {
		return false
	}
	return ip.IsLoopback() || ip.IsPrivate()
}

func isAllowedLocalWhisperHost(host string) bool {
	if host == "localhost" || isValidLocalMDNSHost(host) {
		return true
	}
	return isAllowedLocalWhisperIP(net.ParseIP(host))
}

// ResolveLocalWhisperBaseURL returns the active local whisper.cpp base URL:
// persisted workspace setting takes precedence over CANVAS_WHISPER_BASE_URL.
func ResolveLocalWhisperBaseURL() string {
	localWhisperProviderMu.RLock()
	provider := localWhisperProvider
	localWhisperProviderMu.RUnlock()
	if provider != nil {
		if configured := strings.TrimSpace(provider()); configured != "" {
			if normalized, err := ValidateLocalWhisperBaseURL(configured); err == nil && normalized != "" {
				return normalized
			}
		}
	}
	return strings.TrimRight(strings.TrimSpace(os.Getenv(BaseURLEnv)), "/")
}

func LocalWhisperConfigured() bool {
	return ResolveLocalWhisperBaseURL() != ""
}

type Segment struct {
	StartMs int64  `json:"startMs"`
	EndMs   int64  `json:"endMs"`
	Text    string `json:"text"`
}

type TranscriptWord struct {
	Word    string `json:"word"`
	StartMs int64  `json:"startMs"`
	EndMs   int64  `json:"endMs"`
}

type Transcript struct {
	Segments                []Segment
	Words                   []TranscriptWord
	WordTimestampsAvailable bool
	Language                string
}

type Result struct {
	Segments                []Segment        `json:"segments"`
	Words                   []TranscriptWord `json:"words,omitempty"`
	WordTimestampsAvailable bool             `json:"wordTimestampsAvailable,omitempty"`
	SRT                     string           `json:"srt"`
	Language                string           `json:"language"`
}

type Media struct {
	MimeType string
}

// MediaOpener opens an authorized transcribable resource. Ownership stays in the adapter.
type MediaOpener interface {
	Open(ctx context.Context, resourceID string) (Media, io.ReadCloser, error)
}

// Progress reports transcribe stages. A nil Progress is ignored.
type Progress func(stage string, percent int) error
