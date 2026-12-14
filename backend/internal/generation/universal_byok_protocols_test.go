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
	"testing"
	"time"

	"qisitv/backend/internal/beeftv"
	"qisitv/backend/internal/model"
	"qisitv/backend/internal/protocol"
	"qisitv/backend/internal/topaz"
)

func TestCustomManagedMediaV1ExecutesImageGenerationWithOfficialIsolation(t *testing.T) {
	pngBytes := upscalePNG(t, 32, 32)
	var seenAuth, seenMediaType, seenOp, seenModel string
	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/models":
			w.Header().Set(beeftv.MediaProtocolHeader, beeftv.MediaProtocolVersion)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"media_protocol": beeftv.MediaDiscovery{
					Version:              beeftv.MediaProtocolVersion,
					SupportedMediaTypes:  []string{"image"},
					TaskSubmitURL:        "/v1/media/tasks",
					TaskQueryURLTemplate: "/v1/media/tasks/{task_ref}",
					UploadsURL:           "/v1/media/uploads",
				},
				"data": []any{map[string]any{"id": "custom-img-v1"}},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/media/tasks":
			seenAuth = r.Header.Get("Authorization")
			var req beeftv.MediaRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			seenMediaType = req.MediaType
			seenOp = req.Operation
			seenModel = req.Model
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(beeftv.MediaTask{
				TaskRef:   req.TaskRef,
				MediaType: "image",
				Status:    "completed",
				Outputs: []beeftv.MediaOutput{
					{Kind: "image", URL: server.URL + "/out/generated.png", Mime: "image/png"},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/out/generated.png":
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(pngBytes)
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
	}), "custom-image-ref-1")

	input := Input{
		Mode:   "image",
		Prompt: "studio portrait lighting",
		Config: Config{
			ChannelID:            "custom-img-gw",
			BaseURL:              server.URL + "/v1",
			APIKey:               "byok-img-secret",
			Model:                "custom-img-v1",
			MediaProtocolVersion: beeftv.MediaProtocolVersion,
			Size:                 "1024x1024",
		},
	}

	if err := validatePreparedInput(ctx, input); err != nil {
		t.Fatalf("validatePreparedInput rejected custom managed-media-v1 image: %v", err)
	}
	res, err := RunImageTask(ctx, input)
	if err != nil {
		t.Fatalf("RunImageTask custom managed-media-v1 failed: %v", err)
	}
	if seenAuth != "Bearer byok-img-secret" || seenMediaType != "image" || seenOp != "generate" || seenModel != "custom-img-v1" {
		t.Fatalf("unexpected custom image request: auth=%q media=%q op=%q model=%q", seenAuth, seenMediaType, seenOp, seenModel)
	}
	if port.refreshCalls.Load() != 0 || port.hintCalls.Load() != 0 || port.uploadCacheCall.Load() != 0 {
		t.Fatalf("official managed ports leaked to custom image gateway: refresh=%d hint=%d cache=%d",
			port.refreshCalls.Load(), port.hintCalls.Load(), port.uploadCacheCall.Load())
	}
	if res["imageUrl"] == nil && res["images"] == nil {
		t.Fatalf("expected generated image output, got %#v", res)
	}
}

func TestCustomUpscaleManagedMediaV1AndProtocolPlugin(t *testing.T) {
	t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "true")
	srcPNG := upscalePNG(t, 64, 48)
	outPNG := upscalePNG(t, 128, 96)

	t.Run("managed-media-v1 custom upscale gateway", func(t *testing.T) {
		var seenAuth, seenMediaType, seenOp, seenModel string
		var seenFactor float64
		var server *httptest.Server
		server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/v1/models":
				w.Header().Set(beeftv.MediaProtocolHeader, beeftv.MediaProtocolVersion)
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"media_protocol": beeftv.MediaDiscovery{
						Version:              beeftv.MediaProtocolVersion,
						SupportedMediaTypes:  []string{"upscale"},
						TaskSubmitURL:        "/v1/media/tasks",
						TaskQueryURLTemplate: "/v1/media/tasks/{task_ref}",
						UploadsURL:           "/v1/media/uploads",
					},
					"data": []any{
						map[string]any{
							"id":                         "custom-upscaler-v1",
							"media_capabilities_version": "custom-v1",
							"media_capabilities": map[string]any{
								"upscale": beeftv.MediaCapability{
									Operations:     []string{"upscale"},
									ReferenceKinds: []string{"image"},
									Options:        []string{"upscale_factor", "output_format"},
									MaxOutputs:     1,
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
					Ticket:       "ticket-up-1",
				})
			case r.Method == http.MethodPut && r.URL.Path == "/upload-target":
				w.WriteHeader(http.StatusOK)
			case r.Method == http.MethodPost && r.URL.Path == "/v1/media/uploads/complete":
				sum := sha256.Sum256(srcPNG)
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"url":    server.URL + "/uploaded/src.png",
					"kind":   "image",
					"mime":   "image/png",
					"bytes":  len(srcPNG),
					"sha256": hex.EncodeToString(sum[:]),
				})
			case r.Method == http.MethodPost && r.URL.Path == "/v1/media/tasks":
				seenAuth = r.Header.Get("Authorization")
				var req beeftv.MediaRequest
				_ = json.NewDecoder(r.Body).Decode(&req)
				seenMediaType = req.MediaType
				seenOp = req.Operation
				seenModel = req.Model
				if f, ok := req.Options["upscale_factor"].(float64); ok {
					seenFactor = f
				}
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(beeftv.MediaTask{
					TaskRef:   req.TaskRef,
					MediaType: "upscale",
					Status:    "completed",
					Outputs: []beeftv.MediaOutput{
						{Kind: "image", URL: server.URL + "/out/up.png", Mime: "image/png"},
					},
				})
			case r.Method == http.MethodGet && r.URL.Path == "/out/up.png":
				w.Header().Set("Content-Type", "image/png")
				_, _ = w.Write(outPNG)
			default:
				http.NotFound(w, r)
			}
		}))
		defer server.Close()

		localCfg, _ := json.Marshal(map[string]any{
			"channels": []any{
				map[string]any{
					"id":      "custom-up-gw",
					"baseUrl": server.URL + "/v1",
					"apiKey":  "byok-up-secret",
					"enabled": true,
					"models":  []string{"custom-upscaler-v1"},
					"modelProfiles": []any{
						map[string]any{
							"model":                    "custom-upscaler-v1",
							"capability":               "image",
							"mediaProtocolVersion":     beeftv.MediaProtocolVersion,
							"mediaCapabilitiesVersion": "custom-v1",
							"mediaCapabilities": map[string]any{
								"upscale": map[string]any{
									"operations":     []string{"upscale"},
									"referenceKinds": []string{"image"},
									"maxOutputs":     1,
								},
							},
						},
					},
				},
			},
		})
		ensureMeta := func(context.Context, string, string) (*model.Resource, error) {
			return &model.Resource{ID: "source", Status: model.ResourceStatusReady, Kind: "image", MimeType: "image/png", Width: 64, Height: 48}, nil
		}
		noOfficialCred := func() (string, string, string, string, error) {
			t.Fatal("official BeefTV credentials must not be queried for custom upscale channel")
			return "", "", "", "", nil
		}

		req := topaz.Request{
			ResourceID:        "source",
			ChannelID:         "custom-up-gw",
			Mode:              "precision",
			Model:             "custom-upscaler-v1",
			Scale:             2,
			OutputFormat:      "png",
			ClientOperationID: "op-custom-up-1",
		}
		if _, err := EstimateMediaUpscale(context.Background(), "user-1", req, ensureMeta, noOfficialCred, nil); err == nil {
			t.Fatal("EstimateMediaUpscale must reject custom channels instead of querying official billing")
		}

		ctx := WithLocalModelConfigReader(context.Background(), func() ([]byte, error) { return localCfg, nil })
		input, payload, err := BuildMediaUpscaleTaskPayload(ctx, "user-1", req, ensureMeta, noOfficialCred, nil)
		if err != nil {
			t.Fatalf("BuildMediaUpscaleTaskPayload custom managed-media-v1 failed: %v", err)
		}
		if TaskProvider(input) != "custom-up-gw" {
			t.Fatalf("TaskProvider = %q, want custom-up-gw", TaskProvider(input))
		}
		if cfgMap, _ := payload["config"].(map[string]any); cfgMap["credentialRef"] == beeftv.CredentialRef {
			t.Fatal("custom upscale payload must never stamp official beeftv credentialRef")
		}

		port := &trackingManagedMediaPort{cache: beeftv.NewUploadCache(16, time.Minute)}
		runCtx := WithSubmissionKey(WithRuntime(context.Background(), Runtime{
			Call:         CallMeta{UserID: "user-1"},
			Resources:    newLocalUpscaleResources(t, "image", srcPNG),
			ManagedMedia: port,
			Limits:       stubLimits{},
			Endpoints:    Endpoints{BeefTVVideoBaseURL: server.URL},
		}), "custom-up-ref-1")

		res, err := RunUpscaleTask(runCtx, input)
		if err != nil {
			t.Fatalf("RunUpscaleTask custom managed-media-v1 failed: %v", err)
		}
		if seenAuth != "Bearer byok-up-secret" || seenMediaType != "upscale" || seenOp != "upscale" || seenModel != "custom-upscaler-v1" || seenFactor != 2 {
			t.Fatalf("unexpected custom upscale call: auth=%q media=%q op=%q model=%q factor=%v", seenAuth, seenMediaType, seenOp, seenModel, seenFactor)
		}
		if port.refreshCalls.Load() != 0 || port.hintCalls.Load() != 0 || port.uploadCacheCall.Load() != 0 {
			t.Fatalf("official managed ports leaked to custom upscale gateway")
		}
		if res["imageUrl"] == nil && res["images"] == nil {
			t.Fatalf("expected upscaled image result, got %#v", res)
		}
	})

	t.Run("declarative protocol plugin declaring operations:[upscale]", func(t *testing.T) {
		manifest := []byte(`{
			"apiVersion": "beeftv.plugin/v3",
			"id": "custom-byok-upscale",
			"name": "Custom BYOK Upscale",
			"version": "1.0.0",
			"contributes": {
				"providers": [{
					"id": "custom-byok-upscale-api",
					"label": "Custom Upscale API",
					"capabilities": ["image"],
					"scopes": ["user.custom-channel", "canvas"],
					"operations": ["upscale"],
					"auth": { "type": "bearer", "field": "apiKey" },
					"create": {
						"method": "POST",
						"path": "/v1/upscale",
						"body": {
							"model": { "$ref": "request.model" },
							"operation": { "$ref": "request.operation" },
							"factor": { "$ref": "request.extra.upscaleFactor" },
							"format": { "$ref": "request.extra.outputFormat" },
							"image": { "$first": { "$map": { "from": { "$ref": "request.images" }, "as": "media", "in": { "$ref": "media.value" } } } }
						}
					},
					"response": {
						"status": "succeeded",
						"images": { "$ref": "response.images" }
					}
				}]
			}
		}`)
		adapters, err := protocol.LoadInstalledProviders(manifest)
		if err != nil || len(adapters) != 1 {
			t.Fatalf("LoadInstalledProviders failed: %v", err)
		}
		reg, err := protocol.NewRegistry(adapters...)
		if err != nil {
			t.Fatalf("NewRegistry failed: %v", err)
		}

		var seenBody map[string]any
		var seenAuth string
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/v1/upscale" {
				http.NotFound(w, r)
				return
			}
			seenAuth = r.Header.Get("Authorization")
			_ = json.NewDecoder(r.Body).Decode(&seenBody)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"images": []string{"data:image/png;base64," + base64.StdEncoding.EncodeToString(outPNG)},
			})
		}))
		defer server.Close()

		localCfg, _ := json.Marshal(map[string]any{
			"channels": []any{
				map[string]any{
					"id":            "my-upscaler",
					"baseUrl":       server.URL,
					"apiKey":        "plugin-up-key",
					"enabled":       true,
					"interfaceType": "custom-byok-upscale-api",
					"models":        []string{"realesrgan-x2"},
				},
			},
		})
		ensureMeta := func(context.Context, string, string) (*model.Resource, error) {
			return &model.Resource{ID: "source", Status: model.ResourceStatusReady, Kind: "image", MimeType: "image/png", Width: 64, Height: 48}, nil
		}
		ctx := WithBYOKMediaToolContext(context.Background(), func() ([]byte, error) { return localCfg, nil }, reg)
		input, _, err := BuildMediaUpscaleTaskPayload(ctx, "user-1", topaz.Request{
			ResourceID:        "source",
			ChannelID:         "my-upscaler",
			Mode:              "precision",
			Model:             "realesrgan-x2",
			Scale:             2,
			OutputFormat:      "png",
			ClientOperationID: "op-plugin-up-1",
		}, ensureMeta, nil, nil)
		if err != nil {
			t.Fatalf("BuildMediaUpscaleTaskPayload protocol plugin failed: %v", err)
		}

		runCtx := WithProtocolRegistry(WithRuntime(context.Background(), Runtime{
			Call:      CallMeta{UserID: "user-1"},
			Resources: newLocalUpscaleResources(t, "image", srcPNG),
			Limits:    stubLimits{},
		}), reg)
		res, err := RunUpscaleTask(runCtx, input)
		if err != nil {
			t.Fatalf("RunUpscaleTask protocol plugin failed: %v", err)
		}
		if seenAuth != "Bearer plugin-up-key" {
			t.Fatalf("unexpected auth header: %q", seenAuth)
		}
		if seenBody["operation"] != "upscale" || seenBody["factor"] != float64(2) || seenBody["model"] != "realesrgan-x2" {
			t.Fatalf("unexpected plugin upscale body: %#v", seenBody)
		}
		if imgStr, _ := seenBody["image"].(string); !strings.HasPrefix(imgStr, "data:image/png;base64,") {
			t.Fatalf("expected inline hydrated data URL, got %q", imgStr)
		}
		if res["imageUrl"] == nil && res["images"] == nil {
			t.Fatalf("expected upscaled image result, got %#v", res)
		}
	})
}

func TestCustomSmartEraseManagedMediaV1AndProtocolPlugin(t *testing.T) {
	t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "true")
	clipBytes := upscaleClip(t, 64, 48, false)

	t.Run("managed-media-v1 custom smart erase gateway", func(t *testing.T) {
		var seenAuth, seenOp, seenModel string
		var seenOptions map[string]any
		var server *httptest.Server
		server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/v1/models":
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
					"data": []any{
						map[string]any{
							"id":                         "custom-erase-v1",
							"media_capabilities_version": "custom-v1",
							"media_capabilities": map[string]any{
								"video": beeftv.MediaCapability{
									Operations:     []string{"subtitle_erase", "watermark_erase", "privacy_protect"},
									ReferenceKinds: []string{"video"},
									MaxOutputs:     1,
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
					Ticket:       "ticket-erase-1",
				})
			case r.Method == http.MethodPut && r.URL.Path == "/upload-target":
				w.WriteHeader(http.StatusOK)
			case r.Method == http.MethodPost && r.URL.Path == "/v1/media/uploads/complete":
				sum := sha256.Sum256(clipBytes)
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"url":    server.URL + "/uploaded/src.mp4",
					"kind":   "video",
					"mime":   "video/mp4",
					"bytes":  len(clipBytes),
					"sha256": hex.EncodeToString(sum[:]),
				})
			case r.Method == http.MethodPost && r.URL.Path == "/v1/media/tasks":
				seenAuth = r.Header.Get("Authorization")
				var req beeftv.MediaRequest
				_ = json.NewDecoder(r.Body).Decode(&req)
				seenOp = req.Operation
				seenModel = req.Model
				seenOptions = req.Options
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(beeftv.MediaTask{
					TaskRef:   req.TaskRef,
					MediaType: "video",
					Status:    "completed",
					Outputs: []beeftv.MediaOutput{
						{Kind: "video", URL: server.URL + "/out/clean.mp4", Mime: "video/mp4"},
					},
				})
			case r.Method == http.MethodGet && r.URL.Path == "/out/clean.mp4":
				w.Header().Set("Content-Type", "video/mp4")
				_, _ = w.Write(clipBytes)
			default:
				http.NotFound(w, r)
			}
		}))
		defer server.Close()

		localCfg, _ := json.Marshal(map[string]any{
			"channels": []any{
				map[string]any{
					"id":      "custom-erase-gw",
					"baseUrl": server.URL + "/v1",
					"apiKey":  "byok-erase-secret",
					"enabled": true,
					"models":  []string{"custom-erase-v1"},
					"modelProfiles": []any{
						map[string]any{
							"model":                    "custom-erase-v1",
							"mediaProtocolVersion":     beeftv.MediaProtocolVersion,
							"mediaCapabilitiesVersion": "custom-v1",
							"mediaCapabilities": map[string]any{
								"video": map[string]any{
									"operations":     []string{"subtitle_erase", "watermark_erase", "privacy_protect"},
									"referenceKinds": []string{"video"},
									"maxOutputs":     1,
								},
							},
						},
					},
				},
			},
		})
		ensureMeta := func(context.Context, string, string) (*model.Resource, error) {
			return &model.Resource{ID: "source", Status: model.ResourceStatusReady, Kind: "video", MimeType: "video/mp4", Width: 64, Height: 48, DurationMs: 1000}, nil
		}
		noOfficialCred := func() (string, string, string, string, error) {
			t.Fatal("official BeefTV credentials must not be queried for custom smart erase channel")
			return "", "", "", "", nil
		}
		req := SubtitleEraseRequest{
			ResourceID:        "source",
			ChannelID:         "custom-erase-gw",
			Model:             "custom-erase-v1",
			EraseType:         "watermark",
			EraseMethod:       "auto",
			WatermarkModel:    "basic",
			ClientOperationID: "op-custom-erase-1",
		}
		if _, err := EstimateVideoSubtitleErase(context.Background(), "user-1", req, ensureMeta, noOfficialCred, nil); err == nil {
			t.Fatal("EstimateVideoSubtitleErase must reject custom channels")
		}

		ctx := WithLocalModelConfigReader(context.Background(), func() ([]byte, error) { return localCfg, nil })
		input, payload, err := BuildVideoSubtitleEraseTaskPayload(ctx, "user-1", req, ensureMeta, noOfficialCred)
		if err != nil {
			t.Fatalf("BuildVideoSubtitleEraseTaskPayload custom failed: %v", err)
		}
		if TaskProvider(input) != "custom-erase-gw" {
			t.Fatalf("TaskProvider = %q, want custom-erase-gw", TaskProvider(input))
		}
		if cfgMap, _ := payload["config"].(map[string]any); cfgMap["credentialRef"] == beeftv.CredentialRef {
			t.Fatal("custom smart erase payload must not stamp official credentialRef")
		}

		port := &trackingManagedMediaPort{cache: beeftv.NewUploadCache(16, time.Minute)}
		runCtx := WithSubmissionKey(WithRuntime(context.Background(), Runtime{
			Call:         CallMeta{UserID: "user-1"},
			Resources:    newLocalUpscaleResources(t, "video", clipBytes),
			ManagedMedia: port,
			Limits:       stubLimits{},
			Endpoints:    Endpoints{BeefTVVideoBaseURL: server.URL},
		}), "custom-erase-ref-1")
		res, err := RunSubtitleEraseTask(runCtx, input)
		if err != nil {
			t.Fatalf("RunSubtitleEraseTask custom managed-media-v1 failed: %v", err)
		}
		if seenAuth != "Bearer byok-erase-secret" || seenOp != "watermark_erase" || seenModel != "custom-erase-v1" {
			t.Fatalf("unexpected custom smart erase call: auth=%q op=%q model=%q", seenAuth, seenOp, seenModel)
		}
		if seenOptions["erase_type"] != "watermark" {
			t.Fatalf("expected erase_type=watermark in options, got %#v", seenOptions)
		}
		if port.refreshCalls.Load() != 0 || port.hintCalls.Load() != 0 || port.uploadCacheCall.Load() != 0 {
			t.Fatalf("official managed ports leaked to custom smart erase gateway")
		}
		if res["video"] == nil && res["videoUrl"] == nil && res["videos"] == nil {
			t.Fatalf("expected clean video output, got %#v", res)
		}
	})

	t.Run("declarative protocol plugin declaring privacy_protect", func(t *testing.T) {
		manifest := []byte(`{
			"apiVersion": "beeftv.plugin/v3",
			"id": "custom-byok-erase",
			"name": "Custom BYOK Erase",
			"version": "1.0.0",
			"contributes": {
				"providers": [{
					"id": "custom-byok-erase-api",
					"label": "Custom Erase API",
					"capabilities": ["video"],
					"scopes": ["user.custom-channel", "canvas"],
					"operations": ["subtitle_erase", "watermark_erase", "privacy_protect"],
					"auth": { "type": "bearer", "field": "apiKey" },
					"create": {
						"method": "POST",
						"path": "/v1/erase",
						"body": {
							"model": { "$ref": "request.model" },
							"op": { "$ref": "request.operation" },
							"video": { "$first": { "$map": { "from": { "$ref": "request.videos" }, "as": "media", "in": { "$ref": "media.value" } } } },
							"privacyModel": { "$ref": "request.extra.privacyModel" },
							"targets": { "$ref": "request.extra.privacyTargets" }
						}
					},
					"response": {
						"status": "succeeded",
						"videos": { "$ref": "response.videos" }
					}
				}]
			}
		}`)
		adapters, err := protocol.LoadInstalledProviders(manifest)
		if err != nil || len(adapters) != 1 {
			t.Fatalf("LoadInstalledProviders failed: %v", err)
		}
		reg, err := protocol.NewRegistry(adapters...)
		if err != nil {
			t.Fatalf("NewRegistry failed: %v", err)
		}

		var seenBody map[string]any
		var server *httptest.Server
		server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/erase":
				_ = json.NewDecoder(r.Body).Decode(&seenBody)
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"videos": []string{server.URL + "/out/masked.mp4"},
				})
			case "/out/masked.mp4":
				w.Header().Set("Content-Type", "video/mp4")
				_, _ = w.Write(clipBytes)
			default:
				http.NotFound(w, r)
			}
		}))
		defer server.Close()

		localCfg, _ := json.Marshal(map[string]any{
			"channels": []any{
				map[string]any{
					"id":            "my-eraser",
					"baseUrl":       server.URL,
					"apiKey":        "erase-plugin-key",
					"enabled":       true,
					"interfaceType": "custom-byok-erase-api",
					"models":        []string{"privacy-blur-v1"},
				},
			},
		})
		ensureMeta := func(context.Context, string, string) (*model.Resource, error) {
			return &model.Resource{ID: "source", Status: model.ResourceStatusReady, Kind: "video", MimeType: "video/mp4", Width: 64, Height: 48, DurationMs: 1000}, nil
		}
		ctx := WithBYOKMediaToolContext(context.Background(), func() ([]byte, error) { return localCfg, nil }, reg)
		input, _, err := BuildVideoSubtitleEraseTaskPayload(ctx, "user-1", SubtitleEraseRequest{
			ResourceID:        "source",
			ChannelID:         "my-eraser",
			Model:             "privacy-blur-v1",
			EraseType:         "privacy",
			PrivacyModel:      "mosaic",
			PrivacyTargets:    []string{"face"},
			ClientOperationID: "op-plugin-erase-1",
		}, ensureMeta, nil)
		if err != nil {
			t.Fatalf("BuildVideoSubtitleEraseTaskPayload plugin failed: %v", err)
		}

		runCtx := WithProtocolRegistry(WithRuntime(context.Background(), Runtime{
			Call:      CallMeta{UserID: "user-1"},
			Resources: newLocalUpscaleResources(t, "video", clipBytes),
			Limits:    stubLimits{},
		}), reg)
		res, err := RunSubtitleEraseTask(runCtx, input)
		if err != nil {
			t.Fatalf("RunSubtitleEraseTask plugin failed: %v", err)
		}
		if seenBody["op"] != "privacy_protect" || seenBody["privacyModel"] != "mosaic" || seenBody["model"] != "privacy-blur-v1" {
			t.Fatalf("unexpected plugin smart erase body: %#v", seenBody)
		}
		if res["video"] == nil && res["videoUrl"] == nil && res["videos"] == nil {
			t.Fatalf("expected video result, got %#v", res)
		}
	})
}

func TestProtocolOperationCapabilityValidationMatrix(t *testing.T) {
	cases := []struct {
		name         string
		capabilities []string
		operations   []string
		wantErr      bool
	}{
		{name: "upscale image valid", capabilities: []string{"image"}, operations: []string{"upscale"}},
		{name: "upscale video valid", capabilities: []string{"video"}, operations: []string{"upscale"}},
		{name: "upscale audio invalid", capabilities: []string{"audio"}, operations: []string{"upscale"}, wantErr: true},
		{name: "smart erase video valid", capabilities: []string{"video"}, operations: []string{"subtitle_erase", "watermark_erase", "privacy_protect"}},
		{name: "smart erase image invalid", capabilities: []string{"image"}, operations: []string{"subtitle_erase"}, wantErr: true},
		{name: "transcription audio valid", capabilities: []string{"audio"}, operations: []string{"transcription"}},
		{name: "transcription text invalid", capabilities: []string{"text"}, operations: []string{"transcription"}, wantErr: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			raw, _ := json.Marshal(map[string]any{
				"apiVersion": "beeftv.plugin/v3",
				"id":         "op-check-pkg",
				"name":       "Op Check",
				"version":    "1.0.0",
				"contributes": map[string]any{
					"providers": []any{
						map[string]any{
							"id":           "op-check",
							"label":        "Op Check",
							"capabilities": tc.capabilities,
							"scopes":       []string{"user.custom-channel"},
							"operations":   tc.operations,
							"auth":         map[string]any{"type": "bearer", "field": "apiKey"},
							"create":       map[string]any{"method": "POST", "path": "/v1/run", "body": map[string]any{"model": map[string]any{"$ref": "request.model"}}},
							"response":     map[string]any{"status": "succeeded"},
						},
					},
				},
			})
			_, err := protocol.LoadInstalledProviders(raw)
			if tc.wantErr && err == nil {
				t.Fatalf("expected error for %s, got nil", tc.name)
			}
			if !tc.wantErr && err != nil {
				t.Fatalf("unexpected error for %s: %v", tc.name, err)
			}
		})
	}
}

func TestCustomManagedMediaV1StrictGatewayFiltersUndeclaredImageOptions(t *testing.T) {
	pngBytes := upscalePNG(t, 16, 16)
	var seenOptions map[string]any
	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/models":
			w.Header().Set(beeftv.MediaProtocolHeader, beeftv.MediaProtocolVersion)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"media_protocol": beeftv.MediaDiscovery{
					Version:              beeftv.MediaProtocolVersion,
					SupportedMediaTypes:  []string{"image"},
					TaskSubmitURL:        "/v1/media/tasks",
					TaskQueryURLTemplate: "/v1/media/tasks/{task_ref}",
					UploadsURL:           "/v1/media/uploads",
				},
				"data": []any{map[string]any{
					"id":                         "strict-image-pro",
					"media_capabilities_version": "1",
					"media_capabilities": map[string]any{
						"image": map[string]any{
							"operations":  []string{"generate"},
							"options":     []string{"size"},
							"max_outputs": 1,
						},
					},
				}},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/media/tasks":
			var req beeftv.MediaRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			seenOptions = req.Options
			for k := range req.Options {
				if k != "size" {
					w.WriteHeader(http.StatusBadRequest)
					_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": "invalid_option", "message": "undeclared option " + k}})
					return
				}
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(beeftv.MediaTask{
				TaskRef:   req.TaskRef,
				MediaType: "image",
				Status:    "completed",
				Outputs:   []beeftv.MediaOutput{{Kind: "image", URL: server.URL + "/out/strict.png", Mime: "image/png"}},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/out/strict.png":
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(pngBytes)
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	port := &trackingManagedMediaPort{cache: beeftv.NewUploadCache(8, time.Minute)}
	ctx := WithSubmissionKey(WithRuntime(context.Background(), Runtime{
		ManagedMedia: port,
		Limits:       stubLimits{},
		Endpoints:    Endpoints{BeefTVVideoBaseURL: server.URL},
	}), "strict-image-ref-1")

	input := Input{
		Mode:   "image",
		Prompt: "minimalist desk lamp",
		Config: Config{
			ChannelID:            "strict-gw",
			BaseURL:              server.URL + "/v1",
			APIKey:               "byok-secret",
			Model:                "strict-image-pro",
			MediaProtocolVersion: beeftv.MediaProtocolVersion,
			Size:                 "1024x1024",
			Count:                "2",
			Quality:              "high",
		},
	}
	if _, err := RunImageTask(ctx, input); err != nil {
		t.Fatalf("strict gateway should succeed after filtering undeclared options, got: %v", err)
	}
	if len(seenOptions) != 1 || seenOptions["size"] != "1024x1024" {
		t.Fatalf("expected only declared option size=1024x1024, got %+v", seenOptions)
	}
}

func TestLocalBYOKMediaCapabilitiesDecodeCamelCaseReferenceKinds(t *testing.T) {
	raw := []byte(`{
		"channels": [{
			"id": "camel-upscale",
			"baseUrl": "https://api.example.com/v1",
			"apiKey": "sk-test",
			"enabled": true,
			"modelProfiles": [{
				"model": "img-only-up",
				"capability": "image",
				"mediaProtocolVersion": "managed-media-v1",
				"mediaCapabilities": {
					"upscale": {
						"operations": ["upscale"],
						"referenceKinds": ["image"],
						"maxOutputs": 1
					}
				}
			}]
		}]
	}`)
	var snap localBYOKConfigSnapshot
	if err := json.Unmarshal(raw, &snap); err != nil {
		t.Fatalf("unmarshal camelCase snapshot failed: %v", err)
	}
	caps := snap.Channels[0].ModelProfiles[0].MediaCapabilities
	if !mediaCapabilitiesSupportOperation(caps, "image", "upscale") {
		t.Fatal("expected image upscale to be supported when camelCase referenceKinds includes image")
	}
	if mediaCapabilitiesSupportOperation(caps, "video", "upscale") {
		t.Fatal("expected video upscale to be rejected when camelCase referenceKinds only declares image")
	}
}
