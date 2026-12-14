package generation

import (
	"testing"

	"qisitv/backend/internal/beeftv"
	"qisitv/backend/internal/modelcatalog"
)

func TestManagedVideoOnlySendsControlsDeclaredByServer(t *testing.T) {
	version := "server-v2"
	durationSupported := false
	profile := modelcatalog.DefaultModelCapabilityConfigForModel("openai-videos", "unseen-model").Video
	profile.Ratios, profile.Resolutions = nil, nil
	profile.DurationSupported = &durationSupported
	profile.GenerateAudio.Supported, profile.Watermark.Supported, profile.Draft.Supported = false, false, false
	input := Input{Config: Config{Model: "seedance-2.5", VideoCapabilitiesVersion: &version, VideoSeconds: "8", Size: "16:9", VQuality: "1080p", VideoGenerateAudio: "true", VideoWatermark: "true", VideoDraft: "true"}, VideoCapability: profile}
	got := managedLegacyVideoInput(input)
	if got.GenerateAudio != nil || got.Watermark != nil || got.Draft != nil || got.Seconds != "" || got.AspectRatio != "" || got.Resolution != "" {
		t.Fatal("stale client settings restored unsupported server controls")
	}
	profile.GenerateAudio.Supported, profile.Watermark.Supported, profile.Draft.Supported = true, true, true
	input.Config.VideoGenerateAudio, input.Config.VideoWatermark, input.Config.VideoDraft = "false", "false", "true"
	got = managedLegacyVideoInput(input)
	if got.GenerateAudio == nil || *got.GenerateAudio || got.Watermark == nil || *got.Watermark || got.Draft == nil || !*got.Draft || got.Resolution != "480p" {
		t.Fatal("explicit false/draft settings were discarded")
	}
	if taskInputFromCanvas(input).Config.VideoCapabilitiesVersion == nil {
		t.Fatal("generation validator lost the server capability version")
	}
}

func TestManagedVideoStandaloneLastFrameKeepsRoleAndAdaptiveRatio(t *testing.T) {
	version := "server-v3"
	lastFrameOnly := true
	profile := modelcatalog.DefaultModelCapabilityConfigForModel("openai-videos", "happywan").Video
	profile.Operations = []string{"text_to_video", "image_to_video", "reference_to_video"}
	profile.TaskTypeConstraints = true
	profile.LastFrameOnly = &lastFrameOnly

	input := Input{
		Prompt: "镜头推进并定格在尾帧",
		Config: Config{
			Model:                    "happywan",
			VideoCapabilitiesVersion: &version,
			VideoSeconds:             "5",
			Size:                     "16:9",
			VQuality:                 "720p",
		},
		VideoCapability: profile,
		ReferenceImages: []Media{{ID: "img-end", URL: "https://example.com/end.png"}},
		Metadata: map[string]any{
			"videoEditOperation":  "image_to_video",
			"videoEndFrameNodeId": "img-end",
		},
	}

	intent := managedLegacyVideoInput(input)
	ordered, err := beeftv.VideoIntentReferences(intent)
	if err != nil {
		t.Fatalf("VideoIntentReferences failed: %v", err)
	}
	if len(ordered) != 1 || ordered[0].Role != "last_frame" {
		t.Fatalf("expected single last_frame role, got %#v", ordered)
	}

	ref := beeftv.LocalMediaReference{}
	ref.Kind = "image"
	ref.Role = ordered[0].Role
	refs := []beeftv.LocalMediaReference{ref}
	operation, err := resolveManagedVideoOperation(input, refs)
	if err != nil {
		t.Fatalf("resolveManagedVideoOperation failed: %v", err)
	}
	if operation != "image_to_video" {
		t.Fatalf("operation = %q, want image_to_video", operation)
	}
	assignManagedVideoDefaultFrameRoles(refs, profile)
	if refs[0].Role != "last_frame" {
		t.Fatalf("assignManagedVideoDefaultFrameRoles overwrote last_frame with %q", refs[0].Role)
	}
	options := map[string]any{"aspect_ratio": "16:9", "seconds": float64(5)}
	applyManagedVideoTaskTypeConstraints(profile, operation, refs, options)
	if options["aspect_ratio"] != "adaptive" || options["seconds"] != float64(5) {
		t.Fatalf("unexpected task type constraints options: %#v", options)
	}
}

func TestManagedAndLegacyVideoImageToVideoDropsUnassignedConnectedImages(t *testing.T) {
	input := Input{
		Prompt: "仅保留尾帧生成",
		Config: Config{Model: "happywan", VideoSeconds: "5", VQuality: "720p"},
		ReferenceImages: []Media{
			{ID: "img-1", URL: "https://example.com/a.png"},
			{ID: "img-2", URL: "https://example.com/end.png"},
		},
		ReferenceAudios: []Media{
			{ID: "aud-1", URL: "https://example.com/bgm.mp3"},
		},
		Metadata: map[string]any{
			"videoEditOperation":  "image_to_video",
			"videoEndFrameNodeId": "img-2",
		},
	}

	// Managed envelope helper drops unassigned image ref while keeping explicit last_frame and non-image audio ref.
	refs := []beeftv.LocalMediaReference{
		{MediaReference: beeftv.MediaReference{Kind: "image", Role: "reference", URL: "https://example.com/a.png"}},
		{MediaReference: beeftv.MediaReference{Kind: "image", Role: "last_frame", URL: "https://example.com/end.png"}},
		{MediaReference: beeftv.MediaReference{Kind: "audio", Role: "reference", URL: "https://example.com/bgm.mp3"}},
	}
	filtered := filterManagedVideoFrameImages(refs)
	if len(filtered) != 2 || filtered[0].Role != "last_frame" || filtered[0].URL != "https://example.com/end.png" || filtered[1].Kind != "audio" {
		t.Fatalf("unexpected filtered refs: %#v", filtered)
	}

	// Legacy /v1/videos body also omits unassigned reference_image when operation is image_to_video with an explicit frame.
	body, err := beeftv.LegacyVideoBody(managedLegacyVideoInput(input))
	if err != nil {
		t.Fatalf("LegacyVideoBody failed: %v", err)
	}
	content, _ := body["content"].([]map[string]any)
	if len(content) != 2 || content[0]["role"] != "last_frame" || content[1]["role"] != "reference_audio" {
		t.Fatalf("unexpected legacy content: %#v", content)
	}
}
