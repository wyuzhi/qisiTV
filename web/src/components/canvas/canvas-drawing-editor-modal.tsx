import { lazyCanvasTool, CanvasToolError } from "./lazy-canvas-tool";
import { useCallback, useEffect, useRef, useState } from "react";
import { App } from "antd";
import { saveAs } from "file-saver";
import { Check, Maximize2, X } from "lucide-react";

import { AppModal } from "@/components/ui/product/app-modal";
import type { CanvasDrawingEditorHandle } from "@/components/canvas/canvas-drawing-editor-types";
import { DEFAULT_DRAWING_ENGINE, drawingEngineForNode, drawingEngineLabel } from "@/lib/canvas/canvas-drawing-engine";
import { canEditSketchDocument } from "@/lib/canvas/canvas-drawing-sketch-document";
import { createCanvasNode } from "@/lib/canvas/canvas-project-domain";
import {
    createCanvasDrawingFromImage,
    loadCanvasDrawing,
    loadCanvasDrawingPreview,
    loadCanvasDrawingRender,
    saveCanvasDrawing,
    type CanvasDrawingSnapshot,
} from "@/lib/canvas/canvas-drawing-storage";
import { useActiveTheme } from "@/stores/canvas/use-canvas-theme-store";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

const CanvasDrawingSketchEditor = lazyCanvasTool(
    () => import("@/components/canvas/canvas-drawing-sketch-editor").then(module => module.CanvasDrawingSketchEditor),
    (_, retry) => retry ? <CanvasToolError retry={retry} title="绘图工具" /> : <EditorState title="正在载入绘图工具" />,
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

async function decodableImage(dataUrl: string) {
    const image = new Image();
    image.src = dataUrl;
    return image.decode().then(() => image.naturalWidth > 0 && image.naturalHeight > 0, () => false);
}

async function readPreview(projectId: string, drawingId: string) {
    for (const load of [
        () => loadCanvasDrawingPreview(projectId, drawingId),
        async () => (await loadCanvasDrawingRender(projectId, drawingId))?.blob,
    ]) {
        const blob = await load().catch(() => null);
        if (!blob?.size) continue;
        const url = await blobToDataUrl(blob).catch(() => null);
        if (url && await decodableImage(url)) return url;
    }
    return null;
}

type CanvasDrawingEditorModalProps = {
    open: boolean;
    projectId: string;
    node: CanvasNodeData | null;
    onClose: () => void;
    onCopy: (copy: CanvasNodeData) => void;
    onSaved: (nodeId: string, summary: Pick<CanvasDrawingSnapshot, "engine" | "revision" | "updatedAt" | "shapeCount" | "pageCount">) => void;
};

export function CanvasDrawingEditorModal({ open, projectId, node, onClose, onSaved, onCopy }: CanvasDrawingEditorModalProps) {
    const { message, modal } = App.useApp();
    const colorScheme = useActiveTheme();
    const initialEngine = drawingEngineForNode(node);
    const currentRef = useRef<CanvasDrawingSnapshot | null>(null);
    const editorRef = useRef<CanvasDrawingEditorHandle | null>(null);
    const changes = useRef(0);
    const busy = useRef(false);
    const [snapshot, setSnapshot] = useState<unknown>(null);
    const [legacyBackgroundDataUrl, setLegacyBackgroundDataUrl] = useState<string | null>(null);
    const [loaded, setLoaded] = useState(false);
    const [ready, setReady] = useState(false);
    const [dirty, setDirty] = useState(false);
    const [saving, setSaving] = useState(false);
    const [loadError, setLoadError] = useState("");
    const [protectedReason, setProtectedReason] = useState("");
    const [saveError, setSaveError] = useState("");

    const handleReady = useCallback(() => setReady(true), []);
    const handleDirtyChange = useCallback((next: boolean) => {
        if (next) changes.current++;
        setDirty(next);
    }, []);

    useEffect(() => {
        if (!open || !node?.metadata?.drawingId) return;
        let cancelled = false;
        const drawingId = node.metadata.drawingId;
        setLoaded(false);
        setReady(false);
        setDirty(false);
        setLoadError("");
        setProtectedReason("");
        setSaveError("");
        setSnapshot(null);
        setLegacyBackgroundDataUrl(null);
        currentRef.current = null;

        const run = async () => {
            const saved = await loadCanvasDrawing(projectId, drawingId);
            if (cancelled) return;
            let reason = "";
            if (!saved && (node.metadata?.drawingRevision || node.metadata?.drawingShapeCount || initialEngine === "excalidraw")) {
                reason = "在当前项目里找不到绘图原稿，请重新连接原项目文件夹或从备份恢复。";
            } else if (saved) {
                if (saved.engine !== "sketch" || !canEditSketchDocument(saved.snapshot)) {
                    reason = "此稿含有当前画板无法完整编辑的内容，已保护原稿。";
                } else if (saved.snapshot.backgroundImageDataUrl && !await decodableImage(saved.snapshot.backgroundImageDataUrl)) {
                    reason = "绘图底图无法解码，已保护原稿。";
                }
            }
            const legacyBg = reason && !cancelled ? await readPreview(projectId, drawingId) : null;
            if (cancelled) return;
            currentRef.current = saved;
            setProtectedReason(reason);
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
        if (!node?.metadata?.drawingId || protectedReason || !dirty || !ready || busy.current || !editorRef.current) return false;
        const edit = changes.current;
        busy.current = true;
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
            setSaveError("");
            if (edit === changes.current) setDirty(false);
            onSaved(node.id, saved);
            return edit === changes.current;
        } catch (error) {
            setSaveError(error instanceof Error ? `绘图保存失败：${error.message}` : "绘图保存失败");
            return false;
        } finally {
            busy.current = false;
            setSaving(false);
        }
    }, [dirty, node?.id, node?.metadata?.drawingId, onSaved, projectId, protectedReason, ready]);

    const savePreviewCopy = async () => {
        if (!node || !legacyBackgroundDataUrl || busy.current) return;
        busy.current = true;
        setSaving(true);
        try {
            const copy = createCanvasNode(CanvasNodeType.Drawing, node.position);
            copy.position = { x: node.position.x + node.width + 48, y: node.position.y };
            copy.title = `${node.title || "绘图"} · 预览副本`;
            const saved = await createCanvasDrawingFromImage(projectId, copy.metadata!.drawingId!, DEFAULT_DRAWING_ENGINE, {
                url: legacyBackgroundDataUrl, name: copy.title,
            });
            copy.metadata = { ...copy.metadata, drawingEngine: saved.engine, drawingRevision: saved.revision,
                drawingUpdatedAt: saved.updatedAt, drawingShapeCount: saved.shapeCount, drawingPageCount: saved.pageCount };
            onCopy(copy);
        } catch {
            message.error("创建副本失败，请检查存储空间。原稿已保留。");
        } finally {
            busy.current = false;
            setSaving(false);
        }
    };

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
        if (busy.current) return;
        if (saveError && dirty) {
            modal.confirm({
                title: "关闭后会丢失这次未保存的修改",
                content: "可先返回画板下载草稿。已保存的原稿会保留。",
                okText: "放弃修改并关闭", okButtonProps: { danger: true }, cancelText: "返回画板", onOk: onClose,
            });
            return;
        }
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
                            {drawingEngineLabel(currentRef.current?.engine ?? initialEngine)} · {protectedReason ? "只读" : loadError ? "加载失败" : ready ? (dirty ? "未保存" : "已就绪") : "正在加载"}
                        </span>
                    </div>
                    <div className="flex items-center gap-2">
                        {!protectedReason && <button
                            type="button"
                            className="inline-flex h-8 items-center gap-1.5 rounded-md border px-3 text-xs font-medium transition hover:bg-black/5 disabled:opacity-45 dark:hover:bg-white/10"
                            disabled={!dirty || !ready || saving}
                            onClick={() => void handleSave()}
                        >
                            <Check className="size-3.5" />
                            {saving ? "保存中" : "保存绘图"}
                        </button>}
                        <button
                            type="button"
                            className="grid size-8 place-items-center rounded-md border transition hover:bg-black/5 dark:hover:bg-white/10"
                            aria-label="关闭绘图编辑器"
                            disabled={saving}
                            onClick={() => void handleClose()}
                        >
                            <X className="size-4" />
                        </button>
                    </div>
                </div>
                {saveError && <div role="alert" className="flex flex-wrap items-center gap-3 px-4 py-2 text-sm">
                    <span>{saveError}</span>
                    <button type="button" className="shrink-0 underline" onClick={() => {
                        void editorRef.current?.createSave().then(({ snapshot }) => {
                            saveAs(new Blob([JSON.stringify(snapshot)], { type: "application/json" }), "绘图草稿.json");
                        }).catch(() => message.error("草稿导出失败，请保留当前窗口。"));
                    }}>下载草稿</button>
                </div>}
                <div className="relative min-h-0 flex-1">
                    {loadError ? <EditorState title="绘图无法打开" detail={loadError} /> : protectedReason ? (
                        <div className="flex h-full flex-col items-center justify-center gap-4 overflow-auto p-5 text-center text-sm">
                            {legacyBackgroundDataUrl
                                ? <img src={legacyBackgroundDataUrl} alt="绘图预览" className="max-h-[55%] max-w-full object-contain" />
                                : <strong>没有可用的预览图</strong>}
                            <p>{protectedReason}</p>
                            {legacyBackgroundDataUrl && <p>可将预览作为底图继续绘制，原有图形会合为一层。</p>}
                            <div className="flex flex-wrap justify-center gap-3">
                                {currentRef.current && <button type="button" className="rounded-md border px-3 py-2" onClick={() => {
                                    const original = currentRef.current;
                                    if (original) saveAs(new Blob([JSON.stringify(original.snapshot)], { type: "application/json" }),
                                        original.engine === "excalidraw" ? "绘图原稿.excalidraw" : "绘图原稿.json");
                                }}>下载原稿</button>}
                                {legacyBackgroundDataUrl && <button type="button" disabled={saving} className="rounded-md border px-3 py-2" onClick={() => void savePreviewCopy()}>用预览新建画板</button>}
                            </div>
                        </div>
                    ) : loaded ? (
                        <CanvasDrawingSketchEditor
                            ref={editorRef}
                            snapshot={snapshot}
                            colorScheme={colorScheme}
                            onReady={handleReady}
                            onDirtyChange={handleDirtyChange}
                        />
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
