import { beforeEach, describe, expect, test } from "bun:test";

import { formatTrashRetention } from "../src/components/cloud-sync/CloudSyncQuotaCard";
import {
    getCachedCloudSyncCanvasItem,
    invalidateCloudSyncCanvasesCache,
    presentCanvasCloudSyncIndicator,
    publishCloudSyncCanvasesSnapshot,
    refreshCloudSyncCanvasesSnapshot,
    resetCloudSyncCanvasesIndicatorCache,
    resolveCanvasCloudSyncState,
} from "../src/components/cloud-sync/use-cloud-sync-indicator";
import type { CloudSyncCanvasItem } from "../src/services/api/cloud-sync";

function makeCanvasItem(patch: Partial<CloudSyncCanvasItem> = {}): CloudSyncCanvasItem {
    return {
        canvasId: "c-1",
        title: "第一集",
        syncState: "synced",
        localExists: true,
        cloudExists: true,
        localRevision: 3,
        cloudRevision: 2,
        lastSyncedCloudRev: 2,
        lastSyncedLocalRev: 3,
        resourceCount: 4,
        ...patch,
    };
}

describe("画布顶栏云同步未同步状态提示", () => {
    beforeEach(() => {
        resetCloudSyncCanvasesIndicatorCache();
    });

    test("已同步画布本地 revision 递增后立即变为 ahead（琥珀点）", () => {
        const item = makeCanvasItem({ syncState: "synced", localRevision: 3, lastSyncedLocalRev: 3 });
        expect(resolveCanvasCloudSyncState(item, 3)).toBe("synced");
        expect(presentCanvasCloudSyncIndicator("synced").hasDot).toBe(false);

        const next = resolveCanvasCloudSyncState(item, 4);
        expect(next).toBe("ahead");
        const view = presentCanvasCloudSyncIndicator(next);
        expect(view.hasDot).toBe(true);
        expect(view.tone).toBe("warning");
        expect(view.label).toBe("云同步 · 本地有未上传改动");
    });

    test("编辑后撤销回原内容（后端判定 synced）时不误报未上传琥珀点，后续新改动仍触发", () => {
        const undoSynced = makeCanvasItem({
            syncState: "synced",
            localRevision: 5,
            lastSyncedLocalRev: 3,
        });
        expect(resolveCanvasCloudSyncState(undoSynced, 5)).toBe("synced");
        expect(resolveCanvasCloudSyncState(undoSynced, 6)).toBe("ahead");

        const hashMatchedInitial = makeCanvasItem({
            syncState: "synced",
            localRevision: 2,
            lastSyncedLocalRev: 0,
        });
        expect(resolveCanvasCloudSyncState(hashMatchedInitial, 2)).toBe("synced");
        expect(resolveCanvasCloudSyncState(hashMatchedInitial, 3)).toBe("ahead");
    });

    test("云端落后状态下本地又改动时立即升为 diverged（双端均有改动）", () => {
        const item = makeCanvasItem({ syncState: "behind", localRevision: 3, lastSyncedLocalRev: 3, cloudRevision: 5 });
        const behindView = presentCanvasCloudSyncIndicator(resolveCanvasCloudSyncState(item, 3));
        expect(behindView.hasDot).toBe(true);
        expect(behindView.tone).toBe("info");
        expect(behindView.label).toBe("云同步 · 云端有新版本可拉取");

        const diverged = resolveCanvasCloudSyncState(item, 4);
        expect(diverged).toBe("diverged");
        const divergedView = presentCanvasCloudSyncIndicator(diverged);
        expect(divergedView.hasDot).toBe(true);
        expect(divergedView.tone).toBe("warning");
        expect(divergedView.label).toBe("云同步 · 本地与云端均有改动");
    });

    test("未上传到云端的本地画布不显示红/黄点，避免对不想同步的草稿打扰", () => {
        const item = makeCanvasItem({
            syncState: "local_only",
            cloudExists: false,
            cloudRevision: 0,
            lastSyncedCloudRev: 0,
            lastSyncedLocalRev: 0,
        });
        const state = resolveCanvasCloudSyncState(item, 9);
        expect(state).toBe("local_only");
        const view = presentCanvasCloudSyncIndicator(state);
        expect(view.hasDot).toBe(false);
        expect(view.tone).toBe("none");
    });

    test("缓存按账号隔离，失效/强制刷新丢弃旧在途请求，且晚到跨账号响应不覆盖新快照", async () => {
        const itemA = makeCanvasItem({ canvasId: "c-a", syncState: "ahead" });
        publishCloudSyncCanvasesSnapshot([itemA], "acc-a", () => 1000);
        expect(getCachedCloudSyncCanvasItem("acc-a", "c-a")?.syncState).toBe("ahead");
        expect(getCachedCloudSyncCanvasItem("acc-b", "c-a")).toBeNull();

        // Empty accountKey must not overwrite existing account cache.
        publishCloudSyncCanvasesSnapshot([makeCanvasItem({ canvasId: "c-a", syncState: "synced" })], "", () => 2000);
        expect(getCachedCloudSyncCanvasItem("acc-a", "c-a")?.syncState).toBe("ahead");

        let fetchCount = 0;
        let resolveSlowFetch!: (items: CloudSyncCanvasItem[]) => void;
        const slowFetcher = () => new Promise<CloudSyncCanvasItem[]>((resolve) => {
            fetchCount += 1;
            resolveSlowFetch = resolve;
        });

        // Within 60s TTL, cached snapshot is reused without another fetch.
        await refreshCloudSyncCanvasesSnapshot("acc-a", { fetcher: slowFetcher, now: () => 20_000 });
        expect(fetchCount).toBe(0);

        // Start a slow fetch after invalidation; before it resolves, publish a newer snapshot for acc-b.
        invalidateCloudSyncCanvasesCache();
        const stalePromise = refreshCloudSyncCanvasesSnapshot("acc-a", { fetcher: slowFetcher, now: () => 21_000 });
        expect(fetchCount).toBe(1);

        // A forced refresh must NOT reuse the stale in-flight promise.
        const freshResult = await refreshCloudSyncCanvasesSnapshot("acc-b", {
            force: true,
            fetcher: async () => {
                fetchCount += 1;
                return [makeCanvasItem({ canvasId: "c-b", syncState: "behind" })];
            },
            now: () => 22_000,
        });
        expect(fetchCount).toBe(2);
        expect(freshResult?.get("c-b")?.syncState).toBe("behind");

        // Now resolve the older acc-a request — epoch guard must ignore it!
        resolveSlowFetch([makeCanvasItem({ canvasId: "c-a", syncState: "diverged" })]);
        await stalePromise;
        expect(getCachedCloudSyncCanvasItem("acc-b", "c-b")?.syncState).toBe("behind");
        expect(getCachedCloudSyncCanvasItem("acc-a", "c-a")).toBeNull();
    });
});

describe("回收站保留时长文案", () => {
    test("整天按天展示，非整天按小时展示，缺省为 1 天", () => {
        expect(formatTrashRetention(undefined)).toBe("1 天");
        expect(formatTrashRetention(24)).toBe("1 天");
        expect(formatTrashRetention(48)).toBe("2 天");
        expect(formatTrashRetention(12)).toBe("12 小时");
    });
});
