package assistantturns_test

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"testing"
	"time"

	"qisitv/backend/internal/assistantturns"
	"qisitv/backend/internal/canvas"
	"qisitv/backend/internal/database"
	"qisitv/backend/internal/model"
	"qisitv/backend/internal/repository"
	localtask "qisitv/backend/internal/task"
)

func TestRegisterContinuationManifestsBatchAndBatchedProjection(t *testing.T) {
	fx := openTurnFixture(t)
	if _, err := fx.turns.Begin(fx.userID, fx.canvasID, continuationSource, assistantturns.Input{PermissionMode: assistantturns.PermissionCanvas}); err != nil {
		t.Fatal(err)
	}
	if err := fx.turns.BindDurableSession(fx.userID, continuationSource, contextSession, false); err != nil {
		t.Fatal(err)
	}

	const total = 120
	nodeIDs := make([]string, 0, total)
	opByNode := make(map[string]string, total)
	doc := fx.readCanvas(t)
	nodes := doc["nodes"].([]any)
	created := make([]any, 0, total)
	for i := 0; i < total; i++ {
		nodeID := fmt.Sprintf("shot-%03d", i)
		nodeIDs = append(nodeIDs, nodeID)
		opByNode[nodeID] = fmt.Sprintf("proposal:gp-batch:%s", nodeID)
		nodes = append(nodes, map[string]any{
			"id":       nodeID,
			"type":     "image",
			"title":    nodeID,
			"position": map[string]any{"x": i * 20, "y": 10},
			"metadata": map[string]any{},
		})
		created = append(created, map[string]any{"id": nodeID})
	}
	doc["nodes"] = nodes
	after := fx.writeCanvas(t, doc)
	fx.receipt(t, continuationSource, "create-batch-nodes", "canvas.nodes.create", map[string]any{
		"canvasId": fx.canvasID,
		"revision": after,
		"created":  created,
	})
	if err := fx.turns.Finalize(continuationSource); err != nil {
		t.Fatal(err)
	}

	row, err := fx.turns.ArmContinuation(fx.userID, assistantturns.ContinuationInput{
		CanvasID:     fx.canvasID,
		SessionID:    contextSession,
		SourceTurnID: continuationSource,
		ProposalID:   "gp-batch",
		Kind:         "image",
		NodeIDs:      nodeIDs,
	})
	if err != nil {
		t.Fatal(err)
	}

	manifests := assistantturns.SingleNodeContinuationManifests("gp-batch", nodeIDs)
	if len(manifests) != total {
		t.Fatalf("manifests len = %d, want %d", len(manifests), total)
	}
	if err := fx.turns.RegisterContinuationManifests(fx.userID, row.ID, manifests); err != nil {
		t.Fatalf("RegisterContinuationManifests: %v", err)
	}
	// Exact replay must be idempotent.
	if err := fx.turns.RegisterContinuationManifests(fx.userID, row.ID, manifests); err != nil {
		t.Fatalf("idempotent RegisterContinuationManifests replay: %v", err)
	}
	// Conflicting manifest payload for an already registered source must fail cleanly.
	conflict := []assistantturns.ContinuationManifest{{
		SourceNodeID: nodeIDs[0],
		Submissions: []assistantturns.ContinuationSubmission{{
			OperationID:   opByNode[nodeIDs[0]],
			OutputNodeIDs: []string{nodeIDs[0], "unexpected-output"},
		}},
	}}
	contextReason(t, fx.turns.RegisterContinuationManifests(fx.userID, row.ID, conflict), "continuation_conflict")

	// Seed 120 tasks: 60 ready succeeded, 40 running, 20 failed.
	doc = fx.readCanvas(t)
	nodes = doc["nodes"].([]any)
	nodeIndex := make(map[string]map[string]any, len(nodes))
	for _, rawNode := range nodes {
		m := rawNode.(map[string]any)
		if id, _ := m["id"].(string); id != "" {
			nodeIndex[id] = m
		}
	}
	for i, nodeID := range nodeIDs {
		opID := opByNode[nodeID]
		taskID := fmt.Sprintf("task-batch-%03d", i)
		input, _ := json.Marshal(map[string]any{
			"metadata": map[string]any{"sourceNodeId": nodeID, "nodeId": nodeID, "outputNodeIds": []string{nodeID}},
		})
		status := model.TaskStatusRunning
		switch {
		case i < 60:
			status = model.TaskStatusSucceeded
		case i >= 100:
			status = model.TaskStatusFailed
		}
		task := model.Task{
			ID:                taskID,
			UserID:            fx.userID,
			ProjectID:         fx.canvasID,
			ClientOperationID: &opID,
			Type:              "canvas_image",
			Status:            status,
			InputJSON:         string(input),
		}
		if err := fx.db.Create(&task).Error; err != nil {
			t.Fatalf("create task %s: %v", taskID, err)
		}
		if i < 60 {
			resID := "res-" + taskID
			if err := fx.db.Create(&model.Resource{ID: resID, UserID: fx.userID, Status: model.ResourceStatusReady}).Error; err != nil {
				t.Fatalf("create resource %s: %v", resID, err)
			}
			assetID := "asset-" + resID
			assetRaw, _ := json.Marshal(map[string]any{
				"id": assetID, "kind": "image", "title": nodeID, "coverUrl": "", "source": "生成任务",
				"tags": []any{}, "status": "confirmed",
				"data": map[string]any{"dataUrl": "", "url": "", "storageKey": "resource:" + resID, "width": 1, "height": 1, "bytes": 1, "mimeType": "image/png"},
			})
			if _, err := fx.canvas.UpsertUserAsset(fx.userID, assetRaw); err != nil {
				t.Fatalf("upsert asset %s: %v", assetID, err)
			}
			payload, _ := json.Marshal(localtask.BindOutput(
				localtask.CanonicalOutput{OutputIndex: 0, MediaType: "image", ResourceID: resID},
				task.ID,
				localtask.TargetBindingFromInput(task.InputJSON),
			))
			if err := fx.db.Create(&model.Result{
				ID:      "out-" + taskID,
				UserID:  fx.userID,
				TaskID:  task.ID,
				Kind:    localtask.ResultKindGenerationOutput,
				Payload: string(payload),
			}).Error; err != nil {
				t.Fatalf("create output %s: %v", taskID, err)
			}
			nodeIndex[nodeID]["metadata"] = map[string]any{
				"taskId":     taskID,
				"taskStatus": "succeeded",
				"status":     "success",
				"storageKey": "resource:" + resID,
				"assetId":    assetID,
			}
		} else if i >= 100 {
			nodeIndex[nodeID]["metadata"] = map[string]any{
				"taskId":     taskID,
				"taskStatus": "failed",
				"status":     "error",
			}
		} else {
			nodeIndex[nodeID]["metadata"] = map[string]any{
				"taskId":     taskID,
				"taskStatus": "running",
				"status":     "loading",
			}
		}
	}
	fx.writeCanvas(t, doc)

	rows, err := fx.turns.ListContinuations(fx.userID, fx.canvasID, contextSession)
	if err != nil {
		t.Fatalf("ListContinuations: %v", err)
	}
	if len(rows) != 1 {
		t.Fatalf("rows len = %d, want 1", len(rows))
	}
	got := rows[0]
	if got.State != "waiting" {
		t.Fatalf("state = %q, want waiting", got.State)
	}
	if len(got.TaskIDs) != total {
		t.Fatalf("TaskIDs len = %d, want %d", len(got.TaskIDs), total)
	}
	if len(got.SelectedNodeIDs) != total {
		t.Fatalf("SelectedNodeIDs len = %d, want %d", len(got.SelectedNodeIDs), total)
	}
	// While 40 tasks are still running, ClaimContinuation must report waiting.
	_, err = fx.turns.ClaimContinuation(fx.userID, row.ID, nil)
	contextReason(t, err, "continuation_waiting")

	// Mark the remaining 40 running tasks failed so all 120 tasks are settled, then claim must succeed via batched projection.
	if err := fx.db.Model(&model.Task{}).Where("user_id = ? AND status = ?", fx.userID, model.TaskStatusRunning).Update("status", model.TaskStatusFailed).Error; err != nil {
		t.Fatal(err)
	}
	claimed, err := fx.turns.ClaimContinuation(fx.userID, row.ID, nil)
	if err != nil {
		t.Fatalf("ClaimContinuation: %v", err)
	}
	if claimed.State != "claimed" || len(claimed.TaskIDs) != total {
		t.Fatalf("claimed = state:%q tasks:%d, want claimed/%d", claimed.State, len(claimed.TaskIDs), total)
	}
	// Exact replay after claim remains idempotent.
	if err := fx.turns.RegisterContinuationManifests(fx.userID, row.ID, manifests); err != nil {
		t.Fatalf("idempotent post-claim replay failed: %v", err)
	}
}

func TestListContinuationsReadsViaReadPoolWhileWriteTxBlocked(t *testing.T) {
	dir := t.TempDir()
	writeDB, err := database.Open(database.Config{Driver: "sqlite", DataDir: dir})
	if err != nil {
		t.Fatalf("open writeDB: %v", err)
	}
	if err := database.ConfigurePool(writeDB); err != nil {
		t.Fatalf("configure write pool: %v", err)
	}
	if err := database.MigrateLocalSchema(writeDB); err != nil {
		t.Fatalf("migrate schema: %v", err)
	}
	readDB, err := database.OpenReadOnly(writeDB)
	if err != nil || readDB == nil {
		t.Fatalf("open readDB: err=%v db=%v", err, readDB)
	}
	t.Cleanup(func() {
		if sqlDB, err := readDB.DB(); err == nil {
			_ = sqlDB.Close()
		}
		if sqlDB, err := writeDB.DB(); err == nil {
			_ = sqlDB.Close()
		}
	})

	if err := writeDB.Create(&model.Workspace{ID: "local", Name: "本地工作区"}).Error; err != nil {
		t.Fatal(err)
	}
	repo := repository.New(writeDB)
	repo.SetReadDB(readDB)
	canv := canvas.New(repo, nil)
	turns := assistantturns.New(assistantturns.NewStore(repo), testCanvasFactory{base: canv}, filepath.Join(dir, "assistant-turns"))
	fx := &turnFixture{db: writeDB, dir: dir, repo: repo, canvas: canv, turns: turns, userID: "local", canvasID: "canvas-readpool"}
	fx.writeCanvas(t, map[string]any{
		"id": fx.canvasID, "title": "读池", "revision": 0,
		"nodes":       []any{map[string]any{"id": "source", "type": "image", "title": "镜头", "position": map[string]any{"x": 0, "y": 0}, "metadata": map[string]any{}}},
		"connections": []any{},
	})
	if _, err := turns.Begin(fx.userID, fx.canvasID, continuationSource, assistantturns.Input{PermissionMode: assistantturns.PermissionCanvas}); err != nil {
		t.Fatal(err)
	}
	if err := turns.BindDurableSession(fx.userID, continuationSource, contextSession, false); err != nil {
		t.Fatal(err)
	}
	fx.receipt(t, continuationSource, "create-source", "canvas.nodes.create", map[string]any{
		"canvasId": fx.canvasID,
		"revision": fx.revision(t),
		"created":  []any{map[string]any{"id": "source"}},
	})
	if err := turns.Finalize(continuationSource); err != nil {
		t.Fatal(err)
	}
	row, err := turns.ArmContinuation(fx.userID, assistantturns.ContinuationInput{
		CanvasID:     fx.canvasID,
		SessionID:    contextSession,
		SourceTurnID: continuationSource,
		ProposalID:   "gp-readpool",
		Kind:         "image",
		NodeIDs:      []string{"source"},
	})
	if err != nil {
		t.Fatal(err)
	}
	opID := "proposal:gp-readpool:source"
	if err := turns.RegisterContinuationManifests(fx.userID, row.ID, []assistantturns.ContinuationManifest{{
		SourceNodeID: "source",
		Submissions:  []assistantturns.ContinuationSubmission{{OperationID: opID, OutputNodeIDs: []string{"source"}}},
	}}); err != nil {
		t.Fatal(err)
	}
	input, _ := json.Marshal(map[string]any{"metadata": map[string]any{"sourceNodeId": "source", "nodeId": "source", "outputNodeIds": []string{"source"}}})
	if err := writeDB.Create(&model.Task{
		ID:                "task-readpool-1",
		UserID:            fx.userID,
		ProjectID:         fx.canvasID,
		ClientOperationID: &opID,
		Type:              "canvas_image",
		Status:            model.TaskStatusRunning,
		InputJSON:         string(input),
	}).Error; err != nil {
		t.Fatal(err)
	}
	// First call persists the resolved task_ids_json so steady-state polling is pure read.
	if initial, err := turns.ListContinuations(fx.userID, fx.canvasID, contextSession); err != nil || len(initial) != 1 || len(initial[0].TaskIDs) != 1 {
		t.Fatalf("initial ListContinuations = %+v err=%v", initial, err)
	}

	txReady := make(chan struct{})
	releaseTx := make(chan struct{})
	txDone := make(chan error, 1)
	go func() {
		tx := writeDB.Begin()
		if tx.Error != nil {
			txDone <- tx.Error
			return
		}
		if err := tx.Create(&model.SystemSetting{Key: "lock-cont", ValueJSON: `"1"`}).Error; err != nil {
			_ = tx.Rollback()
			txDone <- err
			return
		}
		close(txReady)
		<-releaseTx
		txDone <- tx.Commit().Error
	}()

	select {
	case <-txReady:
	case err := <-txDone:
		t.Fatalf("writer tx exited early: %v", err)
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for writer tx")
	}
	defer func() {
		close(releaseTx)
		if err := <-txDone; err != nil {
			t.Errorf("writer tx commit failed: %v", err)
		}
	}()

	readDone := make(chan error, 1)
	go func() {
		rows, err := turns.ListContinuations(fx.userID, fx.canvasID, contextSession)
		if err != nil || len(rows) != 1 || rows[0].State != "waiting" || len(rows[0].TaskIDs) != 1 {
			readDone <- fmt.Errorf("ListContinuations: rows=%+v err=%w", rows, err)
			return
		}
		pending, err := turns.PendingContinuations("", 16)
		if err != nil || len(pending) != 1 {
			readDone <- fmt.Errorf("PendingContinuations: len=%d err=%w", len(pending), err)
			return
		}
		if _, err := turns.RuntimeState(fx.userID, continuationSource); err != nil {
			readDone <- fmt.Errorf("RuntimeState: %w", err)
			return
		}
		readDone <- nil
	}()

	select {
	case err := <-readDone:
		if err != nil {
			t.Fatalf("assistantturns reads failed while writer tx held: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("assistantturns reads blocked on writer pool instead of using ReadDB")
	}
}
