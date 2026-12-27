import { expect, test } from "bun:test";
import { imageResultView, placeImageResults } from "@/lib/canvas/canvas-image-result-layout";
import { rectanglesOverlap } from "@/lib/canvas/canvas-generation-layout";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

function node(id: string, x: number, y: number, width = 520, height = 520): CanvasNodeData {
    return { id, title: id, type: CanvasNodeType.Image, position: { x, y }, width, height };
}

const source = node("original", 435, 237.5);
const first = node("first", 1051, 237.5);
const view = { x: 0, y: 0, k: 1 };

test("results prefer the right side, reusing the first available empty area", () => {
    const stack = [source];
    for (let i = 0; i < 16; i++) {
        const [result] = placeImageResults(source, stack, [node(String(i), 0, 0)]);
        if (!i) expect(result.position).toEqual(first.position);
        for (const previous of stack) expect(rectanglesOverlap(result.position, result, previous.position, previous)).toBe(false);
        stack.push(result);
    }
    expect(stack[0]).toEqual(node("original", 435, 237.5));
});

test("a neighbour under a single grid cell moves the entire split, keeping internal spacing", () => {
    const pieces = [node("a", 0, 0, 80, 120), node("b", 116, 0, 96, 90), node("c", 0, 154, 70, 66)];
    const obstacle = node("other", first.position.x + 145, first.position.y + 8, 50, 30);
    const [a, b, c] = placeImageResults(source, [source, obstacle], pieces);
    expect(a.position).not.toEqual(first.position);
    for (const cell of [a, b, c]) expect(rectanglesOverlap(cell.position, cell, obstacle.position, obstacle)).toBe(false);
    expect(b.position.x - a.position.x).toBe(116);
    expect(c.position.y - a.position.y).toBe(154);
    expect(c.position.x).toBe(a.position.x);
    expect(pieces[0].position).toEqual({ x: 0, y: 0 });
});

test("visible results and a missing viewport do not alter the camera", () => {
    expect(imageResultView(source, [first], { width: 1700, height: 900 }, view)).toBeNull();
    expect(imageResultView(source, [first], { width: 900, height: 0 }, view)).toBeNull();
    expect(imageResultView(source, [], { width: 320, height: 500 }, view)).toBeNull();
});

test("a narrow window focuses the new image instead of fitting a distant original", () => {
    const reveal = imageResultView(source, [first], { width: 360, height: 708 }, view);
    expect(reveal?.nodeIds).toEqual(["first"]);
});

test("a wide window can keep the source alongside the result and never zooms in", () => {
    const reveal = imageResultView(source, [first], { width: 1320, height: 815 }, view);
    expect(reveal?.nodeIds).toEqual(["original", "first"]);
    const far = imageResultView(source, [first], { width: 1320, height: 815 }, { x: -2000, y: 2, k: 0.35 });
    expect(far?.options.maxScale).toBe(0.35);
});
