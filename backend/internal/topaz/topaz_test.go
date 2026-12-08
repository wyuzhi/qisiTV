package topaz

import "testing"

func TestOfficialUpscaleParameters(t *testing.T) {
	for _, mode := range Modes() {
		if mode.Provider != "topaz" {
			continue
		}
		r := Request{ResourceID: "owned", ChannelID: "beeftv", Mode: mode.Mode, Model: mode.Models[0], Scale: 2, OutputFormat: mode.OutputFormats[0]}
		if err := Validate(r, mode.MediaType); err != nil {
			t.Fatal(err)
		}
		if ModelID(r.Model) == "" {
			t.Fatal("missing official model mapping")
		}
		r.ChannelID = "fal"
		if Validate(r, mode.MediaType) == nil {
			t.Fatal("direct provider credential accepted")
		}
		r.ChannelID, r.Scale = "beeftv", 1.5
		if Validate(r, mode.MediaType) == nil {
			t.Fatal("unsupported fractional scale accepted")
		}
	}
}

func TestLikeAIEnhancementParametersRemainSeparateFromTopaz(t *testing.T) {
	image := Request{ResourceID: "owned", ChannelID: "likeai", Mode: "likeai", Model: "huoshan_image_super_resolution", Scale: 1, ModelQuality: "MQ"}
	if err := Validate(image, "image"); err != nil {
		t.Fatal(err)
	}
	video := Request{ResourceID: "owned", ChannelID: "likeai", Mode: "likeai", Model: "tengxun_video_super_resolution", Scale: 1, Resolution: "2160p"}
	if err := Validate(video, "video"); err != nil {
		t.Fatal(err)
	}
	if ModelID(image.Model) != "" || ModelID(video.Model) != "" {
		t.Fatal("LikeAI must never be labelled as Topaz")
	}
	image.Scale = 4
	if err := Validate(image, "image"); err == nil {
		t.Fatal("undocumented scale accepted")
	}
	video.Resolution = "4K"
	if err := Validate(video, "video"); err == nil {
		t.Fatal("unsupported wire resolution accepted")
	}
}

func TestValidateWithModesTargetShortEdgeByBillingMode(t *testing.T) {
	modes := []Mode{
		{
			MediaType: "video",
			Mode:      "generative",
			Models:    []string{"selfhosted-video", "mps-video", "invoice-video"},
			ModelOptions: []ModelOption{
				{ID: "selfhosted-video", Label: "Self-Hosted Video", BillingMode: "selfhosted_fixed_cny"},
				{ID: "mps-video", Label: "MPS Video", BillingMode: "mps_video_seconds"},
				{ID: "invoice-video", Label: "Invoice Video", BillingMode: "fal_invoice_cny"},
			},
			Scales:        []int{1, 2, 3, 4},
			OutputFormats: []string{"mp4"},
		},
		{
			MediaType:     "image",
			Mode:          "generative",
			Models:        []string{"selfhosted-image"},
			ModelOptions:  []ModelOption{{ID: "selfhosted-image", Label: "Self-Hosted Image", BillingMode: "selfhosted_fixed_cny"}},
			Scales:        []int{1, 2, 3, 4},
			OutputFormats: []string{"png"},
		},
	}

	for _, tc := range []struct {
		name    string
		kind    string
		model   string
		target  int
		wantErr bool
	}{
		{name: "selfhosted video accepts 1080p target", kind: "video", model: "selfhosted-video", target: 1080},
		{name: "selfhosted video accepts 4k target", kind: "video", model: "selfhosted-video", target: 2160},
		{name: "mps video accepts 2k target", kind: "video", model: "mps-video", target: 1440},
		{name: "invoice video rejects targetShortEdge", kind: "video", model: "invoice-video", target: 1080, wantErr: true},
		{name: "selfhosted image rejects targetShortEdge", kind: "image", model: "selfhosted-image", target: 1080, wantErr: true},
		{name: "selfhosted image without targetShortEdge succeeds", kind: "image", model: "selfhosted-image", target: 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := Request{
				ResourceID:      "owned",
				ChannelID:       "beeftv",
				Mode:            "generative",
				Model:           tc.model,
				Scale:           2,
				TargetShortEdge: tc.target,
			}
			resolved, err := ResolveModelID(req, tc.kind, modes)
			if (err != nil) != tc.wantErr {
				t.Fatalf("ResolveModelID() err = %v, wantErr %v", err, tc.wantErr)
			}
			if !tc.wantErr && resolved != tc.model {
				t.Fatalf("resolved = %q, want %q", resolved, tc.model)
			}
		})
	}
}
