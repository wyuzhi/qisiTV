package handler

import (
	"encoding/json"

	"infinite-canvas/backend/internal/app"
	"infinite-canvas/backend/internal/operations"
	"infinite-canvas/backend/internal/skills"

	"gorm.io/gorm"
)

type assistantOutputsService interface {
	assistantSkillLabelService
	Database() *gorm.DB
	AssistantTurnOutputs(userID, canvasID, turnID string) ([]app.AssistantOutput, error)
	ReadAssistantTurnHistoryState(userID, canvasID, turnID string) (*app.AssistantTurnHistoryState, error)
}

// enrichAssistantTurnRecord replaces host-provided outputs, invalidation,
// script proposals, and skill labels with Go-authoritative records for turnID.
func enrichAssistantTurnRecord(event map[string]any, svc assistantOutputsService, userID, canvasID, turnID string) {
	outputs := []app.AssistantOutput{}
	delete(event, "proposalsInvalidated")
	var pins []skills.Pin
	if event["turnId"] == turnID {
		if verified, err := svc.AssistantTurnOutputs(userID, canvasID, turnID); err == nil {
			outputs = verified
		}
		if state, err := svc.ReadAssistantTurnHistoryState(userID, canvasID, turnID); err == nil && state != nil {
			event["proposalsInvalidated"] = state.ContinuationInvalidated
			pins = state.SkillPins
		}
		if scriptProposals, err := operations.ListTurnSkillScriptProposals(svc.Database(), userID, canvasID, turnID); err == nil && len(scriptProposals) > 0 {
			event["scriptProposals"] = scriptProposals
		}
	}
	event["outputs"] = outputs
	labelAssistantSkills(event, pins, installedSkillLabels(svc, userID))
}

// Always replace the host field, including cancelled/error terminals. A model
// or host-provided task ID is never a source of playback authority.
func assistantOutputsLine(line []byte, svc assistantOutputsService, userID, canvasID, turnID string) []byte {
	var event map[string]any
	if json.Unmarshal(line, &event) != nil || event["type"] != "turn_end" {
		return line
	}
	enrichAssistantTurnRecord(event, svc, userID, canvasID, turnID)
	raw, err := json.Marshal(event)
	if err != nil {
		return line
	}
	return append(raw, '\n')
}
