package editing

import (
	"fmt"
	"math"
	"sort"
	"strings"
)

// Compile turns a timeline snapshot into a versioned semantic render plan.
// sources may be nil for native compilation (source IDs come from resource:
// keys). When sources is non-nil, every visible video/audio/image clip must
// match an opaque source id; native paths are never accepted.
func Compile(project Project, sources []SourceMeta, opts Options) (*Plan, error) {
	if project.Output != nil {
		if opts.Width == 0 {
			opts.Width = project.Output.Width
		}
		if opts.Height == 0 {
			opts.Height = project.Output.Height
		}
		if opts.FPS == 0 {
			opts.FPS = project.Output.FPS
		}
		if opts.SampleRate == 0 {
			opts.SampleRate = project.Output.SampleRate
		}
		if opts.BurnSubtitles == nil {
			opts.BurnSubtitles = project.Output.BurnSubtitles
		}
		if opts.SubtitleStyle == nil {
			opts.SubtitleStyle = project.Output.SubtitleStyle
		}
		if opts.NormalizeLoudness == nil {
			opts.NormalizeLoudness = project.Output.NormalizeLoudness
		}
	}
	opts, err := NormalizeOptions(opts)
	if err != nil {
		return nil, err
	}
	if err := validateProject(project); err != nil {
		return nil, err
	}
	sourceIndex, sourcesProvided, err := indexSources(sources)
	if err != nil {
		return nil, err
	}
	visible := map[string]bool{}
	muted := map[string]bool{}
	for _, track := range project.Tracks {
		visible[track.ID] = track.Visible == nil || *track.Visible
		muted[track.ID] = track.Muted
	}

	plan := &Plan{
		Version: PlanVersion,
		Output: Output{
			Width:             opts.Width,
			Height:            opts.Height,
			FPS:               opts.FPS,
			SampleRate:        opts.SampleRate,
			BurnSubtitles:     *opts.BurnSubtitles,
			SubtitleStyle:     normalizeSubtitleStyleOptions(opts.SubtitleStyle),
			NormalizeLoudness: opts.NormalizeLoudness != nil && *opts.NormalizeLoudness,
		},
	}

	end := project.DurationMs
	var visual []Clip
	for _, clip := range project.Clips {
		if len(project.Tracks) > 0 {
			if _, ok := visible[clip.TrackID]; !ok {
				return plan, fmt.Errorf("%w：%s", ErrUnknownTrack, clip.TrackID)
			}
			if !visible[clip.TrackID] {
				continue
			}
		}
		if clip.StartMs < 0 || clip.SourceStartMs < 0 || clip.FadeInMs < 0 || clip.FadeOutMs < 0 {
			return plan, ErrNegativeTime
		}
		if clip.Volume < 0 {
			return plan, fmt.Errorf("%w：%s", ErrInvalidVolume, clipLabel(clip))
		}
		speed, err := normalizeClipSpeed(clip)
		if err != nil {
			return plan, fmt.Errorf("%w：%s", err, clipLabel(clip))
		}
		transitionIn, err := normalizeClipTransition(clip)
		if err != nil {
			return plan, fmt.Errorf("%w：%s", err, clipLabel(clip))
		}
		clipEnd, err := addDuration(clip.StartMs, clip.DurationMs)
		if err != nil {
			return plan, fmt.Errorf("%w：%s", err, clipLabel(clip))
		}
		if clip.DurationMs > 0 && clipEnd > end {
			end = clipEnd
		}
		switch clip.Kind {
		case KindAudio:
			if clip.DurationMs <= 0 {
				return plan, fmt.Errorf("%w：%s", ErrInvalidClip, clip.ID)
			}
			sourceID, source, err := resolveSource(clip, sourceIndex, sourcesProvided)
			if err != nil {
				return plan, err
			}
			if err := validateSourceTiming(clip, source, sourcesProvided); err != nil {
				return plan, err
			}
			if source.HasAudio != nil && !*source.HasAudio {
				return plan, ErrMissingAudioTrack
			}
			plan.Audio = append(plan.Audio, AudioClip{
				ClipID:        clip.ID,
				SourceID:      sourceID,
				StartMs:       clip.StartMs,
				DurationMs:    clip.DurationMs,
				SourceStartMs: clip.SourceStartMs,
				Volume:        clip.Volume,
				FadeInMs:      clip.FadeInMs,
				FadeOutMs:     clip.FadeOutMs,
				Speed:         planSpeedField(speed),
				Muted:         muted[clip.TrackID],
			})
		case KindVideo, KindImage:
			if clip.DurationMs <= 0 {
				return plan, fmt.Errorf("%w：%s", ErrInvalidClip, clip.ID)
			}
			clip.Speed = planSpeedField(speed)
			clip.TransitionIn = transitionIn
			visual = append(visual, clip)
		case KindSubtitle:
			text := strings.TrimSpace(clip.Text)
			if text == "" || clip.DurationMs <= 0 {
				return plan, fmt.Errorf("%w：%s", ErrInvalidClip, clip.ID)
			}
			plan.Subtitles = append(plan.Subtitles, Subtitle{
				ClipID:     clip.ID,
				StartMs:    clip.StartMs,
				DurationMs: clip.DurationMs,
				Text:       text,
			})
		default:
			return plan, fmt.Errorf("%w：%s", ErrUnsupportedKind, clip.Kind)
		}
	}

	sort.SliceStable(visual, func(i, j int) bool {
		if visual[i].StartMs == visual[j].StartMs {
			return visual[i].ID < visual[j].ID
		}
		return visual[i].StartMs < visual[j].StartMs
	})
	sort.SliceStable(plan.Audio, func(i, j int) bool {
		if plan.Audio[i].StartMs == plan.Audio[j].StartMs {
			return plan.Audio[i].ClipID < plan.Audio[j].ClipID
		}
		return plan.Audio[i].StartMs < plan.Audio[j].StartMs
	})
	sort.SliceStable(plan.Subtitles, func(i, j int) bool {
		if plan.Subtitles[i].StartMs == plan.Subtitles[j].StartMs {
			return plan.Subtitles[i].ClipID < plan.Subtitles[j].ClipID
		}
		return plan.Subtitles[i].StartMs < plan.Subtitles[j].StartMs
	})

	prevEnd := int64(0)
	emitted := int64(0)
	for _, clip := range visual {
		if clip.StartMs < prevEnd {
			return plan, ErrOverlap
		}
		if gap := clip.StartMs - emitted; gap > 0 && !isSubHalfFrameGap(gap, opts.FPS) {
			plan.Segments = append(plan.Segments, gapSegment(emitted, gap))
			emitted += gap
		}
		sourceID, source, err := resolveSource(clip, sourceIndex, sourcesProvided)
		if err != nil {
			return plan, err
		}
		if err := validateSourceTiming(clip, source, sourcesProvided); err != nil {
			return plan, err
		}
		trackMuted := muted[clip.TrackID]
		hasAudio := clip.Kind == KindVideo && !trackMuted
		if source.HasAudio != nil {
			hasAudio = hasAudio && *source.HasAudio
		}
		if clip.Kind == KindVideo && source.HasVideo != nil && !*source.HasVideo {
			return plan, fmt.Errorf("%w：%s", ErrMissingVideoTrack, clipLabel(clip))
		}
		if clip.Kind == KindImage {
			hasAudio = false
		}
		plan.Segments = append(plan.Segments, Segment{
			Kind:          clip.Kind,
			ClipID:        clip.ID,
			SourceID:      sourceID,
			StartMs:       emitted,
			DurationMs:    clip.DurationMs,
			SourceStartMs: clip.SourceStartMs,
			Volume:        clip.Volume,
			FadeInMs:      clip.FadeInMs,
			FadeOutMs:     clip.FadeOutMs,
			Speed:         clip.Speed,
			TransitionIn:  clip.TransitionIn,
			Muted:         trackMuted,
			HasAudio:      hasAudio,
		})
		emitted, err = addDuration(emitted, clip.DurationMs)
		if err != nil {
			return plan, fmt.Errorf("%w：%s", err, clipLabel(clip))
		}
		prevEnd, err = addDuration(clip.StartMs, clip.DurationMs)
		if err != nil {
			return plan, fmt.Errorf("%w：%s", err, clipLabel(clip))
		}
	}
	if gap := end - emitted; gap > 0 && (len(plan.Segments) == 0 || !isSubHalfFrameGap(gap, opts.FPS)) {
		plan.Segments = append(plan.Segments, gapSegment(emitted, gap))
	}
	if err := validateSegmentTransitions(plan.Segments); err != nil {
		return plan, err
	}
	plan.DurationMs = 0
	for _, seg := range plan.Segments {
		sum, err := addDuration(plan.DurationMs, seg.DurationMs)
		if err != nil {
			return plan, err
		}
		plan.DurationMs = sum
	}
	if *opts.BurnSubtitles {
		resolvedStyle := ResolveSubtitleStyle(opts.SubtitleStyle)
		for i := range plan.Subtitles {
			plan.Subtitles[i].Text = wrapSubtitleText(plan.Subtitles[i].Text, opts.Width, opts.Height, resolvedStyle)
		}
		plan.SubtitleSRT = buildSubtitleSRT(plan.Subtitles)
	} else {
		plan.Subtitles = nil
		plan.SubtitleSRT = ""
	}
	if !plan.HasMedia() {
		return plan, ErrNoMedia
	}
	return plan, nil
}

// isSubHalfFrameGap reports whether a gap is strictly shorter than half a video
// frame at fps. Such sub-frame gaps cannot be rendered as a black frame without
// visible flicker and round to 0 ticks under 1/fps timebase in FFmpeg.
func isSubHalfFrameGap(gapMs int64, fps int) bool {
	return gapMs > 0 && fps > 0 && gapMs*int64(fps) < 500
}

func gapSegment(startMs, durationMs int64) Segment {
	return Segment{Kind: KindGap, StartMs: startMs, DurationMs: durationMs, Volume: 1}
}

func indexSources(sources []SourceMeta) (map[string]SourceMeta, bool, error) {
	if sources == nil {
		return nil, false, nil
	}
	index := make(map[string]SourceMeta, len(sources))
	for _, source := range sources {
		id := strings.TrimSpace(source.ID)
		if id == "" {
			return nil, true, ErrInvalidID
		}
		if _, exists := index[id]; exists {
			return nil, true, fmt.Errorf("%w：%s", ErrDuplicateID, id)
		}
		index[id] = source
	}
	return index, true, nil
}

func validateProject(project Project) error {
	if project.Version != ProjectVersion {
		return ErrUnsupportedVersion
	}
	if project.DurationMs < 0 {
		return ErrNegativeTime
	}
	if project.DurationMs > MaxDurationMs {
		return ErrInvalidDuration
	}
	trackIDs := map[string]struct{}{}
	for _, track := range project.Tracks {
		id := strings.TrimSpace(track.ID)
		if id == "" {
			return ErrInvalidID
		}
		if _, exists := trackIDs[id]; exists {
			return fmt.Errorf("%w：%s", ErrDuplicateID, id)
		}
		trackIDs[id] = struct{}{}
	}
	clipIDs := map[string]struct{}{}
	for _, clip := range project.Clips {
		id := strings.TrimSpace(clip.ID)
		if id == "" {
			return ErrInvalidID
		}
		if _, exists := clipIDs[id]; exists {
			return fmt.Errorf("%w：%s", ErrDuplicateID, id)
		}
		clipIDs[id] = struct{}{}
	}
	return nil
}

func addDuration(startMs, durationMs int64) (int64, error) {
	if startMs < 0 || durationMs < 0 {
		return 0, ErrNegativeTime
	}
	if startMs > MaxDurationMs || durationMs > MaxDurationMs {
		return 0, ErrInvalidDuration
	}
	if durationMs > math.MaxInt64-startMs {
		return 0, ErrInvalidDuration
	}
	sum := startMs + durationMs
	if sum > MaxDurationMs {
		return 0, ErrInvalidDuration
	}
	return sum, nil
}

func resolveSource(clip Clip, index map[string]SourceMeta, sourcesProvided bool) (string, SourceMeta, error) {
	candidates := clipSourceCandidates(clip)
	if sourcesProvided {
		for _, id := range candidates {
			if source, ok := index[id]; ok {
				return id, source, nil
			}
		}
		return "", SourceMeta{}, fmt.Errorf("%w：%s", ErrMissingSource, clipLabel(clip))
	}
	if id, ok := MediaResourceID(clip); ok {
		return id, SourceMeta{ID: id}, nil
	}
	return "", SourceMeta{}, fmt.Errorf("%w：%s", ErrMissingMediaRef, clip.ID)
}

func clipSourceCandidates(clip Clip) []string {
	var ids []string
	if node := strings.TrimSpace(clip.NodeID); node != "" {
		ids = append(ids, node)
	}
	if id, ok := MediaResourceID(clip); ok {
		ids = append(ids, id, "resource:"+id)
	}
	if clip.DirectMedia != nil {
		if id := strings.TrimSpace(clip.DirectMedia.ID); id != "" {
			ids = append(ids, id)
		}
	}
	return ids
}

func validateSourceTiming(clip Clip, source SourceMeta, sourcesProvided bool) error {
	if clip.DurationMs <= 0 {
		return fmt.Errorf("%w：%s", ErrInvalidClip, clip.ID)
	}
	if !sourcesProvided || source.DurationMs <= 0 || clip.Kind == KindImage {
		return nil
	}
	if clip.SourceStartMs+requiredSourceDurationMs(clip.DurationMs, clip.Speed) > source.DurationMs+DurationToleranceMs {
		return fmt.Errorf("%w：%s", ErrInsufficientDuration, clipLabel(clip))
	}
	return nil
}

func EffectiveSpeed(speed float64) float64 {
	if speed == 0 {
		return 1
	}
	return speed
}

func planSpeedField(speed float64) float64 {
	if speed == 0 || math.Abs(speed-1) < 1e-6 {
		return 0
	}
	return speed
}

func requiredSourceDurationMs(durationMs int64, speed float64) int64 {
	s := EffectiveSpeed(speed)
	if math.Abs(s-1) < 1e-6 {
		return durationMs
	}
	return int64(math.Round(float64(durationMs) * s))
}

func normalizeClipSpeed(clip Clip) (float64, error) {
	if clip.Speed == 0 {
		return 1, nil
	}
	if math.IsNaN(clip.Speed) || math.IsInf(clip.Speed, 0) || clip.Speed < MinSpeed || clip.Speed > MaxSpeed {
		return 0, ErrInvalidSpeed
	}
	if clip.Kind != KindVideo && clip.Kind != KindAudio && math.Abs(clip.Speed-1) > 1e-6 {
		return 0, ErrInvalidSpeed
	}
	return clip.Speed, nil
}

func normalizeClipTransition(clip Clip) (*Transition, error) {
	if clip.TransitionIn == nil {
		return nil, nil
	}
	if clip.Kind != KindVideo && clip.Kind != KindImage {
		return nil, fmt.Errorf("%w（仅视频或图片片段支持入场转场）", ErrInvalidTransition)
	}
	kind := strings.TrimSpace(clip.TransitionIn.Type)
	if kind != TransitionCrossfade && kind != TransitionDipToBlack {
		return nil, fmt.Errorf("%w（仅支持 crossfade 或 dip_to_black）", ErrInvalidTransition)
	}
	if clip.TransitionIn.DurationMs <= 0 || clip.TransitionIn.DurationMs > MaxTransitionMs {
		return nil, fmt.Errorf("%w（转场时长需在 1–%d 毫秒之间）", ErrInvalidTransition, MaxTransitionMs)
	}
	return &Transition{Type: kind, DurationMs: clip.TransitionIn.DurationMs}, nil
}

func validateSegmentTransitions(segments []Segment) error {
	for i, seg := range segments {
		if seg.TransitionIn == nil {
			continue
		}
		d := seg.TransitionIn.DurationMs
		switch seg.TransitionIn.Type {
		case TransitionCrossfade:
			if i == 0 || segments[i-1].Kind == KindGap {
				return fmt.Errorf("%w：%s（叠化转场需要紧邻的前序画面片段）", ErrInvalidTransition, seg.ClipID)
			}
			prev := segments[i-1]
			if d >= seg.DurationMs || d >= prev.DurationMs {
				return fmt.Errorf("%w：%s（叠化转场时长必须小于相邻两个片段的时长）", ErrInvalidTransition, seg.ClipID)
			}
			if prev.TransitionIn != nil && prev.TransitionIn.Type == TransitionCrossfade && prev.TransitionIn.DurationMs+d >= prev.DurationMs {
				return fmt.Errorf("%w：%s（连续叠化转场总时长超过前序片段时长）", ErrInvalidTransition, seg.ClipID)
			}
		case TransitionDipToBlack:
			if i == 0 || segments[i-1].Kind == KindGap {
				if d > seg.DurationMs {
					return fmt.Errorf("%w：%s（黑场过渡时长不能超过片段时长）", ErrInvalidTransition, seg.ClipID)
				}
				continue
			}
			half := (d + 1) / 2
			if half > segments[i-1].DurationMs || half > seg.DurationMs {
				return fmt.Errorf("%w：%s（黑场过渡半程时长不能超过相邻片段时长）", ErrInvalidTransition, seg.ClipID)
			}
		}
	}
	return nil
}

func clipLabel(clip Clip) string {
	if strings.TrimSpace(clip.ID) != "" {
		return clip.ID
	}
	if strings.TrimSpace(clip.NodeID) != "" {
		return clip.NodeID
	}
	return "clip"
}
