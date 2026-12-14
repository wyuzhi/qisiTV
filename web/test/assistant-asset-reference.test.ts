import { expect, test } from "bun:test";
import { referencedAssetIdsInPrompt } from "../src/lib/canvas/canvas-resource-references";
import { localAssetToInsertPayload } from "../src/lib/canvas/asset-insert-payload";
import { resolveAssistantAssetSelection } from "../src/services/assistant-attachments";
import type { EntityAsset } from "../src/stores/use-asset-store";

test("library mentions grant exact IDs without requiring a canvas node", () => {
    expect(referencedAssetIdsInPrompt("参考 @[asset:library-only]，再看 @[asset:second] 和 @[asset:library-only]"))
        .toEqual(["library-only", "second"]);
});

test("labels, node mentions and incomplete tokens cannot grant library access", () => {
    expect(referencedAssetIdsInPrompt("@图片1 @图片10 @[node:library-only] @[asset:] @[asset:unfinished"))
        .toEqual([]);
});

test("picking a character entity card from asset library resolves to an @[asset:id] mention instead of throwing", () => {
    const characterAsset: EntityAsset = {
        id: "entity-dudu",
        kind: "entity",
        title: "嘟嘟",
        category: "character",
        coverUrl: "/api/resources/res-dudu-1/file",
        tags: ["主角"],
        createdAt: "2026-12-07T00:00:00Z",
        updatedAt: "2026-12-07T00:00:00Z",
        data: {
            version: 1,
            definition: { appearance: "短发少女" },
            representations: [
                {
                    id: "rep-1",
                    role: "primary",
                    resourceId: "res-dudu-1",
                    storageKey: "resource:res-dudu-1",
                    url: "/api/resources/res-dudu-1/file",
                },
            ],
        },
    };
    const payload = localAssetToInsertPayload(characterAsset);
    expect(payload.kind).toBe("character");

    const resolved = resolveAssistantAssetSelection(payload);
    expect(resolved.token).toBe("@[asset:entity-dudu]");
    expect(resolved.reference.kind).toBe("character");
    expect(resolved.reference.assetId).toBe("entity-dudu");
    expect(resolved.reference.title).toBe("嘟嘟");
    expect(resolved.reference.previewUrl).toBe("/api/resources/res-dudu-1/file");
    expect(referencedAssetIdsInPrompt(`用 ${resolved.token} 出 480p 试样`)).toEqual(["entity-dudu"]);
});

test("resolveAssistantAssetSelection still rejects payloads missing an assetId", () => {
    expect(() =>
        resolveAssistantAssetSelection({
            kind: "image",
            dataUrl: "https://example.test/img.png",
            title: "未入库图片",
        }),
    ).toThrow("无法引用素材「未入库图片」");
});

test("picking a local video or audio asset does not put media file URL into previewUrl", () => {
    const videoResolved = resolveAssistantAssetSelection({
        kind: "video",
        assetId: "vid-asset-1",
        title: "参考爆款视频",
        url: "/api/resources/res-vid-1/file",
        storageKey: "resource:res-vid-1",
    });
    expect(videoResolved.token).toBe("@[asset:vid-asset-1]");
    expect(videoResolved.reference.previewUrl).toBeUndefined();
    expect(videoResolved.reference.mediaUrl).toBe("/api/resources/res-vid-1/file");
    expect(videoResolved.reference.videoPreviewSource).toEqual({
        metadata: { content: "/api/resources/res-vid-1/file", storageKey: "resource:res-vid-1" },
    });

    const audioResolved = resolveAssistantAssetSelection({
        kind: "audio",
        assetId: "aud-asset-1",
        title: "女儿原声",
        url: "/api/resources/res-aud-1/file",
        storageKey: "resource:res-aud-1",
    });
    expect(audioResolved.token).toBe("@[asset:aud-asset-1]");
    expect(audioResolved.reference.previewUrl).toBeUndefined();
    expect(audioResolved.reference.storageKey).toBe("resource:res-aud-1");
});
