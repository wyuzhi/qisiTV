import { describe, expect, test } from "bun:test";

import {
    CANVAS_NODE_MAX_SIZE,
    clampCanvasNodeResize,
    isCanvasNodeSizeModified,
    resolveDefaultCanvasNodeSize,
} from "../src/lib/canvas/canvas-node-size";
import { CanvasNodeType, type CanvasNodeData } from "../src/types/canvas";

function makeNode(overrides: Partial<CanvasNodeData> = {}): CanvasNodeData {
    return {
        id: "node-1",
        type: CanvasNodeType.Image,
        title: "图片",
        position: { x: 100, y: 100 },
        width: 420,
        height: 236,
        metadata: {},
        ...overrides,
    };
}

describe("canvas node resize bounds and reset helpers", () => {
    test("caps uncontrolled far-zoom drag to CANVAS_NODE_MAX_SIZE", () => {
        const resized = clampCanvasNodeResize({
            startWidth: 420,
            startHeight: 236,
            startLeft: 100,
            startTop: 100,
            dx: 6000,
            dy: 4000,
            corner: "bottom-right",
            minWidth: 420,
            minHeight: 236,
            keepRatio: false,
            ratio: 16 / 9,
        });
        expect(resized.width).toBe(CANVAS_NODE_MAX_SIZE.width);
        expect(resized.height).toBe(CANVAS_NODE_MAX_SIZE.height);
        expect(resized.position).toEqual({ x: 100, y: 100 });
    });

    test("preserves aspect ratio within both min and max bounds when keepRatio is true", () => {
        const resized = clampCanvasNodeResize({
            startWidth: 420,
            startHeight: 236,
            startLeft: 100,
            startTop: 100,
            dx: 5000,
            dy: 100,
            corner: "bottom-right",
            minWidth: 420,
            minHeight: 236,
            keepRatio: true,
            ratio: 16 / 9,
        });
        expect(resized.width).toBe(CANVAS_NODE_MAX_SIZE.width);
        expect(Math.round(resized.height)).toBe(Math.round(CANVAS_NODE_MAX_SIZE.width / (16 / 9)));
        expect(resized.height).toBeLessThanOrEqual(CANVAS_NODE_MAX_SIZE.height);
    });

    test("anchors bottom-right corner when dragging from top-left", () => {
        const resized = clampCanvasNodeResize({
            startWidth: 600,
            startHeight: 400,
            startLeft: 200,
            startTop: 150,
            dx: 100,
            dy: 50,
            corner: "top-left",
            minWidth: 220,
            minHeight: 160,
            keepRatio: false,
            ratio: 1.5,
        });
        expect(resized.width).toBe(500);
        expect(resized.height).toBe(350);
        expect(resized.position).toEqual({ x: 300, y: 200 });
    });

    test("detects modified size and resolves default size cleanly", () => {
        const mediaNode = makeNode({
            width: 1800,
            height: 1012,
            metadata: { naturalWidth: 1920, naturalHeight: 1080, manualSize: true },
        });
        expect(isCanvasNodeSizeModified(mediaNode)).toBe(true);
        const def = resolveDefaultCanvasNodeSize(mediaNode);
        expect(Math.round(def.width)).toBe(720);
        expect(Math.round(def.height)).toBe(405);

        const untouched = makeNode({
            width: def.width,
            height: def.height,
            metadata: { naturalWidth: 1920, naturalHeight: 1080 },
        });
        expect(isCanvasNodeSizeModified(untouched)).toBe(false);

        const locked = makeNode({ width: 1800, height: 1012, metadata: { locked: true, manualSize: true } });
        expect(isCanvasNodeSizeModified(locked)).toBe(false);
    });
});
