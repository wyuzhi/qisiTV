package mediatools

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
)

const (
	DefaultVideoShotThreshold       = 0.30
	MinVideoShotThreshold           = 0.10
	MaxVideoShotThreshold           = 0.90
	DefaultVideoMinShotMs           = int64(1500)
	MinVideoMinShotMs               = int64(500)
	MaxVideoMinShotMs               = int64(10000)
	DefaultVideoMaxShots            = 12
	MinVideoMaxShots                = 2
	MaxVideoMaxShots                = 20
	MaxVideoShotBreakdownDurationMs = int64(300000)
	maxRawSceneCuts                 = 4096
)

var showInfoPTSTimePattern = regexp.MustCompile(`pts_time:([0-9]+(?:\.[0-9]+)?)`)

// VideoShotSplitOptions controls local programmatic video shot breakdown.
type VideoShotSplitOptions struct {
	CutsMs           []int64 `json:"cutsMs,omitempty"`
	SceneThreshold   float64 `json:"sceneThreshold,omitempty"`
	MinShotMs        int64   `json:"minShotMs,omitempty"`
	MaxShots         int     `json:"maxShots,omitempty"`
	CreateVideoClips bool    `json:"createVideoClips"`
	CreateKeyframes  bool    `json:"createKeyframes"`
}

// VideoShotRange describes one contiguous shot segment in source milliseconds.
type VideoShotRange struct {
	ShotNumber     int   `json:"shotNumber"`
	StartMs        int64 `json:"startMs"`
	EndMs          int64 `json:"endMs"`
	DurationMs     int64 `json:"durationMs"`
	KeyframeTimeMs int64 `json:"keyframeTimeMs"`
}

// SplitVideoShotOutput holds the locally derived video sub-clip and/or keyframe for one shot.
type SplitVideoShotOutput struct {
	VideoShotRange
	Video    *DerivedMediaFile
	Keyframe *ExtractedFrame
}

// SplitVideoShotsResult is returned by SplitVideoShots.
type SplitVideoShotsResult struct {
	DurationMs    int64
	DetectionMode string
	RawCutCount   int
	CutsMs        []int64
	Shots         []SplitVideoShotOutput
}

// NormalizeVideoShotSplitOptions validates and applies defaults for shot breakdown options.
func NormalizeVideoShotSplitOptions(opts VideoShotSplitOptions) (VideoShotSplitOptions, error) {
	out := opts
	if out.SceneThreshold == 0 {
		out.SceneThreshold = DefaultVideoShotThreshold
	}
	if math.IsNaN(out.SceneThreshold) || math.IsInf(out.SceneThreshold, 0) ||
		out.SceneThreshold < MinVideoShotThreshold || out.SceneThreshold > MaxVideoShotThreshold {
		return VideoShotSplitOptions{}, fmt.Errorf("sceneThreshold 必须在 %.1f 到 %.1f 之间", MinVideoShotThreshold, MaxVideoShotThreshold)
	}
	if out.MinShotMs == 0 {
		out.MinShotMs = DefaultVideoMinShotMs
	}
	if out.MinShotMs < MinVideoMinShotMs || out.MinShotMs > MaxVideoMinShotMs {
		return VideoShotSplitOptions{}, fmt.Errorf("minShotMs 必须在 %d 到 %d 毫秒之间", MinVideoMinShotMs, MaxVideoMinShotMs)
	}
	if out.MaxShots == 0 {
		if len(out.CutsMs) > 0 {
			out.MaxShots = MaxVideoMaxShots
		} else {
			out.MaxShots = DefaultVideoMaxShots
		}
	}
	if out.MaxShots < MinVideoMaxShots || out.MaxShots > MaxVideoMaxShots {
		return VideoShotSplitOptions{}, fmt.Errorf("maxShots 必须在 %d 到 %d 之间", MinVideoMaxShots, MaxVideoMaxShots)
	}
	if len(out.CutsMs) > 0 {
		cleaned := make([]int64, 0, len(out.CutsMs))
		for _, cut := range out.CutsMs {
			if cut <= 0 {
				return VideoShotSplitOptions{}, fmt.Errorf("cutsMs 中的每个切点必须大于 0 毫秒")
			}
			cleaned = append(cleaned, cut)
		}
		slices.Sort(cleaned)
		cleaned = slices.Compact(cleaned)
		if len(cleaned)+1 > MaxVideoMaxShots {
			return VideoShotSplitOptions{}, fmt.Errorf("显式切点最多拆分 %d 个镜头（最多 %d 个切点）", MaxVideoMaxShots, MaxVideoMaxShots-1)
		}
		if len(cleaned)+1 > out.MaxShots {
			return VideoShotSplitOptions{}, fmt.Errorf("显式切点数量（%d 个，拆分为 %d 镜）超出 maxShots=%d", len(cleaned), len(cleaned)+1, out.MaxShots)
		}
		out.CutsMs = cleaned
	}
	return out, nil
}

// MergeSceneCutsToShots turns raw scene-change timestamps into debounced, playable
// shot ranges by suppressing rapid flash clusters (< minShotMs), avoiding tiny
// trailing slivers, and compacting shortest adjacent shots when exceeding maxShots.
func MergeSceneCutsToShots(rawCutsMs []int64, durationMs int64, minShotMs int64, maxShots int) ([]VideoShotRange, []int64) {
	if durationMs <= 0 {
		return nil, nil
	}
	if minShotMs <= 0 {
		minShotMs = DefaultVideoMinShotMs
	}
	if maxShots < 1 {
		maxShots = DefaultVideoMaxShots
	}
	sorted := make([]int64, 0, len(rawCutsMs))
	for _, cut := range rawCutsMs {
		if cut > 0 && cut < durationMs {
			sorted = append(sorted, cut)
		}
	}
	slices.Sort(sorted)
	sorted = slices.Compact(sorted)

	debounced := make([]int64, 0, len(sorted))
	lastBoundary := int64(0)
	for _, cut := range sorted {
		if cut-lastBoundary < minShotMs {
			continue
		}
		if durationMs-cut < minShotMs {
			continue
		}
		debounced = append(debounced, cut)
		lastBoundary = cut
	}
	return buildShotsFromBoundaries(debounced, durationMs, maxShots)
}

func buildExplicitShots(cutsMs []int64, durationMs int64, maxShots int) ([]VideoShotRange, []int64, error) {
	valid := make([]int64, 0, len(cutsMs))
	for _, cut := range cutsMs {
		if cut > 0 && cut < durationMs {
			valid = append(valid, cut)
		}
	}
	slices.Sort(valid)
	valid = slices.Compact(valid)
	if len(valid) == 0 {
		return nil, nil, fmt.Errorf("cutsMs 中没有落在视频时长（0–%d 毫秒）内的有效切点", durationMs)
	}
	shots, finalCuts := buildShotsFromBoundaries(valid, durationMs, maxShots)
	return shots, finalCuts, nil
}

func buildShotsFromBoundaries(cutsMs []int64, durationMs int64, maxShots int) ([]VideoShotRange, []int64) {
	boundaries := make([]int64, 0, len(cutsMs)+2)
	boundaries = append(boundaries, 0)
	boundaries = append(boundaries, cutsMs...)
	boundaries = append(boundaries, durationMs)

	shots := make([]VideoShotRange, 0, len(boundaries)-1)
	for i := 0; i < len(boundaries)-1; i++ {
		start, end := boundaries[i], boundaries[i+1]
		if end <= start {
			continue
		}
		shots = append(shots, VideoShotRange{
			StartMs:    start,
			EndMs:      end,
			DurationMs: end - start,
		})
	}
	if len(shots) == 0 {
		shots = []VideoShotRange{{StartMs: 0, EndMs: durationMs, DurationMs: durationMs}}
	}

	// Compact shortest shots with their shorter neighbor when exceeding maxShots.
	for len(shots) > maxShots && len(shots) > 1 {
		shortIdx := 0
		for i := 1; i < len(shots); i++ {
			if shots[i].DurationMs < shots[shortIdx].DurationMs {
				shortIdx = i
			}
		}
		mergeLeft := false
		switch {
		case shortIdx == 0:
			mergeLeft = false
		case shortIdx == len(shots)-1:
			mergeLeft = true
		default:
			mergeLeft = shots[shortIdx-1].DurationMs <= shots[shortIdx+1].DurationMs
		}
		if mergeLeft {
			shots[shortIdx-1].EndMs = shots[shortIdx].EndMs
			shots[shortIdx-1].DurationMs = shots[shortIdx-1].EndMs - shots[shortIdx-1].StartMs
			shots = append(shots[:shortIdx], shots[shortIdx+1:]...)
		} else {
			shots[shortIdx].EndMs = shots[shortIdx+1].EndMs
			shots[shortIdx].DurationMs = shots[shortIdx].EndMs - shots[shortIdx].StartMs
			shots = append(shots[:shortIdx+1], shots[shortIdx+2:]...)
		}
	}

	finalCuts := make([]int64, 0, max(0, len(shots)-1))
	for i := range shots {
		shots[i].ShotNumber = i + 1
		shots[i].DurationMs = shots[i].EndMs - shots[i].StartMs
		offset := min(int64(300), shots[i].DurationMs/3)
		kf := shots[i].StartMs + offset
		if kf >= durationMs {
			kf = max(int64(0), durationMs-1)
		}
		shots[i].KeyframeTimeMs = kf
		if i > 0 {
			finalCuts = append(finalCuts, shots[i].StartMs)
		}
	}
	return shots, finalCuts
}

// DetectVideoSceneCuts runs local FFmpeg scene-change detection and returns raw cut timestamps in ms.
func DetectVideoSceneCuts(ctx context.Context, ffmpegBin, srcPath string, durationMs int64, threshold float64) ([]int64, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	vf := fmt.Sprintf("setpts=PTS-STARTPTS,select='gt(scene,%s)*lt(selected_n,%d)',showinfo",
		strconv.FormatFloat(threshold, 'f', -1, 64),
		maxRawSceneCuts,
	)
	args := []string{
		"-nostdin", "-hide_banner",
		"-protocol_whitelist", "file,pipe",
		"-i", srcPath,
		"-vf", vf,
		"-an", "-f", "null", "-",
	}
	cmd := exec.CommandContext(ctx, ffmpegBin, args...)
	HideConsole(cmd)
	var stderr bytes.Buffer
	cmd.Stderr = &limitedBuffer{buf: &stderr, limit: 2 << 20}
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if errors.Is(err, os.ErrNotExist) || errors.Is(err, exec.ErrNotFound) {
			return nil, fmt.Errorf("%w：视频处理工具不可用，请重新安装应用", ErrToolUnavailable)
		}
		return nil, classifyFFmpegFailure(stderr.String(), ffmpegBin, srcPath)
	}
	return parseShowInfoCutsMs(stderr.String(), durationMs), nil
}

func parseShowInfoCutsMs(logText string, durationMs int64) []int64 {
	matches := showInfoPTSTimePattern.FindAllStringSubmatch(logText, -1)
	if len(matches) == 0 {
		return nil
	}
	cuts := make([]int64, 0, len(matches))
	for _, match := range matches {
		secs, err := strconv.ParseFloat(match[1], 64)
		if err != nil || math.IsNaN(secs) || math.IsInf(secs, 0) {
			continue
		}
		ms := int64(math.Round(secs * 1000))
		if ms <= 0 || (durationMs > 0 && ms >= durationMs) {
			continue
		}
		cuts = append(cuts, ms)
	}
	slices.Sort(cuts)
	return slices.Compact(cuts)
}

type limitedBuffer struct {
	buf   *bytes.Buffer
	limit int
}

func (l *limitedBuffer) Write(p []byte) (int, error) {
	remain := l.limit - l.buf.Len()
	if remain > 0 {
		chunk := p
		if len(chunk) > remain {
			chunk = chunk[:remain]
		}
		_, _ = l.buf.Write(chunk)
	}
	return len(p), nil
}

// SplitVideoShots detects (or applies explicit) shot boundaries and optionally cuts
// frame-accurate MP4 sub-clips and/or representative PNG keyframes locally via FFmpeg.
func SplitVideoShots(ctx context.Context, srcPath string, outDir string, opts VideoShotSplitOptions) (*SplitVideoShotsResult, error) {
	if err := ensureRegularFile(srcPath); err != nil {
		return nil, err
	}
	normalized, err := NormalizeVideoShotSplitOptions(opts)
	if err != nil {
		return nil, err
	}
	facts, err := ProbeLocal(ctx, srcPath)
	if err != nil {
		return nil, err
	}
	if !facts.HasVideo || facts.Width <= 0 || facts.Height <= 0 {
		return nil, ErrNoVideoTrack
	}
	durationMs := facts.VideoDurationMs
	if durationMs <= 0 {
		durationMs = facts.DurationMs
	}
	if durationMs <= 0 {
		return nil, fmt.Errorf("%w：无法读取视频时长", ErrInvalidMedia)
	}
	if durationMs > MaxVideoShotBreakdownDurationMs {
		return nil, fmt.Errorf("自动拆镜单次仅支持不超过 5 分钟的视频")
	}
	needsFFmpeg := len(normalized.CutsMs) == 0 || normalized.CreateVideoClips || normalized.CreateKeyframes
	var ffmpegBin string
	if needsFFmpeg {
		ffmpegBin, err = ResolveFFmpeg()
		if err != nil {
			return nil, err
		}
		if normalized.CreateVideoClips && !SupportsH264Encode(ffmpegBin) {
			return nil, fmt.Errorf("%w：本机媒体编码器缺少 H.264 视频编码支持", ErrToolUnavailable)
		}
	}

	detectionMode := "auto_scene"
	var rawCuts []int64
	var shots []VideoShotRange
	var finalCuts []int64
	if len(normalized.CutsMs) > 0 {
		detectionMode = "explicit_cuts"
		rawCuts = normalized.CutsMs
		shots, finalCuts, err = buildExplicitShots(normalized.CutsMs, durationMs, normalized.MaxShots)
		if err != nil {
			return nil, err
		}
	} else {
		rawCuts, err = DetectVideoSceneCuts(ctx, ffmpegBin, srcPath, durationMs, normalized.SceneThreshold)
		if err != nil {
			return nil, err
		}
		shots, finalCuts = MergeSceneCutsToShots(rawCuts, durationMs, normalized.MinShotMs, normalized.MaxShots)
	}
	if len(shots) == 0 {
		return nil, fmt.Errorf("%w：未能生成有效分镜区间", ErrInvalidMedia)
	}
	if normalized.CreateVideoClips || normalized.CreateKeyframes {
		if err := os.MkdirAll(outDir, 0o750); err != nil {
			return nil, fmt.Errorf("%w：创建临时目录失败", ErrMediaProcessFailed)
		}
	}

	frameIntervalMs := estimateFrameIntervalMs(facts.FPS)
	tailWindowMs := max(int64(150), frameIntervalMs+20)
	outputs := make([]SplitVideoShotOutput, 0, len(shots))
	for _, shot := range shots {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		item := SplitVideoShotOutput{VideoShotRange: shot}
		if normalized.CreateVideoClips {
			clipPath := filepath.Join(outDir, fmt.Sprintf("shot-%02d.mp4", shot.ShotNumber))
			clipFile, clipErr := cutSingleVideoShot(ctx, ffmpegBin, srcPath, clipPath, shot, facts)
			if clipErr != nil {
				return nil, clipErr
			}
			item.Video = clipFile
		}
		if normalized.CreateKeyframes {
			framePath := filepath.Join(outDir, fmt.Sprintf("shot-%02d-keyframe.png", shot.ShotNumber))
			seekMs := shot.KeyframeTimeMs
			allowTailRescue := shot.ShotNumber == len(shots)
			if durationMs > 0 && seekMs >= max(int64(1), durationMs-tailWindowMs) {
				allowTailRescue = true
				maxSafeSeek := max(int64(0), durationMs-frameIntervalMs-5)
				if seekMs > maxSafeSeek {
					seekMs = maxSafeSeek
				}
			}
			target := frameTarget{
				timeMs:          shot.KeyframeTimeMs,
				seekMs:          seekMs,
				allowTailRescue: allowTailRescue,
			}
			if frameErr := extractSingleFrame(ctx, ffmpegBin, srcPath, framePath, target, facts); frameErr != nil {
				return nil, frameErr
			}
			w, h, size, inspectErr := inspectPNGFile(framePath)
			if inspectErr != nil {
				return nil, fmt.Errorf("%w：提取的分镜关键帧无效", ErrInvalidMedia)
			}
			item.Keyframe = &ExtractedFrame{
				TimeMs: shot.KeyframeTimeMs,
				Path:   framePath,
				Mime:   "image/png",
				Size:   size,
				Width:  w,
				Height: h,
			}
		}
		outputs = append(outputs, item)
	}

	return &SplitVideoShotsResult{
		DurationMs:    durationMs,
		DetectionMode: detectionMode,
		RawCutCount:   len(rawCuts),
		CutsMs:        finalCuts,
		Shots:         outputs,
	}, nil
}

func cutSingleVideoShot(ctx context.Context, ffmpegBin, srcPath, outPath string, shot VideoShotRange, srcFacts MediaMetadata) (*DerivedMediaFile, error) {
	_ = os.Remove(outPath)
	startSec := formatSeconds(float64(shot.StartMs) / 1000.0)
	durSec := formatSeconds(float64(shot.DurationMs) / 1000.0)

	args := []string{
		"-protocol_whitelist", "file,pipe",
		"-ss", startSec,
		"-i", srcPath,
		"-t", durSec,
		"-map", "0:V:0",
	}
	if srcFacts.HasAudio {
		args = append(args, "-map", "0:a:0?")
	}
	args = append(args, PreferredH264VideoArgs(ffmpegBin, "fast", "22", "4500k", "6500k")...)
	if srcFacts.HasAudio {
		args = append(args, "-c:a", "aac", "-b:a", "128k")
	} else {
		args = append(args, "-an")
	}
	args = append(args, "-movflags", "+faststart", outPath)

	if err := runFFmpeg(ctx, ffmpegBin, args...); err != nil {
		return nil, err
	}
	info, err := os.Stat(outPath)
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 {
		return nil, fmt.Errorf("%w：生成的分镜视频片段为空", ErrMediaProcessFailed)
	}
	probed, probeErr := ProbeLocal(ctx, outPath)
	if probeErr != nil || !probed.HasVideo {
		return nil, fmt.Errorf("%w：生成的分镜视频片段缺少有效视频轨", ErrInvalidMedia)
	}
	w, h := displayDimensions(probed)
	if w <= 0 || h <= 0 {
		w, h = displayDimensions(srcFacts)
	}
	durMs := probed.DurationMs
	if durMs <= 0 {
		durMs = shot.DurationMs
	}
	return &DerivedMediaFile{
		Path:       outPath,
		FileName:   fmt.Sprintf("shot-%02d-%d-%dms.mp4", shot.ShotNumber, shot.StartMs, shot.EndMs),
		Mime:       "video/mp4",
		Size:       info.Size(),
		Width:      w,
		Height:     h,
		DurationMs: durMs,
	}, nil
}
