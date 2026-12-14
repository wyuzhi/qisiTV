package transcription

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"qisitv/backend/internal/editing"
)

func TestDecodeVerboseJSON(t *testing.T) {
	payload := []byte(`{
		"task": "transcribe",
		"language": "zh",
		"duration": 6.12,
		"text": " 大家好  ",
		"segments": [
			{"id": 0, "start": 0.0, "end": 2.015, "text": " 大家好 "},
			{"id": 1, "start": 2.5, "end": 6.12, "text": "   "},
			{"id": 2, "start": 4.12, "end": 6.121, "text": "今天天气不错"}
		]
	}`)
	tr, err := DecodeVerboseJSON(payload)
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	segments, language := tr.Segments, tr.Language
	if language != "zh" {
		t.Fatalf("language = %q, want zh", language)
	}
	if len(segments) != 2 {
		t.Fatalf("segments = %d, want 2 (blank segment filtered)", len(segments))
	}
	if segments[0].StartMs != 0 || segments[0].EndMs != 2015 {
		t.Fatalf("seg0 = %d-%d, want 0-2015", segments[0].StartMs, segments[0].EndMs)
	}
	if segments[0].Text != "大家好" {
		t.Fatalf("seg0 text = %q, want 大家好 (trimmed)", segments[0].Text)
	}
	if segments[1].StartMs != 4120 || segments[1].EndMs != 6121 {
		t.Fatalf("seg1 = %d-%d, want 4120-6121", segments[1].StartMs, segments[1].EndMs)
	}
}

func TestDecodeVerboseJSONInvalid(t *testing.T) {
	if _, err := DecodeVerboseJSON([]byte(`{not json`)); err == nil {
		t.Fatal("decode invalid payload: want error")
	}
	tr, err := DecodeVerboseJSON([]byte(`{"text":"","segments":[]}`))
	if err != nil {
		t.Fatalf("decode empty segments: unexpected error %v", err)
	}
	if len(tr.Segments) != 0 {
		t.Fatalf("decode empty segments: got %d, want 0", len(tr.Segments))
	}
}

func TestBuildSRT(t *testing.T) {
	if got := editing.FormatSRTTimestamp(-5); got != "00:00:00,000" {
		t.Fatalf("timestamp %q", got)
	}
	segments := []Segment{
		{StartMs: 0, EndMs: 2015, Text: "大家好"},
		{StartMs: 2500, EndMs: 6121, Text: "今天天气不错"},
	}
	srt := BuildSRT(segments)
	want := "1\n00:00:00,000 --> 00:00:02,015\n大家好\n\n2\n00:00:02,500 --> 00:00:06,121\n今天天气不错\n\n"
	if srt != want {
		t.Fatalf("srt mismatch:\n got %q\nwant %q", srt, want)
	}
}

func TestExtForMIMEAndTranscribable(t *testing.T) {
	transcribable := []string{"video/mp4", "audio/wav", "audio/mpeg", "video/webm", "audio/flac", "video/quicktime", "audio/aac", "audio/ogg"}
	for _, mime := range transcribable {
		if !IsTranscribableMIME(mime) {
			t.Fatalf("IsTranscribableMIME(%q) = false, want true", mime)
		}
		if strings.TrimPrefix(ExtForMIME(mime), ".") == "bin" {
			t.Fatalf("ExtForMIME(%q) fell back to .bin", mime)
		}
	}
	for _, mime := range []string{"image/png", "text/plain", ""} {
		if IsTranscribableMIME(mime) {
			t.Fatalf("IsTranscribableMIME(%q) = true, want false", mime)
		}
	}
}

func TestClientTranscribeRejectsUnconfiguredWithUserGuidance(t *testing.T) {
	t.Setenv(BaseURLEnv, "")
	if LocalWhisperConfigured() {
		t.Fatal("LocalWhisperConfigured() = true, want false when env is empty")
	}
	if _, err := NewClient("").Transcribe(context.Background(), "/tmp/missing.wav", ""); err == nil || !strings.Contains(err.Error(), "未配置语音转写服务") || strings.Contains(err.Error(), BaseURLEnv) {
		t.Fatalf("unconfigured error = %v, want plain-language guidance without env var", err)
	}
	t.Setenv(BaseURLEnv, "http://127.0.0.1:8178")
	if !LocalWhisperConfigured() {
		t.Fatal("LocalWhisperConfigured() = false, want true when env is set")
	}
}

func TestClientTranscribeRejectsEmptySpeech(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/inference" {
			t.Fatalf("path %s", r.URL.Path)
		}
		if _, _, err := r.FormFile("file"); err != nil {
			t.Fatalf("file: %v", err)
		}
		if r.FormValue("response_format") != "verbose_json" {
			t.Fatalf("format %q", r.FormValue("response_format"))
		}
		w.Write([]byte(`{"language":"zh","segments":[{"start":0,"end":1,"text":"   "}]}`))
	}))
	defer server.Close()
	dir := t.TempDir()
	wav := filepath.Join(dir, "audio16k.wav")
	if err := os.WriteFile(wav, []byte("RIFF"), 0600); err != nil {
		t.Fatal(err)
	}
	client := NewClient(server.URL)
	client.HTTP = server.Client()
	if _, err := client.Transcribe(context.Background(), wav, "zh"); err == nil || !strings.Contains(err.Error(), "未识别出语音内容") {
		t.Fatalf("err=%v", err)
	}
}

func TestClientTranscribeReturnsSegments(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(`{"language":"zh","segments":[{"start":0.0,"end":1.5,"text":"你好"}]}`))
	}))
	defer server.Close()
	dir := t.TempDir()
	wav := filepath.Join(dir, "audio16k.wav")
	if err := os.WriteFile(wav, []byte("RIFF"), 0600); err != nil {
		t.Fatal(err)
	}
	client := NewClient(server.URL)
	client.HTTP = server.Client()
	tr, err := client.Transcribe(context.Background(), wav, "zh")
	if err != nil {
		t.Fatal(err)
	}
	if tr.Language != "zh" || len(tr.Segments) != 1 || tr.Segments[0].Text != "你好" || tr.Segments[0].EndMs != 1500 {
		t.Fatalf("segments=%+v language=%s", tr.Segments, tr.Language)
	}
}

type bufferMedia struct {
	mime string
	data []byte
}

func (m bufferMedia) Open(context.Context, string) (Media, io.ReadCloser, error) {
	return Media{MimeType: m.mime}, io.NopCloser(bytes.NewReader(m.data)), nil
}

func TestExecutorRejectsNonTranscribable(t *testing.T) {
	exec := &Executor{Media: bufferMedia{mime: "image/png", data: []byte("x")}}
	if _, err := exec.Run(context.Background(), "res", "", nil); err == nil || !strings.Contains(err.Error(), "音视频") {
		t.Fatalf("err=%v", err)
	}
}

func TestPrepareWAVWithRealFFmpeg(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("ffmpeg required")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	dir := t.TempDir()
	src := filepath.Join(dir, "tone.wav")
	cmd := exec.CommandContext(ctx, "ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.2", src)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("fixture: %v %s", err, out)
	}
	data, err := os.ReadFile(src)
	if err != nil {
		t.Fatal(err)
	}
	wavPath, cleanup, err := PrepareWAV(ctx, bytes.NewReader(data), "audio/wav")
	if cleanup != nil {
		defer cleanup()
	}
	if err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(wavPath)
	if err != nil || info.Size() == 0 {
		t.Fatalf("wav missing: %v %+v", err, info)
	}
}

func TestPrepareWAVRejectsSilentVideoWithNoAudioError(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("ffmpeg required")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	dir := t.TempDir()
	src := filepath.Join(dir, "silent.mp4")
	cmd := exec.CommandContext(ctx, "ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "color=c=black:s=160x90:d=0.4:r=10", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-an", src)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("fixture: %v %s", err, out)
	}
	data, err := os.ReadFile(src)
	if err != nil {
		t.Fatal(err)
	}
	_, cleanup, err := PrepareWAV(ctx, bytes.NewReader(data), "video/mp4")
	if cleanup != nil {
		defer cleanup()
	}
	if !errors.Is(err, ErrNoAudioStream) {
		t.Fatalf("expected ErrNoAudioStream for video without audio track, got: %v", err)
	}
}

func TestValidateLocalWhisperBaseURLAndProviderOverride(t *testing.T) {
	for _, valid := range []string{
		"",
		"http://127.0.0.1:8178",
		"http://localhost:8178/api/",
		"https://192.168.1.20:8178",
		"http://whisper.local:8178",
	} {
		if _, err := ValidateLocalWhisperBaseURL(valid); err != nil {
			t.Fatalf("expected valid URL %q, got error %v", valid, err)
		}
	}
	for _, invalid := range []string{
		"http://169.254.169.254/latest/meta-data",
		"https://example.com/v1",
		"http://user:pass@127.0.0.1:8178",
		"http://127.0.0.1:8178?token=abc",
		"http://.local:8178",
		"http://foo..local:8178",
		"http://-bad.local:8178",
		"file:///etc/passwd",
		"ftp://127.0.0.1:8178",
	} {
		if _, err := ValidateLocalWhisperBaseURL(invalid); err == nil {
			t.Fatalf("expected invalid URL %q to be rejected", invalid)
		}
	}

	t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "false")
	if _, err := ValidateLocalWhisperBaseURL("http://127.0.0.1:8178"); err == nil {
		t.Fatal("expected local Whisper rejected when CANVAS_ALLOW_PRIVATE_UPSTREAMS=false")
	}
	t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "")

	t.Setenv(BaseURLEnv, "http://127.0.0.1:9000")
	SetLocalWhisperBaseURLProvider(func() string { return "http://127.0.0.1:8178/" })
	defer SetLocalWhisperBaseURLProvider(nil)
	if got := ResolveLocalWhisperBaseURL(); got != "http://127.0.0.1:8178" {
		t.Fatalf("ResolveLocalWhisperBaseURL() = %q, want persisted override http://127.0.0.1:8178", got)
	}
	SetLocalWhisperBaseURLProvider(func() string { return "" })
	if got := ResolveLocalWhisperBaseURL(); got != "http://127.0.0.1:9000" {
		t.Fatalf("ResolveLocalWhisperBaseURL() = %q, want env fallback http://127.0.0.1:9000", got)
	}
}

func TestLocalWhisperTransportIgnoresProxyAndBlocksUnsafeIPs(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(`{"language":"zh","segments":[{"start":0.0,"end":1.0,"text":"离线成功"}]}`))
	}))
	defer server.Close()
	dir := t.TempDir()
	wav := filepath.Join(dir, "audio16k.wav")
	if err := os.WriteFile(wav, []byte("RIFF"), 0600); err != nil {
		t.Fatal(err)
	}
	// Poison HTTP_PROXY to prove default local Whisper transport never routes LAN audio via proxy.
	t.Setenv("HTTP_PROXY", "http://127.0.0.1:1")
	t.Setenv("HTTPS_PROXY", "http://127.0.0.1:1")
	tr, err := NewClient(server.URL).Transcribe(context.Background(), wav, "zh")
	if err != nil {
		t.Fatalf("expected proxy-free direct local Whisper request to succeed, got %v", err)
	}
	if len(tr.Segments) != 1 || tr.Segments[0].Text != "离线成功" {
		t.Fatalf("unexpected transcript: %+v", tr)
	}

	// DialContext must hard-block public and link-local/cloud-metadata IPs.
	transport := newLocalWhisperTransport()
	for _, blockedAddr := range []string{"8.8.8.8:80", "169.254.169.254:80", "0.0.0.0:80"} {
		if _, err := transport.DialContext(context.Background(), "tcp", blockedAddr); err == nil {
			t.Fatalf("expected DialContext to block %s", blockedAddr)
		}
	}

	t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "false")
	if _, err := NewClient(server.URL).Transcribe(context.Background(), wav, "zh"); err == nil {
		t.Fatal("expected Transcribe blocked when CANVAS_ALLOW_PRIVATE_UPSTREAMS=false")
	}
}
