package generation

import (
	"context"
	"encoding/base64"
	"errors"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"infinite-canvas/backend/internal/beeftv"
	"infinite-canvas/backend/internal/kernel"
)

const (
	managedSubtitleMaxBytes       int64 = 2 << 20
	managedGlossaryMaxPairs             = 20
	managedGlossaryMaxTermRunes         = 50
)

// validateVideoTranslationAdmission enforces admission invariants before queuing
// a dedicated managed video_translation task (which does not carry text-to-video
// video_capabilities).
func validateVideoTranslationAdmission(input Input) error {
	if strings.TrimSpace(input.Config.Model) == "" {
		return kernel.BadAuthRequest("视频翻译模型未配置，请重新选择")
	}
	if len(input.ReferenceVideos) != 1 {
		return kernel.BadAuthRequest("视频翻译需要且仅支持 1 个源视频素材")
	}
	if strings.TrimSpace(metadataString(input.Metadata, "targetLanguage")) == "" {
		return kernel.BadAuthRequest("请选择翻译目标语言")
	}
	subtitleText := strings.TrimSpace(metadataString(input.Metadata, "subtitleText"))
	if int64(len(subtitleText)) > managedSubtitleMaxBytes {
		return kernel.BadAuthRequest("字幕文件过大（上限 2 MiB）")
	}
	glossaryCount := 0
	if items, ok := input.Metadata["glossaries"].([]any); ok {
		for _, item := range items {
			if m, ok := item.(map[string]any); ok {
				src, _ := m["source"].(string)
				dst, _ := m["target"].(string)
				src, dst = strings.TrimSpace(src), strings.TrimSpace(dst)
				if src != "" && dst != "" {
					if utf8.RuneCountInString(src) > managedGlossaryMaxTermRunes || utf8.RuneCountInString(dst) > managedGlossaryMaxTermRunes {
						return kernel.BadAuthRequest("术语表单个词条不能超过 50 个字符")
					}
					glossaryCount++
				}
			}
		}
	}
	if glossaryCount > managedGlossaryMaxPairs {
		return kernel.BadAuthRequest("术语表最多支持 20 组词条")
	}
	if subtitleText != "" && glossaryCount > 0 {
		return kernel.BadAuthRequest("自定义字幕与术语表不能同时使用")
	}
	return nil
}

func runManagedVideoTranslationTask(ctx context.Context, client *beeftv.MediaClient, input Input) (map[string]any, error) {
	request := beeftv.MediaRequest{
		TaskRef:   SubmissionKeyFromContext(ctx),
		MediaType: "video",
		Model:     input.Config.Model,
		Operation: "video_translation",
	}
	runtime, _ := RuntimeFromContext(ctx)
	if runtime.ManagedMedia == nil || request.TaskRef == "" {
		return nil, RequestPreparationError{Cause: errors.New("视频翻译请求缺少持久化提交标识")}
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
	modelCap := discovery.Models[input.Config.Model]
	capability, ok := modelCap.Capabilities["video"]
	if !ok || !slices.Contains(capability.Operations, "video_translation") {
		return nil, RequestPreparationError{Cause: PreparationUserError{
			Category: CategoryInvalidParams,
			Reason:   "当前模型不支持视频翻译配音",
			Action:   "请先在官方算力中启用视频翻译模型后重试",
		}}
	}
	if len(input.ReferenceVideos) != 1 {
		return nil, RequestPreparationError{Cause: PreparationUserError{
			Category: CategoryInvalidParams,
			Reason:   "视频翻译需要且仅支持 1 个源视频素材",
			Action:   "请选择一个待翻译的视频节点后重试",
		}}
	}
	targetLang := metadataString(input.Metadata, "targetLanguage")
	if targetLang == "" {
		return nil, RequestPreparationError{Cause: PreparationUserError{
			Category: CategoryInvalidParams,
			Reason:   "请选择翻译目标语言",
			Action:   "选择目标语言后重新提交",
		}}
	}
	subtitleText := strings.TrimSpace(metadataString(input.Metadata, "subtitleText"))
	rawGlossaries := input.Metadata["glossaries"]
	var glossaries []map[string]string
	if items, ok := rawGlossaries.([]any); ok && len(items) > 0 {
		for _, item := range items {
			m, ok := item.(map[string]any)
			if !ok {
				continue
			}
			src, _ := m["source"].(string)
			dst, _ := m["target"].(string)
			src, dst = strings.TrimSpace(src), strings.TrimSpace(dst)
			if src != "" && dst != "" {
				glossaries = append(glossaries, map[string]string{"source": src, "target": dst})
			}
		}
	}
	if subtitleText != "" && len(glossaries) > 0 {
		return nil, RequestPreparationError{Cause: PreparationUserError{
			Category: CategoryInvalidParams,
			Reason:   "自定义字幕与术语表不能同时使用",
			Action:   "请只保留其中一项后重试",
		}}
	}

	videoRef := managedReference(input.ReferenceVideos[0], "source")
	videoRef.Kind = "video"
	videoRef.Purpose = beeftv.UploadPurposeMediaTool
	videoRef.MaxBytes = managedToolVideoMaxBytes
	refs := []beeftv.LocalMediaReference{videoRef}
	if subtitleText != "" {
		if int64(len(subtitleText)) > managedSubtitleMaxBytes {
			return nil, RequestPreparationError{Cause: PreparationUserError{
				Category: CategoryInvalidParams,
				Reason:   "字幕文件过大（上限 2 MiB）",
				Action:   "请精简 SRT 字幕内容后重试",
			}}
		}
		refs = append(refs, beeftv.LocalMediaReference{
			MediaReference: beeftv.MediaReference{Kind: "subtitle", Role: "subtitle"},
			DataURL:        "data:text/plain;base64," + base64.StdEncoding.EncodeToString([]byte(subtitleText)),
			MIME:           "text/plain",
			Bytes:          int64(len(subtitleText)),
			MaxBytes:       managedSubtitleMaxBytes,
		})
	}

	options := map[string]any{
		"target_language": targetLang,
	}
	if enhance := metadataString(input.Metadata, "dialogueEnhancement"); enhance != "" {
		options["dialogue_enhancement"] = enhance
	}
	if len(glossaries) > 0 {
		options["glossaries"] = glossaries
	}
	format := strings.ToLower(strings.TrimSpace(metadataString(input.Metadata, "audioFormat")))
	if format == "" {
		format = strings.ToLower(strings.TrimSpace(input.Config.AudioFormat))
	}
	if format != "" {
		options["output_format"] = format
	}
	if format == "ogg_opus" {
		options["sample_rate"] = 48000
	} else if srRaw := metadataString(input.Metadata, "audioSampleRate"); srRaw != "" {
		if sr, parseErr := strconv.Atoi(srRaw); parseErr == nil && sr > 0 {
			options["sample_rate"] = sr
		}
	}
	request.Options = options
	return executeManagedMedia(ctx, client, request, refs)
}
