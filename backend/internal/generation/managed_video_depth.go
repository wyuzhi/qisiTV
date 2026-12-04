package generation

import (
	"context"
	"errors"
	"slices"
	"strings"

	"infinite-canvas/backend/internal/beeftv"
	"infinite-canvas/backend/internal/kernel"
)

// validateVideoDepthAdmission enforces admission invariants before queuing
// a dedicated managed depth_capture task (which does not carry text-to-video
// video_capabilities).
func validateVideoDepthAdmission(input Input) error {
	if strings.TrimSpace(input.Config.Model) == "" {
		return kernel.BadAuthRequest("深度动作捕捉模型未配置，请重新选择")
	}
	if len(input.ReferenceVideos) != 1 {
		return kernel.BadAuthRequest("深度动作捕捉需要且仅支持 1 个源视频素材")
	}
	return nil
}

func runManagedVideoDepthTask(ctx context.Context, client *beeftv.MediaClient, input Input) (map[string]any, error) {
	request := beeftv.MediaRequest{
		TaskRef:   SubmissionKeyFromContext(ctx),
		MediaType: "video",
		Model:     input.Config.Model,
		Operation: "depth_capture",
	}
	runtime, _ := RuntimeFromContext(ctx)
	if runtime.ManagedMedia == nil || request.TaskRef == "" {
		return nil, RequestPreparationError{Cause: errors.New("深度动作捕捉请求缺少持久化提交标识")}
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
	if !ok || !slices.Contains(capability.Operations, "depth_capture") {
		return nil, RequestPreparationError{Cause: PreparationUserError{
			Category: CategoryInvalidParams,
			Reason:   "当前模型不支持云端深度动作捕捉",
			Action:   "请先刷新官方算力模型目录或改用本地深度组件",
		}}
	}
	if len(input.ReferenceVideos) != 1 {
		return nil, RequestPreparationError{Cause: PreparationUserError{
			Category: CategoryInvalidParams,
			Reason:   "深度动作捕捉需要且仅支持 1 个源视频素材",
			Action:   "请选择一个待处理的视频节点后重试",
		}}
	}

	videoRef := managedReference(input.ReferenceVideos[0], "source")
	videoRef.Kind = "video"
	videoRef.Purpose = beeftv.UploadPurposeMediaTool
	videoRef.MaxBytes = managedToolVideoMaxBytes
	return executeManagedMedia(ctx, client, request, []beeftv.LocalMediaReference{videoRef})
}
