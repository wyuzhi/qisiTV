import assert from "node:assert/strict";
import test, { describe } from "node:test";

import { canvasLodThumbnailKey, isEntityCardLodThumbnailNode } from "@/lib/canvas/canvas-lod-thumbnails";
import { storyboardAssetNodeBadge, storyboardAssetRoleForNode } from "@/lib/canvas/canvas-storyboard-assets";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

function makeEntityNode(category: "character" | "environment" | "prop", coverUrl?: string): CanvasNodeData {
    return {
        id: `node-${category}`,
        type: CanvasNodeType.Text,
        title: category,
        position: { x: 0, y: 0 },
        width: 280,
        height: 320,
        metadata: {
            workflowKind: "character",
            characterAssetId: `entity-${category}`,
            entityCategory: category,
            characterCoverUrl: coverUrl,
        },
    };
}

describe("Subject Card storyboard badges & LOD thumbnails", () => {
    test("storyboard badge and default role honor entityCategory for character, environment, and prop cards", () => {
        assert.equal(storyboardAssetNodeBadge(makeEntityNode("character")), "角色");
        assert.equal(storyboardAssetRoleForNode(makeEntityNode("character")), "character");

        assert.equal(storyboardAssetNodeBadge(makeEntityNode("environment")), "场景");
        assert.equal(storyboardAssetRoleForNode(makeEntityNode("environment")), "environment");

        assert.equal(storyboardAssetNodeBadge(makeEntityNode("prop")), "道具");
        assert.equal(storyboardAssetRoleForNode(makeEntityNode("prop")), "prop");
    });

    test("LOD thumbnail key resolves Subject Card portrait cover when present", () => {
        const withCover = makeEntityNode("character", "/api/resources/res-1/file");
        assert.equal(isEntityCardLodThumbnailNode(withCover), true);
        assert.equal(canvasLodThumbnailKey(withCover), "entity:/api/resources/res-1/file");

        const withoutCover = makeEntityNode("prop");
        assert.equal(isEntityCardLodThumbnailNode(withoutCover), false);
        assert.equal(canvasLodThumbnailKey(withoutCover), "");

        // Regular image node bound to a character asset must keep its normal image thumbnail path.
        const boundImageNode: CanvasNodeData = {
            id: "node-img-1",
            type: CanvasNodeType.Image,
            title: "镜头首帧",
            position: { x: 0, y: 0 },
            width: 320,
            height: 560,
            metadata: {
                characterAssetId: "entity-character",
                characterCoverUrl: "/api/resources/portrait/file",
                storageKey: "resource:shot-1",
            },
        };
        assert.equal(isEntityCardLodThumbnailNode(boundImageNode), false);
        assert.equal(canvasLodThumbnailKey(boundImageNode), "image:resource:shot-1");
    });
});
