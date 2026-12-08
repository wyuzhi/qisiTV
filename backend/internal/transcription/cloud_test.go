package transcription

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCloudTranscribeMultipartAndTimestamps(t *testing.T) {
	path := filepath.Join(t.TempDir(), "audio.wav")
	if err := os.WriteFile(path, []byte("audio fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	calls := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		if r.URL.Path != "/v1/audio/transcriptions" || r.Header.Get("Authorization") != "Bearer test-only" {
			t.Error("wrong route or authorization")
		}
		if err := r.ParseMultipartForm(1 << 20); err != nil {
			t.Fatal(err)
		}
		defer r.MultipartForm.RemoveAll()
		if r.FormValue("model") != "hy-asr-3.0-preview" || r.FormValue("response_format") != "verbose_json" || r.FormValue("language") != "zh" {
			t.Error("wrong multipart fields")
		}
		file, _, err := r.FormFile("file")
		if err != nil {
			t.Error(err)
		} else {
			file.Close()
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"language":"zh","segments":[{"start":0.25,"end":1.75,"text":"你好"}]}`))
	}))
	defer server.Close()
	client := NewClient(server.URL + "/v1")
	client.Model, client.APIKey = "hy-asr-3.0-preview", "test-only"
	tr, err := client.Transcribe(context.Background(), path, "zh")
	if err != nil || calls != 1 || tr.Language != "zh" || len(tr.Segments) != 1 || tr.Segments[0].StartMs != 250 || tr.Segments[0].EndMs != 1750 {
		t.Fatalf("result=%+v err=%v calls=%d", tr, err, calls)
	}
}

func TestCloudTranscribeRejectsOversizeRedirectAndCancellation(t *testing.T) {
	path := filepath.Join(t.TempDir(), "audio.wav")
	file, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	if err := file.Truncate((25 << 20) + 1); err != nil {
		t.Fatal(err)
	}
	calls := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { calls++; http.Redirect(w, r, "/leak", 307) }))
	defer server.Close()
	client := NewClient(server.URL)
	client.Model, client.APIKey = "hy-asr-3.0-preview", "test-only"
	if _, err := client.Transcribe(context.Background(), path, ""); err == nil || !strings.Contains(err.Error(), "25 MB") || calls != 0 {
		t.Fatalf("oversize: %v calls=%d", err, calls)
	}
	if err := file.Truncate(4); err != nil {
		t.Fatal(err)
	}
	if _, err := client.Transcribe(context.Background(), path, ""); err == nil || !strings.Contains(err.Error(), "307") || calls != 1 {
		t.Fatalf("redirect: %v calls=%d", err, calls)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := client.Transcribe(ctx, path, ""); err != context.Canceled || calls != 1 {
		t.Fatalf("cancel: %v calls=%d", err, calls)
	}
}

func TestDecodeVerboseJSONNestedWordsAndBound(t *testing.T) {
	// Nested segment words fallback when top-level words are absent.
	nested := []byte(`{"language":"en","segments":[{"start":0.0,"end":1.0,"text":"Hi there","words":[{"word":"Hi","start":-0.2,"end":0.3},{"word":"there","start":0.5,"end":0.4}]}]}`)
	tr, err := DecodeVerboseJSON(nested)
	if err != nil {
		t.Fatal(err)
	}
	if !tr.WordTimestampsAvailable || len(tr.Words) != 2 {
		t.Fatalf("nested words = %+v", tr)
	}
	if tr.Words[0] != (TranscriptWord{Word: "Hi", StartMs: 0, EndMs: 300}) || tr.Words[1] != (TranscriptWord{Word: "there", StartMs: 500, EndMs: 500}) {
		t.Fatalf("clamped nested words = %+v", tr.Words)
	}

	// Oversized word list is strictly bounded at maxTranscriptWords.
	many := make([]map[string]any, maxTranscriptWords+25)
	for i := range many {
		many[i] = map[string]any{"word": "w", "start": float64(i) * 0.1, "end": float64(i)*0.1 + 0.05}
	}
	raw, _ := json.Marshal(map[string]any{
		"language": "en",
		"segments": []map[string]any{{"start": 0.0, "end": 1.0, "text": "many"}},
		"words":    many,
	})
	bounded, err := DecodeVerboseJSON(raw)
	if err != nil {
		t.Fatal(err)
	}
	if len(bounded.Words) != maxTranscriptWords || !bounded.WordTimestampsAvailable {
		t.Fatalf("bounded words len = %d, want %d", len(bounded.Words), maxTranscriptWords)
	}
}
