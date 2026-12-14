import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { imageQualityLabel } from "@/components/image-settings-panel";
import { CanvasImageCompareStage, viewerBackdropClassName } from "@/components/canvas/image-viewer/canvas-image-compare-stage";
import { CanvasImageInfoSidebar } from "@/components/canvas/image-viewer/canvas-image-info-sidebar";
import { NodeExternalHeader } from "@/components/canvas/node-external-header";
import { ConnectedReferenceShelf } from "@/components/canvas/canvas-node-reference-shelf";
import { canvasThemes } from "@/lib/canvas-theme";
import { buildCanvasResourceReferences } from "@/lib/canvas/canvas-resource-references";
import {
    assetSupportsTransparency,
    canvasNodeIsTransparentLayer,
    canvasNodeSupportsTransparency,
    formatImageLayerSummary,
    imageHistoryItemSupportsTransparency,
    imageSupportsTransparency,
} from "@/lib/media-transparency";
import type { AiConfig } from "@/stores/use-config-store";
import type { ImageAsset } from "@/stores/use-asset-store";
import { CanvasNodeType, type CanvasImageHistoryItem, type CanvasNodeData } from "@/types/canvas";

describe("media transparency detection", () => {
    test("identifies transparent-capable formats and explicit layer/background hints", () => {
        expect(imageSupportsTransparency({ mimeType: "image/png" })).toBe(true);
        expect(imageSupportsTransparency({ mimeType: "image/webp" })).toBe(true);
        expect(imageSupportsTransparency({ mimeType: "image/svg+xml" })).toBe(true);
        expect(imageSupportsTransparency({ mimeType: "image/svg+xml; charset=utf-8" })).toBe(true);
        expect(imageSupportsTransparency({ mimeType: "image/gif" })).toBe(true);
        expect(imageSupportsTransparency({ mimeType: "image/jpeg" })).toBe(false);
        expect(imageSupportsTransparency({ url: "https://example.com/layer.png?sig=1" })).toBe(true);
        expect(imageSupportsTransparency({ url: "data:image/svg+xml;base64,PHN2Zz4=" })).toBe(true);
        expect(imageSupportsTransparency({ url: "https://example.com/photo.jpg" })).toBe(false);
        expect(imageSupportsTransparency({ transparentBackground: "true", mimeType: "image/jpeg" })).toBe(true);
        // Explicit opaque base layer from Seedream layer split suppresses checkerboard even though file is PNG.
        expect(imageSupportsTransparency({ mimeType: "image/png", imageLayer: { background: "opaque", z_index: 0 } })).toBe(false);
        expect(imageSupportsTransparency({ mimeType: "image/jpeg", imageLayer: { background: "transparent", z_index: 8 } })).toBe(true);
    });

    test("distinguishes transparent split layers from ordinary photos on canvas nodes and assets", () => {
        const opaqueBase: CanvasNodeData = {
            id: "layer-0",
            type: CanvasNodeType.Image,
            title: "背景图层",
            position: { x: 0, y: 0 },
            width: 200,
            height: 300,
            metadata: { mimeType: "image/png", imageLayer: { background: "opaque", z_index: 0 } },
        };
        const textLayer: CanvasNodeData = {
            id: "layer-8",
            type: CanvasNodeType.Image,
            title: "黑色粗体大标题“THE GRAND TOUR”",
            position: { x: 0, y: 0 },
            width: 340,
            height: 150,
            metadata: { mimeType: "image/png", imageLayer: { background: "transparent", z_index: 8 } },
        };
        const jpgPhoto: CanvasNodeData = {
            id: "photo-1",
            type: CanvasNodeType.Image,
            title: "grand_tour.jpg",
            position: { x: 0, y: 0 },
            width: 340,
            height: 520,
            metadata: { mimeType: "image/jpeg", content: "https://example.com/grand_tour.jpg" },
        };

        expect(canvasNodeSupportsTransparency(opaqueBase)).toBe(false);
        expect(canvasNodeIsTransparentLayer(opaqueBase)).toBe(false);
        expect(canvasNodeSupportsTransparency(textLayer)).toBe(true);
        expect(canvasNodeIsTransparentLayer(textLayer)).toBe(true);
        expect(canvasNodeSupportsTransparency(jpgPhoto)).toBe(false);

        const pngAsset = {
            id: "asset-png",
            kind: "image",
            title: "logo.png",
            createdAt: "",
            updatedAt: "",
            data: { dataUrl: "/api/resources/r1/file", mimeType: "image/png", width: 512, height: 512, bytes: 1024 },
        } as ImageAsset;
        const jpgAsset = {
            id: "asset-jpg",
            kind: "image",
            title: "photo.jpg",
            createdAt: "",
            updatedAt: "",
            data: { dataUrl: "/api/resources/r2/file", mimeType: "image/jpeg", width: 512, height: 512, bytes: 1024 },
        } as ImageAsset;

        expect(assetSupportsTransparency(pngAsset)).toBe(true);
        expect(assetSupportsTransparency(jpgAsset)).toBe(false);
    });

    test("formats layer summary and evaluates history item transparency with active node metadata", () => {
        expect(formatImageLayerSummary({ z_index: 0, background: "opaque" })).toBe("第 0 层（底图） · 不透明背景");
        expect(formatImageLayerSummary({ z_index: 8, background: "transparent" })).toBe("第 8 层 · 透明背景");
        expect(formatImageLayerSummary(undefined)).toBe("");

        const opaqueNode: CanvasNodeData = {
            id: "n0",
            type: CanvasNodeType.Image,
            title: "背景图层",
            position: { x: 0, y: 0 },
            width: 200,
            height: 300,
            metadata: { mimeType: "image/png", imageLayer: { background: "opaque", z_index: 0 } },
        };
        const item: CanvasImageHistoryItem = { id: "h0", content: "/api/resources/r0/file", mimeType: "image/png" };
        expect(imageHistoryItemSupportsTransparency(item, opaqueNode, undefined, true)).toBe(false);
        expect(imageHistoryItemSupportsTransparency(item, opaqueNode, undefined, false)).toBe(true);
    });
});

describe("transparent layer viewer & header UX", () => {
    test("maps viewer backdrop modes to semantic surface classes and renders stage backdrop attribute", () => {
        expect(viewerBackdropClassName("checkerboard")).toBe("media-alpha-checker");
        expect(viewerBackdropClassName("dark")).toBe("media-alpha-stage-dark");
        expect(viewerBackdropClassName("light")).toBe("media-alpha-stage-light");

        const markup = renderToStaticMarkup(createElement(CanvasImageCompareStage, {
            mode: "single",
            activeImage: { id: "img-1", url: "https://example.com/layer.png", label: "THE GRAND TOUR" },
            primaryImage: { id: "img-1", url: "https://example.com/layer.png", label: "THE GRAND TOUR" },
            compareImage: null,
            peekingPrimary: false,
            zoom: 1,
            pan: { x: 0, y: 0 },
            onZoomPanChange: () => {},
            theme: canvasThemes.dark,
            stageBackground: canvasThemes.dark.canvas.background,
            backdropMode: "checkerboard",
        }));
        expect(markup).toContain('data-viewer-backdrop="checkerboard"');
        expect(markup).toContain("media-alpha-checker");
    });

    test("localizes standard quality label and renders layer summary in viewer sidebar", () => {
        expect(imageQualityLabel("standard")).toBe("标准");
        const layerNode: CanvasNodeData = {
            id: "layer-8",
            type: CanvasNodeType.Image,
            title: "黑色粗体大标题“THE GRAND TOUR”",
            position: { x: 0, y: 0 },
            width: 340,
            height: 150,
            metadata: {
                content: "/api/resources/r1/file",
                mimeType: "image/png",
                quality: "standard",
                imageLayer: { z_index: 8, background: "transparent" },
            },
        };
        const html = renderToStaticMarkup(createElement(CanvasImageInfoSidebar, {
            node: layerNode,
            item: { id: "h1", content: "/api/resources/r1/file", mimeType: "image/png", quality: "standard", naturalWidth: 2607, naturalHeight: 1141 },
            inspectTarget: "A",
            inCompareMode: false,
            config: {} as AiConfig,
            theme: canvasThemes.dark,
        }));
        expect(html).toContain("第 8 层 · 透明背景");
        expect(html).toContain("质量");
        expect(html).toContain("标准");
        expect(html).not.toContain(">standard<");

        const olderHistoryHtml = renderToStaticMarkup(createElement(CanvasImageInfoSidebar, {
            node: layerNode,
            item: { id: "h-old", content: "/api/resources/r-old/file", mimeType: "image/png", quality: "standard", naturalWidth: 1024, naturalHeight: 1024 },
            inspectTarget: "A",
            inCompareMode: false,
            config: {} as AiConfig,
            theme: canvasThemes.dark,
        }));
        expect(olderHistoryHtml).not.toContain("第 8 层 · 透明背景");
    });

    test("propagates transparency flag onto reference shelf thumbnails for preview-.jpg and blob URLs", () => {
        const transparentLayer: CanvasNodeData = {
            id: "layer-8",
            type: CanvasNodeType.Image,
            title: "THE GRAND TOUR",
            position: { x: 0, y: 0 },
            width: 340,
            height: 150,
            metadata: {
                content: "/api/resources/r8/file",
                storageKey: "resource:r8",
                mimeType: "image/png",
                imageLayer: { z_index: 8, background: "transparent" },
            },
        };
        const opaqueBase: CanvasNodeData = {
            id: "layer-0",
            type: CanvasNodeType.Image,
            title: "背景图层",
            position: { x: 0, y: 200 },
            width: 200,
            height: 300,
            metadata: {
                content: "https://example.com/base.png",
                mimeType: "image/png",
                imageLayer: { z_index: 0, background: "opaque" },
            },
        };
        const targetNode: CanvasNodeData = {
            id: "target",
            type: CanvasNodeType.Image,
            title: "合成图",
            position: { x: 500, y: 0 },
            width: 340,
            height: 340,
            metadata: {},
        };
        const refs = buildCanvasResourceReferences(
            [transparentLayer, opaqueBase, targetNode],
            [
                { id: "c1", fromNodeId: "layer-8", toNodeId: "target" },
                { id: "c2", fromNodeId: "layer-0", toNodeId: "target" },
            ],
            "target",
        );
        const layerRef = refs.find((r) => r.nodeId === "layer-8")!;
        const baseRef = refs.find((r) => r.nodeId === "layer-0")!;
        expect(layerRef.transparentCapable).toBe(true);
        expect(baseRef.transparentCapable).toBe(false);

        const resolvedForShelf = [
            { ...layerRef, previewUrl: "/api/resources/r8/asset/preview-256.jpg?variant=preview&w=256&color=preserve" },
            { ...layerRef, id: "layer-8-blob", nodeId: "layer-8-blob", previewUrl: "blob:http://127.0.0.1/abc" },
            { ...baseRef, previewUrl: "https://example.com/base.png" },
        ];
        const shelfHtml = renderToStaticMarkup(createElement(ConnectedReferenceShelf, {
            references: resolvedForShelf,
            theme: canvasThemes.dark,
            onInsert: () => {},
        }));
        const imgTags = shelfHtml.match(/<img\b[^>]*>/g) || [];
        expect(imgTags).toHaveLength(3);
        expect(imgTags[0]).toContain("media-alpha-checker media-alpha-checker-sm");
        expect(imgTags[1]).toContain("media-alpha-checker media-alpha-checker-sm");
        expect(imgTags[2]).not.toContain("media-alpha-checker");
    });

    test("exposes full title tooltip on truncated image node headers", () => {
        const longTitle = "底部所有文字：行星名“JUPITER / SATURN / URANUS / NEPTUNE”";
        const markup = renderToStaticMarkup(createElement(NodeExternalHeader, {
            node: { id: "img-long", type: CanvasNodeType.Image, title: longTitle, position: { x: 0, y: 0 }, width: 220, height: 100 },
            scale: 0.5,
            dimensionLabel: null,
            active: false,
            editable: true,
            editing: false,
            draft: longTitle,
            theme: canvasThemes.dark,
            onDraftChange: () => {},
            onEdit: () => {},
            onCommit: () => {},
            onCancel: () => {},
        }));
        expect(markup).toContain(`title="${longTitle}"`);
    });
});
