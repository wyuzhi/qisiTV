package protocol

import (
	"context"
	"strings"
	"testing"
)

func assertDeclaredParameterConsumed(t *testing.T, pkgFile, providerID string, parameter Parameter, consumed *ConsumedInputs) {
	t.Helper()
	if consumed == nil {
		return
	}
	check := map[string]bool{
		"model":         consumed.Model,
		"prompt":        consumed.Prompt,
		"messages":      consumed.Messages,
		"instructions":  consumed.Instructions || consumed.Messages,
		"images":        consumed.Images,
		"videos":        consumed.Videos,
		"audios":        consumed.Audios,
		"duration":      consumed.Duration,
		"aspectRatio":   consumed.AspectRatio,
		"resolution":    consumed.Resolution,
		"generateAudio": consumed.GenerateAudio,
		"watermark":     consumed.Watermark,
		"imageCount":    consumed.ImageCount,
		"quality":       consumed.Quality,
	}
	if used, known := check[parameter.Name]; known && !used {
		t.Fatalf("%s provider %s declares parameter %q but create/variables never consume it", pkgFile, providerID, parameter.Name)
	}
	if parameter.Name == "images" {
		combined := strings.ToLower(parameter.Mapping + " " + parameter.Description)
		if !consumed.ImageRoles && (strings.Contains(combined, "显式 role") || strings.Contains(combined, "first/last") || strings.Contains(combined, "first_frame") || strings.Contains(combined, "last_frame")) {
			t.Fatalf("%s provider %s documents image role support (%q / %q) without reading media.role", pkgFile, providerID, parameter.Mapping, parameter.Description)
		}
		if !consumed.LastFrame && (strings.Contains(combined, "first/last") || strings.Contains(combined, "last_frame")) {
			t.Fatalf("%s provider %s documents last_frame support (%q / %q) without consuming last_frame", pkgFile, providerID, parameter.Mapping, parameter.Description)
		}
	}
}

func TestAnalyzeProviderConsumedInputsAcrossRealProtocols(t *testing.T) {
	cases := []struct {
		file, id string
		check    func(t *testing.T, got *ConsumedInputs)
	}{
		{
			file: "seedance-videos-compatible.qisitv-plugin", id: "seedance-videos-compatible",
			check: func(t *testing.T, got *ConsumedInputs) {
				if !got.Images || !got.MultiImage || got.ImageRoles || got.FirstFrame || got.LastFrame {
					t.Fatalf("seedance-videos-compatible consumed = %+v, want flat multi-image without role", got)
				}
				if !got.Videos || !got.Audios || !got.GenerateAudio || got.Watermark {
					t.Fatalf("seedance-videos-compatible media/flags = %+v", got)
				}
			},
		},
		{
			file: "volcengine-ark-seedance.qisitv-plugin", id: "volcengine-ark-video",
			check: func(t *testing.T, got *ConsumedInputs) {
				if !got.Images || !got.MultiImage || !got.ImageRoles || !got.FirstFrame || !got.LastFrame || !got.Videos || !got.Audios {
					t.Fatalf("volcengine-ark-seedance consumed = %+v", got)
				}
			},
		},
		{
			file: "openai-videos-media-json.qisitv-plugin", id: "openai-videos-media-json",
			check: func(t *testing.T, got *ConsumedInputs) {
				if !got.Images || !got.MultiImage || !got.ImageRoles || !got.FirstFrame || !got.LastFrame || !got.Videos || !got.Audios {
					t.Fatalf("openai-videos-media-json consumed = %+v", got)
				}
			},
		},
		{
			file: "openai-videos.qisitv-plugin", id: "newapi",
			check: func(t *testing.T, got *ConsumedInputs) {
				if !got.Images || got.MultiImage || got.Mask || got.LastFrame || got.Videos || got.Audios || got.Draft || got.ReturnLastFrame || got.MaxNonMaskImageSlots() != 1 {
					t.Fatalf("openai-videos consumed = %+v, negation filter must not imply mask/lastFrame/multiImage/draft", got)
				}
			},
		},
		{
			file: "kling-video.qisitv-plugin", id: "kling-video",
			check: func(t *testing.T, got *ConsumedInputs) {
				if !got.Images || got.MultiImage || !got.FirstFrame || !got.LastFrame || got.Videos || got.Audios || got.MaxNonMaskImageSlots() != 2 {
					t.Fatalf("kling-video consumed = %+v, want 2 frame slots (first+last)", got)
				}
			},
		},
		{
			file: "kling-v4-image.qisitv-plugin", id: "kling-v4-image",
			check: func(t *testing.T, got *ConsumedInputs) {
				if !got.Model || !got.Prompt || !got.Images || !got.MultiImage || !got.ImageCount || !got.Resolution || !got.AspectRatio || !got.Watermark {
					t.Fatalf("kling-v4-image consumed = %+v", got)
				}
			},
		},
		{
			file: "kling-v4-video.qisitv-plugin", id: "kling-v4-video",
			check: func(t *testing.T, got *ConsumedInputs) {
				if !got.Model || !got.Prompt || !got.Images || !got.MultiImage || !got.ImageRoles || !got.FirstFrame || !got.MiddleFrame || !got.LastFrame || !got.Videos || got.Audios || !got.Duration || !got.Resolution || !got.AspectRatio || !got.Watermark {
					t.Fatalf("kling-v4-video consumed = %+v", got)
				}
			},
		},
		{
			file: "volcengine-jimeng-video.qisitv-plugin", id: "volcengine-jimeng-video",
			check: func(t *testing.T, got *ConsumedInputs) {
				if !got.Images || !got.MultiImage || !got.ImageRoles || !got.FirstFrame || !got.LastFrame {
					t.Fatalf("volcengine-jimeng-video consumed = %+v, want first+last multi-image", got)
				}
			},
		},
		{
			file: "google-gemini-veo.qisitv-plugin", id: "gemini-veo",
			check: func(t *testing.T, got *ConsumedInputs) {
				if !got.Images || !got.FirstFrame || got.LastFrame || got.Videos || got.Audios {
					t.Fatalf("google-gemini-veo consumed = %+v", got)
				}
			},
		},
		{
			file: "vllm-omni-videos.qisitv-plugin", id: "vllm-omni-videos",
			check: func(t *testing.T, got *ConsumedInputs) {
				if !got.Images || !got.MultiImage || !got.ImageRoles || !got.FirstFrame || !got.LastFrame || !got.Videos || !got.Audios {
					t.Fatalf("vllm-omni-videos consumed = %+v", got)
				}
			},
		},
		{
			file: "openai-images.qisitv-plugin", id: "openai-image",
			check: func(t *testing.T, got *ConsumedInputs) {
				if !got.Images || !got.MultiImage || !got.Mask || !got.ImageCount || !got.OutputFormat || !got.TransparentBackground {
					t.Fatalf("openai-images consumed = %+v, want multiImage multipart + mask", got)
				}
			},
		},
		{
			file: "ideogram-image.qisitv-plugin", id: "ideogram-image",
			check: func(t *testing.T, got *ConsumedInputs) {
				if !got.Images || got.MultiImage || !got.Mask || got.MaxNonMaskImageSlots() != 1 {
					t.Fatalf("ideogram-image consumed = %+v, want 1 non-mask slot + mask", got)
				}
			},
		},
		{
			file: "stability-image.qisitv-plugin", id: "stability-image",
			check: func(t *testing.T, got *ConsumedInputs) {
				if !got.Images || got.MultiImage || !got.Mask || got.MaxNonMaskImageSlots() != 1 {
					t.Fatalf("stability-image consumed = %+v, want 1 non-mask slot + mask", got)
				}
			},
		},
		{
			file: "volcengine-ark-seedream.qisitv-plugin", id: "volcengine-ark-image",
			check: func(t *testing.T, got *ConsumedInputs) {
				if !got.Images || !got.MultiImage || !got.ImageCount {
					t.Fatalf("volcengine-ark-seedream consumed = %+v, want ImageCount=true via maxImages", got)
				}
			},
		},
		{
			file: "dashscope-qwen-image.qisitv-plugin", id: "dashscope-qwen-image",
			check: func(t *testing.T, got *ConsumedInputs) {
				if !got.Images || !got.MultiImage || got.Mask || got.TransparentBackground {
					t.Fatalf("dashscope-qwen-image consumed = %+v", got)
				}
			},
		},
		{
			file: "openai-chat-completions.qisitv-plugin", id: "chat-completion",
			check: func(t *testing.T, got *ConsumedInputs) {
				if !got.Messages || !got.Images || !got.MultiImage || !got.Videos || !got.Audios {
					t.Fatalf("openai-chat-completions consumed = %+v, want multimodal messages support", got)
				}
			},
		},
		{
			file: "gemini-openai-compat.qisitv-plugin", id: "gemini-openai-compat",
			check: func(t *testing.T, got *ConsumedInputs) {
				if !got.Messages || !got.Images || !got.MultiImage || !got.Videos || !got.Audios {
					t.Fatalf("gemini-openai-compat consumed = %+v, want multimodal messages support", got)
				}
			},
		},
		{
			file: "openai-responses.qisitv-plugin", id: "openai-response",
			check: func(t *testing.T, got *ConsumedInputs) {
				if !got.Messages || !got.Images || !got.MultiImage || !got.Videos || !got.Audios {
					t.Fatalf("openai-responses consumed = %+v, want multimodal messages support", got)
				}
			},
		},
		{
			file: "anthropic-messages.qisitv-plugin", id: "claude-api",
			check: func(t *testing.T, got *ConsumedInputs) {
				if !got.Messages || !got.Images || !got.MultiImage || !got.Videos || !got.Audios {
					t.Fatalf("anthropic-messages consumed = %+v, want multimodal messages support", got)
				}
			},
		},
		{
			file: "google-gemini-generate-content.qisitv-plugin", id: "gemini-generate-content",
			check: func(t *testing.T, got *ConsumedInputs) {
				if !got.Messages || got.Images || got.MultiImage || got.Videos || got.Audios {
					t.Fatalf("gemini-generate-content consumed = %+v, $map text-only projection must not claim multimodal inputs", got)
				}
			},
		},
	}
	for _, tc := range cases {
		t.Run(tc.id, func(t *testing.T) {
			adapter := officialPackageAdapter(t, tc.file, tc.id)
			got := adapter.Metadata().ConsumedInputs
			if got == nil {
				t.Fatalf("%s ConsumedInputs is nil", tc.id)
			}
			tc.check(t, got)
		})
	}
}

func TestValidateConsumedRequestInputsRejectsSilentDrops(t *testing.T) {
	t.Run("seedance-videos-compatible rejects explicit last_frame and multi-image explicitStartFrame", func(t *testing.T) {
		adapter := officialPackageAdapter(t, "seedance-videos-compatible.qisitv-plugin", "seedance-videos-compatible")
		_, err := adapter.BuildCreate(context.Background(), RequestContext{Request: GenerationRequest{
			Capability: CapabilityVideo,
			Model:      "seedance-2.5",
			Prompt:     "move",
			Images: []MediaReference{
				{URL: "https://example.com/1.png", Role: "first_frame"},
				{URL: "https://example.com/2.png", Role: "last_frame"},
			},
		}})
		if err == nil || !strings.Contains(err.Error(), "尾帧") {
			t.Fatalf("expected last_frame rejection, got %v", err)
		}
		if _, ok := err.(ValidationError); !ok {
			t.Fatalf("expected protocol.ValidationError so ClassifyError preserves message, got %T", err)
		}

		_, err = adapter.BuildCreate(context.Background(), RequestContext{Request: GenerationRequest{
			Capability: CapabilityVideo,
			Model:      "seedance-2.5",
			Prompt:     "move",
			Images: []MediaReference{
				{URL: "https://example.com/1.png", Role: "reference_image"},
				{URL: "https://example.com/2.png", Role: "first_frame"},
			},
			Extra: map[string]any{"explicitStartFrame": true},
		}})
		if err == nil || !strings.Contains(err.Error(), "首帧") {
			t.Fatalf("expected explicitStartFrame multi-image rejection, got %v", err)
		}

		// Auto-inferred roles for flat untagged 2-image Seedance 2.5 calls stay allowed.
		if _, err := adapter.BuildCreate(context.Background(), RequestContext{Request: GenerationRequest{
			Capability: CapabilityVideo,
			Model:      "seedance-2.5",
			Prompt:     "move",
			Images: []MediaReference{
				{URL: "https://example.com/1.png", Role: "first_frame"},
				{URL: "https://example.com/2.png", Role: "last_frame"},
			},
			Extra: map[string]any{"inferredFrameRoles": true},
		}}); err != nil {
			t.Fatalf("auto-inferred roles should not fail on flat relay: %v", err)
		}
	})

	t.Run("kling-video accepts start+end frame but rejects 3 images, videos, audios", func(t *testing.T) {
		adapter := officialPackageAdapter(t, "kling-video.qisitv-plugin", "kling-video")
		if _, err := adapter.BuildCreate(context.Background(), RequestContext{Request: GenerationRequest{
			Capability: CapabilityVideo,
			Model:      "kling-v2-master",
			Prompt:     "move",
			Images: []MediaReference{
				{URL: "https://example.com/1.png", Role: "first_frame"},
				{URL: "https://example.com/2.png", Role: "last_frame"},
			},
			Extra: map[string]any{"explicitStartFrame": true, "explicitEndFrame": true},
		}}); err != nil {
			t.Fatalf("kling-video start+end frame should succeed, got %v", err)
		}
		if _, err := adapter.BuildCreate(context.Background(), RequestContext{Request: GenerationRequest{
			Capability: CapabilityVideo,
			Model:      "kling-v2-master",
			Prompt:     "move",
			Images: []MediaReference{
				{URL: "https://example.com/1.png", Role: "first_frame"},
				{URL: "https://example.com/2.png", Role: "last_frame"},
				{URL: "https://example.com/3.png", Role: "reference_image"},
			},
		}}); err == nil || !strings.Contains(err.Error(), "最多支持 2 张图片") {
			t.Fatalf("kling-video should reject 3 images, got %v", err)
		}
		_, err := adapter.BuildCreate(context.Background(), RequestContext{Request: GenerationRequest{
			Capability: CapabilityVideo,
			Model:      "kling-v2-master",
			Prompt:     "move",
			Videos:     []MediaReference{{URL: "https://example.com/ref.mp4", Role: "reference_video"}},
		}})
		if err == nil || !strings.Contains(err.Error(), "参考视频") {
			t.Fatalf("expected reference video rejection, got %v", err)
		}
		_, err = adapter.BuildCreate(context.Background(), RequestContext{Request: GenerationRequest{
			Capability: CapabilityVideo,
			Model:      "kling-v2-master",
			Prompt:     "move",
			Audios:     []MediaReference{{URL: "https://example.com/ref.mp3", Role: "reference_audio"}},
		}})
		if err == nil || !strings.Contains(err.Error(), "参考音频") {
			t.Fatalf("expected reference audio rejection, got %v", err)
		}
	})

	t.Run("volcengine-jimeng-video orders first_frame before last_frame", func(t *testing.T) {
		adapter := officialPackageAdapter(t, "volcengine-jimeng-video.qisitv-plugin", "volcengine-jimeng-video")
		spec, err := adapter.BuildCreate(context.Background(), RequestContext{Request: GenerationRequest{
			Capability: CapabilityVideo,
			Model:      "jimeng_i2v_first_tail_v30",
			Prompt:     "transition",
			Images: []MediaReference{
				{URL: "https://example.com/end.png", Role: "last_frame", Order: 0},
				{URL: "https://example.com/start.png", Role: "first_frame", Order: 1},
			},
			Extra: map[string]any{"explicitStartFrame": true, "explicitEndFrame": true},
		}})
		if err != nil {
			t.Fatalf("volcengine-jimeng-video start+end frame failed: %v", err)
		}
		body := spec.Body.(map[string]any)
		urls, _ := body["image_urls"].([]any)
		if len(urls) != 2 || urls[0] != "https://example.com/start.png" || urls[1] != "https://example.com/end.png" {
			t.Fatalf("volcengine-jimeng-video image_urls = %#v, want [start, end]", urls)
		}
	})

	t.Run("ideogram-image allows 1 source + 1 mask but rejects 2 non-mask images", func(t *testing.T) {
		adapter := officialPackageAdapter(t, "ideogram-image.qisitv-plugin", "ideogram-image")
		if _, err := adapter.BuildCreate(context.Background(), RequestContext{Request: GenerationRequest{
			Capability: CapabilityImage,
			Model:      "ideogram-v3",
			Prompt:     "inpaint",
			Images: []MediaReference{
				{URL: "https://example.com/src.png", Role: "edit_source"},
				{URL: "https://example.com/mask.png", Role: "mask"},
			},
		}}); err != nil {
			t.Fatalf("ideogram source+mask should succeed, got %v", err)
		}
		if _, err := adapter.BuildCreate(context.Background(), RequestContext{Request: GenerationRequest{
			Capability: CapabilityImage,
			Model:      "ideogram-v3",
			Prompt:     "combine",
			Images: []MediaReference{
				{URL: "https://example.com/1.png", Role: "edit_source"},
				{URL: "https://example.com/2.png", Role: "edit_source"},
			},
		}}); err == nil || !strings.Contains(err.Error(), "最多支持 1 张图片") {
			t.Fatalf("ideogram should reject 2 non-mask images, got %v", err)
		}
	})

	t.Run("single-image template rejects 2 untagged images and unsupported operations/draft", func(t *testing.T) {
		veo := officialPackageAdapter(t, "google-gemini-veo.qisitv-plugin", "gemini-veo")
		if _, err := veo.BuildCreate(context.Background(), RequestContext{Request: GenerationRequest{
			Capability: CapabilityVideo,
			Model:      "veo-2",
			Prompt:     "move",
			Images: []MediaReference{
				{URL: "https://example.com/1.png"},
				{URL: "https://example.com/2.png"},
			},
		}}); err == nil || !strings.Contains(err.Error(), "最多支持 1 张图片") {
			t.Fatalf("gemini-veo should reject 2 untagged images, got %v", err)
		}
		openaiVid := officialPackageAdapter(t, "openai-videos.qisitv-plugin", "newapi")
		if _, err := openaiVid.BuildCreate(context.Background(), RequestContext{Request: GenerationRequest{
			Capability: CapabilityVideo,
			Model:      "seedance-2.5",
			Prompt:     "move",
			Extra:      map[string]any{"draft": true},
		}}); err == nil || !strings.Contains(err.Error(), "草稿") {
			t.Fatalf("openai-videos multipart should reject draft, got %v", err)
		}
		if _, err := veo.BuildCreate(context.Background(), RequestContext{Request: GenerationRequest{
			Capability: CapabilityVideo,
			Model:      "veo-2",
			Prompt:     "edit",
			Operation:  "inpaint",
		}}); err == nil || !strings.Contains(err.Error(), "参考视频") {
			t.Fatalf("veo without videos should reject inpaint operation, got %v", err)
		}
	})

	t.Run("ll2-vidu-video start+end frame passes and draft_to_final skips stale frame flags", func(t *testing.T) {
		consumed := AnalyzeProviderConsumedInputs(ManifestProvider{
			ID:           "ll2-vidu-video",
			Capabilities: []Capability{CapabilityVideo},
			Create: ManifestOperation{
				Method: "POST",
				Path:   "/vidu/ent/v2/text2video",
				PathTemplate: map[string]any{
					"$if": map[string]any{
						"condition": map[string]any{
							"$gt": []any{
								map[string]any{"$len": map[string]any{
									"$filter": map[string]any{
										"from":  map[string]any{"$ref": "request.images"},
										"as":    "image",
										"where": map[string]any{"$eq": []any{map[string]any{"$ref": "image.role"}, "last_frame"}},
									},
								}},
								0,
							},
						},
						"then": "/vidu/ent/v2/start-end2video",
						"else": "/vidu/ent/v2/text2video",
					},
				},
				Body: map[string]any{
					"images": map[string]any{"$map": map[string]any{"from": map[string]any{"$ref": "request.images"}, "as": "media", "in": map[string]any{"$ref": "media.value"}}},
				},
			},
		})
		if !consumed.FirstFrame || !consumed.LastFrame || !consumed.MultiImage {
			t.Fatalf("ll2-vidu-video consumed = %+v, want FirstFrame=true, LastFrame=true, MultiImage=true", consumed)
		}
		if err := ValidateConsumedRequestInputs(Metadata{ID: "ll2-vidu-video", Categories: []Capability{CapabilityVideo}, ConsumedInputs: consumed}, GenerationRequest{
			Capability: CapabilityVideo,
			Images: []MediaReference{
				{URL: "https://example.com/1.png", Role: "first_frame"},
				{URL: "https://example.com/2.png", Role: "last_frame"},
			},
			Extra: map[string]any{"explicitStartFrame": true, "explicitEndFrame": true},
		}); err != nil {
			t.Fatalf("ll2-vidu-video start+end frame should succeed, got %v", err)
		}
		// draft_to_final requires draft_task_id; stale operation modes without required media are rejected
		seedance := officialPackageAdapter(t, "seedance-videos-compatible.qisitv-plugin", "seedance-videos-compatible")
		if _, err := seedance.BuildCreate(context.Background(), RequestContext{Request: GenerationRequest{
			Capability: CapabilityVideo,
			Model:      "seedance-2.5",
			Operation:  "draft_to_final",
		}}); err == nil || !strings.Contains(err.Error(), "草稿任务 ID") {
			t.Fatalf("draft_to_final without draft_task_id should fail, got %v", err)
		}
		if _, err := seedance.BuildCreate(context.Background(), RequestContext{Request: GenerationRequest{
			Capability: CapabilityVideo,
			Model:      "seedance-2.5",
			Prompt:     "edit without video",
			Operation:  "inpaint",
		}}); err == nil || !strings.Contains(err.Error(), "参考视频") {
			t.Fatalf("stale inpaint without video must fail on seedance-videos-compatible, got %v", err)
		}
		if _, err := seedance.BuildCreate(context.Background(), RequestContext{Request: GenerationRequest{
			Capability: CapabilityVideo,
			Model:      "seedance-2.5",
			Prompt:     "audio mode without audio",
			Operation:  "audio_to_video",
		}}); err == nil || !strings.Contains(err.Error(), "参考音频") {
			t.Fatalf("stale audio_to_video without audio must fail, got %v", err)
		}
		if _, err := seedance.BuildCreate(context.Background(), RequestContext{Request: GenerationRequest{
			Capability: CapabilityVideo,
			Model:      "seedance-2.5",
			Operation:  "draft_to_final",
			Extra:      map[string]any{"draft_task_id": "draft-123", "explicitEndFrame": true},
		}}); err != nil {
			t.Fatalf("draft_to_final should not be blocked by stale frame metadata: %v", err)
		}
	})

	t.Run("image protocol without mask rejects mask input", func(t *testing.T) {
		adapter := officialPackageAdapter(t, "dashscope-qwen-image.qisitv-plugin", "dashscope-qwen-image")
		_, err := adapter.BuildCreate(context.Background(), RequestContext{Request: GenerationRequest{
			Capability: CapabilityImage,
			Model:      "qwen-image-2.0",
			Prompt:     "replace hat",
			Images: []MediaReference{
				{URL: "https://example.com/src.png", Role: "edit_source"},
				{URL: "https://example.com/mask.png", Role: "mask"},
			},
		}})
		if err == nil || !strings.Contains(err.Error(), "蒙版") {
			t.Fatalf("expected mask rejection, got %v", err)
		}
	})

	t.Run("openai-chat-completions accepts reference video and image inside messages while text-only mapped protocol rejects video", func(t *testing.T) {
		chat := officialPackageAdapter(t, "openai-chat-completions.qisitv-plugin", "chat-completion")
		create, err := chat.BuildCreate(context.Background(), RequestContext{Request: GenerationRequest{
			Capability: CapabilityText,
			Model:      "wand-vega-vl-1.0-pro",
			Prompt:     "请反推这个视频的提示词",
			Images:     []MediaReference{{URL: "https://example.com/frame.png"}},
			Videos:     []MediaReference{{URL: "https://example.com/clip.mp4"}},
		}})
		if err != nil {
			t.Fatalf("openai-chat-completions must allow multimodal video+image text request, got %v", err)
		}
		body := manifestTestBody(t, create)
		messages, _ := body["messages"].([]any)
		if len(messages) != 1 {
			t.Fatalf("messages = %#v, want 1 user message", body["messages"])
		}
		userMsg, _ := messages[0].(map[string]any)
		parts, _ := userMsg["content"].([]any)
		var sawImage, sawVideo bool
		for _, raw := range parts {
			part, _ := raw.(map[string]any)
			switch part["type"] {
			case "image_url":
				if urlMap, _ := part["image_url"].(map[string]any); urlMap["url"] == "https://example.com/frame.png" {
					sawImage = true
				}
			case "video_url":
				if urlMap, _ := part["video_url"].(map[string]any); urlMap["url"] == "https://example.com/clip.mp4" {
					sawVideo = true
				}
			}
		}
		if !sawImage || !sawVideo {
			t.Fatalf("serialized chat messages missing multimodal parts: %#v", parts)
		}

		geminiNative := officialPackageAdapter(t, "google-gemini-generate-content.qisitv-plugin", "gemini-generate-content")
		if _, err := geminiNative.BuildCreate(context.Background(), RequestContext{Request: GenerationRequest{
			Capability: CapabilityText,
			Model:      "gemini-2.5-flash",
			Prompt:     "请反推这个视频的提示词",
			Videos:     []MediaReference{{URL: "https://example.com/clip.mp4"}},
		}}); err == nil || !strings.Contains(err.Error(), "参考视频") {
			t.Fatalf("text-only mapped protocol must still reject reference video, got %v", err)
		}
	})

	t.Run("module provider returns nil ConsumedInputs and skips declarative guard", func(t *testing.T) {
		if got := AnalyzeProviderConsumedInputs(ManifestProvider{ID: "custom-mod", Module: "./provider.mjs"}); got != nil {
			t.Fatalf("module provider ConsumedInputs = %+v, want nil", got)
		}
		err := ValidateConsumedRequestInputs(Metadata{ID: "custom-mod", Execution: ExecutionModule}, GenerationRequest{
			Capability: CapabilityVideo,
			Videos:     []MediaReference{{URL: "https://example.com/ref.mp4"}},
		})
		if err != nil {
			t.Fatalf("module provider should skip declarative guard, got %v", err)
		}
	})
}

func TestOperationReferencesTaskID(t *testing.T) {
	if OperationReferencesTaskID(&ManifestOperation{Method: "GET", Path: "/v1/get_result"}) {
		t.Fatal("broken poll without taskId must return false")
	}
	if !OperationReferencesTaskID(&ManifestOperation{Method: "GET", Path: "/v1/videos/{{taskId}}"}) {
		t.Fatal("path {{taskId}} must return true")
	}
	if !OperationReferencesTaskID(&ManifestOperation{Method: "GET", Path: "/v1/get_result", Query: map[string]any{"id": map[string]any{"$ref": "taskId"}}}) {
		t.Fatal("query $ref taskId must return true")
	}
	if OperationReferencesTaskID(&ManifestOperation{Method: "POST", Path: "/", Body: map[string]any{"note": "taskId"}}) {
		t.Fatal("literal string \"taskId\" outside $ref must return false")
	}
	if !OperationReferencesTaskID(&ManifestOperation{Method: "POST", Path: "/", Fields: map[string]string{"id": "taskId|trim"}}) {
		t.Fatal("fields expression taskId|trim must return true")
	}
	if !OperationReferencesTaskID(&ManifestOperation{Method: "POST", Path: "/", Body: map[string]any{"task_id": map[string]any{"$ref": "taskId"}}}) {
		t.Fatal("body $ref taskId must return true")
	}
}
