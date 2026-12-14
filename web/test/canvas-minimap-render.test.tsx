import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { Minimap } from "@/components/canvas/canvas-mini-map";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

function makeNode(id: string, title: string, x: number, y: number, type: CanvasNodeType = CanvasNodeType.Image): CanvasNodeData {
    return {
        id,
        type,
        title,
        position: { x, y },
        width: 340,
        height: 480,
        metadata: { status: "success" },
    };
}

describe("canvas minimap rendering", () => {
    test("does not render permanent per-node floating text pills that overlap inside the 240x160 minimap", () => {
        const nodes: CanvasNodeData[] = [
            makeNode("img-1", "图片1", 0, 0, CanvasNodeType.Image),
            makeNode("img-2", "女孩 生成角色设定图: 保持面部特征与服装细节一致", 380, 0, CanvasNodeType.Image),
            makeNode("vid-1", "视频节点1", 760, 0, CanvasNodeType.Video),
            makeNode("img-3", "女孩 生成角色设定图: 背面三视图", 380, 520, CanvasNodeType.Image),
            makeNode("img-4", "女孩 生成角色设定图: 侧面特写", 380, 1040, CanvasNodeType.Image),
        ];

        const html = renderToStaticMarkup(
            <Minimap
                nodes={nodes}
                viewport={{ x: 0, y: 0, k: 0.6 }}
                viewportSize={{ width: 1280, height: 800 }}
                onViewportChange={() => {}}
            />,
        );

        // Minimap must still render every visible node marker with accessible titles.
        expect(html).toContain('data-minimap-node-id="img-1"');
        expect(html).toContain('data-minimap-node-id="vid-1"');
        expect(html).toContain('title="视频节点1"');

        // At rest (no hover), the 240x160 minimap must NOT render permanent floating <span> text badges
        // over every node, because they are wider than the tiny thumbnails and overlap each other.
        expect(html).not.toContain(">视频节点1<");
        expect(html).not.toContain(">女孩 生成角色设定图:");
        expect(html).not.toContain("max-w-[7.5rem]");
        expect(html).not.toContain("text-[9px]");
    });

    test("hides collapsed batch child nodes from the minimap", () => {
        const nodes: CanvasNodeData[] = [
            {
                id: "root-1",
                type: CanvasNodeType.Image,
                title: "主图",
                position: { x: 0, y: 0 },
                width: 340,
                height: 340,
                metadata: {
                    status: "success",
                    isBatchRoot: true,
                    batchChildIds: ["child-1", "child-2"],
                    imageBatchExpanded: false,
                },
            },
            {
                id: "child-1",
                type: CanvasNodeType.Image,
                title: "子图 1",
                position: { x: 460, y: 0 },
                width: 340,
                height: 340,
                metadata: { status: "success", batchRootId: "root-1" },
            },
            {
                id: "child-2",
                type: CanvasNodeType.Image,
                title: "子图 2",
                position: { x: 836, y: 0 },
                width: 340,
                height: 340,
                metadata: { status: "success", batchRootId: "root-1" },
            },
        ];

        const html = renderToStaticMarkup(
            <Minimap
                nodes={nodes}
                viewport={{ x: 0, y: 0, k: 1 }}
                viewportSize={{ width: 1280, height: 800 }}
                onViewportChange={() => {}}
            />,
        );

        expect(html).toContain('data-minimap-node-id="root-1"');
        expect(html).not.toContain('data-minimap-node-id="child-1"');
        expect(html).not.toContain('data-minimap-node-id="child-2"');
    });
});
