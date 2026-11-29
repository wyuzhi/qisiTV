package agentconnect

import "infinite-canvas/backend/internal/agentguide"

// canvasSkill 保留画布主技能字节供测试与兼容引用；managedSkills 是完整托管技能包。
var (
	canvasSkill   = []byte(agentguide.Text())
	managedSkills = agentguide.ManagedSkills()
)
