package operations

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"

	"infinite-canvas/backend/internal/transcription"
	"infinite-canvas/backend/internal/workspacesettings"
)

// WorkspaceSettingsHost provides unified read/write access to all local
// workspace preferences and backend-managed settings.
type WorkspaceSettingsHost interface {
	GetWorkspaceSettings(ctx context.Context) (workspacesettings.FullSnapshot, error)
	UpdateWorkspaceSettings(ctx context.Context, actorID string, update workspacesettings.FullUpdate) (workspacesettings.FullSnapshot, error)
}

func registerWorkspaceSettingsOps(r *Registry) {
	r.Register(Op{
		ID:              "workspace.settings.get",
		Category:        "workspace",
		Summary:         "读取当前工作区全部可用设置（自动下载与目录、自动下载客户端更新、关闭主窗口行为、视频默认声音、外观主题、完成提示音开关/样式/音量、同时生成任务数、云同步并发数、画布交互偏好、本地 Whisper 字幕服务、默认模型、单画布容量上限、网络代理与联网搜索摘要，不含任何密钥）",
		ReadOnly:        true,
		AssistantCanvas: true,
		NoTurnCanvas:    true,
		Scope:           ScopeWorkspaceRead,
		Params: json.RawMessage(`{
			"type": "object",
			"properties": {},
			"additionalProperties": false
		}`),
		Handler: opWorkspaceSettingsGet,
	})

	r.Register(Op{
		ID:              "workspace.settings.update",
		Category:        "workspace",
		Summary:         "修改当前工作区设置：支持开启/关闭自动下载、桌面端后台自动下载更新、设置关闭主窗口行为（最小化到后台/托盘或直接退出）、设置视频默认声音、切换外观主题、完成提示音开关/样式/音量、同时生成任务数、云同步并发数、画布偏好、本地 Whisper 字幕服务、单画布容量上限、默认模型；内置助手修改自定义自动下载目录、网络代理模式或非空本地 Whisper 地址时需用户确认",
		ReadOnly:        false,
		AssistantCanvas: true,
		NoTurnCanvas:    true,
		ReplaySafe:      true,
		Scope:           ScopeWorkspaceRead,
		Params: json.RawMessage(`{
			"type": "object",
			"properties": {
				"theme": {"type": "string", "enum": ["dark", "light", "system"], "description": "外观主题：dark 深色、light 浅色、system 跟随系统"},
				"taskCompletionSound": {"type": "boolean", "description": "画布任务与内置助手完成提示音开关"},
				"taskCompletionSoundPreset": {"type": "string", "enum": ["chime", "glass", "marimba", "chord", "bubble", "bell"], "description": "任务完成提示音样式：chime 清脆双音、glass 水晶铃声、marimba 木琴三连、chord 暖调和弦、bubble 水滴气泡、bell 风铃轻响"},
				"taskCompletionSoundVolume": {"type": "integer", "minimum": 0, "maximum": 100, "description": "完成提示音音量（0-100，默认 80；0 为静音）"},
				"taskWorkerConcurrency": {"type": "integer", "minimum": 1, "maximum": 100, "description": "本机同时运行的生成任务上限（1-100，默认 24；修改后立即生效，无需重启）"},
				"cloudSyncConcurrency": {"type": "integer", "minimum": 1, "maximum": 12, "description": "云同步素材上传与下载的同时传输文件数（1-12，默认 6；修改后立即生效，无需重启）"},
				"videoDefaultAudio": {"type": "string", "enum": ["model", "on", "off"], "description": "视频默认声音：on 始终开启、off 始终关闭、model 跟随模型默认与记忆"},
				"autoDownloadEnabled": {"type": "boolean", "description": "生成完成后自动按项目保存图片、视频和音频到本地"},
				"autoDownloadDirectory": {"type": "string", "description": "自定义自动下载文件夹绝对路径（支持 ~ 开头）；传空字符串恢复默认 Downloads/BeefTV；设为非空自定义路径需用户确认"},
				"autoDownloadUpdates": {"type": "boolean", "description": "桌面端发现新版本时在后台静默下载更新包并在就绪后提示重启更新（默认 true）"},
				"closeWindowBehavior": {"type": "string", "enum": ["tray", "quit"], "description": "桌面端点击主窗口关闭按钮时的行为：tray 最小化到托盘/保留后台运行（默认）、quit 直接退出应用"},
				"canvasMinimap": {"type": "boolean", "description": "画布小地图开关"},
				"canvasSnapToGrid": {"type": "boolean", "description": "画布网格吸附开关"},
				"canvasShowConnections": {"type": "boolean", "description": "画布连线显示开关"},
				"canvasWheelBehavior": {"type": "string", "enum": ["auto", "zoom", "pan"], "description": "画布滚轮行为：auto 自动、zoom 缩放、pan 平移"},
				"canvasAgentFollow": {"type": "boolean", "description": "助手操作画布时自动跟随镜头开关"},
				"canvasMediaPerformance": {"type": "string", "enum": ["auto", "quality", "performance"], "description": "画布媒体渲染模式：auto 自动、quality 画质优先、performance 性能优先"},
				"localWhisperBaseUrl": {"type": "string", "description": "本地 whisper.cpp 字幕转写服务地址（仅限本机或局域网 http/https，如 http://127.0.0.1:8178；传空字符串清空，修改需用户确认）"},
				"canvasDocumentLimitMB": {"type": "integer", "minimum": 0, "maximum": 512, "description": "单画布容量上限（MB），0 表示不限制"},
				"networkProxyMode": {"type": "string", "enum": ["system", "direct"], "description": "网络代理模式：system 跟随系统、direct 直连（修改需用户确认）"},
				"defaultModels": {
					"type": "object",
					"description": "默认模型配置（必须是已启用渠道中的有效模型 ID）",
					"properties": {
						"textModel": {"type": "string"},
						"imageModel": {"type": "string"},
						"videoModel": {"type": "string"},
						"audioModel": {"type": "string"},
						"assistantModel": {"type": "string"},
						"mediaReviewModel": {"type": "string"}
					},
					"additionalProperties": false
				}
			},
			"additionalProperties": false
		}`),
		Handler: opWorkspaceSettingsUpdate,
	})
}

func opWorkspaceSettingsGet(ctx *Context, _ json.RawMessage) (any, error) {
	if ctx.WorkspaceSettings == nil {
		return nil, Unsupported("workspace_settings_unavailable", "当前运行环境不支持工作区设置读取")
	}
	snap, err := ctx.WorkspaceSettings.GetWorkspaceSettings(ctx.Context)
	if err != nil {
		return nil, mapDomainError(err)
	}
	return map[string]any{
		"settings": snap,
		"notes": []string{
			"普通偏好（自动下载开关、自动下载客户端更新、关闭主窗口行为、视频默认声音、外观、提示音开关/样式/音量、同时生成任务数、云同步并发数、画布设置、单画布上限、默认模型）可直接用 workspace.settings.update 修改并立即同步到界面。",
			"修改自定义自动下载目录（非空路径）、切换网络代理模式或设置非空本地 Whisper 字幕服务地址时，内置助手会自动弹出确认卡经用户确认后生效；已授权读写权限的外部客户端（如 Codex / Claude Code）也可直接调用并由后端校验安全性。",
			"工作区数据目录迁移与深度捕捉组件安装涉及系统弹窗和大文件迁移，可在画布上通过 canvas.ui.control(action=\"open_settings\", settingsSection=\"storage\") 带用户打开存储设置页。",
		},
	}, nil
}

func opWorkspaceSettingsUpdate(ctx *Context, raw json.RawMessage) (any, error) {
	if ctx.WorkspaceSettings == nil {
		return nil, Unsupported("workspace_settings_unavailable", "当前运行环境不支持工作区设置修改")
	}
	var req workspacesettings.FullUpdate
	if err := decodeParams(raw, &req); err != nil {
		return nil, err
	}
	if !hasAnyWorkspaceSettingsField(req) {
		return nil, InvalidArg("invalid_params", "至少需要提供一个要修改的设置项")
	}
	if req.LocalWhisperBaseURL != nil {
		if _, err := transcription.ValidateLocalWhisperBaseURL(*req.LocalWhisperBaseURL); err != nil {
			return nil, InvalidArg("workspace_settings_update_failed", err.Error())
		}
	}
	if req.RequiresApproval() {
		if err := requireAndConsumeEcosystemApproval(ctx, "workspace.settings.update", raw); err != nil {
			return nil, err
		}
	}
	updated, err := ctx.WorkspaceSettings.UpdateWorkspaceSettings(ctx.Context, ctx.UserID, req)
	if err != nil {
		if errors.Is(err, workspacesettings.ErrValidation) {
			return nil, InvalidArg("workspace_settings_update_failed", err.Error())
		}
		return nil, mapDomainError(err)
	}
	return map[string]any{
		"updated":  true,
		"settings": updated,
	}, nil
}

func hasAnyWorkspaceSettingsField(req workspacesettings.FullUpdate) bool {
	if req.HasPreferencePatch() || req.CanvasDocumentLimitMB != nil || req.NetworkProxyMode != nil {
		return true
	}
	if req.DefaultModels != nil {
		dm := req.DefaultModels
		return dm.TextModel != nil || dm.ImageModel != nil || dm.VideoModel != nil || dm.AudioModel != nil || dm.AssistantModel != nil || dm.MediaReviewModel != nil
	}
	return false
}

func buildWorkspaceSettingsApprovalDigest(canvasID string, rawParams json.RawMessage) (digest string, kind string, summary string, err error) {
	var req workspacesettings.FullUpdate
	if err := json.Unmarshal(rawParams, &req); err != nil {
		return "", "", "", InvalidArg("invalid_params", "工作区设置参数无效")
	}
	norm := map[string]any{}
	parts := []string{}
	if req.AutoDownloadDirectory != nil {
		dir := strings.TrimSpace(*req.AutoDownloadDirectory)
		norm["autoDownloadDirectory"] = dir
		if dir == "" {
			parts = append(parts, "恢复默认自动下载目录")
		} else {
			parts = append(parts, "自动下载目录："+compactSummaryValue(dir, 80))
		}
	}
	if req.AutoDownloadEnabled != nil {
		norm["autoDownloadEnabled"] = *req.AutoDownloadEnabled
		if *req.AutoDownloadEnabled {
			parts = append(parts, "开启自动下载")
		} else {
			parts = append(parts, "关闭自动下载")
		}
	}
	if req.AutoDownloadUpdates != nil {
		norm["autoDownloadUpdates"] = *req.AutoDownloadUpdates
	}
	if req.CloseWindowBehavior != nil {
		norm["closeWindowBehavior"] = strings.ToLower(strings.TrimSpace(*req.CloseWindowBehavior))
	}
	if req.NetworkProxyMode != nil {
		mode := strings.ToLower(strings.TrimSpace(*req.NetworkProxyMode))
		norm["networkProxyMode"] = mode
		if mode == "direct" {
			parts = append(parts, "网络代理改为直连")
		} else if mode == "system" {
			parts = append(parts, "网络代理改为跟随系统")
		} else {
			parts = append(parts, "网络代理："+mode)
		}
	}
	if req.Theme != nil {
		norm["theme"] = strings.ToLower(strings.TrimSpace(*req.Theme))
	}
	if req.TaskCompletionSound != nil {
		norm["taskCompletionSound"] = *req.TaskCompletionSound
	}
	if req.TaskCompletionSoundPreset != nil {
		norm["taskCompletionSoundPreset"] = strings.ToLower(strings.TrimSpace(*req.TaskCompletionSoundPreset))
	}
	if req.TaskCompletionSoundVolume != nil {
		norm["taskCompletionSoundVolume"] = *req.TaskCompletionSoundVolume
	}
	if req.TaskWorkerConcurrency != nil {
		norm["taskWorkerConcurrency"] = *req.TaskWorkerConcurrency
	}
	if req.CloudSyncConcurrency != nil {
		norm["cloudSyncConcurrency"] = *req.CloudSyncConcurrency
	}
	if req.VideoDefaultAudio != nil {
		norm["videoDefaultAudio"] = strings.ToLower(strings.TrimSpace(*req.VideoDefaultAudio))
	}
	if req.CanvasDocumentLimitMB != nil {
		norm["canvasDocumentLimitMB"] = *req.CanvasDocumentLimitMB
	}
	if req.CanvasMinimap != nil {
		norm["canvasMinimap"] = *req.CanvasMinimap
	}
	if req.CanvasSnapToGrid != nil {
		norm["canvasSnapToGrid"] = *req.CanvasSnapToGrid
	}
	if req.CanvasShowConnections != nil {
		norm["canvasShowConnections"] = *req.CanvasShowConnections
	}
	if req.CanvasWheelBehavior != nil {
		norm["canvasWheelBehavior"] = strings.ToLower(strings.TrimSpace(*req.CanvasWheelBehavior))
	}
	if req.CanvasAgentFollow != nil {
		norm["canvasAgentFollow"] = *req.CanvasAgentFollow
	}
	if req.CanvasMediaPerformance != nil {
		norm["canvasMediaPerformance"] = strings.ToLower(strings.TrimSpace(*req.CanvasMediaPerformance))
	}
	if req.LocalWhisperBaseURL != nil {
		normalizedURL, validErr := transcription.ValidateLocalWhisperBaseURL(*req.LocalWhisperBaseURL)
		if validErr != nil {
			return "", "", "", InvalidArg("workspace_settings_update_failed", validErr.Error())
		}
		norm["localWhisperBaseUrl"] = normalizedURL
		if normalizedURL != "" {
			if parsed, parseErr := url.Parse(normalizedURL); parseErr == nil && parsed.Scheme != "" && parsed.Host != "" {
				parts = append(parts, "设置本地 Whisper 字幕服务（"+parsed.Scheme+"://"+parsed.Host+"）")
			} else {
				parts = append(parts, "设置本地 Whisper 字幕服务")
			}
		}
	}
	if req.DefaultModels != nil {
		norm["defaultModels"] = req.DefaultModels
	}
	detail := strings.Join(parts, "，")
	if detail == "" {
		detail = "更新工作区敏感设置"
	}
	summary = fmt.Sprintf("修改工作区设置（%s）", detail)
	return ComputeApprovalTargetDigest("workspace.settings.update", canvasID, nil, norm), ApprovalKindWorkspaceConfig, summary, nil
}
