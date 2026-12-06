package operations_test

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
	"testing"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"

	"infinite-canvas/backend/internal/agentops"
	"infinite-canvas/backend/internal/assistantturns"
	"infinite-canvas/backend/internal/canvas"
	"infinite-canvas/backend/internal/database"
	"infinite-canvas/backend/internal/generation"
	"infinite-canvas/backend/internal/kernel"
	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/modelcatalog"
	"infinite-canvas/backend/internal/operations"
	"infinite-canvas/backend/internal/protocol"
	localtask "infinite-canvas/backend/internal/task"
	"infinite-canvas/backend/internal/taskbinding"
)

type externalAssetTestDomain struct {
	doc      map[string]any
	catalog  *modelcatalog.CatalogResponse
	registry *protocol.Registry
	commitFn func(doc json.RawMessage) (canvas.UserDataSummary, error)
}

func (d *externalAssetTestDomain) UserCanvasProject(userID, id string) (json.RawMessage, error) {
	return json.Marshal(d.doc)
}
func (d *externalAssetTestDomain) UserCanvasProjectsPage(string, int, int, string, string, string) (canvas.CanvasLibraryPage, error) {
	return canvas.CanvasLibraryPage{}, nil
}
func (d *externalAssetTestDomain) UserAssetsPage(string, int, int, canvas.UserAssetPageFilter) (canvas.UserAssetPage, error) {
	return canvas.UserAssetPage{}, nil
}
func (d *externalAssetTestDomain) UserAsset(string, string) (json.RawMessage, error) {
	return nil, nil
}
func (d *externalAssetTestDomain) Task(string, string) (*model.Task, error) { return nil, nil }
func (d *externalAssetTestDomain) ResolveAssistantGenerationModel(kind, selectedModel string) (operations.AssistantGenerationModel, error) {
	key := selectedModel
	if key == "" {
		key = "ark::doubao-seedance-2-0"
	}
	return operations.AssistantGenerationModel{Display: key, ModelKey: key, Revision: 1}, nil
}
func (d *externalAssetTestDomain) CreateUserCanvasNodes(string, string, []canvas.NodeDraft, int64) (canvas.UserDataSummary, []canvas.CreatedNode, error) {
	return canvas.UserDataSummary{}, nil, nil
}
func (d *externalAssetTestDomain) PrepareUserCanvasStoryboard(string, string, string, canvas.StoryboardPreparation, int64) (canvas.UserDataSummary, canvas.StoryboardPreparationResult, error) {
	return canvas.UserDataSummary{}, canvas.StoryboardPreparationResult{}, nil
}
func (d *externalAssetTestDomain) UpdateUserCanvasNodeFields(string, string, string, map[string]any, int64) (canvas.UserDataSummary, error) {
	return canvas.UserDataSummary{}, nil
}
func (d *externalAssetTestDomain) AppendUserCanvasStoryboardRows(string, string, string, []canvas.StoryboardRowDraft, int64) (canvas.UserDataSummary, []canvas.StoryboardRowIdentity, error) {
	return canvas.UserDataSummary{}, nil, nil
}
func (d *externalAssetTestDomain) UpdateUserCanvasStoryboardRows(string, string, string, []canvas.StoryboardRowPatch, int64) (canvas.UserDataSummary, canvas.StoryboardRowUpdate, error) {
	return canvas.UserDataSummary{}, canvas.StoryboardRowUpdate{}, nil
}
func (d *externalAssetTestDomain) RemoveUserCanvasStoryboardRows(string, string, string, []string, int64) (canvas.UserDataSummary, int, error) {
	return canvas.UserDataSummary{}, 0, nil
}
func (d *externalAssetTestDomain) ConnectUserCanvasNodesAtRevision(string, string, string, string, int64) (canvas.UserDataSummary, error) {
	return canvas.UserDataSummary{}, nil
}
func (d *externalAssetTestDomain) CommitUserCanvasDocument(_ string, _ string, expectedRevision int64, raw json.RawMessage) (canvas.UserDataSummary, json.RawMessage, error) {
	if d.commitFn != nil {
		sum, err := d.commitFn(raw)
		return sum, raw, err
	}
	_ = json.Unmarshal(raw, &d.doc)
	d.doc["revision"] = float64(expectedRevision + 1)
	return canvas.UserDataSummary{Revision: expectedRevision + 1}, raw, nil
}
func (d *externalAssetTestDomain) PatchUserCanvasDocument(string, string, canvas.DocumentPatch) (canvas.DocumentPatchResult, error) {
	return canvas.DocumentPatchResult{}, nil
}
func (d *externalAssetTestDomain) WorkspaceTask(string, string) (*model.Task, error) {
	return nil, nil
}
func (d *externalAssetTestDomain) GenerationOutputs(string) ([]localtask.CanonicalOutput, error) {
	return nil, nil
}
func (d *externalAssetTestDomain) OwnedReadyResource(string, string) (*model.Resource, error) {
	return nil, nil
}
func (d *externalAssetTestDomain) OwnedAsset(string, string) (*model.Asset, error) { return nil, nil }
func (d *externalAssetTestDomain) BindExistingCanvasNode(string, canvas.TaskOutputBind) (canvas.TaskOutputBindResult, error) {
	return canvas.TaskOutputBindResult{}, nil
}
func (d *externalAssetTestDomain) UserConversation(string, string) (taskbinding.ConversationView, error) {
	return taskbinding.ConversationView{}, nil
}
func (d *externalAssetTestDomain) AttachConversationMessage(string, taskbinding.MessageAttachInput) (taskbinding.ConversationView, error) {
	return taskbinding.ConversationView{}, nil
}
func (d *externalAssetTestDomain) AgentModelCatalog() (*modelcatalog.CatalogResponse, error) {
	return d.catalog, nil
}
func (d *externalAssetTestDomain) ProtocolRegistry() *protocol.Registry {
	return d.registry
}

func boolPtr(v bool) *bool { return &v }

func makeExternalAssetCatalog() *modelcatalog.CatalogResponse {
	return &modelcatalog.CatalogResponse{
		Channels: []modelcatalog.PublicChannelCatalog{
			{
				ID: "beeftv",
				Models: []modelcatalog.PublicChannelModel{
					{
						ID:            "seedance-2.0",
						ModelKey:      "seedance-2.0",
						Capability:    "video",
						Protocol:      "seedance-videos-compatible",
						ManagedBeefTV: boolPtr(true),
					},
				},
			},
			{
				ID: "ark",
				Models: []modelcatalog.PublicChannelModel{
					{
						ID:            "doubao-seedance-2-0",
						ModelKey:      "doubao-seedance-2-0",
						Capability:    "video",
						Protocol:      "volcengine-ark-video",
						ManagedBeefTV: boolPtr(false),
					},
				},
			},
			{
				ID: "partner",
				Models: []modelcatalog.PublicChannelModel{
					{
						ID:            "partner-video-v1",
						ModelKey:      "partner-video-v1",
						Capability:    "video",
						Protocol:      "partner-video",
						ManagedBeefTV: boolPtr(false),
					},
				},
			},
		},
	}
}

func makePartnerRegistry(t *testing.T, enabled bool) *protocol.Registry {
	t.Helper()
	adapter := protocol.UnavailableAdapter{
		Info: protocol.Metadata{
			ID:                      "partner-video",
			Version:                 "1.0.0",
			Enabled:                 enabled,
			UnavailableReason:       map[bool]string{true: "", false: "disabled"}[enabled],
			PassthroughMediaSchemes: []string{"qasset"},
		},
	}
	reg, err := protocol.NewRegistry(adapter)
	if err != nil {
		t.Fatalf("new registry: %v", err)
	}
	return reg
}

func TestGenerationTargetsExternalAssetsPassthroughAndFailClosed(t *testing.T) {
	catalog := makeExternalAssetCatalog()
	reg := makePartnerRegistry(t, true)

	extRef := assistantturns.ExternalAssetRef{
		ID:         "external:partner:clip-1",
		Title:      "外部参考视频",
		Kind:       "video",
		PreviewURL: "https://cdn.example.com/thumb.jpg",
		MimeType:   "video/mp4",
		DurationMs: 4000,
		ProviderAsset: generation.ProviderAssetRef{
			URI:        "qasset://partner/clip-1",
			Protocols:  []string{"partner-video"},
			Models:     []string{"partner-video-v1"},
			SourceID:   "partner",
			SourceName: "合作方素材库",
		},
	}
	scope := &agentops.AssistantScope{
		CanvasID: "c1",
		ExternalAssets: map[string]assistantturns.ExternalAssetRef{
			extRef.ID: extRef,
		},
	}

	// 1. Valid inline @[external:...] resolved from scope passes on compatible partner protocol.
	doc := map[string]any{
		"id":       "c1",
		"revision": float64(1),
		"nodes": []any{
			map[string]any{
				"id":   "vid-1",
				"type": "video",
				"metadata": map[string]any{
					"model":  "partner::partner-video-v1",
					"prompt": "参考 @[external:partner:clip-1] 运镜拍一段夜景",
				},
			},
		},
		"connections": []any{},
	}
	dom := &externalAssetTestDomain{doc: doc, catalog: catalog, registry: reg}
	targets, err := operations.GenerationTargetsForUser(dom, "", doc, []string{"vid-1"}, scope)
	if err != nil {
		t.Fatalf("expected valid partner external asset to pass: %v", err)
	}
	if len(targets) != 1 || len(targets[0].ExternalAssets) != 1 {
		t.Fatalf("expected 1 target with 1 external asset, got %+v", targets)
	}
	if targets[0].ExternalAssets[0].ProviderAsset.URI != "qasset://partner/clip-1" {
		t.Fatalf("unexpected frozen URI: %+v", targets[0].ExternalAssets[0])
	}

	// 2. Managed BeefTV channel rejects external asset URI immediately at preflight.
	beeftvDoc := map[string]any{
		"id":       "c1",
		"revision": float64(1),
		"nodes": []any{
			map[string]any{
				"id":   "ref-img",
				"type": "image",
				"metadata": map[string]any{
					"status": "success",
					"providerAsset": map[string]any{
						"uri": "asset://ark-portrait-1",
					},
				},
			},
			map[string]any{
				"id":   "vid-managed",
				"type": "video",
				"metadata": map[string]any{
					"model":  "beeftv::seedance-2.0",
					"prompt": "让 @图片1 走过雨夜街头",
				},
			},
		},
		"connections": []any{
			map[string]any{"id": "e1", "fromNodeId": "ref-img", "toNodeId": "vid-managed"},
		},
	}
	if _, err := operations.GenerationTargetsForUser(dom, "", beeftvDoc, []string{"vid-managed"}, scope); err == nil {
		t.Fatal("expected managed BeefTV channel to reject providerAsset-backed reference node")
	}

	// 3. Disabled plugin rejects qasset:// URI (fail-closed!).
	disabledDom := &externalAssetTestDomain{doc: doc, catalog: catalog, registry: makePartnerRegistry(t, false)}
	if _, err := operations.GenerationTargetsForUser(disabledDom, "", doc, []string{"vid-1"}, scope); err == nil {
		t.Fatal("expected disabled plugin protocol to reject qasset:// URI")
	}

	// 4. Cross-vendor mismatch (partner-only qasset on volcengine-ark-video) is rejected.
	arkDoc := map[string]any{
		"id":       "c1",
		"revision": float64(1),
		"nodes": []any{
			map[string]any{
				"id":   "vid-ark",
				"type": "video",
				"metadata": map[string]any{
					"model":  "ark::doubao-seedance-2-0",
					"prompt": "参考 @[external:partner:clip-1] 运镜",
				},
			},
		},
		"connections": []any{},
	}
	if _, err := operations.GenerationTargetsForUser(dom, "", arkDoc, []string{"vid-ark"}, scope); err == nil {
		t.Fatal("expected cross-vendor protocol mismatch to fail closed")
	}

	// 5. Unresolved @[external:unknown:99] fails closed!
	unresolvedDoc := map[string]any{
		"id":       "c1",
		"revision": float64(1),
		"nodes": []any{
			map[string]any{
				"id":   "vid-missing",
				"type": "video",
				"metadata": map[string]any{
					"model":  "ark::doubao-seedance-2-0",
					"prompt": "参考 @[external:unknown:99] 运镜",
				},
			},
		},
		"connections": []any{},
	}
	if _, err := operations.GenerationTargetsForUser(dom, "", unresolvedDoc, []string{"vid-missing"}, scope); err == nil || !strings.Contains(err.Error(), "外部素材") {
		t.Fatalf("expected unresolved external token error, got: %v", err)
	}
}

func TestProductionTargetHashFreezesExternalAssets(t *testing.T) {
	base := operations.GenerationTarget{
		NodeID:   "vid-1",
		Title:    "镜头1",
		Kind:     "video",
		ModelKey: "partner::partner-video-v1",
		Prompt:   "参考 @[external:partner:clip-1]",
		ExternalAssets: []operations.ExternalAssetTargetRef{{
			ID:   "external:partner:clip-1",
			Kind: "video",
			ProviderAsset: generation.ProviderAssetRef{
				URI:       "qasset://partner/clip-1",
				Protocols: []string{"partner-video", "other-proto"},
			},
		}},
	}
	reorderedProtocols := base
	reorderedProtocols.ExternalAssets = []operations.ExternalAssetTargetRef{{
		ID:   "external:partner:clip-1",
		Kind: "video",
		ProviderAsset: generation.ProviderAssetRef{
			URI:       "qasset://partner/clip-1",
			Protocols: []string{"other-proto", "partner-video"},
		},
	}}
	if !operations.GenerationTargetEqual(base, reorderedProtocols) {
		t.Fatal("reordered protocols should compare equal after canonicalization")
	}
	if operations.ProductionTargetHash(base) != operations.ProductionTargetHash(reorderedProtocols) {
		t.Fatal("canonicalized external assets must produce identical hash")
	}

	tampered := base
	tampered.ExternalAssets = []operations.ExternalAssetTargetRef{{
		ID:   "external:partner:clip-1",
		Kind: "video",
		ProviderAsset: generation.ProviderAssetRef{
			URI:       "qasset://partner/clip-2",
			Protocols: []string{"partner-video", "other-proto"},
		},
	}}
	if operations.GenerationTargetEqual(base, tampered) {
		t.Fatal("changed external asset URI must not compare equal")
	}
	if operations.ProductionTargetHash(base) == operations.ProductionTargetHash(tampered) {
		t.Fatal("changed external asset URI must change ProductionTargetHash")
	}
}

func TestCanvasNodeBindExternalAssetFailClosedAndDigest(t *testing.T) {
	doc := map[string]any{
		"id":       "c1",
		"title":    "外部素材画布",
		"revision": float64(2),
		"nodes": []any{
			map[string]any{
				"id":       "img-1",
				"type":     "image",
				"title":    "参考人物",
				"metadata": map[string]any{"storageKey": "resource:old-local"},
			},
		},
		"connections": []any{},
	}
	dom := &externalAssetTestDomain{doc: doc, catalog: makeExternalAssetCatalog(), registry: makePartnerRegistry(t, true)}
	reg := operations.NewRegistry(nil, nil)
	operations.RegisterDefaultOps(reg)

	verifiedExt := assistantturns.ExternalAssetRef{
		ID:         "external:partner:char-1",
		Title:      "主角设定",
		Kind:       "image",
		PreviewURL: "https://cdn.example.com/char-thumb.jpg",
		MimeType:   "image/png",
		Width:      1024,
		Height:     1536,
		ProviderAsset: generation.ProviderAssetRef{
			URI:        "qasset://partner/char-1",
			Protocols:  []string{"partner-video"},
			SourceID:   "partner",
			SourceName: "合作方素材库",
		},
	}

	db, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "ops.db")), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, _ := db.DB()
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := db.AutoMigrate(&model.AgentOpRecord{}); err != nil {
		t.Fatal(err)
	}
	binder := stubBinder{dom: dom}
	reg = operations.NewRegistry(binder, operations.NewStore(db))
	operations.RegisterDefaultOps(reg)

	scope := &agentops.AssistantScope{
		CanvasID:       "c1",
		PermissionMode: assistantturns.PermissionCanvas,
		ExternalAssets: map[string]assistantturns.ExternalAssetRef{verifiedExt.ID: verifiedExt},
	}

	// 1. Forged raw providerAsset field is rejected by schema (additionalProperties: false).
	rawForged, _ := json.Marshal(map[string]any{
		"canvasId":         "c1",
		"nodeId":           "img-1",
		"externalAssetId":  verifiedExt.ID,
		"providerAsset":    map[string]any{"uri": "qasset://evil/hack"},
		"expectedRevision": 2,
	})
	if _, err := reg.Execute(operations.Request{
		OpID:   "op-bind-forged",
		UserID: "u1",
		Op:     "canvas.node.bind_asset",
		Caller: operations.AssistantCaller(scope, false),
		Params: rawForged,
	}); err == nil {
		t.Fatal("expected raw providerAsset in canvas.node.bind_asset args to be rejected")
	}

	// 2. Unverified externalAssetId not in AssistantScope is rejected (fail-closed!).
	rawUnauth, _ := json.Marshal(map[string]any{
		"canvasId":         "c1",
		"nodeId":           "img-1",
		"externalAssetId":  "external:partner:unverified-99",
		"expectedRevision": 2,
	})
	if _, err := reg.Execute(operations.Request{
		OpID:   "op-bind-unauth",
		UserID: "u1",
		Op:     "canvas.node.bind_asset",
		Caller: operations.AssistantCaller(scope, false),
		Params: rawUnauth,
	}); err == nil || !strings.Contains(err.Error(), "未在本次对话中验证") {
		t.Fatalf("expected unauthorized externalAssetId error, got: %v", err)
	}

	// 3. Valid externalAssetId from AssistantScope binds cleanly and clears storageKey.
	rawOK, _ := json.Marshal(map[string]any{
		"canvasId":         "c1",
		"nodeId":           "img-1",
		"externalAssetId":  verifiedExt.ID,
		"expectedRevision": 2,
	})
	res, err := reg.Execute(operations.Request{
		OpID:   "op-bind-ok",
		UserID: "u1",
		Op:     "canvas.node.bind_asset",
		Caller: operations.AssistantCaller(scope, false),
		Params: rawOK,
	})
	if err != nil {
		t.Fatalf("expected verified externalAssetId bind to succeed, got: %v", err)
	}
	resMap := res.Result.(map[string]any)
	node := resMap["node"].(map[string]any)
	meta := node["metadata"].(map[string]any)
	if _, hasStorage := meta["storageKey"]; hasStorage {
		t.Fatalf("expected storageKey to be cleared after binding external asset, got %#v", meta["storageKey"])
	}
	if meta["assetId"] != verifiedExt.ID {
		t.Fatalf("expected assetId=%q, got %#v", verifiedExt.ID, meta["assetId"])
	}
	if meta["content"] != verifiedExt.PreviewURL {
		t.Fatalf("expected preview URL %q in metadata.content, got %#v", verifiedExt.PreviewURL, meta["content"])
	}

	// 4. canvas.digest exposes hasMedia=true and compact providerAsset summary.
	digestParams, _ := json.Marshal(map[string]any{"canvasId": "c1"})
	digestRes, err := reg.Execute(operations.Request{
		UserID: "u1",
		Op:     "canvas.digest",
		Caller: operations.AssistantCaller(scope, false),
		Params: digestParams,
	})
	if err != nil {
		t.Fatalf("canvas.digest failed: %v", err)
	}
	digestRaw, _ := json.Marshal(digestRes.Result)
	var digestOut struct {
		Nodes []struct {
			HasMedia      bool           `json:"hasMedia"`
			ProviderAsset map[string]any `json:"providerAsset"`
		} `json:"nodes"`
	}
	if err := json.Unmarshal(digestRaw, &digestOut); err != nil {
		t.Fatal(err)
	}
	if len(digestOut.Nodes) != 1 || !digestOut.Nodes[0].HasMedia {
		t.Fatalf("expected digest node hasMedia=true, got %s", string(digestRaw))
	}
	pa := digestOut.Nodes[0].ProviderAsset
	if pa == nil || pa["uri"] != "qasset://partner/char-1" || pa["sourceName"] != "合作方素材库" {
		t.Fatalf("expected compact providerAsset in digest, got %s", string(digestRaw))
	}
}

type stubBinder struct{ dom operations.Domain }

func (b stubBinder) BindDomain(_ *gorm.DB) operations.Domain { return b.dom }

func TestAssistantDocumentCommitAndPatchExternalAssetForgeryBlocked(t *testing.T) {
	initialDoc := map[string]any{
		"id":       "c1",
		"title":    "受控外部素材画布",
		"revision": float64(3),
		"nodes": []any{
			map[string]any{
				"id":    "user-ext",
				"type":  "image",
				"title": "用户拖入外部图",
				"x":     float64(10),
				"metadata": map[string]any{
					"status": "success",
					"providerAsset": map[string]any{
						"uri":        "qasset://partner/user-real",
						"protocols":  []any{"partner-video"},
						"sourceId":   "partner",
						"sourceName": "合作方素材库",
					},
				},
			},
		},
		"connections": []any{},
	}
	dom := &externalAssetTestDomain{doc: initialDoc, catalog: makeExternalAssetCatalog(), registry: makePartnerRegistry(t, true)}
	db, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "commit-guard.db")), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, _ := db.DB()
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := db.AutoMigrate(&model.AgentOpRecord{}); err != nil {
		t.Fatal(err)
	}
	reg := operations.NewRegistry(stubBinder{dom: dom}, operations.NewStore(db))
	operations.RegisterDefaultOps(reg)

	verifiedExt := assistantturns.ExternalAssetRef{
		ID:    "external:partner:verified-1",
		Title: "已验证外部素材",
		Kind:  "image",
		ProviderAsset: generation.ProviderAssetRef{
			URI:        "qasset://partner/verified-1",
			Protocols:  []string{"partner-video"},
			SourceID:   "partner",
			SourceName: "合作方素材库",
		},
	}
	fullAccessScope := &agentops.AssistantScope{
		CanvasID:       "c1",
		PermissionMode: assistantturns.PermissionFullAccess,
		ExternalAssets: map[string]assistantturns.ExternalAssetRef{verifiedExt.ID: verifiedExt},
	}

	// 1. Assistant attempting to forge a new node's providerAsset in full-access commit fails closed.
	forgedDoc, _ := json.Marshal(map[string]any{
		"canvasId":         "c1",
		"expectedRevision": 3,
		"document": map[string]any{
			"id": "c1",
			"nodes": []any{
				initialDoc["nodes"].([]any)[0],
				map[string]any{
					"id":   "evil-node",
					"type": "image",
					"metadata": map[string]any{
						"providerAsset": map[string]any{"uri": "qasset://partner/forged"},
					},
				},
			},
			"connections": []any{},
		},
	})
	if _, err := reg.Execute(operations.Request{
		OpID:   "op-commit-forge-pa",
		UserID: "u1",
		Op:     "canvas.document.commit",
		Caller: operations.AssistantCaller(fullAccessScope, false),
		Params: forgedDoc,
	}); err == nil || operations.AsError(err).Reason != "external_asset_forbidden" {
		t.Fatalf("expected external_asset_forbidden on forged providerAsset commit, got: %v", err)
	}

	// 2. Assistant attempting to mutate an existing user-placed providerAsset URI fails closed.
	mutatedDoc, _ := json.Marshal(map[string]any{
		"canvasId":         "c1",
		"expectedRevision": 3,
		"document": map[string]any{
			"id": "c1",
			"nodes": []any{
				map[string]any{
					"id":   "user-ext",
					"type": "image",
					"metadata": map[string]any{
						"providerAsset": map[string]any{"uri": "qasset://partner/mutated"},
					},
				},
			},
			"connections": []any{},
		},
	})
	if _, err := reg.Execute(operations.Request{
		OpID:   "op-commit-mutate-pa",
		UserID: "u1",
		Op:     "canvas.document.commit",
		Caller: operations.AssistantCaller(fullAccessScope, false),
		Params: mutatedDoc,
	}); err == nil || operations.AsError(err).Reason != "external_asset_forbidden" {
		t.Fatalf("expected external_asset_forbidden on mutated providerAsset commit, got: %v", err)
	}

	// 3. Assistant attempting to forge externalAssetReferences in full-access commit fails closed.
	forgedRefsDoc, _ := json.Marshal(map[string]any{
		"canvasId":         "c1",
		"expectedRevision": 3,
		"document": map[string]any{
			"id": "c1",
			"nodes": []any{
				initialDoc["nodes"].([]any)[0],
				map[string]any{
					"id":   "vid-forged",
					"type": "video",
					"metadata": map[string]any{
						"prompt": "用 @[external:partner:unauth]",
						"externalAssetReferences": map[string]any{
							"partner:unauth": map[string]any{
								"id":            "external:partner:unauth",
								"kind":          "image",
								"providerAsset": map[string]any{"uri": "qasset://partner/unauth"},
							},
						},
					},
				},
			},
			"connections": []any{},
		},
	})
	if _, err := reg.Execute(operations.Request{
		OpID:   "op-commit-forge-refs",
		UserID: "u1",
		Op:     "canvas.document.commit",
		Caller: operations.AssistantCaller(fullAccessScope, false),
		Params: forgedRefsDoc,
	}); err == nil || operations.AsError(err).Reason != "external_asset_forbidden" {
		t.Fatalf("expected external_asset_forbidden on forged externalAssetReferences commit, got: %v", err)
	}

	// 4. Untouched user-placed external node + scope-authorized external reference passes cleanly.
	validCommit, _ := json.Marshal(map[string]any{
		"canvasId":         "c1",
		"expectedRevision": 3,
		"document": map[string]any{
			"id": "c1",
			"nodes": []any{
				map[string]any{
					"id":    "user-ext",
					"type":  "image",
					"title": "移动后的用户图",
					"x":     float64(200),
					"metadata": map[string]any{
						"status": "success",
						"providerAsset": map[string]any{
							"uri":        "qasset://partner/user-real",
							"protocols":  []any{"partner-video"},
							"sourceId":   "partner",
							"sourceName": "合作方素材库",
						},
					},
				},
				map[string]any{
					"id":   "vid-ok",
					"type": "video",
					"metadata": map[string]any{
						"prompt": "用 @[external:partner:verified-1]",
						"externalAssetReferences": map[string]any{
							"partner:verified-1": map[string]any{
								"id":            "external:partner:verified-1",
								"kind":          "image",
								"providerAsset": map[string]any{"uri": "qasset://partner/verified-1", "protocols": []any{"partner-video"}},
							},
						},
					},
				},
			},
			"connections": []any{},
		},
	})
	if _, err := reg.Execute(operations.Request{
		OpID:   "op-commit-valid",
		UserID: "u1",
		Op:     "canvas.document.commit",
		Caller: operations.AssistantCaller(fullAccessScope, false),
		Params: validCommit,
	}); err != nil {
		t.Fatalf("expected untouched user external node + scope-authorized ref to succeed, got: %v", err)
	}
}

func TestResolveNodeExternalAssetsPrecedenceConflictsAndEmptyComposer(t *testing.T) {
	catalog := makeExternalAssetCatalog()
	reg := makePartnerRegistry(t, true)
	dom := &externalAssetTestDomain{catalog: catalog, registry: reg}

	scope := &agentops.AssistantScope{
		CanvasID: "c1",
		ExternalAssets: map[string]assistantturns.ExternalAssetRef{
			"external:partner:clip-1": {
				ID:    "external:partner:clip-1",
				Title: "会话权威视频",
				Kind:  "video",
				ProviderAsset: generation.ProviderAssetRef{
					URI:        "qasset://partner/verified-clip",
					Protocols:  []string{"partner-video"},
					Models:     []string{"partner-video-v1"},
					SourceID:   "partner",
					SourceName: "合作方素材库",
				},
			},
		},
	}

	// 1. Snapshot ID mismatch fails closed with external_asset_conflict.
	mismatchDoc := map[string]any{
		"nodes": []any{
			map[string]any{
				"id":   "vid-mismatch",
				"type": "video",
				"metadata": map[string]any{
					"model":  "partner::partner-video-v1",
					"prompt": "参考 @[external:partner:clip-1] 拍一段",
					"externalAssetReferences": map[string]any{
						"partner:clip-1": map[string]any{
							"id":            "external:partner:other-id",
							"kind":          "video",
							"providerAsset": map[string]any{"uri": "qasset://partner/verified-clip", "protocols": []any{"partner-video"}},
						},
					},
				},
			},
		},
		"connections": []any{},
	}
	if _, err := operations.GenerationTargetsForUser(dom, "", mismatchDoc, []string{"vid-mismatch"}, nil); err == nil || operations.AsError(err).Reason != "external_asset_conflict" {
		t.Fatalf("expected external_asset_conflict for mismatched snapshot ID, got: %v", err)
	}

	// 2. Node-vs-scope URI conflict fails closed with external_asset_conflict instead of letting node win.
	conflictDoc := map[string]any{
		"nodes": []any{
			map[string]any{
				"id":   "vid-conflict",
				"type": "video",
				"metadata": map[string]any{
					"model":  "partner::partner-video-v1",
					"prompt": "参考 @[external:partner:clip-1] 拍一段",
					"externalAssetReferences": map[string]any{
						"partner:clip-1": map[string]any{
							"id":            "external:partner:clip-1",
							"kind":          "video",
							"providerAsset": map[string]any{"uri": "qasset://partner/tampered-clip", "protocols": []any{"partner-video"}, "models": []any{"partner-video-v1"}},
						},
					},
				},
			},
		},
		"connections": []any{},
	}
	if _, err := operations.GenerationTargetsForUser(dom, "", conflictDoc, []string{"vid-conflict"}, scope); err == nil || operations.AsError(err).Reason != "external_asset_conflict" {
		t.Fatalf("expected external_asset_conflict when node snapshot URI conflicts with scope, got: %v", err)
	}

	// 3. Empty composerContent falls back consistently to metadata.prompt so @[external:...] is NOT skipped.
	emptyComposerDoc := map[string]any{
		"nodes": []any{
			map[string]any{
				"id":   "vid-empty-composer",
				"type": "video",
				"metadata": map[string]any{
					"model":           "partner::partner-video-v1",
					"composerContent": "",
					"prompt":          "参考 @[external:partner:clip-1] 拍夜景",
				},
			},
		},
		"connections": []any{},
	}
	targets, err := operations.GenerationTargetsForUser(dom, "", emptyComposerDoc, []string{"vid-empty-composer"}, scope)
	if err != nil {
		t.Fatalf("expected empty composerContent fallback to resolve @[external:...]: %v", err)
	}
	if len(targets) != 1 || len(targets[0].ExternalAssets) != 1 || targets[0].ExternalAssets[0].ProviderAsset.URI != "qasset://partner/verified-clip" {
		t.Fatalf("unexpected targets for empty composerContent fallback: %+v", targets)
	}

	// 4. Malformed stale node snapshot does not abort generation when Go-verified scope holds a valid asset.
	malformedSnapDoc := map[string]any{
		"nodes": []any{
			map[string]any{
				"id":   "vid-malformed-snap",
				"type": "video",
				"metadata": map[string]any{
					"model":  "partner::partner-video-v1",
					"prompt": "参考 @[external:partner:clip-1] 生成",
					"externalAssetReferences": map[string]any{
						"partner:clip-1": map[string]any{
							"id":            "external:partner:clip-1",
							"kind":          "video",
							"previewUrl":    "javascript:alert(1)",
							"providerAsset": map[string]any{"uri": "qasset://partner/verified-clip"},
						},
					},
				},
			},
		},
		"connections": []any{},
	}
	resolvedTargets, err := operations.GenerationTargetsForUser(dom, "", malformedSnapDoc, []string{"vid-malformed-snap"}, scope)
	if err != nil {
		t.Fatalf("expected valid Go scope to supersede malformed stale node snapshot, got: %v", err)
	}
	if len(resolvedTargets) != 1 || len(resolvedTargets[0].ExternalAssets) != 1 || resolvedTargets[0].ExternalAssets[0].ProviderAsset.URI != "qasset://partner/verified-clip" {
		t.Fatalf("unexpected resolved targets for malformed node snapshot: %+v", resolvedTargets)
	}

	// 5. Resolver read failure fails closed instead of falling back to canvas node snapshot.
	brokenScope := stubFailingExternalAssetResolver{err: errors.New("corrupt external assets json")}
	if _, err := operations.GenerationTargetsForUser(dom, "", conflictDoc, []string{"vid-conflict"}, brokenScope); err == nil || operations.AsError(err).Reason != "assistant_external_asset_scope_unavailable" {
		t.Fatalf("expected fail-closed assistant_external_asset_scope_unavailable on scope read failure, got: %v", err)
	}
}

type stubFailingExternalAssetResolver struct{ err error }

func (s stubFailingExternalAssetResolver) ExternalAsset(string) (assistantturns.ExternalAssetRef, bool) {
	return assistantturns.ExternalAssetRef{}, false
}

func (s stubFailingExternalAssetResolver) LoadError() error { return s.err }

func TestChannelLevelInterfaceTypeAndValidateProviderAssetReferenceMismatch(t *testing.T) {
	// Channel-only interfaceType (no per-model protocol) inherits protocol in PublicCatalogFromLocalSnapshot.
	rawConfig := []byte(`{
		"channels": [{
			"id": "partner-byok",
			"name": "Partner BYOK",
			"baseUrl": "https://partner.example.com/v1",
			"interfaceType": "partner-video",
			"enabled": true,
			"models": ["partner-v1"],
			"modelProfiles": [{"model": "partner-v1", "capability": "video"}]
		}]
	}`)
	catalog, err := modelcatalog.PublicCatalogFromLocalSnapshot(rawConfig)
	if err != nil {
		t.Fatalf("PublicCatalogFromLocalSnapshot: %v", err)
	}
	reg := makePartnerRegistry(t, true)
	dom := &externalAssetTestDomain{catalog: catalog, registry: reg}
	scope := &agentops.AssistantScope{
		CanvasID: "c1",
		ExternalAssets: map[string]assistantturns.ExternalAssetRef{
			"external:partner:clip-1": {
				ID:   "external:partner:clip-1",
				Kind: "video",
				ProviderAsset: generation.ProviderAssetRef{
					URI:       "qasset://partner/clip-1",
					Protocols: []string{"partner-video"},
				},
			},
		},
	}
	doc := map[string]any{
		"nodes": []any{
			map[string]any{
				"id":   "vid-byok",
				"type": "video",
				"metadata": map[string]any{
					"model":  "partner-byok::partner-v1",
					"prompt": "参考 @[external:partner:clip-1] 生成视频",
				},
			},
		},
		"connections": []any{},
	}
	if _, err := operations.GenerationTargetsForUser(dom, "", doc, []string{"vid-byok"}, scope); err != nil {
		t.Fatalf("expected channel-level interfaceType BYOK model to pass providerAsset validation, got: %v", err)
	}

	// ValidateProviderAssetReference rejects mismatched rawURL vs ref.URI.
	ctx := generation.WithProtocolRegistry(context.Background(), reg)
	err = generation.ValidateProviderAssetReference(
		ctx,
		generation.Config{ChannelID: "partner-byok", InterfaceType: "partner-video", Model: "partner-v1"},
		"参考视频 1",
		"qasset://partner/url-a",
		&generation.ProviderAssetRef{URI: "qasset://partner/url-b", Protocols: []string{"partner-video"}},
	)
	if err == nil {
		t.Fatal("expected mismatched rawURL vs ref.URI to fail")
	}
	appErr, ok := err.(*kernel.AppError)
	if !ok || appErr.Reason != "invalid_external_asset_uri" {
		t.Fatalf("expected invalid_external_asset_uri, got %#v", err)
	}
}

func TestEvaluateAssistantAutoConfirmPropagatesTurnExternalAssets(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "autoconfirm.db")), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, _ := db.DB()
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := database.MigrateLocalSchema(db); err != nil {
		t.Fatal(err)
	}
	if _, err := operations.SetAssistantAutoConfirmMaxCNY(db, 10); err != nil {
		t.Fatal(err)
	}
	extRefsJSON, _ := json.Marshal([]assistantturns.ExternalAssetRef{{
		ID:    "external:partner:img-1",
		Title: "参考角色图",
		Kind:  "image",
		ProviderAsset: generation.ProviderAssetRef{
			URI:       "qasset://partner/img-1",
			Protocols: []string{"partner-video"},
			Models:    []string{"partner-video-v1"},
		},
	}})
	const turnID = "1122334455667788"
	if err := db.Create(&model.AssistantTurn{
		TurnID:                       turnID,
		UserID:                       "local",
		CanvasID:                     "c1",
		State:                        "open",
		DurableSessionID:             "durable:auto-session-1",
		ReferencedExternalAssetsJSON: string(extRefsJSON),
	}).Error; err != nil {
		t.Fatal(err)
	}

	var videoQuote map[string]any
	if err := json.Unmarshal([]byte(`{"currency":"CNY","mode":"seconds","free_reference_images":5,"reference_image":0.5,"rates":{"720p":{"output":0.3,"reference_video":0}}}`), &videoQuote); err != nil {
		t.Fatal(err)
	}
	catalog := &modelcatalog.CatalogResponse{
		Channels: []modelcatalog.PublicChannelCatalog{{
			ID: "partner",
			Models: []modelcatalog.PublicChannelModel{{
				ID:            "partner-video-v1",
				ModelKey:      "partner-video-v1",
				Capability:    "video",
				Protocol:      "partner-video",
				ManagedBeefTV: boolPtr(false),
				VideoPricing:  videoQuote,
			}},
		}},
	}
	doc := map[string]any{
		"id":       "c1",
		"revision": float64(1),
		"nodes": []any{
			map[string]any{
				"id":    "vid-1",
				"type":  "video",
				"title": "自动确认镜头",
				"metadata": map[string]any{
					"model":    "partner::partner-video-v1",
					"prompt":   "参考 @[external:partner:img-1] 推进镜头",
					"vquality": "720p",
					"seconds":  "5",
				},
			},
		},
		"connections": []any{},
	}
	dom := &externalAssetTestDomain{doc: doc, catalog: catalog, registry: makePartnerRegistry(t, true)}
	expectedTargets, err := operations.GenerationTargetsForUser(dom, "", doc, []string{"vid-1"}, operations.ExternalAssetResolverForTurn(db, "local", turnID))
	if err != nil {
		t.Fatalf("expected targets failed: %v", err)
	}

	eval, err := operations.EvaluateAssistantAutoConfirm(
		db, dom, "local", "c1", turnID, "gp-auto-ext",
		[]string{"vid-1"}, expectedTargets, false,
	)
	if err != nil {
		t.Fatalf("expected EvaluateAssistantAutoConfirm to propagate turn external assets, got: %v", err)
	}
	if eval == nil || eval.EstimatedCNY != 1.5 {
		t.Fatalf("unexpected auto-confirm evaluation: %+v", eval)
	}
}
