package task

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"

	localasset "infinite-canvas/backend/internal/asset"
	cw "infinite-canvas/backend/internal/canvasworkflow"
	"infinite-canvas/backend/internal/mediatools"
	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/repository"
)

func canvasMediaLifecycleNodes(t *testing.T) []struct {
	name string
	node cw.Node
} {
	t.Helper()
	plan, err := cw.PlanCharacterReplacement(640, 360, 30, 30, nil, 12)
	if err != nil {
		t.Fatal(err)
	}
	plan.SourceResourceID = "source"
	plan.Segments[0].ResourceID = "seg-in"
	plan.Segments[0].OutputResourceID = "seg-out"
	manifest, err := json.Marshal(plan)
	if err != nil {
		t.Fatal(err)
	}
	return []struct {
		name string
		node cw.Node
	}{
		{
			name: "video.frame",
			node: cw.Node{ID: "frame", Role: "operation", OperationID: "video.frame", OperationVersion: 1, MediaType: "image", Config: map[string]any{"seconds": 0.0}},
		},
		{
			name: "replacement-prepare",
			node: cw.Node{ID: "prep", Role: "operation", OperationID: cw.ReplacementPrepareOperation, OperationVersion: 1, MediaType: "text", Config: map[string]any{"maxSegments": float64(12)}},
		},
		{
			name: "replacement-finish",
			node: cw.Node{ID: "finish", Role: "operation", OperationID: cw.ReplacementFinishOperation, OperationVersion: 1, MediaType: "video", Config: map[string]any{"manifest": string(manifest)}},
		},
	}
}

func mediaLifecycleFixture(t *testing.T, node cw.Node) (*repository.Repository, *localasset.Service, *model.Task) {
	t.Helper()
	fakeFFmpeg := filepath.Join(t.TempDir(), "ffmpeg")
	if err := os.WriteFile(fakeFFmpeg, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv(mediatools.FFmpegPathEnv, fakeFFmpeg)

	svc, db, _ := specializedSQLite(t, nil)
	repo := repository.New(db)
	for _, id := range []string{"source", "seg-in", "seg-out"} {
		res := model.Resource{ID: id, UserID: "owner", Kind: "video", Status: model.ResourceStatusReady, MimeType: "video/mp4"}
		if err := db.Create(&res).Error; err != nil {
			t.Fatal(err)
		}
	}
	if _, err := svc.CreateCanvasMediaTask("owner", node, "source", "media-run"); err != nil {
		t.Fatal(err)
	}
	claimed, err := repo.ClaimNextTask("worker", time.Minute)
	if err != nil || claimed == nil {
		t.Fatalf("claim: task=%+v err=%v", claimed, err)
	}
	resources := localasset.NewService(localasset.Dependencies{Repository: localasset.NewRepository(repo), Blobs: localasset.NewFileStore(t.TempDir()), LocalStorage: true})
	return repo, resources, claimed
}

func TestCanvasMediaDeadlineFinalizesFailureWithoutAutomaticReclaim(t *testing.T) {
	for _, tc := range canvasMediaLifecycleNodes(t) {
		t.Run(tc.name, func(t *testing.T) {
			repo, resources, claimed := mediaLifecycleFixture(t, tc.node)
			ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
			defer cancel()
			open := func(string, string) (*model.Resource, io.ReadCloser, error) {
				<-ctx.Done()
				return nil, nil, ctx.Err()
			}
			if err := ProcessCanvasMedia(ctx, repo, resources, open, nil, nil, nil, claimed); err != nil {
				t.Fatal(err)
			}
			stored, err := repo.Task(claimed.ID)
			if err != nil || stored.Status != model.TaskStatusFailed || stored.Stage != "处理超时" || stored.CompletedAt == nil || stored.Error != TaskTimeoutMessage(claimed.Type) || stored.ResultJSON != "" {
				t.Fatalf("timeout did not persist a failed task: %+v err=%v", stored, err)
			}
			if stored.LeaseOwner != "" || stored.LeaseExpiresAt != nil {
				t.Fatal("timeout left an active lease")
			}
			if again, err := repo.ClaimNextTask("next-worker", time.Minute); err != nil || again != nil {
				t.Fatalf("timed-out task was automatically reclaimed: %+v err=%v", again, err)
			}
		})
	}
}

func TestCanvasMediaCancellationPreservesUserAndLeaseState(t *testing.T) {
	for _, tc := range canvasMediaLifecycleNodes(t) {
		for _, cause := range []string{"user", "lease"} {
			t.Run(tc.name+"/"+cause, func(t *testing.T) {
				repo, resources, claimed := mediaLifecycleFixture(t, tc.node)
				ctx, cancel := context.WithCancel(context.Background())
				defer cancel()
				open := func(string, string) (*model.Resource, io.ReadCloser, error) {
					if cause == "user" {
						if done, err := repo.CancelTaskIfStatus(claimed.UserID, claimed.ID, model.TaskStatusRunning, time.Now()); err != nil || !done {
							t.Fatalf("cancel: done=%t err=%v", done, err)
						}
					} else {
						reclaimMediaTask(t, repo, claimed.ID)
					}
					cancel()
					return nil, nil, ctx.Err()
				}
				if err := ProcessCanvasMedia(ctx, repo, resources, open, nil, nil, nil, claimed); !errors.Is(err, context.Canceled) {
					t.Fatalf("cancellation changed: %v", err)
				}
				stored, err := repo.Task(claimed.ID)
				if err != nil {
					t.Fatal(err)
				}
				if cause == "user" && stored.Status != model.TaskStatusCancelled || cause == "lease" && (stored.Status != model.TaskStatusRunning || stored.LeaseOwner != "next-worker") {
					t.Fatalf("cancelled worker overwrote current task state: %+v", stored)
				}
			})
		}
	}
}

func TestCanvasMediaDeadlineCannotOverwriteExpiredOrReassignedLease(t *testing.T) {
	for _, tc := range canvasMediaLifecycleNodes(t) {
		for _, reassigned := range []bool{false, true} {
			name := tc.name + "/expired"
			if reassigned {
				name = tc.name + "/reassigned"
			}
			t.Run(name, func(t *testing.T) {
				repo, resources, claimed := mediaLifecycleFixture(t, tc.node)
				ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
				defer cancel()
				open := func(string, string) (*model.Resource, io.ReadCloser, error) {
					if reassigned {
						reclaimMediaTask(t, repo, claimed.ID)
					} else if err := repo.DB().Model(&model.Task{}).Where("id = ?", claimed.ID).Update("lease_expires_at", time.Now().Add(-time.Minute)).Error; err != nil {
						t.Fatal(err)
					}
					<-ctx.Done()
					return nil, nil, ctx.Err()
				}
				if err := ProcessCanvasMedia(ctx, repo, resources, open, nil, nil, nil, claimed); !errors.Is(err, repository.ErrTaskStateConflict) {
					t.Fatalf("stale timeout was not fenced: %v", err)
				}
				stored, err := repo.Task(claimed.ID)
				if err != nil || stored.Status != model.TaskStatusRunning || stored.CompletedAt != nil || stored.Error != "" {
					t.Fatalf("stale timeout changed the task: %+v err=%v", stored, err)
				}
				if reassigned && stored.LeaseOwner != "next-worker" {
					t.Fatal("stale timeout replaced the new lease")
				}
			})
		}
	}
}

func reclaimMediaTask(t *testing.T, repo *repository.Repository, id string) {
	t.Helper()
	if err := repo.DB().Model(&model.Task{}).Where("id = ?", id).Update("lease_expires_at", time.Now().Add(-time.Minute)).Error; err != nil {
		t.Fatal(err)
	}
	if next, err := repo.ClaimNextTask("next-worker", time.Minute); err != nil || next == nil || next.ID != id {
		t.Fatalf("reclaim: task=%+v err=%v", next, err)
	}
}
