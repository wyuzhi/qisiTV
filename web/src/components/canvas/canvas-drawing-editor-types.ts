import type { CanvasDrawingRenderDraft } from "@/lib/canvas/canvas-drawing-storage";

export type CanvasDrawingEditorHandle = {
    createSave: () => Promise<{
        snapshot: unknown;
        preview: Blob | null;
        render: CanvasDrawingRenderDraft | null;
    }>;
};

export type CanvasDrawingEditorProps = {
    snapshot: unknown;
    legacyBackgroundDataUrl?: string | null;
    colorScheme: "light" | "dark";
    onReady: () => void;
    onDirtyChange?: (dirty: boolean) => void;
};
