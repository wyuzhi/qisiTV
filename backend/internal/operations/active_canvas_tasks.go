package operations

import (
	"crypto/sha256"
	"encoding/hex"
	"sort"
	"strings"
	"time"

	"gorm.io/gorm"

	"qisitv/backend/internal/model"
)

// ActiveCanvasTaskCount summarizes queued and running generation tasks owned by a user on one canvas.
type ActiveCanvasTaskCount struct {
	CanvasID     string `json:"canvasId"`
	RunningCount int    `json:"runningCount"`
	QueuedCount  int    `json:"queuedCount"`
	TotalCount   int    `json:"totalCount"`
}

// ListActiveCanvasTaskCountsInTx aggregates queued and running tasks grouped by project_id for userID.
func ListActiveCanvasTaskCountsInTx(tx *gorm.DB, userID string) ([]ActiveCanvasTaskCount, error) {
	cleanUser := strings.TrimSpace(userID)
	if tx == nil || cleanUser == "" {
		return []ActiveCanvasTaskCount{}, nil
	}
	type taskCountRow struct {
		ProjectID string
		Status    model.TaskStatus
		Count     int
	}
	var rows []taskCountRow
	if err := tx.Model(&model.Task{}).
		Select("project_id, status, COUNT(*) AS count").
		Where("user_id = ? AND project_id != '' AND status IN ?", cleanUser, []model.TaskStatus{model.TaskStatusQueued, model.TaskStatusRunning}).
		Group("project_id, status").
		Scan(&rows).Error; err != nil {
		return nil, AsError(err)
	}
	byCanvas := make(map[string]*ActiveCanvasTaskCount, len(rows))
	for _, row := range rows {
		cid := strings.TrimSpace(row.ProjectID)
		if cid == "" || row.Count <= 0 {
			continue
		}
		entry, exists := byCanvas[cid]
		if !exists {
			entry = &ActiveCanvasTaskCount{CanvasID: cid}
			byCanvas[cid] = entry
		}
		switch row.Status {
		case model.TaskStatusRunning:
			entry.RunningCount += row.Count
		case model.TaskStatusQueued:
			entry.QueuedCount += row.Count
		}
		entry.TotalCount += row.Count
	}
	if len(byCanvas) == 0 {
		return []ActiveCanvasTaskCount{}, nil
	}
	ids := make([]string, 0, len(byCanvas))
	for cid := range byCanvas {
		ids = append(ids, cid)
	}
	sort.Strings(ids)
	out := make([]ActiveCanvasTaskCount, 0, len(ids))
	for _, cid := range ids {
		out = append(out, *byCanvas[cid])
	}
	return out, nil
}

// CanvasProjectsFingerprintInTx computes a compact digest of (id, title, archived)
// across a user's canvas projects so sibling windows detect newly created,
// renamed, archived/restored, or deleted projects without waking on every
// in-canvas node drag or autosave.
func CanvasProjectsFingerprintInTx(tx *gorm.DB, userID string) (string, error) {
	cleanUser := strings.TrimSpace(userID)
	if tx == nil || cleanUser == "" {
		return "", nil
	}
	var rows []struct {
		ID         string
		Title      string
		ArchivedAt *time.Time
	}
	if err := tx.Model(&model.CanvasProject{}).
		Select("id, title, archived_at").
		Where("user_id = ?", cleanUser).
		Order("id ASC").
		Scan(&rows).Error; err != nil {
		return "", AsError(err)
	}
	h := sha256.New()
	for _, row := range rows {
		h.Write([]byte(row.ID))
		h.Write([]byte{0})
		h.Write([]byte(row.Title))
		h.Write([]byte{0})
		if row.ArchivedAt != nil && !row.ArchivedAt.IsZero() {
			h.Write([]byte("1"))
		} else {
			h.Write([]byte("0"))
		}
		h.Write([]byte{'\n'})
	}
	return hex.EncodeToString(h.Sum(nil)[:8]), nil
}

// ListConversationCanvasIDsInTx returns sorted distinct owned canvas IDs that have
// at least one persisted built-in assistant turn for userID. Joins canvas_projects
// directly in SQL to avoid per-canvas ownership N+1 lookups during active-summary polling.
func ListConversationCanvasIDsInTx(tx *gorm.DB, userID string) ([]string, error) {
	cleanUser := strings.TrimSpace(userID)
	if tx == nil || cleanUser == "" {
		return []string{}, nil
	}
	var ids []string
	if err := tx.Model(&model.AssistantTurn{}).
		Distinct("assistant_turns.canvas_id").
		Joins("INNER JOIN canvas_projects ON canvas_projects.id = assistant_turns.canvas_id AND canvas_projects.user_id = assistant_turns.user_id").
		Where("assistant_turns.user_id = ? AND assistant_turns.canvas_id != ''", cleanUser).
		Order("assistant_turns.canvas_id ASC").
		Pluck("assistant_turns.canvas_id", &ids).Error; err != nil {
		return nil, AsError(err)
	}
	out := make([]string, 0, len(ids))
	for _, id := range ids {
		if clean := strings.TrimSpace(id); clean != "" {
			out = append(out, clean)
		}
	}
	return out, nil
}
