package beeftv

import (
	"encoding/json"
	"infinite-canvas/backend/internal/pricing"
	"infinite-canvas/backend/internal/workspace"
	"testing"
)

func TestPortraitQuoteRefreshAndRemoval(t *testing.T) {
	store, err := workspace.NewProviderConfig(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	model := CatalogModel{ID: "seedance-2.0-portrait", DisplayName: "Seedance 2.0 真人素材版", VideoPricing: json.RawMessage(`{"currency":"CNY","mode":"tokens","rates":{"720p":{"output":69,"reference_video":42}}}`)}
	if err := applyCatalog(store, []CatalogModel{model}, "", "42", ""); err != nil {
		t.Fatal(err)
	}
	profile := catalogProfile(t, store, model.ID)
	if profile["videoPricing"] == nil {
		t.Fatal("price was dropped before reaching the UI")
	}
	model.VideoPricing = nil
	if err := applyCatalog(store, []CatalogModel{model}, "42", "42", ""); err != nil {
		t.Fatal(err)
	}
	if catalogProfile(t, store, model.ID)["videoPricing"] != nil {
		t.Fatal("missing current price retained a stale quote")
	}
}

func TestPortraitQuoteRejectsInvalidRates(t *testing.T) {
	for _, raw := range []string{
		`{"currency":"USD","mode":"tokens","rates":{"720p":{"output":69,"reference_video":42}}}`,
		`{"currency":"CNY","mode":"tokens","rates":{"720p":{"output":0,"reference_video":42}}}`,
		`{"currency":"CNY","mode":"tokens","rates":{"720p":{"output":69}}}`,
	} {
		if _, ok := NormalizeCatalogVideoPricing(json.RawMessage(raw)); ok {
			t.Fatalf("accepted %s", raw)
		}
	}
}

func TestVideoReferenceInvoiceQuoteSurvivesCatalogRefresh(t *testing.T) {
	store, err := workspace.NewProviderConfig(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	item := CatalogModel{ID: "minimax-h3-max-turbo", VideoPricing: json.RawMessage(`{"currency":"CNY","mode":"seconds","rates":{"768p":{"output":0.25,"reference_video":0}},"reference_invoice":{"usd_cny":7.2,"reserve_usd":5,"token":"private"}}`)}
	if err := applyCatalog(store, []CatalogModel{item}, "", "42", ""); err != nil {
		t.Fatal(err)
	}
	price := catalogProfile(t, store, item.ID)["videoPricing"].(map[string]any)
	invoice, ok := price["reference_invoice"].(map[string]any)
	if !ok || invoice["usd_cny"] != 7.2 || invoice["reserve_usd"] != float64(5) || len(invoice) != 2 {
		t.Fatalf("invoice quote lost: %#v", price)
	}
	for _, raw := range []string{
		`{"currency":"CNY","mode":"seconds","rates":{"768p":{"output":0.25,"reference_video":0}},"reference_invoice":{"usd_cny":7.2,"reserve_usd":0}}`,
		`{"currency":"CNY","mode":"tokens","rates":{"720p":{"output":20,"reference_video":12}},"reference_invoice":{"usd_cny":7.2,"reserve_usd":5}}`,
	} {
		if _, ok := NormalizeCatalogVideoPricing(json.RawMessage(raw)); ok {
			t.Fatalf("accepted invalid invoice: %s", raw)
		}
	}
}

func TestPortraitRemovedFromCatalogDoesNotRetainQuoteOrAvailability(t *testing.T) {
	store, err := workspace.NewProviderConfig(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	portrait := CatalogModel{ID: "seedance-2.0-portrait", VideoPricing: json.RawMessage(`{"currency":"CNY","mode":"tokens","rates":{"720p":{"output":69,"reference_video":42}}}`)}
	if err := applyCatalog(store, []CatalogModel{portrait}, "42", "42", ""); err != nil {
		t.Fatal(err)
	}
	if err := applyCatalog(store, []CatalogModel{{ID: "seedance-2.0"}}, "42", "42", ""); err != nil {
		t.Fatal(err)
	}
	effective, _, err := store.LoadEffectiveModelConfig()
	if err != nil {
		t.Fatal(err)
	}
	channels, _ := effective.Config["channels"].([]any)
	for _, raw := range channels {
		channel, _ := raw.(map[string]any)
		if channel["id"] != ChannelID {
			continue
		}
		models, ok := channel["models"].([]any)
		if !ok || len(models) != 1 || models[0] != "seedance-2.0" {
			t.Fatalf("expected refreshed models [seedance-2.0], got %#v", channel["models"])
		}
		profiles, _ := channel["modelProfiles"].([]any)
		for _, rawProfile := range profiles {
			profile, _ := rawProfile.(map[string]any)
			if profile["model"] == portrait.ID {
				t.Fatal("removed portrait retains a stale profile/quote")
			}
		}
	}
}

func TestVideoPricingDisplayLinesSurviveCatalogRefresh(t *testing.T) {
	store, err := workspace.NewProviderConfig(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	item := CatalogModel{
		ID: "minimax-h3-max-turbo",
		VideoPricing: json.RawMessage(`{
			"currency": "CNY",
			"mode": "seconds",
			"rates": {"480p": {"output": 0.1526, "reference_video": 0}, "768p": {"output": 0.2441, "reference_video": 0}},
			"display_lines": ["  480p：¥0.1526 / 秒  ", "", "768p：¥0.2441 / 秒"]
		}`),
	}
	if err := applyCatalog(store, []CatalogModel{item}, "", "42", ""); err != nil {
		t.Fatal(err)
	}
	price, ok := catalogProfile(t, store, item.ID)["videoPricing"].(map[string]any)
	if !ok {
		t.Fatalf("videoPricing missing after refresh")
	}
	lines, ok := price["display_lines"].([]any)
	if !ok || len(lines) != 2 || lines[0] != "480p：¥0.1526 / 秒" || lines[1] != "768p：¥0.2441 / 秒" {
		t.Fatalf("unexpected display_lines: %#v", price["display_lines"])
	}
}

func TestVideoPricingDisplayLinesSurviveWithoutLegacyRatesOrWith1440p(t *testing.T) {
	store, err := workspace.NewProviderConfig(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	displayOnly := CatalogModel{
		ID:           "future-display-only",
		VideoPricing: json.RawMessage(`{"display_lines":["  1440p：¥0.88 / 秒  ","","按官方动态档位结算"]}`),
	}
	with1440p := CatalogModel{
		ID: "future-1440p-video",
		VideoPricing: json.RawMessage(`{
			"currency": "CNY",
			"mode": "seconds",
			"rates": {"1440p": {"output": 0.88, "reference_video": 0}},
			"display_lines": ["1440p：¥0.88 / 秒"]
		}`),
	}
	if err := applyCatalog(store, []CatalogModel{displayOnly, with1440p}, "", "42", ""); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		id   string
		want []string
	}{
		{id: "future-display-only", want: []string{"1440p：¥0.88 / 秒", "按官方动态档位结算"}},
		{id: "future-1440p-video", want: []string{"1440p：¥0.88 / 秒"}},
	} {
		price, ok := catalogProfile(t, store, tc.id)["videoPricing"].(map[string]any)
		if !ok {
			t.Fatalf("%s videoPricing missing after refresh", tc.id)
		}
		lines, ok := price["display_lines"].([]any)
		if !ok || len(lines) != len(tc.want) {
			t.Fatalf("%s unexpected display_lines: %#v", tc.id, price["display_lines"])
		}
		for i, wantLine := range tc.want {
			if lines[i] != wantLine {
				t.Fatalf("%s display_lines[%d] = %v, want %q", tc.id, i, lines[i], wantLine)
			}
		}
		if pricing.FromVideoQuote(price) != nil {
			t.Fatalf("%s display_lines-only fallback must not invent local pricing table", tc.id)
		}
	}
	// Without display_lines, an unknown legacy rate resolution is still rejected.
	if _, ok := NormalizeCatalogVideoPricing(json.RawMessage(`{"currency":"CNY","mode":"seconds","rates":{"1440p":{"output":0.88,"reference_video":0}}}`)); ok {
		t.Fatal("accepted 1440p legacy rate without display_lines")
	}
}

func TestKlingV4SecondsVideoPricingSurvivesCatalogRefreshAndEstimates(t *testing.T) {
	store, err := workspace.NewProviderConfig(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	kling4 := CatalogModel{
		ID:          "kling-4.0",
		DisplayName: "Kling 4.0",
		VideoPricing: json.RawMessage(`{
			"currency": "CNY",
			"mode": "kling_v4_seconds",
			"rates": {
				"720p": {"output": 1.0, "reference_video": 0.6},
				"1080p": {"output": 1.5, "reference_video": 0.9, "hdr": 0.3},
				"4k": {"output": 3.5, "reference_video": 2.1, "hdr": 0.5}
			},
			"display_lines": [
				"720p：无视频输入 ¥1 / 秒，含视频输入 ¥0.6 / 秒（按 max(输出×2, 输入+输出)）",
				"1080p：无视频输入 ¥1.5 / 秒，含视频输入 ¥0.9 / 秒（按 max(输出×2, 输入+输出)），HDR +¥0.3 / 秒",
				"4k：无视频输入 ¥3.5 / 秒，含视频输入 ¥2.1 / 秒（按 max(输出×2, 输入+输出)），HDR +¥0.5 / 秒"
			]
		}`),
	}
	kling4Flash := CatalogModel{
		ID:          "kling-4.0-flash",
		DisplayName: "Kling 4.0 Flash",
		VideoPricing: json.RawMessage(`{
			"currency": "CNY",
			"mode": "kling_v4_seconds",
			"rates": {
				"720p": {"output": 0.6, "reference_video": 0.4}
			},
			"display_lines": [
				"720p：无视频输入 ¥0.6 / 秒，含视频输入 ¥0.4 / 秒（按 max(输出×2, 输入+输出)）"
			]
		}`),
	}
	if err := applyCatalog(store, []CatalogModel{kling4, kling4Flash}, "", "42", ""); err != nil {
		t.Fatal(err)
	}

	klingPrice, ok := catalogProfile(t, store, kling4.ID)["videoPricing"].(map[string]any)
	if !ok || klingPrice["mode"] != "kling_v4_seconds" {
		t.Fatalf("kling-4.0 videoPricing lost structured mode: %#v", klingPrice)
	}
	rates, _ := klingPrice["rates"].(map[string]any)
	rate1080, _ := rates["1080p"].(map[string]any)
	if rate1080["output"] != 1.5 || rate1080["reference_video"] != 0.9 || rate1080["hdr"] != 0.3 {
		t.Fatalf("kling-4.0 1080p rate mismatch: %#v", rate1080)
	}
	rate720, _ := rates["720p"].(map[string]any)
	if _, hasHDR := rate720["hdr"]; hasHDR {
		t.Fatalf("kling-4.0 720p must omit zero hdr: %#v", rate720)
	}
	klingEstimate := pricing.Quote(pricing.FromVideoQuote(klingPrice), pricing.Target{Kind: "video", Resolution: "1080p", Seconds: 5})
	if klingEstimate.Amount == nil || *klingEstimate.Amount != 7.5 {
		t.Fatalf("kling-4.0 1080p 5s estimate = %+v, want ¥7.5", klingEstimate)
	}
	klingRefEstimate := pricing.Quote(pricing.FromVideoQuote(klingPrice), pricing.Target{Kind: "video", Resolution: "1080p", Seconds: 5, ReferenceVideos: 1})
	if klingRefEstimate.Amount != nil || !klingRefEstimate.Variable {
		t.Fatalf("kling-4.0 with reference video must be variable estimate, got %+v", klingRefEstimate)
	}

	flashPrice, ok := catalogProfile(t, store, kling4Flash.ID)["videoPricing"].(map[string]any)
	if !ok || flashPrice["mode"] != "kling_v4_seconds" {
		t.Fatalf("kling-4.0-flash videoPricing lost structured mode: %#v", flashPrice)
	}
	flashEstimate := pricing.Quote(pricing.FromVideoQuote(flashPrice), pricing.Target{Kind: "video", Resolution: "720p", Seconds: 5})
	if flashEstimate.Amount == nil || *flashEstimate.Amount != 3.0 {
		t.Fatalf("kling-4.0-flash 720p 5s estimate = %+v, want ¥3", flashEstimate)
	}

	// VOD-only kling_v4_seconds with reference_video=0 is valid; invalid negative/reference_image payloads are rejected.
	if vod, ok := NormalizeCatalogVideoPricing(json.RawMessage(`{"currency":"CNY","mode":"kling_v4_seconds","rates":{"2k":{"output":2.0,"reference_video":0}}}`)); !ok || vod["mode"] != "kling_v4_seconds" {
		t.Fatalf("VOD-only kling_v4_seconds rejected: ok=%v got=%#v", ok, vod)
	}
	for _, invalid := range []string{
		`{"currency":"CNY","mode":"kling_v4_seconds","rates":{"1080p":{"output":1.5,"reference_video":-0.1}}}`,
		`{"currency":"CNY","mode":"kling_v4_seconds","rates":{"1080p":{"output":1.5,"reference_video":0.9,"hdr":-0.2}}}`,
		`{"currency":"CNY","mode":"kling_v4_seconds","rates":{"720p":{"output":1.0,"reference_video":0.6}},"reference_image":0.5,"free_reference_images":1}`,
		`{"currency":"CNY","mode":"seconds","rates":{"1080p":{"output":1.5,"reference_video":0,"hdr":0.3}}}`,
	} {
		if _, ok := NormalizeCatalogVideoPricing(json.RawMessage(invalid)); ok {
			t.Fatalf("accepted invalid pricing: %s", invalid)
		}
	}
}
