// Package agentguide 保存所有外部 Agent 共用的官方 qisiTV 技能集。
// 可编辑原文在 plugins/qisitv-skills/skills/<name>/SKILL.md；
// 这里的嵌入副本由 scripts/sync-agent-skill.mjs 生成，字节必须一致。
package agentguide

import (
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"io/fs"
	"path"
	"strings"
)

const Name = "qisitv-canvas"

// ManagedSkill 描述随桌面端一键接入同步安装的官方技能。
type ManagedSkill struct {
	Name    string
	Content []byte
	Files   map[string][]byte
}

var managedSkillNames = []string{
	"qisitv-canvas",
	"qisitv-canvas-guide",
	"qisitv-director-styles",
	"qisitv-h3-prompt",
	"qisitv-seed-audio-prompt",
	"qisitv-seedream-prompt",
	"qisitv-wan3-prompt",
	"qisitv-kling3-prompt",
	"qisitv-climax-first",
	"qisitv-media-review",
	"qisitv-timeline-deliver",
	"qisitv-drama-precheck",
	"qisitv-feishu-review",
	"qisitv-dcc-handoff",
	"qisitv-computer-use",
	"qisitv-ecosystem",
	"14811816970252",
	"viral-video-clone",
	"product-multilingual-ugc",
	"talking-head-auto-edit",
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
		skillRoot := path.Join("skilldata", name)
		data, err := skillFS.ReadFile(path.Join(skillRoot, "SKILL.md"))
		if err != nil {
			panic("agentguide: 缺少嵌入技能 " + name + ": " + err.Error())
		}
		var auxFiles map[string][]byte
		_ = fs.WalkDir(skillFS, skillRoot, func(entryPath string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil || d.IsDir() {
				return nil
			}
			rel := strings.TrimPrefix(entryPath, skillRoot+"/")
			if rel == "SKILL.md" || rel == entryPath {
				return nil
			}
			raw, readErr := skillFS.ReadFile(entryPath)
			if readErr != nil {
				panic("agentguide: 读取嵌入辅助文件失败 " + entryPath + ": " + readErr.Error())
			}
			if auxFiles == nil {
				auxFiles = make(map[string][]byte)
			}
			auxFiles[rel] = raw
			return nil
		})
		managedSkills = append(managedSkills, ManagedSkill{Name: name, Content: data, Files: auxFiles})
		if name == Name {
			content = data
		}
	}
}

// ManagedSkills 返回所有随一键接入托管安装的官方技能副本（按固定顺序）。
func ManagedSkills() []ManagedSkill {
	out := make([]ManagedSkill, len(managedSkills))
	for i, item := range managedSkills {
		var copiedFiles map[string][]byte
		if len(item.Files) > 0 {
			copiedFiles = make(map[string][]byte, len(item.Files))
			for rel, raw := range item.Files {
				copiedFiles[rel] = append([]byte(nil), raw...)
			}
		}
		out[i] = ManagedSkill{
			Name:    item.Name,
			Content: append([]byte(nil), item.Content...),
			Files:   copiedFiles,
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
