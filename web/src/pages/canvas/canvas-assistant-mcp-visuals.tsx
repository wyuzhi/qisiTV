import { Eye } from "lucide-react";
import { useState } from "react";

import { AppModal } from "@/components/ui/product/app-modal";
import type {
    AgentToolCall,
    AssistantToolPreviewImage,
    AssistantToolVisualItem,
} from "@/services/api/agent-assistant";
import { assistantActionLabel } from "./canvas-assistant-copy";

const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;

type PreviewTile = {
    key: string;
    tool: string;
    actionLabel: string;
    sourceLabel: string;
    ms?: number;
    image: AssistantToolPreviewImage;
};

function sanitizePreviewImages(images: AssistantToolPreviewImage[] | undefined): AssistantToolPreviewImage[] {
    if (!Array.isArray(images)) return [];
    return images.filter((img) => img && typeof img.dataUrl === "string" && SAFE_DATA_IMAGE_RE.test(img.dataUrl));
}

function formatToolSourceLabel(tool: string, label?: string): string {
    const raw = (label || "").trim();
    if (raw && raw !== tool) return raw;
    if (tool.startsWith("mcp__")) {
        const rest = tool.slice(5);
        const sep = rest.indexOf("__");
        if (sep > 0) return `${rest.slice(0, sep)} / ${rest.slice(sep + 2)}`;
    }
    return tool;
}

export function extractToolVisualTiles(
    calls?: readonly AgentToolCall[] | null,
    liveItems?: readonly AssistantToolVisualItem[] | null,
): PreviewTile[] {
    const tiles: PreviewTile[] = [];
    const items: Array<{ toolCallId?: string; tool: string; label?: string; ms?: number; isError?: boolean; previewImages?: AssistantToolPreviewImage[] }> =
        liveItems && liveItems.length > 0 ? [...liveItems] : [...(calls || [])];
    for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
        const item = items[itemIndex];
        if (!item || item.isError === true) continue;
        const safeImages = sanitizePreviewImages(item.previewImages);
        if (safeImages.length === 0) continue;
        const actionLabel = assistantActionLabel(item.tool);
        const sourceLabel = formatToolSourceLabel(item.tool, item.label);
        for (let imgIndex = 0; imgIndex < safeImages.length; imgIndex += 1) {
            tiles.push({
                key: `${item.toolCallId || item.tool}:${itemIndex}:${imgIndex}`,
                tool: item.tool,
                actionLabel,
                sourceLabel,
                ms: item.ms,
                image: safeImages[imgIndex],
            });
        }
    }
    return tiles;
}

export function CanvasAssistantMcpVisuals({
    calls,
    liveItems,
}: {
    calls?: readonly AgentToolCall[] | null;
    liveItems?: readonly AssistantToolVisualItem[] | null;
}) {
    const [zoomed, setZoomed] = useState<PreviewTile | null>(null);
    const tiles = extractToolVisualTiles(calls, liveItems);
    if (tiles.length === 0) return null;

    return (
        <div className="canvas-assistant-card canvas-assistant-mcp-visuals" role="region" aria-label="外部软件画面记录">
            <div className="canvas-assistant-mcp-visuals-head">
                <strong>外部软件画面</strong>
                <span className="canvas-assistant-meta">已捕捉 {tiles.length} 帧</span>
            </div>
            <div className="canvas-assistant-mcp-visuals-grid">
                {tiles.map((tile) => (
                    <button
                        key={tile.key}
                        type="button"
                        className="canvas-assistant-mcp-visual-tile"
                        onClick={() => setZoomed(tile)}
                        title={`查看大图 · ${tile.actionLabel}（${tile.sourceLabel}）`}
                    >
                        <div className="canvas-assistant-mcp-visual-thumb">
                            <img
                                src={tile.image.dataUrl}
                                alt={`${tile.actionLabel}画面预览`}
                                loading="lazy"
                            />
                            <span className="canvas-assistant-mcp-visual-zoom" aria-hidden="true">
                                <Eye size={13} />
                            </span>
                        </div>
                        <span className="canvas-assistant-mcp-visual-caption">
                            <span className="canvas-assistant-mcp-visual-action">{tile.actionLabel}</span>
                            <span className="canvas-assistant-meta">{tile.sourceLabel}</span>
                        </span>
                    </button>
                ))}
            </div>
            <AppModal
                open={Boolean(zoomed)}
                onCancel={() => setZoomed(null)}
                footer={null}
                width={760}
                title={zoomed ? `${zoomed.actionLabel} · ${zoomed.sourceLabel}` : "外部软件画面"}
                destroyOnHidden
            >
                {zoomed ? (
                    <div className="canvas-assistant-mcp-visual-modal">
                        <img src={zoomed.image.dataUrl} alt={`${zoomed.actionLabel}放大预览`} />
                    </div>
                ) : null}
            </AppModal>
        </div>
    );
}
