package modelcatalog

import (
	"encoding/json"
	"math"
	"strings"
)

// A managed declaration needs a version and explicit counts for each media
// kind. Missing counts must not turn into unsupported inputs after decoding.
func NormalizeVersionedVideoCapability(raw json.RawMessage, version string) (map[string]any, bool) {
	if strings.TrimSpace(version) == "" {
		return nil, false
	}
	video, ok := NormalizeCatalogVideoCapability(raw)
	if !ok {
		return nil, false
	}
	refs := video["references"].(map[string]any)
	for _, key := range []string{"maxImages", "maxVideos", "maxAudios"} {
		if _, present := refs[key]; !present {
			return nil, false
		}
	}
	return video, true
}

// NormalizeCatalogVideoCapability copies a gateway video_capabilities object
// using the existing BeefTV VideoCapabilityConfig field names and bounds.
// Omitted nested limits stay omitted so callers do not persist implicit zeros.
func NormalizeCatalogVideoCapability(raw json.RawMessage) (map[string]any, bool) {
	if len(strings.TrimSpace(string(raw))) == 0 || strings.TrimSpace(string(raw)) == "null" {
		return nil, false
	}
	var payload any
	if json.Unmarshal(raw, &payload) != nil {
		return nil, false
	}
	object, ok := payload.(map[string]any)
	if !ok || !catalogNumbersFinite(payload) {
		return nil, false
	}
	references, ok := catalogObject(object, "references")
	if !ok {
		return nil, false
	}
	duration, ok := catalogObject(object, "duration")
	if !ok {
		return nil, false
	}
	generateAudio, ok := catalogBooleanConfig(object, "generateAudio")
	if !ok {
		return nil, false
	}
	watermark, ok := catalogBooleanConfig(object, "watermark")
	if !ok {
		return nil, false
	}
	ratios, ok := catalogStringList(object["ratios"], true)
	if !ok {
		return nil, false
	}
	resolutions, ok := catalogStringList(object["resolutions"], true)
	if !ok {
		return nil, false
	}
	operations, ok := catalogStringList(object["operations"], false)
	if !ok || len(operations) == 0 {
		return nil, false
	}
	defaultRatio, ok := catalogString(object["defaultRatio"])
	if !ok {
		return nil, false
	}
	defaultResolution, ok := catalogString(object["defaultResolution"])
	if !ok {
		return nil, false
	}
	defaultOperation, ok := catalogString(object["defaultOperation"])
	if !ok || defaultOperation == "" || !containsCatalogString(operations, defaultOperation) {
		return nil, false
	}
	if len(ratios) == 0 {
		if defaultRatio != "" {
			return nil, false
		}
	} else if defaultRatio == "" || !containsCatalogString(ratios, defaultRatio) {
		return nil, false
	}
	if len(resolutions) == 0 {
		if defaultResolution != "" {
			return nil, false
		}
	} else if defaultResolution == "" || !containsCatalogString(resolutions, defaultResolution) {
		return nil, false
	}
	normalizedDuration, ok := normalizeCatalogDuration(duration)
	if !ok {
		return nil, false
	}
	normalizedRefs, ok := normalizeCatalogReferences(references)
	if !ok {
		return nil, false
	}
	video := map[string]any{
		"references":        normalizedRefs,
		"duration":          normalizedDuration,
		"ratios":            ratios,
		"defaultRatio":      defaultRatio,
		"resolutions":       resolutions,
		"defaultResolution": defaultResolution,
		"generateAudio":     generateAudio,
		"watermark":         watermark,
		"operations":        operations,
		"defaultOperation":  defaultOperation,
	}
	if raw, present := object["operationReferences"]; present {
		byOperation, ok := raw.(map[string]any)
		if !ok {
			return nil, false
		}
		normalized := map[string]any{}
		for operation, raw := range byOperation {
			limits, ok := raw.(map[string]any)
			if !ok || !containsCatalogString(operations, operation) {
				return nil, false
			}
			counts := map[string]any{}
			for _, key := range []string{"minImages", "maxImages", "maxVideos", "maxAudios"} {
				count, present, valid := catalogIntField(limits, key)
				if !valid || present && (count < 0 || count > 100) {
					return nil, false
				}
				if present {
					counts[key] = count
				}
			}
			min, _ := catalogPresentInt(normalizedRefs, "minImages")
			max, _ := catalogPresentInt(normalizedRefs, "maxImages")
			if value, present := counts["minImages"].(int); present {
				min = value
			}
			if value, present := counts["maxImages"].(int); present {
				max = value
			}
			if min > max {
				return nil, false
			}
			normalized[operation] = counts
		}
		video["operationReferences"] = normalized
	}
	if rawSupported, present := object["durationSupported"]; present {
		supported, ok := rawSupported.(bool)
		if !ok {
			return nil, false
		}
		video["durationSupported"] = supported
	}
	if value, present := object["taskTypeConstraints"]; present {
		enabled, ok := value.(bool)
		if !ok {
			return nil, false
		}
		video["taskTypeConstraints"] = enabled
	}
	if value, present := object["lastFrameOnly"]; present {
		enabled, ok := value.(bool)
		if !ok {
			return nil, false
		}
		video["lastFrameOnly"] = enabled
	}
	if value, present := object["middleFrame"]; present {
		enabled, ok := value.(bool)
		if !ok {
			return nil, false
		}
		video["middleFrame"] = enabled
	}
	if value, present := object["referenceOrder"]; present {
		enabled, ok := value.(bool)
		if !ok {
			return nil, false
		}
		video["referenceOrder"] = enabled
	}
	if value, present := object["preferReferenceMode"]; present {
		enabled, ok := value.(bool)
		if !ok {
			return nil, false
		}
		video["preferReferenceMode"] = enabled
	}
	if rawControls, present := object["controls"]; present {
		controls, ok := normalizeCatalogVideoControls(rawControls)
		if !ok {
			return nil, false
		}
		video["controls"] = controls
	}
	if _, present := object["draft"]; present {
		draft, ok := catalogBooleanConfig(object, "draft")
		if !ok {
			return nil, false
		}
		video["draft"] = draft
		if draft["supported"] == true && !containsCatalogString(operations, "draft_to_final") {
			operations = append(operations, "draft_to_final")
			video["operations"] = operations
		}
	}
	if _, present := object["returnLastFrame"]; present {
		returnLastFrame, ok := catalogBooleanConfig(object, "returnLastFrame")
		if !ok {
			return nil, false
		}
		video["returnLastFrame"] = returnLastFrame
	}
	if _, present := object["webSearch"]; present {
		webSearch, ok := catalogBooleanConfig(object, "webSearch")
		if !ok {
			return nil, false
		}
		video["webSearch"] = webSearch
	}
	if rawPresets, present := object["scenePresets"]; present && rawPresets != nil {
		presets, ok := normalizeCatalogVideoScenePresets(rawPresets)
		if !ok {
			return nil, false
		}
		if len(presets) > 0 {
			video["scenePresets"] = presets
		}
	}
	return video, true
}

func normalizeCatalogVideoControls(raw any) (map[string]any, bool) {
	object, ok := raw.(map[string]any)
	if !ok {
		return nil, false
	}
	controls := map[string]any{}
	for key, value := range object {
		switch key {
		case "seed", "promptExpansionModes", "damageLevels":
		default:
			controls[key] = value
		}
	}
	if value, present := object["seed"]; present {
		enabled, ok := value.(bool)
		if !ok {
			return nil, false
		}
		controls["seed"] = enabled
	}
	if value, present := object["promptExpansionModes"]; present {
		modes, ok := catalogStringList(value, true)
		if !ok {
			return nil, false
		}
		for _, mode := range modes {
			switch mode {
			case "disabled", "fast", "balanced", "quality":
			default:
				return nil, false
			}
		}
		controls["promptExpansionModes"] = modes
	}
	if value, present := object["damageLevels"]; present {
		levels, ok := catalogStringList(value, true)
		if !ok {
			return nil, false
		}
		for _, level := range levels {
			switch level {
			case "light", "medium", "heavy":
			default:
				return nil, false
			}
		}
		controls["damageLevels"] = levels
	}
	return controls, true
}

// Keep the existing capability JSON shape intact. Its server owns model limits;
// validating the shape must not substitute a local model table or size cap.
func NormalizeCatalogImageCapability(raw json.RawMessage) (map[string]any, bool) {
	var value map[string]any
	if len(raw) == 0 || json.Unmarshal(raw, &value) != nil || !catalogNumbersFinite(value) {
		return nil, false
	}
	refs, ok := catalogObject(value, "references")
	if !ok {
		return nil, false
	}
	for _, name := range []string{"promptMaxChars", "maxImages", "maxImageBytes"} {
		n, present, valid := catalogIntField(refs, name)
		if !present || !valid || n < 0 {
			return nil, false
		}
	}
	if _, ok := refs["maskSupported"].(bool); !ok {
		return nil, false
	}
	outputs, present, valid := catalogIntField(value, "maxOutputs")
	if !present || !valid || outputs < 1 {
		return nil, false
	}
	if fixed, _, valid := catalogIntField(value, "fixedOutputs"); !valid || fixed < 0 || fixed > outputs {
		return nil, false
	}
	size, ok := catalogObject(value, "size")
	if !ok {
		return nil, false
	}
	parameter, ok := catalogString(size["parameter"])
	if !ok || (parameter != "none" && parameter != "size" && parameter != "aspect_ratio") {
		return nil, false
	}
	sizes, ok := catalogStringList(size["values"], true)
	if size["values"] == nil && parameter == "none" {
		sizes = []string{}
		size["values"] = sizes
		ok = true
	}
	if !ok {
		return nil, false
	}
	allowCustom, ok := size["allowCustom"].(bool)
	if !ok {
		return nil, false
	}
	defaultSize, ok := catalogString(size["default"])
	if !ok || (parameter != "none" && (defaultSize == "" || (!allowCustom && !containsCatalogString(sizes, defaultSize)))) {
		return nil, false
	}
	quality, ok := catalogObject(value, "quality")
	if !ok {
		return nil, false
	}
	qualitySupported, ok := quality["supported"].(bool)
	if !ok {
		return nil, false
	}
	qualities, ok := catalogStringList(quality["values"], true)
	if quality["values"] == nil && !qualitySupported {
		qualities = []string{}
		quality["values"] = qualities
		ok = true
	}
	if !ok {
		return nil, false
	}
	defaultQuality, ok := catalogString(quality["default"])
	if !ok || (qualitySupported && !containsCatalogString(qualities, defaultQuality)) {
		return nil, false
	}
	for _, name := range []string{"transparentBackground", "responseFormat", "outputFormat"} {
		item, ok := catalogObject(value, name)
		if !ok {
			return nil, false
		}
		if _, ok := item["supported"].(bool); !ok {
			return nil, false
		}
	}
	if outputFormat, ok := catalogObject(value, "outputFormat"); ok {
		var values []string
		if rawValues, present := outputFormat["values"]; present && rawValues != nil {
			parsedValues, valid := catalogStringList(rawValues, true)
			if !valid {
				return nil, false
			}
			values = parsedValues
			outputFormat["values"] = values
		}
		if rawDefault, present := outputFormat["default"]; present && rawDefault != nil {
			def, valid := catalogString(rawDefault)
			if !valid {
				return nil, false
			}
			if len(values) > 0 && def != "" && !containsCatalogString(values, def) {
				return nil, false
			}
			outputFormat["default"] = def
		}
	}
	if rawControls, present := value["controls"]; present && rawControls != nil {
		controls, ok := normalizeCatalogImageControls(rawControls)
		if !ok {
			return nil, false
		}
		value["controls"] = controls
	}
	if _, present := value["sequentialGeneration"]; present {
		seq, ok := catalogBooleanConfig(value, "sequentialGeneration")
		if !ok {
			return nil, false
		}
		value["sequentialGeneration"] = seq
	}
	return value, true
}

func normalizeCatalogImageControls(raw any) (map[string]any, bool) {
	items, ok := raw.(map[string]any)
	if !ok {
		return nil, false
	}
	data, err := json.Marshal(items)
	if err != nil {
		return nil, false
	}
	var parsed map[string]ImageControlSpec
	if err := json.Unmarshal(data, &parsed); err != nil {
		return nil, false
	}
	if err := validateImageControlSpecs(parsed); err != nil {
		return nil, false
	}
	normalized := make(map[string]any, len(parsed))
	for key, spec := range parsed {
		specData, err := json.Marshal(spec)
		if err != nil {
			return nil, false
		}
		var specMap map[string]any
		if err := json.Unmarshal(specData, &specMap); err != nil {
			return nil, false
		}
		normalized[strings.TrimSpace(key)] = specMap
	}
	return normalized, true
}

const maxVideoPricingDisplayLines = 20

func normalizeVideoPricingDisplayLines(raw []string) []string {
	if len(raw) == 0 {
		return nil
	}
	lines := make([]string, 0, min(len(raw), maxVideoPricingDisplayLines))
	for _, line := range raw {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		lines = append(lines, trimmed)
		if len(lines) >= maxVideoPricingDisplayLines {
			break
		}
	}
	if len(lines) == 0 {
		return nil
	}
	return lines
}

func NormalizeCatalogVideoPricing(raw json.RawMessage) (map[string]any, bool) {
	var value struct {
		Currency            string   `json:"currency"`
		Mode                string   `json:"mode"`
		DisplayLines        []string `json:"display_lines"`
		ReferenceImage      *float64 `json:"reference_image"`
		FreeReferenceImages *int     `json:"free_reference_images"`
		ReferenceInvoice    *struct {
			USDCNY     float64 `json:"usd_cny"`
			ReserveUSD float64 `json:"reserve_usd"`
		} `json:"reference_invoice"`
		Rates map[string]struct {
			Output         float64 `json:"output"`
			ReferenceVideo float64 `json:"reference_video"`
			HDR            float64 `json:"hdr,omitempty"`
		} `json:"rates"`
	}
	if json.Unmarshal(raw, &value) != nil {
		return nil, false
	}
	displayLines := normalizeVideoPricingDisplayLines(value.DisplayLines)
	fallbackDisplayOnly := func() (map[string]any, bool) {
		if len(displayLines) == 0 {
			return nil, false
		}
		return map[string]any{"display_lines": displayLines}, true
	}
	if value.Currency != "CNY" || (value.Mode != "tokens" && value.Mode != "seconds" && value.Mode != "kling_v4_seconds") || len(value.Rates) == 0 {
		return fallbackDisplayOnly()
	}
	rates := map[string]any{}
	for resolution, rate := range value.Rates {
		if resolution != "480p" && resolution != "720p" && resolution != "768p" && resolution != "1080p" && resolution != "2k" && resolution != "4k" {
			return fallbackDisplayOnly()
		}
		if rate.Output <= 0 || math.IsNaN(rate.Output) || math.IsInf(rate.Output, 0) ||
			math.IsNaN(rate.ReferenceVideo) || math.IsInf(rate.ReferenceVideo, 0) || rate.ReferenceVideo < 0 ||
			math.IsNaN(rate.HDR) || math.IsInf(rate.HDR, 0) || rate.HDR < 0 {
			return fallbackDisplayOnly()
		}
		switch value.Mode {
		case "tokens":
			if rate.ReferenceVideo <= 0 || rate.HDR != 0 {
				return fallbackDisplayOnly()
			}
		case "seconds":
			if rate.ReferenceVideo != 0 || rate.HDR != 0 {
				return fallbackDisplayOnly()
			}
		}
		entry := map[string]any{"output": rate.Output, "reference_video": rate.ReferenceVideo}
		if value.Mode == "kling_v4_seconds" && rate.HDR > 0 {
			entry["hdr"] = rate.HDR
		}
		rates[resolution] = entry
	}
	result := map[string]any{"currency": "CNY", "mode": value.Mode, "rates": rates}
	if invoice := value.ReferenceInvoice; invoice != nil {
		if value.Mode != "seconds" || invoice.USDCNY < 5 || invoice.USDCNY > 10 || invoice.ReserveUSD <= 0 || invoice.ReserveUSD > 100 || math.IsNaN(invoice.USDCNY) || math.IsInf(invoice.USDCNY, 0) || math.IsNaN(invoice.ReserveUSD) || math.IsInf(invoice.ReserveUSD, 0) {
			return fallbackDisplayOnly()
		}
		result["reference_invoice"] = map[string]any{"usd_cny": invoice.USDCNY, "reserve_usd": invoice.ReserveUSD}
	}
	if value.ReferenceImage != nil || value.FreeReferenceImages != nil {
		if value.Mode != "seconds" || value.ReferenceImage == nil || value.FreeReferenceImages == nil || *value.ReferenceImage < 0 || math.IsNaN(*value.ReferenceImage) || math.IsInf(*value.ReferenceImage, 0) || *value.FreeReferenceImages < 0 || *value.FreeReferenceImages > 12 {
			return fallbackDisplayOnly()
		}
		result["reference_image"], result["free_reference_images"] = *value.ReferenceImage, *value.FreeReferenceImages
	}
	if len(displayLines) > 0 {
		result["display_lines"] = displayLines
	}
	return result, true
}

func NormalizeCatalogDuration(input map[string]any) (map[string]any, bool) {
	return normalizeCatalogDuration(input)
}

func normalizeCatalogReferences(input map[string]any) (map[string]any, bool) {
	refs := map[string]any{}
	intFields := map[string][2]int{
		"promptMaxChars":               {0, 1000000},
		"promptMaxUtf16Units":          {0, 1000000},
		"minImages":                    {0, 100},
		"maxImages":                    {0, 100},
		"maxVideos":                    {0, 100},
		"maxAudios":                    {0, 100},
		"maxVideoDurationSeconds":      {0, math.MaxInt32},
		"minVideoDurationSeconds":      {0, math.MaxInt32},
		"maxAudioDurationSeconds":      {0, math.MaxInt32},
		"maxAudioTotalDurationSeconds": {0, math.MaxInt32},
		"maxVideoTotalDurationSeconds": {0, math.MaxInt32},
		"minImageWidth":                {0, math.MaxInt32},
		"maxImageWidth":                {0, math.MaxInt32},
		"minImageHeight":               {0, math.MaxInt32},
		"maxImageHeight":               {0, math.MaxInt32},
		"minVideoWidth":                {0, math.MaxInt32},
		"maxVideoWidth":                {0, math.MaxInt32},
		"minVideoHeight":               {0, math.MaxInt32},
		"maxVideoHeight":               {0, math.MaxInt32},
	}
	int64Fields := []string{"maxImageBytes", "maxVideoBytes", "maxAudioBytes", "minImagePixels", "maxImagePixels", "minVideoPixels", "maxVideoPixels"}
	floatFields := []string{"minImageAspect", "maxImageAspect", "minVideoAspect", "maxVideoAspect", "minAudioDurationSeconds"}
	for key, bounds := range intFields {
		value, present, ok := catalogIntField(input, key)
		if !ok {
			return nil, false
		}
		if !present {
			continue
		}
		if value < bounds[0] || value > bounds[1] {
			return nil, false
		}
		refs[key] = value
	}
	for _, key := range int64Fields {
		value, present, ok := catalogInt64Field(input, key)
		if !ok {
			return nil, false
		}
		if !present {
			continue
		}
		if value < 0 {
			return nil, false
		}
		refs[key] = value
	}
	for _, key := range floatFields {
		value, present, ok := catalogFloatField(input, key)
		if !ok {
			return nil, false
		}
		if !present {
			continue
		}
		if value < 0 {
			return nil, false
		}
		refs[key] = value
	}
	minImages, hasMin := catalogPresentInt(refs, "minImages")
	maxImages, hasMax := catalogPresentInt(refs, "maxImages")
	if hasMin && hasMax && minImages > maxImages {
		return nil, false
	}
	minVideo, hasMinVideo := catalogPresentInt(refs, "minVideoDurationSeconds")
	maxVideo, hasMaxVideo := catalogPresentInt(refs, "maxVideoDurationSeconds")
	if hasMinVideo && hasMaxVideo && maxVideo > 0 && minVideo > maxVideo {
		return nil, false
	}
	minAudio, hasMinAudio := catalogPresentFloat(refs, "minAudioDurationSeconds")
	maxAudio, hasMaxAudio := catalogPresentInt(refs, "maxAudioDurationSeconds")
	if hasMinAudio && hasMaxAudio && maxAudio > 0 && minAudio > float64(maxAudio) {
		return nil, false
	}
	return refs, true
}

func normalizeCatalogDuration(input map[string]any) (map[string]any, bool) {
	selection, ok := catalogString(input["selection"])
	if !ok || (selection != "range" && selection != "enum") {
		return nil, false
	}
	defaultValue, present, ok := catalogIntField(input, "default")
	if !ok || !present {
		return nil, false
	}
	duration := map[string]any{"selection": selection, "default": defaultValue}
	continuous := false
	if raw, present := input["continuous"]; present {
		var valid bool
		continuous, valid = raw.(bool)
		if !valid {
			return nil, false
		}
		duration["continuous"] = continuous
	}
	switch selection {
	case "range":
		min, hasMin, ok := catalogIntField(input, "min")
		if !ok || !hasMin {
			return nil, false
		}
		max, hasMax, ok := catalogIntField(input, "max")
		if !ok || !hasMax {
			return nil, false
		}
		step, hasStep, ok := catalogIntField(input, "step")
		if !ok || !hasStep {
			return nil, false
		}
		if min < 1 || max < min || max > 3600 || step < 1 || defaultValue < min || defaultValue > max || !continuous && (defaultValue-min)%step != 0 {
			return nil, false
		}
		duration["min"], duration["max"], duration["step"] = min, max, step
		if fractional, present, ok := catalogFloatField(input, "fractionalMin"); present {
			if !ok || !continuous || fractional <= 0 || fractional > float64(min) {
				return nil, false
			}
			duration["fractionalMin"] = fractional
		}
	case "enum":
		rawValues, ok := input["values"].([]any)
		if !ok || len(rawValues) == 0 || len(rawValues) > 100 {
			return nil, false
		}
		values := make([]int, 0, len(rawValues))
		seen := map[int]bool{}
		for _, raw := range rawValues {
			value, ok := catalogWholeInt(raw)
			if !ok || (value < 1 && value != -1) || value > 3600 || seen[value] {
				return nil, false
			}
			seen[value] = true
			values = append(values, value)
		}
		if !seen[defaultValue] {
			return nil, false
		}
		duration["values"] = values
	}
	return duration, true
}

func catalogBooleanConfig(object map[string]any, key string) (map[string]any, bool) {
	child, ok := catalogObject(object, key)
	if !ok {
		return nil, false
	}
	supported, ok := child["supported"].(bool)
	if !ok {
		return nil, false
	}
	defaultValue, ok := child["default"].(bool)
	if !ok {
		return nil, false
	}
	return map[string]any{"supported": supported, "default": defaultValue}, true
}

func catalogObject(object map[string]any, key string) (map[string]any, bool) {
	child, ok := object[key].(map[string]any)
	return child, ok
}

func catalogString(value any) (string, bool) {
	text, ok := value.(string)
	if !ok {
		return "", false
	}
	return strings.TrimSpace(text), true
}

func catalogStringList(value any, allowEmpty bool) ([]string, bool) {
	items, ok := value.([]any)
	if !ok {
		return nil, false
	}
	result := make([]string, 0, len(items))
	seen := map[string]bool{}
	for _, item := range items {
		text, ok := catalogString(item)
		if !ok {
			return nil, false
		}
		if text == "" || seen[text] {
			continue
		}
		seen[text] = true
		result = append(result, text)
	}
	if !allowEmpty && len(result) == 0 {
		return nil, false
	}
	return result, true
}

func catalogIntField(object map[string]any, key string) (int, bool, bool) {
	raw, present := object[key]
	if !present {
		return 0, false, true
	}
	value, ok := catalogWholeInt(raw)
	return value, true, ok
}

func catalogInt64Field(object map[string]any, key string) (int64, bool, bool) {
	raw, present := object[key]
	if !present {
		return 0, false, true
	}
	value, ok := catalogWholeInt64(raw)
	return value, true, ok
}

func catalogFloatField(object map[string]any, key string) (float64, bool, bool) {
	raw, present := object[key]
	if !present {
		return 0, false, true
	}
	value, ok := catalogFiniteFloat(raw)
	return value, true, ok
}

func catalogPresentInt(object map[string]any, key string) (int, bool) {
	value, ok := object[key].(int)
	return value, ok
}

func catalogPresentFloat(object map[string]any, key string) (float64, bool) {
	switch typed := object[key].(type) {
	case float64:
		return typed, true
	case int:
		return float64(typed), true
	default:
		return 0, false
	}
}

func catalogWholeInt(value any) (int, bool) {
	number, ok := catalogFiniteFloat(value)
	if !ok || number != math.Trunc(number) || number < math.MinInt || number > math.MaxInt {
		return 0, false
	}
	return int(number), true
}

func catalogWholeInt64(value any) (int64, bool) {
	number, ok := catalogFiniteFloat(value)
	if !ok || number != math.Trunc(number) || number < math.MinInt64 || number > math.MaxInt64 {
		return 0, false
	}
	return int64(number), true
}

func catalogFiniteFloat(value any) (float64, bool) {
	switch typed := value.(type) {
	case float64:
		if math.IsNaN(typed) || math.IsInf(typed, 0) {
			return 0, false
		}
		return typed, true
	case json.Number:
		number, err := typed.Float64()
		if err != nil || math.IsNaN(number) || math.IsInf(number, 0) {
			return 0, false
		}
		return number, true
	default:
		return 0, false
	}
}

func catalogNumbersFinite(value any) bool {
	switch typed := value.(type) {
	case float64:
		return !math.IsNaN(typed) && !math.IsInf(typed, 0)
	case json.Number:
		number, err := typed.Float64()
		return err == nil && !math.IsNaN(number) && !math.IsInf(number, 0)
	case map[string]any:
		for _, child := range typed {
			if !catalogNumbersFinite(child) {
				return false
			}
		}
	case []any:
		for _, child := range typed {
			if !catalogNumbersFinite(child) {
				return false
			}
		}
	}
	return true
}

func containsCatalogString(values []string, want string) bool {
	for _, value := range values {
		if value == want {
			return true
		}
	}
	return false
}
