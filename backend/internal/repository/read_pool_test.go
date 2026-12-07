package repository

import (
	"testing"

	"infinite-canvas/backend/internal/database"
	"infinite-canvas/backend/internal/model"
)

func TestRepositoryReadDBOutsideTxAndBypassesInsideTx(t *testing.T) {
	dataDir := t.TempDir()
	cfg := database.Config{Driver: "sqlite", DataDir: dataDir}
	writeDB, err := database.Open(cfg)
	if err != nil {
		t.Fatalf("open writeDB: %v", err)
	}
	if err := database.ConfigurePool(writeDB); err != nil {
		t.Fatalf("configure write pool: %v", err)
	}
	if err := database.MigrateLocalSchema(writeDB); err != nil {
		t.Fatalf("migrate schema: %v", err)
	}
	readDB, err := database.OpenReadOnly(writeDB)
	if err != nil || readDB == nil {
		t.Fatalf("open readDB: err=%v db=%v", err, readDB)
	}
	t.Cleanup(func() {
		if sqlDB, err := readDB.DB(); err == nil {
			_ = sqlDB.Close()
		}
		if sqlDB, err := writeDB.DB(); err == nil {
			_ = sqlDB.Close()
		}
	})

	repo := New(writeDB)
	repo.SetReadDB(readDB)

	if repo.ReadDB() != readDB {
		t.Fatal("expected ReadDB() outside transaction to return readDB")
	}

	if err := repo.Transaction(func(txRepo *Repository) error {
		if txRepo.ReadDB() == readDB {
			t.Fatal("expected ReadDB() inside Transaction to bypass readDB and use tx")
		}
		canvas := &model.CanvasProject{
			ID:          "canvas-tx-1",
			UserID:      "owner-1",
			Title:       "Uncommitted",
			PayloadJSON: `{"nodes":[]}`,
			Revision:    1,
		}
		if err := txRepo.DB().Create(canvas).Error; err != nil {
			return err
		}
		// Must see uncommitted row inside the same transaction.
		got, err := txRepo.CanvasProjectForUser("owner-1", "canvas-tx-1")
		if err != nil {
			t.Fatalf("CanvasProjectForUser inside tx failed: %v", err)
		}
		if got.Title != "Uncommitted" {
			t.Fatalf("unexpected title inside tx: %q", got.Title)
		}
		return nil
	}); err != nil {
		t.Fatalf("Transaction failed: %v", err)
	}

	// After commit, read pool must immediately see the committed row.
	got, err := repo.CanvasProjectForUser("owner-1", "canvas-tx-1")
	if err != nil {
		t.Fatalf("CanvasProjectForUser after commit failed: %v", err)
	}
	if got.Title != "Uncommitted" {
		t.Fatalf("unexpected title after commit: %q", got.Title)
	}
}
