import { compactApiParams, http } from "@/services/api/request";

export type CloudSyncState =
    | "synced"
    | "ahead"
    | "behind"
    | "diverged"
    | "local_only"
    | "cloud_only";

export type CloudSyncStatus = {
    connected: boolean;
    enabled: boolean;
    user_id: string;
    username: string;
    used_bytes: number;
    pending_bytes?: number;
    remaining_bytes?: number;
    quota_bytes: number;
    canvas_count: number;
    trash_canvas_count?: number;
    trash_retention_hours?: number;
    blob_count: number;
    max_blob_bytes: number;
    server_time?: string;
    device_name: string;
    local_synced_count: number;
};

export type CloudSyncCanvasItem = {
    canvasId: string;
    title: string;
    folderId?: string;
    folderName?: string;
    syncState: CloudSyncState;
    localExists: boolean;
    cloudExists: boolean;
    localRevision: number;
    cloudRevision: number;
    lastSyncedCloudRev: number;
    lastSyncedLocalRev: number;
    lastSyncedAt?: string;
    localUpdatedAt?: string;
    cloudUpdatedAt?: string;
    lastEditorName?: string;
    lastDeviceName?: string;
    resourceCount: number;
    lastError?: string;
};

export type CloudSyncConflictNode = {
    originalNodeId: string;
    conflictNodeId: string;
    conflictFrameId?: string;
    originalTitle: string;
    conflictTitle: string;
    author: string;
};

export type CloudSyncPushResult = {
    canvasId: string;
    title: string;
    cloudRevision: number;
    localRevision: number;
    contentHash: string;
    uploadedBlobs: number;
    reusedBlobs: number;
    merged: boolean;
    conflictCount: number;
    conflictNodes?: CloudSyncConflictNode[];
    updatedAt: string;
};

export type CloudSyncPullResult = {
    canvasId: string;
    title: string;
    cloudRevision: number;
    localRevision: number;
    contentHash: string;
    downloadedBlobs: number;
    reusedBlobs: number;
    merged: boolean;
    conflictCount: number;
    conflictNodes?: CloudSyncConflictNode[];
    updatedAt: string;
};

export type CloudSyncRevisionSummary = {
    cloud_revision: number;
    title: string;
    summary: string;
    content_hash: string;
    actor_user_id: string;
    actor_name: string;
    device_name: string;
    resource_count: number;
    created_at: string;
};

export type CloudSyncRestoreResult = {
    canvasId: string;
    title: string;
    restoredCloudRev: number;
    cloudRevision: number;
    localRevision: number;
    downloadedBlobs: number;
    reusedBlobs: number;
    updatedAt: string;
};

export type CloudSyncProgress = {
    active: boolean;
    direction?: "push" | "pull";
    completedBlobs: number;
    totalBlobs: number;
    completedBytes: number;
    totalBytes: number;
};

export type CloudSyncTrashPurgeResult = {
    purged_canvases: number;
    freed_blobs: number;
    freed_bytes: number;
    used_bytes: number;
    quota_bytes: number;
};

export function getCloudSyncProgress(signal?: AbortSignal) {
    return http.get<CloudSyncProgress>("/cloud-sync/progress", { signal, timeout: 5_000 });
}

export function getCloudSyncStatus(signal?: AbortSignal) {
    return http.get<CloudSyncStatus>("/cloud-sync/status", { signal, timeout: 15_000 });
}

export async function listCloudSyncCanvases(signal?: AbortSignal): Promise<CloudSyncCanvasItem[]> {
    const res = await http.get<{ items: CloudSyncCanvasItem[] }>("/cloud-sync/canvases", { signal, timeout: 20_000 });
    return res.items ?? [];
}

export function pushCloudSyncCanvas(
    canvasId: string,
    opts?: { autoResolve?: boolean; summary?: string; signal?: AbortSignal },
) {
    return http.post<CloudSyncPushResult>(
        `/cloud-sync/canvases/${encodeURIComponent(canvasId)}/push`,
        {
            autoResolve: opts?.autoResolve ?? true,
            summary: opts?.summary || undefined,
        },
        { signal: opts?.signal, timeout: 0 },
    );
}

export function pullCloudSyncCanvas(
    canvasId: string,
    opts?: { forceOverwrite?: boolean; signal?: AbortSignal },
) {
    return http.post<CloudSyncPullResult>(
        `/cloud-sync/canvases/${encodeURIComponent(canvasId)}/pull`,
        { forceOverwrite: Boolean(opts?.forceOverwrite) },
        { signal: opts?.signal, timeout: 0 },
    );
}

export function deleteCloudSyncCanvas(canvasId: string) {
    return http.delete<{ ok: boolean; canvasId: string }>(
        `/cloud-sync/canvases/${encodeURIComponent(canvasId)}`,
        { timeout: 15_000 },
    );
}

export function purgeCloudSyncTrash(signal?: AbortSignal) {
    return http.post<CloudSyncTrashPurgeResult>("/cloud-sync/trash/purge", {}, { signal, timeout: 60_000 });
}

export async function listCloudSyncRevisions(
    canvasId: string,
    limit = 20,
    signal?: AbortSignal,
): Promise<CloudSyncRevisionSummary[]> {
    const res = await http.get<{ items: CloudSyncRevisionSummary[] }>(
        `/cloud-sync/canvases/${encodeURIComponent(canvasId)}/revisions`,
        { params: compactApiParams({ limit }), signal, timeout: 15_000 },
    );
    return res.items ?? [];
}

export function restoreCloudSyncRevision(canvasId: string, rev: number) {
    return http.post<CloudSyncRestoreResult>(
        `/cloud-sync/canvases/${encodeURIComponent(canvasId)}/revisions/${encodeURIComponent(String(rev))}/restore`,
        {},
        { timeout: 0 },
    );
}

export function formatCloudSyncBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
    const units = ["B", "KB", "MB", "GB", "TB"];
    let value = bytes;
    let index = 0;
    while (value >= 1024 && index < units.length - 1) {
        value /= 1024;
        index += 1;
    }
    return `${value >= 10 || index === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[index]}`;
}

export type CloudSyncStateBadge = {
    label: string;
    tone: "success" | "info" | "warning" | "neutral";
};

export function cloudSyncStateMeta(state: CloudSyncState): CloudSyncStateBadge {
    switch (state) {
        case "synced":
            return { label: "已同步", tone: "success" };
        case "ahead":
            return { label: "本地有新改动", tone: "info" };
        case "behind":
            return { label: "云端有新版本", tone: "info" };
        case "diverged":
            return { label: "双端均有改动", tone: "warning" };
        case "cloud_only":
            return { label: "仅云端", tone: "info" };
        case "local_only":
        default:
            return { label: "未上传", tone: "neutral" };
    }
}
