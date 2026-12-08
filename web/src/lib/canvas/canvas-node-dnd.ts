export const CANVAS_OUTLINE_NODE_DND_TYPE = "application/x-beeftv-canvas-node";
export const ASSISTANT_NODE_DROPZONE_SELECTOR = '[data-assistant-node-dropzone="true"]';

export function encodeCanvasNodeDragPayload(nodeIds: string[]) {
    const cleanIds = [...new Set(nodeIds.map((id) => id.trim()).filter(Boolean))];
    return JSON.stringify({ nodeIds: cleanIds });
}

export function parseCanvasNodeDragPayload(raw: string): string[] {
    if (!raw) return [];
    try {
        const parsed = JSON.parse(raw) as { nodeIds?: unknown };
        if (!Array.isArray(parsed.nodeIds)) return [];
        return [...new Set(parsed.nodeIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0).map((id) => id.trim()))];
    } catch {
        return [];
    }
}

export function findAssistantDropZoneAtClientPoint(clientX: number, clientY: number): HTMLElement | null {
    if (typeof document === "undefined") return null;
    const candidates = document.querySelectorAll<HTMLElement>(ASSISTANT_NODE_DROPZONE_SELECTOR);
    for (const el of candidates) {
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        if (clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom) {
            return el;
        }
    }
    return null;
}

export function insertCanvasNodeTokensInDraft(
    draft: string,
    nodeIds: string[],
    selection?: { start: number; end: number } | null,
): { nextValue: string; cursor: number; insertedCount: number } {
    const cleanIds = [...new Set(nodeIds.map((id) => id.trim()).filter(Boolean))];
    const tokens = cleanIds.map((id) => `@[node:${id}]`).filter((token) => !draft.includes(token));
    if (!tokens.length) {
        const cursor = selection ? Math.max(0, Math.min(selection.end, draft.length)) : draft.length;
        return { nextValue: draft, cursor, insertedCount: 0 };
    }
    const start = selection ? Math.max(0, Math.min(selection.start, draft.length)) : draft.length;
    const end = selection ? Math.max(start, Math.min(selection.end, draft.length)) : draft.length;
    const before = draft.slice(0, start);
    const after = draft.slice(end);
    const prefix = before && !/\s$/.test(before) ? " " : "";
    const joined = tokens.join(" ");
    const suffix = after && /^\s/.test(after) ? "" : " ";
    const nextValue = `${before}${prefix}${joined}${suffix}${after}`;
    const cursor = before.length + prefix.length + joined.length + suffix.length;
    return { nextValue, cursor, insertedCount: tokens.length };
}
