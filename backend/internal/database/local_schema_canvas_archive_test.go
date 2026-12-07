package database

import (
	"path/filepath"
	"testing"
	"time"

	"infinite-canvas/backend/internal/model"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

func TestCanvasProjectArchiveMigrationFromV36PreservesCanvasesAndValidatesIndex(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "v36.db")), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	defer sqlDB.Close()

	if err := MigrateLocalSchema(db); err != nil {
		t.Fatalf("initial migrate: %v", err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	if err := db.Create(&model.CanvasProject{
		ID:          "canvas-existing",
		UserID:      "local",
		Title:       "旧项目",
		PayloadJSON: `{"id":"canvas-existing","title":"旧项目","nodes":[],"connections":[]}`,
		Revision:    3,
		CreatedAt:   now,
		UpdatedAt:   now,
	}).Error; err != nil {
		t.Fatalf("seed canvas: %v", err)
	}
	if err := db.Exec(`DROP INDEX IF EXISTS idx_canvas_projects_user_archived`).Error; err != nil {
		t.Fatalf("drop archive index: %v", err)
	}
	if err := db.Exec(`ALTER TABLE canvas_projects DROP COLUMN archived_at`).Error; err != nil {
		t.Fatalf("drop archived_at: %v", err)
	}
	if err := db.Exec(`DELETE FROM local_schema_migrations WHERE version >= 37`).Error; err != nil {
		t.Fatalf("rewind ledger to v36: %v", err)
	}
	if err := RequireLocalSchema(db); err == nil {
		t.Fatal("v36 database without archived_at must not pass readiness")
	}

	if err := MigrateLocalSchema(db); err != nil {
		t.Fatalf("upgrade v36 -> v37: %v", err)
	}
	if err := RequireLocalSchema(db); err != nil {
		t.Fatalf("readiness after v37: %v", err)
	}

	var existing model.CanvasProject
	if err := db.First(&existing, "id = ?", "canvas-existing").Error; err != nil {
		t.Fatalf("load preserved canvas: %v", err)
	}
	if existing.Title != "旧项目" || existing.Revision != 3 || existing.ArchivedAt != nil {
		t.Fatalf("preserved canvas unexpectedly modified: %+v", existing)
	}

	archivedAt := now.Add(time.Minute)
	if err := db.Model(&model.CanvasProject{}).Where("id = ?", "canvas-existing").Update("archived_at", archivedAt).Error; err != nil {
		t.Fatalf("set archived_at: %v", err)
	}
	if err := MigrateLocalSchema(db); err != nil {
		t.Fatalf("idempotent re-migrate: %v", err)
	}
	if err := db.First(&existing, "id = ?", "canvas-existing").Error; err != nil || existing.ArchivedAt == nil {
		t.Fatalf("idempotent re-migrate lost archived_at: %+v err=%v", existing, err)
	}

	if err := db.Exec(`DROP INDEX idx_canvas_projects_user_archived`).Error; err != nil {
		t.Fatalf("drop index for readiness check: %v", err)
	}
	if err := RequireLocalSchema(db); err == nil {
		t.Fatal("missing idx_canvas_projects_user_archived must fail readiness")
	}

	// Keep v37 ledger intact while dropping archived_at so requireCanvasProjectArchive's
	// missing-column guard is directly exercised (not version mismatch).
	if err := db.Exec(`ALTER TABLE canvas_projects DROP COLUMN archived_at`).Error; err != nil {
		t.Fatalf("drop archived_at while at v37: %v", err)
	}
	if err := RequireLocalSchema(db); err == nil {
		t.Fatal("missing archived_at column at v37 must fail readiness")
	}
	if err := migrateCanvasProjectArchive(db); err != nil {
		t.Fatalf("repair canvas archive schema: %v", err)
	}
	if err := RequireLocalSchema(db); err != nil {
		t.Fatalf("readiness after repair: %v", err)
	}
}
