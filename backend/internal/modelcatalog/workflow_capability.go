package modelcatalog

import (
	"encoding/json"
	"math"
	"strconv"
	"strings"

	"qisitv/backend/internal/protocol"
)

// WorkflowLookup resolves a protocol plugin's workflow declaration for a given provider, capability, and model ID.
type WorkflowLookup func(providerID string, capability protocol.Capability, modelID string) (protocol.ManifestWorkflow, bool)

func hasProfileKey(profile map[string]any, key string) bool {
	_, ok := profile[key]
	return ok
}

func nestedProfileMap(profile map[string]any, key string) map[string]any {
	value, _ := profile[key].(map[string]any)
	return value
}

func applyProtocolWorkflowImageCapability(image *ImageCapabilityConfig, workflow protocol.ManifestWorkflow) {
	if image == nil || len(workflow.CapabilityProfile) == 0 {
		return
	}
	raw, err := json.Marshal(workflow.CapabilityProfile)
	if err != nil {
		return
	}
	var declared ImageCapabilityConfig
	if json.Unmarshal(raw, &declared) != nil {
		return
	}
	candidate := *image
	if hasProfileKey(workflow.CapabilityProfile, "size") {
		if sub := nestedProfileMap(workflow.CapabilityProfile, "size"); len(sub) > 0 {
			if hasProfileKey(sub, "parameter") {
				candidate.Size.Parameter = declared.Size.Parameter
			}
			if hasProfileKey(sub, "values") {
				candidate.Size.Values = declared.Size.Values
			}
			if hasProfileKey(sub, "default") {
				candidate.Size.Default = declared.Size.Default
			}
			if hasProfileKey(sub, "allowCustom") {
				candidate.Size.AllowCustom = declared.Size.AllowCustom
			}
			if hasProfileKey(sub, "presets") {
				candidate.Size.Presets = declared.Size.Presets
			}
		}
	}
	if hasProfileKey(workflow.CapabilityProfile, "maxOutputs") {
		candidate.MaxOutputs = declared.MaxOutputs
	}
	if hasProfileKey(workflow.CapabilityProfile, "fixedOutputs") {
		candidate.FixedOutputs = declared.FixedOutputs
	}
	if hasProfileKey(workflow.CapabilityProfile, "generationOutputs") {
		candidate.GenerationOutputs = declared.GenerationOutputs
	}
	if sub := nestedProfileMap(workflow.CapabilityProfile, "references"); len(sub) > 0 {
		if hasProfileKey(sub, "promptMaxChars") {
			candidate.References.PromptMaxChars = declared.References.PromptMaxChars
		}
		if hasProfileKey(sub, "maxImages") {
			candidate.References.MaxImages = declared.References.MaxImages
		}
		if hasProfileKey(sub, "maxImageBytes") {
			candidate.References.MaxImageBytes = declared.References.MaxImageBytes
		}
		if hasProfileKey(sub, "maskSupported") {
			candidate.References.MaskSupported = declared.References.MaskSupported
		}
	}
	if sub := nestedProfileMap(workflow.CapabilityProfile, "quality"); len(sub) > 0 {
		if hasProfileKey(sub, "supported") {
			candidate.Quality.Supported = declared.Quality.Supported
		}
		if hasProfileKey(sub, "values") {
			candidate.Quality.Values = declared.Quality.Values
		}
		if hasProfileKey(sub, "default") {
			candidate.Quality.Default = declared.Quality.Default
		}
	}
	if hasProfileKey(workflow.CapabilityProfile, "transparentBackground") {
		candidate.TransparentBackground = declared.TransparentBackground
	}
	if hasProfileKey(workflow.CapabilityProfile, "sequentialGeneration") {
		candidate.SequentialGeneration = declared.SequentialGeneration
	}
	if hasProfileKey(workflow.CapabilityProfile, "responseFormat") {
		candidate.ResponseFormat = declared.ResponseFormat
	}
	if hasProfileKey(workflow.CapabilityProfile, "outputFormat") {
		candidate.OutputFormat = declared.OutputFormat
	}
	if hasProfileKey(workflow.CapabilityProfile, "controls") {
		candidate.Controls = declared.Controls
	}
	if err := validateImageCapabilityConfig(&candidate); err != nil {
		return
	}
	*image = candidate
}

func applyProtocolWorkflowAudioCapability(audio *AudioCapabilityConfig, workflow protocol.ManifestWorkflow) {
	if audio == nil || len(workflow.CapabilityProfile) == 0 {
		return
	}
	raw, err := json.Marshal(workflow.CapabilityProfile)
	if err != nil {
		return
	}
	var declared AudioCapabilityConfig
	if json.Unmarshal(raw, &declared) != nil {
		return
	}
	candidate := *audio
	if hasProfileKey(workflow.CapabilityProfile, "operations") {
		candidate.Operations = declared.Operations
	}
	if hasProfileKey(workflow.CapabilityProfile, "voices") {
		candidate.Voices = declared.Voices
	}
	if hasProfileKey(workflow.CapabilityProfile, "defaultVoice") {
		candidate.DefaultVoice = declared.DefaultVoice
	}
	if hasProfileKey(workflow.CapabilityProfile, "formats") {
		candidate.Formats = declared.Formats
	}
	if hasProfileKey(workflow.CapabilityProfile, "defaultFormat") {
		candidate.DefaultFormat = declared.DefaultFormat
	}
	if hasProfileKey(workflow.CapabilityProfile, "speedMin") {
		candidate.SpeedMin = declared.SpeedMin
	}
	if hasProfileKey(workflow.CapabilityProfile, "speedMax") {
		candidate.SpeedMax = declared.SpeedMax
	}
	if hasProfileKey(workflow.CapabilityProfile, "supportsPitch") {
		candidate.SupportsPitch = declared.SupportsPitch
	}
	if hasProfileKey(workflow.CapabilityProfile, "supportsVolume") {
		candidate.SupportsVolume = declared.SupportsVolume
	}
	if hasProfileKey(workflow.CapabilityProfile, "supportsInstructions") {
		candidate.SupportsInstructions = declared.SupportsInstructions
	}
	*audio = normalizeAudioCapabilityConfig(candidate)
}

func applyProtocolWorkflowVideoCapability(video *VideoCapabilityConfig, workflow protocol.ManifestWorkflow) {
	if video == nil {
		return
	}
	profileDeclaredRatios := false
	if len(workflow.CapabilityProfile) > 0 {
		if raw, err := json.Marshal(workflow.CapabilityProfile); err == nil {
			var declared VideoCapabilityConfig
			if json.Unmarshal(raw, &declared) == nil {
				if hasProfileKey(workflow.CapabilityProfile, "ratios") {
					video.Ratios = declared.Ratios
					profileDeclaredRatios = true
					if hasProfileKey(workflow.CapabilityProfile, "defaultRatio") {
						video.DefaultRatio = declared.DefaultRatio
					} else if len(video.Ratios) > 0 && !containsCapabilityString(video.Ratios, video.DefaultRatio) {
						video.DefaultRatio = video.Ratios[0]
					}
				} else if hasProfileKey(workflow.CapabilityProfile, "defaultRatio") {
					video.DefaultRatio = declared.DefaultRatio
				}
				if hasProfileKey(workflow.CapabilityProfile, "resolutions") {
					video.Resolutions = declared.Resolutions
					if hasProfileKey(workflow.CapabilityProfile, "defaultResolution") {
						video.DefaultResolution = declared.DefaultResolution
					} else if len(video.Resolutions) > 0 && !containsCapabilityString(video.Resolutions, video.DefaultResolution) {
						video.DefaultResolution = video.Resolutions[0]
					}
				} else if hasProfileKey(workflow.CapabilityProfile, "defaultResolution") {
					video.DefaultResolution = declared.DefaultResolution
				}
				if hasProfileKey(workflow.CapabilityProfile, "duration") {
					video.Duration = declared.Duration
				}
				if hasProfileKey(workflow.CapabilityProfile, "durationSupported") {
					video.DurationSupported = declared.DurationSupported
				}
				if hasProfileKey(workflow.CapabilityProfile, "operations") {
					video.Operations = declared.Operations
					if hasProfileKey(workflow.CapabilityProfile, "defaultOperation") {
						video.DefaultOperation = declared.DefaultOperation
					} else if len(video.Operations) > 0 && !containsCapabilityString(video.Operations, video.DefaultOperation) {
						video.DefaultOperation = video.Operations[0]
					}
				} else if hasProfileKey(workflow.CapabilityProfile, "defaultOperation") {
					video.DefaultOperation = declared.DefaultOperation
				}
				if sub := nestedProfileMap(workflow.CapabilityProfile, "references"); len(sub) > 0 {
					if hasProfileKey(sub, "promptMaxChars") {
						video.References.PromptMaxChars = declared.References.PromptMaxChars
					}
					if hasProfileKey(sub, "minImages") {
						video.References.MinImages = declared.References.MinImages
					}
					if hasProfileKey(sub, "maxImages") {
						video.References.MaxImages = declared.References.MaxImages
					}
					if hasProfileKey(sub, "maxImageBytes") {
						video.References.MaxImageBytes = declared.References.MaxImageBytes
					}
					if hasProfileKey(sub, "maxVideos") {
						video.References.MaxVideos = declared.References.MaxVideos
					}
					if hasProfileKey(sub, "maxVideoBytes") {
						video.References.MaxVideoBytes = declared.References.MaxVideoBytes
					}
					if hasProfileKey(sub, "maxVideoDuration") {
						video.References.MaxVideoDuration = declared.References.MaxVideoDuration
					}
					if hasProfileKey(sub, "maxAudios") {
						video.References.MaxAudios = declared.References.MaxAudios
					}
					if hasProfileKey(sub, "maxAudioBytes") {
						video.References.MaxAudioBytes = declared.References.MaxAudioBytes
					}
					if hasProfileKey(sub, "maxAudioDuration") {
						video.References.MaxAudioDuration = declared.References.MaxAudioDuration
					}
				}
				if hasProfileKey(workflow.CapabilityProfile, "operationReferences") {
					video.OperationReferences = declared.OperationReferences
				}
				if hasProfileKey(workflow.CapabilityProfile, "generateAudio") {
					video.GenerateAudio = declared.GenerateAudio
				}
				if hasProfileKey(workflow.CapabilityProfile, "watermark") {
					video.Watermark = declared.Watermark
				}
				if hasProfileKey(workflow.CapabilityProfile, "draft") {
					video.Draft = declared.Draft
				}
				if hasProfileKey(workflow.CapabilityProfile, "returnLastFrame") {
					video.ReturnLastFrame = declared.ReturnLastFrame
				}
				if hasProfileKey(workflow.CapabilityProfile, "webSearch") {
					video.WebSearch = declared.WebSearch
				}
				if hasProfileKey(workflow.CapabilityProfile, "taskTypeConstraints") {
					video.TaskTypeConstraints = declared.TaskTypeConstraints
				}
				if hasProfileKey(workflow.CapabilityProfile, "lastFrameOnly") {
					video.LastFrameOnly = declared.LastFrameOnly
				}
				if hasProfileKey(workflow.CapabilityProfile, "middleFrame") {
					video.MiddleFrame = declared.MiddleFrame
				}
				if hasProfileKey(workflow.CapabilityProfile, "referenceOrder") {
					video.ReferenceOrder = declared.ReferenceOrder
				}
				if hasProfileKey(workflow.CapabilityProfile, "preferReferenceMode") {
					video.PreferReferenceMode = declared.PreferReferenceMode
				}
				if hasProfileKey(workflow.CapabilityProfile, "controls") {
					video.Controls = declared.Controls
				}
			}
		}
	}
	findParam := func(names ...string) *protocol.Parameter {
		for _, target := range names {
			for index := range workflow.Parameters {
				param := &workflow.Parameters[index]
				mapped := strings.TrimSpace(param.Mapping)
				if mapped == "" {
					mapped = strings.TrimSpace(param.Name)
				}
				if strings.EqualFold(mapped, target) || strings.EqualFold(strings.TrimSpace(param.Name), target) {
					return param
				}
			}
		}
		return nil
	}
	ratioParam := findParam("aspectRatio", "ratio", "size")
	resolutionParam := findParam("resolution")
	durationParam := findParam("duration")

	var ratios []string
	if ratioParam != nil {
		ratios = normalizeWorkflowStrings(ratioParam.Values)
	}
	var resolutions []string
	if resolutionParam != nil {
		resolutions = normalizeWorkflowStrings(resolutionParam.Values)
	}

	if len(ratios) > 0 {
		video.Ratios = ratios
		defRatio := workflowDefaultString(workflow.Defaults, ratioParam.Name, "aspectRatio", "ratio")
		if matched := matchWorkflowString(video.Ratios, defRatio); matched != "" {
			video.DefaultRatio = matched
		} else {
			video.DefaultRatio = video.Ratios[0]
		}
	} else if len(resolutions) > 0 && !profileDeclaredRatios {
		video.Ratios = []string{}
		video.DefaultRatio = ""
	}

	if len(resolutions) > 0 {
		video.Resolutions = resolutions
		defRes := workflowDefaultString(workflow.Defaults, resolutionParam.Name, "resolution")
		if matched := matchWorkflowString(video.Resolutions, defRes); matched != "" {
			video.DefaultResolution = matched
		} else {
			video.DefaultResolution = video.Resolutions[0]
		}
	}

	if durationParam != nil {
		defDuration, hasDefDuration := workflowDefaultInt(workflow.Defaults, durationParam.Name, "duration")
		if len(durationParam.Values) > 0 {
			values := make([]int, 0, len(durationParam.Values))
			for _, raw := range durationParam.Values {
				trimmed := strings.TrimSpace(raw)
				if !strings.HasPrefix(trimmed, "+") {
					if parsed, err := strconv.Atoi(trimmed); err == nil && parsed > 0 && !containsInt(values, parsed) {
						values = append(values, parsed)
					}
				}
			}
			if len(values) > 0 {
				chosen := values[0]
				if hasDefDuration && containsInt(values, defDuration) {
					chosen = defDuration
				}
				video.Duration = VideoDurationConfig{Selection: "enum", Values: values, Default: chosen}
			}
		} else if durationParam.Min != nil && durationParam.Max != nil && *durationParam.Min >= 1 && *durationParam.Max >= *durationParam.Min {
			minSeconds := *durationParam.Min
			maxSeconds := *durationParam.Max
			chosen := min(maxSeconds, max(minSeconds, video.Duration.Default))
			if hasDefDuration && defDuration >= minSeconds && defDuration <= maxSeconds {
				chosen = defDuration
			}
			video.Duration = VideoDurationConfig{Selection: "range", Min: minSeconds, Max: maxSeconds, Step: 1, Default: chosen}
		} else if hasDefDuration && defDuration > 0 {
			video.Duration = VideoDurationConfig{Selection: "enum", Values: []int{defDuration}, Default: defDuration}
		}
	}

	imagesParam := findParam("images", "image")
	videosParam := findParam("videos", "video")
	audiosParam := findParam("audios", "audio")
	if imagesParam != nil || videosParam != nil || audiosParam != nil {
		mediaBounds := func(param *protocol.Parameter, defaultMax int) (int, int) {
			if param == nil {
				return 0, 0
			}
			maxCount := defaultMax
			if strings.TrimSpace(strings.ToLower(param.Type)) != "array" {
				maxCount = 1
			}
			if param.Max != nil && *param.Max >= 0 {
				maxCount = *param.Max
			}
			minCount := 0
			if param.Min != nil && *param.Min > 0 {
				minCount = *param.Min
			} else if param.Required && maxCount > 0 {
				minCount = 1
			}
			if minCount > maxCount {
				minCount = maxCount
			}
			return minCount, maxCount
		}
		imgMin, imgMax := mediaBounds(imagesParam, 9)
		_, vidMax := mediaBounds(videosParam, 3)
		_, audMax := mediaBounds(audiosParam, 3)
		video.References.MinImages = imgMin
		video.References.MaxImages = imgMax
		if videosParam != nil {
			video.References.MaxVideos = vidMax
			if vidMax > 0 && video.References.MaxVideoBytes == 0 {
				video.References.MaxVideoBytes = 200 * 1024 * 1024
				video.References.MaxVideoDuration = 15
			}
		}
		if audiosParam != nil {
			video.References.MaxAudios = audMax
			if audMax > 0 && video.References.MaxAudioBytes == 0 {
				video.References.MaxAudioBytes = 15 * 1024 * 1024
				video.References.MaxAudioDuration = 15
			}
		}
		promptParam := findParam("prompt")
		ops := make([]string, 0, 3)
		allowsTextToVideo := imgMin == 0 &&
			(videosParam == nil || !videosParam.Required) &&
			(audiosParam == nil || !audiosParam.Required) &&
			(promptParam != nil || (imgMax == 0 && vidMax == 0 && audMax == 0))
		if allowsTextToVideo {
			ops = append(ops, "text_to_video")
		}
		if imgMax > 0 {
			ops = append(ops, "image_to_video")
		}
		if imgMax > 1 || vidMax > 0 || audMax > 0 {
			ops = append(ops, "reference_to_video")
		}
		if len(ops) == 0 {
			ops = []string{"text_to_video"}
		}
		video.Operations = ops
		if !containsCapabilityString(video.Operations, video.DefaultOperation) {
			video.DefaultOperation = video.Operations[0]
		}
	}
}

func normalizeWorkflowStrings(values []string) []string {
	result := make([]string, 0, len(values))
	for _, value := range values {
		trimmed := strings.TrimSpace(value)
		if trimmed != "" && !containsCapabilityString(result, trimmed) {
			result = append(result, trimmed)
		}
	}
	return result
}

func matchWorkflowString(options []string, target string) string {
	trimmed := strings.TrimSpace(target)
	if trimmed == "" {
		return ""
	}
	for _, option := range options {
		if strings.EqualFold(strings.TrimSpace(option), trimmed) {
			return option
		}
	}
	return ""
}

func workflowDefaultString(defaults map[string]any, keys ...string) string {
	for _, key := range keys {
		trimmedKey := strings.TrimSpace(key)
		if trimmedKey == "" || defaults == nil {
			continue
		}
		var text string
		switch typed := defaults[trimmedKey].(type) {
		case string:
			text = typed
		case int:
			text = strconv.Itoa(typed)
		case int64:
			text = strconv.FormatInt(typed, 10)
		case float64:
			if !math.IsNaN(typed) && !math.IsInf(typed, 0) {
				text = strconv.FormatFloat(typed, 'f', -1, 64)
			}
		case bool:
			text = strconv.FormatBool(typed)
		}
		if trimmed := strings.TrimSpace(text); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

func workflowDefaultInt(defaults map[string]any, keys ...string) (int, bool) {
	for _, key := range keys {
		trimmedKey := strings.TrimSpace(key)
		if trimmedKey == "" || defaults == nil {
			continue
		}
		switch typed := defaults[trimmedKey].(type) {
		case int:
			return typed, true
		case int64:
			return int(typed), true
		case float64:
			if !math.IsNaN(typed) && !math.IsInf(typed, 0) && math.Trunc(typed) == typed {
				return int(typed), true
			}
		case string:
			trimmed := strings.TrimSpace(typed)
			if !strings.HasPrefix(trimmed, "+") {
				if parsed, err := strconv.Atoi(trimmed); err == nil {
					return parsed, true
				}
			}
		}
	}
	return 0, false
}
