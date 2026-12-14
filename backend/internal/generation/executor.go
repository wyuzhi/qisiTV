package generation

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"qisitv/backend/internal/model"
	"qisitv/backend/internal/modelcatalog"
	"qisitv/backend/internal/protocol"
)

// Execute owns paid-generation orchestration: prompt templates, config,
// capability, hydration, workflow resume, placeholder resolution, then the
// mode-specific upstream call. Config, secrets and style stay on typed ports.
func Execute(ctx context.Context, input Input) (map[string]any, error) {
	if err := checkLikeAITransport(ctx, input.Config.BaseURL); err != nil {
		return nil, err
	}
	runtime, _ := RuntimeFromContext(ctx)
	userID := strings.TrimSpace(runtime.Call.UserID)
	if strings.TrimSpace(input.Mode) == "" && (runtime.Call.TaskType == "canvas_video" || strings.HasPrefix(runtime.Call.TaskType, "video_")) {
		input.Mode = "video"
	}

	promptTemplateOperation := metadataString(input.Metadata, "promptTemplateOperation")
	if input.Mode != "video" && promptTemplateOperation != "" {
		if runtime.Prompt == nil {
			return nil, errors.New("编译用户提示词失败：提示词端口未接入")
		}
		compiled, err := runtime.Prompt.Compile(userID, promptTemplateOperation, metadataStringValues(input.Metadata["promptTemplateVariables"]))
		if err != nil {
			return nil, fmt.Errorf("编译用户提示词失败：%w", err)
		}
		input.Prompt = compiled
	}
	if input.SubtitleErase != nil && strings.TrimSpace(input.Prompt) == "" {
		input.Prompt, _ = smartErasePromptAndStage(input.SubtitleErase, input.Config.Model)
	}
	deferImagePromptCheck := input.Mode == "image" &&
		input.Upscale == nil &&
		len(input.ReferenceImages) > 0 &&
		metadataString(input.Metadata, "maskEditMode") == "" &&
		runtime.Config != nil
	if strings.TrimSpace(input.Prompt) == "" && !allowsEmptyGenerationPrompt(input, runtime.Config != nil) && !deferImagePromptCheck {
		return nil, errors.New("prompt is required")
	}

	if runtime.Config != nil {
		config, err := runtime.Config.Resolve(input.Config)
		if err != nil {
			return nil, err
		}
		if err := checkLikeAITransport(ctx, config.BaseURL); err != nil {
			return nil, err
		}
		input.Config = config
	} else if strings.TrimSpace(input.Config.ChannelID) != "" {
		return nil, errors.New("无法解析系统渠道配置")
	}
	if input.Mode == "image" && metadataString(input.Metadata, "maskEditMode") == "local-composite" {
		return runLocalMaskImageTask(ctx, input, executeConfigured)
	}
	return executeConfigured(ctx, input)
}

func executeConfigured(ctx context.Context, input Input) (map[string]any, error) {
	runtime, _ := RuntimeFromContext(ctx)
	userID := strings.TrimSpace(runtime.Call.UserID)
	promptTemplateOperation := metadataString(input.Metadata, "promptTemplateOperation")
	applyCanvasTextStreaming(runtime.Call.TaskType, &input)
	if input.Upscale != nil {
		if err := requireTaskRuntime(ctx); err != nil {
			return nil, err
		}
		return RunUpscaleTask(ctx, input)
	}
	if input.SubtitleErase != nil {
		if err := requireTaskRuntime(ctx); err != nil {
			return nil, err
		}
		return RunSubtitleEraseTask(ctx, input)
	}

	if input.Mode == "image" && input.Metadata != nil && strings.TrimSpace(metadataString(input.Metadata, "styleProfileJson")) != "" {
		if runtime.Style == nil {
			return nil, errors.New("项目画风执行配置无效：画风端口未接入")
		}
		if err := runtime.Style.Apply(userID, runtime.Call.ProjectID, &input); err != nil {
			return nil, err
		}
	}

	if err := validatePreparedInput(ctx, input); err != nil {
		return nil, err
	}
	if err := requireTaskRuntime(ctx); err != nil {
		return nil, err
	}
	runtime, _ = RuntimeFromContext(ctx)

	if input.Mode == "image" && runtime.Config != nil {
		if err := runtime.Config.ApplyCapabilities(ctx, &input); err != nil {
			if ResumedProviderRequestID(ctx) == "" {
				return nil, RequestPreparationError{Cause: err}
			}
			return nil, err
		}
	}
	if strings.TrimSpace(input.Prompt) == "" && !allowsEmptyGenerationPrompt(input, runtime.Config != nil) {
		err := errors.New("prompt is required")
		if ResumedProviderRequestID(ctx) == "" {
			return nil, RequestPreparationError{Cause: err}
		}
		return nil, err
	}
	if input.Mode == "image" {
		if managedConnection(input.Config) {
			return runManagedImageTask(ctx, managedMediaClient(ctx, input.Config), input)
		}
		if supportsManagedMediaEnvelope(input.Config) {
			client, unified, err := useManagedMediaEnvelope(ctx, input.Config, "image")
			if err != nil {
				return nil, err
			}
			if unified {
				return runManagedImageTask(ctx, client, input)
			}
		}
	}
	if input.Mode == "video" {
		client, unified, err := useManagedMediaEnvelope(ctx, input.Config, "video")
		if err != nil {
			return nil, err
		}
		if unified {
			return runManagedVideoTask(ctx, client, input)
		}
		if client != nil {
			ctx = context.WithValue(ctx, managedClientContextKey{}, client)
		}
	}
	if input.Mode == "audio" {
		client, unified, err := useManagedMediaEnvelope(ctx, input.Config, "audio")
		if err != nil {
			return nil, err
		}
		if unified {
			return RunAudioTask(context.WithValue(ctx, managedClientContextKey{}, client), input)
		}
		if client != nil {
			ctx = context.WithValue(ctx, managedClientContextKey{}, client)
		}
	}

	resumed := ResumedProviderRequestID(ctx) != ""
	preparing := !resumed && hasReferenceMedia(input)
	if !resumed {
		if err := ValidateMediaTransport(ctx, input); err != nil {
			return nil, RequestPreparationError{Cause: err}
		}
		if preparing {
			if err := setExecutionStage(ctx, runtime, "正在准备参考素材"); err != nil {
				return nil, err
			}
		}
		if input.Mode == "video" || len(input.ReferenceVideos) > 0 || len(input.ReferenceAudios) > 0 {
			if err := HydrateVideoReferenceMetadata(ctx, userID, &input); err != nil {
				return nil, RequestPreparationError{Cause: err}
			}
		}
		if input.Mode == "video" {
			if runtime.Config != nil {
				if err := runtime.Config.ApplyCapabilities(ctx, &input); err != nil {
					return nil, err
				}
			}
		}
		if err := HydrateMedia(ctx, userID, &input, MediaHydrationPolicyFor(ctx, input)); err != nil {
			return nil, err
		}
		if runtime.Config != nil {
			if err := runtime.Config.SyncArkPrivateAssets(ctx, userID, &input); err != nil {
				return nil, err
			}
		}
		if err := PrepareBeefTVVideoReferences(ctx, input.Config, &input, nil); err != nil {
			return nil, err
		}
		if err := PrepareLikeAIReferences(ctx, &input); err != nil {
			return nil, err
		}
		if err := prepareFullVideoReferences(ctx, &input, ownedFullVideoMediaReader(ctx, userID)); err != nil {
			return nil, err
		}
		if input.Mode == "video" && strings.TrimSpace(input.Config.ChannelID) != "" && input.VideoCapability != nil {
			if err := validateVideoTask(input.VideoCapability, input); err != nil {
				return nil, err
			}
		}
		if err := prepareProtocolMediaUploads(ctx, userID, &input); err != nil {
			return nil, err
		}
	}
	if input.Mode == "video" && strings.TrimSpace(input.Config.ChannelID) != "" && input.VideoCapability != nil && !resumed {
		if err := validateVideoTask(input.VideoCapability, input); err != nil {
			return nil, err
		}
	}
	if input.Mode == "text" && input.AgentRequests != nil {
		resolved, err := ResolveAgentResourcePlaceholders(input, true)
		if err != nil {
			return nil, err
		}
		input = resolved
	}

	if preparing {
		if runtime.ReferenceProgress != nil {
			runtime.ReferenceProgress.ClearReference()
		}
	}
	if preparing || (input.Mode == "video" && !resumed) {
		if err := setExecutionStage(ctx, runtime, "正在提交生成任务"); err != nil {
			return nil, err
		}
	}
	result, taskErr := dispatch(ctx, input)
	if taskErr == nil && input.Mode == "text" && promptTemplateOperation != "" {
		if runtime.Prompt == nil {
			return nil, errors.New("提示词结果无法校验")
		}
		taskErr = runtime.Prompt.ValidateResult(promptTemplateOperation, result)
	}
	return result, taskErr
}

func dispatch(ctx context.Context, input Input) (map[string]any, error) {
	switch input.Mode {
	case "image":
		return RunImageTask(ctx, input)
	case "text":
		if input.AgentRequests != nil {
			return RunAgentToolTask(ctx, input)
		}
		return RunTextTask(ctx, input)
	case "video":
		return RunVideoTask(ctx, input)
	case "audio":
		return RunAudioTask(ctx, input)
	default:
		return nil, fmt.Errorf("不支持的生成模式：%s", input.Mode)
	}
}

func hasReferenceMedia(input Input) bool {
	return len(input.ReferenceImages)+len(input.ReferenceVideos)+len(input.ReferenceAudios) > 0 || input.Mask != nil
}

func setExecutionStage(ctx context.Context, runtime Runtime, stage string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if runtime.Stages != nil {
		return runtime.Stages.SetStage(ctx, stage)
	}
	return nil
}

func applyCanvasTextStreaming(taskType string, input *Input) {
	if input == nil || input.Mode != "text" || !strings.HasPrefix(strings.TrimSpace(taskType), "canvas_text") {
		return
	}
	requestedStream := input.TextOptions.Stream == nil || *input.TextOptions.Stream
	supportsStream := input.Config.CapabilityConfig == nil || input.Config.CapabilityConfig.Text == nil || input.Config.CapabilityConfig.Text.Streaming == nil || *input.Config.CapabilityConfig.Text.Streaming
	input.StreamText = requestedStream && supportsStream
}

func validatePreparedInput(ctx context.Context, input Input) error {
	if ((input.Mode == "image" || input.Mode == "video" || input.Mode == "audio") && supportsManagedMediaEnvelope(input.Config)) ||
		(input.Mode == "video" && IsBeefTVVideoConfig(ctx, input.Config)) {
		if strings.TrimSpace(input.Config.BaseURL) == "" || strings.TrimSpace(input.Config.APIKey) == "" || strings.TrimSpace(input.Config.Model) == "" {
			return errors.New("后端生成任务缺少 Base URL、API Key 或模型名")
		}
		return nil
	}
	if input.Config.APIFormat == "gemini" && input.Config.InterfaceType != string(model.ChannelInterfaceGeminiVeo) && input.Config.InterfaceType != string(model.ChannelInterfaceGeminiImage) {
		if input.AgentRequests != nil {
			if _, hasDeclarativeAgent := agentProtocolAdapterForContext(ctx, input.Config.InterfaceType); !hasDeclarativeAgent {
				return errors.New("后端任务队列暂不支持该 Gemini 调用格式，请选择已安装的 Gemini 协议插件")
			}
		} else if _, hasDeclarative := DeclarativeProtocolAdapterForContext(ctx, input.Config.InterfaceType); !hasDeclarative {
			return errors.New("后端任务队列暂不支持该 Gemini 调用格式，请选择已安装的 Gemini 协议插件")
		}
	}
	missingKey := strings.TrimSpace(input.Config.APIKey) == "" && !interfaceNeedsNoKey(ctx, input.Config.InterfaceType)
	if strings.TrimSpace(input.Config.BaseURL) == "" || missingKey || strings.TrimSpace(input.Config.Model) == "" {
		return errors.New("后端生成任务缺少 Base URL、API Key 或模型名")
	}
	if err := validateInterfaceForContext(ctx, input.Mode, input.Config.InterfaceType); err != nil {
		// This local check precedes the create request. A resumed provider task,
		// however, already has submission evidence that must not be erased.
		if ResumedProviderRequestID(ctx) == "" {
			return ProtocolPreparationError{Cause: err}
		}
		return err
	}
	return nil
}

// interfaceNeedsNoKey 看插件清单是否声明 auth.type 为 none，比如本机的 ComfyUI。
func interfaceNeedsNoKey(ctx context.Context, interfaceType string) bool {
	registry, ok := ProtocolRegistryFromContext(ctx)
	if !ok {
		return false
	}
	adapter, found := registry.Resolve(interfaceType)
	if !found {
		return false
	}
	auth, ok := adapter.(protocol.MediaAuthAdapter)
	return ok && strings.EqualFold(strings.TrimSpace(auth.MediaAuth().Type), "none")
}

func validateInterfaceForContext(ctx context.Context, mode, interfaceType string) error {
	interfaceType = strings.TrimSpace(interfaceType)
	if interfaceType == "" {
		return nil
	}
	if registry, ok := ProtocolRegistryFromContext(ctx); ok {
		if _, found := registry.Resolve(interfaceType); found {
			return ValidateGenerationInterfaceWithRegistry(registry, mode, interfaceType)
		}
	}
	return ValidateGenerationInterface(mode, interfaceType)
}

func allowsEmptyGenerationPrompt(input Input, authoritativeImageOnly ...bool) bool {
	if input.Upscale != nil {
		return true
	}
	authoritative := len(authoritativeImageOnly) > 0 && authoritativeImageOnly[0]
	if input.Mode == "image" && len(input.ReferenceImages) > 0 && metadataString(input.Metadata, "maskEditMode") == "" {
		profile := input.ImageCapability
		if profile == nil && !authoritative && input.Config.CapabilityConfig != nil {
			profile = input.Config.CapabilityConfig.Image
		}
		if modelcatalog.ImageCapabilityAllowsEmptyPrompt(profile) {
			return true
		}
	}
	if input.Mode == "video" {
		if strings.TrimSpace(metadataString(input.Metadata, "videoDraftTaskId")) != "" {
			return true
		}
		if op := metadataString(input.Metadata, "videoOperation"); op == "video_translation" || op == "depth_capture" {
			return true
		}
	}
	return input.Mode == "audio" && metadataString(input.Metadata, "audioOperation") == "stem_separation"
}

func requireTaskRuntime(ctx context.Context) error {
	runtime, ok := RuntimeFromContext(ctx)
	if !ok {
		return errors.New("无法执行生成任务，请重试")
	}
	if strings.TrimSpace(runtime.Call.UserID) == "" || strings.TrimSpace(runtime.Call.TaskID) == "" {
		return errors.New("生成任务缺少用户或任务身份")
	}
	if runtime.Images == nil || runtime.Receipts == nil || runtime.Limits == nil {
		return errors.New("无法执行生成任务，请重试")
	}
	return nil
}
