package assistantturns

import (
	"errors"
	"fmt"
	"net/url"
	"reflect"
	"regexp"
	"sort"
	"strings"
	"unicode/utf8"

	"infinite-canvas/backend/internal/generation"
	"infinite-canvas/backend/internal/protocol"
)

var (
	externalAssetIDPattern       = regexp.MustCompile(`^external:[A-Za-z0-9._:/-]{1,180}$`)
	externalAssetMimeTypePattern = regexp.MustCompile(`^[A-Za-z0-9.+-]+/[A-Za-z0-9.+-]+$`)
)

// CanonicalExternalAssetID returns the canonical "external:<id>" form.
func CanonicalExternalAssetID(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	if strings.HasPrefix(trimmed, "external:") {
		return trimmed
	}
	return "external:" + trimmed
}

// IsValidExternalAssetID validates a canonical external asset ID, allowing
// safe "/" path segments while rejecting "..", "//", and leading/trailing "/".
func IsValidExternalAssetID(id string) bool {
	if !externalAssetIDPattern.MatchString(id) {
		return false
	}
	rest := strings.TrimPrefix(id, "external:")
	if rest == "" || strings.HasPrefix(rest, "/") || strings.HasSuffix(rest, "/") || strings.Contains(rest, "//") || strings.Contains(rest, "..") {
		return false
	}
	return true
}

func hasControlRune(text string) bool {
	for _, r := range text {
		if r < 0x20 || r == 0x7f {
			return true
		}
	}
	return false
}

func sanitizeBoundedStringList(values []string, maxItems int, maxRunes int, field string) ([]string, error) {
	if len(values) == 0 {
		return nil, nil
	}
	seen := make(map[string]struct{}, len(values))
	out := make([]string, 0, min(len(values), maxItems))
	for _, raw := range values {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			continue
		}
		if hasControlRune(trimmed) || utf8.RuneCountInString(trimmed) > maxRunes {
			return nil, fmt.Errorf("外部素材 %s 参数无效", field)
		}
		if _, dup := seen[trimmed]; dup {
			continue
		}
		if len(out) >= maxItems {
			return nil, fmt.Errorf("外部素材 %s 数量超过上限（最多 %d 项）", field, maxItems)
		}
		seen[trimmed] = struct{}{}
		out = append(out, trimmed)
	}
	if len(out) == 0 {
		return nil, nil
	}
	sort.Strings(out)
	return out, nil
}

func sanitizeExternalPreviewURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}
	if len(trimmed) > 2048 || hasControlRune(trimmed) || strings.ContainsAny(trimmed, " \t\r\n\\") {
		return "", errors.New("外部素材预览地址无效")
	}
	if strings.HasPrefix(trimmed, "/api/resources/") {
		if strings.Contains(trimmed, "..") || strings.HasPrefix(trimmed, "//") {
			return "", errors.New("外部素材预览地址无效")
		}
		return trimmed, nil
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Hostname() == "" || parsed.User != nil {
		return "", errors.New("外部素材预览地址无效")
	}
	return trimmed, nil
}

// SanitizeExternalAssetRef is the single canonical sanitizer and bounds validator
// shared across HTTP scope admission, turn persistence, and canvas node snapshots.
// When enforceSchemes is true, ProviderAsset.URI must also match allowedSchemes.
func SanitizeExternalAssetRef(ref ExternalAssetRef, allowedSchemes []string, enforceSchemes bool) (ExternalAssetRef, error) {
	id := strings.TrimSpace(ref.ID)
	if !IsValidExternalAssetID(id) {
		return ExternalAssetRef{}, errors.New("外部素材标识格式无效")
	}
	kind := strings.ToLower(strings.TrimSpace(ref.Kind))
	if kind != "image" && kind != "video" && kind != "audio" {
		return ExternalAssetRef{}, errors.New("外部素材仅支持图片、视频或音频类型")
	}
	uri := strings.TrimSpace(ref.ProviderAsset.URI)
	if protocol.CustomMediaURIScheme(uri) == "" {
		return ExternalAssetRef{}, errors.New("外部素材标识不受当前已启用协议支持或格式无效")
	}
	if enforceSchemes && !protocol.MatchesPassthroughMediaURI(uri, allowedSchemes) {
		return ExternalAssetRef{}, errors.New("外部素材标识不受当前已启用协议支持或格式无效")
	}
	title := strings.TrimSpace(strings.NewReplacer("\r", " ", "\n", " ", "\t", " ").Replace(ref.Title))
	if hasControlRune(title) || utf8.RuneCountInString(title) > 200 {
		return ExternalAssetRef{}, errors.New("外部素材标题无效或超出长度上限")
	}
	protocols, err := sanitizeBoundedStringList(ref.ProviderAsset.Protocols, 32, 120, "protocols")
	if err != nil {
		return ExternalAssetRef{}, err
	}
	models, err := sanitizeBoundedStringList(ref.ProviderAsset.Models, 32, 120, "models")
	if err != nil {
		return ExternalAssetRef{}, err
	}
	sourceID := strings.TrimSpace(ref.ProviderAsset.SourceID)
	sourceName := strings.TrimSpace(strings.NewReplacer("\r", " ", "\n", " ", "\t", " ").Replace(ref.ProviderAsset.SourceName))
	if hasControlRune(sourceID) || utf8.RuneCountInString(sourceID) > 120 || hasControlRune(sourceName) || utf8.RuneCountInString(sourceName) > 120 {
		return ExternalAssetRef{}, errors.New("外部素材来源信息无效")
	}
	previewURL, err := sanitizeExternalPreviewURL(ref.PreviewURL)
	if err != nil {
		return ExternalAssetRef{}, err
	}
	mimeType := strings.TrimSpace(ref.MimeType)
	if mimeType != "" && (len(mimeType) > 100 || !externalAssetMimeTypePattern.MatchString(mimeType)) {
		return ExternalAssetRef{}, errors.New("外部素材 MIME 类型无效")
	}
	if ref.Width < 0 || ref.Height < 0 || ref.DurationMs < 0 {
		return ExternalAssetRef{}, errors.New("外部素材尺寸或时长无效")
	}
	return ExternalAssetRef{
		ID:         id,
		Title:      title,
		Kind:       kind,
		PreviewURL: previewURL,
		MimeType:   mimeType,
		Width:      ref.Width,
		Height:     ref.Height,
		DurationMs: ref.DurationMs,
		ProviderAsset: generation.ProviderAssetRef{
			URI:        uri,
			Protocols:  protocols,
			Models:     models,
			SourceID:   sourceID,
			SourceName: sourceName,
		},
	}, nil
}

func NormalizeExternalAssetRef(ref ExternalAssetRef) ExternalAssetRef {
	out := ExternalAssetRef{
		ID:         CanonicalExternalAssetID(ref.ID),
		Title:      strings.TrimSpace(ref.Title),
		Kind:       strings.ToLower(strings.TrimSpace(ref.Kind)),
		PreviewURL: strings.TrimSpace(ref.PreviewURL),
		MimeType:   strings.TrimSpace(ref.MimeType),
		Width:      ref.Width,
		Height:     ref.Height,
		DurationMs: ref.DurationMs,
	}
	out.ProviderAsset.URI = strings.TrimSpace(ref.ProviderAsset.URI)
	out.ProviderAsset.SourceID = strings.TrimSpace(ref.ProviderAsset.SourceID)
	out.ProviderAsset.SourceName = strings.TrimSpace(ref.ProviderAsset.SourceName)
	if len(ref.ProviderAsset.Protocols) > 0 {
		out.ProviderAsset.Protocols = uniqueSorted(ref.ProviderAsset.Protocols)
	}
	if len(ref.ProviderAsset.Models) > 0 {
		out.ProviderAsset.Models = uniqueSorted(ref.ProviderAsset.Models)
	}
	return out
}

func NormalizeExternalAssetRefs(items []ExternalAssetRef) []ExternalAssetRef {
	if len(items) == 0 {
		return nil
	}
	byID := make(map[string]ExternalAssetRef, len(items))
	for _, raw := range items {
		item := NormalizeExternalAssetRef(raw)
		if item.ID == "" {
			continue
		}
		byID[item.ID] = item
	}
	if len(byID) == 0 {
		return nil
	}
	out := make([]ExternalAssetRef, 0, len(byID))
	for _, item := range byID {
		out = append(out, item)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

func sameExternalAssetCompatibility(a, b ExternalAssetRef) bool {
	na := NormalizeExternalAssetRef(a)
	nb := NormalizeExternalAssetRef(b)
	return na.ProviderAsset.URI == nb.ProviderAsset.URI &&
		na.Kind == nb.Kind &&
		reflect.DeepEqual(na.ProviderAsset.Protocols, nb.ProviderAsset.Protocols) &&
		reflect.DeepEqual(na.ProviderAsset.Models, nb.ProviderAsset.Models)
}

// MergeExternalAssetRefs merges newly validated references into an open round,
// rejecting any attempt to mutate an existing ID's URI, kind, protocols, or models.
func MergeExternalAssetRefs(existing, incoming []ExternalAssetRef) ([]ExternalAssetRef, error) {
	if len(incoming) == 0 {
		return NormalizeExternalAssetRefs(existing), nil
	}
	byID := make(map[string]ExternalAssetRef, len(existing)+len(incoming))
	for _, item := range NormalizeExternalAssetRefs(existing) {
		byID[item.ID] = item
	}
	for _, raw := range incoming {
		item := NormalizeExternalAssetRef(raw)
		if item.ID == "" {
			continue
		}
		if prev, exists := byID[item.ID]; exists && !sameExternalAssetCompatibility(prev, item) {
			return nil, &Error{Reason: "external_asset_conflict", Message: "执行中不能替换同一外部素材的标识、类型或兼容渠道范围"}
		}
		byID[item.ID] = item
	}
	out := make([]ExternalAssetRef, 0, len(byID))
	for _, item := range byID {
		out = append(out, item)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out, nil
}
