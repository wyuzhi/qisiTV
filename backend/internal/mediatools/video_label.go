package mediatools

import (
	"context"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"
)

const (
	DefaultVideoLabelText     = "AI生成"
	DefaultVideoLabelPosition = "top-right"
	DefaultVideoLabelStyle    = "pill"
	DefaultVideoLabelOpacity  = 0.78
	DefaultVideoLabelScale    = "sm"
	MaxVideoLabelRunes        = 40
	minVideoLabelASSDurMs     = int64(35999000) // 9:59:59.00
)

// VideoLabelOptions configures a local free compliance badge overlay burned into a video corner.
type VideoLabelOptions struct {
	Text     string  `json:"text,omitempty"`
	Position string  `json:"position,omitempty"`
	Style    string  `json:"style,omitempty"`
	Opacity  float64 `json:"opacity,omitempty"`
	Scale    string  `json:"scale,omitempty"`
}

// NormalizeVideoLabelOptions validates and fills defaults for VideoLabelOptions.
func NormalizeVideoLabelOptions(opts VideoLabelOptions) (VideoLabelOptions, error) {
	for _, r := range opts.Text {
		if r < 0x20 || r == 0x7f {
			return VideoLabelOptions{}, fmt.Errorf("标识文案不能包含换行或控制字符")
		}
	}
	text := strings.TrimSpace(opts.Text)
	if opts.Text == "" {
		text = DefaultVideoLabelText
	}
	if text == "" {
		return VideoLabelOptions{}, fmt.Errorf("标识文案不能为空")
	}
	if utf8.RuneCountInString(text) > MaxVideoLabelRunes {
		return VideoLabelOptions{}, fmt.Errorf("标识文案不能超过 %d 个字符", MaxVideoLabelRunes)
	}

	position := strings.ToLower(strings.TrimSpace(opts.Position))
	if position == "" {
		position = DefaultVideoLabelPosition
	}
	switch position {
	case "top-left", "top-right", "bottom-left", "bottom-right":
	default:
		return VideoLabelOptions{}, fmt.Errorf("position 仅支持 top-left、top-right、bottom-left 或 bottom-right")
	}

	style := strings.ToLower(strings.TrimSpace(opts.Style))
	if style == "" {
		style = DefaultVideoLabelStyle
	}
	switch style {
	case "pill", "minimal":
	default:
		return VideoLabelOptions{}, fmt.Errorf("style 仅支持 pill 或 minimal")
	}

	opacity := opts.Opacity
	if math.IsNaN(opacity) || math.IsInf(opacity, 0) {
		return VideoLabelOptions{}, fmt.Errorf("opacity 必须是有效数字")
	}
	if opacity == 0 {
		opacity = DefaultVideoLabelOpacity
	}
	if opacity < 0.2 || opacity > 1.0 {
		return VideoLabelOptions{}, fmt.Errorf("opacity 必须在 0.2 到 1.0 之间")
	}

	scale := strings.ToLower(strings.TrimSpace(opts.Scale))
	if scale == "" {
		scale = DefaultVideoLabelScale
	}
	switch scale {
	case "sm", "md", "lg":
	default:
		return VideoLabelOptions{}, fmt.Errorf("scale 仅支持 sm、md 或 lg")
	}

	return VideoLabelOptions{
		Text:     text,
		Position: position,
		Style:    style,
		Opacity:  opacity,
		Scale:    scale,
	}, nil
}

// AddVideoLabel burns a local compliance corner badge (e.g. "AI生成") onto a video without
// modifying the source file, using CoreGraphics/CoreText + overlay on macOS and libass
// subtitles filter on Windows/Linux.
func AddVideoLabel(ctx context.Context, srcPath string, outDir string, opts VideoLabelOptions) (*DerivedMediaFile, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	normalized, err := NormalizeVideoLabelOptions(opts)
	if err != nil {
		return nil, err
	}
	if err := ensureRegularFile(srcPath); err != nil {
		return nil, err
	}
	facts, err := ProbeLocal(ctx, srcPath)
	if err != nil {
		return nil, err
	}
	if !facts.HasVideo || facts.Width <= 0 || facts.Height <= 0 {
		return nil, ErrNoVideoTrack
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

	absSrc, err := filepath.Abs(srcPath)
	if err != nil {
		return nil, fmt.Errorf("%w：无法解析源视频路径", ErrInvalidMedia)
	}
	absWorkDir, err := filepath.Abs(outDir)
	if err != nil {
		return nil, fmt.Errorf("%w：无法解析临时目录路径", ErrMediaProcessFailed)
	}
	outPath := filepath.Join(outDir, "labeled-video.mp4")
	absOut := filepath.Join(absWorkDir, "labeled-video.mp4")
	if err := applyVideoLabel(ctx, ffmpegBin, absSrc, absWorkDir, absOut, facts, normalized); err != nil {
		return nil, err
	}

	outFacts, err := ProbeLocal(ctx, outPath)
	if err != nil {
		return nil, fmt.Errorf("%w：合规标识输出视频无法读取", ErrInvalidMedia)
	}
	if !outFacts.HasVideo {
		return nil, fmt.Errorf("%w：合规标识输出缺少有效视频轨", ErrInvalidMedia)
	}
	info, err := os.Stat(outPath)
	if err != nil || info.Size() <= 0 {
		return nil, fmt.Errorf("%w：合规标识输出文件为空", ErrMediaProcessFailed)
	}
	width, height := displayDimensions(outFacts)
	if width <= 0 || height <= 0 {
		width, height = displayDimensions(facts)
	}
	durationMs := outFacts.DurationMs
	if durationMs <= 0 {
		durationMs = facts.VideoDurationMs
	}
	if durationMs <= 0 {
		durationMs = facts.DurationMs
	}
	return &DerivedMediaFile{
		Path:       outPath,
		FileName:   "labeled-video.mp4",
		Mime:       "video/mp4",
		Size:       info.Size(),
		Width:      width,
		Height:     height,
		DurationMs: durationMs,
	}, nil
}

func displayDimensions(facts MediaMetadata) (int, int) {
	w, h := facts.DisplayDimensions()
	if w <= 0 || h <= 0 {
		return facts.Width, facts.Height
	}
	return w, h
}

func labelLayoutMetrics(width, height int, scale string) (fontSize float64, marginX, marginY int) {
	minDim := float64(min(width, height))
	scaleMult := 1.0
	switch scale {
	case "md":
		scaleMult = 1.28
	case "lg":
		scaleMult = 1.60
	}
	fontSize = math.Max(10.0, math.Round(minDim*0.026*scaleMult))
	marginX = int(math.Round(float64(width) * 0.035))
	marginY = int(math.Round(float64(height) * 0.035))
	maxMarginX := max(2, width/6)
	maxMarginY := max(2, height/6)
	marginX = min(max(4, marginX), maxMarginX)
	marginY = min(max(4, marginY), maxMarginY)
	return fontSize, marginX, marginY
}

func runVideoLabelEncode(ctx context.Context, ffmpegBin string, workDir string, hasAudio bool, prefixArgs []string, videoMap string, outPath string) error {
	videoArgs := PreferredH264VideoArgs(ffmpegBin, "veryfast", "20", "6M", "10M")
	audioPlans := [][]string{{"-c:a", "copy"}}
	if hasAudio {
		audioPlans = append(audioPlans, []string{"-c:a", "aac", "-b:a", "128k"})
	}
	var lastErr error
	for _, audioArgs := range audioPlans {
		if err := ctx.Err(); err != nil {
			return err
		}
		_ = os.Remove(outPath)
		args := make([]string, 0, len(prefixArgs)+len(videoArgs)+len(audioArgs)+8)
		args = append(args, prefixArgs...)
		if videoMap != "" {
			args = append(args, "-map", videoMap)
		}
		args = append(args, "-map", "0:a?")
		args = append(args, videoArgs...)
		args = append(args, audioArgs...)
		args = append(args, "-movflags", "+faststart", outPath)
		err := runFFmpegInDir(ctx, workDir, ffmpegBin, args...)
		if err == nil {
			return nil
		}
		if ctx.Err() != nil || errors.Is(err, ErrToolUnavailable) {
			return err
		}
		lastErr = err
	}
	return lastErr
}

func buildVideoLabelASS(width, height int, durationMs int64, opts VideoLabelOptions) string {
	fontSize, marginX, marginY := labelLayoutMetrics(width, height, opts.Scale)
	// ASS PlayRes font size renders slightly smaller visually than CoreText point size.
	assFontSize := max(10, int(math.Round(fontSize*1.25)))
	alignment := 9
	switch opts.Position {
	case "top-left":
		alignment = 7
	case "top-right":
		alignment = 9
	case "bottom-left":
		alignment = 1
	case "bottom-right":
		alignment = 3
	}

	primaryColor := fmt.Sprintf("&H%02XFFFFFF", assAlpha(opts.Opacity))
	outlineColor := fmt.Sprintf("&H%02X18120F", assAlpha(0.62*opts.Opacity))
	backColor := outlineColor
	borderStyle := 3
	outline := math.Max(4.0, fontSize*0.30)
	shadow := 0.0
	if opts.Style == "minimal" {
		borderStyle = 1
		outlineColor = fmt.Sprintf("&H%02X000000", assAlpha(0.75*opts.Opacity))
		backColor = fmt.Sprintf("&H%02X000000", assAlpha(0.55*opts.Opacity))
		outline = math.Max(1.5, fontSize*0.08)
		shadow = math.Max(1.0, fontSize*0.06)
	}

	endMs := max(durationMs+5000, minVideoLabelASSDurMs)
	escapedText := escapeASSText(opts.Text)
	return fmt.Sprintf(
		"[Script Info]\n"+
			"ScriptType: v4.00+\n"+
			"PlayResX: %d\n"+
			"PlayResY: %d\n"+
			"WrapStyle: 2\n"+
			"ScaledBorderAndShadow: yes\n\n"+
			"[V4+ Styles]\n"+
			"Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n"+
			"Style: Label,Sans,%d,%s,&H000000FF,%s,%s,0,0,0,0,100,100,0,0,%d,%.2f,%.2f,%d,%d,%d,%d,1\n\n"+
			"[Events]\n"+
			"Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n"+
			"Dialogue: 0,0:00:00.00,%s,Label,,0,0,0,,%s\n",
		width, height,
		assFontSize, primaryColor, outlineColor, backColor,
		borderStyle, outline, shadow, alignment, marginX, marginX, marginY,
		formatASSTimestamp(endMs), escapedText,
	)
}

func assAlpha(opacity float64) int {
	clamped := math.Max(0.0, math.Min(1.0, opacity))
	return int(math.Round((1.0 - clamped) * 255.0))
}

func formatASSTimestamp(ms int64) string {
	if ms < 0 {
		ms = 0
	}
	hours := ms / 3600000
	minutes := (ms % 3600000) / 60000
	seconds := (ms % 60000) / 1000
	centis := (ms % 1000) / 10
	return fmt.Sprintf("%d:%02d:%02d.%02d", hours, minutes, seconds, centis)
}

func escapeASSText(text string) string {
	replacer := strings.NewReplacer(
		`\`, "\\\u200b",
		`{`, "｛",
		`}`, "｝",
	)
	return replacer.Replace(text)
}
