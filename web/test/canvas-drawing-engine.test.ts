import { describe, expect, it } from "bun:test";

import { DEFAULT_DRAWING_ENGINE, drawingEngineForNode, drawingEngineLabel } from "../src/lib/canvas/canvas-drawing-engine";
import {
    canEditSketchDocument,
    createSketchDrawingFromImage,
    isSketchEmpty,
    parseSketchDocument,
    SKETCH_DOCUMENT_FORMAT,
} from "../src/lib/canvas/canvas-drawing-sketch-document";
import { summarizeCanvasDrawing } from "../src/lib/canvas/canvas-drawing-storage";

describe("canvas drawing engines", () => {
    it("refuses incomplete, malformed or unsupported documents before editing can flatten them", () => {
        const valid = parseSketchDocument(null).doc;
        const brush = { id: "a", type: "brush", points: [{ x: 0, y: 1 }], color: "#000", strokeWidth: 2 };
        expect(canEditSketchDocument({ ...valid, elements: [brush] })).toBe(true);
        for (const invalid of [
            { ...valid, format: "future" }, { ...valid, height: 0 }, { elements: [] },
            { ...valid, backgroundImageDataUrl: "file:///unreadable" }, { ...valid, elements: [null] },
            { ...valid, elements: [{ ...brush, points: [null] }] },
            { ...valid, elements: [{ ...brush, type: "future" }] },
        ]) expect(canEditSketchDocument(invalid)).toBe(false);
    });

    it("defaults new drawings to native sketch while recognizing legacy Excalidraw nodes", () => {
        expect(DEFAULT_DRAWING_ENGINE).toBe("sketch");
        expect(drawingEngineForNode({ metadata: {} } as never)).toBe("sketch");
        expect(drawingEngineForNode({ metadata: { drawingEngine: "sketch" } } as never)).toBe("sketch");
        expect(drawingEngineForNode({ metadata: { drawingEngine: "excalidraw" } } as never)).toBe("excalidraw");
        expect(drawingEngineLabel("sketch")).toBe("轻量画板");
        expect(drawingEngineLabel("excalidraw")).toContain("Excalidraw");
    });

    it("summarizes both sketch and legacy Excalidraw snapshots accurately", () => {
        expect(summarizeCanvasDrawing("sketch", {
            format: SKETCH_DOCUMENT_FORMAT,
            width: 1600,
            height: 1000,
            background: "white",
            backgroundImageDataUrl: "data:image/png;base64,AAAA",
            elements: [{ id: "e1", type: "line", color: "#111827", strokeWidth: 4, x1: 0, y1: 0, x2: 10, y2: 10 }],
        })).toEqual({ shapeCount: 2, pageCount: 1 });

        expect(summarizeCanvasDrawing("excalidraw", {
            elements: [{ id: "visible", isDeleted: false }, { id: "deleted", isDeleted: true }],
        })).toEqual({ shapeCount: 1, pageCount: 1 });
    });

    it("creates image-backed sketch docs and imports legacy Excalidraw previews cleanly", () => {
        const created = createSketchDrawingFromImage({
            dataUrl: "data:image/png;base64,AAAA",
            width: 3200,
            height: 1800,
            mimeType: "image/png",
            name: "ref.png",
        });
        expect(created.pageId).toBe("sketch-page");
        expect(created.snapshot.width).toBe(1600);
        expect(created.snapshot.height).toBe(900);
        expect(isSketchEmpty(created.snapshot)).toBe(false);

        const importedFromPreview = parseSketchDocument(
            { elements: [{ id: "legacy-rect", type: "rectangle" }] },
            { legacyBackgroundDataUrl: "data:image/png;base64,PREVIEW" },
        );
        expect(importedFromPreview.importedFromLegacy).toBe(true);
        expect(importedFromPreview.doc.backgroundImageDataUrl).toBe("data:image/png;base64,PREVIEW");

        const importedFromEmbeddedFile = parseSketchDocument({
            elements: [],
            files: { f1: { dataURL: "data:image/png;base64,EMBEDDED" } },
        });
        expect(importedFromEmbeddedFile.importedFromLegacy).toBe(true);
        expect(importedFromEmbeddedFile.doc.backgroundImageDataUrl).toBe("data:image/png;base64,EMBEDDED");

        const fresh = parseSketchDocument(null);
        expect(fresh.importedFromLegacy).toBe(false);
        expect(isSketchEmpty(fresh.doc)).toBe(true);
    });
});
