package task

import (
	"context"
	"testing"
	"time"

	"qisitv/backend/internal/channelurl"
	"qisitv/backend/internal/model"
	"qisitv/backend/internal/repository"
	"qisitv/backend/internal/taskruntime"
)

func TestClaimedLikeAIPlaintextReceiptSuspendsBeforeRouting(t *testing.T) {
	_, db, _ := specializedSQLite(t, nil)
	repo := repository.New(db)
	for _, id := range []string{"", "original-receipt"} {
		now := time.Now()
		expires := now.Add(time.Minute)
		frozen := `{"config":{"baseUrl":"` + channelurl.LikeAIBaseURL + `","interfaceType":"likeai-video"}}`
		task := &model.Task{
			ID: "likeai-hold-" + id, UserID: "owner", Type: "canvas_video",
			Status: model.TaskStatusRunning, InputJSON: frozen, ProviderRequestID: id,
			LeaseOwner: "worker", LeaseExpiresAt: &expires, CreatedAt: now, UpdatedAt: now,
		}
		if err := db.Create(task).Error; err != nil {
			t.Fatal(err)
		}
		deps := WorkerExecuteDeps{
			Repo: repo, Log: func(string, string, string, string, string) error { return nil },
			BeginRouteAttempt: func(*model.Task) (*model.RouteAttempt, error) {
				t.Fatal("held task began a route attempt")
				return nil, nil
			},
		}
		outcome := ExecuteClaimedTask(deps, fakeClaimedSession{ctx: context.Background(), task: task})
		if outcome.Err != nil || !outcome.Applied || outcome.Kind != taskruntime.KindSuspended || outcome.ProviderAccepted != (id != "") {
			t.Fatalf("unexpected outcome: %+v", outcome)
		}
		stored, err := repo.Task(task.ID)
		if err != nil || stored.Status != model.TaskStatusRunning || stored.ProviderRequestID != id || stored.InputJSON != frozen || stored.LeaseOwner != "" || stored.NextPollAt == nil || !stored.NextPollAt.After(now) {
			t.Fatalf("held task changed receipt or was not deferred: %+v (%v)", stored, err)
		}
	}
}
