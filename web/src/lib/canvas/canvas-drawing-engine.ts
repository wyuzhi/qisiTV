import type { CanvasNodeData } from "@/types/canvas";

export type CanvasDrawingEngine = "sketch" | "excalidraw";

export const DEFAULT_DRAWING_ENGINE: CanvasDrawingEngine = "sketch";

export function isSupportedDrawingEngine(engine: unknown): engine is CanvasDrawingEngine {
    return engine === "sketch" || engine === "excalidraw";
}

export function drawingEngineForNode(node?: Pick<CanvasNodeData, "metadata"> | null): CanvasDrawingEngine {
    return node?.metadata?.drawingEngine === "excalidraw" ? "excalidraw" : DEFAULT_DRAWING_ENGINE;
}

export function drawingEngineLabel(engine: CanvasDrawingEngine) {
    return engine === "excalidraw" ? "Excalidraw（历史兼容）" : "轻量画板";
}
