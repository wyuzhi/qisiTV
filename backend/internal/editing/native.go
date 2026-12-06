package editing

import (
	"fmt"
	"infinite-canvas/backend/internal/mediatools"
	"strings"
)

const (
	FFmpegPathEnv    = mediatools.FFmpegPathEnv
	SubtitleFileName = "render-subtitles.srt"
)

// ResolveFFmpegBinary returns the native ffmpeg executable.
// A configured CANVAS_FFMPEG_PATH is used as-is so tests can inject a missing binary
// without LookPath succeeding on a different ffmpeg.
func ResolveFFmpegBinary() (string, error) {
	return mediatools.ResolveFFmpeg()
}

// BuildFFmpegArgs lowers a compiled plan into one native ffmpeg filter_complex graph.
// files maps opaque source ids to paths relative to the command working directory
// (or absolute paths). Missing source files return nil so execution cannot succeed
// after dropping content. This function does not re-select or reorder plan clips.
func BuildFFmpegArgs(plan Plan, files map[string]string, target string, options ...EncodeOptions) []string {
	var opts EncodeOptions
	if len(options) > 0 {
		opts = options[0]
	}
	if len(plan.Segments) == 0 {
		return nil
	}
	width, height, fps, rate := plan.Output.Width, plan.Output.Height, plan.Output.FPS, plan.Output.SampleRate
	if width <= 0 {
		width = DefaultWidth
	}
	if height <= 0 {
		height = DefaultHeight
	}
	if fps <= 0 {
		fps = DefaultFPS
	}
	if rate <= 0 {
		rate = DefaultSampleRate
	}
	appendFileInput := func(dst []string, prefix []string, path string) []string {
		if opts.ProtocolWhitelist != "" {
			dst = append(dst, "-protocol_whitelist", opts.ProtocolWhitelist)
		}
		dst = append(dst, prefix...)
		return append(dst, "-i", path)
	}
	args := []string{"-nostdin", "-y"}
	if pipe := strings.TrimSpace(opts.ProgressPipe); pipe != "" {
		args = append(args, "-progress", pipe)
	}
	filters := []string{}
	labels := ""
	for i, seg := range plan.Segments {
		duration := float64(seg.DurationMs) / 1000
		seconds := fmt.Sprintf("%.3f", duration)
		path := files[seg.SourceID]
		if seg.Kind != KindGap && path == "" {
			return nil
		}
		switch seg.Kind {
		case KindGap:
			args = append(args, "-f", "lavfi", "-i", fmt.Sprintf("color=c=black:s=%dx%d:r=%d:d=%s", width, height, fps, seconds))
		case KindImage:
			args = appendFileInput(args, []string{"-loop", "1", "-t", fmt.Sprintf("%.3f", max(duration, 0.100))}, path)
		default:
			args = appendFileInput(args, []string{"-ss", fmt.Sprintf("%.3f", float64(seg.SourceStartMs)/1000), "-t", fmt.Sprintf("%.3f", duration+0.100)}, path)
		}
		if seg.Kind == KindVideo && seg.HasAudio && !seg.Muted {
			// Give audio demuxers priming slack (e.g. AAC 1024-sample priming delay)
			// before atrim cuts to the exact segment duration.
			args = appendFileInput(args, []string{"-ss", fmt.Sprintf("%.3f", float64(seg.SourceStartMs)/1000), "-t", fmt.Sprintf("%.3f", duration+0.200)}, path)
		} else {
			args = append(args, "-f", "lavfi", "-t", fmt.Sprintf("%.3f", max(duration, 0.050)), "-i", fmt.Sprintf("anullsrc=r=%d:cl=stereo", rate))
		}
		volume := seg.Volume
		filters = append(filters, fmt.Sprintf("[%d:v]setpts=PTS-STARTPTS,fps=%d,scale=%d:%d:force_original_aspect_ratio=decrease,pad=%d:%d:(ow-iw)/2:(oh-ih)/2,setsar=1,tpad=stop_mode=clone:stop_duration=%.3f,trim=duration=%.3f:end_frame=%d[v%d]", 2*i, fps, width, height, width, height, duration, duration, segmentEndFrame(seg.DurationMs, fps), i))
		// Place asetpts after apad with a sample-count fallback so 0-frame audio
		// inputs (e.g. seek past a shorter audio track) get monotonic timestamps
		// starting at 0 instead of AV_NOPTS_VALUE.
		filters = append(filters, fmt.Sprintf("[%d:a]aformat=sample_fmts=fltp:sample_rates=%d:channel_layouts=stereo,volume=%.3f,apad,asetpts=if(isnan(PTS-STARTPTS)\\,NB_CONSUMED_SAMPLES/SR/TB\\,PTS-STARTPTS),atrim=duration=%.3f%s[a%d]", 2*i+1, rate, volume, duration, audioFades(seg.FadeInMs, seg.FadeOutMs, seg.DurationMs), i))
		labels += fmt.Sprintf("[v%d][a%d]", i, i)
	}
	filters = append(filters, fmt.Sprintf("%sconcat=n=%d:v=1:a=1[vbase][abase]", labels, len(plan.Segments)))
	mix := "[abase]"
	for i, seg := range plan.Audio {
		path := files[seg.SourceID]
		if path == "" {
			return nil
		}
		args = appendFileInput(args, []string{"-ss", fmt.Sprintf("%.3f", float64(seg.SourceStartMs)/1000), "-t", fmt.Sprintf("%.3f", float64(seg.DurationMs)/1000+0.200)}, path)
		volume := seg.Volume
		if seg.Muted {
			volume = 0
		}
		filters = append(filters, fmt.Sprintf("[%d:a]aformat=sample_fmts=fltp:sample_rates=%d:channel_layouts=stereo,volume=%.3f,apad,asetpts=if(isnan(PTS-STARTPTS)\\,NB_CONSUMED_SAMPLES/SR/TB\\,PTS-STARTPTS),atrim=duration=%.3f%s,adelay=%d:all=1[extra%d]", 2*len(plan.Segments)+i, rate, volume, float64(seg.DurationMs)/1000, audioFades(seg.FadeInMs, seg.FadeOutMs, seg.DurationMs), seg.StartMs, i))
		mix += fmt.Sprintf("[extra%d]", i)
	}
	audioPost := ""
	if plan.Output.NormalizeLoudness && !opts.DisableLoudnorm && planHasAudibleTrack(plan) {
		audioPost = fmt.Sprintf(",loudnorm=I=-15:TP=-1.5:LRA=11,aresample=%d", rate)
	}
	filters = append(filters, fmt.Sprintf("%samix=inputs=%d:duration=first:normalize=0%s,atrim=duration=%.3f[aout]", mix, len(plan.Audio)+1, audioPost, float64(plan.DurationMs)/1000))
	if plan.Output.BurnSubtitles && len(opts.SubtitleOverlays) > 0 {
		baseIdx := 2*len(plan.Segments) + len(plan.Audio)
		prev := "[vbase]"
		for i, ov := range opts.SubtitleOverlays {
			args = appendFileInput(args, nil, ov.Path)
			next := "[vout]"
			if i+1 < len(opts.SubtitleOverlays) {
				next = fmt.Sprintf("[vsub%d]", i)
			}
			filters = append(filters, fmt.Sprintf("%s[%d:v]overlay=0:0:enable='between(t,%.3f,%.3f)'%s", prev, baseIdx+i, float64(ov.StartMs)/1000, float64(ov.EndMs)/1000, next))
			prev = next
		}
	} else if plan.Output.BurnSubtitles && plan.SubtitleSRT != "" {
		style := buildLibassForceStyle(width, height, plan.Output.SubtitleStyle)
		// Only fixed names and computed numbers enter this filter, never text/paths.
		filters = append(filters, fmt.Sprintf("[vbase]subtitles=filename=%s:force_style='%s'[vout]", SubtitleFileName, style))
	} else {
		filters = append(filters, "[vbase]null[vout]")
	}
	videoCodec := opts.VideoCodecArgs
	if len(videoCodec) == 0 {
		videoCodec = []string{"-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p"}
	}
	args = append(args, "-filter_complex", strings.Join(filters, ";"), "-map", "[vout]", "-map", "[aout]")
	args = append(args, videoCodec...)
	args = append(args, "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", "-t", fmt.Sprintf("%.3f", float64(plan.DurationMs)/1000), target)
	return args
}

func segmentEndFrame(durationMs int64, fps int) int64 {
	if durationMs <= 0 || fps <= 0 {
		return 1
	}
	frames := (durationMs*int64(fps) + 999) / 1000
	if frames < 1 {
		return 1
	}
	return frames
}

func planHasAudibleTrack(plan Plan) bool {
	for _, seg := range plan.Audio {
		if !seg.Muted && seg.Volume > 0 {
			return true
		}
	}
	for _, seg := range plan.Segments {
		if seg.Kind == KindVideo && seg.HasAudio && !seg.Muted && seg.Volume > 0 {
			return true
		}
	}
	return false
}

func audioFades(fadeInMs, fadeOutMs, durationMs int64) string {
	filters := ""
	if duration := min(fadeInMs, durationMs); duration > 0 {
		filters += fmt.Sprintf(",afade=t=in:st=0:d=%.3f", float64(duration)/1000)
	}
	if duration := min(fadeOutMs, durationMs); duration > 0 {
		filters += fmt.Sprintf(",afade=t=out:st=%.3f:d=%.3f", float64(durationMs-duration)/1000, float64(duration)/1000)
	}
	return filters
}
