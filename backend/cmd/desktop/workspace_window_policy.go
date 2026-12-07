package main

import (
	"errors"
	"net/url"
	"path"
	"regexp"
	"strings"
	"unicode"
)

const (
	workspaceWindowHelperFlag = "--workspace-window-helper"
	maxWorkspaceWindows       = 10
)

var (
	workspaceWindowIDPattern = regexp.MustCompile(`^[A-Za-z0-9._-]{1,128}$`)

	errWorkspaceWindowInvalidTarget = errors.New("目标页面路径无效")
	errWorkspaceWindowLimitReached  = errors.New("最多可同时打开 10 个独立窗口，请先关闭不需要的窗口")
	errWorkspaceWindowUnavailable   = errors.New("本地工作区尚未就绪，暂时无法打开新窗口")
)

var allowedWorkspaceQueryKeys = map[string]struct{}{
	"canvasId":  {},
	"agent":     {},
	"mode":      {},
	"tab":       {},
	"section":   {},
	"projectId": {},
}

func normalizeWorkspaceWindowTarget(rawPath string) (cleanPath string, canvasID string, err error) {
	trimmed := strings.TrimSpace(rawPath)
	if trimmed == "" {
		return "/", "", nil
	}
	if strings.ContainsAny(trimmed, "\\\r\n\t\x00") {
		return "", "", errWorkspaceWindowInvalidTarget
	}
	if !strings.HasPrefix(trimmed, "/") || strings.HasPrefix(trimmed, "//") {
		return "", "", errWorkspaceWindowInvalidTarget
	}
	parsed, parseErr := url.Parse(trimmed)
	if parseErr != nil || parsed.Scheme != "" || parsed.Host != "" || parsed.User != nil || parsed.Opaque != "" {
		return "", "", errWorkspaceWindowInvalidTarget
	}
	rawSegments := strings.Split(parsed.Path, "/")
	for _, seg := range rawSegments {
		if seg == ".." {
			return "", "", errWorkspaceWindowInvalidTarget
		}
	}
	cleaned := path.Clean("/" + strings.TrimPrefix(parsed.Path, "/"))
	if cleaned == "" {
		cleaned = "/"
	}
	for _, blocked := range []string{"/api", "/resources", "/media", "/__window", "/__desktop"} {
		if cleaned == blocked || strings.HasPrefix(cleaned, blocked+"/") {
			return "", "", errWorkspaceWindowInvalidTarget
		}
	}

	if strings.HasPrefix(cleaned, "/canvas/") {
		rest := strings.TrimPrefix(cleaned, "/canvas/")
		if rest == "" || strings.Contains(rest, "/") || !workspaceWindowIDPattern.MatchString(rest) {
			return "", "", errWorkspaceWindowInvalidTarget
		}
		canvasID = rest
	}

	filteredQuery := url.Values{}
	if parsed.RawQuery != "" {
		parsedQuery, qErr := url.ParseQuery(parsed.RawQuery)
		if qErr != nil {
			return "", "", errWorkspaceWindowInvalidTarget
		}
		for key, values := range parsedQuery {
			if _, ok := allowedWorkspaceQueryKeys[key]; !ok || len(values) == 0 {
				continue
			}
			val := strings.TrimSpace(values[0])
			if val == "" || len(val) > 128 || strings.ContainsAny(val, "\r\n\t\x00") {
				continue
			}
			if key == "canvasId" || key == "projectId" {
				if !workspaceWindowIDPattern.MatchString(val) {
					return "", "", errWorkspaceWindowInvalidTarget
				}
			}
			filteredQuery.Set(key, val)
		}
	}
	if canvasID == "" && (cleaned == "/" || cleaned == "/create" || cleaned == "/launch") {
		if qid := filteredQuery.Get("canvasId"); qid != "" {
			canvasID = qid
		}
	}
	if encoded := filteredQuery.Encode(); encoded != "" {
		return cleaned + "?" + encoded, canvasID, nil
	}
	return cleaned, canvasID, nil
}

func normalizeWorkspaceWindowTheme(raw string) string {
	if strings.EqualFold(strings.TrimSpace(raw), "light") {
		return "light"
	}
	return "dark"
}

func normalizeWorkspaceWindowTitle(raw string) string {
	var b strings.Builder
	count := 0
	for _, r := range strings.TrimSpace(raw) {
		if unicode.IsControl(r) {
			continue
		}
		if count >= 100 {
			break
		}
		b.WriteRune(r)
		count++
	}
	title := strings.TrimSpace(b.String())
	if title == "" {
		return "BeefTV"
	}
	if strings.EqualFold(title, "BeefTV") || strings.HasSuffix(title, "— BeefTV") || strings.HasSuffix(title, "- BeefTV") {
		return title
	}
	return title + " — BeefTV"
}

func normalizeWorkspaceCanvasID(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || !workspaceWindowIDPattern.MatchString(trimmed) {
		return ""
	}
	return trimmed
}

func isAllowedWorkspaceWindowNavigationURL(rawURL, allowedOrigin string) bool {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return false
	}
	if strings.EqualFold(trimmed, "about:blank") {
		return true
	}
	allowed, err := url.Parse(strings.TrimSpace(allowedOrigin))
	if err != nil || allowed.Scheme != "http" || allowed.Hostname() != "127.0.0.1" || allowed.Port() == "" {
		return false
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.User != nil {
		return false
	}
	if strings.EqualFold(parsed.Scheme, "blob") {
		// Allow same-origin blob: URLs (e.g. local previews/downloads).
		inner, innerErr := url.Parse(parsed.Opaque)
		return innerErr == nil && strings.EqualFold(inner.Scheme, "http") && strings.EqualFold(inner.Host, allowed.Host)
	}
	return strings.EqualFold(parsed.Scheme, "http") && strings.EqualFold(parsed.Host, allowed.Host)
}

func isAllowedWorkspaceExternalURL(rawURL, allowedOrigin string) bool {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" || len(trimmed) > 2048 || strings.ContainsAny(trimmed, "\r\n\t\x00") {
		return false
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.User != nil {
		return false
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "https" && scheme != "http" {
		return false
	}
	if strings.TrimSpace(parsed.Hostname()) == "" {
		return false
	}
	if allowedOrigin != "" {
		if allowed, aErr := url.Parse(strings.TrimSpace(allowedOrigin)); aErr == nil &&
			strings.EqualFold(parsed.Scheme, allowed.Scheme) &&
			strings.EqualFold(parsed.Host, allowed.Host) {
			return false
		}
	}
	return true
}
