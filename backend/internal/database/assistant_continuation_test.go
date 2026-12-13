package database

import (
	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
	"infinite-canvas/backend/internal/model"
	"path/filepath"
	"testing"
)

func TestContinuationMigrationPreservesHistoryAndChecksReceiptStructure(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "v17.db")), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatal(err)
	}
	sql, _ := db.DB()
	defer sql.Close()
	if err = MigrateLocalSchema(db); err != nil {
		t.Fatal(err)
	}
	if err = db.Migrator().DropTable(&model.AssistantContinuation{}); err != nil {
		t.Fatal(err)
	}
	if err = db.Exec("DELETE FROM local_schema_migrations WHERE version >= 18").Error; err != nil {
		t.Fatal(err)
	}
	var before []localSchemaMigration
	db.Order("version").Find(&before)
	if err = db.Create(&model.AssistantTurn{TurnID: "aabbccdd", UserID: "local", CanvasID: "canvas", State: "settled"}).Error; err != nil {
		t.Fatal(err)
	}
	if err = MigrateLocalSchema(db); err != nil {
		t.Fatal(err)
	}
	if err = RequireLocalSchema(db); err != nil {
		t.Fatal(err)
	}
	if err = MigrateLocalSchema(db); err != nil {
		t.Fatal(err)
	}
	var after []localSchemaMigration
	db.Order("version").Find(&after)
	if len(after) != len(before)+22 || after[len(before)].Name != "assistant-generation-continuations" || after[len(before)+1].Name != "assistant-continuation-intent-fence" || after[len(before)+2].Name != "assistant-production-authorization" || after[len(before)+3].Name != "skill-market-release-metadata" || after[len(before)+7].Name != "reconcile-preview-assistant-schema" || after[len(before)+8].Name != "task-recovery-outcome" || after[len(before)+9].Name != "task-beeftv-settlement" || after[len(before)+10].Name != "managed-media-query-identity" || after[len(before)+11].Name != "task-failure-category" || after[len(before)+12].Name != "mcp-call-history" || after[len(before)+13].Name != "task-effects-outbox" || after[len(before)+14].Name != "assistant-referenced-resources" || after[len(before)+15].Name != "assistant-production-mandates" || after[len(before)+16].Name != "assistant-referenced-external-assets" || after[len(before)+17].Name != "local-folder-mounts" || after[len(before)+18].Name != "asset-folder-hierarchy" || after[len(before)+19].Name != "canvas-project-archive" || after[len(before)+20].Name != "cloud-sync-state" || after[len(before)+21].Name != "cloud-sync-team-space" {
		t.Fatal("migration identity")
	}
	for i, row := range before {
		if row.Name != after[i].Name || !row.AppliedAt.Equal(after[i].AppliedAt) {
			t.Fatal("historical ledger changed")
		}
	}
	var turn model.AssistantTurn
	if err = db.First(&turn, "turn_id = ?", "aabbccdd").Error; err != nil || turn.State != "settled" {
		t.Fatal("history changed", err)
	}
	if err = db.Exec("ALTER TABLE assistant_continuations DROP COLUMN manifest_json").Error; err != nil {
		t.Fatal(err)
	}
	if RequireLocalSchema(db) == nil {
		t.Fatal("missing manifest accepted as ready")
	}
}

func TestContinuationIntentFenceMigrationPreservesV18History(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "v18.db")), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatal(err)
	}
	sql, _ := db.DB()
	defer sql.Close()
	if err = MigrateLocalSchema(db); err != nil {
		t.Fatal(err)
	}
	if err = db.Create(&model.AssistantTurn{TurnID: "old", UserID: "local", CanvasID: "canvas", State: "settled"}).Error; err != nil {
		t.Fatal(err)
	}
	if err = db.Exec("ALTER TABLE assistant_turns DROP COLUMN continuation_invalidated").Error; err != nil {
		t.Fatal(err)
	}
	if RequireLocalSchema(db) == nil {
		t.Fatal("missing fence accepted")
	}
	if err = db.Exec("DELETE FROM local_schema_migrations WHERE version >= 19").Error; err != nil {
		t.Fatal(err)
	}
	var before []localSchemaMigration
	db.Order("version").Find(&before)
	if err = MigrateLocalSchema(db); err != nil {
		t.Fatal(err)
	}
	var turn model.AssistantTurn
	if err = db.First(&turn, "turn_id = ?", "old").Error; err != nil || turn.State != "settled" || turn.ContinuationInvalidated {
		t.Fatal("old history damaged", turn, err)
	}
	if err = db.Model(&turn).Update("continuation_invalidated", true).Error; err != nil {
		t.Fatal(err)
	}
	if err = MigrateLocalSchema(db); err != nil {
		t.Fatal(err)
	}
	if err = db.First(&turn, "turn_id = ?", "old").Error; err != nil || !turn.ContinuationInvalidated {
		t.Fatal("migration reset revocation", err)
	}
	var after []localSchemaMigration
	db.Order("version").Find(&after)
	if len(after) != len(before)+21 || after[len(before)].Name != "assistant-continuation-intent-fence" || after[len(before)+1].Name != "assistant-production-authorization" || after[len(before)+2].Name != "skill-market-release-metadata" || after[len(before)+6].Name != "reconcile-preview-assistant-schema" || after[len(before)+7].Name != "task-recovery-outcome" || after[len(before)+8].Name != "task-beeftv-settlement" || after[len(before)+9].Name != "managed-media-query-identity" || after[len(before)+10].Name != "task-failure-category" || after[len(before)+11].Name != "mcp-call-history" || after[len(before)+12].Name != "task-effects-outbox" || after[len(before)+13].Name != "assistant-referenced-resources" || after[len(before)+14].Name != "assistant-production-mandates" || after[len(before)+15].Name != "assistant-referenced-external-assets" || after[len(before)+16].Name != "local-folder-mounts" || after[len(before)+17].Name != "asset-folder-hierarchy" || after[len(before)+18].Name != "canvas-project-archive" || after[len(before)+19].Name != "cloud-sync-state" || after[len(before)+20].Name != "cloud-sync-team-space" {
		t.Fatal("migration identity")
	}
	for i, row := range before {
		if row.Name != after[i].Name || !row.AppliedAt.Equal(after[i].AppliedAt) {
			t.Fatal("old ledger changed")
		}
	}
}
