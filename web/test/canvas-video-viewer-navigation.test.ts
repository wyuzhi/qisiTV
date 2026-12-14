import { describe, expect, test } from "bun:test";

import {
    collectPlayableCanvasVideoNodes,
    formatFilmstripDuration,
    formatFilmstripIndex,
} from "../src/components/canvas/image-viewer/canvas-video-filmstrip";
import { CanvasNodeType, type CanvasNodeData } from "../src/types/canvas";

function makeNode(
    id: string,
    type: CanvasNodeType,
    x: number,
    y: number,
    metadata: CanvasNodeData["metadata"] = {},
): CanvasNodeData {
    return { id, type, title: id, position: { x, y }, width: 320, height: 220, metadata };
}

describe("视频预览底部胶片条节点收集与排序", () => {
    test("只收集已有视频内容的视频节点，并按从上到下、从左到右阅读顺序排序", () => {
        const img = makeNode("img-1", CanvasNodeType.Image, 0, 0, { content: "/img.png" });
        const emptyVid = makeNode("vid-empty", CanvasNodeType.Video, 50, 0, { status: "loading" });
        const v3 = makeNode("vid-3", CanvasNodeType.Video, 100, 320, { storageKey: "resource:v3" });
        const v2 = makeNode("vid-2", CanvasNodeType.Video, 480, 20, { content: "/v2.mp4" });
        const v1 = makeNode("vid-1", CanvasNodeType.Video, 100, 10, { content: "/v1.mp4" });
        const v4 = makeNode("vid-4", CanvasNodeType.Video, 520, 310, { content: "/v4.mp4" });

        const sorted = collectPlayableCanvasVideoNodes([img, emptyVid, v3, v2, v1, v4], v2);
        expect(sorted.map((item) => item.id)).toEqual(["vid-1", "vid-2", "vid-3", "vid-4"]);
    });

    test("即使当前打开的视频节点只有临时状态，也始终保留在列表中", () => {
        const current = makeNode("vid-cur", CanvasNodeType.Video, 0, 0, {});
        const ready = makeNode("vid-ready", CanvasNodeType.Video, 400, 0, { content: "/ready.mp4" });
        const sorted = collectPlayableCanvasVideoNodes([ready], current);
        expect(sorted.map((item) => item.id)).toEqual(["vid-cur", "vid-ready"]);
    });

    test("格式化序号与时长角标稳定且无冗余单位", () => {
        expect(formatFilmstripIndex(0)).toBe("01");
        expect(formatFilmstripIndex(9)).toBe("10");
        expect(formatFilmstripDuration(0)).toBe("");
        expect(formatFilmstripDuration(4200)).toBe("0:04");
        expect(formatFilmstripDuration(65000)).toBe("1:05");
    });
});
