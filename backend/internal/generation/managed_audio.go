package generation

import (
	"context"
	"errors"
	"math"
	"slices"
	"strconv"
	"strings"

	"infinite-canvas/backend/internal/beeftv"
)

const (
	managedToolAudioMaxBytes int64 = 90 << 20
	managedToolVideoMaxBytes int64 = 200 << 20
)

func runManagedAudioTask(ctx context.Context, client *beeftv.MediaClient, input Input) (map[string]any, error) {
	request := beeftv.MediaRequest{TaskRef: SubmissionKeyFromContext(ctx), MediaType: "audio", Model: input.Config.Model}
	runtime, _ := RuntimeFromContext(ctx)
	if runtime.ManagedMedia == nil || request.TaskRef == "" {
		return nil, RequestPreparationError{Cause: errors.New("音频请求缺少持久化提交标识")}
	}
	sent, err := runtime.ManagedMedia.Sent(ctx)
	if err != nil {
		return nil, err
	}
	if sent {
		return executeManagedMedia(ctx, client, request, nil)
	}
	discovery, err := client.Discover(ctx)
	if err != nil {
		return nil, RequestPreparationError{Cause: err}
	}
	model := discovery.Models[input.Config.Model]
	capability, ok := model.Capabilities["audio"]
	if !ok || model.Version == "" {
		return nil, RequestPreparationError{Cause: PreparationUserError{Category: CategoryInvalidParams, Reason: "当前模型暂不支持此音频生成方式", Action: "请切换支持该音频功能的模型后重试"}}
	}
	var localLimit int64
	if runtime.Limits != nil {
		localLimit, err = runtime.Limits.ResourceUploadBytes(ctx)
		if err != nil {
			return nil, RequestPreparationError{Cause: err}
		}
	}
	request.Operation = metadataString(input.Metadata, "audioOperation")
	if request.Operation == "" && len(capability.Operations) == 1 {
		request.Operation = capability.Operations[0]
	}
	if len(input.ReferenceImages) > 0 && !slices.Contains(capability.ReferenceKinds, "image") {
		return nil, RequestPreparationError{Cause: PreparationUserError{Category: CategoryInvalidParams, Reason: "当前音频模型不支持参考图片", Action: "请切换支持全能参考的配音模型或移除参考图后重试"}}
	}
	if len(input.ReferenceAudios) > 0 && !slices.Contains(capability.ReferenceKinds, "audio") {
		return nil, RequestPreparationError{Cause: PreparationUserError{Category: CategoryInvalidParams, Reason: "当前音频模型不支持参考音频", Action: "请切换支持全能参考的配音模型或移除参考音频后重试"}}
	}
	if len(input.ReferenceVideos) > 0 && !slices.Contains(capability.ReferenceKinds, "video") {
		return nil, RequestPreparationError{Cause: PreparationUserError{Category: CategoryInvalidParams, Reason: "当前音频模型不支持参考视频", Action: "请移除参考视频或使用视频配音功能后重试"}}
	}
	if len(input.ReferenceImages) > 0 && len(input.ReferenceAudios) > 0 {
		return nil, RequestPreparationError{Cause: PreparationUserError{Category: CategoryInvalidParams, Reason: "配音暂不支持同时传入参考图片与参考音频", Action: "请只保留其中一种参考素材后重试"}}
	}
	refs := make([]beeftv.LocalMediaReference, 0, len(input.ReferenceImages)+len(input.ReferenceAudios)+len(input.ReferenceVideos))
	for _, image := range input.ReferenceImages {
		ref := managedReference(image, "reference")
		ref.Kind = "image"
		ref.MaxBytes = localLimit
		refs = append(refs, ref)
	}
	for _, video := range input.ReferenceVideos {
		role := "reference"
		if request.Operation == "video_dubbing" {
			role = "source"
		}
		ref := managedReference(video, role)
		ref.Kind = "video"
		ref.MaxBytes = localLimit
		if request.Operation == "video_dubbing" {
			ref.Purpose = beeftv.UploadPurposeMediaTool
			if ref.MaxBytes == 0 || ref.MaxBytes > managedToolVideoMaxBytes {
				ref.MaxBytes = managedToolVideoMaxBytes
			}
		}
		refs = append(refs, ref)
	}
	for _, audio := range input.ReferenceAudios {
		role := "reference"
		if request.Operation == "stem_separation" {
			role = "source"
		}
		ref := managedReference(audio, role)
		ref.Kind = "audio"
		ref.MaxBytes = localLimit
		if request.Operation == "stem_separation" {
			ref.Purpose = beeftv.UploadPurposeMediaTool
			if ref.MaxBytes == 0 || ref.MaxBytes > managedToolAudioMaxBytes {
				ref.MaxBytes = managedToolAudioMaxBytes
			}
		}
		refs = append(refs, ref)
	}
	request.Input.Prompt = WithSystemPrompt(input.Config, input.Prompt)
	formatKey, formatValue, formatErr := resolveManagedAudioFormat(capability, input.Config.AudioFormat)
	if formatErr != nil {
		return nil, formatErr
	}
	request.Options = map[string]any{}
	if formatKey != "" && formatValue != "" {
		request.Options[formatKey] = formatValue
	}
	if err := applyManagedAudioSampleRate(capability, input, formatValue, request.Options); err != nil {
		return nil, err
	}
	switch request.Operation {
	case "synthesize":
		instructions := strings.TrimSpace(input.Config.AudioInstructions)
		if !capability.SupportsOption("instructions") {
			instructions = ""
		}
		voice := strings.TrimSpace(input.Config.AudioVoice)
		if strings.EqualFold(voice, "auto") {
			voice = ""
		}
		voiceControl, hasVoiceControl := capability.Controls["voice"]
		supportsVoice := capability.SupportsOption("voice")
		voiceRequired := supportsVoice && (!hasVoiceControl || voiceControl.Required) && len(refs) == 0 && !capability.SupportsOption("instructions")
		if voice == "" && voiceRequired {
			return nil, RequestPreparationError{Cause: PreparationUserError{Category: CategoryInvalidParams, Reason: "请选择当前模型支持的声音", Action: "请先在节点中选择可用音色后重试"}}
		}
		if voice != "" && supportsVoice {
			request.Options["voice"] = voice
		}
		if instructions != "" {
			request.Options["instructions"] = instructions
		}
		if emotion := strings.TrimSpace(input.Config.AudioEmotion); emotion != "" && capability.SupportsOption("emotion") {
			request.Options["emotion"] = emotion
		}
		if refText := strings.TrimSpace(input.Config.AudioRefText); refText != "" && capability.SupportsOption("ref_text") {
			request.Options["ref_text"] = refText
		}
		if lang := strings.TrimSpace(input.Config.AudioLanguage); lang != "" && capability.SupportsOption("language") {
			request.Options["language"] = lang
		}
		if err := applyManagedSpeechControls(capability, input, request.Options); err != nil {
			return nil, err
		}
	case "stem_separation":
		if len(input.ReferenceAudios) != 1 || len(input.ReferenceImages) > 0 || len(input.ReferenceVideos) > 0 {
			return nil, RequestPreparationError{Cause: PreparationUserError{Category: CategoryInvalidParams, Reason: "音频分轨需要且仅支持 1 个源音频素材", Action: "请选择一个待分轨的音频节点后重试"}}
		}
	case "video_dubbing":
		if len(input.ReferenceVideos) != 1 || len(input.ReferenceImages) > 0 {
			return nil, RequestPreparationError{Cause: PreparationUserError{Category: CategoryInvalidParams, Reason: "视频配音需要 1 个源视频素材", Action: "请选择一个待配音的视频节点后重试"}}
		}
		if strings.TrimSpace(request.Input.Prompt) == "" {
			return nil, RequestPreparationError{Cause: PreparationUserError{Category: CategoryInvalidParams, Reason: "请填写视频配音的台词与声音描述", Action: "输入台词、情绪或音色要求后重试"}}
		}
		if err := applyManagedSpeechControls(capability, input, request.Options); err != nil {
			return nil, err
		}
	case "generate":
		for _, field := range []struct{ input, output string }{{"audioLyrics", "lyrics"}, {"audioIsInstrumental", "is_instrumental"}, {"audioLyricsOptimizer", "lyrics_optimizer"}} {
			if value, exists := input.Metadata[field.input]; exists {
				request.Options[field.output] = value
			}
		}
	default:
		return nil, RequestPreparationError{Cause: PreparationUserError{Category: CategoryInvalidParams, Reason: "请选择当前音频模型支持的操作", Action: "请检查音频生成模式后重试"}}
	}
	return executeManagedMedia(ctx, client, request, refs)
}

func clampControlFloat(capability beeftv.MediaCapability, key string, val float64) float64 {
	if ctrl, ok := capability.Controls[key]; ok {
		if ctrl.Min != nil && val < *ctrl.Min {
			val = *ctrl.Min
		}
		if ctrl.Max != nil && val > *ctrl.Max {
			val = *ctrl.Max
		}
	}
	return val
}

func applyManagedSpeechControls(capability beeftv.MediaCapability, input Input, options map[string]any) error {
	if input.Config.AudioSpeed != "" && capability.SupportsOption("speed") {
		speed, err := strconv.ParseFloat(input.Config.AudioSpeed, 64)
		if err != nil || math.IsNaN(speed) || math.IsInf(speed, 0) {
			return RequestPreparationError{Cause: PreparationUserError{Category: CategoryInvalidParams, Reason: "语速参数无效", Action: "请调整语速数值后重试"}}
		}
		options["speed"] = clampControlFloat(capability, "speed", speed)
	}
	if input.Config.AudioPitch != "" && capability.SupportsOption("pitch") {
		pitch, err := strconv.ParseFloat(input.Config.AudioPitch, 64)
		if err != nil || math.IsNaN(pitch) || math.IsInf(pitch, 0) {
			return RequestPreparationError{Cause: PreparationUserError{Category: CategoryInvalidParams, Reason: "声调参数无效", Action: "请调整声调数值后重试"}}
		}
		rounded := int(math.Round(clampControlFloat(capability, "pitch", pitch)))
		if rounded != 0 {
			options["pitch"] = rounded
		}
	}
	if input.Config.AudioVolume != "" && capability.SupportsOption("volume") {
		volume, err := strconv.ParseFloat(input.Config.AudioVolume, 64)
		if err != nil || math.IsNaN(volume) || math.IsInf(volume, 0) {
			return RequestPreparationError{Cause: PreparationUserError{Category: CategoryInvalidParams, Reason: "音量参数无效", Action: "请调整音量数值后重试"}}
		}
		clamped := clampControlFloat(capability, "volume", volume)
		if clamped != 1 {
			options["volume"] = clamped
		}
	}
	return nil
}

func applyManagedAudioSampleRate(capability beeftv.MediaCapability, input Input, formatValue string, options map[string]any) error {
	if !capability.SupportsOption("sample_rate") {
		return nil
	}
	raw := strings.TrimSpace(input.Config.AudioSampleRate)
	if raw == "" {
		raw = metadataString(input.Metadata, "audioSampleRate")
	}
	if formatValue == "ogg_opus" {
		options["sample_rate"] = 48000
		return nil
	}
	if raw == "" {
		return nil
	}
	rate, err := strconv.Atoi(raw)
	if err != nil || rate <= 0 {
		return RequestPreparationError{Cause: PreparationUserError{Category: CategoryInvalidParams, Reason: "采样率参数无效", Action: "请选择模型支持的采样率后重试"}}
	}
	options["sample_rate"] = rate
	return nil
}

func resolveManagedAudioFormat(capability beeftv.MediaCapability, rawFormat string) (string, string, error) {
	requested := strings.ToLower(strings.TrimSpace(rawFormat))
	var formatKey string
	var control beeftv.MediaTaskControl
	hasControl := false
	for _, candidateKey := range []string{"output_format", "format"} {
		if spec, ok := capability.Controls[candidateKey]; ok {
			formatKey = candidateKey
			control = spec
			hasControl = true
			break
		}
	}
	if !hasControl {
		for _, candidateKey := range []string{"output_format", "format"} {
			if slices.Contains(capability.Options, candidateKey) {
				formatKey = candidateKey
				break
			}
		}
	}
	if hasControl && len(control.Enum) > 0 {
		allowed := make([]string, 0, len(control.Enum))
		for _, item := range control.Enum {
			if s, ok := item.(string); ok && strings.TrimSpace(s) != "" {
				allowed = append(allowed, strings.ToLower(strings.TrimSpace(s)))
			}
		}
		if len(allowed) > 0 {
			if requested == "" {
				return "", "", nil
			}
			for _, value := range allowed {
				if strings.EqualFold(value, requested) {
					return formatKey, value, nil
				}
			}
			return "", "", RequestPreparationError{Cause: PreparationUserError{
				Category: CategoryInvalidParams,
				Reason:   "当前模型不支持所选音频格式",
				Action:   "请选择模型支持的音频格式后重试",
			}}
		}
	}
	if formatKey != "" {
		if requested == "" {
			return "", "", nil
		}
		return formatKey, requested, nil
	}
	if requested != "" && requested != "mp3" {
		return "", "", RequestPreparationError{Cause: PreparationUserError{Category: CategoryInvalidParams, Reason: "当前模型不支持所选音频格式", Action: "请选择 MP3 格式后重试"}}
	}
	return "", "", nil
}
