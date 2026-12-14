package operations

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"infinite-canvas/backend/internal/cloudsync"
)

// CloudSyncHost exposes the local desktop cloud-sync domain to the unified
// operations layer so built-in assistants and external MCP/CLI agents have the
// same read/write capabilities as the desktop UI.
type CloudSyncHost interface {
	StatusForSpace(ctx context.Context, localUserID, teamID string) (cloudsync.SyncStatus, error)
	ListCanvasesForSpace(ctx context.Context, localUserID, teamID string) ([]cloudsync.MergedCanvasItem, error)
	PushCanvas(ctx context.Context, localUserID, canvasID string, opts cloudsync.PushOptions) (cloudsync.PushResult, error)
	PullCanvas(ctx context.Context, localUserID, canvasID string, opts cloudsync.PullOptions) (cloudsync.PullResult, error)
	ListRevisionsForSpace(ctx context.Context, canvasID string, limit int, teamID string) ([]cloudsync.SyncRevisionSummary, error)
	RestoreRevisionForSpace(ctx context.Context, localUserID, canvasID string, rev int64, teamID string) (cloudsync.RestoreResult, error)
	DeleteCloudCanvasForSpace(ctx context.Context, localUserID, canvasID, teamID string) error
	PurgeTrashForSpace(ctx context.Context, localUserID, teamID string) (cloudsync.TrashPurgeResult, error)
	PreferencesStatus(ctx context.Context) (cloudsync.PreferencesSyncStatus, error)
	PushPreferences(ctx context.Context, force bool) (cloudsync.PreferencesSyncStatus, error)
	PullPreferences(ctx context.Context) (cloudsync.PreferencesSyncStatus, error)
}

// CloudSyncSpaceHost is optionally implemented by CloudSyncHost to read and switch
// the unified active workspace & official compute billing pool.
type CloudSyncSpaceHost interface {
	ActiveSpaceSummary() cloudsync.ActiveSpaceSummary
	SetActiveSpace(ctx context.Context, teamID string) (cloudsync.ActiveSpaceSummary, error)
}

func registerCloudSyncOps(r *Registry) {
	r.Register(Op{
		ID:              "workspace.cloud_sync.status",
		Category:        "workspace",
		Summary:         "查询画布云同步状态、账号连接、个人/团队空间列表、云存储与月下载流量配额、回收站数量及个人偏好同步状态",
		ReadOnly:        true,
		AssistantCanvas: true,
		NoTurnCanvas:    true,
		Scope:           ScopeWorkspaceRead,
		Params: json.RawMessage(`{
			"type": "object",
			"properties": {
				"teamId": {"type": "string", "description": "可选团队空间 ID；留空表示查询个人云空间"}
			},
			"additionalProperties": false
		}`),
		Handler: opWorkspaceCloudSyncStatus,
	})

	r.Register(Op{
		ID:              "workspace.cloud_sync.list",
		Category:        "workspace",
		Summary:         "列出个人空间或指定团队空间中的全部本地与云端画布同步状态（已同步、有本地改动、仅云端、未上传、已在其他空间同步）与所属项目分组",
		ReadOnly:        true,
		AssistantCanvas: true,
		NoTurnCanvas:    true,
		Scope:           ScopeWorkspaceRead,
		Params: json.RawMessage(`{
			"type": "object",
			"properties": {
				"teamId": {"type": "string", "description": "可选目标空间 ID；留空跟随当前生效空间，传 personal 强制查个人空间，传团队 ID 查指定团队空间"}
			},
			"additionalProperties": false
		}`),
		Handler: opWorkspaceCloudSyncList,
	})

	r.Register(Op{
		ID:              "workspace.cloud_sync.push",
		Category:        "workspace",
		Summary:         "将当前画布或指定画布（含引用原图/视频/音频、时间线与脱敏助手会话）上传到个人空间或指定团队空间；传 teamId 上传到团队空间时内置助手会先经用户确认",
		ReadOnly:        false,
		AssistantCanvas: true,
		NoTurnCanvas:    true,
		ReplaySafe:      true,
		Scope:           ScopeWorkspaceRead,
		Params: json.RawMessage(`{
			"type": "object",
			"properties": {
				"canvasId": {"type": "string", "description": "要上传的画布 ID；在画布对话中省略时默认上传当前画布"},
				"teamId": {"type": "string", "description": "可选目标空间 ID；留空跟随当前生效空间，传 personal 强制上传个人空间，传团队 ID 上传对应团队空间（上传到团队空间时内置助手需用户确认）"},
				"summary": {"type": "string", "description": "可选本次云端版本说明（如：完成第 1 集初剪）"},
				"autoResolve": {"type": "boolean", "description": "云端有更新时是否自动按节点合并并保留折叠冲突副本（默认 true）"}
			},
			"additionalProperties": false
		}`),
		Handler: opWorkspaceCloudSyncPush,
	})

	r.Register(Op{
		ID:              "workspace.cloud_sync.pull",
		Category:        "workspace",
		Summary:         "从个人空间或指定团队空间拉取云端画布及引用素材到本地（默认安全合并，不丢未上传改动；forceOverwrite=true 强制覆盖本地时内置助手需先经用户确认）",
		ReadOnly:        false,
		AssistantCanvas: true,
		NoTurnCanvas:    true,
		ReplaySafe:      true,
		Scope:           ScopeWorkspaceRead,
		Params: json.RawMessage(`{
			"type": "object",
			"properties": {
				"canvasId": {"type": "string", "description": "要拉取的画布 ID；在画布对话中省略时默认拉取当前画布"},
				"teamId": {"type": "string", "description": "可选目标空间 ID；留空跟随当前生效空间，传 personal 强制从个人空间拉取"},
				"forceOverwrite": {"type": "boolean", "description": "是否放弃本地未上传差异直接覆盖为云端最新版（默认 false；设为 true 需用户确认）"}
			},
			"additionalProperties": false
		}`),
		Handler: opWorkspaceCloudSyncPull,
	})

	r.Register(Op{
		ID:              "workspace.cloud_sync.revisions",
		Category:        "workspace",
		Summary:         "查看指定画布的云端历史版本列表（版本号、操作人、设备名、摘要与上传时间）",
		ReadOnly:        true,
		AssistantCanvas: true,
		NoTurnCanvas:    true,
		Scope:           ScopeWorkspaceRead,
		Params: json.RawMessage(`{
			"type": "object",
			"properties": {
				"canvasId": {"type": "string", "description": "目标画布 ID；在画布对话中省略时默认查当前画布"},
				"teamId": {"type": "string", "description": "可选目标空间 ID；留空跟随当前生效空间，传 personal 强制查个人空间"},
				"limit": {"type": "integer", "minimum": 1, "maximum": 100, "description": "返回条数上限（默认 20，最多 100）"}
			},
			"additionalProperties": false
		}`),
		Handler: opWorkspaceCloudSyncRevisions,
	})

	r.Register(Op{
		ID:              "workspace.cloud_sync.restore",
		Category:        "workspace",
		Summary:         "将画布安全恢复到指定的云端历史版本（先自动备份当前本机画布并发布为新的云端版本号，不删旧历史；内置助手调用需用户确认）",
		ReadOnly:        false,
		AssistantCanvas: true,
		NoTurnCanvas:    true,
		ReplaySafe:      false,
		Scope:           ScopeWorkspaceRead,
		Params: json.RawMessage(`{
			"type": "object",
			"properties": {
				"canvasId": {"type": "string", "description": "目标画布 ID；在画布对话中省略时默认恢复当前画布"},
				"revision": {"type": "integer", "minimum": 1, "description": "要恢复的目标云端版本号（正整数，如 2）"},
				"teamId": {"type": "string", "description": "可选目标空间 ID；留空跟随当前生效空间，传 personal 强制操作个人空间"}
			},
			"required": ["revision"],
			"additionalProperties": false
		}`),
		Handler: opWorkspaceCloudSyncRestore,
	})

	r.Register(Op{
		ID:              "workspace.cloud_sync.remove",
		Category:        "workspace",
		Summary:         "将画布从云端移除进入 1 天回收站（绝不删除本机画布和素材；内置助手调用需用户确认）",
		ReadOnly:        false,
		AssistantCanvas: true,
		NoTurnCanvas:    true,
		ReplaySafe:      false,
		Scope:           ScopeWorkspaceRead,
		Params: json.RawMessage(`{
			"type": "object",
			"properties": {
				"canvasId": {"type": "string", "description": "要移出云端的画布 ID；在画布对话中省略时默认当前画布"},
				"teamId": {"type": "string", "description": "可选目标空间 ID；留空跟随当前生效空间，传 personal 强制操作个人空间"}
			},
			"additionalProperties": false
		}`),
		Handler: opWorkspaceCloudSyncRemove,
	})

	r.Register(Op{
		ID:              "workspace.cloud_sync.purge_trash",
		Category:        "workspace",
		Summary:         "立即清空个人空间或团队空间的云端回收站释放存储空间（团队空间仅所有者与管理员可操作；内置助手调用需用户确认）",
		ReadOnly:        false,
		AssistantCanvas: true,
		NoTurnCanvas:    true,
		ReplaySafe:      false,
		Scope:           ScopeWorkspaceRead,
		Params: json.RawMessage(`{
			"type": "object",
			"properties": {
				"teamId": {"type": "string", "description": "可选目标空间 ID；留空跟随当前生效空间，传 personal 强制清空个人空间回收站"}
			},
			"additionalProperties": false
		}`),
		Handler: opWorkspaceCloudSyncPurgeTrash,
	})

	r.Register(Op{
		ID:              "workspace.cloud_sync.preferences",
		Category:        "workspace",
		Summary:         "同步个人安全偏好与助手指令（外观、画布交互偏好、AGENTS.md 与快捷指令，不含密钥和代理）；action=push 上传，action=pull 从云端拉回本机（pull 需用户确认）",
		ReadOnly:        false,
		AssistantCanvas: true,
		NoTurnCanvas:    true,
		ReplaySafe:      true,
		Scope:           ScopeWorkspaceRead,
		Params: json.RawMessage(`{
			"type": "object",
			"properties": {
				"action": {"type": "string", "enum": ["push", "pull"], "description": "push 上传本机偏好到云端；pull 从云端拉取覆盖本机偏好与 AGENTS.md（需用户确认）"},
				"force": {"type": "boolean", "description": "action=push 时是否覆盖云端较新偏好（默认 true）"}
			},
			"required": ["action"],
			"additionalProperties": false
		}`),
		Handler: opWorkspaceCloudSyncPreferences,
	})

	r.Register(Op{
		ID:              "workspace.cloud_sync.set_space",
		Category:        "workspace",
		Summary:         "切换当前工作空间与官方算力扣费池（个人空间或已加入的 Studio 团队空间）；切换后云同步默认空间与官方生成/助手/搜索扣费池联动变更，内置助手调用需用户确认",
		ReadOnly:        false,
		AssistantCanvas: true,
		NoTurnCanvas:    true,
		ReplaySafe:      true,
		Scope:           ScopeWorkspaceRead,
		Params: json.RawMessage(`{
			"type": "object",
			"properties": {
				"teamId": {"type": "string", "description": "目标团队空间 ID（如 team_xxx）；留空表示切回个人空间（消耗个人余额）"}
			},
			"additionalProperties": false
		}`),
		Handler: opWorkspaceCloudSyncSetSpace,
	})
}

type cloudSyncSpaceArgs struct {
	TeamID string `json:"teamId,omitempty"`
}

type cloudSyncPushArgs struct {
	CanvasID    string `json:"canvasId,omitempty"`
	TeamID      string `json:"teamId,omitempty"`
	Summary     string `json:"summary,omitempty"`
	AutoResolve *bool  `json:"autoResolve,omitempty"`
}

type cloudSyncPullArgs struct {
	CanvasID       string `json:"canvasId,omitempty"`
	TeamID         string `json:"teamId,omitempty"`
	ForceOverwrite bool   `json:"forceOverwrite,omitempty"`
}

type cloudSyncRevisionsArgs struct {
	CanvasID string `json:"canvasId,omitempty"`
	TeamID   string `json:"teamId,omitempty"`
	Limit    int    `json:"limit,omitempty"`
}

type cloudSyncRestoreArgs struct {
	CanvasID string `json:"canvasId,omitempty"`
	Revision int64  `json:"revision"`
	TeamID   string `json:"teamId,omitempty"`
}

type cloudSyncRemoveArgs struct {
	CanvasID string `json:"canvasId,omitempty"`
	TeamID   string `json:"teamId,omitempty"`
}

type cloudSyncPreferencesArgs struct {
	Action string `json:"action"`
	Force  *bool  `json:"force,omitempty"`
}

func resolveCloudSyncCanvasID(ctx *Context, explicit string) string {
	if trimmed := strings.TrimSpace(explicit); trimmed != "" {
		return trimmed
	}
	if ctx == nil {
		return ""
	}
	if trimmed := strings.TrimSpace(ctx.TurnCanvasID); trimmed != "" {
		return trimmed
	}
	if db := ctx.DB(); db != nil && strings.TrimSpace(ctx.TurnID) != "" {
		return strings.TrimSpace(lookupTurnCanvasID(db, ctx.UserID, ctx.TurnID))
	}
	return ""
}

func mapCloudSyncError(err error) error {
	if err == nil {
		return nil
	}
	var conflictErr *cloudsync.ConflictError
	if errors.As(err, &conflictErr) {
		return Conflict(cloudsync.ReasonRevisionConflict, conflictErr.Error(), map[string]any{
			"conflict": conflictErr.Info,
		})
	}
	return mapDomainError(err)
}

func resolveCloudSyncSpaceWithDefault(explicitTeamID, defaultTeamID string) string {
	trimmed := strings.TrimSpace(explicitTeamID)
	if strings.EqualFold(trimmed, "personal") {
		return ""
	}
	if trimmed != "" {
		return trimmed
	}
	return strings.TrimSpace(defaultTeamID)
}

func resolveActiveCloudSyncDefaultTeamID(ctx *Context) string {
	if ctx != nil && ctx.CloudSync != nil {
		if switcher, ok := ctx.CloudSync.(CloudSyncSpaceHost); ok {
			active := switcher.ActiveSpaceSummary()
			if strings.TrimSpace(active.ActiveTeamID) != "" && strings.TrimSpace(active.InvalidReason) == "" {
				return strings.TrimSpace(active.ActiveTeamID)
			}
		}
	}
	return ""
}

func resolveCloudSyncTargetTeamID(ctx *Context, explicitTeamID string) string {
	return resolveCloudSyncSpaceWithDefault(explicitTeamID, resolveActiveCloudSyncDefaultTeamID(ctx))
}

func opWorkspaceCloudSyncStatus(ctx *Context, raw json.RawMessage) (any, error) {
	if ctx.CloudSync == nil {
		return nil, Unsupported("cloud_sync_unavailable", "当前运行环境不支持画布云同步")
	}
	var args cloudSyncSpaceArgs
	if err := decodeParams(raw, &args); err != nil {
		return nil, err
	}
	status, err := ctx.CloudSync.StatusForSpace(ctx.Context, ctx.UserID, resolveCloudSyncTargetTeamID(ctx, args.TeamID))
	if err != nil {
		return nil, mapCloudSyncError(err)
	}
	out := map[string]any{
		"status": status,
	}
	if switcher, ok := ctx.CloudSync.(CloudSyncSpaceHost); ok {
		out["activeSpace"] = switcher.ActiveSpaceSummary()
	}
	if status.Connected && status.Enabled {
		if prefStatus, prefErr := ctx.CloudSync.PreferencesStatus(ctx.Context); prefErr == nil {
			out["preferences"] = prefStatus
		}
		out["notes"] = []string{
			"云同步已就绪且不扣减算力余额；可用 workspace.cloud_sync.list 查看画布同步状态，用 workspace.cloud_sync.push / pull 同步单张画布，用 workspace.cloud_sync.preferences 同步外观与 AGENTS.md 偏好，用 workspace.cloud_sync.set_space 切换个人/团队工作空间与算力扣费池。",
			"如需展示云同步弹窗、扫码升级会员或查看全部项目，可调用 canvas.ui.control(action=\"open_panel\", panel=\"cloud_sync\")；调节并发数用 workspace.settings.update(cloudSyncConcurrency=...)。",
		}
	} else if status.Connected {
		out["notes"] = []string{
			"当前账号已登录，但服务端暂未对当前环境开放云同步能力；请检查账号权限或联系管理员。",
		}
	} else {
		out["notes"] = []string{
			"画布云同步无需单独开关，登录 beeftv.cn 账号后即免费包含（Free 1 GB 空间 / 5 GB 月下载流量，不扣算力余额）。",
			"请先引导用户登录 beeftv.cn 账号，并可直接调用 canvas.ui.control(action=\"open_settings\", settingsSection=\"account\") 原地打开「设置 → 账号与余额」登录页。",
		}
	}
	return out, nil
}

func opWorkspaceCloudSyncList(ctx *Context, raw json.RawMessage) (any, error) {
	if ctx.CloudSync == nil {
		return nil, Unsupported("cloud_sync_unavailable", "当前运行环境不支持画布云同步")
	}
	var args cloudSyncSpaceArgs
	if err := decodeParams(raw, &args); err != nil {
		return nil, err
	}
	teamID := resolveCloudSyncTargetTeamID(ctx, args.TeamID)
	items, err := ctx.CloudSync.ListCanvasesForSpace(ctx.Context, ctx.UserID, teamID)
	if err != nil {
		return nil, mapCloudSyncError(err)
	}
	space := "personal"
	if teamID != "" {
		space = teamID
	}
	return map[string]any{
		"space": space,
		"count": len(items),
		"items": items,
	}, nil
}

func opWorkspaceCloudSyncPush(ctx *Context, raw json.RawMessage) (any, error) {
	if ctx.CloudSync == nil {
		return nil, Unsupported("cloud_sync_unavailable", "当前运行环境不支持画布云同步")
	}
	var args cloudSyncPushArgs
	if err := decodeParams(raw, &args); err != nil {
		return nil, err
	}
	canvasID := resolveCloudSyncCanvasID(ctx, args.CanvasID)
	if canvasID == "" {
		return nil, InvalidArg("invalid_params", "缺少要上传的 canvasId")
	}
	teamID := resolveCloudSyncTargetTeamID(ctx, args.TeamID)
	if teamID != "" {
		if err := requireAndConsumeEcosystemApproval(ctx, "workspace.cloud_sync.push", raw); err != nil {
			return nil, err
		}
	}
	autoResolve := true
	if args.AutoResolve != nil {
		autoResolve = *args.AutoResolve
	}
	result, err := ctx.CloudSync.PushCanvas(ctx.Context, ctx.UserID, canvasID, cloudsync.PushOptions{
		AutoResolve: autoResolve,
		Summary:     strings.TrimSpace(args.Summary),
		TeamID:      teamID,
	})
	if err != nil {
		return nil, mapCloudSyncError(err)
	}
	return result, nil
}

func opWorkspaceCloudSyncPull(ctx *Context, raw json.RawMessage) (any, error) {
	if ctx.CloudSync == nil {
		return nil, Unsupported("cloud_sync_unavailable", "当前运行环境不支持画布云同步")
	}
	var args cloudSyncPullArgs
	if err := decodeParams(raw, &args); err != nil {
		return nil, err
	}
	canvasID := resolveCloudSyncCanvasID(ctx, args.CanvasID)
	if canvasID == "" {
		return nil, InvalidArg("invalid_params", "缺少要拉取的 canvasId")
	}
	if args.ForceOverwrite {
		if err := requireAndConsumeEcosystemApproval(ctx, "workspace.cloud_sync.pull", raw); err != nil {
			return nil, err
		}
	}
	result, err := ctx.CloudSync.PullCanvas(ctx.Context, ctx.UserID, canvasID, cloudsync.PullOptions{
		ForceOverwrite: args.ForceOverwrite,
		TeamID:         resolveCloudSyncTargetTeamID(ctx, args.TeamID),
	})
	if err != nil {
		return nil, mapCloudSyncError(err)
	}
	return result, nil
}

func opWorkspaceCloudSyncRevisions(ctx *Context, raw json.RawMessage) (any, error) {
	if ctx.CloudSync == nil {
		return nil, Unsupported("cloud_sync_unavailable", "当前运行环境不支持画布云同步")
	}
	var args cloudSyncRevisionsArgs
	if err := decodeParams(raw, &args); err != nil {
		return nil, err
	}
	canvasID := resolveCloudSyncCanvasID(ctx, args.CanvasID)
	if canvasID == "" {
		return nil, InvalidArg("invalid_params", "缺少要查询历史版本的 canvasId")
	}
	limit := args.Limit
	if limit <= 0 {
		limit = 20
	}
	if limit > 100 {
		return nil, InvalidArg("invalid_params", "limit 不能超过 100")
	}
	items, err := ctx.CloudSync.ListRevisionsForSpace(ctx.Context, canvasID, limit, resolveCloudSyncTargetTeamID(ctx, args.TeamID))
	if err != nil {
		return nil, mapCloudSyncError(err)
	}
	return map[string]any{
		"canvasId": canvasID,
		"count":    len(items),
		"items":    items,
	}, nil
}

func opWorkspaceCloudSyncRestore(ctx *Context, raw json.RawMessage) (any, error) {
	if ctx.CloudSync == nil {
		return nil, Unsupported("cloud_sync_unavailable", "当前运行环境不支持画布云同步")
	}
	var args cloudSyncRestoreArgs
	if err := decodeParams(raw, &args); err != nil {
		return nil, err
	}
	canvasID := resolveCloudSyncCanvasID(ctx, args.CanvasID)
	if canvasID == "" {
		return nil, InvalidArg("invalid_params", "缺少要恢复的 canvasId")
	}
	if args.Revision <= 0 {
		return nil, InvalidArg("invalid_params", "revision 必须是正整数版本号")
	}
	if err := requireAndConsumeEcosystemApproval(ctx, "workspace.cloud_sync.restore", raw); err != nil {
		return nil, err
	}
	result, err := ctx.CloudSync.RestoreRevisionForSpace(ctx.Context, ctx.UserID, canvasID, args.Revision, resolveCloudSyncTargetTeamID(ctx, args.TeamID))
	if err != nil {
		return nil, mapCloudSyncError(err)
	}
	return result, nil
}

func opWorkspaceCloudSyncRemove(ctx *Context, raw json.RawMessage) (any, error) {
	if ctx.CloudSync == nil {
		return nil, Unsupported("cloud_sync_unavailable", "当前运行环境不支持画布云同步")
	}
	var args cloudSyncRemoveArgs
	if err := decodeParams(raw, &args); err != nil {
		return nil, err
	}
	canvasID := resolveCloudSyncCanvasID(ctx, args.CanvasID)
	if canvasID == "" {
		return nil, InvalidArg("invalid_params", "缺少要移出云端的 canvasId")
	}
	if err := requireAndConsumeEcosystemApproval(ctx, "workspace.cloud_sync.remove", raw); err != nil {
		return nil, err
	}
	if err := ctx.CloudSync.DeleteCloudCanvasForSpace(ctx.Context, ctx.UserID, canvasID, resolveCloudSyncTargetTeamID(ctx, args.TeamID)); err != nil {
		return nil, mapCloudSyncError(err)
	}
	return map[string]any{
		"removed":  true,
		"canvasId": canvasID,
		"note":     "已将画布移入云端回收站（保留 1 天后自动清理），本机画布与素材不受影响。",
	}, nil
}

func opWorkspaceCloudSyncPurgeTrash(ctx *Context, raw json.RawMessage) (any, error) {
	if ctx.CloudSync == nil {
		return nil, Unsupported("cloud_sync_unavailable", "当前运行环境不支持画布云同步")
	}
	var args cloudSyncSpaceArgs
	if err := decodeParams(raw, &args); err != nil {
		return nil, err
	}
	if err := requireAndConsumeEcosystemApproval(ctx, "workspace.cloud_sync.purge_trash", raw); err != nil {
		return nil, err
	}
	result, err := ctx.CloudSync.PurgeTrashForSpace(ctx.Context, ctx.UserID, resolveCloudSyncTargetTeamID(ctx, args.TeamID))
	if err != nil {
		return nil, mapCloudSyncError(err)
	}
	return result, nil
}

func opWorkspaceCloudSyncPreferences(ctx *Context, raw json.RawMessage) (any, error) {
	if ctx.CloudSync == nil {
		return nil, Unsupported("cloud_sync_unavailable", "当前运行环境不支持画布云同步")
	}
	var args cloudSyncPreferencesArgs
	if err := decodeParams(raw, &args); err != nil {
		return nil, err
	}
	action := strings.ToLower(strings.TrimSpace(args.Action))
	switch action {
	case "push":
		force := true
		if args.Force != nil {
			force = *args.Force
		}
		status, err := ctx.CloudSync.PushPreferences(ctx.Context, force)
		if err != nil {
			return nil, mapCloudSyncError(err)
		}
		return status, nil
	case "pull":
		if err := requireAndConsumeEcosystemApproval(ctx, "workspace.cloud_sync.preferences", raw); err != nil {
			return nil, err
		}
		status, err := ctx.CloudSync.PullPreferences(ctx.Context)
		if err != nil {
			return nil, mapCloudSyncError(err)
		}
		return status, nil
	default:
		return nil, InvalidArg("invalid_params", "action 必须是 push 或 pull")
	}
}

func opWorkspaceCloudSyncSetSpace(ctx *Context, raw json.RawMessage) (any, error) {
	if ctx.CloudSync == nil {
		return nil, Unsupported("cloud_sync_unavailable", "当前运行环境不支持画布云同步")
	}
	switcher, ok := ctx.CloudSync.(CloudSyncSpaceHost)
	if !ok {
		return nil, Unsupported("cloud_sync_space_switch_unavailable", "当前运行环境不支持切换工作空间与算力余额池")
	}
	var args cloudSyncSpaceArgs
	if err := decodeParams(raw, &args); err != nil {
		return nil, err
	}
	if err := requireAndConsumeEcosystemApproval(ctx, "workspace.cloud_sync.set_space", raw); err != nil {
		return nil, err
	}
	targetTeamID := strings.TrimSpace(args.TeamID)
	if strings.EqualFold(targetTeamID, "personal") {
		targetTeamID = ""
	}
	res, err := switcher.SetActiveSpace(ctx.Context, targetTeamID)
	if err != nil {
		return nil, mapCloudSyncError(err)
	}
	return map[string]any{
		"activeSpace": res,
	}, nil
}

func cloudSyncOpRequiresApproval(opName string, rawParams json.RawMessage, defaultTeamID string) bool {
	switch strings.TrimSpace(opName) {
	case "workspace.cloud_sync.restore", "workspace.cloud_sync.remove", "workspace.cloud_sync.purge_trash", "workspace.cloud_sync.set_space":
		return true
	case "workspace.cloud_sync.push":
		var args cloudSyncPushArgs
		if err := decodeParams(rawParams, &args); err != nil {
			// Fail closed so malformed/unknown params route through ComputeEcosystemApprovalDigest -> deny.
			return true
		}
		return resolveCloudSyncSpaceWithDefault(args.TeamID, defaultTeamID) != ""
	case "workspace.cloud_sync.pull":
		var args cloudSyncPullArgs
		if err := decodeParams(rawParams, &args); err != nil {
			return true
		}
		return args.ForceOverwrite
	case "workspace.cloud_sync.preferences":
		var args cloudSyncPreferencesArgs
		if err := decodeParams(rawParams, &args); err != nil {
			return true
		}
		action := strings.ToLower(strings.TrimSpace(args.Action))
		return action != "push"
	default:
		return false
	}
}

func buildCloudSyncApprovalDigest(opName, canvasID string, rawParams json.RawMessage, defaultTeamID string) (digest string, kind string, summary string, err error) {
	sessionCanvasID := strings.TrimSpace(canvasID)
	resolveTargetCanvas := func(explicit string) string {
		if trimmed := strings.TrimSpace(explicit); trimmed != "" {
			return trimmed
		}
		return sessionCanvasID
	}
	targetCanvasSuffix := func(targetCanvas string) string {
		if targetCanvas != "" && targetCanvas != sessionCanvasID {
			return "（目标画布 " + compactSummaryValue(targetCanvas, 48) + "）"
		}
		return ""
	}
	spaceLabel := func(teamID string) string {
		trimmed := strings.TrimSpace(teamID)
		if trimmed == "" {
			return "个人空间"
		}
		return "团队空间 " + compactSummaryValue(trimmed, 48)
	}

	switch strings.TrimSpace(opName) {
	case "workspace.cloud_sync.push":
		var args cloudSyncPushArgs
		if err := decodeParams(rawParams, &args); err != nil {
			return "", "", "", err
		}
		targetCanvas := resolveTargetCanvas(args.CanvasID)
		if targetCanvas == "" {
			return "", "", "", InvalidArg("invalid_params", "缺少要上传的 canvasId")
		}
		teamID := resolveCloudSyncSpaceWithDefault(args.TeamID, defaultTeamID)
		autoResolve := true
		if args.AutoResolve != nil {
			autoResolve = *args.AutoResolve
		}
		norm := map[string]any{
			"canvasId":    targetCanvas,
			"teamId":      teamID,
			"summary":     strings.TrimSpace(args.Summary),
			"autoResolve": autoResolve,
		}
		summary = fmt.Sprintf("将画布上传到%s%s（团队成员可见）", spaceLabel(teamID), targetCanvasSuffix(targetCanvas))
		return ComputeApprovalTargetDigest(opName, canvasID, nil, norm), ApprovalKindWorkspaceConfig, summary, nil

	case "workspace.cloud_sync.pull":
		var args cloudSyncPullArgs
		if err := decodeParams(rawParams, &args); err != nil {
			return "", "", "", err
		}
		targetCanvas := resolveTargetCanvas(args.CanvasID)
		if targetCanvas == "" {
			return "", "", "", InvalidArg("invalid_params", "缺少要拉取的 canvasId")
		}
		teamID := resolveCloudSyncSpaceWithDefault(args.TeamID, defaultTeamID)
		norm := map[string]any{
			"canvasId":       targetCanvas,
			"teamId":         teamID,
			"forceOverwrite": args.ForceOverwrite,
		}
		summary = fmt.Sprintf("从%s强制拉取覆盖本地画布%s（将放弃本地未上传改动）", spaceLabel(teamID), targetCanvasSuffix(targetCanvas))
		return ComputeApprovalTargetDigest(opName, canvasID, nil, norm), ApprovalKindWorkspaceConfig, summary, nil

	case "workspace.cloud_sync.restore":
		var args cloudSyncRestoreArgs
		if err := decodeParams(rawParams, &args); err != nil {
			return "", "", "", err
		}
		targetCanvas := resolveTargetCanvas(args.CanvasID)
		if targetCanvas == "" || args.Revision <= 0 {
			return "", "", "", InvalidArg("invalid_params", "恢复云端历史版本需提供有效 canvasId 与正整数 revision")
		}
		teamID := resolveCloudSyncSpaceWithDefault(args.TeamID, defaultTeamID)
		norm := map[string]any{
			"canvasId": targetCanvas,
			"revision": args.Revision,
			"teamId":   teamID,
		}
		summary = fmt.Sprintf("将画布恢复到%s历史版本 v%d%s（先备份本机并发布新版本）", spaceLabel(teamID), args.Revision, targetCanvasSuffix(targetCanvas))
		return ComputeApprovalTargetDigest(opName, canvasID, nil, norm), ApprovalKindWorkspaceConfig, summary, nil

	case "workspace.cloud_sync.remove":
		var args cloudSyncRemoveArgs
		if err := decodeParams(rawParams, &args); err != nil {
			return "", "", "", err
		}
		targetCanvas := resolveTargetCanvas(args.CanvasID)
		if targetCanvas == "" {
			return "", "", "", InvalidArg("invalid_params", "缺少要移出云端的 canvasId")
		}
		teamID := resolveCloudSyncSpaceWithDefault(args.TeamID, defaultTeamID)
		norm := map[string]any{
			"canvasId": targetCanvas,
			"teamId":   teamID,
		}
		summary = fmt.Sprintf("将画布从%s移入 1 天回收站%s（不删除本机文件）", spaceLabel(teamID), targetCanvasSuffix(targetCanvas))
		return ComputeApprovalTargetDigest(opName, canvasID, nil, norm), ApprovalKindWorkspaceConfig, summary, nil

	case "workspace.cloud_sync.purge_trash":
		var args cloudSyncSpaceArgs
		if err := decodeParams(rawParams, &args); err != nil {
			return "", "", "", err
		}
		teamID := resolveCloudSyncSpaceWithDefault(args.TeamID, defaultTeamID)
		norm := map[string]any{
			"teamId": teamID,
		}
		summary = fmt.Sprintf("立即清空%s云端回收站释放空间", spaceLabel(teamID))
		return ComputeApprovalTargetDigest(opName, canvasID, nil, norm), ApprovalKindWorkspaceConfig, summary, nil

	case "workspace.cloud_sync.preferences":
		var args cloudSyncPreferencesArgs
		if err := decodeParams(rawParams, &args); err != nil {
			return "", "", "", err
		}
		action := strings.ToLower(strings.TrimSpace(args.Action))
		if action != "push" && action != "pull" {
			return "", "", "", InvalidArg("invalid_params", "action 必须是 push 或 pull")
		}
		norm := map[string]any{
			"action": action,
		}
		summary = "从云端拉取并覆盖本机外观、画布偏好、AGENTS.md 与快捷指令"
		return ComputeApprovalTargetDigest(opName, canvasID, nil, norm), ApprovalKindWorkspaceConfig, summary, nil

	case "workspace.cloud_sync.set_space":
		var args cloudSyncSpaceArgs
		if err := decodeParams(rawParams, &args); err != nil {
			return "", "", "", err
		}
		teamID := strings.TrimSpace(args.TeamID)
		if strings.EqualFold(teamID, "personal") {
			teamID = ""
		}
		norm := map[string]any{
			"teamId": teamID,
		}
		if teamID == "" {
			summary = "将当前工作空间与官方算力扣费池切回个人空间（后续消耗个人余额）"
		} else {
			summary = fmt.Sprintf("将当前工作空间与官方算力扣费池切换到%s（后续官方生成消耗团队共享池）", spaceLabel(teamID))
		}
		return ComputeApprovalTargetDigest(opName, canvasID, nil, norm), ApprovalKindWorkspaceConfig, summary, nil

	default:
		return "", "", "", InvalidArg("unsupported_approval_op", "不支持的云同步审批操作："+opName)
	}
}
