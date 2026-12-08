package operations

import (
	"encoding/json"
	"fmt"
	"strings"

	"gorm.io/gorm"
)

const (
	agentOpCompactionRowThresholdBytes          int64 = 1 << 20  // 1 MiB
	agentOpCompactionFullVacuumThreshold        int64 = 64 << 20 // 64 MiB
	agentOpCompactionIncrementalIdleFreelistMin int64 = 16 << 20 // 16 MiB
	agentOpCompactionIncrementalPages                 = 4000
)

// AgentOpCompactionReport summarizes work performed by startup compaction.
type AgentOpCompactionReport struct {
	RowsCompacted      int
	RowsPruned         int
	BytesFreedEstimate int64
	AutoVacuumMode     int
	RanFullVacuum      bool
	RanIncremental     bool
}

type compactionCanvasScope struct {
	userID   string
	canvasID string
}

type oversizedAgentOpRow struct {
	RowID       int64  `gorm:"column:row_id"`
	UserID      string `gorm:"column:user_id"`
	OpID        string `gorm:"column:op_id"`
	Op          string `gorm:"column:op"`
	PayloadHash string `gorm:"column:payload_hash"`
	Status      string `gorm:"column:status"`
	Bytes       int64  `gorm:"column:bytes"`
}

// CompactAgentOpRecordsOnStartup performs non-destructive compaction on
// oversized agent_op_records rows (> 1 MiB) and reclaims SQLite freelist space.
// It must run on the single write DB connection BEFORE OpenReadOnly opens any
// concurrent read pool connections so PRAGMA auto_vacuum / VACUUM can obtain
// exclusive access when upgrading legacy auto_vacuum = 0 databases.
func CompactAgentOpRecordsOnStartup(db *gorm.DB) (AgentOpCompactionReport, error) {
	var report AgentOpCompactionReport
	if db == nil || db.Dialector == nil || db.Dialector.Name() != "sqlite" {
		return report, nil
	}
	if !db.Migrator().HasTable("agent_op_records") {
		return report, nil
	}

	var oversized []oversizedAgentOpRow
	if err := db.Raw(`
		SELECT rowid AS row_id, user_id, op_id, op, payload_hash, status, OCTET_LENGTH(result_json) AS bytes
		FROM agent_op_records
		WHERE OCTET_LENGTH(result_json) > ?
		  AND op IN ('canvas.task.bind', 'canvas.document.patch', 'conversation.message.attach', 'canvas.external.write')
		ORDER BY user_id, payload_hash, created_at DESC, rowid DESC
	`, agentOpCompactionRowThresholdBytes).Scan(&oversized).Error; err != nil {
		return report, err
	}

	// Step 1: Prune excess canvas.external.write rows per canvas FIRST without
	// loading doomed multi-MB blobs into Go memory. Also discover over-retained
	// canvases with sub-1 MiB rows via an index-covered GROUP BY scan.
	prunedScopes := map[compactionCanvasScope]bool{}
	pruneScope := func(scope compactionCanvasScope) error {
		if scope.canvasID == "" || prunedScopes[scope] {
			return nil
		}
		prunedScopes[scope] = true
		for _, external := range []bool{true, false} {
			prunedCount, prunedBytes, err := pruneExcessCanvasWritesWithEstimate(db, scope.userID, scope.canvasID, external)
			if err != nil {
				return err
			}
			report.RowsPruned += int(prunedCount)
			report.BytesFreedEstimate += prunedBytes
		}
		return nil
	}
	for _, row := range oversized {
		if row.Op != canvasWriteOpName || strings.TrimSpace(row.PayloadHash) == "" {
			continue
		}
		if err := pruneScope(compactionCanvasScope{userID: row.UserID, canvasID: strings.TrimSpace(row.PayloadHash)}); err != nil {
			return report, err
		}
	}
	var overRetained []struct {
		UserID      string `gorm:"column:user_id"`
		PayloadHash string `gorm:"column:payload_hash"`
	}
	if err := db.Raw(`
		SELECT user_id, payload_hash
		FROM agent_op_records
		WHERE op = ? AND payload_hash <> ''
		GROUP BY user_id, payload_hash
		HAVING COUNT(*) > ?
	`, canvasWriteOpName, externalWriteRetentionLimit).Scan(&overRetained).Error; err != nil {
		return report, err
	}
	for _, scope := range overRetained {
		if err := pruneScope(compactionCanvasScope{userID: scope.UserID, canvasID: strings.TrimSpace(scope.PayloadHash)}); err != nil {
			return report, err
		}
	}

	// Step 2: Compact remaining oversized rows one row at a time to keep RAM O(1 row).
	hasCanvasProjects := db.Migrator().HasTable("canvas_projects")
	canvasRevCache := map[compactionCanvasScope]cachedCanvasRev{}
	maxWriteRevSeen := map[compactionCanvasScope]int64{}

	for _, row := range oversized {
		var loaded struct {
			ResultJSON string `gorm:"column:result_json"`
		}
		res := db.Raw("SELECT result_json FROM agent_op_records WHERE rowid = ?", row.RowID).Scan(&loaded)
		if res.Error != nil {
			return report, res.Error
		}
		if res.RowsAffected == 0 || int64(len(loaded.ResultJSON)) <= agentOpCompactionRowThresholdBytes {
			continue
		}
		compacted, changed := compactOversizedOpRecordJSON(db, row, loaded.ResultJSON, hasCanvasProjects, canvasRevCache, maxWriteRevSeen)
		if !changed || len(compacted) >= len(loaded.ResultJSON) {
			continue
		}
		if err := db.Exec("UPDATE agent_op_records SET result_json = ? WHERE rowid = ?", compacted, row.RowID).Error; err != nil {
			return report, err
		}
		report.RowsCompacted++
		report.BytesFreedEstimate += int64(len(loaded.ResultJSON) - len(compacted))
	}

	// Step 3: Reclaim SQLite pages and enable incremental auto_vacuum.
	autoVacuum, pageSize, freelistCount, pageCount, err := readSQLiteSpaceStats(db)
	if err != nil {
		return report, err
	}
	freelistBytes := freelistCount * pageSize
	if autoVacuum == 0 {
		if pageCount == 0 {
			if err := db.Exec("PRAGMA auto_vacuum = INCREMENTAL").Error; err != nil {
				return report, err
			}
			autoVacuum = 2
		} else if report.BytesFreedEstimate >= agentOpCompactionFullVacuumThreshold || freelistBytes >= agentOpCompactionFullVacuumThreshold {
			if err := db.Exec("PRAGMA auto_vacuum = INCREMENTAL").Error; err != nil {
				return report, err
			}
			if err := db.Exec("VACUUM").Error; err != nil {
				return report, err
			}
			_ = db.Exec("PRAGMA wal_checkpoint(TRUNCATE)").Error
			report.RanFullVacuum = true
			if updated, _, _, _, statErr := readSQLiteSpaceStats(db); statErr == nil {
				autoVacuum = updated
			} else {
				autoVacuum = 2
			}
		}
	} else if autoVacuum == 2 && freelistCount > 0 && (report.RowsCompacted > 0 || report.RowsPruned > 0 || freelistBytes >= agentOpCompactionIncrementalIdleFreelistMin) {
		if err := db.Exec(fmt.Sprintf("PRAGMA incremental_vacuum(%d)", agentOpCompactionIncrementalPages)).Error; err != nil {
			return report, err
		}
		if report.RowsCompacted > 0 || report.RowsPruned > 0 {
			_ = db.Exec("PRAGMA wal_checkpoint(TRUNCATE)").Error
		}
		report.RanIncremental = true
	}
	report.AutoVacuumMode = autoVacuum
	return report, nil
}

type cachedCanvasRev struct {
	exists   bool
	revision int64
}

func pruneExcessCanvasWritesWithEstimate(db *gorm.DB, userID, canvasID string, external bool) (int64, int64, error) {
	var excessBytes int64
	if external {
		if err := db.Raw(`SELECT COALESCE(SUM(OCTET_LENGTH(result_json)), 0) FROM agent_op_records
			WHERE rowid IN (
				SELECT rowid FROM agent_op_records
				WHERE user_id = ? AND op = ? AND payload_hash = ? AND status IN ('write:active', 'write:undone')
				ORDER BY created_at DESC, rowid DESC
				LIMIT -1 OFFSET ?
			)`, userID, canvasWriteOpName, canvasID, externalWriteRetentionLimit).Scan(&excessBytes).Error; err != nil {
			return 0, 0, err
		}
	} else {
		if err := db.Raw(`SELECT COALESCE(SUM(OCTET_LENGTH(result_json)), 0) FROM agent_op_records
			WHERE rowid IN (
				SELECT rowid FROM agent_op_records
				WHERE user_id = ? AND op = ? AND payload_hash = ? AND status = 'write:internal'
				ORDER BY created_at DESC, rowid DESC
				LIMIT -1 OFFSET ?
			)`, userID, canvasWriteOpName, canvasID, internalWriteRetentionLimit).Scan(&excessBytes).Error; err != nil {
			return 0, 0, err
		}
	}
	if excessBytes == 0 {
		// Still check count in case there are small excess rows beyond retention cap.
		pruned, err := pruneCanvasWritesInTx(db, userID, canvasID, external)
		return pruned, 0, err
	}
	pruned, err := pruneCanvasWritesInTx(db, userID, canvasID, external)
	if err != nil {
		return 0, 0, err
	}
	return pruned, excessBytes, nil
}

func compactOversizedOpRecordJSON(
	db *gorm.DB,
	row oversizedAgentOpRow,
	rawJSON string,
	hasCanvasProjects bool,
	canvasRevCache map[compactionCanvasScope]cachedCanvasRev,
	maxWriteRevSeen map[compactionCanvasScope]int64,
) (string, bool) {
	switch row.Op {
	case "canvas.task.bind":
		return stripTopLevelJSONKey(rawJSON, "canvas", true)
	case "canvas.document.patch":
		return stripTopLevelJSONKey(rawJSON, "document", false)
	case "conversation.message.attach":
		return stripTopLevelJSONKey(rawJSON, "conversation", true)
	case canvasWriteOpName:
		return compactOversizedExternalWriteJSON(db, row, rawJSON, hasCanvasProjects, canvasRevCache, maxWriteRevSeen)
	default:
		return "", false
	}
}

func stripTopLevelJSONKey(rawJSON, key string, stripInHistorical bool) (string, bool) {
	var top map[string]json.RawMessage
	if json.Unmarshal([]byte(rawJSON), &top) != nil || top == nil {
		return "", false
	}
	changed := false
	if _, exists := top[key]; exists {
		delete(top, key)
		changed = true
	}
	if stripInHistorical {
		if histRaw, hasHist := top["historical"]; hasHist && len(histRaw) > 0 {
			var hist map[string]json.RawMessage
			if json.Unmarshal(histRaw, &hist) == nil && hist != nil {
				if _, exists := hist[key]; exists {
					delete(hist, key)
					if encodedHist, err := json.Marshal(hist); err == nil {
						top["historical"] = encodedHist
						changed = true
					}
				}
			}
		}
	}
	if !changed {
		return "", false
	}
	encoded, err := json.Marshal(top)
	if err != nil {
		return "", false
	}
	return string(encoded), true
}

func compactOversizedExternalWriteJSON(
	db *gorm.DB,
	row oversizedAgentOpRow,
	rawJSON string,
	hasCanvasProjects bool,
	canvasRevCache map[compactionCanvasScope]cachedCanvasRev,
	maxWriteRevSeen map[compactionCanvasScope]int64,
) (string, bool) {
	var write ExternalCanvasWrite
	if json.Unmarshal([]byte(rawJSON), &write) != nil {
		return "", false
	}
	scope := compactionCanvasScope{userID: row.UserID, canvasID: strings.TrimSpace(write.CanvasID)}
	if scope.canvasID == "" {
		scope.canvasID = strings.TrimSpace(row.PayloadHash)
	}
	prevMax := maxWriteRevSeen[scope]
	if write.RevisionAfter > prevMax {
		maxWriteRevSeen[scope] = write.RevisionAfter
	}

	if row.Status == "write:internal" || row.Status == "write:undone" || !write.IsExternal() || write.Undone {
		if len(write.BeforeDocument) == 0 && len(write.AfterDocument) == 0 &&
			len(write.BeforeNodes) == 0 && len(write.AfterNodes) == 0 &&
			len(write.BeforeEdges) == 0 && len(write.AfterEdges) == 0 &&
			len(write.BeforeTimeline) == 0 {
			return "", false
		}
		write.clearUndoPayloads()
		encoded, err := json.Marshal(write)
		if err != nil {
			return "", false
		}
		return string(encoded), true
	}

	// Active external write.
	changed := false
	switch {
	case write.Op == "canvas.create":
		if strings.TrimSpace(write.AfterDocumentHash) == "" && len(write.AfterDocument) > 0 {
			write.AfterDocumentHash = canonicalDocumentHash(write.AfterDocument)
		}
		if strings.TrimSpace(write.AfterDocumentHash) != "" {
			write.StorageVersion = externalWriteStorageVersionDelta
			write.BeforeDocument = nil
			write.AfterDocument = nil
			changed = true
		}
	case write.DocumentUpdated:
		if len(write.AfterDocument) > 0 {
			write.AfterDocument = nil
			changed = true
		}
		if write.StorageVersion < externalWriteStorageVersionDelta {
			write.StorageVersion = externalWriteStorageVersionDelta
			changed = true
		}
		if len(write.BeforeDocument) > 0 && isDocumentWriteSuperseded(db, scope, write.RevisionAfter, prevMax, hasCanvasProjects, canvasRevCache) {
			write.BeforeDocument = nil
			changed = true
		}
	default:
		if convertLegacyActiveWriteToDelta(&write) {
			changed = true
		}
	}
	if !changed {
		return "", false
	}
	encoded, err := json.Marshal(write)
	if err != nil {
		return "", false
	}
	return string(encoded), true
}

func isDocumentWriteSuperseded(
	db *gorm.DB,
	scope compactionCanvasScope,
	writeRev, seenHigherRev int64,
	hasCanvasProjects bool,
	cache map[compactionCanvasScope]cachedCanvasRev,
) bool {
	if seenHigherRev > writeRev {
		return true
	}
	if !hasCanvasProjects || scope.canvasID == "" {
		return false
	}
	cached, ok := cache[scope]
	if !ok {
		var revRow struct {
			Revision int64 `gorm:"column:revision"`
		}
		res := db.Raw("SELECT revision FROM canvas_projects WHERE id = ? AND user_id = ? LIMIT 1", scope.canvasID, scope.userID).Scan(&revRow)
		if res.Error == nil {
			cached = cachedCanvasRev{exists: res.RowsAffected > 0, revision: revRow.Revision}
			cache[scope] = cached
		} else {
			return false
		}
	}
	return !cached.exists || cached.revision > writeRev
}

func convertLegacyActiveWriteToDelta(write *ExternalCanvasWrite) bool {
	if write == nil || len(write.BeforeDocument) == 0 {
		return false
	}
	var beforeDoc map[string]any
	if json.Unmarshal(write.BeforeDocument, &beforeDoc) != nil {
		return false
	}
	hasNodeEdge := writeHasNodeOrEdgeDelta(write)
	var afterDoc map[string]any
	if hasNodeEdge || !write.TimelineUpdated {
		if len(write.AfterDocument) == 0 || json.Unmarshal(write.AfterDocument, &afterDoc) != nil {
			return false
		}
	}
	if hasNodeEdge {
		populateNodeEdgeDelta(write, beforeDoc, afterDoc)
		beforeNodes, err1 := decodeRawObjectMap(write.BeforeNodes)
		afterNodes, err2 := decodeRawObjectMap(write.AfterNodes)
		beforeEdges, err3 := decodeRawObjectMap(write.BeforeEdges)
		afterEdges, err4 := decodeRawObjectMap(write.AfterEdges)
		if err1 != nil || err2 != nil || err3 != nil || err4 != nil || !hasCompleteSurgicalDelta(write, beforeNodes, afterNodes, beforeEdges, afterEdges) {
			write.BeforeNodes = nil
			write.AfterNodes = nil
			write.BeforeEdges = nil
			write.AfterEdges = nil
			return false
		}
	}
	if write.TimelineUpdated {
		if rawTimeline, exists := beforeDoc["timeline"]; exists && rawTimeline != nil {
			encoded, err := json.Marshal(rawTimeline)
			if err != nil {
				return false
			}
			write.BeforeTimeline = encoded
			write.HadBeforeTimeline = true
		} else {
			write.BeforeTimeline = nil
			write.HadBeforeTimeline = false
		}
	}
	write.StorageVersion = externalWriteStorageVersionDelta
	write.BeforeDocument = nil
	write.AfterDocument = nil
	return true
}

func readSQLiteSpaceStats(db *gorm.DB) (autoVacuum int, pageSize, freelistCount, pageCount int64, err error) {
	if err = db.Raw("PRAGMA auto_vacuum").Scan(&autoVacuum).Error; err != nil {
		return
	}
	if err = db.Raw("PRAGMA page_size").Scan(&pageSize).Error; err != nil {
		return
	}
	if err = db.Raw("PRAGMA freelist_count").Scan(&freelistCount).Error; err != nil {
		return
	}
	if err = db.Raw("PRAGMA page_count").Scan(&pageCount).Error; err != nil {
		return
	}
	return
}
