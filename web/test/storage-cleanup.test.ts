import { afterEach, describe, expect, test } from "bun:test";
import { ApiError, apiClient } from "@/services/api/request";
import {
    describeStorageCleanupError,
    formatStorageBytes,
    getStorageCleanupPreview,
    isStorageCleanupAbortError,
    runStorageCleanup,
    selectDefaultCleanupCategories,
    storageCleanupConflictMessage,
    type StorageCleanupPreview,
} from "@/services/api/storage-cleanup";
import { assistantActionLabel, assistantLifecycleText } from "@/pages/canvas/canvas-assistant-copy";

const originalAdapter = apiClient.defaults.adapter;

afterEach(() => {
    apiClient.defaults.adapter = originalAdapter;
});

describe("storage cleanup API helpers and copy", () => {
    test("formatStorageBytes formats edge cases and units cleanly", () => {
        expect(formatStorageBytes(0)).toBe("0 B");
        expect(formatStorageBytes(-10)).toBe("0 B");
        expect(formatStorageBytes(Number.NaN)).toBe("0 B");
        expect(formatStorageBytes(512)).toBe("512 B");
        expect(formatStorageBytes(1024)).toBe("1 KB");
        expect(formatStorageBytes(1536)).toBe("1.5 KB");
        expect(formatStorageBytes(12.34 * 1024 * 1024)).toBe("12.3 MB");
        expect(formatStorageBytes(2.5 * 1024 ** 3)).toBe("2.5 GB");
    });

    test("selectDefaultCleanupCategories picks only non-empty default-selected categories", () => {
        const preview: StorageCleanupPreview = {
            totalWorkspaceBytes: 10_000,
            diskFreeBytes: 90_000,
            reclaimableBytes: 4_000,
            activeTransferBlocked: false,
            protectionWindowMinutes: 15,
            autoGcWindowHours: 24,
            scannedAt: "2026-04-20T00:00:00Z",
            categories: [
                { key: "unused_resources", label: "未引用的媒体文件", description: "", fileCount: 2, bytes: 3_000, defaultSelected: true },
                { key: "stale_exports", label: "旧的工程与时间线压缩包", description: "", fileCount: 0, bytes: 0, defaultSelected: true },
                { key: "regenerable_caches", label: "缩略图与视频播放缓存", description: "", fileCount: 1, bytes: 1_000, defaultSelected: false },
                { key: "temp_files", label: "临时与残留文件", description: "", fileCount: 1, bytes: 0, defaultSelected: true },
            ],
        };
        expect(selectDefaultCleanupCategories(preview)).toEqual(["unused_resources", "temp_files"]);
    });

    test("conflict and abort errors translate into plain Chinese", () => {
        expect(storageCleanupConflictMessage("cloud_sync_in_progress")).toContain("云同步");
        expect(storageCleanupConflictMessage("storage_migration_in_progress")).toContain("迁移");
        const syncErr = new ApiError("busy", { status: 409, reason: "cloud_sync_in_progress" });
        expect(describeStorageCleanupError(syncErr, "fallback")).toContain("云同步");
        expect(isStorageCleanupAbortError(new DOMException("aborted", "AbortError"))).toBe(true);
        expect(isStorageCleanupAbortError(new Error("boom"))).toBe(false);
    });

    test("getStorageCleanupPreview and runStorageCleanup hit expected endpoints with extended timeouts", async () => {
        const seen: Array<{ method?: string; url?: string; timeout?: number; data?: string }> = [];
        const samplePreview: StorageCleanupPreview = {
            totalWorkspaceBytes: 5_000,
            diskFreeBytes: 50_000,
            reclaimableBytes: 2_000,
            activeTransferBlocked: false,
            protectionWindowMinutes: 15,
            autoGcWindowHours: 24,
            scannedAt: "2026-04-20T00:00:00Z",
            categories: [],
        };
        apiClient.defaults.adapter = async (config) => {
            seen.push({
                method: config.method,
                url: config.url,
                timeout: config.timeout,
                data: typeof config.data === "string" ? config.data : undefined,
            });
            if (config.url === "/storage/cleanup-preview") {
                return { status: 200, statusText: "OK", headers: {}, config, data: { code: 0, msg: "ok", data: samplePreview } };
            }
            return {
                status: 200,
                statusText: "OK",
                headers: {},
                config,
                data: {
                    code: 0,
                    msg: "ok",
                    data: { freedBytes: 2_000, removedFiles: 3, skippedFiles: 0, remaining: { ...samplePreview, reclaimableBytes: 0 } },
                },
            };
        };

        const preview = await getStorageCleanupPreview();
        expect(preview.reclaimableBytes).toBe(2_000);
        const result = await runStorageCleanup(["unused_resources", "temp_files"]);
        expect(result.freedBytes).toBe(2_000);
        expect(result.removedFiles).toBe(3);

        expect(seen).toHaveLength(2);
        expect(seen[0]).toMatchObject({ method: "get", url: "/storage/cleanup-preview" });
        expect((seen[0].timeout ?? 0) >= 60_000).toBe(true);
        expect(seen[1]).toMatchObject({ method: "post", url: "/storage/cleanup" });
        expect((seen[1].timeout ?? 0) >= 180_000).toBe(true);
        expect(JSON.parse(seen[1].data || "{}")).toEqual({ categories: ["unused_resources", "temp_files"] });
    });

    test("assistant copy exposes plain Chinese labels for workspace storage tools", () => {
        expect(assistantActionLabel("workspace.storage.inspect")).toBe("扫描工作区存储");
        expect(assistantActionLabel("workspace_storage_inspect")).toBe("扫描工作区存储");
        expect(assistantActionLabel("workspace.storage.cleanup")).toBe("清理工作区存储");
        expect(assistantActionLabel("workspace_storage_cleanup")).toBe("清理工作区存储");
        expect(assistantLifecycleText({ phase: "tool", toolName: "workspace.storage.inspect" })).toBe("正在扫描工作区存储占用。");
        expect(assistantLifecycleText({ phase: "tool_end", toolName: "workspace.storage.cleanup", success: true })).toContain("已完成工作区存储清理");
    });
});
