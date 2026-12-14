import { buildImageHistoryItemFromMetadata, resolveCanvasNodeImageHistory } from "@/lib/canvas/canvas-image-history";
import { CanvasNodeType, type CanvasImageHistoryItem, type CanvasNodeData } from "@/types/canvas";

export type CanvasImageBatchPreviewItem = CanvasImageHistoryItem & {
    nodeId: string;
    node: CanvasNodeData;
};

export type CanvasImageBatchPreview = {
    rootNode: CanvasNodeData;
    items: CanvasImageBatchPreviewItem[];
    primaryNodeId?: string;
    initialItemId: string;
};

export function hasCanvasImagePreviewMedia(node: CanvasNodeData | null | undefined): boolean {
    if (!node || node.type !== CanvasNodeType.Image) return false;
    return Boolean(node.metadata?.content || node.metadata?.storageKey || node.metadata?.previewContent);
}

function toBatchPreviewItem(child: CanvasNodeData, rootNode: CanvasNodeData): CanvasImageBatchPreviewItem | null {
    if (!hasCanvasImagePreviewMedia(child)) return null;
    const base = buildImageHistoryItemFromMetadata(child.metadata);
    const storageKey = base?.storageKey || child.metadata?.storageKey?.trim() || undefined;
    const content = base?.content || child.metadata?.content || child.metadata?.previewContent || undefined;
    if (!storageKey && !content) return null;

    const model = base?.model || child.metadata?.model?.trim() || rootNode.metadata?.model?.trim() || undefined;
    const size = base?.size || child.metadata?.size?.trim() || rootNode.metadata?.size?.trim() || undefined;
    const quality = base?.quality || child.metadata?.quality?.trim() || rootNode.metadata?.quality?.trim() || undefined;
    const prompt = base?.prompt || child.metadata?.prompt?.trim() || rootNode.metadata?.prompt?.trim() || undefined;
    const createdAt = base?.createdAt
        || (child.metadata?.taskCompletedAt || child.metadata?.taskCreatedAt || rootNode.metadata?.taskCompletedAt || rootNode.metadata?.taskCreatedAt)?.trim()
        || undefined;

    return {
        ...base,
        id: `batch:${child.id}`,
        nodeId: child.id,
        node: child,
        ...(storageKey ? { storageKey } : {}),
        ...(content ? { content } : {}),
        ...(model ? { model } : {}),
        ...(size ? { size } : {}),
        ...(quality ? { quality } : {}),
        ...(prompt ? { prompt } : {}),
        ...(createdAt ? { createdAt } : {}),
    };
}

function collectBatchChildren(rootNode: CanvasNodeData, allNodes: readonly CanvasNodeData[]): CanvasNodeData[] {
    const byId = new Map(allNodes.map((item) => [item.id, item]));
    const ordered: CanvasNodeData[] = [];
    const seen = new Set<string>();

    for (const childId of rootNode.metadata?.batchChildIds || []) {
        if (seen.has(childId)) continue;
        const candidate = byId.get(childId);
        if (candidate && candidate.type === CanvasNodeType.Image && candidate.metadata?.batchRootId === rootNode.id) {
            seen.add(childId);
            ordered.push(candidate);
        }
    }

    for (const candidate of allNodes) {
        if (seen.has(candidate.id)) continue;
        if (candidate.type === CanvasNodeType.Image && candidate.metadata?.batchRootId === rootNode.id) {
            seen.add(candidate.id);
            ordered.push(candidate);
        }
    }

    return ordered;
}

/**
 * Resolves the multi-image batch gallery when opening fullscreen preview on either
 * a batch root node or a batch child node (unless that child has its own multi-version
 * in-place regeneration history).
 */
export function resolveCanvasImageBatchPreview(
    node: CanvasNodeData | null | undefined,
    allNodes: readonly CanvasNodeData[] | undefined,
): CanvasImageBatchPreview | null {
    if (!node || node.type !== CanvasNodeType.Image || !allNodes?.length) return null;

    let rootNode: CanvasNodeData | undefined;
    if (node.metadata?.isBatchRoot) {
        rootNode = node;
    } else if (node.metadata?.batchRootId) {
        if (resolveCanvasNodeImageHistory(node).length > 1) return null;
        rootNode = allNodes.find(
            (candidate) => candidate.id === node.metadata?.batchRootId && candidate.type === CanvasNodeType.Image,
        );
    }
    if (!rootNode) return null;

    const children = collectBatchChildren(rootNode, allNodes);
    const items = children
        .map((child) => toBatchPreviewItem(child, rootNode))
        .filter((item): item is CanvasImageBatchPreviewItem => Boolean(item));
    if (!items.length) return null;
    if (node.id !== rootNode.id && items.length < 2) return null;

    const rootStorageKey = rootNode.metadata?.storageKey?.trim();
    const rootContent = rootNode.metadata?.content?.trim();
    const primaryItem = items.find((item) => item.nodeId === rootNode.metadata?.primaryImageId)
        || (rootStorageKey ? items.find((item) => item.storageKey === rootStorageKey) : undefined)
        || (rootContent ? items.find((item) => item.content === rootContent) : undefined)
        || items[0]!;

    const initialItem = node.id !== rootNode.id
        ? (items.find((item) => item.nodeId === node.id) || primaryItem)
        : primaryItem;

    return {
        rootNode,
        items,
        primaryNodeId: primaryItem.nodeId,
        initialItemId: initialItem.id,
    };
}
