import { linkProjectAsset, moveProjectAsset, updateProjectAssetCategory } from "@/services/api/projects";
import { ApiError } from "@/services/api/request";
import { lookupWorkspaceAssetsByIds } from "@/services/api/workspace-assets";
import { deleteWorkspaceAssetRecord, putWorkspaceAsset } from "@/services/api/workspace-data";
import { getActiveUserScope } from "@/lib/user-scope";
import { normalizeAssetCategory } from "@/lib/asset-category";
import { parseWorkspaceAssetPayloads } from "@/lib/workspace-asset-normalize";
import { usesBrowserLocalResourceStore, workspaceAssetHasCanonicalMediaPersist } from "@/services/workspace-resource-storage";
import {
    ackAssetStoreDraft,
    flushAssetStorePersistence,
    hydrateAssetStoreDrafts,
    peekAssetStoreDraft,
    readAssetStoreDrafts,
    recordAssetStoreDraft,
    runAssetStoreProjection,
    useAssetStore,
    type Asset,
    type AssetCategory,
    type AssetStatus,
    type EntityAsset,
} from "@/stores/use-asset-store";

export type WorkspaceAssetLinkOptions = {
    asset: Asset;
    domainProjectId?: string;
    category?: AssetCategory;
    folderId?: string;
    source?: "uploaded" | "canvas";
    signal?: AbortSignal;
};

const assetCommitChains = new Map<string, Promise<unknown>>();

export class WorkspaceAssetMediaPendingError extends Error {
    constructor() {
        super("素材文件尚未保存到工作区，修改已保留在本机");
        this.name = "WorkspaceAssetMediaPendingError";
    }
}

function assertAssetWriteReceipt(receipt: AssetWriteReceipt | undefined, id: string): asserts receipt is AssetWriteReceipt {
    if (!receipt || receipt.id !== id) throw new Error("素材保存回执无效，修改已保留在本机");
}

function throwIfAborted(signal?: AbortSignal) {
    if (signal?.aborted) throw new DOMException("The operation was aborted", "AbortError");
}

function isNotFoundAssetError(error: unknown) {
    return error instanceof ApiError && (error.status === 404 || error.code === 404);
}

function assetCommitKey(userScope: string, assetId: string) {
    return `${userScope}\0${assetId}`;
}

function enqueueAssetCommit<T>(userScope: string, assetId: string, job: () => Promise<T>): Promise<T> {
    const key = assetCommitKey(userScope, assetId);
    const previous = assetCommitChains.get(key) ?? Promise.resolve();
    const run = previous.then(undefined, () => undefined).then(job);
    assetCommitChains.set(key, run.then(() => undefined, () => undefined));
    return run;
}

export function resetWorkspaceAssetCommitStateForTests() {
    assetCommitChains.clear();
}

function linkedProjectIds(asset: Asset, domainProjectId?: string) {
    const projectIds = Array.isArray(asset.metadata?.projectIds) ? asset.metadata.projectIds.filter((id): id is string => typeof id === "string") : [];
    return domainProjectId ? [...new Set([...projectIds, domainProjectId])] : projectIds;
}

/** Keep later local edits. Only copy receipt fields the user has not changed since submit. */
type AssetWriteReceipt = {
    id?: string;
    title?: string;
    category?: string;
    status?: string;
    folderId?: string;
    primaryVersionId?: string;
    createdAt?: string;
    updatedAt?: string;
};

export function mergeWorkspaceAssetReceipt(submitted: Asset, live: Asset, receipt: AssetWriteReceipt) {
    const patch: Partial<Asset> = {};
    if (live.title === submitted.title && receipt.title && receipt.title !== live.title) patch.title = receipt.title;
    if ((live.category || "other") === (submitted.category || "other") && receipt.category) {
        const category = normalizeAssetCategory(receipt.category);
        if (category !== live.category) patch.category = category;
    }
    if ((live.status || "confirmed") === (submitted.status || "confirmed") && receipt.status && receipt.status !== live.status) {
        patch.status = receipt.status as AssetStatus;
    }
    if ((live.folderId || "") === (submitted.folderId || "") && receipt.folderId !== undefined && (receipt.folderId || "") !== (live.folderId || "")) {
        patch.folderId = receipt.folderId || undefined;
    }
    if ((live.primaryVersionId || "") === (submitted.primaryVersionId || "") && receipt.primaryVersionId && receipt.primaryVersionId !== live.primaryVersionId) {
        patch.primaryVersionId = receipt.primaryVersionId;
    }
    return patch;
}

function projectLinkedMetadata(live: Asset, domainProjectId: string | undefined) {
    const base = stripGenerationLookupUnverifiedMetadata(live.metadata);
    if (!domainProjectId) return base;
    return { ...base, projectIds: linkedProjectIds(live, domainProjectId) };
}

function stripGenerationLookupUnverifiedMetadata(metadata: Asset["metadata"]) {
    if (!metadata || metadata.generationLookupUnverified !== true) return metadata;
    const { generationLookupUnverified: _omitted, ...rest } = metadata;
    return Object.keys(rest).length ? rest : undefined;
}

function applyReceiptProjection(id: string, submitted: Asset, receipt: AssetWriteReceipt, domainProjectId?: string) {
    const live = useAssetStore.getState().assets.find((item) => item.id === id);
    if (!live) return false;
    const patch = mergeWorkspaceAssetReceipt(submitted, live, receipt);
    const metadata = projectLinkedMetadata(live, domainProjectId);
    const metadataChanged = JSON.stringify(metadata ?? null) !== JSON.stringify(live.metadata ?? null);
    if (!Object.keys(patch).length && !metadataChanged) return true;
    runAssetStoreProjection(() => {
        useAssetStore.getState().updateAsset(id, metadataChanged ? { ...patch, metadata } : patch);
    });
    return true;
}

function stripGenerationLookupUnverified(asset: Asset): Asset {
    if (!asset.metadata || asset.metadata.generationLookupUnverified !== true) return asset;
    return { ...asset, metadata: stripGenerationLookupUnverifiedMetadata(asset.metadata) };
}

async function removeProjectedAssetAfterDelete(assetId: string) {
    const liveAsset = useAssetStore.getState().assets.find((item) => item.id === assetId);
    if (!liveAsset) return;
    // Canonical resource:* and text rows have no browser-local blobs to sweep;
    // degraded fallback media rows still reclaim their IndexedDB blobs via full-graph GC.
    const hasLocalFallback = !workspaceAssetHasCanonicalMediaPersist(liveAsset);
    await runAssetStoreProjection(() => useAssetStore.getState().removeAsset(assetId, { cleanupMedia: hasLocalFallback }));
}

type GenerationReconcileResult =
    | { kind: "passthrough"; asset: Asset }
    | { kind: "absent"; asset: Asset }
    | { kind: "adopted"; asset: Asset }
    | { kind: "superseded" };

async function reconcileUnverifiedGenerationAsset(
    asset: Asset,
    submittedVersion: number | undefined,
    signal?: AbortSignal,
): Promise<GenerationReconcileResult> {
    if (asset.metadata?.generationLookupUnverified !== true) return { kind: "passthrough", asset };
    const remote = await lookupWorkspaceAssetsByIds([asset.id], { signal });
    throwIfAborted(signal);
    const latestDraft = peekAssetStoreDraft(getActiveUserScope(), asset.id);
    if (latestDraft && (submittedVersion === undefined || latestDraft.version !== submittedVersion)) {
        return { kind: "superseded" };
    }
    const existing = parseWorkspaceAssetPayloads(remote.assets).find((item) => item.id === asset.id) ?? null;
    if (!existing) return { kind: "absent", asset: stripGenerationLookupUnverified(asset) };
    runAssetStoreProjection(() => {
        useAssetStore.setState((state) => {
            const has = state.assets.some((item) => item.id === existing.id);
            return { assets: has ? state.assets.map((item) => (item.id === existing.id ? existing : item)) : [existing, ...state.assets] };
        });
    });
    return { kind: "adopted", asset: existing };
}

async function commitTrackedAssetDraft(id: string, signal?: AbortSignal) {
    throwIfAborted(signal);
    const draft = peekAssetStoreDraft(getActiveUserScope(), id);
    if (!draft) return;
    const submittedVersion = draft.version;
    if (draft.kind === "delete") {
        try {
            await deleteWorkspaceAssetRecord(id, { signal });
        } catch (error) {
            if (!isNotFoundAssetError(error)) throw error;
        }
        throwIfAborted(signal);
        ackAssetStoreDraft(id, submittedVersion);
        const later = peekAssetStoreDraft(getActiveUserScope(), id);
        if (later?.kind === "upsert") return;
        await removeProjectedAssetAfterDelete(id);
        return;
    }

    const asset = useAssetStore.getState().assets.find((item) => item.id === id) ?? draft.asset;
    if (!asset) return;
    if (!workspaceAssetHasCanonicalMediaPersist(asset)) {
        await flushAssetStorePersistence();
        throw new WorkspaceAssetMediaPendingError();
    }
    const reconciled = await reconcileUnverifiedGenerationAsset(asset, submittedVersion, signal);
    if (reconciled.kind === "superseded") return;
    if (reconciled.kind === "adopted") {
        ackAssetStoreDraft(id, submittedVersion);
        return;
    }
    const submitted = reconciled.asset;
    const saved = await putWorkspaceAsset(id, submitted, { signal });
    throwIfAborted(signal);
    assertAssetWriteReceipt(saved?.asset, id);
    ackAssetStoreDraft(id, submittedVersion);
    applyReceiptProjection(id, submitted, saved.asset);
}

/** Single boundary for local asset persistence and optional project linking. */
export async function persistWorkspaceAssetLink({ asset, domainProjectId, category, folderId, source, signal }: WorkspaceAssetLinkOptions) {
    throwIfAborted(signal);
    await hydrateAssetStoreDrafts();
    if (!workspaceAssetHasCanonicalMediaPersist(asset)) {
        await flushAssetStorePersistence();
        throw new WorkspaceAssetMediaPendingError();
    }

    if (usesBrowserLocalResourceStore()) {
        if (domainProjectId) {
            const projectIds = linkedProjectIds(asset, domainProjectId);
            useAssetStore.getState().updateAsset(asset.id, { metadata: { ...asset.metadata, projectIds } });
        }
        const submittedVersion = peekAssetStoreDraft(getActiveUserScope(), asset.id)?.version;
        await flushAssetStorePersistence();
        if (submittedVersion) ackAssetStoreDraft(asset.id, submittedVersion);
        return;
    }

    await enqueueAssetCommit(getActiveUserScope(), asset.id, async () => {
        throwIfAborted(signal);
        const live = useAssetStore.getState().assets.find((item) => item.id === asset.id) ?? peekAssetStoreDraft(getActiveUserScope(), asset.id)?.asset ?? asset;
        const draft = peekAssetStoreDraft(getActiveUserScope(), live.id);
        const submittedVersion = draft?.version;
        if (draft?.kind === "delete") {
            await commitTrackedAssetDraft(live.id, signal);
            return;
        }
        const reconciled = await reconcileUnverifiedGenerationAsset(live, submittedVersion, signal);
        if (reconciled.kind === "superseded") return;
        const submitted = reconciled.asset;
        let receipt: AssetWriteReceipt;
        if (reconciled.kind === "adopted") {
            if (submittedVersion) ackAssetStoreDraft(live.id, submittedVersion);
            receipt = reconciled.asset;
        } else {
            const saved = await putWorkspaceAsset(live.id, submitted, { signal });
            throwIfAborted(signal);
            assertAssetWriteReceipt(saved?.asset, live.id);
            if (submittedVersion) ackAssetStoreDraft(live.id, submittedVersion);
            receipt = saved.asset;
        }
        const afterPut = peekAssetStoreDraft(getActiveUserScope(), live.id);
        if (afterPut?.kind === "delete") {
            await commitTrackedAssetDraft(live.id, signal);
            return;
        }
        if (!useAssetStore.getState().assets.some((item) => item.id === live.id)) return;
        if (domainProjectId) {
            const { asset: linkedAsset } = await linkProjectAsset(
                domainProjectId,
                { assetId: live.id, category: normalizeAssetCategory(category || live.category), folderId, source },
                signal,
            );
            throwIfAborted(signal);
            let linked = category && linkedAsset.category !== category ? (await updateProjectAssetCategory(domainProjectId, live.id, category, signal)).asset : linkedAsset;
            throwIfAborted(signal);
            if (folderId !== undefined && (linked.folderId || "") !== folderId) linked = (await moveProjectAsset(domainProjectId, live.id, folderId, signal)).asset;
            throwIfAborted(signal);
            receipt = linked;
        }
        if (peekAssetStoreDraft(getActiveUserScope(), live.id)?.kind === "delete") {
            await commitTrackedAssetDraft(live.id, signal);
            return;
        }
        applyReceiptProjection(live.id, submitted, receipt, domainProjectId);
    });
}

/**
 * Single persistence boundary for creating/updating a unified entity card.
 * Persists to backend first (using a caller-allocated stable id so retries are
 * idempotent) and projects into useAssetStore only on success so failed writes
 * never leave dirty ghost entries.
 */
export async function saveUnifiedEntityCardAsset(asset: EntityAsset, options?: { signal?: AbortSignal }): Promise<EntityAsset> {
    const normalized: EntityAsset = {
        ...asset,
        kind: "entity",
        folderId: asset.folderId || undefined,
    };
    throwIfAborted(options?.signal);
    await hydrateAssetStoreDrafts();
    if (!workspaceAssetHasCanonicalMediaPersist(normalized)) {
        throw new WorkspaceAssetMediaPendingError();
    }

    const projectIntoStore = (nextAsset: EntityAsset) => {
        runAssetStoreProjection(() => {
            useAssetStore.setState((state) => {
                const exists = state.assets.some((item) => item.id === nextAsset.id);
                return {
                    assets: exists
                        ? state.assets.map((item) => (item.id === nextAsset.id ? nextAsset : item))
                        : [nextAsset, ...state.assets],
                };
            });
        });
    };

    if (usesBrowserLocalResourceStore()) {
        projectIntoStore(normalized);
        await flushAssetStorePersistence();
        const submittedVersion = peekAssetStoreDraft(getActiveUserScope(), normalized.id)?.version;
        if (submittedVersion) ackAssetStoreDraft(normalized.id, submittedVersion);
        return normalized;
    }

    let finalAsset = normalized;
    await enqueueAssetCommit(getActiveUserScope(), normalized.id, async () => {
        throwIfAborted(options?.signal);
        const saved = await putWorkspaceAsset(normalized.id, normalized, { signal: options?.signal });
        throwIfAborted(options?.signal);
        assertAssetWriteReceipt(saved?.asset, normalized.id);
        const receipt = saved.asset;
        finalAsset = {
            ...normalized,
            ...(receipt.title ? { title: receipt.title } : {}),
            ...(receipt.category ? { category: normalizeAssetCategory(receipt.category) as EntityAsset["category"] } : {}),
            ...(receipt.status ? { status: receipt.status as AssetStatus } : {}),
            ...(receipt.folderId !== undefined ? { folderId: receipt.folderId || undefined } : {}),
            ...(receipt.updatedAt ? { updatedAt: receipt.updatedAt } : {}),
            ...(receipt.createdAt ? { createdAt: receipt.createdAt } : {}),
        };
        const submittedVersion = peekAssetStoreDraft(getActiveUserScope(), normalized.id)?.version;
        if (submittedVersion) ackAssetStoreDraft(normalized.id, submittedVersion);
        projectIntoStore(finalAsset);
    });
    return finalAsset;
}

export type DeleteWorkspaceAssetOptions = {
    expectedStatus?: "archived";
    onDraftRecorded?: (version: number) => void;
};

export async function deleteWorkspaceAsset(id: string, options?: DeleteWorkspaceAssetOptions) {
    const assetId = id.trim();
    if (!assetId) throw new Error("素材 ID 不能为空");
    await hydrateAssetStoreDrafts();

    if (usesBrowserLocalResourceStore()) {
        if (options?.expectedStatus) {
            const live = useAssetStore.getState().assets.find((item) => item.id === assetId);
            if (live && live.status !== options.expectedStatus) {
                throw new ApiError("素材已不在回收站，未删除", { status: 409, code: 409 });
            }
        }
        await useAssetStore.getState().removeAsset(assetId);
        await flushAssetStorePersistence();
        const draft = peekAssetStoreDraft(getActiveUserScope(), assetId);
        if (draft) ackAssetStoreDraft(assetId, draft.version);
        return;
    }

    recordAssetStoreDraft(assetId, "delete");
    const submittedVersion = peekAssetStoreDraft(getActiveUserScope(), assetId)?.version ?? 0;
    options?.onDraftRecorded?.(submittedVersion);
    await enqueueAssetCommit(getActiveUserScope(), assetId, async () => {
        const current = peekAssetStoreDraft(getActiveUserScope(), assetId);
        if (current && current.version !== submittedVersion && current.kind === "upsert") return;
        try {
            await deleteWorkspaceAssetRecord(assetId, { ...(options?.expectedStatus ? { params: { expectedStatus: options.expectedStatus } } : {}),
            });
        } catch (error) {
            if (!isNotFoundAssetError(error)) throw error;
        }
        const later = peekAssetStoreDraft(getActiveUserScope(), assetId);
        if (later && later.version !== submittedVersion && later.kind === "upsert") return;
        if (later && later.version === submittedVersion) ackAssetStoreDraft(assetId, submittedVersion);
        await removeProjectedAssetAfterDelete(assetId);
    });
}

export async function persistWorkspaceAssetChanges() {
    await hydrateAssetStoreDrafts();
    if (usesBrowserLocalResourceStore()) {
        const snapshot = readAssetStoreDrafts();
        await flushAssetStorePersistence();
        for (const draft of [...snapshot.upserts, ...snapshot.deletes]) ackAssetStoreDraft(draft.id, draft.version);
        return;
    }

    const drafts = readAssetStoreDrafts();
    const ids = [...new Set([...drafts.upserts, ...drafts.deletes].map((draft) => draft.id))];
    await Promise.all(ids.map((id) => enqueueAssetCommit(getActiveUserScope(), id, () => commitTrackedAssetDraft(id))));
}
