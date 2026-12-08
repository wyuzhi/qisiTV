package editing

import (
	"fmt"
	"math"
	"strings"

	"qisitv/backend/internal/mediatools"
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
	hasCrossfade := false
	tailExtendMs := make([]int64, len(plan.Segments))
	videoFadeInMs := make([]int64, len(plan.Segments))
	videoFadeOutMs := make([]int64, len(plan.Segments))
	for i, seg := range plan.Segments {
		if seg.TransitionIn == nil {
			continue
		}
		d := seg.TransitionIn.DurationMs
		switch seg.TransitionIn.Type {
		case TransitionCrossfade:
			if i > 0 && plan.Segments[i-1].Kind != KindGap {
				hasCrossfade = true
				tailExtendMs[i-1] = d
			}
		case TransitionDipToBlack:
			if i > 0 && plan.Segments[i-1].Kind != KindGap {
				halfOut := d / 2
				halfIn := d - halfOut
				if halfOut > videoFadeOutMs[i-1] {
					videoFadeOutMs[i-1] = halfOut
				}
				if halfIn > videoFadeInMs[i] {
					videoFadeInMs[i] = halfIn
				}
			} else if d > videoFadeInMs[i] {
				videoFadeInMs[i] = d
			}
		}
	}

	filters := []string{}
	// FFmpeg 7 discards the declared frame rate after setpts or concat. xfade
	// checks that metadata as well as frame timestamps, including at each join.
	transitionTiming := fmt.Sprintf("setpts=PTS-STARTPTS,fps=%d", fps)
	labels := ""
	renderDursMs := make([]int64, len(plan.Segments))
	for i, seg := range plan.Segments {
		renderDurMs := seg.DurationMs + tailExtendMs[i]
		renderDursMs[i] = renderDurMs
		duration := float64(renderDurMs) / 1000
		seconds := fmt.Sprintf("%.3f", duration)
		speed := EffectiveSpeed(seg.Speed)
		srcReadSec := duration * speed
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
			args = appendFileInput(args, []string{"-ss", fmt.Sprintf("%.3f", float64(seg.SourceStartMs)/1000), "-t", fmt.Sprintf("%.3f", srcReadSec+0.100)}, path)
		}
		if seg.Kind == KindVideo && seg.HasAudio && !seg.Muted {
			// Give audio demuxers priming slack (e.g. AAC 1024-sample priming delay)
			// before atrim cuts to the exact segment duration.
			args = appendFileInput(args, []string{"-ss", fmt.Sprintf("%.3f", float64(seg.SourceStartMs)/1000), "-t", fmt.Sprintf("%.3f", srcReadSec+0.200)}, path)
		} else {
			args = append(args, "-f", "lavfi", "-t", fmt.Sprintf("%.3f", max(duration, 0.050)), "-i", fmt.Sprintf("anullsrc=r=%d:cl=stereo", rate))
		}
		volume := seg.Volume
		ptsExpr := "PTS-STARTPTS"
		if seg.Kind == KindVideo && math.Abs(speed-1) > 1e-6 {
			ptsExpr = fmt.Sprintf("(PTS-STARTPTS)/%.6f", speed)
		}
		xfadeNorm := ""
		if hasCrossfade {
			xfadeNorm = ",format=yuv420p," + transitionTiming
		}
		filters = append(filters, fmt.Sprintf("[%d:v]setpts=%s,fps=%d,scale=%d:%d:force_original_aspect_ratio=decrease,pad=%d:%d:(ow-iw)/2:(oh-ih)/2,setsar=1,tpad=stop_mode=clone:stop_duration=%.3f,setpts=N/(%d*TB),trim=duration=%.3f:end_frame=%d%s%s[v%d]",
			2*i, ptsExpr, fps, width, height, width, height, duration, fps, duration, segmentEndFrame(renderDurMs, fps), videoFades(videoFadeInMs[i], videoFadeOutMs[i], renderDurMs), xfadeNorm, i))
		tempo := ""
		if seg.Kind == KindVideo && seg.HasAudio && !seg.Muted {
			tempo = atempoFilterChain(speed)
		}
		effFadeIn := max(seg.FadeInMs, videoFadeInMs[i])
		effFadeOut := max(seg.FadeOutMs, videoFadeOutMs[i])
		// Place asetpts after apad with a sample-count fallback so 0-frame audio
		// inputs (e.g. seek past a shorter audio track) get monotonic timestamps
		// starting at 0 instead of AV_NOPTS_VALUE.
		filters = append(filters, fmt.Sprintf("[%d:a]aformat=sample_fmts=fltp:sample_rates=%d:channel_layouts=stereo%s,volume=%.3f,apad,asetpts=if(isnan(PTS-STARTPTS)\\,NB_CONSUMED_SAMPLES/SR/TB\\,PTS-STARTPTS),atrim=duration=%.3f%s[a%d]",
			2*i+1, rate, tempo, volume, duration, audioFades(effFadeIn, effFadeOut, renderDurMs), i))
		labels += fmt.Sprintf("[v%d][a%d]", i, i)
	}
	if !hasCrossfade {
		filters = append(filters, fmt.Sprintf("%sconcat=n=%d:v=1:a=1[vbase][abase]", labels, len(plan.Segments)))
	} else {
		curV := "[v0]"
		curA := "[a0]"
		curDurMs := renderDursMs[0]
		for i := 1; i < len(plan.Segments); i++ {
			seg := plan.Segments[i]
			outV := fmt.Sprintf("[vx%d]", i)
			outA := fmt.Sprintf("[ax%d]", i)
			if i == len(plan.Segments)-1 {
				outV = "[vbase]"
				outA = "[abase]"
			}
			if seg.TransitionIn != nil && seg.TransitionIn.Type == TransitionCrossfade && plan.Segments[i-1].Kind != KindGap {
				d := seg.TransitionIn.DurationMs
				offsetSec := float64(curDurMs-d) / 1000
				durSec := float64(d) / 1000
				filters = append(filters, fmt.Sprintf("%s[v%d]xfade=transition=fade:duration=%.3f:offset=%.3f,%s%s", curV, i, durSec, offsetSec, transitionTiming, outV))
				filters = append(filters, fmt.Sprintf("%s[a%d]acrossfade=d=%.3f:c1=tri:c2=tri%s", curA, i, durSec, outA))
				curDurMs = curDurMs + renderDursMs[i] - d
			} else {
				rawV := fmt.Sprintf("[vcat%d]", i)
				filters = append(filters, fmt.Sprintf("%s%s[v%d][a%d]concat=n=2:v=1:a=1%s%s", curV, curA, i, i, rawV, outA))
				filters = append(filters, fmt.Sprintf("%s%s%s", rawV, transitionTiming, outV))
				curDurMs += renderDursMs[i]
			}
			curV = outV
			curA = outA
		}
	}
	mix := "[abase]"
	for i, seg := range plan.Audio {
		path := files[seg.SourceID]
		if path == "" {
			return nil
		}
		speed := EffectiveSpeed(seg.Speed)
		srcReadSec := float64(seg.DurationMs) * speed / 1000
		args = appendFileInput(args, []string{"-ss", fmt.Sprintf("%.3f", float64(seg.SourceStartMs)/1000), "-t", fmt.Sprintf("%.3f", srcReadSec+0.200)}, path)
		volume := seg.Volume
		if seg.Muted {
			volume = 0
		}
		filters = append(filters, fmt.Sprintf("[%d:a]aformat=sample_fmts=fltp:sample_rates=%d:channel_layouts=stereo%s,volume=%.3f,apad,asetpts=if(isnan(PTS-STARTPTS)\\,NB_CONSUMED_SAMPLES/SR/TB\\,PTS-STARTPTS),atrim=duration=%.3f%s,adelay=%d:all=1[extra%d]",
			2*len(plan.Segments)+i, rate, atempoFilterChain(speed), volume, float64(seg.DurationMs)/1000, audioFades(seg.FadeInMs, seg.FadeOutMs, seg.DurationMs), seg.StartMs, i))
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

func videoFades(fadeInMs, fadeOutMs, durationMs int64) string {
	filters := ""
	if duration := min(fadeInMs, durationMs); duration > 0 {
		filters += fmt.Sprintf(",fade=t=in:st=0:d=%.3f", float64(duration)/1000)
	}
	if duration := min(fadeOutMs, durationMs); duration > 0 {
		filters += fmt.Sprintf(",fade=t=out:st=%.3f:d=%.3f", float64(durationMs-duration)/1000, float64(duration)/1000)
	}
	return filters
}

// atempoFilterChain breaks speeds outside FFmpeg's single atempo [0.5, 2.0] range
// into chained filters (e.g. 0.25 -> atempo=0.5,atempo=0.5; 4.0 -> atempo=2,atempo=2).
func atempoFilterChain(speed float64) string {
	s := EffectiveSpeed(speed)
	if math.Abs(s-1) < 1e-6 {
		return ""
	}
	var b strings.Builder
	for s > 2.0+1e-6 {
		b.WriteString(",atempo=2.000000")
		s /= 2.0
	}
	for s < 0.5-1e-6 {
		b.WriteString(",atempo=0.500000")
		s /= 0.5
	}
	fmt.Fprintf(&b, ",atempo=%.6f", s)
	return b.String()
}
