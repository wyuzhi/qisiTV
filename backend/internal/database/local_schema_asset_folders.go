package database

import (
	"fmt"

	"infinite-canvas/backend/internal/model"

	"gorm.io/gorm"
)

func migrateAssetFolderHierarchy(tx *gorm.DB) error {
	if !tx.Migrator().HasTable(&model.AssetFolder{}) {
		if err := tx.AutoMigrate(&model.AssetFolder{}); err != nil {
			return fmt.Errorf("迁移素材分类表: %w", err)
		}
	}
	if err := ensureSQLiteColumn(tx, "asset_folders", "parent_id", "TEXT NOT NULL DEFAULT ''"); err != nil {
		return fmt.Errorf("迁移素材分类父级列: %w", err)
	}
	if err := tx.Exec(`UPDATE asset_folders SET parent_id = '' WHERE parent_id IS NULL`).Error; err != nil {
		return fmt.Errorf("规范化素材分类父级列: %w", err)
	}
	if err := tx.Exec(`DROP INDEX IF EXISTS idx_asset_folders_user_name`).Error; err != nil {
		return fmt.Errorf("移除旧素材分类唯一索引: %w", err)
	}
	if err := tx.Exec(`DROP INDEX IF EXISTS idx_asset_folders_user_parent`).Error; err != nil {
		return fmt.Errorf("清理冗余素材分类父级索引: %w", err)
	}
	if err := tx.Exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_asset_folders_user_parent_name ON asset_folders (user_id, parent_id, name_key)`).Error; err != nil {
		return fmt.Errorf("创建素材分类层级唯一索引: %w", err)
	}
	return requireAssetFolderHierarchy(tx)
}

func requireAssetFolderHierarchy(db *gorm.DB) error {
	if !db.Migrator().HasTable(&model.AssetFolder{}) {
		return fmt.Errorf("素材分类表 asset_folders 缺失，请启用自动迁移")
	}
	hasParentID, err := sqliteHasColumn(db, "asset_folders", "parent_id")
	if err != nil {
		return err
	}
	if !hasParentID {
		return fmt.Errorf("素材分类表缺失列 parent_id，请启用自动迁移")
	}
	if err := requireSQLitePrimaryKey(db, "asset_folders", []string{"id"}); err != nil {
		return err
	}
	var legacyCount int64
	if err := db.Raw(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND tbl_name = 'asset_folders' AND name = 'idx_asset_folders_user_name'`).Scan(&legacyCount).Error; err != nil {
		return err
	}
	if legacyCount > 0 {
		return fmt.Errorf("素材分类旧唯一索引 idx_asset_folders_user_name 仍存在，请启用自动迁移")
	}
	validIndex, err := matchesSQLiteIndex(db, sqliteIndexContract{
		table:   "asset_folders",
		name:    "idx_asset_folders_user_parent_name",
		columns: []string{"user_id", "parent_id", "name_key"},
		unique:  true,
	})
	if err != nil {
		return err
	}
	if !validIndex {
		return fmt.Errorf("素材分类唯一索引 idx_asset_folders_user_parent_name 缺失或定义不完整")
	}
	return nil
}
