import { isQisiVideoOrder, qisiVideoEndpoint, qisiVideoModel, parseVideoBilling, type confirmQisiVideo } from "@/lib/qisi-video";
import { prepareQisiVideoOrder, queryQisiVideo } from "@/services/browser-qisi-video";
import { deliveryPendingTaskOutcome, isBrowserRetrievalPaused, isTaskOutcomeWorking, providerTerminalFailureTaskOutcome, readTaskOutcome } from "@/lib/task-outcome";
import localforage from "localforage";
import { getActiveUserScope } from "@/lib/user-scope";
import type { BackendGenerationResult } from "@/services/api/generation-task";
import type { CreateTaskInput, GenerationTask, GenerationTaskOutput } from "@/services/api/task-center";
import { browserLikeAIRequest, buildLikeAICreateBody, likeAIInput, LikeAIRequestError, LikeAIResultError, objectRecord, parseLikeAIReceipt, parseLikeAIResponse, safeProviderFailure, validateLikeAIReferences, type LikeAIMode, type LikeAIReference } from "@/services/browser-likeai-client";
import { LIKEAI_SECURE_TRANSPORT_PAUSED, isQisiAPI, likeAIService, normalizeServiceBaseUrl, LEGACY_LIKEAI_BASE_URL, OFFICIAL_LIKEAI_BASE_URL } from "@/lib/likeai-service";
import { withGenerationArtifactCommitLock } from "@/services/generation-asset-repository";
import { inspectBrowserLikeAIReferences, prepareBrowserLikeAIReference } from "@/services/browser-likeai-references";
import { isBrowserWorkspace } from "@/services/browser-workspace";
import type { ProjectDirectoryHandle } from "./browser-project-folder";
import type { CanvasProject } from "@/stores/canvas/use-canvas-store";
import { readFolderTaskReceipts, writeFolderTaskReceipt, legacyNodeTaskReceipts, reconcileFolderTaskReceipt } from "./browser-task-folder-receipts";

export { prepareBrowserLikeAIReference } from "@/services/browser-likeai-references";

export type BrowserLikeAITaskRecord = { task: GenerationTask; channelId: string; serviceBaseUrl?: string; mode: LikeAIMode; remoteResult?: BackendGenerationResult; downloaded: boolean; fromFolder?: boolean; needsChannelSelection?: boolean; queryFailures?: number };
export type BrowserLikeAITaskStore = {
    get(id: string): Promise<BrowserLikeAITaskRecord | null>;
    put(record: BrowserLikeAITaskRecord): Promise<void>;
    restore?(record: BrowserLikeAITaskRecord): Promise<BrowserLikeAITaskRecord>;
    all(): Promise<BrowserLikeAITaskRecord[]>;
    remove(id: string): Promise<void>;
};
type Dependencies = {
    store: BrowserLikeAITaskStore;
    confirmVideo?: typeof confirmQisiVideo;
    videoFetch?: typeof fetch;
    lock<T>(name: string, action: () => Promise<T>): Promise<T>;
    withProjectWriteLock?(projectId: string, action: () => Promise<void>, record: BrowserLikeAITaskRecord): Promise<void>;
    request: typeof browserLikeAIRequest;
    credential(channelId: string, baseUrl: string): Promise<string>;
    channelExists?(channelId: string, baseUrl: string): Promise<boolean>;
    selectOriginalChannel?(record: BrowserLikeAITaskRecord, signal?: AbortSignal): Promise<{ id: string; baseUrl: string }>;
    refreshMissingReceipt?(record: BrowserLikeAITaskRecord): Promise<BrowserLikeAITaskRecord>;
    hasArtifact(output: GenerationTaskOutput): Promise<boolean>;
    inspectReferences?: typeof inspectBrowserLikeAIReferences;
    reference(ref: LikeAIReference, kind: "image" | "video" | "audio", apiKey: string, baseUrl?: string, signal?: AbortSignal, inspected?: Blob): Promise<LikeAIReference>;
    download(result: BackendGenerationResult, taskId: string, providerId: string, apiKey: string, signal?: AbortSignal, baseUrl?: string): Promise<BackendGenerationResult>;
    now?: () => string;
    id?: () => string;
    assertOwner?: () => void;
};

/** Persist the submission intent before network I/O. Resumption only queries a known provider ID. */
export function createBrowserLikeAITaskService(deps: Dependencies) {
    const now = deps.now || (() => new Date().toISOString());
    const id = deps.id || (() => crypto.randomUUID());
    const assertActive = (signal?: AbortSignal) => {
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
        deps.assertOwner?.();
    };
    const save = async (record: BrowserLikeAITaskRecord) => {
        const put = () => deps.store.put(record.remoteResult ? { ...record, remoteResult: localMediaResult(record.remoteResult) } : record);
        if (deps.withProjectWriteLock && record.task.projectId) await deps.withProjectWriteLock(record.task.projectId, put, record);
        else await put();
        return record.task;
    };
    const requireRecord = async (taskId: string) => {
        const record = await deps.store.get(taskId);
        if (!record) throw new Error("本机找不到该生成任务");
        if (record.fromFolder && !record.task.providerRequestId && deps.refreshMissingReceipt) return deps.refreshMissingReceipt(record);
        return record;
    };
    const recordResponse = async (record: BrowserLikeAITaskRecord, response: Record<string, unknown>) => {
        const parsed = parseLikeAIReceipt(response);
        const task = record.task;
        if (parsed.taskId) {
            if (task.providerRequestId && task.providerRequestId !== parsed.taskId) throw new Error("LikeAI 返回了不同的任务标识");
            task.providerRequestId = parsed.taskId;
        }
        // A status refresh cannot revoke a completed local asset or replace
        // its stable storage keys with temporary provider URLs.
        if (record.downloaded) return task;
        record.queryFailures = 0;
        task.recoveryLastError = undefined;
        task.error = undefined;
        task.errorCode = undefined;
        task.updatedAt = now();
        task.officialStatus = parsed.status === "succeeded" ? "completed" : parsed.status === "running" ? "processing" : parsed.status === "queued" ? "pending" : parsed.status;
        task.receiptRecorded = Boolean(task.providerRequestId);
        task.status = parsed.status;
        task.outcome = undefined;
        if (isQisiAPI(record.serviceBaseUrl) && isQisiVideoOrder(task.providerRequestId)) {
            task.videoBilling = parseVideoBilling(objectRecord(response.data).videoBilling);
            if (objectRecord(response.data).review === true) {
                task.stage = "query_paused";
                task.errorCode = "qisi_order_review";
                task.error = "订单正在核对中，已保留订单号。请稍后取回原结果，或将订单号交给管理员。请勿重复提交。";
                task.outcome = deliveryPendingTaskOutcome();
                return save(record);
            }
        }
        if (parsed.status === "succeeded") {
            task.progress = 100;
            task.completedAt ??= now();
            let result: BackendGenerationResult;
            try {
                result = parseLikeAIResponse(response, record.mode).result;
            } catch (error) {
                if (!(error instanceof LikeAIResultError)) throw error;
                record.remoteResult = undefined;
                task.stage = "download_pending";
                task.resultState = "FAILED_RETRYABLE";
                task.outcome = deliveryPendingTaskOutcome();
                task.errorCode = "provider_result_incomplete";
                task.error = `服务方已完成，但${error.message}。请点击「取回原结果」查询同一任务，无需重新生成。`;
                return save(record);
            }
            record.remoteResult = result;
            task.resultJson = JSON.stringify(localMediaResult(result));
            const preview = result.images?.[0]?.url || result.video?.url;
            task.previewUrl = preview && !/[?#]/.test(preview) && !task.videoBilling ? preview : undefined;
            task.previewKind = result.video ? "video" : result.images?.length ? "image" : undefined;
            task.stage = "saving_result";
            task.resultState = "PENDING_MATERIALIZATION";
        } else if (parsed.status === "failed" || parsed.status === "cancelled") {
            record.remoteResult = undefined;
            task.resultState = undefined;
            task.stage = parsed.status;
            if (parsed.status === "failed") task.outcome = providerTerminalFailureTaskOutcome();
            task.error = task.videoBilling?.state === "refunded" ? "生成未完成，预扣金额已全额退回 qisi API 余额。" : parsed.status === "failed" ? safeProviderFailure(response)
                ?? (isQisiAPI(record.serviceBaseUrl) ? "qisi API 任务失败，请在账户任务记录中查看或联系管理员" : "LikeAI 任务失败，请在供应商后台查看原因") : "生成任务已取消";
            task.completedAt = now();
        } else {
            record.remoteResult = undefined;
            task.resultState = undefined;
            task.completedAt = undefined;
            task.stage = parsed.status;
            task.progress = parsed.status === "running" ? 50 : 0;
        }
        return save(record);
    };
    const pauseDownload = (record: BrowserLikeAITaskRecord) => {
        record.downloaded = false;
        record.task.stage = "download_pending";
        record.task.resultState = "FAILED_RETRYABLE";
        record.task.outcome = deliveryPendingTaskOutcome();
        record.task.errorCode = "result_download_failed";
        record.task.error = "生成已完成，本机未保存完整结果。点击「继续取回」可下载原结果。";
        return save(record);
    };
    const download = async (record: BrowserLikeAITaskRecord, apiKey: string, signal?: AbortSignal) => {
        if (record.downloaded || record.task.status !== "succeeded" || !record.remoteResult || !record.task.providerRequestId) return record.task;
        try {
            const result = await deps.download(record.remoteResult, record.task.id, record.task.providerRequestId, apiKey, signal, record.serviceBaseUrl ?? LEGACY_LIKEAI_BASE_URL);
            record.task.resultJson = JSON.stringify(localMediaResult(result));
            record.task.previewUrl = undefined;
            const previous = record.task.outputs || [];
            record.task.outputs = resultOutputs(result).map(output => {
                const confirmed = previous.find(item => item.outputIndex === output.outputIndex && item.mediaType === output.mediaType
                    && item.providerArtifactRef === output.providerArtifactRef && item.materializedAssetId);
                return confirmed ? { ...output, materializedAssetId: confirmed.materializedAssetId } : output;
            });
            record.task.stage = "completed";
            record.task.resultState = record.task.outputs.every(output => output.materializedAssetId) ? "READY" : "PENDING_MATERIALIZATION";
            record.task.outcome = undefined;
            record.task.error = undefined;
            record.task.errorCode = undefined;
            record.downloaded = true;
        } catch (error) {
            await pauseDownload(record);
            if (signal?.aborted || (error instanceof DOMException && error.name === "AbortError")) throw error;
            return record.task;
        }
        return save(record);
    };
    const query = (taskId: string, signal?: AbortSignal, mode: "observe" | "recover" | "refresh" = "observe"): Promise<GenerationTask> => deps.lock(`task:${taskId}`, async () => {
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
        const record = await requireRecord(taskId);
        const task = record.task;
        if (mode === "observe" && record.fromFolder && task.resultState === "READY") return task;
        if (mode !== "refresh" && record.downloaded) return task;
        if (mode === "observe" && (isBrowserRetrievalPaused(task) || task.status === "failed" || task.status === "cancelled")) return task;
        if (!task.providerRequestId) {
            task.status = "failed";
            task.stage = "submission_uncertain";
            task.errorCode = "submission_uncertain";
            task.error = `上次提交中断，尚未取得任务编号；请先在 ${isQisiAPI(record.serviceBaseUrl) ? "qisi API 账户" : "LikeAI 后台"}核对，系统不会自动重新提交。`;
            return save(record);
        }
        const missingOriginalChannel = record.fromFolder && deps.channelExists
            && !await deps.channelExists(record.channelId, record.serviceBaseUrl ?? LEGACY_LIKEAI_BASE_URL);
        if (record.needsChannelSelection || missingOriginalChannel) {
            if (mode === "observe") return { ...task, stage: "channel_required", outcome: deliveryPendingTaskOutcome(), recoveryLastError: "请点击取回原结果并选择任务创建时使用的账号和渠道。" };
            if (!deps.selectOriginalChannel) throw new Error("请先选择原任务使用的模型渠道");
            const channel = await deps.selectOriginalChannel(record, signal);
            record.channelId = channel.id;
            record.serviceBaseUrl = channel.baseUrl;
        }
        const baseUrl = record.serviceBaseUrl ?? LEGACY_LIKEAI_BASE_URL;
        let apiKey: string;
        try {
            apiKey = await deps.credential(record.channelId, baseUrl);
        } catch (error) {
            assertActive(signal);
            if (mode !== "observe") throw error;
            return { ...task, stage: "channel_required", outcome: deliveryPendingTaskOutcome(), error: "请在模型配置中恢复原任务使用的渠道和密钥，再取回原结果。" };
        }
        if (!record.remoteResult || mode !== "observe") {
            let response: Record<string, unknown>;
            try {
                const paidVideo = isQisiAPI(baseUrl) && isQisiVideoOrder(task.providerRequestId);
                const deadline = AbortSignal.timeout(paidVideo ? 90_000 : 30_000);
                const querySignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
                response = paidVideo ? await queryQisiVideo(task.providerRequestId, apiKey, querySignal, deps.videoFetch)
                    : await deps.request(`/task/query_task/${task.providerRequestId}`, apiKey, { signal: querySignal }, undefined, baseUrl);
                if (!objectRecord(response.data).status) throw new Error("查询未返回任务状态");
                const receipt = parseLikeAIReceipt(response);
                if (receipt.taskId && receipt.taskId !== task.providerRequestId) throw new Error("任务标识不匹配");
            } catch (error) {
                if (signal?.aborted || (task.status !== "queued" && task.status !== "running")) throw error;
                assertActive(signal);
                if (!(error instanceof LikeAIRequestError) || error.reason !== LIKEAI_SECURE_TRANSPORT_PAUSED) {
                    record.queryFailures = (record.queryFailures || 0) + 1;
                    task.recoveryLastError = "暂时无法核对任务状态，已保留原任务编号。";
                    if (mode !== "observe" || record.queryFailures >= 3) {
                        task.stage = "query_paused";
                        task.errorCode = "provider_query_paused";
                        task.error = "暂时无法查询原任务。请检查网络与模型配置，再点击「取回原结果」，不要重复生成。";
                        task.outcome = deliveryPendingTaskOutcome();
                    }
                    task.updatedAt = now();
                    return save(record);
                }
                if (task.stage !== LIKEAI_SECURE_TRANSPORT_PAUSED) {
                    task.stage = LIKEAI_SECURE_TRANSPORT_PAUSED;
                    task.errorCode = error.reason;
                    task.error = error.message;
                    task.outcome = deliveryPendingTaskOutcome();
                    task.updatedAt = now();
                    await save(record);
                }
                if (mode !== "observe") throw error;
                return task;
            }
            record.needsChannelSelection = false;
            await recordResponse(record, response);
        }
        return download(record, apiKey, signal);
    });
    return {
        async create(request: CreateTaskInput, signal?: AbortSignal): Promise<GenerationTask> {
            assertActive(signal);
            if (!request.projectId) throw new Error("生成前需要有效的本机项目");
            const input = likeAIInput(request.input);
            validateLikeAIReferences(input);
            const channelId = String(input.config.channelId || "");
            if (!channelId) throw new Error("LikeAI 渠道未配置");
            const baseUrl = normalizeServiceBaseUrl(input.config.baseUrl);
            const metadata = objectRecord(input.metadata);
            const operationId = typeof metadata.clientOperationId === "string" && metadata.clientOperationId ? metadata.clientOperationId : id();
            return deps.lock(`create:${operationId}`, async () => {
                assertActive(signal);
                const previous = (await deps.store.all()).find((record) => record.task.clientOperationId === operationId);
                assertActive(signal);
                if (previous) {
                    if (previous.task.projectId && previous.task.projectId !== request.projectId) throw new Error("生成操作已属于另一项目");
                    return previous.task;
                }
                // A queued request may still contain an old key. Use only the current credential bound to this channel and endpoint.
                const apiKey = await deps.credential(channelId, baseUrl);
                if (!apiKey) throw new Error("请先填写 LikeAI API Key");
                const files = await deps.inspectReferences?.(input, signal);
                const paidOrder = isQisiAPI(baseUrl) && qisiVideoModel(input.config.model)
                    ? await prepareQisiVideoOrder(input, JSON.stringify([request.projectId, operationId]), files, apiKey, signal, deps.confirmVideo, deps.videoFetch)
                    : undefined;
                assertActive(signal);
                if (paidOrder && apiKey !== await deps.credential(channelId, baseUrl)) throw new Error("确认期间 qisi API 密钥已改变，请重新获取报价。");
                const taskId = `browser-${id()}`;
                return deps.lock(`task:${taskId}`, async () => {
                    assertActive(signal);
                    const timestamp = now();
                    const context = publicTaskMetadata(metadata);
                    const record: BrowserLikeAITaskRecord = {
                        channelId, serviceBaseUrl: baseUrl, mode: input.mode, downloaded: false,
                        task: { id: taskId, clientOperationId: operationId, projectId: request.projectId, type: `canvas_${input.mode}`, operation: request.operation, provider: "likeai", model: String(input.config.model), prompt: request.prompt, status: "running", stage: "preparing_references", progress: 0, attempts: 1, createdAt: timestamp, updatedAt: timestamp, startedAt: timestamp,
                            retryOf: typeof metadata.retryOf === "string" ? metadata.retryOf : undefined,
                            attemptGroupId: typeof metadata.attemptGroupId === "string" ? metadata.attemptGroupId : undefined,
                            inputJson: JSON.stringify({ mode: input.mode, prompt: input.prompt, metadata: context }),
                            clientContext: context as GenerationTask["clientContext"],
                        },
                    };
                    if (paidOrder) {
                        // This ID is known before submission and is persisted in both the scope and project folder.
                        record.task.providerRequestId = paidOrder.orderId;
                        record.task.videoBilling = paidOrder.billing;
                        record.task.stage = "submitting";
                        await save(record);
                        assertActive(signal);
                        let receipt;
                        try {
                            receipt = await paidOrder.submit();
                        } catch (error) {
                            if (error instanceof LikeAIRequestError && error.rejected) {
                                record.task.status = "failed";
                                record.task.stage = "submission_rejected";
                                record.task.errorCode = "submission_rejected";
                                record.task.videoBilling = undefined;
                                record.task.error = error.message;
                                return save(record);
                            }
                            // A missing HTTP response does not prove the server rejected the order.
                            record.task.stage = "running";
                            record.task.recoveryLastError = "提交回执暂未到达，正在核对原订单，不会再次提交。";
                            return save(record);
                        }
                        await recordResponse(record, receipt);
                        assertActive(signal);
                        return download(record, apiKey, signal);
                    }
                    await save(record);
                    let submitted = false;
                    try {
                        assertActive(signal);
                        const referenceImages = await Promise.all((input.referenceImages || []).map((ref) => deps.reference(ref, "image", apiKey, baseUrl, signal, files?.get(ref))));
                        assertActive(signal);
                        const referenceVideos = await Promise.all((input.referenceVideos || []).map((ref) => deps.reference(ref, "video", apiKey, baseUrl, signal, files?.get(ref))));
                        assertActive(signal);
                        const referenceAudios = await Promise.all((input.referenceAudios || []).map((ref) => deps.reference(ref, "audio", apiKey, baseUrl, signal, files?.get(ref))));
                        assertActive(signal);
                        const body = buildLikeAICreateBody({ ...input, referenceImages, referenceVideos, referenceAudios });
                        record.task.stage = "submitting";
                        await save(record);
                        assertActive(signal);
                        submitted = true;
                        // Once dispatched, record the provider receipt even if its originating canvas unmounts.
                        const response = await deps.request("/task/create_task", apiKey, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(180_000) }, undefined, baseUrl);
                        // Save the receipt before parsing outputs or downloading anything.
                        const providerId = objectRecord(response.data).task_id;
                        if (typeof providerId !== "string" || !/^[A-Za-z0-9_-]{1,256}$/.test(providerId)) throw new Error("LikeAI 未返回任务编号");
                        record.task.providerRequestId = providerId;
                        record.task.receiptRecorded = true;
                        await save(record);
                        await recordResponse(record, response);
                        assertActive(signal);
                        return download(record, apiKey, signal);
                    } catch (error) {
                        if (record.task.providerRequestId) throw error;
                        const rejected = submitted && error instanceof LikeAIRequestError && error.rejected && !record.task.providerRequestId;
                        record.task.status = "failed";
                        record.task.stage = rejected ? "submission_rejected" : submitted ? "submission_uncertain" : "preparation_failed";
                        record.task.errorCode = record.task.stage;
                        record.task.error = rejected ? error.message : submitted ? "提交结果待核对；已取得的任务编号会继续查询，没有任务编号时不会自动重新提交。" : safePreparationError(error);
                        const saved = await save(record);
                        assertActive(signal);
                        return saved;
                    }
                });
            });
        },
        query,
        ensureDownloaded: (taskId: string, signal?: AbortSignal) => deps.lock(`task:${taskId}`, async () => {
            assertActive(signal);
            const record = await requireRecord(taskId);
            const outputs = record.task.outputs || [];
            if (!record.downloaded && record.task.status === "succeeded" && record.task.stage === "saving_result" && record.remoteResult) {
                const apiKey = await deps.credential(record.channelId, record.serviceBaseUrl ?? LEGACY_LIKEAI_BASE_URL);
                assertActive(signal);
                return download(record, apiKey, signal);
            }
            if (!record.downloaded || !outputs.length) return record.task;
            if ((await Promise.all(outputs.map(deps.hasArtifact))).every(Boolean)) return record.task;
            assertActive(signal);
            // Older versions could evict unbound blobs during startup. Restore the original
            // provider receipt and reuse any surviving files in a multi-output task.
            const apiKey = await deps.credential(record.channelId, record.serviceBaseUrl ?? LEGACY_LIKEAI_BASE_URL);
            assertActive(signal);
            await pauseDownload(record);
            return download(record, apiKey, signal);
        }),
        confirmMaterializedOutputs: (taskId: string, outputs: GenerationTaskOutput[]) => deps.lock(`task:${taskId}`, async () => {
            assertActive();
            const record = await requireRecord(taskId);
            const stored = record.task.outputs || [];
            if (!record.downloaded || !stored.length || !outputs.length) throw new Error("生成结果尚未保存到本机");
            for (const output of outputs) {
                const target = stored.find((item) => item.outputIndex === output.outputIndex);
                if (!target || !output.materializedAssetId || target.mediaType !== output.mediaType
                    || !target.providerArtifactRef || target.providerArtifactRef !== output.providerArtifactRef
                    || (target.materializedAssetId && target.materializedAssetId !== output.materializedAssetId)) {
                    throw new Error("本地素材与原任务回执不一致");
                }
                target.materializedAssetId = output.materializedAssetId;
            }
            record.task.resultState = stored.every((item) => item.materializedAssetId) ? "READY" : "PENDING_MATERIALIZATION";
            assertActive();
            return save(record);
        }),
        async find(operationId: string, projectId: string) {
            return (await deps.store.all()).find((record) => record.task.clientOperationId === operationId && record.task.projectId === projectId)?.task;
        },
        async list(limit: number, options?: { projectId?: string; activeOnly?: boolean; orderBy?: "createdAt" }, signal?: AbortSignal) {
            const isActive = (record: BrowserLikeAITaskRecord) => isTaskOutcomeWorking(readTaskOutcome(record.task))
                || (record.task.stage === "saving_result" && !record.downloaded);
            const order = options?.orderBy ?? "updatedAt";
            const newestFirst = (a: BrowserLikeAITaskRecord, b: BrowserLikeAITaskRecord) =>
                b.task[order].localeCompare(a.task[order]) || b.task.id.localeCompare(a.task.id);
            const records = (await deps.store.all())
                .filter(record => record.task.stage !== "hidden" && (!options?.projectId || record.task.projectId === options.projectId))
                .filter(record => !options?.activeOnly || isActive(record))
                .sort(newestFirst);
            // Resume observations after refresh, never task creation. Keep terminal records for consumers.
            const observed = await Promise.all(records.slice(0, limit).map(async (record) => {
                if (record.task.status !== "running" && record.task.status !== "queued" && !(record.task.status === "succeeded" && !record.downloaded)) return record;
                try { return { ...record, task: await query(record.task.id, signal) }; }
                catch (error) {
                    if (signal?.aborted || (error instanceof DOMException && error.name === "AbortError")) throw error;
                    const latest = await deps.store.get(record.task.id).catch(() => null) ?? record;
                    return { ...latest, task: { ...latest.task, recoveryLastError: "任务同步未完成，请检查模型配置和本机存储权限。" } };
                }
            }));
            return observed.filter(record => !options?.activeOnly || isActive(record)).sort(newestFirst).map(record => record.task);
        },
        cancel: (taskId: string) => deps.lock(`task:${taskId}`, async () => {
            const record = await requireRecord(taskId);
            if (record.task.status === "succeeded" || record.task.status === "failed" || record.task.status === "cancelled") return record.task;
            record.task.status = "cancelled";
            record.task.providerCancelStatus = "uncertain";
            record.task.providerCancelError = "仅停止本地等待，生成任务可能继续执行并计费。";
            record.task.error = record.task.providerCancelError;
            record.task.stage = "locally_cancelled";
            record.task.updatedAt = now();
            return save(record);
        }),
        remove: (taskId: string) => deps.lock(`task:${taskId}`, async () => {
            const record = await requireRecord(taskId);
            if (record.task.status === "queued" || record.task.status === "running") throw new Error("请先停止本地等待，再删除任务记录");
            // Keep the idempotency receipt even if the task is removed from the visible history.
            record.task.stage = "hidden";
            await save(record);
        }),
    };
}

function publicTaskMetadata(metadata: Record<string, unknown>) {
    const result: Record<string, string | number | boolean> = {};
    for (const key of ["source", "nodeId", "sourceNodeId", "domainProjectId", "conversationId", "messageId", "batchIndex", "batchCount", "chapterId", "chapterOperation", "shotId", "workflowStepId", "artifactType", "externalAgent"] as const) {
        if (["string", "number", "boolean"].includes(typeof metadata[key])) result[key] = metadata[key] as string | number | boolean;
    }
    return result;
}

function resultOutputs(result: BackendGenerationResult): GenerationTaskOutput[] {
    if (result.images?.length) return result.images.map((image, outputIndex) => ({ outputIndex, mediaType: "image", providerArtifactRef: image.storageKey }));
    if (result.video) return [{ outputIndex: 0, mediaType: "video", providerArtifactRef: result.video.storageKey }];
    if (result.audio) return [{ outputIndex: 0, mediaType: "audio", providerArtifactRef: result.audio.storageKey }];
    return [];
}

/** Persist only durable storage metadata. Signed links are scoped to the current download. */
function localMediaResult(result: BackendGenerationResult): BackendGenerationResult {
    const clean = <T extends { url?: string; dataUrl?: string; previewUrl?: string }>(item: T) =>
        ({ ...item, dataUrl: "", url: undefined, previewUrl: undefined });
    return {
        mode: result.mode, text: result.text, images: result.images?.map(clean),
        video: result.video ? clean(result.video) : undefined, audio: result.audio ? clean(result.audio) : undefined,
    };
}

function safePreparationError(error: unknown) {
    if (error instanceof LikeAIRequestError && error.reason === LIKEAI_SECURE_TRANSPORT_PAUSED) return error.message;
    if (error instanceof Error && /4 MB/.test(error.message)) return "网页上传每份参考素材限 4 MB。";
    if (error instanceof Error && /参考素材|参考图片|参考视频|本地素材/.test(error.message)) return "参考素材准备失败，请重新选择本地素材。";
    return "准备参考素材失败，请检查本地素材和 LikeAI 配置后重新操作。";
}

const taskStores = new Map<string, BrowserLikeAITaskStore>();
function taskStore(scope: string): BrowserLikeAITaskStore {
    let repository = taskStores.get(scope);
    if (!repository) {
        const store = localforage.createInstance({ name: "qisitv-browser", storeName: "likeai_tasks" });
        const prefix = `${scope}:`;
        const cacheWrite = <T>(id: string, write: () => Promise<T>) => globalThis.navigator?.locks
            ? navigator.locks.request(`qisitv:${scope}:receipt-cache:${id}`, write) : write();
        repository = {
            get: (id) => store.getItem<BrowserLikeAITaskRecord>(prefix + id),
            put: async (record) => { await cacheWrite(record.task.id, () => store.setItem(prefix + record.task.id, record)); },
            restore: record => cacheWrite(record.task.id, async () => {
                const current = await store.getItem<BrowserLikeAITaskRecord>(prefix + record.task.id);
                const next = current ? reconcileFolderTaskReceipt(current, record) : record;
                return store.setItem(prefix + record.task.id, next);
            }),
            all: async () => { const records: BrowserLikeAITaskRecord[] = []; await store.iterate<BrowserLikeAITaskRecord, void>((value, key) => { if (key.startsWith(prefix)) records.push(value); }); return records; },
            remove: (id) => store.removeItem(prefix + id),
        };
        taskStores.set(scope, repository);
    }
    return repository;
}

/** Archived task receipts are kept for idempotency only. Visible receipts also own their cached output files. */
export async function browserTaskMediaReferences(scope: string) {
    const refs: { storageKey: string }[] = [];
    for (const { task, remoteResult } of await taskStore(scope).all()) {
        if (task.stage === "hidden") continue;
        for (const item of task.outputs || []) {
            if (item.providerArtifactRef) refs.push({ storageKey: item.providerArtifactRef });
        }
        // The remote result is persisted before the first blob write. Reserve its deterministic keys even if the page closes mid-download.
        for (const [index] of (remoteResult?.images || []).entries()) refs.push({ storageKey: browserTaskMediaKey("image", scope, task.id, index) });
        if (remoteResult?.video) refs.push({ storageKey: browserTaskMediaKey("video", scope, task.id, 0) });
        if (remoteResult?.audio) refs.push({ storageKey: browserTaskMediaKey("audio", scope, task.id, 0) });
    }
    return refs;
}

function browserTaskMediaKey(kind: "image" | "video" | "audio", scope: string, taskId: string, index: number) {
    return `${kind}:${scope}:likeai:${taskId}:${index}`;
}

const services = new Map<string, ReturnType<typeof createBrowserLikeAITaskService>>();
export async function syncBrowserTaskReceiptsToFolder(projectId: string, directory: ProjectDirectoryHandle) {
    for (const record of await taskStore(getActiveUserScope()).all()) {
        if (record.task.projectId === projectId) await writeFolderTaskReceipt(directory, record);
    }
}

export async function restoreBrowserTaskReceiptsFromFolder(project: CanvasProject, directory: ProjectDirectoryHandle, store = taskStore(getActiveUserScope())) {
    const issues = new Set<string>();
    const receipts = await readFolderTaskReceipts(directory, project.id, undefined, name => issues.add(name));
    for (const record of [...receipts, ...legacyNodeTaskReceipts(project)]) {
        try {
            if (store.restore) { await store.restore(record); continue; }
            const current = await store.get(record.task.id);
            await store.put(current ? reconcileFolderTaskReceipt(current, record) : record);
        } catch {
            issues.add(record.task.id + ".json");
        }
    }
    if (issues.size) {
        const shown = [...issues].slice(0, 4).map(name => name.replace(/[\u0000-\u001f\u202a-\u202e]/gu, "").slice(0, 235)).join("、");
        throw new Error(`请检查 .qisitv/tasks 内的 ${shown}${issues.size > 4 ? ` 等 ${issues.size} 份记录` : ""}。请先核对原订单，避免重复生成。`);
    }
}

export function browserLikeAITasks() {
    const scope = getActiveUserScope();
    let service = services.get(scope);
    if (!service) {
        const assertOwner = () => {
            if (!isBrowserWorkspace() || getActiveUserScope() !== scope) throw new DOMException("网页工作区已改变，请重新操作", "AbortError");
        };
        const directories = new WeakMap<BrowserLikeAITaskRecord, ProjectDirectoryHandle>();
        const configuredChannels = async () => {
            const { useConfigStore } = await import("@/stores/use-config-store");
            assertOwner();
            return useConfigStore.getState().config.channels.filter(channel => channel.apiFormat === "likeai" && channel.enabled !== false);
        };
        service = createBrowserLikeAITaskService({
            assertOwner,
            store: taskStore(scope),
            refreshMissingReceipt: async record => {
                const projectId = record.task.projectId;
                if (!projectId) return record;
                const { getBoundProjectDirectory } = await import("./browser-project-folder");
                const folder = getBoundProjectDirectory(projectId);
                if (!folder) return record;
                const found = (await readFolderTaskReceipts(folder, projectId, record.task.id))[0];
                return found?.task.providerRequestId ? taskStore(scope).restore!(found) : record;
            },
            hasArtifact: async ({ mediaType, providerArtifactRef }) => {
                if (!providerArtifactRef) return false;
                const blob = mediaType === "image"
                    ? await (await import("@/services/image-storage")).getImageBlob(providerArtifactRef)
                    : await (await import("@/services/file-storage")).getMediaBlob(providerArtifactRef);
                return Boolean(blob?.size);
            },
            lock: (name, action) => {
                if (!globalThis.navigator?.locks) throw new Error("当前浏览器不支持安全的生成任务互斥，请使用最新 Chrome、Edge 或 Safari");
                return navigator.locks.request(`qisitv:${scope}:${name}`, action);
            },
            withProjectWriteLock: (projectId, action, record) => {
                if (!projectId || !globalThis.navigator?.locks) throw new Error("生成前需要有效的本机项目和浏览器保存锁。");
                return navigator.locks.request(`qisitv:project-folder:${projectId}`, async () => {
                    // An accepted provider ID belongs to the original scoped cache even if its folder permission just expired.
                    const cached = record.task.providerRequestId ? (await Promise.allSettled([action()]))[0] : undefined;
                    assertOwner();
                    const { assertBrowserProjectWritable, getBoundProjectDirectory, readBrowserProjectManifest } = await import("@/services/browser-project-folder");
                    const directory = directories.get(record) || getBoundProjectDirectory(projectId);
                    if (directory) {
                        const manifest = await readBrowserProjectManifest(directory);
                        if (!manifest || manifest.project.id !== projectId || manifest.deletedAt) throw new Error("原项目文件夹已改变");
                        directories.set(record, directory);
                    } else if (record.task.stage === "preparing_references" || record.task.stage === "submitting") {
                        await assertBrowserProjectWritable(projectId, { allowBrowserDraft: true });
                    }
                    assertOwner();
                    if (!cached) await action();
                    if (directory) await writeFolderTaskReceipt(directory, record);
                    if (cached?.status === "rejected") throw cached.reason;
                });
            },
            request: (...args) => { assertOwner(); return browserLikeAIRequest(...args); },
            channelExists: async (channelId, baseUrl) => (await configuredChannels()).some(channel =>
                channel.id === channelId && normalizeServiceBaseUrl(channel.baseUrl) === normalizeServiceBaseUrl(baseUrl)),
            credential: async (channelId, baseUrl) => {
                const channel = (await configuredChannels()).find(candidate => candidate.id === channelId);
                if (!channel || normalizeServiceBaseUrl(channel.baseUrl) !== normalizeServiceBaseUrl(baseUrl)) throw new Error("任务使用的模型服务已改变，请恢复原渠道配置后查询");
                if (!channel?.apiKey.trim()) throw new Error("请在模型配置中恢复该任务使用的 API Key");
                return channel.apiKey.trim();
            },
            selectOriginalChannel: async (record, signal) => {
                const channels = (await configuredChannels()).filter(channel => channel.apiKey.trim() &&
                    (record.needsChannelSelection || normalizeServiceBaseUrl(channel.baseUrl) === normalizeServiceBaseUrl(record.serviceBaseUrl)));
                const { chooseTaskRecoveryChannel } = await import("@/lib/task-recovery-channel");
                return chooseTaskRecoveryChannel(channels.map(({ id, name, baseUrl }) => ({ id, name, baseUrl })), record.task.providerRequestId!, signal);
            },
            inspectReferences: inspectBrowserLikeAIReferences,
            reference: (...args) => { assertOwner(); return prepareBrowserLikeAIReference(...args); },
            download: (result, taskId, providerId, apiKey, signal, baseUrl) => downloadBrowserLikeAIResult(result, scope, taskId, providerId, apiKey, signal, baseUrl, assertOwner),
        });
        services.set(scope, service);
    }
    return service;
}

async function downloadBrowserLikeAIResult(result: BackendGenerationResult, scope: string, taskId: string, providerId: string, apiKey: string, signal?: AbortSignal, baseUrl = OFFICIAL_LIKEAI_BASE_URL, assertOwner = () => {}): Promise<BackendGenerationResult> {
    const next = structuredClone(result);
    const save = async (item: { dataUrl?: string; url?: string; storageKey?: string; bytes?: number; mimeType?: string }, kind: "image" | "video" | "audio", index: number) => {
        const storageKey = browserTaskMediaKey(kind, scope, taskId, index);
        const imageStore = kind === "image" ? await import("@/services/image-storage") : null;
        const mediaStore = kind !== "image" ? await import("@/services/file-storage") : null;
        assertOwner();
        let blob = imageStore ? await imageStore.getImageBlob(storageKey) : await mediaStore!.getMediaBlob(storageKey);
        if (!blob) {
            const downloaded = await fetchBrowserLikeAIArtifact({ url: item.url || item.dataUrl || "", providerId, kind, index, apiKey, signal, baseUrl });
            await withGenerationArtifactCommitLock(scope, async () => {
                assertOwner();
                if (imageStore) await imageStore.setImageBlob(storageKey, downloaded);
                else await mediaStore!.setMediaBlob(storageKey, downloaded);
            });
            blob = downloaded;
        }
        item.storageKey = storageKey;
        item.bytes = blob.size;
        item.mimeType = blob.type;
        item.dataUrl = "";
        item.url = undefined;
    };
    for (const [index, item] of (next.images || []).entries()) await save(item, "image", index);
    if (next.video) await save(next.video, "video", 0);
    if (next.audio) await save(next.audio, "audio", 0);
    return next;
}

export async function fetchBrowserLikeAIArtifact({ url, providerId, kind, index, apiKey, signal, fetchImpl = globalThis.fetch, baseUrl = OFFICIAL_LIKEAI_BASE_URL }: {
    url: string;
    providerId: string;
    kind: "image" | "video" | "audio";
    index: number;
    apiKey: string;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
    baseUrl?: string;
}): Promise<Blob> {
    if ((url && !/^https:\/\//i.test(url)) || !/^[A-Za-z0-9_-]+$/.test(providerId) || !Number.isSafeInteger(index) || index < 0) throw new Error("生成结果标识无效");
    const boundedSignal = () => signal ? AbortSignal.any([signal, AbortSignal.timeout(120_000)]) : AbortSignal.timeout(120_000);
    const qisiVideo = isQisiAPI(baseUrl) && isQisiVideoOrder(providerId);
    if (qisiVideo && (kind !== "video" || index !== 0)) throw new Error("视频订单的结果类型不匹配");
    if (url && !qisiVideo) try {
        // CORS-enabled CDNs can stream directly without routing large media through the website.
        const direct = await fetchImpl(url, { credentials: "omit", referrerPolicy: "no-referrer", signal: boundedSignal() });
        if (direct.ok) return await checkedMediaBlob(direct, kind);
        await direct.body?.cancel();
    } catch (error) { if (signal?.aborted) throw error; }
    signal?.throwIfAborted();
    const service = likeAIService(baseUrl);
    const artifactKind = isQisiAPI(baseUrl) ? `${kind}s` : kind;
    const path = qisiVideo ? `${qisiVideoEndpoint}/orders/${providerId}/video` : `${service.prefix}/task/artifact/${encodeURIComponent(providerId)}/${artifactKind}/${index}`;
    const response = await fetchImpl(path, { headers: { [service.header]: service.bearer ? `Bearer ${apiKey}` : apiKey }, credentials: "omit", cache: "no-store", redirect: "error", signal: boundedSignal() });
    if (!response.ok) {
        await response.body?.cancel();
        throw new Error(response.status === 413 ? "生成结果超出网站转发大小限制，可从原结果链接下载。" : "生成结果下载失败");
    }
    return checkedMediaBlob(response, kind);
}

async function checkedMediaBlob(response: Response, kind: "image" | "video" | "audio") {
    const maximum = 128 * 1024 * 1024;
    const length = Number(response.headers.get("Content-Length") || 0);
    if (length > maximum) {
        await response.body?.cancel();
        throw new Error("生成结果超出本地自动保存上限，可从原结果链接下载。");
    }
    if (!response.body) throw new Error("生成结果为空");
    const reader = response.body.getReader();
    const parts: Uint8Array<ArrayBuffer>[] = [];
    let size = 0;
    try {
        while (true) {
            const item = await reader.read();
            if (item.done) break;
            size += item.value.byteLength;
            if (size > maximum) { await reader.cancel(); throw new Error("生成结果超出本地自动保存上限，可从原结果链接下载。"); }
            parts.push(new Uint8Array(item.value));
        }
    } finally { reader.releaseLock(); }
    if (!size || (length && !response.headers.get("Content-Encoding") && length !== size)) throw new Error("生成结果下载不完整");
    const blob = new Blob(parts);
    const bytes = new Uint8Array(await blob.slice(0, 32).arrayBuffer());
    const ascii = new TextDecoder("latin1").decode(bytes);
    let type = "";
    if (kind === "image") {
        if (bytes.length >= 24 && bytes[0] === 0x89 && ascii.slice(1, 4) === "PNG" && bytes[4] === 13 && bytes[5] === 10 && bytes[6] === 26 && bytes[7] === 10) type = "image/png";
        else if (bytes.length >= 12 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) type = "image/jpeg";
        else if (bytes.length >= 20 && ascii.startsWith("RIFF") && ascii.slice(8, 12) === "WEBP") type = "image/webp";
        else if (bytes.length >= 13 && /^GIF8[79]a/.test(ascii)) type = "image/gif";
        else if (bytes.length >= 24 && ascii.slice(4, 8) === "ftyp" && /avi[fs]/.test(ascii.slice(8))) type = "image/avif";
    } else {
        if (bytes.length >= 24 && ascii.slice(4, 8) === "ftyp") type = `${kind}/mp4`;
        else if (bytes.length >= 16 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) type = `${kind}/webm`;
        else if (bytes.length >= 28 && ascii.startsWith("OggS")) type = `${kind}/ogg`;
        else if (kind === "audio" && bytes.length >= 12 && (ascii.startsWith("ID3") || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0))) type = "audio/mpeg";
        else if (kind === "audio" && bytes.length >= 16 && ascii.startsWith("RIFF") && ascii.slice(8, 12) === "WAVE") type = "audio/wav";
        else if (kind === "audio" && bytes.length >= 12 && ascii.startsWith("fLaC")) type = "audio/flac";
    }
    if (!type) throw new Error("生成结果没有返回有效媒体文件");
    return new Blob([blob], { type });
}
