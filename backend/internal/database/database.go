package database

import (
	"fmt"
	"log"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

type Config struct {
	Driver  string
	DSN     string
	DataDir string
}

func gormLogger() logger.Interface {
	return logger.New(log.New(os.Stdout, "\r\n", log.LstdFlags), logger.Config{
		SlowThreshold:             time.Second,
		LogLevel:                  logger.Warn,
		IgnoreRecordNotFoundError: true,
		ParameterizedQueries:      true,
	})
}

func sqliteMainDatabaseFile(db *gorm.DB) (string, bool) {
	if db == nil || db.Dialector == nil || db.Dialector.Name() != "sqlite" {
		return "", false
	}
	var rows []struct {
		Seq  int    `gorm:"column:seq"`
		Name string `gorm:"column:name"`
		File string `gorm:"column:file"`
	}
	if err := db.Raw("PRAGMA database_list").Scan(&rows).Error; err != nil {
		return "", false
	}
	for _, row := range rows {
		if row.Name == "main" {
			file := strings.TrimSpace(row.File)
			if file == "" {
				return "", false
			}
			return file, true
		}
	}
	return "", false
}

func sqliteJournalMode(db *gorm.DB) string {
	var mode string
	if err := db.Raw("PRAGMA journal_mode").Scan(&mode).Error; err != nil {
		return ""
	}
	return strings.ToLower(strings.TrimSpace(mode))
}

func sqliteReadOnlyFileURI(absPath string) string {
	slashed := filepath.ToSlash(absPath)
	// Encode URI special characters per SQLite URI filename rules without altering path separators.
	segments := strings.Split(slashed, "/")
	for i, seg := range segments {
		if i == 0 && len(seg) == 2 && seg[1] == ':' {
			// Keep Windows drive letter (e.g. "C:") intact.
			continue
		}
		segments[i] = url.PathEscape(seg)
	}
	encoded := strings.Join(segments, "/")
	if !strings.HasPrefix(encoded, "/") {
		encoded = "/" + encoded
	}
	return "file:" + encoded + "?mode=ro&_busy_timeout=5000&_foreign_keys=on&_query_only=1"
}

func Open(config Config) (*gorm.DB, error) {
	driver := strings.ToLower(strings.TrimSpace(config.Driver))
	if driver == "" {
		driver = "sqlite"
	}
	switch driver {
	case "sqlite":
		dsn := strings.TrimSpace(config.DSN)
		if dsn == "" {
			if err := os.MkdirAll(config.DataDir, 0o755); err != nil {
				return nil, err
			}
			dsn = config.DataDir + "/open_ai_canvas.db?_busy_timeout=5000&_journal_mode=WAL&_foreign_keys=on&_synchronous=NORMAL"
		}
		db, err := gorm.Open(sqlite.Open(dsn), &gorm.Config{
			Logger: gormLogger(),
		})
		if err != nil {
			return nil, err
		}
		enableIncrementalAutoVacuumOnFreshSQLite(db)
		return db, nil
	default:
		return nil, fmt.Errorf("不支持的数据库驱动：%s", driver)
	}
}

// enableIncrementalAutoVacuumOnFreshSQLite turns on INCREMENTAL auto_vacuum for
// newly created empty SQLite files before any tables are created, without
// touching or vacuuming existing populated databases.
func enableIncrementalAutoVacuumOnFreshSQLite(db *gorm.DB) {
	if db == nil {
		return
	}
	var autoVacuum int
	if err := db.Raw("PRAGMA auto_vacuum").Scan(&autoVacuum).Error; err != nil || autoVacuum != 0 {
		return
	}
	var objectCount int64
	if err := db.Raw("SELECT COUNT(*) FROM sqlite_master").Scan(&objectCount).Error; err != nil || objectCount != 0 {
		return
	}
	var pageCount int64
	if err := db.Raw("PRAGMA page_count").Scan(&pageCount).Error; err != nil || pageCount > 1 {
		return
	}
	if err := db.Exec("PRAGMA auto_vacuum = INCREMENTAL").Error; err != nil {
		return
	}
	if pageCount > 0 {
		_ = db.Exec("VACUUM").Error
	}
}

// OpenReadOnly inspects the already-open writeDB via SQLite PRAGMAs and opens a
// dedicated read-only pool (`mode=ro` + `_query_only=1`) against the exact same
// WAL database file so concurrent multi-window reads never queue behind the
// single writer connection. Returns (nil, nil) for in-memory, non-SQLite, or
// non-WAL databases.
func OpenReadOnly(writeDB *gorm.DB) (*gorm.DB, error) {
	mainFile, ok := sqliteMainDatabaseFile(writeDB)
	if !ok {
		return nil, nil
	}
	if sqliteJournalMode(writeDB) != "wal" {
		return nil, nil
	}
	absPath, err := filepath.Abs(mainFile)
	if err != nil {
		return nil, err
	}
	db, err := gorm.Open(sqlite.Open(sqliteReadOnlyFileURI(absPath)), &gorm.Config{
		Logger: gormLogger(),
	})
	if err != nil {
		return nil, err
	}
	closeOnError := func() {
		if sqlDB, sqlErr := db.DB(); sqlErr == nil {
			_ = sqlDB.Close()
		}
	}
	readFile, readOK := sqliteMainDatabaseFile(db)
	if !readOK {
		closeOnError()
		return nil, fmt.Errorf("只读连接未绑定主数据库文件")
	}
	readAbs, err := filepath.Abs(readFile)
	if err != nil || filepath.Clean(readAbs) != filepath.Clean(absPath) {
		closeOnError()
		return nil, fmt.Errorf("只读连接数据库路径不匹配: %q != %q", readAbs, absPath)
	}
	if err := ConfigureReadPool(db); err != nil {
		closeOnError()
		return nil, err
	}
	return db, nil
}

func ConfigurePool(db *gorm.DB) error {
	sqlDB, err := db.DB()
	if err != nil {
		return err
	}
	// SQLite serializes writers. A single shared connection avoids intermittent
	// SQLITE_BUSY failures under concurrent autosave/task updates while WAL
	// still keeps reads cheap for this single-process desktop application.
	sqlDB.SetMaxOpenConns(1)
	sqlDB.SetMaxIdleConns(1)
	return nil
}

func ConfigureReadPool(db *gorm.DB) error {
	sqlDB, err := db.DB()
	if err != nil {
		return err
	}
	readers := runtime.NumCPU()
	if readers < 4 {
		readers = 4
	}
	if readers > 8 {
		readers = 8
	}
	sqlDB.SetMaxOpenConns(readers)
	sqlDB.SetMaxIdleConns(readers)
	return nil
}
