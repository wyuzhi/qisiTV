import { describe, expect, test } from "bun:test";

import { describeCloudSyncProgress } from "../src/components/cloud-sync/CloudSyncProgress";
import { clampCloudSyncConcurrency, normalizeCloudSyncConcurrency } from "../src/services/api/workspace-settings";

describe("云同步传输进度文案", () => {
    test("上传显示已传文件数、字节数与百分比", () => {
        const text = describeCloudSyncProgress({ active: true, direction: "push", completedBlobs: 3, totalBlobs: 6, completedBytes: 28.4 * 1024 * 1024, totalBytes: 43.2 * 1024 * 1024 });
        expect(text).toBe("正在上传素材 3 / 6 · 28 MB / 43 MB (65%)");
    });

    test("拉取使用拉取文案，且完成数不超过总数", () => {
        const text = describeCloudSyncProgress({ active: true, direction: "pull", completedBlobs: 11, totalBlobs: 10, completedBytes: 2048, totalBytes: 1024 });
        expect(text).toBe("正在拉取素材 10 / 10 · 1.0 KB / 1.0 KB (100%)");
    });

    test("总字节数为 0 时按文件数计算百分比，不卡在 0%", () => {
        const text = describeCloudSyncProgress({ active: true, direction: "pull", completedBlobs: 2, totalBlobs: 4, completedBytes: 0, totalBytes: 0 });
        expect(text).toBe("正在拉取素材 2 / 4 · 0 B / 0 B (50%)");
    });
});

describe("云同步并发数设置", () => {
    test("缺省与越界回到默认 6，合法值保留", () => {
        expect(normalizeCloudSyncConcurrency(undefined)).toBe(6);
        expect(normalizeCloudSyncConcurrency(0)).toBe(6);
        expect(normalizeCloudSyncConcurrency(13)).toBe(6);
        expect(normalizeCloudSyncConcurrency(12)).toBe(12);
        expect(normalizeCloudSyncConcurrency(1)).toBe(1);
    });

    test("滑块输入被限制在 1 到 12", () => {
        expect(clampCloudSyncConcurrency(0)).toBe(1);
        expect(clampCloudSyncConcurrency(99)).toBe(12);
        expect(clampCloudSyncConcurrency(7.6)).toBe(8);
    });
});
