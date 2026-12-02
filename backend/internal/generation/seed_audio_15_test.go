package generation

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"infinite-canvas/backend/internal/beeftv"
)

func seedAudioDiscoveryPayload() map[string]any {
	formats := []any{"mp3", "wav", "ogg_opus"}
	rates := []any{8000, 16000, 24000, 32000, 44100, 48000}
	return map[string]any{
		"media_protocol": beeftv.MediaDiscovery{
			Version:              beeftv.MediaProtocolVersion,
			SupportedMediaTypes:  []string{"audio", "video"},
			TaskSubmitURL:        "/v1/media/tasks",
			TaskQueryURLTemplate: "/v1/media/tasks/{task_ref}",
			UploadsURL:           "/v1/media/uploads",
		},
		"data": []any{
			map[string]any{
				"id":                         "seed-audio-1.5",
				"media_capabilities_version": "2026-12-01",
				"media_capabilities": map[string]any{
					"audio": map[string]any{
						"operations":      []string{"synthesize"},
						"options":         []string{"output_format", "sample_rate", "speed", "pitch", "volume", "instructions", "enable_safety_checker"},
						"reference_kinds": []string{"image", "audio"},
						"max_outputs":     1,
						"controls": map[string]any{
							"output_format": map[string]any{"type": "string", "enum": formats, "default": "mp3"},
							"sample_rate":   map[string]any{"type": "number", "enum": rates, "default": 44100},
						},
					},
				},
			},
			map[string]any{
				"id":                         "seed-audio-1.5-stem-separation",
				"media_capabilities_version": "2026-12-01",
				"media_capabilities": map[string]any{
					"audio": map[string]any{
						"operations":      []string{"stem_separation"},
						"options":         []string{"output_format", "sample_rate", "enable_safety_checker"},
						"reference_kinds": []string{"audio"},
						"max_outputs":     8,
						"controls": map[string]any{
							"output_format": map[string]any{"type": "string", "enum": formats, "default": "mp3"},
							"sample_rate":   map[string]any{"type": "number", "enum": rates, "default": 44100},
						},
					},
				},
			},
			map[string]any{
				"id":                         "seed-audio-1.5-video-dubbing",
				"media_capabilities_version": "2026-12-01",
				"media_capabilities": map[string]any{
					"audio": map[string]any{
						"operations":      []string{"video_dubbing"},
						"options":         []string{"output_format", "sample_rate", "speed", "pitch", "volume", "enable_safety_checker"},
						"reference_kinds": []string{"video", "audio"},
						"max_outputs":     1,
						"controls": map[string]any{
							"output_format": map[string]any{"type": "string", "enum": formats, "default": "mp3"},
							"sample_rate":   map[string]any{"type": "number", "enum": rates, "default": 44100},
						},
					},
				},
			},
			map[string]any{
				"id":                         "seed-audio-1.5-video-translation",
				"media_capabilities_version": "2026-12-01",
				"media_capabilities": map[string]any{
					"video": map[string]any{
						"operations":      []string{"video_translation"},
						"options":         []string{"target_language", "dialogue_enhancement", "glossaries", "subtitle_url", "output_format", "sample_rate", "enable_safety_checker"},
						"reference_kinds": []string{"video"},
						"max_outputs":     2,
						"controls": map[string]any{
							"output_format":        map[string]any{"type": "string", "enum": formats, "default": "mp3"},
							"sample_rate":          map[string]any{"type": "number", "enum": rates, "default": 44100},
							"target_language":      map[string]any{"type": "string", "enum": []any{"en", "ja", "zh"}, "required": true},
							"dialogue_enhancement": map[string]any{"type": "string", "enum": []any{"off", "low", "medium", "high"}, "default": "off"},
						},
					},
				},
			},
		},
	}
}

func TestSeedAudio15SynthesizeAndStemSeparation(t *testing.T) {
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")

	var uploads []beeftv.UploadRequest
	var lastReq beeftv.MediaRequest
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/models":
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set(beeftv.MediaProtocolHeader, beeftv.MediaProtocolVersion)
			_ = json.NewEncoder(w).Encode(seedAudioDiscoveryPayload())
		case r.Method == http.MethodPost && r.URL.Path == "/v1/media/uploads":
			var req beeftv.UploadRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			uploads = append(uploads, req)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(beeftv.UploadSession{
				UploadURL:    "http://" + r.Host + "/put-upload",
				UploadMethod: http.MethodPut,
				Ticket:       "ticket-audio",
			})
		case r.Method == http.MethodPut && r.URL.Path == "/put-upload":
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodPost && r.URL.Path == "/v1/media/uploads/complete":
			last := uploads[len(uploads)-1]
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"url":    "http://" + r.Host + "/uploaded/" + last.Kind,
				"kind":   last.Kind,
				"mime":   last.Mime,
				"bytes":  last.Bytes,
				"sha256": last.SHA256,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/media/tasks":
			_ = json.NewDecoder(r.Body).Decode(&lastReq)
			w.Header().Set("Content-Type", "application/json")
			if lastReq.Operation == "stem_separation" {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"task_ref":   lastReq.TaskRef,
					"media_type": "audio",
					"status":     "completed",
					"outputs": []map[string]any{
						{
							"kind": "audio",
							"url":  "http://" + r.Host + "/stem-vocals.wav",
							"metadata": map[string]any{
								"content_type": "audio/wav",
								"stem_type":    "vocals",
								"description":  "主唱人声",
								"duration":     6.5,
							},
						},
						{
							"kind": "audio",
							"url":  "http://" + r.Host + "/stem-bgm.ogg",
							"metadata": map[string]any{
								"content_type": "audio/ogg",
								"stem_type":    "bgm",
								"description":  "钢琴伴奏",
								"duration":     6.5,
							},
						},
					},
					"billing_state": "settled",
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"task_ref":      lastReq.TaskRef,
				"media_type":    "audio",
				"status":        "completed",
				"outputs":       []map[string]any{{"kind": "audio", "url": "http://" + r.Host + "/out.ogg", "mime": "audio/ogg"}},
				"billing_state": "settled",
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	sampleAudioDataURL := "data:audio/mpeg;base64," + base64.StdEncoding.EncodeToString([]byte("ID3fake-mp3-data"))

	t.Run("synthesize ogg_opus omits voice and forces 48000 with 6 refs", func(t *testing.T) {
		uploads = nil
		refs := make([]Media, 6)
		for i := range refs {
			refs[i] = Media{DataURL: sampleAudioDataURL, MimeType: "audio/mpeg"}
		}
		cfg := Config{
			CredentialRef:        beeftv.CredentialRef,
			MediaProtocolVersion: beeftv.MediaProtocolVersion,
			BaseURL:              server.URL,
			APIKey:               "fixture",
			Model:                "seed-audio-1.5",
			AudioVoice:           "alloy",
			AudioFormat:          "ogg_opus",
			AudioSampleRate:      "24000",
			AudioSpeed:           "1.2",
			AudioPitch:           "2",
			AudioVolume:          "1.5",
		}
		ctx := WithSubmissionKey(WithEndpoints(context.Background(), Endpoints{BeefTVVideoBaseURL: server.URL}), "sa15-synth")
		ctx = WithRuntime(ctx, Runtime{ManagedMedia: &managedVideoWireMediaPort{}, Limits: stubLimits{}})
		client := managedMediaClient(ctx, cfg)
		res, err := runManagedAudioTask(ctx, client, Input{
			Mode:            "audio",
			Prompt:          "两位角色对话，带雨声",
			Config:          cfg,
			ReferenceAudios: refs,
		})
		if err != nil {
			t.Fatalf("runManagedAudioTask failed: %v", err)
		}
		if lastReq.Operation != "synthesize" {
			t.Fatalf("operation = %q, want synthesize", lastReq.Operation)
		}
		if _, hasVoice := lastReq.Options["voice"]; hasVoice {
			t.Fatalf("voice should not be sent for seed-audio-1.5: %#v", lastReq.Options)
		}
		if lastReq.Options["output_format"] != "ogg_opus" {
			t.Fatalf("output_format = %#v, want ogg_opus", lastReq.Options["output_format"])
		}
		if lastReq.Options["sample_rate"] != float64(48000) {
			t.Fatalf("sample_rate = %#v, want 48000", lastReq.Options["sample_rate"])
		}
		if len(lastReq.Input.References) != 6 {
			t.Fatalf("references len = %d, want 6", len(lastReq.Input.References))
		}
		if res["audio"] == nil {
			t.Fatalf("expected audio result, got %#v", res)
		}
	})

	t.Run("stem_separation uploads with media_tool purpose and emits multi-stem canonical outputs", func(t *testing.T) {
		uploads = nil
		cfg := Config{
			CredentialRef:        beeftv.CredentialRef,
			MediaProtocolVersion: beeftv.MediaProtocolVersion,
			BaseURL:              server.URL,
			APIKey:               "fixture",
			Model:                "seed-audio-1.5-stem-separation",
			AudioFormat:          "wav",
			AudioSampleRate:      "44100",
			AudioInstructions:    "stale global instructions should be ignored for stem separation",
		}
		ctx := WithSubmissionKey(WithEndpoints(context.Background(), Endpoints{BeefTVVideoBaseURL: server.URL}), "sa15-stem")
		ctx = WithRuntime(ctx, Runtime{ManagedMedia: &managedVideoWireMediaPort{}, Limits: stubLimits{}})
		client := managedMediaClient(ctx, cfg)
		res, err := runManagedAudioTask(ctx, client, Input{
			Mode:            "audio",
			Prompt:          "",
			Config:          cfg,
			ReferenceAudios: []Media{{DataURL: sampleAudioDataURL, MimeType: "audio/mpeg"}},
			Metadata:        map[string]any{"audioOperation": "stem_separation"},
		})
		if err != nil {
			t.Fatalf("stem_separation failed: %v", err)
		}
		if len(uploads) != 1 || uploads[0].Purpose != beeftv.UploadPurposeMediaTool {
			t.Fatalf("expected 1 media_tool upload, got %+v", uploads)
		}
		if lastReq.Operation != "stem_separation" || len(lastReq.Input.References) != 1 || lastReq.Input.References[0].Role != "source" {
			t.Fatalf("unexpected stem request: %+v", lastReq)
		}
		raw, _ := json.Marshal(res)
		var decoded struct {
			Audio  map[string]any   `json:"audio"`
			Audios []map[string]any `json:"audios"`
		}
		if err := json.Unmarshal(raw, &decoded); err != nil {
			t.Fatalf("unmarshal stem result: %v", err)
		}
		if len(decoded.Audios) != 2 {
			t.Fatalf("audios len = %d, want 2 (%s)", len(decoded.Audios), string(raw))
		}
		if !strings.HasSuffix(decoded.Audios[0]["url"].(string), "/stem-vocals.wav") || decoded.Audios[0]["mimeType"] != "audio/wav" || decoded.Audios[0]["stem_type"] != "vocals" || decoded.Audios[0]["description"] != "主唱人声" {
			t.Fatalf("unexpected stem[0]: %#v", decoded.Audios[0])
		}
		if !strings.HasSuffix(decoded.Audios[1]["url"].(string), "/stem-bgm.ogg") || decoded.Audios[1]["mimeType"] != "audio/ogg" || decoded.Audios[1]["stem_type"] != "bgm" || decoded.Audios[1]["description"] != "钢琴伴奏" {
			t.Fatalf("unexpected stem[1]: %#v", decoded.Audios[1])
		}
	})
}

func TestSeedAudio15VideoDubbingAndTranslation(t *testing.T) {
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")

	var uploads []beeftv.UploadRequest
	var lastReq beeftv.MediaRequest
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/models":
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set(beeftv.MediaProtocolHeader, beeftv.MediaProtocolVersion)
			_ = json.NewEncoder(w).Encode(seedAudioDiscoveryPayload())
		case r.Method == http.MethodPost && r.URL.Path == "/v1/media/uploads":
			var req beeftv.UploadRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			uploads = append(uploads, req)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(beeftv.UploadSession{
				UploadURL:    "http://" + r.Host + "/put-upload",
				UploadMethod: http.MethodPut,
				Ticket:       "ticket-media",
			})
		case r.Method == http.MethodPut && r.URL.Path == "/put-upload":
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodPost && r.URL.Path == "/v1/media/uploads/complete":
			last := uploads[len(uploads)-1]
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"url":    "http://" + r.Host + "/uploaded/" + last.Kind,
				"kind":   last.Kind,
				"mime":   last.Mime,
				"bytes":  last.Bytes,
				"sha256": last.SHA256,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/media/tasks":
			_ = json.NewDecoder(r.Body).Decode(&lastReq)
			w.Header().Set("Content-Type", "application/json")
			if lastReq.Operation == "video_translation" {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"task_ref":   lastReq.TaskRef,
					"media_type": "video",
					"status":     "completed",
					"outputs": []map[string]any{
						{"kind": "video", "url": "http://" + r.Host + "/translated.mp4", "mime": "video/mp4"},
						{"kind": "audio", "url": "http://" + r.Host + "/translated-dub.wav", "mime": "audio/wav"},
					},
					"metadata": map[string]any{
						"subtitles": map[string]any{
							"origin_text":     "1\n00:00:00,000 --> 00:00:02,000\n你好世界\n",
							"translated_text": "1\n00:00:00,000 --> 00:00:02,000\nHello world\n",
							"target_lang":     "en",
							"format":          "srt",
						},
					},
					"billing_state": "settled",
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"task_ref":      lastReq.TaskRef,
				"media_type":    "audio",
				"status":        "completed",
				"outputs":       []map[string]any{{"kind": "audio", "url": "http://" + r.Host + "/dubbed.wav", "mime": "audio/wav"}},
				"billing_state": "settled",
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	sampleVideoDataURL := "data:video/mp4;base64," + base64.StdEncoding.EncodeToString([]byte("ftypisom-fake-video"))
	sampleAudioDataURL := "data:audio/wav;base64," + base64.StdEncoding.EncodeToString([]byte("RIFFfake-wav"))

	t.Run("video_dubbing uploads source video as media_tool and reference audio", func(t *testing.T) {
		uploads = nil
		cfg := Config{
			CredentialRef:        beeftv.CredentialRef,
			MediaProtocolVersion: beeftv.MediaProtocolVersion,
			BaseURL:              server.URL,
			APIKey:               "fixture",
			Model:                "seed-audio-1.5-video-dubbing",
			AudioFormat:          "wav",
			AudioSampleRate:      "44100",
			AudioSpeed:           "1.1",
		}
		ctx := WithSubmissionKey(WithEndpoints(context.Background(), Endpoints{BeefTVVideoBaseURL: server.URL}), "sa15-dub")
		ctx = WithRuntime(ctx, Runtime{ManagedMedia: &managedVideoWireMediaPort{}, Limits: stubLimits{}})
		client := managedMediaClient(ctx, cfg)
		res, err := runManagedAudioTask(ctx, client, Input{
			Mode:            "audio",
			Prompt:          "同步口型配音：欢迎来到测试现场",
			Config:          cfg,
			ReferenceVideos: []Media{{DataURL: sampleVideoDataURL, MimeType: "video/mp4"}},
			ReferenceAudios: []Media{{DataURL: sampleAudioDataURL, MimeType: "audio/wav"}},
			Metadata:        map[string]any{"audioOperation": "video_dubbing"},
		})
		if err != nil {
			t.Fatalf("video_dubbing failed: %v", err)
		}
		if len(uploads) != 2 || uploads[0].Kind != "video" || uploads[0].Purpose != beeftv.UploadPurposeMediaTool || uploads[1].Kind != "audio" {
			t.Fatalf("unexpected uploads: %+v", uploads)
		}
		if lastReq.Operation != "video_dubbing" || len(lastReq.Input.References) != 2 || lastReq.Input.References[0].Role != "source" || lastReq.Input.References[1].Role != "reference" {
			t.Fatalf("unexpected dubbing request: %+v", lastReq)
		}
		if res["audio"] == nil {
			t.Fatalf("expected audio result, got %#v", res)
		}
	})

	t.Run("video_translation uploads video + subtitle and emits video + companion audio + subtitles", func(t *testing.T) {
		uploads = nil
		cfg := Config{
			CredentialRef:        beeftv.CredentialRef,
			MediaProtocolVersion: beeftv.MediaProtocolVersion,
			BaseURL:              server.URL,
			APIKey:               "fixture",
			Model:                "seed-audio-1.5-video-translation",
			AudioFormat:          "wav",
			AudioSampleRate:      "48000",
		}
		ctx := WithSubmissionKey(WithEndpoints(context.Background(), Endpoints{BeefTVVideoBaseURL: server.URL}), "sa15-trans")
		ctx = WithRuntime(ctx, Runtime{ManagedMedia: &managedVideoWireMediaPort{}, Limits: stubLimits{}})
		client := managedMediaClient(ctx, cfg)
		res, err := runManagedVideoTask(ctx, client, Input{
			Mode:            "video",
			Config:          cfg,
			ReferenceVideos: []Media{{DataURL: sampleVideoDataURL, MimeType: "video/mp4"}},
			Metadata: map[string]any{
				"videoOperation":      "video_translation",
				"targetLanguage":      "en",
				"dialogueEnhancement": "medium",
				"subtitleText":        "1\n00:00:00,000 --> 00:00:02,000\nHello world\n",
			},
		})
		if err != nil {
			t.Fatalf("video_translation failed: %v", err)
		}
		if len(uploads) != 2 || uploads[0].Kind != "video" || uploads[0].Purpose != beeftv.UploadPurposeMediaTool || uploads[1].Kind != "subtitle" {
			t.Fatalf("unexpected uploads: %+v", uploads)
		}
		if lastReq.Operation != "video_translation" || lastReq.Options["target_language"] != "en" || lastReq.Options["dialogue_enhancement"] != "medium" {
			t.Fatalf("unexpected translation request: %+v", lastReq)
		}
		raw, _ := json.Marshal(res)
		var decoded struct {
			Video map[string]any `json:"video"`
			Audio map[string]any `json:"audio"`
		}
		if err := json.Unmarshal(raw, &decoded); err != nil {
			t.Fatalf("unmarshal translation result: %v", err)
		}
		if decoded.Video == nil || !strings.HasSuffix(decoded.Video["url"].(string), "/translated.mp4") {
			t.Fatalf("expected translated video output, got %s", string(raw))
		}
		if decoded.Audio == nil || !strings.HasSuffix(decoded.Audio["url"].(string), "/translated-dub.wav") {
			t.Fatalf("expected companion audio output, got %s", string(raw))
		}
		meta, _ := res["metadata"].(map[string]any)
		subs, _ := meta["subtitles"].(map[string]any)
		if subs["target_lang"] != "en" || !strings.Contains(subs["translated_text"].(string), "Hello world") {
			t.Fatalf("missing translated subtitles metadata: %#v", res)
		}
	})

	t.Run("video_translation rejects subtitle and glossaries together", func(t *testing.T) {
		cfg := Config{
			CredentialRef:        beeftv.CredentialRef,
			MediaProtocolVersion: beeftv.MediaProtocolVersion,
			BaseURL:              server.URL,
			APIKey:               "fixture",
			Model:                "seed-audio-1.5-video-translation",
		}
		ctx := WithSubmissionKey(WithEndpoints(context.Background(), Endpoints{BeefTVVideoBaseURL: server.URL}), "sa15-trans-conflict")
		ctx = WithRuntime(ctx, Runtime{ManagedMedia: &managedVideoWireMediaPort{}, Limits: stubLimits{}})
		client := managedMediaClient(ctx, cfg)
		_, err := runManagedVideoTask(ctx, client, Input{
			Mode:            "video",
			Config:          cfg,
			ReferenceVideos: []Media{{DataURL: sampleVideoDataURL, MimeType: "video/mp4"}},
			Metadata: map[string]any{
				"videoOperation": "video_translation",
				"targetLanguage": "en",
				"subtitleText":   "1\n00:00:00,000 --> 00:00:01,000\nHi\n",
				"glossaries":     []any{map[string]any{"source": "牛片", "target": "BeefTV"}},
			},
		})
		if err == nil || !strings.Contains(err.Error(), "术语表") {
			t.Fatalf("expected mutual exclusion error, got %v", err)
		}
	})

	t.Run("ValidateTaskCapability validates video_translation admission invariants", func(t *testing.T) {
		rawInput := map[string]any{
			"mode": "video",
			"config": map[string]any{
				"channelId":     "beeftv",
				"credentialRef": beeftv.CredentialRef,
				"model":         "seed-audio-1.5-video-translation",
			},
			"referenceVideos": []any{
				map[string]any{"storageKey": "resource:vid-1", "mimeType": "video/mp4"},
			},
			"metadata": map[string]any{
				"videoOperation": "video_translation",
				"targetLanguage": "en",
			},
		}
		if err := ValidateTaskCapability(rawInput, nil, nil); err != nil {
			t.Fatalf("ValidateTaskCapability(video_translation) returned error: %v", err)
		}
		cfg := rawInput["config"].(map[string]any)
		if cfg["mediaProtocolVersion"] != beeftv.MediaProtocolVersion {
			t.Fatalf("expected mediaProtocolVersion=%q, got %#v", beeftv.MediaProtocolVersion, cfg["mediaProtocolVersion"])
		}

		// Missing targetLanguage must be rejected at admission time.
		missingLang := map[string]any{
			"mode": "video",
			"config": map[string]any{
				"channelId":     "beeftv",
				"credentialRef": beeftv.CredentialRef,
				"model":         "seed-audio-1.5-video-translation",
			},
			"referenceVideos": []any{
				map[string]any{"storageKey": "resource:vid-1", "mimeType": "video/mp4"},
			},
			"metadata": map[string]any{"videoOperation": "video_translation"},
		}
		if err := ValidateTaskCapability(missingLang, nil, nil); err == nil {
			t.Fatal("expected missing targetLanguage to be rejected at admission")
		}

		// Missing source video must be rejected at admission time.
		missingVideo := map[string]any{
			"mode": "video",
			"config": map[string]any{
				"channelId":     "beeftv",
				"credentialRef": beeftv.CredentialRef,
				"model":         "seed-audio-1.5-video-translation",
			},
			"metadata": map[string]any{
				"videoOperation": "video_translation",
				"targetLanguage": "en",
			},
		}
		if err := ValidateTaskCapability(missingVideo, nil, nil); err == nil {
			t.Fatal("expected missing reference video to be rejected at admission")
		}
	})

	t.Run("allowsEmptyGenerationPrompt permits video_translation and stem_separation only", func(t *testing.T) {
		if !allowsEmptyGenerationPrompt(Input{Mode: "video", Metadata: map[string]any{"videoOperation": "video_translation"}}) {
			t.Fatal("expected video_translation to permit empty prompt")
		}
		if !allowsEmptyGenerationPrompt(Input{Mode: "audio", Metadata: map[string]any{"audioOperation": "stem_separation"}}) {
			t.Fatal("expected stem_separation to permit empty prompt")
		}
		if allowsEmptyGenerationPrompt(Input{Mode: "audio", Metadata: map[string]any{"audioOperation": "video_dubbing"}}) {
			t.Fatal("expected video_dubbing to require prompt")
		}
		if allowsEmptyGenerationPrompt(Input{Mode: "video", Metadata: map[string]any{}}) {
			t.Fatal("expected standard video task to require prompt")
		}
	})
}
