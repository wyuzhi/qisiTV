package operations

import (
	"path/filepath"
	"testing"
	"time"

	"infinite-canvas/backend/internal/model"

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
