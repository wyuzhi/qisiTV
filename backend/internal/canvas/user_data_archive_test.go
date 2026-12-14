package canvas

import (
	"encoding/json"
	"slices"
	"testing"
	"time"

	"qisitv/backend/internal/model"
)

func TestSetUserCanvasProjectArchivedIsolatesSingleCanvasAndPreservesEdits(t *testing.T) {
	svc := newCanvasHistoryTestService(t)
	userID := "owner"

	rootRaw, _ := json.Marshal(map[string]any{
		"id":                 "ws-root",
		"revision":           0,
		"workspaceProjectId": "ws-root",
		"title":              "主项目",
		"nodes":              []any{},
		"connections":        []any{},
	})
	childRaw, _ := json.Marshal(map[string]any{
		"id":                 "ws-child",
		"revision":           0,
		"workspaceProjectId": "ws-root",
		"title":              "主项目 · 第二幕",
		"nodes":              []any{},
		"connections":        []any{},
	})
	otherRaw, _ := json.Marshal(map[string]any{
		"id":          "other-proj",
		"revision":    0,
		"title":       "独立项目",
		"nodes":       []any{},
		"connections": []any{},
	})
	rootSummary, err := svc.UpsertUserCanvasProject(userID, rootRaw)
	if err != nil {
		t.Fatalf("upsert root: %v", err)
	}
	if _, err := svc.UpsertUserCanvasProject(userID, childRaw); err != nil {
		t.Fatalf("upsert child: %v", err)
	}
	if _, err := svc.UpsertUserCanvasProject(userID, otherRaw); err != nil {
		t.Fatalf("upsert other: %v", err)
	}

	// Archive ws-child independently: must archive ONLY ws-child, leaving ws-root and other-proj active.
	archivedSummary, ids, err := svc.SetUserCanvasProjectArchived(userID, "ws-child", true)
	if err != nil {
		t.Fatalf("archive workspace project: %v", err)
	}
	if archivedSummary.ArchivedAt == nil {
		t.Fatal("expected archivedAt to be populated")
	}
	if !slices.Equal(ids, []string{"ws-child"}) {
		t.Fatalf("archived ids = %v, want [ws-child]", ids)
	}

	activePage, err := svc.UserCanvasProjectsPageFiltered(userID, 1, 50, "", "", "updated", "active")
	if err != nil {
		t.Fatalf("list active: %v", err)
	}
	if activePage.Total != 2 || len(activePage.Projects) != 2 {
		t.Fatalf("active page = %+v", activePage)
	}
	archivedPage, err := svc.UserCanvasProjectsPageFiltered(userID, 1, 50, "", "", "updated", "archived")
	if err != nil {
		t.Fatalf("list archived: %v", err)
	}
	if archivedPage.Total != 1 || len(archivedPage.Projects) != 1 || archivedPage.Projects[0].ID != "ws-child" {
		t.Fatalf("archived page = %+v", archivedPage)
	}
	for _, item := range archivedPage.Projects {
		if item.ArchivedAt == nil {
			t.Fatalf("expected archivedAt on %s", item.ID)
		}
	}

	// Detail read must expose authoritative archivedAt on ws-child, and keep ws-root active.
	detailRaw, err := svc.UserCanvasProject(userID, "ws-child")
	if err != nil {
		t.Fatalf("get archived detail: %v", err)
	}
	var detail map[string]any
	if err := json.Unmarshal(detailRaw, &detail); err != nil {
		t.Fatalf("unmarshal detail: %v", err)
	}
	if detail["archivedAt"] == nil || detail["archivedAt"] == "" {
		t.Fatalf("expected archivedAt in detail payload: %v", detail)
	}

	// Normal PUT autosave on an archived canvas must preserve archived_at.
	if _, _, err := svc.SetUserCanvasProjectArchived(userID, "ws-root", true); err != nil {
		t.Fatalf("archive root: %v", err)
	}
	updateRaw, _ := json.Marshal(map[string]any{
		"id":                 "ws-root",
		"revision":           rootSummary.Revision,
		"workspaceProjectId": "ws-root",
		"title":              "主项目（已微调）",
		"nodes":              []any{},
		"connections":        []any{},
	})
	updatedSummary, err := svc.UpsertUserCanvasProject(userID, updateRaw)
	if err != nil {
		t.Fatalf("update archived canvas: %v", err)
	}
	if updatedSummary.ArchivedAt == nil {
		t.Fatal("PUT autosave cleared archivedAt")
	}

	// Unarchive ws-root independently: clears ONLY ws-root, leaving ws-child archived.
	restoredSummary, restoredIDs, err := svc.SetUserCanvasProjectArchived(userID, "ws-root", false)
	if err != nil {
		t.Fatalf("unarchive workspace project: %v", err)
	}
	if restoredSummary.ArchivedAt != nil {
		t.Fatalf("expected nil archivedAt after restore, got %v", restoredSummary.ArchivedAt)
	}
	if !slices.Equal(restoredIDs, []string{"ws-root"}) {
		t.Fatalf("restored ids = %v, want [ws-root]", restoredIDs)
	}

	detailAfterRaw, err := svc.UserCanvasProject(userID, "ws-root")
	if err != nil {
		t.Fatalf("get restored detail: %v", err)
	}
	var detailAfter map[string]any
	if err := json.Unmarshal(detailAfterRaw, &detailAfter); err != nil {
		t.Fatalf("unmarshal restored detail: %v", err)
	}
	if _, exists := detailAfter["archivedAt"]; exists {
		t.Fatalf("expected archivedAt omitted after restore, got %v", detailAfter["archivedAt"])
	}

	// Reject unknown archived filter.
	if _, err := svc.UserCanvasProjectsPageFiltered(userID, 1, 50, "", "", "updated", "invalid"); err == nil {
		t.Fatal("expected error for invalid archived filter")
	}
	// Ownership isolation.
	if _, _, err := svc.SetUserCanvasProjectArchived("other-user", "ws-root", true); err == nil {
		t.Fatal("expected not found for foreign user")
	}
}

func TestSetUserCanvasProjectArchivedPreservesUpdatedAtIsolatesProjectLinkedCanvasAndIgnoresPatchArchivedAt(t *testing.T) {
	svc := newCanvasHistoryTestService(t)
	userID := "owner"

	// 1. Seed a past-timestamped project-linked multi-canvas workspace.
	rootRaw, _ := json.Marshal(map[string]any{
		"id":                 "proj-ws-root",
		"revision":           0,
		"projectId":          "drama-1",
		"workspaceProjectId": "proj-ws-root",
		"title":              "剧集分镜主画布",
		"nodes":              []any{},
		"connections":        []any{},
	})
	childRaw, _ := json.Marshal(map[string]any{
		"id":                 "proj-ws-child",
		"revision":           0,
		"projectId":          "drama-1",
		"workspaceProjectId": "proj-ws-root",
		"title":              "剧集分镜副画布",
		"nodes":              []any{},
		"connections":        []any{},
	})
	if _, err := svc.UpsertUserCanvasProject(userID, rootRaw); err != nil {
		t.Fatalf("upsert root: %v", err)
	}
	if _, err := svc.UpsertUserCanvasProject(userID, childRaw); err != nil {
		t.Fatalf("upsert child: %v", err)
	}

	pastTime := time.Date(2025, 11, 1, 8, 30, 0, 0, time.UTC)
	if err := svc.repo.DB().Model(&model.CanvasProject{}).
		Where("id IN ?", []string{"proj-ws-root", "proj-ws-child"}).
		UpdateColumn("updated_at", pastTime).Error; err != nil {
		t.Fatalf("backdate updated_at: %v", err)
	}
	beforeRow, err := svc.repo.CanvasProjectForUser(userID, "proj-ws-root")
	if err != nil {
		t.Fatalf("load before row: %v", err)
	}

	// Archive covers ONLY the target canvas without bumping updated_at, revision, or payload_json.
	_, archivedIDs, err := svc.SetUserCanvasProjectArchived(userID, "proj-ws-root", true)
	if err != nil {
		t.Fatalf("archive linked workspace: %v", err)
	}
	if !slices.Equal(archivedIDs, []string{"proj-ws-root"}) {
		t.Fatalf("linked archived ids = %v, want [proj-ws-root]", archivedIDs)
	}
	afterArchiveRow, err := svc.repo.CanvasProjectForUser(userID, "proj-ws-root")
	if err != nil {
		t.Fatalf("load after archive row: %v", err)
	}
	if afterArchiveRow.ArchivedAt == nil {
		t.Fatal("expected archived_at set")
	}
	if !afterArchiveRow.UpdatedAt.Equal(beforeRow.UpdatedAt) {
		t.Fatalf("archive bumped updated_at: before=%v after=%v", beforeRow.UpdatedAt, afterArchiveRow.UpdatedAt)
	}
	if afterArchiveRow.Revision != beforeRow.Revision || afterArchiveRow.PayloadJSON != beforeRow.PayloadJSON {
		t.Fatalf("archive altered revision or payload: rev %d->%d", beforeRow.Revision, afterArchiveRow.Revision)
	}

	// Incremental patch carrying fields.archivedAt must be ignored as a strict no-op (no revision bump).
	patchResult, err := svc.PatchUserCanvasDocument(userID, "proj-ws-root", DocumentPatch{
		BaseRevision: afterArchiveRow.Revision,
		Fields: map[string]any{
			"archivedAt": "2020-01-01T00:00:00Z",
		},
		ExpectedFields: map[string]any{
			"archivedAt": nil,
		},
	})
	if err != nil {
		t.Fatalf("patch archivedAt no-op: %v", err)
	}
	if patchResult.Summary.Revision != afterArchiveRow.Revision {
		t.Fatalf("archivedAt-only patch bumped revision %d -> %d", afterArchiveRow.Revision, patchResult.Summary.Revision)
	}
	if patchResult.Summary.ArchivedAt == nil {
		t.Fatal("archivedAt-only patch summary omitted archivedAt")
	}

	// Restore must also preserve updated_at and clear ONLY the requested canvas.
	_, restoredIDs, err := svc.SetUserCanvasProjectArchived(userID, "proj-ws-root", false)
	if err != nil {
		t.Fatalf("restore linked workspace: %v", err)
	}
	if !slices.Equal(restoredIDs, []string{"proj-ws-root"}) {
		t.Fatalf("linked restored ids = %v, want [proj-ws-root]", restoredIDs)
	}
	afterRestoreRow, err := svc.repo.CanvasProjectForUser(userID, "proj-ws-root")
	if err != nil {
		t.Fatalf("load after restore row: %v", err)
	}
	if afterRestoreRow.ArchivedAt != nil {
		t.Fatalf("expected nil archived_at after restore, got %v", afterRestoreRow.ArchivedAt)
	}
	if !afterRestoreRow.UpdatedAt.Equal(beforeRow.UpdatedAt) {
		t.Fatalf("restore bumped updated_at: before=%v after=%v", beforeRow.UpdatedAt, afterRestoreRow.UpdatedAt)
	}
}
