package agentops

import (
	"encoding/json"
	"infinite-canvas/backend/internal/skills"
	"strings"

	"infinite-canvas/backend/internal/assistantturns"
	"infinite-canvas/backend/internal/operations"
)

// AssistantScope 是内置助手的可信范围：当前画布 + 后端验证过归属的额外引用，
// 以及当前画布文档里真实关联的素材与任务。
//
// 这个范围只能由后端从回合记录构造；模型给的工具参数无法扩大它，
// 所以「提示词里说可以读」不会变成真实权限。
type AssistantScope struct {
	PermissionMode string
	CanvasID       string
	AssetIDs       map[string]bool
	CanvasIDs      map[string]bool
	ResourceIDs    map[string]bool
	ExternalAssets map[string]assistantturns.ExternalAssetRef
	TaskIDs        map[string]bool
	// SkillPins holds exact pin identities selected in this round or in an
	// earlier round of the same conversation; a loaded skill stays readable.
	SkillPins map[skills.Pin]bool
	// SkillInstalled reports whether a pin is the caller's currently installed
	// version (Go-only resolver), so the assistant can load an advertised skill.
	SkillInstalled   func(skills.Pin) bool
	ProjectReference func(kind, id string) error // Go-only DB resolver, never model supplied.
}

// IDSet builds a string lookup map for scope allowlists.
func IDSet(ids []string) map[string]bool {
	m := make(map[string]bool, len(ids))
	for _, id := range ids {
		m[id] = true
	}
	return m
}

// Visible uses the same operation policy published to the official Pi host.
func (s *AssistantScope) Visible(op *operations.Op) bool {
	if s == nil {
		return true
	}
	return op != nil && op.AssistantVisible(assistantturns.Mode(s.PermissionMode))
}

func (s *AssistantScope) Allows(op *operations.Op, params json.RawMessage) error {
	if s == nil {
		return nil
	}
	if strings.TrimSpace(s.CanvasID) == "" {
		return denied("当前会话没有绑定画布")
	}
	if !s.Visible(op) {
		return denied("本轮助手权限不允许该操作")
	}
	var args struct {
		CanvasID    string   `json:"canvasId"`
		NodeID      string   `json:"nodeId"`
		AssetID     string   `json:"assetId"`
		ResourceID  string   `json:"resourceId"`
		TaskID      string   `json:"taskId"`
		TaskIDs     []string `json:"taskIds"`
		SkillID     string   `json:"skillId"`
		VersionID   string   `json:"versionId"`
		ContentHash string   `json:"contentHash"`
		Model       string   `json:"model"`
	}
	if len(params) > 0 {
		_ = json.Unmarshal(params, &args)
	}
	if op.ID == "media.transcribe" && strings.TrimSpace(args.Model) != "" && assistantturns.Mode(s.PermissionMode) == assistantturns.PermissionReadOnly {
		return denied("本轮助手只能读取，不能调用云端付费转写")
	}
	if op.ID == "canvas.ui.control" {
		if assistantturns.Mode(s.PermissionMode) == assistantturns.PermissionFullAccess || args.CanvasID == s.CanvasID {
			return nil
		}
		return denied("只能控制当前画布的界面视图")
	}
	// Broad modes rely on each shared domain handler's current ownership check.
	// Skills remain pinned rather than discovering filesystem instructions.
	if assistantturns.Mode(s.PermissionMode) != assistantturns.PermissionCanvas && op.ID != "skill.get" && op.ID != "skill.file" && op.ID != "skill.catalog" && op.ID != "skill.script.run" {
		return nil
	}
	if op.ID == "localmount.materialize" {
		return nil
	}
	if !op.ReadOnly && op.Scope == operations.ScopeCanvas && op.ID != "skill.script.run" {
		if args.CanvasID == s.CanvasID {
			return nil
		}
		return denied("只能修改当前画布")
	}
	switch op.ID {
	case "model.catalog", "asset.list", "canvas.search", "generation.estimate", "localmount.list", "localmount.items":
		return nil
	case "project.media.search", "project.canvas.search":
		if args.CanvasID == s.CanvasID {
			return nil
		}
		return denied("只能搜索当前画布所属项目")
	case "project.bible.get":
		if s.canvasAllowed(args.CanvasID) {
			return nil
		}
		return denied("只能读取当前画布所属项目的创作设定集")
	case "skill.catalog", "skill.market.search", "skill.market.get", "skill.market.file", "media.compile_facts":
		return nil
	case "web.search", "web.fetch",
		"workspace.channel.list", "workspace.channel.probe", "workspace.channel.upsert",
		"workspace.web_search.configure",
		"workspace.settings.get", "workspace.settings.update",
		"workspace.storage.inspect", "workspace.storage.cleanup",
		"workspace.cloud_sync.status", "workspace.cloud_sync.list",
		"workspace.cloud_sync.purge_trash", "workspace.cloud_sync.preferences", "workspace.cloud_sync.set_space",
		"plugin.catalog", "plugin.market.search", "plugin.protocol.inspect", "plugin.protocol.validate", "plugin.protocol.try", "plugin.protocol.install", "plugin.install",
		"skill.market.install", "skill.github.install":
		return nil
	case "workspace.cloud_sync.revisions":
		if strings.TrimSpace(args.CanvasID) == "" || s.canvasAllowed(args.CanvasID) {
			return nil
		}
		return denied("只能查看当前画布的云端历史版本")
	case "workspace.cloud_sync.push", "workspace.cloud_sync.pull", "workspace.cloud_sync.restore", "workspace.cloud_sync.remove":
		if strings.TrimSpace(args.CanvasID) == "" || args.CanvasID == s.CanvasID {
			return nil
		}
		return denied("画布模式下只能同步当前画布；跨画布同步请切换到「全部」模式或打开云同步窗口")
	case "skill.publish.status":
		if args.CanvasID == s.CanvasID {
			return nil
		}
		return denied("只能查看当前画布准备的投稿")
	case "skill.get", "skill.file":
		pin := skills.Pin{SkillID: args.SkillID, VersionID: args.VersionID, ContentHash: args.ContentHash}
		if s.SkillPins[pin] || (s.SkillInstalled != nil && s.SkillInstalled(pin)) {
			return nil
		}
		return denied("只能读取本对话选择或已安装的技能版本")
	case "skill.script.run":
		if assistantturns.Mode(s.PermissionMode) == assistantturns.PermissionReadOnly {
			return denied("本轮助手只能读取，不能运行技能脚本")
		}
		if assistantturns.Mode(s.PermissionMode) == assistantturns.PermissionCanvas && args.CanvasID != s.CanvasID {
			return denied("只能在当前画布运行技能脚本")
		}
		pin := skills.Pin{SkillID: args.SkillID, VersionID: args.VersionID, ContentHash: args.ContentHash}.Identity()
		if s.SkillPins[pin] {
			return nil
		}
		return denied("请先加载或选用该技能，再运行它的脚本")
	case "canvas.digest", "canvas.get", "canvas.nodes.get":
		if s.canvasAllowed(args.CanvasID) || s.projectReferenceAllowed("canvas", args.CanvasID) {
			return nil
		}
		return denied("只能读取当前画布或已在界面里引用的画布")
	case "canvas.generation.propose":
		// 写只允许落在当前画布：跨画布写即便带上合法 canvasId 也必须拒绝。
		if args.CanvasID == s.CanvasID {
			return nil
		}
		return denied("只能修改当前画布")
	case "asset.get":
		if s.AssetIDs[strings.TrimSpace(args.AssetID)] || s.projectReferenceAllowed("asset", args.AssetID) {
			return nil
		}
		return denied("这个素材与当前画布无关，也没有被本次对话引用")
	case "media.overview", "media.inspect", "media.check", "media.review", "media.analyze_facts", "media.transcribe":
		if args.CanvasID != s.CanvasID {
			return denied("只能检查当前画布关联的媒体")
		}
		nodeID := strings.TrimSpace(args.NodeID)
		assetID := strings.TrimSpace(args.AssetID)
		resourceID := strings.TrimSpace(args.ResourceID)
		if nodeID != "" && assetID == "" {
			return nil
		}
		if assetID != "" && nodeID == "" && (s.AssetIDs[assetID] || s.projectReferenceAllowed("asset", assetID)) {
			return nil
		}
		if nodeID == "" && assetID == "" && resourceID != "" && s.ResourceIDs[resourceID] {
			return nil
		}
		return denied("这个媒体未关联到当前画布或本次对话")
	case "file.read":
		if s.ResourceIDs[strings.TrimSpace(args.ResourceID)] {
			return nil
		}
		return denied("这个文件没有在本次对话中附带")
	case "task.get", "task.cancel":
		if s.TaskIDs[strings.TrimSpace(args.TaskID)] {
			return nil
		}
		return denied("这个任务与当前画布无关")
	case "task.wait":
		if canvasID := strings.TrimSpace(args.CanvasID); canvasID != "" && !s.canvasAllowed(canvasID) {
			return denied("这个画布不在本次对话范围内")
		}
		rawIDs := args.TaskIDs
		if id := strings.TrimSpace(args.TaskID); id != "" {
			rawIDs = []string{id}
		}
		if len(rawIDs) == 0 {
			return nil
		}
		for _, id := range rawIDs {
			trimmed := strings.TrimSpace(id)
			if trimmed == "" {
				continue
			}
			if !s.TaskIDs[trimmed] {
				return denied("这个任务与当前画布无关")
			}
		}
		return nil
	default:
		return denied("内置助手不能调用该操作")
	}
}

func (s *AssistantScope) canvasAllowed(canvasID string) bool {
	trimmed := strings.TrimSpace(canvasID)
	if trimmed == "" {
		return false
	}
	return trimmed == s.CanvasID || s.CanvasIDs[trimmed]
}

func (s *AssistantScope) projectReferenceAllowed(kind, id string) bool {
	return id != "" && s.ProjectReference != nil && s.ProjectReference(kind, id) == nil
}

// ExternalAsset resolves a Go-validated external plugin asset attached in this
// turn or an earlier turn of the same session. Accepts either canonical
// `external:<source>:<id>` or bare `<source>:<id>`.
func (s *AssistantScope) ExternalAsset(id string) (assistantturns.ExternalAssetRef, bool) {
	if s == nil || len(s.ExternalAssets) == 0 {
		return assistantturns.ExternalAssetRef{}, false
	}
	trimmed := strings.TrimSpace(id)
	if trimmed == "" {
		return assistantturns.ExternalAssetRef{}, false
	}
	if ref, ok := s.ExternalAssets[trimmed]; ok {
		return ref, true
	}
	canonical := trimmed
	if !strings.HasPrefix(canonical, "external:") {
		canonical = "external:" + canonical
	}
	if ref, ok := s.ExternalAssets[canonical]; ok {
		return ref, true
	}
	ref, ok := s.ExternalAssets[strings.TrimPrefix(trimmed, "external:")]
	return ref, ok
}

func denied(message string) *Error {
	return operations.PermissionDenied("scope_denied", message)
}

var _ operations.Authorizer = (*AssistantScope)(nil)
