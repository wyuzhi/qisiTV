package generation

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"qisitv/backend/internal/beeftv"
	"qisitv/backend/internal/modelcatalog"
	"qisitv/backend/internal/protocol"
)

type trackingManagedMediaPort struct {
	sent            bool
	refreshCalls    atomic.Int32
	hintCalls       atomic.Int32
	uploadCacheCall atomic.Int32
	cache           *beeftv.UploadCache
}

func (p *trackingManagedMediaPort) Sent(context.Context) (bool, error) { return p.sent, nil }
func (p *trackingManagedMediaPort) Begin(*http.Request) (bool, error) {
	p.sent = true
	return false, nil
}
func (p *trackingManagedMediaPort) RefreshCredential(context.Context, string, string) (string, string, beeftv.CredentialRefreshStatus) {
	p.refreshCalls.Add(1)
	return "https://official.example/v1", "official-leaked-token", beeftv.CredentialRefreshUpdated
}
func (p *trackingManagedMediaPort) AuthAccountHint(context.Context) (string, string) {
	p.hintCalls.Add(1)
	return "official@example.com", "official@example.com"
}
func (p *trackingManagedMediaPort) UploadCache() *beeftv.UploadCache {
	p.uploadCacheCall.Add(1)
	return p.cache
}

func TestCustomManagedMediaV1IsolatesOfficialCredentialsAndExecutesStemSeparation(t *testing.T) {
	var seenAuth string
	var seenOperation string
	var seenModel string
	wavBytes := []byte("RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x80\xbb\x00\x00\x00\xee\x02\x00\x02\x00\x10\x00data\x00\x00\x00\x00")
	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/models":
			w.Header().Set(beeftv.MediaProtocolHeader, beeftv.MediaProtocolVersion)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"media_protocol": beeftv.MediaDiscovery{
					Version:              beeftv.MediaProtocolVersion,
					SupportedMediaTypes:  []string{"audio", "video"},
					TaskSubmitURL:        "/v1/media/tasks",
					TaskQueryURLTemplate: "/v1/media/tasks/{task_ref}",
					UploadsURL:           "/v1/media/uploads",
				},
				"data": []any{
					map[string]any{
						"id":                         "custom-stem-v1",
						"media_capabilities_version": "custom-v1",
						"media_capabilities": map[string]any{
							"audio": beeftv.MediaCapability{
								Operations:     []string{"stem_separation"},
								ReferenceKinds: []string{"audio"},
								Options:        []string{"output_format", "sample_rate"},
								MaxOutputs:     4,
							},
						},
					},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/media/uploads":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(beeftv.UploadSession{
				UploadURL:    server.URL + "/upload-target",
				UploadMethod: http.MethodPut,
				Ticket:       "ticket-custom-1",
			})
		case r.Method == http.MethodPut && r.URL.Path == "/upload-target":
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodPost && r.URL.Path == "/v1/media/uploads/complete":
			sum := sha256.Sum256(wavBytes)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"url":    server.URL + "/uploaded/source.wav",
				"kind":   "audio",
				"mime":   "audio/wav",
				"bytes":  len(wavBytes),
				"sha256": hex.EncodeToString(sum[:]),
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/media/tasks":
			seenAuth = r.Header.Get("Authorization")
			var req beeftv.MediaRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			seenOperation = req.Operation
			seenModel = req.Model
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(beeftv.MediaTask{
				TaskRef:   req.TaskRef,
				MediaType: "audio",
				Status:    "completed",
				Outputs: []beeftv.MediaOutput{
					{Kind: "audio", URL: server.URL + "/out/vocals.wav", Mime: "audio/wav", Metadata: map[string]any{"stem_type": "vocals", "description": "人声"}},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/out/vocals.wav":
			w.Header().Set("Content-Type", "audio/wav")
			_, _ = w.Write(wavBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	port := &trackingManagedMediaPort{cache: beeftv.NewUploadCache(16, time.Minute)}
	ctx := WithSubmissionKey(WithRuntime(context.Background(), Runtime{
		ManagedMedia: port,
		Limits:       stubLimits{},
		Endpoints:    Endpoints{BeefTVVideoBaseURL: server.URL},
	}), "custom-stem-ref-1")

	input := Input{
		Mode: "audio",
		Config: Config{
			BaseURL:              server.URL + "/v1",
			APIKey:               "byok-custom-secret",
			Model:                "custom-stem-v1",
			MediaProtocolVersion: beeftv.MediaProtocolVersion,
			AudioFormat:          "wav",
			AudioSampleRate:      "48000",
		},
		ReferenceAudios: []Media{
			{ID: "a1", Name: "mix.wav", MimeType: "audio/wav", DataURL: "data:audio/wav;base64," + base64.StdEncoding.EncodeToString(wavBytes)},
		},
		Metadata: map[string]any{
			"audioOperation":  "stem_separation",
			"audioSampleRate": "48000",
		},
	}

	if err := validatePreparedInput(ctx, input); err != nil {
		t.Fatalf("validatePreparedInput should allow compatible custom managed-media-v1 tool: %v", err)
	}
	result, err := RunAudioTask(ctx, input)
	if err != nil {
		t.Fatalf("RunAudioTask failed: %v", err)
	}
	if seenAuth != "Bearer byok-custom-secret" {
		t.Fatalf("expected custom API key auth, got %q", seenAuth)
	}
	if seenOperation != "stem_separation" || seenModel != "custom-stem-v1" {
		t.Fatalf("unexpected request: op=%q model=%q", seenOperation, seenModel)
	}
	if port.refreshCalls.Load() != 0 || port.hintCalls.Load() != 0 || port.uploadCacheCall.Load() != 0 {
		t.Fatalf("official managed auth/cache ports leaked to custom channel: refresh=%d hint=%d cache=%d",
			port.refreshCalls.Load(), port.hintCalls.Load(), port.uploadCacheCall.Load())
	}
	audios, _ := result["audios"].([]map[string]any)
	if len(audios) == 0 && result["audio"] == nil {
		t.Fatalf("expected audio output in result, got %#v", result)
	}
}

func TestCustomManagedMediaV1TransportSSRFAndFailClosedGuards(t *testing.T) {
	// 1. 401 on custom gateway must never trigger official refresh/hint/cache.
	authServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":{"message":"bad custom key"}}`))
	}))
	defer authServer.Close()

	port := &trackingManagedMediaPort{cache: beeftv.NewUploadCache(16, time.Minute)}
	ctx := WithSubmissionKey(WithRuntime(context.Background(), Runtime{
		ManagedMedia: port,
		Limits:       stubLimits{},
		Endpoints:    Endpoints{BeefTVVideoBaseURL: authServer.URL},
	}), "custom-401-ref")

	client, _, err := useManagedMediaEnvelope(ctx, Config{
		BaseURL:              authServer.URL + "/v1",
		APIKey:               "wrong-custom-key",
		Model:                "custom-stem-v1",
		MediaProtocolVersion: beeftv.MediaProtocolVersion,
	}, "audio")
	if err == nil {
		t.Fatal("expected 401 discovery error")
	}
	if client != nil && (client.RefreshCredential != nil || client.AuthAccountHint != nil || client.UploadCache != nil) {
		t.Fatal("custom client must never wire official credential/cache ports")
	}
	if port.refreshCalls.Load() != 0 || port.hintCalls.Load() != 0 || port.uploadCacheCall.Load() != 0 {
		t.Fatalf("401 on custom gateway must never trigger official refresh/hint/cache: refresh=%d hint=%d cache=%d",
			port.refreshCalls.Load(), port.hintCalls.Load(), port.uploadCacheCall.Load())
	}

	// 2. SSRF guard against a 200 OK loopback server under server policy (CANVAS_ALLOW_PRIVATE_UPSTREAMS=false):
	//    verify zero requests leave the host and rejection comes from URL policy.
	t.Run("ssrf blocks loopback when private upstreams disabled", func(t *testing.T) {
		t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "false")
		var loopbackHits atomic.Int32
		okLoopback := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			loopbackHits.Add(1)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"data":[]}`))
		}))
		defer okLoopback.Close()

		otherCtx := WithRuntime(context.Background(), Runtime{
			ManagedMedia: port,
			Endpoints:    Endpoints{BeefTVVideoBaseURL: "https://staging.beeftv.cn"},
		})
		otherClient := customMediaProtocolClient(otherCtx, Config{
			BaseURL:              okLoopback.URL + "/v1",
			APIKey:               "custom-key",
			MediaProtocolVersion: beeftv.MediaProtocolVersion,
		})
		if otherClient.AllowHTTPTest {
			t.Fatal("custom managed-media-v1 client must not inherit AllowHTTPTest from unrelated https override")
		}
		_, err := otherClient.Discover(otherCtx)
		if err == nil || !strings.Contains(err.Error(), "HTTPS") {
			t.Fatalf("expected HTTPS/SSRF policy error, got %v", err)
		}
		if loopbackHits.Load() != 0 {
			t.Fatalf("SSRF guard leaked %d requests to loopback server", loopbackHits.Load())
		}
	})

	// 3. Fail-closed when custom gateway does not list requested mediaType in supported_media_types.
	noAudioServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set(beeftv.MediaProtocolHeader, beeftv.MediaProtocolVersion)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"media_protocol": beeftv.MediaDiscovery{
				Version:              beeftv.MediaProtocolVersion,
				SupportedMediaTypes:  []string{"video"},
				TaskSubmitURL:        "/v1/media/tasks",
				TaskQueryURLTemplate: "/v1/media/tasks/{task_ref}",
				UploadsURL:           "/v1/media/uploads",
			},
			"data": []any{},
		})
	}))
	defer noAudioServer.Close()

	noAudioCtx := WithSubmissionKey(WithRuntime(context.Background(), Runtime{
		ManagedMedia: &trackingManagedMediaPort{},
		Endpoints:    Endpoints{BeefTVVideoBaseURL: noAudioServer.URL},
	}), "custom-no-audio-ref")
	if _, unified, err := useManagedMediaEnvelope(noAudioCtx, Config{
		BaseURL:              noAudioServer.URL + "/v1",
		APIKey:               "custom-key",
		Model:                "custom-stem-v1",
		MediaProtocolVersion: beeftv.MediaProtocolVersion,
	}, "audio"); err == nil || unified {
		t.Fatalf("expected fail-closed error when custom gateway omits audio from supported_media_types, got unified=%v err=%v", unified, err)
	}

	// 4. ValidateMediaTransport & MediaHydrationPolicyFor allow local resource refs on custom managed-media-v1
	//    even when channel has a public-URL-requiring interfaceType like newapi.
	localVideoInput := Input{
		Mode: "video",
		Config: Config{
			BaseURL:              "https://compat.example.com/v1",
			APIKey:               "custom-key",
			Model:                "custom-translate-v1",
			InterfaceType:        "newapi",
			MediaProtocolVersion: beeftv.MediaProtocolVersion,
		},
		ReferenceVideos: []Media{
			{ID: "v1", Name: "clip.mp4", StorageKey: "resource:res-local-1"},
		},
		Metadata: map[string]any{
			"videoOperation": "video_translation",
			"targetLanguage": "en",
		},
	}
	if policy := MediaHydrationPolicyFor(context.Background(), localVideoInput); !policy.KeepLocal || policy.RequireURL {
		t.Fatalf("custom managed-media-v1 video tool should keep local references, got %+v", policy)
	}
	if err := ValidateMediaTransport(context.Background(), localVideoInput); err != nil {
		t.Fatalf("ValidateMediaTransport must allow local reference media for custom managed-media-v1: %v", err)
	}
}

func TestDeclarativeBYOKProtocolExecutesAudioStemAndVideoTranslationTools(t *testing.T) {
	audioManifest := []byte(`{
		"apiVersion": "beeftv.plugin/v2",
		"id": "byok-stem-pkg",
		"name": "BYOK Stem",
		"version": "1.0.0",
		"contributes": {
			"providers": [{
				"id": "byok-stem-api",
				"label": "BYOK Stem API",
				"capabilities": ["audio"],
				"scopes": ["user.custom-channel", "canvas"],
				"operations": ["stem_separation", "video_dubbing"],
				"auth": { "type": "bearer", "field": "apiKey" },
				"create": {
					"method": "POST",
					"path": "/v1/audio/tools",
					"body": {
						"model": { "$ref": "request.model" },
						"operation": { "$ref": "request.operation" },
						"prompt": { "$ref": "request.prompt" },
						"sample_rate": { "$ref": "request.extra.audioSampleRate" },
						"format": { "$ref": "request.output.format" }
					}
				},
				"response": {
					"resultKind": "audio",
					"audios": { "$ref": "response.stems" }
				}
			}]
		}
	}`)
	audioAdapters, err := protocol.LoadInstalledProviders(audioManifest)
	if err != nil {
		t.Fatalf("LoadInstalledProviders audio: %v", err)
	}

	videoManifest := []byte(`{
		"apiVersion": "beeftv.plugin/v2",
		"id": "byok-translate-pkg",
		"name": "BYOK Translate",
		"version": "1.0.0",
		"contributes": {
			"providers": [{
				"id": "byok-translate-api",
				"label": "BYOK Translate API",
				"capabilities": ["video"],
				"scopes": ["user.custom-channel", "canvas"],
				"operations": ["video_translation"],
				"auth": { "type": "bearer", "field": "apiKey" },
				"create": {
					"method": "POST",
					"path": "/v1/video/translate",
					"body": {
						"model": { "$ref": "request.model" },
						"operation": { "$ref": "request.operation" },
						"target_language": { "$ref": "request.extra.targetLanguage" },
						"dialogue_enhancement": { "$ref": "request.extra.dialogueEnhancement" }
					}
				},
				"response": {
					"resultKind": "video",
					"statusPaths": ["$.status"],
					"videos": { "$ref": "response.videos" }
				}
			}]
		}
	}`)
	videoAdapters, err := protocol.LoadInstalledProviders(videoManifest)
	if err != nil {
		t.Fatalf("LoadInstalledProviders video: %v", err)
	}

	var receivedAudioPayload map[string]any
	var receivedVideoPayload map[string]any
	wavBytes := []byte("RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x80\xbb\x00\x00\x00\xee\x02\x00\x02\x00\x10\x00data\x00\x00\x00\x00")
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/audio/tools":
			_ = json.NewDecoder(r.Body).Decode(&receivedAudioPayload)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"stems": []map[string]any{
					{
						"dataUrl":  "data:audio/wav;base64," + base64.StdEncoding.EncodeToString(wavBytes),
						"metadata": map[string]any{"stem_type": "vocals", "description": "主唱人声", "url": "https://ignored.example/override"},
					},
					{
						"dataUrl":  "data:audio/wav;base64," + base64.StdEncoding.EncodeToString(wavBytes),
						"metadata": map[string]any{"stem_type": "bgm", "description": "伴奏音乐"},
					},
				},
			})
		case "/v1/video/translate":
			_ = json.NewDecoder(r.Body).Decode(&receivedVideoPayload)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status": "succeeded",
				"videos": []map[string]any{
					{"dataUrl": "data:video/mp4;base64," + base64.StdEncoding.EncodeToString([]byte("fake-mp4-bytes"))},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	registry, err := protocol.NewRegistry(audioAdapters[0], videoAdapters[0])
	if err != nil {
		t.Fatalf("NewRegistry: %v", err)
	}
	ctx := WithProtocolRegistry(context.Background(), registry)

	// 1. Multi-stem audio separation via BYOK protocol plugin preserves all stems & metadata.
	audioInput := Input{
		Mode:   "audio",
		Prompt: "分离人声和伴奏",
		Config: Config{
			BaseURL:         srv.URL,
			APIKey:          "sk-byok-audio",
			Model:           "demucs-v4",
			InterfaceType:   "byok-stem-api",
			AudioFormat:     "wav",
			AudioSampleRate: "48000",
		},
		Metadata: map[string]any{
			"audioOperation":  "stem_separation",
			"audioSampleRate": "48000",
		},
	}
	audioResult, err := RunAudioTask(ctx, audioInput)
	if err != nil {
		t.Fatalf("RunAudioTask BYOK protocol failed: %v", err)
	}
	if receivedAudioPayload["operation"] != "stem_separation" || receivedAudioPayload["sample_rate"] != "48000" || receivedAudioPayload["format"] != "wav" {
		t.Fatalf("unexpected BYOK audio payload: %#v", receivedAudioPayload)
	}
	rawStems, ok := audioResult["audios"].([]interface{})
	if !ok || len(rawStems) != 2 {
		t.Fatalf("expected 2 stems in audioResult[audios], got %#v", audioResult)
	}
	stem0, _ := rawStems[0].(map[string]interface{})
	stem1, _ := rawStems[1].(map[string]interface{})
	if stem0["stem_type"] != "vocals" || stem0["description"] != "主唱人声" || stem1["stem_type"] != "bgm" {
		t.Fatalf("stem metadata lost in finishProtocolResult: %#v", rawStems)
	}
	if _, leaked := stem0["url"]; leaked {
		t.Fatalf("reserved url key from metadata must not leak onto stem item: %#v", stem0)
	}

	// 2. Video translation admission validation: BYOK direct allowed, system channel NOT bypassed.
	rawVideoTask := map[string]any{
		"mode": "video",
		"config": map[string]any{
			"baseUrl":       srv.URL,
			"apiKey":        "sk-byok-video",
			"model":         "heygen-translate",
			"interfaceType": "byok-translate-api",
		},
		"referenceVideos": []map[string]any{{"id": "v1", "url": "https://cdn.example.com/src.mp4"}},
		"metadata": map[string]any{
			"videoOperation":      "video_translation",
			"targetLanguage":      "ja",
			"dialogueEnhancement": "high",
		},
	}
	if err := ValidateTaskCapability(rawVideoTask, nil, nil); err != nil {
		t.Fatalf("ValidateTaskCapability should accept BYOK video_translation: %v", err)
	}
	systemChannelTask := map[string]any{
		"mode": "video",
		"config": map[string]any{
			"channelId": "sys-channel-1",
			"baseUrl":   srv.URL,
			"model":     "disabled-sys-model",
		},
		"referenceVideos": []map[string]any{{"id": "v1", "url": "https://cdn.example.com/src.mp4"}},
		"metadata": map[string]any{
			"videoOperation": "video_translation",
			"targetLanguage": "ja",
		},
	}
	if err := ValidateTaskCapability(systemChannelTask, nil, nil); err == nil || !strings.Contains(err.Error(), "系统渠道") {
		t.Fatalf("system channel must not bypass ValidateConfiguredTask via videoOperation, got %v", err)
	}

	videoInput := Input{
		Mode: "video",
		Config: Config{
			BaseURL:       srv.URL,
			APIKey:        "sk-byok-video",
			Model:         "heygen-translate",
			InterfaceType: "byok-translate-api",
		},
		Metadata: map[string]any{
			"videoOperation":      "video_translation",
			"targetLanguage":      "ja",
			"dialogueEnhancement": "high",
		},
	}
	req := ProtocolRequestFromInput(videoInput)
	if req.Operation != "video_translation" || req.Extra["targetLanguage"] != "ja" || req.Extra["dialogueEnhancement"] != "high" {
		t.Fatalf("ProtocolRequestFromInput missing video_translation fields: op=%q extra=%#v", req.Operation, req.Extra)
	}
	if _, err := RunVideoTaskWithPolicy(ctx, videoInput, DefaultVideoPollPolicy()); err != nil {
		t.Fatalf("RunVideoTaskWithPolicy BYOK video_translation failed: %v", err)
	}
	if receivedVideoPayload["operation"] != "video_translation" || receivedVideoPayload["target_language"] != "ja" || receivedVideoPayload["dialogue_enhancement"] != "high" {
		t.Fatalf("unexpected BYOK video translation payload: %#v", receivedVideoPayload)
	}
}

func TestParseChannelModelCatalogPropagatesMediaProtocolVersionOnlyWhenDeclared(t *testing.T) {
	withProto := []byte(`{
		"media_protocol": { "version": "managed-media-v1" },
		"data": [
			{
				"id": "custom-depth-tool",
				"media_capabilities_version": "v1",
				"media_capabilities": { "video": { "operations": ["depth_capture"] } }
			},
			{
				"id": "plain-llm"
			}
		]
	}`)
	items, err := modelcatalog.ParseChannelModelCatalog(withProto, "openai")
	if err != nil {
		t.Fatalf("ParseChannelModelCatalog with media_protocol: %v", err)
	}
	byID := map[string]modelcatalog.ChannelModelCatalogItem{}
	for _, item := range items {
		byID[item.ID] = item
	}
	if byID["custom-depth-tool"].MediaProtocolVersion != "managed-media-v1" {
		t.Fatalf("expected managed-media-v1 on media tool item, got %q", byID["custom-depth-tool"].MediaProtocolVersion)
	}
	if byID["plain-llm"].MediaProtocolVersion != "" {
		t.Fatalf("plain model without media capabilities should not carry mediaProtocolVersion, got %q", byID["plain-llm"].MediaProtocolVersion)
	}

	withoutProto := []byte(`{
		"data": [
			{
				"id": "custom-depth-tool",
				"media_capabilities_version": "v1",
				"media_capabilities": { "video": { "operations": ["depth_capture"] } }
			}
		]
	}`)
	items2, err := modelcatalog.ParseChannelModelCatalog(withoutProto, "openai")
	if err != nil {
		t.Fatalf("ParseChannelModelCatalog without media_protocol: %v", err)
	}
	if len(items2) != 1 || items2[0].MediaProtocolVersion != "" {
		t.Fatalf("catalog without top-level media_protocol must leave MediaProtocolVersion empty, got %#v", items2)
	}
}
