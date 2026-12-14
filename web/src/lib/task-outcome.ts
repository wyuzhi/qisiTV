export type TaskOutcomePhase = "running" | "fetching" | "ready" | "retrievable" | "failed";

export type TaskOutcomeRegenerate = "allowed" | "confirm" | "blocked";

export type TaskOutcome = {
    phase: TaskOutcomePhase;
    regenerate: TaskOutcomeRegenerate;
    reason: string;
    reconcileDeadline?: string;
};

export type TaskOutcomeCopy = {
    badge: string;
    reason: string;
    action: string;
    message: string;
    confirmTitle?: string;
    confirmContent?: string;
};

export type TaskOutcomeSource = {
    id?: string;
    provider?: string;
    officialStatus?: string;
    outcome?: TaskOutcome | null;
    type?: string;
    status?: string;
    resultState?: string;
    stage?: string;
    errorCode?: string;
    error?: string;
    providerRequestId?: string;
    outputs?: Array<{
        materializedAssetId?: string;
        materializationErrorCode?: string;
    }>;
};

export type CanvasNodeOutcomeMetadata = {
    taskOutcome?: TaskOutcome | null;
    taskId?: string;
    taskProvider?: string;
    taskOfficialStatus?: string;
    taskType?: string;
    taskClientOperationId?: string;
    generationSubmissionState?: string;
    taskStatus?: string;
    taskStage?: string;
    taskProviderRequestId?: string;
    providerRequestId?: string;
    taskProviderCancelStatus?: string;
    status?: string;
    content?: string;
    storageKey?: string;
    generationErrorCode?: string;
    errorDetails?: string;
    batchRootId?: string;
    batchChildIds?: string[];
    generatedFromNodeId?: string;
};

const VALID_PHASES = new Set<TaskOutcomePhase>(["running", "fetching", "ready", "retrievable", "failed"]);
const VALID_REGENERATE = new Set<TaskOutcomeRegenerate>(["allowed", "confirm", "blocked"]);
const RECONCILING_OUTCOME_REASONS = new Set(["settlement_pending", "billing_pending", "reconcile_pending"]);

export function runningTaskOutcome(): TaskOutcome {
    return { phase: "running", regenerate: "blocked", reason: "task_running" };
}

export function fetchingTaskOutcome(): TaskOutcome {
    return { phase: "fetching", regenerate: "blocked", reason: "result_fetching" };
}

export function readyTaskOutcome(): TaskOutcome {
    return { phase: "ready", regenerate: "allowed", reason: "result_ready" };
}

export function deliveryPendingTaskOutcome(): TaskOutcome {
    return { phase: "retrievable", regenerate: "blocked", reason: "delivery_pending" };
}

export function providerTerminalFailureTaskOutcome(): TaskOutcome {
    return { phase: "failed", regenerate: "confirm", reason: "provider_terminal_failure" };
}

export function submissionUnknownTaskOutcome(): TaskOutcome {
    return { phase: "retrievable", regenerate: "blocked", reason: "submission_unknown" };
}

export function cancelledResultUnconfirmedTaskOutcome(): TaskOutcome {
    return { phase: "failed", regenerate: "confirm", reason: "cancelled_result_unconfirmed" };
}

export function notChargedTaskOutcome(): TaskOutcome {
    return { phase: "failed", regenerate: "allowed", reason: "not_charged" };
}

export function resultTargetUnavailableTaskOutcome(): TaskOutcome {
    return { phase: "failed", regenerate: "blocked", reason: "result_target_unavailable" };
}

export function isTaskOutcomeReconciling(outcome?: TaskOutcome | null): boolean {
    if (!outcome || outcome.phase !== "failed" || outcome.regenerate !== "blocked") return false;
    return RECONCILING_OUTCOME_REASONS.has(outcome.reason);
}

export function isTaskOutcomeSubmissionUncertain(outcome?: TaskOutcome | null): boolean {
    if (!outcome) return false;
    if (outcome.phase === "retrievable") return outcome.reason !== "delivery_pending";
    return isTaskOutcomeReconciling(outcome);
}

const LEGACY_RETRIEVABLE_ERROR_CODES = new Set([
    "canvas_conflict",
    "download_failed",
    "result_apply_failed",
    "delivery_failed",
    "submission_uncertain",
    "results_missing",
]);

const LEGACY_PERMANENT_MATERIALIZATION_ERROR_CODES = new Set([
    "resource_foreign",
    "asset_foreign",
    "unsupported_result_shape",
]);

const LEGACY_INPUT_REJECTED_ERROR_CODES = new Set([
    "moderation_input",
    "moderation_reference",
    "moderation_output",
    "invalid_params",
    "context_too_long",
    "input_inaccessible",
    "input_too_large",
    "content_policy_violation",
    "sensitive_words_detected",
]);

export function isTaskOutcomePhase(value: unknown): value is TaskOutcomePhase {
    return typeof value === "string" && VALID_PHASES.has(value as TaskOutcomePhase);
}

export function isTaskOutcomeRegenerate(value: unknown): value is TaskOutcomeRegenerate {
    return typeof value === "string" && VALID_REGENERATE.has(value as TaskOutcomeRegenerate);
}

export function normalizeTaskOutcome(value: unknown): TaskOutcome | undefined {
    if (!value || typeof value !== "object") return undefined;
    const candidate = value as Record<string, unknown>;
    if (!isTaskOutcomePhase(candidate.phase) || !isTaskOutcomeRegenerate(candidate.regenerate)) {
        return undefined;
    }
    const reason = typeof candidate.reason === "string" && candidate.reason.trim() ? candidate.reason.trim() : defaultReasonForPhase(candidate.phase);
    const reconcileDeadline = typeof candidate.reconcileDeadline === "string" && candidate.reconcileDeadline.trim() ? candidate.reconcileDeadline.trim() : undefined;
    return reconcileDeadline
        ? { phase: candidate.phase, regenerate: candidate.regenerate, reason, reconcileDeadline }
        : { phase: candidate.phase, regenerate: candidate.regenerate, reason };
}

function defaultReasonForPhase(phase: TaskOutcomePhase): string {
    switch (phase) {
        case "running":
            return "task_running";
        case "fetching":
            return "result_fetching";
        case "ready":
            return "result_ready";
        case "retrievable":
            return "delivery_pending";
        case "failed":
            return "task_failed";
    }
}

/** Only a terminal response to the original browser task can supersede its old pending receipt. */
function browserTerminalFailure(id: string | undefined, provider: string | undefined, status: string | undefined, stage: string | undefined, official: string | undefined, saved: TaskOutcome | undefined, hasMedia: boolean): TaskOutcome | undefined {
    if (hasMedia || !id?.startsWith("browser-") || provider !== "likeai" || status !== "failed" || stage !== "failed" || official !== "failed") return undefined;
    if (saved && saved.reason !== "provider_result_pending") return undefined;
    return { phase: "failed", regenerate: "confirm", reason: "provider_terminal_failure" };
}

export function browserNodeTerminalFailure(metadata?: CanvasNodeOutcomeMetadata | null) {
    return metadata && browserTerminalFailure(metadata.taskId, metadata.taskProvider, metadata.taskStatus, metadata.taskStage, metadata.taskOfficialStatus, normalizeTaskOutcome(metadata.taskOutcome), Boolean(metadata.content || metadata.storageKey)) || undefined;
}

type LegacyTerminalOutcomeInput = {
    status: string;
    stage: string;
    errorCode: string;
    providerRequestId: string;
    taskType: string;
};

function readLegacyTerminalOutcome({ status, stage, errorCode, providerRequestId, taskType }: LegacyTerminalOutcomeInput): TaskOutcome {
    const isDepthCapture = taskType === "depth_capture";
    if (errorCode === "result_target_unavailable") {
        return resultTargetUnavailableTaskOutcome();
    }
    if (stage === "submission_unknown" || stage === "recovery_stopped") {
        if (isDepthCapture && !providerRequestId) {
            return { phase: "failed", regenerate: "allowed", reason: "task_failed" };
        }
        return status === "cancelled"
            ? cancelledResultUnconfirmedTaskOutcome()
            : providerRequestId
              ? { phase: "retrievable", regenerate: "blocked", reason: "provider_result_pending" }
              : submissionUnknownTaskOutcome();
    }
    if (stage === "delivery_paused" || stage === "delivery_timed_out" || LEGACY_RETRIEVABLE_ERROR_CODES.has(errorCode)) {
        if (isDepthCapture && !providerRequestId && (status === "cancelled" || errorCode === "submission_uncertain")) {
            return { phase: "failed", regenerate: "allowed", reason: "task_failed" };
        }
        return status === "cancelled" ? cancelledResultUnconfirmedTaskOutcome() : deliveryPendingTaskOutcome();
    }
    if (LEGACY_INPUT_REJECTED_ERROR_CODES.has(errorCode)) {
        return { phase: "failed", regenerate: "confirm", reason: "input_rejected" };
    }
    // 与后端 ComputeOutcome 一致：已有上游任务号的失败任务先免费查询原任务；已取消任务不再自动取回，需核对确认后再重生成。
    if (providerRequestId) {
        if (status === "cancelled") {
            return cancelledResultUnconfirmedTaskOutcome();
        }
        if (status === "failed" || status === "") {
            return { phase: "retrievable", regenerate: "blocked", reason: "provider_result_pending" };
        }
    }
    if (errorCode === "request_not_sent" || stage === "request_not_sent") {
        return notChargedTaskOutcome();
    }
    if (isDepthCapture) {
        return { phase: "failed", regenerate: "allowed", reason: "task_failed" };
    }
    // 与后端 ComputeOutcome 一致：已持久化失败/取消/text_replay 任务在无明确未发出证据时默认要求确认重生成。
    if (status === "failed" || status === "cancelled" || status === "text_replay") {
        return { phase: "failed", regenerate: "confirm", reason: "task_failed" };
    }
    return { phase: "failed", regenerate: "allowed", reason: "task_failed" };
}

/**
 * 读取任务的 `outcome`。
 * 一旦 `outcome` 存在，完全以 `outcome` 为准，绝不参考 `status`、`stage`、`errorCode` 或错误文案。
 * 仅在历史数据尚未携带 `outcome` 时提供最小回退。
 */
export function readTaskOutcome(source?: TaskOutcome | TaskOutcomeSource | null): TaskOutcome | undefined {
    if (!source) return undefined;
    const direct = normalizeTaskOutcome(source);
    if (direct) return direct;
    const record = source as TaskOutcomeSource;
    const embedded = normalizeTaskOutcome(record.outcome);
    const terminal = browserTerminalFailure(record.id, record.provider, record.status, record.stage, record.officialStatus, embedded, Boolean(record.outputs?.length));
    if (terminal) return terminal;
    if (embedded) return embedded;

    const taskType = typeof record.type === "string" ? record.type.trim() : "";
    const status = typeof record.status === "string" ? record.status.trim() : "";
    const stage = typeof record.stage === "string" ? record.stage.trim() : "";
    const errorCode = typeof record.errorCode === "string" ? record.errorCode.trim() : "";
    const providerRequestId = typeof record.providerRequestId === "string" ? record.providerRequestId.trim() : "";

    if (status === "queued" || status === "running") {
        if (stage === "正在取回生成结果") {
            return fetchingTaskOutcome();
        }
        return runningTaskOutcome();
    }
    if (status === "succeeded") {
        const resultState = typeof record.resultState === "string" ? record.resultState.trim() : "";
        const outputs = Array.isArray(record.outputs) ? record.outputs : [];
        const allMaterialized = outputs.length > 0 && outputs.every((item) => Boolean(item?.materializedAssetId?.trim()));
        const hasPermanentFailure = outputs.some(
            (item) =>
                !item?.materializedAssetId?.trim() &&
                Boolean(item?.materializationErrorCode && LEGACY_PERMANENT_MATERIALIZATION_ERROR_CODES.has(item.materializationErrorCode)),
        );
        const allDeleted =
            outputs.length > 0 &&
            outputs.every((item) => !item?.materializedAssetId?.trim() && item?.materializationErrorCode === "asset_deleted");
        if (resultState === "FAILED_PERMANENT" || hasPermanentFailure || allDeleted) {
            return { phase: "failed", regenerate: "confirm", reason: "result_unrecoverable" };
        }
        const pausedOutput = outputs.some((item) => item?.materializationErrorCode === "delivery_paused" || item?.materializationErrorCode === "delivery_timed_out");
        if (!allMaterialized && (stage === "delivery_paused" || stage === "delivery_timed_out" || stage === "download_pending" || pausedOutput)) {
            return deliveryPendingTaskOutcome();
        }
        return readyTaskOutcome();
    }
    if (status === "failed" || status === "cancelled" || status === "text_replay" || errorCode || record.error) {
        return readLegacyTerminalOutcome({
            status: status || "failed",
            stage,
            errorCode,
            providerRequestId,
            taskType,
        });
    }
    return undefined;
}

/**
 * 读取画布节点的 `taskOutcome`。
 * 一旦 `metadata.taskOutcome` 存在，完全以 `taskOutcome` 为准，绝不参考 `taskStatus`、`taskStage`、`generationErrorCode` 或错误文案。
 * 仅在首次向后端查询前的遗留节点缺少 `taskOutcome` 时提供最小回退。
 */
export function readNodeTaskOutcome(metadata?: CanvasNodeOutcomeMetadata | null): TaskOutcome | undefined {
    if (!metadata) return undefined;
    const terminal = browserNodeTerminalFailure(metadata);
    if (terminal) return terminal;
    const explicit = normalizeTaskOutcome(metadata.taskOutcome);
    if (explicit) return explicit;

    const taskType = typeof metadata.taskType === "string" ? metadata.taskType.trim() : "";
    const taskStatus = typeof metadata.taskStatus === "string" ? metadata.taskStatus.trim() : "";
    const taskStage = typeof metadata.taskStage === "string" ? metadata.taskStage.trim() : "";
    const errorCode = typeof metadata.generationErrorCode === "string" ? metadata.generationErrorCode.trim() : "";
    const providerRequestId =
        (typeof metadata.taskProviderRequestId === "string" && metadata.taskProviderRequestId.trim()) ||
        (typeof metadata.providerRequestId === "string" && metadata.providerRequestId.trim()) ||
        "";

    if (metadata.generationSubmissionState === "unknown" || taskStage === "submission_unknown" || taskStage === "recovery_stopped") {
        if (taskType === "depth_capture" && !providerRequestId) {
            return { phase: "failed", regenerate: "allowed", reason: "task_failed" };
        }
        return taskStatus === "cancelled"
            ? cancelledResultUnconfirmedTaskOutcome()
            : providerRequestId
              ? { phase: "retrievable", regenerate: "blocked", reason: "provider_result_pending" }
              : submissionUnknownTaskOutcome();
    }
    if (metadata.status === "success" && Boolean(metadata.content || metadata.storageKey)) {
        return readyTaskOutcome();
    }
    if (taskStatus === "failed" || taskStatus === "cancelled" || taskStatus === "text_replay") {
        return readLegacyTerminalOutcome({
            status: taskStatus,
            stage: taskStage,
            errorCode,
            providerRequestId,
            taskType,
        });
    }
    if (
        metadata.status === "loading" ||
        metadata.generationSubmissionState === "submitting" ||
        taskStatus === "queued" ||
        taskStatus === "running"
    ) {
        if (taskStatus === "succeeded" || taskStage === "正在取回生成结果") {
            return fetchingTaskOutcome();
        }
        return runningTaskOutcome();
    }
    if (metadata.status === "error" || errorCode || metadata.errorDetails) {
        return readLegacyTerminalOutcome({
            status: taskStatus,
            stage: taskStage,
            errorCode,
            providerRequestId,
            taskType,
        });
    }
    if (taskStatus === "succeeded") {
        return fetchingTaskOutcome();
    }
    return undefined;
}

export function isTaskOutcomeWorking(outcome?: TaskOutcome | null): boolean {
    if (!outcome) return false;
    return outcome.phase === "running" || outcome.phase === "fetching" || outcome.phase === "retrievable";
}

export function isTaskOutcomeRunningOrFetching(outcome?: TaskOutcome | null): boolean {
    if (!outcome) return false;
    return outcome.phase === "running" || outcome.phase === "fetching";
}

export function isTaskOutcomeRetrievable(outcome?: TaskOutcome | null): boolean {
    return outcome?.phase === "retrievable";
}

export function isTaskOutcomeReady(outcome?: TaskOutcome | null): boolean {
    return outcome?.phase === "ready";
}

export function isTaskOutcomeFailed(outcome?: TaskOutcome | null): boolean {
    return outcome?.phase === "failed";
}

export function isRegenerateBlocked(outcome?: TaskOutcome | null): boolean {
    if (!outcome) return false;
    if (outcome.regenerate === "blocked") return true;
    return outcome.phase === "running" || outcome.phase === "fetching" || outcome.phase === "retrievable";
}

export function isRegenerateConfirm(outcome?: TaskOutcome | null): boolean {
    if (!outcome || isRegenerateBlocked(outcome)) return false;
    return outcome.regenerate === "confirm";
}

export function isRegenerateAllowed(outcome?: TaskOutcome | null): boolean {
    if (!outcome || isRegenerateBlocked(outcome)) return false;
    return outcome.regenerate === "allowed";
}

export function canRegenerateTaskOutcome(outcome?: TaskOutcome | null): boolean {
    if (!outcome || isRegenerateBlocked(outcome)) return false;
    return outcome.regenerate === "allowed" || outcome.regenerate === "confirm";
}

export function canRecoverTaskOutcome(outcome?: TaskOutcome | null): boolean {
    return outcome?.phase === "retrievable";
}

export type TaskStopActionKind = "cancel" | "stop_retrieve" | "pause_download" | null;

export type CanvasNodeStatusBadge = {
    tone: "neutral" | "error" | "success";
    label: string;
    ariaLabel: string;
};

const BROWSER_PAUSED_STAGES = new Set(["download_pending", "query_paused", "secure_upstream_unavailable", "channel_required"]);
const STOPPED_RECOVERY_STAGES = new Set(["recovery_stopped", "delivery_paused", "delivery_timed_out", ...BROWSER_PAUSED_STAGES]);

export function isBrowserRetrievalPaused(task?: { id?: string; stage?: string } | null): boolean {
    return !!task?.id?.startsWith("browser-") && BROWSER_PAUSED_STAGES.has(task.stage || "");
}

function isTaskDeliveryOrRecoveryStopped(task?: TaskOutcomeSource | null): boolean {
    const stage = typeof task?.stage === "string" ? task.stage.trim() : "";
    if (STOPPED_RECOVERY_STAGES.has(stage)) return true;
    const outputs = Array.isArray(task?.outputs) ? task.outputs : [];
    return outputs.some((item) => item?.materializationErrorCode === "delivery_paused" || item?.materializationErrorCode === "delivery_timed_out");
}

/**
 * 画布右下角/右上角活跃任务面板是否展示该任务。
 * 单一来源：以 `readTaskOutcome` 为准，包含生成中、取回下载中、以及正在自动取回的待取回任务；
 * 已手动停止自动取回（`recovery_stopped`）或暂停下载（`delivery_paused` / `delivery_timed_out`）的任务退出活跃面板。
 */
export function isTaskActiveInPanel(task?: TaskOutcomeSource | null): boolean {
    const status = typeof task?.status === "string" ? task.status.trim() : "";
    if (status === "cancelled") return false;
    const outcome = readTaskOutcome(task);
    if (!outcome) return false;
    if (outcome.phase === "running") return true;
    if (outcome.phase === "fetching") return !isTaskDeliveryOrRecoveryStopped(task);
    if (outcome.phase === "retrievable") return !isTaskDeliveryOrRecoveryStopped(task);
    return false;
}

/**
 * 根据任务 `outcome` 派生允许的停止动作：
 * - `running` -> `"cancel"`（取消任务）
 * - `fetching`（或未暂停的已成功待交付） -> `"pause_download"`（暂停下载）
 * - `retrievable`（未停止自动取回） -> `"stop_retrieve"`（停止自动取回）
 * - 其余状态（含已暂停下载、已停止自动取回、已完成、已失败） -> `null`
 */
export function taskStopActionKind(task?: TaskOutcomeSource | null): TaskStopActionKind {
    const status = typeof task?.status === "string" ? task.status.trim() : "";
    if (status === "cancelled") return null;
    const outcome = readTaskOutcome(task);
    if (!outcome) return null;
    if (outcome.phase === "running") return "cancel";
    if (isTaskDeliveryOrRecoveryStopped(task)) return null;
    if (outcome.phase === "fetching") return "pause_download";
    if (outcome.phase === "retrievable") {
        return status === "succeeded" ? "pause_download" : "stop_retrieve";
    }
    return null;
}

export function taskStopActionLabel(kind: Exclude<TaskStopActionKind, null>): string {
    switch (kind) {
        case "cancel":
            return "取消任务";
        case "stop_retrieve":
            return "停止自动取回";
        case "pause_download":
            return "暂停下载";
    }
}

/**
 * 根据 `TaskOutcome` 与节点展示态派生左上角状态徽章。
 * 待取回、取回中、核对中等非终态失败统一使用中性徽章，不再在「正在自动取回」旁叠加红色「失败」。
 */
export function nodeBadgeFromOutcome(
    outcome?: TaskOutcome | null,
    status?: string,
    options?: { stage?: string; resultPending?: boolean },
): CanvasNodeStatusBadge | null {
    if (!status || status === "idle" || status === "loading") return null;
    if (status === "success") {
        return { tone: "success", label: "完成", ariaLabel: "生成完成" };
    }
    if (status !== "error") return null;
    if (outcome?.phase === "fetching") {
        return { tone: "neutral", label: "取回中", ariaLabel: "正在取回结果" };
    }
    if (outcome?.phase === "retrievable" || options?.resultPending) {
        const stage = typeof options?.stage === "string" ? options.stage.trim() : "";
        const stopped = STOPPED_RECOVERY_STAGES.has(stage) || outcome?.reason === "delivery_pending";
        return stopped
            ? { tone: "neutral", label: "待取回", ariaLabel: "结果待取回" }
            : { tone: "neutral", label: "取回中", ariaLabel: "正在自动取回结果" };
    }
    if (outcome?.reason === "result_target_unavailable") {
        return { tone: "neutral", label: "待取回", ariaLabel: "结果已保存，待取回" };
    }
    if (isTaskOutcomeReconciling(outcome)) {
        return { tone: "neutral", label: "核对中", ariaLabel: "正在核对上次提交" };
    }
    return { tone: "error", label: "失败", ariaLabel: "生成失败" };
}

export function isTaskRegenerateBlocked(source?: TaskOutcome | TaskOutcomeSource | null): boolean {
    return isRegenerateBlocked(readTaskOutcome(source));
}

export function isNodeRegenerateBlocked(metadata?: CanvasNodeOutcomeMetadata | null): boolean {
    return isRegenerateBlocked(readNodeTaskOutcome(metadata));
}

export function isNodeRegenerateConfirm(metadata?: CanvasNodeOutcomeMetadata | null): boolean {
    return nodeRequiresRegenerateConfirmation(metadata);
}

export type FreshSubmissionSource = {
    type?: string;
    stage?: string;
    errorCode?: string;
    providerCancelStatus?: string;
    outcome?: TaskOutcome | null;
};

/**
 * 判断重新生成前是否必须弹出显式确认（画布单任务、画布批量与任务中心统一共用）：
 * - `outcome.regenerate === "confirm"`
 * - 上游取消仍处于等待确认或状态不明（`providerCancelStatus === "requested" | "uncertain"`），旧任务可能仍在执行
 */
export function taskRequiresRegenerateConfirmation(
    source: Pick<FreshSubmissionSource, "providerCancelStatus" | "outcome">,
    outcome: TaskOutcome | null | undefined = normalizeTaskOutcome(source.outcome),
): boolean {
    if (isRegenerateBlocked(outcome)) return false;
    if (isRegenerateConfirm(outcome)) return true;
    return source.providerCancelStatus === "requested" || source.providerCancelStatus === "uncertain";
}

export function nodeRequiresRegenerateConfirmation(
    metadata?: CanvasNodeOutcomeMetadata | null,
    outcome: TaskOutcome | null | undefined = readNodeTaskOutcome(metadata),
): boolean {
    return taskRequiresRegenerateConfirmation(
        { providerCancelStatus: metadata?.taskProviderCancelStatus, outcome },
        outcome,
    );
}

/**
 * 判断重新生成是否必须按新提交处理（分配新的 `clientOperationId`、不写 `retryOf`、不调用就地 `/tasks/:id/retry`）：
 * - 需要显式确认（`outcome.regenerate === "confirm"` 或 `providerCancelStatus === "requested" | "uncertain"`）
 * - 阶段/错误码标明提交未确认（`submission_unknown`、`submission_uncertain`）
 * - `canvas_image` 且缺少明确未扣费/未发送证据（避免命中后端 `ValidateImageTaskRetry` 图片幂等守门）
 */
export function taskRequiresFreshSubmission(
    source: FreshSubmissionSource,
    outcome: TaskOutcome | null | undefined = normalizeTaskOutcome(source.outcome),
): boolean {
    if (taskRequiresRegenerateConfirmation(source, outcome)) return true;
    if (source.stage === "submission_unknown" || source.errorCode === "submission_uncertain") return true;
    if (source.type === "canvas_image" && outcome?.reason !== "not_charged" && outcome?.reason !== "request_not_sent") {
        return true;
    }
    return false;
}

export function nodeRequiresFreshSubmission(
    metadata?: CanvasNodeOutcomeMetadata | null,
    options?: { nodeTaskType?: string; outcome?: TaskOutcome | null },
): boolean {
    const outcome = options && "outcome" in options ? options.outcome : readNodeTaskOutcome(metadata);
    return taskRequiresFreshSubmission(
        {
            type: metadata?.taskType || options?.nodeTaskType,
            stage: metadata?.taskStage,
            errorCode: metadata?.generationErrorCode,
            providerCancelStatus: metadata?.taskProviderCancelStatus,
            outcome,
        },
        outcome,
    );
}

function extractNodeMetadata(target?: { metadata?: CanvasNodeOutcomeMetadata | null } | CanvasNodeOutcomeMetadata | null): CanvasNodeOutcomeMetadata | undefined {
    if (!target) return undefined;
    if ("metadata" in target && target.metadata && typeof target.metadata === "object") {
        return target.metadata;
    }
    return target as CanvasNodeOutcomeMetadata;
}

/**
 * 判断节点是否允许走免费取回（`/recover` 或重新落盘）。
 * 批量图子节点不再暴露手动“继续取回”按钮。
 */
export function canReloadCanvasNodeResource(target?: { metadata?: CanvasNodeOutcomeMetadata | null } | CanvasNodeOutcomeMetadata | null): boolean {
    const metadata = extractNodeMetadata(target);
    if (!metadata || metadata.batchRootId) return false;
    if (!metadata.taskId) return false;
    if (metadata.taskStatus === "cancelled") return false;
    const outcome = readNodeTaskOutcome(metadata);
    if (!outcome) return false;
    if (normalizeTaskOutcome(metadata.taskOutcome)) {
        return outcome.phase === "retrievable";
    }
    if (metadata.generationErrorCode === "result_target_unavailable") return false;
    return outcome.phase === "retrievable";
}

/**
 * 判断节点或其批量子节点是否存在待取回的结果（`outcome.phase === "retrievable"` 或结果已保存在历史但目标节点不可用）。
 */
export function canvasNodeHasPendingOutcomeResult(
    node?: { id: string; metadata?: CanvasNodeOutcomeMetadata | null } | null,
    allNodes: Array<{ id: string; metadata?: CanvasNodeOutcomeMetadata | null }> = [],
): boolean {
    if (!node) return false;
    const childIds = new Set(node.metadata?.batchChildIds || []);
    const related = allNodes.filter((item) => childIds.has(item.id) || item.metadata?.generatedFromNodeId === node.id);
    const targets = related.length ? [node, ...related] : [node];
    return targets.some((target) => {
        const outcome = readNodeTaskOutcome(target.metadata);
        return outcome?.phase === "retrievable" || outcome?.reason === "result_target_unavailable";
    });
}

function formatClockTime(timestampMs: number): string {
    const date = new Date(timestampMs);
    const hours = String(date.getHours()).padStart(2, "0");
    const minutes = String(date.getMinutes()).padStart(2, "0");
    return `${hours}:${minutes}`;
}

export function formatReconcileDeadlineCopy(reconcileDeadline?: string, nowMs = Date.now()): string {
    if (!reconcileDeadline?.trim()) {
        return "BeefTV 正在核对上次提交，请稍候";
    }
    const deadlineMs = Date.parse(reconcileDeadline);
    if (Number.isNaN(deadlineMs)) {
        return "BeefTV 正在核对上次提交，请稍候";
    }
    if (deadlineMs <= nowMs) {
        return "BeefTV 正在核对，已超过预计时间，可联系客服";
    }
    return `BeefTV 正在核对上次提交，预计 ${formatClockTime(deadlineMs)} 前有结论`;
}

export type TaskOutcomeCopyOptions = {
    providerCancelStatus?: string;
    stage?: string;
};

/**
 * 根据 `TaskOutcome` 生成面向用户的中文状态、提示与确认弹窗文案。
 * 严格遵守不泄露上游平台内部名、渠道 ID 或内部字段名。
 */
export function taskOutcomeCopy(outcome?: TaskOutcome | null, nowMs = Date.now(), options?: TaskOutcomeCopyOptions): TaskOutcomeCopy {
    if (!outcome) {
        return {
            badge: "生成失败",
            reason: "上次生成未完成，可以直接重新生成",
            action: "可以直接重新生成",
            message: "上次生成未完成，可以直接重新生成。",
        };
    }

    if (outcome.reason === "settlement_pending" || outcome.reason === "billing_pending" || outcome.reason === "reconcile_pending") {
        const reason = formatReconcileDeadlineCopy(outcome.reconcileDeadline, nowMs);
        const action = "核对完成前请勿重新生成";
        return {
            badge: "正在核对",
            reason,
            action,
            message: `${reason}。${action}。`,
        };
    }

    switch (outcome.phase) {
        case "running": {
            const reason = "任务正在生成中";
            const action = "请等待当前任务完成";
            return {
                badge: "生成中",
                reason,
                action,
                message: `${reason}，${action}。`,
            };
        }
        case "fetching": {
            const reason = "生成已完成，正在取回结果";
            const action = "系统正在自动保存，无需重新生成";
            return {
                badge: "正在取回结果",
                reason,
                action,
                message: `${reason}，${action}。`,
            };
        }
        case "ready": {
            const reason = "生成结果已就绪";
            const action = "可直接查看或重新生成新版本";
            return {
                badge: "已完成",
                reason,
                action,
                message: `${reason}，${action}。`,
            };
        }
        case "retrievable": {
            if (options?.stage && BROWSER_PAUSED_STAGES.has(options.stage)) {
                const reason = options.stage === "download_pending" ? "服务方已完成，本机尚未取得完整结果"
                    : options.stage === "channel_required" ? "需要选择原任务使用的模型渠道"
                    : options.stage === "query_paused" ? "暂时无法确认进度，已暂停自动查询" : "安全线路暂不可用，已保留原任务编号";
                const action = options.stage === "channel_required" ? "点击「取回原结果」，选择原账号和渠道" : "请在连接恢复后取回原结果，无需重新生成";
                return { badge: "待取回结果", reason, action, message: `${reason}。${action}。` };
            }
            if (options?.stage === "recovery_stopped") {
                const reason = "已停止自动取回，原任务结果仍会保留";
                const action = "可随时点击继续取回，不要重复生成";
                return {
                    badge: "待取回结果",
                    reason,
                    action,
                    message: `${reason}，${action}。`,
                };
            }
            let reason = "上次生成结果已保留，系统正在自动取回";
            if (outcome.reason === "image_recovery_pending") {
                reason = "正在查询并取回上次生成的图片结果";
            } else if (outcome.reason === "provider_result_pending") {
                reason = "上次任务仍在处理，系统正在自动取回结果";
            } else if (outcome.reason === "evidence_unavailable") {
                reason = "正在核实并取回上次生成结果";
            }
            const action = "请等待取回完成，不要重复生成";
            return {
                badge: "正在取回结果",
                reason,
                action,
                message: `${reason}，${action}。`,
            };
        }
        case "failed": {
            if (outcome.regenerate === "blocked") {
                if (outcome.reason === "result_target_unavailable") {
                    const reason = "生成结果已保存在生成历史，当前目标节点已变更";
                    const action = "请从生成历史查看结果，请勿重复生成";
                    return {
                        badge: "结果已保存",
                        reason,
                        action,
                        message: `${reason}。${action}。`,
                    };
                }
                const reason = outcome.reconcileDeadline
                    ? formatReconcileDeadlineCopy(outcome.reconcileDeadline, nowMs)
                    : "BeefTV 正在核对上次提交，请稍候";
                const action = "核对完成前请勿重新生成";
                return {
                    badge: "正在核对",
                    reason,
                    action,
                    message: `${reason}。${action}。`,
                };
            }
            if (outcome.regenerate === "confirm") {
                if (outcome.reason === "cancelled_result_unconfirmed") {
                    if (options?.providerCancelStatus === "confirmed") {
                        const reason = "上游已确认取消，请核对渠道后台确认是否已扣费";
                        const action = "核对扣费后可重新生成";
                        return {
                            badge: "已取消",
                            reason,
                            action,
                            message: `${reason}。${action}。`,
                            confirmTitle: "确认重新生成？",
                            confirmContent: "上游已确认取消本次任务，但仍无法确认渠道是否已扣费，重新生成可能会再扣一次。",
                        };
                    }
                    if (options?.providerCancelStatus === "requested") {
                        const reason = "已请求上游取消，正在等待确认";
                        const action = "旧任务可能仍在执行，确认后再决定是否重新生成";
                        return {
                            badge: "取消待确认",
                            reason,
                            action,
                            message: `${reason}。${action}。`,
                            confirmTitle: "上游取消仍在确认中，确认重新生成？",
                            confirmContent: "已向上游发送取消请求，但尚未收到确认，旧任务可能仍在执行或扣费。重新生成可能会再扣一次。",
                        };
                    }
                    if (options?.providerCancelStatus === "uncertain") {
                        const reason = "上游无法确认取消，状态待确认";
                        const action = "请先核对原请求状态，确认后可重新生成";
                        return {
                            badge: "取消待确认",
                            reason,
                            action,
                            message: `${reason}。${action}。`,
                            confirmTitle: "上游未能确认取消，确认重新生成？",
                            confirmContent: "上游无法确认取消本次任务，旧任务可能仍在执行或已扣费。重新生成可能会再扣一次。",
                        };
                    }
                    const reason = "任务已取消，无法确认上游是否已生成或扣费";
                    const action = "可先到渠道后台核对原请求状态，确认后可重新生成";
                    return {
                        badge: "结果待确认",
                        reason,
                        action,
                        message: `${reason}。${action}。`,
                        confirmTitle: "确认重新生成？",
                        confirmContent: "上次任务在提交后取消，无法确认渠道是否已执行或扣费，重新生成可能会再扣一次。",
                    };
                }
                if (outcome.reason === "charged_result_unrecoverable") {
                    const reason = "上次已扣费，但结果拿不回，重新生成会再扣一次";
                    const action = "确认后将创建新任务重新生成";
                    return {
                        badge: "结果无法取回",
                        reason,
                        action,
                        message: `${reason}。${action}。`,
                        confirmTitle: "确认重新生成？",
                        confirmContent: "上次已扣费，但结果拿不回，重新生成会再扣一次。",
                    };
                }
                if (outcome.reason === "provider_terminal_failure") {
                    const reason = "模型服务已确认任务失败，未返回可取回的结果";
                    const action = "请查看服务商的任务与扣费记录；确认后可重新生成";
                    return { badge: "生成失败", reason, action, message: reason + "。" + action + "。", confirmTitle: "确认重新生成？", confirmContent: "重新生成将创建新的付费任务。上次是否扣费请以服务商记录为准。" };
                }
                if (outcome.reason === "input_rejected") {
                    const reason = "提示词、参考素材或参数未通过校验";
                    const action = "请调整输入后重新生成；继续提交可能会再次产生费用";
                    return {
                        badge: "需调整输入",
                        reason,
                        action,
                        message: `${reason}。${action}。`,
                        confirmTitle: "确认重新生成？",
                        confirmContent: "上次输入未通过校验，重新生成可能会再扣一次。建议先修改提示词或参考素材。",
                    };
                }
                if (outcome.reason === "result_unrecoverable") {
                    const reason = "无法确认上次是否已扣费，可先到模型服务后台查看使用记录";
                    const action = "重新生成可能会再扣一次，确认后创建新任务";
                    return {
                        badge: "结果无法取回",
                        reason,
                        action,
                        message: `${reason}。${action}。`,
                        confirmTitle: "确认重新生成？",
                        confirmContent: "无法确认上次是否已扣费，可先到模型服务后台查看使用记录。重新生成可能会再扣一次。",
                    };
                }
                const reason = "这个渠道无法确认上次是否已扣费，重新生成可能会再扣一次";
                const action = "确认后可重新生成";
                return {
                    badge: "生成未完成",
                    reason,
                    action,
                    message: `${reason}。${action}。`,
                    confirmTitle: "确认重新生成？",
                    confirmContent: "这个渠道无法确认上次是否已扣费，重新生成可能会再扣一次。",
                };
            }
            // regenerate === "allowed"
            if (options?.providerCancelStatus === "requested") {
                const reason = "已请求上游取消，正在等待确认";
                const action = "旧任务可能仍在执行，重新生成可能会再扣一次";
                return {
                    badge: "取消待确认",
                    reason,
                    action,
                    message: `${reason}。${action}。`,
                    confirmTitle: "上游取消仍在确认中，确认重新生成？",
                    confirmContent: "已向上游发送取消请求，但尚未收到确认，旧任务可能仍在执行。确认后将创建新任务，重新生成可能会再扣一次。",
                };
            }
            if (options?.providerCancelStatus === "uncertain") {
                const reason = "上游无法确认取消，状态待确认";
                const action = "旧任务可能仍在执行，重新生成可能会再扣一次";
                return {
                    badge: "取消待确认",
                    reason,
                    action,
                    message: `${reason}。${action}。`,
                    confirmTitle: "上游未能确认取消，确认重新生成？",
                    confirmContent: "上游无法确认取消本次任务，旧任务可能仍在执行。确认后将创建新任务，重新生成可能会再扣一次。",
                };
            }
            let reason = "上次生成未完成，可以直接重新生成";
            if (outcome.reason === "refunded") {
                reason = "上次生成未完成，费用已退回，可以直接重新生成";
            } else if (outcome.reason === "not_charged" || outcome.reason === "request_not_sent") {
                reason = "上次请求未扣费，可以直接重新生成";
            }
            const action = "可以直接重新生成";
            return {
                badge: "生成失败",
                reason,
                action,
                message: `${reason}。`,
            };
        }
    }
}
