import { ApiError, http } from "@/services/api/request";

export type StorageCleanupCategoryKey =
    | "unused_resources"
    | "stale_exports"
    | "regenerable_caches"
    | "temp_files";

export type StorageCleanupCategory = {
    key: StorageCleanupCategoryKey;
    label: string;
    description: string;
    fileCount: number;
    bytes: number;
    defaultSelected: boolean;
};

export type StorageCleanupPreview = {
    totalWorkspaceBytes: number;
    diskFreeBytes: number;
    reclaimableBytes: number;
    activeTransferBlocked: boolean;
    blockReason?: string;
    protectionWindowMinutes: number;
    autoGcWindowHours: number;
    scannedAt: string;
    categories: StorageCleanupCategory[];
};

export type StorageCleanupResult = {
    freedBytes: number;
    removedFiles: number;
    skippedFiles: number;
    remaining: StorageCleanupPreview;
};

const STORAGE_PREVIEW_TIMEOUT_MS = 60_000;
const STORAGE_CLEANUP_TIMEOUT_MS = 180_000;

export function formatStorageBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
    const units = ["B", "KB", "MB", "GB", "TB"];
    let value = bytes;
    let unitIndex = 0;
    while (value >= 1024 && unitIndex < units.length - 1) {
        value /= 1024;
        unitIndex += 1;
    }
    if (unitIndex === 0) return `${Math.round(value)} B`;
    const decimals = value >= 100 ? 0 : value >= 10 ? 1 : 2;
    return `${Number(value.toFixed(decimals))} ${units[unitIndex]}`;
}

export function storageCleanupConflictMessage(reason?: string, fallback?: string): string {
    switch (reason) {
        case "cloud_sync_in_progress":
            return "正在进行云同步传输，请等待同步完成后再清理。";
        case "storage_migration_in_progress":
            return "正在迁移工作区目录，请等待迁移完成后再清理。";
        case "invalid_cleanup_category":
            return "请至少选择一项可清理的内容。";
        default:
            return fallback || "存储清理暂时无法执行，请稍后重试。";
    }
}

export function describeStorageCleanupError(error: unknown, fallback: string): string {
    if (error instanceof ApiError) {
        if (error.status === 409 || error.reason === "cloud_sync_in_progress" || error.reason === "storage_migration_in_progress") {
            return storageCleanupConflictMessage(error.reason, error.message || fallback);
        }
        return error.message || fallback;
    }
    if (error instanceof Error && error.message.trim()) {
        return error.message;
    }
    return fallback;
}

export function isStorageCleanupAbortError(error: unknown): boolean {
    return error instanceof DOMException && error.name === "AbortError";
}

export function selectDefaultCleanupCategories(preview: StorageCleanupPreview): StorageCleanupCategoryKey[] {
    return preview.categories
        .filter((item) => item.defaultSelected && (item.fileCount > 0 || item.bytes > 0))
        .map((item) => item.key);
}

export function getStorageCleanupPreview(options?: { signal?: AbortSignal }): Promise<StorageCleanupPreview> {
    return http.get<StorageCleanupPreview>("/storage/cleanup-preview", {
        signal: options?.signal,
        timeout: STORAGE_PREVIEW_TIMEOUT_MS,
    });
}

export function runStorageCleanup(
    categories: StorageCleanupCategoryKey[],
    options?: { signal?: AbortSignal },
): Promise<StorageCleanupResult> {
    return http.post<StorageCleanupResult>(
        "/storage/cleanup",
        { categories },
        {
            signal: options?.signal,
            timeout: STORAGE_CLEANUP_TIMEOUT_MS,
        },
    );
}
