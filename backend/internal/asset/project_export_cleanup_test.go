package asset

import (
	"encoding/json"
	"errors"
	"testing"
	"time"

	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/repository"
)

func TestProjectExportReceiptsProtectOnlyOwnedSuccessfulExactResources(t *testing.T) {
	svc, db, _ := newDeletionDomain(t)
	resources := make([]model.Resource, 0, 6)
	for _, id := range []string{"archive-1", "archive-10", "foreign", "failed", "other-op", "bad-ref"} {
		r := model.Resource{ID: id, UserID: "owner", Provider: "local", MimeType: "application/zip", Status: model.ResourceStatusReady}
		if err := db.Create(&r).Error; err != nil {
			t.Fatal(err)
		}
		resources = append(resources, r)
	}
	for _, row := range []struct{ user, op, status, id, key string }{
		{"owner", "canvas.project.export", "succeeded", "archive-1", "resource:archive-1"},
		{"another-user", "canvas.project.export", "succeeded", "foreign", "resource:foreign"},
		{"owner", "canvas.project.export", "failed", "failed", "resource:failed"},
		{"owner", "canvas.timeline.render", "succeeded", "other-op", "resource:other-op"},
		{"owner", "canvas.project.export", "succeeded", "bad-ref", "resource:unrelated"},
	} {
		raw, _ := json.Marshal(map[string]any{"resourceId": row.id, "storageKey": row.key})
		if err := db.Create(&model.AgentOpRecord{UserID: row.user, OpID: "export-" + row.id, Op: row.op, Status: row.status, ResultJSON: string(raw)}).Error; err != nil {
			t.Fatal(err)
		}
	}
	repo := repository.New(db)
	refs, err := repo.ProjectExportResourceReferences("owner", []string{"archive-1", "archive-10", "foreign", "failed", "other-op", "bad-ref"})
	if err != nil || len(refs) != 1 || refs[0].ResourceID != "archive-1" {
		t.Fatalf("wrong receipt references %+v %v", refs, err)
	}
	if err := svc.CleanupDetachedUserResources("owner", resources); err != nil {
		t.Fatal(err)
	}
	var remaining []model.Resource
	if err := db.Find(&remaining).Error; err != nil {
		t.Fatal(err)
	}
	if len(remaining) != 1 || remaining[0].ID != "archive-1" {
		t.Fatalf("cleanup removed export or retained unrelated resources: %+v", remaining)
	}
	// A receipt committed after the service snapshot must also stop the final
	// transaction from deleting the newly referenced archive.
	if err := repo.DeleteDetachedResources(remaining, nil); !errors.Is(err, repository.ErrResourceCleanupStillReferenced) {
		t.Fatalf("transaction missed export receipt: %v", err)
	}
}

func TestProjectExportProtectsOnlyLatestPerLiveCanvasAndReleasesDeletedCanvas(t *testing.T) {
	svc, db, _ := newDeletionDomain(t)
	base := time.Now().Add(-48 * time.Hour)
	if err := db.Create(&model.CanvasProject{ID: "canvas-live", UserID: "owner", Title: "存活画布", PayloadJSON: `{}`, CreatedAt: base, UpdatedAt: base}).Error; err != nil {
		t.Fatal(err)
	}
	ids := []string{"zip-deleted-canvas", "zip-live-old-1", "zip-live-old-2", "zip-live-latest"}
	resources := make([]model.Resource, 0, len(ids))
	for _, id := range ids {
		r := model.Resource{ID: id, UserID: "owner", Provider: "local", Kind: "file", MimeType: "application/zip", Status: model.ResourceStatusReady, CreatedAt: base, UpdatedAt: base}
		if err := db.Create(&r).Error; err != nil {
			t.Fatal(err)
		}
		resources = append(resources, r)
	}
	records := []struct {
		opID, canvasID, resID string
		createdAt             time.Time
	}{
		{"op-del", "canvas-deleted", "zip-deleted-canvas", base},
		{"op-old-1", "canvas-live", "zip-live-old-1", base.Add(1 * time.Hour)},
		{"op-old-2", "canvas-live", "zip-live-old-2", base.Add(2 * time.Hour)},
		{"op-latest", "canvas-live", "zip-live-latest", base.Add(3 * time.Hour)},
	}
	for _, rec := range records {
		raw, _ := json.Marshal(map[string]any{"canvasId": rec.canvasID, "resourceId": rec.resID, "storageKey": "resource:" + rec.resID})
		if err := db.Create(&model.AgentOpRecord{
			UserID: "owner", OpID: rec.opID, Op: "canvas.project.export", Status: "succeeded",
			ResultJSON: string(raw), CreatedAt: rec.createdAt, UpdatedAt: rec.createdAt,
		}).Error; err != nil {
			t.Fatal(err)
		}
	}

	if err := svc.CleanupDetachedUserResources("owner", resources); err != nil {
		t.Fatalf("CleanupDetachedUserResources() error = %v", err)
	}
	var remaining []model.Resource
	if err := db.Order("id asc").Find(&remaining).Error; err != nil {
		t.Fatal(err)
	}
	if len(remaining) != 1 || remaining[0].ID != "zip-live-latest" {
		t.Fatalf("expected only latest live-canvas export zip to survive, got %+v", remaining)
	}
}
