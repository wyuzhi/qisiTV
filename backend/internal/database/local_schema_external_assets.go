package database

import (
	"fmt"

	"gorm.io/gorm"
)

func migrateAssistantReferencedExternalAssets(tx *gorm.DB) error {
	if err := ensureSQLiteColumn(tx, "assistant_turns", "referenced_external_assets_json", "TEXT NOT NULL DEFAULT ''"); err != nil {
		return err
	}
	return requireAssistantReferencedExternalAssets(tx)
}

func requireAssistantReferencedExternalAssets(db *gorm.DB) error {
	has, err := sqliteHasColumn(db, "assistant_turns", "referenced_external_assets_json")
	if err != nil {
		return err
	}
	if !has {
		return fmt.Errorf("本地助手外部素材引用范围缺失，请启用自动迁移")
	}
	return nil
}
