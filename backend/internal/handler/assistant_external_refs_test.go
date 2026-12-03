package handler

import (
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"

	"infinite-canvas/backend/internal/assistantturns"
	"infinite-canvas/backend/internal/canvas"
	"infinite-canvas/backend/internal/database"
	"infinite-canvas/backend/internal/generation"
	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/protocol"
	"infinite-canvas/backend/internal/repository"
)

type fakeExternalRefService struct {
	fakeAssistantRefService
	registry *protocol.Registry
}

func (f fakeExternalRefService) ProtocolRegistry() *protocol.Registry {
	return f.registry
}

func TestNormalizeAssistantReferencesExternalAssetsFailClosed(t *testing.T) {
	enabledAdapter := protocol.UnavailableAdapter{
		Info: protocol.Metadata{
			ID:                      "partner-video",
			Version:                 "1.0.0",
			Enabled:                 true,
			PassthroughMediaSchemes: []string{"qasset"},
		},
	}
	disabledAdapter := protocol.UnavailableAdapter{
		Info: protocol.Metadata{
			ID:                      "disabled-video",
			Version:                 "1.0.0",
			Enabled:                 false,
			UnavailableReason:       "disabled",
			PassthroughMediaSchemes: []string{"dasset"},
		},
	}
	reg, err := protocol.NewRegistry(enabledAdapter, disabledAdapter)
	if err != nil {
		t.Fatalf("new registry: %v", err)
	}
	svc := fakeExternalRefService{registry: reg}

	valid := assistantReference{
		Kind: "external",
		ID:   "external:partner:item-1",
		ExternalAsset: &assistantturns.ExternalAssetRef{
			ID:         "external:partner:item-1",
			Title:      " 夜景参考 ",
			Kind:       "image",
			PreviewURL: "https://cdn.example.com/thumb.png",
			MimeType:   "image/png",
			Width:      1280,
			Height:     720,
			ProviderAsset: generation.ProviderAssetRef{
				URI:        "qasset://partner/item-1",
				Protocols:  []string{"partner-video", "partner-video"},
				Models:     []string{"partner-v1"},
				SourceID:   "partner",
				SourceName: "合作方素材库",
			},
		},
	}
	got, err := normalizeAssistantReferences(svc, "u1", []assistantReference{valid})
	if err != nil {
		t.Fatalf("expected valid external ref to pass: %v", err)
	}
	if len(got) != 1 || got[0].ExternalAsset == nil || got[0].ExternalAsset.Title != "夜景参考" || len(got[0].ExternalAsset.ProviderAsset.Protocols) != 1 {
		t.Fatalf("unexpected sanitized external ref: %+v", got)
	}

	// Built-in asset:// also succeeds without needing plugin declaration.
	builtin := valid
	builtin.ID = "external:ark:item-2"
	builtinCopy := *valid.ExternalAsset
	builtinCopy.ID = builtin.ID
	builtinCopy.ProviderAsset.URI = "asset://ark-123"
	builtin.ExternalAsset = &builtinCopy
	if _, err := normalizeAssistantReferences(svc, "u1", []assistantReference{builtin}); err != nil {
		t.Fatalf("expected built-in asset:// to pass: %v", err)
	}

	// Safe "/" segments inside canonical external IDs are accepted.
	slashed := valid
	slashed.ID = "external:partner:folder/item-1"
	slashedCopy := *valid.ExternalAsset
	slashedCopy.ID = slashed.ID
	slashed.ExternalAsset = &slashedCopy
	if _, err := normalizeAssistantReferences(svc, "u1", []assistantReference{slashed}); err != nil {
		t.Fatalf("expected safe slash external ID to pass: %v", err)
	}

	cases := []struct {
		name string
		ref  assistantReference
	}{
		{
			name: "path traversal slash id rejected",
			ref: assistantReference{
				Kind: "external",
				ID:   "external:partner:../escape",
				ExternalAsset: &assistantturns.ExternalAssetRef{
					ID:            "external:partner:../escape",
					Kind:          "image",
					ProviderAsset: generation.ProviderAssetRef{URI: "qasset://partner/item-1"},
				},
			},
		},
		{
			name: "double slash id rejected",
			ref: assistantReference{
				Kind: "external",
				ID:   "external:partner//item-1",
				ExternalAsset: &assistantturns.ExternalAssetRef{
					ID:            "external:partner//item-1",
					Kind:          "image",
					ProviderAsset: generation.ProviderAssetRef{URI: "qasset://partner/item-1"},
				},
			},
		},
		{
			name: "leading slash id rejected",
			ref: assistantReference{
				Kind: "external",
				ID:   "external:/partner/item-1",
				ExternalAsset: &assistantturns.ExternalAssetRef{
					ID:            "external:/partner/item-1",
					Kind:          "image",
					ProviderAsset: generation.ProviderAssetRef{URI: "qasset://partner/item-1"},
				},
			},
		},
		{
			name: "trailing slash id rejected",
			ref: assistantReference{
				Kind: "external",
				ID:   "external:partner/item-1/",
				ExternalAsset: &assistantturns.ExternalAssetRef{
					ID:            "external:partner/item-1/",
					Kind:          "image",
					ProviderAsset: generation.ProviderAssetRef{URI: "qasset://partner/item-1"},
				},
			},
		},
		{
			name: "missing snapshot",
			ref:  assistantReference{Kind: "external", ID: "external:partner:item-1"},
		},
		{
			name: "id format missing external prefix",
			ref: assistantReference{
				Kind: "external",
				ID:   "partner:item-1",
				ExternalAsset: &assistantturns.ExternalAssetRef{
					ID:            "partner:item-1",
					Kind:          "image",
					ProviderAsset: generation.ProviderAssetRef{URI: "qasset://partner/item-1"},
				},
			},
		},
		{
			name: "id mismatch",
			ref: assistantReference{
				Kind: "external",
				ID:   "external:partner:item-1",
				ExternalAsset: &assistantturns.ExternalAssetRef{
					ID:            "external:partner:other",
					Kind:          "image",
					ProviderAsset: generation.ProviderAssetRef{URI: "qasset://partner/item-1"},
				},
			},
		},
		{
			name: "unknown scheme rejected",
			ref: assistantReference{
				Kind: "external",
				ID:   "external:evil:item-1",
				ExternalAsset: &assistantturns.ExternalAssetRef{
					ID:            "external:evil:item-1",
					Kind:          "image",
					ProviderAsset: generation.ProviderAssetRef{URI: "evil://payload"},
				},
			},
		},
		{
			name: "disabled plugin scheme rejected",
			ref: assistantReference{
				Kind: "external",
				ID:   "external:disabled:item-1",
				ExternalAsset: &assistantturns.ExternalAssetRef{
					ID:            "external:disabled:item-1",
					Kind:          "video",
					ProviderAsset: generation.ProviderAssetRef{URI: "dasset://disabled/1"},
				},
			},
		},
		{
			name: "http uri rejected as providerAsset",
			ref: assistantReference{
				Kind: "external",
				ID:   "external:partner:http",
				ExternalAsset: &assistantturns.ExternalAssetRef{
					ID:            "external:partner:http",
					Kind:          "image",
					ProviderAsset: generation.ProviderAssetRef{URI: "https://example.com/a.png"},
				},
			},
		},
		{
			name: "invalid kind",
			ref: assistantReference{
				Kind: "external",
				ID:   "external:partner:text",
				ExternalAsset: &assistantturns.ExternalAssetRef{
					ID:            "external:partner:text",
					Kind:          "text",
					ProviderAsset: generation.ProviderAssetRef{URI: "qasset://partner/text"},
				},
			},
		},
		{
			name: "unsafe preview url",
			ref: assistantReference{
				Kind: "external",
				ID:   "external:partner:xss",
				ExternalAsset: &assistantturns.ExternalAssetRef{
					ID:            "external:partner:xss",
					Kind:          "image",
					PreviewURL:    "javascript:alert(1)",
					ProviderAsset: generation.ProviderAssetRef{URI: "qasset://partner/xss"},
				},
			},
		},
		{
			name: "title over 200 runes",
			ref: assistantReference{
				Kind: "external",
				ID:   "external:partner:long",
				ExternalAsset: &assistantturns.ExternalAssetRef{
					ID:            "external:partner:long",
					Title:         strings.Repeat("汉", 201),
					Kind:          "image",
					ProviderAsset: generation.ProviderAssetRef{URI: "qasset://partner/long"},
				},
			},
		},
		{
			name: "protocols over 32 items",
			ref: assistantReference{
				Kind: "external",
				ID:   "external:partner:many",
				ExternalAsset: &assistantturns.ExternalAssetRef{
					ID:   "external:partner:many",
					Kind: "image",
					ProviderAsset: generation.ProviderAssetRef{
						URI: "qasset://partner/many",
						Protocols: func() []string {
							out := make([]string, 33)
							for i := range out {
								out[i] = "proto-" + strings.Repeat("a", i+1)
							}
							return out
						}(),
					},
				},
			},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := normalizeAssistantReferences(svc, "u1", []assistantReference{tc.ref}); err == nil {
				t.Fatalf("expected %s to fail closed", tc.name)
			}
		})
	}
}

func TestAssistantTurnsExternalAssetsPersistAcrossSessionTurns(t *testing.T) {
	dir := t.TempDir()
	db, err := gorm.Open(sqlite.Open(filepath.Join(dir, "turns.db")), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, _ := db.DB()
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := database.MigrateLocalSchema(db); err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.Workspace{ID: "local", Name: "本地工作区"}).Error; err != nil {
		t.Fatal(err)
	}
	repo := repository.New(db)
	canv := canvas.New(repo, nil)
	if _, err := canv.UpsertUserCanvasProject("local", []byte(`{"id":"c1","title":"t","revision":0,"nodes":[],"connections":[]}`)); err != nil {
		t.Fatal(err)
	}
	turns := assistantturns.New(assistantturns.NewStore(repo), testTurnCanvasFactory{svc: canv}, filepath.Join(dir, "turns"))

	ext1 := assistantturns.ExternalAssetRef{
		ID:    "external:partner:folder/item-1",
		Title: "镜头参考1",
		Kind:  "image",
		ProviderAsset: generation.ProviderAssetRef{
			URI:       "asset://ark-1",
			Protocols: []string{"volcengine-ark-video"},
			Models:    []string{"doubao-seedance-2-0"},
		},
	}
	sessionID := "durable:11111111-2222-3333-4444-555555555555"
	turn1 := "1111111111111111"
	if _, err := turns.Begin("local", "c1", turn1, assistantturns.Input{ExternalAssets: []assistantturns.ExternalAssetRef{ext1}}); err != nil {
		t.Fatalf("Begin turn1: %v", err)
	}
	// Duplicate idempotent Begin with identical external assets must replay cleanly via recordFromModel.
	if _, err := turns.Begin("local", "c1", turn1, assistantturns.Input{ExternalAssets: []assistantturns.ExternalAssetRef{ext1}}); err != nil {
		t.Fatalf("idempotent Begin replay with external assets failed: %v", err)
	}
	// Conflicting Begin replay with altered external assets must fail with turn_id_conflict.
	tamperedBegin := ext1
	tamperedBegin.ProviderAsset.URI = "asset://ark-different"
	if _, err := turns.Begin("local", "c1", turn1, assistantturns.Input{ExternalAssets: []assistantturns.ExternalAssetRef{tamperedBegin}}); err == nil {
		t.Fatal("expected conflicting Begin replay with changed external asset URI to fail")
	}
	if err := turns.BindDurableSession("local", turn1, sessionID, false); err != nil {
		t.Fatalf("BindDurableSession turn1: %v", err)
	}
	// Extend with a second external asset, and verify conflicting URI / kind / protocols / models on ext1 fail.
	ext2 := assistantturns.ExternalAssetRef{
		ID:            "external:partner:item-2",
		Title:         "镜头参考2",
		Kind:          "video",
		ProviderAsset: generation.ProviderAssetRef{URI: "asset://ark-2"},
	}
	if err := turns.Extend("local", "c1", turn1, assistantturns.Input{ExternalAssets: []assistantturns.ExternalAssetRef{ext2}}); err != nil {
		t.Fatalf("Extend turn1: %v", err)
	}
	for _, mutate := range []struct {
		name string
		fn   func(*assistantturns.ExternalAssetRef)
	}{
		{"uri", func(r *assistantturns.ExternalAssetRef) { r.ProviderAsset.URI = "asset://ark-tampered" }},
		{"kind", func(r *assistantturns.ExternalAssetRef) { r.Kind = "video" }},
		{"protocols", func(r *assistantturns.ExternalAssetRef) { r.ProviderAsset.Protocols = []string{"other-proto"} }},
		{"models", func(r *assistantturns.ExternalAssetRef) { r.ProviderAsset.Models = []string{"other-model"} }},
	} {
		conflict := ext1
		mutate.fn(&conflict)
		if err := turns.Extend("local", "c1", turn1, assistantturns.Input{ExternalAssets: []assistantturns.ExternalAssetRef{conflict}}); err == nil {
			t.Fatalf("expected conflicting %s replacement during Extend to be rejected", mutate.name)
		}
	}
	if err := turns.Finalize(turn1); err != nil {
		t.Fatalf("Finalize turn1: %v", err)
	}

	// No fake AgentOpRecord sidecar rows should exist; external assets live on assistant_turns.
	var sidecarCount int64
	if err := db.Model(&model.AgentOpRecord{}).Where("op = ?", "assistant.turn.external_assets").Count(&sidecarCount).Error; err != nil {
		t.Fatal(err)
	}
	if sidecarCount != 0 {
		t.Fatalf("expected zero AgentOpRecord sidecar rows, got %d", sidecarCount)
	}

	// Turn 2 in the same Durable session & canvas inherits turn 1's verified external assets.
	turn2 := "2222222222222222"
	if _, err := turns.Begin("local", "c1", turn2, assistantturns.Input{}); err != nil {
		t.Fatalf("Begin turn2: %v", err)
	}
	if err := turns.BindDurableSession("local", turn2, sessionID, false); err != nil {
		t.Fatalf("BindDurableSession turn2: %v", err)
	}
	scope, ok, err := turns.ScopeForHost("local", turn2)
	if err != nil || !ok {
		t.Fatalf("ScopeForHost turn2: ok=%v err=%v", ok, err)
	}
	if len(scope.ExternalAssets) != 2 {
		t.Fatalf("expected 2 inherited external assets, got %+v", scope.ExternalAssets)
	}

	// Canvas isolation: a turn on canvas c2 with the same durable_session_id must NOT inherit c1's external assets.
	if _, err := canv.UpsertUserCanvasProject("local", []byte(`{"id":"c2","title":"t2","revision":0,"nodes":[],"connections":[]}`)); err != nil {
		t.Fatal(err)
	}
	turnOtherCanvas := "3333333333333333"
	if _, err := turns.Begin("local", "c2", turnOtherCanvas, assistantturns.Input{}); err != nil {
		t.Fatalf("Begin turnOtherCanvas: %v", err)
	}
	if err := turns.BindDurableSession("local", turnOtherCanvas, sessionID, false); err != nil {
		t.Fatalf("BindDurableSession turnOtherCanvas: %v", err)
	}
	otherScope, ok, err := turns.ScopeForHost("local", turnOtherCanvas)
	if err != nil || !ok {
		t.Fatalf("ScopeForHost turnOtherCanvas: ok=%v err=%v", ok, err)
	}
	if len(otherScope.ExternalAssets) != 0 {
		t.Fatalf("expected canvas isolation to keep c2 external assets empty, got %+v", otherScope.ExternalAssets)
	}

	// Pruning / deleting turn1 removes its external assets cleanly with no orphan sidecar state.
	if err := db.Where("turn_id = ?", turn1).Delete(&model.AssistantTurn{}).Error; err != nil {
		t.Fatal(err)
	}
	afterPrune, err := assistantturns.LoadTurnExternalAssets(db, "local", turn2)
	if err != nil {
		t.Fatalf("LoadTurnExternalAssets after prune: %v", err)
	}
	if len(afterPrune) != 0 {
		t.Fatalf("expected pruned turn1 external assets to disappear automatically, got %+v", afterPrune)
	}
}

type testTurnCanvasFactory struct{ svc *canvas.Service }

func (f testTurnCanvasFactory) BoundTo(tx *gorm.DB) assistantturns.CanvasSession {
	s := f.svc
	if tx != nil {
		s = f.svc.WithRepository(repository.New(tx))
	}
	return testTurnCanvasSession{svc: s}
}

type testTurnCanvasSession struct{ svc *canvas.Service }

func (s testTurnCanvasSession) UserCanvasProject(userID, canvasID string) (json.RawMessage, error) {
	return s.svc.UserCanvasProject(userID, canvasID)
}

func (s testTurnCanvasSession) UpsertUserCanvasProject(userID string, raw json.RawMessage) (int64, error) {
	sum, err := s.svc.UpsertUserCanvasProject(userID, raw)
	return sum.Revision, err
}
