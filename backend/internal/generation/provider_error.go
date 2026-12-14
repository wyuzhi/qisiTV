package generation

import (
	"context"
	"errors"
	"net"
	"net/http"
	"strings"

	"infinite-canvas/backend/internal/beeftv"
	"infinite-canvas/backend/internal/kernel"
	"infinite-canvas/backend/internal/mediatools"
	"infinite-canvas/backend/internal/outbound"
	"infinite-canvas/backend/internal/protocol"
)

// FailureCategory 是生成失败的稳定机器可读类目。HTTP 状态只作兜底，不能单独当原因。
type FailureCategory string

const (
	CategoryAuth                  FailureCategory = "auth"
	CategoryPermission            FailureCategory = "permission"
	CategoryQuotaUser             FailureCategory = "quota_user"
	CategoryQuotaUpstream         FailureCategory = "quota_upstream"
	CategoryQuotaUnknown          FailureCategory = "quota_unknown"
	CategoryQuotaLimit            FailureCategory = "quota_limit"
	CategoryModerationInput       FailureCategory = "moderation_input"
	CategoryModerationReference   FailureCategory = "moderation_reference"
	CategoryModerationOutput      FailureCategory = "moderation_output"
	CategoryInvalidParams         FailureCategory = "invalid_params"
	CategoryLocalStorage          FailureCategory = "local_storage"
	CategoryLocalDiskFull         FailureCategory = "local_disk_full"
	CategoryLocalCredential       FailureCategory = "local_credential"
	CategoryContextTooLong        FailureCategory = "context_too_long"
	CategoryInputInaccessible     FailureCategory = "input_inaccessible"
	CategoryInputTooLarge         FailureCategory = "input_too_large"
	CategoryModelMissing          FailureCategory = "model_missing"
	CategoryThrottled             FailureCategory = "throttled"
	CategoryConcurrency           FailureCategory = "concurrency"
	CategoryProviderUnavailable   FailureCategory = "provider_unavailable"
	CategoryReferenceUploadFailed FailureCategory = "reference_upload_failed"
	CategoryNetwork               FailureCategory = "network"
	CategoryRequestNotSent        FailureCategory = "request_not_sent"
	CategoryTimeout               FailureCategory = "timeout"
	CategorySubmissionUncertain   FailureCategory = "submission_uncertain"
	CategoryAsyncFailed           FailureCategory = "async_failed"
	CategoryCancelled             FailureCategory = "cancelled"
	CategoryPartialSuccess        FailureCategory = "partial_success"
	CategoryDownloadFailed        FailureCategory = "download_failed"
	CategoryDeliveryFailed        FailureCategory = "delivery_failed"
	CategoryResultsMissing        FailureCategory = "results_missing"
	CategoryMalformedResponse     FailureCategory = "malformed_response"
	CategoryUnknown               FailureCategory = "unknown"
)

// Failure 是归类后的可行动失败。UserMessage 给用户看；ErrorCode 给机器判断。
type Failure struct {
	Category        FailureCategory
	Reason          string
	Action          string
	ProviderCode    string
	ProviderMessage string
	Param           string
	RequestID       string
	TaskID          string
	HTTPStatus      int
	Retryable       bool
	Uncertain       bool
	Structured      bool
	FromCode        bool
	// ServerMessage 是托管服务端给出的、已脱敏的具体用户文案（错误合同 user_message）。
	// 有值时它就是用户可见正文，不再用本地类目文案改写或补动作。
	ServerMessage string
}

func (f Failure) ErrorCode() string {
	if f.Category == "" {
		return string(CategoryUnknown)
	}
	return string(f.Category)
}

func (f Failure) UserMessage() string {
	// 服务端具体原因原样作为正文；它自带下一步，不再拼接本地类目动作。
	if message := f.serverMessage(); message != "" {
		if ids := f.debugIDLine(); ids != "" {
			return strings.TrimRight(message, "。.;；") + "。" + ids + "。"
		}
		return message
	}
	reason, action := f.displayCopy()
	message := joinSentences(reason, action)
	if ids := f.debugIDLine(); ids != "" {
		message = joinSentences(message, ids)
	}
	return message
}

// serverMessage 只在失败结论已确定时生效；待核对的提交仍走本地“先查询原任务”文案。
func (f Failure) serverMessage() string {
	if f.Uncertain {
		return ""
	}
	return strings.TrimSpace(f.ServerMessage)
}

func (f Failure) IsModeration() bool {
	return f.Category == CategoryModerationInput || f.Category == CategoryModerationReference || f.Category == CategoryModerationOutput
}

func (f Failure) BlocksAutomaticRetry() bool {
	if f.Uncertain {
		return true
	}
	switch f.Category {
	case CategoryThrottled, CategoryConcurrency, CategoryProviderUnavailable, CategoryCancelled, CategoryRequestNotSent:
		return false
	default:
		return true
	}
}

// Manual retry is a deliberate new submission; pre-submission reference upload
// failures never authorize the automatic loop to resend, but allow manual retry.
func (f Failure) BlocksManualRetry() bool {
	if !f.Uncertain && f.Category == CategoryReferenceUploadFailed {
		return false
	}
	return f.BlocksAutomaticRetry()
}

func (e HTTPError) Error() string {
	return ClassifyHTTP(e.StatusCode, e.Status, e.Body).UserMessage()
}

func (e PayloadError) Error() string {
	if strings.TrimSpace(e.message) != "" {
		return e.message
	}
	return ClassifyText(e.raw).UserMessage()
}

func ClassifyHTTP(status int, statusText string, body string) Failure {
	fields := extractProviderFields(body)
	if containsUnsentCopyMarker(firstNonEmpty(fields.Message, body)) {
		// Only the typed transport boundary may attest an unsent request. A
		// provider response cannot grant that proof by echoing our saved copy.
		return normalizeFailure(Failure{Category: CategorySubmissionUncertain, HTTPStatus: status, ProviderCode: sanitizeProviderCode(fields.Code)})
	}
	failure := ClassifyText(body)
	// This boundary handles provider responses, not local filesystem errors.
	if failure.Category == CategoryLocalDiskFull || failure.Category == CategoryLocalCredential {
		failure = Failure{Category: CategoryUnknown}
	}
	failure.HTTPStatus = status
	// Reservation failures also use HTTP 503; only explicit funding rejection identifies caller quota.
	if status == 402 && failure.ProviderCode == "video_reservation_failed" && strings.HasPrefix(failure.ProviderMessage, "insufficient balance for this video request") {
		failure.Category = CategoryQuotaUser
		failure.FromCode = true
		failure.Reason, failure.Action = "", ""
	}
	if failure.Category != CategoryUnknown && !failure.FromCode && ((status != 0 && !trustProviderMessageStatus(status)) || (htmlBodyPattern.MatchString(strings.TrimSpace(body)) && status >= 400)) {
		failure.Category = CategoryUnknown
		failure.Reason = ""
		failure.Action = ""
	}
	if !failure.FromCode && failure.Category == CategoryInvalidParams && status >= 400 && status != http.StatusBadRequest && status != http.StatusConflict && status != http.StatusUnprocessableEntity {
		failure.Category = CategoryUnknown
		failure.Reason = ""
		failure.Action = ""
	}
	if failure.Category == CategoryUnknown && !failure.FromCode {
		if category, ok := categoryFromHTTPStatus(status); ok {
			failure.Category = category
			failure.Reason = ""
			failure.Action = ""
		}
	}
	if status == 413 && failure.Category == CategoryInputTooLarge && !singleFileTooLargePattern.MatchString(body) && (failure.Reason == "" || failure.Reason == "参考素材过大") {
		failure.Reason = "整次请求的数据量超过接口上限"
		failure.Action = "请减少参考素材，或改用可公开访问的素材链接后再提交"
	}
	if status == 524 && (failure.Category == CategoryUnknown || failure.Category == CategoryTimeout || failure.Category == CategoryProviderUnavailable || failure.Category == CategoryMalformedResponse) {
		failure.Category = CategoryTimeout
		failure.Uncertain = true
		failure.Reason = "上游网关响应超时（HTTP 524），请求可能仍在服务端执行"
		failure.Action = "请先到供应商或中转后台核对状态，不要立即重新提交；若频繁超时，请检查中转网关超时或连接保活（keep-alive）配置，确认未出图后再重新生成"
	}
	_ = statusText
	applyTeamBillingReason(&failure, firstNonEmpty(fields.Message, failure.ProviderMessage))
	return normalizeFailure(failure)
}

func applyTeamBillingReason(failure *Failure, rawMessage string) {
	if failure == nil || failure.Uncertain || strings.TrimSpace(failure.ServerMessage) != "" {
		return
	}
	msg := sanitizeProviderText(rawMessage)
	if msg == "" {
		return
	}
	for _, token := range []string{"团队共享余额", "团队消费限额", "团队的消费限额", "个人团队消费限额", "团队成员权限", "团队空间已停用", "团队已停用", "团队空间不存在", "绑定固定团队", "该团队"} {
		if strings.Contains(msg, token) {
			failure.Reason = msg
			failure.Action = "请联系团队管理员或切回个人空间后重试"
			return
		}
	}
}

func classifyHTTPErrorCause(err error) Failure {
	var httpErr HTTPError
	if errors.As(err, &httpErr) {
		failure := ClassifyHTTP(httpErr.StatusCode, httpErr.Status, httpErr.Body)
		return applyLimitScopeCategory(failure, httpErr.StatusCode, httpErr.LimitScope)
	}
	if err == nil {
		return normalizeFailure(Failure{Category: CategoryUnknown})
	}
	return ClassifyText(err.Error())
}

func ClassifyError(err error) Failure {
	if err == nil {
		return normalizeFailure(Failure{Category: CategoryUnknown})
	}
	var unknown SubmissionUnknownError
	if errors.As(err, &unknown) {
		return normalizeFailure(Failure{Category: CategorySubmissionUncertain, Uncertain: true, Retryable: false})
	}
	var managed *beeftv.MediaTaskError
	if errors.As(err, &managed) {
		category := managedFailureCategory(managed)
		uncertain := category == CategorySubmissionUncertain || managed.Pending()
		failure := normalizeFailure(Failure{
			Category: category, Uncertain: uncertain, TaskID: sanitizeDebugID(managed.TaskID),
			ProviderCode:    firstNonEmpty(sanitizeProviderCode(managed.Reason), sanitizeProviderCode(managed.Code)),
			ProviderMessage: DiagnosticSummary(managed.Message),
			RequestID:       sanitizeDebugID(managed.RequestID), Structured: true, FromCode: true,
		})
		// 服务端已给出具体原因时原样使用，不再按正文重猜类目或拼接本地动作。
		// 泛化回退不携带 user_message，保持旧客户端与旧服务端行为不变。
		if message := sanitizeProviderText(managed.UserMessage); message != "" && !uncertain {
			failure.ServerMessage = message
			return normalizeFailure(failure)
		}
		if !uncertain && strings.TrimSpace(managed.Message) != "" && managed.Message != "原视频任务未成功，请查询原任务结果与扣费" {
			textFailure := ClassifyText(managed.Message)
			if textFailure.Category != CategoryUnknown && (category == CategoryAsyncFailed || category == CategoryInvalidParams || category == CategoryUnknown) {
				failure.Category = textFailure.Category
				if textFailure.Reason != "" {
					failure.Reason = textFailure.Reason
				}
				if textFailure.Action != "" {
					failure.Action = textFailure.Action
				}
				failure = normalizeFailure(failure)
			} else if textFailure.Reason != "" && textFailure.Reason != categoryCopies[textFailure.Category].Reason {
				failure.Reason = textFailure.Reason
				if textFailure.Action != "" {
					failure.Action = textFailure.Action
				}
				failure = normalizeFailure(failure)
			}
		}
		if !uncertain {
			applyTeamBillingReason(&failure, managed.Message)
		}
		return failure
	}
	var managedAuth *beeftv.MediaTaskAuthError
	if errors.As(err, &managedAuth) {
		return normalizeFailure(Failure{
			Category:  CategoryAuth,
			Retryable: false,
			RequestID: sanitizeDebugID(managedAuth.RequestID),
			Reason:    managedAuth.Reason(),
			Action:    managedAuth.Action(),
		})
	}
	var protocolPreparation ProtocolPreparationError
	if errors.As(err, &protocolPreparation) {
		return normalizeFailure(Failure{Category: CategoryModelMissing, Reason: protocolPreparation.Error(), Action: "本次请求尚未提交，请检查所选模型的插件是否已安装、启用并支持该生成类型"})
	}
	if errors.Is(err, errUpstreamReadIdle) {
		return normalizeFailure(Failure{Category: CategoryTimeout, Retryable: true, Reason: "模型流式响应长时间无数据返回，已超时中止"})
	}
	if errors.Is(err, context.Canceled) {
		return normalizeFailure(Failure{Category: CategoryCancelled})
	}
	var referenceUpload *ReferenceUploadError
	if errors.As(err, &referenceUpload) {
		if referenceUpload.HTTPStatus == 0 && beeftv.IsCertificateTimeError(referenceUpload.Cause) {
			return certificateTimeFailureFromError(CategoryRequestNotSent)
		}
		if referenceUpload.Meta.Stage != "put" && (referenceUpload.HTTPStatus == 400 || referenceUpload.HTTPStatus == 401 || referenceUpload.HTTPStatus == 402 || referenceUpload.HTTPStatus == 403) {
			failure := ClassifyError(referenceUpload.Cause)
			failure.RequestID = firstNonEmpty(referenceUpload.RequestID, failure.RequestID)
			if referenceUpload.HTTPStatus == 400 && referenceUpload.Meta.Index > 0 {
				itemLabel := referenceMediaLabel(referenceUpload.Meta.Kind, referenceUpload.Meta.Index-1)
				if itemLabel != "" {
					if failure.Reason != "" && !strings.Contains(failure.Reason, itemLabel) && !strings.Contains(failure.Reason, "个参考") && !strings.Contains(failure.Reason, "张参考") && !strings.Contains(failure.Reason, "段参考") {
						failure.Reason = itemLabel + "：" + failure.Reason
					}
					if failure.ProviderMessage != "" && !strings.Contains(failure.ProviderMessage, itemLabel) && !strings.Contains(failure.ProviderMessage, "个参考") && !strings.Contains(failure.ProviderMessage, "张参考") && !strings.Contains(failure.ProviderMessage, "段参考") {
						failure.ProviderMessage = itemLabel + "：" + failure.ProviderMessage
					}
				}
			}
			return failure
		}
		if referenceUpload.Meta.Stage != "put" && referenceUpload.HTTPStatus == http.StatusTooManyRequests {
			reason := "当前参考素材上传过于频繁，" + unsentPreparationMarker
			action := "请稍等片刻后重试"
			isUsageGuard := strings.EqualFold(strings.TrimSpace(referenceUpload.Code), "upload_without_usage_limit")
			var uploadHTTP *beeftv.MediaHTTPError
			if errors.As(referenceUpload.Cause, &uploadHTTP) && strings.EqualFold(strings.TrimSpace(uploadHTTP.TaskError.Code), "upload_without_usage_limit") {
				isUsageGuard = true
			}
			if isUsageGuard {
				reason = "近期上传参考素材较多但未发起生成任务，" + unsentPreparationMarker
				action = "请先使用已上传素材发起生成，或稍后再试"
			}
			failure := normalizeFailure(Failure{
				Category:     CategoryReferenceUploadFailed,
				ProviderCode: "reference_upload_rate_limited",
				Reason:       reason,
				Action:       action,
				HTTPStatus:   referenceUpload.HTTPStatus,
				RequestID:    referenceUpload.RequestID,
			})
			failure.Retryable = false
			return failure
		}
		failure := normalizeFailure(Failure{
			Category:     CategoryReferenceUploadFailed,
			ProviderCode: "reference_preupload_failed",
			Reason:       "参考素材上传失败，" + unsentPreparationMarker,
			Action:       "请检查网络或稍后重试",
			HTTPStatus:   referenceUpload.HTTPStatus,
			RequestID:    referenceUpload.RequestID,
		})
		failure.Retryable = false
		return failure
	}
	var managedHTTP *beeftv.MediaHTTPError
	if errors.As(err, &managedHTTP) {
		failure := classifyHTTPErrorCause(legacyMediaError(err))
		failure = applyLimitScopeCategory(failure, managedHTTP.StatusCode, managedHTTP.LimitScope)
		failure.RequestID = firstNonEmpty(sanitizeDebugID(managedHTTP.RequestID), failure.RequestID)
		return failure
	}
	var notSent RequestNotSentError
	if errors.As(err, &notSent) || beeftv.IsDiscoveryTransportError(err) {
		if beeftv.IsCertificateTimeError(err) {
			return certificateTimeFailureFromError(CategoryRequestNotSent)
		}
		return normalizeFailure(Failure{Category: CategoryRequestNotSent})
	}
	var preparation RequestPreparationError
	if errors.As(err, &preparation) {
		var storage ReferenceStoragePreparationError
		if errors.As(preparation.Cause, &storage) {
			reason := "参考素材上传失败，" + unsentPreparationMarker
			action := "请检查对象存储配置和公开读取权限后重试"
			var safeStorage interface{ SafeStorageFailure() (string, string) }
			if errors.As(storage.Cause, &safeStorage) {
				if safeReason, safeAction := safeStorage.SafeStorageFailure(); strings.TrimSpace(safeReason) != "" {
					reason = strings.TrimSpace(safeReason)
					if strings.TrimSpace(safeAction) != "" {
						action = strings.TrimSpace(safeAction)
					}
				}
			}
			failure := normalizeFailure(Failure{Category: CategoryReferenceUploadFailed, ProviderCode: "reference_media_upload_failed", Reason: reason, Action: action})
			failure.Retryable = false
			return failure
		}
		failure := classifyHTTPErrorCause(preparation.Cause)
		if failure.ProviderCode == "image_reference_upload_failed" {
			failure.Category = CategoryReferenceUploadFailed
			failure.Uncertain = false
			failure.Reason = "参考图片上传失败，" + unsentPreparationMarker
			failure.Action = "请稍后重试"
			failure = normalizeFailure(failure)
			failure.Retryable = false
			return failure
		}
		if beeftv.IsCertificateTimeError(preparation.Cause) {
			return certificateTimeFailureFromError(CategoryRequestNotSent)
		}
		if classified, ok := classifyPreparationCause(preparation.Cause); ok {
			return classified
		}
		return normalizeFailure(Failure{Category: CategoryInputInaccessible, Reason: "本次请求在准备时失败，未发送到模型服务", Action: "请检查参考素材和生成参数后重试"})
	}
	if strings.Contains(err.Error(), unsentPreparationMarker) {
		return normalizeFailure(Failure{Category: CategorySubmissionUncertain})
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return normalizeFailure(Failure{Category: CategoryTimeout, Uncertain: true, Reason: "模型服务响应超时，请求可能仍在执行", Action: "请先查询原任务，不要立即重新提交"})
	}
	var circuit CircuitOpenError
	if errors.As(err, &circuit) {
		return CircuitOpenFailure()
	}
	var decode ResponseDecodeError
	if errors.As(err, &decode) {
		failure := ClassifyError(decode.Err)
		if failure.Category == CategoryUnknown {
			failure = ClassifyText(decode.Error())
		}
		if failure.Category == CategoryUnknown {
			failure.Category = CategoryMalformedResponse
			failure.Reason = ""
			failure.Action = ""
		}
		return normalizeFailure(failure)
	}
	var pending StatePendingError
	if errors.As(err, &pending) {
		failure := classifyHTTPErrorCause(pending.Cause)
		failure.Category = CategorySubmissionUncertain
		failure.Uncertain = true
		failure.TaskID = firstNonEmpty(failure.TaskID, pending.TaskID)
		failure.Reason = ""
		failure.Action = ""
		return normalizeFailure(failure)
	}
	var dns *outbound.DNSResolutionError
	if errors.As(err, &dns) {
		failure := normalizeFailure(Failure{Category: CategoryNetwork, Reason: "模型服务域名解析失败", Action: "请检查网络；已提交的任务请继续查询原任务，不要重新生成"})
		var networkError net.Error
		failure.Retryable = errors.As(dns, &networkError) && (networkError.Timeout() || networkError.Temporary())
		return failure
	}
	var httpErr HTTPError
	if errors.As(err, &httpErr) {
		failure := ClassifyHTTP(httpErr.StatusCode, httpErr.Status, httpErr.Body)
		return applyLimitScopeCategory(failure, httpErr.StatusCode, httpErr.LimitScope)
	}
	var payload PayloadError
	if errors.As(err, &payload) {
		raw := firstNonEmpty(payload.raw, payload.message)
		fields := extractProviderFields(raw)
		if containsUnsentCopyMarker(firstNonEmpty(fields.Message, raw)) || containsUnsentCopyMarker(payload.message) {
			return normalizeFailure(Failure{Category: CategorySubmissionUncertain})
		}
		failure := ClassifyText(raw)
		if payload.message != "" && failure.Category == CategoryUnknown && !failure.Structured {
			return ClassifyText(payload.message)
		}
		return failure
	}
	if beeftv.IsCertificateTimeError(err) {
		return certificateTimeFailureFromError(CategoryNetwork)
	}
	return ClassifyText(err.Error())
}

// managedFailureCategory 把 BeefTV 托管媒体错误合同的 category 映到本地类目。
// 类目只在这里映射；delivery 与未识别值保持既有 unknown 行为。
func managedFailureCategory(managed *beeftv.MediaTaskError) FailureCategory {
	category := FailureCategory(managed.Category)
	switch strings.ToLower(strings.TrimSpace(managed.Category)) {
	case "input":
		category = CategoryInvalidParams
	case "authorization":
		category = CategoryAuth
	case "quota_user":
		category = CategoryQuotaUser
	case "upstream":
		category = CategoryAsyncFailed
	case "rate_limit":
		category = CategoryThrottled
		if fromCode, ok := categoryFromProviderCode(managed.Reason, managed.Code); ok && fromCode == CategoryConcurrency {
			category = CategoryConcurrency
		}
	case "availability":
		category = CategoryProviderUnavailable
	case "unknown":
		if managed.Pending() {
			category = CategorySubmissionUncertain
		} else {
			category = CategoryAsyncFailed
		}
	}
	if _, supported := categoryCopies[category]; !supported {
		return CategoryUnknown
	}
	return category
}

func applyLimitScopeCategory(failure Failure, statusCode int, scope string) Failure {
	if statusCode != http.StatusTooManyRequests || failure.FromCode {
		return failure
	}
	var scopeCat FailureCategory
	switch strings.ToLower(strings.TrimSpace(scope)) {
	case "relay-user", "external-api-concurrency":
		scopeCat = CategoryConcurrency
	case "external-api-ipm", "external-api-rpm":
		scopeCat = CategoryThrottled
	default:
		return failure
	}
	failure.Category = scopeCat
	failure.FromCode = true
	failure.Reason = ""
	failure.Action = ""
	return normalizeFailure(failure)
}

func ClassifyText(raw string) Failure {
	if copy, ok := persistedTaskConstraintCopy(raw); ok {
		requestID, taskID := persistedReferenceIDs(raw)
		return normalizeFailure(Failure{Category: CategoryInvalidParams, Reason: copy.Reason, Action: copy.Action, RequestID: requestID, TaskID: taskID, FromCode: true})
	}
	failure := Failure{Category: CategoryUnknown}
	text := strings.TrimSpace(raw)
	if text == "" {
		return normalizeFailure(failure)
	}
	if f, ok := persistedModerationCopy(text); ok {
		f.RequestID, f.TaskID = persistedReferenceIDs(text)
		return normalizeFailure(f)
	}
	if copy, ok := referenceDurationCopy(text); ok {
		requestID, taskID := persistedReferenceIDs(text)
		return normalizeFailure(Failure{Category: CategoryInvalidParams, Reason: copy.Reason, Action: copy.Action, RequestID: requestID, TaskID: taskID, FromCode: true})
	}
	if copy, ok := referenceMediaConstraintCopy(text); ok {
		requestID, taskID := persistedReferenceIDs(text)
		category := CategoryInvalidParams
		if copy.Action != "" && (strings.Contains(copy.Reason, "过大") || strings.Contains(copy.Action, "压缩")) {
			category = CategoryInputTooLarge
		}
		return normalizeFailure(Failure{Category: category, Reason: copy.Reason, Action: copy.Action, RequestID: requestID, TaskID: taskID, FromCode: true})
	}
	if htmlBodyPattern.MatchString(text) {
		if status := extractExplicitHTTPStatus(text); status != 0 {
			return ClassifyHTTP(status, "", "")
		}
		return normalizeFailure(Failure{Category: CategoryMalformedResponse})
	}
	fields := extractProviderFields(text)
	vodText := text
	if fields.hasStructured() || strings.HasPrefix(text, "{") || strings.HasPrefix(text, "[") {
		vodText = fields.Message
	}
	if copy, ok := vodImageErrorCopy(fields.Code, vodText); ok {
		copy.RequestID, copy.TaskID = sanitizeDebugID(fields.RequestID), sanitizeDebugID(fields.TaskID)
		return normalizeFailure(copy)
	}
	// Inspect only the error message, never JSON request echoes or debug fields.
	databaseMessage := text
	if fields.hasStructured() || strings.HasPrefix(text, "{") || strings.HasPrefix(text, "[") {
		databaseMessage = fields.Message
	}
	if localDatabaseErrorPattern.MatchString(databaseMessage) {
		return normalizeFailure(Failure{Category: CategoryLocalStorage, FromCode: true, RequestID: sanitizeDebugID(fields.RequestID), TaskID: sanitizeDebugID(fields.TaskID)})
	}
	if isLocalDiskFullMessage(databaseMessage) {
		return normalizeFailure(Failure{Category: CategoryLocalDiskFull, FromCode: true})
	}
	if fields.hasStructured() {
		if strings.Contains(fields.Message, "暂无可用渠道") || strings.Contains(fields.Message, "无可用渠道") {
			return normalizeFailure(Failure{Category: CategoryProviderUnavailable, Structured: true, ProviderCode: sanitizeProviderCode(fields.Code), ProviderMessage: sanitizeProviderText(fields.Message), RequestID: fields.RequestID})
		}
		if strings.EqualFold(fields.Code, "invalid_reference_audio") {
			copy, _ := referenceAudioCopy(fields.Message, true)
			return normalizeFailure(Failure{Category: CategoryInvalidParams, Reason: copy.Reason, Action: copy.Action, RequestID: fields.RequestID, TaskID: fields.TaskID, ProviderCode: fields.Code, Structured: true, FromCode: true})
		}
		if copy, ok := referenceDurationCopy(fields.Message); ok {
			return normalizeFailure(Failure{Category: CategoryInvalidParams, Reason: copy.Reason, Action: copy.Action, RequestID: fields.RequestID, TaskID: fields.TaskID, ProviderCode: sanitizeProviderCode(fields.Code), Structured: true, FromCode: true})
		}
		failure.Structured = true
		failure.ProviderCode = sanitizeProviderCode(fields.Code)
		failure.ProviderMessage = sanitizeProviderText(fields.Message)
		failure.Param = sanitizeProviderCode(fields.Param)
		failure.RequestID = sanitizeDebugID(fields.RequestID)
		failure.TaskID = sanitizeDebugID(fields.TaskID)
		if category, ok := categoryFromProviderCode(fields.Code, fields.Type, fields.Status); ok {
			failure.Category = category
			_, codeKnown := categoryFromProviderCode(fields.Code)
			_, statusKnown := categoryFromProviderCode(fields.Status)
			codeOrStatusAuthoritative := (codeKnown && !nonAuthoritativeInvalidParamsCode(fields.Code)) || (statusKnown && !nonAuthoritativeInvalidParamsCode(fields.Status))
			failure.FromCode = codeOrStatusAuthoritative || !genericProviderCode(fields.Type)
			refineInvalidParams(&failure, fields)
			specializeModeration(&failure, fields)
			specializeThinkingToolChoice(&failure, fields)
			specializeDurationRange(&failure, fields)
			specializeMediaConstraints(&failure, fields)
			if failure.Category != CategoryInvalidParams || failure.Reason != "" {
				failure.FromCode = true
			} else if !failure.FromCode && applyTerminalMessageCategory(&failure, fields.Message) {
				// Non-authoritative wrapper keeps FromCode=false so untrusted HTTP statuses (e.g. 503/403) still win.
			} else if copy, ok := userFacingChineseCopy(fields.Message); ok {
				failure.Reason, failure.Action = copy.Reason, copy.Action
			}
			return normalizeFailure(failure)
		}
		if category, ok := categoryFromProviderMessage(fields.Message + " " + fields.Type + " " + fields.Status); ok {
			failure.Category = category
			specializeModeration(&failure, fields)
			specializeThinkingToolChoice(&failure, fields)
			specializeDurationRange(&failure, fields)
			specializeMediaConstraints(&failure, fields)
			if failure.Reason != "" {
				failure.FromCode = true
			} else if failure.Category == CategoryInvalidParams {
				if copy, ok := userFacingChineseCopy(fields.Message); ok {
					failure.Reason, failure.Action = copy.Reason, copy.Action
				}
			}
			return normalizeFailure(failure)
		}
		if !applyTerminalMessageCategory(&failure, fields.Message) {
			if copy, ok := userFacingChineseCopy(fields.Message); ok && isActionableParameterCopy(copy) {
				failure.Category = CategoryInvalidParams
				failure.Reason, failure.Action = copy.Reason, copy.Action
			}
		}
		// JSON request echoes and debug fields are never classification input.
		return normalizeFailure(failure)
	}
	if strings.HasPrefix(text, "{") || strings.HasPrefix(text, "[") {
		failure.Structured = true
		return normalizeFailure(failure)
	}
	if copy, ok := outboundPolicyCopy(text); ok {
		requestID, taskID := persistedReferenceIDs(text)
		return normalizeFailure(Failure{Category: CategoryNetwork, Reason: copy.Reason, Action: copy.Action,
			Structured: true, RequestID: requestID, TaskID: taskID, HTTPStatus: extractExplicitHTTPStatus(text)})
	}
	if certFailure, ok := persistedCertificateTimeFailure(text); ok {
		return certFailure
	}
	if matched := matchPersistedCategory(text); matched != CategoryUnknown {
		failure.Category = matched
		failure.FromCode = true
		failure.RequestID, failure.TaskID = persistedReferenceIDs(text)
		if matched == CategoryTimeout || matched == CategoryDownloadFailed || matched == CategorySubmissionUncertain {
			failure.Uncertain = true
		}
		return normalizeFailure(failure)
	}
	if isMalformedText(text) {
		failure.Category = CategoryMalformedResponse
		return normalizeFailure(failure)
	}
	if category, ok := categoryFromProviderMessage(text); ok {
		failure.Category = category
		failure.Structured = true
		if copy, ok := taskConstraintCopy(text); ok {
			failure.Reason, failure.Action = copy.Reason, copy.Action
		}
		specializeModeration(&failure, extractedFields{Message: text})
		specializeThinkingToolChoice(&failure, extractedFields{Message: text})
		specializeDurationRange(&failure, extractedFields{Message: text})
		specializeMediaConstraints(&failure, extractedFields{Message: text})
		if failure.Reason != "" {
			failure.FromCode = true
		}
		if status := extractExplicitHTTPStatus(text); status != 0 {
			failure.HTTPStatus = status
		}
		return normalizeFailure(failure)
	}
	if beeftv.IsCertificateTimeText(text) {
		return certificateTimeFailureFromError(CategoryNetwork)
	}
	if isNetworkText(text) {
		failure.Category = CategoryNetwork
		return normalizeFailure(failure)
	}
	if isDownloadText(text) {
		failure.Category = CategoryDownloadFailed
		failure.Uncertain = true
		return normalizeFailure(failure)
	}
	if isCancelledText(text) {
		failure.Category = CategoryCancelled
		return normalizeFailure(failure)
	}
	if isResultsMissingText(text) {
		failure.Category = CategoryResultsMissing
		return normalizeFailure(failure)
	}
	if status := extractExplicitHTTPStatus(text); status != 0 {
		return ClassifyHTTP(status, "", "")
	}
	if looksLikeUserFacingChinese(text) {
		reqID, taskID := persistedReferenceIDs(text)
		failure.RequestID = firstNonEmpty(failure.RequestID, reqID)
		failure.TaskID = firstNonEmpty(failure.TaskID, taskID)
		bodyWithoutDebug := strings.SplitN(text, "。排查编号：", 2)[0]
		if persistedReferenceItemPrefix.MatchString(bodyWithoutDebug) {
			failure.Category = CategoryInvalidParams
			failure.FromCode = true
		}
		if copy, ok := userFacingChineseCopy(bodyWithoutDebug); ok {
			failure.Reason, failure.Action = copy.Reason, copy.Action
			if failure.Category == CategoryUnknown && isActionableParameterCopy(copy) {
				failure.Category = CategoryInvalidParams
			}
		} else {
			failure.Reason = sanitizeProviderText(bodyWithoutDebug)
			failure.Action = ""
		}
	}
	return normalizeFailure(failure)
}

func ClassifyAppError(status int, code int, reason string, message string) Failure {
	failure := ClassifyHTTP(status, "", firstNonEmpty(message, reason))
	if !failure.Structured && !failure.FromCode {
		category, matched := categoryFromProviderCode(reason)
		switch code {
		case 40301:
			category, matched = CategoryQuotaUnknown, true
		case 42901:
			category, matched = CategoryThrottled, true
		}
		if matched {
			failure.Category = category
			failure.FromCode = true
			failure.Reason, failure.Action = "", ""
		}
	}
	return normalizeFailure(failure)
}

func trustProviderMessageStatus(status int) bool {
	if status >= 200 && status < 300 {
		return true
	}
	switch status {
	case http.StatusBadRequest, http.StatusPaymentRequired, http.StatusConflict, http.StatusRequestEntityTooLarge, http.StatusUnprocessableEntity, http.StatusTooManyRequests, 451:
		return true
	}
	return false
}

func categoryFromHTTPStatus(status int) (FailureCategory, bool) {
	switch status {
	case http.StatusUnauthorized:
		return CategoryAuth, true
	case http.StatusForbidden:
		return CategoryPermission, true
	case http.StatusPaymentRequired:
		return CategoryQuotaUnknown, true
	case http.StatusNotFound, http.StatusMethodNotAllowed, http.StatusNotImplemented:
		return CategoryModelMissing, true
	case http.StatusRequestTimeout, http.StatusGatewayTimeout, 524:
		return CategoryTimeout, true
	case http.StatusConflict:
		return CategoryInvalidParams, true
	case http.StatusRequestEntityTooLarge:
		return CategoryInputTooLarge, true
	case http.StatusUnprocessableEntity, http.StatusBadRequest:
		return CategoryInvalidParams, true
	case http.StatusTooManyRequests:
		return CategoryThrottled, true
	case http.StatusInternalServerError, http.StatusBadGateway, http.StatusServiceUnavailable:
		return CategoryProviderUnavailable, true
	}
	if status >= 500 {
		return CategoryProviderUnavailable, true
	}
	return CategoryUnknown, status != 0
}

func normalizeFailure(failure Failure) Failure {
	if failure.Category == "" {
		failure.Category = CategoryUnknown
	}
	if failure.IsModeration() {
		failure.Retryable = false
	}
	if failure.Category == CategorySubmissionUncertain {
		failure.Uncertain = true
	}
	applyRetryable(&failure)
	if message := failure.serverMessage(); message != "" {
		failure.Reason, failure.Action = message, ""
		return failure
	}
	reason, action := failure.displayCopy()
	failure.Reason = reason
	failure.Action = action
	return failure
}

func classifyPreparationCause(cause error) (Failure, bool) {
	var userPrep PreparationUserError
	if errors.As(cause, &userPrep) && strings.TrimSpace(userPrep.Reason) != "" {
		category := userPrep.Category
		if category == "" {
			category = CategoryInputInaccessible
		}
		failure := normalizeFailure(Failure{Category: category, Reason: userPrep.Reason, Action: userPrep.Action})
		failure.Uncertain = false
		failure.Retryable = false
		return failure, true
	}
	var manifestValidation protocol.ValidationError
	if errors.As(cause, &manifestValidation) && strings.TrimSpace(manifestValidation.Message) != "" {
		failure := normalizeFailure(Failure{Category: CategoryInvalidParams, Reason: strings.TrimSpace(manifestValidation.Message)})
		failure.Uncertain = false
		failure.Retryable = false
		return failure, true
	}
	var appErr *kernel.AppError
	if errors.As(cause, &appErr) && strings.TrimSpace(appErr.Message) != "" {
		var category FailureCategory
		switch appErr.Status {
		case http.StatusUnauthorized, http.StatusForbidden:
			category = CategoryAuth
		case http.StatusRequestEntityTooLarge:
			category = CategoryInputTooLarge
		case http.StatusBadRequest, http.StatusUnprocessableEntity:
			category = CategoryInvalidParams
		case http.StatusNotFound:
			category = CategoryInputInaccessible
		default:
			// Do not flatten 5xx internal/config errors into user input_inaccessible.
			return Failure{}, false
		}
		failure := normalizeFailure(Failure{Category: category, Reason: strings.TrimSpace(appErr.Message)})
		failure.Uncertain = false
		failure.Retryable = false
		return failure, true
	}
	switch {
	case errors.Is(cause, mediatools.ErrToolUnavailable):
		failure := normalizeFailure(Failure{Category: CategoryInputInaccessible, Reason: "视频处理工具不可用", Action: "请重新安装官方安装包后重试"})
		failure.Uncertain, failure.Retryable = false, false
		return failure, true
	case errors.Is(cause, mediatools.ErrInvalidMedia):
		failure := normalizeFailure(Failure{Category: CategoryInputInaccessible, Reason: "无法检查媒体文件", Action: "请确认素材完整且格式受支持后重试"})
		failure.Uncertain, failure.Retryable = false, false
		return failure, true
	case errors.Is(cause, mediatools.ErrMediaProcessFailed):
		failure := normalizeFailure(Failure{Category: CategoryInputInaccessible, Reason: "本地媒体处理失败", Action: "请确认素材完整后重试"})
		failure.Uncertain, failure.Retryable = false, false
		return failure, true
	default:
		return Failure{}, false
	}
}
