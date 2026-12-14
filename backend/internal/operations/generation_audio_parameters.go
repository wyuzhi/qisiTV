package operations

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
)

type parsedAudioCapability struct {
	ReferenceKinds []string
	Options        []string
	OutputFormats  []string
	Controls       map[string]parsedAudioControl
}

type parsedAudioControl struct {
	Max      *int  `json:"max"`
	Enum     []any `json:"enum"`
	Default  any   `json:"default"`
	Required bool  `json:"required"`
}

func parseAudioModelCapability(domain Domain, modelKey string) (*parsedAudioCapability, bool) {
	if strings.TrimSpace(modelKey) == "" {
		return nil, false
	}
	reader, ok := domain.(ModelCatalogReader)
	if !ok || reader == nil {
		return nil, false
	}
	catalog, err := reader.AgentModelCatalog()
	if err != nil || catalog == nil {
		return nil, false
	}
	_, foundModel, found := findEstimateModel(catalog, modelKey)
	if !found || len(foundModel.MediaCapabilities) == 0 {
		return nil, false
	}
	return parseAudioCapabilityJSON(foundModel.MediaCapabilities)
}

func parseAudioCapabilityJSON(raw json.RawMessage) (*parsedAudioCapability, bool) {
	if len(raw) == 0 {
		return nil, false
	}
	var parsed struct {
		Audio *struct {
			ReferenceKinds      []string                      `json:"reference_kinds"`
			ReferenceKindsCamel []string                      `json:"referenceKinds"`
			Options             []string                      `json:"options"`
			OutputFormats       []string                      `json:"output_formats"`
			OutputFormatsCamel  []string                      `json:"outputFormats"`
			Controls            map[string]parsedAudioControl `json:"controls"`
		} `json:"audio"`
	}
	if json.Unmarshal(raw, &parsed) != nil || parsed.Audio == nil {
		return nil, false
	}
	refKinds := parsed.Audio.ReferenceKinds
	if len(refKinds) == 0 {
		refKinds = parsed.Audio.ReferenceKindsCamel
	}
	formats := parsed.Audio.OutputFormats
	if len(formats) == 0 {
		formats = parsed.Audio.OutputFormatsCamel
	}
	return &parsedAudioCapability{
		ReferenceKinds: refKinds,
		Options:        parsed.Audio.Options,
		OutputFormats:  formats,
		Controls:       parsed.Audio.Controls,
	}, true
}

func (c *parsedAudioCapability) supportsOption(name string) bool {
	if c == nil {
		return false
	}
	if slices.Contains(c.Options, name) {
		return true
	}
	_, hasCtrl := c.Controls[name]
	return hasCtrl
}

func (c *parsedAudioCapability) enumValues(controlName string) []string {
	if c == nil {
		return nil
	}
	ctrl, ok := c.Controls[controlName]
	if !ok || len(ctrl.Enum) == 0 {
		return nil
	}
	out := make([]string, 0, len(ctrl.Enum))
	for _, item := range ctrl.Enum {
		if s := strings.TrimSpace(fmt.Sprint(item)); s != "" {
			out = append(out, s)
		}
	}
	return out
}

func (c *parsedAudioCapability) defaultVoice() string {
	if c == nil {
		return ""
	}
	if ctrl, ok := c.Controls["voice"]; ok {
		if ctrl.Default != nil {
			if s := strings.TrimSpace(fmt.Sprint(ctrl.Default)); s != "" && s != "<nil>" {
				return s
			}
		}
		for _, candidate := range c.enumValues("voice") {
			if !strings.EqualFold(candidate, "auto") {
				return candidate
			}
		}
	}
	return ""
}

func (c *parsedAudioCapability) voiceRequired() bool {
	if c == nil || !c.supportsOption("voice") {
		return false
	}
	if ctrl, ok := c.Controls["voice"]; ok {
		return ctrl.Required
	}
	return false
}

func matchEnumCaseInsensitive(value string, allowed []string) (string, bool) {
	for _, candidate := range allowed {
		if strings.EqualFold(candidate, value) {
			return candidate, true
		}
	}
	return "", false
}

var knownBuiltinPresetVoiceSet = map[string]struct{}{
	// Qwen3-TTS built-in voices
	"vivian": {}, "serena": {}, "uncle_fu": {}, "dylan": {}, "eric": {},
	"ryan": {}, "aiden": {}, "ono_anna": {}, "sohee": {},
	// OpenAI built-in voices
	"alloy": {}, "ash": {}, "ballad": {}, "coral": {}, "echo": {},
	"fable": {}, "nova": {}, "onyx": {}, "sage": {}, "shimmer": {},
	"verse": {}, "marin": {}, "cedar": {},
	// MiniMax built-in voices
	"male-qn-qingse": {}, "male-qn-jingying": {}, "male-qn-badao": {}, "male-qn-daxuesheng": {},
	"female-shaonv": {}, "female-yujie": {}, "female-chengshu": {}, "female-tianmei": {},
	"presenter_male": {}, "presenter_female": {},
	"audiobook_male_1": {}, "audiobook_male_2": {}, "audiobook_female_1": {}, "audiobook_female_2": {},
	"clever_boy": {}, "cute_boy": {}, "lovely_girl": {},
	"junlang_nanyou": {}, "chunzhen_xuedi": {}, "qiaopi_mengmei": {},
}

// isKnownCrossFamilyPresetVoice reports whether value is a recognized built-in
// preset voice from another model family that is NOT in allowed. Unknown voice
// IDs (such as user custom/cloned voice IDs, even if named like female-custom-01
// or zh_myclone) return false so Agent and Web preserve them identically.
func isKnownCrossFamilyPresetVoice(value string, allowed []string) bool {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return false
	}
	if _, matched := matchEnumCaseInsensitive(trimmed, allowed); matched {
		return false
	}
	lower := strings.ToLower(trimmed)
	if lower == "auto" {
		return true
	}
	if _, ok := knownBuiltinPresetVoiceSet[lower]; ok {
		return true
	}
	supportsBigttsFamily := false
	for _, candidate := range allowed {
		lc := strings.ToLower(strings.TrimSpace(candidate))
		if strings.HasSuffix(lc, "_bigtts") || strings.HasPrefix(lc, "icl_") {
			supportsBigttsFamily = true
			break
		}
	}
	if !supportsBigttsFamily && (strings.HasSuffix(lower, "_bigtts") || strings.HasPrefix(lower, "icl_")) {
		return true
	}
	return false
}

// sanitizeAudioParametersForModel strips stale audio settings (such as another
// model's preset voice, emotion, or unsupported instructions/ref_text) using
// the catalog's declared media_capabilities while preserving custom/cloned
// voice IDs and ensuring required voices fall back to the model default.
func sanitizeAudioParametersForModel(domain Domain, modelKey string, parameters map[string]string) {
	if parameters == nil || strings.TrimSpace(modelKey) == "" {
		return
	}
	cap, ok := parseAudioModelCapability(domain, modelKey)
	if !ok {
		return
	}

	if !cap.supportsOption("voice") {
		delete(parameters, "audioVoice")
	} else {
		allowed := cap.enumValues("voice")
		defaultVoice := cap.defaultVoice()
		v := strings.TrimSpace(parameters["audioVoice"])
		if v != "" {
			if canonical, matched := matchEnumCaseInsensitive(v, allowed); matched {
				parameters["audioVoice"] = canonical
			} else if len(allowed) > 0 && isKnownCrossFamilyPresetVoice(v, allowed) {
				if cap.voiceRequired() && defaultVoice != "" {
					parameters["audioVoice"] = defaultVoice
				} else {
					delete(parameters, "audioVoice")
				}
			}
		} else if cap.voiceRequired() && defaultVoice != "" && !cap.supportsOption("instructions") && !slices.Contains(cap.ReferenceKinds, "audio") {
			parameters["audioVoice"] = defaultVoice
		}
	}

	if !cap.supportsOption("emotion") {
		delete(parameters, "audioEmotion")
	} else if v := strings.TrimSpace(parameters["audioEmotion"]); v != "" {
		if allowed := cap.enumValues("emotion"); len(allowed) > 0 {
			if canonical, matched := matchEnumCaseInsensitive(v, allowed); matched {
				parameters["audioEmotion"] = canonical
			} else {
				delete(parameters, "audioEmotion")
			}
		}
	}

	if !cap.supportsOption("language") {
		delete(parameters, "audioLanguage")
	} else if v := strings.TrimSpace(parameters["audioLanguage"]); v != "" {
		if allowed := cap.enumValues("language"); len(allowed) > 0 {
			if canonical, matched := matchEnumCaseInsensitive(v, allowed); matched {
				parameters["audioLanguage"] = canonical
			} else {
				delete(parameters, "audioLanguage")
			}
		}
	}

	for paramKey, optKey := range map[string]string{
		"audioInstructions": "instructions",
		"audioRefText":      "ref_text",
		"audioSpeed":        "speed",
		"audioPitch":        "pitch",
		"audioVolume":       "volume",
		"audioSampleRate":   "sample_rate",
	} {
		if !cap.supportsOption(optKey) {
			delete(parameters, paramKey)
		}
	}

	if v := strings.TrimSpace(parameters["audioFormat"]); v != "" {
		allowedFormats := cap.enumValues("output_format")
		if len(allowedFormats) == 0 {
			allowedFormats = cap.enumValues("format")
		}
		if len(allowedFormats) == 0 {
			allowedFormats = cap.OutputFormats
		}
		if len(allowedFormats) > 0 {
			if canonical, matched := matchEnumCaseInsensitive(v, allowedFormats); matched {
				parameters["audioFormat"] = canonical
			} else {
				delete(parameters, "audioFormat")
			}
		}
	}
}
