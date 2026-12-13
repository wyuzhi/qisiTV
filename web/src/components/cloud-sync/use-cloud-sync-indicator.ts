import { useEffect, useMemo, useState } from "react";

import {
    listCloudSyncCanvases,
    type CloudSyncCanvasItem,
    type CloudSyncState,
} from "@/services/api/cloud-sync";
import { useCloudSyncAccountKey } from "./use-cloud-sync-available";

const CLOUD_SYNC_INDICATOR_TTL_MS = 60_000;

export type CanvasCloudSyncIndicatorTone = "none" | "warning" | "info";

export type CanvasCloudSyncIndicator = {
    state: CloudSyncState | null;
    tone: CanvasCloudSyncIndicatorTone;
    label: string;
    hasDot: boolean;
};

const DEFAULT_INDICATOR: CanvasCloudSyncIndicator = {
    state: null,
    tone: "none",
    label: "云同步",
    hasDot: false,
};

/**
 * Combines the latest cloud-sync canvas snapshot with the current live local revision
 * so local edits surface an unsynced dot immediately without extra network polling.
 * Uses the max of lastSyncedLocalRev and snapshot localRevision as baseline so
 * content-identical edits (e.g. edit then undo) verified as synced by the backend
 * do not stay stuck on a phantom warning dot.
 */
export function resolveCanvasCloudSyncState(
    item: CloudSyncCanvasItem | null | undefined,
    currentLocalRevision?: number,
): CloudSyncState | null {
    if (!item) return null;
    const baselineRev = Math.max(item.lastSyncedLocalRev || 0, item.localRevision || 0);
    const localMoved = Boolean(
        item.cloudExists
        && baselineRev > 0
        && typeof currentLocalRevision === "number"
        && Number.isFinite(currentLocalRevision)
        && currentLocalRevision > baselineRev,
    );
    if (localMoved) {
        if (item.syncState === "synced") return "ahead";
        if (item.syncState === "behind") return "diverged";
    }
    return item.syncState;
}

export function presentCanvasCloudSyncIndicator(state: CloudSyncState | null): CanvasCloudSyncIndicator {
    switch (state) {
        case "ahead":
            return { state, tone: "warning", label: "云同步 · 本地有未上传改动", hasDot: true };
        case "diverged":
            return { state, tone: "warning", label: "云同步 · 本地与云端均有改动", hasDot: true };
        case "behind":
        case "cloud_only":
            return { state, tone: "info", label: "云同步 · 云端有新版本可拉取", hasDot: true };
        case "synced":
            return { state, tone: "none", label: "云同步 · 已与云端同步", hasDot: false };
        case "local_only":
            return { state, tone: "none", label: "云同步 · 尚未上传到云端", hasDot: false };
        default:
            return DEFAULT_INDICATOR;
    }
}

type CanvasesSnapshotCache = {
    key: string;
    byId: Map<string, CloudSyncCanvasItem>;
    checkedAt: number;
};

let snapshotCache: CanvasesSnapshotCache | null = null;
let snapshotEpoch = 0;
let inflightKey = "";
let inflightEpoch = 0;
let inflightFetch: Promise<Map<string, CloudSyncCanvasItem> | null> | null = null;
const snapshotListeners = new Set<() => void>();
const invalidationListeners = new Set<() => void>();

function notifySnapshotListeners(): void {
    snapshotListeners.forEach((fn) => fn());
}

export function resetCloudSyncCanvasesIndicatorCache(): void {
    snapshotEpoch += 1;
    snapshotCache = null;
    inflightKey = "";
    inflightEpoch = 0;
    inflightFetch = null;
    notifySnapshotListeners();
}

export function getCachedCloudSyncCanvasItem(
    accountKey: string,
    canvasId: string,
): CloudSyncCanvasItem | null {
    if (!accountKey || !canvasId || !snapshotCache || snapshotCache.key !== accountKey) {
        return null;
    }
    return snapshotCache.byId.get(canvasId) ?? null;
}

function isSnapshotFresh(accountKey: string, now: () => number = Date.now): boolean {
    if (!accountKey || !snapshotCache || snapshotCache.key !== accountKey || snapshotCache.checkedAt <= 0) {
        return false;
    }
    return now() - snapshotCache.checkedAt < CLOUD_SYNC_INDICATOR_TTL_MS;
}

/** Publishes a freshly fetched canvas list directly into the indicator cache (zero duplicate fetch). */
export function publishCloudSyncCanvasesSnapshot(
    items: CloudSyncCanvasItem[],
    accountKey: string,
    now: () => number = Date.now,
): void {
    if (!accountKey) return;
    snapshotEpoch += 1;
    inflightFetch = null;
    inflightKey = "";
    inflightEpoch = 0;
    const byId = new Map<string, CloudSyncCanvasItem>();
    for (const item of items) {
        if (item.canvasId) byId.set(item.canvasId, item);
    }
    snapshotCache = { key: accountKey, byId, checkedAt: now() };
    notifySnapshotListeners();
}

/** Marks the cached snapshot stale, invalidates any older in-flight fetch, and asks active indicators to refresh once. */
export function invalidateCloudSyncCanvasesCache(): void {
    snapshotEpoch += 1;
    inflightFetch = null;
    inflightKey = "";
    inflightEpoch = 0;
    if (snapshotCache) {
        snapshotCache = { ...snapshotCache, checkedAt: 0 };
    }
    invalidationListeners.forEach((fn) => fn());
}

export async function refreshCloudSyncCanvasesSnapshot(
    accountKey: string,
    options?: { force?: boolean; fetcher?: (signal?: AbortSignal) => Promise<CloudSyncCanvasItem[]>; now?: () => number },
): Promise<Map<string, CloudSyncCanvasItem> | null> {
    if (!accountKey) return null;
    const now = options?.now ?? Date.now;
    if (!options?.force && isSnapshotFresh(accountKey, now) && snapshotCache) {
        return snapshotCache.byId;
    }
    if (!options?.force && inflightFetch && inflightKey === accountKey && inflightEpoch === snapshotEpoch) {
        return inflightFetch;
    }
    const requestEpoch = ++snapshotEpoch;
    const fetcher = options?.fetcher ?? listCloudSyncCanvases;
    const promise = fetcher()
        .then((items) => {
            if (requestEpoch !== snapshotEpoch) {
                return null;
            }
            const byId = new Map<string, CloudSyncCanvasItem>();
            for (const item of items) {
                if (item.canvasId) byId.set(item.canvasId, item);
            }
            snapshotCache = { key: accountKey, byId, checkedAt: now() };
            notifySnapshotListeners();
            return byId;
        })
        .catch(() => null)
        .finally(() => {
            if (inflightFetch === promise) {
                inflightFetch = null;
                inflightKey = "";
                inflightEpoch = 0;
            }
        });
    inflightKey = accountKey;
    inflightEpoch = requestEpoch;
    inflightFetch = promise;
    return promise;
}

export function useCanvasCloudSyncIndicator({
    canvasId,
    enabled,
    localRevision,
}: {
    canvasId: string;
    enabled: boolean;
    localRevision?: number;
}): CanvasCloudSyncIndicator {
    const accountKey = useCloudSyncAccountKey();
    const [, setTick] = useState(0);

    useEffect(() => {
        if (!enabled || !accountKey || !canvasId) return;
        const onSnapshot = () => setTick((n) => n + 1);
        const onInvalidate = () => {
            void refreshCloudSyncCanvasesSnapshot(accountKey, { force: true });
        };
        snapshotListeners.add(onSnapshot);
        invalidationListeners.add(onInvalidate);

        if (!isSnapshotFresh(accountKey)) {
            void refreshCloudSyncCanvasesSnapshot(accountKey);
        }

        const onVisibility = () => {
            if (document.visibilityState === "visible" && !isSnapshotFresh(accountKey)) {
                void refreshCloudSyncCanvasesSnapshot(accountKey);
            }
        };
        document.addEventListener("visibilitychange", onVisibility);

        return () => {
            snapshotListeners.delete(onSnapshot);
            invalidationListeners.delete(onInvalidate);
            document.removeEventListener("visibilitychange", onVisibility);
        };
    }, [accountKey, canvasId, enabled]);

    const item = enabled && accountKey && canvasId
        ? getCachedCloudSyncCanvasItem(accountKey, canvasId)
        : null;

    return useMemo(() => {
        if (!enabled) return DEFAULT_INDICATOR;
        return presentCanvasCloudSyncIndicator(resolveCanvasCloudSyncState(item, localRevision));
    }, [enabled, item, localRevision]);
}
