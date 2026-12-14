package storagecleanup

import (
	"net/http"
	"strings"

	"infinite-canvas/backend/internal/kernel"
)

const (
	CategoryUnusedResources   = "unused_resources"
	CategoryStaleExports      = "stale_exports"
	CategoryRegenerableCaches = "regenerable_caches"
	CategoryTempFiles         = "temp_files"

	ReasonCloudSyncInProgress        = "cloud_sync_in_progress"
	ReasonStorageMigrationInProgress = "storage_migration_in_progress"
	ReasonInvalidCleanupCategory     = "invalid_cleanup_category"
)

type categoryMeta struct {
	key             string
	label           string
	description     string
	defaultSelected bool
}

var orderedCategories = []categoryMeta{
	{
		key:             CategoryUnusedResources,
		label:           "未引用的媒体文件",
		description:     "已从所有项目、画布、素材库和对话中移除的图片、视频与音频文件",
		defaultSelected: true,
	},
	{
		key:             CategoryStaleExports,
		label:           "旧的工程与时间线压缩包",
		description:     "已删除画布留下的导出包，以及被新版导出替换的旧版工程压缩包",
		defaultSelected: true,
	},
	{
		key:             CategoryRegenerableCaches,
		label:           "缩略图与视频播放缓存",
		description:     "界面预览缩略图与视频兼容播放副本，清理后需要时会自动重新生成，不影响原文件",
		defaultSelected: true,
	},
	{
		key:             CategoryTempFiles,
		label:           "临时与残留文件",
		description:     "下载中断、上传中止或异常退出留下的临时文件与过旧更新缓存",
		defaultSelected: true,
	},
}

// CategorySummary describes reclaimable space for one user-selectable category.
type CategorySummary struct {
	Key             string `json:"key"`
	Label           string `json:"label"`
	Description     string `json:"description"`
	FileCount       int    `json:"fileCount"`
	Bytes           int64  `json:"bytes"`
	DefaultSelected bool   `json:"defaultSelected"`
}

// Preview is the read-only dry-run report returned by GET /api/storage/cleanup-preview.
type Preview struct {
	TotalWorkspaceBytes     int64             `json:"totalWorkspaceBytes"`
	DiskFreeBytes           uint64            `json:"diskFreeBytes"`
	ReclaimableBytes        int64             `json:"reclaimableBytes"`
	ActiveTransferBlocked   bool              `json:"activeTransferBlocked"`
	BlockReason             string            `json:"blockReason,omitempty"`
	ProtectionWindowMinutes int               `json:"protectionWindowMinutes"`
	AutoGCWindowHours       int               `json:"autoGcWindowHours"`
	ScannedAt               string            `json:"scannedAt"`
	Categories              []CategorySummary `json:"categories"`
}

// CleanupResult reports actual bytes/files removed plus a fresh post-cleanup preview.
type CleanupResult struct {
	FreedBytes   int64   `json:"freedBytes"`
	RemovedFiles int     `json:"removedFiles"`
	SkippedFiles int     `json:"skippedFiles"`
	Remaining    Preview `json:"remaining"`
}

// CategoryLabel returns the human-readable Chinese display label for a category key.
func CategoryLabel(key string) string {
	trimmed := strings.TrimSpace(key)
	for _, meta := range orderedCategories {
		if meta.key == trimmed {
			return meta.label
		}
	}
	return trimmed
}

// NormalizeCategories validates, deduplicates, and orders requested cleanup categories.
func NormalizeCategories(raw []string) ([]string, error) {
	if len(raw) == 0 {
		return nil, &kernel.AppError{
			Status:  http.StatusBadRequest,
			Code:    http.StatusBadRequest,
			Reason:  kernel.ErrorReason(ReasonInvalidCleanupCategory),
			Message: "请至少选择一项要清理的内容",
		}
	}
	selected := make(map[string]bool, len(raw))
	for _, item := range raw {
		key := strings.TrimSpace(item)
		valid := false
		for _, meta := range orderedCategories {
			if meta.key == key {
				valid = true
				break
			}
		}
		if !valid {
			return nil, &kernel.AppError{
				Status:  http.StatusBadRequest,
				Code:    http.StatusBadRequest,
				Reason:  kernel.ErrorReason(ReasonInvalidCleanupCategory),
				Message: "包含不支持的清理分类：" + key,
			}
		}
		selected[key] = true
	}
	out := make([]string, 0, len(selected))
	for _, meta := range orderedCategories {
		if selected[meta.key] {
			out = append(out, meta.key)
		}
	}
	return out, nil
}
