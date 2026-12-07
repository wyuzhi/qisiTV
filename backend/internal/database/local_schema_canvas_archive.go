package database

import (
	"fmt"

	"infinite-canvas/backend/internal/model"

	"gorm.io/gorm"
)

func migrateCanvasProjectArchive(tx *gorm.DB) error {
	if !tx.Migrator().HasTable(&model.CanvasProject{}) {
		if err := tx.AutoMigrate(&model.CanvasProject{}); err != nil {
			return fmt.Errorf("迁移画布项目表: %w", err)
		}
	}
	if err := ensureSQLiteColumn(tx, "canvas_projects", "archived_at", "DATETIME"); err != nil {
		return fmt.Errorf("迁移画布归档时间列: %w", err)
	}
	if err := tx.Exec(`CREATE INDEX IF NOT EXISTS idx_canvas_projects_user_archived ON canvas_projects (user_id, archived_at)`).Error; err != nil {
		return fmt.Errorf("创建画布归档索引: %w", err)
	}
	return requireCanvasProjectArchive(tx)
}

func requireCanvasProjectArchive(db *gorm.DB) error {
	if !db.Migrator().HasTable(&model.CanvasProject{}) {
		return fmt.Errorf("画布项目表 canvas_projects 缺失，请启用自动迁移")
	}
	hasArchivedAt, err := sqliteHasColumn(db, "canvas_projects", "archived_at")
	if err != nil {
		return err
	}
	if !hasArchivedAt {
		return fmt.Errorf("画布项目表缺失列 archived_at，请启用自动迁移")
	}
	validIndex, err := matchesSQLiteIndex(db, sqliteIndexContract{
		table:   "canvas_projects",
		name:    "idx_canvas_projects_user_archived",
		columns: []string{"user_id", "archived_at"},
		unique:  false,
	})
	if err != nil {
		return err
	}
	if !validIndex {
		return fmt.Errorf("画布归档索引 idx_canvas_projects_user_archived 缺失或定义不完整")
	}
	return nil
}
