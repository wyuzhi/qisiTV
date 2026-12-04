import { describe, expect, test } from "bun:test";

import { buildNodeGenerationContext, hydrateNodeGenerationContext } from "@/components/canvas/canvas-node-generation";
import { fitImageNodeToDecodedSize } from "@/lib/canvas/canvas-node-size";
import { buildAssetMentionReferences } from "@/lib/canvas/canvas-resource-references";
import { compileBoundMediaReferences, renderCharacterReferenceBindings } from "@/lib/canvas/generation-reference-contract";
import { BATCH_UPLOAD_COLUMN_GAP, buildCanvasAssetPayloadNodes } from "@/pages/canvas/canvas-upload-asset-payload";
import type { EntityAsset } from "@/stores/asset-types";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

const characterEntity: EntityAsset = {
    id: "entity-hero",
    kind: "entity",
    category: "character",
    status: "confirmed",
    title: "林晚",
    coverUrl: "https://cdn.example.com/linwan-main.png",
    tags: ["主角"],
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    data: {
        definition: {
            role: "女主",
            aliases: ["晚晚"],
            appearance: "黑色短发，银框眼镜",
            clothing: "深灰风衣",
        },
        representations: [
            { id: "r1", role: "primary", url: "https://cdn.example.com/linwan-main.png" },
            { id: "r2", role: "side", url: "https://cdn.example.com/linwan-side.png" },
        ],
        voice: {
            voiceKey: "nova",
            voiceName: "冷静女声",
            language: "普通话",
            timbre: "清冷",
            instructions: "克制低语",
        },
    },
};

const envEntity: EntityAsset = {
    id: "entity-store",
    kind: "entity",
    category: "environment",
    status: "confirmed",
    title: "雨夜便利店",
    coverUrl: "https://cdn.example.com/store.png",
    tags: ["场景"],
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    data: {
        definition: {
            description: "霓虹闪烁的街角便利店",
            lighting: "青橙霓虹反光",
        },
        representations: [
            { id: "e1", role: "primary", url: "https://cdn.example.com/store.png" },
        ],
    },
};

const propEntity: EntityAsset = {
    id: "entity-watch",
    kind: "entity",
    category: "prop",
    status: "confirmed",
    title: "旧怀表",
    coverUrl: "https://cdn.example.com/watch.png",
    tags: ["道具"],
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    data: {
        definition: {
            material: "做旧黄铜",
            sizeScale: "掌心大小",
        },
        representations: [
            { id: "p1", role: "primary", url: "https://cdn.example.com/watch.png" },
        ],
    },
};

describe("direct @entity mention and freeform hydration", () => {
    test("direct @[asset:<entityId>] mentions resolve character, environment, and prop cards without placing nodes or domainProjectId", async () => {
        const mentionRefs = buildAssetMentionReferences([characterEntity, envEntity, propEntity]);
        expect(mentionRefs).toHaveLength(3);
        expect(mentionRefs[0]?.category).toBe("character");
        expect(mentionRefs[0]?.text).not.toContain("\n");
        expect(mentionRefs[0]?.searchText).toContain("晚晚");
        expect(mentionRefs[1]?.category).toBe("environment");
        expect(mentionRefs[2]?.category).toBe("prop");

        const targetNode: CanvasNodeData = {
            id: "img-target",
            type: CanvasNodeType.Image,
            title: "分镜1",
            position: { x: 0, y: 0 },
            width: 320,
            height: 240,
            metadata: {},
        };
        const prompt = "中景镜头，@[asset:entity-hero] 拿着 @[asset:entity-watch] 推门走进 @[asset:entity-store]";
        const baseContext = buildNodeGenerationContext(
            targetNode.id,
            [targetNode],
            [],
            prompt,
            [characterEntity, envEntity, propEntity],
            false,
        );
        expect(baseContext.characterReferences.map((item) => item.assetId)).toEqual(["entity-hero", "entity-watch", "entity-store"]);
        expect(baseContext.prompt).toContain("@角色1");
        expect(baseContext.prompt).toContain("@道具2");
        expect(baseContext.prompt).toContain("@场景3");

        const hydrated = await hydrateNodeGenerationContext(
            baseContext,
            "freeform-canvas-1",
            undefined,
            "image",
            false,
            true,
            { maxImages: 4, maxVideos: 0, maxAudios: 0 },
            [characterEntity, envEntity, propEntity],
        );

        // All 3 primary images + 1 supplemental side view fit within maxImages = 4.
        expect(hydrated.referenceImages.length).toBe(4);
        expect(hydrated.prompt).toContain("【角色卡：林晚】");
        expect(hydrated.prompt).toContain("【道具卡：旧怀表】");
        expect(hydrated.prompt).toContain("【场景卡：雨夜便利店】");
        expect(hydrated.resolvedCharacterVoices).toHaveLength(1);
        expect(hydrated.resolvedCharacterVoices[0]?.voiceKey).toBe("nova");

        const compiled = compileBoundMediaReferences(hydrated);
        expect(compiled.prompt).not.toContain("@[asset:");
    });

    test("project-linked canvas falls back to bare text-only unified character card when not linked in project", async () => {
        const bareCharacter: EntityAsset = {
            id: "entity-bare-draft",
            kind: "entity",
            category: "character",
            status: "confirmed",
            title: "草稿路人甲",
            coverUrl: "",
            tags: [],
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
            data: {
                definition: { appearance: "灰色鸭舌帽，背帆布包" },
                representations: [],
            },
        };
        const targetNode: CanvasNodeData = {
            id: "img-target-proj",
            type: CanvasNodeType.Image,
            title: "分镜2",
            position: { x: 0, y: 0 },
            width: 320,
            height: 240,
            metadata: {},
        };
        const baseContext = buildNodeGenerationContext(
            targetNode.id,
            [targetNode],
            [],
            "特写镜头，@[asset:entity-bare-draft] 回头张望",
            [bareCharacter],
            false,
        );
        const hydrated = await hydrateNodeGenerationContext(
            baseContext,
            "project-canvas-1",
            "domain-proj-1",
            "image",
            false,
            true,
            { maxImages: 4, maxVideos: 0, maxAudios: 0 },
            [bareCharacter],
        );
        expect(hydrated.prompt).toContain("【角色卡：草稿路人甲】");
        expect(hydrated.prompt).toContain("灰色鸭舌帽");
        expect(hydrated.referenceImages).toHaveLength(0);
    });

    test("video mode bindings render matching @角色/@场景/@道具 wording", async () => {
        const targetNode: CanvasNodeData = {
            id: "vid-target",
            type: CanvasNodeType.Video,
            title: "镜头1",
            position: { x: 0, y: 0 },
            width: 320,
            height: 240,
            metadata: {},
        };
        const baseContext = buildNodeGenerationContext(
            targetNode.id,
            [targetNode],
            [],
            "@[asset:entity-hero] 拿着 @[asset:entity-watch] 走过 @[asset:entity-store]",
            [characterEntity, envEntity, propEntity],
            true,
            { preserveMediaBindings: true },
        );
        const hydrated = await hydrateNodeGenerationContext(
            baseContext,
            "freeform-canvas-1",
            undefined,
            "video",
            false,
            false,
            { maxImages: 4, maxVideos: 0, maxAudios: 2 },
            [characterEntity, envEntity, propEntity],
        );
        expect(hydrated.characterReferenceBindings).toHaveLength(3);
        const rendered = renderCharacterReferenceBindings(hydrated.characterReferenceBindings!, hydrated);
        expect(rendered).toContain("@角色1 与「林晚」指同一角色");
        expect(rendered).toContain("@道具2 与「旧怀表」指同一道具");
        expect(rendered).toContain("@场景3 与「雨夜便利店」指同一场景");
    });

    test("batch image insertion keeps width strictly uniform across 9:16, 4:3, 2:3, 16:9, and ultra-wide panoramas without column overlap", async () => {
        const nodes = await buildCanvasAssetPayloadNodes(
            [
                { kind: "image", title: "9:16竖屏", dataUrl: "", url: "https://cdn.example.com/v.png", width: 1080, height: 1920 },
                { kind: "image", title: "4:3横屏", dataUrl: "", url: "https://cdn.example.com/f.png", width: 1200, height: 900 },
                { kind: "image", title: "3:1超宽全景", dataUrl: "", url: "https://cdn.example.com/p.png", width: 3000, height: 1000 },
                { kind: "image", title: "2:3定妆", dataUrl: "", url: "https://cdn.example.com/c.png", width: 800, height: 1200 },
                { kind: "image", title: "16:9宽屏", dataUrl: "", url: "https://cdn.example.com/w.png", width: 1920, height: 1080 },
            ],
            { x: 400, y: 300 },
        );
        expect(nodes).toHaveLength(5);
        const expectedDims: Array<[number, number, number]> = [
            [1080, 1920, 569],
            [1200, 900, 240],
            [3000, 1000, 120],
            [800, 1200, 480],
            [1920, 1080, 180],
        ];
        nodes.forEach((node, index) => {
            const [naturalW, naturalH, expectedH] = expectedDims[index]!;
            expect(node.width).toBe(320);
            expect(node.height).toBe(expectedH);
            expect(node.width).toBeLessThan(BATCH_UPLOAD_COLUMN_GAP);
            // Image decode callback must preserve the uniform 320px width (including 3:1 panorama and 9:16 portrait).
            const afterDecode = fitImageNodeToDecodedSize(node, naturalW, naturalH);
            expect(afterDecode.width).toBe(320);
            expect(afterDecode.height).toBe(expectedH);
        });
        // Verify zero horizontal overlap between columns in row 0.
        expect(nodes[0]!.position.x + nodes[0]!.width).toBeLessThan(nodes[1]!.position.x);
        expect(nodes[1]!.position.x + nodes[1]!.width).toBeLessThan(nodes[2]!.position.x);
    });
});
