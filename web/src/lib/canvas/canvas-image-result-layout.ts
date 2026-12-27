import type { CanvasNodeData, ViewportTransform } from "@/types/canvas";
import { findAvailableGenerationGroupPosition } from "./canvas-generation-layout";
import { getCanvasNodesBounds, viewportForBounds, type CanvasViewportSize } from "./canvas-viewport";

// 以整组图片的边界找空位。只平移新节点，保留宫格内的间距和原图位置。
export function placeImageResults(source: CanvasNodeData, existing: CanvasNodeData[], images: CanvasNodeData[]) {
    const bounds = getCanvasNodesBounds(images);
    if (!bounds) return [];
    const preferred = { x: source.position.x + source.width + 96, y: source.position.y };
    const offset = findAvailableGenerationGroupPosition(existing, preferred, {
        width: bounds.right - bounds.left,
        height: bounds.bottom - bounds.top,
    });
    return images.map((image) => ({
        ...image,
        position: {
            x: offset.x + (image.position.x - bounds.left),
            y: offset.y + (image.position.y - bounds.top),
        },
    }));
}

export function imageResultView(source: CanvasNodeData, images: CanvasNodeData[], size: CanvasViewportSize, view: ViewportTransform) {
    const bounds = getCanvasNodesBounds(images);
    if (!bounds || size.width <= 0 || size.height <= 0) return null;
    const margin = Math.min(56, size.width * 0.08, size.height * 0.1);
    if (bounds.left * view.k + view.x >= margin && bounds.right * view.k + view.x <= size.width - margin
        && bounds.top * view.k + view.y >= margin && bounds.bottom * view.k + view.y <= size.height - margin) return null;

    // 保持用户的缩放上限。窗口太窄或结果离原图很远时，优先看清新图。
    const options = { padding: 80, maxScale: Math.min(1, view.k), durationMs: 280 };
    const together = [source, ...images];
    const combined = getCanvasNodesBounds(together)!;
    const separateScale = viewportForBounds(bounds, size, options).k;
    const togetherScale = viewportForBounds(combined, size, options).k;
    const targets = togetherScale >= separateScale * 0.7 ? together : images;
    return { nodeIds: targets.map((image) => image.id), options };
}
