package operations

import (
	"encoding/json"
	"strings"

	"infinite-canvas/backend/internal/skillhub"
	"infinite-canvas/backend/internal/skills"
)

type SkillPublishing interface {
	DraftSkill(string, skills.SkillMutationRequest) (*skills.SkillItem, error)
	PrepareSkillPublication(string, string, string, skillhub.Metadata, skills.PublicationTarget) (*skills.PublishPlan, error)
	SkillPublicationStatus(string, string) (*skills.PublishPlan, error)
}

func registerSkillPublishingOps(r *Registry) {
	r.Register(Op{ID: "skill.draft", AssistantCanvas: true, Scope: ScopeCanvas, Summary: "创建或更新私人技能草稿（支持附带 references/、scripts/ 等多文件，不上传市场）", Params: json.RawMessage(`{"type":"object","properties":{"canvasId":{"type":"string"},"skillId":{"type":"string","description":"可选：提供则更新已有私人技能，否则创建新技能"},"name":{"type":"string"},"description":{"type":"string"},"instruction":{"type":"string","description":"SKILL.md 正文内容"},"tag":{"type":"string","enum":["drama","ecommerce","creative","social","others"],"description":"技能分类，默认 others"},"files":{"type":"object","additionalProperties":{"type":"string"},"description":"可选辅助文件（相对路径 -> UTF-8 文本），例如 {\"references/guide.md\":\"...\",\"scripts/helper.py\":\"...\"}"}},"required":["canvasId","name","description","instruction"],"additionalProperties":false}`), Handler: func(ctx *Context, raw json.RawMessage) (any, error) {
		var a struct {
			CanvasID    string            `json:"canvasId"`
			SkillID     string            `json:"skillId,omitempty"`
			Name        string            `json:"name"`
			Description string            `json:"description"`
			Instruction string            `json:"instruction"`
			Tag         string            `json:"tag,omitempty"`
			Files       map[string]string `json:"files,omitempty"`
		}
		if e := decodeParams(raw, &a); e != nil {
			return nil, e
		}
		if _, e := ctx.Domain.UserCanvasProject(ctx.UserID, a.CanvasID); e != nil {
			return nil, mapDomainError(e)
		}
		tag := strings.TrimSpace(a.Tag)
		if tag == "" {
			tag = "others"
		}
		mutation := skills.SkillMutationRequest{
			SkillName:   a.Name,
			Description: a.Description,
			Instruction: a.Instruction,
			Files:       a.Files,
			Tag:         tag,
			IsPrivate:   true,
		}
		if skillID := strings.TrimSpace(a.SkillID); skillID != "" {
			if ctx.Ecosystem == nil || ctx.Ecosystem.Skills() == nil {
				return nil, Unsupported("skill_unavailable", "当前工作区无法更新技能草稿")
			}
			v, e := ctx.Ecosystem.Skills().UpdateSkill(ctx.UserID, skillID, mutation)
			return v, mapDomainError(e)
		}
		p, ok := ctx.Domain.(SkillPublishing)
		if !ok {
			return nil, Unsupported("skill_unavailable", "当前工作区无法保存技能草稿")
		}
		v, e := p.DraftSkill(ctx.UserID, mutation)
		return v, mapDomainError(e)
	}})
	r.Register(Op{ID: "skill.publish.prepare", AssistantCanvas: true, Scope: ScopeCanvas, Summary: "准备技能投稿预览，等待用户确认上传", Params: json.RawMessage(`{"type":"object","properties":{"canvasId":{"type":"string"},"skillId":{"type":"string"},"publicationTarget":{"type":"string","enum":["new","existing"]},"marketSkillId":{"type":"string","description":"existing时填市场ID，禁填本机skillId"},"metadata":{"type":"object","properties":{"license":{"type":"string"},"requirements":{"type":"array","description":"纯文字填[]，禁填text","items":{"type":"string","enum":["beeftv.canvas","model.image","model.video","model.audio"]}},"requirementNotes":{"type":"string"}},"required":["license","requirements"]}},"required":["canvasId","skillId","publicationTarget","metadata"]}`), Handler: func(ctx *Context, raw json.RawMessage) (any, error) {
		var a struct {
			skills.PublicationTarget
			CanvasID string            `json:"canvasId"`
			SkillID  string            `json:"skillId"`
			Metadata skillhub.Metadata `json:"metadata"`
		}
		if e := decodeParams(raw, &a); e != nil {
			return nil, e
		}
		p, ok := ctx.Domain.(SkillPublishing)
		if !ok {
			return nil, Unsupported("skill_unavailable", "当前工作区无法准备投稿")
		}
		v, e := p.PrepareSkillPublication(ctx.UserID, a.SkillID, a.CanvasID, a.Metadata, a.PublicationTarget)
		return map[string]any{"plan": v, "actionRequired": "user_upload_confirmation"}, mapDomainError(e)
	}})
	r.Register(Op{ID: "skill.publish.status", AssistantCanvas: true, ReadOnly: true, Scope: ScopeWorkspaceRead, Summary: "读取技能投稿状态", Params: json.RawMessage(`{"type":"object","properties":{"canvasId":{"type":"string"},"planId":{"type":"string"}},"required":["canvasId","planId"],"additionalProperties":false}`), Handler: func(ctx *Context, raw json.RawMessage) (any, error) {
		var a struct {
			CanvasID string `json:"canvasId"`
			PlanID   string `json:"planId"`
		}
		if e := decodeParams(raw, &a); e != nil {
			return nil, e
		}
		p, ok := ctx.Domain.(SkillPublishing)
		if !ok {
			return nil, Unsupported("skill_unavailable", "当前工作区无法读取投稿")
		}
		v, e := p.SkillPublicationStatus(ctx.UserID, a.PlanID)
		if e == nil && v.CanvasID != a.CanvasID {
			return nil, PermissionDenied("publication_canvas_mismatch", "这份投稿不属于当前画布")
		}
		return v, mapDomainError(e)
	}})
}
