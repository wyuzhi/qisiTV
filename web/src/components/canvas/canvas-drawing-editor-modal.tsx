import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { App } from "antd";
import { Check, Maximize2, X } from "lucide-react";

import { AppModal } from "@/components/ui/product/app-modal";
import type { CanvasDrawingEditorHandle } from "@/components/canvas/canvas-drawing-editor-types";
import { DEFAULT_DRAWING_ENGINE, drawingEngineForNode, drawingEngineLabel } from "@/lib/canvas/canvas-drawing-engine";
import { isSketchDocumentSnapshot } from "@/lib/canvas/canvas-drawing-sketch-document";
import {
    loadCanvasDrawing,
    loadCanvasDrawingPreview,
    loadCanvasDrawingRender,
    saveCanvasDrawing,
    type CanvasDrawingSnapshot,
} from "@/lib/canvas/canvas-drawing-storage";
import { useActiveTheme } from "@/stores/canvas/use-canvas-theme-store";
import type { CanvasNodeData } from "@/types/canvas";

const CanvasDrawingSketchEditor = lazy(() =>
    import("@/components/canvas/canvas-drawing-sketch-editor").then((module) => ({ default: module.CanvasDrawingSketchEditor })),
);

function blobToDataUrl(blob: Blob): Promise<string> {
    const normalized = blob.type && blob.type.startsWith("image/") ? blob : blob.slice(0, blob.size, "image/png");
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => (typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("无法读取画板预览")));
        reader.onerror = () => reject(new Error("无法读取画板预览"));
        reader.readAsDataURL(normalized);
    });
}

type CanvasDrawingEditorModalProps = {
    open: boolean;
    projectId: string;
    node: CanvasNodeData | null;
    onClose: () => void;
    onSaved: (nodeId: string, summary: Pick<CanvasDrawingSnapshot, "engine" | "revision" | "updatedAt" | "shapeCount" | "pageCount">) => void;
};

export function CanvasDrawingEditorModal({ open, projectId, node, onClose, onSaved }: CanvasDrawingEditorModalProps) {
    const { message } = App.useApp();
    const colorScheme = useActiveTheme();
    const initialEngine = drawingEngineForNode(node);
    const currentRef = useRef<CanvasDrawingSnapshot | null>(null);
    const editorRef = useRef<CanvasDrawingEditorHandle | null>(null);
    const [snapshot, setSnapshot] = useState<unknown>(null);
    const [legacyBackgroundDataUrl, setLegacyBackgroundDataUrl] = useState<string | null>(null);
    const [loaded, setLoaded] = useState(false);
    const [ready, setReady] = useState(false);
    const [dirty, setDirty] = useState(false);
    const [saving, setSaving] = useState(false);
    const [loadError, setLoadError] = useState("");

    const handleReady = useCallback(() => setReady(true), []);
    const handleDirtyChange = useCallback((next: boolean) => setDirty(next), []);

    useEffect(() => {
        if (!open || !node?.metadata?.drawingId) return;
        let cancelled = false;
        const drawingId = node.metadata.drawingId;
        setLoaded(false);
        setReady(false);
        setDirty(false);
        setLoadError("");
        setSnapshot(null);
        setLegacyBackgroundDataUrl(null);
        currentRef.current = null;

        const run = async () => {
            const saved = await loadCanvasDrawing(projectId, drawingId);
            if (cancelled) return;
            let legacyBg: string | null = null;
            if (saved && (saved.engine === "excalidraw" || !isSketchDocumentSnapshot(saved.snapshot))) {
                const previewBlob = (await loadCanvasDrawingPreview(projectId, drawingId).catch(() => null))
                    ?? (await loadCanvasDrawingRender(projectId, drawingId).then((item) => item?.blob ?? null).catch(() => null));
                if (cancelled) return;
                if (previewBlob && previewBlob.size > 0) {
                    legacyBg = await blobToDataUrl(previewBlob).catch(() => null);
                }
            }
            if (cancelled) return;
            currentRef.current = saved;
            setSnapshot(saved?.snapshot || null);
            setLegacyBackgroundDataUrl(legacyBg);
            setLoaded(true);
        };

        void run().catch((error) => {
            if (cancelled) return;
            const detail = error instanceof Error ? error.message : "绘图文档无法读取";
            setLoadError(detail);
            message.error(`绘图加载失败：${detail}`);
        });
        return () => { cancelled = true; };
    }, [message, node?.metadata?.drawingId, open, projectId]);

    const handleSave = useCallback(async () => {
        if (!node?.metadata?.drawingId || !ready || saving || !editorRef.current) return false;
        setSaving(true);
        try {
            const draft = await editorRef.current.createSave();
            const saved = await saveCanvasDrawing(
                projectId,
                node.metadata.drawingId,
                DEFAULT_DRAWING_ENGINE,
                draft.snapshot,
                currentRef.current,
                draft.preview,
                draft.render,
            );
            currentRef.current = saved;
            setDirty(false);
            onSaved(node.id, saved);
            return true;
        } catch (error) {
            message.error(error instanceof Error ? `绘图保存失败：${error.message}` : "绘图保存失败");
            return false;
        } finally {
            setSaving(false);
        }
    }, [message, node?.id, node?.metadata?.drawingId, onSaved, projectId, ready, saving]);

    useEffect(() => {
        if (!open) return;
        const onKeyDown = (event: KeyboardEvent) => {
            if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "s") return;
            event.preventDefault();
            if (ready && dirty && !saving) void handleSave();
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [dirty, handleSave, open, ready, saving]);

    const handleClose = async () => {
        if (!loadError && ready && dirty && !(await handleSave())) return;
        onClose();
    };

    return (
        <AppModal flush open={open} onCancel={() => void handleClose()} footer={null} closable={false} destroyOnHidden width="100vw" centered className="canvas-drawing-editor-modal">
            <div className="flex h-[min(92dvh,980px)] flex-col">
                <div className="flex h-12 shrink-0 items-center justify-between border-b px-4" style={{ background: "var(--background)", borderColor: "var(--border)" }}>
                    <div className="flex min-w-0 items-center gap-2">
                        <Maximize2 className="size-4 opacity-55" />
                        <span className="truncate text-sm font-semibold">{node?.title || "绘图"}</span>
                        <span className="text-[var(--fs-label)] opacity-45">
                            {drawingEngineLabel(currentRef.current?.engine ?? initialEngine)} · {ready ? (dirty ? "未保存" : "已就绪") : "正在加载"}
                        </span>
                    </div>
                    <div className="flex items-center gap-2">
                        <button
                            type="button"
                            className="inline-flex h-8 items-center gap-1.5 rounded-md border px-3 text-xs font-medium transition hover:bg-black/5 disabled:opacity-45 dark:hover:bg-white/10"
                            disabled={!ready || saving}
                            onClick={() => void handleSave()}
                        >
                            <Check className="size-3.5" />
                            {saving ? "保存中" : "保存绘图"}
                        </button>
                        <button
                            type="button"
                            className="grid size-8 place-items-center rounded-md border transition hover:bg-black/5 dark:hover:bg-white/10"
                            aria-label="关闭绘图编辑器"
                            onClick={() => void handleClose()}
                        >
                            <X className="size-4" />
                        </button>
                    </div>
                </div>
                <div className="relative min-h-0 flex-1">
                    {loadError ? <EditorState title="绘图无法打开" detail={loadError} /> : loaded ? (
                        <Suspense fallback={<EditorState title="正在载入绘图工具" />}>
                            <CanvasDrawingSketchEditor
                                ref={editorRef}
                                snapshot={snapshot}
                                legacyBackgroundDataUrl={legacyBackgroundDataUrl}
                                colorScheme={colorScheme}
                                onReady={handleReady}
                                onDirtyChange={handleDirtyChange}
                            />
                        </Suspense>
                    ) : <EditorState title="正在准备绘图画布" />}
                </div>
            </div>
        </AppModal>
    );
}

function EditorState({ title, detail }: { title: string; detail?: string }) {
    return (
        <div className="grid h-full place-items-center px-6 text-center">
            <div>
                <div className="text-sm font-medium">{title}</div>
                {detail ? <div className="mt-1 text-xs text-foreground/50">{detail}</div> : null}
            </div>
        </div>
    );
}
