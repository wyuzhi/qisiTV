import { beforeEach, describe, expect, mock, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { CANVAS_MAIN_DOCK_CLEARANCE, getNodePanelPosition, viewportForBounds } from "@/lib/canvas/canvas-viewport";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";
import { createCanvasStageOverlayProps, makeCanvasNode } from "./helpers/canvas-stage-overlays-fixture";

const mediaNode = {
    id: "image-node",
    type: CanvasNodeType.Image,
    position: { x: 240, y: 580 },
    width: 480,
    height: 160,
} as CanvasNodeData;

const panelOverlayCalls: Array<Record<string, unknown>> = [];

mock.module("@/components/canvas/canvas-workspace-overlays", () => ({
    CanvasNodePanelOverlay: (props: Record<string, unknown>) => {
        panelOverlayCalls.push(props);
        return null;
    },
    CanvasConnectionCreateMenu: () => null,
    CanvasSelectionToolbar: () => null,
}));
mock.module("@/components/canvas/canvas-node-toolbar", () => ({ CanvasNodeToolbar: () => null }));
mock.module("@/components/canvas/canvas-overlay-layer", () => ({ CanvasOverlayLayerContainer: () => null }));
mock.module("@/components/canvas/canvas-asset-tray", () => ({ CanvasAssetTray: () => null }));
mock.module("@/components/canvas/canvas-zoom-controls", () => ({ CanvasZoomControls: () => null }));

const { CanvasProjectStageOverlays } = await import("@/pages/canvas/canvas-project-overlays");

beforeEach(() => {
    panelOverlayCalls.length = 0;
});

describe("canvas media prompt panel placement", () => {
    test("keeps the panel below the node even when it extends past the viewport", () => {
        const position = getNodePanelPosition(
            mediaNode,
            { x: 0, y: 0, k: 1 },
            { width: 1200, height: 700 },
            660,
            190,
            undefined,
            true,
        );

        expect(position.placement).toBe("below");
        expect(position.top).toBe(756);
    });

    test("wires the fixed-below policy to all media prompt panels", () => {
        for (const [type, expected] of [
            [CanvasNodeType.Image, true],
            [CanvasNodeType.Video, true],
            [CanvasNodeType.Audio, true],
            [CanvasNodeType.Text, false],
        ] as const) {
            panelOverlayCalls.length = 0;
            const node = makeCanvasNode(`node-${type}`, type);
            renderToStaticMarkup(
                createElement(CanvasProjectStageOverlays, createCanvasStageOverlayProps({ dialogNode: node })),
            );
            expect(panelOverlayCalls).toHaveLength(1);
            expect(panelOverlayCalls[0]?.keepBelowNode).toBe(expected);
        }
    });

    test("video trim panel stays above the main dock without flipping over the node", () => {
        const videoNode = {
            id: "video-1790252932340-pga5v",
            type: CanvasNodeType.Video,
            position: { x: 200, y: 420 },
            width: 720,
            height: 360,
        } as CanvasNodeData;
        const position = getNodePanelPosition(
            videoNode,
            { x: 0, y: 0, k: 1 },
            { width: 1440, height: 900 },
            540,
            104,
            undefined,
            true,
            true,
        );

        expect(position.placement).toBe("below");
        expect(position.top).toBe(900 - 104 - CANVAS_MAIN_DOCK_CLEARANCE);
        expect(position.top + 104).toBeLessThanOrEqual(900 - CANVAS_MAIN_DOCK_CLEARANCE);
    });

    test("flips an expanded prompt panel above a compact lower node instead of burying card buttons", () => {
        const audioNode = {
            id: "audio-1",
            type: CanvasNodeType.Audio,
            position: { x: 240, y: 420 },
            width: 420,
            height: 180,
        } as CanvasNodeData;
        const position = getNodePanelPosition(
            audioNode,
            { x: 0, y: 0, k: 1 },
            { width: 1280, height: 800 },
            660,
            260,
            undefined,
            true,
            true,
            { flipAboveOnOverlap: true, aboveTopClearance: 56 },
        );

        expect(position.placement).toBe("above");
        expect(position.top + 260).toBeLessThanOrEqual(audioNode.position.y - 16);
    });

    test("keeps tall portrait media prompt panels attached below near the bottom dock", () => {
        const tallNode = {
            id: "image-tall",
            type: CanvasNodeType.Image,
            position: { x: 240, y: 140 },
            width: 320,
            height: 520,
        } as CanvasNodeData;
        const position = getNodePanelPosition(
            tallNode,
            { x: 0, y: 0, k: 1 },
            { width: 1280, height: 800 },
            660,
            220,
            undefined,
            true,
            true,
            { flipAboveOnOverlap: true },
        );

        expect(position.placement).toBe("below");
        expect(position.top).toBe(800 - 220 - CANVAS_MAIN_DOCK_CLEARANCE);
    });
});

test("宽幅素材在窄窗口保留可用画面，桌面留白和自定义缩放仍有效", () => {
    const bounds = { left: 0, top: 0, right: 1120, bottom: 520 };
    const narrow = viewportForBounds(bounds, { width: 320, height: 780 }, { padding: 120 });
    expect(narrow.x).toBeCloseTo(32);
    expect(narrow.k * 1120).toBeCloseTo(256);
    const desktop = viewportForBounds(bounds, { width: 1280, height: 850 }, { padding: 120 });
    expect(desktop.x).toBeCloseTo(120);
    expect(viewportForBounds(bounds, { width: 320, height: 700 }, { padding: 0 }).x).toBeCloseTo(0);
});
