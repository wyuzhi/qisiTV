package generation

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"qisitv/backend/internal/beeftv"
	"qisitv/backend/internal/channelurl"
	"qisitv/backend/internal/kernel"
	"qisitv/backend/internal/model"
	"qisitv/backend/internal/modelcatalog"
	"qisitv/backend/internal/outbound"
	"qisitv/backend/internal/platform"
	"qisitv/backend/internal/protocol"
	"qisitv/backend/internal/repository"
)

type ChannelModelsRequest struct {
	BaseURL       string                    `json:"baseUrl"`
	APIKey        string                    `json:"apiKey"`
	APIFormat     string                    `json:"apiFormat"`
	Headers       []outbound.OutboundHeader `json:"headers"`
	ChannelID     string                    `json:"channelId"`
	CredentialRef string                    `json:"credentialRef"`
	// Protocol 是渠道默认的生成接口。它由插件 JS 实现时，模型列表交给插件，不请求 /models。
	Protocol string `json:"protocol,omitempty"`
}

func isImageRecoveryError(err error) bool {
	var recovery ImageRecoveryError
	return errors.As(err, &recovery)
}

// DefiniteImageThrottleHTTP reports whether a 429 HTTP error is safe for
// bounded non-managed image retry. For CategoryConcurrency, only proven
// pre-handler BeefTV concurrency rejections carrying no job/task id qualify,
// preventing duplicate paid retries on third-party concurrency errors.
func DefiniteImageThrottleHTTP(upstream HTTPError) bool {
	if upstream.StatusCode != http.StatusTooManyRequests {
		return false
	}
	failure := ClassifyError(upstream)
	if failure.Category == CategoryThrottled {
		return true
	}
	if failure.Category != CategoryConcurrency || failure.TaskID != "" {
		return false
	}
	var body map[string]any
	if json.Unmarshal([]byte(upstream.Body), &body) == nil && imageRejectionHasJob(body, 0) {
		return false
	}
	switch strings.ToLower(strings.TrimSpace(failure.ProviderCode)) {
	case "user_concurrency_limit_reached", "external_api_concurrency_limit_reached":
		return true
	}
	switch strings.ToLower(strings.TrimSpace(upstream.LimitScope)) {
	case "relay-user", "external-api-concurrency":
		return failure.ProviderCode == ""
	}
	return false
}

func definiteImageThrottle(err error) bool {
	var upstream HTTPError
	return !isImageRecoveryError(err) && errors.As(err, &upstream) && DefiniteImageThrottleHTTP(upstream)
}

func definiteMidjourneyCountRejection(err error) bool {
	var upstream HTTPError
	if !errors.As(err, &upstream) || upstream.StatusCode < 400 {
		return false
	}
	var body struct {
		TaskID string `json:"task_id"`
		ID     string `json:"id"`
		Error  struct {
			Code    string `json:"code"`
			Message string `json:"message"`
			TaskID  string `json:"task_id"`
		} `json:"error"`
	}
	if json.Unmarshal([]byte(upstream.Body), &body) != nil || body.TaskID != "" || body.ID != "" || body.Error.TaskID != "" {
		return false
	}
	return body.Error.Code == "invalid_request" && strings.HasPrefix(strings.ToLower(strings.TrimSpace(body.Error.Message)), "midjourney generates four images per request; n must be 4 or omitted")
}

func definiteVODImageParameterFailure(err error) bool {
	if isImageRecoveryError(err) {
		return false
	}
	var unknown SubmissionUnknownError
	if errors.As(err, &unknown) {
		return false
	}
	var upstream HTTPError
	if !errors.As(err, &upstream) || upstream.StatusCode != http.StatusBadRequest {
		return false
	}
	var body struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	if json.Unmarshal([]byte(upstream.Body), &body) != nil {
		return false
	}
	return body.Error.Code == "vod_image_invalid_params" || body.Error.Code == "vod_image_invalid_media"
}

func DefiniteImageInputRejection(err error) bool {
	return definiteImageInputRejection(err)
}

func definiteImageInputRejection(err error) bool {
	var unknown SubmissionUnknownError
	var pending StatePendingError
	if isImageRecoveryError(err) || errors.As(err, &unknown) || errors.As(err, &pending) {
		return false
	}
	var upstream HTTPError
	if errors.As(err, &upstream) {
		if upstream.IdempotencyReplayed || (upstream.StatusCode != http.StatusBadRequest && upstream.StatusCode != http.StatusUnprocessableEntity) {
			return false
		}
		failure := ClassifyHTTP(upstream.StatusCode, upstream.Status, upstream.Body)
		return definiteImagePayloadRejection(failure, upstream.Body)
	}
	var payloadErr PayloadError
	if errors.As(err, &payloadErr) && strings.TrimSpace(payloadErr.Raw()) != "" {
		failure := ClassifyError(payloadErr)
		return definiteImagePayloadRejection(failure, payloadErr.Raw())
	}
	return false
}

func definiteImagePayloadRejection(failure Failure, rawBody string) bool {
	if failure.Uncertain || failure.TaskID != "" || strings.Contains(rawBody, "upstream_task_id:") {
		return false
	}
	var body map[string]any
	if json.Unmarshal([]byte(rawBody), &body) == nil && imageRejectionHasJob(body, 0) {
		return false
	}
	switch failure.Category {
	case CategoryInvalidParams, CategoryModerationInput, CategoryModerationReference,
		CategoryInputTooLarge, CategoryInputInaccessible, CategoryContextTooLong:
		return true
	}
	return false
}

func imageRejectionHasJob(body map[string]any, depth int) bool {
	if depth > 8 {
		return true
	}
	for _, key := range []string{"id", "task_id", "taskId"} {
		if value := body[key]; value != nil && value != "" {
			return true
		}
	}
	for _, key := range []string{"data", "error", "output"} {
		if child, ok := body[key].(map[string]any); ok && imageRejectionHasJob(child, depth+1) {
			return true
		}
		if children, ok := body[key].([]any); ok && len(children) > 0 {
			return true
		}
	}
	return false
}

func managedFailureInfo(err error) (statusCode int, explicitRejection, terminalFailure bool) {
	var managedHTTP *beeftv.MediaHTTPError
	if errors.As(err, &managedHTTP) {
		statusCode = managedHTTP.StatusCode
		explicitRejection = beeftv.IsDefiniteMediaRejection(err) || beeftv.IsPreHandlerMediaLimitError(err)
	}
	var managedTask *beeftv.MediaTaskError
	if errors.As(err, &managedTask) && !managedTask.Pending() {
		if managedTask.Code == "media_submission_rejected" && strings.TrimSpace(managedTask.TaskID) == "" {
			explicitRejection = true
		} else {
			terminalFailure = true
		}
	}
	return statusCode, explicitRejection, terminalFailure
}

func RouteFailureInfo(err error) modelcatalog.FailureInfo {
	info := modelcatalog.FailureInfo{}
	if err == nil {
		return info
	}
	var unknown SubmissionUnknownError
	if errors.As(err, &unknown) {
		return info
	}
	if isImageRecoveryError(err) {
		info.ImageRecovery = true
	}
	if code, _ := platform.ChannelSlotFailureDetails(err); code != "" {
		info.SlotCode = code
	}
	var upstream HTTPError
	if errors.As(err, &upstream) {
		info.StatusCode = upstream.StatusCode
		info.RetryAfter = upstream.RetryAfter
	}
	if status, rejected, terminal := managedFailureInfo(err); status > 0 || rejected || terminal {
		if status > 0 {
			info.StatusCode = status
		}
		info.ExplicitRejection = info.ExplicitRejection || rejected
		info.TerminalProviderFailure = info.TerminalProviderFailure || terminal
	}
	info.ImageThrottle = definiteImageThrottle(err)
	var rejection SubmissionRejectedError
	info.ExplicitRejection = info.ExplicitRejection || definiteMidjourneyCountRejection(err) || errors.As(err, &rejection)
	if definiteVODImageParameterFailure(err) {
		info.TerminalProviderFailure = strings.Contains(upstream.Body, "upstream_task_id:")
		if !info.TerminalProviderFailure {
			info.ExplicitRejection = true
		}
	}
	var preparation RequestPreparationError
	info.PreparationFailed = errors.As(err, &preparation)
	info.Canceled = errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded)
	return info
}

func RouteFailureCode(err error) string {
	return modelcatalog.RouteFailureCode(RouteFailureInfo(err))
}

func SafeCatalogRouteRejection(err error) bool {
	return modelcatalog.SafeRouteRejection(RouteFailureInfo(err))
}

func CreateDirectTaskAttempt(repo *repository.Repository, task *model.Task) (*model.RouteAttempt, error) {
	if task.Attempts > 1 && task.ProviderRequestID == "" {
		return nil, modelcatalog.DispatchUncertainError{Message: "旧任务已尝试执行但缺少提交记录，为避免重复创建上游任务已停止自动重发"}
	}
	id, err := repo.NextPrefixedID("ATTEMPT")
	if err != nil {
		return nil, err
	}
	attempt := &model.RouteAttempt{ID: id, TaskID: task.ID, RouteRun: task.RouteRun, AttemptNumber: 1, ChannelModelID: task.ChannelModelID, Status: "selected", DispatchState: "not_sent", StartedAt: time.Now()}
	if task.ProviderRequestID != "" {
		attempt.ProviderRequestID, attempt.DispatchState = task.ProviderRequestID, "accepted"
	}
	if err := repo.CreateRouteAttempt(attempt); err != nil {
		return nil, err
	}
	return attempt, nil
}

func managedTaskConnection(task model.Task) bool {
	return beeftv.IsManagedTaskInput(task.InputJSON)
}

func BeginTaskRouteAttempt(
	repo *repository.Repository,
	router *modelcatalog.Router,
	store modelcatalog.RouteStore,
	codec modelcatalog.TaskInputCodec,
	hasManagedReceipt func(task model.Task, row *model.ImageSubmission) bool,
	retryRejectedImage func(task *model.Task, previous *model.RouteAttempt, taskErr error) (*model.RouteAttempt, error),
	task *model.Task,
) (*model.RouteAttempt, error) {
	if task == nil {
		return nil, nil
	}
	attempts, err := repo.RouteAttempts(task.ID, task.RouteRun)
	if err != nil {
		return nil, err
	}
	image := modelcatalog.ImageSubmissionView{}
	if len(attempts) > 0 {
		existing := &attempts[len(attempts)-1]
		isManagedOrUnified := managedTaskConnection(*task) || existing.ChannelID == beeftv.ChannelID
		if !isManagedOrUnified && task.Type != "canvas_image" && existing.DispatchState != "not_sent" && hasManagedReceipt != nil {
			if row, err := repo.ImageSubmission(existing.ID, task.ID, task.UserID); err == nil && hasManagedReceipt(*task, row) {
				isManagedOrUnified = true
			}
		}
		if isManagedOrUnified {
			managedReceipt := false
			if task.Type != "canvas_image" && existing.DispatchState != "not_sent" {
				if row, err := repo.ImageSubmission(existing.ID, task.ID, task.UserID); err == nil && hasManagedReceipt != nil {
					managedReceipt = hasManagedReceipt(*task, row)
				}
			}
			if task.Type == "canvas_image" && existing.DispatchState != "not_sent" {
				if _, err := repo.ImageSubmission(existing.ID, task.ID, task.UserID); err != nil {
					return nil, ImageRecoveryError{Cause: errors.New("原任务发送信息暂不可用，尚未确认结果")}
				}
			}
			if existing.DispatchState == "not_sent" || existing.ProviderRequestID != "" || managedReceipt || (task.Type == "canvas_image" && (existing.DispatchState == "accepted" || existing.DispatchState == "submission_unknown")) {
				if task.ProviderRequestID == "" && existing.ProviderRequestID != "" {
					task.ProviderRequestID = existing.ProviderRequestID
					if err := repo.UpdateTaskProviderState(task.ID, task.ProviderRequestID, task.PollStage, task.NextPollAt); err != nil {
						return nil, err
					}
				}
				return existing, nil
			}
			return nil, ImageRecoveryError{Cause: errors.New("原任务已提交，尚未确认结果")}
		}
		if task.Type == "canvas_image" && (existing.DispatchState == "submission_unknown" || existing.DispatchState == "accepted") {
			image = modelcatalog.ImageSubmissionViewFromRepo(repo, existing, task)
		}
	}
	decision := modelcatalog.DecideExistingAttempt(task, attempts, image)
	switch decision.Action {
	case modelcatalog.AttemptReuse:
		return decision.Attempt, nil
	case modelcatalog.AttemptReuseAccepted:
		if decision.SyncProviderRequest {
			task.ProviderRequestID = decision.Attempt.ProviderRequestID
			if err := repo.UpdateTaskProviderState(task.ID, task.ProviderRequestID, task.PollStage, task.NextPollAt); err != nil {
				return nil, err
			}
		}
		if decision.MarkAccepted {
			decision.Attempt.DispatchState = "accepted"
			if err := repo.SaveRouteAttempt(decision.Attempt); err != nil {
				return nil, err
			}
		}
		return decision.Attempt, nil
	case modelcatalog.AttemptUncertain, modelcatalog.AttemptFail:
		return nil, decision.Error
	case modelcatalog.AttemptRetryImage:
		if next, err := retryRejectedImage(task, decision.Attempt, HTTPError{StatusCode: 429, Body: `{"error":{"code":"rate_limit_exceeded"}}`}); next != nil || err != nil {
			return next, err
		}
		return nil, errors.New("上游已拒绝本次图片请求，请查看失败原因")
	case modelcatalog.AttemptSwitchRoute:
		return router.SwitchTaskToNextRoute(store, codec, task, attempts)
	case modelcatalog.AttemptCreateDirect:
		return CreateDirectTaskAttempt(repo, task)
	case modelcatalog.AttemptCreateSelected:
		routed, routeErr := router.RoutedModelForTaskSelection(store, task)
		if routeErr != nil {
			return router.SwitchTaskToNextRoute(store, codec, task, attempts)
		}
		return router.CreateRouteAttempt(store, task, routed, len(attempts)+1)
	default:
		if task.LogicalModelID == "" {
			return CreateDirectTaskAttempt(repo, task)
		}
		routed, routeErr := router.RoutedModelForTaskSelection(store, task)
		if routeErr != nil {
			return router.SwitchTaskToNextRoute(store, codec, task, attempts)
		}
		return router.CreateRouteAttempt(store, task, routed, len(attempts)+1)
	}
}

func NextRouteAttemptAfterFailure(
	repo *repository.Repository,
	router *modelcatalog.Router,
	store modelcatalog.RouteStore,
	codec modelcatalog.TaskInputCodec,
	resolveImageRecoveryConfig func(model.Task) (Config, bool),
	retryRejectedImage func(task *model.Task, previous *model.RouteAttempt, taskErr error) (*model.RouteAttempt, error),
	task *model.Task,
	attempt *model.RouteAttempt,
	taskErr error,
) (*model.RouteAttempt, error) {
	if task != nil && attempt != nil && attempt.AttemptNumber < MaxManagedBusyAttempts && beeftv.IsRetryableUnbilledBusyError(taskErr) {
		return createManagedBusyRetryAttempt(repo, task, attempt)
	}
	if task != nil && resolveImageRecoveryConfig != nil {
		if config, ok := resolveImageRecoveryConfig(*task); ok && config.CredentialRef == beeftv.CredentialRef {
			return nil, nil
		}
	}
	info := RouteFailureInfo(taskErr)
	if task != nil && task.Type == "canvas_image" && attempt != nil {
		if !modelcatalog.ShouldRetryImageThrottle(task, attempt, info) {
			return nil, nil
		}
		if _, err := repo.ImageSubmission(attempt.ID, task.ID, task.UserID); err != nil {
			return nil, nil
		}
		return retryRejectedImage(task, attempt, taskErr)
	}
	if !modelcatalog.ShouldSwitchRouteAfterFailure(task, attempt, info) {
		return nil, nil
	}
	router.BlockLogicalRouteForFailure(attempt, info)
	attempts, err := repo.RouteAttempts(task.ID, task.RouteRun)
	if err != nil {
		return nil, err
	}
	return router.SwitchTaskToNextRoute(store, codec, task, attempts)
}

// MaxManagedBusyAttempts 是托管媒体返回明确“已退费 + 通道繁忙”终态时的最大尝试次数（首次 + 最多 3 次自动重试）。
const MaxManagedBusyAttempts = 4

func createManagedBusyRetryAttempt(repo *repository.Repository, task *model.Task, previous *model.RouteAttempt) (*model.RouteAttempt, error) {
	if repo == nil || task == nil || previous == nil || previous.AttemptNumber >= MaxManagedBusyAttempts {
		return nil, nil
	}
	id, err := repo.NextPrefixedID("ATTEMPT")
	if err != nil {
		return nil, err
	}
	next := &model.RouteAttempt{
		ID:                     id,
		TaskID:                 task.ID,
		RouteRun:               task.RouteRun,
		AttemptNumber:          previous.AttemptNumber + 1,
		LogicalModelID:         previous.LogicalModelID,
		LogicalModelRevisionID: previous.LogicalModelRevisionID,
		RouteID:                previous.RouteID,
		ChannelID:              previous.ChannelID,
		ChannelModelID:         previous.ChannelModelID,
		Status:                 "selected",
		DispatchState:          "not_sent",
		StartedAt:              time.Now(),
	}
	if err := repo.CreateManagedBusyRetryAttempt(task.ID, task.LeaseOwner, task.RouteRun, next); err != nil {
		return nil, err
	}
	task.ProviderRequestID = ""
	task.ImageJobID = ""
	task.PollStage = ""
	task.NextPollAt = nil
	task.BeefBillingState = nil
	task.BeefUsageState = nil
	task.BeefReconcileDeadline = nil
	return next, nil
}

func FinishTaskRouteAttempt(
	repo *repository.Repository,
	store modelcatalog.RouteStore,
	attempt *model.RouteAttempt,
	task *model.Task,
	taskErr error,
	failureMessage string,
) {
	image := modelcatalog.ImageSubmissionView{}
	info := RouteFailureInfo(taskErr)
	if task != nil && task.Type == "canvas_image" {
		image = modelcatalog.ImageSubmissionViewFromRepo(repo, attempt, task)
		info.ExplicitRejection = info.ExplicitRejection || definiteImageInputRejection(taskErr)
	}
	modelcatalog.FinishRouteAttempt(store, attempt, task, taskErr, failureMessage, info, image, time.Now)
}

type catalogAuthReceiverContext struct{}

func recordCatalogResolvedAuth(ctx context.Context, authMode string) {
	if receiver, ok := ctx.Value(catalogAuthReceiverContext{}).(*string); ok && receiver != nil && authMode != "" {
		*receiver = authMode
	}
}

func isAnthropicCatalogBaseURL(baseURL string) bool {
	clean := channelurl.CleanBase(baseURL)
	if clean == "" {
		return false
	}
	parsed, err := url.Parse(clean)
	if err != nil {
		return false
	}
	if strings.EqualFold(parsed.Hostname(), "api.anthropic.com") {
		return true
	}
	lowerPath := strings.TrimSuffix(strings.ToLower(strings.TrimRight(parsed.Path, "/")), "/v1")
	return lowerPath == "/anthropic" || strings.HasSuffix(lowerPath, "/anthropic")
}

func inferredCatalogEndpointHint(baseURL, resolvedAuth string) string {
	switch {
	case resolvedAuth == "anthropic" || isAnthropicCatalogBaseURL(baseURL):
		return "anthropic"
	case resolvedAuth == "gemini":
		return "gemini"
	default:
		return ""
	}
}

func FetchChannelModelCatalog(
	ctx context.Context,
	actor *model.User,
	input ChannelModelsRequest,
	resolveReq func(*ChannelModelsRequest) error,
	fetchBytes func(context.Context, string, string, string, []modelcatalog.ChannelHeader) ([]byte, error),
	extra modelcatalog.CatalogExtraSource,
	resolveProtocol func(string) (protocol.Adapter, bool),
) ([]modelcatalog.ChannelModelCatalogItem, error) {
	if actor == nil || strings.TrimSpace(actor.ID) == "" {
		return nil, kernel.Unauthorized("请先登录")
	}
	if resolveReq != nil {
		if err := resolveReq(&input); err != nil {
			return nil, err
		}
	}
	if id := strings.TrimSpace(input.Protocol); id != "" && resolveProtocol != nil {
		if adapter, ok := resolveProtocol(id); ok {
			if provider, ok := adapter.(protocol.ModuleProvider); ok {
				return ListModuleProviderModels(ctx, provider, channelurl.CleanBase(input.BaseURL), strings.TrimSpace(input.APIKey))
			}
		}
	}
	headers, err := outbound.NormalizeOutboundHeaders(input.Headers)
	if err != nil {
		return nil, err
	}
	resolvedAuth := ""
	loadCtx := context.WithValue(ctx, catalogAuthReceiverContext{}, &resolvedAuth)
	catalog, err := modelcatalog.LoadChannelModelCatalog(loadCtx, fetchBytes, input.BaseURL, input.APIFormat, input.APIKey, headers, extra)
	if err != nil {
		return nil, MapChannelModelCatalogError(err)
	}
	if hint := inferredCatalogEndpointHint(input.BaseURL, resolvedAuth); hint != "" {
		for i := range catalog {
			if len(catalog[i].SupportedEndpointTypes) == 0 {
				catalog[i].SupportedEndpointTypes = []string{hint}
			}
		}
	}
	return catalog, nil
}

func FetchChannelModelCatalogBytes(ctx context.Context, baseURL, apiFormat, apiKey string, headers []modelcatalog.ChannelHeader) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()
	if apiFormat == "likeai" {
		body, err := ExecuteProtocolRequest(ctx, Config{BaseURL: baseURL, APIKey: apiKey, Headers: headers, InterfaceType: "likeai-image"}, protocol.RequestSpec{Method: http.MethodGet, Path: likeAICatalogPath})
		if err != nil {
			var httpErr HTTPError
			if errors.As(err, &httpErr) {
				return nil, modelcatalog.CatalogFetchError{StatusCode: httpErr.StatusCode, Cause: err}
			}
			return nil, modelcatalog.CatalogFetchError{Cause: err}
		}
		return body, nil
	}
	candidates := ChannelCatalogCandidates(baseURL, apiFormat)
	primary := candidates[0]
	data, primaryAuth, err := fetchCatalogCandidateWithAuthFallback(ctx, primary, apiFormat, apiKey, headers, false)
	if err == nil {
		items, parseErr := modelcatalog.ParseChannelModelCatalog(data, candidateCatalogFormat(CatalogCandidate{URL: primary.URL, AuthMode: primaryAuth}, apiFormat))
		if parseErr == nil && len(items) > 0 {
			recordCatalogResolvedAuth(ctx, primaryAuth)
			return data, nil
		}
		// 上游已返回明确错误信封时直接透出，不盲目切路径重试。
		var rejected modelcatalog.CatalogUpstreamRejectedError
		if errors.As(parseErr, &rejected) {
			return data, nil
		}
		var emptyFallback []byte
		emptyAuth := ""
		if parseErr == nil {
			emptyFallback = data
			emptyAuth = primaryAuth
		}
		if resolved, resolvedAuth, fallbackErr := tryFallbackChannelCatalogCandidates(ctx, candidates[1:], apiFormat, apiKey, headers, emptyFallback, emptyAuth); resolved != nil {
			recordCatalogResolvedAuth(ctx, resolvedAuth)
			return resolved, nil
		} else if emptyFallback == nil && fallbackErr != nil {
			return nil, fallbackErr
		}
		recordCatalogResolvedAuth(ctx, emptyAuth)
		return data, nil
	}

	// 仅在明确的路径不支持（404/405/501）时尝试同主机候选路径；
	// 重定向、SSRF 拦截、鉴权失败、限流、网络超时或 5xx 直接返回首选错误。
	if !isCatalogPathMiss(err) {
		return nil, err
	}
	if resolved, resolvedAuth, fallbackErr := tryFallbackChannelCatalogCandidates(ctx, candidates[1:], apiFormat, apiKey, headers, nil, ""); resolved != nil {
		recordCatalogResolvedAuth(ctx, resolvedAuth)
		return resolved, nil
	} else if fallbackErr != nil {
		return nil, fallbackErr
	}
	return nil, err
}

func candidateCatalogFormat(candidate CatalogCandidate, apiFormat string) string {
	if candidate.AuthMode == "gemini" {
		return "gemini"
	}
	return apiFormat
}

func fetchCatalogCandidateWithAuthFallback(ctx context.Context, candidate CatalogCandidate, apiFormat, apiKey string, headers []modelcatalog.ChannelHeader, bounded bool) ([]byte, string, error) {
	fetch := fetchSingleChannelCatalogBytes
	if bounded {
		fetch = func(parent context.Context, target, authMode, key string, hdrs []modelcatalog.ChannelHeader) ([]byte, error) {
			attemptCtx, cancel := context.WithTimeout(parent, 8*time.Second)
			defer cancel()
			return fetchSingleChannelCatalogBytes(attemptCtx, target, authMode, key, hdrs)
		}
	}
	data, err := fetch(ctx, candidate.URL, candidate.AuthMode, apiKey, headers)
	if err == nil || !isCatalogAuthMiss(err) || candidate.AuthMode != "openai" || apiFormat == "gemini" {
		return data, candidate.AuthMode, err
	}
	// 同地址鉴权兜底：部分指向 /v1beta 的 Gemini 代理只认 x-goog-api-key，
	// 部分 Anthropic 兼容服务只认 x-api-key + anthropic-version；均仅在 OpenAI 默认模式收到 401/403 时重试同一地址。
	if strings.HasSuffix(strings.ToLower(candidate.URL), "/v1beta/models") {
		if geminiData, geminiErr := fetchFallbackChannelCatalogBytes(ctx, CatalogCandidate{URL: candidate.URL, AuthMode: "gemini"}, apiKey, headers); geminiErr == nil {
			if _, parseErr := modelcatalog.ParseChannelModelCatalog(geminiData, "gemini"); parseErr == nil {
				return geminiData, "gemini", nil
			}
		}
	}
	if anthropicData, anthropicErr := fetchFallbackChannelCatalogBytes(ctx, CatalogCandidate{URL: candidate.URL, AuthMode: "anthropic"}, apiKey, headers); anthropicErr == nil {
		if _, parseErr := modelcatalog.ParseChannelModelCatalog(anthropicData, "openai"); parseErr == nil {
			return anthropicData, "anthropic", nil
		}
	}
	return nil, candidate.AuthMode, err
}

func tryFallbackChannelCatalogCandidates(ctx context.Context, candidates []CatalogCandidate, apiFormat, apiKey string, headers []modelcatalog.ChannelHeader, emptyFallback []byte, emptyAuth string) ([]byte, string, error) {
	var rejectedFallback []byte
	var informativeErr error
	for _, candidate := range candidates {
		if ctx.Err() != nil {
			break
		}
		fallbackData, fallbackAuth, fallbackErr := fetchCatalogCandidateWithAuthFallback(ctx, candidate, apiFormat, apiKey, headers, true)
		if fallbackErr != nil {
			if informativeErr == nil && isInformativeCatalogError(fallbackErr) {
				informativeErr = fallbackErr
			}
			continue
		}
		fallbackItems, fallbackParseErr := modelcatalog.ParseChannelModelCatalog(fallbackData, candidateCatalogFormat(CatalogCandidate{URL: candidate.URL, AuthMode: fallbackAuth}, apiFormat))
		if fallbackParseErr == nil && len(fallbackItems) > 0 {
			return fallbackData, fallbackAuth, nil
		}
		var rejected modelcatalog.CatalogUpstreamRejectedError
		if errors.As(fallbackParseErr, &rejected) && rejectedFallback == nil {
			rejectedFallback = fallbackData
		}
		if fallbackParseErr == nil && emptyFallback == nil {
			emptyFallback = fallbackData
			emptyAuth = fallbackAuth
		}
	}
	if emptyFallback != nil {
		return emptyFallback, emptyAuth, nil
	}
	if rejectedFallback != nil {
		return rejectedFallback, "", nil
	}
	return nil, "", informativeErr
}

func fetchFallbackChannelCatalogBytes(ctx context.Context, candidate CatalogCandidate, apiKey string, headers []modelcatalog.ChannelHeader) ([]byte, error) {
	attemptCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	return fetchSingleChannelCatalogBytes(attemptCtx, candidate.URL, candidate.AuthMode, apiKey, headers)
}

func fetchSingleChannelCatalogBytes(ctx context.Context, target, authMode, apiKey string, headers []modelcatalog.ChannelHeader) ([]byte, error) {
	if _, err := outbound.ValidateOutboundURLContext(ctx, target); err != nil {
		return nil, CatalogError(http.StatusBadRequest, "catalog_address_invalid", err.Error(), err)
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return nil, kernel.BadAuthRequest("模型服务地址无效")
	}
	outbound.ApplyOutboundHeaders(request, headers)
	switch authMode {
	case "gemini":
		request.Header.Set("x-goog-api-key", apiKey)
	case "anthropic":
		request.Header.Set("x-api-key", apiKey)
		request.Header.Set("anthropic-version", "2023-06-01")
	default:
		request.Header.Set("Authorization", "Bearer "+apiKey)
	}
	// Never forward channel credentials (Authorization, x-goog-api-key, x-api-key, custom headers) across redirects.
	request = request.WithContext(context.WithValue(request.Context(), binaryNoRedirectContext{}, true))
	data, _, err := DoBinary(request)
	if err != nil {
		var httpErr HTTPError
		if errors.As(err, &httpErr) {
			return nil, modelcatalog.CatalogFetchError{StatusCode: httpErr.StatusCode, Cause: err}
		}
		return nil, modelcatalog.CatalogFetchError{Cause: err}
	}
	return data, nil
}

func isCatalogAuthMiss(err error) bool {
	var fetchErr modelcatalog.CatalogFetchError
	if !errors.As(err, &fetchErr) {
		return false
	}
	return fetchErr.StatusCode == http.StatusUnauthorized || fetchErr.StatusCode == http.StatusForbidden
}

func isInformativeCatalogError(err error) bool {
	var fetchErr modelcatalog.CatalogFetchError
	if !errors.As(err, &fetchErr) {
		return false
	}
	return fetchErr.StatusCode == http.StatusUnauthorized || fetchErr.StatusCode == http.StatusForbidden || fetchErr.StatusCode == http.StatusTooManyRequests
}

func isCatalogPathMiss(err error) bool {
	var fetchErr modelcatalog.CatalogFetchError
	if !errors.As(err, &fetchErr) {
		return false
	}
	return fetchErr.StatusCode == http.StatusNotFound || fetchErr.StatusCode == http.StatusMethodNotAllowed || fetchErr.StatusCode == http.StatusNotImplemented
}

func MapChannelModelCatalogError(err error) error {
	if err == nil {
		return nil
	}
	var fetchErr modelcatalog.CatalogFetchError
	if errors.As(err, &fetchErr) {
		return ChannelModelsUpstreamError(fetchErr.Cause)
	}
	var jsonErr modelcatalog.CatalogJSONError
	if errors.As(err, &jsonErr) {
		return CatalogError(http.StatusBadGateway, "catalog_response_invalid", "模型目录响应格式不兼容，需要 OpenAI data 数组或 Gemini models 数组", jsonErr.Cause)
	}
	var rejected modelcatalog.CatalogUpstreamRejectedError
	if errors.As(err, &rejected) {
		return CatalogError(http.StatusBadGateway, "catalog_upstream_rejected", rejected.Error(), err)
	}
	return err
}

func ChannelModelsUpstreamError(err error) error {
	var network net.Error
	if errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &network) && network.Timeout()) {
		return CatalogError(http.StatusGatewayTimeout, "catalog_timeout", "读取模型目录超时，请检查渠道地址和网络后重试", err)
	}
	var authErr *kernel.AppError
	if errors.As(err, &authErr) {
		return authErr
	}
	var httpErr HTTPError
	if !errors.As(err, &httpErr) {
		return CatalogError(http.StatusBadGateway, "catalog_network_failed", "连接模型服务失败，请检查渠道地址和网络", err)
	}
	switch httpErr.StatusCode {
	case http.StatusUnauthorized, http.StatusForbidden:
		return CatalogError(http.StatusBadGateway, "catalog_auth_failed", "模型服务鉴权失败，请检查 API Key 或服务商访问权限", err)
	case http.StatusNotFound:
		return CatalogError(http.StatusBadGateway, "catalog_unsupported", "模型服务未提供此模型目录接口，请核对地址或手动添加模型", err)
	case http.StatusMethodNotAllowed, http.StatusNotImplemented:
		return CatalogError(http.StatusBadGateway, "catalog_unsupported", "模型服务不支持读取模型目录，请手动添加模型", err)
	case http.StatusTooManyRequests:
		return CatalogError(http.StatusBadGateway, "catalog_rate_limited", "模型服务请求过于频繁或额度不足", err)
	default:
		return CatalogError(http.StatusBadGateway, "catalog_upstream_failed", httpErr.Error(), err)
	}
}

func CatalogError(status int, reason kernel.ErrorReason, message string, cause error) *kernel.AppError {
	err := kernel.WrapAppError(status, message, cause)
	err.Reason = reason
	return err
}

func ValidateTaskCapability(
	input map[string]any,
	resolveVideoCapability func(context.Context, *Input) error,
	lookup modelcatalog.ChannelModelLookup,
	resolveImageCapability ...func(*Input) error,
) error {
	encoded, err := json.Marshal(input)
	if err != nil {
		return kernel.BadAuthRequest("任务输入格式无效")
	}
	var taskInput Input
	if err := json.Unmarshal(encoded, &taskInput); err != nil {
		return kernel.BadAuthRequest("任务参数格式无效，请检查模型设置后重新提交")
	}
	if taskInput.Mode != "image" && taskInput.Mode != "video" && taskInput.Mode != "audio" {
		return nil
	}
	if taskInput.Config.CredentialRef == beeftv.CredentialRef {
		if config, ok := input["config"].(map[string]any); ok {
			config["mediaProtocolVersion"] = beeftv.MediaProtocolVersion
		}
	}
	isManagedOrDirectBYOK := taskInput.Config.CredentialRef == beeftv.CredentialRef ||
		(strings.TrimSpace(taskInput.Config.ChannelID) == "" && modelcatalog.SystemChannelIDFromBaseURL(taskInput.Config.BaseURL) == "")
	if taskInput.Mode == "video" && isManagedOrDirectBYOK {
		switch metadataString(taskInput.Metadata, "videoOperation") {
		case "video_translation":
			return validateVideoTranslationAdmission(taskInput)
		case "depth_capture":
			return validateVideoDepthAdmission(taskInput)
		}
	}
	if taskInput.Mode == "image" && taskInput.Config.CredentialRef == beeftv.CredentialRef && len(resolveImageCapability) > 0 && resolveImageCapability[0] != nil {
		if err := resolveImageCapability[0](&taskInput); err != nil {
			return err
		}
		if config, ok := input["config"].(map[string]any); ok {
			config["capabilityConfig"] = taskInput.Config.CapabilityConfig
			config["imageCapabilitiesVersion"] = taskInput.Config.ImageCapabilitiesVersion
		}
	}
	if taskInput.Mode == "video" && taskInput.Config.CredentialRef == beeftv.CredentialRef {
		if resolveVideoCapability != nil {
			if err := resolveVideoCapability(context.Background(), &taskInput); err != nil {
				return err
			}
		}
		if config, ok := input["config"].(map[string]any); ok {
			config["capabilityConfig"] = taskInput.Config.CapabilityConfig
			config["videoCapabilitiesVersion"] = taskInput.Config.VideoCapabilitiesVersion
		}
	}
	taskShape := TaskInputFromCanvas(taskInput)
	validated, err := modelcatalog.ValidateConfiguredTask(taskShape, lookup)
	if err != nil {
		return err
	}
	if taskInput.Mode == "image" && taskInput.Upscale == nil && strings.TrimSpace(taskInput.Prompt) == "" {
		imageProfile := taskInput.ImageCapability
		if taskInput.Config.CredentialRef != beeftv.CredentialRef {
			resolvedProfile, resolveErr := modelcatalog.ResolveConfiguredImageCapability(taskShape, lookup)
			if resolveErr != nil {
				return resolveErr
			}
			imageProfile = resolvedProfile
		}
		if !modelcatalog.ImageTaskAllowsEmptyPrompt(imageProfile, taskShape) {
			return kernel.BadAuthRequest("请填写提示词")
		}
	}
	if config, ok := input["config"].(map[string]any); ok {
		config["vquality"] = validated.Config.VQuality
	}
	return nil
}
