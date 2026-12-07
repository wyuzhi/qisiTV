export const CANVAS_MENTION_BOUNDARY_CHAR = /[\s,.!?;:，。！？；：、()[\]{}【】（）\x60\x22\x27|]/;

export function hasCanvasMentionBoundary(value: string, index: number): boolean {
    const next = value[index];
    return !next || CANVAS_MENTION_BOUNDARY_CHAR.test(next);
}
