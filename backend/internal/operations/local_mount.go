package operations

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"infinite-canvas/backend/internal/kernel"
	"infinite-canvas/backend/internal/localmount"
)

// LocalMountHost supplies read-only local/NAS folder browsing and lazy
// deduplicated materialization into canonical local Resources.
type LocalMountHost interface {
	ListMounts(ctx context.Context, userID string) ([]localmount.MountView, error)
	ListItems(ctx context.Context, userID, mountID string, req localmount.ListItemsRequest) (localmount.ListItemsResult, error)
	MaterializeItem(ctx context.Context, userID, mountID, itemID string, opts localmount.MaterializeOptions) (*localmount.MaterializeResult, error)
}

func mapLocalMountError(err error) error {
	if err == nil {
		return nil
	}
	var appErr *kernel.AppError
	if errors.As(err, &appErr) && appErr != nil {
		code := CodeInternal
		switch appErr.Status {
		case http.StatusBadRequest, http.StatusUnprocessableEntity:
			code = CodeInvalidArgument
		case http.StatusForbidden:
			code = CodePermissionDenied
		case http.StatusNotFound:
			code = CodeNotFound
		case http.StatusConflict:
			code = CodeConflict
		case http.StatusServiceUnavailable, http.StatusPreconditionFailed:
			code = CodePreconditionFailed
		}
		return newError(code, string(appErr.Reason), appErr.Message, appErr.Details)
	}
	return mapDomainError(err)
}

func registerLocalMountOps(r *Registry) {
	r.Register(Op{
		ID:              "localmount.list",
		Category:        "library",
		Summary:         "列出已挂载的本地文件夹与 NAS 目录及在线状态",
		ReadOnly:        true,
		AssistantCanvas: true,
		Scope:           ScopeWorkspaceRead,
		Params:          json.RawMessage(`{"type":"object","properties":{},"additionalProperties":false}`),
		Handler: func(ctx *Context, _ json.RawMessage) (any, error) {
			if ctx.LocalMount == nil {
				return nil, Unsupported("local_mount_unavailable", "当前工作区未启用本地目录挂载")
			}
			mounts, err := ctx.LocalMount.ListMounts(ctx.Context, ctx.UserID)
			if err != nil {
				return nil, mapLocalMountError(err)
			}
			return map[string]any{"mounts": mounts}, nil
		},
	})

	r.Register(Op{
		ID:              "localmount.items",
		Category:        "library",
		Summary:         "按目录、类型与关键词分页检索已挂载本地目录中的音视频和图片",
		ReadOnly:        true,
		AssistantCanvas: true,
		Scope:           ScopeWorkspaceRead,
		Params: json.RawMessage(`{
			"type": "object",
			"properties": {
				"mountId": {"type": "string", "description": "挂载目录 ID"},
				"folder": {"type": "string", "description": "子目录相对路径（留空查全部）"},
				"kind": {"type": "string", "enum": ["image", "video", "audio"], "description": "媒体类型筛选"},
				"query": {"type": "string", "description": "文件名关键词"},
				"sort": {"type": "string", "enum": ["mtime_desc", "name_asc", "size_desc"]},
				"page": {"type": "integer", "minimum": 1},
				"pageSize": {"type": "integer", "minimum": 1, "maximum": 120}
			},
			"required": ["mountId"],
			"additionalProperties": false
		}`),
		Handler: func(ctx *Context, raw json.RawMessage) (any, error) {
			if ctx.LocalMount == nil {
				return nil, Unsupported("local_mount_unavailable", "当前工作区未启用本地目录挂载")
			}
			var args struct {
				MountID  string `json:"mountId"`
				Folder   string `json:"folder"`
				Kind     string `json:"kind"`
				Query    string `json:"query"`
				Sort     string `json:"sort"`
				Page     int    `json:"page"`
				PageSize int    `json:"pageSize"`
			}
			if err := decodeParams(raw, &args); err != nil {
				return nil, err
			}
			if strings.TrimSpace(args.MountID) == "" {
				return nil, InvalidArg("invalid_params", "mountId 必填")
			}
			res, err := ctx.LocalMount.ListItems(ctx.Context, ctx.UserID, args.MountID, localmount.ListItemsRequest{
				Page:     args.Page,
				PageSize: args.PageSize,
				Folder:   args.Folder,
				Kind:     args.Kind,
				Query:    args.Query,
				Sort:     args.Sort,
			})
			if err != nil {
				return nil, mapLocalMountError(err)
			}
			return res, nil
		},
	})

	r.Register(Op{
		ID:              "localmount.materialize",
		Category:        "library",
		Summary:         "按需将已挂载目录中的指定条目去重入库为标准本地资源 resource:<id>",
		ReadOnly:        false,
		ReplaySafe:      true,
		AssistantCanvas: true,
		NoTurnCanvas:    true,
		Scope:           ScopeCanvas,
		Params: json.RawMessage(`{
			"type": "object",
			"properties": {
				"mountId": {"type": "string", "description": "挂载目录 ID"},
				"itemId": {"type": "string", "description": "条目 ID（由 localmount.items 返回）"},
				"addToLibrary": {"type": "boolean", "description": "是否同时加入个人资产库"}
			},
			"required": ["mountId", "itemId"],
			"additionalProperties": false
		}`),
		Handler: func(ctx *Context, raw json.RawMessage) (any, error) {
			if ctx.LocalMount == nil {
				return nil, Unsupported("local_mount_unavailable", "当前工作区未启用本地目录挂载")
			}
			var args struct {
				MountID      string `json:"mountId"`
				ItemID       string `json:"itemId"`
				AddToLibrary bool   `json:"addToLibrary"`
			}
			if err := decodeParams(raw, &args); err != nil {
				return nil, err
			}
			if strings.TrimSpace(args.MountID) == "" || strings.TrimSpace(args.ItemID) == "" {
				return nil, InvalidArg("invalid_params", "mountId 和 itemId 必填")
			}
			res, err := ctx.LocalMount.MaterializeItem(ctx.Context, ctx.UserID, args.MountID, args.ItemID, localmount.MaterializeOptions{
				AddToLibrary: args.AddToLibrary,
			})
			if err != nil {
				return nil, mapLocalMountError(err)
			}
			return res, nil
		},
	})
}
