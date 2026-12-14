import type { CanvasImageHistoryItem, CanvasNodeData, CanvasNodeMetadata } from "@/types/canvas";
import { resolveCanvasImageBatchPreview } from "@/lib/canvas/canvas-batch-preview";
import { CanvasImageViewerModal } from "./image-viewer/canvas-image-viewer-modal";

type CanvasImagePreviewProps = {
    src: string;
    alt?: string;
    node?: CanvasNodeData | null;
    batchNodes?: CanvasNodeData[];
    projectId?: string;
    readOnly?: boolean;
    onClose: () => void;
    onSelectPrimary?: (nodeId: string, item: CanvasImageHistoryItem) => Promise<boolean> | boolean | void;
    onSetBatchPrimary?: (childNode: CanvasNodeData) => void;
    onRemoveHistoryItem?: (nodeId: string, itemId: string, discoveredItems?: CanvasImageHistoryItem[]) => void;
    onSyncDiscoveredHistory?: (nodeId: string, discoveredItems: CanvasImageHistoryItem[]) => void;
    onApplyParameters?: (nodeId: string, patch: Partial<CanvasNodeMetadata>) => void;
    onOpenNodeInfo?: (nodeId: string) => void;
};

export function CanvasImagePreview({
    src,
    alt = "图片",
    node,
    batchNodes,
    projectId,
    readOnly,
    onClose,
    onSelectPrimary,
    onSetBatchPrimary,
    onRemoveHistoryItem,
    onSyncDiscoveredHistory,
    onApplyParameters,
    onOpenNodeInfo,
}: CanvasImagePreviewProps) {
    const hasBatchPreview = Boolean(resolveCanvasImageBatchPreview(node, batchNodes));
    if (!src && !node?.metadata?.storageKey && !node?.metadata?.imageHistory?.length && !hasBatchPreview) return null;

    return (
        <CanvasImageViewerModal
            open
            src={src}
            alt={alt}
            node={node}
            batchNodes={batchNodes}
            projectId={projectId}
            readOnly={readOnly}
            onClose={onClose}
            onSelectPrimary={onSelectPrimary}
            onSetBatchPrimary={onSetBatchPrimary}
            onRemoveHistoryItem={onRemoveHistoryItem}
            onSyncDiscoveredHistory={onSyncDiscoveredHistory}
            onApplyParameters={onApplyParameters}
            onOpenNodeInfo={onOpenNodeInfo}
        />
    );
}
