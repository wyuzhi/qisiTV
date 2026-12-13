package database

import (
	"path/filepath"
	"testing"
	"time"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"

	"infinite-canvas/backend/internal/model"
)

func TestV37WorkspaceCloudSyncMigrationCreatesTablesAndPreservesLedger(t *testing.T) {
	file := filepath.Join(t.TempDir(), "v37-copy.sqlite")
	db, err := gorm.Open(sqlite.Open(file), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := MigrateLocalSchema(db); err != nil {
		t.Fatal(err)
	}
	if err := db.Exec("DELETE FROM local_schema_migrations WHERE version >= 38").Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Exec("DROP TABLE cloud_sync_canvas_states").Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Exec("DROP TABLE cloud_sync_blob_caches").Error; err != nil {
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
	if err := db.Create(&model.CloudSyncCanvasState{
		CanvasID:              "canvas-1",
		UserID:                "user-1",
		SyncEnabled:           true,
		LastSyncedCloudRev:    2,
		LastSyncedLocalRev:    5,
		LastSyncedContentHash:  "abc123",
		LastSyncedPayloadJSON:  `{"id":"canvas-1","nodes":[]}`,
		LastSyncedDrawingsJSON: `[]`,
		LastSyncedAt:           &now,
		UpdatedAt:             now,
	}).Error; err != nil {
		t.Fatalf("insert cloud_sync_canvas_states: %v", err)
	}
	if err := db.Create(&model.CloudSyncBlobCache{
		ResourceID:        "res-1",
		ObjectKey:         "sync/ab/abcdef.png",
		SHA256:            "abcdef",
		SizeBytes:         4096,
		FileMtimeUnixNano: now.UnixNano(),
		UpdatedAt:         now,
	}).Error; err != nil {
		t.Fatalf("insert cloud_sync_blob_caches: %v", err)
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

	// Idempotent re-run preserves rows.
	if err := MigrateLocalSchema(db); err != nil {
		t.Fatal(err)
	}
	var gotState model.CloudSyncCanvasState
	if err := db.First(&gotState, "canvas_id = ?", "canvas-1").Error; err != nil || gotState.LastSyncedCloudRev != 2 {
		t.Fatalf("existing state lost after re-migration: %+v err=%v", gotState, err)
	}
	var gotBlob model.CloudSyncBlobCache
	if err := db.First(&gotBlob, "resource_id = ?", "res-1").Error; err != nil || gotBlob.SHA256 != "abcdef" {
		t.Fatalf("existing blob cache lost after re-migration: %+v err=%v", gotBlob, err)
	}

	// Missing index or table must fail RequireLocalSchema.
	if err := db.Exec("DROP INDEX idx_cloud_sync_blob_caches_sha256").Error; err != nil {
		t.Fatal(err)
	}
	if err := RequireLocalSchema(db); err == nil {
		t.Fatal("v38 missing idx_cloud_sync_blob_caches_sha256 accepted")
	}
	if err := db.Exec("CREATE INDEX idx_cloud_sync_blob_caches_sha256 ON cloud_sync_blob_caches (sha256)").Error; err != nil {
		t.Fatal(err)
	}
	if err := RequireLocalSchema(db); err != nil {
		t.Fatalf("expected RequireLocalSchema ok after restoring index: %v", err)
	}
	if err := db.Exec("DROP INDEX idx_cloud_sync_canvas_states_user").Error; err != nil {
		t.Fatal(err)
	}
	if err := RequireLocalSchema(db); err == nil {
		t.Fatal("v38 missing idx_cloud_sync_canvas_states_user accepted")
	}
	if err := db.Exec("DROP TABLE cloud_sync_canvas_states").Error; err != nil {
		t.Fatal(err)
	}
	if err := RequireLocalSchema(db); err == nil {
		t.Fatal("v38 missing cloud_sync_canvas_states accepted")
	}
}

func TestV38ToV39CloudSyncTeamSpaceMigration(t *testing.T) {
	file := filepath.Join(t.TempDir(), "v38-upgrade.sqlite")
	db, err := gorm.Open(sqlite.Open(file), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	defer sqlDB.Close()

	if err := MigrateLocalSchema(db); err != nil {
		t.Fatal(err)
	}
	// Simulate an existing v38 database before team_id existed.
	if err := db.Exec("DELETE FROM local_schema_migrations WHERE version >= 39").Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Exec("DROP TABLE cloud_sync_canvas_states").Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Exec(`CREATE TABLE cloud_sync_canvas_states (
		canvas_id TEXT PRIMARY KEY,
		user_id TEXT,
		sync_enabled INTEGER NOT NULL DEFAULT 0,
		last_synced_cloud_rev INTEGER NOT NULL DEFAULT 0,
		last_synced_local_rev INTEGER NOT NULL DEFAULT 0,
		last_synced_content_hash TEXT NOT NULL DEFAULT '',
		last_synced_payload_json TEXT NOT NULL DEFAULT '',
		last_synced_drawings_json TEXT NOT NULL DEFAULT '',
		last_synced_at DATETIME,
		last_error TEXT NOT NULL DEFAULT '',
		updated_at DATETIME
	)`).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Exec(`CREATE INDEX idx_cloud_sync_canvas_states_user ON cloud_sync_canvas_states (user_id)`).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Exec(`INSERT INTO cloud_sync_canvas_states (canvas_id, user_id, sync_enabled, last_synced_cloud_rev) VALUES ('c-legacy', 'u-1', 1, 4)`).Error; err != nil {
		t.Fatal(err)
	}

	if err := MigrateLocalSchema(db); err != nil {
		t.Fatalf("upgrade v38->v39 failed: %v", err)
	}
	if err := RequireLocalSchema(db); err != nil {
		t.Fatalf("RequireLocalSchema after v39 failed: %v", err)
	}
	var st model.CloudSyncCanvasState
	if err := db.First(&st, "canvas_id = ?", "c-legacy").Error; err != nil {
		t.Fatalf("load legacy row after v39: %v", err)
	}
	if st.TeamID != "" || st.LastSyncedCloudRev != 4 {
		t.Fatalf("unexpected migrated row: %+v", st)
	}

	// Missing team_id column on v39 must fail RequireLocalSchema.
	if err := db.Exec("ALTER TABLE cloud_sync_canvas_states DROP COLUMN team_id").Error; err != nil {
		t.Fatalf("drop team_id: %v", err)
	}
	if err := RequireLocalSchema(db); err == nil {
		t.Fatal("v39 missing cloud_sync_canvas_states.team_id accepted")
	}
}
