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

func TestManagedVideoDepthCaptureEndToEndAndAdmission(t *testing.T) {
	t.Setenv("CANVAS_ALLOWED_PRIVATE_UPSTREAM_HOSTS", "127.0.0.1")

	var uploads []beeftv.UploadRequest
	var lastReq beeftv.MediaRequest
	var queryCount int

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/models":
			w.Header().Set(beeftv.MediaProtocolHeader, beeftv.MediaProtocolVersion)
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
						"id":                         "video-depth-anything-small-beeftv",
						"media_capabilities_version": "vda-small-v1",
						"media_capabilities": map[string]any{
							"video": map[string]any{
								"operations":      []string{"depth_capture"},
								"options":         []string{},
								"reference_kinds": []string{"video"},
								"max_outputs":     1,
								"output_formats":  []string{"mp4"},
							},
						},
					},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/media/uploads":
			var req beeftv.UploadRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			uploads = append(uploads, req)
			_ = json.NewEncoder(w).Encode(beeftv.UploadSession{
				UploadURL:    "http://" + r.Host + "/put-upload",
				UploadMethod: http.MethodPut,
				Ticket:       "ticket-depth",
			})
		case r.Method == http.MethodPut && r.URL.Path == "/put-upload":
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodPost && r.URL.Path == "/v1/media/uploads/complete":
			last := uploads[len(uploads)-1]
			_ = json.NewEncoder(w).Encode(map[string]any{
				"url":    "http://" + r.Host + "/uploaded/depth-src.mp4",
				"kind":   last.Kind,
				"mime":   last.Mime,
				"bytes":  last.Bytes,
				"sha256": last.SHA256,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/media/tasks":
			_ = json.NewDecoder(r.Body).Decode(&lastReq)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"task_ref":      lastReq.TaskRef,
				"media_type":    "video",
				"status":        "completed",
				"outputs":       []map[string]any{{"kind": "video", "url": "http://" + r.Host + "/depth-out.mp4", "mime": "video/mp4"}},
				"billing_state": "settled",
			})
		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/v1/media/tasks/"):
			queryCount++
			_ = json.NewEncoder(w).Encode(map[string]any{
				"task_ref":      strings.TrimPrefix(r.URL.Path, "/v1/media/tasks/"),
				"media_type":    "video",
				"status":        "completed",
				"outputs":       []map[string]any{{"kind": "video", "url": "http://" + r.Host + "/depth-out.mp4", "mime": "video/mp4"}},
				"billing_state": "settled",
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	sampleVideoDataURL := "data:video/mp4;base64," + base64.StdEncoding.EncodeToString([]byte("fake-mp4-bytes"))

	t.Run("uploads source video and submits depth_capture managed video task", func(t *testing.T) {
		uploads = nil
		cfg := Config{
			CredentialRef:        beeftv.CredentialRef,
			MediaProtocolVersion: beeftv.MediaProtocolVersion,
			BaseURL:              server.URL,
			APIKey:               "fixture",
			Model:                "video-depth-anything-small-beeftv",
		}
		ctx := WithSubmissionKey(WithEndpoints(context.Background(), Endpoints{BeefTVVideoBaseURL: server.URL}), "depth-cap-01")
		ctx = WithRuntime(ctx, Runtime{ManagedMedia: &managedVideoWireMediaPort{}, Limits: stubLimits{}})
		client := managedMediaClient(ctx, cfg)
		res, err := runManagedVideoTask(ctx, client, Input{
			Mode:            "video",
			Config:          cfg,
			ReferenceVideos: []Media{{DataURL: sampleVideoDataURL, MimeType: "video/mp4"}},
			Metadata: map[string]any{
				"videoOperation": "depth_capture",
			},
		})
		if err != nil {
			t.Fatalf("depth_capture failed: %v", err)
		}
		if len(uploads) != 1 || uploads[0].Kind != "video" || uploads[0].Purpose != beeftv.UploadPurposeMediaTool {
			t.Fatalf("unexpected uploads: %+v", uploads)
		}
		if lastReq.MediaType != "video" || lastReq.Operation != "depth_capture" || lastReq.Model != "video-depth-anything-small-beeftv" {
			t.Fatalf("unexpected media request: %+v", lastReq)
		}
		if len(lastReq.Options) != 0 {
			t.Fatalf("expected no extra options for depth_capture, got %+v", lastReq.Options)
		}
		raw, _ := json.Marshal(res)
		if !strings.Contains(string(raw), "/depth-out.mp4") {
			t.Fatalf("expected depth mp4 result URL, got %s", string(raw))
		}
	})

	t.Run("recovers already-sent depth_capture task without re-uploading", func(t *testing.T) {
		uploads = nil
		queryCount = 0
		cfg := Config{
			CredentialRef:        beeftv.CredentialRef,
			MediaProtocolVersion: beeftv.MediaProtocolVersion,
			BaseURL:              server.URL,
			APIKey:               "fixture",
			Model:                "video-depth-anything-small-beeftv",
		}
		ctx := WithSubmissionKey(WithEndpoints(context.Background(), Endpoints{BeefTVVideoBaseURL: server.URL}), "depth-cap-recover")
		ctx = WithRuntime(ctx, Runtime{ManagedMedia: &managedVideoWireMediaPort{sent: true}, Limits: stubLimits{}})
		client := managedMediaClient(ctx, cfg)
		res, err := runManagedVideoTask(ctx, client, Input{
			Mode:     "video",
			Config:   cfg,
			Metadata: map[string]any{"videoOperation": "depth_capture"},
		})
		if err != nil {
			t.Fatalf("depth_capture recovery failed: %v", err)
		}
		if len(uploads) != 0 {
			t.Fatalf("recovery must not re-upload, got %d uploads", len(uploads))
		}
		if queryCount == 0 {
			t.Fatalf("expected task query on recovery")
		}
		raw, _ := json.Marshal(res)
		if !strings.Contains(string(raw), "/depth-out.mp4") {
			t.Fatalf("expected recovered depth mp4 URL, got %s", string(raw))
		}
	})

	t.Run("rejects model that does not declare depth_capture capability", func(t *testing.T) {
		cfg := Config{
			CredentialRef:        beeftv.CredentialRef,
			MediaProtocolVersion: beeftv.MediaProtocolVersion,
			BaseURL:              server.URL,
			APIKey:               "fixture",
			Model:                "other-video-model",
		}
		ctx := WithSubmissionKey(WithEndpoints(context.Background(), Endpoints{BeefTVVideoBaseURL: server.URL}), "depth-cap-bad")
		ctx = WithRuntime(ctx, Runtime{ManagedMedia: &managedVideoWireMediaPort{}, Limits: stubLimits{}})
		client := managedMediaClient(ctx, cfg)
		_, err := runManagedVideoTask(ctx, client, Input{
			Mode:            "video",
			Config:          cfg,
			ReferenceVideos: []Media{{DataURL: sampleVideoDataURL, MimeType: "video/mp4"}},
			Metadata:        map[string]any{"videoOperation": "depth_capture"},
		})
		if err == nil {
			t.Fatal("expected error for model without depth_capture capability")
		}
	})

	t.Run("admission and empty-prompt checks accept depth_capture with 1 video and reject invalid inputs", func(t *testing.T) {
		if !allowsEmptyGenerationPrompt(Input{Mode: "video", Metadata: map[string]any{"videoOperation": "depth_capture"}}) {
			t.Fatal("expected allowsEmptyGenerationPrompt to permit depth_capture")
		}
		validInput := map[string]any{
			"mode": "video",
			"config": map[string]any{
				"credentialRef": beeftv.CredentialRef,
				"model":         "video-depth-anything-small-beeftv",
			},
			"referenceVideos": []map[string]any{{"url": "https://example.com/a.mp4"}},
			"metadata":        map[string]any{"videoOperation": "depth_capture"},
		}
		if err := ValidateTaskCapability(validInput, nil, nil); err != nil {
			t.Fatalf("ValidateTaskCapability(depth_capture) unexpected error: %v", err)
		}
		missingVideo := map[string]any{
			"mode": "video",
			"config": map[string]any{
				"credentialRef": beeftv.CredentialRef,
				"model":         "video-depth-anything-small-beeftv",
			},
			"metadata": map[string]any{"videoOperation": "depth_capture"},
		}
		if err := ValidateTaskCapability(missingVideo, nil, nil); err == nil {
			t.Fatal("expected error when source video is missing")
		}
	})
}
