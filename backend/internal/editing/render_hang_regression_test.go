package editing

import (
	"context"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestRenderFFmpegSubHalfFrameGapAndShortClipsDoNotHang(t *testing.T) {
	ffmpegBin, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Skip("ffmpeg required")
	}
	if _, err := exec.LookPath("ffprobe"); err != nil {
		t.Skip("ffprobe required")
	}

	dir := t.TempDir()
	runGen := func(args ...string) {
		t.Helper()
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, ffmpegBin, args...)
		cmd.Dir = dir
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("generate fixture failed: %v\n%s", err, out)
		}
	}

	vPath := filepath.Join(dir, "clip.mp4")
	shortAudPath := filepath.Join(dir, "short-audio.mp4")
	shortAudMKVPath := filepath.Join(dir, "short-audio.mkv")
	imgPath := filepath.Join(dir, "still.png")

	runGen("-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=24:d=3", "-f", "lavfi", "-i", "sine=f=440:r=44100:d=3", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", vPath)
	runGen("-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=24:d=4", "-f", "lavfi", "-i", "sine=f=440:r=44100:d=1", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", shortAudPath)
	runGen("-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=24:d=4", "-f", "lavfi", "-i", "sine=f=440:r=44100:d=1", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", shortAudMKVPath)
	runGen("-v", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=320x180:d=1", "-frames:v", "1", imgPath)

	sources := fileSources{
		"vid":           vPath,
		"short_aud":     shortAudPath,
		"short_aud_mkv": shortAudMKVPath,
		"img":           imgPath,
	}

	cases := []struct {
		name string
		plan func(t *testing.T) *Plan
	}{
		{
			name: "compiled_24fps_10ms_and_20ms_micro_gaps",
			plan: func(t *testing.T) *Plan {
				opts := DefaultOptions()
				opts.Width, opts.Height, opts.FPS = 320, 180, 24
				p, err := Compile(Project{
					Version: 2,
					Tracks:  []Track{{ID: "v", Kind: KindVideo}},
					Clips: []Clip{
						clip("c1", KindVideo, "v", 0, 1000, "resource:vid"),
						clip("c2", KindVideo, "v", 1010, 1000, "resource:vid"),
						clip("c3", KindVideo, "v", 2030, 1000, "resource:vid"),
					},
				}, nil, opts)
				if err != nil {
					t.Fatal(err)
				}
				return p
			},
		},
		{
			name: "direct_plan_1ms_and_10ms_mid_gaps",
			plan: func(t *testing.T) *Plan {
				return &Plan{
					Version:    PlanVersion,
					Output:     Output{Width: 320, Height: 180, FPS: 24, SampleRate: DefaultSampleRate},
					DurationMs: 2011,
					Segments: []Segment{
						{Kind: KindVideo, ClipID: "c1", SourceID: "vid", StartMs: 0, DurationMs: 1000, Volume: 1, HasAudio: true},
						{Kind: KindGap, StartMs: 1000, DurationMs: 1, Volume: 1},
						{Kind: KindGap, StartMs: 1001, DurationMs: 10, Volume: 1},
						{Kind: KindVideo, ClipID: "c2", SourceID: "vid", StartMs: 1011, DurationMs: 1000, Volume: 1, HasAudio: true},
					},
				}
			},
		},
		{
			name: "direct_plan_10ms_mid_image",
			plan: func(t *testing.T) *Plan {
				return &Plan{
					Version:    PlanVersion,
					Output:     Output{Width: 320, Height: 180, FPS: 24, SampleRate: DefaultSampleRate},
					DurationMs: 2010,
					Segments: []Segment{
						{Kind: KindVideo, ClipID: "c1", SourceID: "vid", StartMs: 0, DurationMs: 1000, Volume: 1, HasAudio: true},
						{Kind: KindImage, ClipID: "img1", SourceID: "img", StartMs: 1000, DurationMs: 10, Volume: 1},
						{Kind: KindVideo, ClipID: "c2", SourceID: "vid", StartMs: 1010, DurationMs: 1000, Volume: 1, HasAudio: true},
					},
				}
			},
		},
		{
			name: "direct_plan_10ms_and_20ms_mid_video_with_aac",
			plan: func(t *testing.T) *Plan {
				return &Plan{
					Version:    PlanVersion,
					Output:     Output{Width: 320, Height: 180, FPS: 24, SampleRate: DefaultSampleRate},
					DurationMs: 2030,
					Segments: []Segment{
						{Kind: KindVideo, ClipID: "c1", SourceID: "vid", StartMs: 0, DurationMs: 1000, Volume: 1, HasAudio: true},
						{Kind: KindVideo, ClipID: "tiny1", SourceID: "vid", StartMs: 1000, DurationMs: 10, Volume: 1, HasAudio: true},
						{Kind: KindVideo, ClipID: "tiny2", SourceID: "vid", StartMs: 1010, DurationMs: 20, Volume: 1, HasAudio: true},
						{Kind: KindVideo, ClipID: "c2", SourceID: "vid", StartMs: 1030, DurationMs: 1000, Volume: 1, HasAudio: true},
					},
				}
			},
		},
		{
			name: "video_clip_seek_past_shorter_audio_stream",
			plan: func(t *testing.T) *Plan {
				return &Plan{
					Version:    PlanVersion,
					Output:     Output{Width: 320, Height: 180, FPS: 24, SampleRate: DefaultSampleRate},
					DurationMs: 3000,
					Segments: []Segment{
						{Kind: KindVideo, ClipID: "c1", SourceID: "vid", StartMs: 0, DurationMs: 1000, Volume: 1, HasAudio: true},
						{Kind: KindVideo, ClipID: "tail", SourceID: "short_aud", StartMs: 1000, DurationMs: 1000, SourceStartMs: 2000, Volume: 1, HasAudio: true},
						{Kind: KindVideo, ClipID: "c2", SourceID: "vid", StartMs: 2000, DurationMs: 1000, Volume: 1, HasAudio: true},
					},
				}
			},
		},
		{
			name: "video_clip_near_audio_tail_and_mkv_short_audio",
			plan: func(t *testing.T) *Plan {
				return &Plan{
					Version:    PlanVersion,
					Output:     Output{Width: 320, Height: 180, FPS: 24, SampleRate: DefaultSampleRate},
					DurationMs: 3000,
					Segments: []Segment{
						{Kind: KindVideo, ClipID: "c1", SourceID: "short_aud", StartMs: 0, DurationMs: 1000, SourceStartMs: 990, Volume: 1, HasAudio: true},
						{Kind: KindVideo, ClipID: "c2", SourceID: "short_aud_mkv", StartMs: 1000, DurationMs: 1000, SourceStartMs: 2000, Volume: 1, HasAudio: true},
						{Kind: KindVideo, ClipID: "c3", SourceID: "vid", StartMs: 2000, DurationMs: 1000, Volume: 1, HasAudio: true},
					},
				}
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()
			renderer := &Renderer{Sources: sources, StallTimeout: 10 * time.Second}
			out, cleanup, err := renderer.Render(ctx, tc.plan(t), nil)
			if cleanup != nil {
				defer cleanup()
			}
			if err != nil {
				t.Fatalf("render failed or hung: %v", err)
			}
			if out.Size <= 0 || out.DurationMs <= 0 {
				t.Fatalf("invalid rendered output: %+v", out)
			}
		})
	}
}

func TestRendererReportsRealEncodeProgress(t *testing.T) {
	ffmpegBin, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Skip("ffmpeg required")
	}
	if _, err := exec.LookPath("ffprobe"); err != nil {
		t.Skip("ffprobe required")
	}

	dir := t.TempDir()
	src := filepath.Join(dir, "src.mp4")
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, ffmpegBin, "-v", "error", "-y",
		"-f", "lavfi", "-i", "testsrc2=s=320x180:r=24:d=3",
		"-f", "lavfi", "-i", "sine=f=440:r=44100:d=3",
		"-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", src)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("fixture failed: %v\n%s", err, out)
	}

	plan := &Plan{
		Version:    PlanVersion,
		Output:     Output{Width: 320, Height: 180, FPS: 24, SampleRate: DefaultSampleRate},
		DurationMs: 3000,
		Segments:   []Segment{{Kind: KindVideo, ClipID: "v", SourceID: "src", DurationMs: 3000, Volume: 1, HasAudio: true}},
	}
	var percents []int
	renderer := &Renderer{Sources: fileSources{"src": src}}
	out, cleanup, err := renderer.Render(ctx, plan, func(_ string, pct int) error {
		percents = append(percents, pct)
		return nil
	})
	if cleanup != nil {
		defer cleanup()
	}
	if err != nil {
		t.Fatalf("render failed: %v", err)
	}
	if out.DurationMs <= 0 {
		t.Fatalf("invalid output: %+v", out)
	}
	maxPct := 0
	for i, p := range percents {
		if i > 0 && p < percents[i-1] {
			t.Fatalf("progress went backwards: %v", percents)
		}
		if p > maxPct {
			maxPct = p
		}
	}
	if maxPct <= renderProgressMin || maxPct > renderProgressMax {
		t.Fatalf("expected live progress between (%d, %d], got %v", renderProgressMin, renderProgressMax, percents)
	}
}

func TestRendererAbortsStalledFFmpeg(t *testing.T) {
	src := requireTinyAVSource(t)
	plan := shortVideoPlan()
	fake := writeFakeFFmpeg(t, `
case "$*" in
  *-filters*|*-encoders*) exit 0 ;;
esac
while true; do
  printf 'frame=5274\nout_time_us=210880000\ntotal_size=30408704\nprogress=continue\n'
  sleep 0.05
done
`)
	renderer := &Renderer{
		FFmpeg:       fake,
		Sources:      fileSources{"src": src},
		StallTimeout: 250 * time.Millisecond,
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	start := time.Now()
	_, cleanup, err := renderer.Render(ctx, plan, nil)
	if cleanup != nil {
		cleanup()
	}
	elapsed := time.Since(start)
	if err == nil {
		t.Fatal("expected stalled ffmpeg to abort with error")
	}
	if elapsed > 3*time.Second {
		t.Fatalf("stall abort took too long: %s", elapsed)
	}
	msg := err.Error()
	if !strings.Contains(msg, "无进展") || !strings.Contains(msg, "03:30.88") || !strings.Contains(msg, "5274") {
		t.Fatalf("unexpected stall error message: %s", msg)
	}
}

func TestFFmpegProgressMonitorIgnoresPostEndFaststart(t *testing.T) {
	clock := time.Date(2026, 12, 2, 10, 0, 0, 0, time.UTC)
	var reported []int
	m := newFFmpegProgressMonitor(10_000, 3*time.Minute, func(pct int) error {
		reported = append(reported, pct)
		return nil
	}, nil)
	m.now = func() time.Time { return clock }

	_, _ = m.Write([]byte("frame=120\nout_time_us=5000000\ntotal_size=1024\nprogress=continue\n"))
	if len(reported) != 1 || reported[0] != 57 {
		t.Fatalf("midpoint progress = %v, want [57]", reported)
	}

	// Frozen updates for 2m59s do not stall yet before the 3m threshold.
	clock = clock.Add(2*time.Minute + 59*time.Second)
	_, _ = m.Write([]byte("frame=120\nout_time_us=5000000\ntotal_size=1024\nprogress=continue\n"))
	if m.checkStall() {
		t.Fatal("stalled before stallTimeout")
	}

	// Once progress=end arrives, subsequent time elapsed during faststart does not trigger stall.
	_, _ = m.Write([]byte("frame=240\nout_time_us=10000000\ntotal_size=2048\nprogress=end\n"))
	clock = clock.Add(10 * time.Minute)
	if m.checkStall() {
		t.Fatal("stalled after progress=end")
	}
	if len(reported) != 2 || reported[1] != renderProgressMax {
		t.Fatalf("end progress = %v, want [57 %d]", reported, renderProgressMax)
	}

	// Without progress=end, reaching exact stallTimeout triggers stall.
	m2 := newFFmpegProgressMonitor(10_000, 3*time.Minute, nil, nil)
	m2.now = func() time.Time { return clock }
	_, _ = m2.Write([]byte("frame=120\nout_time_us=5000000\ntotal_size=1024\nprogress=continue\n"))
	clock = clock.Add(3 * time.Minute)
	if !m2.checkStall() {
		t.Fatal("expected stall at exact stallTimeout")
	}
}
