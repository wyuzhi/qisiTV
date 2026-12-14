// Package websearch owns encrypted workspace web-search settings, pluggable
// web search providers (BeefTV managed compute, DeepSeek Search API, Tavily,
// Exa, or compatible endpoints), and readable web document fetching.
package websearch

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"infinite-canvas/backend/internal/localcrypto"
	"infinite-canvas/backend/internal/outbound"
)

const (
	ConfigFileName        = "web-search-config.json"
	DefaultDeepSeekBase   = "https://api.deepseek.com/v1"
	DefaultTavilyBase     = "https://api.tavily.com"
	DefaultExaBase        = "https://api.exa.ai"
	maxConfigFileBytes    = 64 << 10
	defaultSearchCount    = 8
	maxSearchCount        = 20
	maxQueryRunes         = 256
	defaultFetchMaxChars  = 16000
	maxFetchMaxChars      = 32000
	maxFetchDownloadBytes = 2 << 20
)

type Mode string

const (
	ModeAuto   Mode = "auto"
	ModeCustom Mode = "custom"
	ModeOff    Mode = "off"
)

type Provider string

const (
	ProviderDeepSeek Provider = "deepseek"
	ProviderTavily   Provider = "tavily"
	ProviderExa      Provider = "exa"
	ProviderCustom   Provider = "custom"
)

// ManagedCredentialProvider supplies the active BeefTV managed compute endpoint
// and bearer token when the user has connected BeefTV official compute.
type ManagedCredentialProvider interface {
	HasManagedCredential() bool
	ManagedSearchCredential() (baseURL string, apiKey string, err error)
}

// ManagedTeamProvider is optionally implemented by ManagedCredentialProvider to
// supply the active Studio team public ID for X-BeefTV-Team-ID billing routing.
type ManagedTeamProvider interface {
	ManagedActiveTeamID() string
}

type StoredConfig struct {
	Mode            Mode     `json:"mode"`
	Provider        Provider `json:"provider"`
	BaseURL         string   `json:"baseUrl,omitempty"`
	EncryptedAPIKey string   `json:"encryptedApiKey,omitempty"`
}

type ResolvedConfig struct {
	Mode     Mode
	Provider Provider
	BaseURL  string
	APIKey   string
}

type PublicConfig struct {
	Mode            Mode     `json:"mode"`
	Provider        Provider `json:"provider"`
	BaseURL         string   `json:"baseUrl"`
	HasAPIKey       bool     `json:"hasApiKey"`
	DefaultBaseURL  string   `json:"defaultBaseUrl"`
	ManagedReady    bool     `json:"managedReady"`
	EffectiveSource string   `json:"effectiveSource"` // managed | custom | disabled | unconfigured
}

type UpdateInput struct {
	Mode        *string `json:"mode,omitempty"`
	Provider    *string `json:"provider,omitempty"`
	BaseURL     *string `json:"baseUrl,omitempty"`
	APIKey      *string `json:"apiKey,omitempty"`
	ClearAPIKey bool    `json:"clearApiKey,omitempty"`
}

type Service struct {
	dataDir       string
	mu            *sync.Mutex
	managed       ManagedCredentialProvider
	apiHTTPClient *http.Client
}

var storeGuards sync.Map // canonical dataDir -> *sync.Mutex

func mutexFor(dir string) *sync.Mutex {
	key := filepath.Clean(dir)
	if existing, ok := storeGuards.Load(key); ok {
		return existing.(*sync.Mutex)
	}
	fresh := &sync.Mutex{}
	actual, _ := storeGuards.LoadOrStore(key, fresh)
	return actual.(*sync.Mutex)
}

func NewService(dataDir string, managed ManagedCredentialProvider) *Service {
	cleaned := strings.TrimSpace(dataDir)
	if cleaned != "" {
		if abs, err := filepath.Abs(cleaned); err == nil {
			cleaned = filepath.Clean(abs)
		}
	}
	return &Service{
		dataDir: cleaned,
		mu:      mutexFor(cleaned),
		managed: managed,
	}
}

func DefaultBaseURLForProvider(provider Provider) string {
	switch provider {
	case ProviderTavily:
		return DefaultTavilyBase
	case ProviderExa:
		return DefaultExaBase
	case ProviderCustom:
		return ""
	default:
		return DefaultDeepSeekBase
	}
}

func NormalizeMode(raw string) (Mode, bool) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", string(ModeAuto):
		return ModeAuto, true
	case string(ModeCustom):
		return ModeCustom, true
	case string(ModeOff):
		return ModeOff, true
	default:
		return "", false
	}
}

func NormalizeProvider(raw string) (Provider, bool) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", string(ProviderDeepSeek):
		return ProviderDeepSeek, true
	case string(ProviderTavily):
		return ProviderTavily, true
	case string(ProviderExa):
		return ProviderExa, true
	case string(ProviderCustom):
		return ProviderCustom, true
	default:
		return "", false
	}
}

func validateBaseURL(raw string, provider Provider) (string, error) {
	trimmed := strings.TrimRight(strings.TrimSpace(raw), "/")
	if trimmed == "" {
		if provider == ProviderCustom {
			return "", errors.New("使用自定义搜索接口时必须填写接口地址（Base URL）")
		}
		return "", nil
	}
	parsed, err := outbound.ValidateCustomRelayURL(trimmed)
	if err != nil {
		return "", fmt.Errorf("搜索接口地址无效：%w", err)
	}
	if parsed.RawQuery != "" {
		return "", errors.New("搜索接口地址不能包含查询参数")
	}
	return strings.TrimRight(parsed.String(), "/"), nil
}

func (s *Service) configPath() string {
	return filepath.Join(s.dataDir, ConfigFileName)
}

func defaultStoredConfig() StoredConfig {
	return StoredConfig{
		Mode:     ModeAuto,
		Provider: ProviderDeepSeek,
	}
}

func (s *Service) readStoredLocked() (StoredConfig, error) {
	if s == nil || strings.TrimSpace(s.dataDir) == "" {
		return defaultStoredConfig(), nil
	}
	data, err := os.ReadFile(s.configPath())
	if errors.Is(err, os.ErrNotExist) {
		return defaultStoredConfig(), nil
	}
	if err != nil {
		return StoredConfig{}, fmt.Errorf("读取联网搜索配置失败：%w", err)
	}
	if len(data) == 0 || len(data) > maxConfigFileBytes {
		return StoredConfig{}, errors.New("联网搜索配置文件大小无效")
	}
	var cfg StoredConfig
	if err := json.Unmarshal(data, &cfg); err != nil {
		return StoredConfig{}, fmt.Errorf("解析联网搜索配置失败：%w", err)
	}
	if mode, ok := NormalizeMode(string(cfg.Mode)); ok {
		cfg.Mode = mode
	} else {
		cfg.Mode = ModeAuto
	}
	if provider, ok := NormalizeProvider(string(cfg.Provider)); ok {
		cfg.Provider = provider
	} else {
		cfg.Provider = ProviderDeepSeek
	}
	cfg.BaseURL = strings.TrimRight(strings.TrimSpace(cfg.BaseURL), "/")
	return cfg, nil
}

func (s *Service) writeStoredLocked(cfg StoredConfig) error {
	if s == nil || strings.TrimSpace(s.dataDir) == "" {
		return errors.New("工作区数据目录未初始化")
	}
	if err := os.MkdirAll(s.dataDir, 0o700); err != nil {
		return fmt.Errorf("创建工作区目录失败：%w", err)
	}
	encoded, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(s.dataDir, ".web-search-config-*")
	if err != nil {
		return fmt.Errorf("写入联网搜索配置失败：%w", err)
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(encoded); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmpName, s.configPath())
}

func (s *Service) LoadResolved() (ResolvedConfig, error) {
	if s == nil {
		return ResolvedConfig{Mode: ModeAuto, Provider: ProviderDeepSeek}, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	stored, err := s.readStoredLocked()
	if err != nil {
		return ResolvedConfig{}, err
	}
	apiKey := ""
	if strings.TrimSpace(stored.EncryptedAPIKey) != "" {
		decrypted, decErr := localcrypto.Decrypt(s.dataDir, stored.EncryptedAPIKey)
		if decErr != nil {
			return ResolvedConfig{}, fmt.Errorf("解密联网搜索 API Key 失败：%w", decErr)
		}
		apiKey = strings.TrimSpace(decrypted)
	}
	return ResolvedConfig{
		Mode:     stored.Mode,
		Provider: stored.Provider,
		BaseURL:  stored.BaseURL,
		APIKey:   apiKey,
	}, nil
}

func (s *Service) managedReady() bool {
	return s != nil && s.managed != nil && s.managed.HasManagedCredential()
}

func (s *Service) toPublic(stored StoredConfig) PublicConfig {
	hasKey := strings.TrimSpace(stored.EncryptedAPIKey) != ""
	managed := s.managedReady()
	customReady := customConfigReady(stored.Provider, stored.BaseURL, hasKey)
	effective := "unconfigured"
	switch stored.Mode {
	case ModeOff:
		effective = "disabled"
	case ModeCustom:
		if customReady {
			effective = "custom"
		}
	default:
		if managed {
			effective = "managed"
		} else if customReady {
			effective = "custom"
		}
	}
	return PublicConfig{
		Mode:            stored.Mode,
		Provider:        stored.Provider,
		BaseURL:         stored.BaseURL,
		HasAPIKey:       hasKey,
		DefaultBaseURL:  DefaultBaseURLForProvider(stored.Provider),
		ManagedReady:    managed,
		EffectiveSource: effective,
	}
}

func customConfigReady(provider Provider, baseURL string, hasKey bool) bool {
	switch provider {
	case ProviderCustom:
		return strings.TrimSpace(baseURL) != ""
	default:
		return hasKey
	}
}

func (s *Service) PublicConfig() (PublicConfig, error) {
	if s == nil {
		return PublicConfig{
			Mode:            ModeAuto,
			Provider:        ProviderDeepSeek,
			DefaultBaseURL:  DefaultDeepSeekBase,
			EffectiveSource: "unconfigured",
		}, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	stored, err := s.readStoredLocked()
	if err != nil {
		return PublicConfig{}, err
	}
	return s.toPublic(stored), nil
}

func (s *Service) Save(input UpdateInput) (PublicConfig, error) {
	if s == nil || strings.TrimSpace(s.dataDir) == "" {
		return PublicConfig{}, errors.New("联网搜索配置服务未初始化")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	current, err := s.readStoredLocked()
	if err != nil {
		return PublicConfig{}, err
	}
	next := current
	if input.Mode != nil {
		mode, ok := NormalizeMode(*input.Mode)
		if !ok {
			return PublicConfig{}, errors.New("联网搜索模式仅支持 auto、custom 或 off")
		}
		next.Mode = mode
	}
	if input.Provider != nil {
		provider, ok := NormalizeProvider(*input.Provider)
		if !ok {
			return PublicConfig{}, errors.New("联网搜索服务仅支持 deepseek、tavily、exa 或 custom")
		}
		if provider != next.Provider && input.BaseURL == nil {
			// Clear stale custom base URL when switching to another provider without specifying a new URL.
			next.BaseURL = ""
		}
		next.Provider = provider
	}
	if input.BaseURL != nil {
		next.BaseURL = strings.TrimSpace(*input.BaseURL)
	}
	normalizedBase, err := validateBaseURL(next.BaseURL, next.Provider)
	if err != nil {
		// Allowing auto/off to save even if provider was temporarily custom without baseURL would be confusing;
		// only enforce required baseURL when custom provider is active or baseURL is non-empty.
		if next.Mode == ModeCustom || strings.TrimSpace(next.BaseURL) != "" {
			return PublicConfig{}, err
		}
		normalizedBase = ""
	}
	next.BaseURL = normalizedBase
	prevOrigin := effectiveOrigin(current.Provider, current.BaseURL)
	nextOrigin := effectiveOrigin(next.Provider, next.BaseURL)
	targetChanged := current.Provider != next.Provider || prevOrigin != nextOrigin
	if input.ClearAPIKey {
		next.EncryptedAPIKey = ""
	} else if input.APIKey != nil && strings.TrimSpace(*input.APIKey) != "" {
		rawKey := strings.TrimSpace(*input.APIKey)
		enc, encErr := localcrypto.Encrypt(s.dataDir, rawKey)
		if encErr != nil {
			return PublicConfig{}, fmt.Errorf("加密保存联网搜索 API Key 失败：%w", encErr)
		}
		next.EncryptedAPIKey = enc
	} else if targetChanged {
		// Never reuse an old provider/origin's API key against a different provider or host.
		next.EncryptedAPIKey = ""
	}
	if err := s.writeStoredLocked(next); err != nil {
		return PublicConfig{}, err
	}
	return s.toPublic(next), nil
}

func effectiveOrigin(provider Provider, baseURL string) string {
	eff := EffectiveBaseURL(provider, baseURL)
	if eff == "" {
		return ""
	}
	parsed, err := url.Parse(eff)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return ""
	}
	return strings.ToLower(parsed.Scheme) + "://" + strings.ToLower(parsed.Host)
}

// EffectiveBaseURL resolves the concrete endpoint root for a provider.
func EffectiveBaseURL(provider Provider, baseURL string) string {
	trimmed := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if trimmed != "" {
		return trimmed
	}
	return DefaultBaseURLForProvider(provider)
}

func resolveEndpointURL(baseURL string, suffix string) (string, error) {
	trimmed := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if trimmed == "" {
		return "", errors.New("搜索接口地址不能为空")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Host == "" {
		return "", errors.New("搜索接口地址无效")
	}
	if strings.HasSuffix(strings.ToLower(parsed.Path), strings.ToLower(suffix)) {
		return trimmed, nil
	}
	return trimmed + suffix, nil
}
