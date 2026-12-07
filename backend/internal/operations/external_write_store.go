package operations

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"time"

	"gorm.io/gorm"

	"infinite-canvas/backend/internal/canvas"
	"infinite-canvas/backend/internal/model"
)

const canvasWriteOpName = "canvas.external.write"

func canvasWriteOpID(opID string) string {
	return "external-write:" + strings.TrimSpace(opID)
}

type CanvasNodeRef struct {
	ID     string `json:"id"`
	Title  string `json:"title,omitempty"`
	Type   string `json:"type,omitempty"`
	Change string `json:"change,omitempty"`
}

type ExternalCanvasWrite struct {
	OpID              string                     `json:"opId"`
	CanvasID          string                     `json:"canvasId"`
	Op                string                     `json:"op"`
	CallerKind        CallerKind                 `json:"callerKind"`
	ClientID          string                     `json:"clientId,omitempty"`
	ClientLabel       string                     `json:"clientLabel"`
	TurnID            string                     `json:"turnId,omitempty"`
	RevisionBefore    int64                      `json:"revisionBefore"`
	RevisionAfter     int64                      `json:"revisionAfter"`
	Summary           string                     `json:"summary"`
	ChangedNodeIDs    []string                   `json:"changedNodeIds"`
	CreatedNodeIDs    []string                   `json:"createdNodeIds,omitempty"`
	UpdatedNodeIDs    []string                   `json:"updatedNodeIds,omitempty"`
	DeletedNodeIDs    []string                   `json:"deletedNodeIds,omitempty"`
	CreatedEdgeIDs    []string                   `json:"createdEdgeIds,omitempty"`
	DeletedEdgeIDs    []string                   `json:"deletedEdgeIds,omitempty"`
	TimelineUpdated   bool                       `json:"timelineUpdated,omitempty"`
	DocumentUpdated   bool                       `json:"documentUpdated,omitempty"`
	ModifiedNodes     []CanvasNodeRef            `json:"modifiedNodes,omitempty"`
	StorageVersion    int                        `json:"storageVersion,omitempty"`
	BeforeNodes       map[string]json.RawMessage `json:"beforeNodes,omitempty"`
	AfterNodes        map[string]json.RawMessage `json:"afterNodes,omitempty"`
	BeforeEdges       map[string]json.RawMessage `json:"beforeEdges,omitempty"`
	AfterEdges        map[string]json.RawMessage `json:"afterEdges,omitempty"`
	BeforeTimeline    json.RawMessage            `json:"beforeTimeline,omitempty"`
	HadBeforeTimeline bool                       `json:"hadBeforeTimeline,omitempty"`
	AfterDocumentHash string                     `json:"afterDocumentHash,omitempty"`
	BeforeDocument    json.RawMessage            `json:"beforeDocument,omitempty"`
	AfterDocument     json.RawMessage            `json:"afterDocument,omitempty"`
	Undone            bool                       `json:"undone"`
	UndoneRevision    int64                      `json:"undoneRevision,omitempty"`
	CreatedAt         string                     `json:"createdAt"`
	UpdatedAt         string                     `json:"updatedAt"`
}

type ExternalCanvasWriteUndoResult struct {
	CanvasID        string              `json:"canvasId"`
	OpID            string              `json:"opId"`
	ClientID        string              `json:"clientId,omitempty"`
	ClientLabel     string              `json:"clientLabel"`
	Revision        int64               `json:"revision"`
	RestoredNodeIDs []string            `json:"restoredNodeIds"`
	Undone          bool                `json:"undone"`
	Write           ExternalCanvasWrite `json:"write"`
}

func (w ExternalCanvasWrite) IsExternal() bool {
	if strings.TrimSpace(w.TurnID) != "" || w.CallerKind == CallerAssistant {
		return false
	}
	if w.Op == "canvas.task.bind" || w.Op == "conversation.message.attach" {
		return false
	}
	if w.CallerKind == CallerExternal {
		return true
	}
	id := strings.TrimSpace(w.ClientID)
	label := strings.TrimSpace(w.ClientLabel)
	return w.CallerKind == CallerManual && (id == "owner-token" || label == "owner-token")
}

func (w ExternalCanvasWrite) PublicView() ExternalCanvasWrite {
	out := w
	out.clearUndoPayloads()
	out.StorageVersion = 0
	if out.ChangedNodeIDs == nil {
		out.ChangedNodeIDs = []string{}
	}
	if out.ModifiedNodes == nil {
		out.ModifiedNodes = []CanvasNodeRef{}
	}
	return out
}

func BuildCanvasCreateWriteRecord(opID, canvasID, turnID string, caller Caller, afterRaw []byte) (*ExternalCanvasWrite, bool) {
	if strings.TrimSpace(opID) == "" || strings.TrimSpace(canvasID) == "" || len(afterRaw) == 0 {
		return nil, false
	}
	var afterDoc map[string]any
	if json.Unmarshal(afterRaw, &afterDoc) != nil {
		return nil, false
	}
	revAfter := canvasRevision(afterDoc)
	if revAfter <= 0 {
		revAfter = 1
	}
	title, _ := afterDoc["title"].(string)
	title = strings.TrimSpace(title)
	summary := "新建画布"
	if title != "" {
		summary = "新建画布 " + title
	}
	now := time.Now().UTC().Format(time.RFC3339)
	write := &ExternalCanvasWrite{
		OpID:            strings.TrimSpace(opID),
		CanvasID:        strings.TrimSpace(canvasID),
		Op:              "canvas.create",
		CallerKind:      caller.Kind,
		ClientID:        strings.TrimSpace(caller.ClientID),
		ClientLabel:     caller.EffectiveClientLabel(),
		TurnID:          strings.TrimSpace(turnID),
		RevisionBefore:  0,
		RevisionAfter:   revAfter,
		Summary:         summary,
		ChangedNodeIDs:  []string{},
		DocumentUpdated: true,
		ModifiedNodes:   []CanvasNodeRef{},
		StorageVersion:  externalWriteStorageVersionDelta,
		CreatedAt:       now,
		UpdatedAt:       now,
	}
	if write.IsExternal() {
		write.AfterDocumentHash = canonicalDocumentHash(afterRaw)
	}
	return write, true
}

func BuildCanvasWriteRecord(opID, opName, canvasID, turnID string, caller Caller, beforeRaw, afterRaw []byte) (*ExternalCanvasWrite, bool) {
	if strings.TrimSpace(opID) == "" || strings.TrimSpace(canvasID) == "" || len(beforeRaw) == 0 || len(afterRaw) == 0 {
		return nil, false
	}
	var beforeDoc, afterDoc map[string]any
	if json.Unmarshal(beforeRaw, &beforeDoc) != nil || json.Unmarshal(afterRaw, &afterDoc) != nil {
		return nil, false
	}
	revBefore := canvasRevision(beforeDoc)
	revAfter := canvasRevision(afterDoc)
	if revAfter <= revBefore {
		return nil, false
	}
	createdIDs, updatedIDs, deletedIDs, modifiedNodes := diffCanvasNodes(beforeDoc, afterDoc)
	createdEdges, deletedEdges := diffCanvasEdges(beforeDoc, afterDoc)
	timelineUpdated := !reflect.DeepEqual(beforeDoc["timeline"], afterDoc["timeline"])
	changedIDs := make([]string, 0, len(createdIDs)+len(updatedIDs)+len(deletedIDs))
	for _, list := range [][]string{createdIDs, updatedIDs, deletedIDs} {
		for _, id := range list {
			if id != "" && !slices.Contains(changedIDs, id) {
				changedIDs = append(changedIDs, id)
			}
		}
	}
	documentUpdated := opName == "canvas.document.commit" || opName == "canvas.document.patch"
	if !documentUpdated && !timelineUpdated && len(changedIDs) == 0 && len(createdEdges) == 0 && len(deletedEdges) == 0 {
		documentUpdated = true
	}
	now := time.Now().UTC().Format(time.RFC3339)
	write := &ExternalCanvasWrite{
		OpID:            strings.TrimSpace(opID),
		CanvasID:        strings.TrimSpace(canvasID),
		Op:              strings.TrimSpace(opName),
		CallerKind:      caller.Kind,
		ClientID:        strings.TrimSpace(caller.ClientID),
		ClientLabel:     caller.EffectiveClientLabel(),
		TurnID:          strings.TrimSpace(turnID),
		RevisionBefore:  revBefore,
		RevisionAfter:   revAfter,
		Summary:         summarizeCanvasWrite(opName, modifiedNodes, createdEdges, deletedEdges, timelineUpdated),
		ChangedNodeIDs:  changedIDs,
		CreatedNodeIDs:  createdIDs,
		UpdatedNodeIDs:  updatedIDs,
		DeletedNodeIDs:  deletedIDs,
		CreatedEdgeIDs:  createdEdges,
		DeletedEdgeIDs:  deletedEdges,
		TimelineUpdated: timelineUpdated,
		DocumentUpdated: documentUpdated,
		ModifiedNodes:   modifiedNodes,
		CreatedAt:       now,
		UpdatedAt:       now,
	}
	populateExternalWriteDelta(write, beforeDoc, afterDoc, beforeRaw)
	return write, true
}

func diffCanvasNodes(beforeDoc, afterDoc map[string]any) (created, updated, deleted []string, modified []CanvasNodeRef) {
	beforeByID := map[string]map[string]any{}
	beforeOrder := []string{}
	for _, raw := range canvasNodes(beforeDoc) {
		node, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		id, _ := node["id"].(string)
		if id == "" {
			continue
		}
		beforeByID[id] = node
		beforeOrder = append(beforeOrder, id)
	}
	afterByID := map[string]map[string]any{}
	for _, raw := range canvasNodes(afterDoc) {
		node, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		id, _ := node["id"].(string)
		if id == "" {
			continue
		}
		afterByID[id] = node
		prev, existed := beforeByID[id]
		if !existed {
			created = append(created, id)
			modified = append(modified, nodeRefFromMap(node, "created"))
		} else if !reflect.DeepEqual(prev, node) {
			updated = append(updated, id)
			modified = append(modified, nodeRefFromMap(node, "updated"))
		}
	}
	for _, id := range beforeOrder {
		if _, exists := afterByID[id]; !exists {
			deleted = append(deleted, id)
			modified = append(modified, nodeRefFromMap(beforeByID[id], "deleted"))
		}
	}
	return created, updated, deleted, modified
}

func diffCanvasEdges(beforeDoc, afterDoc map[string]any) (created, deleted []string) {
	beforeEdges := map[string]bool{}
	beforeList, _ := beforeDoc["connections"].([]any)
	for _, raw := range beforeList {
		if edge, ok := raw.(map[string]any); ok {
			if id, _ := edge["id"].(string); id != "" {
				beforeEdges[id] = true
			}
		}
	}
	afterEdges := map[string]bool{}
	afterList, _ := afterDoc["connections"].([]any)
	for _, raw := range afterList {
		if edge, ok := raw.(map[string]any); ok {
			if id, _ := edge["id"].(string); id != "" {
				afterEdges[id] = true
				if !beforeEdges[id] {
					created = append(created, id)
				}
			}
		}
	}
	for _, raw := range beforeList {
		if edge, ok := raw.(map[string]any); ok {
			if id, _ := edge["id"].(string); id != "" && !afterEdges[id] {
				deleted = append(deleted, id)
			}
		}
	}
	return created, deleted
}

func nodeRefFromMap(node map[string]any, change string) CanvasNodeRef {
	id, _ := node["id"].(string)
	title, _ := node["title"].(string)
	nodeType, _ := node["type"].(string)
	return CanvasNodeRef{
		ID:     id,
		Title:  strings.TrimSpace(title),
		Type:   strings.TrimSpace(nodeType),
		Change: change,
	}
}

func summarizeCanvasWrite(opName string, nodes []CanvasNodeRef, createdEdges, deletedEdges []string, timelineUpdated bool) string {
	var createdTitles, updatedTitles, deletedTitles []string
	for _, n := range nodes {
		label := n.Title
		if label == "" {
			label = n.ID
		}
		switch n.Change {
		case "created":
			createdTitles = append(createdTitles, label)
		case "updated":
			updatedTitles = append(updatedTitles, label)
		case "deleted":
			deletedTitles = append(deletedTitles, label)
		}
	}
	parts := []string{}
	if len(createdTitles) > 0 {
		parts = append(parts, "新增 "+formatTitleSample(createdTitles))
	}
	if len(updatedTitles) > 0 {
		parts = append(parts, "修改 "+formatTitleSample(updatedTitles))
	}
	if len(deletedTitles) > 0 {
		parts = append(parts, "删除 "+formatTitleSample(deletedTitles))
	}
	if len(createdEdges) > 0 || len(deletedEdges) > 0 {
		parts = append(parts, "调整连线")
	}
	if timelineUpdated {
		parts = append(parts, "更新时间线")
	}
	if len(parts) == 0 {
		return "更新画布 (" + opName + ")"
	}
	return strings.Join(parts, " · ")
}

func formatTitleSample(titles []string) string {
	if len(titles) <= 2 {
		return strings.Join(titles, "、")
	}
	return fmt.Sprintf("%s 等 %d 个节点", strings.Join(titles[:2], "、"), len(titles))
}

func UpsertCanvasWriteInTx(tx *gorm.DB, userID string, write ExternalCanvasWrite) error {
	if tx == nil || strings.TrimSpace(write.OpID) == "" || strings.TrimSpace(write.CanvasID) == "" {
		return nil
	}
	canvasID := strings.TrimSpace(write.CanvasID)
	toStore := write
	isExternal := write.IsExternal()
	status := "write:internal"
	if isExternal {
		status = "write:active"
		if write.Undone {
			status = "write:undone"
			toStore.clearUndoPayloads()
		} else if toStore.DocumentUpdated {
			toStore.AfterDocument = nil
		}
	} else {
		// 非外部写入（桌面自动保存、内置助手、后台任务绑定）只保留轻量节点变更摘要供冲突诊断使用，不存撤销快照。
		toStore.clearUndoPayloads()
	}
	encoded, err := json.Marshal(toStore)
	if err != nil {
		return err
	}
	recordID := canvasWriteOpID(write.OpID)
	var existing model.AgentOpRecord
	findErr := tx.Where("user_id = ? AND op_id = ?", userID, recordID).First(&existing).Error
	if errors.Is(findErr, gorm.ErrRecordNotFound) {
		if err := tx.Create(&model.AgentOpRecord{
			UserID:      userID,
			OpID:        recordID,
			Op:          canvasWriteOpName,
			PayloadHash: canvasID,
			Status:      status,
			ResultJSON:  string(encoded),
			CallerKind:  string(write.CallerKind),
			ClientID:    write.ClientID,
			ClientLabel: write.ClientLabel,
		}).Error; err != nil {
			return err
		}
	} else if findErr != nil {
		return findErr
	} else if err := tx.Model(&model.AgentOpRecord{}).Where("user_id = ? AND op_id = ?", userID, recordID).Updates(map[string]any{
		"payload_hash": canvasID,
		"status":       status,
		"result_json":  string(encoded),
		"caller_kind":  string(write.CallerKind),
		"client_id":    write.ClientID,
		"client_label": write.ClientLabel,
	}).Error; err != nil {
		return err
	}
	if !write.Undone && write.RevisionAfter > 0 {
		if err := clearSupersededDocumentSnapshotsInTx(tx, userID, canvasID, recordID, write.RevisionAfter); err != nil {
			return err
		}
	}
	_, err = pruneCanvasWritesInTx(tx, userID, canvasID, isExternal)
	return err
}

func (s *Store) ListExternalCanvasWrites(userID, canvasID string) ([]ExternalCanvasWrite, error) {
	if !s.Available() {
		return []ExternalCanvasWrite{}, nil
	}
	query := s.db.Where("user_id = ? AND op = ? AND status IN ?", userID, canvasWriteOpName, []string{"write:active", "write:undone"})
	if trimmed := strings.TrimSpace(canvasID); trimmed != "" {
		query = query.Where("payload_hash = ?", trimmed)
	}
	var records []model.AgentOpRecord
	if err := query.Order("created_at DESC, rowid DESC").Limit(externalWriteRetentionLimit).Find(&records).Error; err != nil {
		return nil, AsError(err)
	}
	writes := make([]ExternalCanvasWrite, 0, len(records))
	for _, rec := range records {
		var item ExternalCanvasWrite
		if json.Unmarshal([]byte(rec.ResultJSON), &item) != nil {
			continue
		}
		if !item.IsExternal() {
			continue
		}
		writes = append(writes, item.PublicView())
	}
	return writes, nil
}

func (s *Store) UndoExternalCanvasWrite(ctx context.Context, binder DomainBinder, userID, canvasID, opID string, restrictClientID ...string) (*ExternalCanvasWriteUndoResult, error) {
	if !s.Available() {
		return nil, newError(CodeInternal, "op_store_unavailable", "操作记录存储不可用", nil)
	}
	if binder == nil {
		return nil, newError(CodeInternal, "op_domain_unavailable", "操作域绑定不可用", nil)
	}
	if ctx == nil {
		ctx = context.Background()
	}
	requiredClientID := ""
	if len(restrictClientID) > 0 {
		requiredClientID = strings.TrimSpace(restrictClientID[0])
	}
	var result *ExternalCanvasWriteUndoResult
	err := s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		write, findErr := findExternalWriteForUndoInTx(tx, userID, canvasID, opID, requiredClientID)
		if findErr != nil {
			return findErr
		}
		if write.Undone {
			return Conflict("already_undone", "这次外部改动已经撤销过了", map[string]any{
				"opId":           write.OpID,
				"undoneRevision": write.UndoneRevision,
			})
		}
		domain := binder.BindDomain(tx)
		if domain == nil {
			return newError(CodeInternal, "op_domain_unavailable", "操作域绑定不可用", nil)
		}
		currentRaw, readErr := domain.UserCanvasProject(userID, write.CanvasID)
		if readErr != nil {
			return mapDomainError(readErr)
		}
		var currentDoc map[string]any
		if err := json.Unmarshal(currentRaw, &currentDoc); err != nil {
			return AsError(err)
		}
		currentRev := canvasRevision(currentDoc)
		if write.Op == "canvas.create" {
			if currentRev != write.RevisionAfter {
				return Conflict("canvas_changed_since_write", "画布在该次外部创建后又被修改，已停止删除", map[string]any{
					"currentRevision": currentRev,
					"writeRevision":   write.RevisionAfter,
				})
			}
			createdInstanceMatch := true
			if hash := strings.TrimSpace(write.AfterDocumentHash); hash != "" {
				createdInstanceMatch = canonicalDocumentHash(currentRaw) == hash
			} else if len(write.AfterDocument) > 0 {
				var createdDoc map[string]any
				if json.Unmarshal(write.AfterDocument, &createdDoc) == nil {
					createdInstanceMatch = reflect.DeepEqual(createdDoc, currentDoc)
				}
			} else if write.StorageVersion >= externalWriteStorageVersionDelta {
				return PreconditionFailed("missing_undo_snapshot", "该次写入缺少撤销快照", nil)
			}
			if !createdInstanceMatch {
				return Conflict("canvas_changed_since_write", "画布在该次外部创建后又被修改，已停止删除", map[string]any{
					"currentRevision": currentRev,
					"writeRevision":   write.RevisionAfter,
				})
			}
			deleter, ok := domain.(CanvasProjectCreator)
			if !ok {
				return Unsupported("canvas_delete_unavailable", "当前工作区无法撤销新建画布")
			}
			if delErr := deleter.DeleteUserCanvasProject(userID, write.CanvasID); delErr != nil {
				return mapDomainError(delErr)
			}
			write.Undone = true
			write.UndoneRevision = 0
			write.clearUndoPayloads()
			write.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
			if err := UpsertCanvasWriteInTx(tx, userID, *write); err != nil {
				return AsError(err)
			}
			result = &ExternalCanvasWriteUndoResult{
				CanvasID:        write.CanvasID,
				OpID:            write.OpID,
				ClientID:        write.ClientID,
				ClientLabel:     write.ClientLabel,
				Revision:        0,
				RestoredNodeIDs: []string{},
				Undone:          true,
				Write:           write.PublicView(),
			}
			return nil
		}
		restoredDoc, restoreErr := buildRestoredDocumentForExternalUndo(write, currentDoc, currentRev)
		if restoreErr != nil {
			return restoreErr
		}
		encoded, err := json.Marshal(restoredDoc)
		if err != nil {
			return AsError(err)
		}
		_, hasRestoredTimeline := restoredDoc["timeline"]
		removingTimeline := write.TimelineUpdated && (!hasRestoredTimeline || restoredDoc["timeline"] == nil)
		var summary canvas.UserDataSummary
		var commitErr error
		if creator, ok := domain.(CanvasProjectCreator); ok && removingTimeline {
			summary, commitErr = creator.UpsertUserCanvasProject(userID, encoded)
		} else {
			if removingTimeline {
				restoredDoc["timeline"] = nil
				if reencoded, reErr := json.Marshal(restoredDoc); reErr == nil {
					encoded = reencoded
				}
			}
			summary, _, commitErr = domain.CommitUserCanvasDocument(userID, write.CanvasID, currentRev, encoded)
		}
		if commitErr != nil {
			return mapDomainError(commitErr)
		}
		write.Undone = true
		write.UndoneRevision = summary.Revision
		write.clearUndoPayloads()
		write.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
		if err := UpsertCanvasWriteInTx(tx, userID, *write); err != nil {
			return AsError(err)
		}
		result = &ExternalCanvasWriteUndoResult{
			CanvasID:        write.CanvasID,
			OpID:            write.OpID,
			ClientID:        write.ClientID,
			ClientLabel:     write.ClientLabel,
			Revision:        summary.Revision,
			RestoredNodeIDs: write.ChangedNodeIDs,
			Undone:          true,
			Write:           write.PublicView(),
		}
		return nil
	})
	if err != nil {
		return nil, AsError(err)
	}
	return result, nil
}

func findExternalWriteForUndoInTx(tx *gorm.DB, userID, canvasID, opID, requiredClientID string) (*ExternalCanvasWrite, error) {
	trimmedOpID := strings.TrimSpace(opID)
	trimmedCanvasID := strings.TrimSpace(canvasID)
	if trimmedOpID != "" && trimmedOpID != "latest" {
		var rec model.AgentOpRecord
		err := tx.Where("user_id = ? AND op_id = ?", userID, canvasWriteOpID(trimmedOpID)).First(&rec).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, NotFound("external_write_not_found", "未找到对应的外部写入记录")
		}
		if err != nil {
			return nil, AsError(err)
		}
		var write ExternalCanvasWrite
		if err := json.Unmarshal([]byte(rec.ResultJSON), &write); err != nil {
			return nil, AsError(err)
		}
		if !write.IsExternal() || (trimmedCanvasID != "" && write.CanvasID != trimmedCanvasID) {
			return nil, NotFound("external_write_not_found", "未找到对应的外部写入记录")
		}
		if requiredClientID != "" && strings.TrimSpace(write.ClientID) != requiredClientID {
			return nil, PermissionDenied("permission_denied", "外部客户端只能撤销自己发起的写入")
		}
		return &write, nil
	}
	if trimmedCanvasID == "" {
		return nil, InvalidArg("invalid_params", "需要指定 opId 或 canvasId")
	}
	query := tx.Where("user_id = ? AND op = ? AND payload_hash = ? AND status = ?", userID, canvasWriteOpName, trimmedCanvasID, "write:active")
	if requiredClientID != "" {
		query = query.Where("client_id = ?", requiredClientID)
	}
	var records []model.AgentOpRecord
	if err := query.Order("created_at DESC, rowid DESC").Limit(5).Find(&records).Error; err != nil {
		return nil, AsError(err)
	}
	for _, rec := range records {
		var write ExternalCanvasWrite
		if json.Unmarshal([]byte(rec.ResultJSON), &write) != nil {
			continue
		}
		if write.IsExternal() && !write.Undone {
			return &write, nil
		}
	}
	return nil, NotFound("external_write_not_found", "当前画布没有可撤销的外部写入")
}

func indexDocItems(items []any) map[string]map[string]any {
	out := make(map[string]map[string]any, len(items))
	for _, raw := range items {
		if item, ok := raw.(map[string]any); ok {
			if id, _ := item["id"].(string); id != "" {
				out[id] = item
			}
		}
	}
	return out
}

func anySlice(value any) []any {
	if list, ok := value.([]any); ok {
		return list
	}
	return nil
}

func EnrichCanvasConflictErrorInTx(tx *gorm.DB, domain Domain, userID, canvasID string, expectedRevision *int64, currentRaw []byte, opErr *Error) {
	if opErr == nil || opErr.Code != CodeConflict || (opErr.Reason != "stale_revision" && opErr.Reason != "revision_conflict") {
		return
	}
	trimmedCanvasID := strings.TrimSpace(canvasID)
	if len(currentRaw) == 0 && domain != nil && trimmedCanvasID != "" {
		currentRaw, _ = domain.UserCanvasProject(userID, trimmedCanvasID)
	}
	if len(currentRaw) == 0 {
		return
	}
	var currentDoc map[string]any
	if json.Unmarshal(currentRaw, &currentDoc) != nil {
		return
	}
	currentRev := canvasRevision(currentDoc)
	if opErr.Details == nil {
		opErr.Details = map[string]any{}
	}
	opErr.Details["currentRevision"] = currentRev
	expRev := int64(0)
	if expectedRevision != nil {
		expRev = *expectedRevision
		opErr.Details["expectedRevision"] = expRev
	}
	var modifiedNodes []CanvasNodeRef
	var modifiedNodeIDs []string
	if tx != nil && trimmedCanvasID != "" {
		var records []model.AgentOpRecord
		if err := tx.Select("result_json").Where("user_id = ? AND op = ? AND payload_hash = ?", userID, canvasWriteOpName, trimmedCanvasID).
			Order("created_at DESC, rowid DESC").Limit(internalWriteRetentionLimit).Find(&records).Error; err == nil {
			slices.Reverse(records)
			seen := map[string]bool{}
			for _, rec := range records {
				var write struct {
					RevisionAfter int64           `json:"revisionAfter"`
					Undone        bool            `json:"undone"`
					ModifiedNodes []CanvasNodeRef `json:"modifiedNodes"`
				}
				if json.Unmarshal([]byte(rec.ResultJSON), &write) != nil {
					continue
				}
				if write.Undone || write.RevisionAfter <= expRev || write.RevisionAfter > currentRev {
					continue
				}
				for _, node := range write.ModifiedNodes {
					if node.ID == "" {
						continue
					}
					if !seen[node.ID] {
						seen[node.ID] = true
						modifiedNodeIDs = append(modifiedNodeIDs, node.ID)
						modifiedNodes = append(modifiedNodes, node)
					}
				}
			}
		}
	}
	if modifiedNodeIDs == nil {
		modifiedNodeIDs = []string{}
	}
	if modifiedNodes == nil {
		modifiedNodes = []CanvasNodeRef{}
	}
	opErr.Details["modifiedNodeIds"] = modifiedNodeIDs
	opErr.Details["modifiedNodes"] = modifiedNodes
}
