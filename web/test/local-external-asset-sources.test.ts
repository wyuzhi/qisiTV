import { afterEach, describe, expect, test } from "bun:test";

import {
    clearExternalAssetSnapshots,
    createLocalExternalAssetSourceState,
    externalAssetFolderId,
    externalAssetRefKey,
    getExternalAssetSnapshot,
    parseExternalAssetFolderId,
    rememberExternalAssetSnapshot,
    scopedExternalAssetSourceId,
    toExternalPickerItem,
} from "@/hooks/use-external-asset-sources";
import type { PluginAssetSourceContribution } from "@/lib/plugins/plugin-types";

afterEach(() => {
    clearExternalAssetSnapshots();
});

describe("local external asset sources", () => {
    test("returns empty collections and rejects external import or upload in local workspaces", async () => {
        const state = createLocalExternalAssetSourceState();
        expect(state.items).toEqual([]);
        expect(state.folders).toEqual([]);
        expect(state.categoryLabels).toEqual({});
        expect(state.loading).toBe(false);
        expect(state.error).toBe("");

        await expect(
            state.importExternalAsset({
                sourceId: "plugin:cloud",
                sourceName: "Cloud Drive",
                item: { id: "ext-1", kind: "image", title: "Demo", url: "https://example.com/a.png" },
            } as never),
        ).rejects.toThrow("本地工作区仅支持本地素材");

        await expect(
            state.uploadExternalFiles([new File(["img"], "demo.png", { type: "image/png" })]),
        ).rejects.toThrow("本地工作区仅支持本地素材");
    });

    test("normalizes plugin external asset items, namespaces folders, and caches snapshots", () => {
        const contribution: PluginAssetSourceContribution = {
            id: "ysdui-library",
            name: "银盛云枢壹算素材库",
            protocols: ["ysdui-video"],
            provider: {
                async list() {
                    return [];
                },
            },
        };
        const pickerItem = toExternalPickerItem(contribution, {
            id: "actor-01",
            kind: "image",
            title: "林晚晚（女主播）",
            folderId: "portraits",
            thumbnailUrl: "https://cdn.example.com/lin.jpg",
            providerAsset: {
                uri: "asset://asset-lin-01",
            },
        });
        expect(pickerItem.id).toBe("external:ysdui-library:actor-01");
        expect(pickerItem.category).toBe("external:ysdui-library");
        expect(pickerItem.folderId).toBe(externalAssetFolderId("ysdui-library", "portraits"));
        expect(parseExternalAssetFolderId(pickerItem.folderId!)).toEqual({
            sourceId: "ysdui-library",
            folderId: "portraits",
        });
        const scopedId = scopedExternalAssetSourceId("beeftv-plugin-ysdui", "ysdui-library");
        const scopedFolderId = externalAssetFolderId(scopedId, "authorized-human");
        expect(parseExternalAssetFolderId(scopedFolderId)).toEqual({
            sourceId: scopedId,
            folderId: "authorized-human",
        });
        expect(pickerItem.external?.item.providerAsset).toEqual({
            uri: "asset://asset-lin-01",
            protocols: ["ysdui-video"],
            sourceId: "ysdui-library",
            sourceName: "银盛云枢壹算素材库",
        });
        expect(getExternalAssetSnapshot(pickerItem.id)).toBeUndefined();
        rememberExternalAssetSnapshot({
            id: externalAssetRefKey("ysdui-library", "actor-01"),
            title: pickerItem.title,
            kind: "image",
            previewUrl: pickerItem.imageUrl,
            providerAsset: pickerItem.external?.item.providerAsset,
        });
        expect(getExternalAssetSnapshot("ysdui-library:actor-01")?.providerAsset?.uri).toBe("asset://asset-lin-01");
        expect(getExternalAssetSnapshot(pickerItem.id)?.providerAsset?.uri).toBe("asset://asset-lin-01");
    });
});
