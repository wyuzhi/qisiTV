package localmount

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"time"

	_ "github.com/mattn/go-sqlite3"
)

const (
	indexChunkSize       = 200
	defaultItemsPageSize = 40
	maxItemsPageSize     = 120
)

type MountView struct {
	ID            string     `json:"id"`
	Name          string     `json:"name"`
	RootPath      string     `json:"rootPath"`
	Online        bool       `json:"online"`
	Scanning      bool       `json:"scanning"`
	ItemCount     int64      `json:"itemCount"`
	LastScannedAt *time.Time `json:"lastScannedAt,omitempty"`
	LastScanError string     `json:"lastScanError,omitempty"`
	CreatedAt     time.Time  `json:"createdAt"`
	UpdatedAt     time.Time  `json:"updatedAt"`
}

type IndexedItem struct {
	MountID    string `json:"mountId"`
	ItemID     string `json:"itemId"`
	RelPath    string `json:"relPath"`
	RelDir     string `json:"relDir"`
	Name       string `json:"name"`
	Ext        string `json:"ext"`
	Kind       string `json:"kind"`
	MimeType   string `json:"mimeType"`
	SizeBytes  int64  `json:"sizeBytes"`
	MtimeNs    int64  `json:"mtimeNs"`
	PreviewURL string `json:"previewUrl,omitempty"`
}

type FolderNode struct {
	Path        string `json:"path"`
	Name        string `json:"name"`
	ParentPath  string `json:"parentPath"`
	DirectCount int64  `json:"directCount"`
	ItemCount   int64  `json:"itemCount"`
}

type ListItemsRequest struct {
	Page     int
	PageSize int
	Folder   string
	Kind     string
	Query    string
	Sort     string
}

type ListItemsResult struct {
	Items      []IndexedItem    `json:"items"`
	Total      int64            `json:"total"`
	Page       int              `json:"page"`
	PageSize   int              `json:"pageSize"`
	HasMore    bool             `json:"hasMore"`
	KindCounts map[string]int64 `json:"kindCounts"`
	Online     bool             `json:"online"`
	Scanning   bool             `json:"scanning"`
}

// DeterministicItemID returns the canonical 24-hex-char identifier for a POSIX relPath.
func DeterministicItemID(relPath string) string {
	sum := sha256.Sum256([]byte(relPath))
	return hex.EncodeToString(sum[:12])
}

// indexStore manages the separate rebuildable SQLite index at
// <dataDir>/cache/local_mount_index.db so scans never contend with open_ai_canvas.db.
type indexStore struct {
	db *sql.DB
}

func openIndexStore(dataDir string) (*indexStore, bool, error) {
	cacheDir := filepath.Join(strings.TrimSpace(dataDir), "cache")
	if err := os.MkdirAll(cacheDir, 0o750); err != nil {
		return nil, false, fmt.Errorf("创建本地挂载索引目录失败: %w", err)
	}
	dbPath := filepath.Join(cacheDir, "local_mount_index.db")
	db, err := openAndVerifyIndexDB(dbPath)
	if err == nil {
		return &indexStore{db: db}, false, nil
	}
	// The index DB is strictly a rebuildable cache: if corrupt or unreadable,
	// wipe and recreate once so BeefTV startup is never blocked.
	removeIndexDBFiles(dbPath)
	db, retryErr := openAndVerifyIndexDB(dbPath)
	if retryErr != nil {
		return nil, false, retryErr
	}
	return &indexStore{db: db}, true, nil
}

const indexSchemaVersion = 1

func openAndVerifyIndexDB(dbPath string) (*sql.DB, error) {
	dsn := dbPath + "?_busy_timeout=5000&_journal_mode=WAL&_synchronous=NORMAL"
	db, err := sql.Open("sqlite3", dsn)
	if err != nil {
		return nil, fmt.Errorf("打开本地挂载索引库失败: %w", err)
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	var check string
	if err := db.QueryRow(`PRAGMA quick_check`).Scan(&check); err != nil || !strings.EqualFold(strings.TrimSpace(check), "ok") {
		_ = db.Close()
		if err != nil {
			return nil, fmt.Errorf("校验本地挂载索引库失败: %w", err)
		}
		return nil, fmt.Errorf("本地挂载索引库损坏: %s", check)
	}
	var existingTables int
	if err := db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'local_mount_items'`).Scan(&existingTables); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("检查本地挂载索引结构失败: %w", err)
	}
	var userVersion int
	if err := db.QueryRow(`PRAGMA user_version`).Scan(&userVersion); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("读取本地挂载索引版本失败: %w", err)
	}
	if existingTables > 0 && userVersion != indexSchemaVersion {
		_ = db.Close()
		return nil, fmt.Errorf("本地挂载索引结构版本不匹配: got %d want %d", userVersion, indexSchemaVersion)
	}
	if err := initIndexSchema(db); err != nil {
		_ = db.Close()
		return nil, err
	}
	return db, nil
}

func removeIndexDBFiles(dbPath string) {
	for _, candidate := range []string{dbPath, dbPath + "-wal", dbPath + "-shm"} {
		_ = os.Remove(candidate)
	}
}

func initIndexSchema(db *sql.DB) error {
	stmts := []string{
		`CREATE TABLE IF NOT EXISTS local_mount_items (
			mount_id TEXT NOT NULL,
			item_id TEXT NOT NULL,
			rel_path TEXT NOT NULL,
			rel_dir TEXT NOT NULL,
			name TEXT NOT NULL,
			ext TEXT NOT NULL,
			kind TEXT NOT NULL,
			mime_type TEXT NOT NULL,
			size_bytes INTEGER NOT NULL,
			mtime_ns INTEGER NOT NULL,
			scan_gen INTEGER NOT NULL,
			PRIMARY KEY (mount_id, item_id)
		)`,
		`CREATE INDEX IF NOT EXISTS idx_local_mount_items_browse
			ON local_mount_items (mount_id, rel_dir, kind, name)`,
		`CREATE INDEX IF NOT EXISTS idx_local_mount_items_search
			ON local_mount_items (mount_id, name)`,
		fmt.Sprintf(`PRAGMA user_version = %d`, indexSchemaVersion),
	}
	for _, stmt := range stmts {
		if _, err := db.Exec(stmt); err != nil {
			return fmt.Errorf("初始化本地挂载索引表失败: %w", err)
		}
	}
	return nil
}

func (s *indexStore) Close() error {
	if s == nil || s.db == nil {
		return nil
	}
	return s.db.Close()
}

func (s *indexStore) ReplaceMountItems(ctx context.Context, mountID string, scanGen int64, items []IndexedItem) error {
	if s == nil || s.db == nil {
		return nil
	}
	for start := 0; start < len(items); start += indexChunkSize {
		if err := ctx.Err(); err != nil {
			return err
		}
		end := min(start+indexChunkSize, len(items))
		if err := s.upsertChunk(ctx, mountID, scanGen, items[start:end]); err != nil {
			return err
		}
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	_, err := s.db.ExecContext(ctx, `DELETE FROM local_mount_items WHERE mount_id = ? AND scan_gen < ?`, mountID, scanGen)
	return err
}

func (s *indexStore) upsertChunk(ctx context.Context, mountID string, scanGen int64, chunk []IndexedItem) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	stmt, err := tx.PrepareContext(ctx, `
		INSERT INTO local_mount_items (
			mount_id, item_id, rel_path, rel_dir, name, ext, kind, mime_type, size_bytes, mtime_ns, scan_gen
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(mount_id, item_id) DO UPDATE SET
			rel_path = excluded.rel_path,
			rel_dir = excluded.rel_dir,
			name = excluded.name,
			ext = excluded.ext,
			kind = excluded.kind,
			mime_type = excluded.mime_type,
			size_bytes = excluded.size_bytes,
			mtime_ns = excluded.mtime_ns,
			scan_gen = excluded.scan_gen
	`)
	if err != nil {
		return err
	}
	defer stmt.Close()
	for _, item := range chunk {
		if _, err := stmt.ExecContext(ctx,
			mountID, item.ItemID, item.RelPath, item.RelDir, item.Name, item.Ext,
			item.Kind, item.MimeType, item.SizeBytes, item.MtimeNs, scanGen,
		); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (s *indexStore) DeleteMountItems(ctx context.Context, mountID string) error {
	if s == nil || s.db == nil {
		return nil
	}
	_, err := s.db.ExecContext(ctx, `DELETE FROM local_mount_items WHERE mount_id = ?`, mountID)
	return err
}

func (s *indexStore) CountMountItems(ctx context.Context, mountID string) (int64, error) {
	if s == nil || s.db == nil {
		return 0, nil
	}
	var count int64
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM local_mount_items WHERE mount_id = ?`, mountID).Scan(&count); err != nil {
		return 0, err
	}
	return count, nil
}

func (s *indexStore) GetItem(ctx context.Context, mountID, itemID string) (*IndexedItem, error) {
	if s == nil || s.db == nil {
		return nil, errFileNotFound()
	}
	row := s.db.QueryRowContext(ctx, `
		SELECT mount_id, item_id, rel_path, rel_dir, name, ext, kind, mime_type, size_bytes, mtime_ns
		FROM local_mount_items
		WHERE mount_id = ? AND item_id = ?
	`, mountID, itemID)
	var item IndexedItem
	if err := row.Scan(
		&item.MountID, &item.ItemID, &item.RelPath, &item.RelDir, &item.Name,
		&item.Ext, &item.Kind, &item.MimeType, &item.SizeBytes, &item.MtimeNs,
	); err != nil {
		if err == sql.ErrNoRows {
			return nil, errFileNotFound()
		}
		return nil, err
	}
	return &item, nil
}

func (s *indexStore) ListFolders(ctx context.Context, mountID string) ([]FolderNode, error) {
	if s == nil || s.db == nil {
		return []FolderNode{}, nil
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT rel_dir, COUNT(*)
		FROM local_mount_items
		WHERE mount_id = ?
		GROUP BY rel_dir
		ORDER BY rel_dir ASC
	`, mountID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	direct := map[string]int64{}
	totals := map[string]int64{}
	for rows.Next() {
		var relDir string
		var count int64
		if err := rows.Scan(&relDir, &count); err != nil {
			return nil, err
		}
		relDir = normalizeFolderFilter(relDir)
		if relDir == "" {
			continue
		}
		direct[relDir] += count
		// Roll up counts into every ancestor directory so parent folder counts match subtree queries.
		cur := relDir
		for cur != "" && cur != "." {
			totals[cur] += count
			parent := path.Dir(cur)
			if parent == "." || parent == cur {
				break
			}
			cur = parent
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	paths := make([]string, 0, len(totals))
	for dir := range totals {
		paths = append(paths, dir)
	}
	sort.Strings(paths)

	result := make([]FolderNode, 0, len(paths))
	for _, dir := range paths {
		parent := path.Dir(dir)
		if parent == "." {
			parent = ""
		}
		result = append(result, FolderNode{
			Path:        dir,
			Name:        path.Base(dir),
			ParentPath:  parent,
			DirectCount: direct[dir],
			ItemCount:   totals[dir],
		})
	}
	return result, nil
}

func (s *indexStore) ListItems(ctx context.Context, mountID string, req ListItemsRequest) (ListItemsResult, error) {
	page := req.Page
	if page < 1 {
		page = 1
	}
	pageSize := req.PageSize
	if pageSize < 1 {
		pageSize = defaultItemsPageSize
	}
	if pageSize > maxItemsPageSize {
		pageSize = maxItemsPageSize
	}
	if s == nil || s.db == nil {
		return ListItemsResult{
			Items:      []IndexedItem{},
			Page:       page,
			PageSize:   pageSize,
			KindCounts: map[string]int64{},
		}, nil
	}

	baseWhere, baseArgs := buildBaseItemWhere(mountID, req.Folder, req.Query)

	// Aggregate kind counts over the same folder + query scope before applying kind filter.
	kindCounts := map[string]int64{"image": 0, "video": 0, "audio": 0}
	var allCount int64
	kindRows, err := s.db.QueryContext(ctx, `SELECT kind, COUNT(*) FROM local_mount_items WHERE `+baseWhere+` GROUP BY kind`, baseArgs...)
	if err != nil {
		return ListItemsResult{}, err
	}
	for kindRows.Next() {
		var k string
		var cnt int64
		if scanErr := kindRows.Scan(&k, &cnt); scanErr != nil {
			_ = kindRows.Close()
			return ListItemsResult{}, scanErr
		}
		kindCounts[k] = cnt
		allCount += cnt
	}
	_ = kindRows.Close()
	kindCounts["all"] = allCount

	where := baseWhere
	args := append([]any{}, baseArgs...)
	kind := strings.ToLower(strings.TrimSpace(req.Kind))
	if kind != "" && kind != "all" {
		if kind == "image" || kind == "video" || kind == "audio" {
			where += " AND kind = ?"
			args = append(args, kind)
		} else {
			// Non-media kinds (such as "text") are never indexed in local mounts.
			return ListItemsResult{
				Items:      []IndexedItem{},
				Total:      0,
				Page:       page,
				PageSize:   pageSize,
				HasMore:    false,
				KindCounts: kindCounts,
			}, nil
		}
	}

	var total int64
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM local_mount_items WHERE `+where, args...).Scan(&total); err != nil {
		return ListItemsResult{}, err
	}

	orderBy := orderByClause(req.Sort)
	offset := (page - 1) * pageSize
	queryArgs := append(append([]any{}, args...), pageSize, offset)
	rows, err := s.db.QueryContext(ctx, `
		SELECT mount_id, item_id, rel_path, rel_dir, name, ext, kind, mime_type, size_bytes, mtime_ns
		FROM local_mount_items
		WHERE `+where+`
		ORDER BY `+orderBy+`
		LIMIT ? OFFSET ?
	`, queryArgs...)
	if err != nil {
		return ListItemsResult{}, err
	}
	defer rows.Close()

	items := make([]IndexedItem, 0, min(pageSize, int(total)))
	for rows.Next() {
		var item IndexedItem
		if err := rows.Scan(
			&item.MountID, &item.ItemID, &item.RelPath, &item.RelDir, &item.Name,
			&item.Ext, &item.Kind, &item.MimeType, &item.SizeBytes, &item.MtimeNs,
		); err != nil {
			return ListItemsResult{}, err
		}
		item.PreviewURL = buildItemPreviewURL(item)
		items = append(items, item)
	}
	if err := rows.Err(); err != nil {
		return ListItemsResult{}, err
	}

	return ListItemsResult{
		Items:      items,
		Total:      total,
		Page:       page,
		PageSize:   pageSize,
		HasMore:    int64(page*pageSize) < total,
		KindCounts: kindCounts,
	}, nil
}

func buildBaseItemWhere(mountID, folder, query string) (string, []any) {
	where := "mount_id = ?"
	args := []any{mountID}

	normFolder := normalizeFolderFilter(folder)
	if normFolder == "." {
		where += " AND rel_dir = ''"
	} else if normFolder != "" {
		where += ` AND (rel_dir = ? OR rel_dir LIKE ? ESCAPE '\')`
		args = append(args, normFolder, escapeLike(normFolder)+"/%")
	}

	trimmedQuery := strings.ToLower(strings.TrimSpace(query))
	if trimmedQuery != "" {
		like := "%" + escapeLike(trimmedQuery) + "%"
		where += ` AND (LOWER(name) LIKE ? ESCAPE '\' OR LOWER(rel_path) LIKE ? ESCAPE '\')`
		args = append(args, like, like)
	}
	return where, args
}

func orderByClause(sortKey string) string {
	switch strings.ToLower(strings.TrimSpace(sortKey)) {
	case "name_asc":
		return "LOWER(name) ASC, rel_path ASC"
	case "size_desc":
		return "size_bytes DESC, LOWER(name) ASC"
	default:
		return "mtime_ns DESC, LOWER(name) ASC"
	}
}

func normalizeFolderFilter(raw string) string {
	trimmed := strings.TrimSpace(strings.ReplaceAll(raw, `\`, "/"))
	if trimmed == "" || trimmed == "/" {
		return ""
	}
	if trimmed == "." {
		return "."
	}
	trimmed = strings.Trim(trimmed, "/")
	if trimmed == "" || trimmed == "." {
		return ""
	}
	return path.Clean(trimmed)
}

func escapeLike(s string) string {
	replacer := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
	return replacer.Replace(s)
}

func buildItemPreviewURL(item IndexedItem) string {
	switch item.Kind {
	case "image":
		return fmt.Sprintf("/api/local-mounts/%s/items/%s/asset?variant=preview&w=512&v=%d", item.MountID, item.ItemID, item.MtimeNs)
	case "video":
		return fmt.Sprintf("/api/local-mounts/%s/items/%s/asset?variant=poster&v=%d", item.MountID, item.ItemID, item.MtimeNs)
	default:
		return ""
	}
}
