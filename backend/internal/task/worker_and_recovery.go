package task

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	localasset "infinite-canvas/backend/internal/asset"
	"infinite-canvas/backend/internal/beeftv"
	"infinite-canvas/backend/internal/editing"
	"infinite-canvas/backend/internal/generation"
	"infinite-canvas/backend/internal/kernel"
	"infinite-canvas/backend/internal/model"
	"infinite-canvas/backend/internal/outbound"
	"infinite-canvas/backend/internal/protocol"
	"infinite-canvas/backend/internal/repository"
	"infinite-canvas/backend/internal/transcription"

	"gorm.io/gorm"
)

const (
	CanvasBindRecoveryBatch           = 64
	NewAPIChannel2TaskSyncMaxAge      = 5 * time.Minute
	WorkerSlotLeaseDuration           = time.Minute
	TimelineRenderFileName            = "timeline-render.mp4"
	VideoRecoveryBatch                = 4
	VideoRecoveryPassTimeout          = 30 * time.Second
	VideoRecoveryDefaultBackoff       = 30 * time.Second
	ProviderTaskRecoveryLeaseDuration = 10 * time.Minute
)

type CanvasBindDeps struct {
	Repo                *repository.Repository
	Intents             func(model.Task) []CanvasBindingIntent
	PrepareSeedream     func(model.Task) error
	RegisterOutput      func(model.Task) error
	DeliverAndIntents   func(model.Task) []CanvasBindingIntent
	HasWorkspaceOps     bool
	ExecuteCanvasBind   func(task model.Task, nodeID string, outputIndex int) error
	ExecuteMessageBind  func(task model.Task, conversationID, messageID string, outputIndex int) error
	Refusal             func(error) (string, map[string]any)
	ReconcileTurnaround func(userID, projectID string) bool
}

func RecoverCanvasTaskBindings(deps CanvasBindDeps, task model.Task) error {
	if deps.Repo == nil || strings.TrimSpace(task.ID) == "" || strings.TrimSpace(task.UserID) == "" || task.Status != model.TaskStatusSucceeded {
		return nil
	}
	intents := deps.Intents(task)
	canvasIDs, missing, err := TaskCanvasState(task, intents, IsOwnedBusinessProjectInRepo(deps.Repo, task.UserID), CanvasExistsInRepo(deps.Repo, task.UserID))
	if err != nil {
		return err
	}
	var last error
	anyRefused := false
	anyTransientSkip := false
	canvasTargets := CanvasBindTargets(task, intents)
	msgTargets := MessageBindTargets(task, intents)
	if missing {
		if HasCanvasBindMarker(task.RecoveryOutcome) {
			last = deps.Repo.UpdateCanvasBindRecovery(task.UserID, task.ID, nil)
		}
		for _, canvasID := range canvasIDs {
			_ = deps.Repo.UpsertTaskEffect(model.TaskEffect{
				UserID:   task.UserID,
				TaskID:   task.ID,
				Kind:     model.TaskEffectKindCanvasMissing,
				CanvasID: canvasID,
				NodeID:   canvasID,
				Status:   model.TaskEffectStatusPending,
				Reason:   "canvas_missing",
			})
		}
		_ = deps.Repo.ClearTaskEffectsByKind(task.ID, model.TaskEffectKindTaskBindSettled)
	} else {
		_ = deps.Repo.ClearTaskEffectsByKind(task.ID, model.TaskEffectKindCanvasMissing)
		if len(canvasIDs) > 0 && deps.PrepareSeedream != nil {
			if err := deps.PrepareSeedream(task); err != nil {
				return err
			}
		}
		if deps.RegisterOutput != nil {
			if err := deps.RegisterOutput(task); err != nil {
				last = err
			} else if HasWorkflowOutputIntent(task.InputJSON) && deps.DeliverAndIntents != nil {
				intents = deps.DeliverAndIntents(task)
				canvasTargets = CanvasBindTargets(task, intents)
				msgTargets = MessageBindTargets(task, intents)
			}
		}
		if len(canvasIDs) > 0 && deps.HasWorkspaceOps {
			pass := NewCanvasBindPass(task.RecoveryOutcome)
			for _, target := range canvasTargets {
				if settled, _ := deps.Repo.IsTaskEffectSettled(task.ID, model.TaskEffectKindCanvasBind, target.NodeID, target.OutputIndex, "", ""); settled {
					pass.Bound(target.NodeID, target.OutputIndex)
					continue
				}
				if pass.Skip(target.NodeID, target.OutputIndex, CanvasRevisionFromRepo(deps.Repo, task)) {
					anyRefused = true
					continue
				}
				if err := deps.ExecuteCanvasBind(task, target.NodeID, target.OutputIndex); err != nil {
					reason, details := "", map[string]any(nil)
					if deps.Refusal != nil {
						reason, details = deps.Refusal(err)
					}
					if pass.Refused(target.NodeID, target.OutputIndex, reason, details) {
						anyRefused = true
						if marker, ok := NewCanvasBindRefusal(target.NodeID, target.OutputIndex, reason, details); ok {
							_ = deps.Repo.MarkTaskEffectRefused(task.UserID, task.ID, model.TaskEffectKindCanvasBind, task.ProjectID, target.NodeID, target.OutputIndex, marker.Reason, marker.Revision)
						}
						continue
					}
					if SkippableCanvasBindError(err, deps.Refusal) {
						anyRefused = true
						if isPermanentSkippableBindReason(reason) {
							_ = deps.Repo.MarkTaskEffectRefused(task.UserID, task.ID, model.TaskEffectKindCanvasBind, task.ProjectID, target.NodeID, target.OutputIndex, reason, 0)
						} else if reason != "" {
							anyTransientSkip = true
							_ = deps.Repo.RecordTaskEffectAttemptFailure(task.UserID, task.ID, model.TaskEffectKindTaskBindSettled, task.ProjectID, reason)
						}
						continue
					}
					last = err
					continue
				}
				pass.Bound(target.NodeID, target.OutputIndex)
				_ = deps.Repo.MarkTaskEffectSettled(task.UserID, task.ID, model.TaskEffectKindCanvasBind, task.ProjectID, target.NodeID, target.OutputIndex, "", "")
			}
			if marker, changed, err := pass.Finish(); err != nil {
				last = err
			} else if changed {
				if err := deps.Repo.UpdateCanvasBindRecovery(task.UserID, task.ID, marker); err != nil {
					last = err
				}
			}
		}
	}
	if deps.HasWorkspaceOps && deps.ExecuteMessageBind != nil {
		for _, target := range msgTargets {
			if terminal, _ := deps.Repo.IsTaskEffectTerminal(task.ID, model.TaskEffectKindMessageAttach, "", target.OutputIndex, target.ConversationID, target.MessageID); terminal {
				continue
			}
			if err := deps.ExecuteMessageBind(task, target.ConversationID, target.MessageID, target.OutputIndex); err != nil {
				if SkippableCanvasBindError(err, deps.Refusal) {
					anyRefused = true
					reason := ""
					if deps.Refusal != nil {
						reason, _ = deps.Refusal(err)
					}
					if isPermanentSkippableBindReason(reason) {
						_ = deps.Repo.MarkMessageEffectRefused(task.UserID, task.ID, target.ConversationID, target.MessageID, target.OutputIndex, reason)
					} else if reason != "" {
						anyTransientSkip = true
						_ = deps.Repo.RecordTaskEffectAttemptFailure(task.UserID, task.ID, model.TaskEffectKindTaskBindSettled, task.ProjectID, reason)
					}
					continue
				}
				last = err
				continue
			}
			_ = deps.Repo.MarkTaskEffectSettled(task.UserID, task.ID, model.TaskEffectKindMessageAttach, "", "", target.OutputIndex, target.ConversationID, target.MessageID)
		}
	}
	if projectID := strings.TrimSpace(task.ProjectID); projectID != "" && deps.ReconcileTurnaround != nil {
		deps.ReconcileTurnaround(task.UserID, projectID)
	}
	if last != nil {
		_ = deps.Repo.RecordTaskEffectAttemptFailure(task.UserID, task.ID, model.TaskEffectKindTaskBindSettled, task.ProjectID, last.Error())
	} else if !missing && !anyRefused && (len(canvasIDs) == 0 || deps.HasWorkspaceOps) && (len(intents) > 0 || len(canvasTargets) > 0 || len(msgTargets) > 0 || TargetBindingFromInput(task.InputJSON).Empty()) {
		_ = deps.Repo.MarkTaskEffectSettled(task.UserID, task.ID, model.TaskEffectKindTaskBindSettled, task.ProjectID, "", 0, "", "")
	} else if !missing && anyRefused && !anyTransientSkip {
		_ = deps.Repo.ClearPendingTaskEffectsByKind(task.ID, model.TaskEffectKindTaskBindSettled)
	}
	return last
}

func RecoverPendingCanvasBindings(
	repo *repository.Repository,
	hasOps bool,
	cursorMu *sync.Mutex,
	afterID *string,
	limit int,
	recoverTask func(model.Task) error,
) error {
	if repo == nil || !hasOps {
		return nil
	}
	if limit <= 0 {
		limit = CanvasBindRecoveryBatch
	}
	cursorMu.Lock()
	currentAfter := *afterID
	cursorMu.Unlock()
	tasks, err := repo.PendingCanvasBindTasks(currentAfter, limit)
	if err != nil {
		if BindInfrastructureUnavailable(err) {
			return nil
		}
		return err
	}
	if len(tasks) == 0 && currentAfter != "" {
		tasks, err = repo.PendingCanvasBindTasks("", limit)
		if err != nil {
			if BindInfrastructureUnavailable(err) {
				return nil
			}
			return err
		}
	}
	cursorMu.Lock()
	if len(tasks) == 0 || len(tasks) < limit {
		*afterID = ""
	} else {
		*afterID = tasks[len(tasks)-1].ID
	}
	cursorMu.Unlock()
	var last error
	for _, task := range tasks {
		if err := recoverTask(task); err != nil {
			last = err
		}
	}
	return last
}

func isPermanentSkippableBindReason(reason string) bool {
	switch reason {
	case "conversation_deleted", "message_deleted", "message_mismatch", "conversation_mismatch",
		"message_task_mismatch", "task_not_found", "task_foreign",
		"resource_foreign", "asset_foreign", "unsupported_result_shape",
		"effect_identity_mismatch":
		return true
	default:
		return false
	}
}

func SkippableCanvasBindError(err error, refusal func(error) (string, map[string]any)) bool {
	if err == nil {
		return true
	}
	if BindInfrastructureUnavailable(err) {
		return true
	}
	if refusal == nil {
		return false
	}
	reason, _ := refusal(err)
	if reason == "" {
		return false
	}
	switch reason {
	case "node_deleted", "node_task_mismatch", "node_mismatch", "canvas_mismatch",
		"conversation_deleted", "message_deleted", "message_mismatch", "conversation_mismatch",
		"message_task_mismatch",
		"task_not_found", "task_not_succeeded", "task_foreign",
		"output_not_ready", "resource_not_ready", "resource_missing", "resource_foreign",
		"resource_mismatch", "asset_foreign", "delivery_unreadable", "unsupported_result_shape",
		"effect_identity_mismatch":
		return true
	default:
		return false
	}
}

func CanvasRevisionFromRepo(repo *repository.Repository, task model.Task) func() (int64, error) {
	return func() (int64, error) {
		current, err := repo.CanvasProjectMetadata(task.UserID, task.ProjectID)
		return current.Revision, err
	}
}

func CanvasExistsInRepo(repo *repository.Repository, userID string) func(string) (bool, error) {
	return func(canvasID string) (bool, error) {
		_, err := repo.CanvasProjectMetadata(userID, canvasID)
		if err == nil {
			return true, nil
		}
		if errors.Is(err, gorm.ErrRecordNotFound) || BindInfrastructureUnavailable(err) {
			return false, nil
		}
		return false, err
	}
}

func IsOwnedBusinessProjectInRepo(repo *repository.Repository, userID string) func(string) (bool, error) {
	return func(projectID string) (bool, error) {
		_, err := repo.ProjectForUser(userID, projectID)
		if err == nil {
			return true, nil
		}
		if errors.Is(err, gorm.ErrRecordNotFound) || BindInfrastructureUnavailable(err) {
			return false, nil
		}
		return false, err
	}
}

func BindInfrastructureUnavailable(err error) bool {
	if err == nil {
		return false
	}
	message := strings.ToLower(err.Error())
	return strings.Contains(message, "no such table") ||
		strings.Contains(message, "op_store_unavailable") ||
		strings.Contains(message, "op_domain_unavailable")
}

type RouteExecutionResult struct {
	Result            map[string]interface{}
	CanvasOps         []map[string]interface{}
	Err               error
	ProviderSucceeded bool
}

type RouteExecuteDeps struct {
	MarkDispatching  func(*model.RouteAttempt) error
	Process          func(context.Context, model.Task) (map[string]interface{}, []map[string]interface{}, error)
	RefreshState     func(*model.Task) error
	FinishAttempt    func(*model.RouteAttempt, *model.Task, error)
	NextAfterFailure func(*model.Task, *model.RouteAttempt, error) (*model.RouteAttempt, error)
	WriteLog         func(string, string, string, string, string) error
	WithSubKey       func(context.Context, *model.RouteAttempt) context.Context
	IsRecoveryErr    func(error) bool
	IsVODParamErr    func(error) bool
	IsImageThrottle  func(error) bool
}

var managedBusyRetryBaseDelay = 10 * time.Second

func managedBusyRetryDelay(attemptNumber int) time.Duration {
	base := managedBusyRetryBaseDelay
	if base <= 0 {
		base = 10 * time.Second
	}
	shift := max(attemptNumber-1, 0)
	if shift > 3 {
		shift = 3
	}
	delay := base * time.Duration(1<<shift)
	if delay > 60*time.Second {
		delay = 60 * time.Second
	}
	return delay
}

func ExecuteRouteAttemptLoop(ctx context.Context, deps RouteExecuteDeps, task *model.Task, attempt *model.RouteAttempt) (RouteExecutionResult, error) {
	var execution RouteExecutionResult
	ctx, recorder := generation.WithTaskRequestEvidence(ctx, task.FailureDiagnostics)
	defer func() { task.FailureDiagnostics = recorder.Snapshot(execution.ProviderSucceeded) }()
	for {
		if dispatchErr := deps.MarkDispatching(attempt); dispatchErr != nil {
			execution.Err = dispatchErr
			break
		}
		callCtx := ctx
		if deps.WithSubKey != nil {
			callCtx = deps.WithSubKey(ctx, attempt)
		}
		execution.Result, execution.CanvasOps, execution.Err = deps.Process(callCtx, *task)
		if stateErr := deps.RefreshState(task); stateErr != nil {
			return RouteExecutionResult{}, stateErr
		}
		deps.FinishAttempt(attempt, task, execution.Err)
		if execution.Err == nil {
			break
		}
		if task.Type == "canvas_image" && !task.IsUpscale() && attempt != nil && attempt.DispatchState == "submission_unknown" && !deps.IsRecoveryErr(execution.Err) && !deps.IsVODParamErr(execution.Err) {
			execution.Err = generation.ImageRecoveryError{Cause: execution.Err}
		}
		managedBusyRetry := attempt != nil && attempt.AttemptNumber < generation.MaxManagedBusyAttempts && beeftv.IsRetryableUnbilledBusyError(execution.Err)
		if managedBusyRetry {
			delay := managedBusyRetryDelay(attempt.AttemptNumber)
			_ = deps.WriteLog(task.UserID, task.ID, "warn", fmt.Sprintf("上游通道繁忙且已退费，等待 %s 后发起第 %d 次自动重试（最多 %d 次）", delay, attempt.AttemptNumber, generation.MaxManagedBusyAttempts-1), attempt.ID)
			if waitErr := generation.SleepContext(ctx, delay); waitErr != nil {
				if errors.Is(waitErr, context.Canceled) {
					execution.Err = waitErr
				}
				break
			}
		}
		var upstream generation.HTTPError
		if !managedBusyRetry && task.Type == "canvas_image" && attempt != nil && attempt.AttemptNumber < 3 && deps.IsImageThrottle(execution.Err) && errors.As(execution.Err, &upstream) {
			delay := time.Duration(1<<attempt.AttemptNumber) * time.Second
			if upstream.RetryAfter > delay {
				delay = upstream.RetryAfter
			}
			if waitErr := generation.SleepContext(ctx, delay); waitErr != nil {
				break
			}
		}
		nextAttempt, routeErr := deps.NextAfterFailure(task, attempt, execution.Err)
		if routeErr != nil {
			_ = deps.WriteLog(task.UserID, task.ID, "warn", "备用路由不可用，保留原始失败", routeErr.Error())
			break
		}
		if nextAttempt == nil {
			break
		}
		task.RouteID = nextAttempt.RouteID
		attempt = nextAttempt
		if managedBusyRetry {
			_ = deps.WriteLog(task.UserID, task.ID, "warn", "上游通道繁忙且未扣费，正在发起新提交重试", nextAttempt.ID)
		} else if task.Type == "canvas_image" {
			_ = deps.WriteLog(task.UserID, task.ID, "warn", "上游限流，正在重试原图片请求", nextAttempt.ID)
		} else {
			_ = deps.WriteLog(task.UserID, task.ID, "warn", "上游未创建任务，切换备用能力路由", nextAttempt.RouteID)
		}
	}
	execution.ProviderSucceeded = execution.Err == nil
	return execution, nil
}

func FailTimelineTask(repo *repository.Repository, logInfo func(userID, taskID, msg, extra string), task *model.Task, stage string, message string) error {
	if task.FailureDiagnostics == nil {
		task.FailureDiagnostics = buildLocalTaskFailureDiagnostics(task, stage, message)
	}
	done, err := repo.UpdateTaskTerminalState(task.ID, task.LeaseOwner, model.TaskStatusRunning, model.TaskStatusFailed, stage, message, "", time.Now(), task.FailureDiagnostics)
	if err != nil {
		return fmt.Errorf("写入任务失败态失败: %w", err)
	}
	if !done {
		return fmt.Errorf("时间线任务状态或租约已变化：%w", repository.ErrTaskStateConflict)
	}
	label := "时间线转写失败"
	switch task.Type {
	case model.TaskTypeTimelineRender:
		label = "时间线渲染失败"
	case model.TaskTypeDepthCapture:
		label = "深度处理失败"
	case model.TaskTypeCanvasMediaTransform:
		label = "媒体处理失败"
	}
	if logInfo != nil {
		logInfo(task.UserID, task.ID, fmt.Sprintf("%s: %s", label, message), "")
	}
	return nil
}

func UpdateTimelineTaskProgress(repo *repository.Repository, task *model.Task, stage string, progress int) error {
	if err := repo.UpdateTaskProgressForLease(task.ID, task.LeaseOwner, stage, progress); err != nil {
		return fmt.Errorf("更新任务进度失败: %w", err)
	}
	return nil
}

func ProcessTimelineTranscription(
	ctx context.Context,
	repo *repository.Repository,
	beef *beeftv.Service,
	readLocalConfig func() ([]byte, error),
	registry *protocol.Registry,
	requireFeature func() error,
	newExecutor func(userID, baseURL string) *transcription.Executor,
	logInfo func(userID, taskID, msg, extra string),
	task *model.Task,
) error {
	baseURL := transcription.ResolveLocalWhisperBaseURL()
	var input TimelineTranscriptionInput
	if err := json.Unmarshal([]byte(task.InputJSON), &input); err != nil || strings.TrimSpace(input.ResourceID) == "" {
		return FailTimelineTask(repo, logInfo, task, "转写失败", "任务缺少有效的资源引用")
	}
	if input.Model == "" && baseURL == "" {
		return FailTimelineTask(repo, logInfo, task, "转写失败", transcription.LocalWhisperUnconfiguredMessage)
	}
	if err := requireFeature(); err != nil {
		return FailTimelineTask(repo, logInfo, task, "转写失败", "字幕转写暂未开放")
	}
	logInfo(task.UserID, task.ID, "时间线转写任务开始", "")
	executor := newExecutor(task.UserID, baseURL)
	if input.Model != "" {
		if task.Attempts > 1 {
			return FailTimelineTask(repo, logInfo, task, "转写已中断", "上次云端转写结果未确认，未重复提交。请检查原任务和用量后重新创建转写")
		}
		channelID, modelID := SplitTranscriptionModelSelection(input.Model)
		if channelID != "" {
			client, err := ResolveCustomTranscriptionChannel(readLocalConfig, registry, channelID, modelID)
			if err != nil {
				return FailTimelineTask(repo, logInfo, task, "转写失败", err.Error())
			}
			executor.Client = client
			executor.Client.WordTimestamps = true
		} else {
			if beef == nil {
				return FailTimelineTask(repo, logInfo, task, "转写失败", "请先连接 BeefTV")
			}
			cred, err := beef.Resolve()
			if err != nil || input.ManagedTokenID == "" || cred.TokenID != input.ManagedTokenID {
				return FailTimelineTask(repo, logInfo, task, "转写失败", "BeefTV 连接已改变，请重新提交转写")
			}
			client, err := newManagedTranscriptionClient(cred, modelID, input.ManagedTeamID)
			if err != nil {
				return FailTimelineTask(repo, logInfo, task, "转写失败", err.Error())
			}
			executor.Client = client
			executor.Client.WordTimestamps = true
		}
	}
	result, err := executor.Run(ctx, input.ResourceID, input.Language, func(stage string, percent int) error {
		return UpdateTimelineTaskProgress(repo, task, stage, percent)
	})
	if err != nil {
		return FailTimelineTask(repo, logInfo, task, "转写失败", err.Error())
	}
	payload, err := json.Marshal(result)
	if err != nil {
		return FailTimelineTask(repo, logInfo, task, "转写失败", "转写结果序列化失败")
	}
	task.Status = model.TaskStatusSucceeded
	task.Stage = "转写完成"
	task.Progress = 100
	task.ResultJSON = string(payload)
	completedAt := time.Now()
	task.CompletedAt = &completedAt
	if err := repo.SaveTaskCompletion(task, model.TaskStatusRunning, nil); err != nil {
		return fmt.Errorf("写入转写完成态失败: %w", err)
	}
	logInfo(task.UserID, task.ID, fmt.Sprintf("时间线转写完成，段落 %d", len(result.Segments)), "")
	return nil
}

func BindTranscriptionModel(beef *beeftv.Service, modelID string) (string, error) {
	if beef == nil {
		return "", kernel.BadAuthRequest("请先连接 BeefTV")
	}
	cred, err := beef.Resolve()
	if err != nil {
		return "", kernel.BadAuthRequest(err.Error())
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	models, err := beef.RefreshCatalog(ctx)
	if err != nil {
		return "", kernel.BadAuthRequest(err.Error())
	}
	available := false
	for _, m := range models {
		if m.ID == modelID {
			for _, endpoint := range m.SupportedEndpointTypes {
				if endpoint == "audio.transcriptions" {
					available = true
				}
			}
		}
	}
	if !available {
		return "", kernel.BadAuthRequest("该模型不支持音视频转写，请刷新模型列表")
	}
	next, err := beef.Resolve()
	if err != nil || next.TokenID != cred.TokenID || next.AccountID != cred.AccountID {
		return "", kernel.BadAuthRequest("BeefTV 连接已改变，请重新提交转写")
	}
	return cred.TokenID, nil
}

func newManagedTranscriptionClient(cred beeftv.Credential, modelID, teamID string) (*transcription.Client, error) {
	if _, err := outbound.ValidateOutboundURL(cred.BaseURL); err != nil {
		return nil, kernel.BadAuthRequest("云端转写地址不可用，请重新连接 BeefTV")
	}
	client := transcription.NewClient(cred.BaseURL)
	client.HTTP = outbound.OutboundHTTPClient(20 * time.Minute)
	client.Model = modelID
	client.APIKey = cred.APIKey
	if trimmed := strings.TrimSpace(teamID); trimmed != "" {
		client.Headers = http.Header{beeftv.TeamIDHeader: {trimmed}}
	}
	return client, nil
}

// ResolveTranscriptionClient constructs a transcription.Client for either free
// local whisper.cpp (modelID == "") or a catalog-verified paid cloud Whisper model.
func ResolveTranscriptionClient(ctx context.Context, beef *beeftv.Service, modelID string) (*transcription.Client, error) {
	_ = ctx
	modelID = strings.TrimSpace(modelID)
	if modelID == "" {
		baseURL := transcription.ResolveLocalWhisperBaseURL()
		if baseURL == "" {
			return nil, kernel.BadAuthRequest(transcription.LocalWhisperUnconfiguredMessage)
		}
		return transcription.NewClient(baseURL), nil
	}
	tokenID, err := BindTranscriptionModel(beef, modelID)
	if err != nil {
		return nil, err
	}
	cred, err := beef.Resolve()
	if err != nil || tokenID == "" || cred.TokenID != tokenID {
		return nil, kernel.BadAuthRequest("BeefTV 连接已改变，请重新提交转写")
	}
	return newManagedTranscriptionClient(cred, modelID, cred.ActiveTeamID)
}

type TimelineRenderPlanRequest struct {
	Timeline editing.Project      `json:"timeline"`
	Sources  []editing.SourceMeta `json:"sources"`
	Options  editing.Options      `json:"options"`
}

type TimelineRenderResult struct {
	Video       map[string]any `json:"video,omitempty"`
	ResourceID  string         `json:"resourceId"`
	FileName    string         `json:"fileName"`
	Size        int64          `json:"size"`
	DurationMs  int64          `json:"durationMs"`
	SubtitleSRT string         `json:"subtitleSrt,omitempty"`
}

func CompileTimelineRenderPlan(userID string, req TimelineRenderPlanRequest) (*editing.Plan, error) {
	if strings.TrimSpace(userID) == "" {
		return nil, kernel.Unauthorized("未登录")
	}
	plan, err := editing.Compile(req.Timeline, req.Sources, req.Options)
	if err != nil {
		return nil, kernel.BadAuthRequest(err.Error())
	}
	return plan, nil
}

func TimelineRenderArtifactIdentity(taskID string) string {
	return strings.TrimSpace(taskID) + ":0"
}

func ProcessTimelineRender(
	ctx context.Context,
	repo *repository.Repository,
	resources *localasset.Service,
	renderer func(userID string) *editing.Renderer,
	deliver func(model.Task) error,
	logInfo func(userID, taskID, msg, extra string),
	task *model.Task,
) error {
	var input TimelineRenderInput
	if err := json.Unmarshal([]byte(task.InputJSON), &input); err != nil {
		return FailTimelineTask(repo, logInfo, task, "渲染失败", "任务缺少有效的时间线快照")
	}
	plan, err := editing.Compile(input.Timeline, nil, input.Options)
	if err != nil {
		return FailTimelineTask(repo, logInfo, task, "渲染失败", err.Error())
	}
	var (
		renderCleanup func()
		renderFile    *os.File
	)
	defer func() {
		if renderFile != nil {
			_ = renderFile.Close()
		}
		if renderCleanup != nil {
			renderCleanup()
		}
	}()
	lastProgress := task.Progress
	resource, err := resources.RecoverOwned(task.UserID, TimelineRenderArtifactIdentity(task.ID), func() (localasset.RecoveredArtifact, error) {
		rendered, cleanup, renderErr := renderer(task.UserID).Render(ctx, plan, func(stage string, percent int) error {
			lastProgress = percent
			return UpdateTimelineTaskProgress(repo, task, stage, percent)
		})
		renderCleanup = cleanup
		if renderErr != nil {
			return localasset.RecoveredArtifact{}, renderErr
		}
		file, openErr := os.Open(rendered.Path)
		if openErr != nil {
			return localasset.RecoveredArtifact{}, fmt.Errorf("读取渲染产物失败")
		}
		renderFile = file
		return localasset.RecoveredArtifact{
			Kind: "video", FileName: TimelineRenderFileName, MimeType: "video/mp4",
			Size: rendered.Size, Width: rendered.Width, Height: rendered.Height,
			DurationMs: rendered.DurationMs, Body: file,
		}, nil
	})
	if err != nil {
		if logInfo != nil && plan != nil {
			specSummary := fmt.Sprintf("render_spec segments=%d audio=%d subtitles=%d size=%dx%d fps=%d durationMs=%d burnSubtitles=%t lastProgress=%d",
				len(plan.Segments), len(plan.Audio), len(plan.Subtitles), plan.Output.Width, plan.Output.Height, plan.Output.FPS, plan.DurationMs, plan.SubtitleSRT != "", lastProgress)
			logInfo(task.UserID, task.ID, "时间线渲染参数摘要", specSummary)
		}
		return FailTimelineTask(repo, logInfo, task, "渲染失败", err.Error())
	}
	if resource == nil {
		return FailTimelineTask(repo, logInfo, task, "渲染失败", "保存渲染产物失败")
	}
	if err := UpdateTimelineTaskProgress(repo, task, "写入资源…", 85); err != nil {
		return err
	}
	result := TimelineRenderResult{
		Video:       map[string]any{"resourceId": resource.ID, "mimeType": "video/mp4", "fileName": TimelineRenderFileName, "durationMs": resource.DurationMs},
		ResourceID:  resource.ID,
		FileName:    TimelineRenderFileName,
		Size:        resource.Size,
		DurationMs:  resource.DurationMs,
		SubtitleSRT: plan.SubtitleSRT,
	}
	payload, err := json.Marshal(result)
	if err != nil {
		return FailTimelineTask(repo, logInfo, task, "渲染失败", "渲染结果序列化失败")
	}
	task.Status = model.TaskStatusSucceeded
	task.Stage = "渲染完成"
	task.Progress = 100
	task.ResultJSON = string(payload)
	completedAt := time.Now()
	task.CompletedAt = &completedAt
	if err := repo.SaveTaskCompletion(task, model.TaskStatusRunning, nil); err != nil {
		return fmt.Errorf("写入渲染完成态失败: %w", err)
	}
	if deliver != nil {
		if err := deliver(*task); err != nil {
			return fmt.Errorf("本地渲染完成后的素材交付失败：%w", err)
		}
	}
	logInfo(task.UserID, task.ID, fmt.Sprintf("时间线渲染完成，时长 %.1fs", float64(resource.DurationMs)/1000), "")
	return nil
}

func buildLocalTaskFailureDiagnostics(task *model.Task, stage, message string) *model.TaskFailureDiagnostics {
	if task == nil {
		return nil
	}
	source := "local_media"
	if task.Type == model.TaskTypeTimelineRender {
		source = "local_render"
	}
	diagStage, code := classifyLocalTaskFailure(task.Type, stage, message)
	return generation.SanitizeTaskDiagnostics(&model.TaskFailureDiagnostics{
		Source:          source,
		Stage:           diagStage,
		ExecutionResult: "failed",
		ProviderCode:    code,
		Summary:         generation.DiagnosticSummary(message),
		CapturedAt:      time.Now().UTC().Format(time.RFC3339Nano),
	})
}

func classifyLocalTaskFailure(taskType, stage, message string) (string, string) {
	lower := strings.ToLower(strings.TrimSpace(message))
	switch taskType {
	case model.TaskTypeTimelineRender:
		switch {
		case strings.Contains(lower, "卡死") || strings.Contains(lower, "停滞") || strings.Contains(lower, "stall") || strings.Contains(lower, "无进度"):
			return "stall", "ffmpeg_stalled"
		case strings.Contains(lower, "超时") || strings.Contains(lower, "timeout") || strings.Contains(lower, "deadline"):
			return "encode", "ffmpeg_timeout"
		case strings.Contains(lower, "font") || strings.Contains(lower, "字体") || strings.Contains(lower, "字幕"):
			return "encode", "ffmpeg_font_error"
		case strings.Contains(lower, "libx264") || strings.Contains(lower, "h264") || strings.Contains(lower, "encoder"):
			return "encode", "ffmpeg_encoder_unavailable"
		case strings.Contains(lower, "校验") || strings.Contains(lower, "verify") || strings.Contains(lower, "probe"):
			return "verify", "render_output_invalid"
		case strings.Contains(lower, "快照") || strings.Contains(lower, "轨道") || strings.Contains(lower, "片段") || strings.Contains(lower, "渲染命令"):
			return "compile", "render_compile_failed"
		case strings.Contains(lower, "保存") || strings.Contains(lower, "读取渲染产物") || strings.Contains(lower, "序列化"):
			return "persist", "render_persist_failed"
		case strings.Contains(lower, "ffmpeg"):
			return "encode", "ffmpeg_render_failed"
		default:
			return "encode", "local_render_failed"
		}
	case model.TaskTypeTimelineTranscription:
		switch {
		case strings.Contains(lower, "不含音轨") || strings.Contains(lower, "没有音轨") || strings.Contains(lower, "no audio") || strings.Contains(lower, "does not contain any stream"):
			return "prepare", "no_audio_stream"
		case strings.Contains(lower, "whisper"):
			return "transcribe", "local_whisper_unconfigured"
		case strings.Contains(lower, "beeftv"):
			return "transcribe", "beeftv_not_connected"
		case strings.Contains(lower, "资源引用"):
			return "prepare", "source_missing"
		default:
			return "transcribe", "transcription_failed"
		}
	case model.TaskTypeDepthCapture:
		return "depth", "depth_capture_failed"
	default:
		if strings.Contains(strings.ToLower(stage), "人物替换") {
			return "process", "character_replace_failed"
		}
		return "process", "local_media_failed"
	}
}
