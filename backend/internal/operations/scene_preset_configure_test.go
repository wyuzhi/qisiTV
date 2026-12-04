package operations

import (
	"encoding/json"
	"strings"
	"testing"

	"infinite-canvas/backend/internal/modelcatalog"
)

func scenePresetCatalog() *modelcatalog.CatalogResponse {
	declared := true
	response := modelcatalog.NewCatalogResponse(modelcatalog.CatalogSourceSystem, nil, []modelcatalog.PublicChannelCatalog{
		{
			ID: "beeftv",
			Models: []modelcatalog.PublicChannelModel{
				{
					ID:                 "minimax-h3-beeftv",
					ModelKey:           "minimax-h3-beeftv",
					Capability:         "video",
					CapabilityDeclared: &declared,
					CapabilityConfig: map[string]any{
						"video": map[string]any{
							"resolutions":       []any{"768p"},
							"defaultResolution": "768p",
							"operations":        []any{"text_to_video"},
							"defaultOperation":  "text_to_video",
							"scenePresets": []any{
								map[string]any{"id": "auto", "label": "智能匹配", "shortLabel": "智能增强"},
								map[string]any{"id": "weapon", "label": "兵器武侠"},
							},
						},
					},
				},
				{
					ID:                 "plain-video",
					ModelKey:           "plain-video",
					Capability:         "video",
					CapabilityDeclared: &declared,
					CapabilityConfig: map[string]any{
						"video": map[string]any{
							"resolutions":       []any{"768p"},
							"defaultResolution": "768p",
							"operations":        []any{"text_to_video"},
							"defaultOperation":  "text_to_video",
						},
					},
				},
			},
		},
	})
	return &response
}

func TestScenePresetConfigureValidationAndProposalSanitization(t *testing.T) {
	newProbe := func(modelKey string, extraMeta map[string]any) *configureCatalogProbe {
		meta := map[string]any{"model": modelKey, "prompt": "竹林剑客对决"}
		for k, v := range extraMeta {
			meta[k] = v
		}
		probe := &configureCatalogProbe{
			configureProbe: &configureProbe{
				proposeProbe: proposeProbe{
					doc: proposeCanvas(t, []map[string]any{{"id": "n", "type": "video", "title": "镜头 1", "metadata": meta}}),
				},
			},
			catalog: scenePresetCatalog(),
		}
		probe.resolve = func(kind, selected string) (AssistantGenerationModel, error) {
			switch selected {
			case "minimax-h3-beeftv", "beeftv::minimax-h3-beeftv":
				return AssistantGenerationModel{Display: "H3", ModelKey: "beeftv::minimax-h3-beeftv", Revision: 1}, nil
			case "plain-video", "beeftv::plain-video":
				return AssistantGenerationModel{Display: "Plain", ModelKey: "beeftv::plain-video", Revision: 1}, nil
			default:
				t.Fatalf("unexpected model lookup kind=%s selected=%s", kind, selected)
				return AssistantGenerationModel{}, nil
			}
		}
		return probe
	}

	// Normalizes mixed-case/whitespace preset and exposes it in proposal.
	p := newProbe("beeftv::minimax-h3-beeftv", nil)
	raw, _ := json.Marshal(map[string]any{"canvasId": "c1", "nodeId": "n", "kind": "video", "expectedRevision": 4, "patch": map[string]any{"videoScenePreset": " WEAPON "}})
	res, err := opCanvasNodeConfigure(&Context{UserID: "owner", Domain: p}, raw)
	if err != nil {
		t.Fatalf("configure valid preset: %v", err)
	}
	meta := res.(map[string]any)["node"].(map[string]any)["metadata"].(map[string]any)
	if meta["videoScenePreset"] != "weapon" {
		t.Fatalf("expected normalized weapon, got %#v", meta["videoScenePreset"])
	}
	proposal, err := opCanvasGenerationPropose(&Context{UserID: "owner", Domain: p}, json.RawMessage(`{"canvasId":"c1","nodeIds":["n"],"kind":"video"}`))
	if err != nil {
		t.Fatalf("propose valid preset: %v", err)
	}
	params := proposal.(map[string]any)["targets"].([]map[string]any)[0]["parameters"].(map[string]string)
	if params["videoScenePreset"] != "weapon" {
		t.Fatalf("expected proposal parameters.videoScenePreset=weapon, got %#v", params)
	}

	// Setting "none" succeeds and is omitted from proposal parameters.
	raw, _ = json.Marshal(map[string]any{"canvasId": "c1", "nodeId": "n", "kind": "video", "expectedRevision": 5, "patch": map[string]any{"videoScenePreset": " NONE "}})
	if _, err := opCanvasNodeConfigure(&Context{UserID: "owner", Domain: p}, raw); err != nil {
		t.Fatalf("configure none: %v", err)
	}
	proposalNone, err := opCanvasGenerationPropose(&Context{UserID: "owner", Domain: p}, json.RawMessage(`{"canvasId":"c1","nodeIds":["n"],"kind":"video"}`))
	if err != nil {
		t.Fatalf("propose none: %v", err)
	}
	paramsNone := proposalNone.(map[string]any)["targets"].([]map[string]any)[0]["parameters"].(map[string]string)
	if _, exists := paramsNone["videoScenePreset"]; exists {
		t.Fatalf("expected videoScenePreset omitted for none, got %#v", paramsNone)
	}

	// Unknown preset ID on H3 is rejected with valid IDs listed.
	badID := newProbe("beeftv::minimax-h3-beeftv", nil)
	raw, _ = json.Marshal(map[string]any{"canvasId": "c1", "nodeId": "n", "kind": "video", "expectedRevision": 4, "patch": map[string]any{"videoScenePreset": "anime2d"}})
	if _, err := opCanvasNodeConfigure(&Context{UserID: "owner", Domain: badID}, raw); err == nil {
		t.Fatal("expected unsupported preset ID rejected")
	} else if !strings.Contains(err.Error(), "weapon") || !strings.Contains(err.Error(), "none") {
		t.Fatalf("expected error to list allowed presets, got %v", err)
	}

	// Non-default preset on model without scenePresets is rejected.
	unsupportedModel := newProbe("beeftv::plain-video", nil)
	raw, _ = json.Marshal(map[string]any{"canvasId": "c1", "nodeId": "n", "kind": "video", "expectedRevision": 4, "patch": map[string]any{"videoScenePreset": "weapon"}})
	if _, err := opCanvasNodeConfigure(&Context{UserID: "owner", Domain: unsupportedModel}, raw); err == nil {
		t.Fatal("expected model without scenePresets to reject videoScenePreset")
	} else if AsError(err).Reason != "invalid_parameter" {
		t.Fatalf("expected invalid_parameter, got %v", err)
	}

	// Stale preset stored on a node switched to plain-video is stripped by both propose and reconcileCanvasVideoTarget.
	stale := newProbe("beeftv::plain-video", map[string]any{"videoScenePreset": "weapon"})
	proposalStale, err := opCanvasGenerationPropose(&Context{UserID: "owner", Domain: stale}, json.RawMessage(`{"canvasId":"c1","nodeIds":["n"],"kind":"video"}`))
	if err != nil {
		t.Fatalf("propose stale: %v", err)
	}
	paramsStale := proposalStale.(map[string]any)["targets"].([]map[string]any)[0]["parameters"].(map[string]string)
	if _, exists := paramsStale["videoScenePreset"]; exists {
		t.Fatalf("expected stale videoScenePreset omitted on unsupported model proposal, got %#v", paramsStale)
	}

	reconcileParams := map[string]string{"videoScenePreset": "weapon"}
	reconcileMeta := map[string]any{"videoScenePreset": "weapon"}
	gotMeta, err := reconcileCanvasVideoTarget(stale, "beeftv::plain-video", nil, nil, generationDependencyGraph{}, map[string]any{}, reconcileParams, reconcileMeta)
	if err != nil {
		t.Fatalf("reconcileCanvasVideoTarget: %v", err)
	}
	if _, exists := reconcileParams["videoScenePreset"]; exists {
		t.Fatalf("expected reconcileCanvasVideoTarget to strip unsupported preset from parameters: %#v", reconcileParams)
	}
	if _, exists := gotMeta["videoScenePreset"]; exists {
		t.Fatalf("expected reconcileCanvasVideoTarget to strip unsupported preset from metadata: %#v", gotMeta)
	}

	// Switching model via canvas.node.configure without explicit videoScenePreset resets any existing preset to "none".
	modelSwitch := newProbe("beeftv::minimax-h3-beeftv", map[string]any{"videoScenePreset": "weapon"})
	raw, _ = json.Marshal(map[string]any{"canvasId": "c1", "nodeId": "n", "kind": "video", "expectedRevision": 4, "patch": map[string]any{"model": "plain-video"}})
	switchRes, err := opCanvasNodeConfigure(&Context{UserID: "owner", Domain: modelSwitch}, raw)
	if err != nil {
		t.Fatalf("configure model switch: %v", err)
	}
	switchMeta := switchRes.(map[string]any)["node"].(map[string]any)["metadata"].(map[string]any)
	if switchMeta["videoScenePreset"] != "none" {
		t.Fatalf("expected model switch to reset videoScenePreset to none, got %#v", switchMeta["videoScenePreset"])
	}
}
