package task

import (
	"regexp"
	"strings"

	"qisitv/backend/internal/model"
)

// Outcome 是只读投影，不持有状态，也不授权任何提交。
type Outcome = model.TaskOutcome

const (
	RecoveryNoResult      = "no_result"
	RecoveryUnrecoverable = "unrecoverable"

	ReasonNotCharged                 = "not_charged"
	ReasonSettlementPending          = "settlement_pending"
	ReasonChargedResultUnrecoverable = "charged_result_unrecoverable"
	ReasonCancelledResultUnconfirmed = "cancelled_result_unconfirmed"
)

// OutcomeFacts 来自持久化证据。读失败必须显式标记，不能当成没有证据。
// RequestNotSent 由写入任务阶段的一方给出，投影不读界面显示的阶段文字。
type OutcomeFacts struct {
	Unreadable            bool
	DispatchState         string
	HasImageReceipt       bool
	ImageResponseAccepted bool
	SafeImageReplay       bool
	RequestNotSent        bool
}

func ComputeOutcome(task model.Task, resultState string, facts OutcomeFacts) Outcome {
	out := func(phase, regenerate, reason string) Outcome {
		return Outcome{Phase: phase, Regenerate: regenerate, Reason: reason}
	}
	if task.Status == model.TaskStatusQueued || task.Status == model.TaskStatusRunning {
		return out("running", "blocked", "task_running")
	}
	if task.Status == model.TaskStatusSucceeded {
		if resultState == ResultStateReady {
			return out("ready", "allowed", "result_ready")
		}
		if resultState == ResultStateFailedPermanent {
			return out("failed", "confirm", "result_unrecoverable")
		}
		if resultState == ResultStatePendingMaterialization || resultState == ResultStateMaterializing {
			return out("fetching", "blocked", "result_fetching")
		}
		return out("retrievable", "blocked", "delivery_pending")
	}
	if facts.Unreadable {
		return out("retrievable", "blocked", "evidence_unavailable")
	}
	if outcome, ok := computeProviderSettlementOutcome(task); ok {
		return outcome
	}
	notSubmitted := provablyNotSubmitted(task, facts)
	regenerate := "confirm"
	if task.Type == model.TaskTypeDepthCapture || notSubmitted {
		regenerate = "allowed"
	}
	// 只读结构化上游错误码；不从 Error 文案重新推断审核或计费。
	// 审核失败不代表没扣钱，改提示词后可以重新生成，但要先确认。
	if d := task.FailureDiagnostics; d != nil && isInputRejectedCode(d.ProviderCode) {
		return out("failed", "confirm", "input_rejected")
	}
	if task.RecoveryOutcome != nil {
		switch *task.RecoveryOutcome {
		case RecoveryUnrecoverable:
			return out("failed", "confirm", "result_unrecoverable")
		case RecoveryNoResult:
			return out("failed", regenerate, "no_result")
		}
	}
	pendingImage := hasUnconfirmedImageSubmission(task, facts)
	pendingProvider := !pendingImage && hasUnconfirmedProviderSubmission(task, facts)
	if pendingImage || pendingProvider {
		if task.Status == model.TaskStatusCancelled {
			// Cancellation stops local execution and is excluded from automatic/manual recovery.
			// Exit active polling without locking the node permanently; require explicit confirmation.
			return out("failed", "confirm", ReasonCancelledResultUnconfirmed)
		}
		if pendingImage {
			return out("retrievable", "blocked", "image_recovery_pending")
		}
		return out("retrievable", "blocked", "provider_result_pending")
	}
	if notSubmitted {
		return out("failed", "allowed", ReasonNotCharged)
	}
	return out("failed", regenerate, "task_failed")
}

func hasUnconfirmedImageSubmission(task model.Task, facts OutcomeFacts) bool {
	if task.Type != "canvas_image" || task.IsUpscale() {
		return false
	}
	pendingImageReceipt := facts.HasImageReceipt && facts.DispatchState != "rejected_no_job" && facts.DispatchState != "not_sent"
	return pendingImageReceipt || facts.ImageResponseAccepted || facts.SafeImageReplay ||
		facts.DispatchState == "accepted" || facts.DispatchState == "submission_unknown" ||
		task.Stage == "submission_unknown" || task.Stage == model.TaskStageRecoveryStopped
}

func hasUnconfirmedProviderSubmission(task model.Task, facts OutcomeFacts) bool {
	if task.ProviderRequestID != "" {
		return true
	}
	isAsyncMedia := task.Type == "canvas_video" || task.Type == "canvas_audio" || strings.HasPrefix(task.Type, "video_") || task.IsUpscale()
	return isAsyncMedia && (facts.DispatchState == "accepted" || facts.DispatchState == "submission_unknown" ||
		task.Stage == "submission_unknown" || task.Stage == model.TaskStageRecoveryStopped)
}

// RegenerableFailure 是后端唯一的「失败后能在原节点重新生成」读法。
// 进行中、可取回、正在核对扣费和已出结果的任务都继续占住节点。
func RegenerableFailure(outcome Outcome) bool {
	return outcome.Phase == "failed" && (outcome.Regenerate == "allowed" || outcome.Regenerate == "confirm")
}

// provablyNotSubmitted 只在持久证据能证明上游没有接到请求时成立。
func provablyNotSubmitted(task model.Task, facts OutcomeFacts) bool {
	if facts.ImageResponseAccepted || task.ProviderRequestID != "" {
		return false
	}
	switch facts.DispatchState {
	case "not_sent", "rejected_no_job":
		return true
	case "accepted", "submission_unknown":
		return false
	}
	if facts.RequestNotSent {
		return true
	}
	return task.ErrorCode == "reference_upload_failed" && task.Stage != "submission_unknown" && task.Stage != model.TaskStageRecoveryStopped && !facts.HasImageReceipt
}

var arkPolicyRejectedCodePattern = regexp.MustCompile(
	`^(?:input|output)(?:text|image|video|audio|media)(?:sensitivecontentdetected|riskdetection|copyrightrestricted|sensitivecontent)`,
)

var inputRejectedExactCodes = map[string]struct{}{
	"content_policy_violation": {},
	"content_moderation":       {},
	"moderation_input":         {},
	"moderation_reference":     {},
	"moderation_output":        {},
	"sensitive_words_detected": {},
	"invalid_params":           {},
	"context_too_long":         {},
	"input_inaccessible":       {},
	"input_too_large":          {},
	"invalid_video_parameters": {},
	"invalid_reference_image":  {},
	"invalid_reference_video":  {},
	"invalid_reference_audio":  {},
	"vod_image_invalid_params": {},
	"vod_image_invalid_media":  {},
}

func isInputRejectedCode(code string) bool {
	trimmed := strings.TrimSpace(code)
	if trimmed == "" {
		return false
	}
	if strings.HasPrefix(trimmed, "SAFETY.INPUT.") {
		return true
	}
	lower := strings.ToLower(trimmed)
	if _, ok := inputRejectedExactCodes[lower]; ok {
		return true
	}
	return arkPolicyRejectedCodePattern.MatchString(lower)
}

func computeProviderSettlementOutcome(task model.Task) (Outcome, bool) {
	deadline := strings.TrimSpace(task.ProviderReconcileDeadline())
	terminalRecovery := task.RecoveryOutcome != nil && (*task.RecoveryOutcome == RecoveryNoResult || *task.RecoveryOutcome == RecoveryUnrecoverable)
	usageState := strings.ToLower(strings.TrimSpace(task.ProviderUsageState()))
	billingState := strings.ToLower(strings.TrimSpace(task.ProviderBillingState()))

	if usageState == "completed" {
		if terminalRecovery || task.Status == model.TaskStatusCancelled {
			return Outcome{Phase: "failed", Regenerate: "confirm", Reason: ReasonChargedResultUnrecoverable}, true
		}
		return Outcome{Phase: "retrievable", Regenerate: "blocked", Reason: "provider_result_pending"}, true
	}
	if usageState == "failed" && !task.MediaSettlementPending() {
		return Outcome{Phase: "failed", Regenerate: "allowed", Reason: providerRefundedFailureReason(task)}, true
	}
	if billingState == "settled" && usageState != "failed" {
		if terminalRecovery || task.Status == model.TaskStatusCancelled {
			return Outcome{Phase: "failed", Regenerate: "confirm", Reason: ReasonChargedResultUnrecoverable}, true
		}
		return Outcome{Phase: "retrievable", Regenerate: "blocked", Reason: "image_recovery_pending"}, true
	}
	if task.MediaSettlementPending() {
		return Outcome{Phase: "failed", Regenerate: "blocked", Reason: ReasonSettlementPending, ReconcileDeadline: deadline}, true
	}
	if billingState == "refunded" {
		return Outcome{Phase: "failed", Regenerate: "allowed", Reason: providerRefundedFailureReason(task)}, true
	}

	return Outcome{}, false
}

func providerRefundedFailureReason(task model.Task) string {
	if d := task.FailureDiagnostics; d != nil && isInputRejectedCode(d.ProviderCode) {
		return "input_rejected"
	}
	if task.RecoveryOutcome != nil {
		switch *task.RecoveryOutcome {
		case RecoveryNoResult:
			return "no_result"
		case RecoveryUnrecoverable:
			return "result_unrecoverable"
		}
	}
	return "task_failed"
}
