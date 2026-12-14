package mediaattempt

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"qisitv/backend/internal/beeftv"
	"qisitv/backend/internal/channelurl"
	"qisitv/backend/internal/generation"
	"qisitv/backend/internal/kernel"
	"qisitv/backend/internal/model"
	"qisitv/backend/internal/outbound"
	"qisitv/backend/internal/repository"
	localtask "qisitv/backend/internal/task"

	"gorm.io/gorm"
)

const imageRecoveryBatch = 8
const imageRecoveryPassTimeout = 15 * time.Second

// 每次下载循环最多挂一个短图片恢复批次；慢上游不阻塞下载、画布写回。
func (s *Service) StartImageRecoveryPass(ctx context.Context) {
	if !s.imageRecoveryActive.CompareAndSwap(false, true) {
		return
	}
	started := s.runtime.Go(func() {
		defer s.imageRecoveryActive.Store(false)
		if ctx.Err() != nil || s.runtime.IsDraining() {
			return
		}
		bounded, cancel := context.WithTimeout(ctx, imageRecoveryPassTimeout)
		defer cancel()
		if err := s.RecoverFailedImages(bounded, imageRecoveryBatch); err != nil {
			// 逐条任务的归属日志已在 RecoverFailedImages 中携带真实 userID/taskID 记录，
			// 这里不再写入空 userID/taskID 的孤儿日志（按用户导出诊断包永远查不到）。
			_ = err
		}
	})
	if !started {
		s.imageRecoveryActive.Store(false)
	}
}

func (s *Service) RecoverFailedImages(ctx context.Context, limit int) error {
	s.scanMu.Lock()
	defer s.scanMu.Unlock()
	if limit <= 0 {
		limit = imageRecoveryBatch
	}
	tasks, err := s.repo.FailedImagesForRecovery(s.imageRecoveryAfterID, limit)
	if err != nil {
		return err
	}
	if len(tasks) == 0 && s.imageRecoveryAfterID != "" {
		tasks, err = s.repo.FailedImagesForRecovery("", limit)
		if err != nil {
			return err
		}
	}
	var last error
	for _, candidate := range tasks {
		if ctx.Err() != nil || s.runtime.IsDraining() {
			return ctx.Err()
		}
		s.imageRecoveryAfterID = candidate.ID
		if err := s.RecoverFailedImage(ctx, candidate); err != nil && !errors.Is(err, repository.ErrTaskProviderRecoveryConflict) {
			// 携带真实归属记录暂缓日志，不记录原请求、响应或上游错误正文。
			_ = s.log(candidate.UserID, candidate.ID, "warn", "图片自动取回暂缓，将稍后再试", "")
			last = err
		}
	}
	if len(tasks) < limit {
		s.imageRecoveryAfterID = ""
	}
	return last
}

func imageSettlementNeedsPolling(task model.Task) bool {
	return task.MediaSettlementPending()
}

func ImageRecoveryNeedsPolling(task model.Task) bool {
	return task.RecoveryOutcome == nil || *task.RecoveryOutcome == "" || imageSettlementNeedsPolling(task)
}

// 托管任务的「无法取回」在 24 小时内会定期向 BeefTV 复查（早期客户端曾只凭本地请求时长下这个结论；
// 现在本地只在「原 Key 查不到原编号、冻结原请求也已过期」时下 ResolveMissingManagedSubmission）；
// 超过 24 小时后停止后台自动复查，避免永久 404 轮询，但仍允许用户手动触发重新检查。
func (s *Service) managedUnrecoverableImage(task model.Task) (bool, time.Time) {
	if task.RecoveryOutcome == nil || *task.RecoveryOutcome != localtask.RecoveryUnrecoverable {
		return false, time.Time{}
	}
	attempt, err := s.repo.LatestRouteAttempt(task.ID)
	var row *model.ImageSubmission
	if err == nil && attempt != nil && attempt.RouteRun == task.RouteRun {
		if loaded, loadErr := s.repo.ImageSubmission(attempt.ID, task.ID, task.UserID); loadErr == nil {
			row = loaded
		}
	}
	managed := ManagedTaskConnection(task)
	if !managed {
		if err != nil || attempt == nil || attempt.RouteRun != task.RouteRun {
			return false, time.Time{}
		}
		managed = s.isManagedImageSubmission(task, attempt, row)
	}
	if !managed {
		return false, time.Time{}
	}
	return true, managedImageRecheckAnchor(task, attempt, row)
}

func managedImageRecheckAnchor(task model.Task, attempt *model.RouteAttempt, row *model.ImageSubmission) time.Time {
	if row != nil && !row.CreatedAt.IsZero() {
		return row.CreatedAt
	}
	if attempt != nil && attempt.RouteRun == task.RouteRun && !attempt.StartedAt.IsZero() {
		return attempt.StartedAt
	}
	return task.CreatedAt
}

func (s *Service) ManagedImageAllowsRecheck(ctx context.Context, task model.Task) bool {
	managed, anchor := s.managedUnrecoverableImage(task)
	if !managed {
		return false
	}
	if localtask.ManualRecovery(ctx) {
		return true
	}
	return !anchor.IsZero() && time.Since(anchor) < repository.ManagedImageRecheckMaxAge
}

func (s *Service) ManagedImageNeedsRecheck(task model.Task) bool {
	return s.ManagedImageAllowsRecheck(context.Background(), task)
}

func (s *Service) RecoverFailedImage(ctx context.Context, candidate model.Task) error {
	if candidate.IsUpscale() || (!localtask.ManualRecovery(ctx) && localtask.PausedLikeAIReceipt(candidate.InputJSON)) {
		return nil
	}
	owner := "manual-recovery:" + kernel.NewID()
	if err := s.repo.ClaimFailedTaskProviderRecovery(candidate.ID, candidate.UserID, owner, providerTaskRecoveryLeaseDuration); err != nil {
		return err
	}
	defer s.repo.ReleaseTaskProviderRecovery(candidate.ID, owner)
	// 领取后重新读取，不能使用扫描时的旧 routeRun 或终态结论。
	task, err := s.repo.TaskForUser(candidate.UserID, candidate.ID)
	if err != nil {
		return err
	}
	if localtask.PausedLikeAIReceipt(task.InputJSON) {
		return kernel.BadAuthRequest(channelurl.ErrLikeAIPlaintext.Error())
	}
	recheck := s.ManagedImageAllowsRecheck(ctx, *task)
	if task.LeaseOwner != owner || task.Status != model.TaskStatusFailed || (!localtask.ManualRecovery(ctx) && task.Stage == model.TaskStageRecoveryStopped) || (!ImageRecoveryNeedsPolling(*task) && !recheck) {
		return nil
	}
	var outcome string
	var recoveryErr error
	managedMissing := false
	if task.RecoveryOutcome != nil && *task.RecoveryOutcome != "" && !recheck {
		outcome = *task.RecoveryOutcome
	} else {
		var result []byte
		result, outcome, managedMissing, recoveryErr = s.failedImageResult(ctx, *task)
		if latest, loadErr := s.repo.Task(task.ID); loadErr == nil && latest != nil {
			if task.ImageJobID == "" && latest.ImageJobID != "" {
				task.ImageJobID = latest.ImageJobID
			}
			if latest.BeefBillingState != nil {
				task.BeefBillingState = latest.BeefBillingState
				task.BeefReconcileDeadline = latest.BeefReconcileDeadline
			}
		}
		if len(result) > 0 && recoveryErr == nil {
			task.Error, task.FailureDiagnostics = "", nil
			if err := s.completion.Save(task, result, nil, false); err == nil {
				return nil
			} else {
				recoveryErr = err
			}
		}
	}
	var settlementErr error
	// 托管查询刚返回 404 或凭据失效（401/403）时，同轮不再紧接着发第二次 /v1/media/tasks 结算查询。
	if !managedMissing && !beeftv.IsMediaTaskAuthError(recoveryErr) {
		settlementErr = s.SyncFailedImageBeefSettlement(ctx, task)
	}
	if recoveryErr == nil && settlementErr != nil {
		recoveryErr = settlementErr
	}
	if outcome == "" && !errors.Is(recoveryErr, ErrManagedResubmitted) &&
		task.RecoveryOutcome != nil && *task.RecoveryOutcome == localtask.RecoveryUnrecoverable &&
		!s.ManagedImageNeedsRecheck(*task) {
		// 超过 24 小时自动复查期的老任务经手动点击遇到 5xx/超时等瞬态失败时，
		// 保留原有 unrecoverable 结论且不重新武装后台轮询，仍通过 recoveryErr 告知用户。
		outcome = localtask.RecoveryUnrecoverable
	}
	var conclusion *string
	var next *time.Time
	if outcome != "" {
		conclusion = &outcome
	}
	if outcome == "" || imageSettlementNeedsPolling(*task) || (task.ImageJobID != "" && task.BeefBillingState == nil && settlementErr != nil) {
		// 暂时失败或对账未完成时继续轮询。发送次数只影响退避，不再把 12 次当成结果丢失。
		delay := 30 * time.Second
		if errors.Is(recoveryErr, ErrManagedResubmitted) {
			delay = 15 * time.Second
		} else if a, loadErr := s.repo.LatestRouteAttempt(task.ID); loadErr == nil {
			if row, loadErr := s.repo.ImageSubmission(a.ID, task.ID, task.UserID); loadErr == nil {
				delay = min(15*time.Minute, 30*time.Second*time.Duration(1<<min(row.SendCount, 5)))
				if (managedMissing || beeftv.IsMediaTaskNotFound(recoveryErr)) && !row.CreatedAt.IsZero() {
					delay = max(delay, missingMediaRecoveryBackoff(time.Since(row.CreatedAt)))
				}
				if beeftv.IsMediaTaskAuthError(recoveryErr) {
					delay = max(delay, 15*time.Minute)
				}
			}
		}
		at := time.Now().Add(delay)
		next = &at
	} else if concluded := *task; outcome == localtask.RecoveryUnrecoverable {
		// 托管图片的「无法取回」仍会定期向 BeefTV 复查（ManagedImageNeedsRecheck），
		// 留出间隔，避免每轮扫描都查一次。
		concluded.RecoveryOutcome = &outcome
		if s.ManagedImageNeedsRecheck(concluded) {
			at := time.Now().Add(time.Hour)
			next = &at
		}
	}
	if err := s.repo.FinishFailedImageRecovery(*task, conclusion, next); err != nil {
		return err
	}
	return recoveryErr
}

func missingMediaRecoveryBackoff(age time.Duration) time.Duration {
	switch {
	case age >= 2*time.Hour:
		return 15 * time.Minute
	case age >= 30*time.Minute:
		return 5 * time.Minute
	case age >= 5*time.Minute:
		return 2 * time.Minute
	default:
		return 30 * time.Second
	}
}

func (s *Service) ResolveImageRecoveryConfig(task model.Task) (generation.Config, bool) {
	var config generation.Config
	if decrypted, err := s.secrets.DecryptInputJSON(task.InputJSON); err == nil && strings.TrimSpace(decrypted) != "" {
		var input generation.Input
		if json.Unmarshal([]byte(decrypted), &input) == nil {
			config = input.Config
		}
	}
	if attempt, err := s.repo.LatestRouteAttempt(task.ID); err == nil && attempt != nil {
		if config.ChannelID == "" && attempt.ChannelID != "" {
			config.ChannelID = attempt.ChannelID
		}
		if row, err := s.repo.ImageSubmission(attempt.ID, task.ID, task.UserID); err == nil && row != nil {
			if wire, err := s.ImageSubmissionWire(row); err == nil {
				if config.ChannelID == "" && wire.ChannelID != "" {
					config.ChannelID = wire.ChannelID
				}
				if config.BaseURL == "" && wire.URL != "" {
					if idx := strings.Index(wire.URL, "/v1/"); idx > 0 {
						config.BaseURL = wire.URL[:idx+3]
					}
				}
				if config.APIKey == "" && wire.Header != nil {
					auth := strings.TrimSpace(wire.Header.Get("Authorization"))
					if strings.HasPrefix(strings.ToLower(auth), "bearer ") {
						config.APIKey = strings.TrimSpace(auth[7:])
					}
				}
			}
		}
	}
	if resolved, err := s.connections.ResolveProviderConfig(config); err == nil {
		config = resolved
	}
	return config, strings.TrimSpace(config.BaseURL) != ""
}

func (s *Service) SyncFailedImageBeefSettlement(ctx context.Context, task *model.Task) error {
	if task == nil {
		return nil
	}
	if attempt, err := s.repo.LatestRouteAttempt(task.ID); err == nil && attempt != nil {
		if row, err := s.repo.ImageSubmission(attempt.ID, task.ID, task.UserID); err == nil {
			queryCtx := context.WithValue(ctx, TaskContext{}, *task)
			query, managed, queryErr := s.ManagedTaskQuery(queryCtx, *task, row)
			if managed {
				if queryErr != nil {
					return queryErr
				}
				if !query.OfficialManaged {
					return nil
				}
				if latest, err := s.repo.Task(task.ID); err == nil && latest.BeefBillingState != nil && !latest.MediaSettlementPending() {
					task.BeefBillingState, task.BeefReconcileDeadline = latest.BeefBillingState, latest.BeefReconcileDeadline
					return nil
				}
				_, err := query.Client.Query(queryCtx, query.Key, query.Kind)
				if latest, loadErr := s.repo.Task(task.ID); loadErr == nil {
					task.BeefBillingState, task.BeefReconcileDeadline = latest.BeefBillingState, latest.BeefReconcileDeadline
				}
				return err
			}
		}
	}
	config, ok := s.ResolveImageRecoveryConfig(*task)
	if !ok || !generation.IsOfficialManagedMediaConfig(ctx, config) {
		return nil
	}
	if strings.TrimSpace(task.ImageJobID) == "" {
		if receipt, err := s.repo.ImageCreateReceipt(task.UserID, task.ID); err == nil && receipt != nil {
			if jobID := generation.ExtractBeefTVImageJobID(nil, []byte(receipt.ResponseBody)); jobID != "" {
				task.ImageJobID = jobID
				_ = s.repo.UpdateTaskImageJobID(task.ID, jobID)
			}
		}
	}
	if strings.TrimSpace(task.ImageJobID) == "" || (task.BeefBillingState != nil && !task.MediaSettlementPending()) {
		return nil
	}
	queryCtx := ctx
	if s.runtime.HasAccounting() {
		queryCtx = s.runtime.ForTask(queryCtx, *task)
	}
	queryCtx = s.runtime.Receipts(queryCtx)
	settlement, _, err := generation.QueryBeefTVImageJob(queryCtx, config, task.ImageJobID)
	if err != nil {
		return err
	}
	if settlement.HasBillingState && settlement.BillingState != nil {
		normalized := strings.ToLower(strings.TrimSpace(*settlement.BillingState))
		task.BeefBillingState = &normalized
	}
	if settlement.ReconcileDeadline != nil {
		trimmed := strings.TrimSpace(*settlement.ReconcileDeadline)
		if trimmed == "" {
			task.BeefReconcileDeadline = nil
		} else {
			task.BeefReconcileDeadline = &trimmed
		}
	} else if settlement.HasBillingState && task.BeefBillingState != nil && strings.TrimSpace(*task.BeefBillingState) != "" {
		task.BeefReconcileDeadline = nil
	}
	if settlement.HasBillingState || settlement.ReconcileDeadline != nil {
		_ = s.repo.UpdateTaskBeefImageSettlement(task.ID, task.BeefBillingState, task.BeefReconcileDeadline)
	}
	return nil
}

func (s *Service) FailedImageResult(ctx context.Context, task model.Task) ([]byte, string, error) {
	result, outcome, _, err := s.failedImageResult(ctx, task)
	return result, outcome, err
}

func (s *Service) failedImageResult(ctx context.Context, task model.Task) ([]byte, string, bool, error) {
	return s.failedImageResultWith(ctx, task, func(req *http.Request, admit func() error) ([]byte, string, error) {
		return generation.DoBinaryWithDispatchAdmission(req.WithContext(s.runtime.Receipts(req.Context())), admit)
	})
}

func (s *Service) FailedImageResultWith(ctx context.Context, task model.Task, send func(*http.Request, func() error) ([]byte, string, error)) ([]byte, string, error) {
	result, outcome, _, err := s.failedImageResultWith(ctx, task, send)
	return result, outcome, err
}

func (s *Service) failedImageResultWith(ctx context.Context, task model.Task, send func(*http.Request, func() error) ([]byte, string, error)) ([]byte, string, bool, error) {
	all, err := s.repo.ImageRecoveryEvidence([]string{task.ID})
	if err != nil {
		return nil, "", false, err
	}
	evidence := all[task.ID]
	attempt, submission := evidence.Attempt, evidence.Submission
	if (ManagedTaskConnection(task) || (attempt != nil && attempt.ChannelID == beeftv.ChannelID)) && (attempt == nil || submission == nil || attempt.RouteRun != task.RouteRun) {
		return nil, "", false, imageRecoveryError{Cause: errors.New("原任务查询信息暂不可用，尚未确认结果")}
	}
	if attempt != nil && submission != nil && attempt.RouteRun == task.RouteRun {
		row, loadErr := s.repo.ImageSubmission(attempt.ID, task.ID, task.UserID)
		if loadErr != nil {
			return nil, "", false, loadErr
		}
		queryCtx := context.WithValue(s.runtime.ForTask(ctx, task), TaskContext{}, task)
		// 原任务仍在生成时会一直等；手动取回的请求不能因此一直挂着，到时照常返回「还在确认中」，后台接着跟进。
		queryCtx, cancelQuery := context.WithTimeout(queryCtx, managedRecoveryCollectWait)
		defer cancelQuery()
		if recovered, managed, collectErr := s.RecoverManagedImage(queryCtx, task, row); managed {
			if collectErr != nil {
				if beeftv.IsMediaTaskNotFound(collectErr) {
					outcome, resubmitted, resolveErr := s.ResolveMissingManagedSubmission(queryCtx, task)
					switch {
					case outcome != "":
						return nil, outcome, true, nil
					case resubmitted:
						return nil, "", false, imageRecoveryError{Cause: ErrManagedResubmitted}
					case resolveErr != nil:
						return nil, "", true, resolveErr
					}
					return nil, "", true, imageRecoveryError{Cause: collectErr}
				}
				if beeftv.IsTerminalMediaTaskError(collectErr) {
					return nil, localtask.RecoveryNoResult, false, nil
				}
				return nil, "", false, collectErr
			}
			body, marshalErr := json.Marshal(recovered)
			return body, "", false, marshalErr
		}
	}
	receipt, err := s.repo.ImageCreateReceipt(task.UserID, task.ID)
	// 同键恢复也会追加创建日志。历史日志有歧义时不能挑一个旧成功结果，
	// 但仍可由当前轮次的冻结请求及原键向网关取回确切回执。
	if err != nil && !errors.Is(err, repository.ErrAmbiguousImageCreateReceipts) {
		return nil, "", false, err
	}
	if receipt != nil && attempt != nil {
		started := receipt.StartedAt
		if started.IsZero() {
			started = receipt.CreatedAt
		}
		if attempt.RouteRun != task.RouteRun || started.Before(attempt.StartedAt) {
			receipt = nil
		}
	}
	result, _, receiptErr := imageResultFromReceiptContext(ctx, receipt)
	var dns *outbound.DNSResolutionError
	if errors.As(receiptErr, &dns) || errors.Is(receiptErr, context.Canceled) || errors.Is(receiptErr, context.DeadlineExceeded) {
		return nil, "", false, receiptErr
	}
	if len(result) > 0 && receiptErr == nil {
		return result, "", false, nil
	}

	if attempt != nil && attempt.RouteRun == task.RouteRun && attempt.DispatchState == "rejected_no_job" && (submission == nil || !submission.ResponseAccepted) {
		return nil, localtask.RecoveryNoResult, false, nil
	}
	if receipt != nil {
		if conclusion := ImageReceiptConclusion(receipt.StatusCode, receipt.ResponseBody); conclusion != "" {
			return nil, conclusion, false, nil
		}
	}
	if submission == nil || attempt == nil || attempt.RouteRun != task.RouteRun || (attempt.DispatchState != "accepted" && attempt.DispatchState != "submission_unknown") {
		return nil, localtask.RecoveryUnrecoverable, false, nil
	}
	// 仅实际恢复需要读取完整冻结请求，读投影始终只查询小字段。
	row, err := s.repo.ImageSubmission(attempt.ID, task.ID, task.UserID)
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, localtask.RecoveryUnrecoverable, false, nil
	}
	if err != nil {
		return nil, "", false, err
	}
	if FrozenRequestExpired(row) {
		return nil, localtask.RecoveryUnrecoverable, false, nil
	}
	safe, err := s.SafeFrozenImageReplay(task, attempt, row)
	if err != nil {
		return nil, "", false, err
	}
	if !safe {
		return nil, localtask.RecoveryUnrecoverable, false, nil
	}
	wire, err := s.ImageSubmissionWire(row)
	if err != nil {
		return nil, "", false, err
	}
	available, err := s.ImageRecoveryChannelAvailable(attempt, wire)
	if err != nil {
		return nil, "", false, err
	}
	if !available {
		return nil, localtask.RecoveryUnrecoverable, false, nil
	}
	ctx = s.runtime.ForTask(ctx, task)
	metadata := callMeta(ctx)
	metadata.ChannelID = kernel.FirstNonEmpty(attempt.ChannelID, wire.ChannelID)
	ctx = s.runtime.Bind(ctx, metadata)
	bounded, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	data, _, sendErr := s.SendImageSubmissionWithMode(bounded, task, row, send, generation.SleepContext, true)
	if sendErr != nil {
		if errors.Is(sendErr, ErrIdentityUnavailable) {
			return nil, localtask.RecoveryUnrecoverable, false, nil
		}
		var upstream generation.HTTPError
		if errors.As(sendErr, &upstream) {
			if upstream.StatusCode == http.StatusUnauthorized || upstream.StatusCode == http.StatusForbidden {
				return nil, localtask.RecoveryUnrecoverable, false, nil
			}
			switch imageReceiptErrorCode(upstream.Body) {
			case "image_result_unknown", "image_result_expired", "idempotency_conflict":
				return nil, localtask.RecoveryUnrecoverable, false, nil
			}
			// 原键的明确终态失败并不代表未计费。
			if upstream.IdempotencyReplayed && upstream.StatusCode >= 400 && upstream.StatusCode < 500 && upstream.StatusCode != 408 && upstream.StatusCode != 409 && upstream.StatusCode != 429 {
				return nil, localtask.RecoveryNoResult, false, nil
			}
		}
		return nil, "", false, sendErr
	}
	if conclusion := ImageReceiptConclusion(http.StatusOK, string(data)); conclusion != "" {
		return nil, conclusion, false, nil
	}
	var payload generation.ImageResponse
	if err := json.Unmarshal(data, &payload); err != nil {
		return nil, "", false, err
	}
	images, err := generation.ImageDataURLs(payload)
	if err != nil {
		return nil, "", false, err
	}
	result, err = json.Marshal(map[string]any{"mode": "image", "images": images})
	return result, "", false, err
}

func ImageReceiptConclusion(statusCode int, body string) string {
	if statusCode == http.StatusUnauthorized || statusCode == http.StatusForbidden {
		return localtask.RecoveryUnrecoverable
	}
	switch imageReceiptErrorCode(body) {
	case "image_result_unknown", "image_result_expired", "idempotency_conflict":
		return localtask.RecoveryUnrecoverable
	case "image_submission_pending", "image_submission_unavailable", "image_result_unavailable":
		return ""
	}
	// 通用 HTTP 错误正文不是生成终态；408/429/5xx 等仍可按原键取回。
	if statusCode < http.StatusOK || statusCode >= http.StatusMultipleChoices {
		return ""
	}
	var payload map[string]any
	if json.Unmarshal([]byte(body), &payload) == nil {
		if _, _, failed := generation.PayloadBusinessFailure(payload); failed {
			return localtask.RecoveryNoResult
		}
	}
	return ""
}

func imageReceiptErrorCode(body string) string {
	var payload struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	_ = json.Unmarshal([]byte(body), &payload)
	return payload.Error.Code
}

func (s *Service) SafeFrozenImageReplay(task model.Task, attempt *model.RouteAttempt, row *model.ImageSubmission) (bool, error) {
	if row == nil || attempt == nil || row.TaskID != task.ID || row.UserID != task.UserID || row.AttemptID != attempt.ID || row.RequestCipher == "" {
		return false, nil
	}
	plain, err := s.secrets.Decrypt(row.RequestCipher)
	if err != nil {
		return false, err
	}
	var wire WireRequest
	if json.Unmarshal([]byte(plain), &wire) != nil {
		return false, nil
	}
	if wire.ReplayProtocol != generation.ImageReplayProtocol || len(wire.Body) == 0 {
		return false, nil
	}
	ctx := WithAttempt(context.Background(), attempt)
	key, _ := ctx.Value(SubmissionKeyContext{}).(string)
	if wire.Header.Get("Idempotency-Key") != key {
		return false, nil
	}
	req, err := http.NewRequestWithContext(generation.WithImageReplayProtocol(ctx, wire.ReplayProtocol), http.MethodPost, wire.URL, nil)
	return err == nil && RecoverableImageEndpoint(req), nil
}
