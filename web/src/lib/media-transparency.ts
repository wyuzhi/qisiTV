import type { Asset } from "@/stores/use-asset-store";
import { CanvasNodeType, type CanvasImageHistoryItem, type CanvasNodeData } from "@/types/canvas";

const TRANSPARENT_IMAGE_MIME_RE = /^image\/(png|webp|svg\+xml|gif|avif)$/i;
const TRANSPARENT_DATA_URL_RE = /^data:image\/(png|webp|svg\+xml|gif|avif)[;,]/i;
const TRANSPARENT_PATH_EXT_RE = /\.(png|webp|svg|gif|avif)(?:$|[?#])/i;

export type ImageTransparencyInput = {
    mimeType?: string | null;
    url?: string | null;
    imageLayer?: Record<string, unknown> | null;
    transparentBackground?: string | boolean | null;
};

function normalizeLayerBackground(imageLayer?: Record<string, unknown> | null): "transparent" | "opaque" | "" {
    if (!imageLayer || typeof imageLayer !== "object") return "";
    const raw = typeof imageLayer.background === "string" ? imageLayer.background.trim().toLowerCase() : "";
    if (raw === "transparent" || raw === "opaque") return raw;
    return "";
}

/**
 * 判断图片资产或画布节点是否可能携带透明通道，从而需要显示棋盘格衬底。
 * 显式标注 `imageLayer.background === "opaque"`（如分层拆图的底图背景层）返回 false，
 * 避免给纯不透明底图增加多余视觉干扰。
 */
export function imageSupportsTransparency(input: ImageTransparencyInput): boolean {
    const layerBackground = normalizeLayerBackground(input.imageLayer);
    if (layerBackground === "opaque") return false;
    if (layerBackground === "transparent") return true;
    if (input.transparentBackground === true || input.transparentBackground === "true") return true;

    const mime = typeof input.mimeType === "string" ? input.mimeType.split(";", 1)[0]!.trim() : "";
    if (mime) return TRANSPARENT_IMAGE_MIME_RE.test(mime);

    const url = typeof input.url === "string" ? input.url.trim() : "";
    if (!url) return false;
    return TRANSPARENT_DATA_URL_RE.test(url) || TRANSPARENT_PATH_EXT_RE.test(url);
}

export function canvasNodeSupportsTransparency(node?: CanvasNodeData | null): boolean {
    if (!node || node.type !== CanvasNodeType.Image) return false;
    return imageSupportsTransparency({
        mimeType: node.metadata?.mimeType,
        url: node.metadata?.content || node.metadata?.previewContent,
        imageLayer: node.metadata?.imageLayer,
        transparentBackground: node.metadata?.transparentBackground,
    });
}

/**
 * 显式透明图层 / 透明底生成结果在极小缩略图容器内使用 contain 居中展示，
 * 避免宽幅文字或孤立前景元素被 cover 裁掉首尾。
 */
export function canvasNodeIsTransparentLayer(node?: CanvasNodeData | null): boolean {
    if (!node || node.type !== CanvasNodeType.Image) return false;
    if (normalizeLayerBackground(node.metadata?.imageLayer) === "transparent") return true;
    return node.metadata?.transparentBackground === "true";
}

export function imageHistoryItemSupportsTransparency(
    item?: CanvasImageHistoryItem | null,
    node?: CanvasNodeData | null,
    supplementedMimeType?: string | null,
    isActiveNodeItem = false,
): boolean {
    if (!item) return false;
    return imageSupportsTransparency({
        mimeType: supplementedMimeType || item.mimeType || (isActiveNodeItem ? node?.metadata?.mimeType : undefined),
        url: item.content,
        imageLayer: isActiveNodeItem ? node?.metadata?.imageLayer : undefined,
        transparentBackground: isActiveNodeItem ? node?.metadata?.transparentBackground : undefined,
    });
}

export function assetSupportsTransparency(asset?: Asset | null): boolean {
    if (!asset || asset.kind !== "image") return false;
    const rawMeta = asset.metadata as Record<string, unknown> | undefined;
    const imageLayer = rawMeta?.imageLayer && typeof rawMeta.imageLayer === "object"
        ? (rawMeta.imageLayer as Record<string, unknown>)
        : undefined;
    const transparentBackground = rawMeta?.transparentBackground as string | boolean | undefined;
    return imageSupportsTransparency({
        mimeType: asset.data.mimeType,
        url: asset.coverUrl || asset.data.dataUrl,
        imageLayer,
        transparentBackground,
    });
}

export function formatImageLayerSummary(imageLayer?: Record<string, unknown> | null): string {
    if (!imageLayer || typeof imageLayer !== "object") return "";
    const parts: string[] = [];
    const zIndex = typeof imageLayer.z_index === "number" && Number.isFinite(imageLayer.z_index)
        ? imageLayer.z_index
        : typeof imageLayer.imageIndex === "number" && Number.isFinite(imageLayer.imageIndex)
            ? imageLayer.imageIndex
            : null;
    if (zIndex !== null) {
        parts.push(zIndex === 0 ? "第 0 层（底图）" : `第 ${zIndex} 层`);
    }
    const bg = normalizeLayerBackground(imageLayer);
    if (bg === "transparent") parts.push("透明背景");
    else if (bg === "opaque") parts.push("不透明背景");
    return parts.join(" · ");
}
