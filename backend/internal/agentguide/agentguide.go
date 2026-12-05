// Package agentguide 保存所有外部 Agent 共用的官方 BeefTV 技能集。
// 可编辑原文在 plugins/beeftv-skills/skills/<name>/SKILL.md；
// 这里的嵌入副本由 scripts/sync-agent-skill.mjs 生成，字节必须一致。
package agentguide

import (
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"path"
)

const Name = "beeftv-canvas"

// ManagedSkill 描述随桌面端一键接入同步安装的官方技能。
type ManagedSkill struct {
	Name    string
	Content []byte
}

var managedSkillNames = []string{
	"beeftv-canvas",
	"beeftv-canvas-guide",
	"beeftv-director-styles",
	"beeftv-h3-prompt",
	"beeftv-seed-audio-prompt",
	"beeftv-seedream-prompt",
	"beeftv-wan3-prompt",
	"beeftv-kling3-prompt",
	"beeftv-climax-first",
	"beeftv-media-review",
	"beeftv-timeline-deliver",
	"beeftv-drama-precheck",
	"beeftv-feishu-review",
	"beeftv-dcc-handoff",
	"beeftv-computer-use",
	"beeftv-ecosystem",
}

//go:embed all:skilldata
var skillFS embed.FS

var (
	content       []byte
	managedSkills []ManagedSkill
)

func init() {
	managedSkills = make([]ManagedSkill, 0, len(managedSkillNames))
	for _, name := range managedSkillNames {
		data, err := skillFS.ReadFile(path.Join("skilldata", name, "SKILL.md"))
		if err != nil {
			panic("agentguide: 缺少嵌入技能 " + name + ": " + err.Error())
		}
		managedSkills = append(managedSkills, ManagedSkill{Name: name, Content: data})
		if name == Name {
			content = data
		}
	}
}

// ManagedSkills 返回所有随一键接入托管安装的官方技能副本（按固定顺序）。
func ManagedSkills() []ManagedSkill {
	out := make([]ManagedSkill, len(managedSkills))
	for i, item := range managedSkills {
		out[i] = ManagedSkill{
			Name:    item.Name,
			Content: append([]byte(nil), item.Content...),
		}
	}
	return out
}

// Guide 是 agent.guide 操作返回给外部客户端的稳定结构。
type Guide struct {
	Name        string `json:"name"`
	Version     string `json:"version"`
	ContentHash string `json:"contentHash"`
	Text        string `json:"text"`
}

func Text() string {
	return string(content)
}

func ContentHash() string {
	sum := sha256.Sum256(content)
	return hex.EncodeToString(sum[:])
}

// Version 是内容指纹的短形式：说明一改就变，调用方不必单独维护版本号。
func Version() string {
	return ContentHash()[:12]
}

func Current() Guide {
	return Guide{Name: Name, Version: Version(), ContentHash: ContentHash(), Text: Text()}
}
