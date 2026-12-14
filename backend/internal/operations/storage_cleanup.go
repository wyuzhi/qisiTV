package operations

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"infinite-canvas/backend/internal/storagecleanup"
)

// StorageCleanupHost exposes the local workspace storage inspection and cleanup
// domain to the unified operations layer (built-in assistant & external MCP/CLI).
type StorageCleanupHost interface {
	Preview(ctx context.Context, userID string) (storagecleanup.Preview, error)
	Cleanup(ctx context.Context, userID string, categories []string) (storagecleanup.CleanupResult, error)
}

func registerStorageCleanupOps(r *Registry) {
	r.Register(Op{
		ID:              "workspace.storage.inspect",
		Category:        "workspace",
		Summary:         "只读扫描本机工作区存储占用与可清理空间（按未引用的媒体文件、旧的工程与时间线压缩包、缩略图与视频播放缓存、临时与残留文件四类统计件数与体积）",
		ReadOnly:        true,
		AssistantCanvas: true,
		NoTurnCanvas:    true,
		Scope:           ScopeWorkspaceRead,
		Params: json.RawMessage(`{
			"type": "object",
			"properties": {},
			"additionalProperties": false
		}`),
		Handler: opWorkspaceStorageInspect,
	})

	r.Register(Op{
		ID:              "workspace.storage.cleanup",
		Category:        "workspace",
		Summary:         "按指定分类清理本机工作区可释放文件（仅清理未引用的媒体、旧导出压缩包、可重建缓存或临时残留，绝不删除正在使用的项目、画布、素材或对话；内置助手调用需经用户确认）",
		ReadOnly:        false,
		AssistantCanvas: true,
		NoTurnCanvas:    true,
		ReplaySafe:      false,
		Scope:           ScopeWorkspaceRead,
		Params: json.RawMessage(`{
			"type": "object",
			"properties": {
				"categories": {
					"type": "array",
					"minItems": 1,
					"items": {
						"type": "string",
						"enum": ["unused_resources", "stale_exports", "regenerable_caches", "temp_files"]
					},
					"description": "要清理的分类列表（至少选一项）：unused_resources（未引用的媒体文件）、stale_exports（旧的工程与时间线压缩包）、regenerable_caches（缩略图与视频播放缓存）、temp_files（临时与残留文件）"
				}
			},
			"required": ["categories"],
			"additionalProperties": false
		}`),
		Handler: opWorkspaceStorageCleanup,
	})
}

type storageCleanupArgs struct {
	Categories []string `json:"categories"`
}

func opWorkspaceStorageInspect(ctx *Context, _ json.RawMessage) (any, error) {
	if ctx.StorageCleanup == nil {
		return nil, Unsupported("storage_cleanup_unavailable", "当前运行环境不支持本地存储清理扫描")
	}
	preview, err := ctx.StorageCleanup.Preview(ctx.Context, ctx.UserID)
	if err != nil {
		return nil, mapDomainError(err)
	}
	return map[string]any{
		"preview": preview,
		"notes": []string{
			"本次扫描为纯只读预估，不会删除任何文件；所有仍在项目、画布、素材库、创作对话、助手附件或历史版本中的媒体都会被保留。",
			"如需按分类清理，可调用 workspace.storage.cleanup(categories=[...])（内置助手会先弹出确认卡经用户批准）；也可调用 canvas.ui.control(action=\"open_settings\", settingsSection=\"storage\") 打开「设置 → 存储与缓存」。",
		},
	}, nil
}

func opWorkspaceStorageCleanup(ctx *Context, raw json.RawMessage) (any, error) {
	if ctx.StorageCleanup == nil {
		return nil, Unsupported("storage_cleanup_unavailable", "当前运行环境不支持本地存储清理")
	}
	var args storageCleanupArgs
	if err := decodeParams(raw, &args); err != nil {
		return nil, err
	}
	categories, err := storagecleanup.NormalizeCategories(args.Categories)
	if err != nil {
		return nil, mapDomainError(err)
	}
	if err := requireAndConsumeEcosystemApproval(ctx, "workspace.storage.cleanup", raw); err != nil {
		return nil, err
	}
	result, err := ctx.StorageCleanup.Cleanup(ctx.Context, ctx.UserID, categories)
	if err != nil {
		return nil, mapDomainError(err)
	}
	return result, nil
}

func buildStorageCleanupApprovalDigest(canvasID string, rawParams json.RawMessage) (digest string, kind string, summary string, err error) {
	var args storageCleanupArgs
	if err := decodeParams(rawParams, &args); err != nil {
		return "", "", "", err
	}
	categories, err := storagecleanup.NormalizeCategories(args.Categories)
	if err != nil {
		return "", "", "", mapDomainError(err)
	}
	labels := make([]string, 0, len(categories))
	for _, key := range categories {
		labels = append(labels, storagecleanup.CategoryLabel(key))
	}
	norm := map[string]any{
		"categories": categories,
	}
	summary = fmt.Sprintf("清理本地工作区可释放空间（%s）", strings.Join(labels, "、"))
	return ComputeApprovalTargetDigest("workspace.storage.cleanup", canvasID, nil, norm), ApprovalKindWorkspaceConfig, summary, nil
}
