import { isCanvasFolderNode, isFrameNode } from "@/lib/canvas/canvas-frame";
import { getNodeListLabel } from "@/lib/canvas/node-registry";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

export type CanvasOutlineGroupMode = "group" | "type";

export type CanvasOutlineItem = {
    node: CanvasNodeData;
    title: string;
    typeLabel: string;
    subtitle: string;
    batchChildren: CanvasNodeData[];
    depth: 0 | 1;
};

export type CanvasOutlineGroup = {
    id: string;
    label: string;
    kind: "frame" | "type" | "ungrouped";
    frameNode?: CanvasNodeData;
    items: CanvasOutlineItem[];
    totalCount: number;
};

function isOutlineImageType(type: CanvasNodeData["type"]) {
    return type === CanvasNodeType.Image || type === CanvasNodeType.Panorama || type === CanvasNodeType.ColorGrade || type === CanvasNodeType.Upscale || type === CanvasNodeType.Drawing;
}

const TYPE_GROUP_ORDER: Array<{ id: string; label: string; match: (type: CanvasNodeData["type"]) => boolean }> = [
    { id: "type:video", label: "视频", match: (type) => type === CanvasNodeType.Video },
    { id: "type:image", label: "图片", match: isOutlineImageType },
    { id: "type:audio", label: "音频", match: (type) => type === CanvasNodeType.Audio },
    { id: "type:script", label: "剧本与文本", match: (type) => type === CanvasNodeType.Script || type === CanvasNodeType.Text || type === CanvasNodeType.Markdown || type === CanvasNodeType.BatchTable },
    { id: "type:frame", label: "画框与分组", match: (type) => type === CanvasNodeType.Frame || type === CanvasNodeType.Workflow },
];

function outlineNodeTitle(node: CanvasNodeData) {
    return node.title?.trim() || getNodeListLabel(node.type);
}

function outlineNodeSubtitle(node: CanvasNodeData) {
    if (node.type === CanvasNodeType.Video || node.type === CanvasNodeType.Audio || isOutlineImageType(node.type)) return "";
    const parts: string[] = [];
    if (node.metadata?.chapterTitle) parts.push(node.metadata.chapterTitle);
    if (typeof node.metadata?.shotIndex === "number") parts.push(`镜 ${node.metadata.shotIndex}`);
    if (node.metadata?.versionLabel) parts.push(`版本 ${node.metadata.versionLabel}`);
    if (node.metadata?.vquality) parts.push(node.metadata.vquality);
    if (!parts.length) parts.push(getNodeListLabel(node.type));
    return parts.join(" · ");
}

function matchesOutlineQuery(node: CanvasNodeData, normalizedQuery: string) {
    if (!normalizedQuery) return true;
    const candidates = [
        node.title,
        getNodeListLabel(node.type),
        node.metadata?.chapterTitle,
        node.metadata?.versionLabel,
        node.metadata?.prompt,
        node.metadata?.vquality,
    ];
    return candidates.some((field) => typeof field === "string" && field.toLowerCase().includes(normalizedQuery));
}

function sortByReadingOrder(a: CanvasNodeData, b: CanvasNodeData) {
    const dy = a.position.y - b.position.y;
    if (Math.abs(dy) > 48) return dy;
    return a.position.x - b.position.x;
}

function buildBatchIndex(nodes: CanvasNodeData[]) {
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const childrenByRoot = new Map<string, CanvasNodeData[]>();
    const nestedChildIds = new Set<string>();
    for (const node of nodes) {
        const rootId = node.metadata?.batchRootId;
        if (!rootId || rootId === node.id || !byId.has(rootId)) continue;
        nestedChildIds.add(node.id);
        const list = childrenByRoot.get(rootId) || [];
        list.push(node);
        childrenByRoot.set(rootId, list);
    }
    for (const list of childrenByRoot.values()) list.sort(sortByReadingOrder);
    return { childrenByRoot, nestedChildIds };
}

function makeOutlineItem(
    node: CanvasNodeData,
    childrenByRoot: Map<string, CanvasNodeData[]>,
    depth: 0 | 1,
): CanvasOutlineItem {
    return {
        node,
        title: outlineNodeTitle(node),
        typeLabel: getNodeListLabel(node.type),
        subtitle: outlineNodeSubtitle(node),
        batchChildren: childrenByRoot.get(node.id) || [],
        depth,
    };
}

function itemMatchesQuery(item: CanvasOutlineItem, normalizedQuery: string) {
    if (!normalizedQuery) return true;
    if (matchesOutlineQuery(item.node, normalizedQuery)) return true;
    return item.batchChildren.some((child) => matchesOutlineQuery(child, normalizedQuery));
}

export function buildCanvasNodeOutlineGroups(
    nodes: CanvasNodeData[],
    options: { mode: CanvasOutlineGroupMode; query?: string },
): CanvasOutlineGroup[] {
    const normalizedQuery = (options.query || "").trim().toLowerCase();
    const { childrenByRoot, nestedChildIds } = buildBatchIndex(nodes);
    const primaryNodes = nodes.filter((node) => !nestedChildIds.has(node.id));

    if (options.mode === "type") {
        const buckets = new Map<string, { label: string; nodes: CanvasNodeData[] }>();
        for (const spec of TYPE_GROUP_ORDER) buckets.set(spec.id, { label: spec.label, nodes: [] });
        buckets.set("type:other", { label: "其他节点", nodes: [] });

        for (const node of primaryNodes) {
            const matched = TYPE_GROUP_ORDER.find((spec) => spec.match(node.type));
            const bucketId = matched ? matched.id : "type:other";
            buckets.get(bucketId)!.nodes.push(node);
        }

        const groups: CanvasOutlineGroup[] = [];
        for (const [id, bucket] of buckets) {
            const items = bucket.nodes
                .sort(sortByReadingOrder)
                .map((node) => makeOutlineItem(node, childrenByRoot, 0))
                .filter((item) => itemMatchesQuery(item, normalizedQuery));
            if (!items.length) continue;
            groups.push({ id, label: bucket.label, kind: "type", items, totalCount: items.length });
        }
        return groups;
    }

    const frames = primaryNodes
        .filter((node) => isFrameNode(node) || isCanvasFolderNode(node))
        .sort(sortByReadingOrder);
    const frameIds = new Set(frames.map((frame) => frame.id));
    const childrenByFrame = new Map<string, CanvasNodeData[]>();
    const ungrouped: CanvasNodeData[] = [];

    for (const node of primaryNodes) {
        if (frameIds.has(node.id)) continue;
        if (node.parentId && frameIds.has(node.parentId)) {
            const list = childrenByFrame.get(node.parentId) || [];
            list.push(node);
            childrenByFrame.set(node.parentId, list);
        } else {
            ungrouped.push(node);
        }
    }

    const groups: CanvasOutlineGroup[] = [];
    for (const frame of frames) {
        const frameMatches = !normalizedQuery || matchesOutlineQuery(frame, normalizedQuery);
        const childItems = (childrenByFrame.get(frame.id) || [])
            .sort(sortByReadingOrder)
            .map((node) => makeOutlineItem(node, childrenByRoot, 1))
            .filter((item) => frameMatches || itemMatchesQuery(item, normalizedQuery));
        if (!frameMatches && !childItems.length) continue;
        groups.push({
            id: `frame:${frame.id}`,
            label: outlineNodeTitle(frame),
            kind: "frame",
            frameNode: frame,
            items: childItems,
            totalCount: childItems.length,
        });
    }

    if (ungrouped.length) {
        const ungroupedItems = ungrouped
            .sort(sortByReadingOrder)
            .map((node) => makeOutlineItem(node, childrenByRoot, 0))
            .filter((item) => itemMatchesQuery(item, normalizedQuery));
        if (ungroupedItems.length) {
            groups.push({
                id: "ungrouped",
                label: frames.length ? "画布散落节点" : "画布节点",
                kind: "ungrouped",
                items: ungroupedItems,
                totalCount: ungroupedItems.length,
            });
        }
    }

    return groups;
}
