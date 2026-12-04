package generation

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"infinite-canvas/backend/internal/beeftv"
	"infinite-canvas/backend/internal/modelcatalog"
)

func TestManagedVideoScenePresetForwarding(t *testing.T) {
	version := "cap-v1"
	capWithPresets := &modelcatalog.VideoCapabilityConfig{
		Ratios:            []string{"16:9"},
		DefaultRatio:      "16:9",
		Resolutions:       []string{"768p"},
		DefaultResolution: "768p",
		Operations:        []string{"text_to_video"},
		DefaultOperation:  "text_to_video",
		ScenePresets: []modelcatalog.VideoScenePreset{
			{ID: "auto", Label: "智能匹配", ShortLabel: "智能增强"},
			{ID: "weapon", Label: "兵器武侠"},
		},
	}

	input := Input{
		Mode:   "video",
		Prompt: "侠客对决",
		Config: Config{
			Model:                    "minimax-h3-beeftv",
			Size:                     "16:9",
			VQuality:                 "768p",
			VideoSeconds:             "5",
			VideoScenePreset:         "weapon",
			VideoCapabilitiesVersion: &version,
		},
		VideoCapability: capWithPresets,
	}
	intent := managedLegacyVideoInput(input)
	if intent.ScenePreset != "weapon" {
		t.Fatalf("expected ScenePreset=weapon, got %q", intent.ScenePreset)
	}
	body, err := beeftv.LegacyVideoBody(intent)
	if err != nil {
		t.Fatalf("LegacyVideoBody: %v", err)
	}
	if body["scene_preset"] != "weapon" {
		t.Fatalf("expected wire body scene_preset=weapon, got %#v", body["scene_preset"])
	}

	// Unsupported preset must be dropped when server-declared capability does not list it.
	input.Config.VideoScenePreset = "combat"
	intentUnsupported := managedLegacyVideoInput(input)
	if intentUnsupported.ScenePreset != "" {
		t.Fatalf("expected unsupported ScenePreset dropped, got %q", intentUnsupported.ScenePreset)
	}

	// Nil capability must fail closed so undeclared routes never receive scene_preset.
	inputNilCap := input
	inputNilCap.Config.VideoScenePreset = "weapon"
	inputNilCap.VideoCapability = nil
	if got := managedLegacyVideoInput(inputNilCap).ScenePreset; got != "" {
		t.Fatalf("expected nil VideoCapability to fail closed, got %q", got)
	}

	// "none" must be omitted on wire and must override stale metadata instead of falling back.
	input.Config.VideoScenePreset = "none"
	input.Metadata = map[string]any{"videoScenePreset": "weapon"}
	intentNone := managedLegacyVideoInput(input)
	if intentNone.ScenePreset != "" {
		t.Fatalf("expected explicit config none to override metadata, got %q", intentNone.ScenePreset)
	}
	bodyNone, err := beeftv.LegacyVideoBody(intentNone)
	if err != nil {
		t.Fatalf("LegacyVideoBody none: %v", err)
	}
	if _, exists := bodyNone["scene_preset"]; exists {
		t.Fatalf("expected scene_preset omitted for none, got %#v", bodyNone["scene_preset"])
	}

	// LegacyVideoBody also normalizes mixed-case/whitespace " NONE ".
	bodyMixedNone, err := beeftv.LegacyVideoBody(beeftv.LegacyVideoInput{Model: "minimax-h3-beeftv", Prompt: "test", ScenePreset: " NONE "})
	if err != nil {
		t.Fatalf("LegacyVideoBody mixed none: %v", err)
	}
	if _, exists := bodyMixedNone["scene_preset"]; exists {
		t.Fatalf("expected mixed-case none omitted, got %#v", bodyMixedNone["scene_preset"])
	}

	// Metadata fallback (assistant submission path) works when config preset is empty.
	input.Config.VideoScenePreset = ""
	input.Metadata = map[string]any{"videoScenePreset": "auto"}
	if got := managedLegacyVideoInput(input).ScenePreset; got != "auto" {
		t.Fatalf("expected metadata videoScenePreset=auto, got %q", got)
	}
}

func TestRunManagedVideoTaskScenePresetWire(t *testing.T) {
	capWithPresets := &modelcatalog.VideoCapabilityConfig{
		Duration: modelcatalog.VideoDurationConfig{
			Selection: "range",
			Min:       5,
			Max:       15,
			Step:      1,
			Default:   5,
		},
		Ratios:            []string{"16:9"},
		DefaultRatio:      "16:9",
		Resolutions:       []string{"768p"},
		DefaultResolution: "768p",
		Operations:        []string{"text_to_video"},
		DefaultOperation:  "text_to_video",
		ScenePresets: []modelcatalog.VideoScenePreset{
			{ID: "auto", Label: "智能匹配"},
			{ID: "weapon", Label: "兵器武侠"},
		},
	}

	cases := []struct {
		name         string
		profile      *modelcatalog.VideoCapabilityConfig
		preset       string
		wantPresent  bool
		wantWireVal  string
	}{
		{name: "supported preset forwarded", profile: capWithPresets, preset: "weapon", wantPresent: true, wantWireVal: "weapon"},
		{name: "none omitted", profile: capWithPresets, preset: "none", wantPresent: false},
		{name: "unsupported preset stripped", profile: capWithPresets, preset: "anime2d", wantPresent: false},
		{name: "nil profile fails closed", profile: nil, preset: "weapon", wantPresent: false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var gotReq beeftv.MediaRequest
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case r.Method == http.MethodGet && r.URL.Path == "/v1/models":
					w.Header().Set("Content-Type", "application/json")
					w.Header().Set(beeftv.MediaProtocolHeader, beeftv.MediaProtocolVersion)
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
				case r.Method == http.MethodPost && r.URL.Path == "/v1/media/tasks":
					if err := json.NewDecoder(r.Body).Decode(&gotReq); err != nil {
						t.Error(err)
					}
					w.Header().Set("Content-Type", "application/json")
					_ = json.NewEncoder(w).Encode(map[string]any{
						"task_ref":      gotReq.TaskRef,
						"media_type":    "video",
						"status":        "completed",
						"outputs":       []any{map[string]any{"kind": "video", "url": "http://" + r.Host + "/out.mp4"}},
						"billing_state": "settled",
						"usage_state":   "completed",
					})
				case r.Method == http.MethodGet && r.URL.Path == "/out.mp4":
					w.Header().Set("Content-Type", "video/mp4")
					_, _ = w.Write([]byte("mp4-bytes"))
				default:
					http.NotFound(w, r)
				}
			}))
			defer server.Close()

			input := Input{
				Mode:   "video",
				Prompt: "竹林剑客对决",
				Config: Config{
					CredentialRef:        beeftv.CredentialRef,
					MediaProtocolVersion: beeftv.MediaProtocolVersion,
					BaseURL:              server.URL,
					APIKey:               "fixture",
					Model:                "minimax-h3-beeftv",
					VQuality:             "768p",
					Size:                 "16:9",
					VideoSeconds:         "5",
					VideoScenePreset:     tc.preset,
				},
			}
			ctx := WithSubmissionKey(WithEndpoints(context.Background(), Endpoints{BeefTVVideoBaseURL: server.URL}), "scene-wire-"+tc.name)
			ctx = WithRuntime(ctx, Runtime{
				Config:       managedVideoWireConfigPort{profile: tc.profile},
				ManagedMedia: &managedVideoWireMediaPort{},
			})
			client := managedMediaClient(ctx, input.Config)
			if _, err := runManagedVideoTask(ctx, client, input); err != nil {
				t.Fatalf("runManagedVideoTask failed: %v", err)
			}
			rawVal, exists := gotReq.Options["scene_preset"]
			if exists != tc.wantPresent {
				t.Fatalf("scene_preset present=%v (%#v), want %v", exists, rawVal, tc.wantPresent)
			}
			if tc.wantPresent && rawVal != tc.wantWireVal {
				t.Fatalf("scene_preset=%#v, want %q", rawVal, tc.wantWireVal)
			}
		})
	}
}
