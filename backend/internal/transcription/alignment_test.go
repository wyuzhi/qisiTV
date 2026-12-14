package transcription

import (
	"bytes"
	"context"
	"encoding/binary"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func firstAudibleSampleTimeSec(t *testing.T, wavPath string) float64 {
	t.Helper()
	raw, err := os.ReadFile(wavPath)
	if err != nil {
		t.Fatalf("read wav: %v", err)
	}
	// Locate RIFF "data" chunk.
	idx := bytes.Index(raw, []byte("data"))
	if idx < 0 || idx+8 > len(raw) {
		t.Fatalf("wav missing data chunk")
	}
	pcm := raw[idx+8:]
	const sampleRate = 16000.0
	for i := 0; i+1 < len(pcm); i += 2 {
		sample := int16(binary.LittleEndian.Uint16(pcm[i : i+2]))
		if sample > 200 || sample < -200 {
			return float64(i/2) / sampleRate
		}
	}
	return -1
}

func TestPrepareWAVPreservesDelayedAudioStartOffset(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("ffmpeg required")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	dir := t.TempDir()
	src := filepath.Join(dir, "delayed-audio.mp4")
	// Video starts at 0.0s (4s), audio tone starts at 1.0s (2s).
	cmd := exec.CommandContext(ctx, "ffmpeg", "-v", "error", "-y",
		"-f", "lavfi", "-i", "color=c=black:s=160x90:r=24:d=4",
		"-itsoffset", "1.0",
		"-f", "lavfi", "-i", "sine=frequency=440:duration=2",
		"-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", src)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("fixture: %v %s", err, out)
	}
	data, err := os.ReadFile(src)
	if err != nil {
		t.Fatal(err)
	}
	wavPath, cleanup, err := PrepareWAV(ctx, bytes.NewReader(data), "video/mp4")
	if cleanup != nil {
		defer cleanup()
	}
	if err != nil {
		t.Fatalf("PrepareWAV: %v", err)
	}
	gotSec := firstAudibleSampleTimeSec(t, wavPath)
	if math.Abs(gotSec-1.0) > 0.12 {
		t.Fatalf("delayed audio first audible sample = %.3fs, want ~1.000s (offset stripped causes subtitle drift)", gotSec)
	}
}

func TestDecodeVerboseJSONTightensSegmentsWithWordTimestamps(t *testing.T) {
	// Whisper often reports a coarse segment starting at 0.0s through leading
	// silence and ending late into trailing silence while word timestamps track
	// actual speech (1.40s -> 3.10s).
	payload := []byte(`{
		"language": "zh",
		"segments": [
			{"start": 0.0, "end": 6.0, "text": "你好世界"}
		],
		"words": [
			{"word": "你好", "start": 1.40, "end": 2.00},
			{"word": "世界", "start": 2.15, "end": 3.10}
		]
	}`)
	tr, err := DecodeVerboseJSON(payload)
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(tr.Segments) != 1 {
		t.Fatalf("segments = %+v, want 1", tr.Segments)
	}
	if tr.Segments[0].StartMs != 1400 || tr.Segments[0].EndMs != 3100 {
		t.Fatalf("segment bounds = %d..%d, want tightened 1400..3100 from word timestamps", tr.Segments[0].StartMs, tr.Segments[0].EndMs)
	}
}

func TestDecodeVerboseJSONSplitsSegmentAcrossLongSpeechPauseUsingWords(t *testing.T) {
	// A single coarse Whisper segment spanning a 2-second silence gap between
	// two clauses should split along real word timestamps so subtitles track dialogue.
	payload := []byte(`{
		"language": "zh",
		"segments": [
			{"start": 0.0, "end": 9.0, "text": "第一句话。第二句话。"}
		],
		"words": [
			{"word": "第一句话。", "start": 0.50, "end": 2.00},
			{"word": "第二句话。", "start": 4.20, "end": 5.80}
		]
	}`)
	tr, err := DecodeVerboseJSON(payload)
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(tr.Segments) != 2 {
		t.Fatalf("segments = %+v, want 2 split across pause", tr.Segments)
	}
	if tr.Segments[0] != (Segment{StartMs: 500, EndMs: 2000, Text: "第一句话。"}) {
		t.Fatalf("seg0 = %+v, want 500..2000 第一句话。", tr.Segments[0])
	}
	if tr.Segments[1] != (Segment{StartMs: 4200, EndMs: 5800, Text: "第二句话。"}) {
		t.Fatalf("seg1 = %+v, want 4200..5800 第二句话。", tr.Segments[1])
	}
}

func TestDecodeVerboseJSONSynthesizesSegmentsWhenOnlyWordsReturned(t *testing.T) {
	payload := []byte(`{
		"language": "en",
		"segments": [],
		"words": [
			{"word": "Hello", "start": 0.80, "end": 1.20},
			{"word": "world.", "start": 1.25, "end": 1.80},
			{"word": "Next", "start": 3.00, "end": 3.40},
			{"word": "line.", "start": 3.45, "end": 3.90}
		]
	}`)
	tr, err := DecodeVerboseJSON(payload)
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(tr.Segments) != 2 {
		t.Fatalf("segments = %+v, want 2 synthesized from words", tr.Segments)
	}
	if tr.Segments[0].StartMs != 800 || tr.Segments[0].EndMs != 1800 {
		t.Fatalf("seg0 = %+v, want 800..1800", tr.Segments[0])
	}
	if tr.Segments[1].StartMs != 3000 || tr.Segments[1].EndMs != 3900 {
		t.Fatalf("seg1 = %+v, want 3000..3900", tr.Segments[1])
	}
}

func TestWhisperClientWordTimestampsFallbackOnUnsupportedError(t *testing.T) {
	var seenGranularities [][]string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseMultipartForm(4 << 20); err != nil {
			t.Fatalf("parse multipart: %v", err)
		}
		gran := append([]string(nil), r.MultipartForm.Value["timestamp_granularities[]"]...)
		seenGranularities = append(seenGranularities, gran)
		if len(gran) > 0 {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":{"message":"parameter unsupported for this model"}}`))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"language":"zh","segments":[{"start":1.0,"end":2.5,"text":"你好"}]}`))
	}))
	defer srv.Close()

	wavPath := filepath.Join(t.TempDir(), "sample.wav")
	if err := os.WriteFile(wavPath, []byte("RIFF0000WAVE"), 0o600); err != nil {
		t.Fatal(err)
	}
	client := &Client{
		BaseURL:        srv.URL,
		APIKey:         "test-key",
		Model:          "whisper-1",
		WordTimestamps: true,
		HTTP:           srv.Client(),
	}
	tr, err := client.Transcribe(context.Background(), wavPath, "zh")
	if err != nil {
		t.Fatalf("Transcribe fallback failed: %v", err)
	}
	if len(seenGranularities) != 2 {
		t.Fatalf("requests = %d, want 2 (initial with word granularity + fallback)", len(seenGranularities))
	}
	if !strings.Contains(strings.Join(seenGranularities[0], ","), "word") {
		t.Fatalf("first request granularities = %v, want word", seenGranularities[0])
	}
	if len(seenGranularities[1]) != 0 {
		t.Fatalf("fallback request granularities = %v, want empty", seenGranularities[1])
	}
	if len(tr.Segments) != 1 || tr.Segments[0].Text != "你好" {
		t.Fatalf("segments = %+v, want [你好]", tr.Segments)
	}
}

func TestDecodeVerboseJSONAdjacentSegmentsNeverStealNextFirstWord(t *testing.T) {
	// seg[0] ends at 3.0s and seg[1] starts immediately at 3.0s.
	// seg[0] has an intra-segment pause (0.5..1.2s, pause 0.9s, 2.1..2.9s),
	// and seg[1] begins with a short word "好" at 3.00..3.08s (within old +200ms tolerance).
	payload := []byte(`{
		"language": "zh",
		"segments": [
			{"start": 0.0, "end": 3.0, "text": "前半句，后半句。"},
			{"start": 3.0, "end": 5.0, "text": "好我们继续。"}
		],
		"words": [
			{"word": "前半句，", "start": 0.50, "end": 1.20},
			{"word": "后半句。", "start": 2.10, "end": 2.90},
			{"word": "好", "start": 3.00, "end": 3.08},
			{"word": "我们继续。", "start": 3.12, "end": 4.40}
		]
	}`)
	tr, err := DecodeVerboseJSON(payload)
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(tr.Segments) != 3 {
		t.Fatalf("segments = %+v, want 3 (2 split from seg0 + 1 from seg1)", tr.Segments)
	}
	if tr.Segments[0] != (Segment{StartMs: 500, EndMs: 1200, Text: "前半句，"}) {
		t.Fatalf("seg0 = %+v, want 500..1200 前半句，", tr.Segments[0])
	}
	if tr.Segments[1] != (Segment{StartMs: 2100, EndMs: 2900, Text: "后半句。"}) {
		t.Fatalf("seg1 = %+v, want 2100..2900 后半句。 (must not steal '好')", tr.Segments[1])
	}
	if tr.Segments[2] != (Segment{StartMs: 3000, EndMs: 4400, Text: "好我们继续。"}) {
		t.Fatalf("seg2 = %+v, want 3000..4400 好我们继续。", tr.Segments[2])
	}
}

func TestDecodeVerboseJSONLeadingMismatchDoesNotBreakWordCoverage(t *testing.T) {
	// Segment text starts with "1、" while Whisper word token has "一".
	payload := []byte(`{
		"language": "zh",
		"segments": [
			{"start": 0.0, "end": 5.0, "text": "1、你好世界"}
		],
		"words": [
			{"word": "一", "start": 0.80, "end": 1.00},
			{"word": "你好", "start": 1.10, "end": 1.70},
			{"word": "世界", "start": 1.80, "end": 2.50}
		]
	}`)
	tr, err := DecodeVerboseJSON(payload)
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(tr.Segments) != 1 {
		t.Fatalf("segments = %+v, want 1", tr.Segments)
	}
	if tr.Segments[0].StartMs != 800 || tr.Segments[0].EndMs != 2500 {
		t.Fatalf("bounds = %d..%d, want tightened 800..2500 despite leading mismatch", tr.Segments[0].StartMs, tr.Segments[0].EndMs)
	}
}

func TestDecodeVerboseJSONPreservesZeroDurationWordGroupAfterPauseSplit(t *testing.T) {
	// Whisper DTW can emit Start == End on short tokens; splitting across a pause must not drop them.
	payload := []byte(`{
		"language": "en",
		"segments": [
			{"start": 0.0, "end": 4.0, "text": "Hi world"}
		],
		"words": [
			{"word": "Hi", "start": 0.50, "end": 0.50},
			{"word": "world", "start": 2.00, "end": 2.80}
		]
	}`)
	tr, err := DecodeVerboseJSON(payload)
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(tr.Segments) != 2 {
		t.Fatalf("segments = %+v, want 2 (zero-duration 'Hi' preserved)", tr.Segments)
	}
	if tr.Segments[0] != (Segment{StartMs: 500, EndMs: 600, Text: "Hi"}) {
		t.Fatalf("seg0 = %+v, want 500..600 Hi", tr.Segments[0])
	}
	if tr.Segments[1] != (Segment{StartMs: 2000, EndMs: 2800, Text: "world"}) {
		t.Fatalf("seg1 = %+v, want 2000..2800 world", tr.Segments[1])
	}
}

func TestJoinTranscriptWordsAvoidsSpuriousPunctuationSpaces(t *testing.T) {
	got := joinTranscriptWords([]TranscriptWord{
		{Word: "don'"}, {Word: "t"}, {Word: "co-"}, {Word: "op"}, {Word: "("}, {Word: "3."}, {Word: "14"}, {Word: ")"},
	})
	if got != "don't co-op (3.14)" {
		t.Fatalf("joinTranscriptWords = %q, want %q", got, "don't co-op (3.14)")
	}
}

func TestAlignSegmentsDoesNotAdvanceWordCursorWhenMatchRejected(t *testing.T) {
	payload := []byte(`{
		"language": "zh",
		"segments": [
			{"start": 0.0, "end": 2.0, "text": "完全不匹配的旁白"},
			{"start": 2.0, "end": 4.0, "text": "下一句开始"}
		],
		"words": [
			{"word": "下一句", "start": 1.85, "end": 2.30},
			{"word": "开始", "start": 2.35, "end": 2.90}
		]
	}`)
	tr, err := DecodeVerboseJSON(payload)
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(tr.Segments) != 2 {
		t.Fatalf("segments = %+v, want 2", tr.Segments)
	}
	if tr.Segments[0] != (Segment{StartMs: 0, EndMs: 2000, Text: "完全不匹配的旁白"}) {
		t.Fatalf("seg0 = %+v, want original 0..2000", tr.Segments[0])
	}
	if tr.Segments[1] != (Segment{StartMs: 1850, EndMs: 2900, Text: "下一句开始"}) {
		t.Fatalf("seg1 = %+v, want tightened 1850..2900 (word cursor must not advance on rejected seg0)", tr.Segments[1])
	}
}
