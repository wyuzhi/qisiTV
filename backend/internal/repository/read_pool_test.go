package repository

import (
	"fmt"
	"testing"
	"time"

	"qisitv/backend/internal/database"
	"qisitv/backend/internal/model"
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

func TestHotReadMethodsUseReadPoolWhileSingleWriterTxIsBlocked(t *testing.T) {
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

	if err := writeDB.Create(&model.Workspace{ID: "local", Name: "本地工作区"}).Error; err != nil {
		t.Fatalf("seed workspace: %v", err)
	}
	if err := writeDB.Create(&model.SystemSetting{Key: "k1", ValueJSON: `"v1"`}).Error; err != nil {
		t.Fatalf("seed setting: %v", err)
	}
	if err := writeDB.Create(&model.UserPluginState{UserID: "local", PluginID: "plugin-a", Enabled: true}).Error; err != nil {
		t.Fatalf("seed plugin state: %v", err)
	}
	if err := writeDB.Create(&model.Task{ID: "t1", UserID: "local", ProjectID: "c1", Type: "canvas_image", Status: model.TaskStatusRunning}).Error; err != nil {
		t.Fatalf("seed task t1: %v", err)
	}
	if err := writeDB.Create(&model.Task{ID: "t2", UserID: "other-user", ProjectID: "c2", Type: "canvas_image", Status: model.TaskStatusRunning}).Error; err != nil {
		t.Fatalf("seed task t2: %v", err)
	}
	if err := writeDB.Create(&model.Result{ID: "r1", UserID: "local", TaskID: "t1", Kind: "generation_output", Payload: `{}`}).Error; err != nil {
		t.Fatalf("seed result r1: %v", err)
	}
	if err := writeDB.Create(&model.AssistantTurn{TurnID: "turn-1", UserID: "local", CanvasID: "c1", PermissionMode: "canvas"}).Error; err != nil {
		t.Fatalf("seed turn: %v", err)
	}

	txReady := make(chan struct{})
	releaseTx := make(chan struct{})
	txDone := make(chan error, 1)
	go func() {
		tx := writeDB.Begin()
		if tx.Error != nil {
			txDone <- tx.Error
			return
		}
		if err := tx.Create(&model.SystemSetting{Key: "tx-lock", ValueJSON: `"held"`}).Error; err != nil {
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
		t.Fatal("timed out waiting for writer tx lock")
	}
	defer func() {
		close(releaseTx)
		if err := <-txDone; err != nil {
			t.Errorf("writer tx commit failed: %v", err)
		}
	}()

	readDone := make(chan error, 1)
	go func() {
		if _, err := repo.Workspace("local"); err != nil {
			readDone <- fmt.Errorf("Workspace: %w", err)
			return
		}
		if _, err := repo.DefaultWorkspace(); err != nil {
			readDone <- fmt.Errorf("DefaultWorkspace: %w", err)
			return
		}
		if got, err := repo.SystemSetting("k1"); err != nil || got.ValueJSON != `"v1"` {
			readDone <- fmt.Errorf("SystemSetting: got=%+v err=%w", got, err)
			return
		}
		if states, err := repo.UserPluginStates("local"); err != nil || len(states) != 1 {
			readDone <- fmt.Errorf("UserPluginStates: len=%d err=%w", len(states), err)
			return
		}
		if task, err := repo.TaskForUser("local", "t1"); err != nil || task.ID != "t1" {
			readDone <- fmt.Errorf("TaskForUser: got=%+v err=%w", task, err)
			return
		}
		tasks, err := repo.TasksByIDsForUser("local", []string{"t1", "t2", "missing"})
		if err != nil || len(tasks) != 1 || tasks[0].ID != "t1" {
			readDone <- fmt.Errorf("TasksByIDsForUser: got=%+v err=%w", tasks, err)
			return
		}
		outputs, err := repo.GenerationOutputResultsForTasks([]string{"t1"})
		if err != nil || len(outputs) != 1 || outputs[0].TaskID != "t1" {
			readDone <- fmt.Errorf("GenerationOutputResultsForTasks: got=%+v err=%w", outputs, err)
			return
		}
		if turn, err := repo.AssistantTurnByID(nil, "turn-1"); err != nil || turn.TurnID != "turn-1" {
			readDone <- fmt.Errorf("AssistantTurnByID: got=%+v err=%w", turn, err)
			return
		}
		readDone <- nil
	}()

	select {
	case err := <-readDone:
		if err != nil {
			t.Fatalf("hot reads failed while writer tx held: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("hot read methods blocked on single-connection write pool instead of using ReadDB")
	}
}
