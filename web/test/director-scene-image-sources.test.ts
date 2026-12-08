import { describe, expect, test } from "bun:test";

import { buildDirectorCanvasImageNodes, buildDirectorSceneImageAssets } from "@/lib/canvas/director/director-scene-image-sources";
import type { Asset, EntityAsset, ImageAsset } from "@/stores/use-asset-store";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

describe("Bug 3: Director Stage scene import includes Scene Cards and storageKey-backed images", () => {
    const regularImage: ImageAsset = {
        id: "img-asset-1",
        kind: "image",
        title: "港口全景图",
        coverUrl: "",
        tags: [],
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        data: { dataUrl: "", storageKey: "resource:res-port-1", width: 1920, height: 1080, bytes: 1024, mimeType: "image/png" },
    };

    const sceneCard: EntityAsset = {
        id: "scene-s14",
        kind: "entity",
        title: "雨夜码头",
        category: "environment",
        coverUrl: "",
        tags: ["船舱"],
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        data: {
            version: 1,
            definition: { description: "百年老木船" },
            representations: [
                { id: "rep-1", role: "primary", resourceId: "res-s14-cover", width: 1280, height: 720 },
            ],
        },
    };

    const characterCard: EntityAsset = {
        id: "char-1",
        kind: "entity",
        title: "林岚",
        category: "character",
        coverUrl: "/api/resources/res-char-1/file",
        tags: [],
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        data: {
            version: 1,
            definition: {},
            representations: [{ id: "rep-c1", role: "primary", url: "/api/resources/res-char-1/file" }],
        },
    };

    const emptySceneCard: EntityAsset = {
        ...sceneCard,
        id: "scene-empty",
        title: "无图场景",
        data: { version: 1, definition: {}, representations: [] },
    };

    const archivedSceneCard: EntityAsset = {
        ...sceneCard,
        id: "scene-archived",
        title: "已归档场景",
        status: "archived",
    };

    const unresolvableStorageKeyImage: ImageAsset = {
        ...regularImage,
        id: "img-non-resource-key",
        title: "无法解析的旧存储键",
        coverUrl: "",
        data: { dataUrl: "", storageKey: "image:legacy-idb-only", width: 1024, height: 1024, bytes: 0, mimeType: "image/png" },
    };

    test("buildDirectorSceneImageAssets projects environment Scene Cards and resource storageKey images while excluding character cards, archived, and unresolvable items", () => {
        const assets: Asset[] = [regularImage, sceneCard, characterCard, emptySceneCard, archivedSceneCard, unresolvableStorageKeyImage];
        const projected = buildDirectorSceneImageAssets(assets);
        expect(projected.map((item) => item.id)).toEqual(["img-asset-1", "scene-s14"]);
        expect(projected[0]?.data.dataUrl).toContain("/resources/res-port-1/file");
        expect(projected[0]?.data.storageKey).toBe("resource:res-port-1");
        expect(projected[1]?.title).toBe("雨夜码头");
        expect(projected[1]?.data.dataUrl).toContain("/resources/res-s14-cover/file");
        expect(projected[1]?.data.storageKey).toBe("resource:res-s14-cover");
        expect(projected[1]?.data.width).toBe(1280);
        expect(projected[1]?.data.height).toBe(720);
    });

    test("buildDirectorCanvasImageNodes includes regular Image nodes (including storageKey-only) and canvas-placed Scene Cards with cover URL mapped to content", () => {
        const nodes: CanvasNodeData[] = [
            {
                id: "img-node-url",
                type: CanvasNodeType.Image,
                title: "画布图 1",
                position: { x: 0, y: 0 },
                width: 320,
                height: 200,
                metadata: { content: "https://example.com/a.png" },
            },
            {
                id: "img-node-key-only",
                type: CanvasNodeType.Image,
                title: "画布图 2",
                position: { x: 0, y: 0 },
                width: 320,
                height: 200,
                metadata: { storageKey: "resource:res-img-2" },
            },
            {
                id: "scene-card-node",
                type: CanvasNodeType.Text,
                title: "雨夜码头",
                position: { x: 0, y: 0 },
                width: 240,
                height: 280,
                metadata: {
                    workflowKind: "character",
                    entityCategory: "environment",
                    characterAssetId: "scene-s14",
                    content: "雨夜码头 文字设定提示词",
                    characterCoverUrl: "/api/resources/res-s14-cover/file",
                    storageKey: "resource:res-s14-cover",
                },
            },
            {
                id: "img-node-unresolvable-key",
                type: CanvasNodeType.Image,
                title: "无可用 URL 图片",
                position: { x: 0, y: 0 },
                width: 320,
                height: 200,
                metadata: { storageKey: "image:legacy-idb-only" },
            },
            {
                id: "char-card-node",
                type: CanvasNodeType.Text,
                title: "林岚",
                position: { x: 0, y: 0 },
                width: 240,
                height: 280,
                metadata: {
                    workflowKind: "character",
                    entityCategory: "character",
                    characterAssetId: "char-1",
                    characterCoverUrl: "/api/resources/res-char-1/file",
                },
            },
        ];

        const projected = buildDirectorCanvasImageNodes(nodes);
        expect(projected.map((item) => item.id)).toEqual(["img-node-url", "img-node-key-only", "scene-card-node"]);
        expect(projected[1]?.metadata?.content).toContain("/resources/res-img-2/file");
        expect(projected[2]?.title).toBe("雨夜码头");
        expect(projected[2]?.metadata?.content).toBe("/api/resources/res-s14-cover/file");
        expect(projected[2]?.metadata?.storageKey).toBe("resource:res-s14-cover");
    });
});
