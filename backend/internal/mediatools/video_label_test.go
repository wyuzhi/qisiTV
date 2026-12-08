package mediatools

import (
	"context"
	"image/png"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestNormalizeVideoLabelOptionsValidationAndDefaults(t *testing.T) {
	defaults, err := NormalizeVideoLabelOptions(VideoLabelOptions{})
	if err != nil {
		t.Fatalf("default options failed: %v", err)
	}
	if defaults.Text != "AI生成" || defaults.Position != "top-right" || defaults.Style != "pill" || defaults.Opacity != 0.78 || defaults.Scale != "sm" {
		t.Fatalf("unexpected defaults: %+v", defaults)
	}

	custom, err := NormalizeVideoLabelOptions(VideoLabelOptions{
		Text:     "  AI辅助制作  ",
		Position: "BOTTOM-LEFT",
		Style:    "MINIMAL",
		Opacity:  0.65,
		Scale:    "LG",
	})
	if err != nil {
		t.Fatalf("custom options failed: %v", err)
	}
	if custom.Text != "AI辅助制作" || custom.Position != "bottom-left" || custom.Style != "minimal" || custom.Opacity != 0.65 || custom.Scale != "lg" {
		t.Fatalf("unexpected custom normalized: %+v", custom)
	}

	rejectCases := []struct {
		name string
		opts VideoLabelOptions
	}{
		{"spaces only", VideoLabelOptions{Text: "   "}},
		{"newline", VideoLabelOptions{Text: "AI\n生成"}},
		{"carriage return", VideoLabelOptions{Text: "AI\r生成"}},
		{"control char", VideoLabelOptions{Text: "AI\t生成"}},
		{"too long 41 runes", VideoLabelOptions{Text: strings.Repeat("微", 41)}},
		{"bad position", VideoLabelOptions{Position: "center"}},
		{"bad style", VideoLabelOptions{Style: "neon"}},
		{"low opacity", VideoLabelOptions{Opacity: 0.1}},
		{"high opacity", VideoLabelOptions{Opacity: 1.2}},
		{"nan opacity", VideoLabelOptions{Opacity: math.NaN()}},
		{"bad scale", VideoLabelOptions{Scale: "xl"}},
	}
	for _, tc := range rejectCases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := NormalizeVideoLabelOptions(tc.opts); err == nil {
				t.Fatalf("expected error for %+v", tc.opts)
			}
		})
	}

	exact40, err := NormalizeVideoLabelOptions(VideoLabelOptions{Text: strings.Repeat("剧", 40)})
	if err != nil || exact40.Text != strings.Repeat("剧", 40) {
		t.Fatalf("40-rune text must be accepted: %+v %v", exact40, err)
	}
}

func TestBuildVideoLabelASS(t *testing.T) {
	ass := buildVideoLabelASS(1080, 1920, 0, VideoLabelOptions{
		Text:     "AI生成 {v1}\\N",
		Position: "top-right",
		Style:    "pill",
		Opacity:  0.78,
		Scale:    "sm",
	})
	for _, want := range []string{
		"PlayResX: 1080",
		"PlayResY: 1920",
		",3,",          // BorderStyle=3
		",9,",          // Alignment=9 (top-right)
		"9:59:59.00",   // minimum end time when duration is unknown/short
		"AI生成 ｛v1｝", // fullwidth braces prevent libass tag parsing
	} {
		if !strings.Contains(ass, want) {
			t.Fatalf("ASS missing %q:\n%s", want, ass)
		}
	}
	minimal := buildVideoLabelASS(1280, 720, 8000, VideoLabelOptions{
		Text:     "AI创作",
		Position: "bottom-left",
		Style:    "minimal",
		Opacity:  0.9,
		Scale:    "md",
	})
	if !strings.Contains(minimal, ",1,") {
		t.Fatalf("minimal ASS missing BorderStyle=1 / Alignment=1:\n%s", minimal)
	}
}

func TestAddVideoLabelWithSpecialCharsWorkDir(t *testing.T) {
	ffmpegBin := requireNativeFFmpeg(t)
	baseDir := t.TempDir()
	// Windows NTFS forbids ':' outside drive letters, where t.TempDir() already provides "C:\...".
	sep := ":"
	if runtime.GOOS == "windows" {
		sep = " "
	}
	srcDir := filepath.Join(baseDir, "src"+sep+"1 [clip]")
	outDir := filepath.Join(baseDir, "dir"+sep+"1 [test]")
	if err := os.MkdirAll(srcDir, 0o755); err != nil {
		t.Fatal(err)
	}
	srcPath := filepath.Join(srcDir, "input"+sep+"1 [raw].mp4")
	cmd := exec.Command(ffmpegBin, "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
		"-f", "lavfi", "-i", "color=c=#102040:s=320x240:r=12:d=0.6",
		"-c:v", "libx264", "-pix_fmt", "yuv420p", "-an",
		srcPath,
	)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("create fixture video: %v\n%s", err, out)
	}

	derived, err := AddVideoLabel(context.Background(), srcPath, outDir, VideoLabelOptions{
		Text:     "AI生成 {测试}",
		Position: "top-right",
		Style:    "pill",
		Opacity:  0.85,
		Scale:    "md",
	})
	if err != nil {
		t.Fatalf("AddVideoLabel in special-chars dir failed: %v", err)
	}
	if derived.Width != 320 || derived.Height != 240 || derived.DurationMs <= 0 || derived.Size <= 0 {
		t.Fatalf("unexpected derived metadata: %+v", derived)
	}
	srcFrames, err := ExtractVideoFrames(context.Background(), srcPath, filepath.Join(baseDir, "src-frame"), "first", nil)
	if err != nil || len(srcFrames.Frames) != 1 {
		t.Fatalf("extract src frame: %+v %v", srcFrames, err)
	}
	outFrames, err := ExtractVideoFrames(context.Background(), derived.Path, filepath.Join(baseDir, "out-frame"), "first", nil)
	if err != nil || len(outFrames.Frames) != 1 {
		t.Fatalf("extract out frame: %+v %v", outFrames, err)
	}
	if diffs := countQuadrantPixelDiffs(t, srcFrames.Frames[0].Path, outFrames.Frames[0].Path, "top-right"); diffs < 25 {
		t.Fatalf("expected visible badge in top-right quadrant for special-chars workDir, got %d diffs", diffs)
	}
}

func TestAddVideoLabelHandlesRotatedVerticalVideo(t *testing.T) {
	ffmpegBin := requireNativeFFmpeg(t)
	dir := t.TempDir()
	srcPath := filepath.Join(dir, "rotated-vertical.mp4")

	// Coded 320x180 tagged with display_rotation=90 -> FFmpeg auto-rotates display output to 180x320.
	rawPath := filepath.Join(dir, "raw-320x180.mp4")
	cmdRaw := exec.Command(ffmpegBin, "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
		"-f", "lavfi", "-i", "color=c=#102040:s=320x180:r=12:d=0.6",
		"-c:v", "libx264", "-pix_fmt", "yuv420p", "-an",
		rawPath,
	)
	if out, err := cmdRaw.CombinedOutput(); err != nil {
		t.Fatalf("create raw fixture: %v\n%s", err, out)
	}
	if out, err := exec.Command(ffmpegBin, "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
		"-display_rotation:v:0", "90", "-i", rawPath, "-c", "copy", srcPath,
	).CombinedOutput(); err != nil {
		if legacyOut, legacyErr := exec.Command(ffmpegBin, "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
			"-i", rawPath, "-c", "copy", "-metadata:s:v:0", "rotate=90", srcPath,
		).CombinedOutput(); legacyErr != nil {
			t.Fatalf("tag display rotation: %v (%s) / legacy: %v (%s)", err, out, legacyErr, legacyOut)
		}
	}
	srcFacts, err := ProbeLocal(context.Background(), srcPath)
	if err != nil {
		t.Fatalf("probe rotated fixture: %v", err)
	}
	dispW, dispH := srcFacts.DisplayDimensions()
	if dispW != 180 || dispH != 320 {
		t.Fatalf("expected rotated display dimensions 180x320, got %dx%d (raw=%dx%d rot=%d)", dispW, dispH, srcFacts.Width, srcFacts.Height, srcFacts.Rotation)
	}

	derived, err := AddVideoLabel(context.Background(), srcPath, filepath.Join(dir, "out-rot"), VideoLabelOptions{
		Text:     "AI生成",
		Position: "top-right",
		Style:    "pill",
		Opacity:  0.88,
		Scale:    "md",
	})
	if err != nil {
		t.Fatalf("AddVideoLabel on rotated video failed: %v", err)
	}
	if derived.Width != 180 || derived.Height != 320 || derived.DurationMs <= 0 {
		t.Fatalf("expected labeled rotated output 180x320, got %+v", derived)
	}

	srcFrames, err := ExtractVideoFrames(context.Background(), srcPath, filepath.Join(dir, "src-rot-frame"), "first", nil)
	if err != nil || len(srcFrames.Frames) != 1 {
		t.Fatalf("extract src rotated frame: %+v %v", srcFrames, err)
	}
	outFrames, err := ExtractVideoFrames(context.Background(), derived.Path, filepath.Join(dir, "out-rot-frame"), "first", nil)
	if err != nil || len(outFrames.Frames) != 1 {
		t.Fatalf("extract out rotated frame: %+v %v", outFrames, err)
	}
	if outFrames.Frames[0].Width != 180 || outFrames.Frames[0].Height != 320 {
		t.Fatalf("unexpected rotated output frame dims: %+v", outFrames.Frames[0])
	}
	targetDiffs := countQuadrantPixelDiffs(t, srcFrames.Frames[0].Path, outFrames.Frames[0].Path, "top-right")
	oppositeDiffs := countQuadrantPixelDiffs(t, srcFrames.Frames[0].Path, outFrames.Frames[0].Path, "bottom-left")
	if targetDiffs < 20 {
		t.Fatalf("expected visible badge pixels in rotated top-right quadrant, only %d pixels changed", targetDiffs)
	}
	if oppositeDiffs > 5 {
		t.Fatalf("unexpected pixel changes in rotated bottom-left quadrant: %d", oppositeDiffs)
	}
}

func TestAddVideoLabelBurnsVisibleBadgeIntoTargetCorner(t *testing.T) {
	ffmpegBin := requireNativeFFmpeg(t)
	dir := t.TempDir()
	srcPath := filepath.Join(dir, "solid-blue.mp4")

	// Solid dark-blue 320x240 video with AAC audio so both overlay and audio copy are exercised.
	cmd := exec.Command(ffmpegBin, "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
		"-f", "lavfi", "-i", "color=c=#102040:s=320x240:r=12:d=1.0",
		"-f", "lavfi", "-i", "sine=frequency=440:duration=1.0",
		"-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
		srcPath,
	)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("create fixture video: %v\n%s", err, out)
	}

	// Test top-right pill (default) and bottom-left minimal
	cases := []struct {
		name         string
		opts         VideoLabelOptions
		checkQuadrant string
	}{
		{
			name:          "default_top_right_pill",
			opts:          VideoLabelOptions{Text: "AI生成", Position: "top-right", Style: "pill", Opacity: 0.85, Scale: "md"},
			checkQuadrant: "top-right",
		},
		{
			name:          "bottom_left_minimal",
			opts:          VideoLabelOptions{Text: "AI辅助制作", Position: "bottom-left", Style: "minimal", Opacity: 0.9, Scale: "md"},
			checkQuadrant: "bottom-left",
		},
	}

	// Extract reference source frame to compare corner pixel changes.
	srcFrames, err := ExtractVideoFrames(context.Background(), srcPath, filepath.Join(dir, "src-frame"), "first", nil)
	if err != nil || len(srcFrames.Frames) != 1 {
		t.Fatalf("extract src frame: %+v %v", srcFrames, err)
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			outDir := filepath.Join(dir, "out-"+tc.name)
			derived, err := AddVideoLabel(context.Background(), srcPath, outDir, tc.opts)
			if err != nil {
				t.Fatalf("AddVideoLabel failed: %v", err)
			}
			if derived.Mime != "video/mp4" || derived.Width != 320 || derived.Height != 240 || derived.DurationMs <= 0 || derived.Size <= 0 {
				t.Fatalf("unexpected derived metadata: %+v", derived)
			}
			probed, err := ProbeLocal(context.Background(), derived.Path)
			if err != nil || !probed.HasVideo || !probed.HasAudio || probed.Width != 320 || probed.Height != 240 || probed.DurationMs <= 0 {
				t.Fatalf("probed labeled video invalid: %+v err=%v", probed, err)
			}

			outFrames, err := ExtractVideoFrames(context.Background(), derived.Path, filepath.Join(dir, "frame-"+tc.name), "first", nil)
			if err != nil || len(outFrames.Frames) != 1 {
				t.Fatalf("extract labeled frame: %+v %v", outFrames, err)
			}
			changedTarget := countQuadrantPixelDiffs(t, srcFrames.Frames[0].Path, outFrames.Frames[0].Path, tc.checkQuadrant)
			opposite := "bottom-left"
			if tc.checkQuadrant == "bottom-left" {
				opposite = "top-right"
			}
			changedOpposite := countQuadrantPixelDiffs(t, srcFrames.Frames[0].Path, outFrames.Frames[0].Path, opposite)
			if changedTarget < 25 {
				t.Fatalf("expected visible badge pixels in %s quadrant, only %d pixels changed", tc.checkQuadrant, changedTarget)
			}
			if changedOpposite > 5 {
				t.Fatalf("unexpected pixel changes in opposite %s quadrant: %d", opposite, changedOpposite)
			}
		})
	}
}

func countQuadrantPixelDiffs(t *testing.T, pathA, pathB, quadrant string) int {
	t.Helper()
	openPNG := func(p string) (imgOut [][][3]uint8, w, h int) {
		f, err := os.Open(p)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		img, err := png.Decode(f)
		if err != nil {
			t.Fatal(err)
		}
		b := img.Bounds()
		w, h = b.Dx(), b.Dy()
		grid := make([][][3]uint8, h)
		for y := 0; y < h; y++ {
			grid[y] = make([][3]uint8, w)
			for x := 0; x < w; x++ {
				r, g, bl, _ := img.At(b.Min.X+x, b.Min.Y+y).RGBA()
				grid[y][x] = [3]uint8{uint8(r >> 8), uint8(g >> 8), uint8(bl >> 8)}
			}
		}
		return grid, w, h
	}
	a, wa, ha := openPNG(pathA)
	b, wb, hb := openPNG(pathB)
	if wa != wb || ha != hb {
		t.Fatalf("dimension mismatch: %dx%d vs %dx%d", wa, ha, wb, hb)
	}
	x0, x1 := 0, wa/2
	y0, y1 := 0, ha/2
	switch quadrant {
	case "top-right":
		x0, x1 = wa/2, wa
		y0, y1 = 0, ha/2
	case "bottom-left":
		x0, x1 = 0, wa/2
		y0, y1 = ha/2, ha
	case "bottom-right":
		x0, x1 = wa/2, wa
		y0, y1 = ha/2, ha
	}
	diffs := 0
	for y := y0; y < y1; y++ {
		for x := x0; x < x1; x++ {
			dr := int(a[y][x][0]) - int(b[y][x][0])
			dg := int(a[y][x][1]) - int(b[y][x][1])
			db := int(a[y][x][2]) - int(b[y][x][2])
			if dr < 0 {
				dr = -dr
			}
			if dg < 0 {
				dg = -dg
			}
			if db < 0 {
				db = -db
			}
			if dr+dg+db > 36 {
				diffs++
			}
		}
	}
	return diffs
}
