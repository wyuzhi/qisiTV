import { clearInPlaceMediaOutputMetadata } from "@/lib/canvas/canvas-project-generation";
import { resourceFileUrl, resourceIdFromStorageKey } from "@/services/api/resources";
import type { CanvasNodeData, CanvasNodeMetadata } from "@/types/canvas";
import type { ReferenceAudio, ReferenceVideo } from "@/types/media";

export const DERIVED_AUDIO_CARD_SIZE = { width: 320, height: 120 } as const;

export function mapCanvasNodeById(
    nodes: CanvasNodeData[],
    nodeId: string,
    updater: (node: CanvasNodeData) => CanvasNodeData,
): CanvasNodeData[] {
    return nodes.map((item) => (item.id === nodeId ? updater(item) : item));
}

export function applyReuseLoadingMetadata(
    metadata: CanvasNodeMetadata | undefined,
    opts: {
        clearPreviousOutput: boolean;
        clientOperationId: string;
        model: string;
        extra?: Partial<CanvasNodeMetadata>;
    },
): CanvasNodeMetadata {
    const base = opts.clearPreviousOutput ? clearInPlaceMediaOutputMetadata(metadata) : { ...metadata };
    return {
        ...base,
        status: "loading",
        errorDetails: undefined,
        generationSubmissionState: "submitting",
        taskClientOperationId: opts.clientOperationId,
        model: opts.model,
        ...opts.extra,
    };
}

export function nextDerivedNodePosition(
    nodes: readonly CanvasNodeData[],
    sourceNode: CanvasNodeData,
    width: number,
    height: number,
    gapY = 28,
): { x: number; y: number } {
    const x = sourceNode.position.x + sourceNode.width + 96;
    let y = sourceNode.position.y;
    for (let pass = 0; pass < 32; pass++) {
        const blocker = nodes.find(
            (n) =>
                n.position.x < x + width &&
                n.position.x + n.width > x &&
                n.position.y < y + height &&
                n.position.y + n.height > y,
        );
        if (!blocker) break;
        y = blocker.position.y + blocker.height + gapY;
    }
    return { x, y };
}

export function audioReferenceFromNode(node: CanvasNodeData): ReferenceAudio {
    const storageKey = node.metadata?.storageKey?.trim() || "";
    const content = node.metadata?.content?.trim() || "";
    const url = content || (resourceIdFromStorageKey(storageKey) ? resourceFileUrl(resourceIdFromStorageKey(storageKey)!) : "");
    return {
        id: node.id,
        sourceNodeId: node.id,
        name: node.title || "音频",
        type: node.metadata?.mimeType || "audio/mpeg",
        url,
        storageKey: storageKey || undefined,
        durationMs: node.metadata?.durationMs,
    };
}

export function videoReferenceFromNode(node: CanvasNodeData): ReferenceVideo {
    const storageKey = node.metadata?.storageKey?.trim() || "";
    const content = node.metadata?.content?.trim() || "";
    const url = content || (resourceIdFromStorageKey(storageKey) ? resourceFileUrl(resourceIdFromStorageKey(storageKey)!) : "");
    return {
        id: node.id,
        name: node.title || "视频",
        type: node.metadata?.mimeType || "video/mp4",
        url,
        storageKey: storageKey || undefined,
        durationMs: node.metadata?.durationMs,
        width: node.metadata?.naturalWidth,
        height: node.metadata?.naturalHeight,
    };
}
