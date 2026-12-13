package generation

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"infinite-canvas/backend/internal/beeftv"
)

func TestManagedAudioForwardsEmotionRefTextLanguageAndClampsPitch(t *testing.T) {
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")

	var captured map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/models":
			w.Header().Set(beeftv.MediaProtocolHeader, beeftv.MediaProtocolVersion)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{
				"media_protocol":{"version":"managed-media-v1","supported_media_types":["audio"],"task_submit_url":"/v1/media/tasks","task_query_url_template":"/v1/media/tasks/{task_ref}","uploads_url":"/v1/media/uploads"},
				"data":[
					{
						"id":"minimax-speech-2.8-hd",
						"media_capabilities_version":"media-v1",
						"media_capabilities":{
							"audio":{
								"operations":["synthesize"],
								"options":["voice","speed","pitch","volume","emotion"],
								"reference_kinds":[],
								"max_outputs":1,
								"output_formats":["mp3"],
								"controls":{
									"voice":{"type":"string","enum":["male-qn-qingse","female-shaonv"],"default":"male-qn-qingse","required":true},
									"speed":{"type":"number","min":0.5,"max":2,"default":1},
									"pitch":{"type":"number","min":-12,"max":12,"default":0},
									"volume":{"type":"number","min":0.1,"max":10,"default":1},
									"emotion":{"type":"string","enum":["happy","calm","whisper"]}
								}
							}
						}
					},
					{
						"id":"qwen3-tts-beeftv",
						"media_capabilities_version":"media-v1",
						"media_capabilities":{
							"audio":{
								"operations":["synthesize"],
								"options":[],
								"reference_kinds":["audio"],
								"max_outputs":1,
								"output_formats":["mp3"],
								"controls":{
									"voice":{"type":"string","enum":["auto","vivian"],"default":"vivian"},
									"speed":{"type":"number","min":0.5,"max":2,"default":1},
									"instructions":{"type":"string","max_chars":500},
									"ref_text":{"type":"string","max_chars":500},
									"language":{"type":"string"}
								}
							}
						}
					}
				]
			}`))
		case "/v1/media/tasks":
			captured = map[string]any{}
			if err := json.NewDecoder(r.Body).Decode(&captured); err != nil {
				t.Fatalf("decode task body: %v", err)
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusAccepted)
			_, _ = w.Write([]byte(`{"task_ref":"` + captured["task_ref"].(string) + `","media_type":"audio","status":"completed","billing_state":"settled","outputs":[{"kind":"audio","url":"http://` + r.Host + `/audio.mp3","mime_type":"audio/mpeg"}]}`))
		default:
			if r.URL.Path == "/audio.mp3" {
				w.Header().Set("Content-Type", "audio/mpeg")
				_, _ = w.Write([]byte("ID3\x03\x00\x00\x00\x00\x00\x00"))
				return
			}
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	baseCtx := WithRuntime(context.Background(), Runtime{
		ManagedMedia: stubManagedMediaState{},
		Receipts:     &recordingReceipts{},
		Endpoints:    Endpoints{BeefTVVideoBaseURL: server.URL},
	})
	client := managedMediaClient(baseCtx, Config{BaseURL: server.URL, APIKey: "test-key"})

	// 1. MiniMax: forwards emotion, drops unsupported instructions, rounds pitch (1.6 -> 2), clamps volume (25 -> 10).
	ctxMinimax := WithSubmissionKey(baseCtx, "task-minimax-emotion")
	if _, err := runManagedAudioTask(ctxMinimax, client, Input{
		Mode:   "audio",
		Prompt: "今晚月色真美",
		Config: Config{
			BaseURL:           server.URL,
			APIKey:            "test-key",
			Model:             "minimax-speech-2.8-hd",
			AudioVoice:        "female-shaonv",
			AudioEmotion:      "whisper",
			AudioSpeed:        "3.0",
			AudioPitch:        "1.6",
			AudioVolume:       "25",
			AudioInstructions: "should be dropped for minimax",
		},
	}); err != nil {
		t.Fatalf("minimax runManagedAudioTask failed: %v", err)
	}
	opts, _ := captured["options"].(map[string]any)
	if opts["emotion"] != "whisper" {
		t.Fatalf("expected emotion=whisper, got %#v", opts)
	}
	if _, leaked := opts["instructions"]; leaked {
		t.Fatalf("instructions must be dropped when unsupported: %#v", opts)
	}
	if opts["pitch"] != float64(2) {
		t.Fatalf("expected pitch rounded to 2, got %#v", opts["pitch"])
	}
	if opts["speed"] != float64(2) || opts["volume"] != float64(10) {
		t.Fatalf("expected clamped speed=2 & volume=10, got %#v", opts)
	}

	// 2. Qwen3-TTS (controls-only declaration): forwards ref_text and language, drops unsupported emotion.
	ctxQwen := WithSubmissionKey(baseCtx, "task-qwen-reftext")
	if _, err := runManagedAudioTask(ctxQwen, client, Input{
		Mode:   "audio",
		Prompt: "你好，我是克隆声音",
		Config: Config{
			BaseURL:       server.URL,
			APIKey:        "test-key",
			Model:         "qwen3-tts-beeftv",
			AudioVoice:    "auto",
			AudioEmotion:  "happy",
			AudioRefText:  "这是参考音频原文",
			AudioLanguage: "Chinese",
		},
	}); err != nil {
		t.Fatalf("qwen3 runManagedAudioTask failed: %v", err)
	}
	optsQwen, _ := captured["options"].(map[string]any)
	if optsQwen["ref_text"] != "这是参考音频原文" || optsQwen["language"] != "Chinese" {
		t.Fatalf("expected ref_text & language forwarded, got %#v", optsQwen)
	}
	if _, leaked := optsQwen["emotion"]; leaked {
		t.Fatalf("emotion must be dropped on qwen3-tts: %#v", optsQwen)
	}
	if _, leaked := optsQwen["voice"]; leaked {
		t.Fatalf("voice=auto must normalize to omitted voice: %#v", optsQwen)
	}
}
