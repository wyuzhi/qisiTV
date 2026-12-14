import type { DragEvent } from "react";

export const CANVAS_DRAG_MIME = "application/x-beeftv-canvas-ids";

export function writeDraggedCanvasIds(dataTransfer: DataTransfer | null | undefined, ids: readonly string[]): void {
    if (!dataTransfer) return;
    const cleaned = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
    if (!cleaned.length) return;
    dataTransfer.effectAllowed = "move";
    dataTransfer.setData(CANVAS_DRAG_MIME, JSON.stringify(cleaned));
    // Fallback text payload keeps native WebKit drag previews reliable.
    dataTransfer.setData("text/plain", cleaned[0]);
}

export function hasDraggedCanvasIds(dataTransfer: DataTransfer | null | undefined): boolean {
    if (!dataTransfer) return false;
    return Array.from(dataTransfer.types ?? []).includes(CANVAS_DRAG_MIME);
}

export function readDraggedCanvasIds(dataTransfer: DataTransfer | null | undefined): string[] {
    if (!dataTransfer) return [];
    const raw = dataTransfer.getData(CANVAS_DRAG_MIME);
    if (!raw) return [];
    try {
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        return [...new Set(parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim()))];
    } catch {
        return [];
    }
}

export function isCanvasDragEvent(event: DragEvent): boolean {
    return hasDraggedCanvasIds(event.dataTransfer);
}
