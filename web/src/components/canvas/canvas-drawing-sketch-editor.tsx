import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { ArrowUpRight, Brush, Circle, Grid3x3, Minus, Moon, Redo2, Square, Sun, Trash2, Type, Undo2 } from "lucide-react";

import type { CanvasDrawingEditorHandle, CanvasDrawingEditorProps } from "@/components/canvas/canvas-drawing-editor-types";
import { Tooltip } from "@/components/ui/base/tooltip";
import { canvasThemes } from "@/lib/canvas-theme";
import {
    createSketchElementId,
    isSketchEmpty,
    normalizeSketchRect,
    parseSketchDocument,
    renderSketchToCanvas,
    type SketchBackground,
    type SketchDocumentSnapshot,
    type SketchElement,
    type SketchPoint,
} from "@/lib/canvas/canvas-drawing-sketch-document";

type SketchTool = "brush" | "line" | "arrow" | "rect" | "ellipse" | "text";

const SWATCH_COLORS = ["#111827", "#ef4444", "#f59e0b", "#22c55e", "#3b82f6", "#a855f7", "#ec4899", "#ffffff"];

function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
    return new Promise((resolve, reject) => {
        canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("无法导出画板预览图"))), "image/png");
    });
}

function pointerToCanvasPoint(canvas: HTMLCanvasElement, clientX: number, clientY: number): SketchPoint {
    const rect = canvas.getBoundingClientRect();
    const x = ((clientX - rect.left) / Math.max(1, rect.width)) * canvas.width;
    const y = ((clientY - rect.top) / Math.max(1, rect.height)) * canvas.height;
    return {
        x: Math.max(0, Math.min(canvas.width, x)),
        y: Math.max(0, Math.min(canvas.height, y)),
    };
}

export const CanvasDrawingSketchEditor = forwardRef<CanvasDrawingEditorHandle, CanvasDrawingEditorProps>(
    function CanvasDrawingSketchEditor({ snapshot, legacyBackgroundDataUrl, colorScheme, onReady, onDirtyChange }, ref) {
        const theme = canvasThemes[colorScheme];
        const parsed = useMemo(
            () => parseSketchDocument(snapshot, { legacyBackgroundDataUrl }),
            [legacyBackgroundDataUrl, snapshot],
        );

        const canvasRef = useRef<HTMLCanvasElement>(null);
        const bgImageRef = useRef<HTMLImageElement | null>(null);
        const draftRef = useRef<SketchElement | null>(null);
        const originRef = useRef<SketchPoint | null>(null);

        const [docSize, setDocSize] = useState({ width: parsed.doc.width, height: parsed.doc.height });
        const [background, setBackground] = useState<SketchBackground>(parsed.doc.background);
        const [backgroundImageDataUrl, setBackgroundImageDataUrl] = useState<string | undefined>(parsed.doc.backgroundImageDataUrl);
        const [elements, setElements] = useState<SketchElement[]>(parsed.doc.elements);
        const [redoStack, setRedoStack] = useState<Array<{ elements: SketchElement[]; backgroundImageDataUrl?: string }>>([]);
        const [undoStack, setUndoStack] = useState<Array<{ elements: SketchElement[]; backgroundImageDataUrl?: string }>>([]);

        const [tool, setTool] = useState<SketchTool>("brush");
        const [color, setColor] = useState(parsed.doc.background === "dark" ? "#ffffff" : "#111827");
        const [strokeWidth, setStrokeWidth] = useState(6);
        const [fontSize, setFontSize] = useState(36);
        const [textDraft, setTextDraft] = useState<{ point: SketchPoint; value: string } | null>(null);
        const [bgRevision, setBgRevision] = useState(0);
        const [legacyBannerDismissed, setLegacyBannerDismissed] = useState(false);

        const latestRef = useRef({ docSize, background, backgroundImageDataUrl, elements, textDraft, color, fontSize });
        latestRef.current = { docSize, background, backgroundImageDataUrl, elements, textDraft, color, fontSize };

        const markDirty = () => onDirtyChange?.(true);

        useEffect(() => {
            setDocSize({ width: parsed.doc.width, height: parsed.doc.height });
            setBackground(parsed.doc.background);
            setBackgroundImageDataUrl(parsed.doc.backgroundImageDataUrl);
            setElements(parsed.doc.elements);
            setUndoStack([]);
            setRedoStack([]);
            setTextDraft(null);
            setLegacyBannerDismissed(false);
            setColor(parsed.doc.background === "dark" ? "#ffffff" : "#111827");
            onDirtyChange?.(false);
        }, [onDirtyChange, parsed]);

        useEffect(() => {
            let cancelled = false;
            if (!backgroundImageDataUrl) {
                bgImageRef.current = null;
                setBgRevision((rev) => rev + 1);
                onReady();
                return () => { cancelled = true; };
            }
            const img = new Image();
            img.onload = () => {
                if (cancelled) return;
                bgImageRef.current = img;
                setBgRevision((rev) => rev + 1);
                onReady();
            };
            img.onerror = () => {
                if (cancelled) return;
                bgImageRef.current = null;
                setBgRevision((rev) => rev + 1);
                onReady();
            };
            img.src = backgroundImageDataUrl;
            return () => { cancelled = true; };
        }, [backgroundImageDataUrl, onReady]);

        const buildDoc = (nextElements = elements, nextBackground = background, nextBgUrl = backgroundImageDataUrl): SketchDocumentSnapshot => ({
            format: "beeftv-sketch-v1",
            width: docSize.width,
            height: docSize.height,
            background: nextBackground,
            ...(nextBgUrl ? { backgroundImageDataUrl: nextBgUrl } : {}),
            elements: nextElements,
        });

        useEffect(() => {
            const canvas = canvasRef.current;
            const context = canvas?.getContext("2d");
            if (!canvas || !context) return;
            const doc = buildDoc();
            renderSketchToCanvas(context, doc, doc.backgroundImageDataUrl ? bgImageRef.current : null);
        }, [background, backgroundImageDataUrl, bgRevision, docSize.height, docSize.width, elements]);

        const commitState = (nextElements: SketchElement[], nextBgUrl: string | undefined) => {
            setUndoStack((stack) => [...stack.slice(-49), { elements, backgroundImageDataUrl }]);
            setRedoStack([]);
            setElements(nextElements);
            if (nextBgUrl !== backgroundImageDataUrl) {
                setBackgroundImageDataUrl(nextBgUrl);
                if (!nextBgUrl) bgImageRef.current = null;
            }
            markDirty();
        };

        const commitElements = (nextElements: SketchElement[]) => commitState(nextElements, backgroundImageDataUrl);

        const handleUndo = () => {
            if (!undoStack.length) return;
            const previous = undoStack[undoStack.length - 1];
            setUndoStack((stack) => stack.slice(0, -1));
            setRedoStack((stack) => [...stack, { elements, backgroundImageDataUrl }]);
            setElements(previous.elements);
            setBackgroundImageDataUrl(previous.backgroundImageDataUrl);
            markDirty();
        };

        const handleRedo = () => {
            if (!redoStack.length) return;
            const next = redoStack[redoStack.length - 1];
            setRedoStack((stack) => stack.slice(0, -1));
            setUndoStack((stack) => [...stack, { elements, backgroundImageDataUrl }]);
            setElements(next.elements);
            setBackgroundImageDataUrl(next.backgroundImageDataUrl);
            markDirty();
        };

        const handleClear = () => {
            if (!elements.length && !backgroundImageDataUrl) return;
            commitState([], undefined);
            setTextDraft(null);
        };

        const handleBackgroundChange = (nextBg: SketchBackground) => {
            if (nextBg === background) return;
            setBackground(nextBg);
            if (nextBg === "dark" && color === "#111827") setColor("#ffffff");
            else if (nextBg !== "dark" && color === "#ffffff") setColor("#111827");
            markDirty();
        };

        useEffect(() => {
            const onKeyDown = (event: KeyboardEvent) => {
                const target = event.target as HTMLElement | null;
                if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;
                if (!(event.metaKey || event.ctrlKey)) return;
                const key = event.key.toLowerCase();
                if (key === "z" && !event.shiftKey) {
                    event.preventDefault();
                    handleUndo();
                } else if ((key === "z" && event.shiftKey) || key === "y") {
                    event.preventDefault();
                    handleRedo();
                }
            };
            window.addEventListener("keydown", onKeyDown);
            return () => window.removeEventListener("keydown", onKeyDown);
        }, [backgroundImageDataUrl, elements, redoStack, undoStack]);

        useImperativeHandle(ref, () => ({
            createSave: async () => {
                const current = latestRef.current;
                let finalElements = current.elements;
                if (current.textDraft?.value.trim()) {
                    const textElement: SketchElement = {
                        id: createSketchElementId(),
                        type: "text",
                        color: current.color,
                        fontSize: current.fontSize,
                        x: current.textDraft.point.x,
                        y: current.textDraft.point.y,
                        text: current.textDraft.value.trim(),
                    };
                    finalElements = [...finalElements, textElement];
                    setElements(finalElements);
                    setTextDraft(null);
                }

                const savedDoc: SketchDocumentSnapshot = {
                    format: "beeftv-sketch-v1",
                    width: current.docSize.width,
                    height: current.docSize.height,
                    background: current.background,
                    ...(current.backgroundImageDataUrl ? { backgroundImageDataUrl: current.backgroundImageDataUrl } : {}),
                    elements: finalElements,
                };

                if (isSketchEmpty(savedDoc)) {
                    return { snapshot: savedDoc, preview: null, render: null };
                }

                const previewCanvas = document.createElement("canvas");
                previewCanvas.width = savedDoc.width;
                previewCanvas.height = savedDoc.height;
                const previewCtx = previewCanvas.getContext("2d");
                if (!previewCtx) throw new Error("浏览器无法创建画板预览");
                const activeBgImage = savedDoc.backgroundImageDataUrl ? bgImageRef.current : null;
                if (savedDoc.backgroundImageDataUrl && (!activeBgImage?.naturalWidth || activeBgImage.src !== savedDoc.backgroundImageDataUrl)) {
                    throw new Error("底图尚未载入，已保留原稿。请稍后再保存。");
                }
                renderSketchToCanvas(previewCtx, savedDoc, activeBgImage);
                const previewBlob = await canvasToPngBlob(previewCanvas);

                let renderBlob = previewBlob;
                if (savedDoc.background === "grid") {
                    const renderCanvas = document.createElement("canvas");
                    renderCanvas.width = savedDoc.width;
                    renderCanvas.height = savedDoc.height;
                    const renderCtx = renderCanvas.getContext("2d");
                    if (renderCtx) {
                        renderSketchToCanvas(renderCtx, savedDoc, activeBgImage, { forceWhiteBackground: true });
                        renderBlob = await canvasToPngBlob(renderCanvas);
                    }
                }
                setLegacyBannerDismissed(true);

                return {
                    snapshot: savedDoc,
                    preview: previewBlob,
                    render: {
                        blob: renderBlob,
                        pageId: "sketch-page",
                        width: savedDoc.width,
                        height: savedDoc.height,
                        mimeType: "image/png",
                        background: "white" as const,
                    },
                };
            },
        }), []);

        const handlePointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
            if (event.button !== 0) return;
            event.preventDefault();
            const point = pointerToCanvasPoint(event.currentTarget, event.clientX, event.clientY);
            if (tool === "text") {
                if (textDraft?.value.trim()) {
                    commitElements([
                        ...elements,
                        { id: createSketchElementId(), type: "text", color, fontSize, x: textDraft.point.x, y: textDraft.point.y, text: textDraft.value.trim() },
                    ]);
                }
                setTextDraft({ point, value: "" });
                return;
            }
            if (textDraft) {
                if (textDraft.value.trim()) {
                    commitElements([
                        ...elements,
                        { id: createSketchElementId(), type: "text", color, fontSize, x: textDraft.point.x, y: textDraft.point.y, text: textDraft.value.trim() },
                    ]);
                }
                setTextDraft(null);
            }
            event.currentTarget.setPointerCapture(event.pointerId);
            originRef.current = point;
            const id = createSketchElementId();
            if (tool === "brush") {
                draftRef.current = { id, type: "brush", color, strokeWidth, points: [point] };
            } else if (tool === "line" || tool === "arrow") {
                draftRef.current = { id, type: tool, color, strokeWidth, x1: point.x, y1: point.y, x2: point.x, y2: point.y };
            } else {
                draftRef.current = { id, type: tool, color, strokeWidth, x: point.x, y: point.y, width: 0, height: 0 };
            }
            const context = canvasRef.current?.getContext("2d");
            if (context && draftRef.current) {
                const doc = buildDoc([...elements, draftRef.current]);
                renderSketchToCanvas(context, doc, doc.backgroundImageDataUrl ? bgImageRef.current : null);
            }
        };

        const handlePointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
            const draft = draftRef.current;
            const origin = originRef.current;
            if (!draft || !origin) return;
            event.preventDefault();
            const point = pointerToCanvasPoint(event.currentTarget, event.clientX, event.clientY);
            if (draft.type === "brush") {
                draft.points.push(point);
            } else if (draft.type === "line" || draft.type === "arrow") {
                draft.x2 = point.x;
                draft.y2 = point.y;
            } else if (draft.type === "rect" || draft.type === "ellipse") {
                Object.assign(draft, normalizeSketchRect(origin, point));
            }
            const context = canvasRef.current?.getContext("2d");
            if (context) {
                const doc = buildDoc([...elements, draft]);
                renderSketchToCanvas(context, doc, doc.backgroundImageDataUrl ? bgImageRef.current : null);
            }
        };

        const handlePointerUp = () => {
            const draft = draftRef.current;
            draftRef.current = null;
            originRef.current = null;
            if (!draft) return;
            if ((draft.type === "rect" || draft.type === "ellipse") && draft.width < 2 && draft.height < 2) {
                const context = canvasRef.current?.getContext("2d");
                if (context) {
                    const doc = buildDoc();
                    renderSketchToCanvas(context, doc, doc.backgroundImageDataUrl ? bgImageRef.current : null);
                }
                return;
            }
            if ((draft.type === "line" || draft.type === "arrow") && Math.hypot(draft.x2 - draft.x1, draft.y2 - draft.y1) < 2) {
                const context = canvasRef.current?.getContext("2d");
                if (context) {
                    const doc = buildDoc();
                    renderSketchToCanvas(context, doc, doc.backgroundImageDataUrl ? bgImageRef.current : null);
                }
                return;
            }
            commitElements([...elements, draft]);
        };

        const commitTextDraft = () => {
            if (!textDraft?.value.trim()) {
                setTextDraft(null);
                return;
            }
            commitElements([
                ...elements,
                { id: createSketchElementId(), type: "text", color, fontSize, x: textDraft.point.x, y: textDraft.point.y, text: textDraft.value.trim() },
            ]);
            setTextDraft(null);
        };

        return (
            <div className="flex h-full w-full flex-col overflow-hidden" style={{ background: theme.canvas.background }}>
                <div
                    className="hide-scrollbar flex h-12 shrink-0 items-center justify-center gap-1.5 overflow-x-auto border-b px-3"
                    style={{ background: theme.node.panel, borderColor: theme.toolbar.border, color: theme.node.text }}
                >
                    <div className="flex items-center gap-0.5 rounded-lg border p-0.5" style={{ borderColor: theme.toolbar.border }}>
                        <SketchToolButton label="画笔" active={tool === "brush"} onClick={() => setTool("brush")}><Brush className="size-4" /></SketchToolButton>
                        <SketchToolButton label="直线" active={tool === "line"} onClick={() => setTool("line")}><Minus className="size-4 -rotate-45" /></SketchToolButton>
                        <SketchToolButton label="箭头" active={tool === "arrow"} onClick={() => setTool("arrow")}><ArrowUpRight className="size-4" /></SketchToolButton>
                        <SketchToolButton label="矩形" active={tool === "rect"} onClick={() => setTool("rect")}><Square className="size-4" /></SketchToolButton>
                        <SketchToolButton label="椭圆" active={tool === "ellipse"} onClick={() => setTool("ellipse")}><Circle className="size-4" /></SketchToolButton>
                        <SketchToolButton label="文字" active={tool === "text"} onClick={() => setTool("text")}><Type className="size-4" /></SketchToolButton>
                    </div>

                    <span className="mx-1 h-5 w-px shrink-0" style={{ background: theme.toolbar.border }} />

                    <div className="flex items-center gap-1" role="group" aria-label="画笔颜色">
                        {SWATCH_COLORS.map((swatch) => {
                            const selected = color.toLowerCase() === swatch.toLowerCase();
                            return (
                                <button
                                    key={swatch}
                                    type="button"
                                    aria-label={`颜色 ${swatch}`}
                                    aria-pressed={selected}
                                    onClick={() => setColor(swatch)}
                                    className={`size-5 shrink-0 rounded-full border transition ${selected ? "scale-110 ring-2 ring-sky-500/70" : "hover:scale-105"}`}
                                    style={{ background: swatch, borderColor: swatch === "#ffffff" ? "rgba(148,163,184,0.65)" : "rgba(255,255,255,0.22)" }}
                                />
                            );
                        })}
                        <Tooltip title="自定义颜色">
                            <label className="relative ml-0.5 grid size-7 shrink-0 cursor-pointer place-items-center rounded-md border transition hover:bg-black/5 dark:hover:bg-white/10" style={{ borderColor: theme.toolbar.border }}>
                                <span className="size-4 rounded-full border border-white/40" style={{ background: color }} />
                                <input aria-label="自定义画笔颜色" type="color" value={color} onChange={(event) => setColor(event.target.value)} className="absolute inset-0 cursor-pointer opacity-0" />
                            </label>
                        </Tooltip>
                    </div>

                    <span className="mx-1 h-5 w-px shrink-0" style={{ background: theme.toolbar.border }} />

                    <label className="flex shrink-0 items-center gap-2 px-1 text-[var(--fs-label)]" style={{ color: theme.node.muted }}>
                        <span>{tool === "text" ? "字号" : "粗细"}</span>
                        <input
                            aria-label={tool === "text" ? "文字字号" : "线条粗细"}
                            type="range"
                            min={tool === "text" ? 16 : 2}
                            max={tool === "text" ? 72 : 32}
                            value={tool === "text" ? fontSize : strokeWidth}
                            onChange={(event) => {
                                const next = Number(event.target.value);
                                if (tool === "text") setFontSize(next);
                                else setStrokeWidth(next);
                            }}
                            className="w-20 accent-current"
                        />
                        <span className="w-6 text-right tabular-nums">{tool === "text" ? fontSize : strokeWidth}</span>
                    </label>

                    <span className="mx-1 h-5 w-px shrink-0" style={{ background: theme.toolbar.border }} />

                    <div className="flex items-center gap-0.5 rounded-lg border p-0.5" style={{ borderColor: theme.toolbar.border }} role="group" aria-label="画布底色">
                        <SketchToolButton label="白色画布" active={background === "white"} onClick={() => handleBackgroundChange("white")}><Sun className="size-3.5" /></SketchToolButton>
                        <SketchToolButton label="点阵网格" active={background === "grid"} onClick={() => handleBackgroundChange("grid")}><Grid3x3 className="size-3.5" /></SketchToolButton>
                        <SketchToolButton label="深色画布" active={background === "dark"} onClick={() => handleBackgroundChange("dark")}><Moon className="size-3.5" /></SketchToolButton>
                    </div>

                    <span className="mx-1 h-5 w-px shrink-0" style={{ background: theme.toolbar.border }} />

                    <div className="flex items-center gap-0.5">
                        <SketchToolButton label="撤销" disabled={!undoStack.length} onClick={handleUndo}><Undo2 className="size-4" /></SketchToolButton>
                        <SketchToolButton label="重做" disabled={!redoStack.length} onClick={handleRedo}><Redo2 className="size-4" /></SketchToolButton>
                        <SketchToolButton label="清空画布" disabled={!elements.length && !backgroundImageDataUrl} onClick={handleClear}><Trash2 className="size-4" /></SketchToolButton>
                    </div>
                </div>

                <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden p-4 sm:p-6">
                    <div
                        className="relative flex max-h-full max-w-full items-center justify-center overflow-hidden rounded-xl border shadow-xl"
                        style={{
                            aspectRatio: `${docSize.width} / ${docSize.height}`,
                            borderColor: theme.toolbar.border,
                        }}
                    >
                        <canvas
                            ref={canvasRef}
                            width={docSize.width}
                            height={docSize.height}
                            aria-label="轻量画板画布"
                            className="block max-h-[calc(min(92dvh,980px)-144px)] max-w-full touch-none cursor-crosshair"
                            onPointerDown={handlePointerDown}
                            onPointerMove={handlePointerMove}
                            onPointerUp={handlePointerUp}
                            onPointerCancel={handlePointerUp}
                        />
                        {textDraft ? (
                            <input
                                autoFocus
                                aria-label="画板文字输入"
                                value={textDraft.value}
                                onChange={(event) => {
                                    const nextValue = event.target.value;
                                    setTextDraft({ ...textDraft, value: nextValue });
                                    if (nextValue.trim()) markDirty();
                                }}
                                onBlur={commitTextDraft}
                                onKeyDown={(event) => {
                                    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
                                        return;
                                    }
                                    event.stopPropagation();
                                    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                                    if (event.key === "Enter") commitTextDraft();
                                    if (event.key === "Escape") setTextDraft(null);
                                }}
                                placeholder="输入文字…"
                                className="absolute z-20 min-w-28 max-w-[60%] rounded border px-1.5 py-0.5 font-semibold shadow outline-none"
                                style={{
                                    left: `${Math.min(82, Math.max(1, (textDraft.point.x / Math.max(1, docSize.width)) * 100))}%`,
                                    top: `${Math.min(88, Math.max(1, (textDraft.point.y / Math.max(1, docSize.height)) * 100))}%`,
                                    borderColor: color,
                                    color,
                                    background: background === "dark" ? "rgba(24,24,27,0.86)" : "rgba(255,255,255,0.92)",
                                    fontSize: Math.max(13, Math.round(fontSize * 0.45)),
                                }}
                            />
                        ) : null}
                    </div>

                    {parsed.importedFromLegacy && !legacyBannerDismissed && Boolean(backgroundImageDataUrl) ? (
                        <div
                            className="pointer-events-none absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full border px-3 py-1 text-[var(--fs-label)] backdrop-blur-md"
                            style={{ background: theme.spatial.elevated, borderColor: theme.toolbar.border, color: theme.node.muted }}
                        >
                            已载入历史 Excalidraw 底图，可继续绘制并保存为轻量画板
                        </div>
                    ) : null}
                </div>
            </div>
        );
    },
);

function SketchToolButton({
    label,
    active,
    disabled,
    onClick,
    children,
}: {
    label: string;
    active?: boolean;
    disabled?: boolean;
    onClick: () => void;
    children: ReactNode;
}) {
    return (
        <Tooltip title={label}>
            <button
                type="button"
                aria-label={label}
                aria-pressed={active}
                disabled={disabled}
                onClick={onClick}
                className={`grid size-8 shrink-0 place-items-center rounded-md transition disabled:cursor-not-allowed disabled:opacity-30 ${
                    active ? "bg-foreground/12 text-foreground" : "opacity-75 hover:bg-foreground/6 hover:opacity-100"
                }`}
            >
                {children}
            </button>
        </Tooltip>
    );
}
