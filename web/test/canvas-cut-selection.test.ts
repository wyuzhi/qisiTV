import { expect, test } from "bun:test";
import { cutCanvasSelection } from "@/lib/canvas/canvas-cut-selection";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

function node(id: string, options: Partial<CanvasNodeData> = {}): CanvasNodeData {
    return { id, title: id, type: CanvasNodeType.Image, position: { x: 0, y: 0 }, width: 100, height: 100, ...options };
}

test("a frame and its contents go to the clipboard as one move before removal", () => {
    const nodes = [node("frame", { type: CanvasNodeType.Frame }), node("a", { parentId: "frame" }), node("b", { parentId: "frame" }), node("c")];
    const operations: string[][] = [];
    const result = cutCanvasSelection(nodes, new Set(["frame"]), ids => { operations.push(["copy", ...ids]); return true; },
        ids => { operations.push(["remove", ...ids]); });
    expect(result).toBeUndefined();
    expect(operations).toEqual([["copy", "frame", "a", "b"], ["remove", "frame", "a", "b"]]);
});

test("a failed clipboard write never removes the original or acts on a stale selection", () => {
    let removed = false;
    const remove = () => { removed = true; };
    const selection = new Set(["a"]);
    expect(cutCanvasSelection([node("a")], selection, () => false, remove)).toContain("已保留原节点");
    expect(cutCanvasSelection([node("a")], selection, () => { throw new Error("quota"); }, remove)).toContain("已保留原节点");
    expect(cutCanvasSelection([node("b")], selection, () => true, remove)).toContain("重新选择");
    expect(removed).toBe(false);
});

test("locked children, drafts, active batches and implicit deletions block the whole cut", () => {
    const cases = [
        [node("a", { metadata: { fileUpload: "uploading" } })],
        [node("a", { type: CanvasNodeType.Frame }), node("b", { parentId: "a", metadata: { locked: true } })],
        [node("a", { type: CanvasNodeType.Drawing, metadata: { drawingId: "doc" } })],
        [node("a", { metadata: { generationBatches: [{ items: [{ status: "queued" }] } as never] } })],
        [node("a", { metadata: { batchChildIds: ["b"] } }), node("b")],
    ];
    for (const nodes of cases) {
        let touched = false;
        const warning = cutCanvasSelection(nodes, new Set(["a"]), () => { touched = true; return true; }, () => { touched = true; });
        expect(warning).toBeTruthy();
        expect(touched).toBe(false);
    }
});
