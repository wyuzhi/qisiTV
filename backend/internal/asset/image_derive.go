package asset

import (
	"context"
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

const imageDeriveTimeout = 45 * time.Second

type SplitImageGridCellResource struct {
	Index    int            `json:"index"`
	Row      int            `json:"row"`
	Column   int            `json:"column"`
	Resource model.Resource `json:"resource"`
}

type SplitImageGridResult struct {
	SourceWidth  int                          `json:"sourceWidth"`
	SourceHeight int                          `json:"sourceHeight"`
	Rows         int                          `json:"rows"`
	Columns      int                          `json:"columns"`
	Cells        []SplitImageGridCellResource `json:"cells"`
}

func (s *Service) SplitImageGrid(ctx context.Context, userID, resourceID string, opts mediatools.ImageGridSplitOptions, idempotencyKey string) (*SplitImageGridResult, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	normalized, _, err := mediatools.NormalizeImageGridSplitOptions(opts)
	if err != nil {
		return nil, kernel.BadAuthRequest(err.Error())
	}
	srcResource, srcFile, cleanupSrc, err := s.openLocalMediaSource(userID, resourceID, "image", "仅支持对图片素材执行宫格拆图")
	if err != nil {
		return nil, err
	}
	defer cleanupSrc()

	runCtx, cancel := context.WithTimeout(ctx, imageDeriveTimeout)
	defer cancel()

	workDir, err := s.makeDeriveTempDir()
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(workDir)

	split, err := mediatools.SplitImageGrid(runCtx, srcFile, workDir, normalized)
	if err != nil {
		return nil, mapImageDeriveError(ctx, runCtx, err)
	}

	baseKey := scopedDeriveBaseKey(userID, srcResource, "image-grid-split", imageGridSplitFingerprint(normalized), idempotencyKey)
	specs := make([]derivedOutputSpec, 0, len(split.Cells))
	for _, cell := range split.Cells {
		var itemIdentity string
		if baseKey != "" {
			itemIdentity = fmt.Sprintf("%s:cell:%d", baseKey, cell.Index)
		}
		specs = append(specs, derivedOutputSpec{
			kind:     "image",
			fileName: fmt.Sprintf("grid-split-r%d-c%d.png", cell.Row+1, cell.Column+1),
			mimeType: cell.Mime,
			size:     cell.Size,
			width:    cell.Width,
			height:   cell.Height,
			path:     cell.Path,
			identity: itemIdentity,
		})
	}
	stored, err := s.storeDerivedBatch(runCtx, userID, baseKey, specs)
	if err != nil {
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			return nil, mapImageDeriveError(ctx, runCtx, err)
		}
		return nil, err
	}
	cells := make([]SplitImageGridCellResource, 0, len(split.Cells))
	for i, cell := range split.Cells {
		cells = append(cells, SplitImageGridCellResource{
			Index:    cell.Index,
			Row:      cell.Row,
			Column:   cell.Column,
			Resource: *stored[i],
		})
	}
	return &SplitImageGridResult{
		SourceWidth:  split.SourceWidth,
		SourceHeight: split.SourceHeight,
		Rows:         split.Rows,
		Columns:      split.Columns,
		Cells:        cells,
	}, nil
}

func imageGridSplitFingerprint(opts mediatools.ImageGridSplitOptions) string {
	cellParts := make([]string, len(opts.Cells))
	for i, idx := range opts.Cells {
		cellParts[i] = strconv.Itoa(idx)
	}
	return fmt.Sprintf("r=%d|c=%d|trim=%d|cells=%s", opts.Rows, opts.Columns, opts.TrimBorderPx, strings.Join(cellParts, ","))
}

func mapImageDeriveError(parentCtx, runCtx context.Context, err error) error {
	if parentCtx.Err() != nil {
		return parentCtx.Err()
	}
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(runCtx.Err(), context.DeadlineExceeded) {
		return context.DeadlineExceeded
	}
	if full := kernel.DiskFullError(err); full != nil {
		return full
	}
	if errors.Is(err, mediatools.ErrInvalidMedia) {
		return kernel.WrapAppError(400, "图片文件损坏或格式不受支持，请检查原图是否完整", err)
	}
	if errors.Is(err, mediatools.ErrMediaProcessFailed) {
		return kernel.WrapAppError(500, "本地拆图失败，请稍后重试", err)
	}
	return kernel.BadAuthRequest(err.Error())
}
