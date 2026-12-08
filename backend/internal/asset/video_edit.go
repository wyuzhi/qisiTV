package asset

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"

	"infinite-canvas/backend/internal/kernel"
	"infinite-canvas/backend/internal/mediatools"
	"infinite-canvas/backend/internal/model"
)

const videoEditTimeout = 5 * time.Minute

type CropVideoRequest struct {
	X      int `json:"x"`
	Y      int `json:"y"`
	Width  int `json:"width"`
	Height int `json:"height"`
}

type TrimVideoRequest struct {
	Ranges []mediatools.VideoTrimRange `json:"ranges"`
}

type TrimVideoResult struct {
	Videos     []model.Resource `json:"videos"`
	DurationMs int64            `json:"durationMs,omitempty"`
}

type MergeVideosRequest struct {
	ResourceIDs []string `json:"resourceIds"`
}

func (s *Service) CropVideo(ctx context.Context, userID, resourceID string, req CropVideoRequest, idempotencyKey string) (*DerivedVideoResult, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if req.X < 0 || req.Y < 0 || req.Width < 2 || req.Height < 2 {
		return nil, kernel.BadAuthRequest("请填写有效的裁切区域参数")
	}
	srcResource, srcFile, cleanupSrc, err := s.openLocalVideoSource(userID, resourceID)
	if err != nil {
		return nil, err
	}
	defer cleanupSrc()

	runCtx, cancel := context.WithTimeout(ctx, videoEditTimeout)
	defer cancel()

	workDir, err := s.makeDeriveTempDir()
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(workDir)

	cropped, err := mediatools.CropVideo(runCtx, srcFile, workDir, mediatools.VideoCropRect{
		X:      req.X,
		Y:      req.Y,
		Width:  req.Width,
		Height: req.Height,
	})
	if err != nil {
		return nil, mapVideoDeriveError(ctx, runCtx, err)
	}

	fingerprint := fmt.Sprintf("crop:%d:%d:%d:%d", req.X, req.Y, req.Width, req.Height)
	baseKey := scopedDeriveBaseKey(userID, srcResource, "crop", fingerprint, idempotencyKey)
	var itemIdentity string
	if baseKey != "" {
		itemIdentity = baseKey + ":video"
	}
	stored, err := s.storeDerivedBatch(runCtx, userID, baseKey, []derivedOutputSpec{
		{
			kind:       "video",
			fileName:   cropped.FileName,
			mimeType:   cropped.Mime,
			size:       cropped.Size,
			width:      cropped.Width,
			height:     cropped.Height,
			durationMs: cropped.DurationMs,
			path:       cropped.Path,
			identity:   itemIdentity,
		},
	})
	if err != nil {
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			return nil, mapVideoDeriveError(ctx, runCtx, err)
		}
		return nil, err
	}
	return &DerivedVideoResult{
		Video:      *stored[0],
		DurationMs: cropped.DurationMs,
	}, nil
}

func (s *Service) TrimVideo(ctx context.Context, userID, resourceID string, req TrimVideoRequest, idempotencyKey string) (*TrimVideoResult, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if len(req.Ranges) == 0 {
		return nil, kernel.BadAuthRequest("请至少指定一个视频片段")
	}
	if len(req.Ranges) > mediatools.MaxTrimSegments {
		return nil, kernel.BadAuthRequest(fmt.Sprintf("单次最多切分 %d 个视频片段", mediatools.MaxTrimSegments))
	}
	for _, r := range req.Ranges {
		if r.StartMs < 0 || r.EndMs <= r.StartMs {
			return nil, kernel.BadAuthRequest("片段结束时间必须晚于开始时间")
		}
	}
	srcResource, srcFile, cleanupSrc, err := s.openLocalVideoSource(userID, resourceID)
	if err != nil {
		return nil, err
	}
	defer cleanupSrc()

	runCtx, cancel := context.WithTimeout(ctx, videoEditTimeout)
	defer cancel()

	workDir, err := s.makeDeriveTempDir()
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(workDir)

	segments, sourceDurationMs, err := mediatools.TrimVideoSegments(runCtx, srcFile, workDir, req.Ranges)
	if err != nil {
		return nil, mapVideoDeriveError(ctx, runCtx, err)
	}

	baseKey := scopedDeriveBaseKey(userID, srcResource, "trim", trimRequestFingerprint(req.Ranges), idempotencyKey)
	specs := make([]derivedOutputSpec, 0, len(segments))
	for index, seg := range segments {
		var itemIdentity string
		if baseKey != "" {
			itemIdentity = fmt.Sprintf("%s:segment:%d", baseKey, index)
		}
		specs = append(specs, derivedOutputSpec{
			kind:       "video",
			fileName:   seg.FileName,
			mimeType:   seg.Mime,
			size:       seg.Size,
			width:      seg.Width,
			height:     seg.Height,
			durationMs: seg.DurationMs,
			path:       seg.Path,
			identity:   itemIdentity,
		})
	}
	stored, err := s.storeDerivedBatch(runCtx, userID, baseKey, specs)
	if err != nil {
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			return nil, mapVideoDeriveError(ctx, runCtx, err)
		}
		return nil, err
	}
	videos := make([]model.Resource, len(stored))
	for i, res := range stored {
		videos[i] = *res
	}
	return &TrimVideoResult{
		Videos:     videos,
		DurationMs: sourceDurationMs,
	}, nil
}

func (s *Service) MergeVideos(ctx context.Context, userID string, req MergeVideosRequest, idempotencyKey string) (*DerivedVideoResult, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if len(req.ResourceIDs) < 2 {
		return nil, kernel.BadAuthRequest("至少选择 2 个视频才能合并")
	}
	if len(req.ResourceIDs) > mediatools.MaxMergeVideos {
		return nil, kernel.BadAuthRequest(fmt.Sprintf("单次最多合并 %d 段视频", mediatools.MaxMergeVideos))
	}

	sources := make([]*model.Resource, 0, len(req.ResourceIDs))
	srcFiles := make([]string, 0, len(req.ResourceIDs))
	cleanups := make([]func(), 0, len(req.ResourceIDs))
	defer func() {
		for i := len(cleanups) - 1; i >= 0; i-- {
			cleanups[i]()
		}
	}()

	for _, id := range req.ResourceIDs {
		trimmed := strings.TrimSpace(id)
		if trimmed == "" {
			return nil, kernel.BadAuthRequest("合并视频列表中包含无效的资源 ID")
		}
		res, path, cleanup, err := s.openLocalVideoSource(userID, trimmed)
		if err != nil {
			return nil, err
		}
		sources = append(sources, res)
		srcFiles = append(srcFiles, path)
		cleanups = append(cleanups, cleanup)
	}

	runCtx, cancel := context.WithTimeout(ctx, videoEditTimeout)
	defer cancel()

	workDir, err := s.makeDeriveTempDir()
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(workDir)

	merged, err := mediatools.MergeVideos(runCtx, srcFiles, workDir)
	if err != nil {
		return nil, mapVideoDeriveError(ctx, runCtx, err)
	}

	baseKey := scopedMergeBaseKey(userID, sources, idempotencyKey)
	var itemIdentity string
	if baseKey != "" {
		itemIdentity = baseKey + ":video"
	}
	stored, err := s.storeDerivedBatch(runCtx, userID, baseKey, []derivedOutputSpec{
		{
			kind:       "video",
			fileName:   merged.FileName,
			mimeType:   merged.Mime,
			size:       merged.Size,
			width:      merged.Width,
			height:     merged.Height,
			durationMs: merged.DurationMs,
			path:       merged.Path,
			identity:   itemIdentity,
		},
	})
	if err != nil {
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			return nil, mapVideoDeriveError(ctx, runCtx, err)
		}
		return nil, err
	}
	return &DerivedVideoResult{
		Video:      *stored[0],
		DurationMs: merged.DurationMs,
	}, nil
}

func trimRequestFingerprint(ranges []mediatools.VideoTrimRange) string {
	parts := make([]string, len(ranges))
	for i, r := range ranges {
		parts[i] = strconv.FormatInt(r.StartMs, 10) + "-" + strconv.FormatInt(r.EndMs, 10)
	}
	return "ranges:" + strings.Join(parts, ",")
}

func scopedMergeBaseKey(userID string, sources []*model.Resource, clientKey string) string {
	trimmed := strings.TrimSpace(clientKey)
	if trimmed == "" || len(sources) == 0 {
		return ""
	}
	parts := make([]string, 0, len(sources)*4+4)
	parts = append(parts, "video-merge-v1", strings.TrimSpace(userID), "merge", trimmed)
	for _, src := range sources {
		if src == nil {
			continue
		}
		parts = append(parts, src.ID, src.ObjectKey, strconv.FormatInt(src.Size, 10), src.ETag)
	}
	digest := sha256.Sum256([]byte(strings.Join(parts, "\x00")))
	return hex.EncodeToString(digest[:])
}
