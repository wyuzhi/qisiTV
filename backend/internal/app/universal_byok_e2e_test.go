package app

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"image"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"qisitv/backend/internal/beeftv"
	"qisitv/backend/internal/generation"
	"qisitv/backend/internal/model"
	"qisitv/backend/internal/protocol"
	"qisitv/backend/internal/topaz"
)

// TestLocalModeCustomUpscaleAndSmartEraseCreateAndExecuteEndToEnd verifies the
// full desktop local-mode admission and execution pipeline (CreateMediaUpscale /
// CreateVideoSubtitleErase -> CreateTask -> SelectCatalogTask ->
// ValidateCatalogCapability -> ValidateTaskMediaTransport -> ResolveProviderConfig
// -> generation.Execute) with zero official BeefTV connection, using the public
// X-BeefTV-Media-Protocol header, plus fail-closed recovery when a custom plugin
// is unavailable.
func TestLocalModeCustomUpscaleAndSmartEraseCreateAndExecuteEndToEnd(t *testing.T) {
	t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "true")
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")

	var pngBuf bytes.Buffer
	if err := png.Encode(&pngBuf, image.NewNRGBA(image.Rect(0, 0, 4, 4))); err != nil {
		t.Fatal(err)
	}
	pngBytes := pngBuf.Bytes()
	pngSum := sha256.Sum256(pngBytes)

	videoBytes, err := os.ReadFile("testdata/reference-fragmented-30fps.mp4")
	if err != nil {
		t.Fatal(err)
	}

	var upscaleSubmits, eraseSubmits atomic.Int32
	var seenPublicHeader atomic.Bool
	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/models":
			if r.Header.Get(beeftv.PublicMediaProtocolHeader) == beeftv.MediaProtocolVersion {
				seenPublicHeader.Store(true)
			}
			// Third-party gateway responds ONLY with the documented public header.
			w.Header().Set(beeftv.PublicMediaProtocolHeader, beeftv.MediaProtocolVersion)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"media_protocol": beeftv.MediaDiscovery{
					Version:              beeftv.MediaProtocolVersion,
					SupportedMediaTypes:  []string{"image", "video", "upscale"},
					TaskSubmitURL:        "/v1/media/tasks",
					TaskQueryURLTemplate: "/v1/media/tasks/{task_ref}",
					UploadsURL:           "/v1/media/uploads",
				},
				"data": []any{
					map[string]any{
						"id":                         "byok-upscale-v1",
						"media_capabilities_version": "v1",
						"media_capabilities": map[string]any{
							"upscale": beeftv.MediaCapability{
								Operations:     []string{"upscale"},
								Options:        []string{"upscale_factor", "output_format"},
								ReferenceKinds: []string{"image"},
								MaxOutputs:     1,
							},
						},
					},
				},
			})
		case "/v1/media/uploads":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(beeftv.UploadSession{Ticket: "t-up-1", UploadURL: server.URL + "/put-up", UploadMethod: "PUT"})
		case "/put-up":
			_, _ = io.ReadAll(r.Body)
			w.WriteHeader(http.StatusOK)
		case "/v1/media/uploads/complete":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(beeftv.UploadedMedia{URL: server.URL + "/src.png", Kind: "image", Mime: "image/png", Bytes: int64(len(pngBytes)), SHA256: hex.EncodeToString(pngSum[:])})
		case "/v1/media/tasks":
			upscaleSubmits.Add(1)
			if r.Header.Get("Authorization") != "Bearer byok-upscale-secret" {
				t.Errorf("wrong auth header: %q", r.Header.Get("Authorization"))
			}
			var req beeftv.MediaRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(beeftv.MediaTask{
				TaskRef:   req.TaskRef,
				TaskID:    "byok-up-job-1",
				MediaType: "upscale",
				Status:    "completed",
				Outputs:   []beeftv.MediaOutput{{Kind: "image", URL: server.URL + "/out.png", Mime: "image/png"}},
			})
		case "/out.png":
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(pngBytes)
		case "/v1/erase":
			eraseSubmits.Add(1)
			if r.Header.Get("Authorization") != "Bearer byok-erase-secret" {
				t.Errorf("wrong erase auth: %q", r.Header.Get("Authorization"))
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status":    "succeeded",
				"video_url": server.URL + "/erased.mp4",
			})
		case "/erased.mp4":
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write(videoBytes)
		default:
			t.Errorf("unexpected HTTP request %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()

	svc, canvasID, _ := newAssistantTurnService(t)
	db := svc.repo.DB()
	defer closeDB(t, db)
	owner, err := svc.WorkspaceOwner("local")
	if err != nil {
		t.Fatal(err)
	}

	// Register a custom declarative smart-erase plugin in the service protocol registry.
	manifest := `{
		"apiVersion": "beeftv.plugin/v3",
		"id": "custom-erase-e2e",
		"name": "Custom Erase E2E",
		"version": "1.0.0",
		"contributes": {
			"providers": [{
				"id": "custom-erase-proto",
				"label": "Custom Erase Proto",
				"capabilities": ["video"],
				"scopes": ["user.custom-channel", "canvas"],
				"operations": ["watermark_erase"],
				"auth": {"type": "bearer", "field": "apiKey"},
				"create": {
					"method": "POST",
					"path": "/v1/erase",
					"contentType": "application/json",
					"body": {
						"model": {"$ref": "request.model"},
						"operation": {"$ref": "request.operation"},
						"video": {"$first": {"$map": {"from": {"$ref": "request.videos"}, "as": "media", "in": {"$ref": "media.value"}}}}
					}
				},
				"response": {
					"status": {"$ref": "response.status"},
					"videos": {"$ref": "response.video_url"}
				}
			}]
		}
	}`
	adapters, err := protocol.LoadInstalledProviders([]byte(manifest))
	if err != nil {
		t.Fatalf("LoadInstalledProviders: %v", err)
	}
	svc.protocolRegistry().Register(adapters[0])

	// Persist custom channels in local-model-config.json (NO official BeefTV connection).
	localCfg, _ := json.Marshal(map[string]any{
		"channels": []any{
			map[string]any{
				"id":      "custom-gw",
				"name":    "Custom Managed GW",
				"baseUrl": server.URL + "/v1",
				"apiKey":  "byok-upscale-secret",
				"enabled": true,
				"models":  []string{"byok-upscale-v1"},
				"modelProfiles": []any{
					map[string]any{
						"model":                    "byok-upscale-v1",
						"capability":               "",
						"mediaProtocolVersion":     beeftv.MediaProtocolVersion,
						"mediaCapabilitiesVersion": "v1",
						"mediaCapabilities": map[string]any{
							"upscale": map[string]any{
								"operations":     []string{"upscale"},
								"options":        []string{"upscale_factor", "output_format"},
								"referenceKinds": []string{"image"},
								"maxOutputs":     1,
							},
						},
					},
				},
			},
			map[string]any{
				"id":            "erase-ch",
				"name":          "Custom Erase Plugin",
				"baseUrl":       server.URL,
				"apiKey":        "byok-erase-secret",
				"enabled":       true,
				"interfaceType": "custom-erase-proto",
				"models":        []string{"erase-v1"},
				"modelProfiles": []any{
					map[string]any{
						"model":      "erase-v1",
						"capability": "video",
						"protocol":   "custom-erase-proto",
					},
				},
			},
		},
	})
	if err := svc.SaveLocalModelConfig(localCfg); err != nil {
		t.Fatalf("SaveLocalModelConfig: %v", err)
	}

	// Seed ready image & video resources owned by workspace owner.
	imgKey := "byok-src-img.png"
	if err := os.MkdirAll(filepath.Join(svc.dataDir, "resources"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(svc.dataDir, "resources", imgKey), pngBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	imgRes := model.Resource{ID: "res-byok-img", UserID: owner.ID, Kind: "image", Provider: "local", MimeType: "image/png", Status: model.ResourceStatusReady, ObjectKey: imgKey, Size: int64(len(pngBytes)), Width: 4, Height: 4}
	vidKey := "byok-src-vid.mp4"
	if err := os.WriteFile(filepath.Join(svc.dataDir, "resources", vidKey), videoBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	vidRes := model.Resource{ID: "res-byok-vid", UserID: owner.ID, Kind: "video", Provider: "local", MimeType: "video/mp4", Status: model.ResourceStatusReady, ObjectKey: vidKey, Size: int64(len(videoBytes)), Width: 320, Height: 180, DurationMs: 1000}
	for _, r := range []any{&imgRes, &vidRes} {
		if err := db.Create(r).Error; err != nil {
			t.Fatal(err)
		}
	}

	// 1. Custom managed-media-v1 upscale passes full CreateMediaUpscale -> CreateTask -> Execute!
	upTask, err := svc.CreateMediaUpscale(context.Background(), owner.ID, topaz.Request{
		ProjectID:         canvasID,
		NodeID:            "node-up-1",
		ResourceID:        imgRes.ID,
		ChannelID:         "custom-gw",
		Model:             "byok-upscale-v1",
		Scale:             2,
		OutputFormat:      "png",
		ClientOperationID: "op-byok-up-1",
	})
	if err != nil {
		t.Fatalf("CreateMediaUpscale failed in localMode: %v", err)
	}
	if upTask.Provider != "custom-gw" {
		t.Fatalf("upTask.Provider = %q, want custom-gw", upTask.Provider)
	}
	dbUpTask, err := svc.repo.Task(upTask.ID)
	if err != nil {
		t.Fatal(err)
	}
	var upInput generation.Input
	plainUp, err := svc.decryptTaskInputJSON(dbUpTask.InputJSON)
	if err != nil || json.Unmarshal([]byte(plainUp), &upInput) != nil {
		t.Fatalf("decode upTask input: %v", err)
	}
	if upInput.Config.ChannelID != "" || upInput.Upscale == nil {
		t.Fatalf("unexpected BYOK upInput: channelID=%q upscale=%+v", upInput.Config.ChannelID, upInput.Upscale)
	}
	expires := time.Now().Add(time.Hour)
	if err := db.Model(&model.Task{}).Where("id = ?", dbUpTask.ID).Updates(map[string]any{"status": model.TaskStatusRunning, "lease_owner": "worker", "lease_expires_at": &expires}).Error; err != nil {
		t.Fatal(err)
	}
	dbUpTask.Status = model.TaskStatusRunning
	dbUpTask.LeaseOwner = "worker"
	dbUpTask.LeaseExpiresAt = &expires
	upAttempt := &model.RouteAttempt{ID: "attempt-up-1", TaskID: dbUpTask.ID, RouteRun: dbUpTask.RouteRun, DispatchState: "submission_unknown", StartedAt: time.Now()}
	if err := db.Create(upAttempt).Error; err != nil {
		t.Fatal(err)
	}
	upCtx := svc.bindGenerationRuntime(context.Background(), generation.CallMeta{UserID: owner.ID, TaskID: dbUpTask.ID, TaskType: dbUpTask.Type})
	upCtx = generation.WithEndpoints(upCtx, generation.Endpoints{BeefTVVideoBaseURL: server.URL})
	upCtx = context.WithValue(withProviderSubmissionKey(upCtx, upAttempt), imageTaskContext{}, *dbUpTask)
	upOut, err := generation.Execute(upCtx, upInput)
	if err != nil {
		t.Fatalf("generation.Execute for BYOK managed-media-v1 upscale failed: %v", err)
	}
	if upscaleSubmits.Load() != 1 || !seenPublicHeader.Load() || upOut["mode"] != "image" {
		t.Fatalf("unexpected upscale result: submits=%d publicHeader=%v out=%+v", upscaleSubmits.Load(), seenPublicHeader.Load(), upOut)
	}

	// 2. Custom declarative smart-erase passes full CreateVideoSubtitleErase -> CreateTask -> Execute!
	eraseTask, err := svc.CreateVideoSubtitleErase(context.Background(), owner.ID, generation.SubtitleEraseRequest{
		ProjectID:         canvasID,
		NodeID:            "node-erase-1",
		ResourceID:        vidRes.ID,
		ChannelID:         "erase-ch",
		Model:             "erase-v1",
		EraseType:         "watermark",
		EraseMethod:       "auto",
		ClientOperationID: "op-byok-erase-1",
	})
	if err != nil {
		t.Fatalf("CreateVideoSubtitleErase failed in localMode: %v", err)
	}
	if eraseTask.Provider != "erase-ch" {
		t.Fatalf("eraseTask.Provider = %q, want erase-ch", eraseTask.Provider)
	}
	dbEraseTask, err := svc.repo.Task(eraseTask.ID)
	if err != nil {
		t.Fatal(err)
	}
	var eraseInput generation.Input
	plainErase, err := svc.decryptTaskInputJSON(dbEraseTask.InputJSON)
	if err != nil || json.Unmarshal([]byte(plainErase), &eraseInput) != nil {
		t.Fatalf("decode eraseTask input: %v", err)
	}
	if eraseInput.Config.ChannelID != "" || eraseInput.SubtitleErase == nil {
		t.Fatalf("unexpected BYOK eraseInput: channelID=%q erase=%+v", eraseInput.Config.ChannelID, eraseInput.SubtitleErase)
	}
	if err := db.Model(&model.Task{}).Where("id = ?", dbEraseTask.ID).Updates(map[string]any{"status": model.TaskStatusRunning, "lease_owner": "worker", "lease_expires_at": &expires}).Error; err != nil {
		t.Fatal(err)
	}
	dbEraseTask.Status = model.TaskStatusRunning
	dbEraseTask.LeaseOwner = "worker"
	dbEraseTask.LeaseExpiresAt = &expires
	eraseCtx := svc.bindGenerationRuntime(context.Background(), generation.CallMeta{UserID: owner.ID, TaskID: dbEraseTask.ID, TaskType: dbEraseTask.Type})
	eraseCtx = generation.WithProtocolRegistry(eraseCtx, svc.protocolRegistry())
	eraseOut, err := generation.Execute(eraseCtx, eraseInput)
	if err != nil {
		t.Fatalf("generation.Execute for BYOK declarative smart-erase failed: %v", err)
	}
	if eraseSubmits.Load() != 1 || eraseOut["mode"] != "video" {
		t.Fatalf("unexpected erase result: submits=%d out=%+v", eraseSubmits.Load(), eraseOut)
	}

	// 3. Recovery fails closed if custom plugin is missing/disabled (never leaks to official legacy endpoint).
	missingInputJSON, _ := json.Marshal(map[string]any{
		"mode": "video",
		"config": map[string]any{
			"baseUrl":       server.URL,
			"apiKey":        "byok-erase-secret",
			"interfaceType": "uninstalled-erase-plugin",
			"model":         "erase-v1",
		},
		"subtitleErase": map[string]any{"eraseType": "watermark", "eraseMethod": "auto"},
		"metadata":      map[string]any{"channelId": "erase-ch", "operation": "media.video.watermark_erase"},
	})
	failedCustom := model.Task{
		ID:                "failed-custom-erase-uninstalled",
		UserID:            owner.ID,
		ProjectID:         canvasID,
		Type:              "canvas_video",
		Operation:         "media.video.watermark_erase",
		Provider:          "erase-ch",
		Model:             "erase-v1",
		Status:            model.TaskStatusFailed,
		ProviderRequestID: "ext-erase-999",
		RouteRun:          1,
		InputJSON:         string(missingInputJSON),
		CreatedAt:         time.Now(),
		UpdatedAt:         time.Now(),
	}
	if err := db.Create(&failedCustom).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := svc.QueryFailedVideoTask(context.Background(), owner.ID, failedCustom.ID); err == nil || !strings.Contains(err.Error(), "插件不可用") {
		t.Fatalf("expected fail-closed plugin unavailable error, got %v", err)
	}
}
