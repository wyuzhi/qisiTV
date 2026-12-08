package modelcatalog

import "strings"

// NormalizeModelSlug extracts the lowercase bare model identifier after any
// vendor/router prefix (e.g. "qwen/qwen3.8-omni-flash" -> "qwen3.8-omni-flash").
func NormalizeModelSlug(modelID string) string {
	slug := strings.ToLower(strings.TrimSpace(modelID))
	if idx := strings.LastIndex(slug, "/"); idx >= 0 {
		slug = slug[idx+1:]
	}
	return slug
}

// HasModelVariantToken reports whether slug contains any of tokens as a
// separator-delimited segment ('-', '.', '_').
func HasModelVariantToken(slug string, tokens ...string) bool {
	for _, segment := range strings.FieldsFunc(slug, func(r rune) bool { return r == '-' || r == '.' || r == '_' }) {
		for _, token := range tokens {
			if segment == token {
				return true
			}
		}
	}
	return false
}

// IsQwenHybridThinkingModel reports whether modelID refers to a Qwen hybrid
// thinking model that supports top-level enable_thinking / thinking_budget.
func IsQwenHybridThinkingModel(modelID string) bool {
	slug := NormalizeModelSlug(modelID)
	if slug == "" || HasModelVariantToken(slug, "instruct", "coder", "thinking", "image", "ocr", "tts", "asr", "mt", "embedding", "rerank") {
		return false
	}
	for _, prefix := range []string{"qwen3", "qwen-3", "qwen4", "qwen-4", "qwen-plus", "qwen-max", "qwen-turbo", "qwen-flash"} {
		if slug == prefix || strings.HasPrefix(slug, prefix+"-") || strings.HasPrefix(slug, prefix+".") {
			return true
		}
	}
	return false
}

// IsQwenHybridThinkingOmniModel narrows IsQwenHybridThinkingModel specifically
// to Qwen3+/4+ hybrid-thinking Omni models (e.g. qwen3.8-omni-flash), excluding
// non-thinking Qwen2.5-Omni / qwen-omni-turbo / instruct / pure-thinking / captioner variants.
func IsQwenHybridThinkingOmniModel(modelID string) bool {
	if !IsQwenHybridThinkingModel(modelID) {
		return false
	}
	slug := NormalizeModelSlug(modelID)
	return HasModelVariantToken(slug, "omni") && !HasModelVariantToken(slug, "captioner")
}
