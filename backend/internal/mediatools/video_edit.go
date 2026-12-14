package mediatools

import (
	"context"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strings"
)

const (
	MaxTrimSegments = 30
	MaxMergeVideos  = 50
)

type VideoCropRect struct {
	X      int `json:"x"`
	Y      int `json:"y"`
	Width  int `json:"width"`
	Height int `json:"height"`
}

type VideoTrimRange struct {
	StartMs int64 `json:"startMs"`
	EndMs   int64 `json:"endMs"`
}

// CropVideo spatially crops a local video file using native ffmpeg and outputs a browser-playable H.264 MP4.
func CropVideo(ctx context.Context, srcPath string, outDir string, crop VideoCropRect) (*DerivedMediaFile, error) {
	if err := ensureRegularFile(srcPath); err != nil {
		return nil, err
	}
	facts, err := ProbeLocal(ctx, srcPath)
	if err != nil {
		return nil, err
	}
	dispW, dispH := displayDimensions(facts)
	if !facts.HasVideo || dispW <= 0 || dispH <= 0 {
		return nil, ErrNoVideoTrack
	}
	norm, err := normalizeVideoCropRect(crop, dispW, dispH)
	if err != nil {
		return nil, err
	}
	ffmpegBin, err := ResolveFFmpeg()
	if err != nil {
		return nil, err
	}
	if !SupportsH264Encode(ffmpegBin) {
		return nil, fmt.Errorf("%w：本机媒体编码器缺少 H.264 视频编码支持", ErrMediaProcessFailed)
	}
	if err := os.MkdirAll(outDir, 0o750); err != nil {
		return nil, fmt.Errorf("%w：创建临时目录失败", ErrMediaProcessFailed)
	}

	outPath := filepath.Join(outDir, "cropped-video.mp4")
	args := []string{
		"-protocol_whitelist", "file,pipe",
		"-i", srcPath,
		"-vf", fmt.Sprintf("crop=%d:%d:%d:%d,setsar=1", norm.Width, norm.Height, norm.X, norm.Y),
		"-map", "0:V:0",
	}
	args = append(args, PreferredH264VideoArgs(ffmpegBin, "veryfast", "20", "6M", "10M")...)
	if facts.HasAudio {
		args = append(args, "-map", "0:a:0", "-c:a", "aac", "-b:a", "192k")
	} else {
		args = append(args, "-an")
	}
	args = append(args, "-movflags", "+faststart", outPath)

	if err := runFFmpeg(ctx, ffmpegBin, args...); err != nil {
		return nil, err
	}
	return inspectDerivedVideo(ctx, outPath, "cropped-video.mp4", norm.Width, norm.Height, facts.DurationMs)
}

// TrimVideoSegments trims one or more [startMs, endMs] ranges from a local video file using native ffmpeg.
func TrimVideoSegments(ctx context.Context, srcPath string, outDir string, ranges []VideoTrimRange) ([]DerivedMediaFile, int64, error) {
	if len(ranges) == 0 {
		return nil, 0, fmt.Errorf("请至少指定一个视频片段")
	}
	if len(ranges) > MaxTrimSegments {
		return nil, 0, fmt.Errorf("单次最多切分 %d 个视频片段", MaxTrimSegments)
	}
	if err := ensureRegularFile(srcPath); err != nil {
		return nil, 0, err
	}
	facts, err := ProbeLocal(ctx, srcPath)
	if err != nil {
		return nil, 0, err
	}
	dispW, dispH := displayDimensions(facts)
	if !facts.HasVideo || dispW <= 0 || dispH <= 0 {
		return nil, 0, ErrNoVideoTrack
	}
	sourceDurationMs := facts.VideoDurationMs
	if sourceDurationMs <= 0 {
		sourceDurationMs = facts.DurationMs
	}
	upperBoundDurationMs := max(sourceDurationMs, facts.DurationMs)
	normalized := make([]VideoTrimRange, 0, len(ranges))
	for _, r := range ranges {
		startMs := max(int64(0), r.StartMs)
		endMs := r.EndMs
		if endMs <= startMs {
			return nil, 0, fmt.Errorf("片段结束时间必须晚于开始时间")
		}
		if sourceDurationMs > 0 {
			if startMs >= sourceDurationMs {
				return nil, 0, fmt.Errorf("片段开始时间超过视频时长")
			}
			if endMs > upperBoundDurationMs+500 {
				return nil, 0, fmt.Errorf("片段结束时间超过视频时长")
			}
			if endMs > sourceDurationMs {
				endMs = sourceDurationMs
			}
			if endMs <= startMs {
				return nil, 0, fmt.Errorf("片段结束时间必须晚于开始时间")
			}
		}
		normalized = append(normalized, VideoTrimRange{StartMs: startMs, EndMs: endMs})
	}
	ffmpegBin, err := ResolveFFmpeg()
	if err != nil {
		return nil, 0, err
	}
	if !SupportsH264Encode(ffmpegBin) {
		return nil, 0, fmt.Errorf("%w：本机媒体编码器缺少 H.264 视频编码支持", ErrMediaProcessFailed)
	}
	if err := os.MkdirAll(outDir, 0o750); err != nil {
		return nil, 0, fmt.Errorf("%w：创建临时目录失败", ErrMediaProcessFailed)
	}

	needsEvenScale := dispW%2 != 0 || dispH%2 != 0
	fallbackW := evenDimension(dispW)
	fallbackH := evenDimension(dispH)

	results := make([]DerivedMediaFile, 0, len(normalized))
	for index, r := range normalized {
		if err := ctx.Err(); err != nil {
			return nil, 0, err
		}
		fileName := fmt.Sprintf("trimmed-segment-%02d.mp4", index+1)
		outPath := filepath.Join(outDir, fileName)
		startSec := formatSeconds(float64(r.StartMs) / 1000.0)
		durationSec := formatSeconds(float64(r.EndMs-r.StartMs) / 1000.0)

		args := []string{
			"-protocol_whitelist", "file,pipe",
			"-ss", startSec,
			"-i", srcPath,
			"-t", durationSec,
			"-map", "0:V:0",
		}
		if needsEvenScale {
			args = append(args, "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2")
		}
		args = append(args, PreferredH264VideoArgs(ffmpegBin, "veryfast", "20", "6M", "10M")...)
		if facts.HasAudio {
			args = append(args, "-map", "0:a:0", "-c:a", "aac", "-b:a", "192k")
		} else {
			args = append(args, "-an")
		}
		args = append(args, "-movflags", "+faststart", outPath)

		if err := runFFmpeg(ctx, ffmpegBin, args...); err != nil {
			return nil, 0, err
		}
		derived, err := inspectDerivedVideo(ctx, outPath, fileName, fallbackW, fallbackH, r.EndMs-r.StartMs)
		if err != nil {
			return nil, 0, err
		}
		results = append(results, *derived)
	}
	return results, sourceDurationMs, nil
}

// MergeVideos concatenates two or more local video files into a single normalized H.264 MP4.
// Always normalizes display orientation, resolution, frame rate, timestamps, and optional silent audio
// via filter_complex so heterogeneous model outputs and bundled LGPL macOS FFmpeg behave identically.
func MergeVideos(ctx context.Context, srcPaths []string, outDir string) (*DerivedMediaFile, error) {
	if len(srcPaths) < 2 {
		return nil, fmt.Errorf("至少选择 2 个视频才能合并")
	}
	if len(srcPaths) > MaxMergeVideos {
		return nil, fmt.Errorf("单次最多合并 %d 段视频", MaxMergeVideos)
	}
	allFacts := make([]MediaMetadata, len(srcPaths))
	var totalDurationMs int64
	for i, p := range srcPaths {
		if err := ensureRegularFile(p); err != nil {
			return nil, err
		}
		facts, err := ProbeLocal(ctx, p)
		if err != nil {
			return nil, err
		}
		dispW, dispH := displayDimensions(facts)
		if !facts.HasVideo || dispW <= 0 || dispH <= 0 {
			return nil, ErrNoVideoTrack
		}
		allFacts[i] = facts
		dur := facts.VideoDurationMs
		if dur <= 0 {
			dur = facts.DurationMs
		}
		totalDurationMs += dur
	}
	ffmpegBin, err := ResolveFFmpeg()
	if err != nil {
		return nil, err
	}
	if !SupportsH264Encode(ffmpegBin) {
		return nil, fmt.Errorf("%w：本机媒体编码器缺少 H.264 视频编码支持", ErrMediaProcessFailed)
	}
	if err := os.MkdirAll(outDir, 0o750); err != nil {
		return nil, fmt.Errorf("%w：创建临时目录失败", ErrMediaProcessFailed)
	}

	outPath := filepath.Join(outDir, "merged-video.mp4")
	first := allFacts[0]
	firstW, firstH := displayDimensions(first)
	targetW := evenDimension(firstW)
	targetH := evenDimension(firstH)
	targetFPS := normalizeMergeFPS(first.FPS)
	anyAudio := false
	for _, f := range allFacts {
		if f.HasAudio {
			anyAudio = true
			break
		}
	}

	// Pass -protocol_whitelist before every -i because it is a per-input option in FFmpeg.
	args := make([]string, 0, len(srcPaths)*4+20)
	for _, p := range srcPaths {
		args = append(args, "-protocol_whitelist", "file,pipe", "-i", p)
	}

	var filterParts []string
	var concatInputs strings.Builder
	for i, f := range allFacts {
		filterParts = append(filterParts, fmt.Sprintf(
			"[%d:V:0]setpts=PTS-STARTPTS,fps=%d,scale=%d:%d:force_original_aspect_ratio=decrease,pad=%d:%d:(ow-iw)/2:(oh-ih)/2:black,setsar=1,format=yuv420p[v%d]",
			i, targetFPS, targetW, targetH, targetW, targetH, i,
		))
		if anyAudio {
			if f.HasAudio {
				filterParts = append(filterParts, fmt.Sprintf(
					"[%d:a:0]aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo,asetpts=PTS-STARTPTS[a%d]",
					i, i,
				))
			} else {
				durMs := f.VideoDurationMs
				if durMs <= 0 {
					durMs = f.DurationMs
				}
				if durMs <= 0 {
					durMs = 100
				}
				filterParts = append(filterParts, fmt.Sprintf(
					"anullsrc=r=44100:cl=stereo:d=%s[a%d]",
					formatSeconds(float64(durMs)/1000.0), i,
				))
			}
			fmt.Fprintf(&concatInputs, "[v%d][a%d]", i, i)
		} else {
			fmt.Fprintf(&concatInputs, "[v%d]", i)
		}
	}
	if anyAudio {
		filterParts = append(filterParts, fmt.Sprintf("%sconcat=n=%d:v=1:a=1[vout][aout]", concatInputs.String(), len(srcPaths)))
	} else {
		filterParts = append(filterParts, fmt.Sprintf("%sconcat=n=%d:v=1:a=0[vout]", concatInputs.String(), len(srcPaths)))
	}

	// FFmpeg can propagate the first input display matrix through concat
	// even though autorotation already oriented the encoded pixels.
	videoMap := "[vout]"
	if first.Rotation != 0 && SupportsFFmpegFilter(ffmpegBin, "sidedata") {
		filterParts = append(filterParts, "[vout]sidedata=mode=delete:type=DISPLAYMATRIX[display]")
		videoMap = "[display]"
	}
	args = append(args,
		"-filter_complex", strings.Join(filterParts, ";"),
		"-map", videoMap,
	)
	args = append(args, PreferredH264VideoArgs(ffmpegBin, "veryfast", "20", "6M", "10M")...)
	if anyAudio {
		args = append(args, "-map", "[aout]", "-c:a", "aac", "-b:a", "192k")
	} else {
		args = append(args, "-an")
	}
	args = append(args, "-movflags", "+faststart", outPath)

	if err := runFFmpeg(ctx, ffmpegBin, args...); err != nil {
		return nil, err
	}
	return inspectDerivedVideo(ctx, outPath, "merged-video.mp4", targetW, targetH, totalDurationMs)
}

func normalizeMergeFPS(fps float64) int {
	if math.IsNaN(fps) || math.IsInf(fps, 0) || fps < 1 || fps > 120 {
		return 30
	}
	return max(1, min(120, int(math.Round(fps))))
}

func normalizeVideoCropRect(crop VideoCropRect, srcWidth, srcHeight int) (VideoCropRect, error) {
	if crop.X < 0 || crop.Y < 0 || crop.Width < 2 || crop.Height < 2 {
		return VideoCropRect{}, fmt.Errorf("裁切区域参数无效")
	}
	if crop.X >= srcWidth || crop.Y >= srcHeight {
		return VideoCropRect{}, fmt.Errorf("裁切起点超出视频画面范围")
	}
	maxW := srcWidth - crop.X
	maxH := srcHeight - crop.Y
	w := min(crop.Width, maxW)
	h := min(crop.Height, maxH)
	w -= w % 2
	h -= h % 2
	if w < 2 || h < 2 {
		return VideoCropRect{}, fmt.Errorf("裁切后的画面尺寸过小")
	}
	return VideoCropRect{X: crop.X, Y: crop.Y, Width: w, Height: h}, nil
}

func evenDimension(v int) int {
	if v <= 2 {
		return 2
	}
	if v%2 == 1 {
		return v - 1
	}
	return v
}

func inspectDerivedVideo(ctx context.Context, path, fileName string, fallbackW, fallbackH int, fallbackDurationMs int64) (*DerivedMediaFile, error) {
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 {
		return nil, fmt.Errorf("%w：视频处理失败，输出文件为空", ErrMediaProcessFailed)
	}
	facts, err := ProbeLocal(ctx, path)
	if err != nil || !facts.HasVideo {
		return nil, fmt.Errorf("%w：视频处理失败，输出没有可用的视频轨道", ErrInvalidMedia)
	}
	width, height := displayDimensions(facts)
	if width <= 0 || height <= 0 {
		width, height = fallbackW, fallbackH
	}
	durationMs := facts.VideoDurationMs
	if durationMs <= 0 {
		durationMs = facts.DurationMs
	}
	if durationMs <= 0 {
		durationMs = fallbackDurationMs
	}
	return &DerivedMediaFile{
		Path:       path,
		FileName:   fileName,
		Mime:       "video/mp4",
		Size:       info.Size(),
		Width:      width,
		Height:     height,
		DurationMs: durationMs,
	}, nil
}
