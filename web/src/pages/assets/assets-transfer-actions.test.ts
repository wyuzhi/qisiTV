import assert from "node:assert/strict";
import test, { describe } from "node:test";

import { downloadLibraryAssetsBatch } from "./assets-transfer-actions";
import type { LibraryAsset } from "./assets-shared";

function createVideoAsset(index: number): LibraryAsset {
    return {
        id: `asset-${index}`,
        kind: "video",
        title: `镜头 ${index}`,
        coverUrl: "",
        tags: [],
        source: "ai",
        createdAt: "2026-12-22T00:00:00Z",
        updatedAt: "2026-12-22T00:00:00Z",
        data: {
            url: `https://example.com/v-${index}.mp4`,
            storageKey: `resource:res-${index}`,
            mimeType: "video/mp4",
            width: 1280,
            height: 720,
            bytes: 1024,
            durationMs: 5000,
        },
        metadata: { source: "generation" },
    };
}

function createMessageSpy() {
    const calls = { success: 0, warning: 0, error: 0 };
    return {
        calls,
        api: {
            loading: () => undefined,
            destroy: () => undefined,
            info: () => undefined,
            success: () => {
                calls.success += 1;
            },
            warning: () => {
                calls.warning += 1;
            },
            error: () => {
                calls.error += 1;
            },
        },
    };
}

describe("downloadLibraryAssetsBatch", () => {
    test("saves multiple selected history assets through a single native batch call instead of concurrent save dialogs", async () => {
        const assets = Array.from({ length: 12 }, (_, idx) => createVideoAsset(idx + 1));
        let chooseDirCalls = 0;
        const savedBatches: Array<Array<{ fileName: string; resourceId?: string; blob?: Blob }>> = [];
        const message = createMessageSpy();

        const result = await downloadLibraryAssetsBatch(assets, message.api as never, {
            chooseNativeBatchDir: async () => {
                chooseDirCalls += 1;
                return "dir-token-1";
            },
            saveNativeBatch: async (items) => {
                savedBatches.push(items);
                return {
                    status: "saved",
                    saved: items.length,
                    failed: 0,
                };
            },
        });

        assert.deepEqual(result, { downloaded: 12, failed: 0, cancelled: false });
        assert.equal(chooseDirCalls, 0);
        assert.equal(savedBatches.length, 1);
        assert.equal(savedBatches[0]?.length, 12);
        assert.equal(message.calls.success, 1);
    });

    test("does not count a single cancelled or failed save as a successful download", async () => {
        const message = createMessageSpy();
        const cancelled = await downloadLibraryAssetsBatch([createVideoAsset(1)], message.api as never, {
            saveMedia: async () => "cancelled",
        });
        assert.equal(cancelled?.cancelled, true);
        assert.equal(cancelled?.downloaded, 0);
        const failed = await downloadLibraryAssetsBatch([createVideoAsset(2)], message.api as never, {
            saveMedia: async () => { throw new Error("空间不足"); },
        });
        assert.equal(failed?.failed, 1);
        assert.equal(failed?.downloaded, 0);
        assert.deepEqual(message.calls, { success: 0, warning: 1, error: 0 });
    });

    test("warns and skips download when no selected assets are downloadable media", async () => {
        const message = createMessageSpy();

        const result = await downloadLibraryAssetsBatch([], message.api as never);

        assert.equal(result, null);
        assert.equal(message.calls.warning, 1);
    });
});
