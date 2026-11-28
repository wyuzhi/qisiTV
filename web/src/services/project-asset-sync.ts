import { lookupWorkspaceAssetsByIds } from "@/services/api/workspace-assets";
import { assetResourceId, canvasNodeResourceId, canvasNodeToAsset, declaredCanvasNodeAssetCategory, findCanvasNodeAsset, type CanvasAssetSource } from "@/lib/canvas/canvas-node-asset";
import { canvasVideoAssetPreviewUrl } from "@/lib/canvas/canvas-media-preview";
import { readImageMeta } from "@/lib/image-utils";
import { parseAssetRecord } from "@/lib/asset-record";
import { parseBackendGenerationResult, type BackendGenerationResult } from "@/services/api/generation-task";
import { ApiError, http } from "@/services/api/request";
import { resourceIdFromStorageKey, resourceStorageKey, uploadResourceFile } from "@/services/api/resources";
import { parseWorkspaceAssetPayloads } from "@/lib/workspace-asset-normalize";
import { getWorkspaceAsset } from "@/services/api/workspace-data";
import { isLocalWorkspaceMode } from "@/services/workspace-mode";
import { queryGenerationTask, type GenerationTask, type GenerationTaskOutput } from "@/services/api/task-center";
import { getMediaBlob, resolveMediaUrl, setMediaBlob } from "@/services/file-storage";
import { createGenerationTaskMaterializer, createIdempotentMaterializeOutput, materializeEffectKey, type MaterializeGenerationTaskOutput } from "@/services/generation-task-materializer";
import { withGenerationArtifactCommitLock } from "@/services/generation-asset-repository";
import { getImageBlob, resolveImageUrl, setImageBlob } from "@/services/image-storage";
import { generationArtifactStorageKey, loadOrStoreGenerationArtifact } from "@/services/generation-artifact-sink";
import { createProviderNeutralGenerationTaskEffectStore } from "@/services/provider-neutral-generation-effects";
import { getActiveUserScope } from "@/lib/user-scope";
import { isBrowserWorkspace, isEngineWebsite } from "@/services/browser-workspace";
import { captureEngineSessionGuard } from "@/services/engine-session";
import { runGenerationConsumer } from "@/services/generation-consumer-lifecycle";
import { recordDeletedGenerationAssetIds } from "@/stores/asset-store-drafts";
import {
    flushAssetStorePersistence, restoreBrowserTaskAsset,
    generationAssetId,
    hydrateAssetStoreDrafts,
    isDeletedGenerationAsset,
    runAssetStoreProjection,
    useAssetStore,
    type Asset,
    type AssetCategory,
    type NewAsset,
} from "@/stores/use-asset-store";
import type { CanvasNodeData } from "@/types/canvas";
import { persistWorkspaceAssetLink } from "@/services/workspace-asset-repository";
import { usesWorkspaceAssetLibraryApi } from "@/services/workspace-asset-read";
import { usesBrowserLocalResourceStore, workspaceAssetHasCanonicalMediaPersist } from "@/services/workspace-resource-storage";
import { bindBackendConversationMessageResult, type BindBackendConversationMessageRuntime } from "@/services/conversation-generation-consumer";
import type { StoredCreationConversation } from "@/services/creation-conversation-store";

function throwIfAborted(signal?: AbortSignal) {
    if (signal?.aborted) throw new DOMException("The operation was aborted", "AbortError");
}

export type EnsureCanvasNodeAssetOptions = {
    canvasId: string;
    domainProjectId?: string;
    node: CanvasNodeData;
    source: CanvasAssetSource;
    taskId?: string;
    category?: AssetCategory;
    folderId?: string;
    signal?: AbortSignal;
};

export type CanvasNodeAssetResult = {
    assetId: string;
    created: boolean;
    linkedToProject: boolean;
    confirmed: boolean;
};

type MaterializedLocalAssetDependencies = {
    localWorkspace: () => boolean;
    putAsset: (id: string, asset: Asset) => Promise<void>;
};

const defaultMaterializedLocalAssetDependencies: MaterializedLocalAssetDependencies = {
    localWorkspace: isLocalWorkspaceMode,
    putAsset: async (id, asset) => {
        await http.put(`/assets/${encodeURIComponent(id)}`, { asset });
    },
};

/** Register a generated Resource-backed asset before a canvas snapshot can reference it. */
export async function registerMaterializedLocalAsset(
    asset: Asset,
    dependencies: MaterializedLocalAssetDependencies = defaultMaterializedLocalAssetDependencies,
) {
    if (!dependencies.localWorkspace()) return;
    const storageKey = "storageKey" in asset.data ? asset.data.storageKey : undefined;
    if (!storageKey || !resourceIdFromStorageKey(storageKey)) return;
    await dependencies.putAsset(asset.id, asset);
}

export async function registerMaterializedTaskAssets(
    task: Pick<GenerationTask, "outputs">,
    assets: Asset[],
    register: (asset: Asset) => Promise<void> = registerMaterializedLocalAsset,
) {
    const assetsById = new Map(assets.map((asset) => [asset.id, asset]));
    for (const output of task.outputs || []) {
        if (!output.materializedAssetId) continue;
        const asset = assetsById.get(output.materializedAssetId);
        if (asset) await register(asset);
    }
}

const pendingAssetSyncs = new Map<string, Promise<CanvasNodeAssetResult>>();
const DEFAULT_RATE_LIMIT_RETRY_MS = 60_000;
const MAX_RATE_LIMIT_RETRY_MS = 5 * 60_000;

type CanvasAssetSyncRetryOptions = {
    signal?: AbortSignal;
    maxRetries?: number;
    wait?: (delayMs: number, signal?: AbortSignal) => Promise<void>;
};

function waitForCanvasAssetSyncRetry(delayMs: number, signal?: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
            reject(new DOMException("The operation was aborted", "AbortError"));
            return;
        }
        const timer = globalThis.setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, delayMs);
        const onAbort = () => {
            globalThis.clearTimeout(timer);
            reject(new DOMException("The operation was aborted", "AbortError"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

export async function retryCanvasAssetSyncAfterRateLimit<T>(operation: () => Promise<T>, options: CanvasAssetSyncRetryOptions = {}): Promise<T> {
    const maxRetries = Math.max(0, options.maxRetries ?? 2);
    const wait = options.wait ?? waitForCanvasAssetSyncRetry;
    for (let attempt = 0; ; attempt += 1) {
        throwIfAborted(options.signal);
        try {
            return await operation();
        } catch (error) {
            if (!(error instanceof ApiError) || error.status !== 429 || attempt >= maxRetries) throw error;
            const delayMs = Math.min(MAX_RATE_LIMIT_RETRY_MS, Math.max(0, error.retryAfterMs ?? DEFAULT_RATE_LIMIT_RETRY_MS));
            await wait(delayMs, options.signal);
        }
    }
}

export function ensureCanvasNodeAsset(options: EnsureCanvasNodeAssetOptions) {
    const identity = options.taskId || options.node.metadata?.taskId || options.node.metadata?.storageKey || options.node.id;
    const key = [getActiveUserScope(), options.domainProjectId || "personal", options.canvasId, options.node.id, identity].join(":");
    const pending = pendingAssetSyncs.get(key);
    if (pending) return pending;
    const request = runGenerationConsumer(options.signal, (signal) => persistCanvasNodeAsset({ ...options, signal })).finally(() => pendingAssetSyncs.delete(key));
    pendingAssetSyncs.set(key, request);
    return request;
}

type CanonicalGenerationIdentity = {
    generationTaskId?: string;
    outputIndex: number;
    canonicalId?: string;
};

async function resolveCanonicalGenerationIdentity(options: EnsureCanvasNodeAssetOptions): Promise<CanonicalGenerationIdentity> {
    const generationTaskId = (options.taskId || options.node.metadata?.taskId)?.trim() || undefined;
    const outputIndex = Math.max(0, Math.trunc(options.node.metadata?.taskOutputIndex ?? 0));
    const canonicalId =
        generationTaskId && typeof crypto !== "undefined" && crypto.subtle
            ? await generationAssetId(materializeEffectKey(generationTaskId, outputIndex))
            : undefined;
    return { generationTaskId, outputIndex, canonicalId };
}

async function lookupBackendCanvasAssetsByIds(
    ids: string[],
    options: EnsureCanvasNodeAssetOptions,
): Promise<Asset | undefined> {
    if (!ids.length) return undefined;
    try {
        const result = await lookupWorkspaceAssetsByIds(ids, { signal: options.signal });
        throwIfAborted(options.signal);
        const remoteAssets = parseWorkspaceAssetPayloads(result.assets);
        if (!remoteAssets.length) return undefined;
        const matched = findCanvasNodeAsset(remoteAssets, options.node, options.canvasId, options.taskId);
        if (!matched) return undefined;
        runAssetStoreProjection(() => {
            useAssetStore.setState((state) => {
                if (state.assets.some((item) => item.id === matched.id)) return state;
                return { assets: [matched, ...state.assets] };
            });
        });
        return matched;
    } catch (error) {
        if (error instanceof ApiError && (error.status === 404 || error.code === 404)) return undefined;
        throw error;
    }
}

async function lookupExistingBackendCanvasAsset(
    options: EnsureCanvasNodeAssetOptions,
    identity: CanonicalGenerationIdentity,
): Promise<Asset | undefined> {
    if (!usesWorkspaceAssetLibraryApi()) return undefined;
    const candidateIds: string[] = [];
    const explicitId = options.node.metadata?.assetId?.trim();
    if (explicitId) candidateIds.push(explicitId);
    if (identity.canonicalId && !candidateIds.includes(identity.canonicalId)) {
        candidateIds.push(identity.canonicalId);
    }
    return lookupBackendCanvasAssetsByIds(candidateIds, options);
}

type BackendGenerationAssetAvailability =
    | { state: "found"; asset: Asset }
    | { state: "deleted" | "delivering" | "missing_task" };

async function checkBackendGenerationAssetAvailability(
    options: EnsureCanvasNodeAssetOptions,
    identity: CanonicalGenerationIdentity,
    scope: string,
): Promise<BackendGenerationAssetAvailability> {
    if (!identity.generationTaskId) return { state: "missing_task" };
    let task: GenerationTask;
    try {
        task = await queryGenerationTask(identity.generationTaskId, { signal: options.signal });
        throwIfAborted(options.signal);
    } catch (error) {
        if (error instanceof ApiError && (error.status === 404 || error.code === 404)) {
            return { state: "missing_task" };
        }
        throw error;
    }
    if (!task || !task.id) return { state: "missing_task" };
    const output = task.outputs?.find((item) => item.outputIndex === identity.outputIndex);
    const materializedId = output?.materializedAssetId?.trim();
    if (materializedId) {
        const matched = await lookupBackendCanvasAssetsByIds([materializedId], options);
        return matched ? { state: "found", asset: matched } : { state: "deleted" };
    }
    if (output?.materializationErrorCode === "asset_deleted" || task.resultState === "FAILED_PERMANENT") {
        if (identity.canonicalId) recordDeletedGenerationAssetIds(scope, [identity.canonicalId]);
        return { state: "deleted" };
    }
    if (
        task.status === "queued" ||
        task.status === "running" ||
        (task.status === "succeeded" && (task.resultState !== "READY" || Boolean(task.outputs?.length)))
    ) {
        return { state: "delivering" };
    }
    return { state: "missing_task" };
}

async function persistCanvasNodeAsset(options: EnsureCanvasNodeAssetOptions): Promise<CanvasNodeAssetResult> {
    throwIfAborted(options.signal);
    const scope = getActiveUserScope();
    const explicitId = options.node.metadata?.assetId?.trim();
    const identity = await resolveCanonicalGenerationIdentity(options);
    if (options.source !== "canvas-manual" && (identity.canonicalId || explicitId)) {
        await hydrateAssetStoreDrafts(scope);
        throwIfAborted(options.signal);
        if (
            (identity.canonicalId && isDeletedGenerationAsset(scope, identity.canonicalId)) ||
            (explicitId && isDeletedGenerationAsset(scope, explicitId))
        ) {
            return { assetId: "", created: false, linkedToProject: false, confirmed: false };
        }
    }
    const store = useAssetStore.getState();
    let asset = findCanvasNodeAsset(store.assets, options.node, options.canvasId, options.taskId);
    if (!asset) {
        asset = await lookupExistingBackendCanvasAsset(options, identity);
    }
    if (!asset && options.source !== "canvas-manual" && usesWorkspaceAssetLibraryApi() && identity.generationTaskId) {
        const availability = await checkBackendGenerationAssetAvailability(options, identity, scope);
        if (availability.state === "found") {
            asset = availability.asset;
        } else if (availability.state === "deleted" || availability.state === "delivering") {
            return { assetId: "", created: false, linkedToProject: false, confirmed: false };
        }
    }
    const declaredCategory = options.category || declaredCanvasNodeAssetCategory(options.node);
    let created = false;
    if (!asset) {
        const input = canvasNodeToAsset(options.node, { canvasId: options.canvasId, source: options.source, taskId: options.taskId });
        if (!input) throw new Error("当前节点没有可保存的素材内容");
        const nextInput = options.source === "canvas-manual"
            ? { ...input, metadata: { ...input.metadata, savedToLibrary: true, source: "canvas-manual" } }
            : input;
        const assetId = store.addAsset(options.category ? { ...nextInput, category: options.category } : nextInput);
        asset = useAssetStore.getState().assets.find((item) => item.id === assetId);
        created = true;
    }
    if (!asset) throw new Error("素材写入本地失败");
    const inferredResourceId = canvasNodeResourceId(options.node) || assetResourceId(asset);
    const canonicalStorageKey = inferredResourceId ? `resource:${inferredResourceId}` : undefined;
    const currentStorageKey = "storageKey" in asset.data ? asset.data.storageKey : undefined;
    const promoteToLibrary = options.source === "canvas-manual" && (asset.metadata?.savedToLibrary !== true || asset.metadata?.source !== "canvas-manual");
    const nextMetadata = promoteToLibrary
        ? { ...asset.metadata, savedToLibrary: true, source: "canvas-manual" }
        : asset.metadata;
    if (canonicalStorageKey && asset.kind !== "text" && asset.kind !== "entity" && (!resourceIdFromStorageKey(currentStorageKey) || asset.pendingRemoteUpload)) {
        store.updateAsset(asset.id, {
            ...(declaredCategory && asset.category !== declaredCategory ? { category: declaredCategory } : {}),
            pendingRemoteUpload: false,
            remoteUploadError: undefined,
            data: { ...asset.data, storageKey: canonicalStorageKey } as Asset["data"],
            metadata: { ...nextMetadata, resourceKey: canonicalStorageKey },
        });
        asset = useAssetStore.getState().assets.find((item) => item.id === asset?.id) || asset;
    } else if ((declaredCategory && asset.category !== declaredCategory) || promoteToLibrary) {
        store.updateAsset(asset.id, {
            ...(declaredCategory && asset.category !== declaredCategory ? { category: declaredCategory } : {}),
            ...(promoteToLibrary ? { metadata: nextMetadata } : {}),
        });
        asset = useAssetStore.getState().assets.find((item) => item.id === asset?.id) || asset;
    }
    const storageKey = "storageKey" in asset.data ? asset.data.storageKey : undefined;
    const confirmed = workspaceAssetHasCanonicalMediaPersist(asset);
    if (!confirmed) {
        await flushAssetStorePersistence();
        return { assetId: asset.id, created, linkedToProject: false, confirmed: false };
    }
    // Browser-local IndexedDB is the durable store, but a proxied Go canvas
    // repository still requires an owned Asset for resource: keys. Desktop and
    // hosted commits go through persistWorkspaceAssetLink's typed APIs instead.
    if (usesBrowserLocalResourceStore() && isLocalWorkspaceMode() && storageKey && resourceIdFromStorageKey(storageKey)) {
        await http.put(`/assets/${encodeURIComponent(asset.id)}`, { asset }, { signal: options.signal });
        throwIfAborted(options.signal);
    }
    await persistWorkspaceAssetLink({
        asset,
        domainProjectId: options.domainProjectId,
        category: declaredCategory,
        folderId: options.folderId,
        source: "canvas",
        signal: options.signal,
    });
    return { assetId: asset.id, created, linkedToProject: Boolean(options.domainProjectId), confirmed: true };
}

function generationTaskResult(task: GenerationTask): BackendGenerationResult {
    if (task.resultJson || task.outputs?.some((output) => Boolean(output.resourceId?.trim()))) return parseBackendGenerationResult(task);
    if (!task.previewUrl) return {};
    return task.previewKind === "video" ? { mode: "video", video: { dataUrl: task.previewUrl } } : { mode: "image", images: [{ dataUrl: task.previewUrl }] };
}

export function projectGenerationTaskResult(task: GenerationTask, result?: BackendGenerationResult): GenerationTask {
    const projectedResult = result ?? generationTaskResult(task);
    const projectedOutputs: GenerationTaskOutput[] = projectedResult.images?.length
        ? projectedResult.images.map((image, outputIndex) => ({
              outputIndex,
              mediaType: "image" as const,
              ...(image.storageKey ? { providerArtifactRef: image.storageKey } : {}),
          }))
        : projectedResult.video
          ? [
                {
                    outputIndex: 0,
                    mediaType: "video" as const,
                    ...(projectedResult.video.storageKey ? { providerArtifactRef: projectedResult.video.storageKey } : {}),
                },
            ]
          : projectedResult.audio
            ? [
                  {
                      outputIndex: 0,
                      mediaType: "audio" as const,
                      ...(projectedResult.audio.storageKey ? { providerArtifactRef: projectedResult.audio.storageKey } : {}),
                  },
              ]
            : (task.outputs?.map((output) => ({ ...output })) ?? []);
    const delivered = new Map((task.outputs || []).map((output) => [output.outputIndex, output]));
    const outputs = projectedOutputs.map((output) => {
        const existing = delivered.get(output.outputIndex);
        if (!existing?.materializedAssetId && !existing?.resourceId) return output;
        return {
            ...output,
            ...(existing.resourceId ? { resourceId: existing.resourceId } : {}),
            ...(existing.materializedAssetId ? { materializedAssetId: existing.materializedAssetId } : {}),
            ...(existing.materializationErrorCode ? { materializationErrorCode: existing.materializationErrorCode } : {}),
        };
    });

    return {
        ...task,
        ...(result ? { resultJson: JSON.stringify(result) } : {}),
        outputs,
        ...(task.status === "succeeded" && outputs.length && !outputs.every((output) => output.materializedAssetId) ? { resultState: "PENDING_MATERIALIZATION" as const } : {}),
    };
}

export function hasBackendDeliveredGenerationOutputs(task: Pick<GenerationTask, "outputs">) {
    return (task.outputs || []).some((output) => Boolean(output.materializedAssetId));
}

export type HydrateBackendGeneratedAssetDependencies = {
    getAsset?: (id: string, signal?: AbortSignal) => Promise<{ asset: Asset }>;
    readAssets?: () => Asset[];
    writeAsset?: (asset: Asset) => void;
};

const defaultHydrateBackendGeneratedAssetDependencies: HydrateBackendGeneratedAssetDependencies = {
    getAsset: (id, signal) => getWorkspaceAsset(id, signal).then((payload) => ({ asset: payload.asset })),
    readAssets: () => useAssetStore.getState().assets,
    writeAsset: (asset) => {
        useAssetStore.setState((state) => (state.assets.some((item) => item.id === asset.id) ? state : { assets: [asset, ...state.assets] }));
    },
};

export async function hydrateBackendGeneratedAsset(
    assetId: string,
    signal?: AbortSignal,
    dependencies: HydrateBackendGeneratedAssetDependencies = defaultHydrateBackendGeneratedAssetDependencies,
) {
    throwIfAborted(signal);
    const id = assetId.trim();
    if (!id) throw new Error("任务产物尚未由后端交付");
    const getAsset = dependencies.getAsset ?? ((id, signal) => getWorkspaceAsset(id, signal).then((payload) => ({ asset: payload.asset })));
    const readAssets = dependencies.readAssets ?? defaultHydrateBackendGeneratedAssetDependencies.readAssets!;
    const writeAsset = dependencies.writeAsset ?? defaultHydrateBackendGeneratedAssetDependencies.writeAsset!;
    const existing = readAssets().find((asset) => asset.id === id);
    if (existing) return existing;
    const payload = await getAsset(id, signal);
    throwIfAborted(signal);
    const asset = parseAssetRecord(payload.asset);
    writeAsset(asset);
    return asset;
}

export async function hydrateBackendGeneratedOutputs(
    task: Pick<GenerationTask, "outputs">,
    signal?: AbortSignal,
    dependencies: HydrateBackendGeneratedAssetDependencies = defaultHydrateBackendGeneratedAssetDependencies,
) {
    for (const output of task.outputs || []) {
        if (!output.materializedAssetId) continue;
        await hydrateBackendGeneratedAsset(output.materializedAssetId, signal, dependencies);
    }
}

async function storedGenerationImage(result: NonNullable<BackendGenerationResult["images"]>[number], effectKey: string, scope: string, signal?: AbortSignal) {
    throwIfAborted(signal);
    if (result.storageKey) {
        const url = await resolveImageUrl(result.storageKey, result.dataUrl, { cacheMiss: true });
        if (!url) throw new Error("图片结果资源不可用");
        const meta = result.width && result.height ? undefined : await readImageMeta(url, signal);
        throwIfAborted(signal);
        return {
            url,
            storageKey: result.storageKey,
            width: result.width || meta?.width || 1024,
            height: result.height || meta?.height || 1024,
            bytes: result.bytes || 0,
            mimeType: result.mimeType || "image/png",
        };
    }
    const storageKey = generationArtifactStorageKey(effectKey, "image", scope);
    if (!usesBrowserLocalResourceStore()) {
        const saved = await persistGenerationMedia(result.dataUrl, "image", storageKey, scope, signal);
        return { ...saved, width: saved.width || result.width || 1024, height: saved.height || result.height || 1024 };
    }
    const blob = await loadOrStoreGenerationArtifact({
        effectKey: storageKey,
        read: (key) => getImageBlob(key),
        materialize: () => fetchGenerationBlob(result.dataUrl, signal),
        write: async (key, artifact) => {
            await setImageBlob(key, artifact);
        },
    });
    throwIfAborted(signal);
    const url = await resolveImageUrl(storageKey);
    throwIfAborted(signal);
    if (!url) throw new Error("图片结果资源不可用");
    const meta = result.width && result.height ? undefined : await readImageMeta(url, signal);
    throwIfAborted(signal);
    return {
        url,
        storageKey,
        width: result.width || meta?.width || 1024,
        height: result.height || meta?.height || 1024,
        bytes: result.bytes || blob.size,
        mimeType: result.mimeType || blob.type || "image/png",
    };
}

async function storedGenerationMedia(dataUrl: string, effectKey: string, mediaType: "video" | "audio", metadata: { width?: number; height?: number; durationMs?: number; bytes?: number; mimeType: string }, scope: string, signal?: AbortSignal) {
    throwIfAborted(signal);
    const storageKey = generationArtifactStorageKey(effectKey, mediaType, scope);
    if (!usesBrowserLocalResourceStore()) {
        const saved = await persistGenerationMedia(dataUrl, mediaType, storageKey, scope, signal);
        return { ...metadata, ...saved };
    }
    const blob = await loadOrStoreGenerationArtifact({
        effectKey: storageKey,
        read: (key) => getMediaBlob(key),
        materialize: () => fetchGenerationBlob(dataUrl, signal),
        write: async (key, artifact) => {
            await setMediaBlob(key, artifact);
        },
    });
    throwIfAborted(signal);
    const url = await resolveMediaUrl(storageKey);
    throwIfAborted(signal);
    if (!url) throw new Error(`${mediaType === "video" ? "视频" : "音频"}结果资源不可用`);
    return {
        url,
        storageKey,
        width: metadata.width,
        height: metadata.height,
        durationMs: metadata.durationMs,
        bytes: metadata.bytes || blob.size,
        mimeType: metadata.mimeType || blob.type,
    };
}

async function fetchGenerationBlob(url: string, signal?: AbortSignal) {
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error(`生成结果下载失败（${response.status}）`);
    const blob = await response.blob();
    if (!blob.size) throw new Error("生成结果为空，尚未保存");
    return blob;
}

async function persistGenerationMedia(url: string, kind: "image" | "video" | "audio", idempotencyKey: string, scope: string, signal?: AbortSignal) {
    const assertSession = isEngineWebsite() ? captureEngineSessionGuard() : () => {};
    const assertCurrent = () => {
        throwIfAborted(signal);
        assertSession();
        if (getActiveUserScope() !== scope) throw new DOMException("工作区已切换，请重新读取生成结果", "AbortError");
    };
    assertCurrent();
    const blob = await fetchGenerationBlob(url, signal);
    assertCurrent();
    const resource = await uploadResourceFile(blob, kind, { idempotencyKey });
    assertCurrent();
    const storageKey = resourceStorageKey(resource.id);
    const savedUrl = await (kind === "image" ? resolveImageUrl(storageKey, "", { cacheMiss: true }) : resolveMediaUrl(storageKey));
    assertCurrent();
    if (!savedUrl) throw new Error("生成结果已写入本机，但暂时无法读取");
    return { storageKey, url: savedUrl, width: resource.width, height: resource.height, durationMs: resource.durationMs, bytes: resource.size || blob.size, mimeType: resource.mimeType || blob.type };
}

async function generationOutputAsset(input: Parameters<MaterializeGenerationTaskOutput>[0], scope: string): Promise<NewAsset> {
    throwIfAborted(input.signal);
    const result = generationTaskResult(input.task);
    const metadata = {
        source: "generation-task",
        generationEffectKey: input.effectKey,
        taskId: input.task.id,
        outputIndex: input.output.outputIndex,
        conversationId: input.task.clientContext?.conversationId,
        messageId: input.task.clientContext?.messageId,
        batchIndex: input.task.clientContext?.batchIndex,
    };

    if (input.output.mediaType === "image") {
        const image = result.images?.[input.output.outputIndex];
        if (!image) throw new Error("生成任务缺少图片输出");
        const stored = await storedGenerationImage(image, input.effectKey, scope, input.signal);
        return {
            kind: "image",
            title: "生成图片",
            coverUrl: stored.url,
            tags: ["生成"],
            status: "confirmed",
            source: "生成任务",
            metadata,
            data: {
                dataUrl: stored.url,
                storageKey: stored.storageKey,
                width: stored.width,
                height: stored.height,
                bytes: stored.bytes,
                mimeType: stored.mimeType,
            },
        };
    }

    if (input.output.mediaType === "video") {
        const video = result.video;
        if (!video) throw new Error("生成任务缺少视频输出");
        const videoSource = video.dataUrl || video.url || "";
        if (!video.storageKey && !videoSource) throw new Error("生成任务缺少视频输出");
        const stored = video.storageKey
            ? {
                  url: await resolveMediaUrl(video.storageKey, videoSource),
                  storageKey: video.storageKey,
                  width: video.width || 0,
                  height: video.height || 0,
                  durationMs: video.durationMs,
                  bytes: video.bytes || 0,
                  mimeType: video.mimeType || "video/mp4",
              }
            : await storedGenerationMedia(
                  videoSource,
                  input.effectKey,
                  "video",
                  {
                      width: video.width,
                      height: video.height,
                      durationMs: video.durationMs,
                      bytes: video.bytes,
                      mimeType: video.mimeType || "video/mp4",
                  },
                  scope,
                  input.signal,
              );
        if (!stored.url) throw new Error("视频结果资源不可用");
        return {
            kind: "video",
            title: "生成视频",
            coverUrl: canvasVideoAssetPreviewUrl(stored.url),
            tags: ["生成"],
            status: "confirmed",
            source: "生成任务",
            metadata,
            data: {
                url: stored.url,
                storageKey: stored.storageKey,
                width: stored.width || 0,
                height: stored.height || 0,
                durationMs: stored.durationMs,
                bytes: stored.bytes,
                mimeType: stored.mimeType || "video/mp4",
            },
        };
    }

    const audio = result.audio;
    if (!audio) throw new Error("生成任务缺少音频输出");
    const stored = audio.storageKey
        ? {
              url: await resolveMediaUrl(audio.storageKey, audio.dataUrl),
              storageKey: audio.storageKey,
              durationMs: audio.durationMs,
              bytes: audio.bytes || 0,
              mimeType: audio.mimeType || "audio/mpeg",
          }
        : await storedGenerationMedia(
              audio.dataUrl,
              input.effectKey,
              "audio",
              {
                  durationMs: audio.durationMs,
                  bytes: audio.bytes,
                  mimeType: audio.mimeType || "audio/mpeg",
              },
              scope,
              input.signal,
          );
    if (!stored.url) throw new Error("音频结果资源不可用");
    return {
        kind: "audio",
        title: "生成音频",
        coverUrl: "",
        tags: ["生成"],
        status: "confirmed",
        source: "生成任务",
        metadata,
        data: {
            url: stored.url,
            storageKey: stored.storageKey,
            durationMs: stored.durationMs,
            bytes: stored.bytes,
            mimeType: stored.mimeType || "audio/mpeg",
        },
    };
}

const materializeGenerationOutput: MaterializeGenerationTaskOutput = createIdempotentMaterializeOutput({
    async insertOrReturnAsset(input) {
        const scope = getActiveUserScope();
        const assetId = await withGenerationArtifactCommitLock(
            scope,
            async () => {
                throwIfAborted(input.signal);
                const asset = await generationOutputAsset(input, scope);
                throwIfAborted(input.signal);
                const createdAssetId = await useAssetStore.getState().addGenerationAsset(input.effectKey, asset, input.signal);
                throwIfAborted(input.signal);
                return createdAssetId;
            },
            { requireCrossRealmLock: true },
        );
        return assetId;
    },
});

const defaultGenerationTaskMaterializer = createGenerationTaskMaterializer({
    effects: createProviderNeutralGenerationTaskEffectStore(),
    materializeOutput: materializeGenerationOutput,
});

export async function materializeGenerationTaskAssets(task: GenerationTask, signal?: AbortSignal): Promise<GenerationTask> {
    const browserReceipt = isBrowserWorkspace() && task.id.startsWith("browser-");
    if (!browserReceipt && hasBackendDeliveredGenerationOutputs(task)) {
        await hydrateBackendGeneratedOutputs(task, signal);
        throwIfAborted(signal);
        return task;
    }
    const materialized = await defaultGenerationTaskMaterializer.materialize(projectGenerationTaskResult(task), signal);
    if (browserReceipt) {
        // Another tab may have committed the asset without publishing it into this tab's memory.
        for (const output of materialized.outputs || []) {
            if (useAssetStore.getState().assets.some(asset => asset.id === output.materializedAssetId)) continue;
            if (!output.materializedAssetId || !output.providerArtifactRef) throw new Error("生成回执缺少本地素材");
            await restoreBrowserTaskAsset(output.materializedAssetId, materializeEffectKey(task.id, output.outputIndex), output.providerArtifactRef, signal);
        }
    }
    await registerMaterializedTaskAssets(materialized, useAssetStore.getState().assets);
    throwIfAborted(signal);
    return materialized;
}

export function attachGenerationTaskMessage(task: GenerationTask, messageId: string, outputIndex: number, consumer: Parameters<typeof defaultGenerationTaskMaterializer.attachMessage>[3], signal?: AbortSignal) {
    return defaultGenerationTaskMaterializer.attachMessage(task, messageId, outputIndex, consumer, signal);
}

export function resumeGenerationTaskAgent(task: GenerationTask, continuationId: string, consumer: Parameters<typeof defaultGenerationTaskMaterializer.resumeAgent>[2], signal?: AbortSignal) {
    return defaultGenerationTaskMaterializer.resumeAgent(task, continuationId, consumer, signal);
}

export async function consumeGenerationTaskAgent(
    task: GenerationTask,
    continuationId: string,
    consumer: (input: { task: GenerationTask; effectKey: string; signal?: AbortSignal }) => Promise<void> | void,
    dependencies: {
        signal?: AbortSignal;
        managed?: true;
        materialize?: typeof materializeGenerationTaskAssets;
        resumeAgent?: typeof resumeGenerationTaskAgent;
    } = {},
): Promise<GenerationTask> {
    if (!dependencies.managed) {
        return runGenerationConsumer(dependencies.signal, (signal) => consumeGenerationTaskAgent(task, continuationId, consumer, { ...dependencies, signal, managed: true }));
    }
    const materialized = task.outputs?.length ? await (dependencies.materialize ?? materializeGenerationTaskAssets)(task, dependencies.signal) : task;
    await (dependencies.resumeAgent ?? resumeGenerationTaskAgent)(
        materialized,
        continuationId,
        async ({ effectKey, signal }) => {
            await consumer({ task: materialized, effectKey, signal });
        },
        dependencies.signal,
    );
    return materialized;
}

export async function consumeGenerationTaskMessage(
    task: GenerationTask,
    messageId: string,
    consumer: (input: {
        task: GenerationTask;
        resultUrls: string[];
        effectKey: string;
        signal?: AbortSignal;
        content?: string;
        conversation?: StoredCreationConversation;
        revision?: number;
        bindingStatus?: string;
    }) => Promise<void> | void,
    dependencies: {
        signal?: AbortSignal;
        managed?: true;
        materialize?: typeof materializeGenerationTaskAssets;
        materializedUrls?: typeof generationTaskMaterializedUrls;
        attachMessage?: typeof attachGenerationTaskMessage;
        bindMessage?: BindBackendConversationMessageRuntime;
    } = {},
): Promise<GenerationTask> {
    if (!dependencies.managed) {
        return runGenerationConsumer(dependencies.signal, (signal) => consumeGenerationTaskMessage(task, messageId, consumer, { ...dependencies, signal, managed: true }));
    }
    const materialized = hasBackendDeliveredGenerationOutputs(task)
        ? await (async () => {
              await hydrateBackendGeneratedOutputs(task, dependencies.signal);
              return task;
          })()
        : await (dependencies.materialize ?? materializeGenerationTaskAssets)(task, dependencies.signal);
    const conversationId = materialized.clientContext?.conversationId?.trim() || "";
    if (conversationId && materialized.status === "succeeded") {
        for (const outputIndex of conversationMessageAttachIndexes(materialized)) {
            const bound = await bindBackendConversationMessageResult({
                conversationId,
                messageId,
                task: materialized,
                outputIndex,
                signal: dependencies.signal,
                runtime: dependencies.bindMessage,
            });
            await consumer({
                task: materialized,
                resultUrls: bound.resultUrls,
                effectKey: bound.effectKey,
                signal: dependencies.signal,
                content: bound.content,
                conversation: bound.conversation,
                revision: bound.receipt.revision,
                bindingStatus: bound.receipt.bindingStatus,
            });
        }
        return materialized;
    }
    const resultUrls = (dependencies.materializedUrls ?? generationTaskMaterializedUrls)(materialized);
    const attach = dependencies.attachMessage ?? attachGenerationTaskMessage;
    const outputs = materialized.outputs?.filter((output) => output.materializedAssetId) ?? [];
    for (const output of outputs) {
        await attach(
            materialized,
            messageId,
            output.outputIndex,
            async ({ effectKey, signal }) => {
                await consumer({ task: materialized, resultUrls, effectKey, signal });
            },
            dependencies.signal,
        );
    }
    return materialized;
}

function conversationMessageAttachIndexes(task: GenerationTask): number[] {
    switch (task.type) {
        case "text":
        case "canvas_text":
        case "text_replay":
            return [0];
        default:
            break;
    }
    const indexes = (task.outputs || []).map((output) => output.outputIndex);
    return indexes.length ? indexes : [0];
}

export function generationTaskMaterializedUrls(task: GenerationTask): string[] {
    const assets = useAssetStore.getState().assets;
    return (task.outputs || []).flatMap((output) => {
        const asset = output.materializedAssetId ? assets.find((candidate) => candidate.id === output.materializedAssetId) : undefined;
        if (!asset) return [];
        if (asset.kind === "image") return [asset.data.dataUrl || asset.coverUrl];
        if (asset.kind === "video" || asset.kind === "audio") return [asset.data.url];
        return [];
    });
}
