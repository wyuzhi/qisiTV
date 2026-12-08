//go:build !darwin || !cgo

package mediatools

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
)

func applyVideoLabel(
	ctx context.Context,
	ffmpegBin string,
	srcPath string,
	workDir string,
	outPath string,
	facts MediaMetadata,
	opts VideoLabelOptions,
) error {
	if !SupportsFFmpegFilter(ffmpegBin, "subtitles") {
		return fmt.Errorf("%w：当前媒体运行时不支持视频合规标识渲染（缺少 subtitles 滤镜）", ErrMediaProcessFailed)
	}
	displayW, displayH := displayDimensions(facts)
	durationMs := facts.VideoDurationMs
	if durationMs <= 0 {
		durationMs = facts.DurationMs
	}
	assContent := buildVideoLabelASS(displayW, displayH, durationMs, opts)
	assPath := filepath.Join(workDir, "label.ass")
	if err := os.WriteFile(assPath, []byte(assContent), 0o600); err != nil {
		return fmt.Errorf("%w：写入合规标识字幕文件失败", ErrMediaProcessFailed)
	}
	prefixArgs := []string{
		"-protocol_whitelist", "file,pipe",
		"-i", srcPath,
		"-vf", "subtitles=filename=label.ass",
	}
	return runVideoLabelEncode(ctx, ffmpegBin, workDir, facts.HasAudio, prefixArgs, "0:v:0", outPath)
}
