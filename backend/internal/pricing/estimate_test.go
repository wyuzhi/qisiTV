package pricing

import (
	"encoding/json"
	"math"
	"os"
	"strings"
	"testing"
)

// testdata/enterprise-catalog.json holds published media pricing rows used by estimator tests.
func parseCatalogFixture(body []byte) (map[string]json.RawMessage, bool) {
	var payload struct {
		Success bool `json:"success"`
		Data    struct {
			Currency string            `json:"currency"`
			Models   []json.RawMessage `json:"models"`
		} `json:"data"`
	}
	if json.Unmarshal(body, &payload) != nil || !payload.Success || payload.Data.Currency != "CNY" {
		return nil, false
	}
	rows := make(map[string]json.RawMessage, len(payload.Data.Models))
	for _, raw := range payload.Data.Models {
		var row struct {
			ModelName string `json:"model_name"`
		}
		if json.Unmarshal(raw, &row) == nil && strings.TrimSpace(row.ModelName) != "" {
			rows[strings.TrimSpace(row.ModelName)] = raw
		}
	}
	return rows, true
}

func catalogTable(t *testing.T, model string) *Table {
	t.Helper()
	body, err := os.ReadFile("testdata/enterprise-catalog.json")
	if err != nil {
		t.Fatal(err)
	}
	rows, ok := parseCatalogFixture(body)
	if !ok {
		t.Fatal("catalog fixture did not parse")
	}
	table, ok := Normalize(rows[model])
	if !ok {
		t.Fatalf("catalog row %s did not normalize", model)
	}
	return table
}

func TestQuoteUsesCatalogPrices(t *testing.T) {
	cases := []struct {
		name   string
		model  string
		target Target
		amount float64
		approx bool
		basis  string
	}{
		{"per-second video with paid references", "minimax-h3", Target{Kind: "video", Resolution: "768p", Seconds: 6, ReferenceImages: 7}, 5.2895, false, "768p ¥0.6103/秒 × 6 秒 + 参考图 2 张 × ¥0.8138"},
		{"resolution without p suffix", "minimax-h3-max-turbo", Target{Kind: "video", Resolution: "1080", Seconds: 10}, 4.8826, false, "1080p ¥0.4883/秒 × 10 秒"},
		{"token video converted per second", "seedance-2.0", Target{Kind: "video", Resolution: "720p", Seconds: 5}, 4.968, true, "720p ¥0.9936/秒 × 5 秒，按 Token 折算"},
		{"token video several outputs", "seedance-2.0-fast", Target{Kind: "video", Resolution: "480p", Seconds: 10, Count: 2}, 4.4194, true, "每个 480p ¥0.221/秒 × 10 秒，共 2 个，按 Token 折算"},
		{"video billed on combined seconds without references", "wan3.0-video", Target{Kind: "video", Resolution: "720p", Seconds: 5}, 4.05, false, "720p ¥0.81/秒 × 5 秒"},
		{"gpt image tier from size", "gpt-image-2", Target{Kind: "image", Size: "1024x1024", Quality: "low", Count: 4, ReferenceImages: 2}, 1.7, false, "1K 低质量 ¥0.35/张 × 4 张 + 参考图 2 张 × ¥0.15"},
		{"gpt image 2K tier", "gpt-image-2", Target{Kind: "image", Size: "2048x2048", Quality: "high"}, 4.4, false, "2K 高质量 ¥4.4/张 × 1 张"},
		{"gpt image auto quality", "gpt-image-2.5", Target{Kind: "image", Size: "1536x1024", Quality: "auto"}, 0.4, false, "1K 中质量 ¥0.4/张 × 1 张"},
		{"gpt image default size", "gpt-image-2.5-sunburst", Target{Kind: "image", Quality: "xhigh"}, 1.1, false, "1K 超高质量 ¥1.1/张 × 1 张"},
		{"seedream first reference included", "dola-seedream-5-0-pro-260628", Target{Kind: "image", Size: "2K", ReferenceImages: 3}, 0.1953, false, "2K ¥0.1831/张 × 1 张 + 参考图 2 张 × ¥0.0061"},
		{"seedream pixel area tier", "dola-seedream-5-0-pro-260628", Target{Kind: "image", Size: "1536x1536"}, 0.0915, false, "1K ¥0.0915/张 × 1 张"},
		{"seedream larger sizes share the 2K price", "seedream-5-0-260128", Target{Kind: "image", Size: "4K", Count: 3}, 0.2136, false, "2K ¥0.0712/张 × 3 张"},
		{"flat image price", "midjourney-v8.2", Target{Kind: "image", Count: 4}, 1.62, false, "¥0.405/张 × 4 张"},
		{"speech by characters", "minimax-speech-2.8-hd", Target{Kind: "audio", Characters: 100}, 0.035, true, "100 字 × ¥350/百万字"},
		{"music per request", "minimax-music-v3.0", Target{Kind: "audio", Count: 2}, 2, false, "¥1/次 × 2 次"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := Quote(catalogTable(t, tc.model), tc.target)
			if got.Amount == nil {
				t.Fatalf("amount unknown: %s", got.Basis)
			}
			if *got.Amount != tc.amount || got.Approx != tc.approx || got.Basis != tc.basis {
				t.Fatalf("got %v approx=%v %q, want %v approx=%v %q", *got.Amount, got.Approx, got.Basis, tc.amount, tc.approx, tc.basis)
			}
			if !strings.HasSuffix(got.Text, "（"+tc.basis+"）") || got.Label == "" || !strings.HasPrefix(got.Text, got.Label+"（") {
				t.Fatalf("text %q / label %q does not match basis", got.Text, got.Label)
			}
		})
	}
}

func TestQuoteLeavesUndeterminedPricesUnknown(t *testing.T) {
	cases := []struct {
		name   string
		model  string
		target Target
		basis  string
	}{
		{"token video with reference video", "seedance-2.0", Target{Kind: "video", Resolution: "720p", Seconds: 5, ReferenceVideos: 1}, "含参考视频，生成与参考视频合并按实际视频 Token 结算（720p ¥28/百万 Token）；参考视频较短时按最低时长保底，总价不低于无参考视频"},
		{"token video without per-second conversion", "seedance-2.0-portrait", Target{Kind: "video", Resolution: "720p", Seconds: 5}, "720p 按实际视频 Token 结算（¥47.4698/百万 Token）"},
		{"reference video seconds are billed", "wan3.0-video", Target{Kind: "video", Resolution: "720p", Seconds: 5, ReferenceVideos: 1}, "含参考视频，按生成和参考视频的实际秒数结算（720p ¥0.81/秒）"},
		{"unlisted resolution", "kling-video-v3", Target{Kind: "video", Resolution: "1080p", Seconds: 5}, "1080p 暂无价格"},
		{"model-chosen duration", "minimax-h3", Target{Kind: "video", Resolution: "768p"}, "时长由模型决定，按实际时长结算"},
		{"layer decomposition", "dola-seedream-5-0-flash-260915", Target{Kind: "image", Layers: true}, "图层拆分按实际拆出的图层数计费，每层 ¥0.0366"},
		{"unlisted image tier", "gpt-image-2", Target{Kind: "image", Size: "auto-ish", Quality: "low"}, "低质量 暂无价格"},
		{"empty speech", "minimax-speech-2.8-turbo", Target{Kind: "audio"}, "台词为空，暂无价格"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := Quote(catalogTable(t, tc.model), tc.target)
			if got.Amount != nil || got.Basis != tc.basis || got.Text != tc.basis {
				t.Fatalf("got amount=%v %q, want unknown %q", got.Amount, got.Basis, tc.basis)
			}
		})
	}
}

func TestQuoteKeepsUpfrontChargeOutOfAmount(t *testing.T) {
	got := Quote(catalogTable(t, "topaz-proteus"), Target{Kind: "video"})
	if got.Amount != nil || got.Reserve == nil || *got.Reserve != 27.1256 || got.Basis != "先扣 ¥27.13，账单核对后按实际结算" {
		t.Fatalf("got %+v", got)
	}
	if summary := Summarize([]Estimate{got}); summary.Amount != 0 || summary.Unknown != 1 {
		t.Fatalf("an upfront charge joined the total: %+v", summary)
	}
}

func TestEstimateTextShowsAmountWithBasis(t *testing.T) {
	exact := Quote(catalogTable(t, "gpt-image-2"), Target{Kind: "image", Size: "2048x2048", Quality: "high", Count: 3})
	token := Quote(catalogTable(t, "seedance-2.0"), Target{Kind: "video", Resolution: "1080p", Seconds: 10})
	if exact.Text != "预计 ¥13.2（2K 高质量 ¥4.4/张 × 3 张）" || token.Text != "约 ¥24.79（1080p ¥2.4786/秒 × 10 秒，按 Token 折算）" {
		t.Fatalf("got %q / %q", exact.Text, token.Text)
	}
}

func TestSummarizeNamesUnknownItems(t *testing.T) {
	video := Quote(catalogTable(t, "seedance-2.0"), Target{Kind: "video", Resolution: "720p", Seconds: 5})
	image := Quote(catalogTable(t, "gpt-image-2"), Target{Kind: "image", Size: "1024x1024", Quality: "low"})
	missing := Quote(nil, Target{Kind: "image"})
	cases := []struct {
		items []Estimate
		text  string
	}{
		{[]Estimate{image}, "预计费用：¥0.35"},
		{[]Estimate{video, image}, "预计费用：约 ¥5.32"},
		{[]Estimate{video, image, missing}, "预计费用：已知部分约 ¥5.32，另有 1 项暂无价格"},
		{[]Estimate{missing}, "预计费用：暂无价格，按所选渠道实际计费"},
	}
	for _, tc := range cases {
		if got := Summarize(tc.items).Text; got != tc.text {
			t.Fatalf("got %q, want %q", got, tc.text)
		}
	}
}

func TestFromVideoQuoteReadsModelListQuote(t *testing.T) {
	var seconds, tokens map[string]any
	_ = json.Unmarshal([]byte(`{"currency":"CNY","mode":"seconds","free_reference_images":5,"reference_image":0.813768,"rates":{"768p":{"output":0.610326,"reference_video":0}}}`), &seconds)
	_ = json.Unmarshal([]byte(`{"currency":"CNY","mode":"tokens","rates":{"720p":{"output":46,"reference_video":28}}}`), &tokens)
	got := Quote(FromVideoQuote(seconds), Target{Kind: "video", Resolution: "768p", Seconds: 6, ReferenceImages: 7})
	if got.Amount == nil || *got.Amount != 5.2895 {
		t.Fatalf("seconds quote: %+v", got)
	}
	got = Quote(FromVideoQuote(tokens), Target{Kind: "video", Resolution: "720p", Seconds: 5})
	if got.Amount != nil || !strings.Contains(got.Basis, "¥46/百万 Token") {
		t.Fatalf("token quote without conversion must stay unknown: %+v", got)
	}
}

func TestNormalizeRejectsMalformedRows(t *testing.T) {
	for _, raw := range []string{
		`{"mode":"per_request","per_request_cny":-1}`,
		`{"mode":"per_request","per_second_cny":{"720p":"x"}}`,
		`{"mode":"subscription","per_request_cny":1}`,
		`{"mode":"per_request"}`,
		`{"mode":"per_request","image_price_table":{"output":{"low":{"1K":0}}}}`,
		`{"mode":"per_request","image_price_table":{"output":{"standard":{"1K":0.1}},"free_reference_images":-1}}`,
		`{"mode":"per_request","image_price_table":{"output":{"standard":{"1K":0.1}},"low_tier_max_pixels":-1}}`,
	} {
		if _, ok := Normalize(json.RawMessage(raw)); ok {
			t.Fatalf("accepted %s", raw)
		}
	}
}

func TestQuoteSeedream55ChargesFirstReferenceAndUses2601123PixelThreshold(t *testing.T) {
	table, ok := Normalize(json.RawMessage(`{
		"mode": "per_request",
		"display_kind": "image",
		"image_price_table": {
			"output": {
				"standard": {"1K": 0.0135628, "2K": 0.0237349},
				"layers": {"1K": 0.0135628, "2K": 0.0237349}
			},
			"reference": 0.00542512,
			"free_reference_images": 0,
			"low_tier_max_pixels": 2601123,
			"default_quality": "standard",
			"default_size": "2K"
		}
	}`))
	if !ok {
		t.Fatal("seedream 5.5 row did not normalize")
	}

	withOneRef := Quote(table, Target{Kind: "image", Size: "2K", ReferenceImages: 1})
	if withOneRef.Amount == nil || *withOneRef.Amount != 0.0292 || withOneRef.Basis != "2K ¥0.0237/张 × 1 张 + 参考图 1 张 × ¥0.0054" {
		t.Fatalf("got %+v", withOneRef)
	}

	// 2000x1300 = 2,600,000 <= 2,601,123 -> 1K low tier; 2000x1304 = 2,608,000 > 2,601,123 -> 2K high tier.
	low := Quote(table, Target{Kind: "image", Size: "2000x1300"})
	if low.Amount == nil || *low.Amount != 0.0136 || low.Basis != "1K ¥0.0136/张 × 1 张" {
		t.Fatalf("low pixel tier got %+v", low)
	}
	high := Quote(table, Target{Kind: "image", Size: "2000x1304"})
	if high.Amount == nil || *high.Amount != 0.0237 || high.Basis != "2K ¥0.0237/张 × 1 张" {
		t.Fatalf("high pixel tier got %+v", high)
	}

	layersWithRef := Quote(table, Target{Kind: "image", Size: "2K", Layers: true, ReferenceImages: 1})
	if layersWithRef.Amount != nil || layersWithRef.Basis != "图层拆分按实际拆出的图层数计费，每层 ¥0.0237 + 参考图 1 张 × ¥0.0054" {
		t.Fatalf("layers with 1 paid reference got %+v", layersWithRef)
	}
}

func TestQuoteVideoReferenceInvoiceAppliesToReferenceVideo(t *testing.T) {
	table, ok := Normalize(json.RawMessage(`{
		"mode": "per_request",
		"display_kind": "video",
		"per_second_cny": {"768p": 0.4882608},
		"video_input_per_second_cny": {"768p": 0},
		"reference_invoice": {"usd_cny": 6.7814, "reserve_usd": 2}
	}`))
	if !ok {
		t.Fatal("reference invoice video row did not normalize")
	}
	got := Quote(table, Target{Kind: "video", Resolution: "768p", Seconds: 5, ReferenceVideos: 1})
	if got.Amount != nil || got.Reserve == nil || *got.Reserve != 20.3442 || got.Label != "先扣 ¥20.34" {
		t.Fatalf("expected fal reference invoice reserve for reference video, got %+v", got)
	}
}

func TestQuotePerMinuteAudioAndVideoModes(t *testing.T) {
	synthTable, ok := Normalize(json.RawMessage(`{
		"mode": "per_request",
		"unit": "minute",
		"display_kind": "audio",
		"per_request_cny": 1.0172
	}`))
	if !ok {
		t.Fatal("per-minute synth row did not normalize")
	}
	synth := Quote(synthTable, Target{Kind: "audio"})
	if synth.Amount != nil || !synth.Variable || synth.Label != "¥1.02/分钟" {
		t.Fatalf("expected variable minute rate for synth without duration, got %+v", synth)
	}

	dubTable, ok := Normalize(json.RawMessage(`{
		"mode": "per_request",
		"unit": "minute",
		"display_kind": "audio",
		"per_request_cny": 6.1033
	}`))
	if !ok {
		t.Fatal("per-minute dubbing row did not normalize")
	}
	dub15s := Quote(dubTable, Target{Kind: "audio", Seconds: 15})
	if dub15s.Amount == nil || !dub15s.Approx || *dub15s.Amount != 1.5258 || dub15s.Label != "约 ¥1.53" {
		t.Fatalf("expected approx duration estimate for 15s dubbing, got %+v", dub15s)
	}

	transTable, ok := Normalize(json.RawMessage(`{
		"mode": "per_request",
		"unit": "minute",
		"display_kind": "audio",
		"per_request_cny": 4.0688
	}`))
	if !ok {
		t.Fatal("per-minute translation row did not normalize")
	}
	trans15s := Quote(transTable, Target{Kind: "video", Seconds: 15})
	if trans15s.Amount == nil || !trans15s.Approx || *trans15s.Amount != 1.0172 || trans15s.Label != "约 ¥1.02" {
		t.Fatalf("expected approx duration estimate for 15s video translation without resolution, got %+v", trans15s)
	}
	transNoDur := Quote(transTable, Target{Kind: "video"})
	if transNoDur.Amount != nil || !transNoDur.Variable || transNoDur.Label != "¥4.07/分钟" {
		t.Fatalf("expected variable minute rate for video translation without duration, got %+v", transNoDur)
	}

	stemTable, ok := Normalize(json.RawMessage(`{
		"mode": "per_request",
		"unit": "minute",
		"display_kind": "audio",
		"per_request_cny": 0.3391
	}`))
	if !ok {
		t.Fatal("per-minute stem separation row did not normalize")
	}
	stem30s := Quote(stemTable, Target{Kind: "audio", Seconds: 30, MultiTrack: true})
	if stem30s.Amount != nil || !stem30s.Variable || stem30s.Label != "¥0.3391/分钟" || !strings.Contains(stem30s.Text, "每条音轨约 ¥0.1696") {
		t.Fatalf("expected multi-track variable estimate for stem separation, got %+v", stem30s)
	}

	mismatch := Quote(synthTable, Target{Kind: "image"})
	if mismatch.Amount != nil || !mismatch.Variable || mismatch.Label != "¥1.02/分钟" {
		t.Fatalf("expected kind-mismatched minute row to preserve per-minute label, got %+v", mismatch)
	}

	audioTokensTable, ok := Normalize(json.RawMessage(`{
		"mode": "tokens",
		"unit": "audio_tokens",
		"display_kind": "audio",
		"input_cny": 20
	}`))
	if !ok {
		t.Fatal("audio_tokens row did not normalize")
	}
	audioTok := Quote(audioTokensTable, Target{Kind: "audio", Characters: 6})
	if audioTok.Amount != nil || !audioTok.Variable || audioTok.Label != "¥20/百万 Token" || !strings.Contains(audioTok.Text, "音频 Token") {
		t.Fatalf("expected audio_tokens row to return variable token rate instead of character estimate, got %+v", audioTok)
	}

	for _, badSeconds := range []float64{math.Inf(1), math.Inf(-1), math.NaN(), -5} {
		bad := Quote(synthTable, Target{Kind: "audio", Seconds: badSeconds})
		if bad.Amount != nil {
			t.Fatalf("non-finite or negative seconds (%v) must not produce numeric amount, got %+v", badSeconds, bad)
		}
	}
}
