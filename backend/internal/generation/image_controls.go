package generation

import (
	"math"
	"strconv"
	"strings"

	"qisitv/backend/internal/modelcatalog"
)

func resolvedImageOutputFormat(profile *ImageCapabilityConfig, config Config, fallbackDefault bool) string {
	candidate := strings.ToLower(strings.TrimSpace(firstNonEmpty(config.OutputFormat, config.SeedreamOutputFormat)))
	if profile != nil {
		if len(profile.OutputFormat.Values) > 0 {
			for _, allowed := range profile.OutputFormat.Values {
				if strings.EqualFold(allowed, candidate) {
					return strings.ToLower(strings.TrimSpace(allowed))
				}
			}
			if fallbackDefault {
				if def := strings.ToLower(strings.TrimSpace(profile.OutputFormat.Default)); def != "" {
					return def
				}
				return strings.ToLower(strings.TrimSpace(profile.OutputFormat.Values[0]))
			}
			return ""
		}
		if candidate != "" && profile.OutputFormat.Supported {
			return candidate
		}
		if fallbackDefault && profile.OutputFormat.Supported {
			if def := strings.ToLower(strings.TrimSpace(profile.OutputFormat.Default)); def != "" {
				return def
			}
			return "png"
		}
		return ""
	}
	if candidate != "" {
		return candidate
	}
	if fallbackDefault {
		return "png"
	}
	return ""
}

func applyDeclaredImageControls(profile *ImageCapabilityConfig, config Config, options map[string]any) {
	if profile == nil || len(profile.Controls) == 0 || len(config.ImageControls) == 0 {
		return
	}
	effectiveFormat, _ := options["output_format"].(string)
	if effectiveFormat == "" {
		effectiveFormat = strings.ToLower(strings.TrimSpace(profile.OutputFormat.Default))
	}
	effectiveLayers, _ := options["layer_decomposition"].(bool)
	if !effectiveLayers {
		if raw, ok := config.ImageControls["layer_decomposition"]; ok {
			if parsed, ok := coerceControlBool(raw); ok {
				effectiveLayers = parsed
			}
		}
	}
	contextValues := map[string]any{
		"output_format":       effectiveFormat,
		"layer_decomposition": effectiveLayers,
	}
	sizeParam := strings.ToLower(strings.TrimSpace(profile.Size.Parameter))
	sizeOwnsAspectRatio := sizeParam == "aspect_ratio" || (sizeParam == "size" && len(profile.Size.Presets) > 0)
	for key, spec := range profile.Controls {
		if sizeOwnsAspectRatio && key == "aspect_ratio" {
			continue
		}
		raw, exists := config.ImageControls[key]
		if !exists || raw == nil {
			continue
		}
		if !imageControlVisible(spec.VisibleWhen, contextValues, config.ImageControls) {
			continue
		}
		coerced, ok := coerceControlValue(spec, raw)
		if !ok {
			continue
		}
		setDotPathOption(options, key, coerced)
	}
}

func imageControlVisible(visibleWhen map[string]any, contextValues, rawControls map[string]any) bool {
	for depKey, expected := range visibleWhen {
		actual, ok := contextValues[depKey]
		if !ok {
			actual = rawControls[depKey]
		}
		if !controlValuesEqual(actual, expected) {
			return false
		}
	}
	return true
}

func controlValuesEqual(actual, expected any) bool {
	if ab, ok := coerceControlBool(actual); ok {
		if eb, ok := coerceControlBool(expected); ok {
			return ab == eb
		}
	}
	return strings.EqualFold(strings.TrimSpace(formatControlScalar(actual)), strings.TrimSpace(formatControlScalar(expected)))
}

func formatControlScalar(v any) string {
	switch typed := v.(type) {
	case string:
		return typed
	case bool:
		return strconv.FormatBool(typed)
	case int:
		return strconv.Itoa(typed)
	case int64:
		return strconv.FormatInt(typed, 10)
	case float64:
		return strconv.FormatFloat(typed, 'f', -1, 64)
	default:
		return ""
	}
}

func coerceControlBool(v any) (bool, bool) {
	switch typed := v.(type) {
	case bool:
		return typed, true
	case string:
		switch strings.ToLower(strings.TrimSpace(typed)) {
		case "true", "1":
			return true, true
		case "false", "0":
			return false, true
		}
	}
	return false, false
}

func coerceControlValue(spec modelcatalog.ImageControlSpec, raw any) (any, bool) {
	switch strings.ToLower(strings.TrimSpace(spec.Type)) {
	case "boolean":
		return coerceControlBool(raw)
	case "integer":
		var n float64
		switch typed := raw.(type) {
		case int:
			n = float64(typed)
		case int64:
			n = float64(typed)
		case float64:
			if math.IsNaN(typed) || math.IsInf(typed, 0) {
				return nil, false
			}
			n = typed
		case string:
			trimmed := strings.TrimSpace(typed)
			if trimmed == "" {
				return nil, false
			}
			parsed, err := strconv.ParseFloat(trimmed, 64)
			if err != nil || math.IsNaN(parsed) || math.IsInf(parsed, 0) {
				return nil, false
			}
			n = parsed
		default:
			return nil, false
		}
		if math.Trunc(n) != n {
			return nil, false
		}
		if spec.Min != nil && n < *spec.Min {
			return nil, false
		}
		if spec.Max != nil && n > *spec.Max {
			return nil, false
		}
		if spec.Step != nil && *spec.Step > 0 {
			if math.Trunc(*spec.Step) != *spec.Step {
				return nil, false
			}
			step := int64(*spec.Step)
			base := int64(0)
			if spec.Min != nil && math.Trunc(*spec.Min) == *spec.Min {
				base = int64(*spec.Min)
			}
			if (int64(n)-base)%step != 0 {
				return nil, false
			}
		}
		if len(spec.Enum) > 0 && !numberMatchesControlEnum(n, spec.Enum) {
			return nil, false
		}
		return int64(n), true
	case "number":
		var n float64
		switch typed := raw.(type) {
		case int:
			n = float64(typed)
		case int64:
			n = float64(typed)
		case float64:
			if math.IsNaN(typed) || math.IsInf(typed, 0) {
				return nil, false
			}
			n = typed
		case string:
			trimmed := strings.TrimSpace(typed)
			if trimmed == "" {
				return nil, false
			}
			parsed, err := strconv.ParseFloat(trimmed, 64)
			if err != nil || math.IsNaN(parsed) || math.IsInf(parsed, 0) {
				return nil, false
			}
			n = parsed
		default:
			return nil, false
		}
		if spec.Min != nil && n < *spec.Min {
			return nil, false
		}
		if spec.Max != nil && n > *spec.Max {
			return nil, false
		}
		if len(spec.Enum) > 0 && !numberMatchesControlEnum(n, spec.Enum) {
			return nil, false
		}
		return n, true
	case "string":
		str, ok := raw.(string)
		if !ok {
			return nil, false
		}
		trimmed := strings.TrimSpace(str)
		if trimmed == "" {
			return nil, false
		}
		if len(spec.Enum) > 0 {
			matched := ""
			for _, allowed := range spec.Enum {
				if s, ok := allowed.(string); ok && strings.EqualFold(s, trimmed) {
					matched = s
					break
				}
			}
			if matched == "" {
				return nil, false
			}
			trimmed = matched
		}
		if spec.MaxChars > 0 && len([]rune(trimmed)) > spec.MaxChars {
			return nil, false
		}
		return trimmed, true
	default:
		return raw, true
	}
}

func numberMatchesControlEnum(target float64, enum []any) bool {
	for _, allowed := range enum {
		switch typed := allowed.(type) {
		case int:
			if float64(typed) == target {
				return true
			}
		case int64:
			if float64(typed) == target {
				return true
			}
		case float64:
			if typed == target {
				return true
			}
		}
	}
	return false
}

func setDotPathOption(target map[string]any, path string, value any) {
	parts := strings.Split(path, ".")
	current := target
	for i := 0; i < len(parts)-1; i++ {
		segment := strings.TrimSpace(parts[i])
		if segment == "" {
			return
		}
		next, ok := current[segment].(map[string]any)
		if !ok || next == nil {
			next = map[string]any{}
			current[segment] = next
		}
		current = next
	}
	leaf := strings.TrimSpace(parts[len(parts)-1])
	if leaf == "" {
		return
	}
	current[leaf] = value
}
