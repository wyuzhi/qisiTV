package playback

import (
	"bytes"
	"context"
	"encoding/binary"
	"os"
	"path/filepath"
	"testing"

	"infinite-canvas/backend/internal/mediatools"
)

func buildTestWAV(sampleRate, numSamples int) []byte {
	dataSize := numSamples * 2
	var buf bytes.Buffer
	buf.WriteString("RIFF")
	_ = binary.Write(&buf, binary.LittleEndian, uint32(36+dataSize))
	buf.WriteString("WAVE")
	buf.WriteString("fmt ")
	_ = binary.Write(&buf, binary.LittleEndian, uint32(16))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(1))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(1))
	_ = binary.Write(&buf, binary.LittleEndian, uint32(sampleRate))
	_ = binary.Write(&buf, binary.LittleEndian, uint32(sampleRate*2))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(2))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(16))
	buf.WriteString("data")
	_ = binary.Write(&buf, binary.LittleEndian, uint32(dataSize))
	buf.Write(make([]byte, dataSize))
	return buf.Bytes()
}

func TestProbeGeneratedAudioDurationMs(t *testing.T) {
	if _, err := mediatools.ResolveFFprobe(); err != nil {
		t.Skipf("ffprobe unavailable: %v", err)
	}
	wavBytes := buildTestWAV(16000, 16000)
	wavPath := filepath.Join(t.TempDir(), "one-second.wav")
	if err := os.WriteFile(wavPath, wavBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	ms := ProbeAudioFileDurationMs(context.Background(), wavPath)
	if ms < 900 || ms > 1100 {
		t.Fatalf("ProbeAudioFileDurationMs = %d, want ~1000", ms)
	}
	ms2 := ProbeGeneratedAudioDurationMs(wavBytes, "wav")
	if ms2 != ms {
		t.Fatalf("ProbeGeneratedAudioDurationMs = %d, want %d", ms2, ms)
	}
}
