package operations_test

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"infinite-canvas/backend/internal/cloudsync"
	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/operations"
)

type fakeCloudSyncHost struct {
	statusResp       cloudsync.SyncStatus
	listResp         []cloudsync.MergedCanvasItem
	pushResp         cloudsync.PushResult
	pullResp         cloudsync.PullResult
	revisionsResp    []cloudsync.SyncRevisionSummary
	restoreResp      cloudsync.RestoreResult
	purgeResp        cloudsync.TrashPurgeResult
	prefsStatusResp  cloudsync.PreferencesSyncStatus
	prefsPushResp    cloudsync.PreferencesSyncStatus
	prefsPullResp    cloudsync.PreferencesSyncStatus
	lastSpaceTeamID  string
	lastCanvasID     string
	lastPushOpts     cloudsync.PushOptions
	lastPullOpts     cloudsync.PullOptions
	lastRestoreRev   int64
	lastRemovedID    string
	lastPurgedTeamID string
	pushCount        int
	pullCount        int
	restoreCount     int
	removeCount      int
	purgeCount       int
	prefsPushCount   int
	prefsPullCount   int
}

func (f *fakeCloudSyncHost) StatusForSpace(_ context.Context, _, teamID string) (cloudsync.SyncStatus, error) {
	f.lastSpaceTeamID = teamID
	return f.statusResp, nil
}

func (f *fakeCloudSyncHost) ListCanvasesForSpace(_ context.Context, _, teamID string) ([]cloudsync.MergedCanvasItem, error) {
	f.lastSpaceTeamID = teamID
	return f.listResp, nil
}

func (f *fakeCloudSyncHost) PushCanvas(_ context.Context, _, canvasID string, opts cloudsync.PushOptions) (cloudsync.PushResult, error) {
	f.pushCount++
	f.lastCanvasID = canvasID
	f.lastPushOpts = opts
	return f.pushResp, nil
}

func (f *fakeCloudSyncHost) PullCanvas(_ context.Context, _, canvasID string, opts cloudsync.PullOptions) (cloudsync.PullResult, error) {
	f.pullCount++
	f.lastCanvasID = canvasID
	f.lastPullOpts = opts
	return f.pullResp, nil
}

func (f *fakeCloudSyncHost) ListRevisionsForSpace(_ context.Context, canvasID string, _ int, teamID string) ([]cloudsync.SyncRevisionSummary, error) {
	f.lastCanvasID = canvasID
	f.lastSpaceTeamID = teamID
	return f.revisionsResp, nil
}

func (f *fakeCloudSyncHost) RestoreRevisionForSpace(_ context.Context, _, canvasID string, rev int64, teamID string) (cloudsync.RestoreResult, error) {
	f.restoreCount++
	f.lastCanvasID = canvasID
	f.lastRestoreRev = rev
	f.lastSpaceTeamID = teamID
	return f.restoreResp, nil
}

func (f *fakeCloudSyncHost) DeleteCloudCanvasForSpace(_ context.Context, _, canvasID, teamID string) error {
	f.removeCount++
	f.lastRemovedID = canvasID
	f.lastSpaceTeamID = teamID
	return nil
}

func (f *fakeCloudSyncHost) PurgeTrashForSpace(_ context.Context, _, teamID string) (cloudsync.TrashPurgeResult, error) {
	f.purgeCount++
	f.lastPurgedTeamID = teamID
	return f.purgeResp, nil
}

func (f *fakeCloudSyncHost) PreferencesStatus(_ context.Context) (cloudsync.PreferencesSyncStatus, error) {
	return f.prefsStatusResp, nil
}

func (f *fakeCloudSyncHost) PushPreferences(_ context.Context, _ bool) (cloudsync.PreferencesSyncStatus, error) {
	f.prefsPushCount++
	return f.prefsPushResp, nil
}

func (f *fakeCloudSyncHost) PullPreferences(_ context.Context) (cloudsync.PreferencesSyncStatus, error) {
	f.prefsPullCount++
	return f.prefsPullResp, nil
}

func TestCloudSyncOpsAndRealSQLiteApprovalLifecycle(t *testing.T) {
	h := newHarness(t)
	db := h.service.Database()
	host := &fakeCloudSyncHost{
		statusResp: cloudsync.SyncStatus{Connected: false, Enabled: false},
		listResp: []cloudsync.MergedCanvasItem{
			{CanvasID: h.canvasID, Title: "第 1 集", SyncState: cloudsync.SyncStateAhead},
		},
		pushResp: cloudsync.PushResult{CanvasID: h.canvasID, CloudRevision: 2},
		pullResp: cloudsync.PullResult{CanvasID: h.canvasID, CloudRevision: 2},
		revisionsResp: []cloudsync.SyncRevisionSummary{
			{CloudRevision: 2, ActorName: "林昼", DeviceName: "MacBook Pro"},
		},
		restoreResp:     cloudsync.RestoreResult{CanvasID: h.canvasID, RestoredCloudRev: 1, CloudRevision: 3},
		purgeResp:       cloudsync.TrashPurgeResult{PurgedCanvases: 1, FreedBytes: 1024},
		prefsStatusResp: cloudsync.PreferencesSyncStatus{Connected: true, SyncState: "synced"},
		prefsPushResp:   cloudsync.PreferencesSyncStatus{Connected: true, SyncState: "synced", CloudRevision: 1},
		prefsPullResp:   cloudsync.PreferencesSyncStatus{Connected: true, SyncState: "synced", CloudRevision: 1},
	}
	h.registry.SetCloudSyncHost(host)

	const turnID = "fedcba9876543210fedcba9876543210"
	if err := db.Create(&model.AssistantTurn{
		TurnID:           turnID,
		UserID:           h.userID,
		CanvasID:         h.canvasID,
		DurableSessionID: "sess-cs-1",
		State:            "open",
		PermissionMode:   "canvas",
	}).Error; err != nil {
		t.Fatalf("seed assistant turn: %v", err)
	}
	assistantCaller := h.assistant()

	// 1. Disconnected status returns account-login onboarding notes.
	res, err := h.registry.Execute(operations.Request{
		UserID:       h.userID,
		Caller:       assistantCaller,
		Op:           "workspace.cloud_sync.status",
		TurnID:       turnID,
		TurnCanvasID: h.canvasID,
		Params:       json.RawMessage(`{}`),
	})
	if err != nil {
		t.Fatalf("status disconnected: %v", err)
	}
	resMap := res.Result.(map[string]any)
	if _, hasPrefs := resMap["preferences"]; hasPrefs {
		t.Fatalf("disconnected status should not embed preferences")
	}

	// 2. Connected but disabled status warns clearly without preferences.
	host.statusResp = cloudsync.SyncStatus{Connected: true, Enabled: false}
	res, err = h.registry.Execute(operations.Request{
		UserID:       h.userID,
		Caller:       assistantCaller,
		Op:           "workspace.cloud_sync.status",
		TurnID:       turnID,
		TurnCanvasID: h.canvasID,
		Params:       json.RawMessage(`{}`),
	})
	if err != nil {
		t.Fatalf("status connected-disabled: %v", err)
	}
	if _, hasPrefs := res.Result.(map[string]any)["preferences"]; hasPrefs {
		t.Fatalf("disabled cloud sync should not embed preferences")
	}

	// 3. Connected & enabled status embeds preferences; list & revisions work cleanly.
	host.statusResp = cloudsync.SyncStatus{Connected: true, Enabled: true}
	res, err = h.registry.Execute(operations.Request{
		UserID:       h.userID,
		Caller:       assistantCaller,
		Op:           "workspace.cloud_sync.status",
		TurnID:       turnID,
		TurnCanvasID: h.canvasID,
		Params:       json.RawMessage(`{"teamId":"team_1"}`),
	})
	if err != nil {
		t.Fatalf("status connected-enabled: %v", err)
	}
	if host.lastSpaceTeamID != "team_1" {
		t.Fatalf("expected team_1, got %q", host.lastSpaceTeamID)
	}
	if _, hasPrefs := res.Result.(map[string]any)["preferences"]; !hasPrefs {
		t.Fatalf("expected preferences status when connected & enabled")
	}
	if _, err := h.registry.Execute(operations.Request{
		UserID:       h.userID,
		Caller:       assistantCaller,
		Op:           "workspace.cloud_sync.list",
		TurnID:       turnID,
		TurnCanvasID: h.canvasID,
		Params:       json.RawMessage(`{}`),
	}); err != nil {
		t.Fatalf("list: %v", err)
	}
	if _, err := h.registry.Execute(operations.Request{
		UserID:       h.userID,
		Caller:       assistantCaller,
		Op:           "workspace.cloud_sync.revisions",
		TurnID:       turnID,
		TurnCanvasID: h.canvasID,
		Params:       json.RawMessage(`{}`),
	}); err != nil {
		t.Fatalf("revisions: %v", err)
	}
	if host.lastCanvasID != h.canvasID {
		t.Fatalf("expected default canvasId %q, got %q", h.canvasID, host.lastCanvasID)
	}

	// 4. Safe direct writes run without approval (personal push, safe pull, prefs push).
	if _, err := h.registry.Execute(operations.Request{
		UserID:       h.userID,
		Caller:       assistantCaller,
		Op:           "workspace.cloud_sync.push",
		OpID:         "op-personal-push-1",
		TurnID:       turnID,
		TurnCanvasID: h.canvasID,
		Params:       json.RawMessage(`{"summary":"首稿"}`),
	}); err != nil {
		t.Fatalf("personal push: %v", err)
	}
	if host.pushCount != 1 || !host.lastPushOpts.AutoResolve || host.lastPushOpts.TeamID != "" {
		t.Fatalf("unexpected personal push opts: count=%d opts=%#v", host.pushCount, host.lastPushOpts)
	}
	if _, err := h.registry.Execute(operations.Request{
		UserID:       h.userID,
		Caller:       assistantCaller,
		Op:           "workspace.cloud_sync.pull",
		OpID:         "op-safe-pull-1",
		TurnID:       turnID,
		TurnCanvasID: h.canvasID,
		Params:       json.RawMessage(`{}`),
	}); err != nil {
		t.Fatalf("safe pull: %v", err)
	}
	if host.pullCount != 1 || host.lastPullOpts.ForceOverwrite {
		t.Fatalf("unexpected safe pull opts: count=%d opts=%#v", host.pullCount, host.lastPullOpts)
	}
	if _, err := h.registry.Execute(operations.Request{
		UserID:       h.userID,
		Caller:       assistantCaller,
		Op:           "workspace.cloud_sync.preferences",
		OpID:         "op-prefs-push-1",
		TurnID:       turnID,
		TurnCanvasID: h.canvasID,
		Params:       json.RawMessage(`{"action":"push"}`),
	}); err != nil {
		t.Fatalf("preferences push: %v", err)
	}
	if host.prefsPushCount != 1 {
		t.Fatalf("expected PushPreferences called once")
	}

	// 5. Malformed or unknown-field params fail closed at precheck (Decision: "deny").
	for _, bad := range []struct {
		op     string
		params string
	}{
		{"workspace.cloud_sync.push", `{"teamId":"team_1","autoResolve":"true"}`},
		{"workspace.cloud_sync.push", `{"teamId":"team_1","unknownField":123}`},
		{"workspace.cloud_sync.pull", `{"forceOverwrite":"yes"}`},
		{"workspace.cloud_sync.preferences", `{"action":"invalid"}`},
	} {
		pre, preErr := operations.EvaluatePaidToolPrecheckInTx(db, h.service.BindDomain(db), h.userID, operations.ToolPrecheckRequest{
			CanvasID:  h.canvasID,
			SessionID: "sess-cs-bad",
			TurnID:    turnID,
			CallID:    "call-bad-" + bad.op,
			ToolName:  strings.ReplaceAll(bad.op, ".", "_"),
			OpName:    bad.op,
			Params:    json.RawMessage(bad.params),
		})
		if preErr != nil {
			t.Fatalf("precheck %s unexpected err: %v", bad.op, preErr)
		}
		if pre.Decision != "deny" {
			t.Fatalf("expected deny for bad %s(%s), got %+v", bad.op, bad.params, pre)
		}
	}

	// 6. Real SQLite DB approval lifecycle:
	//    Precheck with OMITTED canvasId -> fail-closed before approval -> approve ->
	//    Execute WITH explicit canvasId (matching operation-bridge.mjs injection) -> succeeds ->
	//    Single-use consumption prevents re-use on a second call.
	preTeamPush, err := operations.EvaluatePaidToolPrecheckInTx(db, h.service.BindDomain(db), h.userID, operations.ToolPrecheckRequest{
		CanvasID:  h.canvasID,
		SessionID: "sess-cs-1",
		TurnID:    turnID,
		CallID:    "call-team-push-1",
		ToolName:  "workspace_cloud_sync_push",
		OpName:    "workspace.cloud_sync.push",
		Params:    json.RawMessage(`{"teamId":"team_9","summary":"发给团队"}`),
	})
	if err != nil || preTeamPush.Decision != "approval_required" || preTeamPush.ProposalID == "" {
		t.Fatalf("expected approval_required for team push, got %+v err=%v", preTeamPush, err)
	}
	if strings.Contains(preTeamPush.Summary, "目标画布") {
		t.Fatalf("same-canvas team push summary should not repeat canvas ID: %s", preTeamPush.Summary)
	}

	execTeamPushParams, _ := json.Marshal(map[string]any{
		"canvasId": h.canvasID,
		"teamId":   "team_9",
		"summary":  "发给团队",
	})
	if _, err := h.registry.Execute(operations.Request{
		UserID:       h.userID,
		Caller:       assistantCaller,
		Op:           "workspace.cloud_sync.push",
		OpID:         "call-team-push-1",
		TurnID:       turnID,
		TurnCanvasID: h.canvasID,
		Params:       execTeamPushParams,
	}); err == nil || operations.AsError(err).Reason != "approval_required" {
		t.Fatalf("expected approval_required before owner decision, got %v", err)
	}

	if _, _, err := operations.DecideToolApprovalInTx(db, h.userID, preTeamPush.ProposalID, "approve", "ui", "", nil); err != nil {
		t.Fatalf("DecideToolApprovalInTx approve: %v", err)
	}
	if _, err := h.registry.Execute(operations.Request{
		UserID:       h.userID,
		Caller:       assistantCaller,
		Op:           "workspace.cloud_sync.push",
		OpID:         "call-team-push-1",
		TurnID:       turnID,
		TurnCanvasID: h.canvasID,
		Params:       execTeamPushParams,
	}); err != nil {
		t.Fatalf("approved team push should succeed even when precheck omitted canvasId: %v", err)
	}
	if host.pushCount != 2 || host.lastPushOpts.TeamID != "team_9" {
		t.Fatalf("expected second push to team_9, got count=%d opts=%#v", host.pushCount, host.lastPushOpts)
	}

	// Single-use consumption: a fresh OpID with same params cannot reuse the consumed approval.
	if _, err := h.registry.Execute(operations.Request{
		UserID:       h.userID,
		Caller:       assistantCaller,
		Op:           "workspace.cloud_sync.push",
		OpID:         "call-team-push-2",
		TurnID:       turnID,
		TurnCanvasID: h.canvasID,
		Params:       execTeamPushParams,
	}); err == nil || operations.AsError(err).Reason != "approval_required" {
		t.Fatalf("consumed approval must not authorize a second call, got %v", err)
	}

	// 7. Cross-canvas approval summary explicitly names target canvas ID.
	preCross, err := operations.EvaluatePaidToolPrecheckInTx(db, h.service.BindDomain(db), h.userID, operations.ToolPrecheckRequest{
		CanvasID:  h.canvasID,
		SessionID: "sess-cs-1",
		TurnID:    turnID,
		CallID:    "call-cross-restore-1",
		ToolName:  "workspace_cloud_sync_restore",
		OpName:    "workspace.cloud_sync.restore",
		Params:    json.RawMessage(`{"canvasId":"other-canvas-99","revision":2}`),
	})
	if err != nil || preCross.Decision != "approval_required" {
		t.Fatalf("expected approval_required for cross-canvas restore, got %+v err=%v", preCross, err)
	}
	if !strings.Contains(preCross.Summary, "other-canvas-99") {
		t.Fatalf("cross-canvas approval summary must include target canvas ID: %s", preCross.Summary)
	}

	// 8. External caller can execute all sensitive cloud sync ops directly.
	externalCaller := operations.ExternalCaller(false)
	for _, step := range []struct {
		op     string
		opID   string
		params string
	}{
		{"workspace.cloud_sync.restore", "ext-restore-1", `{"canvasId":"` + h.canvasID + `","revision":2}`},
		{"workspace.cloud_sync.remove", "ext-remove-1", `{"canvasId":"` + h.canvasID + `"}`},
		{"workspace.cloud_sync.purge_trash", "ext-purge-1", `{"teamId":"team_9"}`},
		{"workspace.cloud_sync.preferences", "ext-prefs-pull-1", `{"action":"pull"}`},
		{"workspace.cloud_sync.pull", "ext-force-pull-1", `{"canvasId":"` + h.canvasID + `","forceOverwrite":true}`},
	} {
		if _, err := h.registry.Execute(operations.Request{
			UserID: h.userID,
			Caller: externalCaller,
			Op:     step.op,
			OpID:   step.opID,
			Params: json.RawMessage(step.params),
		}); err != nil {
			t.Fatalf("external %s failed: %v", step.op, err)
		}
	}
	if host.restoreCount != 1 || host.removeCount != 1 || host.purgeCount != 1 || host.prefsPullCount != 1 || host.pullCount != 2 {
		t.Fatalf("unexpected external counts: restore=%d remove=%d purge=%d prefsPull=%d pull=%d",
			host.restoreCount, host.removeCount, host.purgeCount, host.prefsPullCount, host.pullCount)
	}

	// 9. canvas.ui.control supports opening the cloud_sync panel.
	if _, err := h.registry.Execute(operations.Request{
		UserID:       h.userID,
		Caller:       assistantCaller,
		Op:           "canvas.ui.control",
		TurnID:       turnID,
		TurnCanvasID: h.canvasID,
		Params:       json.RawMessage(`{"canvasId":"` + h.canvasID + `","action":"open_panel","panel":"cloud_sync"}`),
	}); err != nil {
		t.Fatalf("canvas.ui.control open_panel cloud_sync failed: %v", err)
	}
}
