package mediatools

import (
	"context"
	"os/exec"
	"path/filepath"
	"testing"
)

func createTestVideo(t *testing.T, dir, name string, width, height int, durationSec string, withAudio bool, extraOutputArgs ...string) string {
	t.Helper()
	ffmpegBin, err := ResolveFFmpeg()
	if err != nil {
		t.Skipf("native ffmpeg unavailable: %v", err)
	}
	outPath := filepath.Join(dir, name)
	args := []string{
		"-nostdin", "-hide_banner", "-loglevel", "error", "-y",
		"-f", "lavfi", "-i", "testsrc2=size=" + itoa(width) + "x" + itoa(height) + ":rate=24:duration=" + durationSec,
	}
	if withAudio {
		args = append(args, "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration="+durationSec)
	}
	if width%2 != 0 || height%2 != 0 {
		// Encode odd-dimension test fixtures with mpeg4 (supports odd frames in MP4)
		// so TrimVideoSegments can exercise odd-dimension input scaling into H.264.
		args = append(args, "-c:v", "mpeg4", "-pix_fmt", "yuv420p")
	} else {
		args = append(args, PreferredH264VideoArgs(ffmpegBin, "ultrafast", "28", "2M", "4M")...)
	}
	if withAudio {
		args = append(args, "-c:a", "aac", "-shortest")
	} else {
		args = append(args, "-an")
	}
	args = append(args, extraOutputArgs...)
	args = append(args, outPath)
	if out, err := exec.Command(ffmpegBin, args...).CombinedOutput(); err != nil {
		t.Fatalf("createTestVideo(%s) failed: %v\n%s", name, err, string(out))
	}
	return outPath
}

func itoa(v int) string {
	if v == 0 {
		return "0"
	}
	var digits [20]byte
	i := len(digits)
	for v > 0 {
		i--
		digits[i] = byte('0' + v%10)
		v /= 10
	}
	return string(digits[i:])
}

func TestCropVideoNativeFFmpeg(t *testing.T) {
	if _, err := ResolveFFmpeg(); err != nil {
		t.Skip("native ffmpeg unavailable")
	}
	dir := t.TempDir()
	src := createTestVideo(t, dir, "src.mp4", 320, 240, "1.5", true)

	outDir := filepath.Join(dir, "crop-out")
	derived, err := CropVideo(context.Background(), src, outDir, VideoCropRect{X: 40, Y: 20, Width: 161, Height: 121})
	if err != nil {
		t.Fatalf("CropVideo failed: %v", err)
	}
	// Odd dimensions must clamp cleanly to even H.264-compatible dimensions.
	if derived.Width != 160 || derived.Height != 120 {
		t.Fatalf("got dimensions %dx%d, want 160x120", derived.Width, derived.Height)
	}
	facts, err := ProbeLocal(context.Background(), derived.Path)
	if err != nil {
		t.Fatalf("ProbeLocal cropped output failed: %v", err)
	}
	if !facts.HasVideo || !facts.HasAudio {
		t.Fatalf("expected video+audio in cropped output, got hasVideo=%v hasAudio=%v", facts.HasVideo, facts.HasAudio)
	}
}

func createRotatedTestVideo(t *testing.T, dir, name string, codedWidth, codedHeight int, durationSec string, rotationDeg string) string {
	t.Helper()
	ffmpegBin, err := ResolveFFmpeg()
	if err != nil {
		t.Skipf("native ffmpeg unavailable: %v", err)
	}
	base := createTestVideo(t, dir, "base-"+name, codedWidth, codedHeight, durationSec, false)
	outPath := filepath.Join(dir, name)
	if out, err := exec.Command(ffmpegBin,
		"-nostdin", "-hide_banner", "-loglevel", "error", "-y",
		"-display_rotation:v:0", rotationDeg,
		"-i", base,
		"-c", "copy",
		outPath,
	).CombinedOutput(); err != nil {
		t.Fatalf("createRotatedTestVideo(%s) failed: %v\n%s", name, err, string(out))
	}
	return outPath
}

func TestCropVideoRotatedDisplayDimensions(t *testing.T) {
	if _, err := ResolveFFmpeg(); err != nil {
		t.Skip("native ffmpeg unavailable")
	}
	dir := t.TempDir()
	// Coded 320x180 with 90-degree display matrix rotation -> display dimensions 180x320.
	rotated := createRotatedTestVideo(t, dir, "portrait-rot90.mp4", 320, 180, "1.0", "90")
	facts, err := ProbeLocal(context.Background(), rotated)
	if err != nil {
		t.Fatalf("ProbeLocal rotated failed: %v", err)
	}
	dispW, dispH := displayDimensions(facts)
	if dispW != 180 || dispH != 320 {
		t.Fatalf("expected rotated display dimensions 180x320, got %dx%d (rotation=%d)", dispW, dispH, facts.Rotation)
	}

	// Crop the lower half of the 180x320 vertical display (y=200 > coded height 180).
	derived, err := CropVideo(context.Background(), rotated, filepath.Join(dir, "crop-rot"), VideoCropRect{X: 10, Y: 200, Width: 120, Height: 100})
	if err != nil {
		t.Fatalf("CropVideo on rotated vertical video failed: %v", err)
	}
	if derived.Width != 120 || derived.Height != 100 {
		t.Fatalf("got rotated crop dimensions %dx%d, want 120x100", derived.Width, derived.Height)
	}
}

func TestTrimVideoSegmentsNativeFFmpeg(t *testing.T) {
	if _, err := ResolveFFmpeg(); err != nil {
		t.Skip("native ffmpeg unavailable")
	}
	dir := t.TempDir()
	src := createTestVideo(t, dir, "src.mp4", 320, 180, "3.0", true)

	outDir := filepath.Join(dir, "trim-out")
	outputs, sourceDur, err := TrimVideoSegments(context.Background(), src, outDir, []VideoTrimRange{
		{StartMs: 250, EndMs: 1250},
		{StartMs: 1500, EndMs: 2600},
	})
	if err != nil {
		t.Fatalf("TrimVideoSegments failed: %v", err)
	}
	if sourceDur < 2500 {
		t.Fatalf("unexpected sourceDurationMs=%d", sourceDur)
	}
	if len(outputs) != 2 {
		t.Fatalf("got %d outputs, want 2", len(outputs))
	}
	for i, item := range outputs {
		if item.Width != 320 || item.Height != 180 {
			t.Fatalf("segment %d dimensions=%dx%d, want 320x180", i, item.Width, item.Height)
		}
		if item.DurationMs < 700 || item.DurationMs > 1600 {
			t.Fatalf("segment %d durationMs=%d out of expected bounds", i, item.DurationMs)
		}
	}

	if _, _, err := TrimVideoSegments(context.Background(), src, outDir, []VideoTrimRange{{StartMs: 1000, EndMs: 1000}}); err == nil {
		t.Fatalf("expected invalid zero-length range to fail")
	}
}

func TestTrimVideoSegmentsOddDimensions(t *testing.T) {
	if _, err := ResolveFFmpeg(); err != nil {
		t.Skip("native ffmpeg unavailable")
	}
	dir := t.TempDir()
	oddSrc := createTestVideo(t, dir, "odd.mp4", 321, 181, "1.5", false)

	outputs, _, err := TrimVideoSegments(context.Background(), oddSrc, filepath.Join(dir, "trim-odd"), []VideoTrimRange{
		{StartMs: 0, EndMs: 1000},
	})
	if err != nil {
		t.Fatalf("TrimVideoSegments on odd dimensions failed: %v", err)
	}
	if len(outputs) != 1 || outputs[0].Width != 320 || outputs[0].Height != 180 {
		t.Fatalf("unexpected odd-dimension trim output: %+v", outputs)
	}
}

func TestMergeVideosNormalizedAndRotated(t *testing.T) {
	if _, err := ResolveFFmpeg(); err != nil {
		t.Skip("native ffmpeg unavailable")
	}
	dir := t.TempDir()
	clipA := createTestVideo(t, dir, "a.mp4", 320, 180, "1.0", true)
	clipB := createTestVideo(t, dir, "b.mp4", 320, 180, "1.0", true)
	clipSilentDiffSize := createTestVideo(t, dir, "c.mp4", 180, 320, "1.0", false)

	// 1) Same-size clips merge cleanly through normalized filter_complex.
	sameOut, err := MergeVideos(context.Background(), []string{clipA, clipB}, filepath.Join(dir, "merge-same"))
	if err != nil {
		t.Fatalf("MergeVideos (identical) failed: %v", err)
	}
	if sameOut.Width != 320 || sameOut.Height != 180 {
		t.Fatalf("merged identical dimensions=%dx%d, want 320x180", sameOut.Width, sameOut.Height)
	}
	if sameOut.DurationMs < 1700 || sameOut.DurationMs > 2600 {
		t.Fatalf("merged identical durationMs=%d out of expected bounds", sameOut.DurationMs)
	}

	// 2) Mixed resolution + mixed audio/silent normalizes audio and canvas cleanly.
	mixedOut, err := MergeVideos(context.Background(), []string{clipA, clipSilentDiffSize}, filepath.Join(dir, "merge-mixed"))
	if err != nil {
		t.Fatalf("MergeVideos (mixed) failed: %v", err)
	}
	if mixedOut.Width != 320 || mixedOut.Height != 180 {
		t.Fatalf("merged mixed dimensions=%dx%d, want 320x180", mixedOut.Width, mixedOut.Height)
	}
	facts, err := ProbeLocal(context.Background(), mixedOut.Path)
	if err != nil {
		t.Fatalf("ProbeLocal merged mixed failed: %v", err)
	}
	if !facts.HasVideo || !facts.HasAudio {
		t.Fatalf("expected video+audio in merged mixed output, got hasVideo=%v hasAudio=%v", facts.HasVideo, facts.HasAudio)
	}
	if mixedOut.DurationMs < 1700 || mixedOut.DurationMs > 2600 {
		t.Fatalf("merged mixed durationMs=%d out of expected bounds", mixedOut.DurationMs)
	}

	// 3) Rotated vertical first clip preserves portrait display dimensions (180x320).
	rotated := createRotatedTestVideo(t, dir, "rot90.mp4", 320, 180, "1.0", "90")
	rotMerged, err := MergeVideos(context.Background(), []string{rotated, clipSilentDiffSize}, filepath.Join(dir, "merge-rot"))
	if err != nil {
		t.Fatalf("MergeVideos (rotated) failed: %v", err)
	}
	if rotMerged.Width != 180 || rotMerged.Height != 320 {
		t.Fatalf("merged rotated dimensions=%dx%d, want 180x320", rotMerged.Width, rotMerged.Height)
	}
	encoded, err := ProbeLocal(context.Background(), rotMerged.Path)
	if err != nil || encoded.Width != 180 || encoded.Height != 320 || encoded.Rotation != 0 {
		t.Fatalf("expected portrait pixels with no second rotation, got %+v: %v", encoded, err)
	}
}
