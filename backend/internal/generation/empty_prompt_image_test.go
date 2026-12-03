package generation

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"infinite-canvas/backend/internal/beeftv"
	"infinite-canvas/backend/internal/model"
)

type capabilityStubConfig struct {
	imageCap *ImageCapabilityConfig
}

func (c capabilityStubConfig) Resolve(cfg Config) (Config, error) { return cfg, nil }
func (c capabilityStubConfig) ApplyCapabilities(_ context.Context, input *Input) error {
	input.ImageCapability = c.imageCap
	return nil
}
func (c capabilityStubConfig) SyncArkPrivateAssets(context.Context, string, *Input) error { return nil }

func TestEmptyPromptImageAllowedOnlyForReferenceOnlyNoneSizeCapability(t *testing.T) {
	t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "true")
	mattingCap := mustNormalizeImageProfile(t, `{
		"references":{"promptMaxChars":0,"maxImages":1,"maxImageBytes":0,"maskSupported":false},
		"size":{"parameter":"none","values":[],"default":"","allowCustom":false},
		"quality":{"supported":false,"values":[],"default":""},
		"transparentBackground":{"supported":true,"default":false},
		"responseFormat":{"supported":false},
		"outputFormat":{"supported":false},
		"maxOutputs":1
	}`)
	unlimitedPromptSizeCap := mustNormalizeImageProfile(t, `{
		"references":{"promptMaxChars":0,"maxImages":16,"maxImageBytes":0,"maskSupported":true},
		"size":{"parameter":"size","values":["1024x1024"],"default":"1024x1024","allowCustom":false},
		"quality":{"supported":false,"values":[],"default":""},
		"transparentBackground":{"supported":true,"default":false},
		"responseFormat":{"supported":false},
		"outputFormat":{"supported":false},
		"maxOutputs":1
	}`)

	if got := managedImageSize(mattingCap, "16:9"); got != "" {
		t.Fatalf("managedImageSize(none) = %q, want empty", got)
	}

	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": []map[string]any{{"b64_json": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN9cAAAAASUVORK5CYII="}},
		})
	}))
	defer server.Close()

	baseInput := func(withRef bool) Input {
		in := Input{
			Mode:   "image",
			Prompt: "",
			Config: Config{
				BaseURL: server.URL,
				APIKey:  "test-key",
				Model:   "reference-matting-model",
			},
		}
		if withRef {
			in.ReferenceImages = []Media{{DataURL: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN9cAAAAASUVORK5CYII="}}
		}
		return in
	}

	t.Run("allowed when size=none maxImages>0 promptMaxChars=0 and reference present", func(t *testing.T) {
		calls.Store(0)
		runtime := taskRuntime(func(r *Runtime) {
			r.Config = capabilityStubConfig{imageCap: mattingCap}
		})
		res, err := Execute(WithRuntime(context.Background(), runtime), baseInput(true))
		if err != nil {
			t.Fatalf("Execute() unexpected error: %v", err)
		}
		if calls.Load() != 1 {
			t.Fatalf("upstream calls = %d, want 1", calls.Load())
		}
		if res["mode"] != "image" {
			t.Fatalf("mode = %v, want image", res["mode"])
		}
	})

	t.Run("rejected when reference image is missing", func(t *testing.T) {
		calls.Store(0)
		runtime := taskRuntime(func(r *Runtime) {
			r.Config = capabilityStubConfig{imageCap: mattingCap}
		})
		_, err := Execute(WithRuntime(context.Background(), runtime), baseInput(false))
		if err == nil || !strings.Contains(err.Error(), "prompt is required") {
			t.Fatalf("Execute() err = %v, want prompt is required", err)
		}
		if calls.Load() != 0 {
			t.Fatalf("upstream calls = %d, want 0", calls.Load())
		}
	})

	t.Run("rejected when size parameter is not none despite promptMaxChars=0", func(t *testing.T) {
		calls.Store(0)
		runtime := taskRuntime(func(r *Runtime) {
			r.Config = capabilityStubConfig{imageCap: unlimitedPromptSizeCap}
		})
		_, err := Execute(WithRuntime(context.Background(), runtime), baseInput(true))
		if err == nil || !strings.Contains(err.Error(), "prompt is required") {
			t.Fatalf("Execute() err = %v, want prompt is required", err)
		}
		var prepErr RequestPreparationError
		if !errors.As(err, &prepErr) {
			t.Fatalf("expected RequestPreparationError before submission, got %T: %v", err, err)
		}
		if calls.Load() != 0 {
			t.Fatalf("upstream calls = %d, want 0", calls.Load())
		}
	})
}

func TestManagedUpscaleOmitsUndeclaredOptions(t *testing.T) {
	t.Setenv("CANVAS_ALLOW_PRIVATE_UPSTREAMS", "true")
	srcPNG := upscalePNG(t, 64, 48)
	outPNG := upscalePNG(t, 128, 96)
	sum := sha256.Sum256(srcPNG)
	var receivedOptions map[string]any

	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/models":
			w.Header().Set(beeftv.MediaProtocolHeader, beeftv.MediaProtocolVersion)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"media_protocol": beeftv.MediaDiscovery{
					Version:              beeftv.MediaProtocolVersion,
					SupportedMediaTypes:  []string{"upscale"},
					TaskSubmitURL:        "/v1/media/tasks",
					TaskQueryURLTemplate: "/v1/media/tasks/{task_ref}",
					UploadsURL:           "/v1/media/uploads",
				},
				"data": []map[string]any{{
					"id":                         "selfhosted-image-upscale",
					"media_capabilities_version": "v1",
					"media_capabilities": map[string]any{
						"upscale": beeftv.MediaCapability{
							Operations:     []string{"upscale"},
							Options:        []string{"upscale_factor", "output_format"},
							ReferenceKinds: []string{"image"},
							MaxOutputs:     1,
						},
					},
				}},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/media/uploads":
			_ = json.NewEncoder(w).Encode(beeftv.UploadSession{
				Ticket:       "t-1",
				UploadURL:    server.URL + "/put/t-1",
				UploadMethod: "PUT",
			})
		case r.Method == http.MethodPut && r.URL.Path == "/put/t-1":
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodPost && r.URL.Path == "/v1/media/uploads/complete":
			_ = json.NewEncoder(w).Encode(beeftv.UploadedMedia{
				URL:    server.URL + "/uploaded/t-1.png",
				Kind:   "image",
				Mime:   "image/png",
				Bytes:  int64(len(srcPNG)),
				SHA256: hex.EncodeToString(sum[:]),
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/media/tasks":
			var body beeftv.MediaRequest
			_ = json.NewDecoder(r.Body).Decode(&body)
			receivedOptions = body.Options
			_ = json.NewEncoder(w).Encode(beeftv.MediaTask{
				TaskRef:   body.TaskRef,
				MediaType: "upscale",
				Status:    "completed",
				Outputs:   []beeftv.MediaOutput{{Kind: "image", URL: server.URL + "/out/1.png"}},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/out/1.png":
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(outPNG)
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	resources := newLocalUpscaleResources(t, "image", srcPNG)
	runtime := taskRuntime(func(r *Runtime) {
		r.Call.UserID = "user-1"
		r.Resources = resources
		r.ManagedMedia = stubManagedMediaState{}
	})
	input := Input{
		Mode: "image",
		Config: Config{
			BaseURL:              server.URL,
			APIKey:               "test-key",
			CredentialRef:        beeftv.CredentialRef,
			Model:                "selfhosted-image-upscale",
			MediaProtocolVersion: beeftv.MediaProtocolVersion,
		},
		Upscale:         &UpscaleOptions{Factor: 2, OutputFormat: "png"},
		ReferenceImages: []Media{{StorageKey: "resource:source", MimeType: "image/png", Width: 64, Height: 48}},
	}
	ctx := WithSubmissionKey(WithRuntime(context.Background(), runtime), "op-selfhosted-up-1")
	res, err := RunUpscaleTask(ctx, input)
	if err != nil {
		t.Fatalf("RunUpscaleTask() unexpected error: %v", err)
	}
	if res["mode"] != "image" {
		t.Fatalf("mode = %v, want image", res["mode"])
	}
	if _, leaked := receivedOptions["face_enhancement"]; leaked {
		t.Fatalf("undeclared face_enhancement was sent: %#v", receivedOptions)
	}
	if receivedOptions["upscale_factor"] != float64(2) || receivedOptions["output_format"] != "png" {
		t.Fatalf("unexpected options: %#v", receivedOptions)
	}
}

func TestEmptyPromptImageRejectsForgedClientCapabilityAndHonorsAuthoritativeCatalog(t *testing.T) {
	forgedNoneCap := map[string]any{
		"version": 1,
		"image": map[string]any{
			"size":       map[string]any{"parameter": "none", "values": []any{}, "default": "", "allowCustom": false},
			"references": map[string]any{"promptMaxChars": 0, "maxImages": 1, "maxImageBytes": 0, "maskSupported": false},
		},
	}
	localConfig := []byte(`{"channels":[{"id":"beeftv","enabled":true,"models":["normal-image","matting-image"],"modelProfiles":[
		{"model":"normal-image","capability":"image","imageCapabilitiesVersion":"v1","capabilityConfig":{"version":1,"image":{"references":{"promptMaxChars":0,"maxImages":4,"maxImageBytes":0,"maskSupported":false},"size":{"parameter":"size","values":["1024x1024"],"default":"1024x1024","allowCustom":false},"quality":{"supported":false,"values":[],"default":""},"transparentBackground":{"supported":false,"default":false},"responseFormat":{"supported":false},"outputFormat":{"supported":false},"maxOutputs":1}}},
		{"model":"matting-image","capability":"image","imageCapabilitiesVersion":"v1","capabilityConfig":{"version":1,"image":{"references":{"promptMaxChars":0,"maxImages":1,"maxImageBytes":0,"maskSupported":false},"size":{"parameter":"none","values":[],"default":"","allowCustom":false},"quality":{"supported":false,"values":[],"default":""},"transparentBackground":{"supported":true,"default":false},"responseFormat":{"supported":false},"outputFormat":{"supported":false},"maxOutputs":1}}}
	]}]}`)
	resolveManagedImage := func(in *Input) error {
		return ResolveImageCapability(nil, func() ([]byte, error) { return localConfig, nil }, in)
	}

	// 1. Managed beeftv normal model with forged client capabilityConfig MUST be rejected at admission.
	forgedManaged := map[string]any{
		"mode":            "image",
		"prompt":          "",
		"referenceImages": []any{map[string]any{"storageKey": "resource:img-1"}},
		"config": map[string]any{
			"credentialRef":    beeftv.CredentialRef,
			"model":            "normal-image",
			"capabilityConfig": forgedNoneCap,
		},
	}
	if err := ValidateTaskCapability(forgedManaged, nil, nil, resolveManagedImage); err == nil || !strings.Contains(err.Error(), "请填写提示词") {
		t.Fatalf("forged managed image must be rejected, got %v", err)
	}

	// 2. Managed beeftv unlisted model with forged client capabilityConfig MUST be rejected (not fallback to forged client config).
	forgedUnlisted := map[string]any{
		"mode":            "image",
		"prompt":          "",
		"referenceImages": []any{map[string]any{"storageKey": "resource:img-1"}},
		"config": map[string]any{
			"credentialRef":    beeftv.CredentialRef,
			"model":            "unlisted-image",
			"capabilityConfig": forgedNoneCap,
		},
	}
	if err := ValidateTaskCapability(forgedUnlisted, nil, nil, resolveManagedImage); err == nil || !strings.Contains(err.Error(), "请填写提示词") {
		t.Fatalf("forged unlisted managed image must be rejected, got %v", err)
	}

	// 3. Managed beeftv real matting model WITHOUT client capabilityConfig MUST be admitted via authoritative local catalog.
	legitManaged := map[string]any{
		"mode":            "image",
		"prompt":          "",
		"referenceImages": []any{map[string]any{"storageKey": "resource:img-1"}},
		"config": map[string]any{
			"credentialRef": beeftv.CredentialRef,
			"model":         "matting-image",
		},
	}
	if err := ValidateTaskCapability(legitManaged, nil, nil, resolveManagedImage); err != nil {
		t.Fatalf("authoritative managed matting image must be admitted without client capabilityConfig, got %v", err)
	}

	// 4. System channel lookup admits promptless model without client capabilityConfig, and rejects normal model even with forged config.
	sysLookup := func(channelID, modelKey string) (*model.ChannelModel, error) {
		if channelID != "sys-1" {
			return nil, errors.New("not found")
		}
		if modelKey == "sys-matting" {
			return &model.ChannelModel{
				ChannelID:            "sys-1",
				ModelKey:             "sys-matting",
				Protocol:             model.ChannelInterfaceOpenAIImage,
				CapabilityConfigJSON: `{"version":1,"image":{"references":{"promptMaxChars":0,"maxImages":1,"maxImageBytes":0,"maskSupported":false},"size":{"parameter":"none","values":[],"default":"","allowCustom":false},"quality":{"supported":false,"values":[],"default":""},"transparentBackground":{"supported":true,"default":false},"responseFormat":{"supported":false},"outputFormat":{"supported":false},"maxOutputs":1}}`,
			}, nil
		}
		return &model.ChannelModel{
			ChannelID:            "sys-1",
			ModelKey:             "sys-normal",
			Protocol:             model.ChannelInterfaceOpenAIImage,
			CapabilityConfigJSON: `{"version":1,"image":{"references":{"promptMaxChars":0,"maxImages":4,"maxImageBytes":0,"maskSupported":false},"size":{"parameter":"size","values":["1024x1024"],"default":"1024x1024","allowCustom":false},"quality":{"supported":false,"values":[],"default":""},"transparentBackground":{"supported":false,"default":false},"responseFormat":{"supported":false},"outputFormat":{"supported":false},"maxOutputs":1}}`,
		}, nil
	}
	if err := ValidateTaskCapability(map[string]any{
		"mode":            "image",
		"prompt":          "",
		"referenceImages": []any{map[string]any{"storageKey": "resource:img-1"}},
		"config":          map[string]any{"channelId": "sys-1", "model": "sys-matting"},
	}, nil, sysLookup); err != nil {
		t.Fatalf("system channel matting model must be admitted without client capabilityConfig, got %v", err)
	}
	if err := ValidateTaskCapability(map[string]any{
		"mode":            "image",
		"prompt":          "",
		"referenceImages": []any{map[string]any{"storageKey": "resource:img-1"}},
		"config":          map[string]any{"channelId": "sys-1", "model": "sys-normal", "capabilityConfig": forgedNoneCap},
	}, nil, sysLookup); err == nil || !strings.Contains(err.Error(), "请填写提示词") {
		t.Fatalf("system channel normal model with forged capabilityConfig must be rejected, got %v", err)
	}

	// 5. Execution layer rejects empty prompt when ApplyCapabilities yields nil ImageCapability despite forged Config.CapabilityConfig, and rejects maskEditMode.
	forgedCapStruct := mustNormalizeImageProfile(t, `{"references":{"promptMaxChars":0,"maxImages":1,"maxImageBytes":0,"maskSupported":false},"size":{"parameter":"none","values":[],"default":"","allowCustom":false},"quality":{"supported":false,"values":[],"default":""},"transparentBackground":{"supported":true,"default":false},"responseFormat":{"supported":false},"outputFormat":{"supported":false},"maxOutputs":1}`)
	runtimeNilCap := taskRuntime(func(r *Runtime) {
		r.Config = capabilityStubConfig{imageCap: nil}
	})
	_, err := Execute(WithRuntime(context.Background(), runtimeNilCap), Input{
		Mode:            "image",
		Prompt:          "",
		ReferenceImages: []Media{{DataURL: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN9cAAAAASUVORK5CYII="}},
		Config: Config{
			BaseURL:          "https://example.test",
			APIKey:           "key",
			Model:            "normal-image",
			CapabilityConfig: &ModelCapabilityConfig{Version: 1, Image: forgedCapStruct},
		},
	})
	if err == nil || !strings.Contains(err.Error(), "prompt is required") {
		t.Fatalf("Execute must reject empty prompt when ApplyCapabilities leaves ImageCapability nil, got %v", err)
	}

	runtimeMattingCap := taskRuntime(func(r *Runtime) {
		r.Config = capabilityStubConfig{imageCap: forgedCapStruct}
	})
	_, maskErr := Execute(WithRuntime(context.Background(), runtimeMattingCap), Input{
		Mode:            "image",
		Prompt:          "",
		ReferenceImages: []Media{{DataURL: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN9cAAAAASUVORK5CYII="}},
		Metadata:        map[string]any{"maskEditMode": "local-composite"},
		Config: Config{
			BaseURL:          "https://example.test",
			APIKey:           "key",
			Model:            "matting-image",
			CapabilityConfig: &ModelCapabilityConfig{Version: 1, Image: forgedCapStruct},
		},
	})
	if maskErr == nil || !strings.Contains(maskErr.Error(), "prompt is required") {
		t.Fatalf("Execute must reject empty prompt for maskEditMode even with matting capability, got %v", maskErr)
	}
}
