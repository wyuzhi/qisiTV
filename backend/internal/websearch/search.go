package websearch

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"infinite-canvas/backend/internal/outbound"
)

type SearchRequest struct {
	Query       string `json:"query"`
	Count       int    `json:"count,omitempty"`
	NeedContent bool   `json:"needContent,omitempty"`
}

type SearchItem struct {
	Title   string  `json:"title"`
	URL     string  `json:"url"`
	Snippet string  `json:"snippet,omitempty"`
	Summary string  `json:"summary,omitempty"`
	Content string  `json:"content,omitempty"`
	Score   float64 `json:"score,omitempty"`
}

type SearchResult struct {
	Source   string       `json:"source"` // managed | custom
	Provider Provider     `json:"provider"`
	Query    string       `json:"query"`
	Results  []SearchItem `json:"results"`
}

type TestInput struct {
	Query       string  `json:"query,omitempty"`
	Mode        *string `json:"mode,omitempty"`
	Provider    *string `json:"provider,omitempty"`
	BaseURL     *string `json:"baseUrl,omitempty"`
	APIKey      *string `json:"apiKey,omitempty"`
	ClearAPIKey bool    `json:"clearApiKey,omitempty"`
}

type TestResult struct {
	OK          bool         `json:"ok"`
	Source      string       `json:"source"`
	Provider    Provider     `json:"provider"`
	LatencyMs   int64        `json:"latencyMs"`
	ResultCount int          `json:"resultCount"`
	Sample      []SearchItem `json:"sample,omitempty"`
}

// Error carries a machine-readable reason for HTTP and operations mapping.
type Error struct {
	Status  int
	Reason  string
	Message string
}

func (e *Error) Error() string { return e.Message }

func newSearchError(status int, reason, msg string) *Error {
	return &Error{Status: status, Reason: reason, Message: msg}
}

func (s *Service) apiClient(timeout time.Duration) *http.Client {
	if s != nil && s.apiHTTPClient != nil {
		return s.apiHTTPClient
	}
	return outbound.CustomRelayHTTPClient(timeout)
}

func normalizeSearchRequest(req SearchRequest) (SearchRequest, error) {
	req.Query = strings.TrimSpace(req.Query)
	if req.Query == "" {
		return req, newSearchError(http.StatusBadRequest, "empty_query", "搜索关键词不能为空")
	}
	if utf8.RuneCountInString(req.Query) > maxQueryRunes {
		return req, newSearchError(http.StatusBadRequest, "query_too_long", fmt.Sprintf("搜索关键词不能超过 %d 个字符", maxQueryRunes))
	}
	if req.Count <= 0 {
		req.Count = defaultSearchCount
	}
	if req.Count > maxSearchCount {
		req.Count = maxSearchCount
	}
	return req, nil
}

func (s *Service) Search(ctx context.Context, req SearchRequest) (SearchResult, error) {
	req, err := normalizeSearchRequest(req)
	if err != nil {
		return SearchResult{}, err
	}
	cfg, err := s.LoadResolved()
	if err != nil {
		return SearchResult{}, newSearchError(http.StatusInternalServerError, "web_search_config_error", err.Error())
	}
	return s.searchWithConfig(ctx, cfg, req)
}

func (s *Service) Test(ctx context.Context, input TestInput) (TestResult, error) {
	cfg, err := s.LoadResolved()
	if err != nil {
		return TestResult{}, newSearchError(http.StatusInternalServerError, "web_search_config_error", err.Error())
	}
	origProvider := cfg.Provider
	origOrigin := effectiveOrigin(cfg.Provider, cfg.BaseURL)
	explicitCustomFields := input.Provider != nil || input.BaseURL != nil || (input.APIKey != nil && strings.TrimSpace(*input.APIKey) != "")
	if input.Mode != nil {
		mode, ok := NormalizeMode(*input.Mode)
		if !ok {
			return TestResult{}, newSearchError(http.StatusBadRequest, "invalid_mode", "联网搜索模式无效")
		}
		cfg.Mode = mode
	} else if explicitCustomFields {
		cfg.Mode = ModeCustom
	}
	if input.Provider != nil {
		provider, ok := NormalizeProvider(*input.Provider)
		if !ok {
			return TestResult{}, newSearchError(http.StatusBadRequest, "invalid_provider", "联网搜索服务类型无效")
		}
		cfg.Provider = provider
	}
	if input.BaseURL != nil {
		base, baseErr := validateBaseURL(*input.BaseURL, cfg.Provider)
		if baseErr != nil && (cfg.Mode == ModeCustom || strings.TrimSpace(*input.BaseURL) != "") {
			return TestResult{}, newSearchError(http.StatusBadRequest, "invalid_base_url", baseErr.Error())
		}
		cfg.BaseURL = base
	}
	nextOrigin := effectiveOrigin(cfg.Provider, cfg.BaseURL)
	targetChanged := cfg.Provider != origProvider || nextOrigin != origOrigin
	if input.ClearAPIKey {
		cfg.APIKey = ""
	} else if input.APIKey != nil && strings.TrimSpace(*input.APIKey) != "" {
		cfg.APIKey = strings.TrimSpace(*input.APIKey)
	} else if targetChanged {
		// Never forward a saved key to a different provider or origin during test.
		cfg.APIKey = ""
	}
	query := strings.TrimSpace(input.Query)
	if query == "" {
		query = "DeepSeek API"
	}
	started := time.Now()
	res, err := s.searchWithConfig(ctx, cfg, SearchRequest{Query: query, Count: 3})
	if err != nil {
		return TestResult{}, err
	}
	sample := res.Results
	if len(sample) > 3 {
		sample = sample[:3]
	}
	return TestResult{
		OK:          true,
		Source:      res.Source,
		Provider:    res.Provider,
		LatencyMs:   time.Since(started).Milliseconds(),
		ResultCount: len(res.Results),
		Sample:      sample,
	}, nil
}

func (s *Service) searchWithConfig(ctx context.Context, cfg ResolvedConfig, req SearchRequest) (SearchResult, error) {
	if cfg.Mode == ModeOff {
		return SearchResult{}, newSearchError(http.StatusPreconditionFailed, "web_search_disabled", "已在「账号设置 → 通用设置」中关闭联网搜索")
	}
	customAvailable := customConfigReady(cfg.Provider, cfg.BaseURL, cfg.APIKey != "")

	if cfg.Mode == ModeAuto && s.managedReady() {
		baseURL, token, credErr := s.managed.ManagedSearchCredential()
		if credErr == nil && strings.TrimSpace(baseURL) != "" && strings.TrimSpace(token) != "" {
			items, status, callErr := s.callDeepSeekCompatibleSearch(ctx, baseURL, token, s.managedActiveTeamID(), req)
			if callErr == nil {
				return SearchResult{Source: "managed", Provider: ProviderDeepSeek, Query: req.Query, Results: items}, nil
			}
			// Managed server hasn't mounted /v1/tools/search yet: gracefully fall back to custom if configured.
			if (status == http.StatusNotFound || status == http.StatusNotImplemented || status == http.StatusMethodNotAllowed) && customAvailable {
				return s.callCustomProviderSearch(ctx, cfg, req)
			}
			if status == http.StatusNotFound || status == http.StatusNotImplemented || status == http.StatusMethodNotAllowed {
				return SearchResult{}, newSearchError(http.StatusPreconditionFailed, "managed_search_unavailable",
					"BeefTV 官方算力联网搜索服务尚未开放，可在「账号设置 → 通用设置 → 联网搜索」配置自定义搜索 API（支持 DeepSeek / Tavily / Exa）")
			}
			return SearchResult{}, callErr
		}
	}

	if !customAvailable {
		return SearchResult{}, newSearchError(http.StatusPreconditionFailed, "web_search_unconfigured",
			"尚未配置联网搜索服务。请连接 BeefTV 官方算力，或在「账号设置 → 通用设置 → 联网搜索」填写搜索接口与 API Key")
	}
	return s.callCustomProviderSearch(ctx, cfg, req)
}

func (s *Service) callCustomProviderSearch(ctx context.Context, cfg ResolvedConfig, req SearchRequest) (SearchResult, error) {
	baseURL := EffectiveBaseURL(cfg.Provider, cfg.BaseURL)
	if baseURL == "" {
		return SearchResult{}, newSearchError(http.StatusBadRequest, "missing_base_url", "请先填写自定义搜索接口地址（Base URL）")
	}
	if _, err := outbound.ValidateCustomRelayURL(baseURL); err != nil {
		return SearchResult{}, newSearchError(http.StatusBadRequest, "invalid_base_url", err.Error())
	}
	var (
		items []SearchItem
		err   error
	)
	switch cfg.Provider {
	case ProviderTavily:
		items, err = s.callTavilySearch(ctx, baseURL, cfg.APIKey, req)
	case ProviderExa:
		items, err = s.callExaSearch(ctx, baseURL, cfg.APIKey, req)
	default:
		items, _, err = s.callDeepSeekCompatibleSearch(ctx, baseURL, cfg.APIKey, "", req)
	}
	if err != nil {
		return SearchResult{}, err
	}
	return SearchResult{Source: "custom", Provider: cfg.Provider, Query: req.Query, Results: items}, nil
}

func (s *Service) doJSONPost(ctx context.Context, targetURL string, headers map[string]string, body any) (int, []byte, error) {
	encoded, err := json.Marshal(body)
	if err != nil {
		return 0, nil, err
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, targetURL, bytes.NewReader(encoded))
	if err != nil {
		return 0, nil, newSearchError(http.StatusBadRequest, "invalid_request_url", "无法构造搜索请求地址")
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Accept", "application/json")
	httpReq.Header.Set("User-Agent", outbound.DefaultOutboundUserAgent)
	for k, v := range headers {
		if strings.TrimSpace(v) != "" {
			httpReq.Header.Set(k, v)
		}
	}
	resp, err := s.apiClient(25 * time.Second).Do(httpReq)
	if err != nil {
		return 0, nil, newSearchError(http.StatusBadGateway, "search_upstream_unreachable", "连接搜索服务失败，请检查网络或接口地址")
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxFetchDownloadBytes+1))
	if err != nil {
		return resp.StatusCode, nil, newSearchError(http.StatusBadGateway, "search_read_failed", "读取搜索响应失败")
	}
	if len(raw) > maxFetchDownloadBytes {
		return resp.StatusCode, nil, newSearchError(http.StatusBadGateway, "search_response_too_large", "搜索响应体积超过上限")
	}
	return resp.StatusCode, raw, nil
}

func (s *Service) managedActiveTeamID() string {
	if s == nil || s.managed == nil {
		return ""
	}
	if tp, ok := s.managed.(ManagedTeamProvider); ok {
		return strings.TrimSpace(tp.ManagedActiveTeamID())
	}
	return ""
}

func mapSearchHTTPError(status int, _ []byte) *Error {
	// Never echo raw upstream error bodies (providers may reflect API keys in 4xx payloads).
	switch status {
	case http.StatusBadRequest:
		return newSearchError(http.StatusBadGateway, "search_bad_request", "搜索服务拒绝了请求参数（HTTP 400），请检查接口类型与地址是否正确")
	case http.StatusPaymentRequired:
		return newSearchError(http.StatusPaymentRequired, "search_insufficient_quota", "当前算力余额不足或已达到团队消费限额，请充值或切回个人空间后重试")
	case http.StatusUnauthorized, http.StatusForbidden:
		return newSearchError(http.StatusBadGateway, "search_auth_failed", "搜索 API 鉴权失败，请检查 API Key 是否有效、权限是否被冻结或余额是否充足")
	case http.StatusTooManyRequests:
		return newSearchError(http.StatusTooManyRequests, "search_rate_limited", "搜索接口触发限流，请稍后重试")
	case http.StatusNotFound, http.StatusNotImplemented, http.StatusMethodNotAllowed:
		return newSearchError(http.StatusBadGateway, "search_endpoint_not_found", "目标服务不支持该搜索接口路径")
	default:
		return newSearchError(http.StatusBadGateway, "search_upstream_error", fmt.Sprintf("搜索服务返回异常状态（HTTP %d）", status))
	}
}

func (s *Service) callDeepSeekCompatibleSearch(ctx context.Context, baseURL, apiKey, teamID string, req SearchRequest) ([]SearchItem, int, error) {
	endpoint, err := resolveEndpointURL(baseURL, "/tools/search")
	if err != nil {
		return nil, 0, newSearchError(http.StatusBadRequest, "invalid_base_url", err.Error())
	}
	headers := map[string]string{}
	if strings.TrimSpace(apiKey) != "" {
		headers["Authorization"] = "Bearer " + strings.TrimSpace(apiKey)
	}
	if strings.TrimSpace(teamID) != "" {
		headers["X-BeefTV-Team-ID"] = strings.TrimSpace(teamID)
	}
	payload := map[string]any{
		"query":        req.Query,
		"count":        req.Count,
		"need_content": req.NeedContent,
	}
	status, raw, err := s.doJSONPost(ctx, endpoint, headers, payload)
	if err != nil {
		return nil, status, err
	}
	if status < 200 || status >= 300 {
		return nil, status, mapSearchHTTPError(status, raw)
	}
	var decoded struct {
		Results []struct {
			Title       string  `json:"title"`
			URL         string  `json:"url"`
			Snippet     string  `json:"snippet"`
			Summary     string  `json:"summary"`
			Content     string  `json:"content"`
			RerankScore float64 `json:"rerank_score"`
			Score       float64 `json:"score"`
		} `json:"results"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return nil, status, newSearchError(http.StatusBadGateway, "search_invalid_json", "搜索服务返回了无法解析的 JSON 响应")
	}
	items := make([]SearchItem, 0, len(decoded.Results))
	for _, r := range decoded.Results {
		score := r.RerankScore
		if score == 0 {
			score = r.Score
		}
		items = append(items, SearchItem{
			Title:   strings.TrimSpace(r.Title),
			URL:     strings.TrimSpace(r.URL),
			Snippet: truncateRunes(strings.TrimSpace(r.Snippet), 400),
			Summary: truncateRunes(strings.TrimSpace(r.Summary), 1200),
			Content: truncateRunes(strings.TrimSpace(r.Content), 4000),
			Score:   score,
		})
	}
	return items, status, nil
}

func (s *Service) callTavilySearch(ctx context.Context, baseURL, apiKey string, req SearchRequest) ([]SearchItem, error) {
	endpoint, err := resolveEndpointURL(baseURL, "/search")
	if err != nil {
		return nil, newSearchError(http.StatusBadRequest, "invalid_base_url", err.Error())
	}
	headers := map[string]string{"Authorization": "Bearer " + strings.TrimSpace(apiKey)}
	payload := map[string]any{
		"query":               req.Query,
		"max_results":         req.Count,
		"include_raw_content": req.NeedContent,
	}
	status, raw, err := s.doJSONPost(ctx, endpoint, headers, payload)
	if err != nil {
		return nil, err
	}
	if status < 200 || status >= 300 {
		return nil, mapSearchHTTPError(status, raw)
	}
	var decoded struct {
		Results []struct {
			Title      string  `json:"title"`
			URL        string  `json:"url"`
			Content    string  `json:"content"`
			RawContent string  `json:"raw_content"`
			Score      float64 `json:"score"`
		} `json:"results"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return nil, newSearchError(http.StatusBadGateway, "search_invalid_json", "Tavily 返回了无法解析的响应")
	}
	items := make([]SearchItem, 0, len(decoded.Results))
	for _, r := range decoded.Results {
		items = append(items, SearchItem{
			Title:   strings.TrimSpace(r.Title),
			URL:     strings.TrimSpace(r.URL),
			Snippet: truncateRunes(strings.TrimSpace(r.Content), 600),
			Content: truncateRunes(strings.TrimSpace(r.RawContent), 4000),
			Score:   r.Score,
		})
	}
	return items, nil
}

func (s *Service) callExaSearch(ctx context.Context, baseURL, apiKey string, req SearchRequest) ([]SearchItem, error) {
	endpoint, err := resolveEndpointURL(baseURL, "/search")
	if err != nil {
		return nil, newSearchError(http.StatusBadRequest, "invalid_base_url", err.Error())
	}
	headers := map[string]string{"x-api-key": strings.TrimSpace(apiKey)}
	payload := map[string]any{
		"query":      req.Query,
		"numResults": req.Count,
		"contents":   map[string]any{"text": map[string]any{"maxCharacters": 1200}},
	}
	status, raw, err := s.doJSONPost(ctx, endpoint, headers, payload)
	if err != nil {
		return nil, err
	}
	if status < 200 || status >= 300 {
		return nil, mapSearchHTTPError(status, raw)
	}
	var decoded struct {
		Results []struct {
			Title      string   `json:"title"`
			URL        string   `json:"url"`
			Text       string   `json:"text"`
			Highlights []string `json:"highlights"`
			Score      float64  `json:"score"`
		} `json:"results"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return nil, newSearchError(http.StatusBadGateway, "search_invalid_json", "Exa 返回了无法解析的响应")
	}
	items := make([]SearchItem, 0, len(decoded.Results))
	for _, r := range decoded.Results {
		snippet := strings.Join(r.Highlights, " ... ")
		if snippet == "" {
			snippet = truncateRunes(strings.TrimSpace(r.Text), 400)
		}
		items = append(items, SearchItem{
			Title:   strings.TrimSpace(r.Title),
			URL:     strings.TrimSpace(r.URL),
			Snippet: truncateRunes(strings.TrimSpace(snippet), 600),
			Content: truncateRunes(strings.TrimSpace(r.Text), 4000),
			Score:   r.Score,
		})
	}
	return items, nil
}

func AsError(err error) *Error {
	var target *Error
	if errors.As(err, &target) {
		return target
	}
	return nil
}

func truncateRunes(text string, limit int) string {
	if limit <= 0 || utf8.RuneCountInString(text) <= limit {
		return text
	}
	runes := []rune(text)
	return string(runes[:limit]) + "…"
}
