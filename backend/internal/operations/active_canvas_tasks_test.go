package operations

import (
	"path/filepath"
	"testing"
	"time"

	"qisitv/backend/internal/model"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

func TestCanvasProjectsFingerprintChangesOnArchiveToggle(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "fp.db")), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	defer sqlDB.Close()

	if err := db.AutoMigrate(&model.CanvasProject{}); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	if err := db.Create(&model.CanvasProject{
		ID:          "c1",
		UserID:      "u1",
		Title:       "赛博朋克短片",
		PayloadJSON: `{"id":"c1"}`,
		Revision:    1,
		CreatedAt:   now,
		UpdatedAt:   now,
	}).Error; err != nil {
		t.Fatal(err)
	}

	fpActive, err := CanvasProjectsFingerprintInTx(db, "u1")
	if err != nil || fpActive == "" {
		t.Fatalf("fingerprint active: fp=%q err=%v", fpActive, err)
	}

	archivedAt := now.Add(time.Minute)
	if err := db.Model(&model.CanvasProject{}).Where("id = ?", "c1").Update("archived_at", archivedAt).Error; err != nil {
		t.Fatal(err)
	}
	fpArchived, err := CanvasProjectsFingerprintInTx(db, "u1")
	if err != nil || fpArchived == "" {
		t.Fatalf("fingerprint archived: fp=%q err=%v", fpArchived, err)
	}
	if fpArchived == fpActive {
		t.Fatalf("fingerprint did not change when canvas was archived: %q", fpArchived)
	}

	if err := db.Model(&model.CanvasProject{}).Where("id = ?", "c1").Update("archived_at", nil).Error; err != nil {
		t.Fatal(err)
	}
	fpRestored, err := CanvasProjectsFingerprintInTx(db, "u1")
	if err != nil {
		t.Fatalf("fingerprint restored: %v", err)
	}
	if fpRestored != fpActive {
		t.Fatalf("fingerprint restored = %q, want %q", fpRestored, fpActive)
	}
}

func TestListConversationCanvasIDsInTxReturnsDistinctSortedOwnedIDs(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "conv.db")), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	defer sqlDB.Close()

	if err := db.AutoMigrate(&model.CanvasProject{}, &model.AssistantTurn{}); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	projects := []model.CanvasProject{
		{ID: "c-a", UserID: "u1", Title: "项目 A", PayloadJSON: `{"id":"c-a"}`, Revision: 1, CreatedAt: now, UpdatedAt: now},
		{ID: "c-b", UserID: "u1", Title: "项目 B", PayloadJSON: `{"id":"c-b"}`, Revision: 1, CreatedAt: now, UpdatedAt: now},
		{ID: "c-other", UserID: "u2", Title: "他人项目", PayloadJSON: `{"id":"c-other"}`, Revision: 1, CreatedAt: now, UpdatedAt: now},
	}
	for i := range projects {
		if err := db.Create(&projects[i]).Error; err != nil {
			t.Fatal(err)
		}
	}
	turns := []model.AssistantTurn{
		{TurnID: "t1", UserID: "u1", CanvasID: "c-b", PermissionMode: "canvas"},
		{TurnID: "t2", UserID: "u1", CanvasID: "c-a", PermissionMode: "canvas"},
		{TurnID: "t3", UserID: "u1", CanvasID: "c-b", PermissionMode: "canvas"},
		{TurnID: "t4", UserID: "u1", CanvasID: "c-deleted", PermissionMode: "canvas"},
		{TurnID: "t5", UserID: "u1", CanvasID: "c-other", PermissionMode: "canvas"},
		{TurnID: "t6", UserID: "u2", CanvasID: "c-other", PermissionMode: "canvas"},
	}
	for i := range turns {
		if err := db.Create(&turns[i]).Error; err != nil {
			t.Fatal(err)
		}
	}
	ids, err := ListConversationCanvasIDsInTx(db, "u1")
	if err != nil {
		t.Fatal(err)
	}
	if len(ids) != 2 || ids[0] != "c-a" || ids[1] != "c-b" {
		t.Fatalf("got %v, want [c-a c-b]", ids)
	}
}
