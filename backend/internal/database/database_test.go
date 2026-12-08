package database

import (
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

type poolProbeRow struct {
	ID    string `gorm:"primaryKey"`
	Label string
}

func TestOpenReadOnlyConcurrentReadsDuringWriteTx(t *testing.T) {
	// Include spaces and '#' in directory name to verify URI path escaping.
	dataDir := filepath.Join(t.TempDir(), "my workspace #1")
	cfg := Config{Driver: "sqlite", DataDir: dataDir}

	writeDB, err := Open(cfg)
	if err != nil {
		t.Fatalf("Open writeDB: %v", err)
	}
	if err := ConfigurePool(writeDB); err != nil {
		t.Fatalf("ConfigurePool: %v", err)
	}
	t.Cleanup(func() {
		if sqlDB, err := writeDB.DB(); err == nil {
			_ = sqlDB.Close()
		}
	})

	if err := writeDB.AutoMigrate(&poolProbeRow{}); err != nil {
		t.Fatalf("AutoMigrate: %v", err)
	}
	if err := writeDB.Create(&poolProbeRow{ID: "seed-1", Label: "initial"}).Error; err != nil {
		t.Fatalf("seed row: %v", err)
	}

	readDB, err := OpenReadOnly(writeDB)
	if err != nil {
		t.Fatalf("OpenReadOnly: %v", err)
	}
	if readDB == nil {
		t.Fatal("expected non-nil readDB for WAL file-backed SQLite")
	}
	t.Cleanup(func() {
		if sqlDB, err := readDB.DB(); err == nil {
			_ = sqlDB.Close()
		}
	})

	// 1. Read-only pool must reject writes.
	if err := readDB.Create(&poolProbeRow{ID: "illegal", Label: "nope"}).Error; err == nil {
		t.Fatal("expected write on readDB to fail under mode=ro + query_only")
	}

	// 2. While the single writer connection is held inside an open write
	// transaction, concurrent readers on readDB must complete without blocking.
	tx := writeDB.Begin()
	if tx.Error != nil {
		t.Fatalf("begin write tx: %v", tx.Error)
	}
	if err := tx.Create(&poolProbeRow{ID: "in-flight", Label: "uncommitted"}).Error; err != nil {
		_ = tx.Rollback()
		t.Fatalf("insert inside write tx: %v", err)
	}

	readDone := make(chan error, 1)
	go func() {
		var wg sync.WaitGroup
		errCh := make(chan error, 8)
		for i := 0; i < 8; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				var rows []poolProbeRow
				if err := readDB.Find(&rows).Error; err != nil {
					errCh <- err
					return
				}
				if len(rows) != 1 || rows[0].ID != "seed-1" {
					errCh <- errUnexpectedRows(len(rows))
				}
			}()
		}
		wg.Wait()
		close(errCh)
		for e := range errCh {
			if e != nil {
				readDone <- e
				return
			}
		}
		readDone <- nil
	}()

	select {
	case readErr := <-readDone:
		if readErr != nil {
			_ = tx.Rollback()
			t.Fatalf("concurrent reads failed while write tx open: %v", readErr)
		}
	case <-time.After(2 * time.Second):
		_ = tx.Rollback()
		t.Fatal("concurrent reads blocked behind single writer transaction")
	}

	if err := tx.Commit().Error; err != nil {
		t.Fatalf("commit write tx: %v", err)
	}

	// 3. Committed WAL writes must be immediately visible to readDB.
	var after []poolProbeRow
	if err := readDB.Order("id asc").Find(&after).Error; err != nil {
		t.Fatalf("read after commit: %v", err)
	}
	if len(after) != 2 || after[0].ID != "in-flight" || after[1].ID != "seed-1" {
		t.Fatalf("expected both committed rows on readDB, got %+v", after)
	}
}

func TestOpenReadOnlySkipsInMemoryAndNonWALSQLite(t *testing.T) {
	memDB, err := Open(Config{Driver: "sqlite", DSN: ":memory:"})
	if err != nil {
		t.Fatalf("open memory db: %v", err)
	}
	t.Cleanup(func() {
		if sqlDB, err := memDB.DB(); err == nil {
			_ = sqlDB.Close()
		}
	})
	if ro, err := OpenReadOnly(memDB); err != nil || ro != nil {
		t.Fatalf("expected (nil, nil) for :memory:, got (%v, %v)", ro, err)
	}

	// Non-WAL rollback journal file DB must also skip read pool instead of contending.
	dir := t.TempDir()
	dbFile := filepath.Join(dir, "nonwal.db")
	nonWalDB, err := Open(Config{Driver: "sqlite", DSN: dbFile + "?_journal_mode=DELETE"})
	if err != nil {
		t.Fatalf("open non-wal db: %v", err)
	}
	t.Cleanup(func() {
		if sqlDB, err := nonWalDB.DB(); err == nil {
			_ = sqlDB.Close()
		}
	})
	if err := nonWalDB.AutoMigrate(&poolProbeRow{}); err != nil {
		t.Fatalf("migrate non-wal: %v", err)
	}
	if ro, err := OpenReadOnly(nonWalDB); err != nil || ro != nil {
		t.Fatalf("expected (nil, nil) for non-WAL db, got (%v, %v)", ro, err)
	}

	// Percent-encoded file: URI must bind to the exact same file without creating a blank DB.
	spacedDir := filepath.Join(dir, "uri space")
	if err := os.MkdirAll(spacedDir, 0o755); err != nil {
		t.Fatal(err)
	}
	uriDSN := "file:" + filepath.ToSlash(filepath.Join(spacedDir, "encoded%20db.sqlite")) + "?_journal_mode=WAL"
	uriWrite, err := Open(Config{Driver: "sqlite", DSN: uriDSN})
	if err != nil {
		t.Fatalf("open uri db: %v", err)
	}
	t.Cleanup(func() {
		if sqlDB, err := uriWrite.DB(); err == nil {
			_ = sqlDB.Close()
		}
	})
	if err := uriWrite.AutoMigrate(&poolProbeRow{}); err != nil {
		t.Fatal(err)
	}
	if err := uriWrite.Create(&poolProbeRow{ID: "uri-1", Label: "ok"}).Error; err != nil {
		t.Fatal(err)
	}
	uriRead, err := OpenReadOnly(uriWrite)
	if err != nil || uriRead == nil {
		t.Fatalf("OpenReadOnly(uriWrite) = (%v, %v), want non-nil readDB", uriRead, err)
	}
	t.Cleanup(func() {
		if sqlDB, err := uriRead.DB(); err == nil {
			_ = sqlDB.Close()
		}
	})
	var got poolProbeRow
	if err := uriRead.First(&got, "id = ?", "uri-1").Error; err != nil {
		t.Fatalf("read from URI readDB failed: %v", err)
	}
}

type errUnexpectedRows int

func (e errUnexpectedRows) Error() string {
	return "unexpected row count during concurrent WAL read"
}
