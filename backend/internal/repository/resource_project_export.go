package repository

import (
	"encoding/json"
	"strings"

	"infinite-canvas/backend/internal/model"
)

type parsedExportReceipt struct {
	OpID       string
	Op         string
	CanvasID   string
	ResourceID string
	FileName   string
}

func (r *Repository) loadProjectExportReceipts(userID string) ([]parsedExportReceipt, error) {
	if !r.db.Migrator().HasTable(&model.AgentOpRecord{}) {
		return nil, nil
	}
	var records []model.AgentOpRecord
	query := applySQLiteReferenceFilter(
		r.db.Select("op_id", "op", "result_json", "created_at").
			Where("user_id = ? AND op IN ? AND status = ? AND result_json <> ''", userID, []string{"canvas.project.export", "file.export"}, "succeeded").
			Order("created_at DESC, op_id DESC"),
		"result_json",
	)
	if err := query.Find(&records).Error; err != nil {
		return nil, err
	}
	out := make([]parsedExportReceipt, 0, len(records))
	for _, record := range records {
		var receipt struct {
			CanvasID   string `json:"canvasId"`
			ResourceID string `json:"resourceId"`
			StorageKey string `json:"storageKey"`
			FileName   string `json:"fileName"`
		}
		if err := json.Unmarshal([]byte(record.ResultJSON), &receipt); err != nil {
			continue
		}
		id := strings.TrimSpace(receipt.ResourceID)
		if id == "" || receipt.StorageKey != "resource:"+id {
			continue
		}
		out = append(out, parsedExportReceipt{
			OpID:       record.OpID,
			Op:         record.Op,
			CanvasID:   strings.TrimSpace(receipt.CanvasID),
			ResourceID: id,
			FileName:   strings.TrimSpace(receipt.FileName),
		})
	}
	return out, nil
}

func (r *Repository) liveCanvasIDSet(userID string, canvasIDs []string) (map[string]bool, error) {
	if len(canvasIDs) == 0 || !r.db.Migrator().HasTable(&model.CanvasProject{}) {
		return nil, nil
	}
	seen := make(map[string]struct{}, len(canvasIDs))
	unique := make([]string, 0, len(canvasIDs))
	for _, id := range canvasIDs {
		id = strings.TrimSpace(id)
		if id == "" {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		unique = append(unique, id)
	}
	if len(unique) == 0 {
		return nil, nil
	}
	var liveIDs []string
	if err := r.db.Table("canvas_projects").Where("user_id = ? AND id IN ?", userID, unique).Pluck("id", &liveIDs).Error; err != nil {
		return nil, err
	}
	live := make(map[string]bool, len(liveIDs))
	for _, id := range liveIDs {
		live[id] = true
	}
	return live, nil
}

// ProjectExportReceiptResourceIDs returns resource IDs referenced by any
// canvas.project.export receipt belonging to userID so storage cleanup can
// classify stale project export archives separately from ordinary media.
func (r *Repository) ProjectExportReceiptResourceIDs(userID string) (map[string]struct{}, error) {
	receipts, err := r.loadProjectExportReceipts(userID)
	if err != nil {
		return nil, err
	}
	ids := make(map[string]struct{}, len(receipts))
	for _, item := range receipts {
		if item.Op == "canvas.project.export" {
			ids[item.ResourceID] = struct{}{}
		}
	}
	return ids, nil
}

// ProjectExportResourceReferences returns live standalone deliverable references
// owned by agent_op_records. For receipts tied to a canvasId, references only
// protect resources while that canvas still exists in canvas_projects; for
// canvas.project.export, only the latest surviving export archive per live
// canvas is protected so superseded historical ZIPs can be reclaimed.
func (r *Repository) ProjectExportResourceReferences(userID string, resourceIDs []string) ([]ResourceDirectReference, error) {
	if len(resourceIDs) == 0 || !r.db.Migrator().HasTable(&model.AgentOpRecord{}) {
		return nil, nil
	}
	wanted := make(map[string]bool, len(resourceIDs))
	for _, id := range resourceIDs {
		wanted[id] = true
	}
	receipts, err := r.loadProjectExportReceipts(userID)
	if err != nil {
		return nil, err
	}
	hasCanvasTable := r.db.Migrator().HasTable(&model.CanvasProject{})
	canvasIDs := make([]string, 0, len(receipts))
	exportResourceIDs := make([]string, 0, len(receipts))
	for _, item := range receipts {
		if item.CanvasID != "" {
			canvasIDs = append(canvasIDs, item.CanvasID)
		}
		if item.Op == "canvas.project.export" && item.CanvasID != "" {
			exportResourceIDs = append(exportResourceIDs, item.ResourceID)
		}
	}
	liveCanvases, err := r.liveCanvasIDSet(userID, canvasIDs)
	if err != nil {
		return nil, err
	}
	existingExportResources, err := r.ExistingResourceIDs(exportResourceIDs)
	if err != nil {
		return nil, err
	}

	latestProjectExportByCanvas := map[string]string{}
	var references []ResourceDirectReference
	for _, item := range receipts {
		if item.CanvasID != "" && hasCanvasTable && !liveCanvases[item.CanvasID] {
			continue
		}
		if item.Op == "canvas.project.export" && item.CanvasID != "" {
			// Receipts are sorted newest-first; only the latest surviving export
			// for each live canvas remains pinned.
			if !existingExportResources[item.ResourceID] {
				continue
			}
			if _, seen := latestProjectExportByCanvas[item.CanvasID]; seen {
				continue
			}
			latestProjectExportByCanvas[item.CanvasID] = item.ResourceID
		}
		if !wanted[item.ResourceID] {
			continue
		}
		kind, title := "工程导出", "BeefTV 工程"
		if item.Op == "file.export" {
			kind = "助手交付文件"
			title = item.FileName
			if title == "" {
				title = "交付文件"
			}
		}
		references = append(references, ResourceDirectReference{Kind: kind, ID: item.OpID, Title: title, ResourceID: item.ResourceID})
	}

	var scriptRecords []model.AgentOpRecord
	if err := r.db.Select("op_id", "result_json").
		Where("user_id = ? AND op = ? AND result_json <> '' AND instr(result_json, ?) > 0", userID, "skill.script.proposal", `"resourceId"`).
		Find(&scriptRecords).Error; err != nil {
		return nil, err
	}
	type parsedScriptProposal struct {
		opID        string
		canvasID    string
		outputFiles []struct {
			Path       string `json:"path"`
			ResourceID string `json:"resourceId"`
		}
	}
	var parsedScripts []parsedScriptProposal
	var scriptCanvasIDs []string
	for _, record := range scriptRecords {
		var proposal struct {
			CanvasID string `json:"canvasId"`
			Result   *struct {
				OutputFiles []struct {
					Path       string `json:"path"`
					ResourceID string `json:"resourceId"`
				} `json:"outputFiles"`
			} `json:"result"`
		}
		if err := json.Unmarshal([]byte(record.ResultJSON), &proposal); err != nil || proposal.Result == nil {
			continue
		}
		cid := strings.TrimSpace(proposal.CanvasID)
		if cid != "" {
			scriptCanvasIDs = append(scriptCanvasIDs, cid)
		}
		parsedScripts = append(parsedScripts, parsedScriptProposal{
			opID:        record.OpID,
			canvasID:    cid,
			outputFiles: proposal.Result.OutputFiles,
		})
	}
	liveScriptCanvases, err := r.liveCanvasIDSet(userID, scriptCanvasIDs)
	if err != nil {
		return nil, err
	}
	for _, proposal := range parsedScripts {
		if proposal.canvasID != "" && hasCanvasTable && !liveScriptCanvases[proposal.canvasID] {
			continue
		}
		for _, item := range proposal.outputFiles {
			id := strings.TrimSpace(item.ResourceID)
			if !wanted[id] {
				continue
			}
			title := strings.TrimSpace(item.Path)
			if title == "" {
				title = "脚本产物"
			}
			references = append(references, ResourceDirectReference{Kind: "技能脚本产物", ID: proposal.opID, Title: title, ResourceID: id})
		}
	}
	return references, nil
}
