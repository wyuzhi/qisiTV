import { compactApiParams, http } from "@/services/api/request";

export type CloudSyncState =
    | "synced"
    | "ahead"
    | "behind"
    | "diverged"
    | "local_only"
    | "cloud_only";

export type CloudSyncSpaceSummary = {
    space_type: "personal" | "team";
    team_id: string;
    name: string;
    role?: string;
    plan_code: string;
    plan_name: string;
    plan_status: string;
    quota_bytes: number;
    used_bytes: number;
    member_storage_limit_bytes?: number;
    member_storage_used_bytes?: number;
    monthly_download_limit_bytes: number;
    monthly_download_used_bytes: number;
    canvas_count: number;
    can_write: boolean;
    can_purge_trash: boolean;
};

export type CloudSyncStatus = {
    connected: boolean;
    enabled: boolean;
    user_id: string;
    username: string;
    space_type?: "personal" | "team";
    team_id?: string;
    space_name?: string;
    role?: string;
    plan_code?: string;
    plan_name?: string;
    plan_status?: string;
    used_bytes: number;
    pending_bytes?: number;
    remaining_bytes?: number;
    quota_bytes: number;
    member_storage_limit_bytes?: number;
    member_storage_used_bytes?: number;
    monthly_download_limit_bytes?: number;
    monthly_download_used_bytes?: number;
    usage_month?: string;
    can_write?: boolean;
    can_purge_trash?: boolean;
    canvas_count: number;
    trash_canvas_count?: number;
    trash_retention_hours?: number;
    blob_count: number;
    max_blob_bytes: number;
    server_time?: string;
    device_name: string;
    local_synced_count: number;
    spaces?: CloudSyncSpaceSummary[];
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
    teamId?: string;
    syncedElsewhere?: boolean;
    syncedTeamId?: string;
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
    syncedSessions?: number;
    sessionSyncWarning?: string;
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
    syncedSessions?: number;
    sessionSyncWarning?: string;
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

export type CloudSyncPreferencesStatus = {
    connected: boolean;
    syncState: CloudSyncState;
    localHash: string;
    cloudExists: boolean;
    cloudRevision: number;
    cloudHash?: string;
    lastSyncedRevision: number;
    lastSyncedAt?: string;
    cloudUpdatedAt?: string;
    lastDeviceName?: string;
    hasInstructions: boolean;
    promptCount: number;
};

export function getCloudSyncPreferencesStatus(signal?: AbortSignal) {
    return http.get<CloudSyncPreferencesStatus>("/cloud-sync/preferences/status", {
        signal,
        timeout: 15_000,
    });
}

export function pushCloudSyncPreferences(force = true, signal?: AbortSignal) {
    return http.post<CloudSyncPreferencesStatus>(
        "/cloud-sync/preferences/push",
        { force },
        { signal, timeout: 20_000 },
    );
}

export function pullCloudSyncPreferences(signal?: AbortSignal) {
    return http.post<CloudSyncPreferencesStatus>(
        "/cloud-sync/preferences/pull",
        {},
        { signal, timeout: 20_000 },
    );
}

export function getCloudSyncProgress(signal?: AbortSignal) {
    return http.get<CloudSyncProgress>("/cloud-sync/progress", { signal, timeout: 5_000 });
}

export function getCloudSyncStatus(signal?: AbortSignal, teamId?: string) {
    return http.get<CloudSyncStatus>("/cloud-sync/status", {
        params: compactApiParams({ teamId: teamId || undefined }),
        signal,
        timeout: 15_000,
    });
}

export async function listCloudSyncCanvases(signal?: AbortSignal, teamId?: string): Promise<CloudSyncCanvasItem[]> {
    const res = await http.get<{ items: CloudSyncCanvasItem[] }>("/cloud-sync/canvases", {
        params: compactApiParams({ teamId: teamId || undefined }),
        signal,
        timeout: 20_000,
    });
    return res.items ?? [];
}

export function pushCloudSyncCanvas(
    canvasId: string,
    opts?: { autoResolve?: boolean; summary?: string; teamId?: string; signal?: AbortSignal },
) {
    return http.post<CloudSyncPushResult>(
        `/cloud-sync/canvases/${encodeURIComponent(canvasId)}/push`,
        {
            autoResolve: opts?.autoResolve ?? true,
            summary: opts?.summary || undefined,
            teamId: opts?.teamId || undefined,
        },
        { signal: opts?.signal, timeout: 0 },
    );
}

export function pullCloudSyncCanvas(
    canvasId: string,
    opts?: { forceOverwrite?: boolean; teamId?: string; signal?: AbortSignal },
) {
    return http.post<CloudSyncPullResult>(
        `/cloud-sync/canvases/${encodeURIComponent(canvasId)}/pull`,
        {
            forceOverwrite: Boolean(opts?.forceOverwrite),
            teamId: opts?.teamId || undefined,
        },
        { signal: opts?.signal, timeout: 0 },
    );
}

export function deleteCloudSyncCanvas(canvasId: string, teamId?: string) {
    return http.delete<{ ok: boolean; canvasId: string }>(
        `/cloud-sync/canvases/${encodeURIComponent(canvasId)}`,
        {
            params: compactApiParams({ teamId: teamId || undefined }),
            timeout: 15_000,
        },
    );
}

export function purgeCloudSyncTrash(signal?: AbortSignal, teamId?: string) {
    return http.post<CloudSyncTrashPurgeResult>(
        "/cloud-sync/trash/purge",
        { teamId: teamId || undefined },
        { signal, timeout: 60_000 },
    );
}

export async function listCloudSyncRevisions(
    canvasId: string,
    limit = 20,
    signal?: AbortSignal,
    teamId?: string,
): Promise<CloudSyncRevisionSummary[]> {
    const res = await http.get<{ items: CloudSyncRevisionSummary[] }>(
        `/cloud-sync/canvases/${encodeURIComponent(canvasId)}/revisions`,
        { params: compactApiParams({ limit, teamId: teamId || undefined }), signal, timeout: 15_000 },
    );
    return res.items ?? [];
}

export function restoreCloudSyncRevision(canvasId: string, rev: number, teamId?: string) {
    return http.post<CloudSyncRestoreResult>(
        `/cloud-sync/canvases/${encodeURIComponent(canvasId)}/revisions/${encodeURIComponent(String(rev))}/restore`,
        { teamId: teamId || undefined },
        { timeout: 0 },
    );
}

export function shouldShowCloudSyncSpaceSwitcher(status: CloudSyncStatus | null | undefined): boolean {
    return Boolean(status?.connected && status?.enabled && Array.isArray(status.spaces) && status.spaces.length > 1);
}

export function resolveCloudSyncSpaceBadge(status: CloudSyncStatus | null | undefined): string {
    if (!status) return "个人空间";
    const planCode = (status.plan_code || "").trim().toLowerCase();
    const planLabel = planCode === "studio"
        ? "Studio"
        : planCode === "pro"
            ? "Pro"
            : planCode === "free"
                ? "Free"
                : (status.plan_name || "").trim();
    if (status.space_type === "team") {
        return planLabel ? `${planLabel} · 团队空间` : "团队空间";
    }
    return planLabel ? `${planLabel} · 个人空间` : "个人多设备同步";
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
