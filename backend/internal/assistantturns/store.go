package assistantturns

import (
	"encoding/json"
	"errors"
	"qisitv/backend/internal/skills"
	"strings"
	"time"

	"qisitv/backend/internal/model"
	"qisitv/backend/internal/repository"

	"gorm.io/gorm"
)

// Store is the SQLite-backed round ledger. Callers pass a transaction when
// the round write must share a commit with canvas mutation.
type Store interface {
	Available() bool
	DB() *gorm.DB
	Get(tx *gorm.DB, turnID string) (*model.AssistantTurn, error)
	Insert(tx *gorm.DB, row *model.AssistantTurn) (bool, error)
	Save(tx *gorm.DB, row *model.AssistantTurn) error
	CompactDocuments(tx *gorm.DB, turnIDs []string) error
	ListPrunable(tx *gorm.DB, retain int) ([]string, error)
	CountReceipts(tx *gorm.DB, turnID string) (int64, error)
	SucceededByTurn(tx *gorm.DB, userID, turnID string) ([]model.AgentOpRecord, error)
	OpsByIDs(tx *gorm.DB, userID string, ids []string) ([]model.AgentOpRecord, error)
}

type gormStore struct {
	repo *repository.Repository
}

// NewStore binds the round ledger to a workspace repository.
func NewStore(repo *repository.Repository) Store {
	if repo == nil {
		return gormStore{}
	}
	return gormStore{repo: repo}
}

func (s gormStore) Available() bool { return s.repo != nil && s.repo.DB() != nil }

func (s gormStore) DB() *gorm.DB {
	if s.repo == nil {
		return nil
	}
	return s.repo.DB()
}

func (s gormStore) ReadDB() *gorm.DB {
	if s.repo == nil {
		return nil
	}
	return s.repo.ReadDB()
}

type readDBStore interface {
	ReadDB() *gorm.DB
}

func (s *Service) readDB() *gorm.DB {
	if s == nil || s.store == nil {
		return nil
	}
	if reader, ok := s.store.(readDBStore); ok {
		if db := reader.ReadDB(); db != nil {
			return db
		}
	}
	return s.store.DB()
}

func (s gormStore) Get(tx *gorm.DB, turnID string) (*model.AssistantTurn, error) {
	return s.repo.AssistantTurnByID(tx, turnID)
}

func (s gormStore) Insert(tx *gorm.DB, row *model.AssistantTurn) (bool, error) {
	return s.repo.InsertAssistantTurn(tx, row)
}

func (s gormStore) Save(tx *gorm.DB, row *model.AssistantTurn) error {
	return s.repo.SaveAssistantTurn(tx, row)
}

func (s gormStore) CompactDocuments(tx *gorm.DB, turnIDs []string) error {
	return s.repo.CompactAssistantTurnDocuments(tx, turnIDs)
}

func (s gormStore) ListPrunable(tx *gorm.DB, retain int) ([]string, error) {
	return s.repo.ListPrunableAssistantTurns(tx, retain)
}

func (s gormStore) CountReceipts(tx *gorm.DB, turnID string) (int64, error) {
	return s.repo.CountAgentOpReceiptsByTurn(tx, turnID)
}

func (s gormStore) SucceededByTurn(tx *gorm.DB, userID, turnID string) ([]model.AgentOpRecord, error) {
	return s.repo.SucceededAgentOpsByTurn(tx, userID, turnID)
}

func (s gormStore) OpsByIDs(tx *gorm.DB, userID string, ids []string) ([]model.AgentOpRecord, error) {
	return s.repo.AgentOpsByIDs(tx, userID, ids)
}

func encodeStringList(values []string) string {
	normalized := uniqueSorted(values)
	if len(normalized) == 0 {
		return ""
	}
	raw, err := json.Marshal(normalized)
	if err != nil {
		return "[]"
	}
	return string(raw)
}

func decodeStringList(raw string) ([]string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, nil
	}
	var values []string
	if err := json.Unmarshal([]byte(trimmed), &values); err != nil {
		return nil, errCorruptStored()
	}
	return uniqueSorted(values), nil
}

func encodeExternalAssetRefs(values []ExternalAssetRef) string {
	normalized := NormalizeExternalAssetRefs(values)
	if len(normalized) == 0 {
		return ""
	}
	raw, err := json.Marshal(normalized)
	if err != nil {
		return ""
	}
	return string(raw)
}

func decodeExternalAssetRefs(raw string) ([]ExternalAssetRef, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, nil
	}
	var values []ExternalAssetRef
	if err := json.Unmarshal([]byte(trimmed), &values); err != nil {
		return nil, errCorruptStored()
	}
	return NormalizeExternalAssetRefs(values), nil
}

func recordFromModel(row *model.AssistantTurn) (Record, error) {
	if row == nil {
		return Record{}, nil
	}
	selected, err := decodeStringList(row.SelectedNodeIDs)
	if err != nil {
		return Record{}, err
	}
	referencedAssets, err := decodeStringList(row.ReferencedAssetIDs)
	if err != nil {
		return Record{}, err
	}
	referencedCanvas, err := decodeStringList(row.ReferencedCanvasIDs)
	if err != nil {
		return Record{}, err
	}
	referencedResources, err := decodeStringList(row.ReferencedResourceIDs)
	if err != nil {
		return Record{}, err
	}
	externalAssets, err := decodeExternalAssetRefs(row.ReferencedExternalAssetsJSON)
	if err != nil {
		return Record{}, err
	}
	associatedAssets, err := decodeStringList(row.AssociatedAssetIDs)
	if err != nil {
		return Record{}, err
	}
	associatedTasks, err := decodeStringList(row.AssociatedTaskIDs)
	if err != nil {
		return Record{}, err
	}
	var pins []skills.Pin
	if strings.TrimSpace(row.SkillPinsJSON) != "" {
		if err := json.Unmarshal([]byte(row.SkillPinsJSON), &pins); err != nil {
			return Record{}, errCorruptStored()
		}
	}
	seen := map[string]bool{}
	for _, pin := range pins {
		if skills.ValidatePin(pin) != nil || seen[pin.SkillID] {
			return Record{}, errCorruptStored()
		}
		seen[pin.SkillID] = true
	}
	rec := Record{
		ContinuationInvalidated: row.ContinuationInvalidated,

		DurableNativeSources:  row.DurableNativeSources,
		DurableSessionID:      row.DurableSessionID,
		PermissionMode:        Mode(row.PermissionMode),
		TurnID:                row.TurnID,
		UserID:                row.UserID,
		CanvasID:              row.CanvasID,
		RevisionBefore:        row.RevisionBefore,
		CreatedAt:             row.CreatedAt,
		State:                 row.State,
		SelectedNodeIDs:       selected,
		ReferencedAssetIDs:    referencedAssets,
		ReferencedCanvasIDs:   referencedCanvas,
		ReferencedResourceIDs: referencedResources,
		ExternalAssets:        externalAssets,
		AssociatedAssetIDs:    associatedAssets,
		AssociatedTaskIDs:     associatedTasks,
		SkillPins:             SortedSkillPins(pins),
		Undone:                row.Undone,
	}
	if !ValidMode(rec.PermissionMode) {
		return Record{}, errCorruptStored()
	}
	if strings.TrimSpace(row.CanvasSnapshotsJSON) != "" {
		if json.Unmarshal([]byte(row.CanvasSnapshotsJSON), &rec.CanvasSnapshots) != nil {
			return Record{}, errCorruptStored()
		}
	}
	if strings.TrimSpace(row.Document) != "" {
		if !json.Valid([]byte(row.Document)) {
			return Record{}, errCorruptStored()
		}
		rec.Document = json.RawMessage(row.Document)
	}
	if strings.TrimSpace(row.ChangeJSON) != "" {
		var change Change
		if err := json.Unmarshal([]byte(row.ChangeJSON), &change); err != nil {
			return Record{}, errCorruptStored()
		}
		rec.Change = &change
	}
	return rec, nil
}

func recordToModel(rec Record, now time.Time) *model.AssistantTurn {
	pinsJSON, _ := json.Marshal(SortedSkillPins(rec.SkillPins))
	snapshotsJSON, _ := json.Marshal(rec.CanvasSnapshots)
	row := &model.AssistantTurn{
		ContinuationInvalidated: rec.ContinuationInvalidated,

		DurableNativeSources:         rec.DurableNativeSources,
		DurableSessionID:             rec.DurableSessionID,
		PermissionMode:               Mode(rec.PermissionMode),
		CanvasSnapshotsJSON:          string(snapshotsJSON),
		TurnID:                       rec.TurnID,
		UserID:                       rec.UserID,
		CanvasID:                     rec.CanvasID,
		RevisionBefore:               rec.RevisionBefore,
		CreatedAt:                    rec.CreatedAt,
		UpdatedAt:                    now,
		State:                        rec.effectiveState(),
		SelectedNodeIDs:              encodeStringList(rec.SelectedNodeIDs),
		ReferencedAssetIDs:           encodeStringList(rec.ReferencedAssetIDs),
		ReferencedCanvasIDs:          encodeStringList(rec.ReferencedCanvasIDs),
		ReferencedResourceIDs:        encodeStringList(rec.ReferencedResourceIDs),
		ReferencedExternalAssetsJSON: encodeExternalAssetRefs(rec.ExternalAssets),
		AssociatedAssetIDs:           encodeStringList(rec.AssociatedAssetIDs),
		AssociatedTaskIDs:            encodeStringList(rec.AssociatedTaskIDs),
		SkillPinsJSON:                string(pinsJSON),
		Undone:                       rec.Undone,
		Document:                     string(rec.Document),
	}
	if rec.CreatedAt.IsZero() {
		row.CreatedAt = now
	}
	if rec.Change != nil {
		if raw, err := json.Marshal(rec.Change); err == nil {
			row.ChangeJSON = string(raw)
		}
	}
	return row
}

func storeUnavailable() error {
	return errors.New("助手操作回执不可用，已保留撤销快照")
}

func loadSessionExternalAssets(db *gorm.DB, rec Record) ([]ExternalAssetRef, error) {
	if db == nil || strings.TrimSpace(rec.DurableSessionID) == "" || strings.TrimSpace(rec.UserID) == "" {
		return nil, nil
	}
	query := db.Select("turn_id", "referenced_external_assets_json").
		Where("user_id = ? AND durable_session_id = ? AND turn_id <> ? AND referenced_external_assets_json <> ''", rec.UserID, rec.DurableSessionID, rec.TurnID)
	if strings.TrimSpace(rec.CanvasID) != "" {
		query = query.Where("canvas_id = ?", rec.CanvasID)
	}
	var rows []model.AssistantTurn
	if err := query.Order("created_at ASC").Find(&rows).Error; err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, nil
	}
	combined := make([]ExternalAssetRef, 0)
	for _, row := range rows {
		refs, err := decodeExternalAssetRefs(row.ReferencedExternalAssetsJSON)
		if err != nil {
			return nil, err
		}
		combined = append(combined, refs...)
	}
	return NormalizeExternalAssetRefs(combined), nil
}

// LoadTurnExternalAssets loads backend-validated external plugin assets attached
// to turnID and earlier turns of the same Durable session on the same canvas.
func LoadTurnExternalAssets(db *gorm.DB, userID, turnID string) ([]ExternalAssetRef, error) {
	id := NormalizeTurnID(turnID)
	if db == nil || strings.TrimSpace(userID) == "" || id == "" {
		return nil, nil
	}
	var row model.AssistantTurn
	err := db.Select("turn_id", "user_id", "canvas_id", "durable_session_id", "referenced_external_assets_json").
		Where("turn_id = ? AND user_id = ?", id, strings.TrimSpace(userID)).
		First(&row).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	ownRefs, err := decodeExternalAssetRefs(row.ReferencedExternalAssetsJSON)
	if err != nil {
		return nil, err
	}
	rec := Record{TurnID: row.TurnID, UserID: row.UserID, CanvasID: row.CanvasID, DurableSessionID: row.DurableSessionID}
	sessionRefs, err := loadSessionExternalAssets(db, rec)
	if err != nil {
		return nil, err
	}
	return NormalizeExternalAssetRefs(append(sessionRefs, ownRefs...)), nil
}
