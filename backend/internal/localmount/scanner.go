package localmount

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"infinite-canvas/backend/internal/asset"
	"infinite-canvas/backend/internal/kernel"
	"infinite-canvas/backend/internal/model"

	"golang.org/x/sync/semaphore"
	"golang.org/x/sync/singleflight"
	"gorm.io/gorm"
)

const (
	onlineCheckTimeout  = 2500 * time.Millisecond
	onlineCacheTTL      = 5 * time.Second
	staleRescanInterval = 60 * time.Second
	scanBackoffMin      = 60 * time.Second
	scanBackoffMax      = 5 * time.Minute
	initialScanWait     = 2 * time.Second
	closeWaitTimeout    = 2 * time.Second
	maxMountNameRunes   = 80
	maxPreviewWorkers   = 2
)

// DirTokenResolver redeems a single-use opaque desktop folder picker token.
type DirTokenResolver func(token string) (string, error)

// ResourceMaterializer persists a read-only local file stream into the canonical
// resource store with deterministic UploadKey deduplication.
type ResourceMaterializer interface {
	StoreLocalFileWithUploadKey(userID, kind, fileName, mimeType string, size int64, width, height int, durationMs int64, file io.ReadSeeker, uploadIdentity string) (*model.Resource, bool, error)
}

// LibraryAssetUpserter writes an optional personal asset library entry pointing
// to a canonical materialized Resource.
type LibraryAssetUpserter interface {
	UpsertUserAsset(userID string, raw json.RawMessage) (asset.Summary, error)
}

type Options struct {
	DB               *gorm.DB
	DataDir          string
	IsDesktop        bool
	AllowedRoots     []string
	DirTokenResolver DirTokenResolver
	Resources        ResourceMaterializer
	Library          LibraryAssetUpserter
}

type onlineCacheEntry struct {
	online    bool
	expiresAt time.Time
}

type onlineProbe struct {
	done   chan struct{}
	online bool
}

type mountScanState struct {
	lastAttemptAt       time.Time
	consecutiveFailures int
}

type Service struct {
	db             *gorm.DB
	index          *indexStore
	indexRecreated bool
	dataDir        string
	isDesktop      bool
	allowedRoots   []string
	resources      ResourceMaterializer
	library        LibraryAssetUpserter

	resolverMu       sync.RWMutex
	dirTokenResolver DirTokenResolver

	onlineMu      sync.RWMutex
	onlineCache   map[string]onlineCacheEntry
	probeInFlight map[string]*onlineProbe
	probeTimeout  time.Duration
	probeRootFn   func(rootPath string) bool

	scanMu     sync.Mutex
	scanning   map[string]bool
	scanDone   map[string]chan struct{}
	scanStates map[string]mountScanState

	previewSem    *semaphore.Weighted
	previewFlight singleflight.Group

	baseCtx context.Context
	cancel  context.CancelFunc
	wg      sync.WaitGroup
}

func NewService(opts Options) (*Service, error) {
	if opts.DB == nil {
		return nil, errors.New("localmount: database is nil")
	}
	dataDir := strings.TrimSpace(opts.DataDir)
	if dataDir == "" {
		return nil, errors.New("localmount: dataDir is empty")
	}
	idx, recreated, err := openIndexStore(dataDir)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	svc := &Service{
		db:               opts.DB,
		index:            idx,
		indexRecreated:   recreated,
		dataDir:          dataDir,
		isDesktop:        opts.IsDesktop,
		allowedRoots:     append([]string{}, opts.AllowedRoots...),
		dirTokenResolver: opts.DirTokenResolver,
		resources:        opts.Resources,
		library:          opts.Library,
		onlineCache:      map[string]onlineCacheEntry{},
		probeInFlight:    map[string]*onlineProbe{},
		probeTimeout:     onlineCheckTimeout,
		scanning:         map[string]bool{},
		scanDone:         map[string]chan struct{}{},
		scanStates:       map[string]mountScanState{},
		previewSem:       semaphore.NewWeighted(maxPreviewWorkers),
		baseCtx:          ctx,
		cancel:           cancel,
	}
	svc.probeRootFn = svc.defaultProbeMountRoot
	return svc, nil
}

// SetDirTokenResolver attaches or updates the desktop Wails folder picker resolver.
func (s *Service) SetDirTokenResolver(resolver DirTokenResolver) {
	if s == nil {
		return
	}
	s.resolverMu.Lock()
	s.dirTokenResolver = resolver
	s.resolverMu.Unlock()
}

func (s *Service) dirResolver() DirTokenResolver {
	if s == nil {
		return nil
	}
	s.resolverMu.RLock()
	defer s.resolverMu.RUnlock()
	return s.dirTokenResolver
}

func (s *Service) DesktopPickerAvailable() bool {
	return s != nil && s.isDesktop && s.dirResolver() != nil
}

func (s *Service) ServerAllowlistEnabled() bool {
	return s != nil && !s.isDesktop && len(s.allowedRoots) > 0
}

func (s *Service) Close() error {
	if s == nil {
		return nil
	}
	s.cancel()
	done := make(chan struct{})
	go func() {
		s.wg.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(closeWaitTimeout):
	}
	return s.index.Close()
}

// validateMountRoot re-verifies that a stored mount root is still a real canonical
// directory matching its stored path, non-forbidden, and inside server allowedRoots.
func (s *Service) validateMountRoot(rootPath string) (string, error) {
	return ValidateStoredMountRoot(rootPath, []string{s.dataDir}, s.allowedRoots, !s.isDesktop)
}

// ResolveMountFile re-validates both the stored mount root policy and the child
// relative path before any read, preview, media-ticket, or materialize operation.
func (s *Service) ResolveMountFile(mount *model.LocalMount, relPath string) (string, error) {
	if mount == nil {
		return "", errMountNotFound()
	}
	validRoot, err := s.validateMountRoot(mount.RootPath)
	if err != nil {
		return "", err
	}
	return ResolveReadOnlyFile(validRoot, relPath)
}

// OpenMountFileReadOnly revalidates the stored mount root and opens relPath via
// os.OpenRoot (openat / O_NOFOLLOW traversal) so mid-flight symlink swaps cannot
// escape the authorized mounted root.
func (s *Service) OpenMountFileReadOnly(mount *model.LocalMount, relPath string) (*os.File, os.FileInfo, string, error) {
	if mount == nil {
		return nil, nil, "", errMountNotFound()
	}
	cleanRel, err := ValidateRelPath(relPath)
	if err != nil {
		return nil, nil, "", err
	}
	validRoot, err := s.validateMountRoot(mount.RootPath)
	if err != nil {
		return nil, nil, "", err
	}
	root, err := os.OpenRoot(validRoot)
	if err != nil {
		return nil, nil, "", errMountOffline()
	}
	defer root.Close()
	relOS := filepath.FromSlash(cleanRel)
	file, err := root.Open(relOS)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil, "", errFileNotFound()
		}
		return nil, nil, "", errInvalidMountRoot("文件路径越界或包含不允许的符号链接")
	}
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		_ = file.Close()
		return nil, nil, "", errFileNotFound()
	}
	return file, info, filepath.Join(validRoot, relOS), nil
}

func (s *Service) defaultProbeMountRoot(rootPath string) bool {
	_, err := s.validateMountRoot(rootPath)
	return err == nil
}

// CreateMountRequest accepts dirToken (desktop mode) or path (server mode with allowlist).
type CreateMountRequest struct {
	DirToken string `json:"dirToken,omitempty"`
	Path     string `json:"path,omitempty"`
	Name     string `json:"name,omitempty"`
}

func (s *Service) ListMounts(ctx context.Context, userID string) ([]MountView, error) {
	var rows []model.LocalMount
	if err := s.db.Where("user_id = ?", userID).Order("created_at ASC").Find(&rows).Error; err != nil {
		return nil, err
	}
	out := make([]MountView, len(rows))
	var wg sync.WaitGroup
	for i, row := range rows {
		wg.Add(1)
		go func(idx int, m model.LocalMount) {
			defer wg.Done()
			online := s.CheckOnline(ctx, m.RootPath)
			if online && s.indexRecreated && m.ItemCount > 0 {
				s.MaybeTriggerStaleRescan(ctx, userID, &m)
			}
			out[idx] = s.toMountView(m, online)
		}(i, row)
	}
	wg.Wait()
	return out, nil
}

func (s *Service) GetMount(ctx context.Context, userID, mountID string) (*MountView, error) {
	row, err := s.loadOwnedMount(userID, mountID)
	if err != nil {
		return nil, err
	}
	online := s.CheckOnline(ctx, row.RootPath)
	view := s.toMountView(*row, online)
	return &view, nil
}

func (s *Service) CreateMount(ctx context.Context, userID string, req CreateMountRequest) (*MountView, error) {
	var rawPath string
	if s.isDesktop {
		if strings.TrimSpace(req.DirToken) == "" {
			return nil, errInvalidDirToken()
		}
		resolver := s.dirResolver()
		if resolver == nil {
			return nil, errLocalMountDisabled("桌面目录选择器暂不可用")
		}
		resolvedPath, err := resolver(strings.TrimSpace(req.DirToken))
		if err != nil {
			return nil, errInvalidDirToken()
		}
		rawPath = resolvedPath
	} else {
		if len(s.allowedRoots) == 0 {
			return nil, errLocalMountDisabled("当前服务模式未配置本地目录挂载白名单（CANVAS_LOCAL_MOUNT_ROOTS）")
		}
		rawPath = strings.TrimSpace(req.Path)
		if rawPath == "" {
			return nil, errInvalidMountRoot("请填写要挂载的目录路径")
		}
	}

	canonicalRoot, err := CanonicalizeMountRoot(rawPath, []string{s.dataDir})
	if err != nil {
		return nil, err
	}
	if !s.isDesktop && !IsWithinAllowedRoots(canonicalRoot, s.allowedRoots) {
		return nil, errLocalMountDisabled("该目录不在 CANVAS_LOCAL_MOUNT_ROOTS 允许范围内")
	}

	// Duplicate detection respects OS case-sensitivity rules as well as the unique index.
	var existing []model.LocalMount
	if err := s.db.Where("user_id = ?", userID).Find(&existing).Error; err != nil {
		return nil, err
	}
	for _, row := range existing {
		if SameMountRoot(row.RootPath, canonicalRoot) {
			return nil, errMountDuplicate()
		}
	}

	name := normalizeMountName(req.Name, canonicalRoot)
	now := time.Now().UTC()
	record := model.LocalMount{
		ID:        kernel.NewID(),
		UserID:    userID,
		Name:      name,
		RootPath:  canonicalRoot,
		CreatedAt: now,
		UpdatedAt: now,
	}
	if err := s.db.Create(&record).Error; err != nil {
		if strings.Contains(strings.ToLower(err.Error()), "unique") {
			return nil, errMountDuplicate()
		}
		return nil, err
	}
	s.setOnlineCache(canonicalRoot, true)

	// Start initial scan in background and wait briefly (up to 2s) so small/local
	// directories return ready immediately while huge NAS mounts never stall HTTP.
	done := s.startAsyncScan(userID, record.ID)
	if done != nil {
		select {
		case <-done:
		case <-time.After(initialScanWait):
		case <-ctx.Done():
		}
	}
	fresh, err := s.loadOwnedMount(userID, record.ID)
	if err != nil {
		view := s.toMountView(record, true)
		return &view, nil
	}
	view := s.toMountView(*fresh, s.CheckOnline(ctx, fresh.RootPath))
	return &view, nil
}

func (s *Service) RenameMount(ctx context.Context, userID, mountID, name string) (*MountView, error) {
	row, err := s.loadOwnedMount(userID, mountID)
	if err != nil {
		return nil, err
	}
	trimmed := strings.TrimSpace(name)
	if trimmed == "" || utf8.RuneCountInString(trimmed) > maxMountNameRunes {
		return nil, kernel.BadAuthRequest("挂载名称不能为空且不能超过 80 个字符")
	}
	row.Name = trimmed
	row.UpdatedAt = time.Now().UTC()
	if err := s.db.Model(row).Updates(map[string]any{
		"name":       row.Name,
		"updated_at": row.UpdatedAt,
	}).Error; err != nil {
		return nil, err
	}
	view := s.toMountView(*row, s.CheckOnline(ctx, row.RootPath))
	return &view, nil
}

// DeleteMount unmounts the directory and deletes only BeefTV's metadata, index
// rows, and preview cache. Source files in RootPath are never touched.
func (s *Service) DeleteMount(ctx context.Context, userID, mountID string) error {
	row, err := s.loadOwnedMount(userID, mountID)
	if err != nil {
		return err
	}
	if err := s.db.Where("id = ? AND user_id = ?", row.ID, userID).Delete(&model.LocalMount{}).Error; err != nil {
		return err
	}
	s.invalidateOnlineCache(row.RootPath)
	s.scanMu.Lock()
	delete(s.scanStates, row.ID)
	s.scanMu.Unlock()
	_ = s.index.DeleteMountItems(ctx, row.ID)
	s.removeMountPreviewCache(row.ID)
	return nil
}

func (s *Service) TriggerRescan(ctx context.Context, userID, mountID string) (*MountView, error) {
	row, err := s.loadOwnedMount(userID, mountID)
	if err != nil {
		return nil, err
	}
	s.invalidateOnlineCache(row.RootPath)
	online := s.CheckOnline(ctx, row.RootPath)
	if !online {
		return nil, errMountOffline()
	}
	done := s.startAsyncScan(userID, row.ID)
	if done != nil {
		select {
		case <-done:
		case <-time.After(initialScanWait):
		case <-ctx.Done():
		}
	}
	fresh, err := s.loadOwnedMount(userID, row.ID)
	if err != nil {
		return nil, err
	}
	view := s.toMountView(*fresh, s.CheckOnline(ctx, fresh.RootPath))
	return &view, nil
}

func (s *Service) ListFolders(ctx context.Context, userID, mountID string) ([]FolderNode, bool, bool, error) {
	row, err := s.loadOwnedMount(userID, mountID)
	if err != nil {
		return nil, false, false, err
	}
	online := s.CheckOnline(ctx, row.RootPath)
	if online {
		s.MaybeTriggerStaleRescan(ctx, userID, row)
	}
	folders, err := s.index.ListFolders(ctx, row.ID)
	if err != nil {
		return nil, online, s.isScanning(row.ID), err
	}
	return folders, online, s.isScanning(row.ID), nil
}

func (s *Service) ListItems(ctx context.Context, userID, mountID string, req ListItemsRequest) (ListItemsResult, error) {
	row, err := s.loadOwnedMount(userID, mountID)
	if err != nil {
		return ListItemsResult{}, err
	}
	online := s.CheckOnline(ctx, row.RootPath)
	if online {
		s.MaybeTriggerStaleRescan(ctx, userID, row)
	}
	result, err := s.index.ListItems(ctx, row.ID, req)
	if err != nil {
		return ListItemsResult{}, err
	}
	result.Online = online
	result.Scanning = s.isScanning(row.ID)
	return result, nil
}

func (s *Service) GetItem(ctx context.Context, userID, mountID, itemID string) (*model.LocalMount, *IndexedItem, error) {
	row, err := s.loadOwnedMount(userID, mountID)
	if err != nil {
		return nil, nil, err
	}
	item, err := s.index.GetItem(ctx, row.ID, itemID)
	if err != nil {
		return nil, nil, err
	}
	item.PreviewURL = buildItemPreviewURL(*item)
	return row, item, nil
}

// CheckOnline verifies rootPath accessibility within a bounded 2.5s timeout
// using a short TTL cache and per-root in-flight deduplication. Caller context
// cancellation returns false immediately without poisoning the shared online cache.
func (s *Service) CheckOnline(ctx context.Context, rootPath string) bool {
	key := strings.TrimSpace(rootPath)
	if key == "" {
		return false
	}
	now := time.Now()
	s.onlineMu.RLock()
	cached, ok := s.onlineCache[key]
	s.onlineMu.RUnlock()
	if ok && now.Before(cached.expiresAt) {
		return cached.online
	}

	s.onlineMu.Lock()
	if cached, ok := s.onlineCache[key]; ok && time.Now().Before(cached.expiresAt) {
		s.onlineMu.Unlock()
		return cached.online
	}
	probe, running := s.probeInFlight[key]
	if !running {
		probe = &onlineProbe{done: make(chan struct{})}
		s.probeInFlight[key] = probe
		probeFn := s.probeRootFn
		if probeFn == nil {
			probeFn = s.defaultProbeMountRoot
		}
		go func(target string, p *onlineProbe) {
			ok := probeFn(target)
			s.onlineMu.Lock()
			p.online = ok
			s.onlineCache[target] = onlineCacheEntry{
				online:    ok,
				expiresAt: time.Now().Add(onlineCacheTTL),
			}
			if s.probeInFlight[target] == p {
				delete(s.probeInFlight, target)
			}
			s.onlineMu.Unlock()
			close(p.done)
		}(key, probe)
	}
	timeout := s.probeTimeout
	if timeout <= 0 {
		timeout = onlineCheckTimeout
	}
	s.onlineMu.Unlock()

	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-probe.done:
		return probe.online
	case <-timer.C:
		s.setOnlineCache(key, false)
		return false
	case <-ctx.Done():
		// Never write onlineCache=false on caller cancellation.
		return false
	}
}

func (s *Service) setOnlineCache(rootPath string, online bool) {
	s.onlineMu.Lock()
	s.onlineCache[rootPath] = onlineCacheEntry{
		online:    online,
		expiresAt: time.Now().Add(onlineCacheTTL),
	}
	s.onlineMu.Unlock()
}

func (s *Service) invalidateOnlineCache(rootPath string) {
	s.onlineMu.Lock()
	delete(s.onlineCache, rootPath)
	s.onlineMu.Unlock()
}

// MaybeTriggerStaleRescan triggers a deduplicated non-blocking background scan
// when the mount is online and either stale (>60s) or missing rebuilt cache rows,
// applying exponential backoff (60s -> 5m) after failed scans.
func (s *Service) MaybeTriggerStaleRescan(ctx context.Context, userID string, mount *model.LocalMount) {
	if s == nil || mount == nil {
		return
	}
	now := time.Now()
	s.scanMu.Lock()
	state := s.scanStates[mount.ID]
	alreadyScanning := s.scanning[mount.ID]
	s.scanMu.Unlock()
	if alreadyScanning {
		return
	}
	if state.consecutiveFailures > 0 {
		backoff := scanFailureBackoff(state.consecutiveFailures)
		if !state.lastAttemptAt.IsZero() && now.Sub(state.lastAttemptAt) < backoff {
			return
		}
	} else if !state.lastAttemptAt.IsZero() && now.Sub(state.lastAttemptAt) < staleRescanInterval {
		return
	}

	needsRebuild := false
	if mount.ItemCount > 0 {
		if count, err := s.index.CountMountItems(ctx, mount.ID); err == nil && count == 0 {
			needsRebuild = true
		}
	}
	if !needsRebuild && mount.LastScannedAt != nil && now.Sub(*mount.LastScannedAt) <= staleRescanInterval {
		return
	}
	s.startAsyncScan(userID, mount.ID)
}

func scanFailureBackoff(failures int) time.Duration {
	if failures <= 1 {
		return scanBackoffMin
	}
	shift := min(failures-1, 4)
	backoff := scanBackoffMin << shift
	if backoff > scanBackoffMax || backoff <= 0 {
		return scanBackoffMax
	}
	return backoff
}

func (s *Service) recordScanAttempt(mountID string, err error) {
	s.scanMu.Lock()
	defer s.scanMu.Unlock()
	state := s.scanStates[mountID]
	state.lastAttemptAt = time.Now()
	if err == nil {
		state.consecutiveFailures = 0
	} else if !errors.Is(err, context.Canceled) {
		state.consecutiveFailures++
	}
	s.scanStates[mountID] = state
}

func (s *Service) startAsyncScan(userID, mountID string) <-chan struct{} {
	s.scanMu.Lock()
	if s.scanning[mountID] {
		done := s.scanDone[mountID]
		s.scanMu.Unlock()
		return done
	}
	done := make(chan struct{})
	s.scanning[mountID] = true
	s.scanDone[mountID] = done
	s.wg.Add(1)
	s.scanMu.Unlock()

	go func() {
		defer s.wg.Done()
		defer func() {
			s.scanMu.Lock()
			delete(s.scanning, mountID)
			delete(s.scanDone, mountID)
			close(done)
			s.scanMu.Unlock()
		}()
		_ = s.scanMountNow(s.baseCtx, userID, mountID)
	}()
	return done
}

func (s *Service) isScanning(mountID string) bool {
	s.scanMu.Lock()
	defer s.scanMu.Unlock()
	return s.scanning[mountID]
}

// scanMountNow walks the mounted directory completely outside SQLite transactions,
// then updates the separate index DB in 200-item chunks and updates local_mounts metadata.
func (s *Service) scanMountNow(ctx context.Context, userID, mountID string) (retErr error) {
	defer func() {
		s.recordScanAttempt(mountID, retErr)
	}()
	row, err := s.loadOwnedMount(userID, mountID)
	if err != nil {
		return err
	}
	validRoot, err := s.validateMountRoot(row.RootPath)
	if err != nil {
		s.setOnlineCache(row.RootPath, false)
		if !errors.Is(err, context.Canceled) {
			_ = s.db.Model(&model.LocalMount{}).
				Where("id = ? AND user_id = ?", row.ID, userID).
				Updates(map[string]any{
					"last_scan_error": err.Error(),
					"updated_at":      time.Now().UTC(),
				}).Error
		}
		return err
	}
	s.setOnlineCache(row.RootPath, true)

	items, scanErr := crawlMediaDirectory(ctx, row.ID, validRoot)
	if scanErr != nil {
		// Offline, partial subdirectory failure, or canceled during crawl:
		// preserve existing index rows untouched and record error for UI visibility.
		if !errors.Is(scanErr, context.Canceled) {
			_ = s.db.Model(&model.LocalMount{}).
				Where("id = ? AND user_id = ?", row.ID, userID).
				Updates(map[string]any{
					"last_scan_error": scanErr.Error(),
					"updated_at":      time.Now().UTC(),
				}).Error
		}
		return scanErr
	}

	// Re-verify root identity after crawl before committing index rows.
	if _, checkRootErr := s.validateMountRoot(row.RootPath); checkRootErr != nil {
		return checkRootErr
	}

	// Ensure mount still exists before writing index rows (guards against concurrent DeleteMount).
	if _, checkErr := s.loadOwnedMount(userID, mountID); checkErr != nil {
		return nil
	}

	scanGen := time.Now().UTC().UnixNano()
	if err := s.index.ReplaceMountItems(ctx, row.ID, scanGen, items); err != nil {
		return err
	}

	// Guard again after index write in case unmount happened mid-write.
	if _, checkErr := s.loadOwnedMount(userID, mountID); checkErr != nil {
		_ = s.index.DeleteMountItems(context.Background(), row.ID)
		return nil
	}

	now := time.Now().UTC()
	return s.db.Model(&model.LocalMount{}).
		Where("id = ? AND user_id = ?", row.ID, userID).
		Updates(map[string]any{
			"item_count":      int64(len(items)),
			"last_scanned_at": now,
			"last_scan_error": "",
			"updated_at":      now,
		}).Error
}

func (s *Service) loadOwnedMount(userID, mountID string) (*model.LocalMount, error) {
	mountID = strings.TrimSpace(mountID)
	if mountID == "" {
		return nil, errMountNotFound()
	}
	var row model.LocalMount
	if err := s.db.Where("id = ? AND user_id = ?", mountID, userID).First(&row).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, errMountNotFound()
		}
		return nil, err
	}
	return &row, nil
}

func (s *Service) toMountView(row model.LocalMount, online bool) MountView {
	return MountView{
		ID:            row.ID,
		Name:          row.Name,
		RootPath:      row.RootPath,
		Online:        online,
		Scanning:      s.isScanning(row.ID),
		ItemCount:     row.ItemCount,
		LastScannedAt: row.LastScannedAt,
		LastScanError: row.LastScanError,
		CreatedAt:     row.CreatedAt,
		UpdatedAt:     row.UpdatedAt,
	}
}

func normalizeMountName(requested, rootPath string) string {
	trimmed := strings.TrimSpace(requested)
	if trimmed != "" {
		if utf8.RuneCountInString(trimmed) > maxMountNameRunes {
			trimmed = string([]rune(trimmed)[:maxMountNameRunes])
		}
		return trimmed
	}
	base := filepath.Base(rootPath)
	if base == "" || base == "." || base == "/" || base == `\` {
		base = "本地目录"
	}
	return base
}
