import type { CanvasNodeData, Position, ViewportTransform } from "@/types/canvas";

export type CanvasBounds = {
    left: number;
    top: number;
    right: number;
    bottom: number;
};

export type CanvasViewportSize = {
    width: number;
    height: number;
};

export function getCanvasNodesBounds(nodes: CanvasNodeData[]): CanvasBounds | null {
    if (!nodes.length) return null;
    let left = Number.POSITIVE_INFINITY;
    let top = Number.POSITIVE_INFINITY;
    let right = Number.NEGATIVE_INFINITY;
    let bottom = Number.NEGATIVE_INFINITY;

    nodes.forEach((node) => {
        left = Math.min(left, node.position.x);
        top = Math.min(top, node.position.y);
        right = Math.max(right, node.position.x + node.width);
        bottom = Math.max(bottom, node.position.y + node.height);
    });

    return { left, top, right, bottom };
}

export function viewportForBounds(bounds: CanvasBounds, viewportSize: CanvasViewportSize, options: { padding?: number; minScale?: number; maxScale?: number } = {}): ViewportTransform {
    const padding = options.padding ?? 96;
    const minScale = options.minScale ?? 0.05;
    const maxScale = options.maxScale ?? 1;
    const boundsWidth = Math.max(1, bounds.right - bounds.left);
    const boundsHeight = Math.max(1, bounds.bottom - bounds.top);
    // 小屏保留操作栏的纵向空间，同时防止桌面端的两侧留白挤掉大半画面。
    const horizontalPadding = Math.min(padding, viewportSize.width * 0.1);
    const verticalPadding = Math.min(padding, viewportSize.height * 0.25);
    const availableWidth = Math.max(1, viewportSize.width - horizontalPadding * 2);
    const availableHeight = Math.max(1, viewportSize.height - verticalPadding * 2);
    const k = Math.min(maxScale, Math.max(minScale, Math.min(availableWidth / boundsWidth, availableHeight / boundsHeight)));
    const centerX = (bounds.left + bounds.right) / 2;
    const centerY = (bounds.top + bounds.bottom) / 2;

    return {
        x: viewportSize.width / 2 - centerX * k,
        y: viewportSize.height / 2 - centerY * k,
        k,
    };
}

export function viewportAtScale(viewport: ViewportTransform, viewportSize: CanvasViewportSize, scale: number): ViewportTransform {
    const k = Math.min(8, Math.max(0.05, scale));
    const centerWorldX = (viewportSize.width / 2 - viewport.x) / viewport.k;
    const centerWorldY = (viewportSize.height / 2 - viewport.y) / viewport.k;
    return {
        x: viewportSize.width / 2 - centerWorldX * k,
        y: viewportSize.height / 2 - centerWorldY * k,
        k,
    };
}

export function interpolateViewport(from: ViewportTransform, to: ViewportTransform, progress: number): ViewportTransform {
    const t = 1 - Math.pow(1 - Math.min(1, Math.max(0, progress)), 3);
    return {
        x: from.x + (to.x - from.x) * t,
        y: from.y + (to.y - from.y) * t,
        k: from.k + (to.k - from.k) * t,
    };
}

/**
 * 导演跟拍镜头专用插值：在世界坐标中心与对数缩放空间做平滑 easeInOutCubic 过渡；
 * 跨区域远距离移动时叠加轻微抛物线拉远弧线（Fly-To Arc），让连线与节点拓扑自然掠过视野。
 */
export function interpolateViewportFlyTo(
    from: ViewportTransform,
    to: ViewportTransform,
    progress: number,
    viewportSize: CanvasViewportSize,
    options: { arc?: boolean } = {},
): ViewportTransform {
    const clamped = Math.min(1, Math.max(0, progress));
    if (clamped <= 0) return from;
    if (clamped >= 1) return to;

    const e = clamped < 0.5 ? 4 * clamped * clamped * clamped : 1 - Math.pow(-2 * clamped + 2, 3) / 2;
    const width = Math.max(1, viewportSize.width);
    const height = Math.max(1, viewportSize.height);
    const fromK = Math.max(0.05, from.k);
    const toK = Math.max(0.05, to.k);
    const fromCenterX = (width / 2 - from.x) / fromK;
    const fromCenterY = (height / 2 - from.y) / fromK;
    const toCenterX = (width / 2 - to.x) / toK;
    const toCenterY = (height / 2 - to.y) / toK;

    const cx = fromCenterX + (toCenterX - fromCenterX) * e;
    const cy = fromCenterY + (toCenterY - fromCenterY) * e;
    const logK = Math.log(fromK) + (Math.log(toK) - Math.log(fromK)) * e;
    let k = Math.exp(logK);

    if (options.arc) {
        const minK = Math.min(fromK, toK);
        const travelScreenPx = Math.hypot((toCenterX - fromCenterX) * minK, (toCenterY - fromCenterY) * minK);
        const thresholdPx = Math.min(width, height) * 0.36;
        if (travelScreenPx > thresholdPx) {
            const normalized = (travelScreenPx - thresholdPx) / Math.max(width, height);
            const dip = Math.min(0.36, normalized * 0.28);
            k = Math.max(0.05, k * Math.exp(-dip * Math.sin(Math.PI * e)));
        }
    }

    return {
        x: width / 2 - cx * k,
        y: height / 2 - cy * k,
        k,
    };
}

export const CANVAS_MAIN_DOCK_CLEARANCE = 80;
export const CANVAS_COMPACT_DOCK_CLEARANCE = 124;

export type NodePanelPositionOptions = {
    flipAboveOnOverlap?: boolean;
    aboveTopClearance?: number;
};

function constrainNodePanelPosition(
    left: number,
    top: number,
    viewportSize: { width: number; height: number },
    panelWidth: number,
    panelHeight: number,
    preferredTop: number,
    keepBelowNode = false,
    avoidBottomDock = false,
    options?: NodePanelPositionOptions,
) {
    const gap = 16;
    // Narrow canvas viewports wrap `.canvas-bottom-tools` into two rows (<= 920px).
    const bottomReserve = avoidBottomDock
        ? (viewportSize.width <= 920 ? CANVAS_COMPACT_DOCK_CLEARANCE : CANVAS_MAIN_DOCK_CLEARANCE)
        : 16;
    const maxLeft = Math.max(gap, viewportSize.width - panelWidth - gap);
    const maxTop = Math.max(gap, viewportSize.height - panelHeight - bottomReserve);
    const clampedLeft = Math.min(Math.max(left, gap), maxLeft);
    if (!keepBelowNode) {
        return {
            left: clampedLeft,
            top: Math.min(Math.max(top > maxTop ? preferredTop - panelHeight - gap : top, gap), maxTop),
            placement: "below" as const,
        };
    }
    if (!avoidBottomDock || top <= maxTop) {
        return { left: clampedLeft, top, placement: "below" as const };
    }
    const clampedBelowTop = Math.max(gap, Math.min(top, maxTop));
    if (options?.flipAboveOnOverlap) {
        const nodeBottom = top - gap;
        const nodeHeight = Math.max(0, nodeBottom - preferredTop);
        const visibleNodeAboveClamped = clampedBelowTop - preferredTop;
        // Tall 9:16 nodes can afford a minor bottom overlap, whereas compact or
        // status/error cards get their center action buttons hidden if the panel
        // is pushed up inside the card bounds.
        if (visibleNodeAboveClamped < Math.min(nodeHeight * 0.72, 220)) {
            const clearance = Math.max(0, options.aboveTopClearance ?? 0);
            const aboveWithClearance = preferredTop - clearance - panelHeight - gap;
            if (aboveWithClearance >= gap) {
                return { left: clampedLeft, top: aboveWithClearance, placement: "above" as const };
            }
            const aboveDirect = preferredTop - panelHeight - gap;
            if (aboveDirect >= gap) {
                return { left: clampedLeft, top: aboveDirect, placement: "above" as const };
            }
        }
    }
    return {
        left: clampedLeft,
        top: clampedBelowTop,
        placement: "below" as const,
    };
}

export function getAttachedNodePanelPosition(
    nodeElement: HTMLElement,
    container: HTMLElement,
    panelWidth: number,
    panelHeight: number,
    keepBelowNode = false,
    avoidBottomDock = false,
    options?: NodePanelPositionOptions,
) {
    const gap = 16;
    const nodeRect = nodeElement.getBoundingClientRect();
    const containerRect = container.getBoundingClientRect();
    const viewportSize = { width: container.clientWidth, height: container.clientHeight };
    const left = nodeRect.left - containerRect.left + nodeRect.width / 2 - panelWidth / 2;
    const preferredTop = nodeRect.top - containerRect.top;
    const top = nodeRect.bottom - containerRect.top + gap;
    return constrainNodePanelPosition(left, top, viewportSize, panelWidth, panelHeight, preferredTop, keepBelowNode, avoidBottomDock, options);
}

export function getNodePanelPosition(
    node: CanvasNodeData,
    viewport: ViewportTransform,
    viewportSize: { width: number; height: number },
    panelWidth: number,
    panelHeight: number,
    dragOffset?: Position | null,
    keepBelowNode = false,
    avoidBottomDock = false,
    options?: NodePanelPositionOptions,
) {
    const gap = 16;
    const offsetX = dragOffset?.x || 0;
    const offsetY = dragOffset?.y || 0;
    const nodeCenterX = viewport.x + (node.position.x + offsetX + node.width / 2) * viewport.k;
    const nodeTop = viewport.y + (node.position.y + offsetY) * viewport.k;
    const nodeBottom = viewport.y + (node.position.y + offsetY + node.height) * viewport.k;
    return constrainNodePanelPosition(nodeCenterX - panelWidth / 2, nodeBottom + gap, viewportSize, panelWidth, panelHeight, nodeTop, keepBelowNode, avoidBottomDock, options);
}
