package modelcatalog

import (
	"encoding/json"
	"strings"
)

func NormalizeCatalogModelType(value string) string {
	normalized := strings.ToLower(strings.TrimSpace(value))
	switch normalized {
	case "text", "image", "video", "audio":
		return normalized
	default:
		return ""
	}
}

func NormalizeCatalogOptions(options []ChannelModelCatalogOption) []ChannelModelCatalogOption {
	seen := make(map[string]bool, len(options))
	normalized := make([]ChannelModelCatalogOption, 0, len(options))
	for _, option := range options {
		value := strings.TrimSpace(option.Value)
		if value == "" || seen[value] {
			continue
		}
		seen[value] = true
		normalized = append(normalized, ChannelModelCatalogOption{Value: value, Label: strings.TrimSpace(option.Label)})
	}
	return normalized
}

func NormalizeCatalogEndpointTypes(values []string) []string {
	seen := make(map[string]bool, len(values))
	normalized := make([]string, 0, len(values))
	for _, value := range values {
		item := strings.TrimSpace(value)
		if item == "" || seen[item] {
			continue
		}
		seen[item] = true
		normalized = append(normalized, item)
	}
	return normalized
}

func NormalizeCatalogInputModalities(groups ...[]string) []string {
	seen := map[string]bool{}
	var normalized []string
	for _, group := range groups {
		for _, raw := range group {
			item := strings.ToLower(strings.TrimSpace(raw))
			switch {
			case item == "text" || item == "image" || item == "video" || item == "audio":
			case item == "vision" || strings.HasPrefix(item, "image/"):
				item = "image"
			case item == "video/mp4":
				item = "video"
			case item == "audio/wav":
				item = "audio"
			default:
				item = ""
			}
			if item == "" || seen[item] {
				continue
			}
			seen[item] = true
			normalized = append(normalized, item)
		}
	}
	return normalized
}

var canonicalReasoningEfforts = []string{"none", "minimal", "low", "medium", "high", "xhigh", "max"}

// ParseCatalogReasoningEfforts accepts both OpenAI/BeefTV object lists
// (`[{"value":"low","id":"low"}]`) and plain string arrays (`["none","low","high"]`).
func ParseCatalogReasoningEfforts(raw json.RawMessage) []string {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return nil
	}
	var asStrings []string
	if err := json.Unmarshal(raw, &asStrings); err == nil {
		return NormalizeCatalogReasoningEfforts(asStrings)
	}
	var asObjects []struct {
		Value string `json:"value"`
		ID    string `json:"id"`
	}
	if err := json.Unmarshal(raw, &asObjects); err == nil {
		values := make([]string, 0, len(asObjects))
		for _, item := range asObjects {
			if v := strings.TrimSpace(item.Value); v != "" {
				values = append(values, v)
			} else if id := strings.TrimSpace(item.ID); id != "" {
				values = append(values, id)
			}
		}
		return NormalizeCatalogReasoningEfforts(values)
	}
	return nil
}

// NormalizeCatalogReasoningEfforts normalizes aliases ("off"/"disabled" -> "none"),
// drops unknown values, deduplicates, and returns efforts in canonical ascending order.
func NormalizeCatalogReasoningEfforts(groups ...[]string) []string {
	present := map[string]bool{}
	for _, group := range groups {
		for _, raw := range group {
			item := strings.ToLower(strings.TrimSpace(raw))
			switch item {
			case "off", "disabled", "none":
				present["none"] = true
			case "minimal", "low", "medium", "high", "xhigh", "max":
				present[item] = true
			}
		}
	}
	if len(present) == 0 {
		return nil
	}
	normalized := make([]string, 0, len(present))
	for _, effort := range canonicalReasoningEfforts {
		if present[effort] {
			normalized = append(normalized, effort)
		}
	}
	return normalized
}
