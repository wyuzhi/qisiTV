import { useLayoutEffect, useRef, type RefObject } from "react";

import { activeConnectionPath } from "@/components/canvas/canvas-connections";
import type { CanvasBatchConnectionPreview } from "@/lib/canvas/canvas-batch-connection";
import { subscribeCanvasGraphicsViewportPreview, subscribeCanvasNodeDragPreview, subscribeCanvasSelectionPreview, type CanvasNodeDragPreview } from "@/lib/canvas/canvas-live-viewport";
import { calculateCanvasPreviewTransform, sameCanvasViewport, shouldRebaseCanvasRaster } from "@/lib/canvas/canvas-leafer-viewport";
import { offsetSelectedNodeBounds } from "@/lib/canvas/canvas-selection";
import type { CanvasTheme } from "@/lib/canvas-theme";
import type { CanvasNodeData, ConnectionHandle, Position, SelectionBox, ViewportTransform } from "@/types/canvas";

type NodeBounds = { left: number; top: number; width: number; height: number; count: number } | null;

type CanvasLeaferGraphicsLayerProps = {
    containerRef: RefObject<HTMLDivElement | null>;
    viewport: ViewportTransform;
    theme: CanvasTheme;
    scriptScrollTopById: Record<string, number>;
    connectingParams: ConnectionHandle | null;
    batchConnectionPreview: CanvasBatchConnectionPreview | null;
    mouseWorld: Position;
    connectionTargetNodeId: string | null;
    connectionTargetAnchorRatio?: number;
    nodeById: Map<string, CanvasNodeData>;
    selectionBox: SelectionBox | null;
    selectedNodeBounds: NodeBounds;
    alignmentGuides: { vertical?: number; horizontal?: number };
};

type OverlayState = {
    host: HTMLDivElement;
    canvas: HTMLCanvasElement;
    ctx: CanvasRenderingContext2D | null;
    liveSelection: SelectionBox | null;
    dragPreview: CanvasNodeDragPreview | null;
    hasPainted: boolean;
};

export function CanvasLeaferGraphicsLayer(props: CanvasLeaferGraphicsLayerProps) {
    const overlayHostRef = useRef<HTMLDivElement>(null);
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const overlayRef = useRef<OverlayState | null>(null);
    const viewportRef = useRef(props.viewport);
    const rasterViewportRef = useRef(props.viewport);
    const viewportSizeRef = useRef({ width: 1, height: 1, pixelRatio: 1 });
    const propsRef = useRef(props);
    propsRef.current = props;

    useLayoutEffect(() => {
        const host = overlayHostRef.current;
        const canvas = canvasRef.current;
        const container = (props.containerRef.current || host?.parentElement) as HTMLDivElement | null;
        if (!host || !canvas || !container) return;

        const overlay: OverlayState = {
            host,
            canvas,
            ctx: canvas.getContext("2d"),
            liveSelection: null,
            dragPreview: null,
            hasPainted: false,
        };
        overlayRef.current = overlay;

        const resize = () => {
            const rect = container.getBoundingClientRect();
            const width = Math.max(1, Math.round(rect.width));
            const height = Math.max(1, Math.round(rect.height));
            const pixelRatio = canvasPixelRatio();
            viewportSizeRef.current = { width, height, pixelRatio };
            const backingWidth = Math.max(1, Math.round(width * pixelRatio));
            const backingHeight = Math.max(1, Math.round(height * pixelRatio));
            if (canvas.width !== backingWidth || canvas.height !== backingHeight) {
                canvas.width = backingWidth;
                canvas.height = backingHeight;
            }
            paintOverlay(overlay, rasterViewportRef.current, viewportSizeRef.current, propsRef.current);
            if (isViewportPreview(container, viewportRef.current, rasterViewportRef.current)) {
                applyScenePreview(viewportRef.current, rasterViewportRef.current, overlay);
            }
        };
        const resizeObserver = new ResizeObserver(resize);
        resizeObserver.observe(container);
        window.addEventListener("resize", resize);

        const unsubscribe = subscribeCanvasGraphicsViewportPreview(container, (next) => {
            viewportRef.current = next;
            if (!hasVisibleOverlayContent(overlay, propsRef.current)) {
                if (hasScenePreview(overlay)) resetScenePreview(overlay);
                return;
            }
            // The container does not move with the camera. Reading layout here
            // would flush the world-layer style writes on every preview frame.
            const size = viewportSizeRef.current;
            if (isViewportPreview(container, next, rasterViewportRef.current)) {
                if (shouldRebaseCanvasRaster(next, rasterViewportRef.current)) {
                    rasterViewportRef.current = next;
                    paintOverlay(overlay, next, size, propsRef.current);
                    resetScenePreview(overlay);
                    return;
                }
                applyScenePreview(next, rasterViewportRef.current, overlay);
                return;
            }
            resetScenePreview(overlay);
            if (sameCanvasViewport(next, rasterViewportRef.current)) return;
            rasterViewportRef.current = next;
            paintOverlay(overlay, next, size, propsRef.current);
        });

        const unsubscribeSelection = subscribeCanvasSelectionPreview(container, (selection) => {
            overlay.liveSelection = selection;
            if (!sameCanvasViewport(viewportRef.current, rasterViewportRef.current)) {
                rasterViewportRef.current = viewportRef.current;
                resetScenePreview(overlay);
            }
            paintOverlay(overlay, rasterViewportRef.current, viewportSizeRef.current, propsRef.current);
        });

        const unsubscribeNodeDrag = subscribeCanvasNodeDragPreview(container, (preview) => {
            overlay.dragPreview = preview;
            paintOverlay(overlay, rasterViewportRef.current, viewportSizeRef.current, propsRef.current);
        });

        resize();

        return () => {
            unsubscribe();
            unsubscribeSelection();
            unsubscribeNodeDrag();
            resizeObserver.disconnect();
            window.removeEventListener("resize", resize);
            overlayRef.current = null;
        };
    }, [props.containerRef]);

    useLayoutEffect(() => {
        const overlay = overlayRef.current;
        if (!overlay) return;
        overlay.liveSelection = props.selectionBox;
    }, [props.selectionBox]);

    useLayoutEffect(() => {
        const overlay = overlayRef.current;
        if (!overlay) return;
        if (hasVisibleOverlayContent(overlay, props) && !sameCanvasViewport(viewportRef.current, rasterViewportRef.current)) {
            rasterViewportRef.current = viewportRef.current;
            resetScenePreview(overlay);
        }
        paintOverlay(overlay, rasterViewportRef.current, viewportSizeRef.current, props);
    }, [props.batchConnectionPreview, props.connectingParams, props.connectionTargetAnchorRatio, props.connectionTargetNodeId, props.mouseWorld, props.nodeById, props.scriptScrollTopById, props.selectedNodeBounds, props.selectionBox, props.theme]);

    useLayoutEffect(() => {
        const overlay = overlayRef.current;
        const container = props.containerRef.current;
        if (!overlay || !container) return;
        viewportRef.current = props.viewport;
        const hadPreview = hasScenePreview(overlay);
        if (hadPreview || !sameCanvasViewport(props.viewport, rasterViewportRef.current)) {
            rasterViewportRef.current = props.viewport;
            paintOverlay(overlay, props.viewport, viewportSizeRef.current, props);
        }
        // 新视口先同步到真实 DPR backing store，再撤销交互期的合成变换，避免出现跳帧。
        if (hadPreview) {
            resetScenePreview(overlay);
        }
    }, [props.containerRef, props.viewport]);

    useLayoutEffect(() => {
        const overlay = overlayRef.current;
        const container = props.containerRef.current;
        if (!overlay || !container) return;
        paintOverlay(overlay, rasterViewportRef.current, viewportSizeRef.current, props);
        if (isViewportPreview(container, viewportRef.current, rasterViewportRef.current)) {
            applyScenePreview(viewportRef.current, rasterViewportRef.current, overlay);
        }
    }, [props.alignmentGuides, props.containerRef, props.theme]);

    return (
        <div ref={overlayHostRef} data-canvas-leafer-overlay className="pointer-events-none absolute inset-0 z-[var(--z-canvas-overlay)] overflow-hidden" aria-hidden>
            <canvas ref={canvasRef} className="block h-full w-full" />
        </div>
    );
}

function paintOverlay(
    overlay: OverlayState,
    viewport: ViewportTransform,
    size: { width: number; height: number; pixelRatio: number },
    props: CanvasLeaferGraphicsLayerProps,
) {
    const ctx = overlay.ctx;
    if (!ctx) return;

    const visible = hasVisibleOverlayContent(overlay, props);
    if (!visible && !overlay.hasPainted) return;

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, overlay.canvas.width, overlay.canvas.height);

    if (!visible) {
        overlay.hasPainted = false;
        return;
    }

    const scale = Math.max(viewport.k, 0.05);
    const pr = size.pixelRatio;
    ctx.save();
    ctx.setTransform(scale * pr, 0, 0, scale * pr, viewport.x * pr, viewport.y * pr);

    const selection = overlay.liveSelection ?? props.selectionBox;
    if (selection) {
        const x = Math.min(selection.startWorldX, selection.currentWorldX);
        const y = Math.min(selection.startWorldY, selection.currentWorldY);
        const width = Math.abs(selection.currentWorldX - selection.startWorldX);
        const height = Math.abs(selection.currentWorldY - selection.startWorldY);
        strokeDashedRect(ctx, x, y, width, height, {
            stroke: props.theme.node.label,
            lineWidth: 1 / scale,
            radius: 2 / scale,
            dashPattern: [4 / scale, 4 / scale],
            opacity: selection.hitMode === "intersect" ? 0.82 : 0.68,
        });
    }

    const bounds = props.selectedNodeBounds;
    if (bounds && !selection && !overlay.dragPreview?.compact) {
        const liveBounds = offsetSelectedNodeBounds(bounds, overlay.dragPreview);
        const padding = 12 / scale;
        strokeDashedRect(ctx, liveBounds.left - padding, liveBounds.top - padding, liveBounds.width + padding * 2, liveBounds.height + padding * 2, {
            stroke: props.theme.node.label,
            lineWidth: 1 / scale,
            radius: 2 / scale,
            dashPattern: [4 / scale, 4 / scale],
            opacity: 0.68,
        });
    }

    const { vertical, horizontal } = props.alignmentGuides;
    if (typeof vertical === "number" || typeof horizontal === "number") {
        const left = -viewport.x / scale;
        const top = -viewport.y / scale;
        const right = left + size.width / scale;
        const bottom = top + size.height / scale;
        ctx.save();
        ctx.strokeStyle = props.theme.accent.primary;
        ctx.globalAlpha = 0.72;
        ctx.lineWidth = 1 / scale;
        ctx.setLineDash([5 / scale, 5 / scale]);
        ctx.beginPath();
        if (typeof vertical === "number") {
            ctx.moveTo(vertical, top);
            ctx.lineTo(vertical, bottom);
        }
        if (typeof horizontal === "number") {
            ctx.moveTo(left, horizontal);
            ctx.lineTo(right, horizontal);
        }
        ctx.stroke();
        ctx.restore();
    }

    const connecting = props.connectingParams;
    if (connecting) {
        const svgPath = activeConnectionPath(
            props.nodeById.get(connecting.nodeId),
            connecting,
            props.mouseWorld,
            props.connectionTargetNodeId ? props.nodeById.get(props.connectionTargetNodeId) : undefined,
            props.scriptScrollTopById[connecting.nodeId] || 0,
        );
        strokeDashedSvgPath(ctx, svgPath, {
            stroke: props.theme.accent.primary,
            lineWidth: 1.4 / scale,
            dashPattern: [8 / scale, 8 / scale],
            opacity: 0.72,
        });
    }

    const batch = props.batchConnectionPreview;
    if (batch) {
        const target = batch.targetNodeId ? props.nodeById.get(batch.targetNodeId) : undefined;
        const stroke = batch.status === "invalid"
            ? props.theme.accent.danger
            : batch.status === "partial"
                ? props.theme.node.activeStroke
                : props.theme.accent.primary;
        for (const sourceNodeId of batch.sourceNodeIds) {
            const source = props.nodeById.get(sourceNodeId);
            if (!source) continue;
            const handle: ConnectionHandle = { nodeId: source.id, handleType: "source" };
            const svgPath = activeConnectionPath(source, handle, batch.mouseWorld, target, props.scriptScrollTopById[source.id] || 0);
            strokeDashedSvgPath(ctx, svgPath, {
                stroke,
                lineWidth: 1.4 / scale,
                dashPattern: [8 / scale, 8 / scale],
                opacity: 0.72,
            });
        }
    }

    ctx.restore();
    overlay.hasPainted = true;
}

function strokeDashedRect(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    width: number,
    height: number,
    style: { stroke: string; lineWidth: number; radius: number; dashPattern: number[]; opacity: number },
) {
    ctx.save();
    ctx.strokeStyle = style.stroke;
    ctx.globalAlpha = style.opacity;
    ctx.lineWidth = style.lineWidth;
    ctx.setLineDash(style.dashPattern);
    ctx.beginPath();
    if (typeof ctx.roundRect === "function") {
        ctx.roundRect(x, y, width, height, style.radius);
    } else {
        ctx.rect(x, y, width, height);
    }
    ctx.stroke();
    ctx.restore();
}

function strokeDashedSvgPath(
    ctx: CanvasRenderingContext2D,
    svgPath: string,
    style: { stroke: string; lineWidth: number; dashPattern: number[]; opacity: number },
) {
    if (!svgPath || typeof Path2D === "undefined") return;
    ctx.save();
    ctx.strokeStyle = style.stroke;
    ctx.globalAlpha = style.opacity;
    ctx.lineWidth = style.lineWidth;
    ctx.lineCap = "round";
    ctx.setLineDash(style.dashPattern);
    ctx.stroke(new Path2D(svgPath));
    ctx.restore();
}

function isViewportPreview(container: HTMLDivElement, viewport: ViewportTransform, rasterViewport: ViewportTransform) {
    return container.dataset.canvasViewportInteracting === "true" && !sameCanvasViewport(viewport, rasterViewport);
}

function hasVisibleOverlayContent(overlay: OverlayState, props: CanvasLeaferGraphicsLayerProps) {
    const selection = overlay.liveSelection ?? props.selectionBox;
    const hasBounds = Boolean(props.selectedNodeBounds && !selection && !overlay.dragPreview?.compact);
    const hasGuides = typeof props.alignmentGuides.vertical === "number" || typeof props.alignmentGuides.horizontal === "number";
    return Boolean(selection || hasBounds || hasGuides || props.connectingParams || props.batchConnectionPreview);
}

function applyScenePreview(viewport: ViewportTransform, rasterViewport: ViewportTransform, overlay: OverlayState) {
    // 将已栅格画面的屏幕坐标映射到实时视口，缩放手势期间不重绘覆盖层。
    const { ratio, x, y } = calculateCanvasPreviewTransform(viewport, rasterViewport);
    overlay.host.style.transformOrigin = "0 0";
    overlay.host.style.transform = `translate3d(${x}px, ${y}px, 0) scale(${ratio})`;
    overlay.host.style.willChange = "transform";
    overlay.host.dataset.canvasLeaferPreview = "true";
}

function hasScenePreview(overlay: OverlayState) {
    return overlay.host.dataset.canvasLeaferPreview === "true";
}

function resetScenePreview(overlay: OverlayState) {
    overlay.host.style.transform = "";
    overlay.host.style.transformOrigin = "";
    overlay.host.style.willChange = "";
    delete overlay.host.dataset.canvasLeaferPreview;
}

function canvasPixelRatio() {
    return Math.min(3, Math.max(1, window.devicePixelRatio || 1));
}
