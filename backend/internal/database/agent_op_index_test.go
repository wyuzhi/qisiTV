package database

import (
	"path/filepath"
	"strings"
	"testing"
)

func TestFreshSQLiteEnablesIncrementalAutoVacuumAndAgentOpCompositeIndex(t *testing.T) {
	dataDir := t.TempDir()
	db, err := Open(Config{Driver: "sqlite", DataDir: dataDir})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() {
		if sqlDB, err := db.DB(); err == nil {
			_ = sqlDB.Close()
		}
	})

	if err := MigrateLocalSchema(db); err != nil {
		t.Fatalf("MigrateLocalSchema: %v", err)
	}
	if err := RequireLocalSchema(db); err != nil {
		t.Fatalf("RequireLocalSchema: %v", err)
	}

	var autoVacuum int
	if err := db.Raw("PRAGMA auto_vacuum").Scan(&autoVacuum).Error; err != nil {
		t.Fatalf("read auto_vacuum: %v", err)
	}
	if autoVacuum != 2 {
		t.Fatalf("fresh DB auto_vacuum = %d, want 2 (INCREMENTAL)", autoVacuum)
	}

	valid, err := matchesSQLiteIndex(db, sqliteIndexContract{
		table:   "agent_op_records",
		name:    "idx_agent_op_records_user_op_hash_created",
		columns: []string{"user_id", "op", "payload_hash", "created_at"},
		unique:  false,
	})
	if err != nil || !valid {
		t.Fatalf("composite index invalid: valid=%v err=%v", valid, err)
	}

	// Verify SQLite uses the composite index for per-canvas external write lookups.
	var plans []struct {
		Detail string `gorm:"column:detail"`
	}
	if err := db.Raw(`EXPLAIN QUERY PLAN
		SELECT * FROM agent_op_records
		WHERE user_id = 'u1' AND op = 'canvas.external.write' AND payload_hash = 'c1' AND status IN ('write:active', 'write:undone')
		ORDER BY created_at DESC, rowid DESC LIMIT 50`).Scan(&plans).Error; err != nil {
		t.Fatalf("EXPLAIN QUERY PLAN: %v", err)
	}
	usedIndex := false
	for _, p := range plans {
		if strings.Contains(p.Detail, "idx_agent_op_records_user_op_hash_created") {
			usedIndex = true
		}
		if strings.Contains(strings.ToUpper(p.Detail), "USE TEMP B-TREE") {
			t.Fatalf("expected index-ordered scan without temp B-tree sort, got plan: %+v", plans)
		}
	}
	if !usedIndex {
		t.Fatalf("expected query plan to use idx_agent_op_records_user_op_hash_created, got %+v", plans)
	}

	// Dropping the composite index on an already-current DB fails RequireLocalSchema
	// and is repaired by MigrateLocalSchema without adding a schema version.
	if err := db.Exec("DROP INDEX idx_agent_op_records_user_op_hash_created").Error; err != nil {
		t.Fatalf("drop index: %v", err)
	}
	if err := RequireLocalSchema(db); err == nil {
		t.Fatal("expected RequireLocalSchema to reject missing idx_agent_op_records_user_op_hash_created")
	}
	if err := MigrateLocalSchema(db); err != nil {
		t.Fatalf("MigrateLocalSchema repair: %v", err)
	}
	if err := RequireLocalSchema(db); err != nil {
		t.Fatalf("RequireLocalSchema after repair: %v", err)
	}

	// Replacing the composite index with a wrong-shape / unique index fails RequireLocalSchema
	// and MigrateLocalSchema drops and recreates the exact right definition without bumping schema version.
	if err := db.Exec("DROP INDEX idx_agent_op_records_user_op_hash_created").Error; err != nil {
		t.Fatalf("drop index for wrong-shape test: %v", err)
	}
	if err := db.Exec("CREATE UNIQUE INDEX idx_agent_op_records_user_op_hash_created ON agent_op_records(user_id, op_id)").Error; err != nil {
		t.Fatalf("create wrong-shape index: %v", err)
	}
	if err := RequireLocalSchema(db); err == nil {
		t.Fatal("expected RequireLocalSchema to reject wrong-shape idx_agent_op_records_user_op_hash_created")
	}
	if err := MigrateLocalSchema(db); err != nil {
		t.Fatalf("MigrateLocalSchema shape repair: %v", err)
	}
	if err := RequireLocalSchema(db); err != nil {
		t.Fatalf("RequireLocalSchema after shape repair: %v", err)
	}
	valid, err = matchesSQLiteIndex(db, sqliteIndexContract{
		table:   "agent_op_records",
		name:    "idx_agent_op_records_user_op_hash_created",
		columns: []string{"user_id", "op", "payload_hash", "created_at"},
		unique:  false,
	})
	if err != nil || !valid {
		t.Fatalf("repaired composite index shape invalid: valid=%v err=%v", valid, err)
	}

	// Custom file DSN also enables incremental auto_vacuum on fresh DB creation.
	customDB, err := Open(Config{Driver: "sqlite", DSN: filepath.Join(t.TempDir(), "custom.db")})
	if err != nil {
		t.Fatalf("Open custom: %v", err)
	}
	t.Cleanup(func() {
		if sqlDB, err := customDB.DB(); err == nil {
			_ = sqlDB.Close()
		}
	})
	if err := MigrateLocalSchema(customDB); err != nil {
		t.Fatalf("MigrateLocalSchema custom: %v", err)
	}
	autoVacuum = 0
	if err := customDB.Raw("PRAGMA auto_vacuum").Scan(&autoVacuum).Error; err != nil {
		t.Fatalf("read custom auto_vacuum: %v", err)
	}
	if autoVacuum != 2 {
		t.Fatalf("fresh custom DB auto_vacuum = %d, want 2 (INCREMENTAL)", autoVacuum)
	}
}
