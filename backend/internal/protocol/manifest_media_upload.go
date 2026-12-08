package protocol

import (
	"encoding/json"
	"fmt"
	"net"
	"net/url"
	"regexp"
	"strings"
)

var (
	passthroughMediaSchemePattern = regexp.MustCompile(`^[a-z][a-z0-9+.-]{1,23}$`)
	passthroughMediaIDPattern     = regexp.MustCompile(`^[A-Za-z0-9._:-]+(?:/[A-Za-z0-9._:-]+)*$`)
	reservedMediaSchemes          = map[string]struct{}{
		"http": {}, "https": {}, "file": {}, "data": {}, "blob": {}, "javascript": {},
		"vbscript": {}, "ftp": {}, "ftps": {}, "ws": {}, "wss": {}, "about": {}, "mailto": {}, "tel": {}, "resource": {},
	}
)

func validatePassthroughMediaSchemes(schemes []string) ([]string, error) {
	if len(schemes) == 0 {
		return nil, nil
	}
	seen := make(map[string]struct{}, len(schemes))
	normalized := make([]string, 0, len(schemes))
	for _, raw := range schemes {
		scheme := strings.ToLower(strings.TrimSpace(raw))
		scheme = strings.TrimSuffix(scheme, "://")
		scheme = strings.TrimSuffix(scheme, ":")
		if !passthroughMediaSchemePattern.MatchString(scheme) {
			return nil, fmt.Errorf("invalid passthroughMediaSchemes entry %q", raw)
		}
		if _, reserved := reservedMediaSchemes[scheme]; reserved {
			return nil, fmt.Errorf("passthroughMediaSchemes cannot declare reserved scheme %q", scheme)
		}
		if _, dup := seen[scheme]; dup {
			continue
		}
		seen[scheme] = struct{}{}
		normalized = append(normalized, scheme)
	}
	return normalized, nil
}

// CustomMediaURIScheme returns the lowercase scheme when rawURL uses a custom
// `<scheme>://...` asset reference (excluding standard web/inline schemes).
func CustomMediaURIScheme(rawURL string) string {
	trimmed := strings.TrimSpace(rawURL)
	idx := strings.Index(trimmed, "://")
	if idx <= 0 {
		return ""
	}
	scheme := strings.ToLower(trimmed[:idx])
	if !passthroughMediaSchemePattern.MatchString(scheme) {
		return ""
	}
	if _, reserved := reservedMediaSchemes[scheme]; reserved {
		return ""
	}
	return scheme
}

// MatchesPassthroughMediaURI validates that rawURL is a safe custom-scheme
// media identifier (e.g. `asset://asset-123` or `qasset://...`) permitted by
// the provider's declared PassthroughMediaSchemes.
func MatchesPassthroughMediaURI(rawURL string, schemes []string) bool {
	if len(schemes) == 0 {
		return false
	}
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" || len(trimmed) > 512 {
		return false
	}
	scheme := CustomMediaURIScheme(trimmed)
	if scheme == "" {
		return false
	}
	allowed := false
	for _, candidate := range schemes {
		if strings.EqualFold(strings.TrimSpace(candidate), scheme) {
			allowed = true
			break
		}
	}
	if !allowed {
		return false
	}
	rest := trimmed[len(scheme)+3:]
	if rest == "" || strings.Contains(rest, "..") || strings.ContainsAny(rest, " \t\r\n?#@\\") {
		return false
	}
	return passthroughMediaIDPattern.MatchString(rest)
}

// firstPathJSONValue keeps scalar response fields string-like while allowing
// providers to return tool arguments as an object instead of a JSON string.
// The platform tool contract always stores arguments as JSON text.
func firstPathJSONValue(payload map[string]any, paths ...string) string {
	for _, path := range paths {
		value := pathValue(payload, path)
		switch typed := value.(type) {
		case string:
			if strings.TrimSpace(typed) != "" {
				return strings.TrimSpace(typed)
			}
		case nil:
			continue
		default:
			encoded, err := json.Marshal(typed)
			if err == nil && len(encoded) > 0 {
				return string(encoded)
			}
		}
	}
	return ""
}

func isRelativePath(path string) bool {
	parsed, err := url.Parse(strings.TrimSpace(path))
	return err == nil && parsed.Path != "" && strings.HasPrefix(parsed.Path, "/") && !strings.HasPrefix(parsed.Path, "//") && parsed.Host == "" && parsed.User == nil && parsed.Scheme == ""
}

func validateManifestMediaUpload(upload ManifestMediaUpload, providerBaseURL string) error {
	rawURL := strings.TrimSpace(upload.URL)
	rawPath := strings.TrimSpace(upload.Path)
	if rawURL == "" && rawPath == "" {
		return fmt.Errorf("url or path is required")
	}
	if rawURL != "" {
		parsed, err := url.Parse(rawURL)
		if err != nil || parsed.Scheme != "https" || parsed.Host == "" || parsed.User != nil || parsed.Fragment != "" || !strings.HasPrefix(parsed.Path, "/") {
			return fmt.Errorf("invalid url %q", upload.URL)
		}
		uploadHost := strings.ToLower(parsed.Hostname())
		if !isPublicDomainHost(uploadHost) {
			return fmt.Errorf("invalid url host %q", upload.URL)
		}
		baseParsed, baseErr := url.Parse(strings.TrimSpace(providerBaseURL))
		if baseErr != nil || baseParsed.Host == "" || !relatedUploadDomain(uploadHost, strings.ToLower(baseParsed.Hostname())) {
			return fmt.Errorf("upload url host %q must match or share domain lineage with provider baseUrl", uploadHost)
		}
	}
	if rawPath != "" && !isRelativePath(rawPath) {
		return fmt.Errorf("invalid path %q", upload.Path)
	}
	if len(upload.URLPaths) == 0 {
		return fmt.Errorf("urlPaths is required")
	}
	return nil
}

func isPublicDomainHost(host string) bool {
	if host == "" || host == "localhost" || strings.HasSuffix(host, ".localhost") || strings.HasSuffix(host, ".local") {
		return false
	}
	return net.ParseIP(host) == nil && strings.Contains(host, ".")
}

func relatedUploadDomain(a, b string) bool {
	if a == "" || b == "" {
		return false
	}
	return a == b || strings.HasSuffix(a, "."+b) || strings.HasSuffix(b, "."+a)
}

func (u ManifestMediaUpload) ParseResponse(body []byte) (string, error) {
	payload, err := decodeObject(body)
	if err != nil {
		return "", err
	}
	message := firstPathValue(payload, u.MessagePaths...)
	if manifestError(payload, u.ErrorPaths, u.SuccessCodes) {
		if message == "" {
			message = "参考素材上传失败"
		}
		return "", fmt.Errorf("%s", message)
	}
	link := firstPathValue(payload, u.URLPaths...)
	if link == "" {
		if message != "" {
			return "", fmt.Errorf("%s", message)
		}
		return "", fmt.Errorf("参考素材上传未返回访问地址")
	}
	return link, nil
}
