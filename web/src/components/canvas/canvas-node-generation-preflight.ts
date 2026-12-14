import { mediaConversionSourceFingerprint } from "@/lib/canvas/media-conversion-fingerprint";
import { hasConnectedExplicitVideoFrame } from "@/lib/canvas/video-reference-mode";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData } from "@/types/canvas";

/**
 * 遍历节点上游的所有连接节点（按拓扑遍历，不要求上游已完成或有 content）：
 * - 直接入边 `upstream -> node`
 * - 共享配置节点拓扑 `node -> Config <- upstream`（与 getGenerationResourceNodes 同源）
 * - 穿透 `Config` 和 `ColorGrade` 中间节点（如 `Image -> ColorGrade -> Video`、`Image -> Config -> Video`）
 */
export function collectConnectedUpstreamNodes(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[]): CanvasNodeData[] {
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
    const upstream: CanvasNodeData[] = [];
    while (queue.length) {
        const sourceId = queue.shift()!;
        if (visited.has(sourceId)) continue;
        visited.add(sourceId);
        const source = nodesById.get(sourceId);
        if (!source) continue;
        upstream.push(source);
        if (source.type === CanvasNodeType.Config || source.type === CanvasNodeType.ColorGrade) {
            for (const connection of connections) {
                if (connection.toNodeId === source.id && !visited.has(connection.fromNodeId)) {
                    queue.push(connection.fromNodeId);
                }
            }
        }
    }
    return upstream;
}

/**
 * 图片/视频/音频/配置生成节点的上游素材（图片、视频、音频，含经由 Config / ColorGrade 透传）仍在生成中时，
 * 它的结果还没写进节点，此刻提交会把该参考悄悄丢掉：首尾帧视频会退化成文生视频，白白扣费还画风漂移。
 * 因此在提交前拦住，等上游完成后再生成。
 */
export function findPendingUpstreamMediaInput(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[]) {
    const target = nodes.find((item) => item.id === nodeId);
    if (
        target?.type !== CanvasNodeType.Video &&
        target?.type !== CanvasNodeType.Image &&
        target?.type !== CanvasNodeType.Audio &&
        target?.type !== CanvasNodeType.Config
    ) {
        return null;
    }
    const mediaTypes = new Set<string>([CanvasNodeType.Image, CanvasNodeType.Video, CanvasNodeType.Audio]);
    for (const source of collectConnectedUpstreamNodes(nodeId, nodes, connections)) {
        if (mediaTypes.has(source.type) && source.metadata?.status === "loading") return source;
    }
    return null;
}

export function formatPendingUpstreamMediaError(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[]): string {
    const pending = findPendingUpstreamMediaInput(nodeId, nodes, connections);
    if (!pending) return "";
    return `上游「${pending.title || pending.id}」仍在生成，完成后再生成，否则该参考素材会被漏掉`;
}

/**
 * 用户明确处于「首尾帧模式」（image_to_video）或绑定了当前仍在连接中的首尾帧节点，但没有就绪参考图片时，
 * 绝不静默降级为文生视频，避免未同步完的图片导致白扣费与画风漂移。
 * 若节点已连入角色卡/参考视频/音频，或显式设置了其他视频模式（如 text_to_video / reference_to_video / extend），则放行。
 */
export function formatMissingExplicitVideoFrameError(
    sourceNode: CanvasNodeData | undefined,
    context: { imageCount: number; characterReferences: unknown[]; videoCount: number; audioCount: number },
    nodes: CanvasNodeData[],
    connections: CanvasConnection[],
): string {
    if (sourceNode?.type !== CanvasNodeType.Video) return "";
    if (context.imageCount > 0) return "";
    if (context.characterReferences.length > 0 || context.videoCount > 0 || context.audioCount > 0) return "";
    const explicitOp = sourceNode.metadata?.videoEditOperation?.trim();
    if (explicitOp && explicitOp !== "image_to_video") return "";
    const connectedUpstreamIds = new Set(collectConnectedUpstreamNodes(sourceNode.id, nodes, connections).map((item) => item.id));
    const explicitFrameMode = explicitOp === "image_to_video"
        || hasConnectedExplicitVideoFrame(sourceNode.metadata, connectedUpstreamIds);
    if (!explicitFrameMode) return "";
    return "当前处于首尾帧模式，请先连接首帧图片或等待上游图片就绪后再生成";
}

/**
 * 沿上游链路检查也覆盖“生成节点 -> 配置节点 -> 转换节点”的接法。
 */
export function findPendingMediaConversionInput(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[]) {
    const nodesById = new Map(nodes.map((node) => [node.id, node]));
    const queue = connections.filter((connection) => connection.toNodeId === nodeId).map((connection) => connection.fromNodeId);
    const visited = new Set<string>();
    while (queue.length) {
        const sourceId = queue.shift()!;
        if (visited.has(sourceId)) continue;
        visited.add(sourceId);
        const source = nodesById.get(sourceId);
        if (!source) continue;
        if (source.type === CanvasNodeType.MediaConversion) {
            const state = source.metadata?.mediaConversion;
            const sourceInputs = connections
                .filter((connection) => connection.toNodeId === source.id)
                .map((connection) => nodesById.get(connection.fromNodeId))
                .filter((input): input is CanvasNodeData => Boolean(input && (input.type === CanvasNodeType.Image || input.type === CanvasNodeType.Video)));
            const sourceInput = sourceInputs[0];
            const ready = state?.status === "completed"
                && Boolean(state.resultStorageKey)
                && sourceInputs.length === 1
                && Boolean(sourceInput)
                && state.sourceNodeId === sourceInput?.id
                && state.sourceFingerprint === mediaConversionSourceFingerprint(sourceInput!);
            if (!ready) return source;
        }
        connections.filter((connection) => connection.toNodeId === sourceId).forEach((connection) => queue.push(connection.fromNodeId));
    }
    return null;
}

export function formatPendingMediaConversionError(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[]): string {
    const pendingConversion = findPendingMediaConversionInput(nodeId, nodes, connections);
    if (!pendingConversion) return "";
    const status = pendingConversion.metadata?.mediaConversion?.status;
    const reason = status === "stale" ? "输入或方式已变化" : status === "processing" ? "仍在处理中" : "尚未完成本地转换";
    return `转换节点「${pendingConversion.title || pendingConversion.id}」${reason}，完成后才能执行下游生成`;
}
