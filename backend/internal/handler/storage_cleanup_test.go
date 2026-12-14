package handler

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"infinite-canvas/backend/internal/asset"
	"infinite-canvas/backend/internal/database"
	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/playback"
	"infinite-canvas/backend/internal/repository"
	"infinite-canvas/backend/internal/storagecleanup"

	"github.com/gin-gonic/gin"
	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

type stubCleanupOwners struct {
	user *model.User
}

func (s stubCleanupOwners) LocalWorkspaceOwner() (*model.User, error) { return s.user, nil }
func (s stubCleanupOwners) WorkspaceOwner(string) (*model.User, error) { return s.user, nil }

func TestStorageCleanupHTTPRoutesPreviewCleanupAnd409Conflict(t *testing.T) {
	gin.SetMode(gin.TestMode)
	dataDir := t.TempDir()
	dbPath := filepath.Join(dataDir, "handler-cleanup.db")
	db, err := gorm.Open(sqlite.Open(dbPath+"?_journal_mode=WAL&_busy_timeout=5000"), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := database.MigrateLocalSchema(db); err != nil {
		t.Fatal(err)
	}

	user := &model.User{ID: "owner-http", Username: "owner"}
	repo := repository.New(db)
	assetSvc := asset.NewService(asset.Dependencies{
		Repository:   asset.NewRepository(repo),
		Blobs:        asset.NewFileStore(dataDir),
		LocalStorage: true,
		DataDir:      dataDir,
	})
	pbSvc := playback.New(playback.Deps{DataDir: dataDir, Store: repo})

	var syncBusy atomic.Bool
	svc := storagecleanup.New(storagecleanup.Options{
		DataDir:         dataDir,
		Repo:            repo,
		Assets:          assetSvc,
		Playback:        pbSvc,
		CloudSyncActive: syncBusy.Load,
	})

	// Seed an old temp file & preview thumb.
	old := time.Now().Add(-2 * time.Hour)
	tmpFile := filepath.Join(dataDir, "cache", "tmp", "stale.tmp")
	if err := os.MkdirAll(filepath.Dir(tmpFile), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(tmpFile, []byte("stale-temp-bytes"), 0o640); err != nil {
		t.Fatal(err)
	}
	_ = os.Chtimes(tmpFile, old, old)

	router := gin.New()
	RegisterStorageCleanupRoutes(router.Group("/api"), stubCleanupOwners{user: user}, svc)

	// 1. GET /api/storage/cleanup-preview returns 200 with category breakdown.
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/storage/cleanup-preview", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET preview status = %d body=%s", rec.Code, rec.Body.String())
	}
	var previewEnv struct {
		Code int                    `json:"code"`
		Data storagecleanup.Preview `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &previewEnv); err != nil {
		t.Fatal(err)
	}
	if previewEnv.Code != 0 || previewEnv.Data.ReclaimableBytes != int64(len("stale-temp-bytes")) {
		t.Fatalf("unexpected preview payload: %+v", previewEnv)
	}

	// 2. Active Cloud Sync causes POST /api/storage/cleanup to return 409 cloud_sync_in_progress.
	syncBusy.Store(true)
	recConflict := httptest.NewRecorder()
	reqConflict := httptest.NewRequest(http.MethodPost, "/api/storage/cleanup", bytes.NewBufferString(`{"categories":["temp_files"]}`))
	reqConflict.Header.Set("Content-Type", "application/json")
	router.ServeHTTP(recConflict, reqConflict)
	if recConflict.Code != http.StatusConflict {
		t.Fatalf("POST conflict status = %d body=%s", recConflict.Code, recConflict.Body.String())
	}
	var errEnv struct {
		Code   int    `json:"code"`
		Reason string `json:"reason"`
	}
	if err := json.Unmarshal(recConflict.Body.Bytes(), &errEnv); err != nil {
		t.Fatal(err)
	}
	if errEnv.Reason != storagecleanup.ReasonCloudSyncInProgress {
		t.Fatalf("conflict reason = %q, want %q", errEnv.Reason, storagecleanup.ReasonCloudSyncInProgress)
	}
	syncBusy.Store(false)

	// 3. POST /api/storage/cleanup removes the file and returns 0 remaining reclaimable bytes.
	recClean := httptest.NewRecorder()
	reqClean := httptest.NewRequest(http.MethodPost, "/api/storage/cleanup", bytes.NewBufferString(`{"categories":["temp_files"]}`))
	reqClean.Header.Set("Content-Type", "application/json")
	router.ServeHTTP(recClean, reqClean)
	if recClean.Code != http.StatusOK {
		t.Fatalf("POST cleanup status = %d body=%s", recClean.Code, recClean.Body.String())
	}
	var cleanEnv struct {
		Code int                          `json:"code"`
		Data storagecleanup.CleanupResult `json:"data"`
	}
	if err := json.Unmarshal(recClean.Body.Bytes(), &cleanEnv); err != nil {
		t.Fatal(err)
	}
	if cleanEnv.Code != 0 || cleanEnv.Data.RemovedFiles != 1 || cleanEnv.Data.Remaining.ReclaimableBytes != 0 {
		t.Fatalf("unexpected cleanup response: %+v", cleanEnv)
	}
	if _, statErr := os.Stat(tmpFile); !os.IsNotExist(statErr) {
		t.Fatalf("temp file still exists after HTTP cleanup: %v", statErr)
	}
}
