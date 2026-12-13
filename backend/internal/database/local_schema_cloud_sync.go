package database

import (
	"fmt"

	"infinite-canvas/backend/internal/model"

	"gorm.io/gorm"
)

func migrateCloudSync(tx *gorm.DB) error {
	if err := tx.AutoMigrate(&model.CloudSyncCanvasState{}, &model.CloudSyncBlobCache{}); err != nil {
		return fmt.Errorf("迁移云同步状态表: %w", err)
	}
	if err := ensureSQLiteColumn(tx, "cloud_sync_canvas_states", "last_synced_drawings_json", "TEXT NOT NULL DEFAULT ''"); err != nil {
		return fmt.Errorf("迁移云同步画板基线列: %w", err)
	}
	if err := tx.Exec(`CREATE INDEX IF NOT EXISTS idx_cloud_sync_canvas_states_user ON cloud_sync_canvas_states (user_id)`).Error; err != nil {
		return fmt.Errorf("创建云同步画布状态用户索引: %w", err)
	}
	if err := tx.Exec(`CREATE INDEX IF NOT EXISTS idx_cloud_sync_blob_caches_sha256 ON cloud_sync_blob_caches (sha256)`).Error; err != nil {
		return fmt.Errorf("创建云同步媒体摘要索引: %w", err)
	}
	return requireCloudSync(tx)
}

func requireCloudSync(db *gorm.DB) error {
	if !db.Migrator().HasTable(&model.CloudSyncCanvasState{}) {
		return fmt.Errorf("云同步画布状态表 cloud_sync_canvas_states 缺失，请启用自动迁移")
	}
	for _, column := range []string{
		"canvas_id",
		"user_id",
		"sync_enabled",
		"last_synced_cloud_rev",
		"last_synced_local_rev",
		"last_synced_content_hash",
		"last_synced_payload_json",
		"last_synced_drawings_json",
		"last_synced_at",
		"last_error",
		"updated_at",
	} {
		has, err := sqliteHasColumn(db, "cloud_sync_canvas_states", column)
		if err != nil {
			return err
		}
		if !has {
			return fmt.Errorf("云同步画布状态表缺失列 %s，请启用自动迁移", column)
		}
	}
	if err := requireSQLitePrimaryKey(db, "cloud_sync_canvas_states", []string{"canvas_id"}); err != nil {
		return err
	}
	validUserIndex, err := matchesSQLiteIndex(db, sqliteIndexContract{
		table:   "cloud_sync_canvas_states",
		name:    "idx_cloud_sync_canvas_states_user",
		columns: []string{"user_id"},
		unique:  false,
	})
	if err != nil {
		return err
	}
	if !validUserIndex {
		return fmt.Errorf("云同步画布状态索引 idx_cloud_sync_canvas_states_user 缺失或定义不完整")
	}

	if !db.Migrator().HasTable(&model.CloudSyncBlobCache{}) {
		return fmt.Errorf("云同步媒体缓存表 cloud_sync_blob_caches 缺失，请启用自动迁移")
	}
	for _, column := range []string{
		"resource_id",
		"object_key",
		"sha256",
		"size_bytes",
		"file_mtime_unix_nano",
		"updated_at",
	} {
		has, err := sqliteHasColumn(db, "cloud_sync_blob_caches", column)
		if err != nil {
			return err
		}
		if !has {
			return fmt.Errorf("云同步媒体缓存表缺失列 %s，请启用自动迁移", column)
		}
	}
	if err := requireSQLitePrimaryKey(db, "cloud_sync_blob_caches", []string{"resource_id"}); err != nil {
		return err
	}
	validSHAIndex, err := matchesSQLiteIndex(db, sqliteIndexContract{
		table:   "cloud_sync_blob_caches",
		name:    "idx_cloud_sync_blob_caches_sha256",
		columns: []string{"sha256"},
		unique:  false,
	})
	if err != nil {
		return err
	}
	if !validSHAIndex {
		return fmt.Errorf("云同步媒体缓存索引 idx_cloud_sync_blob_caches_sha256 缺失或定义不完整")
	}
	return nil
}

func migrateCloudSyncTeamSpace(tx *gorm.DB) error {
	if err := ensureSQLiteColumn(tx, "cloud_sync_canvas_states", "team_id", "TEXT NOT NULL DEFAULT ''"); err != nil {
		return fmt.Errorf("迁移云同步团队空间列: %w", err)
	}
	return requireCloudSyncTeamSpace(tx)
}

func requireCloudSyncTeamSpace(db *gorm.DB) error {
	has, err := sqliteHasColumn(db, "cloud_sync_canvas_states", "team_id")
	if err != nil {
		return err
	}
	if !has {
		return fmt.Errorf("云同步画布状态表缺失列 team_id，请启用自动迁移")
	}
	return nil
}
