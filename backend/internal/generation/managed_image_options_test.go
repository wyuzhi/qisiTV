package generation

import (
	"encoding/json"
	"os"
	"testing"

	"qisitv/backend/internal/beeftv"
)

func mustNormalizeImageProfile(t *testing.T, raw string) *ImageCapabilityConfig {
	t.Helper()
	normalized, ok := beeftv.NormalizeCatalogImageCapability(json.RawMessage(raw))
	if !ok {
		t.Fatalf("NormalizeCatalogImageCapability rejected %s", raw)
	}
	encoded, err := json.Marshal(normalized)
	if err != nil {
		t.Fatal(err)
	}
	var profile ImageCapabilityConfig
	if err := json.Unmarshal(encoded, &profile); err != nil {
		t.Fatal(err)
	}
	return &profile
}

// 能力直接经由 beeftv.NormalizeCatalogImageCapability 解析自服务端 /v1/models 录制快照与线上目录声明。
func TestManagedImageOptionsFollowCatalogCapability(t *testing.T) {
	fixtureBytes, err := os.ReadFile("../beeftv/testdata/managed-media/models-enterprise-priced-authenticated.json")
	if err != nil {
		t.Fatal(err)
	}
	var recorded struct {
		Data []struct {
			ID    string          `json:"id"`
			Image json.RawMessage `json:"image_capabilities"`
		} `json:"data"`
	}
	if err := json.Unmarshal(fixtureBytes, &recorded); err != nil {
		t.Fatal(err)
	}
	recordedByID := map[string]*ImageCapabilityConfig{}
	for _, item := range recorded.Data {
		recordedByID[item.ID] = mustNormalizeImageProfile(t, string(item.Image))
	}
	seedreamFlash := recordedByID["dola-seedream-5-0-flash-260915"]
	seedreamLite := recordedByID["seedream-5-0-260128"]
	if seedreamFlash == nil || seedreamLite == nil {
		t.Fatalf("missing recorded seedream profiles: %#v", recordedByID)
	}
	// BeefTV service/image_catalog_capability.go nativeImageCatalogCapability for vod/OG/v2.5 (gpt-image-2.5).
	gptImage25 := mustNormalizeImageProfile(t, `{"references":{"promptMaxChars":32000,"maxImages":16,"maxImageBytes":0,"maskSupported":true},"size":{"parameter":"size","values":["1024x1024","1536x1024","1024x1536","2048x2048","2880x2880"],"default":"1024x1024","allowCustom":true},"quality":{"supported":true,"values":["low","medium","high","xhigh","max"],"default":"medium"},"transparentBackground":{"supported":true,"default":false},"responseFormat":{"supported":false},"outputFormat":{"supported":true},"maxOutputs":8}`)
	gptImage26Adaptive := mustNormalizeImageProfile(t, `{"references":{"promptMaxChars":32000,"maxImages":16,"maxImageBytes":0,"maskSupported":true},"size":{"parameter":"size","values":["auto","1024x1024","1536x864","2560x1440","3840x2160"],"default":"1024x1024","allowCustom":true},"quality":{"supported":true,"values":["low","medium","high","xhigh","max"],"default":"medium"},"transparentBackground":{"supported":true,"default":false},"responseFormat":{"supported":false},"outputFormat":{"supported":true},"maxOutputs":8}`)
	hyImageAdaptive := mustNormalizeImageProfile(t, `{"references":{"promptMaxChars":0,"maxImages":3,"maxImageBytes":0,"maskSupported":false},"size":{"parameter":"size","values":["auto","1024x1024","1280x720"],"default":"1024x1024","allowCustom":true},"quality":{"supported":false,"values":[],"default":"auto"},"transparentBackground":{"supported":false,"default":false},"responseFormat":{"supported":false},"outputFormat":{"supported":false},"maxOutputs":1}`)
	fixedPixelModel := mustNormalizeImageProfile(t, `{"references":{"promptMaxChars":32000,"maxImages":1,"maxImageBytes":0,"maskSupported":false},"size":{"parameter":"size","values":["1024x1024"],"default":"1024x1024","allowCustom":false},"quality":{"supported":false,"values":[],"default":"auto"},"transparentBackground":{"supported":false,"default":false},"responseFormat":{"supported":false},"outputFormat":{"supported":false},"maxOutputs":4}`)
	tierOnlyFixedModel := mustNormalizeImageProfile(t, `{"references":{"promptMaxChars":32000,"maxImages":0,"maxImageBytes":0,"maskSupported":false},"size":{"parameter":"size","values":["1K","2K"],"default":"2K","allowCustom":false},"quality":{"supported":false,"values":[],"default":"auto"},"transparentBackground":{"supported":false,"default":false},"responseFormat":{"supported":false},"outputFormat":{"supported":false},"maxOutputs":1}`)
	fallbackPixelProfile := &ImageCapabilityConfig{
		Size: ImageSizeConfig{
			Parameter:   "size",
			Values:      []string{"1:1", "16:9", "9:16", "1024x1024", "1536x1024", "1024x1536"},
			Default:     "1:1",
			AllowCustom: true,
		},
		Quality: ImageQualityConfig{Supported: true, Values: []string{"auto", "low", "medium", "high"}, Default: "auto"},
	}

	cases := []struct {
		name          string
		profile       *ImageCapabilityConfig
		size, quality string
		wantSize      string
		wantQuality   string
	}{
		{"canvas ratio on gpt-image-2.5 keeps established 16:9 size", gptImage25, "16:9", "low", "1824x1024", "low"},
		{"fallback pixel profile converts 16:9 ratio instead of sending raw ratio", fallbackPixelProfile, "16:9", "low", "1824x1024", "low"},
		{"listed pixel size on gpt-image-2.5 is sent as is", gptImage25, "1536x1024", "high", "1536x1024", "high"},
		{"unknown quality on gpt-image-2.5 is left to the server", gptImage25, "1:1", "standard", "1024x1024", ""},
		{"canvas ratio on recorded seedream flash uses 2K tier area", seedreamFlash, "16:9", "auto", "2736x1536", ""},
		{"canvas ratio on recorded seedream-5-0-260128 uses 2K tier area", seedreamLite, "16:9", "standard", "2736x1536", ""},
		{"listed tier on recorded seedream is sent as is", seedreamLite, "2K", "auto", "2K", ""},
		{"unsupported quality on seedream is dropped", seedreamFlash, "1.5K", "high", "1.5K", ""},
		{"fixed pixel model picks closest listed value", fixedPixelModel, "16:9", "", "1024x1024", ""},
		{"valid tier-only fixed model returns catalog default tier", tierOnlyFixedModel, "16:9", "", "2K", ""},
		{"auto size is omitted when catalog does not declare auto", gptImage25, "auto", "", "", ""},
		{"auto size is forwarded when gpt-image catalog declares auto", gptImage26Adaptive, "auto", "low", "auto", "low"},
		{"auto size is forwarded when hy-image-v3 catalog declares auto", hyImageAdaptive, "auto", "", "auto", ""},
		{"auto size is omitted on seedream when catalog only declares named tiers", seedreamFlash, "auto", "", "", ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			options := managedImageOptions(Input{Config: Config{Size: tc.size, Quality: tc.quality}, ImageCapability: tc.profile})
			gotSize, _ := options["size"].(string)
			gotQuality, _ := options["quality"].(string)
			if gotSize != tc.wantSize || gotQuality != tc.wantQuality {
				t.Fatalf("size=%q quality=%q, want size=%q quality=%q", gotSize, gotQuality, tc.wantSize, tc.wantQuality)
			}
		})
	}
	if got := closestImageSize([]string{"1K", "2K"}, 16, 9, ""); got != "1K" {
		t.Fatalf("closestImageSize without pixel candidates or default = %q, want 1K", got)
	}
	if got := managedImageOptions(Input{Config: Config{Model: "dola-seedream-5-0-pro-260628"}})["watermark"]; got != false {
		t.Fatalf("Seedream default watermark = %#v, want false", got)
	}
	if got := managedImageOptions(Input{Config: Config{Model: "dola-seedream-5-0-pro-260628", SeedreamWatermark: "true"}})["watermark"]; got != true {
		t.Fatalf("Seedream explicit watermark = %#v, want true", got)
	}
	if _, exists := managedImageOptions(Input{Config: Config{Model: "gpt-image-2.5", SeedreamWatermark: "false"}, ImageCapability: gptImage25})["watermark"]; exists {
		t.Fatal("non-Seedream managed image options must not send watermark=false")
	}
	if _, exists := managedImageOptions(Input{Config: Config{Model: "gpt-image-2.5", SeedreamWatermark: "true"}, ImageCapability: gptImage25})["watermark"]; exists {
		t.Fatal("non-Seedream managed image options must not leak residual seedreamWatermark=true")
	}
}

func TestManagedImageOptionsGenericDeclaredControlsAndOutputFormats(t *testing.T) {
	gpt26 := mustNormalizeImageProfile(t, `{
		"references":{"promptMaxChars":0,"maxImages":16,"maxImageBytes":0,"maskSupported":true},
		"size":{"parameter":"size","values":["1024x1024","1536x864","2560x1440"],"default":"1024x1024","allowCustom":true},
		"quality":{"supported":true,"values":["low","medium","high","xhigh","max"],"default":"medium"},
		"transparentBackground":{"supported":true,"default":false},
		"responseFormat":{"supported":false},
		"outputFormat":{"supported":true,"values":["png","jpeg","gif","svg"],"default":"png"},
		"controls":{
			"complexity":{"type":"string","enum":["low","medium","high"],"default":"medium"},
			"frame_count":{"type":"integer","min":2,"max":16,"step":1,"visible_when":{"output_format":"gif"}},
			"frame_duration_ms":{"type":"integer","min":10,"max":10000,"step":10,"visible_when":{"output_format":"gif"}},
			"svg.reasoning.effort":{"type":"string","enum":["low","medium","high"],"default":"medium","visible_when":{"output_format":"svg"}}
		},
		"maxOutputs":8
	}`)

	gifOpts := managedImageOptions(Input{
		Config: Config{
			Model:        "gpt-image-2.6",
			Size:         "1536x864",
			OutputFormat: "gif",
			ImageControls: map[string]any{
				"complexity":           "high",
				"frame_count":          8,
				"frame_duration_ms":    200,
				"svg.reasoning.effort": "low",
			},
		},
		ImageCapability: gpt26,
	})
	if gifOpts["output_format"] != "gif" || gifOpts["complexity"] != "high" || gifOpts["frame_count"] != int64(8) || gifOpts["frame_duration_ms"] != int64(200) {
		t.Fatalf("unexpected gif options: %#v", gifOpts)
	}
	if _, leaked := gifOpts["svg"]; leaked {
		t.Fatalf("svg control leaked when output_format=gif: %#v", gifOpts)
	}

	svgOpts := managedImageOptions(Input{
		Config: Config{
			Model:        "gpt-image-2.6",
			OutputFormat: "svg",
			ImageControls: map[string]any{
				"frame_count":          8,
				"svg.reasoning.effort": "high",
			},
		},
		ImageCapability: gpt26,
	})
	if svgOpts["output_format"] != "svg" {
		t.Fatalf("expected svg output_format, got %#v", svgOpts)
	}
	if _, leaked := svgOpts["frame_count"]; leaked {
		t.Fatalf("gif control leaked when output_format=svg: %#v", svgOpts)
	}
	svgMap, _ := svgOpts["svg"].(map[string]any)
	reasoning, _ := svgMap["reasoning"].(map[string]any)
	if reasoning["effort"] != "high" {
		t.Fatalf("expected nested svg.reasoning.effort=high, got %#v", svgOpts)
	}

	// Seedream 5.5 layer_decomposition_options gated on layer_decomposition=true
	seedream55 := mustNormalizeImageProfile(t, `{
		"references":{"promptMaxChars":0,"maxImages":10,"maxImageBytes":0,"maskSupported":false},
		"size":{"parameter":"size","values":["1K","1.5K","2K"],"default":"2K","allowCustom":true},
		"quality":{"supported":false,"values":[],"default":"standard"},
		"transparentBackground":{"supported":true,"default":false},
		"responseFormat":{"supported":false},
		"outputFormat":{"supported":true,"values":["png","jpeg"],"default":"png"},
		"controls":{
			"layer_decomposition":{"type":"boolean","default":false},
			"layer_decomposition_options.max_images":{"type":"integer","min":2,"max":100,"step":1,"visible_when":{"layer_decomposition":true}},
			"layer_decomposition_options.text_recognition":{"type":"boolean","default":true,"visible_when":{"layer_decomposition":true}}
		},
		"maxOutputs":1
	}`)
	layerOpts := managedImageOptions(Input{
		Config: Config{
			Model:        "dola-seedream-5-5-261028",
			Size:         "16:9",
			SeedreamMode: "layers",
			ImageControls: map[string]any{
				"layer_decomposition_options.max_images":       24,
				"layer_decomposition_options.text_recognition": false,
			},
		},
		ImageCapability: seedream55,
	})
	if layerOpts["size"] != "2K" {
		t.Fatalf("expected layers ratio size 16:9 to resolve to tier 2K rather than WxH pixels, got %#v", layerOpts["size"])
	}
	layerMap, _ := layerOpts["layer_decomposition_options"].(map[string]any)
	if layerMap["max_images"] != int64(24) || layerMap["text_recognition"] != false {
		t.Fatalf("expected nested layer_decomposition_options, got %#v", layerOpts)
	}

	// Generalized NormalizePixelSize covers extended and custom ratios
	for ratio, want := range map[string]string{"4:5": "1024x1280", "5:4": "1280x1024", "9:21": "1008x2352", "1:8": "384x3072", "8:1": "3072x384"} {
		if got := NormalizePixelSize(ratio); got != want {
			t.Fatalf("NormalizePixelSize(%q) = %q, want %q", ratio, got, want)
		}
	}
	if got := NormalizePixelSize("7:5"); got == "" {
		t.Fatal("NormalizePixelSize(7:5) returned empty")
	}

	// Midjourney legacy 3360x1440 must map to 2K 3376x1440 (never downgrade to 1K 1680x720),
	// and bare ratios under alphabetically sorted multi-channel Values must stay 1K (default tier).
	mjCatalog := mustNormalizeImageProfile(t, `{
		"references":{"promptMaxChars":0,"maxImages":1,"maxImageBytes":0,"maskSupported":false},
		"size":{
			"parameter":"size",
			"values":["1024x1024","1552x3104","1680x720","1792x2688","1856x2464","1:1","1:2","2:3","3:4","3376x1440","768x1536","896x1344","928x1232"],
			"default":"1024x1024",
			"allowCustom":false,
			"presets":[
				{"tier":"1k","ratio":"1:1","size":"1024x1024","width":1024,"height":1024},
				{"tier":"1k","ratio":"3:4","size":"928x1232","width":928,"height":1232},
				{"tier":"1k","ratio":"2:3","size":"896x1344","width":896,"height":1344},
				{"tier":"1k","ratio":"21:9","size":"1680x720","width":1680,"height":720},
				{"tier":"1k","ratio":"1:2","size":"768x1536","width":768,"height":1536},
				{"tier":"2k","ratio":"3:4","size":"1856x2464","width":1856,"height":2464},
				{"tier":"2k","ratio":"2:3","size":"1792x2688","width":1792,"height":2688},
				{"tier":"2k","ratio":"21:9","size":"3376x1440","width":3376,"height":1440},
				{"tier":"2k","ratio":"1:2","size":"1552x3104","width":1552,"height":3104}
			]
		},
		"quality":{"supported":false,"values":[],"default":"auto"},
		"transparentBackground":{"supported":false,"default":false},
		"responseFormat":{"supported":false},
		"outputFormat":{"supported":false},
		"maxOutputs":4,
		"fixedOutputs":4
	}`)
	for rawSize, wantSize := range map[string]string{
		"3360x1440": "3376x1440",
		"1:2":       "768x1536",
		"2:3":       "896x1344",
		"3:4":       "928x1232",
	} {
		opts := managedImageOptions(Input{
			Config:          Config{Model: "midjourney-v8.2", Size: rawSize, Count: "4"},
			ImageCapability: mjCatalog,
		})
		if got := opts["size"]; got != wantSize {
			t.Fatalf("managedImageOptions(size=%q) = %v, want %q", rawSize, got, wantSize)
		}
	}
}
