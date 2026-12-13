package beeftv

import (
	"bytes"
	"context"
	"encoding/binary"
	"os"
	"os/exec"
	"testing"

	"infinite-canvas/backend/internal/mediatools"
)

func TestNormalizeReferenceMimeAudioAliasesAndDetection(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"audio/mp3", "audio/mpeg"},
		{"audio/x-mpeg", "audio/mpeg"},
		{"audio/x-wav", "audio/wav"},
		{"audio/wave", "audio/wav"},
		{"application/ogg", "audio/ogg"},
		{"audio/x-opus+ogg", "audio/ogg"},
		{"audio/x-m4a", "audio/mp4"},
		{"audio/m4a", "audio/mp4"},
		{"audio/x-flac", "audio/flac"},
		{"audio/x-aac", "audio/aac"},
		{"video/webm", "audio/webm"},
		{"video/mp4", "audio/mp4"},
	}
	for _, tc := range cases {
		if got := normalizeReferenceMime("audio", tc.in); got != tc.want {
			t.Fatalf("normalizeReferenceMime(audio, %q) = %q, want %q", tc.in, got, tc.want)
		}
	}
	ebmlHeader := []byte{0x1A, 0x45, 0xDF, 0xA3, 0x9F, 0x42, 0x86, 0x81, 0x01}
	if got := detectMediaContentType(ebmlHeader); got != "video/webm" {
		t.Fatalf("detectMediaContentType(EBML) = %q, want video/webm so webm video uploads never regress", got)
	}
	if got := normalizeReferenceMime("video", detectMediaContentType(ebmlHeader)); got != "video/webm" {
		t.Fatalf("normalizeReferenceMime(video, EBML) = %q, want video/webm", got)
	}
	if got := normalizeReferenceMime("audio", detectMediaContentType(ebmlHeader)); got != "audio/webm" {
		t.Fatalf("normalizeReferenceMime(audio, EBML) = %q, want audio/webm", got)
	}
	if got := detectMediaContentType([]byte("OggS\x00\x02rest")); got != "audio/ogg" {
		t.Fatalf("detectMediaContentType(OggS) = %q, want audio/ogg", got)
	}
	if got := detectMediaContentType([]byte("fLaC\x00\x00\x00\x22")); got != "audio/flac" {
		t.Fatalf("detectMediaContentType(fLaC) = %q, want audio/flac", got)
	}
	if got := detectMediaContentType([]byte{0x00, 0x00, 0x00, 0x18, 'f', 't', 'y', 'p', 'M', '4', 'A', ' '}); got != "audio/mp4" {
		t.Fatalf("detectMediaContentType(M4A) = %q, want audio/mp4", got)
	}
}

func makeSilentPCM16WAV(sampleRate, channels, numFrames int) []byte {
	blockAlign := channels * 2
	dataSize := numFrames * blockAlign
	var buf bytes.Buffer
	buf.WriteString("RIFF")
	_ = binary.Write(&buf, binary.LittleEndian, uint32(36+dataSize))
	buf.WriteString("WAVE")
	buf.WriteString("fmt ")
	_ = binary.Write(&buf, binary.LittleEndian, uint32(16))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(1)) // PCM
	_ = binary.Write(&buf, binary.LittleEndian, uint16(channels))
	_ = binary.Write(&buf, binary.LittleEndian, uint32(sampleRate))
	_ = binary.Write(&buf, binary.LittleEndian, uint32(sampleRate*blockAlign))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(blockAlign))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(16))
	buf.WriteString("data")
	_ = binary.Write(&buf, binary.LittleEndian, uint32(dataSize))
	buf.Write(make([]byte, dataSize))
	return buf.Bytes()
}

func TestTranscodeAudioReferencePreservesStereoSampleRateInLosslessWav(t *testing.T) {
	ffmpeg, err := mediatools.ResolveFFmpeg()
	if err != nil {
		t.Skipf("ffmpeg unavailable: %v", err)
	}
	dir := t.TempDir()
	wavIn := dir + "/in.wav"
	flacIn := dir + "/in.flac"
	if err := os.WriteFile(wavIn, makeSilentPCM16WAV(48000, 2, 12000), 0o600); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command(ffmpeg, "-y", "-v", "error", "-i", wavIn, flacIn).CombinedOutput(); err != nil {
		t.Fatalf("encode flac fixture failed: %v (%s)", err, out)
	}
	flacBytes, err := os.ReadFile(flacIn)
	if err != nil {
		t.Fatal(err)
	}
	converted, mime, err := transcodeAudioReference(context.Background(), bytes.NewReader(flacBytes), int64(len(flacBytes)))
	if err != nil {
		t.Fatalf("transcodeAudioReference failed: %v", err)
	}
	if mime != "audio/wav" {
		t.Fatalf("mime = %q, want audio/wav", mime)
	}
	if len(converted) < 36 || string(converted[:4]) != "RIFF" || string(converted[8:12]) != "WAVE" {
		t.Fatalf("expected valid RIFF/WAVE output, got %d bytes", len(converted))
	}
	// Verify WAV fmt chunk preserves 2 channels and 48000 Hz sample rate.
	fmtIdx := bytes.Index(converted, []byte("fmt "))
	if fmtIdx < 0 || fmtIdx+20 > len(converted) {
		t.Fatalf("missing fmt chunk in converted wav")
	}
	channels := binary.LittleEndian.Uint16(converted[fmtIdx+10 : fmtIdx+12])
	sampleRate := binary.LittleEndian.Uint32(converted[fmtIdx+12 : fmtIdx+16])
	if channels != 2 || sampleRate != 48000 {
		t.Fatalf("transcoded wav degraded audio: channels=%d sampleRate=%d, want 2 & 48000", channels, sampleRate)
	}
}
