package operations

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"infinite-canvas/backend/internal/beeftv"
	"infinite-canvas/backend/internal/modelcatalog"
	"infinite-canvas/backend/internal/pricing"
)

type estimateProbe struct {
	proposeProbe
	catalog *modelcatalog.CatalogResponse
}

func (p *estimateProbe) AgentModelCatalog() (*modelcatalog.CatalogResponse, error) {
	return p.catalog, nil
}

type serverEstimateProbe struct {
	estimateProbe
	calls int
	got   beeftv.PricingEstimateRequest
	resp  beeftv.PricingEstimateResponse
	err   error
}

func (p *serverEstimateProbe) EstimateServerPricing(_ context.Context, req beeftv.PricingEstimateRequest) (beeftv.PricingEstimateResponse, error) {
	p.calls++
	p.got = req
	return p.resp, p.err
}

func priceRow(t *testing.T, raw string) *pricing.Table {
	t.Helper()
	table, ok := pricing.Normalize(json.RawMessage(raw))
	if !ok {
		t.Fatalf("invalid price row %s", raw)
	}
	return table
}

// The rows are copied from BeefTV's 2026-11-03 price catalog.
func estimateCatalog(t *testing.T) *modelcatalog.CatalogResponse {
	t.Helper()
	var h3Quote map[string]any
	_ = json.Unmarshal([]byte(`{"currency":"CNY","mode":"seconds","free_reference_images":5,"reference_image":0.813768,"rates":{"768p":{"output":0.610326,"reference_video":0}}}`), &h3Quote)
	image := map[string]any{"image": map[string]any{
		"size":    map[string]any{"parameter": "size", "values": []any{"1024x1024", "2048x2048"}, "default": "1024x1024", "allowCustom": true},
		"quality": map[string]any{"supported": true, "values": []any{"low", "medium", "high"}, "default": "low"},
	}}
	video := map[string]any{"video": map[string]any{"defaultResolution": "720p", "duration": map[string]any{"selection": "list", "values": []any{5, 10}, "default": 5}}}
	response := modelcatalog.NewCatalogResponse(modelcatalog.CatalogSourceSystem, nil, []modelcatalog.PublicChannelCatalog{
		{ID: "beeftv", Models: []modelcatalog.PublicChannelModel{
			{ID: "gpt-image-2", ModelKey: "gpt-image-2", Capability: "image", CapabilityConfig: image,
				Pricing: priceRow(t, `{"mode":"per_request","per_request_cny":0.35,"display_kind":"image","image_price_table":{"output":{"low":{"1K":0.35,"2K":0.7},"high":{"1K":2.2,"2K":4.4}},"reference":0.15,"default_quality":"low","default_size":"1K"}}`)},
			{ID: "seedance-2.0", ModelKey: "seedance-2.0", Capability: "video", CapabilityConfig: video,
				Pricing: priceRow(t, `{"mode":"video_tokens","display_kind":"video","video_token_rates":[{"resolution":"720p","output_cny":46,"input_cny":28}],"video_official":[{"resolution":"720p","output_per_second_cny":0.9936,"input_per_second_cny":0.6048}]}`)},
			{ID: "minimax-h3", ModelKey: "minimax-h3", Capability: "video", VideoPricing: h3Quote},
			{ID: "minimax-speech-2.8-hd", ModelKey: "minimax-speech-2.8-hd", Capability: "audio",
				Pricing: priceRow(t, `{"mode":"tokens","input_cny":350,"output_cny":0,"display_kind":"audio"}`)},
		}},
		{ID: "custom", Models: []modelcatalog.PublicChannelModel{{ID: "my-video", ModelKey: "my-video", Capability: "video"}}},
	})
	return &response
}

func TestGenerationEstimatePricesTargetsFromSavedCatalog(t *testing.T) {
	probe := &estimateProbe{catalog: estimateCatalog(t)}
	got := EstimateGenerationCost(probe, []EstimateTarget{
		{ModelKey: "beeftv::gpt-image-2", Kind: "image", Parameters: map[string]string{"size": "1024x1024", "quality": "low", "count": "2"}, ReferenceImages: 1},
		{ModelKey: "beeftv::seedance-2.0", Kind: "video"},
		{ModelKey: "beeftv::minimax-h3", Kind: "video", Parameters: map[string]string{"vquality": "768p", "seconds": "6"}},
		{ModelKey: "beeftv::minimax-speech-2.8-hd", Kind: "audio", Text: "你好，欢迎来到牛肉粉"},
		{ModelKey: "custom::my-video", Kind: "video", Parameters: map[string]string{"vquality": "720p", "seconds": "5"}},
	})
	want := []struct {
		amount float64
		basis  string
	}{
		{0.85, "1K 低质量 ¥0.35/张 × 2 张 + 参考图 1 张 × ¥0.15"},
		{4.968, "720p ¥0.9936/秒 × 5 秒，按 Token 折算"},
		{3.662, "768p ¥0.6103/秒 × 6 秒"},
		{0.007, "20 计费字符（中文按 2 字符计）× ¥350/百万字符"},
	}
	for i, item := range want {
		if got.Items[i].Amount == nil || *got.Items[i].Amount != item.amount || got.Items[i].Basis != item.basis {
			t.Fatalf("item %d: %+v, want %v %q", i, got.Items[i], item.amount, item.basis)
		}
	}
	if byok := got.Items[4]; byok.Amount != nil || byok.Basis != "自带 Key 的渠道暂无价格，按该渠道实际计费" {
		t.Fatalf("a bring-your-own-key channel must stay unpriced: %+v", byok)
	}
	if got.Summary.Text != "预计费用：已知部分约 ¥9.49，另有 1 项暂无价格" {
		t.Fatalf("summary: %+v", got.Summary)
	}
}

func TestOpGenerationProposeCarriesEstimate(t *testing.T) {
	node := imageNode("n1", "")
	node["metadata"].(map[string]any)["size"] = "2048x2048"
	node["metadata"].(map[string]any)["quality"] = "high"
	probe := &estimateProbe{catalog: estimateCatalog(t)}
	probe.doc = proposeCanvas(t, []map[string]any{node})
	result, err := opCanvasGenerationPropose(&Context{UserID: "owner", Domain: probe}, json.RawMessage(`{"canvasId":"c1","nodeIds":["n1"],"kind":"image"}`))
	if err != nil {
		t.Fatal(err)
	}
	payload := result.(map[string]any)
	if summary, ok := payload["estimate"].(pricing.Summary); !ok || summary.Text != "预计费用：¥4.4" {
		t.Fatalf("proposal summary: %#v", payload["estimate"])
	}
	targets := payload["targets"].([]map[string]any)
	if item, ok := targets[0]["estimate"].(pricing.Estimate); !ok || item.Amount == nil || *item.Amount != 4.4 {
		t.Fatalf("target estimate: %#v", targets[0]["estimate"])
	}
}

func TestGenerationEstimateOpRejectsUnknownKinds(t *testing.T) {
	registry := &Registry{}
	registerGenerationEstimateOp(registry)
	op, ok := registry.ops["generation.estimate"]
	if !ok || !op.ReadOnly {
		t.Fatal("generation.estimate must be a registered read-only operation")
	}
	if _, err := op.Handler(&Context{Domain: &estimateProbe{catalog: estimateCatalog(t)}}, json.RawMessage(`{"targets":[{"modelKey":"beeftv::gpt-image-2","kind":"text"}]}`)); err == nil {
		t.Fatal("a text target was accepted")
	}
	large := make([]EstimateTarget, 250)
	for i := range large {
		large[i] = EstimateTarget{ModelKey: "beeftv::gpt-image-2", Kind: "image"}
	}
	rawLarge, _ := json.Marshal(map[string]any{"targets": large})
	res, err := op.Handler(&Context{Domain: &estimateProbe{catalog: estimateCatalog(t)}}, rawLarge)
	if err != nil {
		t.Fatalf("250 targets should be accepted: %v", err)
	}
	if got := res.(GenerationEstimate); got.Summary.Priced != 250 || got.Summary.Text != "预计费用：¥87.5" {
		t.Fatalf("250 targets summary: %+v", got.Summary)
	}
}

func TestModelCatalogLeavesPriceRowsToTheEstimate(t *testing.T) {
	probe := &estimateProbe{catalog: estimateCatalog(t)}
	registry := &Registry{}
	registerModelCatalogOp(registry)
	for _, params := range []string{`{}`, `{"capability":"image"}`} {
		result, err := registry.ops["model.catalog"].Handler(&Context{Domain: probe}, json.RawMessage(params))
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := json.Marshal(result)
		if strings.Contains(string(raw), `"pricing"`) || !strings.Contains(string(raw), "gpt-image-2") {
			t.Fatalf("catalog %s: %s", params, raw)
		}
	}
	got := EstimateGenerationCost(probe, []EstimateTarget{{ModelKey: "beeftv::gpt-image-2", Kind: "image"}})
	if got.Items[0].Amount == nil || *got.Items[0].Amount != 0.35 {
		t.Fatalf("estimate lost the price row: %+v", got.Items[0])
	}
}

func TestGenerationEstimatePrefersServerPricingForBeefTVAndKeepsBYOKLocal(t *testing.T) {
	serverAmount := 1.2207
	probe := &serverEstimateProbe{
		estimateProbe: estimateProbe{catalog: estimateCatalog(t)},
		resp: beeftv.PricingEstimateResponse{
			Items: []pricing.Estimate{{
				Amount: &serverAmount,
				Label:  "¥1.22",
				Basis:  "768p ¥0.2441/秒 × 5 秒",
				Text:   "¥1.22（768p ¥0.2441/秒 × 5 秒）",
			}},
			Summary: pricing.Summary{
				Amount: serverAmount,
				Priced: 1,
				Text:   "预计费用：¥1.22",
			},
		},
	}

	got := EstimateGenerationCost(probe, []EstimateTarget{
		{ModelKey: "beeftv::minimax-h3", Kind: "video", Parameters: map[string]string{"vquality": "768p", "seconds": "5"}},
	})
	if probe.calls != 1 {
		t.Fatalf("expected 1 server pricing call, got %d", probe.calls)
	}
	if len(probe.got.Targets) != 1 || probe.got.Targets[0].Model != "minimax-h3" || probe.got.Targets[0].Resolution != "768p" || probe.got.Targets[0].Seconds != 5 || probe.got.Targets[0].Count != 1 {
		t.Fatalf("unexpected server request payload: %+v", probe.got)
	}
	if got.Items[0].Amount == nil || *got.Items[0].Amount != serverAmount || got.Summary.Text != "预计费用：¥1.22" {
		t.Fatalf("expected authoritative server estimate, got %+v", got)
	}

	// Mixed BeefTV + BYOK batch only sends BeefTV targets to server and merges summary.
	mixed := EstimateGenerationCost(probe, []EstimateTarget{
		{ModelKey: "beeftv::minimax-h3", Kind: "video", Parameters: map[string]string{"vquality": "768p", "seconds": "5"}},
		{ModelKey: "custom::my-video", Kind: "video", Parameters: map[string]string{"vquality": "720p", "seconds": "5"}},
	})
	if len(probe.got.Targets) != 1 || probe.got.Targets[0].Model != "minimax-h3" {
		t.Fatalf("BYOK target must not be sent to BeefTV server: %+v", probe.got)
	}
	if mixed.Items[0].Amount == nil || *mixed.Items[0].Amount != serverAmount {
		t.Fatalf("BeefTV item lost server estimate: %+v", mixed.Items[0])
	}
	if mixed.Items[1].Amount != nil || mixed.Items[1].Basis != "自带 Key 的渠道暂无价格，按该渠道实际计费" {
		t.Fatalf("BYOK item should stay local unknown: %+v", mixed.Items[1])
	}
	if mixed.Summary.Priced != 1 || mixed.Summary.Unknown != 1 || mixed.Summary.Text != "预计费用：已知部分¥1.22，另有 1 项暂无价格" {
		t.Fatalf("mixed summary: %+v", mixed.Summary)
	}
}

func TestGenerationEstimateFallsBackToLocalCatalogOnServerError(t *testing.T) {
	probe := &serverEstimateProbe{
		estimateProbe: estimateProbe{catalog: estimateCatalog(t)},
		err:           errors.New("404 not found"),
	}
	got := EstimateGenerationCost(probe, []EstimateTarget{
		{ModelKey: "beeftv::minimax-h3", Kind: "video", Parameters: map[string]string{"vquality": "768p", "seconds": "6"}},
	})
	if probe.calls != 1 {
		t.Fatalf("expected 1 server attempt before fallback, got %d", probe.calls)
	}
	if got.Items[0].Amount == nil || *got.Items[0].Amount != 3.662 || got.Items[0].Basis != "768p ¥0.6103/秒 × 6 秒" {
		t.Fatalf("expected seamless local fallback estimate, got %+v", got)
	}
}

func TestGenerationEstimateSendsModelKeyNotRowIDAndRespectsManagedBeefTV(t *testing.T) {
	managedTrue := true
	managedFalse := false
	serverAmount := 1.25
	catalog := modelcatalog.NewCatalogResponse(modelcatalog.CatalogSourceSystem, nil, []modelcatalog.PublicChannelCatalog{
		{
			ID: "beeftv",
			Models: []modelcatalog.PublicChannelModel{
				{ID: "row-uuid-123", ModelKey: "minimax-h3-max-turbo", Capability: "video", Available: true, ManagedBeefTV: &managedTrue},
			},
		},
		{
			ID: "beeftv-alias",
			Models: []modelcatalog.PublicChannelModel{
				{ID: "row-uuid-456", ModelKey: "minimax-h3-max", Capability: "video", Available: true, ManagedBeefTV: &managedTrue},
			},
		},
		{
			ID: "custom-byok",
			Models: []modelcatalog.PublicChannelModel{
				{ID: "row-uuid-789", ModelKey: "minimax-h3-max-turbo", Capability: "video", Available: true, ManagedBeefTV: &managedFalse},
			},
		},
	})
	probe := &serverEstimateProbe{
		estimateProbe: estimateProbe{catalog: &catalog},
		resp: beeftv.PricingEstimateResponse{
			Items: []pricing.Estimate{
				{Amount: &serverAmount, Label: "¥1.25", Basis: "server-1", Text: "¥1.25"},
				{Amount: &serverAmount, Label: "¥1.25", Basis: "server-2", Text: "¥1.25"},
			},
		},
	}

	got := EstimateGenerationCost(probe, []EstimateTarget{
		{ModelKey: "beeftv::minimax-h3-max-turbo", Kind: "video", Parameters: map[string]string{"vquality": "768p", "seconds": "5"}},
		{ModelKey: "beeftv-alias::minimax-h3-max", Kind: "video", Parameters: map[string]string{"vquality": "768p", "seconds": "5"}},
		{ModelKey: "custom-byok::minimax-h3-max-turbo", Kind: "video", Parameters: map[string]string{"vquality": "768p", "seconds": "5"}},
	})
	if probe.calls != 1 {
		t.Fatalf("expected 1 server pricing call, got %d", probe.calls)
	}
	if len(probe.got.Targets) != 2 {
		t.Fatalf("expected 2 managed server targets, got %+v", probe.got.Targets)
	}
	if probe.got.Targets[0].Model != "minimax-h3-max-turbo" {
		t.Fatalf("expected ModelKey minimax-h3-max-turbo (not row UUID), got %q", probe.got.Targets[0].Model)
	}
	if probe.got.Targets[1].Model != "minimax-h3-max" {
		t.Fatalf("expected stripped ModelKey minimax-h3-max for custom ManagedBeefTV channel, got %q", probe.got.Targets[1].Model)
	}
	if got.Items[0].Amount == nil || *got.Items[0].Amount != serverAmount || got.Items[1].Amount == nil || *got.Items[1].Amount != serverAmount {
		t.Fatalf("managed targets lost server pricing: %+v", got.Items)
	}
	if got.Items[2].Amount != nil {
		t.Fatalf("ManagedBeefTV=false target must not use server pricing: %+v", got.Items[2])
	}
}

func TestEstimateGenerationTargetsCountsExternalAssets(t *testing.T) {
	targets := []GenerationTarget{
		{
			NodeID:           "vid-1",
			Kind:             "video",
			ModelKey:         "beeftv::seedance-2.0",
			ReferenceNodeIDs: []string{"img-local"},
			ExternalAssets: []ExternalAssetTargetRef{
				{ID: "external:partner:img-1", Kind: "image"},
				{ID: "external:partner:vid-1", Kind: "video"},
				{ID: "external:partner:aud-1", Kind: "audio"},
			},
		},
	}
	nodes := map[string]map[string]any{
		"img-local": {"id": "img-local", "type": "image"},
	}
	got := estimateGenerationTargets(nodes, targets)
	if len(got) != 1 {
		t.Fatalf("expected 1 estimate target, got %+v", got)
	}
	if got[0].ReferenceImages != 2 || got[0].ReferenceVideos != 1 {
		t.Fatalf("expected 2 reference images and 1 reference video, got %+v", got[0])
	}
}

func TestGenerationEstimateForwardsAudioSecondsToServerAndLocalFallback(t *testing.T) {
	managedTrue := true
	catalog := modelcatalog.NewCatalogResponse(modelcatalog.CatalogSourceSystem, nil, []modelcatalog.PublicChannelCatalog{
		{
			ID: "beeftv",
			Models: []modelcatalog.PublicChannelModel{
				{
					ID:            "m-dub",
					ModelKey:      "opaque-audio-2.0-video-dubbing",
					Capability:    "audio",
					Available:     true,
					ManagedBeefTV: &managedTrue,
					Pricing:       priceRow(t, `{"mode":"per_request","unit":"minute","display_kind":"audio","per_request_cny":6.0}`),
				},
				{
					ID:                "m-stem",
					ModelKey:          "opaque-audio-2.0-stem-separation",
					Capability:        "audio",
					Available:         true,
					ManagedBeefTV:     &managedTrue,
					MediaCapabilities: []byte(`{"audio":{"operations":["stem_separation"]}}`),
					Pricing:           priceRow(t, `{"mode":"per_request","unit":"minute","display_kind":"audio","per_request_cny":0.3391}`),
				},
			},
		},
	})
	probe := &serverEstimateProbe{
		estimateProbe: estimateProbe{catalog: &catalog},
		err:           errors.New("offline fallback"),
	}
	got := EstimateGenerationCost(probe, []EstimateTarget{
		{
			ModelKey:   "beeftv::opaque-audio-2.0-video-dubbing",
			Kind:       "audio",
			Parameters: map[string]string{"count": "1", "seconds": "15"},
			Text:       "配音台词",
		},
		{
			ModelKey:   "beeftv::opaque-audio-2.0-stem-separation",
			Kind:       "audio",
			Parameters: map[string]string{"count": "1", "seconds": "60"},
		},
	})
	if probe.calls != 1 || len(probe.got.Targets) != 2 || probe.got.Targets[0].Seconds != 15 || probe.got.Targets[1].Seconds != 60 {
		t.Fatalf("expected seconds=15 and 60 forwarded to server estimate, got %+v", probe.got)
	}
	if got.Items[0].Amount == nil || *got.Items[0].Amount != 1.5 || got.Items[0].Label != "约 ¥1.5" {
		t.Fatalf("expected local fallback to compute 15s/60 * 6.0 = 1.5, got %+v", got.Items[0])
	}
	if !got.Items[1].Variable || got.Items[1].Amount != nil || got.Items[1].Label != "¥0.3391/分钟" || !strings.Contains(got.Items[1].Basis, "分轨总时长") {
		t.Fatalf("expected stem_separation local fallback to stay variable per-track rate via MediaCapabilities, got %+v", got.Items[1])
	}
}

func TestGenerationEstimateForwardsImageOutputFormatToServerAndLocalFallback(t *testing.T) {
	managedTrue := true
	catalog := modelcatalog.NewCatalogResponse(modelcatalog.CatalogSourceSystem, nil, []modelcatalog.PublicChannelCatalog{
		{
			ID: "beeftv",
			Models: []modelcatalog.PublicChannelModel{
				{
					ID:            "m-nb3",
					ModelKey:      "nano-banana-3",
					Capability:    "image",
					Available:     true,
					ManagedBeefTV: &managedTrue,
					Pricing: priceRow(t, `{
						"mode": "per_request",
						"display_kind": "image",
						"image_price_table": {
							"tier_mode": "resolution",
							"default_quality": "standard",
							"default_size": "1K",
							"reference": 0.0125,
							"output": {"standard": {"1K": 0.314, "2K": 0.440, "4K": 0.912, "8K": 2.681}}
						}
					}`),
				},
			},
		},
	})
	probe := &serverEstimateProbe{
		estimateProbe: estimateProbe{catalog: &catalog},
		err:           errors.New("offline fallback"),
	}
	got := EstimateGenerationCost(probe, []EstimateTarget{
		{
			ModelKey:   "beeftv::nano-banana-3",
			Kind:       "image",
			Parameters: map[string]string{"size": "1024x1024", "count": "1", "outputFormat": "svg"},
		},
		{
			ModelKey:        "beeftv::nano-banana-3",
			Kind:            "image",
			Parameters:      map[string]string{"size": "2048x2048", "count": "1", "output_format": "SVG"},
			ReferenceImages: 2,
		},
	})
	if probe.calls != 1 || len(probe.got.Targets) != 2 || probe.got.Targets[0].OutputFormat != "svg" || probe.got.Targets[1].OutputFormat != "svg" {
		t.Fatalf("expected outputFormat=svg forwarded to server estimate, got %+v", probe.got)
	}
	if got.Items[0].Amount == nil || *got.Items[0].Amount != 0.628 || !strings.Contains(got.Items[0].Basis, "分层 SVG") {
		t.Fatalf("expected local fallback 1K SVG = 0.628, got %+v", got.Items[0])
	}
	if got.Items[1].Amount == nil || *got.Items[1].Amount != 0.905 {
		t.Fatalf("expected local fallback 2K SVG + 2 refs = 0.905, got %+v", got.Items[1])
	}
}
