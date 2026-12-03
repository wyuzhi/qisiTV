package database

import (
	"path/filepath"
	"testing"
	"time"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"

	"infinite-canvas/backend/internal/model"
)

func TestV34WorkspaceLocalMountsMigrationCreatesTableAndPreservesLedger(t *testing.T) {
	file := filepath.Join(t.TempDir(), "v34-copy.sqlite")
	db, err := gorm.Open(sqlite.Open(file), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := MigrateLocalSchema(db); err != nil {
		t.Fatal(err)
	}
	if err := db.Exec("DELETE FROM local_schema_migrations WHERE version >= 35").Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Exec("DROP TABLE local_mounts").Error; err != nil {
		t.Fatal(err)
	}
	var before []localSchemaMigration
	db.Order("version").Find(&before)
	sqlDB, _ := db.DB()
	sqlDB.Close()

	db, err = gorm.Open(sqlite.Open(file), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, _ = db.DB()
	defer sqlDB.Close()

	if err := MigrateLocalSchema(db); err != nil {
		t.Fatal(err)
	}
	if err := RequireLocalSchema(db); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	if err := db.Create(&model.LocalMount{
		ID:        "mount-1",
		UserID:    "user-1",
		Name:      "素材库",
		RootPath:  "/mnt/nas/media",
		CreatedAt: now,
		UpdatedAt: now,
	}).Error; err != nil {
		t.Fatalf("insert local_mount: %v", err)
	}
	// Duplicate (user_id, root_path) must violate unique index.
	if err := db.Create(&model.LocalMount{
		ID:        "mount-2",
		UserID:    "user-1",
		Name:      "重复挂载",
		RootPath:  "/mnt/nas/media",
		CreatedAt: now,
		UpdatedAt: now,
	}).Error; err == nil {
		t.Fatal("duplicate (user_id, root_path) should fail unique index")
	}
	var after []localSchemaMigration
	db.Order("version").Find(&after)
	if len(after) != len(canonicalLocalMigrations()) {
		t.Fatalf("ledger=%+v", after)
	}
	for i, row := range before {
		if row.Name != after[i].Name || !row.AppliedAt.Equal(after[i].AppliedAt) {
			t.Fatal("historical ledger changed")
		}
	}
	// Idempotent re-run keeps existing rows intact.
	if err := MigrateLocalSchema(db); err != nil {
		t.Fatal(err)
	}
	var got model.LocalMount
	if err := db.First(&got, "id = ?", "mount-1").Error; err != nil || got.Name != "素材库" {
		t.Fatalf("existing mount lost after re-migration: %+v err=%v", got, err)
	}
	if err := db.Exec("DROP INDEX idx_local_mounts_user_root").Error; err != nil {
		t.Fatal(err)
	}
	if err := RequireLocalSchema(db); err == nil {
		t.Fatal("v35 missing idx_local_mounts_user_root accepted")
	}
	if err := db.Exec("DROP TABLE local_mounts").Error; err != nil {
		t.Fatal(err)
	}
	if err := RequireLocalSchema(db); err == nil {
		t.Fatal("v35 missing local_mounts table accepted")
	}
}
