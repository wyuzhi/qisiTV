package cloudsync

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync/atomic"
	"time"

	"infinite-canvas/backend/internal/assets"
	"infinite-canvas/backend/internal/kernel"
	"infinite-canvas/backend/internal/model"

	"golang.org/x/sync/errgroup"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

const (
	blobBatchSize             = 50
	maxDownloadBlobBytes      = 2 << 30 // 2 GiB safety ceiling per blob
	blobTransferMaxAttempts   = 3
	bestEffortConfirmTimeout  = 15 * time.Second
)

var blobTransferRetryDelays = []time.Duration{
	250 * time.Millisecond,
	800 * time.Millisecond,
}

func isTransientBlobTransferError(ctx context.Context, err error) bool {
	if err == nil || ctx.Err() != nil || errors.Is(err, context.Canceled) || errors.Is(err, os.ErrNotExist) || errors.Is(err, os.ErrPermission) {
		return false
	}
	var appErr *kernel.AppError
	if errors.As(err, &appErr) {
		return appErr.Retryable
	}
	return true
}

func retryBlobTransfer(ctx context.Context, fn func(attempt int) error) error {
	var lastErr error
	for attempt := 0; attempt < blobTransferMaxAttempts; attempt++ {
		if attempt > 0 {
			delay := blobTransferRetryDelays[len(blobTransferRetryDelays)-1]
			if attempt-1 < len(blobTransferRetryDelays) {
				delay = blobTransferRetryDelays[attempt-1]
			}
			if delay > 0 {
				timer := time.NewTimer(delay)
				select {
				case <-ctx.Done():
					timer.Stop()
					return ctx.Err()
				case <-timer.C:
				}
			}
		}
		lastErr = fn(attempt)
		if lastErr == nil || !isTransientBlobTransferError(ctx, lastErr) {
			return lastErr
		}
	}
	return lastErr
}

// newBlobAttemptProgress ensures retrying a blob never over-counts bytes or
// moves the progress bar past 100%, and scopes updates to the active run.
func newBlobAttemptProgress(run progressRun, highWater *int64) func(int64) {
	var attemptBytes int64
	return func(n int64) {
		if n <= 0 {
			return
		}
		attemptBytes += n
		if attemptBytes > *highWater {
			delta := attemptBytes - *highWater
			*highWater = attemptBytes
			run.addBytes(delta)
		}
	}
}

func (s *Service) confirmUploadedBatch(ctx context.Context, cred Credential, batchSHAs []string) error {
	if len(batchSHAs) == 0 {
		return nil
	}
	confirmResp, err := s.client.ConfirmBlobs(ctx, cred, batchSHAs)
	if err != nil {
		return err
	}
	if len(confirmResp.Missing) > 0 {
		return kernel.NewAppError(
			http.StatusBadGateway,
			fmt.Sprintf("云端未能确认 %d 个已上传素材，请重试", len(confirmResp.Missing)),
		)
	}
	confirmedSet := make(map[string]struct{}, len(confirmResp.Confirmed))
	for _, sha := range confirmResp.Confirmed {
		confirmedSet[strings.ToLower(strings.TrimSpace(sha))] = struct{}{}
	}
	for _, sha := range batchSHAs {
		if _, ok := confirmedSet[sha]; !ok {
			return kernel.NewAppError(
				http.StatusBadGateway,
				fmt.Sprintf("云端确认回执缺少素材 %s，已中止提交画布", sha[:12]),
			)
		}
	}
	return nil
}

func isValidSHA256Hex(value string) bool {
	if len(value) != 64 {
		return false
	}
	for i := 0; i < len(value); i++ {
		c := value[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

// SafeSyncObjectKey builds a deterministic, cross-OS-safe relative FileStore
// key under sync/<sha[0:2]>/<sha><ext>. Remote path hints are never trusted as
// directories; only a strictly allowlisted extension may be reused.
func SafeSyncObjectKey(sha256Hex, mimeType, hintObjectKey string) (string, error) {
	sha := strings.ToLower(strings.TrimSpace(sha256Hex))
	if !isValidSHA256Hex(sha) {
		return "", &kernel.AppError{
			Status:  http.StatusBadRequest,
			Code:    http.StatusBadRequest,
			Reason:  ReasonIntegrityFailed,
			Message: "无效的素材 SHA-256 摘要",
		}
	}
	ext := safeExtensionFromHint(hintObjectKey)
	if ext == "" {
		ext = safeExtensionFromMime(mimeType)
	}
	if ext == "" {
		ext = ".bin"
	}
	return fmt.Sprintf("sync/%s/%s%s", sha[:2], sha, ext), nil
}

func safeExtensionFromHint(hint string) string {
	trimmed := strings.TrimSpace(hint)
	if trimmed == "" {
		return ""
	}
	normalized := strings.ReplaceAll(trimmed, `\`, "/")
	base := path.Base(normalized)
	if base == "" || base == "." || base == "/" || base == ".." {
		return ""
	}
	dot := strings.LastIndexByte(base, '.')
	if dot <= 0 || dot >= len(base)-1 {
		return ""
	}
	rawExt := strings.ToLower(base[dot:])
	if len(rawExt) < 2 || len(rawExt) > 9 {
		return ""
	}
	for i := 1; i < len(rawExt); i++ {
		c := rawExt[i]
		if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')) {
			return ""
		}
	}
	return rawExt
}

func safeExtensionFromMime(mimeType string) string {
	normalized := strings.ToLower(strings.TrimSpace(strings.Split(mimeType, ";")[0]))
	switch normalized {
	case "image/png":
		return ".png"
	case "image/jpeg", "image/jpg":
		return ".jpg"
	case "image/webp":
		return ".webp"
	case "image/gif":
		return ".gif"
	case "image/svg+xml":
		return ".svg"
	case "video/mp4":
		return ".mp4"
	case "video/webm":
		return ".webm"
	case "video/quicktime":
		return ".mov"
	case "audio/mpeg", "audio/mp3":
		return ".mp3"
	case "audio/wav", "audio/x-wav":
		return ".wav"
	case "audio/mp4", "audio/m4a", "audio/aac":
		return ".m4a"
	case "audio/ogg":
		return ".ogg"
	case "application/json":
		return ".json"
	case "application/pdf":
		return ".pdf"
	case "text/plain":
		return ".txt"
	default:
		return ".bin"
	}
}

func normalizeResourceKind(kind, mimeType string) string {
	trimmed := strings.ToLower(strings.TrimSpace(kind))
	switch trimmed {
	case "image", "video", "audio", "file", "document":
		return trimmed
	}
	mime := strings.ToLower(strings.TrimSpace(mimeType))
	switch {
	case strings.HasPrefix(mime, "image/"):
		return "image"
	case strings.HasPrefix(mime, "video/"):
		return "video"
	case strings.HasPrefix(mime, "audio/"):
		return "audio"
	default:
		return "file"
	}
}

type preparedLocalBlob struct {
	Resource model.Resource
	Ref      SyncResourceRef
}

func collectCanvasResourceIDs(payloadJSON string, drawings []model.CanvasDrawing, extraResourceIDs ...string) ([]string, error) {
	refs := map[string]struct{}{}
	if err := assets.CollectOwnedDocumentReferences(payloadJSON, refs); err != nil {
		return nil, fmt.Errorf("解析画布资源引用失败: %w", err)
	}
	for _, d := range drawings {
		if id := assets.ValidID(d.PreviewResourceID); id != "" {
			refs[id] = struct{}{}
		}
		if id := assets.ValidID(d.RenderResourceID); id != "" {
			refs[id] = struct{}{}
		}
		if strings.TrimSpace(d.SnapshotJSON) != "" {
			_ = assets.CollectOwnedDocumentReferences(d.SnapshotJSON, refs)
		}
	}
	for _, rawID := range extraResourceIDs {
		if id := assets.ValidID(rawID); id != "" {
			refs[id] = struct{}{}
		}
	}
	return assets.SortedIDs(refs), nil
}

func (s *Service) hashFileStoreKey(objectKey string) (string, int64, error) {
	f, err := s.fileStore.Open(objectKey)
	if err != nil {
		return "", 0, err
	}
	defer f.Close()
	hasher := sha256.New()
	n, err := io.Copy(hasher, f)
	if err != nil {
		return "", 0, err
	}
	return hex.EncodeToString(hasher.Sum(nil)), n, nil
}

func (s *Service) hashLocalResource(res model.Resource) (shaHex string, sizeBytes int64, cacheHit bool, err error) {
	if strings.TrimSpace(res.ObjectKey) == "" {
		return "", 0, false, fmt.Errorf("资源 %s 缺少本地路径", res.ID)
	}
	f, err := s.fileStore.Open(res.ObjectKey)
	if err != nil {
		return "", 0, false, err
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		return "", 0, false, err
	}
	if info.IsDir() {
		return "", 0, false, fmt.Errorf("资源 %s 指向目录", res.ID)
	}
	size := info.Size()
	mtime := info.ModTime().UnixNano()

	var cached model.CloudSyncBlobCache
	if err := s.db.Where("resource_id = ?", res.ID).First(&cached).Error; err == nil {
		if cached.ObjectKey == res.ObjectKey && cached.SizeBytes == size && cached.FileMtimeUnixNano == mtime && isValidSHA256Hex(cached.SHA256) {
			return cached.SHA256, size, true, nil
		}
	}

	hasher := sha256.New()
	if _, err := io.Copy(hasher, f); err != nil {
		return "", 0, false, fmt.Errorf("计算资源 %s 哈希失败: %w", res.ID, err)
	}
	digest := hex.EncodeToString(hasher.Sum(nil))
	now := time.Now().UTC()
	entry := model.CloudSyncBlobCache{
		ResourceID:        res.ID,
		ObjectKey:         res.ObjectKey,
		SHA256:            digest,
		SizeBytes:         size,
		FileMtimeUnixNano: mtime,
		UpdatedAt:         now,
	}
	_ = s.db.Clauses(clause.OnConflict{UpdateAll: true}).Create(&entry).Error
	return digest, size, false, nil
}

func (s *Service) prepareLocalResources(localUserID string, resourceIDs []string) ([]preparedLocalBlob, error) {
	if len(resourceIDs) == 0 {
		return nil, nil
	}
	var rows []model.Resource
	if err := s.db.Where("user_id = ? AND id IN ? AND status = ?", localUserID, resourceIDs, model.ResourceStatusReady).
		Order("id ASC").
		Find(&rows).Error; err != nil {
		return nil, fmt.Errorf("读取本地资源记录失败: %w", err)
	}
	prepared := make([]preparedLocalBlob, 0, len(rows))
	for _, res := range rows {
		if strings.TrimSpace(res.ObjectKey) == "" {
			continue
		}
		shaHex, size, _, err := s.hashLocalResource(res)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			return nil, err
		}
		// Skip 0-byte placeholder files cleanly (server rejects size_bytes <= 0).
		if size <= 0 {
			continue
		}
		mimeType := strings.TrimSpace(res.MimeType)
		if mimeType == "" {
			mimeType = "application/octet-stream"
		}
		prepared = append(prepared, preparedLocalBlob{
			Resource: res,
			Ref: SyncResourceRef{
				ResourceID: res.ID,
				SHA256:     shaHex,
				SizeBytes:  size,
				MimeType:   mimeType,
				Kind:       normalizeResourceKind(res.Kind, mimeType),
				Width:      res.Width,
				Height:     res.Height,
				DurationMs: res.DurationMs,
				ObjectKey:  filepath.ToSlash(res.ObjectKey),
			},
		})
	}
	return prepared, nil
}

func (s *Service) uploadMissingBlobs(ctx context.Context, cred Credential, prepared []preparedLocalBlob) (uploaded int, reused int, err error) {
	if len(prepared) == 0 {
		return 0, 0, nil
	}
	bySHA := make(map[string]preparedLocalBlob, len(prepared))
	order := make([]string, 0, len(prepared))
	var totalBytes int64
	for _, item := range prepared {
		if _, exists := bySHA[item.Ref.SHA256]; !exists {
			bySHA[item.Ref.SHA256] = item
			order = append(order, item.Ref.SHA256)
			totalBytes += item.Ref.SizeBytes
		}
	}
	run := s.progress.begin("push", len(order), totalBytes)
	defer run.end()

	concurrency := s.transferConcurrency()
	// Presign in small groups so a link is used soon after it is minted, even
	// when the connection is slow. Every group still keeps all workers busy.
	chunk := min(blobBatchSize, max(concurrency*2, 10))

	for start := 0; start < len(order); start += chunk {
		end := min(start+chunk, len(order))
		batchOrder := order[start:end]
		batch := make([]PresignUploadItem, 0, len(batchOrder))
		for _, sha := range batchOrder {
			p := bySHA[sha]
			batch = append(batch, PresignUploadItem{
				SHA256:    p.Ref.SHA256,
				SizeBytes: p.Ref.SizeBytes,
				MimeType:  p.Ref.MimeType,
			})
		}
		presigned, err := s.client.PresignUpload(ctx, cred, batch)
		if err != nil {
			return uploaded, reused, err
		}
		respBySHA := make(map[string]PresignUploadResultItem, len(presigned.Items))
		for _, item := range presigned.Items {
			sha := strings.ToLower(strings.TrimSpace(item.SHA256))
			if sha != "" {
				respBySHA[sha] = item
			}
		}
		type uploadJob struct {
			sha  string
			item PresignUploadResultItem
		}
		jobs := make([]uploadJob, 0, len(batchOrder))
		// Require complete coverage: every requested SHA must be accounted for.
		for _, sha := range batchOrder {
			item, ok := respBySHA[sha]
			if !ok {
				return uploaded, reused, kernel.NewAppError(
					http.StatusBadGateway,
					fmt.Sprintf("云端预签名响应缺少素材 %s，已中止上传", sha[:12]),
				)
			}
			if item.Exists {
				reused++
				run.blobDone(bySHA[sha].Ref.SizeBytes)
				continue
			}
			if strings.TrimSpace(item.UploadURL) == "" {
				return uploaded, reused, kernel.NewAppError(
					http.StatusBadGateway,
					fmt.Sprintf("云端未返回素材 %s 的上传地址，已中止上传", sha[:12]),
				)
			}
			jobs = append(jobs, uploadJob{sha: sha, item: item})
		}

		done := make([]bool, len(jobs))
		group, groupCtx := errgroup.WithContext(ctx)
		group.SetLimit(concurrency)
		for idx, job := range jobs {
			group.Go(func() error {
				localItem := bySHA[job.sha]
				var highWater int64
				if upErr := retryBlobTransfer(groupCtx, func(_ int) error {
					file, openErr := s.fileStore.Open(localItem.Resource.ObjectKey)
					if openErr != nil {
						return fmt.Errorf("打开本地素材 %s 失败: %w", localItem.Resource.ID, openErr)
					}
					defer file.Close()
					return s.client.UploadBlobProgress(groupCtx, job.item.UploadURL, job.item.Headers, file, localItem.Ref.SizeBytes, localItem.Ref.MimeType, newBlobAttemptProgress(run, &highWater))
				}); upErr != nil {
					return upErr
				}
				done[idx] = true
				run.blobDone(0)
				return nil
			})
		}
		waitErr := group.Wait()
		batchUploadedSHAs := make([]string, 0, len(jobs))
		for idx, job := range jobs {
			if done[idx] {
				uploaded++
				batchUploadedSHAs = append(batchUploadedSHAs, job.sha)
			}
		}
		if waitErr != nil {
			// End live progress before best-effort confirm so cancelling or
			// failing exits the active bar immediately without stomping a new run.
			run.end()
			if len(batchUploadedSHAs) > 0 {
				confirmCtx, cancel := context.WithTimeout(context.Background(), bestEffortConfirmTimeout)
				_ = s.confirmUploadedBatch(confirmCtx, cred, batchUploadedSHAs)
				cancel()
			}
			return uploaded, reused, waitErr
		}
		if confirmErr := s.confirmUploadedBatch(ctx, cred, batchUploadedSHAs); confirmErr != nil {
			return uploaded, reused, confirmErr
		}
	}
	return uploaded, reused, nil
}

func resolveDownloadURL(resp PresignDownloadResponse, sha string) string {
	if u := strings.TrimSpace(resp.URLs[sha]); u != "" {
		return u
	}
	for _, item := range resp.Items {
		if strings.EqualFold(strings.TrimSpace(item.SHA256), sha) {
			if u := strings.TrimSpace(item.DownloadURL); u != "" {
				return u
			}
			if u := strings.TrimSpace(item.URL); u != "" {
				return u
			}
		}
	}
	return ""
}

func (s *Service) ensureRemoteResourcesLocal(ctx context.Context, cred Credential, localUserID string, refs []SyncResourceRef) (downloaded int, reused int, err error) {
	if len(refs) == 0 {
		return 0, 0, nil
	}

	needDownloadBySHA := make(map[string][]SyncResourceRef)
	missingOrder := make([]string, 0)

	for _, rawRef := range refs {
		ref := rawRef
		ref.ResourceID = assets.ValidID(ref.ResourceID)
		ref.SHA256 = strings.ToLower(strings.TrimSpace(ref.SHA256))
		if ref.ResourceID == "" || !isValidSHA256Hex(ref.SHA256) {
			continue
		}

		var existing model.Resource
		if lookupErr := s.db.Where("user_id = ? AND id = ? AND status = ?", localUserID, ref.ResourceID, model.ResourceStatusReady).
			First(&existing).Error; lookupErr == nil {
			if existing.ObjectKey != "" && s.fileStore.Exists(existing.ObjectKey) == nil {
				if localSHA, _, _, hashErr := s.hashLocalResource(existing); hashErr == nil && localSHA == ref.SHA256 {
					reused++
					continue
				}
			}
		}

		if copied, copyErr := s.tryReuseLocalBlobBySHA(localUserID, ref); copyErr == nil && copied {
			reused++
			continue
		}

		if _, exists := needDownloadBySHA[ref.SHA256]; !exists {
			missingOrder = append(missingOrder, ref.SHA256)
		}
		needDownloadBySHA[ref.SHA256] = append(needDownloadBySHA[ref.SHA256], ref)
	}

	if len(missingOrder) == 0 {
		return 0, reused, nil
	}

	var totalBytes int64
	for _, sha := range missingOrder {
		totalBytes += needDownloadBySHA[sha][0].SizeBytes
	}
	run := s.progress.begin("pull", len(missingOrder), totalBytes)
	defer run.end()

	concurrency := s.transferConcurrency()
	chunk := min(blobBatchSize, max(concurrency*2, 10))
	var downloadedCount atomic.Int64
	for start := 0; start < len(missingOrder); start += chunk {
		end := min(start+chunk, len(missingOrder))
		batchSHAs := missingOrder[start:end]
		resp, err := s.client.PresignDownload(ctx, cred, batchSHAs)
		if err != nil {
			return int(downloadedCount.Load()), reused, err
		}
		if len(resp.Missing) > 0 {
			return int(downloadedCount.Load()), reused, kernel.NewAppError(
				http.StatusBadGateway,
				fmt.Sprintf("云端缺少 %d 个关联素材文件，无法完整拉取", len(resp.Missing)),
			)
		}
		urls := make(map[string]string, len(batchSHAs))
		for _, sha := range batchSHAs {
			dlURL := resolveDownloadURL(resp, sha)
			if dlURL == "" {
				return int(downloadedCount.Load()), reused, kernel.NewAppError(http.StatusBadGateway, "云端未返回素材下载地址")
			}
			urls[sha] = dlURL
		}
		group, groupCtx := errgroup.WithContext(ctx)
		group.SetLimit(concurrency)
		for _, sha := range batchSHAs {
			group.Go(func() error {
				var tempPath string
				var sizeBytes int64
				var highWater int64
				if dlErr := retryBlobTransfer(groupCtx, func(_ int) error {
					var err error
					tempPath, sizeBytes, err = s.client.DownloadBlobVerifiedProgress(groupCtx, urls[sha], sha, maxDownloadBlobBytes, s.tempDir, newBlobAttemptProgress(run, &highWater))
					return err
				}); dlErr != nil {
					return dlErr
				}
				defer os.Remove(tempPath)
				// Network transfer runs in parallel; local database writes stay one at a time.
				s.materializeMu.Lock()
				writeErr := s.materializeVerifiedBlob(localUserID, tempPath, sha, sizeBytes, needDownloadBySHA[sha])
				s.materializeMu.Unlock()
				if writeErr != nil {
					return writeErr
				}
				downloadedCount.Add(1)
				run.blobDone(0)
				return nil
			})
		}
		if err := group.Wait(); err != nil {
			return int(downloadedCount.Load()), reused, err
		}
	}
	return int(downloadedCount.Load()), reused, nil
}

func (s *Service) tryReuseLocalBlobBySHA(localUserID string, ref SyncResourceRef) (bool, error) {
	var cached model.CloudSyncBlobCache
	if err := s.db.Where("sha256 = ?", ref.SHA256).First(&cached).Error; err != nil {
		return false, err
	}
	if cached.ObjectKey == "" || s.fileStore.Exists(cached.ObjectKey) != nil {
		return false, os.ErrNotExist
	}
	actualSHA, sizeBytes, err := s.hashFileStoreKey(cached.ObjectKey)
	if err != nil || actualSHA != ref.SHA256 {
		return false, errors.New("cached blob digest mismatch")
	}
	targetKey, err := SafeSyncObjectKey(ref.SHA256, ref.MimeType, ref.ObjectKey)
	if err != nil {
		return false, err
	}
	needWrite := true
	if s.fileStore.Exists(targetKey) == nil {
		if existingSHA, _, err := s.hashFileStoreKey(targetKey); err == nil && existingSHA == ref.SHA256 {
			needWrite = false
		}
	}
	if needWrite {
		srcFile, err := s.fileStore.Open(cached.ObjectKey)
		if err != nil {
			return false, err
		}
		writeErr := s.fileStore.Write(targetKey, srcFile)
		_ = srcFile.Close()
		if writeErr != nil {
			return false, writeErr
		}
	}
	if err := s.upsertLocalSyncedResource(localUserID, ref, targetKey, sizeBytes); err != nil {
		return false, err
	}
	return true, nil
}

func (s *Service) materializeVerifiedBlob(localUserID, tempPath, sha string, sizeBytes int64, refs []SyncResourceRef) error {
	for _, ref := range refs {
		targetKey, err := SafeSyncObjectKey(sha, ref.MimeType, ref.ObjectKey)
		if err != nil {
			return err
		}
		// Verify digest of any pre-existing file at targetKey before skipping write.
		needWrite := true
		if s.fileStore.Exists(targetKey) == nil {
			if existingSHA, _, hashErr := s.hashFileStoreKey(targetKey); hashErr == nil && existingSHA == sha {
				needWrite = false
			}
		}
		if needWrite {
			f, err := os.Open(tempPath)
			if err != nil {
				return fmt.Errorf("读取已校验素材临时文件失败: %w", err)
			}
			writeErr := s.fileStore.Write(targetKey, f)
			_ = f.Close()
			if writeErr != nil {
				return fmt.Errorf("写入本地资源存储失败: %w", writeErr)
			}
		}
		if err := s.upsertLocalSyncedResource(localUserID, ref, targetKey, sizeBytes); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) upsertLocalSyncedResource(localUserID string, ref SyncResourceRef, targetKey string, sizeBytes int64) error {
	f, err := s.fileStore.Open(targetKey)
	if err != nil {
		return err
	}
	info, statErr := f.Stat()
	_ = f.Close()
	if statErr != nil {
		return statErr
	}
	now := time.Now().UTC()
	mimeType := strings.TrimSpace(ref.MimeType)
	if mimeType == "" {
		mimeType = "application/octet-stream"
	}
	res := model.Resource{
		ID:                ref.ResourceID,
		UserID:            localUserID,
		Kind:              normalizeResourceKind(ref.Kind, mimeType),
		Status:            model.ResourceStatusReady,
		Provider:          "local",
		ObjectKey:         targetKey,
		PublicURL:         assets.FileURL(ref.ResourceID),
		MimeType:          mimeType,
		Size:              sizeBytes,
		Width:             ref.Width,
		Height:            ref.Height,
		DurationMs:        ref.DurationMs,
		ETag:              ref.SHA256,
		PlaybackStatus:    model.PlaybackStatusNone,
		PlaybackObjectKey: "",
		PlaybackError:     "",
		CreatedAt:         now,
		UpdatedAt:         now,
	}
	return s.db.Transaction(func(tx *gorm.DB) error {
		var existing model.Resource
		if err := tx.Where("user_id = ? AND id = ?", localUserID, res.ID).First(&existing).Error; err == nil {
			if err := tx.Model(&model.Resource{}).
				Where("user_id = ? AND id = ?", localUserID, res.ID).
				Updates(map[string]any{
					"kind":                res.Kind,
					"status":              model.ResourceStatusReady,
					"provider":            "local",
					"object_key":          targetKey,
					"public_url":          res.PublicURL,
					"mime_type":           mimeType,
					"size":                sizeBytes,
					"width":               res.Width,
					"height":              res.Height,
					"duration_ms":         res.DurationMs,
					"etag":                ref.SHA256,
					"playback_status":     model.PlaybackStatusNone,
					"playback_object_key": "",
					"playback_error":      "",
					"error":               "",
					"updated_at":          now,
				}).Error; err != nil {
				return err
			}
		} else if errors.Is(err, gorm.ErrRecordNotFound) {
			if err := tx.Create(&res).Error; err != nil {
				return err
			}
		} else {
			return err
		}
		cache := model.CloudSyncBlobCache{
			ResourceID:        ref.ResourceID,
			ObjectKey:         targetKey,
			SHA256:            ref.SHA256,
			SizeBytes:         info.Size(),
			FileMtimeUnixNano: info.ModTime().UnixNano(),
			UpdatedAt:         now,
		}
		return tx.Clauses(clause.OnConflict{UpdateAll: true}).Create(&cache).Error
	})
}
