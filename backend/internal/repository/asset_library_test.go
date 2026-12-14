package repository

import (
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"infinite-canvas/backend/internal/model"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
)

func newAssetLibraryTestRepository(t *testing.T) (*Repository, *gorm.DB) {
	t.Helper()
	db, err := gorm.Open(sqlite.Open(fmt.Sprintf("file:asset-library-test-%d?mode=memory&cache=shared", time.Now().UnixNano())), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&model.Asset{}, &model.AssetFolder{}); err != nil {
		t.Fatal(err)
	}
	return New(db), db
}

func TestUserAssetsPagePaginatesAndIsolatesUsers(t *testing.T) {
	repo, db := newAssetLibraryTestRepository(t)
	now := time.Now().UTC()
	for _, asset := range []model.Asset{
		{ID: "asset-1", UserID: "user-1", Kind: "image", Category: model.AssetCategoryMaterial, Status: model.AssetVersionStatusConfirmed, Title: "海边", PayloadJSON: `{"id":"asset-1","title":"海边"}`, CreatedAt: now, UpdatedAt: now},
		{ID: "asset-2", UserID: "user-1", Kind: "image", Category: model.AssetCategoryMaterial, Status: model.AssetVersionStatusConfirmed, Title: "室内", PayloadJSON: `{"id":"asset-2","title":"室内"}`, CreatedAt: now, UpdatedAt: now.Add(time.Second)},
		{ID: "asset-3", UserID: "user-1", Kind: "text", Category: model.AssetCategoryOther, Status: model.AssetVersionStatusConfirmed, Title: "提示词", PayloadJSON: `{"id":"asset-3","title":"提示词"}`, CreatedAt: now, UpdatedAt: now.Add(2 * time.Second)},
		{ID: "asset-4", UserID: "user-2", Kind: "image", Category: model.AssetCategoryMaterial, Status: model.AssetVersionStatusConfirmed, Title: "他人素材", PayloadJSON: `{"id":"asset-4","title":"他人素材"}`, CreatedAt: now, UpdatedAt: now},
	} {
		if err := db.Create(&asset).Error; err != nil {
			t.Fatal(err)
		}
	}

	assets, total, err := repo.UserAssetsPage("user-1", 2, 1, UserAssetPageFilter{Kind: "image", Status: "active"})
	if err != nil {
		t.Fatal(err)
	}
	if total != 2 || len(assets) != 1 || assets[0].ID != "asset-1" {
		t.Fatalf("page result = total %d, assets %#v; want total 2 and asset-1", total, assets)
	}
}

func TestDeleteAssetFolderMovesAssetsToUncategorized(t *testing.T) {
	repo, db := newAssetLibraryTestRepository(t)
	now := time.Now().UTC()
	folder := model.AssetFolder{ID: "folder-1", UserID: "user-1", Name: "灵感", NameKey: "灵感", Position: 0, CreatedAt: now, UpdatedAt: now}
	asset := model.Asset{ID: "asset-1", UserID: "user-1", FolderID: folder.ID, Kind: "image", Category: model.AssetCategoryMaterial, Status: model.AssetVersionStatusConfirmed, Title: "海边", PayloadJSON: `{"id":"asset-1","folderId":"folder-1"}`, CreatedAt: now, UpdatedAt: now}
	if err := db.Create(&folder).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&asset).Error; err != nil {
		t.Fatal(err)
	}

	deletedIDs, err := repo.DeleteAssetFolder("user-1", folder.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(deletedIDs) != 1 || deletedIDs[0] != folder.ID {
		t.Fatalf("deletedIDs = %v, want [%s]", deletedIDs, folder.ID)
	}
	var moved model.Asset
	if err := db.First(&moved, "id = ?", asset.ID).Error; err != nil {
		t.Fatal(err)
	}
	if moved.FolderID != "" || strings.Contains(moved.PayloadJSON, "folderId") {
		t.Fatalf("asset after folder deletion = %#v", moved)
	}
}

func TestMoveUserAssetsToFolderRejectsMissingFolder(t *testing.T) {
	repo, db := newAssetLibraryTestRepository(t)
	now := time.Now().UTC()
	asset := model.Asset{ID: "asset-1", UserID: "user-1", Kind: "image", Category: model.AssetCategoryMaterial, Status: model.AssetVersionStatusConfirmed, Title: "海边", PayloadJSON: `{"id":"asset-1"}`, CreatedAt: now, UpdatedAt: now}
	if err := db.Create(&asset).Error; err != nil {
		t.Fatal(err)
	}
	if err := repo.MoveUserAssetsToFolder("user-1", []string{"asset-1"}, "missing-folder"); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("move error = %v, want record-not-found", err)
	}
	var unchanged model.Asset
	if err := db.First(&unchanged, "id = ?", "asset-1").Error; err != nil {
		t.Fatal(err)
	}
	if unchanged.FolderID != "" {
		t.Fatalf("missing folder caused assignment: %#v", unchanged)
	}
}

func TestAssignUserAssetFolderDoesNotOverwriteConcurrentPayload(t *testing.T) {
	repo, db := newAssetLibraryTestRepository(t)
	now := time.Now().UTC()
	original := `{"id":"asset-1","source":"生成任务","folderId":""}`
	updated := `{"id":"asset-1","source":"生成任务","title":"已物化","folderId":""}`
	asset := model.Asset{ID: "asset-1", UserID: "user-1", Kind: "image", Category: model.AssetCategoryMaterial, Status: model.AssetVersionStatusConfirmed, Title: "海边", PayloadJSON: original, CreatedAt: now, UpdatedAt: now}
	if err := db.Create(&asset).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.Asset{}).Where("id = ?", asset.ID).Update("payload_json", updated).Error; err != nil {
		t.Fatal(err)
	}
	patched, err := assetPayloadWithFolder(original, "folder-1", now)
	if err != nil {
		t.Fatal(err)
	}
	ok, err := repo.AssignUserAssetFolder("user-1", "asset-1", "folder-1", patched, original, now)
	if err != nil {
		t.Fatal(err)
	}
	if ok {
		t.Fatal("stale folder assignment succeeded")
	}
	var stored model.Asset
	if err := db.First(&stored, "id = ?", "asset-1").Error; err != nil {
		t.Fatal(err)
	}
	if stored.FolderID != "" || stored.PayloadJSON != updated {
		t.Fatalf("generation payload overwritten: %#v", stored)
	}
}

func TestMoveUserAssetsToFolderRollsBackWhenAnyAssetIsForeign(t *testing.T) {
	repo, db := newAssetLibraryTestRepository(t)
	now := time.Now().UTC()
	folder := model.AssetFolder{ID: "folder-1", UserID: "user-1", Name: "灵感", NameKey: "灵感", Position: 0, CreatedAt: now, UpdatedAt: now}
	assets := []model.Asset{
		{ID: "asset-1", UserID: "user-1", Kind: "image", Category: model.AssetCategoryMaterial, Status: model.AssetVersionStatusConfirmed, Title: "海边", PayloadJSON: `{"id":"asset-1"}`, CreatedAt: now, UpdatedAt: now},
		{ID: "asset-2", UserID: "user-2", Kind: "image", Category: model.AssetCategoryMaterial, Status: model.AssetVersionStatusConfirmed, Title: "他人素材", PayloadJSON: `{"id":"asset-2"}`, CreatedAt: now, UpdatedAt: now},
	}
	if err := db.Create(&folder).Error; err != nil {
		t.Fatal(err)
	}
	for index := range assets {
		if err := db.Create(&assets[index]).Error; err != nil {
			t.Fatal(err)
		}
	}

	if err := repo.MoveUserAssetsToFolder("user-1", []string{"asset-1", "asset-2"}, folder.ID); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("move error = %v, want record-not-found", err)
	}
	var unchanged model.Asset
	if err := db.First(&unchanged, "id = ?", "asset-1").Error; err != nil {
		t.Fatal(err)
	}
	if unchanged.FolderID != "" {
		t.Fatalf("foreign asset caused partial move: %#v", unchanged)
	}
}

func TestUserAssetsPageFiltersFavoriteRecentProjectBeforePagination(t *testing.T) {
	repo, db := newAssetLibraryTestRepository(t)
	now := time.Now().UTC()
	create := func(asset model.Asset) {
		t.Helper()
		if err := db.Create(&asset).Error; err != nil {
			t.Fatal(err)
		}
	}
	for index := 1; index <= 125; index++ {
		id := fmt.Sprintf("fav-%03d", index)
		create(model.Asset{
			ID: id, UserID: "user-1", Kind: "image", Category: model.AssetCategoryMaterial, Status: model.AssetVersionStatusConfirmed,
			Title: id, PayloadJSON: fmt.Sprintf(`{"id":%q,"title":%q,"metadata":{"favorite":true}}`, id, id),
			CreatedAt: now, UpdatedAt: now.Add(time.Duration(index) * time.Second),
		})
	}
	create(model.Asset{
		ID: "plain-old", UserID: "user-1", Kind: "image", Category: model.AssetCategoryMaterial, Status: model.AssetVersionStatusConfirmed,
		Title: "普通旧素材", PayloadJSON: `{"id":"plain-old","title":"普通旧素材","metadata":{"favorite":false}}`,
		CreatedAt: now.Add(-40 * 24 * time.Hour), UpdatedAt: now.Add(-40 * 24 * time.Hour),
	})
	create(model.Asset{
		ID: "recent-plain", UserID: "user-1", Kind: "text", Category: model.AssetCategoryOther, Status: model.AssetVersionStatusConfirmed,
		Title: "最近文本", PayloadJSON: `{"id":"recent-plain","title":"最近文本","metadata":{"projectName":"海边剧"}}`,
		CreatedAt: now, UpdatedAt: now.Add(200 * time.Second),
	})
	create(model.Asset{
		ID: "named-project", UserID: "user-1", Kind: "image", Category: model.AssetCategoryMaterial, Status: model.AssetVersionStatusConfirmed,
		Title: "具名项目", PayloadJSON: `{"id":"named-project","title":"具名项目","metadata":{"projectName":" 海边剧 "}}`,
		CreatedAt: now, UpdatedAt: now.Add(201 * time.Second),
	})
	create(model.Asset{
		ID: "linked-project", UserID: "user-1", Kind: "image", Category: model.AssetCategoryMaterial, Status: model.AssetVersionStatusConfirmed,
		Title: "已关联", PayloadJSON: `{"id":"linked-project","title":"已关联","metadata":{"projectIds":["p-1"]}}`,
		CreatedAt: now, UpdatedAt: now.Add(202 * time.Second),
	})
	create(model.Asset{
		ID: "unlinked-project", UserID: "user-1", Kind: "image", Category: model.AssetCategoryMaterial, Status: model.AssetVersionStatusConfirmed,
		Title: "未关联", PayloadJSON: `{"id":"unlinked-project","title":"未关联","metadata":{}}`,
		CreatedAt: now, UpdatedAt: now.Add(203 * time.Second),
	})
	create(model.Asset{
		ID: "other-user", UserID: "user-2", Kind: "image", Category: model.AssetCategoryMaterial, Status: model.AssetVersionStatusConfirmed,
		Title: "他人收藏", PayloadJSON: `{"id":"other-user","metadata":{"favorite":true}}`,
		CreatedAt: now, UpdatedAt: now,
	})

	page1, total, err := repo.UserAssetsPage("user-1", 1, 40, UserAssetPageFilter{Status: "active", Favorite: true})
	if err != nil {
		t.Fatal(err)
	}
	if total != 125 || len(page1) != 40 || page1[0].ID != "fav-125" || page1[39].ID != "fav-086" {
		t.Fatalf("favorite page1 = total %d ids %s", total, assetIDs(page1))
	}
	page2, total, err := repo.UserAssetsPage("user-1", 2, 40, UserAssetPageFilter{Status: "active", Favorite: true})
	if err != nil {
		t.Fatal(err)
	}
	if total != 125 || len(page2) != 40 || page2[0].ID != "fav-085" || page2[39].ID != "fav-046" {
		t.Fatalf("favorite page2 = total %d ids %s", total, assetIDs(page2))
	}
	page4, total, err := repo.UserAssetsPage("user-1", 4, 40, UserAssetPageFilter{Status: "active", Favorite: true})
	if err != nil {
		t.Fatal(err)
	}
	if total != 125 || len(page4) != 5 || page4[0].ID != "fav-005" || page4[4].ID != "fav-001" {
		t.Fatalf("favorite page4 = total %d ids %s", total, assetIDs(page4))
	}
	for _, item := range page1 {
		for _, other := range page2 {
			if item.ID == other.ID {
				t.Fatalf("favorite pages overlap on %s", item.ID)
			}
		}
	}

	recent, recentTotal, err := repo.UserAssetsPage("user-1", 1, 40, UserAssetPageFilter{Status: "active", Recent: true})
	if err != nil {
		t.Fatal(err)
	}
	if recentTotal != 129 || len(recent) != 40 {
		t.Fatalf("recent = total %d count %d ids %s", recentTotal, len(recent), assetIDs(recent))
	}
	for _, item := range recent {
		if item.ID == "plain-old" {
			t.Fatal("recent page included a 40-day-old asset")
		}
	}

	named, namedTotal, err := repo.UserAssetsPage("user-1", 1, 40, UserAssetPageFilter{Status: "active", Project: "海边剧"})
	if err != nil {
		t.Fatal(err)
	}
	if namedTotal != 2 || !assetIDSet(named).Equal("recent-plain", "named-project") {
		t.Fatalf("named project = total %d ids %s", namedTotal, assetIDs(named))
	}
	linked, linkedTotal, err := repo.UserAssetsPage("user-1", 1, 40, UserAssetPageFilter{Status: "active", Project: "已关联项目"})
	if err != nil {
		t.Fatal(err)
	}
	if linkedTotal != 1 || len(linked) != 1 || linked[0].ID != "linked-project" {
		t.Fatalf("linked project = total %d ids %s", linkedTotal, assetIDs(linked))
	}
	unlinked, unlinkedTotal, err := repo.UserAssetsPage("user-1", 1, 40, UserAssetPageFilter{Status: "active", Project: "未关联项目"})
	if err != nil {
		t.Fatal(err)
	}
	if unlinkedTotal != 127 || len(unlinked) != 40 {
		t.Fatalf("unlinked project total = %d count %d", unlinkedTotal, len(unlinked))
	}

	favoriteCount, recentCount, err := repo.UserAssetQuickFilterCounts("user-1")
	if err != nil {
		t.Fatal(err)
	}
	if favoriteCount != 125 || recentCount != 129 {
		t.Fatalf("quick counts favorite=%d recent=%d", favoriteCount, recentCount)
	}

	projectRows, err := repo.UserAssetProjectCounts("user-1")
	if err != nil {
		t.Fatal(err)
	}
	projectCounts := facetCountMap(projectRows)
	if projectCounts["海边剧"] != 2 || projectCounts["已关联项目"] != 1 || projectCounts["未关联项目"] != 127 || len(projectCounts) != 3 {
		t.Fatalf("project counts = %#v", projectCounts)
	}
}

func TestUserAssetsPageFiltersGeneratedBeforePagination(t *testing.T) {
	repo, db := newAssetLibraryTestRepository(t)
	now := time.Now().UTC()
	create := func(asset model.Asset) {
		t.Helper()
		if err := db.Create(&asset).Error; err != nil {
			t.Fatal(err)
		}
	}
	for index := 1; index <= 80; index++ {
		id := fmt.Sprintf("plain-%03d", index)
		create(model.Asset{
			ID: id, UserID: "user-1", Kind: "image", Category: model.AssetCategoryMaterial, Status: model.AssetVersionStatusConfirmed,
			Title: id, PayloadJSON: fmt.Sprintf(`{"id":%q,"title":%q,"source":"Canvas"}`, id, id),
			CreatedAt: now, UpdatedAt: now.Add(time.Duration(200+index) * time.Second),
		})
	}
	for index := 1; index <= 110; index++ {
		id := fmt.Sprintf("gen-img-%03d", index)
		create(model.Asset{
			ID: id, UserID: "user-1", Kind: "image", Category: model.AssetCategoryMaterial, Status: model.AssetVersionStatusConfirmed,
			Title: id, PayloadJSON: fmt.Sprintf(`{"id":%q,"title":%q,"source":"生成任务"}`, id, id),
			CreatedAt: now, UpdatedAt: now.Add(time.Duration(index) * time.Second),
		})
	}
	for index := 1; index <= 10; index++ {
		id := fmt.Sprintf("gen-key-%03d", index)
		create(model.Asset{
			ID: id, UserID: "user-1", Kind: "video", Category: model.AssetCategoryMaterial, Status: model.AssetVersionStatusConfirmed,
			Title: id, PayloadJSON: fmt.Sprintf(`{"id":%q,"title":%q,"metadata":{"generationEffectKey":"seedance"}}`, id, id),
			CreatedAt: now, UpdatedAt: now.Add(time.Duration(110+index) * time.Second),
		})
	}
	for index := 1; index <= 5; index++ {
		id := fmt.Sprintf("gen-audio-%03d", index)
		create(model.Asset{
			ID: id, UserID: "user-1", Kind: "audio", Category: model.AssetCategoryMaterial, Status: model.AssetVersionStatusConfirmed,
			Title: id, PayloadJSON: fmt.Sprintf(`{"id":%q,"title":%q,"source":"生成任务"}`, id, id),
			CreatedAt: now, UpdatedAt: now.Add(time.Duration(120+index) * time.Second),
		})
	}
	create(model.Asset{
		ID: "gen-text", UserID: "user-1", Kind: "text", Category: model.AssetCategoryOther, Status: model.AssetVersionStatusConfirmed,
		Title: "生成文本", PayloadJSON: `{"id":"gen-text","source":"生成任务"}`, CreatedAt: now, UpdatedAt: now.Add(400 * time.Second),
	})
	create(model.Asset{
		ID: "gen-archived", UserID: "user-1", Kind: "image", Category: model.AssetCategoryMaterial, Status: model.AssetVersionStatusArchived,
		Title: "归档生成", PayloadJSON: `{"id":"gen-archived","source":"生成任务"}`, CreatedAt: now, UpdatedAt: now.Add(401 * time.Second),
	})
	create(model.Asset{
		ID: "gen-entity", UserID: "user-1", Kind: "entity", Category: model.AssetCategoryOther, Status: model.AssetVersionStatusConfirmed,
		Title: "角色", PayloadJSON: `{"id":"gen-entity","source":"生成任务"}`, CreatedAt: now, UpdatedAt: now.Add(402 * time.Second),
	})
	create(model.Asset{
		ID: "gen-other", UserID: "user-2", Kind: "image", Category: model.AssetCategoryMaterial, Status: model.AssetVersionStatusConfirmed,
		Title: "他人生成", PayloadJSON: `{"id":"gen-other","source":"生成任务"}`, CreatedAt: now, UpdatedAt: now,
	})

	unfiltered, unfilteredTotal, err := repo.UserAssetsPage("user-1", 1, 120, UserAssetPageFilter{Status: "active"})
	if err != nil {
		t.Fatal(err)
	}
	if unfilteredTotal != 207 || len(unfiltered) != 120 {
		t.Fatalf("unfiltered page1 = total %d count %d", unfilteredTotal, len(unfiltered))
	}

	page1, total, err := repo.UserAssetsPage("user-1", 1, 40, UserAssetPageFilter{Status: "active", Generated: true})
	if err != nil {
		t.Fatal(err)
	}
	if total != 125 || len(page1) != 40 {
		t.Fatalf("generated page1 = total %d count %d ids %s", total, len(page1), assetIDs(page1))
	}
	if page1[0].ID != "gen-audio-005" {
		t.Fatalf("generated page1 newest = %s", page1[0].ID)
	}
	for _, item := range page1 {
		if strings.HasPrefix(item.ID, "plain-") || item.ID == "gen-text" || item.ID == "gen-archived" {
			t.Fatalf("generated page included %s", item.ID)
		}
	}

	page2, total, err := repo.UserAssetsPage("user-1", 2, 40, UserAssetPageFilter{Status: "active", Generated: true})
	if err != nil {
		t.Fatal(err)
	}
	if total != 125 || len(page2) != 40 || page2[0].ID != "gen-img-085" {
		t.Fatalf("generated page2 = total %d ids %s", total, assetIDs(page2))
	}
	page4, total, err := repo.UserAssetsPage("user-1", 4, 40, UserAssetPageFilter{Status: "active", Generated: true})
	if err != nil {
		t.Fatal(err)
	}
	if total != 125 || len(page4) != 5 || page4[4].ID != "gen-img-001" {
		t.Fatalf("generated page4 = total %d ids %s", total, assetIDs(page4))
	}
	seen := map[string]bool{}
	for _, item := range append(append(append([]model.Asset{}, page1...), page2...), page4...) {
		if seen[item.ID] {
			t.Fatalf("generated pages overlap on %s", item.ID)
		}
		seen[item.ID] = true
	}
	if !seen["gen-img-001"] {
		t.Fatal("generated records beyond the first unfiltered page were missing")
	}

	images, imageTotal, err := repo.UserAssetsPage("user-1", 1, 40, UserAssetPageFilter{Status: "active", Generated: true, Kind: "image"})
	if err != nil {
		t.Fatal(err)
	}
	if imageTotal != 110 || len(images) != 40 || images[0].Kind != "image" {
		t.Fatalf("generated images = total %d count %d", imageTotal, len(images))
	}

	generatedTotal, kindRows, err := repo.UserAssetGeneratedCounts("user-1")
	if err != nil {
		t.Fatal(err)
	}
	if generatedTotal != 125 {
		t.Fatalf("generated total = %d", generatedTotal)
	}
	kindCounts := facetCountMap(kindRows)
	if kindCounts["image"] != 110 || kindCounts["video"] != 10 || kindCounts["audio"] != 5 || kindCounts["text"] != 0 || len(kindCounts) != 3 {
		t.Fatalf("generated kind counts = %#v", kindCounts)
	}
}

func TestUserAssetProjectCountsIncludesActiveEntitiesAndExcludesArchived(t *testing.T) {
	repo, db := newAssetLibraryTestRepository(t)
	now := time.Now().UTC()
	create := func(asset model.Asset) {
		t.Helper()
		if err := db.Create(&asset).Error; err != nil {
			t.Fatal(err)
		}
	}
	create(model.Asset{
		ID: "named", UserID: "user-1", Kind: "image", Category: model.AssetCategoryMaterial, Status: model.AssetVersionStatusConfirmed,
		Title: "海边", PayloadJSON: `{"id":"named","metadata":{"projectName":"海边剧"}}`, CreatedAt: now, UpdatedAt: now,
	})
	create(model.Asset{
		ID: "archived", UserID: "user-1", Kind: "image", Category: model.AssetCategoryMaterial, Status: model.AssetVersionStatusArchived,
		Title: "归档", PayloadJSON: `{"id":"archived","metadata":{"projectName":"归档项目"}}`, CreatedAt: now, UpdatedAt: now,
	})
	create(model.Asset{
		ID: "entity", UserID: "user-1", Kind: "entity", Category: model.AssetCategoryCharacter, Status: model.AssetVersionStatusConfirmed,
		Title: "角色", PayloadJSON: `{"id":"entity","metadata":{"projectName":"角色项目"}}`, CreatedAt: now, UpdatedAt: now,
	})
	create(model.Asset{
		ID: "plain", UserID: "user-1", Kind: "image", Category: model.AssetCategoryMaterial, Status: model.AssetVersionStatusConfirmed,
		Title: "普通", PayloadJSON: `{"id":"plain","metadata":{}}`, CreatedAt: now, UpdatedAt: now,
	})

	rows, err := repo.UserAssetProjectCounts("user-1")
	if err != nil {
		t.Fatal(err)
	}
	got := facetCountMap(rows)
	if got["海边剧"] != 1 || got["未关联项目"] != 1 || got["角色项目"] != 1 || got["归档项目"] != 0 || len(got) != 3 {
		t.Fatalf("active project counts = %#v", got)
	}
}

func TestUserAssetsPageSupportsEntityCardsSearchCanvasFilterAndTwoLevelFolders(t *testing.T) {
	repo, db := newAssetLibraryTestRepository(t)
	now := time.Now().UTC()
	root := model.AssetFolder{ID: "folder-root", UserID: "user-1", Name: "雨夜短剧", NameKey: "雨夜短剧", Position: 0, CreatedAt: now, UpdatedAt: now}
	child := model.AssetFolder{ID: "folder-child", UserID: "user-1", ParentID: root.ID, Name: "主角定妆", NameKey: "主角定妆", Position: 1, CreatedAt: now, UpdatedAt: now}
	otherRoot := model.AssetFolder{ID: "folder-other", UserID: "user-1", Name: "道具", NameKey: "道具", Position: 2, CreatedAt: now, UpdatedAt: now}
	for _, f := range []model.AssetFolder{root, child, otherRoot} {
		if err := db.Create(&f).Error; err != nil {
			t.Fatal(err)
		}
	}
	for _, item := range []model.Asset{
		{
			ID: "char-1", UserID: "user-1", FolderID: child.ID, Kind: "entity", Category: model.AssetCategoryCharacter, Status: model.AssetVersionStatusConfirmed,
			Title: "林晚",
			PayloadJSON: `{
				"id":"char-1","kind":"entity","category":"character","title":"林晚","folderId":"folder-child","coverUrl":"","tags":["女主"],
				"metadata":{"canvasId":"canvas-rain","projectName":"雨夜短剧"},
				"data":{"definition":{"role":"女主","appearance":"短发风衣","aliases":["晚晚"],"consistencyPrompt":"银框眼镜","voiceAge":"25岁","voiceLanguage":"普通话"},"voice":{"voiceName":"冷静女声","timbre":"清冷"}}
			}`,
			CreatedAt: now, UpdatedAt: now.Add(2 * time.Second),
		},
		{
			ID: "env-1", UserID: "user-1", FolderID: root.ID, Kind: "entity", Category: model.AssetCategoryEnvironment, Status: model.AssetVersionStatusConfirmed,
			Title: "雨夜便利店",
			PayloadJSON: `{
				"id":"env-1","kind":"entity","category":"environment","title":"雨夜便利店","folderId":"folder-root","coverUrl":"","tags":[],
				"metadata":{"projectName":"雨夜短剧"},
				"data":{"definition":{"description":"霓虹冷雨街头","lighting":"青橙霓虹反光","atmosphere":"潮湿压抑","architecture":"日式老街角楼"}}
			}`,
			CreatedAt: now, UpdatedAt: now.Add(time.Second),
		},
		{
			ID: "prop-1", UserID: "user-1", FolderID: otherRoot.ID, Kind: "entity", Category: model.AssetCategoryProp, Status: model.AssetVersionStatusConfirmed,
			Title: "旧怀表",
			PayloadJSON: `{
				"id":"prop-1","kind":"entity","category":"prop","title":"旧怀表","folderId":"folder-other","coverUrl":"","tags":[],
				"data":{"definition":{"material":"做旧黄铜","sizeScale":"掌心大小","usage":"开启密室机关"}}
			}`,
			CreatedAt: now, UpdatedAt: now,
		},
		{
			ID: "legacy-project-char-1", UserID: "user-1", FolderID: root.ID, Kind: "entity", Category: model.AssetCategoryCharacter, Status: model.AssetVersionStatusConfirmed,
			PrimaryVersionID: "ver-legacy-1",
			Title:            "旧项目版本化角色",
			PayloadJSON: `{
				"id":"legacy-project-char-1","kind":"entity","category":"character","primaryVersionId":"ver-legacy-1","title":"旧项目版本化角色","coverUrl":"","tags":[],
				"data":{"definition":{"appearance":"仅项目工作台维护"}}
			}`,
			CreatedAt: now, UpdatedAt: now,
		},
	} {
		if err := db.Create(&item).Error; err != nil {
			t.Fatal(err)
		}
	}

	// Parent folder filter matches both direct and child-folder assets.
	rootID := root.ID
	inRoot, total, err := repo.UserAssetsPage("user-1", 1, 20, UserAssetPageFilter{Status: "active", FolderID: &rootID})
	if err != nil {
		t.Fatal(err)
	}
	if total != 2 || !assetIDSet(inRoot).Equal("char-1", "env-1") {
		t.Fatalf("parent folder query = total %d ids %s", total, assetIDs(inRoot))
	}

	// Child folder filter matches only direct child assets.
	childID := child.ID
	inChild, total, err := repo.UserAssetsPage("user-1", 1, 20, UserAssetPageFilter{Status: "active", FolderID: &childID})
	if err != nil {
		t.Fatal(err)
	}
	if total != 1 || inChild[0].ID != "char-1" {
		t.Fatalf("child folder query = total %d ids %s", total, assetIDs(inChild))
	}

	// Empty folderId matches only uncategorized, never root folders' children.
	emptyFolder := ""
	inEmpty, total, err := repo.UserAssetsPage("user-1", 1, 20, UserAssetPageFilter{Status: "active", FolderID: &emptyFolder})
	if err != nil {
		t.Fatal(err)
	}
	if total != 0 || len(inEmpty) != 0 {
		t.Fatalf("empty folderId query leaked rows = total %d ids %s", total, assetIDs(inEmpty))
	}

	// Legacy versioned project characters (primary_version_id != '') stay excluded from unified library list.
	allUnified, allTotal, err := repo.UserAssetsPage("user-1", 1, 20, UserAssetPageFilter{Status: "active"})
	if err != nil {
		t.Fatal(err)
	}
	if allTotal != 3 || !assetIDSet(allUnified).Equal("char-1", "env-1", "prop-1") {
		t.Fatalf("unified assets leaked versioned project character = total %d ids %s", allTotal, assetIDs(allUnified))
	}

	// Entity search matches all definition/voice scalar fields and aliases via json_each without leaking JSON keys.
	for _, tc := range []struct {
		query string
		want  string
	}{
		{"银框眼镜", "char-1"},
		{"晚晚", "char-1"},
		{"冷静女声", "char-1"},
		{"25岁", "char-1"},
		{"普通话", "char-1"},
		{"青橙霓虹反光", "env-1"},
		{"潮湿压抑", "env-1"},
		{"日式老街角楼", "env-1"},
		{"做旧黄铜", "prop-1"},
		{"掌心大小", "prop-1"},
		{"开启密室机关", "prop-1"},
	} {
		rows, matchTotal, searchErr := repo.UserAssetsPage("user-1", 1, 20, UserAssetPageFilter{Status: "active", Query: tc.query})
		if searchErr != nil || matchTotal != 1 || rows[0].ID != tc.want {
			t.Fatalf("query %q = total %d ids %s err=%v want %s", tc.query, matchTotal, assetIDs(rows), searchErr, tc.want)
		}
	}
	leaked, leakTotal, err := repo.UserAssetsPage("user-1", 1, 20, UserAssetPageFilter{Status: "active", Query: "consistencyPrompt"})
	if err != nil || leakTotal != 0 || len(leaked) != 0 {
		t.Fatalf("entity JSON key search leaked %d rows: %s", leakTotal, assetIDs(leaked))
	}

	// Deleting an entity card referenced by a canvas node is blocked by business reference guards.
	if err := db.AutoMigrate(&model.CanvasProject{}, &model.Project{}, &model.Shot{}, &model.ProjectAssetLink{}, &model.ProjectAssetCandidate{}, &model.AssetVersion{}, &model.ShotAssetReference{}, &model.CharacterVoiceBinding{}, &model.AssetRepresentation{}); err != nil {
		t.Fatal(err)
	}
	canvas := model.CanvasProject{
		ID:          "canvas-ref-1",
		UserID:      "user-1",
		Title:       "雨夜短剧画布",
		PayloadJSON: `{"nodes":[{"id":"node-char-1","type":"text","metadata":{"characterAssetId":"char-1","characterName":"林晚"}}]}`,
		CreatedAt:   now,
		UpdatedAt:   now,
	}
	if err := db.Create(&canvas).Error; err != nil {
		t.Fatal(err)
	}
	refs, err := repo.AssetBusinessReferences("user-1", "char-1")
	if err != nil {
		t.Fatal(err)
	}
	if len(refs) != 1 || refs[0].Kind != "画布" || refs[0].ID != "canvas-ref-1" || refs[0].Title != "雨夜短剧画布" {
		t.Fatalf("AssetBusinessReferences(char-1) = %#v", refs)
	}
	if err := repo.DeleteAssetAndResources("user-1", "char-1", nil, nil); !errors.Is(err, ErrResourceCleanupStillReferenced) {
		t.Fatalf("DeleteAssetAndResources(char-1) = %v, want ErrResourceCleanupStillReferenced", err)
	}
	if err := db.Delete(&canvas).Error; err != nil {
		t.Fatal(err)
	}

	// Deleting parent folder removes child folders, returns all deleted IDs, and uncategorizes assets in both levels.
	deletedIDs, err := repo.DeleteAssetFolder("user-1", root.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(deletedIDs) != 2 || deletedIDs[0] != root.ID || deletedIDs[1] != child.ID {
		t.Fatalf("deletedIDs = %v, want [%s %s]", deletedIDs, root.ID, child.ID)
	}
	folders, err := repo.AssetFolders("user-1")
	if err != nil {
		t.Fatal(err)
	}
	if len(folders) != 1 || folders[0].ID != otherRoot.ID {
		t.Fatalf("remaining folders = %#v", folders)
	}
	for _, id := range []string{"char-1", "env-1"} {
		var moved model.Asset
		if err := db.First(&moved, "id = ?", id).Error; err != nil {
			t.Fatal(err)
		}
		if moved.FolderID != "" || strings.Contains(moved.PayloadJSON, "folderId") {
			t.Fatalf("asset %s still bound to deleted folder: %#v", id, moved)
		}
	}
}

func TestUserAssetsPageFiltersPersonalBeforePaginationAndScopesSearch(t *testing.T) {
	repo, db := newAssetLibraryTestRepository(t)
	now := time.Now().UTC()
	create := func(asset model.Asset) {
		t.Helper()
		if err := db.Create(&asset).Error; err != nil {
			t.Fatal(err)
		}
	}

	// 37 uncollected generated media rows (newest timestamps so naive page 1 would be mostly empty).
	for index := 1; index <= 37; index++ {
		id := fmt.Sprintf("history-%02d", index)
		payload := fmt.Sprintf(`{"id":%q,"title":%q,"source":"生成任务","coverUrl":"https://cdn.example.com/%s.png","metadata":{"generationEffectKey":"eff-%d","projectName":"历史项目"}}`, id, id, id, index)
		if index%2 == 0 {
			payload = fmt.Sprintf(`{"id":%q,"title":%q,"coverUrl":"https://cdn.example.com/%s.mp4","metadata":{"generationEffectKey":"eff-%d"}}`, id, id, id, index)
		}
		kind := "image"
		if index%2 == 0 {
			kind = "video"
		}
		create(model.Asset{
			ID: id, UserID: "user-1", Kind: kind, Category: model.AssetCategoryMaterial, Status: model.AssetVersionStatusConfirmed,
			Title: id, PayloadJSON: payload, CreatedAt: now, UpdatedAt: now.Add(time.Duration(500+index) * time.Second),
		})
	}

	// 118 plain uploaded rows with minimal JSON (no source, no metadata) + coverUrl to verify NULL-safety and search precision.
	for index := 1; index <= 118; index++ {
		id := fmt.Sprintf("personal-%03d", index)
		extra := ""
		if index == 118 {
			extra = `,"tags":["tag-only-marker"],"metadata":{"projectName":"project-only-marker"}`
		}
		create(model.Asset{
			ID: id, UserID: "user-1", Kind: "image", Category: model.AssetCategoryMaterial, Status: model.AssetVersionStatusConfirmed,
			Title: id, PayloadJSON: fmt.Sprintf(`{"id":%q,"title":%q,"coverUrl":"https://cdn.example.com/%s.png"%s}`, id, id, id, extra),
			CreatedAt: now, UpdatedAt: now.Add(time.Duration(index) * time.Second),
		})
	}

	// 5 promoted/non-media rows that belong in Personal Library even though they reference generation tasks.
	create(model.Asset{
		ID: "saved-gen", UserID: "user-1", Kind: "image", Category: model.AssetCategoryMaterial, Status: model.AssetVersionStatusConfirmed,
		Title: "手动入库生成图", PayloadJSON: `{"id":"saved-gen","title":"手动入库生成图","source":"生成任务","metadata":{"savedToLibrary":true}}`,
		CreatedAt: now, UpdatedAt: now.Add(200 * time.Second),
	})
	create(model.Asset{
		ID: "canvas-manual-gen", UserID: "user-1", Kind: "video", Category: model.AssetCategoryMaterial, Status: model.AssetVersionStatusConfirmed,
		Title: "画布手动保存视频", PayloadJSON: `{"id":"canvas-manual-gen","title":"画布手动保存视频","source":"生成任务","metadata":{"source":"canvas-manual"}}`,
		CreatedAt: now, UpdatedAt: now.Add(201 * time.Second),
	})
	create(model.Asset{
		ID: "folder-gen", UserID: "user-1", FolderID: "folder-1", Kind: "image", Category: model.AssetCategoryCharacter, Status: model.AssetVersionStatusConfirmed,
		Title: "已归档分类生成图", PayloadJSON: `{"id":"folder-gen","title":"已归档分类生成图","source":"生成任务","folderId":"folder-1"}`,
		CreatedAt: now, UpdatedAt: now.Add(202 * time.Second),
	})
	create(model.Asset{
		ID: "fav-gen", UserID: "user-1", Kind: "audio", Category: model.AssetCategoryMaterial, Status: model.AssetVersionStatusConfirmed,
		Title: "收藏生成音频", PayloadJSON: `{"id":"fav-gen","title":"收藏生成音频","source":"生成任务","metadata":{"favorite":true}}`,
		CreatedAt: now, UpdatedAt: now.Add(203 * time.Second),
	})
	create(model.Asset{
		ID: "text-gen", UserID: "user-1", Kind: "text", Category: model.AssetCategoryOther, Status: model.AssetVersionStatusConfirmed,
		Title: "生成提示词文本", PayloadJSON: `{"id":"text-gen","title":"生成提示词文本","source":"生成任务","data":{"content":"赛博雨夜镜头"}}`,
		CreatedAt: now, UpdatedAt: now.Add(204 * time.Second),
	})

	page1, total, err := repo.UserAssetsPage("user-1", 1, 40, UserAssetPageFilter{Status: "active", Personal: true})
	if err != nil {
		t.Fatal(err)
	}
	if total != 123 || len(page1) != 40 || page1[0].ID != "text-gen" {
		t.Fatalf("personal page1 = total %d count %d first %s", total, len(page1), assetIDs(page1))
	}
	for _, item := range page1 {
		if strings.HasPrefix(item.ID, "history-") {
			t.Fatalf("personal page1 leaked uncollected history %s", item.ID)
		}
	}

	page2, total, err := repo.UserAssetsPage("user-1", 2, 40, UserAssetPageFilter{Status: "active", Personal: true})
	if err != nil {
		t.Fatal(err)
	}
	if total != 123 || len(page2) != 40 {
		t.Fatalf("personal page2 = total %d count %d", total, len(page2))
	}

	page4, total, err := repo.UserAssetsPage("user-1", 4, 40, UserAssetPageFilter{Status: "active", Personal: true})
	if err != nil {
		t.Fatal(err)
	}
	if total != 123 || len(page4) != 3 || page4[2].ID != "personal-001" {
		t.Fatalf("personal page4 = total %d ids %s", total, assetIDs(page4))
	}

	tagMatches, tagTotal, err := repo.UserAssetsPage("user-1", 1, 40, UserAssetPageFilter{Status: "active", Personal: true, Query: "tag-only-marker"})
	if err != nil || tagTotal != 1 || tagMatches[0].ID != "personal-118" {
		t.Fatalf("tag search = total %d ids %s err %v", tagTotal, assetIDs(tagMatches), err)
	}
	projectMatches, projectTotal, err := repo.UserAssetsPage("user-1", 1, 40, UserAssetPageFilter{Status: "active", Personal: true, Query: "project-only-marker"})
	if err != nil || projectTotal != 1 || projectMatches[0].ID != "personal-118" {
		t.Fatalf("projectName search = total %d ids %s err %v", projectTotal, assetIDs(projectMatches), err)
	}
	jsonKeyMatches, jsonKeyTotal, err := repo.UserAssetsPage("user-1", 1, 40, UserAssetPageFilter{Status: "active", Personal: true, Query: "coverurl"})
	if err != nil || jsonKeyTotal != 0 || len(jsonKeyMatches) != 0 {
		t.Fatalf("json key search leaked %d rows: %s (err=%v)", jsonKeyTotal, assetIDs(jsonKeyMatches), err)
	}

	kindRows, _, folderRows, err := repo.UserAssetFacets("user-1", "active", true)
	if err != nil {
		t.Fatal(err)
	}
	kinds := facetCountMap(kindRows)
	folders := facetCountMap(folderRows)
	if kinds["image"]+kinds["video"]+kinds["audio"]+kinds["text"] != 123 || folders["folder-1"] != 1 || folders[""] != 122 {
		t.Fatalf("personal facets = kinds %#v folders %#v", kinds, folders)
	}
	projectRows, err := repo.UserAssetProjectCounts("user-1", true)
	if err != nil {
		t.Fatal(err)
	}
	projects := facetCountMap(projectRows)
	if projects["历史项目"] != 0 || projects["project-only-marker"] != 1 || projects["未关联项目"] != 122 {
		t.Fatalf("personal project counts = %#v", projects)
	}
	generatedTotal, _, err := repo.UserAssetGeneratedCounts("user-1")
	if err != nil || generatedTotal != 41 {
		t.Fatalf("generatedTotal = %d err %v; want 41 (37 uncollected + 4 promoted media)", generatedTotal, err)
	}

	// folderCounts 随 kind/query 收窄，同时在指定 folderId 时保持全量文件夹对比计数。
	folderFilter := "folder-1"
	_, _, audioFolderRows, err := repo.UserAssetFacetsForFilter("user-1", UserAssetPageFilter{
		Status:   "active",
		Personal: true,
		Kind:     "audio",
		FolderID: &folderFilter,
	})
	if err != nil {
		t.Fatal(err)
	}
	audioFolders := facetCountMap(audioFolderRows)
	if audioFolders["folder-1"] != 0 || audioFolders[""] != kinds["audio"] {
		t.Fatalf("audio-scoped folder facets = %#v; want folder-1=0 and uncategorized=%d", audioFolders, kinds["audio"])
	}
	_, _, imageFolderRows, err := repo.UserAssetFacetsForFilter("user-1", UserAssetPageFilter{
		Status:   "active",
		Personal: true,
		Kind:     "image",
		FolderID: &folderFilter,
	})
	if err != nil {
		t.Fatal(err)
	}
	imageFolders := facetCountMap(imageFolderRows)
	if imageFolders["folder-1"] != 1 || imageFolders[""] != kinds["image"]-1 {
		t.Fatalf("image-scoped folder facets = %#v; want folder-1=1 and uncategorized=%d", imageFolders, kinds["image"]-1)
	}
}

func TestUserAssetFacetsForFilterScopesCategoryCountsAndNormalizesEmpty(t *testing.T) {
	repo, db := newAssetLibraryTestRepository(t)
	now := time.Now().UTC()
	folderID := "folder-hero"
	rows := []model.Asset{
		{ID: "img-char-1", UserID: "user-1", FolderID: folderID, Kind: "image", Category: model.AssetCategoryCharacter, Status: model.AssetVersionStatusConfirmed, Title: "主角定妆", PayloadJSON: `{"id":"img-char-1","kind":"image","category":"character","title":"主角定妆"}`, CreatedAt: now, UpdatedAt: now.Add(5 * time.Second)},
		{ID: "img-mat-1", UserID: "user-1", FolderID: folderID, Kind: "image", Category: model.AssetCategoryMaterial, Status: model.AssetVersionStatusConfirmed, Title: "布景参考", PayloadJSON: `{"id":"img-mat-1","kind":"image","category":"material","title":"布景参考"}`, CreatedAt: now, UpdatedAt: now.Add(4 * time.Second)},
		{ID: "img-empty-1", UserID: "user-1", FolderID: "", Kind: "image", Category: "", Status: model.AssetVersionStatusConfirmed, Title: "未设分类图", PayloadJSON: `{"id":"img-empty-1","kind":"image","title":"未设分类图"}`, CreatedAt: now, UpdatedAt: now.Add(3 * time.Second)},
		{ID: "vid-char-1", UserID: "user-1", FolderID: folderID, Kind: "video", Category: model.AssetCategoryCharacter, Status: model.AssetVersionStatusConfirmed, Title: "主角动态", PayloadJSON: `{"id":"vid-char-1","kind":"video","category":"character","title":"主角动态"}`, CreatedAt: now, UpdatedAt: now.Add(2 * time.Second)},
	}
	for _, row := range rows {
		if err := db.Create(&row).Error; err != nil {
			t.Fatal(err)
		}
	}

	// Kind=image narrows categoryCounts to images only and keeps sibling categories visible when Category is set.
	_, imgCatRows, _, err := repo.UserAssetFacetsForFilter("user-1", UserAssetPageFilter{
		Status:   "active",
		Personal: true,
		Kind:     "image",
		Category: "character",
	})
	if err != nil {
		t.Fatal(err)
	}
	imgCats := facetCountMap(imgCatRows)
	if imgCats["character"] != 1 || imgCats["material"] != 1 || imgCats["other"] != 1 || len(imgCats) != 3 {
		t.Fatalf("image-scoped category facets = %#v; want character=1 material=1 other=1", imgCats)
	}

	// FolderID narrows categoryCounts to that folder, while omitting Category itself.
	_, folderCatRows, _, err := repo.UserAssetFacetsForFilter("user-1", UserAssetPageFilter{
		Status:   "active",
		Personal: true,
		Kind:     "image",
		FolderID: &folderID,
	})
	if err != nil {
		t.Fatal(err)
	}
	folderCats := facetCountMap(folderCatRows)
	if folderCats["character"] != 1 || folderCats["material"] != 1 || folderCats["other"] != 0 || len(folderCats) != 2 {
		t.Fatalf("folder-scoped category facets = %#v; want character=1 material=1", folderCats)
	}

	// Querying Category="other" matches legacy rows whose category column is empty.
	otherRows, otherTotal, err := repo.UserAssetsPage("user-1", 1, 20, UserAssetPageFilter{
		Status:   "active",
		Personal: true,
		Kind:     "image",
		Category: "other",
	})
	if err != nil || otherTotal != 1 || len(otherRows) != 1 || otherRows[0].ID != "img-empty-1" {
		t.Fatalf("other category query = total %d ids %s err %v", otherTotal, assetIDs(otherRows), err)
	}
}

func assetIDs(assets []model.Asset) string {
	ids := make([]string, len(assets))
	for index, asset := range assets {
		ids[index] = asset.ID
	}
	return strings.Join(ids, ",")
}

type stringSet map[string]struct{}

func assetIDSet(assets []model.Asset) stringSet {
	result := make(stringSet, len(assets))
	for _, asset := range assets {
		result[asset.ID] = struct{}{}
	}
	return result
}

func (set stringSet) Equal(ids ...string) bool {
	if len(set) != len(ids) {
		return false
	}
	for _, id := range ids {
		if _, ok := set[id]; !ok {
			return false
		}
	}
	return true
}

func facetCountMap(rows []UserAssetFacetRow) map[string]int64 {
	result := make(map[string]int64, len(rows))
	for _, row := range rows {
		result[row.Key] = row.Count
	}
	return result
}
