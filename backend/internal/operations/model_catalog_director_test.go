package operations

import (
	"encoding/json"
	"strings"
	"testing"

	"infinite-canvas/backend/internal/modelcatalog"
	"infinite-canvas/backend/internal/pricing"
)

type stubDirectorCatalogDomain struct {
	Domain
	catalog *modelcatalog.CatalogResponse
}

func (s stubDirectorCatalogDomain) AgentModelCatalog() (*modelcatalog.CatalogResponse, error) {
	return s.catalog, nil
}

func TestModelCatalogAttachesDirectorGuidanceAndStripsRawPricing(t *testing.T) {
	rate := 0.04
	resp := modelcatalog.NewCatalogResponse(modelcatalog.CatalogSourceSystem, nil, []modelcatalog.PublicChannelCatalog{
		{
			ID:   "beeftv",
			Name: "BeefTV",
			Models: []modelcatalog.PublicChannelModel{
				{
					ID:          "m-img",
					ModelKey:    "seedream-5.5",
					DisplayName: "Seedream 5.5",
					Capability:  "image",
					Pricing:     &pricing.Table{Mode: "per_request", PerRequest: &rate},
					Available:   true,
				},
				{
					ID:          "m-vid",
					ModelKey:    "minimax-h3",
					DisplayName: "MiniMax H3",
					Capability:  "video",
					Pricing:     &pricing.Table{Mode: "per_second", PerSecond: map[string]float64{"480p": 0.25, "768p": 0.61}},
					CapabilityConfig: map[string]any{
						"video": map[string]any{
							"resolutions":   []string{"480p", "768p"},
							"operations":    []string{"i2v", "fl2v"},
							"generateAudio": map[string]any{"supported": true},
						},
					},
					Available: true,
				},
			},
		},
	})
	registry := &Registry{}
	registerModelCatalogOp(registry)
	res, err := registry.ops["model.catalog"].Handler(&Context{Domain: stubDirectorCatalogDomain{catalog: &resp}}, json.RawMessage(`{"capabilities":["image","video"]}`))
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(res)
	if err != nil {
		t.Fatal(err)
	}
	body := string(raw)
	if strings.Contains(body, `"pricing"`) {
		t.Fatalf("model.catalog should strip raw pricing rows, got: %s", body)
	}
	for _, want := range []string{`"directorGuidance"`, `"sampleResolution":"480p"`, `"recommendedSkillId":"beeftv-h3-prompt"`, `"recommendedSkillId":"ai-drama-reference-art"`, `"costTier":"medium"`} {
		if !strings.Contains(body, want) {
			t.Fatalf("expected %s in model.catalog output, got: %s", want, body)
		}
	}
}
