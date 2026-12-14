package bootstrap

import (
	"context"
	"testing"
	"time"

	"qisitv/backend/internal/app"
	"qisitv/backend/internal/database"
	"qisitv/backend/internal/model"
	"qisitv/backend/internal/repository"
)

func TestSystemStatusSnapshotUsesReadPoolWhileWriterTxBlocked(t *testing.T) {
	dir := t.TempDir()
	writeDB, err := database.Open(database.Config{Driver: "sqlite", DataDir: dir})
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

	svc := app.NewLocal(repository.New(writeDB), dir)
	t.Cleanup(func() { _ = svc.Close() })
	status := newSystemStatus(readDB, svc, true)
	status.markStarted()

	txReady := make(chan struct{})
	releaseTx := make(chan struct{})
	txDone := make(chan error, 1)
	go func() {
		tx := writeDB.Begin()
		if tx.Error != nil {
			txDone <- tx.Error
			return
		}
		if err := tx.Create(&model.SystemSetting{Key: "health-lock", ValueJSON: `"held"`}).Error; err != nil {
			_ = tx.Rollback()
			txDone <- err
			return
		}
		close(txReady)
		<-releaseTx
		txDone <- tx.Commit().Error
	}()

	select {
	case <-txReady:
	case err := <-txDone:
		t.Fatalf("writer tx exited early: %v", err)
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for writer tx")
	}
	defer func() {
		close(releaseTx)
		if err := <-txDone; err != nil {
			t.Errorf("writer tx commit failed: %v", err)
		}
	}()

	done := make(chan systemStatusSnapshot, 1)
	go func() {
		done <- status.snapshot(context.Background())
	}()

	select {
	case snap := <-done:
		if !snap.Ready || !snap.Checks.Database || !snap.Checks.Schema {
			t.Fatalf("expected healthy snapshot on readDB, got %+v", snap)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("systemStatus.snapshot blocked on single-connection write pool instead of using readDB")
	}
}
