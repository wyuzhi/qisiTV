package database

import (
	"fmt"

	"infinite-canvas/backend/internal/model"

	"gorm.io/gorm"
)

func migrateLocalMounts(tx *gorm.DB) error {
	if err := tx.AutoMigrate(&model.LocalMount{}); err != nil {
		return fmt.Errorf("迁移本地目录挂载表: %w", err)
	}
	if err := tx.Exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_local_mounts_user_root ON local_mounts (user_id, root_path)`).Error; err != nil {
		return fmt.Errorf("创建本地目录挂载唯一索引: %w", err)
	}
	return requireLocalMounts(tx)
}

func requireLocalMounts(db *gorm.DB) error {
	if !db.Migrator().HasTable(&model.LocalMount{}) {
		return fmt.Errorf("本地目录挂载表 local_mounts 缺失，请启用自动迁移")
	}
	for _, column := range []string{
		"id",
		"user_id",
		"name",
		"root_path",
		"created_at",
		"updated_at",
		"last_scanned_at",
		"last_scan_error",
		"item_count",
	} {
		has, err := sqliteHasColumn(db, "local_mounts", column)
		if err != nil {
			return err
		}
		if !has {
			return fmt.Errorf("本地目录挂载表缺失列 %s，请启用自动迁移", column)
		}
	}
	if err := requireSQLitePrimaryKey(db, "local_mounts", []string{"id"}); err != nil {
		return err
	}
	validIndex, err := matchesSQLiteIndex(db, sqliteIndexContract{
		table:   "local_mounts",
		name:    "idx_local_mounts_user_root",
		columns: []string{"user_id", "root_path"},
		unique:  true,
	})
	if err != nil {
		return err
	}
	if !validIndex {
		return fmt.Errorf("本地目录挂载唯一索引 idx_local_mounts_user_root 缺失或定义不完整")
	}
	return nil
}
