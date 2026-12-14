package assistantturns

import (
	"errors"
	"strings"

	"gorm.io/gorm"
	"qisitv/backend/internal/generation"
	"qisitv/backend/internal/model"
	"qisitv/backend/internal/repository"
	localtask "qisitv/backend/internal/task"
	"qisitv/backend/internal/taskdelivery"
)

const (
	taskStageRequestNotSent = "请求尚未提交"
	sqlBindChunkSize        = 400
)

type TargetBindingState string

const (
	TargetBindingWaiting       TargetBindingState = "waiting"
	TargetBindingReady         TargetBindingState = "ready"
	TargetBindingFailed        TargetBindingState = "failed"
	TargetBindingTargetChanged TargetBindingState = "target_changed"
)

type TaskTargetInspection struct {
	Projection taskdelivery.Projection
	State      TargetBindingState
}

// TaskProjectionBatch caches the fixed bulk queries needed to project and
// inspect a batch of tasks without N+1 SQL per task.
type TaskProjectionBatch struct {
	providerRequestIDs map[string]string
	resultsByTask      map[string][]model.Result
	readyResources     map[string]bool
	evidence           map[string]repository.ImageRecoveryEvidence
}

func chunkStrings(items []string, size int) [][]string {
	if len(items) == 0 {
		return nil
	}
	if size <= 0 {
		size = sqlBindChunkSize
	}
	chunks := make([][]string, 0, (len(items)+size-1)/size)
	for start := 0; start < len(items); start += size {
		end := start + size
		if end > len(items) {
			end = len(items)
		}
		chunks = append(chunks, items[start:end])
	}
	return chunks
}

func uniqueNonEmptyStrings(items []string) []string {
	out := make([]string, 0, len(items))
	seen := make(map[string]struct{}, len(items))
	for _, raw := range items {
		val := strings.TrimSpace(raw)
		if val == "" {
			continue
		}
		if _, ok := seen[val]; ok {
			continue
		}
		seen[val] = struct{}{}
		out = append(out, val)
	}
	return out
}

// LoadTasksByClientOperationsInTx fetches tasks for a batch of client operation
// keys in fixed chunked queries. When projectID is non-empty, results are scoped
// to that project.
func LoadTasksByClientOperationsInTx(tx *gorm.DB, userID, projectID string, opIDs []string) (map[string]model.Task, error) {
	if tx == nil {
		return nil, errors.New("task lookup requires a database connection")
	}
	cleaned := uniqueNonEmptyStrings(opIDs)
	out := make(map[string]model.Task, len(cleaned))
	if len(cleaned) == 0 {
		return out, nil
	}
	for _, chunk := range chunkStrings(cleaned, sqlBindChunkSize) {
		var rows []model.Task
		query := tx.Where("user_id = ? AND client_operation_id IN ?", userID, chunk)
		if projectID != "" {
			query = query.Where("project_id = ?", projectID)
		}
		if err := query.Find(&rows).Error; err != nil {
			return nil, err
		}
		for _, row := range rows {
			if row.ClientOperationID != nil {
				out[*row.ClientOperationID] = row
			}
		}
	}
	return out, nil
}

// LoadTasksAndProjectionBatchInTx loads tasks by client operation key together
// with their bulk delivery/outcome projection inputs in a fixed set of queries.
func LoadTasksAndProjectionBatchInTx(tx *gorm.DB, userID, projectID string, opIDs []string) (map[string]model.Task, *TaskProjectionBatch, error) {
	tasksByOp, err := LoadTasksByClientOperationsInTx(tx, userID, projectID, opIDs)
	if err != nil {
		return nil, nil, err
	}
	tasks := make([]model.Task, 0, len(tasksByOp))
	for _, task := range tasksByOp {
		tasks = append(tasks, task)
	}
	batch, err := LoadTaskProjectionBatchInTx(tx, userID, tasks)
	if err != nil {
		return nil, nil, err
	}
	return tasksByOp, batch, nil
}

// LoadTaskProjectionBatchInTx preloads output results, ready resources,
// provider request IDs, and image recovery evidence for a set of tasks in a
// fixed number of bulk SQL queries.
func LoadTaskProjectionBatchInTx(tx *gorm.DB, userID string, tasks []model.Task) (*TaskProjectionBatch, error) {
	if tx == nil {
		return nil, errors.New("task projection requires a database connection")
	}
	batch := &TaskProjectionBatch{
		providerRequestIDs: make(map[string]string),
		resultsByTask:      make(map[string][]model.Result, len(tasks)),
		readyResources:     make(map[string]bool),
		evidence:           make(map[string]repository.ImageRecoveryEvidence),
	}
	if len(tasks) == 0 {
		return batch, nil
	}
	taskIDs := make([]string, 0, len(tasks))
	needProviderReqIDs := make([]string, 0)
	needEvidenceIDs := make([]string, 0)
	seenTask := make(map[string]struct{}, len(tasks))
	for _, task := range tasks {
		if task.ID == "" {
			continue
		}
		if _, ok := seenTask[task.ID]; ok {
			continue
		}
		seenTask[task.ID] = struct{}{}
		taskIDs = append(taskIDs, task.ID)
		if (task.Status == model.TaskStatusFailed || task.Status == model.TaskStatusCancelled) && task.ProviderRequestID == "" {
			needProviderReqIDs = append(needProviderReqIDs, task.ID)
		}
		if task.Status != model.TaskStatusQueued && task.Status != model.TaskStatusRunning && task.Status != model.TaskStatusSucceeded {
			needEvidenceIDs = append(needEvidenceIDs, task.ID)
		}
	}
	repo := repository.New(tx)
	for _, chunk := range chunkStrings(needProviderReqIDs, sqlBindChunkSize) {
		ids, err := repo.LatestProviderRequestIDsForTasks(chunk)
		if err != nil {
			return nil, err
		}
		for taskID, reqID := range ids {
			batch.providerRequestIDs[taskID] = reqID
		}
	}
	for _, chunk := range chunkStrings(taskIDs, sqlBindChunkSize) {
		var records []model.Result
		if err := tx.Where("task_id IN ? AND user_id = ? AND kind = ?", chunk, userID, localtask.ResultKindGenerationOutput).Find(&records).Error; err != nil {
			return nil, err
		}
		for _, rec := range records {
			batch.resultsByTask[rec.TaskID] = append(batch.resultsByTask[rec.TaskID], rec)
		}
	}
	resourceIDs := make([]string, 0)
	for _, records := range batch.resultsByTask {
		stored, err := taskdelivery.DecodeStoredOutputs(records)
		if err != nil {
			continue
		}
		for _, output := range stored {
			if output.ResourceID != "" && output.MaterializationErrorCode == "" {
				resourceIDs = append(resourceIDs, output.ResourceID)
			}
		}
	}
	for _, chunk := range chunkStrings(uniqueNonEmptyStrings(resourceIDs), sqlBindChunkSize) {
		var rows []struct{ ID string }
		if err := tx.Model(&model.Resource{}).Select("id").Where("id IN ? AND user_id = ? AND status = ?", chunk, userID, model.ResourceStatusReady).Find(&rows).Error; err != nil {
			return nil, err
		}
		for _, row := range rows {
			batch.readyResources[row.ID] = true
		}
	}
	for _, chunk := range chunkStrings(needEvidenceIDs, sqlBindChunkSize) {
		ev, err := repo.ImageRecoveryEvidence(chunk)
		if err != nil {
			return nil, err
		}
		for taskID, item := range ev {
			batch.evidence[taskID] = item
		}
	}
	return batch, nil
}

// Project computes the canonical task delivery and outcome projection from
// preloaded batch facts.
func (b *TaskProjectionBatch) Project(task model.Task) (taskdelivery.Projection, map[int]localtask.CanonicalOutput, map[string]bool, error) {
	if b == nil {
		return taskdelivery.Projection{}, nil, nil, errors.New("task projection batch is nil")
	}
	if (task.Status == model.TaskStatusFailed || task.Status == model.TaskStatusCancelled) && task.ProviderRequestID == "" {
		if reqID := b.providerRequestIDs[task.ID]; reqID != "" {
			task.ProviderRequestID = reqID
		}
	}
	stored, err := taskdelivery.DecodeStoredOutputs(b.resultsByTask[task.ID])
	if err != nil {
		return taskdelivery.Projection{}, nil, nil, err
	}
	storedByIndex := make(map[int]localtask.CanonicalOutput, len(stored))
	readyResources := make(map[string]bool, len(stored))
	for i := range stored {
		output := stored[i]
		if _, duplicate := storedByIndex[output.OutputIndex]; duplicate {
			return taskdelivery.Projection{}, nil, nil, continuationError("task_mismatch")
		}
		if output.ResourceID != "" && output.MaterializationErrorCode == "" {
			if b.readyResources[output.ResourceID] {
				readyResources[output.ResourceID] = true
				if output.MaterializedAssetID == "" {
					output.MaterializedAssetID = localtask.MaterializedAssetID(task.ID, output.OutputIndex)
				}
			} else {
				output.MaterializedAssetID = ""
			}
		}
		stored[i] = output
		storedByIndex[output.OutputIndex] = output
	}
	var facts localtask.OutcomeFacts
	if task.Status != model.TaskStatusQueued && task.Status != model.TaskStatusRunning && task.Status != model.TaskStatusSucceeded {
		facts = localtask.OutcomeFacts{RequestNotSent: task.Stage == taskStageRequestNotSent}
		if e, ok := b.evidence[task.ID]; ok {
			facts.HasImageReceipt = e.HasReceipt
			if e.Attempt != nil && e.Attempt.RouteRun == task.RouteRun {
				facts.DispatchState = e.Attempt.DispatchState
				if e.Submission != nil && e.Submission.UserID == task.UserID {
					facts.ImageResponseAccepted = e.Submission.ResponseAccepted
				}
			}
		}
	}
	failedRetryBlocked := generation.PersistedFailureBlocksRetry(task.Error, task.Stage, task.ErrorCode)
	proj := taskdelivery.ProjectWithFacts(task, stored, nil, failedRetryBlocked, facts)
	return proj, storedByIndex, readyResources, nil
}

// InspectTaskTargets evaluates target node binding state against preloaded
// batch facts without issuing per-task SQL queries.
func (b *TaskProjectionBatch) InspectTaskTargets(
	task model.Task,
	expectedKind string,
	primaryNodeID string,
	targetNodeIDs []string,
	nodeMeta func(nodeID string) (map[string]any, bool),
) (TaskTargetInspection, error) {
	for _, nodeID := range targetNodeIDs {
		meta, exists := nodeMeta(nodeID)
		if !exists {
			return TaskTargetInspection{State: TargetBindingTargetChanged}, nil
		}
		nodeTaskID, _ := meta["taskId"].(string)
		if strings.TrimSpace(nodeTaskID) != task.ID {
			return TaskTargetInspection{State: TargetBindingTargetChanged}, nil
		}
	}
	proj, storedByIndex, readyResources, err := b.Project(task)
	if err != nil {
		return TaskTargetInspection{}, err
	}
	if task.Status == model.TaskStatusCancelled {
		return TaskTargetInspection{Projection: proj, State: TargetBindingFailed}, nil
	}
	if task.Status != model.TaskStatusSucceeded {
		if proj.Outcome.Phase == "running" || proj.Outcome.Phase == "fetching" || proj.Outcome.Phase == "retrievable" {
			return TaskTargetInspection{Projection: proj, State: TargetBindingWaiting}, nil
		}
		return TaskTargetInspection{Projection: proj, State: TargetBindingFailed}, nil
	}
	if len(storedByIndex) > len(targetNodeIDs) {
		return TaskTargetInspection{Projection: proj, State: TargetBindingWaiting}, nil
	}
	waiting, failed, targetChanged := false, false, false
	for index, nodeID := range targetNodeIDs {
		output, present := storedByIndex[index]
		if !present {
			waiting = true
			continue
		}
		if output.MaterializationErrorCode != "" {
			if output.MediaType == expectedKind && output.TargetBinding != nil && output.TargetBinding.NodeID == primaryNodeID {
				failed = true
			} else {
				waiting = true
			}
			continue
		}
		meta, _ := nodeMeta(nodeID)
		key, _ := meta["storageKey"].(string)
		if output.ResourceID == "" || !strings.HasPrefix(key, "resource:") || meta["status"] != "success" || meta["resourceReloadAvailable"] == true {
			waiting = true
			continue
		}
		// Delivery keeps the task's primary node on every canonical output.
		// Native multi-image destinations are the immutable indexed outputNodeIds
		// checked above, exactly as taskbinding.Bind resolves them.
		if key != "resource:"+output.ResourceID || output.TargetBinding == nil || output.TargetBinding.NodeID != primaryNodeID || output.MediaType != expectedKind {
			targetChanged = true
			continue
		}
		if !readyResources[output.ResourceID] {
			waiting = true
			continue
		}
	}
	if waiting {
		return TaskTargetInspection{Projection: proj, State: TargetBindingWaiting}, nil
	}
	if targetChanged {
		return TaskTargetInspection{Projection: proj, State: TargetBindingTargetChanged}, nil
	}
	if failed || proj.Outcome.Phase == "failed" {
		return TaskTargetInspection{Projection: proj, State: TargetBindingFailed}, nil
	}
	if proj.Outcome.Phase != "ready" {
		return TaskTargetInspection{Projection: proj, State: TargetBindingWaiting}, nil
	}
	return TaskTargetInspection{Projection: proj, State: TargetBindingReady}, nil
}

// ProjectTaskInTx computes the canonical task delivery and outcome projection
// inside the caller's transaction. Any database or payload error is returned
// directly so callers defer observation without mutating or replacing tasks.
func ProjectTaskInTx(tx *gorm.DB, userID string, task model.Task) (taskdelivery.Projection, map[int]localtask.CanonicalOutput, map[string]bool, error) {
	batch, err := LoadTaskProjectionBatchInTx(tx, userID, []model.Task{task})
	if err != nil {
		return taskdelivery.Projection{}, nil, nil, err
	}
	return batch.Project(task)
}
