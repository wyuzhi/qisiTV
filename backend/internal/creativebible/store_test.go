package creativebible

import (
	"path/filepath"
	"strings"
	"testing"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"

	"infinite-canvas/backend/internal/database"
	"infinite-canvas/backend/internal/model"
)

func openBibleTestDB(t *testing.T) *gorm.DB {
	t.Helper()
	db, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "bible.db")), &gorm.Config{
		Logger: logger.Default.LogMode(logger.Silent),
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := database.MigrateLocalSchema(db); err != nil {
		t.Fatal(err)
	}
	return db
}

func TestCreativeBibleCRUDRevisionCASAndScopeResolution(t *testing.T) {
	db := openBibleTestDB(t)
	userID := "owner-1"

	if err := db.Create(&model.Project{ID: "proj-1", UserID: userID, Name: "赛博雨夜"}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.CanvasProject{ID: "canvas-in-proj", UserID: userID, ProjectID: "proj-1", Title: "第一集", PayloadJSON: "{}"}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.CanvasProject{ID: "canvas-solo", UserID: userID, Title: "独立画布", PayloadJSON: "{}"}).Error; err != nil {
		t.Fatal(err)
	}

	// Scope resolution: project-linked canvas shares project bible; solo canvas uses its own.
	kind, scopeID, err := ResolveScopeForCanvas(db, userID, "canvas-in-proj")
	if err != nil || kind != ScopeProject || scopeID != "proj-1" {
		t.Fatalf("expected project scope proj-1, got (%q, %q, %v)", kind, scopeID, err)
	}
	kind2, scopeID2, err := ResolveScopeForCanvas(db, userID, "canvas-solo")
	if err != nil || kind2 != ScopeCanvas || scopeID2 != "canvas-solo" {
		t.Fatalf("expected canvas scope canvas-solo, got (%q, %q, %v)", kind2, scopeID2, err)
	}

	// Empty bible produces empty digest (zero prompt overhead).
	initial, err := Get(db, userID, ScopeProject, "proj-1")
	if err != nil {
		t.Fatal(err)
	}
	if !initial.IsEmpty() || FormatDigest(initial) != "" {
		t.Fatalf("expected empty initial bible and empty digest, got %+v", initial)
	}

	// Save v1 with characters, locations, style, and taboos.
	rev0 := int64(0)
	title := "赛博雨夜 · 第一季"
	visualStyle := "35mm 电影实拍质感，潮湿反光街道"
	taboos := "禁止二次元大眼，禁止字幕水印"
	chars := []CharacterEntry{
		{Name: "林岚", Appearance: "28岁短发女侦探，左眉淡疤", Wardrobe: "炭灰风衣", Voice: "沉稳低沉女声", ReferenceNodeID: "node-hero-1", ReferenceAssetID: "asset-hero-1"},
	}
	locs := []LocationEntry{
		{Name: "旧港区天台", Description: "生锈铁网与霓虹灯牌", Lighting: "青蓝雨夜+琥珀暖光", ReferenceNodeID: "node-loc-1"},
	}
	saved, err := Save(db, userID, ScopeProject, "proj-1", UpdateInput{
		ExpectedRevision: &rev0,
		Title:            &title,
		VisualStyle:      &visualStyle,
		Taboos:           &taboos,
		Characters:       &chars,
		Locations:        &locs,
	})
	if err != nil {
		t.Fatalf("save v1 failed: %v", err)
	}
	if saved.Revision != 1 || saved.IsEmpty() {
		t.Fatalf("unexpected saved v1: %+v", saved)
	}
	if saved.Characters[0].ReferenceNodeID != "node-hero-1" || saved.Characters[0].ReferenceAssetID != "asset-hero-1" || saved.Locations[0].ReferenceNodeID != "node-loc-1" {
		t.Fatalf("expected reference bindings persisted, got chars=%+v locs=%+v", saved.Characters, saved.Locations)
	}
	digest := FormatDigest(saved)
	for _, want := range []string{"赛博雨夜", "35mm 电影实拍质感", "林岚", "炭灰风衣", "参考节点:@[node:node-hero-1]", "参考素材:asset-hero-1", "旧港区天台", "参考节点:@[node:node-loc-1]", "禁止二次元大眼"} {
		if !strings.Contains(digest, want) {
			t.Fatalf("digest missing %q:\n%s", want, digest)
		}
	}

	// Stale revision must be rejected with conflict.
	newStyle := "手绘水彩"
	if _, err := Save(db, userID, ScopeProject, "proj-1", UpdateInput{
		ExpectedRevision: &rev0,
		VisualStyle:      &newStyle,
	}); err == nil {
		t.Fatal("expected revision conflict when saving with stale expectedRevision=0")
	}

	// Correct revision succeeds and preserves untouched fields.
	rev1 := int64(1)
	saved2, err := Save(db, userID, ScopeProject, "proj-1", UpdateInput{
		ExpectedRevision: &rev1,
		VisualStyle:      &newStyle,
	})
	if err != nil {
		t.Fatalf("save v2 failed: %v", err)
	}
	if saved2.Revision != 2 || saved2.VisualStyle != newStyle || len(saved2.Characters) != 1 || saved2.Taboos != taboos {
		t.Fatalf("expected partial merge preserving characters/taboos, got %+v", saved2)
	}
}

func TestResolveScopeSharesBibleAcrossWorkspaceProjectEpisodes(t *testing.T) {
	db := openBibleTestDB(t)
	userID := "user-series"
	ep1 := model.CanvasProject{
		ID:          "ep1-root",
		UserID:      userID,
		Title:       "雨夜当铺",
		PayloadJSON: `{"id":"ep1-root","workspaceProjectId":"ep1-root","nodes":[]}`,
	}
	ep2 := model.CanvasProject{
		ID:          "ep2-child",
		UserID:      userID,
		Title:       "第2集 · 当不起的时间",
		PayloadJSON: `{"id":"ep2-child","workspaceProjectId":"ep1-root","nodes":[]}`,
	}
	other := model.CanvasProject{
		ID:          "other-standalone",
		UserID:      userID,
		Title:       "独立画布",
		PayloadJSON: `{"id":"other-standalone","nodes":[]}`,
	}
	for _, row := range []model.CanvasProject{ep1, ep2, other} {
		if err := db.Create(&row).Error; err != nil {
			t.Fatal(err)
		}
	}
	k1, id1, err := ResolveScopeForCanvas(db, userID, ep1.ID)
	if err != nil || k1 != ScopeCanvas || id1 != "ep1-root" {
		t.Fatalf("ep1 scope = (%q, %q, %v), want (canvas, ep1-root, nil)", k1, id1, err)
	}
	k2, id2, err := ResolveScopeForCanvas(db, userID, ep2.ID)
	if err != nil || k2 != ScopeCanvas || id2 != "ep1-root" {
		t.Fatalf("ep2 scope = (%q, %q, %v), want shared (canvas, ep1-root, nil)", k2, id2, err)
	}
	k3, id3, err := ResolveScopeForCanvas(db, userID, other.ID)
	if err != nil || k3 != ScopeCanvas || id3 != "other-standalone" {
		t.Fatalf("standalone scope = (%q, %q, %v), want isolated (canvas, other-standalone, nil)", k3, id3, err)
	}

	// Both the group root and child episodes report Shared=true, while a standalone canvas reports Shared=false.
	rootBible, err := GetForCanvas(db, userID, ep1.ID)
	if err != nil || !rootBible.Shared {
		t.Fatalf("expected group root ep1 Shared=true, got %+v err=%v", rootBible, err)
	}
	soloBible, err := GetForCanvas(db, userID, other.ID)
	if err != nil || soloBible.Shared {
		t.Fatalf("expected standalone canvas Shared=false, got %+v err=%v", soloBible, err)
	}

	// Legacy per-canvas bible saved under ep2 remains readable when shared root bible is still empty (Revision==0).
	legacyTitle := "第2集旧版设定集"
	if _, err := Save(db, userID, ScopeCanvas, ep2.ID, UpdateInput{Title: &legacyTitle}); err != nil {
		t.Fatalf("save legacy ep2 bible: %v", err)
	}
	legacyRead, err := GetForCanvas(db, userID, ep2.ID)
	if err != nil {
		t.Fatalf("GetForCanvas legacy fallback failed: %v", err)
	}
	if legacyRead.ScopeID != "ep1-root" || legacyRead.Revision != 0 || legacyRead.Title != legacyTitle || !legacyRead.Shared {
		t.Fatalf("expected legacy content projected onto shared scope ep1-root rev=0 shared=true, got %+v", legacyRead)
	}

	// Partial SaveForCanvas on ep2 preserves legacy fields when promoting onto the untouched shared root.
	rev0 := int64(0)
	style := "雨夜悬疑冷青暖琥珀"
	promoted, err := SaveForCanvas(db, userID, ep2.ID, UpdateInput{ExpectedRevision: &rev0, VisualStyle: &style})
	if err != nil {
		t.Fatalf("SaveForCanvas partial promotion failed: %v", err)
	}
	if promoted.ScopeID != "ep1-root" || promoted.Revision != 1 || promoted.Title != legacyTitle || promoted.VisualStyle != style || !promoted.Shared {
		t.Fatalf("partial SaveForCanvas must preserve legacy title and promote to shared root, got %+v", promoted)
	}

	// Clearing the existing shared bible (Revision > 0) must NOT fall back to legacy ep2 Revision=0.
	rev1 := int64(1)
	empty := ""
	cleared, err := SaveForCanvas(db, userID, ep2.ID, UpdateInput{ExpectedRevision: &rev1, Title: &empty, VisualStyle: &empty})
	if err != nil || cleared.Revision != 2 {
		t.Fatalf("clearing shared bible failed: %+v err=%v", cleared, err)
	}
	afterClear, err := GetForCanvas(db, userID, ep2.ID)
	if err != nil || afterClear.Revision != 2 || afterClear.Title != "" {
		t.Fatalf("cleared shared bible must keep Revision=2 instead of reverting to legacy rev=0, got %+v err=%v", afterClear, err)
	}

	// Dangling or foreign workspaceProjectId must NOT attach to another canvas/user's bible.
	foreignRoot := model.CanvasProject{
		ID:          "foreign-root",
		UserID:      "other-user",
		Title:       "他人项目",
		PayloadJSON: `{"id":"foreign-root","workspaceProjectId":"foreign-root","nodes":[]}`,
	}
	spoofed := model.CanvasProject{
		ID:          "ep-spoofed",
		UserID:      userID,
		Title:       "伪造指向",
		PayloadJSON: `{"id":"ep-spoofed","workspaceProjectId":"foreign-root","nodes":[]}`,
	}
	for _, row := range []model.CanvasProject{foreignRoot, spoofed} {
		if err := db.Create(&row).Error; err != nil {
			t.Fatal(err)
		}
	}
	ks, ids, err := ResolveScopeForCanvas(db, userID, spoofed.ID)
	if err != nil || ks != ScopeCanvas || ids != spoofed.ID {
		t.Fatalf("spoofed workspaceProjectId must fall back to own canvas id, got (%q, %q, %v)", ks, ids, err)
	}
}

func TestCreativeBibleLockGuardAndDigestLabel(t *testing.T) {
	db := openBibleTestDB(t)
	userID := "lock-owner"
	if err := db.Create(&model.CanvasProject{ID: "c-lock", UserID: userID, Title: "第1集", PayloadJSON: "{}"}).Error; err != nil {
		t.Fatal(err)
	}

	title := "雨夜当铺"
	style := "写实胶片"
	lockTrue := true
	lockNote := "全剧定稿"
	rev0 := int64(0)
	saved, err := Save(db, userID, ScopeCanvas, "c-lock", UpdateInput{
		ExpectedRevision: &rev0,
		Title:            &title,
		VisualStyle:      &style,
		Locked:           &lockTrue,
		LockNote:         &lockNote,
	})
	if err != nil {
		t.Fatalf("save locked bible failed: %v", err)
	}
	if !saved.Locked || saved.LockedAt == "" || saved.LockNote != lockNote {
		t.Fatalf("expected locked metadata persisted, got %+v", saved)
	}
	digest := FormatDigest(saved)
	if !strings.Contains(digest, "已定稿锁定，严禁私自改写") {
		t.Fatalf("expected digest to carry freeze warning, got:\n%s", digest)
	}

	// EnforceLock rejects both edits and unlock attempts from non-owner automated writers.
	altStyle := "水彩卡通"
	lockFalse := false
	rev1 := saved.Revision
	if _, err := Save(db, userID, ScopeCanvas, "c-lock", UpdateInput{
		ExpectedRevision: &rev1,
		VisualStyle:      &altStyle,
		EnforceLock:      true,
	}); err == nil {
		t.Fatal("expected EnforceLock to block style edit on locked bible")
	}
	if _, err := Save(db, userID, ScopeCanvas, "c-lock", UpdateInput{
		ExpectedRevision: &rev1,
		Locked:           &lockFalse,
		EnforceLock:      true,
	}); err == nil {
		t.Fatal("expected EnforceLock to block automated unlock on locked bible")
	}

	// Creator UI (EnforceLock=false) unlocks cleanly.
	unlocked, err := Save(db, userID, ScopeCanvas, "c-lock", UpdateInput{
		ExpectedRevision: &rev1,
		Locked:           &lockFalse,
	})
	if err != nil || unlocked.Locked || unlocked.LockedAt != "" {
		t.Fatalf("expected manual unlock to clear Locked/LockedAt, got %+v err=%v", unlocked, err)
	}
}

func TestCreativeBibleProductionPolicyPartialMergeClearAndDigest(t *testing.T) {
	db := openBibleTestDB(t)
	userID := "policy-owner"
	if err := db.Create(&model.CanvasProject{ID: "c-policy", UserID: userID, Title: "双人对峙", PayloadJSON: "{}"}).Error; err != nil {
		t.Fatal(err)
	}

	primary := "beeftv::seedance-2.0-fast"
	draft := "beeftv::seedance-2.0-mini"
	img := "beeftv::dola-seedream-5-0-flash-260915"
	aux := "12s双镜对打用wan3.0-video"
	firstHand := true
	staging := "180°轴线固定：沈清居左面右、陆承居右面左，非说话者闭唇"
	rev0 := int64(0)

	saved, err := Save(db, userID, ScopeCanvas, "c-policy", UpdateInput{
		ExpectedRevision: &rev0,
		ProductionPolicy: &ProductionPolicyUpdate{
			PrimaryVideoModel:    &primary,
			DraftVideoModel:      &draft,
			ImageModel:           &img,
			AuxiliaryNotes:       &aux,
			FirstHandAnchorsOnly: &firstHand,
			StagingRules:         &staging,
		},
	})
	if err != nil {
		t.Fatalf("save production policy failed: %v", err)
	}
	if saved.IsEmpty() || saved.ProductionPolicy == nil {
		t.Fatalf("expected non-empty bible with productionPolicy, got %+v", saved)
	}
	digest := FormatDigest(saved)
	for _, want := range []string{"制作模型锁定", "主视频:beeftv::seedance-2.0-fast", "试片:beeftv::seedance-2.0-mini", "仅一手母图（禁链式二次参考）", "空间调度与轴线：180°轴线固定"} {
		if !strings.Contains(digest, want) {
			t.Fatalf("digest missing %q:\n%s", want, digest)
		}
	}

	// Partial update of unrelated field preserves productionPolicy intact (simulating UI save).
	title := "雨夜拍卖行"
	rev1 := saved.Revision
	saved2, err := Save(db, userID, ScopeCanvas, "c-policy", UpdateInput{
		ExpectedRevision: &rev1,
		Title:            &title,
	})
	if err != nil {
		t.Fatalf("partial title update failed: %v", err)
	}
	if saved2.ProductionPolicy == nil || saved2.ProductionPolicy.PrimaryVideoModel != primary || saved2.ProductionPolicy.DraftVideoModel != draft {
		t.Fatalf("unrelated update should preserve productionPolicy, got %+v", saved2.ProductionPolicy)
	}

	// Explicit empty string clears only DraftVideoModel while preserving PrimaryVideoModel & StagingRules.
	emptyStr := ""
	rev2 := saved2.Revision
	saved3, err := Save(db, userID, ScopeCanvas, "c-policy", UpdateInput{
		ExpectedRevision: &rev2,
		ProductionPolicy: &ProductionPolicyUpdate{
			DraftVideoModel: &emptyStr,
		},
	})
	if err != nil {
		t.Fatalf("partial clear draft model failed: %v", err)
	}
	if saved3.ProductionPolicy == nil || saved3.ProductionPolicy.DraftVideoModel != "" || saved3.ProductionPolicy.PrimaryVideoModel != primary || saved3.ProductionPolicy.StagingRules != staging {
		t.Fatalf("expected selective clear of draftVideoModel, got %+v", saved3.ProductionPolicy)
	}

	// Only firstHandAnchorsOnly=false with no other fields must not emit a dangling header line.
	falseVal := false
	onlyFalse := Bible{
		ScopeKind:        ScopeCanvas,
		ScopeID:          "c-only-false",
		Revision:         1,
		ProductionPolicy: &ProductionPolicy{FirstHandAnchorsOnly: &falseVal},
	}
	if digest := FormatDigest(onlyFalse); digest != "" {
		t.Fatalf("expected empty digest when only firstHandAnchorsOnly=false is set, got %q", digest)
	}
}

func TestCreativeBibleNoOpSavePreservesRevision(t *testing.T) {
	db := openBibleTestDB(t)
	userID := "noop-owner"
	if err := db.Create(&model.CanvasProject{ID: "c-noop", UserID: userID, Title: "独立画布", PayloadJSON: "{}"}).Error; err != nil {
		t.Fatal(err)
	}

	// Empty no-op save at revision 0 does not increment revision.
	emptyStr := "   "
	rev0 := int64(0)
	untouched, err := Save(db, userID, ScopeCanvas, "c-noop", UpdateInput{
		ExpectedRevision: &rev0,
		Title:            &emptyStr,
	})
	if err != nil {
		t.Fatalf("empty no-op save failed: %v", err)
	}
	if untouched.Revision != 0 {
		t.Fatalf("expected empty no-op save to keep Revision=0, got %d", untouched.Revision)
	}

	// Save real content -> v1.
	title := "雨夜探案"
	style := "35mm 胶片"
	chars := []CharacterEntry{{ID: "char-1", Name: "林岚", Appearance: "短发"}}
	saved1, err := Save(db, userID, ScopeCanvas, "c-noop", UpdateInput{
		ExpectedRevision: &rev0,
		Title:            &title,
		VisualStyle:      &style,
		Characters:       &chars,
	})
	if err != nil || saved1.Revision != 1 {
		t.Fatalf("expected v1, got %+v err=%v", saved1, err)
	}

	// Saving the exact same normalized payload (even with extra whitespace) must NOT bump revision.
	paddedTitle := "  雨夜探案  "
	paddedStyle := "35mm 胶片 "
	sameChars := []CharacterEntry{{ID: "char-1", Name: " 林岚 ", Appearance: "短发"}}
	lockFalse := false
	rev1 := saved1.Revision
	savedNoOp, err := Save(db, userID, ScopeCanvas, "c-noop", UpdateInput{
		ExpectedRevision: &rev1,
		Title:            &paddedTitle,
		VisualStyle:      &paddedStyle,
		Characters:       &sameChars,
		Locked:           &lockFalse,
	})
	if err != nil {
		t.Fatalf("identical save failed: %v", err)
	}
	if savedNoOp.Revision != 1 || savedNoOp.UpdatedAt != saved1.UpdatedAt {
		t.Fatalf("expected no-op save to keep Revision=1 and UpdatedAt=%q, got Revision=%d UpdatedAt=%q",
			saved1.UpdatedAt, savedNoOp.Revision, savedNoOp.UpdatedAt)
	}

	// Locking changes lock state -> bumps to v2; re-saving same locked payload stays at v2.
	lockTrue := true
	locked, err := Save(db, userID, ScopeCanvas, "c-noop", UpdateInput{
		ExpectedRevision: &rev1,
		Locked:           &lockTrue,
	})
	if err != nil || locked.Revision != 2 || !locked.Locked {
		t.Fatalf("expected lock to bump to v2, got %+v err=%v", locked, err)
	}
	rev2 := locked.Revision
	lockedNoOp, err := Save(db, userID, ScopeCanvas, "c-noop", UpdateInput{
		ExpectedRevision: &rev2,
		Locked:           &lockTrue,
	})
	if err != nil || lockedNoOp.Revision != 2 {
		t.Fatalf("expected identical locked save to stay at v2, got %+v err=%v", lockedNoOp, err)
	}
}
