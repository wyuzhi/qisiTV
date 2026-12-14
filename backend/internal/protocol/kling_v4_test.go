package protocol

import (
	"context"
	"strings"
	"testing"
)

func TestKlingV4ImagePluginContract(t *testing.T) {
	adapter := officialPackageAdapter(t, "kling-v4-image.qisitv-plugin", "kling-v4-image")
	ctx := context.Background()

	// 1. Create with 2 reference images, 8K resolution, and watermark
	spec, err := adapter.BuildCreate(ctx, RequestContext{
		Request: GenerationRequest{
			Capability:  CapabilityImage,
			Model:       "kling-image-4.0",
			Prompt:      "以 @image_1 为主角结合 @image_2 风格生成 8K 海报",
			Resolution:  " 8K ",
			AspectRatio: " 3:4 ",
			ImageCount:  2,
			Watermark:   true,
			Images: []MediaReference{
				{URL: "https://example.com/ref2.png", Kind: "image", Order: 2},
				{DataURL: "data:image/png;base64,AAAA", Kind: "image", Order: 1},
			},
			ProviderOptions: map[string]map[string]any{
				"kling-v4-image": {"series_amount": 4}, // must be omitted when result_type=single
			},
		},
	})
	if err != nil {
		t.Fatalf("BuildCreate error: %v", err)
	}
	if spec.Method != "POST" || spec.Path != "/image-generation/kling-4.0" || !spec.OriginPath {
		t.Fatalf("unexpected create target: %s %s originPath=%v", spec.Method, spec.Path, spec.OriginPath)
	}
	body := manifestTestBody(t, spec)
	contents, _ := body["contents"].([]any)
	if len(contents) != 3 {
		t.Fatalf("expected 3 contents items, got %d: %#v", len(contents), contents)
	}
	ref1 := contents[1].(map[string]any)
	ref2 := contents[2].(map[string]any)
	if ref1["type"] != "refer_image" || ref1["id"] != "image_1" || ref1["url"] != "data:image/png;base64,AAAA" {
		t.Fatalf("unexpected ref1: %#v", ref1)
	}
	if ref2["type"] != "refer_image" || ref2["id"] != "image_2" || ref2["url"] != "https://example.com/ref2.png" {
		t.Fatalf("unexpected ref2: %#v", ref2)
	}
	settings := body["settings"].(map[string]any)
	if settings["resolution"] != "8k" || settings["aspect_ratio"] != "3:4" || settings["result_type"] != "single" || settings["n"] != float64(2) {
		t.Fatalf("unexpected settings: %#v", settings)
	}
	if _, hasSeries := settings["series_amount"]; hasSeries {
		t.Fatalf("single mode must omit series_amount: %#v", settings)
	}
	options := body["options"].(map[string]any)
	wm := options["watermark_info"].(map[string]any)
	if wm["enabled"] != true {
		t.Fatalf("expected watermark enabled=true, got %#v", wm)
	}

	// 2. BeefTV default request (empty resolution + quality="auto") defaults cleanly to 2k
	autoSpec, err := adapter.BuildCreate(ctx, RequestContext{
		Request: GenerationRequest{
			Capability: CapabilityImage,
			Model:      "kling/kling-4.0",
			Prompt:     "test default auto quality",
			Quality:    "auto",
		},
	})
	if err != nil {
		t.Fatalf("default quality=auto should succeed: %v", err)
	}
	autoSettings := manifestTestBody(t, autoSpec)["settings"].(map[string]any)
	if autoSettings["resolution"] != "2k" || autoSettings["aspect_ratio"] != "auto" {
		t.Fatalf("unexpected auto settings: %#v", autoSettings)
	}

	// 3. Series mode emits series_amount and omits n
	seriesSpec, err := adapter.BuildCreate(ctx, RequestContext{
		Request: GenerationRequest{
			Capability: CapabilityImage,
			Model:      "kling-image-4.0",
			Prompt:     "四宫格分镜",
			Quality:    "4K",
			ImageCount: 4,
			ProviderOptions: map[string]map[string]any{
				"kling-v4-image": {"result_type": " SERIES ", "series_amount": 4},
			},
		},
	})
	if err != nil {
		t.Fatalf("series BuildCreate error: %v", err)
	}
	seriesSettings := manifestTestBody(t, seriesSpec)["settings"].(map[string]any)
	if seriesSettings["result_type"] != "series" || seriesSettings["series_amount"] != float64(4) || seriesSettings["resolution"] != "4k" {
		t.Fatalf("unexpected series settings: %#v", seriesSettings)
	}
	if _, hasN := seriesSettings["n"]; hasN {
		t.Fatalf("series mode must omit n: %#v", seriesSettings)
	}

	// 4. Validation errors
	for _, tc := range []struct {
		name string
		req  GenerationRequest
		want string
	}{
		{
			name: "unsupported model",
			req:  GenerationRequest{Capability: CapabilityImage, Model: "kling-v2", Prompt: "test"},
			want: "仅支持 kling-image-4.0、kling-4.0 或 kling-long-image-4.0",
		},
		{
			name: "unsupported resolution",
			req:  GenerationRequest{Capability: CapabilityImage, Model: "kling-image-4.0", Prompt: "test", Resolution: "1k"},
			want: "2k、4k 或 8k",
		},
		{
			name: "unsupported explicit quality",
			req:  GenerationRequest{Capability: CapabilityImage, Model: "kling-image-4.0", Prompt: "test", Quality: "1k"},
			want: "2k、4k 或 8k",
		},
		{
			name: "too many images",
			req:  GenerationRequest{Capability: CapabilityImage, Model: "kling-image-4.0", Prompt: "test", Images: make([]MediaReference, 11)},
			want: "最多支持 10 张参考图",
		},
		{
			name: "imageCount over 9",
			req:  GenerationRequest{Capability: CapabilityImage, Model: "kling-image-4.0", Prompt: "test", ImageCount: 10},
			want: "最多生成 9 张",
		},
		{
			name: "invalid result_type",
			req: GenerationRequest{
				Capability: CapabilityImage, Model: "kling-image-4.0", Prompt: "test",
				ProviderOptions: map[string]map[string]any{"kling-v4-image": {"result_type": "grid"}},
			},
			want: "single 或 series",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := adapter.BuildCreate(ctx, RequestContext{Request: tc.req})
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("got err=%v, want substring %q", err, tc.want)
			}
		})
	}

	// 5. Create & poll parsing (including failed task error message and non-zero business code)
	created, err := adapter.ParseCreate(ctx, []byte(`{"code":0,"message":"SUCCEED","data":{"id":"task_img_1","status":"submitted"}}`))
	if err != nil {
		t.Fatalf("ParseCreate error: %v", err)
	}
	if created.TaskID != "task_img_1" || created.Status != StatusPending {
		t.Fatalf("unexpected create result: %#v", created)
	}

	pollSpec, err := adapter.BuildPoll(ctx, PollContext{TaskID: "task_img_1", Model: "kling-image-4.0"})
	if err != nil {
		t.Fatalf("BuildPoll error: %v", err)
	}
	if pollSpec.Method != "GET" || pollSpec.Path != "/tasks" || !pollSpec.OriginPath || len(pollSpec.Query["task_ids"]) != 1 || pollSpec.Query["task_ids"][0] != "task_img_1" {
		t.Fatalf("unexpected poll spec: %#v", pollSpec)
	}
	polled, err := adapter.ParsePoll(ctx, PollContext{TaskID: "task_img_1"}, []byte(`{
		"code": 0,
		"message": "SUCCEED",
		"data": [{
			"id": "task_img_1",
			"status": "succeeded",
			"outputs": [{"type": "image", "url": "https://cdn.klingai.com/out1.png"}],
			"billing": [{"charge_type": "cash", "amount": "1.00", "currency": "CNY"}]
		}]
	}`))
	if err != nil {
		t.Fatalf("ParsePoll error: %v", err)
	}
	if polled.Status != StatusSucceeded || polled.Result == nil || len(polled.Result.Images) != 1 || polled.Result.Images[0].URL != "https://cdn.klingai.com/out1.png" {
		t.Fatalf("unexpected poll result: %#v", polled)
	}

	failedPoll, err := adapter.ParsePoll(ctx, PollContext{TaskID: "task_img_1"}, []byte(`{
		"code": 0,
		"message": "SUCCEED",
		"data": [{
			"id": "task_img_1",
			"status": "failed",
			"error": {"code": "CONTENT_POLICY", "message": "safety filter rejected prompt"}
		}]
	}`))
	if err != nil {
		t.Fatalf("ParsePoll failed task error: %v", err)
	}
	if failedPoll.Status != StatusFailed || failedPoll.Message != "safety filter rejected prompt" {
		t.Fatalf("expected task-level error message instead of SUCCEED, got %#v", failedPoll)
	}

	bizErr, err := adapter.ParseCreate(ctx, []byte(`{"code":1303,"message":"parallel task over resource pack limit"}`))
	if err != nil {
		t.Fatalf("ParseCreate bizErr error: %v", err)
	}
	if bizErr.Status != StatusFailed || bizErr.Message != "parallel task over resource pack limit" {
		t.Fatalf("expected non-zero code failure, got %#v", bizErr)
	}

	// 6. Standard kling-image-4.0 with elements & external_task_id
	elemSpec, err := adapter.BuildCreate(ctx, RequestContext{
		Request: GenerationRequest{
			Capability: CapabilityImage,
			Model:      "kling-image-4.0",
			Prompt:     "让 @image_1 和 @hero 合影",
			Images:     []MediaReference{{URL: "https://example.com/1.png", Kind: "image", Order: 1}},
			ProviderOptions: map[string]map[string]any{
				"kling-v4-image": {
					"elements":         []any{map[string]any{"element_id": "9001", "id": "hero"}, map[string]any{"element_id": "9002"}},
					"external_task_id": "ext-img-1",
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("elements BuildCreate error: %v", err)
	}
	elemBody := manifestTestBody(t, elemSpec)
	elemContents := elemBody["contents"].([]any)
	if len(elemContents) != 4 {
		t.Fatalf("expected 4 contents items, got %d: %#v", len(elemContents), elemContents)
	}
	if elemContents[2].(map[string]any)["type"] != "element" || elemContents[2].(map[string]any)["id"] != "hero" {
		t.Fatalf("unexpected element[0]: %#v", elemContents[2])
	}
	if elemContents[3].(map[string]any)["id"] != "element_2" {
		t.Fatalf("unexpected element[1]: %#v", elemContents[3])
	}
	if elemBody["options"].(map[string]any)["external_task_id"] != "ext-img-1" {
		t.Fatalf("expected external_task_id, got %#v", elemBody["options"])
	}

	// 7. Long-image ecommerce (POST /long-image-generation/kling-4.0)
	longEcom, err := adapter.BuildCreate(ctx, RequestContext{
		Request: GenerationRequest{
			Capability: CapabilityImage,
			Model:      "kling-long-image-4.0",
			Prompt:     "为 @image_1 咖啡机设计电商详情页长图",
			Resolution: "2K",
			Images:     []MediaReference{{URL: "https://example.com/coffee.png", Kind: "image", Order: 1}},
			ProviderOptions: map[string]map[string]any{
				"kling-v4-image": {"skill": "ecommerce", "length": "short"},
			},
		},
	})
	if err != nil {
		t.Fatalf("long-image ecommerce error: %v", err)
	}
	if longEcom.Path != "/long-image-generation/kling-4.0" || !longEcom.OriginPath {
		t.Fatalf("unexpected long-image path: %s", longEcom.Path)
	}
	longEcomBody := manifestTestBody(t, longEcom)
	longEcomSettings := longEcomBody["settings"].(map[string]any)
	if longEcomSettings["skill"] != "ecommerce" || longEcomSettings["length"] != "short" || longEcomSettings["resolution"] != "2k" {
		t.Fatalf("unexpected long-image ecommerce settings: %#v", longEcomSettings)
	}

	// 8. Long-image webpage (style_refer_image + subject_refer_image, no length, default 1k)
	longWeb, err := adapter.BuildCreate(ctx, RequestContext{
		Request: GenerationRequest{
			Capability: CapabilityImage,
			Model:      "kling-long-image-4.0",
			Prompt:     "品牌官网视觉长图",
			Images: []MediaReference{
				{URL: "https://example.com/style.png", Kind: "image", Role: "style_refer_image", Order: 1},
				{URL: "https://example.com/subj.png", Kind: "image", Role: "subject_refer_image", Order: 2},
			},
			ProviderOptions: map[string]map[string]any{
				"kling-v4-image": {"skill": "webpage"},
			},
		},
	})
	if err != nil {
		t.Fatalf("long-image webpage error: %v", err)
	}
	longWebBody := manifestTestBody(t, longWeb)
	longWebSettings := longWebBody["settings"].(map[string]any)
	if longWebSettings["skill"] != "webpage" || longWebSettings["resolution"] != "1k" {
		t.Fatalf("unexpected long-image webpage settings: %#v", longWebSettings)
	}
	if _, hasLen := longWebSettings["length"]; hasLen {
		t.Fatalf("webpage long-image must omit length: %#v", longWebSettings)
	}
	longWebContents := longWebBody["contents"].([]any)
	if len(longWebContents) != 3 || longWebContents[1].(map[string]any)["type"] != "style_refer_image" || longWebContents[2].(map[string]any)["type"] != "subject_refer_image" {
		t.Fatalf("unexpected long-image webpage contents: %#v", longWebContents)
	}

	// 9. Long-image validation errors
	for _, tc := range []struct {
		name string
		req  GenerationRequest
		want string
	}{
		{
			name: "long-image missing skill",
			req:  GenerationRequest{Capability: CapabilityImage, Model: "kling-long-image-4.0", Prompt: "test"},
			want: "skill 为 ecommerce 或 webpage",
		},
		{
			name: "long-image ecommerce missing ref",
			req: GenerationRequest{
				Capability: CapabilityImage, Model: "kling-long-image-4.0", Prompt: "test",
				ProviderOptions: map[string]map[string]any{"kling-v4-image": {"skill": "ecommerce"}},
			},
			want: "1–3 张商品参考图",
		},
		{
			name: "long-image webpage rejects length",
			req: GenerationRequest{
				Capability: CapabilityImage, Model: "kling-long-image-4.0", Prompt: "test",
				ProviderOptions: map[string]map[string]any{"kling-v4-image": {"skill": "webpage", "length": "short"}},
			},
			want: "不支持 length",
		},
		{
			name: "long-image rejects 4k",
			req: GenerationRequest{
				Capability: CapabilityImage, Model: "kling-long-image-4.0", Prompt: "test", Resolution: "4k",
				ProviderOptions: map[string]map[string]any{"kling-v4-image": {"skill": "webpage"}},
			},
			want: "1k 或 2k",
		},
		{
			name: "long-image rejects elements",
			req: GenerationRequest{
				Capability: CapabilityImage, Model: "kling-long-image-4.0", Prompt: "test",
				ProviderOptions: map[string]map[string]any{"kling-v4-image": {"skill": "webpage", "elements": []any{map[string]any{"element_id": "1"}}}},
			},
			want: "不支持主体库",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := adapter.BuildCreate(ctx, RequestContext{Request: tc.req})
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("got err=%v, want substring %q", err, tc.want)
			}
		})
	}
}

func TestKlingV4VideoPluginContract(t *testing.T) {
	adapter := officialPackageAdapter(t, "kling-v4-video.qisitv-plugin", "kling-v4-video")
	ctx := context.Background()

	// 1. Text-to-Video (kling-4.0, 4K HDR with mixed-case/whitespace, 10s, vendor prefix normalization)
	t2v, err := adapter.BuildCreate(ctx, RequestContext{
		Request: GenerationRequest{
			Capability:  CapabilityVideo,
			Model:       "kling/kling-4.0",
			Prompt:      "雨夜茶馆推镜",
			Resolution:  " 4K ",
			AspectRatio: " 16:9 ",
			Duration:    10,
			Watermark:   true,
			ProviderOptions: map[string]map[string]any{
				"kling-v4-video": {"dynamic_range": " HDR "},
			},
		},
	})
	if err != nil {
		t.Fatalf("T2V BuildCreate error: %v", err)
	}
	if t2v.Path != "/text-to-video/kling-4.0" || !t2v.OriginPath {
		t.Fatalf("unexpected T2V path: %s originPath=%v", t2v.Path, t2v.OriginPath)
	}
	t2vBody := manifestTestBody(t, t2v)
	t2vSettings := t2vBody["settings"].(map[string]any)
	if t2vSettings["resolution"] != "4k" || t2vSettings["dynamic_range"] != "hdr" || t2vSettings["aspect_ratio"] != "16:9" || t2vSettings["duration"] != float64(10) {
		t.Fatalf("unexpected T2V settings: %#v", t2vSettings)
	}
	t2vWM := t2vBody["options"].(map[string]any)["watermark_info"].(map[string]any)
	if t2vWM["enabled"] != true {
		t.Fatalf("expected T2V watermark enabled=true, got %#v", t2vWM)
	}

	// 2. Omni-Video with first_frame, middle_frame, refer_image, last_frame, feature_video, base_video
	// Intentionally set Order numbers contrary to role order to verify canonical role ordering & IDs.
	omni, err := adapter.BuildCreate(ctx, RequestContext{
		Request: GenerationRequest{
			Capability:  CapabilityVideo,
			Model:       "kling-4.0",
			Prompt:      "从 @first_frame_1 经 @middle_frame_1 到 @last_frame_1，参考 @image_1 和 @video_1",
			Resolution:  "1080p",
			AspectRatio: "adaptive",
			Duration:    5,
			Images: []MediaReference{
				{URL: "https://example.com/last.png", Role: " LAST_FRAME ", Order: 1},
				{URL: "https://example.com/ref.png", Role: "reference_image", Order: 2},
				{URL: "https://example.com/mid.png", Role: "middle_frame", Order: 3},
				{DataURL: "data:image/png;base64,BBBB", Role: "first_frame", Order: 4},
			},
			Videos: []MediaReference{
				{URL: "https://example.com/base.mp4", Role: " BASE_VIDEO ", Order: 2},
				{URL: "https://example.com/feat.mp4", Role: "reference_video", Order: 1},
			},
			ProviderOptions: map[string]map[string]any{
				"kling-v4-video": {"audio": " ORIGINAL "},
			},
		},
	})
	if err != nil {
		t.Fatalf("Omni BuildCreate error: %v", err)
	}
	if omni.Path != "/omni-video/kling-4.0" {
		t.Fatalf("unexpected Omni path: %s", omni.Path)
	}
	omniBody := manifestTestBody(t, omni)
	contents := omniBody["contents"].([]any)
	if len(contents) != 7 {
		t.Fatalf("expected 7 contents items, got %d: %#v", len(contents), contents)
	}
	wantItems := []struct {
		typ string
		id  string
	}{
		{"first_frame", "first_frame_1"},
		{"middle_frame", "middle_frame_1"},
		{"refer_image", "image_1"},
		{"last_frame", "last_frame_1"},
		{"feature_video", "video_1"},
		{"base_video", "video_2"},
	}
	for i, want := range wantItems {
		item := contents[i+1].(map[string]any)
		if item["type"] != want.typ || item["id"] != want.id {
			t.Fatalf("contents[%d] = %#v, want type=%q id=%q", i+1, item, want.typ, want.id)
		}
	}
	omniSettings := omniBody["settings"].(map[string]any)
	if omniSettings["audio"] != "original" {
		t.Fatalf("expected normalized audio=original, got %#v", omniSettings["audio"])
	}

	// 3. Flash valid 720p pure first_frame request -> official /image-to-video/kling-4.0-flash (no id on first_frame)
	for _, dur := range []int{3, 20} {
		flash, err := adapter.BuildCreate(ctx, RequestContext{
			Request: GenerationRequest{
				Capability: CapabilityVideo,
				Model:      "kling-4.0-flash",
				Prompt:     "test flash",
				Duration:   dur,
				Images: []MediaReference{
					{DataURL: "data:image/jpeg;base64,CCCC", Role: "first_frame", Order: 1},
				},
			},
		})
		if err != nil {
			t.Fatalf("Flash BuildCreate duration=%d error: %v", dur, err)
		}
		if flash.Path != "/image-to-video/kling-4.0-flash" {
			t.Fatalf("unexpected Flash path: %s", flash.Path)
		}
		flashBody := manifestTestBody(t, flash)
		flashSettings := flashBody["settings"].(map[string]any)
		if flashSettings["resolution"] != "720p" {
			t.Fatalf("expected Flash resolution 720p, got %#v", flashSettings["resolution"])
		}
		if _, hasDR := flashSettings["dynamic_range"]; hasDR {
			t.Fatalf("Flash must not include dynamic_range: %#v", flashSettings)
		}
		if _, hasRatio := flashSettings["aspect_ratio"]; hasRatio {
			t.Fatalf("pure I2V must not include aspect_ratio: %#v", flashSettings)
		}
		flashFirst := flashBody["contents"].([]any)[1].(map[string]any)
		if _, hasID := flashFirst["id"]; hasID {
			t.Fatalf("Flash I2V first_frame must omit id: %#v", flashFirst)
		}
	}

	// 3b. Pure keyframe I2V on kling-4.0 (first + 2 middle + last, adaptive) -> /image-to-video/kling-4.0
	i2vSpec, err := adapter.BuildCreate(ctx, RequestContext{
		Request: GenerationRequest{
			Capability: CapabilityVideo,
			Model:      "kling-4.0",
			Prompt:     "从 @first_frame_1 到 @last_frame_1",
			Duration:   6,
			Images: []MediaReference{
				{URL: "https://example.com/f.png", Role: "first_frame", Order: 1},
				{URL: "https://example.com/m1.png", Role: "middle_frame", Order: 2},
				{URL: "https://example.com/m2.png", Role: "middle_frame", Order: 3},
				{URL: "https://example.com/l.png", Role: "last_frame", Order: 4},
			},
		},
	})
	if err != nil {
		t.Fatalf("kling-4.0 pure I2V error: %v", err)
	}
	if i2vSpec.Path != "/image-to-video/kling-4.0" {
		t.Fatalf("expected /image-to-video/kling-4.0, got %s", i2vSpec.Path)
	}

	// 3c. Elements + Voices -> /omni-video/kling-4.0
	evSpec, err := adapter.BuildCreate(ctx, RequestContext{
		Request: GenerationRequest{
			Capability: CapabilityVideo,
			Model:      "kling-4.0",
			Prompt:     "让 @hero 使用 @voice_1 说话",
			Duration:   5,
			ProviderOptions: map[string]map[string]any{
				"kling-v4-video": {
					"elements":         []any{map[string]any{"element_id": "88001", "id": "hero"}},
					"voices":           []any{map[string]any{"voice_id": "v99001"}},
					"external_task_id": "ext-vid-1",
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("elements+voices BuildCreate error: %v", err)
	}
	if evSpec.Path != "/omni-video/kling-4.0" {
		t.Fatalf("expected /omni-video/kling-4.0 for elements/voices, got %s", evSpec.Path)
	}
	evBody := manifestTestBody(t, evSpec)
	evContents := evBody["contents"].([]any)
	if len(evContents) != 3 || evContents[1].(map[string]any)["type"] != "element" || evContents[2].(map[string]any)["type"] != "voice" || evContents[2].(map[string]any)["id"] != "voice_1" {
		t.Fatalf("unexpected elements+voices contents: %#v", evContents)
	}
	if evBody["options"].(map[string]any)["external_task_id"] != "ext-vid-1" {
		t.Fatalf("expected external_task_id, got %#v", evBody["options"])
	}

	// 4. Boundary durations on kling-4.0 (3 and 30 succeed)
	for _, dur := range []int{3, 30} {
		if _, err := adapter.BuildCreate(ctx, RequestContext{
			Request: GenerationRequest{Capability: CapabilityVideo, Model: "kling-4.0", Prompt: "boundary", Duration: dur},
		}); err != nil {
			t.Fatalf("kling-4.0 duration=%d should succeed: %v", dur, err)
		}
	}

	// 5. Validation guards
	for _, tc := range []struct {
		name string
		req  GenerationRequest
		want string
	}{
		{
			name: "unsupported model",
			req:  GenerationRequest{Capability: CapabilityVideo, Model: "kling-v3", Prompt: "test"},
			want: "仅支持 kling-4.0 与 kling-4.0-flash",
		},
		{
			name: "flash rejects 1080p",
			req:  GenerationRequest{Capability: CapabilityVideo, Model: "kling-4.0-flash", Prompt: "test", Resolution: "1080p"},
			want: "Kling 4.0 Flash 仅支持 720p",
		},
		{
			name: "flash rejects last_frame",
			req: GenerationRequest{
				Capability: CapabilityVideo, Model: "kling-4.0-flash", Prompt: "test",
				Images: []MediaReference{
					{DataURL: "data:image/png;base64,AA", Role: "first_frame", Order: 1},
					{DataURL: "data:image/png;base64,BB", Role: "last_frame", Order: 2},
				},
			},
			want: "不支持中间帧或尾帧",
		},
		{
			name: "flash rejects middle_frame",
			req: GenerationRequest{
				Capability: CapabilityVideo, Model: "kling-4.0-flash", Prompt: "test",
				Images: []MediaReference{
					{DataURL: "data:image/png;base64,AA", Role: "middle_frame", Order: 1},
				},
			},
			want: "不支持中间帧或尾帧",
		},
		{
			name: "multiple first_frame rejected",
			req: GenerationRequest{
				Capability: CapabilityVideo, Model: "kling-4.0", Prompt: "test",
				Images: []MediaReference{
					{URL: "https://example.com/1.png", Role: "first_frame"},
					{URL: "https://example.com/2.png", Role: "first_frame"},
				},
			},
			want: "最多只能指定 1 张首帧",
		},
		{
			name: "multiple last_frame rejected",
			req: GenerationRequest{
				Capability: CapabilityVideo, Model: "kling-4.0", Prompt: "test",
				Images: []MediaReference{
					{URL: "https://example.com/1.png", Role: "last_frame"},
					{URL: "https://example.com/2.png", Role: "last_frame"},
				},
			},
			want: "最多只能指定 1 张尾帧",
		},
		{
			name: "duration below 3 rejected",
			req:  GenerationRequest{Capability: CapabilityVideo, Model: "kling-4.0", Prompt: "test", Duration: 2},
			want: "3–30 秒",
		},
		{
			name: "flash rejects duration 21",
			req:  GenerationRequest{Capability: CapabilityVideo, Model: "kling-4.0-flash", Prompt: "test", Duration: 21},
			want: "3–20 秒",
		},
		{
			name: "kling-4.0 rejects duration 31",
			req:  GenerationRequest{Capability: CapabilityVideo, Model: "kling-4.0", Prompt: "test", Duration: 31},
			want: "3–30 秒",
		},
		{
			name: "kling-4.0 rejects padded hdr on 720p",
			req: GenerationRequest{
				Capability: CapabilityVideo, Model: "kling-4.0", Prompt: "test", Resolution: "720p",
				ProviderOptions: map[string]map[string]any{"kling-v4-video": {"dynamic_range": " HDR "}},
			},
			want: "1080p 或 4k",
		},
		{
			name: "invalid dynamic_range enum rejected",
			req: GenerationRequest{
				Capability: CapabilityVideo, Model: "kling-4.0", Prompt: "test", Resolution: "4k",
				ProviderOptions: map[string]map[string]any{"kling-v4-video": {"dynamic_range": "dolby"}},
			},
			want: "dynamic_range 仅支持 sdr 或 hdr",
		},
		{
			name: "flash rejects hdr",
			req: GenerationRequest{
				Capability: CapabilityVideo, Model: "kling-4.0-flash", Prompt: "test",
				ProviderOptions: map[string]map[string]any{"kling-v4-video": {"dynamic_range": "hdr"}},
			},
			want: "1080p 或 4k",
		},
		{
			name: "invalid audio enum rejected",
			req: GenerationRequest{
				Capability: CapabilityVideo, Model: "kling-4.0", Prompt: "test",
				ProviderOptions: map[string]map[string]any{"kling-v4-video": {"audio": "mute"}},
			},
			want: "audio 仅支持 native 或 original",
		},
		{
			name: "audio original requires video",
			req: GenerationRequest{
				Capability: CapabilityVideo, Model: "kling-4.0", Prompt: "test",
				Images:          []MediaReference{{DataURL: "data:image/png;base64,AA", Role: "first_frame"}},
				ProviderOptions: map[string]map[string]any{"kling-v4-video": {"audio": " ORIGINAL "}},
			},
			want: "至少传入 1 段参考或待编辑视频",
		},
		{
			name: "flash rejects voices",
			req: GenerationRequest{
				Capability: CapabilityVideo, Model: "kling-4.0-flash", Prompt: "test",
				ProviderOptions: map[string]map[string]any{"kling-v4-video": {"voices": []any{map[string]any{"voice_id": "v1"}}}},
			},
			want: "不支持音色参考",
		},
		{
			name: "audio original rejects voices",
			req: GenerationRequest{
				Capability: CapabilityVideo, Model: "kling-4.0", Prompt: "test",
				Videos: []MediaReference{{URL: "https://example.com/v.mp4", Role: "feature_video"}},
				ProviderOptions: map[string]map[string]any{
					"kling-v4-video": {"audio": "original", "voices": []any{map[string]any{"voice_id": "v1"}}},
				},
			},
			want: "不可同时引用音色",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := adapter.BuildCreate(ctx, RequestContext{Request: tc.req})
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("got err=%v, want substring %q", err, tc.want)
			}
		})
	}

	// 6. Poll parsing (succeeded, failed task error, error.code failure)
	polled, err := adapter.ParsePoll(ctx, PollContext{TaskID: "task_vid_1"}, []byte(`{
		"code": 0,
		"message": "SUCCEED",
		"data": [{
			"id": "task_vid_1",
			"status": "succeeded",
			"outputs": [{"type": "video", "id": "v1", "url": "https://cdn.klingai.com/out1.mp4", "duration": "5.0"}],
			"usage": {"output_duration": "5"}
		}]
	}`))
	if err != nil {
		t.Fatalf("ParsePoll error: %v", err)
	}
	if polled.Status != StatusSucceeded || polled.Result == nil || len(polled.Result.Videos) != 1 || polled.Result.Videos[0].URL != "https://cdn.klingai.com/out1.mp4" {
		t.Fatalf("unexpected poll result: %#v", polled)
	}

	failedPoll, err := adapter.ParsePoll(ctx, PollContext{TaskID: "task_vid_1"}, []byte(`{
		"code": 0,
		"message": "SUCCEED",
		"data": [{
			"id": "task_vid_1",
			"status": "failed",
			"task_status_msg": "video duration exceeds limit"
		}]
	}`))
	if err != nil {
		t.Fatalf("ParsePoll failed error: %v", err)
	}
	if failedPoll.Status != StatusFailed || failedPoll.Message != "video duration exceeds limit" {
		t.Fatalf("expected failed task message, got %#v", failedPoll)
	}

	errObj, err := adapter.ParseCreate(ctx, []byte(`{"error":{"code":"invalid_api_key","message":"authentication failed"}}`))
	if err != nil {
		t.Fatalf("ParseCreate error.code error: %v", err)
	}
	if errObj.Status != StatusFailed || errObj.Message != "authentication failed" {
		t.Fatalf("expected error.code failure, got %#v", errObj)
	}
}
