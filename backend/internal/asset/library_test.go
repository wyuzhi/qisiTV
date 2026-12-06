package asset

import (
	"encoding/json"
	"errors"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"infinite-canvas/backend/internal/kernel"
	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/repository"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
)

type testHost struct {
	mu               sync.Mutex
	batchQuota       func(userID, kind string, createdCount int, deltaBytes int64) error
	replacementQuota func(userID, kind string, count int, bytes int64) error
	deleteAsset      func(userID, assetID string) error
}

func (h *testHost) WithStorageLock(fn func() error) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if fn == nil {
		return nil
	}
	return fn()
}
func (h *testHost) StructuredBatchQuota(userID, kind string, createdCount int, deltaBytes int64) error {
	if h.batchQuota != nil {
		return h.batchQuota(userID, kind, createdCount, deltaBytes)
	}
	return nil
}
func (h *testHost) StructuredReplacementQuota(userID, kind string, count int, bytes int64) error {
	if h.replacementQuota != nil {
		return h.replacementQuota(userID, kind, count, bytes)
	}
	return nil
}
func (h *testHost) DeleteUserAssetWithResources(userID, assetID string, _ ...string) error {
	if h.deleteAsset != nil {
		return h.deleteAsset(userID, assetID)
	}
	return nil
}
func (h *testHost) RecordActivity(string, string, int) {}

func newLibraryFixture(t *testing.T) (*Library, *gorm.DB) {
	t.Helper()
	db, err := gorm.Open(sqlite.Open("file:"+filepath.Join(t.TempDir(), "library.db")+"?_busy_timeout=5000&_journal_mode=WAL&_txlock=immediate"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&model.Asset{}, &model.AssetFolder{}, &model.Resource{}, &model.CanvasProject{}); err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
	return NewLibrary(repository.New(db), &testHost{}), db
}

func testLibraryAssetPayload(kind string, extra map[string]any) map[string]any {
	payload := map[string]any{
		"id": "asset-1", "kind": kind, "title": "测试资产", "coverUrl": "", "tags": []string{},
	}
	switch kind {
	case "image":
		payload["data"] = map[string]any{"dataUrl": "https://example.com/a.png", "width": 1, "height": 1, "bytes": 1, "mimeType": "image/png"}
	case "video":
		payload["data"] = map[string]any{"url": "https://example.com/a.mp4", "width": 1, "height": 1, "bytes": 1, "mimeType": "video/mp4"}
	case "audio":
		payload["data"] = map[string]any{"url": "https://example.com/a.mp3", "bytes": 1, "mimeType": "audio/mpeg"}
	case "model":
		payload["data"] = map[string]any{"url": "https://example.com/a.glb", "bytes": 1, "mimeType": "model/gltf-binary", "fileName": "a.glb"}
	case "text":
		payload["data"] = map[string]any{"content": "正文"}
	default:
		payload["data"] = map[string]any{"definition": map[string]any{}}
	}
	for key, value := range extra {
		payload[key] = value
	}
	return payload
}

func TestLibraryDoesNotDependOnAppOrCanvas(t *testing.T) {
	command := exec.Command("go", "list", "-deps", ".")
	output, err := command.CombinedOutput()
	if err != nil {
		t.Fatalf("list asset deps: %v\n%s", err, output)
	}
	for _, dependency := range strings.Fields(string(output)) {
		switch dependency {
		case "infinite-canvas/backend/internal/app", "infinite-canvas/backend/internal/canvas":
			t.Fatalf("asset library depends on %s", dependency)
		}
	}
}

func TestAssetFromJSONAcceptsDeterministicGenerationID(t *testing.T) {
	id := "generation_" + strings.Repeat("a", 64)
	raw, err := json.Marshal(testLibraryAssetPayload("image", map[string]any{"id": id, "title": "生成图片", "source": "生成任务"}))
	if err != nil {
		t.Fatal(err)
	}
	item, err := AssetFromJSON("user-1", raw)
	if err != nil {
		t.Fatal(err)
	}
	if item.ID != id {
		t.Fatalf("id = %q", item.ID)
	}
	if !strings.Contains(item.PayloadJSON, `"source":"生成任务"`) {
		t.Fatalf("source metadata dropped: %s", item.PayloadJSON)
	}
}

func TestUserAssetBytesRequiresNonNegativeNumber(t *testing.T) {
	for _, kind := range []string{"image", "video", "audio", "model"} {
		for _, raw := range []string{"null", " null ", `"12"`, "-1", "true", "{}", "[]", "1e400", "0", "12"} {
			t.Run(kind+"/"+raw, func(t *testing.T) {
				data := map[string]json.RawMessage{
					"dataUrl": json.RawMessage(`"https://example.com/file"`),
					"url":     json.RawMessage(`"https://example.com/file"`),
					"width":   json.RawMessage("1"), "height": json.RawMessage("1"),
					"mimeType": json.RawMessage(`"application/octet-stream"`),
					"fileName": json.RawMessage(`"file.glb"`),
					"bytes":    json.RawMessage(raw),
				}
				err := validateUserAssetData(kind, data)
				valid := raw == "0" || raw == "12"
				if (err == nil) != valid {
					t.Fatalf("bytes=%s: error=%v, want valid=%v", raw, err, valid)
				}
				delete(data, "bytes")
				if err := validateUserAssetData(kind, data); err == nil {
					t.Fatal("missing bytes accepted")
				}
			})
		}
	}
}

func TestMalformedPayloadReadUnchanged(t *testing.T) {
	lib, db := newLibraryFixture(t)
	now := time.Now().UTC()
	corrupt := `{not-json`
	item := model.Asset{
		ID: "asset-corrupt", UserID: "owner", Kind: "image", Title: "损坏",
		PayloadJSON: corrupt, CreatedAt: now, UpdatedAt: now,
	}
	if err := db.Create(&item).Error; err != nil {
		t.Fatal(err)
	}
	raw, err := lib.UserAsset("owner", "asset-corrupt")
	if err != nil {
		t.Fatal(err)
	}
	if string(raw) != corrupt {
		t.Fatalf("malformed payload changed: %q", raw)
	}
}

func TestLibraryRejectsForeignAndAcceptsOwnedResource(t *testing.T) {
	lib, db := newLibraryFixture(t)
	now := time.Now().UTC()
	owned := model.Resource{ID: "res-owned", UserID: "owner", Kind: "image", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "owned.png", CreatedAt: now, UpdatedAt: now}
	foreign := model.Resource{ID: "res-foreign", UserID: "other", Kind: "image", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "foreign.png", CreatedAt: now, UpdatedAt: now}
	if err := db.Create(&owned).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&foreign).Error; err != nil {
		t.Fatal(err)
	}

	ownedRaw, err := json.Marshal(testLibraryAssetPayload("image", map[string]any{
		"id": "asset-owned", "coverUrl": "/api/resources/res-owned/file",
		"data": map[string]any{"dataUrl": "/api/resources/res-owned/file", "storageKey": "resource:res-owned", "width": 1, "height": 1, "bytes": 1, "mimeType": "image/png"},
	}))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := lib.UpsertUserAsset("owner", ownedRaw); err != nil {
		t.Fatalf("owned resource rejected: %v", err)
	}

	foreignRaw, err := json.Marshal(testLibraryAssetPayload("image", map[string]any{
		"id": "asset-foreign", "coverUrl": "/api/resources/res-foreign/file",
		"data": map[string]any{"dataUrl": "/api/resources/res-foreign/file", "storageKey": "resource:res-foreign", "width": 1, "height": 1, "bytes": 1, "mimeType": "image/png"},
	}))
	if err != nil {
		t.Fatal(err)
	}
	_, err = lib.UpsertUserAsset("owner", foreignRaw)
	if err == nil || !strings.Contains(err.Error(), "不存在或不属于当前用户") {
		t.Fatalf("foreign resource error = %v", err)
	}
	if _, err := lib.repo.AssetForUser("owner", "asset-foreign"); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("foreign resource asset persisted: %v", err)
	}
}

func TestPersistPreparedAssetsRollsBackWithCallerTransaction(t *testing.T) {
	lib, _ := newLibraryFixture(t)
	raw, err := json.Marshal(testLibraryAssetPayload("image", map[string]any{"id": "generation_rollback"}))
	if err != nil {
		t.Fatal(err)
	}
	item, err := AssetFromJSON("owner", raw)
	if err != nil {
		t.Fatal(err)
	}
	err = lib.repo.Transaction(func(tx *repository.Repository) error {
		if _, persistErr := lib.WithRepository(tx).PersistPreparedAssets("owner", []model.Asset{item}); persistErr != nil {
			return persistErr
		}
		return errors.New("force rollback")
	})
	if err == nil {
		t.Fatal("expected rollback error")
	}
	if _, err := lib.repo.AssetForUser("owner", "generation_rollback"); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("asset survived caller rollback: %v", err)
	}
}

func TestClientAssetPayloadPreservesCompleteDocument(t *testing.T) {
	rawInput := `{"id":"asset-1","kind":"image","title":"完整","coverUrl":"https://example.com/a.png","tags":["角色"],"source":"生成任务","createdAt":"2026-08-29T00:00:00.000Z","updatedAt":"2026-08-29T00:00:00.000Z","data":{"dataUrl":"https://example.com/a.png","width":2,"height":3,"bytes":1,"mimeType":"image/png"}}`
	raw := ClientAssetPayload(model.Asset{PayloadJSON: rawInput})
	var before map[string]any
	var after map[string]any
	if err := json.Unmarshal([]byte(rawInput), &before); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &after); err != nil {
		t.Fatal(err)
	}
	beforeJSON, _ := json.Marshal(before)
	afterJSON, _ := json.Marshal(after)
	if string(beforeJSON) != string(afterJSON) {
		t.Fatalf("payload changed: %s", raw)
	}
}

func TestUpsertRejectsMissingFolderInsideTransaction(t *testing.T) {
	lib, _ := newLibraryFixture(t)
	raw, err := json.Marshal(testLibraryAssetPayload("image", map[string]any{"id": "asset-missing-folder", "folderId": "missing"}))
	if err != nil {
		t.Fatal(err)
	}
	_, err = lib.UpsertUserAsset("owner", raw)
	var appErr *kernel.AppError
	if !errors.As(err, &appErr) || !strings.Contains(err.Error(), "素材分类不存在") {
		t.Fatalf("error = %v", err)
	}
}

func TestMutationsFailClosedWithoutHost(t *testing.T) {
	_, db := newLibraryFixture(t)
	lib := NewLibrary(repository.New(db), nil)
	raw, err := json.Marshal(testLibraryAssetPayload("image", nil))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := lib.UpsertUserAsset("owner", raw); err == nil {
		t.Fatal("upsert without host succeeded")
	}
	if err := lib.DeleteUserAsset("owner", "asset-1"); err == nil {
		t.Fatal("delete without host reported success")
	}
	if _, err := lib.WithHost(nil).CreateAssetFolder("owner", CreateAssetFolderRequest{Name: "灵感"}); err == nil {
		t.Fatal("folder create without host succeeded")
	}
	if _, err := lib.UserAssets("owner"); err != nil {
		t.Fatalf("read without host = %v", err)
	}
}

func TestPrepareAssetWritesRejectsDuplicateIDs(t *testing.T) {
	lib, _ := newLibraryFixture(t)
	raw, err := json.Marshal(testLibraryAssetPayload("image", map[string]any{"id": "asset-dup"}))
	if err != nil {
		t.Fatal(err)
	}
	item, err := AssetFromJSON("owner", raw)
	if err != nil {
		t.Fatal(err)
	}
	_, err = lib.PrepareAssetWrites("owner", []model.Asset{item, item})
	if err == nil || !strings.Contains(err.Error(), "重复 ID") {
		t.Fatalf("duplicate error = %v", err)
	}
}

func TestPrepareAssetWritesRejectsBatchOverCountLimit(t *testing.T) {
	lib, db := newLibraryFixture(t)
	now := time.Now().UTC()
	if err := db.Create(&model.Asset{ID: "existing", UserID: "owner", Kind: "image", Title: "已有", PayloadJSON: `{"id":"existing"}`, CreatedAt: now, UpdatedAt: now}).Error; err != nil {
		t.Fatal(err)
	}
	lib = lib.WithHost(&testHost{
		batchQuota: func(userID, kind string, createdCount int, deltaBytes int64) error {
			var count int64
			if err := db.Model(&model.Asset{}).Where("user_id = ?", userID).Count(&count).Error; err != nil {
				return err
			}
			if count+int64(createdCount) > 2 {
				return kernel.QuotaExceeded("账号素材数量已达到 2 个上限")
			}
			return nil
		},
	})
	first, err := AssetFromJSON("owner", mustLibraryAssetJSON(t, "asset-a"))
	if err != nil {
		t.Fatal(err)
	}
	second, err := AssetFromJSON("owner", mustLibraryAssetJSON(t, "asset-b"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := lib.PrepareAssetWrites("owner", []model.Asset{first}); err != nil {
		t.Fatalf("single create within limit = %v", err)
	}
	_, err = lib.PrepareAssetWrites("owner", []model.Asset{first, second})
	if err == nil || !strings.Contains(err.Error(), "上限") {
		t.Fatalf("batch quota error = %v", err)
	}
	if _, err := lib.repo.AssetForUser("owner", "asset-a"); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("quota failure persisted asset: %v", err)
	}
}

func TestPersistPreparedAssetsRejectsResourceSwapAfterCanvasReference(t *testing.T) {
	lib, db := newLibraryFixture(t)
	now := time.Now().UTC()
	oldRes := model.Resource{ID: "res-old", UserID: "owner", Kind: "image", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "old.png", CreatedAt: now, UpdatedAt: now}
	newRes := model.Resource{ID: "res-new", UserID: "owner", Kind: "image", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "new.png", CreatedAt: now, UpdatedAt: now}
	if err := db.Create(&oldRes).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&newRes).Error; err != nil {
		t.Fatal(err)
	}
	oldRaw := mustLibraryResourceAssetJSON(t, "shared-asset", "res-old")
	newRaw := mustLibraryResourceAssetJSON(t, "shared-asset", "res-new")
	oldItem, err := AssetFromJSON("owner", oldRaw)
	if err != nil {
		t.Fatal(err)
	}
	newItem, err := AssetFromJSON("owner", newRaw)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := lib.UpsertUserAsset("owner", oldRaw); err != nil {
		t.Fatal(err)
	}
	if _, err := lib.PrepareAssetWrites("owner", []model.Asset{newItem}); err != nil {
		t.Fatalf("prepare before canvas = %v", err)
	}
	canvas := model.CanvasProject{
		ID: "canvas-1", UserID: "owner", Title: "画布", Revision: 1,
		PayloadJSON: `{"nodes":[{"id":"node","type":"image","metadata":{"assetId":"shared-asset","storageKey":"resource:res-old"}}]}`,
		CreatedAt:   now, UpdatedAt: now,
	}
	if err := db.Create(&canvas).Error; err != nil {
		t.Fatal(err)
	}
	err = lib.repo.Transaction(func(tx *repository.Repository) error {
		_, persistErr := lib.WithRepository(tx).PersistPreparedAssets("owner", []model.Asset{newItem})
		return persistErr
	})
	if err == nil || !strings.Contains(err.Error(), "不能替换为其他资源") {
		t.Fatalf("persist error = %v", err)
	}
	stored, err := lib.repo.AssetForUser("owner", "shared-asset")
	if err != nil {
		t.Fatal(err)
	}
	if stored.PayloadJSON != oldItem.PayloadJSON {
		t.Fatalf("asset bytes swapped under live canvas: %s", stored.PayloadJSON)
	}
}

func TestGuardCanvasReferencesProtectsImageHistoryOnlyAsset(t *testing.T) {
	lib, db := newLibraryFixture(t)
	now := time.Now().UTC()
	for _, id := range []string{"res-v1", "res-v2", "res-other"} {
		res := model.Resource{ID: id, UserID: "owner", Kind: "image", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: id + ".png", CreatedAt: now, UpdatedAt: now}
		if err := db.Create(&res).Error; err != nil {
			t.Fatal(err)
		}
	}
	v1Raw := mustLibraryResourceAssetJSON(t, "asset-v1", "res-v1")
	v2Raw := mustLibraryResourceAssetJSON(t, "asset-v2", "res-v2")
	swapRaw := mustLibraryResourceAssetJSON(t, "asset-v1", "res-other")
	if _, err := lib.UpsertUserAsset("owner", v1Raw); err != nil {
		t.Fatal(err)
	}
	if _, err := lib.UpsertUserAsset("owner", v2Raw); err != nil {
		t.Fatal(err)
	}
	v2Item, err := AssetFromJSON("owner", v2Raw)
	if err != nil {
		t.Fatal(err)
	}
	swapItem, err := AssetFromJSON("owner", swapRaw)
	if err != nil {
		t.Fatal(err)
	}
	canvas := model.CanvasProject{
		ID: "canvas-history", UserID: "owner", Title: "画布抽卡历史", Revision: 1,
		PayloadJSON: `{"nodes":[{"id":"node-1","type":"image","metadata":{"assetId":"asset-v2","storageKey":"resource:res-v2","imageHistory":[{"id":"task-1:0","assetId":"asset-v1","storageKey":"resource:res-v1"},{"id":"task-2:0","storageKey":"resource:res-v2"}]}}]}`,
		CreatedAt:   now, UpdatedAt: now,
	}
	if err := db.Create(&canvas).Error; err != nil {
		t.Fatal(err)
	}
	if err := lib.GuardCanvasReferences("owner", swapItem); err == nil || !strings.Contains(err.Error(), "不能替换为其他资源") {
		t.Fatalf("expected history asset resource swap rejection, got %v", err)
	}
	if err := lib.GuardReplacementCanvasReferences("owner", []model.Asset{v2Item}); err == nil || !strings.Contains(err.Error(), "不能从素材库移除") {
		t.Fatalf("expected replacement dropping history-only asset to fail, got %v", err)
	}
}

func mustLibraryAssetJSON(t *testing.T, id string) json.RawMessage {
	t.Helper()
	raw, err := json.Marshal(testLibraryAssetPayload("image", map[string]any{"id": id}))
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func mustLibraryResourceAssetJSON(t *testing.T, id, resourceID string) json.RawMessage {
	t.Helper()
	raw, err := json.Marshal(testLibraryAssetPayload("image", map[string]any{
		"id":       id,
		"coverUrl": "/api/resources/" + resourceID + "/file",
		"data": map[string]any{
			"dataUrl": "/api/resources/" + resourceID + "/file", "storageKey": "resource:" + resourceID,
			"width": 1, "height": 1, "bytes": 1, "mimeType": "image/png",
		},
	}))
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func TestUserAssetsPageAppliesFavoriteFilterAndSidebarCounts(t *testing.T) {
	lib, db := newLibraryFixture(t)
	now := time.Now().UTC()
	for _, asset := range []model.Asset{
		{ID: "fav-1", UserID: "owner", Kind: "image", Category: model.AssetCategoryMaterial, Status: model.AssetVersionStatusConfirmed, Title: "收藏", PayloadJSON: `{"id":"fav-1","kind":"image","title":"收藏","coverUrl":"","tags":[],"metadata":{"favorite":true},"data":{"dataUrl":"https://example.com/a.png","width":1,"height":1,"bytes":1,"mimeType":"image/png"}}`, CreatedAt: now, UpdatedAt: now.Add(time.Second)},
		{ID: "plain-1", UserID: "owner", Kind: "image", Category: model.AssetCategoryMaterial, Status: model.AssetVersionStatusConfirmed, Title: "普通", PayloadJSON: `{"id":"plain-1","kind":"image","title":"普通","coverUrl":"","tags":[],"data":{"dataUrl":"https://example.com/a.png","width":1,"height":1,"bytes":1,"mimeType":"image/png"}}`, CreatedAt: now, UpdatedAt: now},
		{ID: "named-1", UserID: "owner", Kind: "image", Category: model.AssetCategoryMaterial, Status: model.AssetVersionStatusConfirmed, Title: "海边", PayloadJSON: `{"id":"named-1","kind":"image","title":"海边","coverUrl":"","tags":[],"metadata":{"projectName":"海边剧"},"data":{"dataUrl":"https://example.com/a.png","width":1,"height":1,"bytes":1,"mimeType":"image/png"}}`, CreatedAt: now, UpdatedAt: now},
	} {
		if err := db.Create(&asset).Error; err != nil {
			t.Fatal(err)
		}
	}
	page, err := lib.UserAssetsPage("owner", 1, 40, UserAssetPageFilter{Status: "active", Favorite: true})
	if err != nil {
		t.Fatal(err)
	}
	if page.Total != 1 || len(page.Assets) != 1 || page.FavoriteTotal != 1 || page.RecentTotal != 3 || page.HasMore {
		t.Fatalf("favorite page = %#v", page)
	}
	if page.ProjectCounts["海边剧"] != 1 || page.ProjectCounts["未关联项目"] != 2 {
		t.Fatalf("project counts = %#v", page.ProjectCounts)
	}
}

func TestUserAssetsPageAppliesGeneratedFilterAndSidebarCounts(t *testing.T) {
	lib, db := newLibraryFixture(t)
	now := time.Now().UTC()
	for _, asset := range []model.Asset{
		{ID: "gen-1", UserID: "owner", Kind: "image", Category: model.AssetCategoryMaterial, Status: model.AssetVersionStatusConfirmed, Title: "生成图", PayloadJSON: `{"id":"gen-1","kind":"image","title":"生成图","coverUrl":"","tags":[],"source":"生成任务","data":{"dataUrl":"https://example.com/a.png","width":1,"height":1,"bytes":1,"mimeType":"image/png"}}`, CreatedAt: now, UpdatedAt: now.Add(time.Second)},
		{ID: "gen-2", UserID: "owner", Kind: "audio", Category: model.AssetCategoryMaterial, Status: model.AssetVersionStatusConfirmed, Title: "生成音", PayloadJSON: `{"id":"gen-2","kind":"audio","title":"生成音","coverUrl":"","tags":[],"metadata":{"generationEffectKey":"voice"},"data":{"url":"https://example.com/a.mp3","bytes":1,"mimeType":"audio/mpeg"}}`, CreatedAt: now, UpdatedAt: now},
		{ID: "plain-1", UserID: "owner", Kind: "image", Category: model.AssetCategoryMaterial, Status: model.AssetVersionStatusConfirmed, Title: "普通", PayloadJSON: `{"id":"plain-1","kind":"image","title":"普通","coverUrl":"","tags":[],"data":{"dataUrl":"https://example.com/a.png","width":1,"height":1,"bytes":1,"mimeType":"image/png"}}`, CreatedAt: now, UpdatedAt: now},
	} {
		if err := db.Create(&asset).Error; err != nil {
			t.Fatal(err)
		}
	}
	page, err := lib.UserAssetsPage("owner", 1, 40, UserAssetPageFilter{Status: "active", Generated: true})
	if err != nil {
		t.Fatal(err)
	}
	if page.Total != 2 || len(page.Assets) != 2 || page.GeneratedTotal != 2 || page.HasMore {
		t.Fatalf("generated page = %#v", page)
	}
	if page.GeneratedKindCounts["image"] != 1 || page.GeneratedKindCounts["audio"] != 1 {
		t.Fatalf("generated kind counts = %#v", page.GeneratedKindCounts)
	}
}

func TestUserAssetsPageAppliesPersonalFilterAndSidebarCounts(t *testing.T) {
	lib, db := newLibraryFixture(t)
	now := time.Now().UTC()
	for _, asset := range []model.Asset{
		{ID: "hist-1", UserID: "owner", Kind: "image", Category: model.AssetCategoryMaterial, Status: model.AssetVersionStatusConfirmed, Title: "历史图", PayloadJSON: `{"id":"hist-1","kind":"image","title":"历史图","coverUrl":"","tags":[],"source":"生成任务","metadata":{"projectName":"历史项目"},"data":{"dataUrl":"https://example.com/a.png","width":1,"height":1,"bytes":1,"mimeType":"image/png"}}`, CreatedAt: now, UpdatedAt: now.Add(2 * time.Second)},
		{ID: "saved-1", UserID: "owner", Kind: "image", Category: model.AssetCategoryMaterial, Status: model.AssetVersionStatusConfirmed, Title: "已入库图", PayloadJSON: `{"id":"saved-1","kind":"image","title":"已入库图","coverUrl":"","tags":[],"source":"生成任务","metadata":{"savedToLibrary":true,"projectName":"正式项目"},"data":{"dataUrl":"https://example.com/a.png","width":1,"height":1,"bytes":1,"mimeType":"image/png"}}`, CreatedAt: now, UpdatedAt: now.Add(time.Second)},
		{ID: "plain-1", UserID: "owner", Kind: "video", Category: model.AssetCategoryMaterial, Status: model.AssetVersionStatusConfirmed, Title: "本地视频", PayloadJSON: `{"id":"plain-1","kind":"video","title":"本地视频","coverUrl":"","tags":[],"data":{"url":"https://example.com/a.mp4","bytes":1,"mimeType":"video/mp4"}}`, CreatedAt: now, UpdatedAt: now},
	} {
		if err := db.Create(&asset).Error; err != nil {
			t.Fatal(err)
		}
	}
	page, err := lib.UserAssetsPage("owner", 1, 40, UserAssetPageFilter{Status: "active", Personal: true})
	if err != nil {
		t.Fatal(err)
	}
	if page.Total != 2 || len(page.Assets) != 2 || page.GeneratedTotal != 2 || page.RecentTotal != 2 || page.HasMore {
		t.Fatalf("personal page = %#v", page)
	}
	if page.KindCounts["image"] != 1 || page.KindCounts["video"] != 1 || page.ProjectCounts["历史项目"] != 0 || page.ProjectCounts["正式项目"] != 1 || page.ProjectCounts["未关联项目"] != 1 {
		t.Fatalf("personal facets = kinds %#v projects %#v", page.KindCounts, page.ProjectCounts)
	}
}

func TestUpsertUserAssetSkipsCanvasScanOnMetadataEditAndScansOnceOnResourceSwap(t *testing.T) {
	lib, db := newLibraryFixture(t)
	now := time.Now().UTC()
	for _, id := range []string{"res-keep", "res-swap"} {
		res := model.Resource{ID: id, UserID: "owner", Kind: "image", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: id + ".png", CreatedAt: now, UpdatedAt: now}
		if err := db.Create(&res).Error; err != nil {
			t.Fatal(err)
		}
	}
	initialRaw := json.RawMessage(`{"id":"asset-meta","kind":"image","title":"旧标题","coverUrl":"","tags":["a"],"data":{"storageKey":"resource:res-keep","dataUrl":"/api/resources/res-keep/file","width":1,"height":1,"bytes":1,"mimeType":"image/png"}}`)
	if _, err := lib.UpsertUserAsset("owner", initialRaw); err != nil {
		t.Fatal(err)
	}
	canvas := model.CanvasProject{
		ID: "canvas-ref", UserID: "owner", Title: "引用画布", Revision: 1,
		PayloadJSON: `{"nodes":[{"id":"n1","type":"image","metadata":{"assetId":"asset-meta","storageKey":"resource:res-keep"}}]}`,
		CreatedAt:   now, UpdatedAt: now,
	}
	if err := db.Create(&canvas).Error; err != nil {
		t.Fatal(err)
	}

	canvasSelects := 0
	if err := db.Callback().Query().After("gorm:query").Register("test:count_canvas_selects", func(tx *gorm.DB) {
		if tx.Statement != nil && tx.Statement.Table == "canvas_projects" {
			canvasSelects++
		}
	}); err != nil {
		t.Fatal(err)
	}

	// 1. Metadata-only edit (title/tags changed, resource untouched) does zero canvas scans.
	renamedRaw := json.RawMessage(`{"id":"asset-meta","kind":"image","title":"新标题","coverUrl":"","tags":["a","b"],"data":{"storageKey":"resource:res-keep","dataUrl":"/api/resources/res-keep/file","width":1,"height":1,"bytes":1,"mimeType":"image/png"}}`)
	if _, err := lib.UpsertUserAsset("owner", renamedRaw); err != nil {
		t.Fatalf("metadata-only UpsertUserAsset() error = %v", err)
	}
	if canvasSelects != 0 {
		t.Fatalf("metadata-only asset update scanned canvas_projects %d times, want 0", canvasSelects)
	}

	// 2. Resource swap still rejects and scans canvas_projects at most once (inside TX, not twice).
	swappedRaw := json.RawMessage(`{"id":"asset-meta","kind":"image","title":"新标题","coverUrl":"","tags":["a","b"],"data":{"storageKey":"resource:res-swap","dataUrl":"/api/resources/res-swap/file","width":1,"height":1,"bytes":1,"mimeType":"image/png"}}`)
	err := func() error {
		_, upsertErr := lib.UpsertUserAsset("owner", swappedRaw)
		return upsertErr
	}()
	if err == nil || !strings.Contains(err.Error(), "不能替换为其他资源") {
		t.Fatalf("resource-swap UpsertUserAsset() error = %v, want reference guard error", err)
	}
	if canvasSelects != 1 {
		t.Fatalf("resource-swap asset update scanned canvas_projects %d times, want 1", canvasSelects)
	}
}

func TestGuardCanvasReferencesProtectsQuotedAndBackslashAssetID(t *testing.T) {
	lib, db := newLibraryFixture(t)
	now := time.Now().UTC()
	for _, id := range []string{"res-esc-old", "res-esc-new"} {
		res := model.Resource{ID: id, UserID: "owner", Kind: "image", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: id + ".png", CreatedAt: now, UpdatedAt: now}
		if err := db.Create(&res).Error; err != nil {
			t.Fatal(err)
		}
	}
	escapedID := `asset"quote\slash`
	oldRaw := mustLibraryResourceAssetJSON(t, escapedID, "res-esc-old")
	newRaw := mustLibraryResourceAssetJSON(t, escapedID, "res-esc-new")
	if _, err := lib.UpsertUserAsset("owner", oldRaw); err != nil {
		t.Fatal(err)
	}
	canvasPayload, err := json.Marshal(map[string]any{
		"nodes": []map[string]any{
			{
				"id":   "node-1",
				"type": "image",
				"metadata": map[string]any{
					"assetId":    escapedID,
					"storageKey": "resource:res-esc-old",
				},
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	canvas := model.CanvasProject{
		ID: "canvas-escaped", UserID: "owner", Title: "特殊ID画布", Revision: 1,
		PayloadJSON: string(canvasPayload), CreatedAt: now, UpdatedAt: now,
	}
	if err := db.Create(&canvas).Error; err != nil {
		t.Fatal(err)
	}
	if _, err := lib.UpsertUserAsset("owner", newRaw); err == nil || !strings.Contains(err.Error(), "不能替换为其他资源") {
		t.Fatalf("expected quote/backslash asset ID resource swap to be rejected, got %v", err)
	}
}

func TestUpsertUnifiedEntityCardValidatesRepresentationsVoiceAndResourceOwnership(t *testing.T) {
	lib, db := newLibraryFixture(t)
	now := time.Now().UTC()
	for _, res := range []model.Resource{
		{ID: "res-img-1", UserID: "owner", Kind: "image", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "img1.png", CreatedAt: now, UpdatedAt: now},
		{ID: "res-aud-1", UserID: "owner", Kind: "audio", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "voice.mp3", CreatedAt: now, UpdatedAt: now},
		{ID: "res-foreign", UserID: "other", Kind: "image", Status: model.ResourceStatusReady, Provider: "local", ObjectKey: "foreign.png", CreatedAt: now, UpdatedAt: now},
	} {
		if err := db.Create(&res).Error; err != nil {
			t.Fatal(err)
		}
	}

	validEntity := json.RawMessage(`{
		"id":"entity-linwan","kind":"entity","category":"character","title":"林晚","coverUrl":"/api/resources/res-img-1/file","tags":["女主"],
		"data":{
			"definition":{"role":"女主","appearance":"短发黑色风衣","consistencyPrompt":"银框眼镜"},
			"representations":[
				{"id":"rep-1","role":"primary","url":"/api/resources/res-img-1/file","storageKey":"resource:res-img-1","resourceId":"res-img-1"}
			],
			"voice":{"voiceName":"清冷女声","sampleResourceId":"res-aud-1","sampleStorageKey":"resource:res-aud-1","sampleUrl":"/api/resources/res-aud-1/file"}
		}
	}`)
	summary, err := lib.UpsertUserAsset("owner", validEntity)
	if err != nil {
		t.Fatalf("UpsertUserAsset(valid entity) error = %v", err)
	}
	if summary.Kind != "entity" || summary.Category != "character" {
		t.Fatalf("summary = %+v", summary)
	}

	// Foreign resource in representations must be rejected by ownership check.
	foreignEntity := json.RawMessage(`{
		"id":"entity-foreign","kind":"entity","category":"character","title":"非法引用","coverUrl":"","tags":[],
		"data":{
			"definition":{"role":"女主"},
			"representations":[{"id":"rep-1","role":"primary","resourceId":"res-foreign","storageKey":"resource:res-foreign"}]
		}
	}`)
	if _, err := lib.UpsertUserAsset("owner", foreignEntity); err == nil {
		t.Fatal("expected foreign resource in entity representations to fail ownership check")
	}

	// More than 8 representations must be rejected.
	tooMany := json.RawMessage(`{
		"id":"entity-9","kind":"entity","category":"character","title":"超限","coverUrl":"","tags":[],
		"data":{
			"definition":{"role":"女主"},
			"representations":[
				{"id":"1","url":"https://example.com/1.png"},{"id":"2","url":"https://example.com/2.png"},
				{"id":"3","url":"https://example.com/3.png"},{"id":"4","url":"https://example.com/4.png"},
				{"id":"5","url":"https://example.com/5.png"},{"id":"6","url":"https://example.com/6.png"},
				{"id":"7","url":"https://example.com/7.png"},{"id":"8","url":"https://example.com/8.png"},
				{"id":"9","url":"https://example.com/9.png"}
			]
		}
	}`)
	if _, err := lib.UpsertUserAsset("owner", tooMany); err == nil || !strings.Contains(err.Error(), "最多保存 8 张") {
		t.Fatalf("expected >8 representations error, got %v", err)
	}
}

func TestUpsertUnifiedEntityVersionMonotonicAndLockGuard(t *testing.T) {
	lib, _ := newLibraryFixture(t)

	v2Locked := json.RawMessage(`{
		"id":"entity-mono","kind":"entity","category":"character","title":"沈砚","coverUrl":"","tags":[],
		"data":{"version":2,"locked":true,"definition":{"role":"掌柜"}}
	}`)
	if _, err := lib.UpsertUserAsset("owner", v2Locked); err != nil {
		t.Fatalf("seed v2 locked entity failed: %v", err)
	}

	// Version downgrade (v2 -> v1) must be rejected with 409 Conflict.
	downgrade := json.RawMessage(`{
		"id":"entity-mono","kind":"entity","category":"character","title":"沈砚","coverUrl":"","tags":[],
		"data":{"version":1,"locked":false,"definition":{"role":"旧版"}}
	}`)
	if _, err := lib.UpsertUserAsset("owner", downgrade); err == nil || !strings.Contains(err.Error(), "升版至 v2") {
		t.Fatalf("expected monotonic version downgrade rejection, got %v", err)
	}

	// Bumping version while keeping locked=true must be rejected with 409 Conflict.
	bumpWhileLocked := json.RawMessage(`{
		"id":"entity-mono","kind":"entity","category":"character","title":"沈砚","coverUrl":"","tags":[],
		"data":{"version":3,"locked":true,"definition":{"role":"私自改版"}}
	}`)
	if _, err := lib.UpsertUserAsset("owner", bumpWhileLocked); err == nil || !strings.Contains(err.Error(), "已定稿锁定") {
		t.Fatalf("expected locked-version-bump rejection, got %v", err)
	}

	// Unlocking at same version v2 succeeds, then bumping to v3 succeeds.
	unlock := json.RawMessage(`{
		"id":"entity-mono","kind":"entity","category":"character","title":"沈砚","coverUrl":"","tags":[],
		"data":{"version":2,"locked":false,"definition":{"role":"掌柜"}}
	}`)
	if _, err := lib.UpsertUserAsset("owner", unlock); err != nil {
		t.Fatalf("expected unlock at v2 to succeed, got %v", err)
	}
	v3 := json.RawMessage(`{
		"id":"entity-mono","kind":"entity","category":"character","title":"沈砚","coverUrl":"","tags":[],
		"data":{"version":3,"locked":false,"definition":{"role":"掌柜改版"}}
	}`)
	if _, err := lib.UpsertUserAsset("owner", v3); err != nil {
		t.Fatalf("expected bump to v3 after unlock to succeed, got %v", err)
	}
}
