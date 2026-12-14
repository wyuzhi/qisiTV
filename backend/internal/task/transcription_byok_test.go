package task

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestSplitTranscriptionModelSelection(t *testing.T) {
	ch, m := SplitTranscriptionModelSelection("groq::whisper-large-v3")
	if ch != "groq" || m != "whisper-large-v3" {
		t.Fatalf("got (%q, %q), want (groq, whisper-large-v3)", ch, m)
	}
	ch, m = SplitTranscriptionModelSelection("beeftv::whisper-1")
	if ch != "" || m != "whisper-1" {
		t.Fatalf("official beeftv prefix should normalize to empty channelID, got (%q, %q)", ch, m)
	}
	ch, m = SplitTranscriptionModelSelection("whisper-1")
	if ch != "" || m != "whisper-1" {
		t.Fatalf("plain model should normalize to empty channelID, got (%q, %q)", ch, m)
	}
}

func TestCustomTranscriptionChannelEndToEndAndGuards(t *testing.T) {
	var seenAuth, seenHeader, seenModel, seenPath string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenPath = r.URL.Path
		seenAuth = r.Header.Get("Authorization")
		seenHeader = r.Header.Get("X-Tenant")
		_ = r.ParseMultipartForm(4 << 20)
		seenModel = r.FormValue("model")
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"language": "zh",
			"segments": []any{
				map[string]any{"start": 0.0, "end": 1.8, "text": "第三方云端转写成功"},
			},
		})
	}))
	defer server.Close()

	cfgBytes, _ := json.Marshal(map[string]any{
		"channels": []any{
			map[string]any{
				"id":      "groq-asr",
				"baseUrl": server.URL + "/openai/v1",
				"apiKey":  "byok-asr-secret",
				"enabled": true,
				"headers": []any{map[string]any{"name": "X-Tenant", "value": "studio-a"}},
				"models":  []string{"whisper-large-v3", "text-only-llm"},
				"modelProfiles": []any{
					map[string]any{
						"model":                  "whisper-large-v3",
						"capability":             "",
						"supportedEndpointTypes": []string{"audio.transcriptions"},
					},
					map[string]any{
						"model":      "text-only-llm",
						"capability": "text",
					},
				},
			},
			map[string]any{
				"id":      "disabled-asr",
				"baseUrl": server.URL + "/v1",
				"apiKey":  "unused",
				"enabled": false,
				"models":  []string{"whisper-1"},
				"modelProfiles": []any{
					map[string]any{"model": "whisper-1", "supportedEndpointTypes": []string{"audio.transcriptions"}},
				},
			},
		},
	})
	readCfg := func() ([]byte, error) { return cfgBytes, nil }

	t.Run("ssrf blocks loopback when private upstreams disabled", func(t *testing.T) {
		t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "false")
		if _, err := BindTranscriptionModelWithConfig(nil, readCfg, nil, "groq-asr::whisper-large-v3"); err == nil {
			t.Fatal("expected SSRF validation error when private upstreams disabled")
		}
	})

	t.Run("custom channel executes /v1/audio/transcriptions without official BeefTV", func(t *testing.T) {
		t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "true")
		tokenID, err := BindTranscriptionModelWithConfig(nil, readCfg, nil, "groq-asr::whisper-large-v3")
		if err != nil {
			t.Fatalf("BindTranscriptionModelWithConfig failed: %v", err)
		}
		if tokenID != "" {
			t.Fatalf("custom ASR must not bind official ManagedTokenID, got %q", tokenID)
		}

		client, err := ResolveTranscriptionClientWithConfig(context.Background(), nil, readCfg, nil, "groq-asr::whisper-large-v3")
		if err != nil {
			t.Fatalf("ResolveTranscriptionClientWithConfig failed: %v", err)
		}
		wavPath := filepath.Join(t.TempDir(), "sample.wav")
		wavBytes := []byte("RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x80\xbb\x00\x00\x00\xee\x02\x00\x02\x00\x10\x00data\x00\x00\x00\x00")
		if err := os.WriteFile(wavPath, wavBytes, 0o600); err != nil {
			t.Fatal(err)
		}
		transcript, err := client.Transcribe(context.Background(), wavPath, "zh")
		if err != nil {
			t.Fatalf("Transcribe failed: %v", err)
		}
		if seenPath != "/openai/v1/audio/transcriptions" || seenAuth != "Bearer byok-asr-secret" || seenHeader != "studio-a" || seenModel != "whisper-large-v3" {
			t.Fatalf("unexpected ASR HTTP request: path=%q auth=%q header=%q model=%q", seenPath, seenAuth, seenHeader, seenModel)
		}
		if len(transcript.Segments) != 1 || transcript.Segments[0].Text != "第三方云端转写成功" {
			t.Fatalf("unexpected transcript segments: %#v", transcript.Segments)
		}
	})

	t.Run("rejects disabled channel, non-transcription text/TTS model, and protected headers", func(t *testing.T) {
		t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "true")
		if _, err := BindTranscriptionModelWithConfig(nil, readCfg, nil, "disabled-asr::whisper-1"); err == nil {
			t.Fatal("expected error for disabled custom ASR channel")
		}
		if _, err := BindTranscriptionModelWithConfig(nil, readCfg, nil, "groq-asr::text-only-llm"); err == nil {
			t.Fatal("expected error for non-transcription text model")
		}
		ttsCfg, _ := json.Marshal(map[string]any{
			"channels": []any{
				map[string]any{
					"id":      "tts-only",
					"baseUrl": server.URL + "/v1",
					"apiKey":  "k",
					"enabled": true,
					"models":  []string{"tts-1"},
					"modelProfiles": []any{
						map[string]any{"model": "tts-1", "capability": "audio"},
					},
				},
				map[string]any{
					"id":      "bad-headers",
					"baseUrl": server.URL + "/v1",
					"apiKey":  "k",
					"enabled": true,
					"headers": []any{map[string]any{"name": "Host", "value": "evil.example.com"}},
					"models":  []string{"whisper-1"},
					"modelProfiles": []any{
						map[string]any{"model": "whisper-1", "supportedEndpointTypes": []string{"audio.transcriptions"}},
					},
				},
			},
		})
		readStrict := func() ([]byte, error) { return ttsCfg, nil }
		if _, err := BindTranscriptionModelWithConfig(nil, readStrict, nil, "tts-only::tts-1"); err == nil {
			t.Fatal("expected pure TTS audio model without audio.transcriptions endpoint to be rejected")
		}
		if _, err := BindTranscriptionModelWithConfig(nil, readStrict, nil, "bad-headers::whisper-1"); err == nil {
			t.Fatal("expected protected Host header to be rejected by outbound.NormalizeOutboundHeaders")
		}
	})
}
