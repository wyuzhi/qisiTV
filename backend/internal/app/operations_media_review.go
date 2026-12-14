package app

import (
	"context"
	"errors"

	"infinite-canvas/backend/internal/beeftv"
	"infinite-canvas/backend/internal/generation"
	"infinite-canvas/backend/internal/modelcatalog"
	"infinite-canvas/backend/internal/operations"
)

func (s *operationSession) ReviewMedia(ctx context.Context, part operations.MediaPart, question string) (operations.MediaReviewObservation, error) {
	modality := modelcatalog.MediaReviewModalityForMime(part.MimeType)
	if modality == "" {
		return operations.MediaReviewObservation{}, operations.InvalidArg("media_review_requires_media", "审片工具只接受已校验的视频、音频或图片片段")
	}
	snapshot, err := s.service.assistantConfig()
	if err != nil {
		return operations.MediaReviewObservation{}, err
	}
	provider, reason := modelcatalog.ResolveMediaReviewProviderForModality(snapshot, modality, s.service.assistantManagedCredentialLookup())
	if reason != "" {
		return operations.MediaReviewObservation{}, operations.Unsupported("media_review_unavailable", "请在设置的默认模型中选择支持该媒体类型的多模态模型")
	}
	provider.Headers = beeftv.WithTeamHeader(provider.Headers, provider.ChannelID, provider.BaseURL, s.service.beefTV.ActiveTeamID())
	return reviewMediaWithOptions(ctx, provider, part, question, generation.ReviewMediaOptions{ReferenceStorage: s.service.newReferenceStoragePort()})
}

func reviewMediaWithOptions(ctx context.Context, provider AssistantProvider, part operations.MediaPart, question string, opts generation.ReviewMediaOptions) (operations.MediaReviewObservation, error) {
	result, err := generation.ReviewMedia(ctx, provider, generation.ReviewMediaInput{
		MimeType:   part.MimeType,
		Base64Data: part.Data,
		Question:   question,
	}, opts)
	if err != nil {
		switch {
		case errors.Is(err, generation.ErrMediaReviewInvalidMedia):
			return operations.MediaReviewObservation{}, operations.InvalidArg("media_review_requires_media", "审片工具只接受已校验的视频、音频或图片片段")
		case errors.Is(err, generation.ErrMediaReviewUnsupported):
			return operations.MediaReviewObservation{}, operations.Unsupported("media_review_unavailable", "当前配置的审片模型不支持该媒体类型")
		case errors.Is(err, generation.ErrMediaReviewUploadFailed):
			return operations.MediaReviewObservation{}, operations.PreconditionFailed("media_review_upload_failed", "审片素材上传至对象存储失败，本次未发起审片请求；请检查网络或对象存储设置后重试", nil)
		case errors.Is(err, generation.ErrMediaReviewIncomplete):
			return operations.MediaReviewObservation{}, operations.PreconditionFailed("media_review_incomplete", "审片结果为空、截断或未完成，不能据此判断通过", nil)
		default:
			return operations.MediaReviewObservation{}, operations.PreconditionFailed("media_review_failed", "审片请求未取得有效结果；保留原素材，不自动重复付费请求", nil)
		}
	}
	return operations.MediaReviewObservation{
		Model:     result.Model,
		RequestID: result.RequestID,
		Text:      result.Text,
		Usage:     result.Usage,
	}, nil
}

var _ operations.MediaReviewer = (*operationSession)(nil)
