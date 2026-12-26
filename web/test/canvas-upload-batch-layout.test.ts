import { describe, expect, test } from "bun:test";

import { BATCH_UPLOAD_NODE_GAP, layoutUploadedBatchNodes, visibleUploadObstacles, buildCanvasAssetPayloadNodes } from "@/pages/canvas/canvas-upload-asset-payload";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

function makeNode(id: string, type: CanvasNodeType, width: number, height: number): CanvasNodeData {
    return {
        id,
        type,
        title: id,
        position: { x: 0, y: 0 },
        width,
        height,
        metadata: {},
    };
}

function overlapsWithGap(a: CanvasNodeData, b: CanvasNodeData, minGap: number): boolean {
    return !(
        a.position.x + a.width + minGap <= b.position.x ||
        b.position.x + b.width + minGap <= a.position.x ||
        a.position.y + a.height + minGap <= b.position.y ||
        b.position.y + b.height + minGap <= a.position.y
    );
}

describe("layoutUploadedBatchNodes", () => {
    test("arranges mixed image, video, and audio uploads without overlap and preserves gap", () => {
        const nodes = [
            makeNode("img-1", CanvasNodeType.Image, 640, 360),
            makeNode("vid-1", CanvasNodeType.Video, 560, 360),
            makeNode("aud-1", CanvasNodeType.Audio, 360, 180),
            makeNode("untouched", CanvasNodeType.Text, 300, 200),
        ];
        const laidOut = layoutUploadedBatchNodes(nodes, ["img-1", "vid-1", "aud-1"], { x: 500, y: 400 });
        const [img, vid, aud, untouched] = laidOut;

        expect(overlapsWithGap(img!, vid!, BATCH_UPLOAD_NODE_GAP)).toBe(false);
        expect(overlapsWithGap(vid!, aud!, BATCH_UPLOAD_NODE_GAP)).toBe(false);
        expect(overlapsWithGap(img!, aud!, BATCH_UPLOAD_NODE_GAP)).toBe(false);
        expect(vid!.position.x - (img!.position.x + img!.width)).toBe(BATCH_UPLOAD_NODE_GAP);
        expect(aud!.position.x - (vid!.position.x + vid!.width)).toBe(BATCH_UPLOAD_NODE_GAP);
        expect(untouched!.position).toEqual({ x: 0, y: 0 });
    });

    test("wraps onto second row without vertical overlap when more than 3 nodes", () => {
        const nodes = [
            makeNode("n1", CanvasNodeType.Image, 400, 500),
            makeNode("n2", CanvasNodeType.Video, 420, 320),
            makeNode("n3", CanvasNodeType.Audio, 360, 180),
            makeNode("n4", CanvasNodeType.Image, 480, 300),
        ];
        const laidOut = layoutUploadedBatchNodes(nodes, ["n1", "n2", "n3", "n4"], { x: 0, y: 0 });
        for (let i = 0; i < laidOut.length; i++) {
            for (let j = i + 1; j < laidOut.length; j++) {
                expect(overlapsWithGap(laidOut[i]!, laidOut[j]!, BATCH_UPLOAD_NODE_GAP)).toBe(false);
            }
        }
    });

    test("leaves single upload untouched", () => {
        const nodes = [makeNode("only", CanvasNodeType.Image, 400, 300)];
        expect(layoutUploadedBatchNodes(nodes, ["only"], { x: 100, y: 100 })).toBe(nodes);
    });
});

test("混合素材从库中一起插入时避开已有画面，不改动原节点", async () => {
    const obstacle = makeNode("prev", CanvasNodeType.Image, 720, 420);
    const built = await buildCanvasAssetPayloadNodes([
        { kind: "video", title: "v1", url: "blob:qa1", width: 1280, height: 720 },
        { kind: "video", title: "v2", url: "blob:qa2", width: 1920, height: 1080 },
        { kind: "audio", title: "sound", url: "blob:qa3" },
    ], { x: 100, y: 100 }, () => [obstacle]);
    expect(obstacle.position).toEqual({ x: 0, y: 0 });
    for (let i = 0; i < built.length; i++) {
        for (const other of [obstacle, ...built.slice(0, i)]) expect(overlapsWithGap(built[i]!, other, 39)).toBe(false);
    }
});

test("收起分组后跳过隐藏节点，不漏掉失去父级的素材", () => {
    const root = makeNode("root", CanvasNodeType.Image, 100, 100);
    const frame = makeNode("frame", CanvasNodeType.Frame, 540, 440);
    frame.metadata = { frame: { collapsed: true } };
    const batch = { ...root, id: "child", metadata: { batchRootId: root.id } };
    const inFrame = { ...root, id: "inside", parentId: "frame" };
    const orphan = { ...root, id: "orphan", parentId: "missing" };
    expect(visibleUploadObstacles([root, frame, batch, inFrame, orphan])).toEqual([root, orphan]);
});
