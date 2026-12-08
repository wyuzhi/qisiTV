package mediatools

import (
	"context"
	"fmt"
	"image"
	"image/draw"
	_ "image/gif"
	_ "image/jpeg"
	"image/png"
	"os"
	"path/filepath"

	_ "golang.org/x/image/webp"
)

const (
	MaxImageGridSplitAxis   = 5
	MaxImageGridTrimBorder  = 32
	maxGridSplitImageDim    = 16384
	maxGridSplitImagePixels = 100_000_000
)

type ImageGridSplitOptions struct {
	Rows         int
	Columns      int
	Cells        []int // Optional 1-based row-major cell indices; empty means all cells.
	TrimBorderPx int   // Optional 0..32 px inward margin trimmed from every side of each cell.
}

type SplitImageCell struct {
	Index  int // 1-based row-major index within the grid
	Row    int // 0-based row
	Column int // 0-based column
	Path   string
	Mime   string
	Size   int64
	Width  int
	Height int
}

type SplitImageGridResult struct {
	SourceWidth  int
	SourceHeight int
	Rows         int
	Columns      int
	Cells        []SplitImageCell
}

// NormalizeImageGridSplitOptions validates and normalizes grid-split options,
// returning the normalized options and the ordered, deduplicated 1-based cell list.
func NormalizeImageGridSplitOptions(opts ImageGridSplitOptions) (ImageGridSplitOptions, []int, error) {
	if opts.Rows < 1 || opts.Rows > MaxImageGridSplitAxis {
		return ImageGridSplitOptions{}, nil, fmt.Errorf("rows 必须在 1 到 %d 之间", MaxImageGridSplitAxis)
	}
	if opts.Columns < 1 || opts.Columns > MaxImageGridSplitAxis {
		return ImageGridSplitOptions{}, nil, fmt.Errorf("columns 必须在 1 到 %d 之间", MaxImageGridSplitAxis)
	}
	total := opts.Rows * opts.Columns
	if total < 2 {
		return ImageGridSplitOptions{}, nil, fmt.Errorf("rows × columns 至少为 2（不能拆成 1×1）")
	}
	if opts.TrimBorderPx < 0 || opts.TrimBorderPx > MaxImageGridTrimBorder {
		return ImageGridSplitOptions{}, nil, fmt.Errorf("trimBorderPx 必须在 0 到 %d 之间", MaxImageGridTrimBorder)
	}
	var selected []int
	if len(opts.Cells) == 0 {
		selected = make([]int, total)
		for i := 0; i < total; i++ {
			selected[i] = i + 1
		}
	} else {
		seen := make(map[int]bool, len(opts.Cells))
		selected = make([]int, 0, len(opts.Cells))
		for _, idx := range opts.Cells {
			if idx < 1 || idx > total {
				return ImageGridSplitOptions{}, nil, fmt.Errorf("cells 序号 %d 超出范围（1..%d）", idx, total)
			}
			if seen[idx] {
				continue
			}
			seen[idx] = true
			selected = append(selected, idx)
		}
	}
	normalized := ImageGridSplitOptions{
		Rows:         opts.Rows,
		Columns:      opts.Columns,
		Cells:        selected,
		TrimBorderPx: opts.TrimBorderPx,
	}
	return normalized, selected, nil
}

// SplitImageGrid decodes inputPath (PNG/JPEG/GIF/WebP) and crops requested grid cells
// into lossless PNG files under workDir. Pure Go with zero external binary dependency.
func SplitImageGrid(ctx context.Context, inputPath, workDir string, opts ImageGridSplitOptions) (*SplitImageGridResult, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	normalized, selected, err := NormalizeImageGridSplitOptions(opts)
	if err != nil {
		return nil, err
	}
	cfgFile, err := os.Open(inputPath)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidMedia, err)
	}
	cfg, _, cfgErr := image.DecodeConfig(cfgFile)
	_ = cfgFile.Close()
	if cfgErr != nil || cfg.Width <= 0 || cfg.Height <= 0 {
		return nil, fmt.Errorf("%w: 无法解析图片尺寸", ErrInvalidMedia)
	}
	if cfg.Width > maxGridSplitImageDim || cfg.Height > maxGridSplitImageDim || int64(cfg.Width)*int64(cfg.Height) > maxGridSplitImagePixels {
		return nil, fmt.Errorf("图片尺寸超出本地拆图上限（%dx%d）", cfg.Width, cfg.Height)
	}
	minCellW := cfg.Width / normalized.Columns
	minCellH := cfg.Height / normalized.Rows
	if minCellW <= normalized.TrimBorderPx*2 || minCellH <= normalized.TrimBorderPx*2 {
		return nil, fmt.Errorf("单格尺寸过小（约 %dx%d），无法按 %dx%d 拆图（trimBorderPx=%d）",
			minCellW, minCellH, normalized.Rows, normalized.Columns, normalized.TrimBorderPx)
	}

	srcFile, err := os.Open(inputPath)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidMedia, err)
	}
	defer srcFile.Close()
	srcImg, _, err := image.Decode(srcFile)
	if err != nil {
		return nil, fmt.Errorf("%w: 图片解码失败: %v", ErrInvalidMedia, err)
	}
	bounds := srcImg.Bounds()
	srcW, srcH := bounds.Dx(), bounds.Dy()
	if srcW <= 0 || srcH <= 0 {
		return nil, fmt.Errorf("%w: 图片尺寸无效", ErrInvalidMedia)
	}

	result := &SplitImageGridResult{
		SourceWidth:  srcW,
		SourceHeight: srcH,
		Rows:         normalized.Rows,
		Columns:      normalized.Columns,
		Cells:        make([]SplitImageCell, 0, len(selected)),
	}
	trim := normalized.TrimBorderPx
	for _, cellIndex := range selected {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		zero := cellIndex - 1
		row := zero / normalized.Columns
		col := zero % normalized.Columns
		x0 := bounds.Min.X + (col*srcW)/normalized.Columns + trim
		x1 := bounds.Min.X + ((col+1)*srcW)/normalized.Columns - trim
		y0 := bounds.Min.Y + (row*srcH)/normalized.Rows + trim
		y1 := bounds.Min.Y + ((row+1)*srcH)/normalized.Rows - trim
		cropW := x1 - x0
		cropH := y1 - y0
		if cropW <= 0 || cropH <= 0 {
			return nil, fmt.Errorf("第 %d 格裁切后尺寸无效（%dx%d）", cellIndex, cropW, cropH)
		}
		dst := image.NewNRGBA(image.Rect(0, 0, cropW, cropH))
		draw.Draw(dst, dst.Bounds(), srcImg, image.Pt(x0, y0), draw.Src)

		outPath := filepath.Join(workDir, fmt.Sprintf("grid-r%d-c%d-cell%d.png", row+1, col+1, cellIndex))
		outFile, err := os.Create(outPath)
		if err != nil {
			return nil, fmt.Errorf("%w: %w", ErrMediaProcessFailed, err)
		}
		encErr := png.Encode(outFile, dst)
		closeErr := outFile.Close()
		if encErr != nil {
			return nil, fmt.Errorf("%w: %w", ErrMediaProcessFailed, encErr)
		}
		if closeErr != nil {
			return nil, fmt.Errorf("%w: %w", ErrMediaProcessFailed, closeErr)
		}
		info, err := os.Stat(outPath)
		if err != nil {
			return nil, fmt.Errorf("%w: %w", ErrMediaProcessFailed, err)
		}
		result.Cells = append(result.Cells, SplitImageCell{
			Index:  cellIndex,
			Row:    row,
			Column: col,
			Path:   outPath,
			Mime:   "image/png",
			Size:   info.Size(),
			Width:  cropW,
			Height: cropH,
		})
	}
	return result, nil
}
