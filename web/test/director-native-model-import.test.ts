import { describe, expect, test } from "bun:test";

import { runNativeDirectorModelImport } from "../src/components/canvas/director/use-director-workbench-media";
import { releaseDirectorFocusAfterPointer } from "../src/lib/canvas/director/director-shortcuts";
import type { NewAsset } from "../src/stores/use-asset-store";

describe("director native model import", () => {
    test("cancelling the native file picker returns null without persisting any asset", async () => {
        let persistCalls = 0;
        const result = await runNativeDirectorModelImport({
            importLocalModel: async () => ({ cancelled: true }),
            signal: new AbortController().signal,
            isCurrent: () => true,
            persistLibraryAssetFn: async () => {
                persistCalls += 1;
                return { assetId: "unexpected", created: true, confirmed: true };
            },
        });
        expect(result).toBeNull();
        expect(persistCalls).toBe(0);
    });

    test("importing a native .glb model persists a canonical resource-backed ModelAsset", async () => {
        const persistedAssets: NewAsset[] = [];
        const result = await runNativeDirectorModelImport({
            importLocalModel: async () => ({
                cancelled: false,
                resourceId: "res-glb-42",
                fileName: "hero_rig.glb",
                mimeType: "model/gltf-binary",
                size: 4096,
            }),
            signal: new AbortController().signal,
            isCurrent: () => true,
            persistLibraryAssetFn: async (input) => {
                persistedAssets.push(input.asset);
                return { assetId: "asset-glb-42", created: true, confirmed: true };
            },
        });
        expect(result).toEqual({ persist: { assetId: "asset-glb-42", created: true, confirmed: true } });
        expect(persistedAssets).toHaveLength(1);
        const asset = persistedAssets[0]!;
        expect(asset.kind).toBe("model");
        expect(asset.title).toBe("hero_rig");
        if (asset.kind === "model") {
            expect(asset.data.storageKey).toBe("resource:res-glb-42");
            expect(asset.data.url).toBe("/api/resources/res-glb-42/file");
            expect(asset.data.fileName).toBe("hero_rig.glb");
            expect(asset.data.mimeType).toBe("model/gltf-binary");
            expect(asset.data.bytes).toBe(4096);
        }
    });

    test("stale session ignores a late native model selection", async () => {
        let persistCalls = 0;
        const result = await runNativeDirectorModelImport({
            importLocalModel: async () => ({
                cancelled: false,
                resourceId: "res-stale",
                fileName: "late.glb",
                mimeType: "model/gltf-binary",
                size: 128,
            }),
            signal: new AbortController().signal,
            isCurrent: () => false,
            persistLibraryAssetFn: async () => {
                persistCalls += 1;
                return { assetId: "unexpected", created: true, confirmed: true };
            },
        });
        expect(result).toBeNull();
        expect(persistCalls).toBe(0);
    });

    test("releaseDirectorFocusAfterPointer safely ignores null currentTarget", () => {
        expect(() => releaseDirectorFocusAfterPointer({ detail: 1, currentTarget: null })).not.toThrow();
        expect(() => releaseDirectorFocusAfterPointer({ detail: 1, currentTarget: undefined })).not.toThrow();
    });
});
