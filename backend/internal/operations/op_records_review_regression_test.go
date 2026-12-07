package operations_test

import (
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"gorm.io/gorm"

	"infinite-canvas/backend/internal/database"
	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/operations"
)

// commitOnlyDomain intentionally implements operations.Domain without
// operations.CanvasProjectCreator so tests can exercise the
// CommitUserCanvasDocument undo fallback path directly.
type commitOnlyDomain struct {
	operations.Domain
}

type commitOnlyBinder struct {
	inner operations.DomainBinder
}

func (b commitOnlyBinder) BindDomain(tx *gorm.DB) operations.Domain {
	return commitOnlyDomain{Domain: b.inner.BindDomain(tx)}
}

func TestUndoLegacyAndDocumentUpdatedTimelinePreservesExistingTimeline(t *testing.T) {
	runCase := func(t *testing.T, name string, useCommitOnly bool, mode string) {
		t.Helper()
		t.Run(name, func(t *testing.T) {
			h := newHarness(t)
			store := operations.NewStore(h.service.Database())
			extCaller := externalCaller("codex-tl", "Codex Timeline")

			timelineT1 := map[string]any{
				"version":    float64(2),
				"durationMs": float64(1800),
				"tracks":     []any{map[string]any{"id": "v1", "kind": "video"}},
				"clips":      []any{},
			}
			timelineT2 := map[string]any{
				"version":    float64(2),
				"durationMs": float64(4200),
				"tracks":     []any{map[string]any{"id": "v1", "kind": "video"}},
				"clips":      []any{},
			}

			// Seed initial canvas with timeline T1.
			docT1 := h.document(t)
			docT1["timeline"] = timelineT1
			h.saveDocument(t, docT1)
			beforeRaw, err := h.service.UserCanvasProject(h.userID, h.canvasID)
			if err != nil {
				t.Fatalf("read beforeRaw: %v", err)
			}
			revBefore := h.revisionNow(t)

			var opID string
			if mode == "document_updated_v2" {
				// External canvas.document.commit updates timeline T1 -> T2 (StorageVersion=2,
				// DocumentUpdated=true, TimelineUpdated=true, HadBeforeTimeline=false).
				docT2 := h.document(t)
				docT2["timeline"] = timelineT2
				opID = "ext-doc-commit-tl"
				if _, err := h.execute(t, extCaller, "canvas.document.commit", opID, map[string]any{
					"canvasId": h.canvasID, "expectedRevision": revBefore, "document": docT2,
				}); err != nil {
					t.Fatalf("external document.commit timeline T1->T2: %v", err)
				}
			} else {
				// Seed a legacy v0 external write modifying T1 -> T2 (StorageVersion=0,
				// TimelineUpdated=true, HadBeforeTimeline=false, full BeforeDocument/AfterDocument).
				docT2 := h.document(t)
				docT2["timeline"] = timelineT2
				h.saveDocument(t, docT2)
				afterRaw, err := h.service.UserCanvasProject(h.userID, h.canvasID)
				if err != nil {
					t.Fatalf("read afterRaw: %v", err)
				}
				revAfter := h.revisionNow(t)
				opID = "legacy-v0-tl-update"
				legacy := operations.ExternalCanvasWrite{
					OpID:            opID,
					CanvasID:        h.canvasID,
					Op:              "canvas.timeline.update",
					CallerKind:      operations.CallerExternal,
					ClientID:        "codex-tl",
					ClientLabel:     "Codex Timeline",
					RevisionBefore:  revBefore,
					RevisionAfter:   revAfter,
					Summary:         "更新时间线",
					ChangedNodeIDs:  []string{},
					TimelineUpdated: true,
					BeforeDocument:  beforeRaw,
					AfterDocument:   afterRaw,
					CreatedAt:       time.Now().UTC().Format(time.RFC3339),
					UpdatedAt:       time.Now().UTC().Format(time.RFC3339),
				}
				encoded, _ := json.Marshal(legacy)
				if err := h.service.Database().Create(&model.AgentOpRecord{
					UserID:      h.userID,
					OpID:        "external-write:" + opID,
					Op:          "canvas.external.write",
					PayloadHash: h.canvasID,
					Status:      "write:active",
					ResultJSON:  string(encoded),
					CallerKind:  string(operations.CallerExternal),
					ClientID:    "codex-tl",
					ClientLabel: "Codex Timeline",
				}).Error; err != nil {
					t.Fatalf("seed legacy v0 timeline write: %v", err)
				}
			}

			var binder operations.DomainBinder = h.service
			if useCommitOnly {
				binder = commitOnlyBinder{inner: h.service}
			}
			undoRes, err := store.UndoExternalCanvasWrite(context.Background(), binder, h.userID, h.canvasID, opID, "codex-tl")
			if err != nil || !undoRes.Undone {
				t.Fatalf("undo %s failed: res=%+v err=%v", mode, undoRes, err)
			}

			gotDoc := h.document(t)
			gotTimeline, ok := gotDoc["timeline"].(map[string]any)
			if !ok || gotTimeline == nil {
				t.Fatalf("expected timeline T1 preserved after undo, got %#v", gotDoc["timeline"])
			}
			if gotTimeline["durationMs"] != float64(1800) {
				t.Fatalf("expected restored timeline durationMs=1800, got %#v", gotTimeline)
			}
		})
	}

	runCase(t, "legacy_v0_creator_domain", false, "legacy_v0")
	runCase(t, "legacy_v0_commit_only_domain", true, "legacy_v0")
	runCase(t, "document_updated_v2_creator_domain", false, "document_updated_v2")
	runCase(t, "document_updated_v2_commit_only_domain", true, "document_updated_v2")
}

func TestStartupCompactionCountsUTF8BytesNotCharactersForChineseCanvases(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "chinese_utf8.db")
	db, err := database.Open(database.Config{Driver: "sqlite", DSN: dbPath + "?_busy_timeout=5000&_journal_mode=WAL&_foreign_keys=on"})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	t.Cleanup(func() {
		if sqlDB, err := db.DB(); err == nil {
			_ = sqlDB.Close()
		}
	})
	if err := database.ConfigurePool(db); err != nil {
		t.Fatalf("configure pool: %v", err)
	}
	if err := database.MigrateLocalSchema(db); err != nil {
		t.Fatalf("migrate: %v", err)
	}

	// 500,000 Chinese runes = 1,500,000 UTF-8 bytes (> 1 MiB) while SQLite LENGTH() < 1,048,576!
	chineseText := strings.Repeat("分镜", 250000)
	if utf8.RuneCountInString(chineseText) >= 1<<20 {
		t.Fatalf("fixture rune count must be < 1 MiB, got %d", utf8.RuneCountInString(chineseText))
	}
	if len(chineseText) <= 1<<20 {
		t.Fatalf("fixture byte length must be > 1 MiB, got %d", len(chineseText))
	}

	now := time.Now().UTC()
	bindJSON, _ := json.Marshal(map[string]any{
		"applied": true, "canvasId": "c-zh", "nodeId": "n1", "taskId": "t-zh",
		"bindingStatus": "bound", "revision": 2, "content": "ok",
		"canvas": map[string]any{"id": "c-zh", "title": "中文分镜", "blob": chineseText},
	})
	if utf8.RuneCountInString(string(bindJSON)) >= 1<<20 || len(bindJSON) <= 1<<20 {
		t.Fatalf("bindJSON must sit between 1 MiB bytes and 1M runes: bytes=%d runes=%d", len(bindJSON), utf8.RuneCountInString(string(bindJSON)))
	}

	undoneWrite := operations.ExternalCanvasWrite{
		OpID: "zh-undone", CanvasID: "c-zh", Op: "canvas.node.update",
		CallerKind: operations.CallerExternal, ClientID: "cli", ClientLabel: "CLI",
		RevisionBefore: 1, RevisionAfter: 2, Undone: true,
		BeforeDocument: json.RawMessage(fmt.Sprintf(`{"id":"c-zh","blob":%q}`, chineseText)),
		CreatedAt:      now.Format(time.RFC3339), UpdatedAt: now.Format(time.RFC3339),
	}
	undoneJSON, _ := json.Marshal(undoneWrite)
	if utf8.RuneCountInString(string(undoneJSON)) >= 1<<20 || len(undoneJSON) <= 1<<20 {
		t.Fatalf("undoneJSON must sit between 1 MiB bytes and 1M runes: bytes=%d runes=%d", len(undoneJSON), utf8.RuneCountInString(string(undoneJSON)))
	}

	for _, rec := range []model.AgentOpRecord{
		{UserID: "u-zh", OpID: "attach-node:t-zh:n1:0", Op: "canvas.task.bind", PayloadHash: "h-zh", Status: "succeeded", ResultJSON: string(bindJSON), CreatedAt: now},
		{UserID: "u-zh", OpID: "external-write:zh-undone", Op: "canvas.external.write", PayloadHash: "c-zh", Status: "write:undone", ResultJSON: string(undoneJSON), CreatedAt: now},
	} {
		if err := db.Create(&rec).Error; err != nil {
			t.Fatalf("seed %s: %v", rec.OpID, err)
		}
	}

	report, err := operations.CompactAgentOpRecordsOnStartup(db)
	if err != nil {
		t.Fatalf("CompactAgentOpRecordsOnStartup: %v", err)
	}
	if report.RowsCompacted != 2 {
		t.Fatalf("expected 2 Chinese UTF-8 >1 MiB rows compacted, got %+v", report)
	}
	if report.BytesFreedEstimate < 2<<20 {
		t.Fatalf("expected accurate UTF-8 byte savings >= 2 MiB, got %d", report.BytesFreedEstimate)
	}

	for _, opID := range []string{"attach-node:t-zh:n1:0", "external-write:zh-undone"} {
		var rec model.AgentOpRecord
		if err := db.Where("user_id = ? AND op_id = ?", "u-zh", opID).First(&rec).Error; err != nil {
			t.Fatalf("reload %s: %v", opID, err)
		}
		if len(rec.ResultJSON) > 4*1024 {
			t.Fatalf("row %s was not compacted: %d bytes", opID, len(rec.ResultJSON))
		}
	}
}

func TestCanvasDocumentPatchReplayAlignsMetadataWithLiveDocumentAfterInterveningWrite(t *testing.T) {
	h := newHarness(t)
	seed := map[string]any{
		"id":    h.canvasID,
		"title": "初始画布",
		"nodes": []any{
			map[string]any{"id": "n1", "type": "text", "title": "A", "position": map[string]any{"x": 0, "y": 0}, "width": 200, "height": 120,
				"metadata": map[string]any{"content": "a0", "status": "success"}},
			map[string]any{"id": "n2", "type": "text", "title": "B", "position": map[string]any{"x": 300, "y": 0}, "width": 200, "height": 120,
				"metadata": map[string]any{"content": "b0", "status": "success"}},
		},
		"connections": []any{},
	}
	base, err := h.execute(t, operations.ManualCaller(false), "canvas.document.commit", "seed-replay-align", map[string]any{
		"canvasId": h.canvasID, "expectedRevision": h.revisionNow(t), "document": seed,
	})
	if err != nil {
		t.Fatalf("seed canvas: %v", err)
	}

	// Concurrent advance by assistant so patch returns serverAdvanced=true.
	if _, err := h.execute(t, h.assistant(), "canvas.node.update", "assistant-advance-align", map[string]any{
		"canvasId": h.canvasID, "expectedRevision": base.Revision, "nodeId": "n1",
		"patch": map[string]any{"title": "A-助手改"},
	}); err != nil {
		t.Fatalf("assistant update: %v", err)
	}

	patchParams := map[string]any{
		"canvasId":     h.canvasID,
		"baseRevision": base.Revision,
		"upsertNodes": []any{
			map[string]any{"id": "n2", "type": "text", "title": "B-前端改", "position": map[string]any{"x": 320, "y": 20}, "width": 200, "height": 120,
				"metadata": map[string]any{"content": "b1", "status": "success"}},
		},
	}
	first, err := h.execute(t, operations.ManualCaller(false), "canvas.document.patch", "patch-replay-align-1", patchParams)
	if err != nil {
		t.Fatalf("first patch: %v", err)
	}

	// Intervening write advances revision, updates title, and moves updatedAt forward.
	time.Sleep(15 * time.Millisecond)
	laterDoc := h.document(t)
	laterDoc["title"] = "后续改名画布"
	intervening, err := h.execute(t, operations.ManualCaller(false), "canvas.document.commit", "intervening-rename", map[string]any{
		"canvasId": h.canvasID, "expectedRevision": first.Revision, "document": laterDoc,
	})
	if err != nil {
		t.Fatalf("intervening commit: %v", err)
	}
	liveDoc := h.document(t)
	liveRev := h.revisionNow(t)
	if liveRev != intervening.Revision || liveRev <= first.Revision {
		t.Fatalf("expected liveRev (%d) > first.Revision (%d)", liveRev, first.Revision)
	}

	// Replay the original patch opId: envelope revision and projected metadata must align with liveDoc.
	replayed, err := h.execute(t, operations.ManualCaller(false), "canvas.document.patch", "patch-replay-align-1", patchParams)
	if err != nil || !replayed.Replayed {
		t.Fatalf("replay patch: %+v err=%v", replayed, err)
	}
	if replayed.Revision != liveRev {
		t.Fatalf("replayed envelope Revision = %d, want live revision %d", replayed.Revision, liveRev)
	}
	resMap, _ := replayed.Result.(map[string]any)
	if resMap["revision"] != float64(liveRev) {
		t.Fatalf("projected revision = %#v, want %d", resMap["revision"], liveRev)
	}
	if resMap["title"] != "后续改名画布" {
		t.Fatalf("projected title = %#v, want 后续改名画布", resMap["title"])
	}
	if resMap["updatedAt"] != liveDoc["updatedAt"] {
		t.Fatalf("projected updatedAt = %#v, want %#v", resMap["updatedAt"], liveDoc["updatedAt"])
	}
	projDoc, _ := resMap["document"].(map[string]any)
	if projDoc == nil || projDoc["revision"] != float64(liveRev) || projDoc["title"] != "后续改名画布" {
		t.Fatalf("projected document mismatched live state: %#v", projDoc)
	}
}

func TestStartupCompactionPrunesSub1MiBOverRetainedCanvasWrites(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "sub1mb_over_retained.db")
	db, err := database.Open(database.Config{Driver: "sqlite", DSN: dbPath + "?_busy_timeout=5000&_journal_mode=WAL&_foreign_keys=on"})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	t.Cleanup(func() {
		if sqlDB, err := db.DB(); err == nil {
			_ = sqlDB.Close()
		}
	})
	if err := database.ConfigurePool(db); err != nil {
		t.Fatalf("configure pool: %v", err)
	}
	if err := database.MigrateLocalSchema(db); err != nil {
		t.Fatalf("migrate: %v", err)
	}

	now := time.Now().UTC()
	const userID = "u-sub1m"
	const canvasID = "c-sub1m"
	// Seed 65 tiny (< 1 KiB) external write rows and 115 tiny internal write rows — zero rows > 1 MiB.
	for i := 1; i <= 65; i++ {
		ts := now.Add(time.Duration(i) * time.Second)
		w := operations.ExternalCanvasWrite{
			OpID: fmt.Sprintf("small-ext-%03d", i), CanvasID: canvasID, Op: "canvas.node.update",
			CallerKind: operations.CallerExternal, ClientID: "cli", ClientLabel: "CLI",
			RevisionBefore: int64(i), RevisionAfter: int64(i + 1),
			CreatedAt: ts.Format(time.RFC3339), UpdatedAt: ts.Format(time.RFC3339),
		}
		raw, _ := json.Marshal(w)
		if err := db.Create(&model.AgentOpRecord{
			UserID: userID, OpID: fmt.Sprintf("external-write:small-ext-%03d", i),
			Op: "canvas.external.write", PayloadHash: canvasID, Status: "write:active",
			ResultJSON: string(raw), CreatedAt: ts,
		}).Error; err != nil {
			t.Fatalf("seed ext %d: %v", i, err)
		}
	}
	for i := 1; i <= 115; i++ {
		ts := now.Add(time.Duration(i) * time.Second)
		w := operations.ExternalCanvasWrite{
			OpID: fmt.Sprintf("small-int-%03d", i), CanvasID: canvasID, Op: "canvas.document.patch",
			CallerKind: operations.CallerManual, ClientID: "desktop-ui", ClientLabel: "桌面端",
			RevisionBefore: int64(i), RevisionAfter: int64(i + 1),
			CreatedAt: ts.Format(time.RFC3339), UpdatedAt: ts.Format(time.RFC3339),
		}
		raw, _ := json.Marshal(w)
		if err := db.Create(&model.AgentOpRecord{
			UserID: userID, OpID: fmt.Sprintf("external-write:small-int-%03d", i),
			Op: "canvas.external.write", PayloadHash: canvasID, Status: "write:internal",
			ResultJSON: string(raw), CreatedAt: ts,
		}).Error; err != nil {
			t.Fatalf("seed int %d: %v", i, err)
		}
	}

	report, err := operations.CompactAgentOpRecordsOnStartup(db)
	if err != nil {
		t.Fatalf("CompactAgentOpRecordsOnStartup: %v", err)
	}
	if report.RowsCompacted != 0 {
		t.Fatalf("expected 0 rows compacted (all <1 MiB), got %+v", report)
	}
	if report.RowsPruned != 30 {
		t.Fatalf("expected 30 excess rows pruned (15 ext + 15 int), got %+v", report)
	}
	if report.BytesFreedEstimate <= 0 {
		t.Fatalf("expected positive BytesFreedEstimate for pruned rows, got %+v", report)
	}

	var extCount, intCount int64
	db.Model(&model.AgentOpRecord{}).Where("user_id = ? AND op = ? AND payload_hash = ? AND status IN ('write:active', 'write:undone')", userID, "canvas.external.write", canvasID).Count(&extCount)
	db.Model(&model.AgentOpRecord{}).Where("user_id = ? AND op = ? AND payload_hash = ? AND status = 'write:internal'", userID, "canvas.external.write", canvasID).Count(&intCount)
	if extCount != 50 || intCount != 100 {
		t.Fatalf("post-prune counts ext=%d int=%d, want 50 and 100", extCount, intCount)
	}
}
