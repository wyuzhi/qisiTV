package modelcatalog

import (
	"regexp"
	"strings"
	"unicode/utf8"
)

var validScenePresetIDPattern = regexp.MustCompile(`^[a-z0-9_-]{1,32}$`)

func normalizeCatalogVideoScenePresets(raw any) ([]map[string]any, bool) {
	items, ok := raw.([]any)
	if !ok || len(items) > 24 {
		return nil, false
	}
	presets := make([]map[string]any, 0, len(items))
	seen := make(map[string]bool, len(items))
	for _, entry := range items {
		obj, ok := entry.(map[string]any)
		if !ok {
			return nil, false
		}
		id, ok := catalogString(obj["id"])
		id = strings.ToLower(id)
		if !ok || id == "" || id == "none" || !validScenePresetIDPattern.MatchString(id) {
			return nil, false
		}
		if seen[id] {
			continue
		}
		label, ok := catalogString(obj["label"])
		if !ok || label == "" || utf8.RuneCountInString(label) > 24 {
			return nil, false
		}
		item := map[string]any{"id": id, "label": label}
		if rawShort, exists := obj["shortLabel"]; exists && rawShort != nil {
			shortLabel, ok := catalogString(rawShort)
			if !ok || utf8.RuneCountInString(shortLabel) > 16 {
				return nil, false
			}
			if shortLabel != "" {
				item["shortLabel"] = shortLabel
			}
		}
		if rawDesc, exists := obj["description"]; exists && rawDesc != nil {
			desc, ok := catalogString(rawDesc)
			if !ok || utf8.RuneCountInString(desc) > 80 {
				return nil, false
			}
			if desc != "" {
				item["description"] = desc
			}
		}
		seen[id] = true
		presets = append(presets, item)
	}
	return presets, true
}
