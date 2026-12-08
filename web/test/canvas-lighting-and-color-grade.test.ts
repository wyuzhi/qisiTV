import { beforeEach, describe, expect, mock, test } from "bun:test";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
    COLOR_GRADE_PRESETS,
    clearLiveColorGradePreview,
    colorGradeCssFilter,
    DEFAULT_COLOR_GRADE,
    isNeutralColorGrade,
    sameColorGrade,
    setLiveColorGradePreview,
} from "@/lib/canvas/canvas-color-grade";
import {
    buildLightingLabel,
    buildLightingPrompt,
    defaultLightingOptions,
    describeLightingDirection,
    lightAnglesToPadPoint,
    lightingHemisphereForAzimuth,
    padPointToLightAngles,
    switchLightingHemisphere,
} from "@/lib/canvas/canvas-lighting";
import { CanvasNodeType } from "@/types/canvas";
import { createCanvasStageOverlayProps, makeCanvasNode } from "./helpers/canvas-stage-overlays-fixture";

const panelOverlayCalls: Array<Record<string, unknown>> = [];
const modalCalls: Array<Record<string, unknown>> = [];
const toolbarNodes: Array<unknown> = [];
const lightingPanelCalls: Array<Record<string, unknown>> = [];
const colorGradePanelCalls: Array<Record<string, unknown>> = [];

mock.module("@/components/canvas/canvas-workspace-overlays", () => ({
    CanvasNodePanelOverlay: (props: Record<string, unknown> & { children?: ReactNode }) => {
        panelOverlayCalls.push(props);
        return createElement("div", { "data-testid": "node-panel-overlay" });
    },
    CanvasConnectionCreateMenu: () => null,
    CanvasSelectionToolbar: () => null,
}));
mock.module("@/components/canvas/canvas-node-lighting-dialog", () => ({
    CanvasNodeLightingPanel: (props: Record<string, unknown>) => {
        lightingPanelCalls.push(props);
        return createElement("div", { "data-testid": "lighting-panel" });
    },
}));
mock.module("@/components/canvas/canvas-node-color-grade-panel", () => ({
    CanvasNodeColorGradePanel: (props: Record<string, unknown>) => {
        colorGradePanelCalls.push(props);
        return createElement("div", { "data-testid": "color-grade-panel" });
    },
}));
mock.module("@/components/ui/product/app-modal", () => ({
    AppModal: (props: Record<string, unknown>) => {
        modalCalls.push(props);
        return null;
    },
}));
mock.module("@/components/canvas/canvas-node-toolbar", () => ({
    CanvasNodeToolbar: (props: { node: unknown }) => {
        toolbarNodes.push(props.node);
        return null;
    },
}));
mock.module("@/components/canvas/canvas-overlay-layer", () => ({ CanvasOverlayLayerContainer: () => null }));
mock.module("@/components/canvas/canvas-asset-tray", () => ({ CanvasAssetTray: () => null }));
mock.module("@/components/canvas/canvas-zoom-controls", () => ({ CanvasZoomControls: () => null }));

const { CanvasProjectStageOverlays } = await import("@/pages/canvas/canvas-project-overlays");

beforeEach(() => {
    panelOverlayCalls.length = 0;
    modalCalls.length = 0;
    toolbarNodes.length = 0;
    lightingPanelCalls.length = 0;
    colorGradePanelCalls.length = 0;
    clearLiveColorGradePreview();
});

describe("lighting 2D pad mapping and prompt generation", () => {
    test("front and back hemispheres map left/right consistently without inversion", () => {
        // Front hemisphere: left = 270°, center = 0°, right = 90°
        expect(padPointToLightAngles(-1, 0, "front")).toEqual({ azimuth: 270, elevation: 0 });
        expect(padPointToLightAngles(0, 0, "front")).toEqual({ azimuth: 0, elevation: 0 });
        expect(padPointToLightAngles(1, 0, "front")).toEqual({ azimuth: 90, elevation: 0 });
        expect(padPointToLightAngles(0, 1, "front")).toEqual({ azimuth: 0, elevation: 80 });
        expect(padPointToLightAngles(0, -1, "front")).toEqual({ azimuth: 0, elevation: -80 });

        // Back hemisphere: left = 270° (back-left = 225°), center = 180° (pure backlight), right = 90° (back-right = 135°)
        expect(padPointToLightAngles(-0.5, 0.25, "back")).toEqual({ azimuth: 225, elevation: 20 });
        expect(padPointToLightAngles(0, 0, "back")).toEqual({ azimuth: 180, elevation: 0 });
        expect(padPointToLightAngles(0.5, 0.25, "back")).toEqual({ azimuth: 135, elevation: 20 });

        // Round-trip keeps screen-left negative and screen-right positive in both hemispheres
        expect(lightAnglesToPadPoint(225, 20, "back").x).toBeCloseTo(-0.5, 4);
        expect(lightAnglesToPadPoint(135, 20, "back").x).toBeCloseTo(0.5, 4);
        expect(lightAnglesToPadPoint(315, 20, "front").x).toBeCloseTo(-0.5, 4);
        expect(lightAnglesToPadPoint(45, 20, "front").x).toBeCloseTo(0.5, 4);
    });

    test("switching hemisphere preserves left/right screen side and elevation", () => {
        expect(lightingHemisphereForAzimuth(315)).toBe("front");
        const toBack = switchLightingHemisphere(315, 32, "back");
        expect(toBack).toEqual({ azimuth: 225, elevation: 32 });
        expect(lightingHemisphereForAzimuth(toBack.azimuth)).toBe("back");
        expect(switchLightingHemisphere(toBack.azimuth, toBack.elevation, "front")).toEqual({ azimuth: 315, elevation: 32 });
    });

    test("builds readable Chinese summaries and structured relighting prompt", () => {
        expect(describeLightingDirection(315, 32)).toBe("左前主光 · 偏高");
        expect(describeLightingDirection(180, 10)).toBe("背面逆光");
        expect(describeLightingDirection(0, 75)).toBe("顶部主光");

        const options = {
            ...defaultLightingOptions,
            azimuth: 225,
            elevation: 20,
            brightness: 80,
            rimLight: true,
            lightColor: "#ffd6a0",
            stylePreset: "rembrandt",
        };
        const prompt = buildLightingPrompt(options, "柔和窗边漫射");
        expect(prompt).toContain("lighting-only edit");
        expect(prompt).toContain("Rembrandt lighting");
        expect(prompt).toContain("柔和窗边漫射");
        expect(prompt).toContain("back-left");
        expect(prompt).toContain("high-key");
        expect(prompt).toContain("rim light");
        expect(prompt).toContain("#ffd6a0");
        expect(prompt).toContain("[lighting azimuth:225° elevation:20° brightness:80% rim:on]");
        expect(buildLightingLabel(options)).toContain("伦勃朗光");
        expect(buildLightingLabel(options)).toContain("轮廓光");
        expect(buildLightingLabel(options)).toContain("暖钨丝");
    });
});

describe("color grade presets and live preview helpers", () => {
    test("presets keep original neutral and non-original grades distinct", () => {
        const original = COLOR_GRADE_PRESETS.find((preset) => preset.id === "original");
        expect(original).toBeDefined();
        expect(isNeutralColorGrade(original!.grade)).toBe(true);
        expect(sameColorGrade(original!.grade, DEFAULT_COLOR_GRADE)).toBe(true);

        const mono = COLOR_GRADE_PRESETS.find((preset) => preset.id === "mono");
        expect(mono).toBeDefined();
        expect(isNeutralColorGrade(mono!.grade)).toBe(false);
        expect(colorGradeCssFilter(mono!.grade)).toContain("saturate(0%)");

        // Live preview helper cleans up cleanly without throwing outside React
        setLiveColorGradePreview("node-a", mono!.grade);
        clearLiveColorGradePreview("node-other");
        clearLiveColorGradePreview("node-a");
    });
});

describe("lighting and color grade node-side overlays", () => {
    test("anchors Option A lighting panel as a node overlay (never AppModal) and hides node toolbar", () => {
        const lightingNode = makeCanvasNode("light-1", CanvasNodeType.Image, {
            content: "",
            storageKey: "resource:res-light-1",
        });

        renderToStaticMarkup(
            createElement(
                CanvasProjectStageOverlays,
                createCanvasStageOverlayProps({
                    lightingNode,
                    lightingNodeId: lightingNode.id,
                    toolbarNode: lightingNode,
                }),
            ),
        );

        expect(modalCalls).toHaveLength(0);
        expect(panelOverlayCalls.length).toBeGreaterThanOrEqual(1);
        expect(panelOverlayCalls.every((call) => call.node === lightingNode && call.panelWidth === 600)).toBe(true);
        expect(toolbarNodes.every((item) => item === null)).toBe(true);
    });

    test("anchors inline color grade panel below the node and hides node toolbar", () => {
        const colorGradeNode = makeCanvasNode("grade-1", CanvasNodeType.Image, {
            content: "/api/resources/res-grade-1/file",
            storageKey: "resource:res-grade-1",
        });

        renderToStaticMarkup(
            createElement(
                CanvasProjectStageOverlays,
                createCanvasStageOverlayProps({
                    colorGradeNode,
                    colorGradeNodeId: colorGradeNode.id,
                    toolbarNode: colorGradeNode,
                }),
            ),
        );

        expect(panelOverlayCalls.length).toBeGreaterThanOrEqual(1);
        expect(panelOverlayCalls.every((call) => call.node === colorGradeNode && call.keepBelowNode === true)).toBe(true);
        expect(toolbarNodes.every((item) => item === null)).toBe(true);
    });

    test("stale colorGradeNodeId or lightingNodeId whose target node was removed never locks out node toolbar", () => {
        const activeNode = makeCanvasNode("img-new", CanvasNodeType.Image, {
            content: "/api/resources/res-new/file",
            storageKey: "resource:res-new",
        });

        renderToStaticMarkup(
            createElement(
                CanvasProjectStageOverlays,
                createCanvasStageOverlayProps({
                    colorGradeNode: null,
                    colorGradeNodeId: "deleted-node",
                    lightingNode: null,
                    lightingNodeId: "deleted-node",
                    toolbarNode: activeNode,
                }),
            ),
        );

        expect(panelOverlayCalls).toHaveLength(0);
        expect(toolbarNodes).toContain(activeNode);
    });
});
