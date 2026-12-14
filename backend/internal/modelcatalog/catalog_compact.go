package modelcatalog

import "encoding/json"

// DefaultAgentCatalogMaxBytes keeps multi-capability catalog listings safely
// under Pi's 50 KiB default tool output cap (with headroom for the envelope)
// so tail models (such as Seedance / Wan / Audio) are never silently dropped.
const DefaultAgentCatalogMaxBytes = 40 * 1024

// CompactCatalogForList trims verbose preset tables and disabled/zero noise
// from multi-model catalog responses and enforces a deterministic byte budget.
// It returns a new response without mutating the cached source catalog.
func CompactCatalogForList(resp *CatalogResponse, maxBytes int) *CatalogResponse {
	if resp == nil {
		return nil
	}
	if maxBytes <= 0 {
		maxBytes = DefaultAgentCatalogMaxBytes
	}
	for i := range resp.Channels {
		for j := range resp.Channels[i].Models {
			resp.Channels[i].Models[j] = compactChannelModel(resp.Channels[i].Models[j], 0)
		}
	}
	if encodedBytes(resp) <= maxBytes {
		return resp
	}
	for i := range resp.Channels {
		for j := range resp.Channels[i].Models {
			resp.Channels[i].Models[j] = compactChannelModel(resp.Channels[i].Models[j], 1)
		}
	}
	if encodedBytes(resp) <= maxBytes {
		return resp
	}
	for i := range resp.Channels {
		for j := range resp.Channels[i].Models {
			resp.Channels[i].Models[j] = compactChannelModel(resp.Channels[i].Models[j], 2)
		}
	}
	return resp
}

func encodedBytes(v any) int {
	raw, err := json.Marshal(v)
	if err != nil {
		return 0
	}
	return len(raw)
}

func compactChannelModel(item PublicChannelModel, level int) PublicChannelModel {
	if level >= 2 {
		item.CapabilityConfig = nil
		item.AudioOptions = nil
		if item.DirectorGuidance != nil && len(item.DirectorGuidance.Cautions) > 0 {
			copied := *item.DirectorGuidance
			copied.Cautions = nil
			item.DirectorGuidance = &copied
		}
		return item
	}
	if len(item.CapabilityConfig) > 0 {
		item.CapabilityConfig = compactCapabilityConfigMap(item.CapabilityConfig, level)
	}
	if item.AudioOptions != nil {
		if level >= 1 && len(item.AudioOptions.Voices) > 0 {
			copied := *item.AudioOptions
			copied.Voices = nil
			item.AudioOptions = &copied
		} else if len(item.AudioOptions.Voices) > 12 {
			copied := *item.AudioOptions
			copied.Voices = append([]AudioVoiceOption(nil), item.AudioOptions.Voices[:12]...)
			item.AudioOptions = &copied
		}
	}
	return item
}

func compactCapabilityConfigMap(src map[string]any, level int) map[string]any {
	out := make(map[string]any, len(src))
	for k, v := range src {
		switch k {
		case "image":
			if m, ok := v.(map[string]any); ok {
				out[k] = compactImageCapabilityMap(m, level)
				continue
			}
		case "video":
			if m, ok := v.(map[string]any); ok {
				out[k] = compactVideoCapabilityMap(m, level)
				continue
			}
		case "audio":
			if m, ok := v.(map[string]any); ok {
				out[k] = compactAudioCapabilityMap(m, level)
				continue
			}
		}
		out[k] = v
	}
	return out
}

func compactImageCapabilityMap(src map[string]any, level int) map[string]any {
	out := make(map[string]any, len(src))
	for k, v := range src {
		switch k {
		case "size":
			if m, ok := v.(map[string]any); ok {
				sizeMap := make(map[string]any, len(m))
				for sk, sv := range m {
					if sk == "presets" {
						continue
					}
					if sk == "allowCustom" {
						if b, ok := sv.(bool); ok && !b {
							continue
						}
					}
					sizeMap[sk] = sv
				}
				out[k] = sizeMap
				continue
			}
		case "controls":
			if level >= 1 {
				continue
			}
		case "quality", "transparentBackground", "sequentialGeneration", "responseFormat", "outputFormat":
			if isUnsupportedMap(v) {
				continue
			}
		case "references":
			if m, ok := v.(map[string]any); ok {
				slim := omitZeroNumericAndFalseMap(m)
				// Keep maxImages (even when 0) so text-only image models stay distinguishable from img2img models.
				if maxImages, exists := m["maxImages"]; exists {
					slim["maxImages"] = maxImages
				}
				if len(slim) > 0 {
					out[k] = slim
				}
				continue
			}
		}
		out[k] = v
	}
	return out
}

func compactVideoCapabilityMap(src map[string]any, level int) map[string]any {
	out := make(map[string]any, len(src))
	for k, v := range src {
		switch k {
		case "generateAudio", "watermark", "draft", "returnLastFrame", "webSearch":
			if isUnsupportedMap(v) {
				continue
			}
		case "controls":
			if level >= 1 {
				continue
			}
		case "references":
			if m, ok := v.(map[string]any); ok {
				slim := omitZeroNumericAndFalseMap(m)
				// Keep maxImages (even when 0) so text-only image models stay distinguishable from img2img models.
				if maxImages, exists := m["maxImages"]; exists {
					slim["maxImages"] = maxImages
				}
				if len(slim) > 0 {
					out[k] = slim
				}
				continue
			}
		case "scenePresets":
			if level >= 1 {
				continue
			}
			if list, ok := v.([]any); ok && len(list) > 0 {
				slim := make([]any, 0, len(list))
				for _, entry := range list {
					if em, ok := entry.(map[string]any); ok {
						item := map[string]any{}
						if id, ok := em["id"]; ok {
							item["id"] = id
						}
						if label, ok := em["label"]; ok {
							item["label"] = label
						}
						slim = append(slim, item)
					} else {
						slim = append(slim, entry)
					}
				}
				out[k] = slim
				continue
			}
		case "lastFrameOnly", "middleFrame", "referenceOrder", "preferReferenceMode", "taskTypeConstraints":
			if b, ok := v.(bool); ok && !b {
				continue
			}
		}
		out[k] = v
	}
	return out
}

func compactAudioCapabilityMap(src map[string]any, level int) map[string]any {
	out := make(map[string]any, len(src))
	for k, v := range src {
		if k == "voices" {
			if level >= 1 {
				continue
			}
			if list, ok := v.([]any); ok && len(list) > 12 {
				out[k] = list[:12]
				continue
			}
			if list, ok := v.([]string); ok && len(list) > 12 {
				out[k] = list[:12]
				continue
			}
		}
		if b, ok := v.(bool); ok && !b {
			continue
		}
		out[k] = v
	}
	return out
}

func isUnsupportedMap(v any) bool {
	m, ok := v.(map[string]any)
	if !ok {
		return false
	}
	supported, exists := m["supported"].(bool)
	return exists && !supported
}

func omitZeroNumericAndFalseMap(src map[string]any) map[string]any {
	out := make(map[string]any, len(src))
	for k, v := range src {
		switch typed := v.(type) {
		case bool:
			if !typed {
				continue
			}
		case int:
			if typed == 0 {
				continue
			}
		case int64:
			if typed == 0 {
				continue
			}
		case float64:
			if typed == 0 {
				continue
			}
		}
		out[k] = v
	}
	return out
}
