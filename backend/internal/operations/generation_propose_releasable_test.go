package operations

import (
	"encoding/json"
	"path/filepath"
	"testing"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"

	"qisitv/backend/internal/database"
	"qisitv/backend/internal/model"
	localtask "qisitv/backend/internal/task"
)

func TestOpGenerationProposeRejectsCompletedOrNonAdmissibleProductionTargets(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "propose_releasable.db")), &gorm.Config{
		Logger: logger.Default.LogMode(logger.Silent),
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := database.MigrateLocalSchema(db); err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.Resource{ID: "res-done-img", UserID: "owner", Status: model.ResourceStatusReady}).Error; err != nil {
		t.Fatal(err)
	}
	opImg1 := "proposal:gp-prev:img1"
	if err := db.Create(&model.Task{
		ID:                "task-done-img",
		UserID:            "owner",
		ProjectID:         "c1",
		Type:              "canvas_image",
		Status:            model.TaskStatusSucceeded,
		ClientOperationID: &opImg1,
		Prompt:            "首帧",
	}).Error; err != nil {
		t.Fatal(err)
	}
	outBytes, _ := json.Marshal(localtask.CanonicalOutput{
		OutputIndex:   0,
		MediaType:     "image",
		ResourceID:    "res-done-img",
		TargetBinding: &localtask.TargetBinding{NodeID: "img1"},
	})
	if err := db.Create(&model.Result{
		ID:      "result-done-img",
		UserID:  "owner",
		TaskID:  "task-done-img",
		Kind:    localtask.ResultKindGenerationOutput,
		Payload: string(outBytes),
	}).Error; err != nil {
		t.Fatal(err)
	}
	opVidFailed := "proposal:gp-prev:vid-failed"
	if err := db.Create(&model.Task{
		ID:                "task-failed-vid",
		UserID:            "owner",
		ProjectID:         "c1",
		Type:              "canvas_video",
		Status:            model.TaskStatusFailed,
		ClientOperationID: &opVidFailed,
		Prompt:            "旧失败镜头",
		Error:             "upstream error",
	}).Error; err != nil {
		t.Fatal(err)
	}
	opImgRunning := "proposal:gp-prev:img-running"
	if err := db.Create(&model.Task{
		ID:                "task-running-img",
		UserID:            "owner",
		ProjectID:         "c1",
		Type:              "canvas_image",
		Status:            model.TaskStatusRunning,
		ClientOperationID: &opImgRunning,
		Prompt:            "运行中首帧",
	}).Error; err != nil {
		t.Fatal(err)
	}
	opImgFailed := "proposal:gp-prev:img-failed"
	if err := db.Create(&model.Task{
		ID:                "task-failed-img",
		UserID:            "owner",
		ProjectID:         "c1",
		Type:              "canvas_image",
		Status:            model.TaskStatusFailed,
		ClientOperationID: &opImgFailed,
		Prompt:            "失败首帧",
		Error:             "provider timeout",
	}).Error; err != nil {
		t.Fatal(err)
	}

	doneImg := imageNode("img1", "image-model")
	doneMeta := doneImg["metadata"].(map[string]any)
	doneMeta["status"] = "success"
	doneMeta["taskId"] = "task-done-img"
	doneMeta["taskStatus"] = "succeeded"
	doneMeta["taskClientOperationId"] = "proposal:gp-prev:img1"
	doneMeta["storageKey"] = "resource:res-done-img"

	freshImg := imageNode("img2", "image-model")

	runningImg := imageNode("img-running", "image-model")
	runningMeta := runningImg["metadata"].(map[string]any)
	runningMeta["status"] = "loading"
	runningMeta["taskId"] = "task-running-img"
	runningMeta["taskStatus"] = "running"
	runningMeta["taskClientOperationId"] = "proposal:gp-prev:img-running"

	failedWave1Img := imageNode("img-failed", "image-model")
	failedImgMeta := failedWave1Img["metadata"].(map[string]any)
	failedImgMeta["status"] = "error"
	failedImgMeta["taskId"] = "task-failed-img"
	failedImgMeta["taskStatus"] = "failed"
	failedImgMeta["taskClientOperationId"] = "proposal:gp-prev:img-failed"

	freshVid := imageNode("vid1", "video-model")
	freshVid["type"] = "video"
	freshVid["metadata"].(map[string]any)["videoStartFrameNodeId"] = "img1"

	freshWave2Vid := imageNode("vid-after-failed", "video-model")
	freshWave2Vid["type"] = "video"
	freshWave2Vid["metadata"].(map[string]any)["videoStartFrameNodeId"] = "img-failed"

	failedWave2Vid := imageNode("vid-failed", "video-model")
	failedWave2Vid["type"] = "video"
	failedMeta := failedWave2Vid["metadata"].(map[string]any)
	failedMeta["status"] = "error"
	failedMeta["taskId"] = "task-failed-vid"
	failedMeta["taskStatus"] = "failed"
	failedMeta["taskClientOperationId"] = "proposal:gp-prev:vid-failed"
	failedMeta["videoStartFrameNodeId"] = "img2"

	doc := map[string]any{
		"revision": 1,
		"nodes":    []any{doneImg, freshImg, runningImg, failedWave1Img, freshVid, freshWave2Vid, failedWave2Vid},
		"connections": []any{
			map[string]any{"fromNodeId": "img1", "toNodeId": "vid1"},
			map[string]any{"fromNodeId": "img2", "toNodeId": "vid-failed"},
			map[string]any{"fromNodeId": "img-failed", "toNodeId": "vid-after-failed"},
		},
	}
	rawDoc, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	probe := &proposeProbe{doc: rawDoc}
	probe.resolve = func(_, selected string) (AssistantGenerationModel, error) {
		return AssistantGenerationModel{Display: selected, ModelKey: selected, Revision: 1}, nil
	}
	ctx := &Context{UserID: "owner", Domain: probe, Tx: db}

	// 1. Including already-completed upstream img1 in productionNodeIds with regenerate=false must fail fast.
	if _, err := opCanvasGenerationPropose(ctx, json.RawMessage(`{"canvasId":"c1","nodeIds":["vid1"],"productionNodeIds":["img1","vid1"]}`)); AsError(err) == nil || AsError(err).Reason != "generation_task_exists" {
		t.Fatalf("expected generation_task_exists for already-completed upstream in productionNodeIds, got %v", err)
	}

	// 2. Proposing only the clean vid1 (referencing already-completed img1 without putting img1 in productionNodeIds) succeeds.
	if _, err := opCanvasGenerationPropose(ctx, json.RawMessage(`{"canvasId":"c1","nodeIds":["vid1"],"productionNodeIds":["vid1"]}`)); err != nil {
		t.Fatalf("clean vid1 proposal should succeed, got %v", err)
	}

	// 3. Wave 2 node with prior failed task history in productionNodeIds (regenerate=false) must also fail fast
	// to stay in parity with CanAdmitPendingProductionNodeInTx and avoid continuation_target_changed stalls.
	if _, err := opCanvasGenerationPropose(ctx, json.RawMessage(`{"canvasId":"c1","nodeIds":["img2"],"productionNodeIds":["img2","vid-failed"]}`)); AsError(err) == nil || AsError(err).Reason != "generation_task_exists" {
		t.Fatalf("expected generation_task_exists for Wave 2 node with prior task state, got %v", err)
	}

	// 4. Explicit regenerate=true allows re-proposing completed img1 or failed Wave 2 vid-failed.
	if _, err := opCanvasGenerationPropose(ctx, json.RawMessage(`{"canvasId":"c1","nodeIds":["img1"],"productionNodeIds":["img1","vid1"],"regenerate":true}`)); err != nil {
		t.Fatalf("regenerate=true on completed img1 + clean vid1 should succeed, got %v", err)
	}
	if _, err := opCanvasGenerationPropose(ctx, json.RawMessage(`{"canvasId":"c1","nodeIds":["img2"],"productionNodeIds":["img2","vid-failed"],"regenerate":true}`)); err != nil {
		t.Fatalf("regenerate=true on fresh img2 + prior-failed vid-failed should succeed, got %v", err)
	}

	// 5. Running node must be rejected under both regenerate=false and regenerate=true.
	for _, payload := range []string{
		`{"canvasId":"c1","nodeIds":["img-running"],"productionNodeIds":["img-running"]}`,
		`{"canvasId":"c1","nodeIds":["img-running"],"productionNodeIds":["img-running"],"regenerate":true}`,
	} {
		if _, err := opCanvasGenerationPropose(ctx, json.RawMessage(payload)); AsError(err) == nil || AsError(err).Reason != "generation_task_exists" {
			t.Fatalf("expected generation_task_exists for running node payload=%s, got %v", payload, err)
		}
	}

	// 6. Failed node in Wave 1 + clean Wave 2 succeeds under regenerate=false (Wave 1 retryable, Wave 2 clean).
	if _, err := opCanvasGenerationPropose(ctx, json.RawMessage(`{"canvasId":"c1","nodeIds":["img-failed"],"productionNodeIds":["img-failed","vid-after-failed"]}`)); err != nil {
		t.Fatalf("failed Wave 1 + clean Wave 2 should succeed, got %v", err)
	}
}
