package websearch

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"mime"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"golang.org/x/net/html"

	"infinite-canvas/backend/internal/outbound"
)

type FetchRequest struct {
	URL      string `json:"url"`
	Offset   int    `json:"offset,omitempty"`
	MaxChars int    `json:"maxChars,omitempty"`
}

type FetchResult struct {
	URL        string `json:"url"`
	FinalURL   string `json:"finalUrl,omitempty"`
	Title      string `json:"title,omitempty"`
	Content    string `json:"content"`
	Source     string `json:"source"` // managed | custom | local
	TotalChars int    `json:"totalChars"`
	Offset     int    `json:"offset"`
	Truncated  bool   `json:"truncated"`
	NextOffset int    `json:"nextOffset,omitempty"`
}

func (s *Service) localClient(timeout time.Duration) *http.Client {
	if s != nil && s.localHTTPClient != nil {
		return s.localHTTPClient
	}
	return outbound.StrictPublicWebClient(timeout)
}

func (s *Service) Fetch(ctx context.Context, req FetchRequest) (FetchResult, error) {
	rawURL := strings.TrimSpace(req.URL)
	if rawURL == "" {
		return FetchResult{}, newSearchError(http.StatusBadRequest, "empty_url", "网页地址不能为空")
	}
	// Always validate URL format and public IP policy before either remote or local fetch
	// unless tests inject a custom local client (still rejects invalid URLs & credentials).
	if s == nil || s.localHTTPClient == nil {
		if _, err := outbound.ValidateStrictPublicWebURLContext(ctx, rawURL); err != nil {
			return FetchResult{}, newSearchError(http.StatusBadRequest, "invalid_fetch_url", err.Error())
		}
	}
	offset := req.Offset
	if offset < 0 {
		offset = 0
	}
	maxChars := req.MaxChars
	if maxChars <= 0 {
		maxChars = defaultFetchMaxChars
	}
	if maxChars > maxFetchMaxChars {
		maxChars = maxFetchMaxChars
	}

	// Prefer remote /v1/tools/fetch (clean Markdown extraction) when managed or DeepSeek-compatible API is configured.
	if cfg, err := s.LoadResolved(); err == nil && cfg.Mode != ModeOff {
		if cfg.Mode == ModeAuto && s.managedReady() {
			if baseURL, token, credErr := s.managed.ManagedSearchCredential(); credErr == nil && baseURL != "" && token != "" {
				if title, content, ok := s.tryRemoteFetch(ctx, baseURL, token, rawURL); ok {
					return paginateFetch(rawURL, rawURL, title, content, "managed", offset, maxChars), nil
				}
			}
		}
		if (cfg.Provider == ProviderDeepSeek || cfg.Provider == ProviderCustom) && customConfigReady(cfg.Provider, cfg.BaseURL, cfg.APIKey != "") {
			baseURL := EffectiveBaseURL(cfg.Provider, cfg.BaseURL)
			if baseURL != "" {
				if title, content, ok := s.tryRemoteFetch(ctx, baseURL, cfg.APIKey, rawURL); ok {
					return paginateFetch(rawURL, rawURL, title, content, "custom", offset, maxChars), nil
				}
			}
		}
	}

	// Zero-config fallback: local SSRF-safe HTTP fetch + clean text/Markdown extraction.
	finalURL, title, content, err := s.fetchLocally(ctx, rawURL)
	if err != nil {
		return FetchResult{}, err
	}
	return paginateFetch(rawURL, finalURL, title, content, "local", offset, maxChars), nil
}

func (s *Service) tryRemoteFetch(ctx context.Context, baseURL, apiKey, targetURL string) (string, string, bool) {
	endpoint, err := resolveEndpointURL(baseURL, "/tools/fetch")
	if err != nil {
		return "", "", false
	}
	headers := map[string]string{}
	if strings.TrimSpace(apiKey) != "" {
		headers["Authorization"] = "Bearer " + strings.TrimSpace(apiKey)
	}
	status, raw, err := s.doJSONPost(ctx, endpoint, headers, map[string]any{"url": targetURL})
	if err != nil || status < 200 || status >= 300 {
		return "", "", false
	}
	var decoded struct {
		Title   string `json:"title"`
		Content string `json:"content"`
	}
	if json.Unmarshal(raw, &decoded) != nil {
		return "", "", false
	}
	content := strings.TrimSpace(decoded.Content)
	if content == "" {
		return "", "", false
	}
	return strings.TrimSpace(decoded.Title), content, true
}

func (s *Service) fetchLocally(ctx context.Context, rawURL string) (string, string, string, error) {
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return "", "", "", newSearchError(http.StatusBadRequest, "invalid_fetch_url", "网页地址格式无效")
	}
	httpReq.Header.Set("User-Agent", outbound.DefaultOutboundUserAgent)
	httpReq.Header.Set("Accept", "text/markdown, text/plain, text/html, application/json, application/yaml;q=0.9, */*;q=0.5")

	resp, err := s.localClient(20 * time.Second).Do(httpReq)
	if err != nil {
		return "", "", "", newSearchError(http.StatusBadGateway, "fetch_unreachable", "无法读取目标网页，请确认链接可公开访问或直接粘贴文档内容")
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", "", "", newSearchError(http.StatusBadGateway, "fetch_http_error", fmt.Sprintf("读取网页失败（HTTP %d）", resp.StatusCode))
	}
	finalURL := rawURL
	if resp.Request != nil && resp.Request.URL != nil {
		finalURL = resp.Request.URL.String()
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxFetchDownloadBytes+1))
	if err != nil {
		return "", "", "", newSearchError(http.StatusBadGateway, "fetch_read_failed", "读取网页内容失败")
	}
	if len(body) > maxFetchDownloadBytes {
		body = trimIncompleteUTF8Tail(body[:maxFetchDownloadBytes])
	}

	mediaType, _, _ := mime.ParseMediaType(resp.Header.Get("Content-Type"))
	mediaType = strings.ToLower(strings.TrimSpace(mediaType))
	if mediaType == "" {
		mediaType = strings.ToLower(strings.Split(http.DetectContentType(body), ";")[0])
	}
	if isHTMLMediaType(mediaType) {
		title, extracted := extractReadableHTML(body)
		return finalURL, title, extracted, nil
	}
	if !isTextLikeMediaType(mediaType) && !utf8.Valid(body) {
		return "", "", "", newSearchError(http.StatusUnsupportedMediaType, "fetch_binary_unsupported", "该链接返回的是二进制文件，不支持作为网页文本读取")
	}
	return finalURL, "", strings.TrimSpace(string(body)), nil
}

func isHTMLMediaType(mediaType string) bool {
	return mediaType == "text/html" || mediaType == "application/xhtml+xml"
}

func isTextLikeMediaType(mediaType string) bool {
	if strings.HasPrefix(mediaType, "text/") {
		return true
	}
	switch mediaType {
	case "application/json", "application/ld+json", "application/xml", "application/yaml", "application/x-yaml", "application/javascript":
		return true
	default:
		return false
	}
}

const maxHTMLWalkDepth = 128

func trimIncompleteUTF8Tail(b []byte) []byte {
	for i := 0; i < 4 && len(b) > 0 && !utf8.Valid(b); i++ {
		if utf8.RuneStart(b[len(b)-1]) {
			return b[:len(b)-1]
		}
		b = b[:len(b)-1]
	}
	return b
}

type htmlTextBuilder struct {
	b        strings.Builder
	lastByte byte
}

func (w *htmlTextBuilder) WriteString(s string) {
	if s == "" {
		return
	}
	w.b.WriteString(s)
	w.lastByte = s[len(s)-1]
}

func (w *htmlTextBuilder) WriteByte(c byte) {
	w.b.WriteByte(c)
	w.lastByte = c
}

func (w *htmlTextBuilder) Len() int       { return w.b.Len() }
func (w *htmlTextBuilder) String() string { return w.b.String() }

func extractReadableHTML(raw []byte) (string, string) {
	doc, err := html.Parse(bytes.NewReader(raw))
	if err != nil {
		return "", strings.TrimSpace(string(raw))
	}
	var title string
	var out htmlTextBuilder
	var walk func(n *html.Node, inPre bool, depth int)
	walk = func(n *html.Node, inPre bool, depth int) {
		if depth > maxHTMLWalkDepth {
			return
		}
		if n.Type == html.ElementNode {
			tag := strings.ToLower(n.Data)
			switch tag {
			case "script", "style", "noscript", "svg", "iframe", "template":
				return
			case "title":
				if title == "" {
					title = strings.TrimSpace(collectNodeText(n, depth+1))
				}
				return
			case "br":
				out.WriteString("\n")
				return
			case "h1", "h2", "h3", "h4", "h5", "h6":
				level := int(tag[1] - '0')
				out.WriteString("\n\n" + strings.Repeat("#", level) + " ")
				for c := n.FirstChild; c != nil; c = c.NextSibling {
					walk(c, false, depth+1)
				}
				out.WriteString("\n\n")
				return
			case "pre":
				out.WriteString("\n\n```\n")
				out.WriteString(strings.Trim(collectNodeText(n, depth+1), "\n"))
				out.WriteString("\n```\n\n")
				return
			case "code":
				if !inPre {
					text := strings.TrimSpace(collectNodeText(n, depth+1))
					if text != "" {
						out.WriteString("`" + text + "`")
					}
					return
				}
			case "li":
				out.WriteString("\n- ")
				for c := n.FirstChild; c != nil; c = c.NextSibling {
					walk(c, false, depth+1)
				}
				return
			case "p", "div", "section", "article", "tr", "blockquote", "header", "main":
				out.WriteString("\n")
				for c := n.FirstChild; c != nil; c = c.NextSibling {
					walk(c, false, depth+1)
				}
				out.WriteString("\n")
				return
			case "td", "th":
				for c := n.FirstChild; c != nil; c = c.NextSibling {
					walk(c, false, depth+1)
				}
				out.WriteString(" | ")
				return
			}
		} else if n.Type == html.TextNode {
			if inPre {
				out.WriteString(n.Data)
			} else {
				text := collapseInlineSpaces(n.Data)
				if text != "" {
					if out.Len() > 0 {
						last := out.lastByte
						if last != '\n' && last != ' ' && last != '(' && last != '[' {
							out.WriteByte(' ')
						}
					}
					out.WriteString(text)
				}
			}
			return
		}
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			walk(c, inPre, depth+1)
		}
	}
	walk(doc, false, 0)
	return title, normalizeBlankLines(out.String())
}

func collectNodeText(n *html.Node, startDepth int) string {
	var b strings.Builder
	var rec func(*html.Node, int)
	rec = func(cur *html.Node, depth int) {
		if depth > maxHTMLWalkDepth {
			return
		}
		if cur.Type == html.TextNode {
			b.WriteString(cur.Data)
		}
		for c := cur.FirstChild; c != nil; c = c.NextSibling {
			rec(c, depth+1)
		}
	}
	rec(n, startDepth)
	return b.String()
}

func collapseInlineSpaces(s string) string {
	return strings.Join(strings.Fields(s), " ")
}

func normalizeBlankLines(s string) string {
	lines := strings.Split(strings.ReplaceAll(s, "\r\n", "\n"), "\n")
	cleaned := make([]string, 0, len(lines))
	blankCount := 0
	for _, line := range lines {
		trimmed := strings.TrimRight(line, " \t")
		if strings.TrimSpace(trimmed) == "" {
			blankCount++
			if blankCount <= 1 && len(cleaned) > 0 {
				cleaned = append(cleaned, "")
			}
			continue
		}
		blankCount = 0
		cleaned = append(cleaned, trimmed)
	}
	return strings.TrimSpace(strings.Join(cleaned, "\n"))
}

func paginateFetch(rawURL, finalURL, title, content, source string, offset, maxChars int) FetchResult {
	runes := []rune(content)
	total := len(runes)
	if offset > total {
		offset = total
	}
	end := offset + maxChars
	truncated := false
	nextOffset := 0
	if end < total {
		truncated = true
		nextOffset = end
	} else {
		end = total
	}
	return FetchResult{
		URL:        rawURL,
		FinalURL:   finalURL,
		Title:      title,
		Content:    string(runes[offset:end]),
		Source:     source,
		TotalChars: total,
		Offset:     offset,
		Truncated:  truncated,
		NextOffset: nextOffset,
	}
}
