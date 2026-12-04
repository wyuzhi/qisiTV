package database

import (
	"path/filepath"
	"testing"
	"time"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"

	"infinite-canvas/backend/internal/model"
)

func TestV35WorkspaceAssetFolderHierarchyMigrationUpgradesIndexAndPreservesRows(t *testing.T) {
	file := filepath.Join(t.TempDir(), "v35-copy.sqlite")
	db, err := gorm.Open(sqlite.Open(file), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := MigrateLocalSchema(db); err != nil {
		t.Fatal(err)
	}
	// Simulate a pre-v36 asset_folders layout without parent_id and with the old (user_id, name_key) unique index.
	if err := db.Exec("DELETE FROM local_schema_migrations WHERE version >= 36").Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Exec("DROP TABLE asset_folders").Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Exec(`CREATE TABLE asset_folders (
		id TEXT PRIMARY KEY,
		user_id TEXT,
		name TEXT,
		name_key TEXT,
		position INTEGER,
		created_at DATETIME,
		updated_at DATETIME
	)`).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Exec(`CREATE UNIQUE INDEX idx_asset_folders_user_name ON asset_folders (user_id, name_key)`).Error; err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	if err := db.Exec(`INSERT INTO asset_folders (id, user_id, name, name_key, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		"root-1", "user-1", "角色", "角色", 0, now, now).Error; err != nil {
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

	var existing model.AssetFolder
	if err := db.First(&existing, "id = ?", "root-1").Error; err != nil || existing.Name != "角色" || existing.ParentID != "" {
		t.Fatalf("existing folder after v36 = %+v err=%v", existing, err)
	}

	// Same name under a parent folder is allowed once the old (user_id, name_key) index is replaced.
	if err := db.Create(&model.AssetFolder{
		ID:        "child-1",
		UserID:    "user-1",
		ParentID:  "root-1",
		Name:      "角色",
		NameKey:   "角色",
		Position:  1,
		CreatedAt: now,
		UpdatedAt: now,
	}).Error; err != nil {
		t.Fatalf("child folder with same name as parent should succeed: %v", err)
	}

	// Duplicate sibling name under the same parent must violate idx_asset_folders_user_parent_name.
	if err := db.Create(&model.AssetFolder{
		ID:        "child-dup",
		UserID:    "user-1",
		ParentID:  "root-1",
		Name:      "角色",
		NameKey:   "角色",
		Position:  2,
		CreatedAt: now,
		UpdatedAt: now,
	}).Error; err == nil {
		t.Fatal("duplicate sibling (user_id, parent_id, name_key) should fail unique index")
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

	// Idempotent re-run preserves existing folders.
	if err := MigrateLocalSchema(db); err != nil {
		t.Fatal(err)
	}
	if err := db.Exec("DROP INDEX idx_asset_folders_user_parent_name").Error; err != nil {
		t.Fatal(err)
	}
	if err := RequireLocalSchema(db); err == nil {
		t.Fatal("v36 missing idx_asset_folders_user_parent_name accepted")
	}
}
