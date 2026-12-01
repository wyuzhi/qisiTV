import { LIKEAI_SECURE_TRANSPORT_PAUSED, LIKEAI_SECURE_TRANSPORT_MESSAGE, isOfficialLikeAI, isQisiAPI, LEGACY_LIKEAI_BASE_URL } from "@/lib/likeai-service";
import type { CanvasProject } from "@/stores/canvas/use-canvas-store";
import type { BrowserLikeAITaskRecord } from "./browser-likeai-tasks";
import type { ProjectDirectoryHandle } from "./browser-project-folder";
import { deliveryPendingTaskOutcome } from "@/lib/task-outcome";

const safeTaskId = /^browser-[A-Za-z0-9_-]{1,150}$/;
const providerId = /^[A-Za-z0-9_-]{1,256}$/;
const statuses = new Set(["queued", "running", "failed", "cancelled", "succeeded"]);
const modes = new Set(["text", "audio", "image", "video"]);

function rank(record: BrowserLikeAITaskRecord) {
    const { task } = record;
    if (!task.providerRequestId) return 0;
    if (task.stage === "hidden") return 5;
    if (task.resultState === "READY") return 4;
    if (task.status === "succeeded" || task.status === "failed") return 3;
    return 1;
}

/** Folder copies may be opened in independent profiles, which do not share Web Locks. Union evidence instead of replacing a more complete receipt. */
export function reconcileFolderTaskReceipt(current: BrowserLikeAITaskRecord, incoming: BrowserLikeAITaskRecord): BrowserLikeAITaskRecord {
    const a = current.task, b = incoming.task;
    if (a.id !== b.id || a.projectId !== b.projectId || current.mode !== incoming.mode
        || (a.clientOperationId && b.clientOperationId && a.clientOperationId !== b.clientOperationId)
        || (a.providerRequestId && b.providerRequestId && a.providerRequestId !== b.providerRequestId)
        || (current.serviceBaseUrl && incoming.serviceBaseUrl && current.serviceBaseUrl !== incoming.serviceBaseUrl)) {
        throw new Error("同一项目存在冲突的供应商任务回执，请核对原项目文件夹");
    }
    const stronger = rank(incoming) > rank(current) || (rank(incoming) === rank(current) && b.updatedAt > a.updatedAt);
    const state = stronger ? b : a;
    const outputs = new Map((a.outputs || []).map(output => [output.outputIndex, { ...output }]));
    for (const item of b.outputs || []) {
        const existing = outputs.get(item.outputIndex);
        if (existing?.materializedAssetId && item.materializedAssetId && existing.materializedAssetId !== item.materializedAssetId)
            throw new Error("同一任务输出对应两个素材，请核对原项目文件夹");
        if (!existing || !existing.materializedAssetId) outputs.set(item.outputIndex, { ...item });
    }
    const allBound = state.status === "succeeded" && outputs.size > 0 && [...outputs.values()].every(item => Boolean(item.materializedAssetId));
    return { ...current, serviceBaseUrl: current.serviceBaseUrl || incoming.serviceBaseUrl,
        channelId: current.needsChannelSelection && incoming.serviceBaseUrl ? incoming.channelId : current.channelId || incoming.channelId,
        needsChannelSelection: current.needsChannelSelection && incoming.needsChannelSelection,
        task: { ...a, providerRequestId: a.providerRequestId || b.providerRequestId, receiptRecorded: Boolean(a.providerRequestId || b.providerRequestId),
            clientOperationId: a.clientOperationId || b.clientOperationId, clientContext: a.clientContext || b.clientContext,
            ...(a.stage === LIKEAI_SECURE_TRANSPORT_PAUSED || state.stage === LIKEAI_SECURE_TRANSPORT_PAUSED ? { errorCode: state.errorCode, error: state.error } : {}),
            status: state.status, stage: state.stage, resultState: allBound ? "READY" : state.resultState, outcome: state.outcome, updatedAt: state.updatedAt,
            outputs: outputs.size ? [...outputs.values()].sort((left, right) => left.outputIndex - right.outputIndex) : undefined } };
}

/** The on-disk receipt contains routing/identity only. In particular it cannot hold API keys, signed URLs or provider payloads. */
export async function writeFolderTaskReceipt(directory: ProjectDirectoryHandle, record: BrowserLikeAITaskRecord) {
    const { task } = record;
    if (!safeTaskId.test(task.id) || !task.projectId) throw new Error("无法保存缺少项目身份的任务回执");
    const metadata = await directory.getDirectoryHandle(".qisitv", { create: true });
    const receipts = await metadata.getDirectoryHandle("tasks", { create: true });
    const routing = {
        version: 1, id: task.id, projectId: task.projectId, nodeId: task.clientContext?.nodeId,
        clientOperationId: task.clientOperationId, providerRequestId: task.providerRequestId, mode: record.mode,
        baseUrl: record.needsChannelSelection ? undefined : record.serviceBaseUrl ?? LEGACY_LIKEAI_BASE_URL,
        channelId: record.channelId, model: task.model, status: task.status, stage: task.stage, resultState: task.resultState,
        outputs: task.outputs?.map(({ outputIndex, mediaType, providerArtifactRef, materializedAssetId }) => ({outputIndex, mediaType, providerArtifactRef, materializedAssetId})),
    };
    // A stale profile can add its own observation, but can never replace the upstream ID or a bound output from another profile.
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(routing))));
    const hash = [...digest].map(byte => byte.toString(16).padStart(2, "0")).join("");
    const file = await receipts.getFileHandle(task.id + "." + hash + ".json", { create: true });
    if ((await file.getFile()).size) return;
    const writer = await file.createWritable();
    try {
        await writer.write(JSON.stringify({ ...routing, createdAt: task.createdAt, updatedAt: task.updatedAt }));
        await writer.close();
    } catch (error) { await writer.abort().catch(() => {}); throw error; }
}

export async function readFolderTaskReceipts(directory: ProjectDirectoryHandle, projectId: string, taskId?: string): Promise<BrowserLikeAITaskRecord[]> {
    let receipts: ProjectDirectoryHandle;
    try { receipts = await (await directory.getDirectoryHandle(".qisitv")).getDirectoryHandle("tasks"); }
    catch (error) { if ((error as Error).name === "NotFoundError") return []; throw error; }
    const result = new Map<string, BrowserLikeAITaskRecord>();
    for await (const entry of receipts.values()) {
        if (entry.kind !== "file" || !entry.name.endsWith(".json") || (taskId && !entry.name.startsWith(taskId + "."))) continue;
        const file = await entry.getFile();
        if (!file.size) continue; // Uncommitted first atomic write.
        if (file.size > 64_000) throw new Error("项目任务回执超过大小限制");
        const value = JSON.parse(await file.text());
        const fileId = entry.name.replace(/(?:\.[a-f0-9]{64})?\.json$/, "");
        if (!value || value.version !== 1 || !safeTaskId.test(value.id) || fileId !== value.id || value.projectId !== projectId
            || !modes.has(value.mode) || !statuses.has(value.status) || (value.baseUrl !== undefined && !isQisiAPI(value.baseUrl) && !isOfficialLikeAI(value.baseUrl))
            || (value.providerRequestId !== undefined && (typeof value.providerRequestId !== "string" || !providerId.test(value.providerRequestId)))
            || typeof value.channelId !== "string" || typeof value.createdAt !== "string" || typeof value.updatedAt !== "string") {
            throw new Error("项目任务回执与原项目不匹配");
        }
        const outputs = Array.isArray(value.outputs) ? value.outputs.map((o: Record<string, unknown>) => {
            if (!o || !Number.isSafeInteger(o.outputIndex) || Number(o.outputIndex) < 0 || !["image", "video", "audio"].includes(String(o.mediaType))
                || typeof o.providerArtifactRef !== "string" || !/^(?:video|audio|image):[^/\\\s]{1,500}$/.test(o.providerArtifactRef)
                || (o.materializedAssetId !== undefined && typeof o.materializedAssetId !== "string")) throw new Error("项目任务输出回执无效");
            return { outputIndex: Number(o.outputIndex), mediaType: o.mediaType as "image" | "video" | "audio", providerArtifactRef: o.providerArtifactRef, materializedAssetId: o.materializedAssetId as string | undefined };
        }) : undefined;
        const snapshot: BrowserLikeAITaskRecord = {
            channelId: value.channelId, serviceBaseUrl: value.baseUrl, needsChannelSelection: !value.baseUrl, fromFolder: true, mode: value.mode, downloaded: false,
            task: { id: value.id, type: "canvas_" + value.mode, projectId, provider: "likeai",
                model: typeof value.model === "string" ? value.model : undefined, prompt: "", attempts: 1, status: value.status, outputs,
                stage: typeof value.stage === "string" ? value.stage : undefined,
                resultState: ["READY", "FAILED_RETRYABLE", "PENDING_MATERIALIZATION"].includes(value.resultState) ? value.resultState : undefined,
                providerRequestId: value.providerRequestId, receiptRecorded: Boolean(value.providerRequestId),
                outcome: (!value.baseUrl || value.stage === LIKEAI_SECURE_TRANSPORT_PAUSED) && value.providerRequestId && value.resultState !== "READY" && value.status !== "failed" ? deliveryPendingTaskOutcome() : undefined,
                ...(value.stage === LIKEAI_SECURE_TRANSPORT_PAUSED ? { errorCode: LIKEAI_SECURE_TRANSPORT_PAUSED, error: LIKEAI_SECURE_TRANSPORT_MESSAGE } : {}),
                clientOperationId: typeof value.clientOperationId === "string" ? value.clientOperationId : undefined,
                clientContext: typeof value.nodeId === "string" ? { nodeId: value.nodeId } : undefined, createdAt: value.createdAt, updatedAt: value.updatedAt,
            },
        };
        const current = result.get(value.id);
        result.set(value.id, current ? reconcileFolderTaskReceipt(current, snapshot) : snapshot);
    }
    return [...result.values()];
}

/** Old folders only embedded the original provider ID and the selected model on their nodes. Ask which service owns the ID before querying. */
export function legacyNodeTaskReceipts(project: CanvasProject): BrowserLikeAITaskRecord[] {
    const tasks = new Map<string, BrowserLikeAITaskRecord>();
    for (const node of project.nodes) {
        const meta = node.metadata;
        if (!meta?.taskId || !safeTaskId.test(meta.taskId) || !meta.taskProviderRequestId || !providerId.test(meta.taskProviderRequestId) || tasks.has(meta.taskId)) continue;
        const mode = meta.taskType?.replace(/^canvas_/, "") || node.type;
        if (!modes.has(mode)) continue;
        const status = meta.taskStatus && statuses.has(meta.taskStatus) ? meta.taskStatus as BrowserLikeAITaskRecord["task"]["status"] : "running";
        const createdAt = meta.taskCreatedAt || project.createdAt;
        const [channelId, ...model] = (meta.model || "").split("::");
        tasks.set(meta.taskId, {
            channelId: model.length ? channelId : "", mode: mode as BrowserLikeAITaskRecord["mode"], fromFolder: true, needsChannelSelection: true, downloaded: false,
            task: { id: meta.taskId, type: "canvas_" + mode, projectId: project.id, provider: "likeai", model: model.join("::") || meta.model, prompt: meta.prompt || "",
                status, stage: meta.taskStage, resultState: meta.status === "success" && meta.content ? "READY" : undefined,
                providerRequestId: meta.taskProviderRequestId, receiptRecorded: true, attempts: 1, clientOperationId: meta.taskClientOperationId,
                outcome: meta.status === "success" && meta.content || status === "failed" ? undefined : deliveryPendingTaskOutcome(),
                clientContext: { nodeId: node.id }, createdAt, updatedAt: meta.taskUpdatedAt || createdAt },
        });
    }
    return [...tasks.values()];
}
