package generation

import (
	"encoding/base64"
	"encoding/json"
	"testing"

	"infinite-canvas/backend/internal/asset"
	"infinite-canvas/backend/internal/beeftv"
	"infinite-canvas/backend/internal/modelcatalog"
)

func TestManagedAudioFormatValidationAndForwarding(t *testing.T) {
	capWithFormats := beeftv.MediaCapability{
		Operations: []string{"synthesize"},
		Options:    []string{"voice", "output_format"},
		Controls: map[string]beeftv.MediaTaskControl{
			"output_format": {Type: "string", Enum: []any{"mp3", "wav", "flac"}, Default: "mp3"},
		},
	}
	key, val, err := resolveManagedAudioFormat(capWithFormats, "FLAC")
	if err != nil || key != "output_format" || val != "flac" {
		t.Fatalf("expected output_format=flac, got key=%q val=%q err=%v", key, val, err)
	}
	if _, _, err := resolveManagedAudioFormat(capWithFormats, "ogg"); err == nil {
		t.Fatalf("expected error for undeclared audio format ogg")
	}

	legacyCap := beeftv.MediaCapability{Operations: []string{"synthesize"}, Options: []string{"voice"}}
	if _, _, err := resolveManagedAudioFormat(legacyCap, "wav"); err == nil {
		t.Fatalf("expected legacy capability without format declaration to reject wav")
	}
	if _, _, err := resolveManagedAudioFormat(legacyCap, "mp3"); err != nil {
		t.Fatalf("expected legacy capability to allow mp3, got %v", err)
	}
}

func TestSVGAndMagicByteImageDelivery(t *testing.T) {
	svgBytes := []byte(`<?xml version="1.0" encoding="UTF-8"?><svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64"/></svg>`)
	if !IsSVGImageBytes(svgBytes) {
		t.Fatalf("expected SVG bytes to be recognized")
	}
	if err := ValidateImageArtifact(svgBytes, "text/plain"); err != nil {
		t.Fatalf("expected SVG artifact to pass validation, got %v", err)
	}
	if got := NormalizedMediaMIMEType("text/plain", svgBytes); got != "image/svg+xml" {
		t.Fatalf("expected image/svg+xml, got %q", got)
	}
	if got := asset.ExtensionFromMimeType("image/svg+xml"); got != "svg" {
		t.Fatalf("expected svg extension, got %q", got)
	}

	htmlError := []byte(`<!DOCTYPE html><html><body><svg></svg>Bad Gateway</body></html>`)
	if IsSVGImageBytes(htmlError) {
		t.Fatalf("HTML page containing inline <svg> must not be accepted as SVG image")
	}
	if err := ValidateImageArtifact(htmlError, "image/svg+xml"); err == nil {
		t.Fatalf("expected HTML error document to fail image validation")
	}

	gifBytes := []byte("GIF89a\x01\x00\x01\x00\x00\x00\x00;")
	if got := NormalizedMediaMIMEType("image/png", gifBytes); got != "image/gif" {
		t.Fatalf("expected magic bytes to override stale image/png label to image/gif, got %q", got)
	}
	urls, err := ImageDataURLs(ImageResponse{
		Data: []map[string]any{
			{"b64_json": base64.StdEncoding.EncodeToString(svgBytes)},
			{"b64_json": base64.StdEncoding.EncodeToString(gifBytes)},
		},
	})
	if err != nil {
		t.Fatalf("ImageDataURLs returned error: %v", err)
	}
	if want := "data:image/svg+xml;base64,"; len(urls) != 2 || urls[0]["dataUrl"][:len(want)] != want {
		t.Fatalf("expected SVG dataUrl prefix %q, got %q", want, urls[0]["dataUrl"])
	}
	if want := "data:image/gif;base64,"; urls[1]["dataUrl"][:len(want)] != want {
		t.Fatalf("expected GIF dataUrl prefix %q, got %q", want, urls[1]["dataUrl"])
	}
}

func TestCoerceControlValueSafetyAndRules(t *testing.T) {
	half := 0.5
	if _, ok := coerceControlValue(modelcatalog.ImageControlSpec{Type: "integer", Step: &half}, 4); ok {
		t.Fatalf("fractional step on integer control must be rejected without panicking")
	}
	minOne := 1.0
	stepTwo := 2.0
	oddSpec := modelcatalog.ImageControlSpec{Type: "integer", Min: &minOne, Step: &stepTwo}
	if got, ok := coerceControlValue(oddSpec, 3); !ok || got != int64(3) {
		t.Fatalf("expected 3 to satisfy min=1 step=2, got %v %v", got, ok)
	}
	if _, ok := coerceControlValue(oddSpec, 2); ok {
		t.Fatalf("expected 2 to fail min=1 step=2")
	}
	enumIntSpec := modelcatalog.ImageControlSpec{Type: "integer", Enum: []any{2, 4, 8}}
	if _, ok := coerceControlValue(enumIntSpec, 6); ok {
		t.Fatalf("expected integer enum to reject 6")
	}
	if got, ok := coerceControlValue(enumIntSpec, 4); !ok || got != int64(4) {
		t.Fatalf("expected integer enum to accept 4, got %v %v", got, ok)
	}
}

func TestBYOKWebSearchAndImageControlsForwarding(t *testing.T) {
	var cfg Config
	if err := json.Unmarshal([]byte(`{"videoWebSearch":true}`), &cfg); err != nil || cfg.VideoWebSearch != "true" {
		t.Fatalf("expected Config.UnmarshalJSON to accept bool videoWebSearch, got %q err=%v", cfg.VideoWebSearch, err)
	}
	videoCap := &VideoCapabilityConfig{WebSearch: VideoBooleanConfig{Supported: true, Default: false}}
	textOnlyInput := Input{
		Mode:            "video",
		Prompt:          "latest rocket launch",
		Config:          Config{Model: "doubao-seedance-2-5-pro", InterfaceType: "volcengine-ark-video", VideoWebSearch: "true"},
		VideoCapability: videoCap,
	}
	body, err := SeedanceVideosRequestBody(textOnlyInput)
	if err != nil {
		t.Fatalf("SeedanceVideosRequestBody failed: %v", err)
	}
	if len(body.Tools) != 1 || body.Tools[0]["type"] != "web_search" {
		t.Fatalf("expected web_search tool on text-only Seedance body, got %#v", body.Tools)
	}
	protoReq := ProtocolRequestFromInput(textOnlyInput)
	tools, _ := protoReq.Extra["tools"].([]map[string]any)
	if len(tools) != 1 || tools[0]["type"] != "web_search" {
		t.Fatalf("expected web_search tool on protocol request extra, got %#v", protoReq.Extra["tools"])
	}

	withRef := textOnlyInput
	withRef.ReferenceImages = []Media{{DataURL: "data:image/png;base64,iVBORw0KGgo="}}
	refBody, err := SeedanceVideosRequestBody(withRef)
	if err != nil {
		t.Fatalf("SeedanceVideosRequestBody with ref failed: %v", err)
	}
	if len(refBody.Tools) != 0 {
		t.Fatalf("web_search tool must be omitted when reference media is attached, got %#v", refBody.Tools)
	}

	imgCap := &ImageCapabilityConfig{
		OutputFormat: ParameterSupport{Supported: true, Values: []string{"png", "gif", "svg"}, Default: "png"},
		Controls: map[string]modelcatalog.ImageControlSpec{
			"complexity":           {Type: "string", Enum: []any{"low", "medium", "high"}},
			"svg.reasoning.effort": {Type: "string", Enum: []any{"low", "medium", "high"}, VisibleWhen: map[string]any{"output_format": "svg"}},
		},
	}
	imgProto := ProtocolRequestFromInput(Input{
		Mode:   "image",
		Prompt: "minimal vector logo",
		Config: Config{
			Model:         "gpt-image-2.6",
			InterfaceType: "openai-image",
			OutputFormat:  "svg",
			ImageControls: map[string]any{"complexity": "high", "svg.reasoning.effort": "medium"},
		},
		ImageCapability: imgCap,
	})
	if imgProto.Output.Format != "svg" {
		t.Fatalf("expected Output.Format=svg, got %q", imgProto.Output.Format)
	}
	opts := imgProto.ProviderOptions["openai-image"]
	if opts["output_format"] != "svg" || opts["complexity"] != "high" {
		t.Fatalf("expected openai-image providerOptions to include output_format and complexity, got %#v", opts)
	}
	svgNested, _ := opts["svg"].(map[string]any)
	reasoning, _ := svgNested["reasoning"].(map[string]any)
	if reasoning["effort"] != "medium" {
		t.Fatalf("expected nested svg.reasoning.effort=medium, got %#v", opts["svg"])
	}
}
