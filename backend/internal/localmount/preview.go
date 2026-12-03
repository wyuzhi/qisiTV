package localmount

import (
	"bytes"
	"context"
	"fmt"
	"image"
	_ "image/gif"
	"image/jpeg"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"time"

	"infinite-canvas/backend/internal/mediatools"

	"golang.org/x/image/draw"
	_ "golang.org/x/image/webp"
)

const (
	mountPreviewJPEGQuality    = 84
	maxInProcessPreviewBytes   = 32 << 20
	maxInProcessPreviewPixels  = 24_000_000
	maxSubprocessPreviewPixels = 256_000_000
	previewGenerateTimeout     = 20 * time.Second
)

type PreviewResult struct {
	Path       string
	MimeType   string
	Size       int64
	IsOriginal bool
	Immutable  bool
}

type OpenedFile struct {
	File     *os.File
	FileName string
	MimeType string
	Size     int64
}

func NormalizePreviewWidth(requested int) int {
	switch {
	case requested > 0 && requested <= 256:
		return 256
	case requested <= 512:
		return 512
	default:
		return 1024
	}
}

// OpenOriginalReadOnly opens a mounted item strictly read-only via os.OpenRoot (O_NOFOLLOW).
func (s *Service) OpenOriginalReadOnly(userID, mountID, itemID string) (*OpenedFile, error) {
	mount, item, err := s.GetItem(context.Background(), userID, mountID, itemID)
	if err != nil {
		return nil, err
	}
	file, info, _, err := s.OpenMountFileReadOnly(mount, item.RelPath)
	if err != nil {
		return nil, err
	}
	return &OpenedFile{
		File:     file,
		FileName: item.Name,
		MimeType: item.MimeType,
		Size:     info.Size(),
	}, nil
}

// OpenImagePreview returns a disk-cached downscaled preview stored under
// <dataDir>/cache/mount-previews/<mountId>/ without writing to the source mount.
func (s *Service) OpenImagePreview(ctx context.Context, userID, mountID, itemID string, requestedWidth int) (*PreviewResult, error) {
	mount, item, err := s.GetItem(ctx, userID, mountID, itemID)
	if err != nil {
		return nil, err
	}
	if item.Kind != "image" {
		return nil, errPreviewUnavailable("该文件不是图片")
	}
	resolved, err := s.ResolveMountFile(mount, item.RelPath)
	if err != nil {
		return nil, err
	}
	info, err := os.Stat(resolved)
	if err != nil || !info.Mode().IsRegular() {
		return nil, errFileNotFound()
	}
	tier := NormalizePreviewWidth(requestedWidth)
	sizeBytes := info.Size()
	mtimeNs := info.ModTime().UTC().UnixNano()

	if hit := s.lookupCachedImagePreview(mount.ID, item.ItemID, sizeBytes, mtimeNs, tier); hit != nil {
		return hit, nil
	}

	flightKey := fmt.Sprintf("img:%s:%s:%d:%d:%d", mount.ID, item.ItemID, sizeBytes, mtimeNs, tier)
	val, err, _ := s.previewFlight.Do(flightKey, func() (any, error) {
		if hit := s.lookupCachedImagePreview(mount.ID, item.ItemID, sizeBytes, mtimeNs, tier); hit != nil {
			return hit, nil
		}
		// Detach from the first caller's cancel signal so cancelling one request
		// never aborts concurrent viewers awaiting the same preview generation.
		workCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), previewGenerateTimeout)
		defer cancel()
		if err := s.previewSem.Acquire(workCtx, 1); err != nil {
			return nil, err
		}
		defer s.previewSem.Release(1)
		return s.generateImagePreview(workCtx, mount.ID, item, resolved, sizeBytes, mtimeNs, tier)
	})
	if err != nil {
		return nil, err
	}
	return val.(*PreviewResult), nil
}

// OpenVideoPoster extracts and caches a JPEG poster frame under
// <dataDir>/cache/mount-previews/<mountId>/ using mediatools.ExtractVideoPoster.
func (s *Service) OpenVideoPoster(ctx context.Context, userID, mountID, itemID string) (*PreviewResult, error) {
	mount, item, err := s.GetItem(ctx, userID, mountID, itemID)
	if err != nil {
		return nil, err
	}
	if item.Kind != "video" {
		return nil, errPreviewUnavailable("该文件不是视频")
	}
	resolved, err := s.ResolveMountFile(mount, item.RelPath)
	if err != nil {
		return nil, err
	}
	info, err := os.Stat(resolved)
	if err != nil || !info.Mode().IsRegular() {
		return nil, errFileNotFound()
	}
	sizeBytes := info.Size()
	mtimeNs := info.ModTime().UTC().UnixNano()

	posterPath := s.videoPosterCachePath(mount.ID, item.ItemID, sizeBytes, mtimeNs)
	if stat, statErr := os.Stat(posterPath); statErr == nil && stat.Mode().IsRegular() && stat.Size() > 0 {
		return &PreviewResult{Path: posterPath, MimeType: "image/jpeg", Size: stat.Size(), Immutable: true}, nil
	}

	flightKey := fmt.Sprintf("poster:%s:%s:%d:%d", mount.ID, item.ItemID, sizeBytes, mtimeNs)
	val, err, _ := s.previewFlight.Do(flightKey, func() (any, error) {
		if stat, statErr := os.Stat(posterPath); statErr == nil && stat.Mode().IsRegular() && stat.Size() > 0 {
			return &PreviewResult{Path: posterPath, MimeType: "image/jpeg", Size: stat.Size(), Immutable: true}, nil
		}
		workCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), previewGenerateTimeout)
		defer cancel()
		if err := s.previewSem.Acquire(workCtx, 1); err != nil {
			return nil, err
		}
		defer s.previewSem.Release(1)
		if err := mediatools.ExtractVideoPoster(workCtx, resolved, posterPath, 1024); err != nil {
			return nil, errPreviewUnavailable("视频封面提取失败")
		}
		stat, statErr := os.Stat(posterPath)
		if statErr != nil || stat.Size() == 0 {
			return nil, errPreviewUnavailable("视频封面提取失败")
		}
		return &PreviewResult{Path: posterPath, MimeType: "image/jpeg", Size: stat.Size(), Immutable: true}, nil
	})
	if err != nil {
		return nil, err
	}
	return val.(*PreviewResult), nil
}

func (s *Service) generateImagePreview(
	ctx context.Context,
	mountID string,
	item *IndexedItem,
	srcPath string,
	sizeBytes int64,
	mtimeNs int64,
	tier int,
) (*PreviewResult, error) {
	// Prefer ffmpeg subprocess scaling first (supports HEIC/AVIF/TIFF/huge images without heap spikes).
	outputPNG := strings.EqualFold(item.MimeType, "image/png")
	ext, outMime := "jpg", "image/jpeg"
	if outputPNG {
		ext, outMime = "png", "image/png"
	}
	dstPath := s.imagePreviewCachePath(mountID, item.ItemID, sizeBytes, mtimeNs, tier, ext)
	if err := mediatools.ScaleImagePreview(ctx, srcPath, dstPath, tier, 1, outputPNG); err == nil {
		if stat, statErr := os.Stat(dstPath); statErr == nil && stat.Size() > 0 {
			return &PreviewResult{Path: dstPath, MimeType: outMime, Size: stat.Size(), Immutable: true}, nil
		}
	} else if ctx.Err() != nil {
		return nil, ctx.Err()
	}

	// Fallback to in-process Go decoding for common browser formats when ffmpeg is unavailable.
	if sizeBytes > maxInProcessPreviewBytes {
		return nil, errPreviewUnavailable("图片预览生成失败")
	}
	file, err := os.Open(srcPath)
	if err != nil {
		return nil, errFileNotFound()
	}
	cfg, _, cfgErr := image.DecodeConfig(file)
	_ = file.Close()
	if cfgErr != nil || cfg.Width <= 0 || cfg.Height <= 0 {
		if isBrowserNativeImage(item.MimeType) {
			return &PreviewResult{Path: srcPath, MimeType: item.MimeType, Size: sizeBytes, IsOriginal: true, Immutable: false}, nil
		}
		return nil, errPreviewUnavailable("暂不支持预览此图片格式")
	}
	pixels := int64(cfg.Width) * int64(cfg.Height)
	if pixels > maxSubprocessPreviewPixels {
		return nil, errPreviewUnavailable("图片分辨率超出预览上限")
	}
	if max(cfg.Width, cfg.Height) <= tier && isBrowserNativeImage(item.MimeType) {
		return &PreviewResult{Path: srcPath, MimeType: item.MimeType, Size: sizeBytes, IsOriginal: true, Immutable: false}, nil
	}
	if pixels > maxInProcessPreviewPixels {
		return nil, errPreviewUnavailable("图片分辨率过高，需要 ffmpeg 生成预览")
	}
	decodeFile, err := os.Open(srcPath)
	if err != nil {
		return nil, errFileNotFound()
	}
	decoded, _, decErr := image.Decode(decodeFile)
	_ = decodeFile.Close()
	if decErr != nil {
		if isBrowserNativeImage(item.MimeType) {
			return &PreviewResult{Path: srcPath, MimeType: item.MimeType, Size: sizeBytes, IsOriginal: true, Immutable: false}, nil
		}
		return nil, errPreviewUnavailable("图片解码失败")
	}

	bounds := decoded.Bounds()
	srcW, srcH := bounds.Dx(), bounds.Dy()
	dstW, dstH := fitPreviewDimensions(srcW, srcH, tier)
	var target image.Image = decoded
	if dstW < srcW || dstH < srcH {
		scaled := image.NewNRGBA(image.Rect(0, 0, dstW, dstH))
		draw.BiLinear.Scale(scaled, scaled.Rect, decoded, bounds, draw.Src, nil)
		target = scaled
	}

	var buf bytes.Buffer
	if outputPNG {
		enc := png.Encoder{CompressionLevel: png.BestSpeed}
		if err := enc.Encode(&buf, target); err != nil {
			return nil, err
		}
	} else {
		if err := jpeg.Encode(&buf, target, &jpeg.Options{Quality: mountPreviewJPEGQuality}); err != nil {
			return nil, err
		}
	}
	if err := writeAtomicCacheFile(dstPath, buf.Bytes()); err != nil {
		return nil, err
	}
	return &PreviewResult{Path: dstPath, MimeType: outMime, Size: int64(buf.Len()), Immutable: true}, nil
}

func (s *Service) lookupCachedImagePreview(mountID, itemID string, sizeBytes, mtimeNs int64, tier int) *PreviewResult {
	for _, candidate := range []struct{ ext, mime string }{
		{"jpg", "image/jpeg"},
		{"png", "image/png"},
	} {
		p := s.imagePreviewCachePath(mountID, itemID, sizeBytes, mtimeNs, tier, candidate.ext)
		if stat, err := os.Stat(p); err == nil && stat.Mode().IsRegular() && stat.Size() > 0 {
			return &PreviewResult{Path: p, MimeType: candidate.mime, Size: stat.Size(), Immutable: true}
		}
	}
	return nil
}

func (s *Service) mountPreviewDir(mountID string) string {
	seg := safeCacheSegment(mountID)
	if seg == "" || strings.TrimSpace(s.dataDir) == "" {
		return ""
	}
	return filepath.Join(s.dataDir, "cache", "mount-previews", seg)
}

func (s *Service) removeMountPreviewCache(mountID string) {
	if dir := s.mountPreviewDir(mountID); dir != "" {
		_ = os.RemoveAll(dir)
	}
}

func (s *Service) imagePreviewCachePath(mountID, itemID string, sizeBytes, mtimeNs int64, tier int, ext string) string {
	return filepath.Join(s.mountPreviewDir(mountID), fmt.Sprintf("img-%s-%d-%d-%d.%s", safeCacheSegment(itemID), sizeBytes, mtimeNs, tier, ext))
}

func (s *Service) videoPosterCachePath(mountID, itemID string, sizeBytes, mtimeNs int64) string {
	return filepath.Join(s.mountPreviewDir(mountID), fmt.Sprintf("poster-%s-%d-%d.jpg", safeCacheSegment(itemID), sizeBytes, mtimeNs))
}

func safeCacheSegment(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" || raw == "." || raw == ".." {
		return ""
	}
	for _, ch := range raw {
		if (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch == '_' || ch == '-' {
			continue
		}
		return ""
	}
	return raw
}

func fitPreviewDimensions(w, h, maxSide int) (int, int) {
	if w <= 0 || h <= 0 || maxSide <= 0 {
		return max(1, w), max(1, h)
	}
	if max(w, h) <= maxSide {
		return w, h
	}
	if w >= h {
		return maxSide, max(1, (h*maxSide+w/2)/w)
	}
	return max(1, (w*maxSide+h/2)/h), maxSide
}

func isBrowserNativeImage(mimeType string) bool {
	switch strings.ToLower(strings.TrimSpace(mimeType)) {
	case "image/jpeg", "image/jpg", "image/png", "image/webp", "image/gif":
		return true
	default:
		return false
	}
}

func writeAtomicCacheFile(dstPath string, data []byte) error {
	dir := filepath.Dir(dstPath)
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".lm-preview-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Chmod(0o640); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if err := os.Rename(tmpPath, dstPath); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}
