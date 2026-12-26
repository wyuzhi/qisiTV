import { nanoid } from "nanoid";

import { writeCanvasNodePrompt } from "@/lib/canvas/canvas-node-prompt";
import { buildCanvasNodeMentionReferenceMap, getGenerationResourceNodes, replaceCanvasReferenceMentions } from "@/lib/canvas/canvas-resource-references";
import { getNodeInputKind } from "@/lib/canvas/node-registry";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData } from "@/types/canvas";

export type CanvasReferenceReplaceTarget = {
    id: string;
    nodeId?: string;
    label?: string;
    title?: string;
};

export type CanvasReferenceReplaceResult = {
    nodes: CanvasNodeData[];
    connections: CanvasConnection[];
    /** 成功时给用户看的一句说明；没换成功则为空。 */
    notice: string | null;
};

export type ReplacedReferenceTargetMeta = {
    nextNodeId: string;
    isImage: boolean;
    isVideo?: boolean;
    isMediaOrCharacter: boolean;
};

/** Migrate explicit video frame / reference-order / shot asset metadata when a connected node is replaced or removed (`replacement = null`). */
export function migrateCanvasNodeReferenceMetadata(
    metadata: CanvasNodeData["metadata"] | undefined,
    oldNodeId: string | undefined,
    replacement: ReplacedReferenceTargetMeta | null,
    includeShotAssets: boolean,
): CanvasNodeData["metadata"] | undefined {
    if (!oldNodeId || !metadata) return metadata;
    const patch: Partial<NonNullable<CanvasNodeData["metadata"]>> = {};
    let changed = false;
    const remapOrDrop = (ids: string[] | undefined, keepReplacement: boolean): string[] | undefined => {
        if (!Array.isArray(ids) || !ids.includes(oldNodeId)) return undefined;
        changed = true;
        if (!replacement || !keepReplacement) return ids.filter((id) => id !== oldNodeId);
        const deduped = new Set<string>();
        for (const id of ids) deduped.add(id === oldNodeId ? replacement.nextNodeId : id);
        return [...deduped];
    };
    if (metadata.videoStartFrameNodeId === oldNodeId) {
        patch.videoStartFrameNodeId = replacement?.isImage ? replacement.nextNodeId : undefined;
        changed = true;
    }
    if (metadata.videoEndFrameNodeId === oldNodeId) {
        patch.videoEndFrameNodeId = replacement?.isImage ? replacement.nextNodeId : undefined;
        changed = true;
    }
    if (metadata.videoMiddleFrameNodeId === oldNodeId) {
        patch.videoMiddleFrameNodeId = replacement?.isImage ? replacement.nextNodeId : undefined;
        if (!replacement?.isImage) patch.videoMiddleFrameTime = undefined;
        changed = true;
    }
    const linked = remapOrDrop(metadata.referenceNodeIds, Boolean(replacement?.isMediaOrCharacter));
    if (linked) patch.referenceNodeIds = linked.length ? linked : undefined;
    const nextOrder = remapOrDrop(metadata.videoReferenceOrder, Boolean(replacement?.isMediaOrCharacter));
    if (nextOrder) patch.videoReferenceOrder = nextOrder;
    const nextAudioOnly = remapOrDrop(metadata.videoAudioOnlyNodeIds, Boolean(replacement?.isVideo));
    if (nextAudioOnly) patch.videoAudioOnlyNodeIds = nextAudioOnly.length > 0 ? nextAudioOnly : undefined;
    if (includeShotAssets && metadata.workflowKind === "shot") {
        const nextShotAssets = remapOrDrop(metadata.referenceAssetNodeIds, Boolean(replacement?.isMediaOrCharacter));
        if (nextShotAssets) patch.referenceAssetNodeIds = nextShotAssets;
    }
    return changed ? { ...metadata, ...patch } : metadata;
}

function hasReferenceMetadataToClean(metadata: CanvasNodeData["metadata"] | undefined): boolean {
    if (!metadata) return false;
    return Boolean(
        metadata.videoEditOperation === "image_to_video"
        || metadata.videoStartFrameNodeId
        || metadata.videoEndFrameNodeId
        || metadata.videoMiddleFrameNodeId
        || metadata.referenceNodeIds?.length
        || metadata.videoReferenceOrder?.length
        || metadata.videoAudioOnlyNodeIds?.length
        || (metadata.workflowKind === "shot" && metadata.referenceAssetNodeIds?.length),
    );
}

function hasConnectedImageUpstream(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[]): boolean {
    const nodesById = new Map(nodes.map((item) => [item.id, item]));
    const queue: string[] = [];
    for (const connection of connections) {
        if (connection.toNodeId === nodeId) {
            queue.push(connection.fromNodeId);
        } else if (connection.fromNodeId === nodeId && nodesById.get(connection.toNodeId)?.type === CanvasNodeType.Config) {
            queue.push(connection.toNodeId);
        }
    }
    const visited = new Set<string>([nodeId]);
    while (queue.length) {
        const currentId = queue.shift()!;
        if (visited.has(currentId)) continue;
        visited.add(currentId);
        const current = nodesById.get(currentId);
        if (!current) continue;
        if (getNodeInputKind(current.type) === "image" || current.type === CanvasNodeType.ColorGrade) return true;
        if (current.type === CanvasNodeType.Config) {
            for (const connection of connections) {
                if (connection.toNodeId === current.id && !visited.has(connection.fromNodeId)) {
                    queue.push(connection.fromNodeId);
                }
            }
        }
    }
    return false;
}

/**
 * Clean up stale explicit video frame / reference-order / shot-asset bindings on target nodes
 * whenever connections (or source/Config nodes) are deleted. Compares previous vs next
 * `getGenerationResourceNodes` using `previousNodes` so direct edges, `Image -> Config`,
 * `Video -> Config`, and `Config` node deletion are all cleaned uniformly via
 * `migrateCanvasNodeReferenceMetadata`.
 */
export function cleanupRemovedConnectionsReferenceMetadata(
    nodes: CanvasNodeData[],
    previousConnections: readonly CanvasConnection[],
    nextConnections: readonly CanvasConnection[],
    removedNodeIds?: ReadonlySet<string>,
    previousNodes: readonly CanvasNodeData[] = nodes,
): CanvasNodeData[] {
    const remainingPairs = new Set(nextConnections.map((edge) => `${edge.fromNodeId}\0${edge.toNodeId}`));
    const removedDirectSourcesByTarget = new Map<string, Set<string>>();
    for (const edge of previousConnections) {
        if (remainingPairs.has(`${edge.fromNodeId}\0${edge.toNodeId}`)) continue;
        let sources = removedDirectSourcesByTarget.get(edge.toNodeId);
        if (!sources) {
            sources = new Set<string>();
            removedDirectSourcesByTarget.set(edge.toNodeId, sources);
        }
        sources.add(edge.fromNodeId);
    }
    const prevNodeList = previousNodes as CanvasNodeData[];
    const prevConnList = previousConnections as CanvasConnection[];
    const nextConnList = nextConnections as CanvasConnection[];
    let changed = false;
    const nextNodes = nodes.map((node) => {
        if (!hasReferenceMetadataToClean(node.metadata)) return node;
        const prevResourceIds = new Set(getGenerationResourceNodes(node.id, prevNodeList, prevConnList).map((item) => item.id));
        const nextResourceIds = new Set(getGenerationResourceNodes(node.id, nodes, nextConnList).map((item) => item.id));
        const sourcesToClean = new Set<string>();
        for (const id of prevResourceIds) {
            if (!nextResourceIds.has(id)) sourcesToClean.add(id);
        }
        const directRemoved = removedDirectSourcesByTarget.get(node.id);
        if (directRemoved) {
            for (const id of directRemoved) {
                if (!nextResourceIds.has(id)) sourcesToClean.add(id);
            }
        }
        if (removedNodeIds) {
            for (const removedId of removedNodeIds) {
                if (!nextResourceIds.has(removedId)) sourcesToClean.add(removedId);
            }
        }
        let metadata = node.metadata;
        for (const sourceId of sourcesToClean) {
            const migrated = migrateCanvasNodeReferenceMetadata(metadata, sourceId, null, true);
            if (migrated !== metadata) metadata = migrated;
        }
        // 当用户断开最后一条上游图片连线（或删掉最后一张上游图片/Config）时，清掉残留的 image_to_video，
        // 否则视频节点失去首尾帧切换入口后会被永久锁死，无法切回文生视频。
        if (
            node.type === CanvasNodeType.Video
            && metadata?.videoEditOperation === "image_to_video"
            && hasConnectedImageUpstream(node.id, prevNodeList, prevConnList)
            && !hasConnectedImageUpstream(node.id, nodes, nextConnList)
        ) {
            metadata = { ...metadata, videoEditOperation: undefined };
        }
        if (metadata === node.metadata) return node;
        changed = true;
        return { ...node, metadata };
    });
    return changed ? nextNodes : nodes;
}

/**
 * 把目标节点上的一张参考图换成另一张已经在画布上的图：改连线，并同步提示词里的 @ 引用与视频关键帧/分镜引用绑定。
 * 来源不存在、或来源就是原来那张时，原样返回。
 */
export function replaceCanvasNodeReference(
    nodes: CanvasNodeData[],
    connections: CanvasConnection[],
    targetNodeId: string,
    oldReference: CanvasReferenceReplaceTarget,
    sourceNodeId: string,
    createId: () => string = () => nanoid(),
): CanvasReferenceReplaceResult {
    const unchanged = { nodes, connections, notice: null };
    const sourceNode = nodes.find((node) => node.id === sourceNodeId);
    if (!sourceNode || sourceNode.id === oldReference.nodeId) return unchanged;

    const configNodeId = connections.find((connection) => connection.fromNodeId === targetNodeId && nodes.find((node) => node.id === connection.toNodeId)?.type === CanvasNodeType.Config)?.toNodeId;
    const receiverId = configNodeId || targetNodeId;

    let rewired = false;
    const nextConnections = connections.map((connection) => {
        if (!rewired && connection.fromNodeId === oldReference.nodeId && (connection.toNodeId === targetNodeId || connection.toNodeId === configNodeId)) {
            rewired = true;
            return { ...connection, fromNodeId: sourceNodeId };
        }
        return connection;
    });
    if (!rewired) nextConnections.push({ id: createId(), fromNodeId: sourceNodeId, toNodeId: receiverId });

    const nextReferences = buildCanvasNodeMentionReferenceMap(nodes, nextConnections, nodes).get(targetNodeId) || [];
    const newReference = nextReferences.find((reference) => reference.nodeId === sourceNodeId);
    const isImage = newReference
        ? newReference.kind === "image"
        : sourceNode.metadata?.workflowKind !== "character" &&
          (sourceNode.type === CanvasNodeType.Image || sourceNode.type === CanvasNodeType.Drawing || sourceNode.type === CanvasNodeType.ColorGrade);
    const isVideo = newReference
        ? newReference.kind === "video"
        : sourceNode.type === CanvasNodeType.Video;
    const isMediaOrCharacter = newReference
        ? newReference.kind !== "text" && newReference.kind !== "skill"
        : isImage || isVideo || sourceNode.type === CanvasNodeType.Audio;
    const targetNode = nodes.find((node) => node.id === targetNodeId);
    const nextNodes = nodes.map((node) => {
        let updated = node;
        if (targetNode && newReference && node.id === targetNodeId) {
            const currentPrompt = targetNode.metadata?.composerContent ?? targetNode.metadata?.prompt ?? "";
            const replacementToken = `@${newReference.label}`;
            const updatedPrompt = replaceCanvasReferenceMentions(currentPrompt, oldReference, replacementToken, sourceNode.title ? sourceNode.title : newReference.label);
            updated = writeCanvasNodePrompt(updated, updatedPrompt);
        }
        if (node.id === targetNodeId || (configNodeId && node.id === configNodeId)) {
            const nextMetadata = migrateCanvasNodeReferenceMetadata(
                updated.metadata,
                oldReference.nodeId,
                { nextNodeId: sourceNodeId, isImage, isVideo, isMediaOrCharacter },
                node.id === targetNodeId,
            );
            if (nextMetadata !== updated.metadata) updated = { ...updated, metadata: nextMetadata };
        }
        return updated;
    });

    const previousLabel = oldReference.label || "参考图";
    const nextLabel = sourceNode.title || "新图片";
    return {
        nodes: nextNodes,
        connections: nextConnections,
        notice: `已将参考图「${previousLabel}」替换为「${nextLabel}」，提示词已同步更新`,
    };
}
