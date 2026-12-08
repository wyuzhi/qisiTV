package task

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"qisitv/backend/internal/beeftv"
	"qisitv/backend/internal/channelurl"
	"qisitv/backend/internal/generation"
	"qisitv/backend/internal/kernel"
	"qisitv/backend/internal/model"
	"qisitv/backend/internal/repository"
)

func (s *Service) Retry(userID, id string) (*model.Task, error) {
	return s.retry(userID, id, nil)
}

// RetryWithCredentialRefresh is an in-process retry command. It can update
// only connection credentials of an unaccepted task; request content and the
// original admission identity are immutable. HTTP callers cannot set it.
func (s *Service) RetryWithCredentialRefresh(userID, id, expectedInputJSON, inputJSON string) (*model.Task, error) {
	return s.retry(userID, id, &retryCredentialRefresh{expectedInputJSON, inputJSON})
}

func (s *Service) retry(userID, id string, refresh *retryCredentialRefresh) (*model.Task, error) {
	if s.deps.Runtime == nil || s.deps.Images == nil || s.deps.Failures == nil || s.deps.Secrets == nil || s.deps.Catalog == nil || s.deps.Media == nil || s.deps.Policy == nil || s.deps.Projects == nil || s.deps.Present == nil {
		return nil, unavailable()
	}
	if s.deps.Runtime.IsDraining() {
		return nil, drainError(DrainRetryMessage)
	}
	if s.store == nil {
		return nil, kernel.WrapAppError(kernel.CodeInternal, "任务服务不可用", errStoreRequired)
	}
	task, err := s.store.TaskForUser(userID, id)
	if err != nil {
		return nil, err
	}
	if task.CreationSubmissionID != nil {
		return nil, kernel.NewAppError(kernel.CodeConflict, CreationRetryConflictMessage)
	}
	if RetiredAgentTask(task) {
		return nil, kernel.BadAuthRequest(RetiredAgentBoundaryMessage)
	}
	if task.Status != model.TaskStatusFailed && task.Status != model.TaskStatusCancelled {
		return nil, errors.New(RetryOnlyFailedOrCancelled)
	}
	if PausedLikeAIReceipt(task.InputJSON) {
		return nil, kernel.BadAuthRequest(channelurl.ErrLikeAIPlaintext.Error())
	}
	if err := s.deps.Images.ValidateRetry(task); err != nil {
		return nil, err
	}
	if task.ProviderCancelStatus == model.ProviderCancelStatusRequested {
		return nil, kernel.BadAuthRequest(CancellationPendingRetryMessage)
	}
	moderation := s.deps.Failures.IsModeration(task.Error)
	if strings.TrimSpace(task.ErrorCode) != "" {
		moderation = generation.PersistedFailure(task.Error, task.ErrorCode).IsModeration()
	}
	if moderation {
		return nil, kernel.BadAuthRequest(ContentModerationRetryMessage)
	}
	if refresh != nil {
		if err := s.validateRetryCredentialRefresh(task, *refresh); err != nil {
			return nil, err
		}
	}
	effectiveStage, errorCode := task.Stage, task.ErrorCode
	if task.RecoveryOutcome != nil && *task.RecoveryOutcome == RecoveryNoResult && (effectiveStage == "submission_unknown" || effectiveStage == model.TaskStageRecoveryStopped) {
		// The saved category only restates the old stage; recovery proved no result.
		effectiveStage, errorCode = "", ""
	}
	if s.deps.Failures.BlocksRetry(task.Error, effectiveStage, errorCode) && !(refresh != nil && s.deps.Failures.Category(task.Error, effectiveStage, errorCode) == generation.CategoryAuth) {
		category := s.deps.Failures.Category(task.Error, effectiveStage, errorCode)
		if !s.provablyNotChargedAllowsManualRetry(task, category) {
			if effectiveStage == "submission_unknown" || effectiveStage == model.TaskStageRecoveryStopped || category == generation.CategorySubmissionUncertain {
				return nil, kernel.BadAuthRequest(SubmissionUncertainRetryMessage)
			}
			if category == generation.CategoryDownloadFailed {
				return nil, kernel.BadAuthRequest(DownloadFailureRetryMessage)
			}
			message := s.deps.Failures.UserMessage(task.Error)
			if errorCode != "" {
				// A saved failure answers with its saved text, not a reclassification.
				message, _ = PersistedFailureView(task.Error, effectiveStage, errorCode)
			}
			return nil, kernel.BadAuthRequest(message)
		}
		// Persisted route evidence already proved the request was never accepted upstream
		// (outcome reason=not_charged, regenerate=allowed); clear stale uncertainty stage so
		// unacceptedTaskForRetry can refresh managed credentials if needed.
		effectiveStage, errorCode = "", ""
	}
	if refresh != nil {
		task.InputJSON = refresh.inputJSON
	}
	decryptedInput, err := s.deps.Secrets.DecryptInputJSON(task.InputJSON)
	if err != nil {
		return nil, err
	}
	var taskInput map[string]any
	if err := json.Unmarshal([]byte(decryptedInput), &taskInput); err != nil {
		return nil, err
	}
	managedRefreshed := false
	if refresh == nil && task.LogicalModelID == "" && unacceptedTaskForRetry(task, effectiveStage) && beeftv.IsManagedTaskInput(decryptedInput) {
		beforeManaged, _ := json.Marshal(taskInput)
		stripManagedSecretsForRetry(taskInput)
		resolvedInput, resolveErr := s.deps.Secrets.ResolveManaged(taskInput)
		if resolveErr != nil {
			return nil, resolveErr
		}
		if resolvedInput != nil {
			taskInput = resolvedInput
		}
		if !hasResolvedAPIKey(taskInput) {
			return nil, kernel.BadAuthRequest("BeefTV 连接已断开，请先在设置中重新连接")
		}
		afterManaged, _ := json.Marshal(taskInput)
		managedRefreshed = string(beforeManaged) != string(afterManaged)
	}
	if err := s.deps.Catalog.PrepareRetry(task, taskInput); err != nil {
		return nil, err
	}
	if err := s.deps.Catalog.RequireCustomChannels(taskInput); err != nil {
		return nil, err
	}
	// A resumed provider task already owns its uploaded references. Only fresh
	// submissions should be blocked by the current local-media contract.
	if task.ProviderRequestID == "" {
		if err := s.deps.Media.ValidateTransport(userID, taskInput); err != nil {
			return nil, err
		}
	}
	limit, err := s.deps.Policy.ActiveTaskLimit()
	if err != nil {
		return nil, err
	}
	if err := s.deps.Projects.EnsureActive(userID, task.ProjectID); err != nil {
		return nil, err
	}
	if refresh != nil || managedRefreshed {
		if err := s.deps.Secrets.Protect(taskInput); err != nil {
			return nil, err
		}
		encoded, err := json.Marshal(taskInput)
		if err != nil {
			return nil, err
		}
		task.InputJSON = string(encoded)
	}
	if refresh != nil {
		store, ok := s.store.(credentialRetryStore)
		if !ok {
			return nil, unavailable()
		}
		task, err = store.RetryWithExpectedInput(userID, task, limit, refresh.expectedInputJSON)
	} else {
		task, err = s.store.Retry(userID, task, limit)
	}
	if errors.Is(err, repository.ErrActiveTaskLimit) {
		return nil, activeLimitError(limit)
	}
	if errors.Is(err, repository.ErrTaskNotRetryable) {
		return nil, kernel.BadAuthRequest(RetryNotRetryableMessage)
	}
	if mapped := mapTaskScopeError(err); mapped != nil {
		return nil, mapped
	}
	if mapped := mapTaskResourceError(err); mapped != nil {
		return nil, mapped
	}
	if err != nil {
		return nil, err
	}
	s.log(userID, task.ID, "info", "任务已重新入队", "")
	return presentTask(s.deps.Present, *task)
}

func (s *Service) Cancel(ctx context.Context, userID, id string) (*model.Task, error) {
	_ = ctx
	if s.store == nil {
		return nil, kernel.WrapAppError(kernel.CodeInternal, "任务服务不可用", errStoreRequired)
	}
	if s.deps.Runtime == nil || s.deps.Present == nil {
		return nil, unavailable()
	}
	task, err := s.store.TaskForUser(userID, id)
	if err != nil {
		return nil, err
	}
	if task.Status != model.TaskStatusQueued && task.Status != model.TaskStatusRunning {
		if task.Status == model.TaskStatusCancelled {
			return presentTask(s.deps.Present, *task)
		}
		if task.Status == model.TaskStatusFailed {
			return s.stopRetrievableRecovery(userID, task)
		}
		return nil, fmt.Errorf("任务当前状态为 %s，无法取消", task.Status)
	}

	s.hydrateProviderRequestID(task)
	now := s.now()
	cancelled, err := s.store.CancelIfStatus(userID, id, task.Status, now)
	if err != nil {
		return nil, err
	}
	if !cancelled {
		latest, latestErr := s.store.TaskForUser(userID, id)
		if latestErr != nil {
			return nil, latestErr
		}
		if latest.Status == model.TaskStatusCancelled {
			return presentTask(s.deps.Present, *latest)
		}
		return nil, errors.New(CancelChangedMessage)
	}

	task.Status = model.TaskStatusCancelled
	task.Stage = "任务已取消"
	task.Error = "任务已取消"
	task.CompletedAt = &now
	s.deps.Runtime.StopLocalWait(task.ID)

	if s.deps.TextReplay != nil {
		if err := s.deps.TextReplay.Finalize(task.ID, model.TaskStatusCancelled); err != nil {
			s.log(task.UserID, task.ID, "error", "取消任务后归并文本回放失败", err.Error())
		}
	}
	s.log(task.UserID, task.ID, "warn", "用户主动取消任务", "")

	if task.ProviderRequestID != "" && s.deps.Provider != nil {
		cancelTask := *task
		run := func() {
			requestCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			if err := s.deps.Provider.RequestCancel(requestCtx, &cancelTask); err != nil {
				s.log(cancelTask.UserID, cancelTask.ID, "error", "发送上游取消请求失败", err.Error())
			}
		}
		started := false
		if s.deps.Runtime != nil {
			started = s.deps.Runtime.Dispatch(run)
		}
		if !started {
			run()
		}
	}

	return presentTask(s.deps.Present, *task)
}

func (s *Service) stopRetrievableRecovery(userID string, task *model.Task) (*model.Task, error) {
	s.hydrateProviderRequestID(task)
	presented, err := presentTask(s.deps.Present, *task)
	if err != nil {
		return nil, err
	}
	outcome := ComputeOutcome(*task, "", OutcomeFacts{})
	if presented != nil && presented.Outcome != nil {
		outcome = *presented.Outcome
	}
	if outcome.Phase != "retrievable" {
		return nil, fmt.Errorf("任务当前状态为 %s，无法取消", task.Status)
	}
	if task.Stage == model.TaskStageRecoveryStopped {
		return presented, nil
	}
	now := s.now()
	stopped, err := s.store.StopRecoveryIfFailed(userID, task.ID, now)
	if err != nil {
		return nil, err
	}
	if !stopped {
		latest, latestErr := s.store.TaskForUser(userID, task.ID)
		if latestErr != nil {
			return nil, latestErr
		}
		if latest.Status == model.TaskStatusFailed && latest.Stage == model.TaskStageRecoveryStopped {
			return presentTask(s.deps.Present, *latest)
		}
		return nil, errors.New(CancelChangedMessage)
	}
	task.Stage = model.TaskStageRecoveryStopped
	task.NextPollAt = nil
	s.deps.Runtime.StopLocalWait(task.ID)
	s.log(task.UserID, task.ID, "warn", "用户停止自动取回", "")
	return presentTask(s.deps.Present, *task)
}

func (s *Service) provablyNotChargedAllowsManualRetry(task *model.Task, category generation.FailureCategory) bool {
	if task == nil || s.deps.Present == nil {
		return false
	}
	switch category {
	case generation.CategoryNetwork,
		generation.CategoryTimeout,
		generation.CategoryUnknown,
		generation.CategorySubmissionUncertain,
		generation.CategoryMalformedResponse,
		generation.CategoryDeliveryFailed,
		generation.CategoryAsyncFailed,
		generation.CategoryResultsMissing:
	default:
		return false
	}
	presented, err := presentTask(s.deps.Present, *task)
	if err != nil || presented == nil || presented.Outcome == nil {
		return false
	}
	return presented.Outcome.Phase == "failed" &&
		presented.Outcome.Regenerate == "allowed" &&
		presented.Outcome.Reason == ReasonNotCharged
}
