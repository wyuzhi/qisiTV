package operations

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"reflect"
	"strings"

	"gorm.io/gorm"

	"infinite-canvas/backend/internal/model"
)

const (
	externalWriteStorageVersionDelta = 2
	externalWriteRetentionLimit      = 50
	internalWriteRetentionLimit      = 100
)

func canonicalDocumentHash(raw []byte) string {
	if len(raw) == 0 {
		return ""
	}
	sum := sha256.Sum256(CanonicalJSON(raw))
	return hex.EncodeToString(sum[:])
}

func (w *ExternalCanvasWrite) clearUndoPayloads() {
	if w == nil {
		return
	}
	w.BeforeDocument = nil
	w.AfterDocument = nil
	w.BeforeNodes = nil
	w.AfterNodes = nil
	w.BeforeEdges = nil
	w.AfterEdges = nil
	w.BeforeTimeline = nil
	w.HadBeforeTimeline = false
	w.AfterDocumentHash = ""
}

func populateExternalWriteDelta(write *ExternalCanvasWrite, beforeDoc, afterDoc map[string]any, beforeRaw []byte) {
	if write == nil || !write.IsExternal() {
		return
	}
	write.StorageVersion = externalWriteStorageVersionDelta
	if write.DocumentUpdated {
		// Rare external full-document commit/patch: never store AfterDocument
		// (unused during undo) and keep BeforeDocument only until superseded by
		// a newer revision on the same canvas.
		write.BeforeDocument = append(json.RawMessage(nil), beforeRaw...)
		write.AfterDocument = nil
		return
	}
	write.BeforeDocument = nil
	write.AfterDocument = nil
	populateNodeEdgeDelta(write, beforeDoc, afterDoc)
	if write.TimelineUpdated {
		if rawTimeline, exists := beforeDoc["timeline"]; exists && rawTimeline != nil {
			if encoded, err := json.Marshal(rawTimeline); err == nil {
				write.BeforeTimeline = encoded
				write.HadBeforeTimeline = true
			}
		} else {
			write.BeforeTimeline = nil
			write.HadBeforeTimeline = false
		}
	}
}

func populateNodeEdgeDelta(write *ExternalCanvasWrite, beforeDoc, afterDoc map[string]any) {
	beforeNodes := indexDocItems(canvasNodes(beforeDoc))
	afterNodes := indexDocItems(canvasNodes(afterDoc))
	beforeEdges := indexDocItems(anySlice(beforeDoc["connections"]))
	afterEdges := indexDocItems(anySlice(afterDoc["connections"]))

	var deltaBeforeNodes, deltaAfterNodes map[string]json.RawMessage
	for _, id := range write.UpdatedNodeIDs {
		if node := beforeNodes[id]; node != nil {
			if encoded, err := json.Marshal(node); err == nil {
				if deltaBeforeNodes == nil {
					deltaBeforeNodes = make(map[string]json.RawMessage, len(write.UpdatedNodeIDs)+len(write.DeletedNodeIDs))
				}
				deltaBeforeNodes[id] = encoded
			}
		}
		if node := afterNodes[id]; node != nil {
			if encoded, err := json.Marshal(node); err == nil {
				if deltaAfterNodes == nil {
					deltaAfterNodes = make(map[string]json.RawMessage, len(write.CreatedNodeIDs)+len(write.UpdatedNodeIDs))
				}
				deltaAfterNodes[id] = encoded
			}
		}
	}
	for _, id := range write.DeletedNodeIDs {
		if node := beforeNodes[id]; node != nil {
			if encoded, err := json.Marshal(node); err == nil {
				if deltaBeforeNodes == nil {
					deltaBeforeNodes = make(map[string]json.RawMessage, len(write.UpdatedNodeIDs)+len(write.DeletedNodeIDs))
				}
				deltaBeforeNodes[id] = encoded
			}
		}
	}
	for _, id := range write.CreatedNodeIDs {
		if node := afterNodes[id]; node != nil {
			if encoded, err := json.Marshal(node); err == nil {
				if deltaAfterNodes == nil {
					deltaAfterNodes = make(map[string]json.RawMessage, len(write.CreatedNodeIDs)+len(write.UpdatedNodeIDs))
				}
				deltaAfterNodes[id] = encoded
			}
		}
	}

	var deltaBeforeEdges, deltaAfterEdges map[string]json.RawMessage
	for _, id := range write.DeletedEdgeIDs {
		if edge := beforeEdges[id]; edge != nil {
			if encoded, err := json.Marshal(edge); err == nil {
				if deltaBeforeEdges == nil {
					deltaBeforeEdges = make(map[string]json.RawMessage, len(write.DeletedEdgeIDs))
				}
				deltaBeforeEdges[id] = encoded
			}
		}
	}
	for _, id := range write.CreatedEdgeIDs {
		if edge := afterEdges[id]; edge != nil {
			if encoded, err := json.Marshal(edge); err == nil {
				if deltaAfterEdges == nil {
					deltaAfterEdges = make(map[string]json.RawMessage, len(write.CreatedEdgeIDs))
				}
				deltaAfterEdges[id] = encoded
			}
		}
	}

	write.BeforeNodes = deltaBeforeNodes
	write.AfterNodes = deltaAfterNodes
	write.BeforeEdges = deltaBeforeEdges
	write.AfterEdges = deltaAfterEdges
}

func buildRestoredDocumentForExternalUndo(write *ExternalCanvasWrite, currentDoc map[string]any, currentRev int64) (map[string]any, error) {
	if write.StorageVersion >= externalWriteStorageVersionDelta {
		return buildRestoredDocumentFromDelta(write, currentDoc, currentRev)
	}
	return buildRestoredDocumentFromLegacy(write, currentDoc, currentRev)
}

func buildRestoredDocumentFromDelta(write *ExternalCanvasWrite, currentDoc map[string]any, currentRev int64) (map[string]any, error) {
	if write.DocumentUpdated {
		if currentRev != write.RevisionAfter {
			return nil, Conflict("canvas_changed_since_write", "画布在该次外部写入后又被修改，已停止覆盖", map[string]any{
				"currentRevision": currentRev,
				"writeRevision":   write.RevisionAfter,
			})
		}
		if len(write.BeforeDocument) == 0 {
			return nil, PreconditionFailed("missing_undo_snapshot", "该次写入缺少撤销快照", nil)
		}
		var beforeDoc map[string]any
		if err := json.Unmarshal(write.BeforeDocument, &beforeDoc); err != nil {
			return nil, AsError(err)
		}
		beforeDoc["id"] = write.CanvasID
		beforeDoc["revision"] = currentRev
		return beforeDoc, nil
	}
	if write.TimelineUpdated {
		if currentRev != write.RevisionAfter {
			return nil, Conflict("canvas_changed_since_write", "画布在该次外部写入后又被修改，已停止覆盖", map[string]any{
				"currentRevision": currentRev,
				"writeRevision":   write.RevisionAfter,
			})
		}
		if write.HadBeforeTimeline {
			if len(write.BeforeTimeline) == 0 {
				return nil, PreconditionFailed("missing_undo_snapshot", "该次写入缺少撤销快照", nil)
			}
			var prevTimeline any
			if err := json.Unmarshal(write.BeforeTimeline, &prevTimeline); err != nil {
				return nil, AsError(err)
			}
			currentDoc["timeline"] = prevTimeline
		} else {
			delete(currentDoc, "timeline")
		}
		if writeHasNodeOrEdgeDelta(write) {
			return applyValidatedDeltaRevert(write, currentDoc, currentRev)
		}
		currentDoc["id"] = write.CanvasID
		currentDoc["revision"] = currentRev
		return currentDoc, nil
	}
	if currentRev < write.RevisionAfter {
		return nil, Conflict("canvas_changed_since_write", "画布在该次外部写入后又被修改，已停止覆盖", map[string]any{
			"currentRevision": currentRev,
			"writeRevision":   write.RevisionAfter,
		})
	}
	return applyValidatedDeltaRevert(write, currentDoc, currentRev)
}

func buildRestoredDocumentFromLegacy(write *ExternalCanvasWrite, currentDoc map[string]any, currentRev int64) (map[string]any, error) {
	if write.DocumentUpdated && currentRev != write.RevisionAfter {
		return nil, Conflict("canvas_changed_since_write", "画布在该次外部写入后又被修改，已停止覆盖", map[string]any{
			"currentRevision": currentRev,
			"writeRevision":   write.RevisionAfter,
		})
	}
	if len(write.BeforeDocument) == 0 {
		return nil, PreconditionFailed("missing_undo_snapshot", "该次写入缺少撤销快照", nil)
	}
	var beforeDoc map[string]any
	if err := json.Unmarshal(write.BeforeDocument, &beforeDoc); err != nil {
		return nil, AsError(err)
	}
	if currentRev == write.RevisionAfter {
		beforeDoc["id"] = write.CanvasID
		beforeDoc["revision"] = currentRev
		return beforeDoc, nil
	}
	if currentRev < write.RevisionAfter || write.DocumentUpdated || write.TimelineUpdated || len(write.AfterDocument) == 0 {
		return nil, Conflict("canvas_changed_since_write", "画布在该次外部写入后又被修改，已停止覆盖", map[string]any{
			"currentRevision": currentRev,
			"writeRevision":   write.RevisionAfter,
		})
	}
	var afterDoc map[string]any
	if err := json.Unmarshal(write.AfterDocument, &afterDoc); err != nil {
		return nil, AsError(err)
	}
	beforeNodes := indexDocItems(canvasNodes(beforeDoc))
	afterNodes := indexDocItems(canvasNodes(afterDoc))
	beforeEdges := indexDocItems(anySlice(beforeDoc["connections"]))
	afterEdges := indexDocItems(anySlice(afterDoc["connections"]))
	if !canSurgicallyRevertMaps(write, beforeNodes, afterNodes, beforeEdges, afterEdges, currentDoc) {
		return nil, Conflict("canvas_changed_since_write", "画布在该次外部写入后又修改了相关节点，已停止覆盖", map[string]any{
			"currentRevision": currentRev,
			"writeRevision":   write.RevisionAfter,
		})
	}
	return applySurgicalRevertMaps(write, beforeNodes, beforeEdges, currentDoc, currentRev), nil
}

func writeHasNodeOrEdgeDelta(write *ExternalCanvasWrite) bool {
	return len(write.CreatedNodeIDs) > 0 ||
		len(write.UpdatedNodeIDs) > 0 ||
		len(write.DeletedNodeIDs) > 0 ||
		len(write.CreatedEdgeIDs) > 0 ||
		len(write.DeletedEdgeIDs) > 0
}

func applyValidatedDeltaRevert(write *ExternalCanvasWrite, currentDoc map[string]any, currentRev int64) (map[string]any, error) {
	beforeNodes, err := decodeRawObjectMap(write.BeforeNodes)
	if err != nil {
		return nil, AsError(err)
	}
	afterNodes, err := decodeRawObjectMap(write.AfterNodes)
	if err != nil {
		return nil, AsError(err)
	}
	beforeEdges, err := decodeRawObjectMap(write.BeforeEdges)
	if err != nil {
		return nil, AsError(err)
	}
	afterEdges, err := decodeRawObjectMap(write.AfterEdges)
	if err != nil {
		return nil, AsError(err)
	}
	if !hasCompleteSurgicalDelta(write, beforeNodes, afterNodes, beforeEdges, afterEdges) {
		return nil, PreconditionFailed("missing_undo_snapshot", "该次写入缺少撤销快照", nil)
	}
	if !canSurgicallyRevertMaps(write, beforeNodes, afterNodes, beforeEdges, afterEdges, currentDoc) {
		return nil, Conflict("canvas_changed_since_write", "画布在该次外部写入后又修改了相关节点，已停止覆盖", map[string]any{
			"currentRevision": currentRev,
			"writeRevision":   write.RevisionAfter,
		})
	}
	return applySurgicalRevertMaps(write, beforeNodes, beforeEdges, currentDoc, currentRev), nil
}

func decodeRawObjectMap(src map[string]json.RawMessage) (map[string]map[string]any, error) {
	if len(src) == 0 {
		return map[string]map[string]any{}, nil
	}
	out := make(map[string]map[string]any, len(src))
	for id, raw := range src {
		if len(raw) == 0 {
			continue
		}
		var obj map[string]any
		if err := json.Unmarshal(raw, &obj); err != nil {
			return nil, err
		}
		if obj != nil {
			out[id] = obj
		}
	}
	return out, nil
}

func hasCompleteSurgicalDelta(write *ExternalCanvasWrite, beforeNodes, afterNodes, beforeEdges, afterEdges map[string]map[string]any) bool {
	for _, id := range write.CreatedNodeIDs {
		if afterNodes[id] == nil {
			return false
		}
	}
	for _, id := range write.UpdatedNodeIDs {
		if beforeNodes[id] == nil || afterNodes[id] == nil {
			return false
		}
	}
	for _, id := range write.DeletedNodeIDs {
		if beforeNodes[id] == nil {
			return false
		}
	}
	for _, id := range write.CreatedEdgeIDs {
		if afterEdges[id] == nil {
			return false
		}
	}
	for _, id := range write.DeletedEdgeIDs {
		if beforeEdges[id] == nil {
			return false
		}
	}
	return true
}

func canSurgicallyRevertMaps(write *ExternalCanvasWrite, beforeNodes, afterNodes, beforeEdges, afterEdges map[string]map[string]any, currentDoc map[string]any) bool {
	currentNodes := indexDocItems(canvasNodes(currentDoc))
	for _, id := range write.CreatedNodeIDs {
		if !reflect.DeepEqual(afterNodes[id], currentNodes[id]) {
			return false
		}
	}
	for _, id := range write.UpdatedNodeIDs {
		if beforeNodes[id] == nil || !reflect.DeepEqual(afterNodes[id], currentNodes[id]) {
			return false
		}
	}
	for _, id := range write.DeletedNodeIDs {
		if beforeNodes[id] == nil || currentNodes[id] != nil {
			return false
		}
	}
	currentEdges := indexDocItems(anySlice(currentDoc["connections"]))
	for _, id := range write.CreatedEdgeIDs {
		if !reflect.DeepEqual(afterEdges[id], currentEdges[id]) {
			return false
		}
	}
	for _, id := range write.DeletedEdgeIDs {
		if beforeEdges[id] == nil || currentEdges[id] != nil {
			return false
		}
	}
	return true
}

func applySurgicalRevertMaps(write *ExternalCanvasWrite, beforeNodes, beforeEdges map[string]map[string]any, currentDoc map[string]any, currentRev int64) map[string]any {
	createdSet := make(map[string]bool, len(write.CreatedNodeIDs))
	for _, id := range write.CreatedNodeIDs {
		createdSet[id] = true
	}
	updatedSet := make(map[string]bool, len(write.UpdatedNodeIDs))
	for _, id := range write.UpdatedNodeIDs {
		updatedSet[id] = true
	}
	nextNodes := make([]any, 0, len(canvasNodes(currentDoc))+len(write.DeletedNodeIDs))
	for _, raw := range canvasNodes(currentDoc) {
		node, ok := raw.(map[string]any)
		if !ok {
			nextNodes = append(nextNodes, raw)
			continue
		}
		id, _ := node["id"].(string)
		if createdSet[id] {
			continue
		}
		if updatedSet[id] && beforeNodes[id] != nil {
			nextNodes = append(nextNodes, beforeNodes[id])
			continue
		}
		nextNodes = append(nextNodes, raw)
	}
	for _, id := range write.DeletedNodeIDs {
		if prev := beforeNodes[id]; prev != nil {
			nextNodes = append(nextNodes, prev)
		}
	}
	currentDoc["nodes"] = nextNodes

	createdEdges := make(map[string]bool, len(write.CreatedEdgeIDs))
	for _, id := range write.CreatedEdgeIDs {
		createdEdges[id] = true
	}
	nextEdges := make([]any, 0, len(anySlice(currentDoc["connections"]))+len(write.DeletedEdgeIDs))
	for _, raw := range anySlice(currentDoc["connections"]) {
		edge, ok := raw.(map[string]any)
		if !ok {
			nextEdges = append(nextEdges, raw)
			continue
		}
		id, _ := edge["id"].(string)
		if createdEdges[id] {
			continue
		}
		nextEdges = append(nextEdges, raw)
	}
	for _, id := range write.DeletedEdgeIDs {
		if prev := beforeEdges[id]; prev != nil {
			nextEdges = append(nextEdges, prev)
		}
	}
	currentDoc["connections"] = nextEdges
	currentDoc["id"] = write.CanvasID
	currentDoc["revision"] = currentRev
	return currentDoc
}

// clearSupersededDocumentSnapshotsInTx drops bulky BeforeDocument snapshots from
// earlier DocumentUpdated external writes on the same canvas once a newer write
// advances the canvas revision, since whole-document undo only succeeds when
// currentRevision == write.RevisionAfter.
func clearSupersededDocumentSnapshotsInTx(tx *gorm.DB, userID, canvasID, excludeRecordID string, newerRevision int64) error {
	if tx == nil || strings.TrimSpace(canvasID) == "" || newerRevision <= 0 {
		return nil
	}
	var candidates []model.AgentOpRecord
	if err := tx.Select("user_id, op_id, result_json").
		Where("user_id = ? AND op = ? AND payload_hash = ? AND status = ? AND op_id != ? AND INSTR(result_json, ?) > 0",
			userID, canvasWriteOpName, strings.TrimSpace(canvasID), "write:active", excludeRecordID, `"beforeDocument"`).
		Find(&candidates).Error; err != nil {
		return err
	}
	for _, rec := range candidates {
		var prev ExternalCanvasWrite
		if json.Unmarshal([]byte(rec.ResultJSON), &prev) != nil {
			continue
		}
		if !prev.DocumentUpdated || prev.RevisionAfter >= newerRevision {
			continue
		}
		if len(prev.BeforeDocument) == 0 && len(prev.AfterDocument) == 0 {
			continue
		}
		prev.BeforeDocument = nil
		prev.AfterDocument = nil
		encoded, err := json.Marshal(prev)
		if err != nil {
			return err
		}
		if err := tx.Model(&model.AgentOpRecord{}).
			Where("user_id = ? AND op_id = ?", rec.UserID, rec.OpID).
			Update("result_json", string(encoded)).Error; err != nil {
			return err
		}
	}
	return nil
}

func pruneCanvasWritesInTx(tx *gorm.DB, userID, canvasID string, external bool) (int64, error) {
	if tx == nil || strings.TrimSpace(userID) == "" || strings.TrimSpace(canvasID) == "" {
		return 0, nil
	}
	trimmedCanvas := strings.TrimSpace(canvasID)
	if external {
		res := tx.Exec(`DELETE FROM agent_op_records
			WHERE rowid IN (
				SELECT rowid FROM agent_op_records
				WHERE user_id = ? AND op = ? AND payload_hash = ? AND status IN ('write:active', 'write:undone')
				ORDER BY created_at DESC, rowid DESC
				LIMIT -1 OFFSET ?
			)`, userID, canvasWriteOpName, trimmedCanvas, externalWriteRetentionLimit)
		return res.RowsAffected, res.Error
	}
	res := tx.Exec(`DELETE FROM agent_op_records
		WHERE rowid IN (
			SELECT rowid FROM agent_op_records
			WHERE user_id = ? AND op = ? AND payload_hash = ? AND status = 'write:internal'
			ORDER BY created_at DESC, rowid DESC
			LIMIT -1 OFFSET ?
		)`, userID, canvasWriteOpName, trimmedCanvas, internalWriteRetentionLimit)
	return res.RowsAffected, res.Error
}
