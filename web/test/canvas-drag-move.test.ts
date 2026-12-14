import { describe, expect, test } from "bun:test";

import {
    CANVAS_DRAG_MIME,
    hasDraggedCanvasIds,
    readDraggedCanvasIds,
    writeDraggedCanvasIds,
} from "@/lib/canvas/canvas-drag-move";

function createMockDataTransfer(): DataTransfer {
    const store = new Map<string, string>();
    return {
        effectAllowed: "none",
        get types() {
            return Array.from(store.keys());
        },
        setData(type: string, value: string) {
            store.set(type, value);
        },
        getData(type: string) {
            return store.get(type) ?? "";
        },
    } as unknown as DataTransfer;
}

describe("canvas-drag-move", () => {
    test("writes deduplicated canvas ids and reads them back cleanly", () => {
        const dt = createMockDataTransfer();
        writeDraggedCanvasIds(dt, [" c1 ", "c2", "c1", ""]);
        expect(dt.effectAllowed).toBe("move");
        expect(hasDraggedCanvasIds(dt)).toBe(true);
        expect(readDraggedCanvasIds(dt)).toEqual(["c1", "c2"]);
        expect(dt.getData("text/plain")).toBe("c1");
    });

    test("ignores unrelated drag payloads and malformed JSON", () => {
        const dt = createMockDataTransfer();
        dt.setData("text/plain", "hello");
        expect(hasDraggedCanvasIds(dt)).toBe(false);
        expect(readDraggedCanvasIds(dt)).toEqual([]);

        dt.setData(CANVAS_DRAG_MIME, "{bad-json");
        expect(hasDraggedCanvasIds(dt)).toBe(true);
        expect(readDraggedCanvasIds(dt)).toEqual([]);
    });
});
