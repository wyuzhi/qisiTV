package playback

import (
	"context"
	"os"
	"strings"

	"infinite-canvas/backend/internal/mediatools"
)

// ProbeAudioFileDurationMs returns the duration of a local audio file in
// milliseconds using the desktop-managed ffprobe binary, or 0 when unavailable.
func ProbeAudioFileDurationMs(ctx context.Context, path string) int64 {
	if strings.TrimSpace(path) == "" {
		return 0
	}
	if ctx == nil {
		ctx = context.Background()
	}
	facts, err := mediatools.ProbeLocal(ctx, path)
	if err != nil || facts.DurationMs <= 0 {
		return 0
	}
	return facts.DurationMs
}

// ProbeGeneratedAudioDurationMs probes in-memory audio bytes (e.g. data: URL
// payloads) via a short-lived temp file so persisted audio resources always
// record accurate durationMs instead of falling back to timeline defaults.
func ProbeGeneratedAudioDurationMs(data []byte, ext string) int64 {
	if len(data) == 0 {
		return 0
	}
	cleanExt := strings.TrimLeft(strings.TrimSpace(ext), ".")
	if cleanExt == "" {
		cleanExt = "mp3"
	}
	tmp, err := os.CreateTemp("", "beeftv-probe-audio-*."+cleanExt)
	if err != nil {
		return 0
	}
	path := tmp.Name()
	defer os.Remove(path)
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return 0
	}
	if err := tmp.Close(); err != nil {
		return 0
	}
	return ProbeAudioFileDurationMs(context.Background(), path)
}
