import { canvasNodeVideoPreviewStorageKey, canvasNodeVideoPreviewUrl } from "@/lib/canvas/canvas-media-preview";
import { buildLibTVVideoSourceUrl } from "@/lib/canvas/libtv-import";
import { authoritativeNodeOutcome } from "@/lib/canvas/canvas-node-failure-state";
import { ownedResourceStorageKey } from "@/services/api/resources";
import type { AssistantTurn } from "@/services/api/agent-assistant";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";
import { assistantChangedNodeIds, assistantProposalProgress } from "./canvas-assistant-copy";

export type AssistantCompareCandidate = {
    node: CanvasNodeData;
    title: string;
    kind: "image" | "video";
    versionLabel: string;
    qualityLabel: string;
    durationLabel: string;
    modelLabel: string;
    isLowResSample: boolean;
    isPrimary: boolean;
    previewUrl?: string;
    storageKey?: string;
    videoUrl?: string;
    videoStorageKey?: string;
};

export type AssistantTurnComparisonGroup = {
    mode: "sample" | "multi-version";
    candidates: AssistantCompareCandidate[];
};

const LOW_RES_QUALITIES = new Set(["360p", "480p", "540p"]);

function isReadyMediaNode(node: CanvasNodeData) {
    if (node.type !== CanvasNodeType.Image && node.type !== CanvasNodeType.Video) return false;
    const meta = node.metadata || {};
    const outcome = authoritativeNodeOutcome(meta);
    if (outcome) {
        if (outcome.phase !== "ready") return false;
    } else {
        if (meta.status === "loading" || meta.status === "error") return false;
        if (
            meta.taskStatus === "queued"
            || meta.taskStatus === "running"
            || meta.taskStatus === "failed"
            || meta.taskStatus === "cancelled"
            || meta.generationSubmissionState === "submitting"
        ) {
            return false;
        }
    }
    return Boolean(meta.content || meta.storageKey || (node.type === CanvasNodeType.Video && canvasNodeVideoPreviewUrl(node)));
}

function isLowResVideoCandidate(node: CanvasNodeData) {
    if (node.type !== CanvasNodeType.Video) return false;
    const quality = (node.metadata?.vquality || "").trim().toLowerCase();
    if (LOW_RES_QUALITIES.has(quality)) return true;
    return node.metadata?.draft === "true";
}

function formatDurationLabel(node: CanvasNodeData) {
    const durationMs = typeof node.metadata?.durationMs === "number" ? node.metadata.durationMs : 0;
    if (durationMs > 0) return `${Math.max(1, Math.round(durationMs / 1000))}s`;
    const seconds = Number.parseFloat(String(node.metadata?.seconds || ""));
    if (Number.isFinite(seconds) && seconds > 0) return `${Math.round(seconds)}s`;
    return "";
}

function formatQualityLabel(node: CanvasNodeData) {
    if (node.type === CanvasNodeType.Video) {
        return (node.metadata?.vquality || "").trim();
    }
    return (node.metadata?.size || "").trim();
}

function buildCandidate(node: CanvasNodeData, index: number, batchRoot?: CanvasNodeData): AssistantCompareCandidate {
    const isVideo = node.type === CanvasNodeType.Video;
    const previewUrl = isVideo ? canvasNodeVideoPreviewUrl(node) : node.metadata?.content;
    const storageKey = isVideo
        ? canvasNodeVideoPreviewStorageKey(node)
        : ownedResourceStorageKey(node.metadata?.storageKey, previewUrl);
    const rawVideoContent = isVideo ? (node.metadata?.content || "").trim() : "";
    const videoUrl = isVideo && rawVideoContent
        ? (node.metadata?.importSource?.provider === "libtv" ? buildLibTVVideoSourceUrl(rawVideoContent) : rawVideoContent)
        : undefined;
    const videoStorageKey = isVideo ? ownedResourceStorageKey(node.metadata?.storageKey, videoUrl) || undefined : undefined;
    const isPrimary = Boolean(
        node.metadata?.versionPrimary
        || (batchRoot?.metadata?.primaryImageId && batchRoot.metadata.primaryImageId === node.id),
    );
    const fallbackLetter = String.fromCharCode(65 + (index % 26));
    const versionLabel = node.metadata?.versionLabel?.trim() || (isLowResVideoCandidate(node) ? "试样" : `版本 ${fallbackLetter}`);
    return {
        node,
        title: node.title?.trim() || (isVideo ? "视频片段" : "图片方案"),
        kind: isVideo ? "video" : "image",
        versionLabel,
        qualityLabel: formatQualityLabel(node),
        durationLabel: isVideo ? formatDurationLabel(node) : "",
        modelLabel: (node.metadata?.model || "").trim(),
        isLowResSample: isLowResVideoCandidate(node),
        isPrimary,
        previewUrl,
        storageKey: storageKey || undefined,
        videoUrl,
        videoStorageKey,
    };
}

export function resolveTurnComparisonGroup(
    turn: AssistantTurn,
    nodes: CanvasNodeData[],
): AssistantTurnComparisonGroup | null {
    if (!nodes.length) return null;
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const touchedIds: string[] = [];
    const touchedSet = new Set<string>();
    const addTouched = (id?: string) => {
        if (!id || touchedSet.has(id)) return;
        const target = byId.get(id);
        if (!target || !isReadyMediaNode(target)) return;
        touchedSet.add(id);
        touchedIds.push(id);
    };

    for (const proposal of turn.proposals || []) {
        const progress = assistantProposalProgress(proposal, nodes);
        for (const nodeId of progress.nodeIds) addTouched(nodeId);
    }
    for (const nodeId of assistantChangedNodeIds(turn.change)) addTouched(nodeId);
    if (!touchedIds.length) return null;

    // 1. Collect explicit multi-version families (shared versionOfNodeId chain or batch fan-out children).
    const variantIds: string[] = [];
    const variantSet = new Set<string>();
    const pushVariant = (node?: CanvasNodeData) => {
        if (!node || variantSet.has(node.id) || !isReadyMediaNode(node)) return;
        variantSet.add(node.id);
        variantIds.push(node.id);
    };

    const batchRootIds = new Set<string>();
    const versionFamilyRoots = new Set<string>();
    for (const id of touchedIds) {
        const node = byId.get(id)!;
        if (node.metadata?.batchRootId) batchRootIds.add(node.metadata.batchRootId);
        if (node.metadata?.isBatchRoot) batchRootIds.add(node.id);
        versionFamilyRoots.add(node.metadata?.versionOfNodeId || node.id);
    }

    for (const rootId of batchRootIds) {
        const children = nodes.filter((node) => node.metadata?.batchRootId === rootId && isReadyMediaNode(node));
        if (children.length >= 2) {
            for (const child of children) pushVariant(child);
        }
    }

    for (const familyRootId of versionFamilyRoots) {
        const members = nodes.filter((node) => (
            (node.id === familyRootId || node.metadata?.versionOfNodeId === familyRootId)
            && !node.metadata?.isBatchRoot
            && isReadyMediaNode(node)
        ));
        if (members.length >= 2) {
            // Put touched variants first so newly created options stand out alongside siblings.
            members.sort((a, b) => Number(touchedSet.has(b.id)) - Number(touchedSet.has(a.id)));
            for (const member of members) pushVariant(member);
        }
    }

    // 2. Include low-res (480p / draft) sample video nodes created or produced in this turn.
    const lowResSamples = touchedIds
        .map((id) => byId.get(id)!)
        .filter((node) => isLowResVideoCandidate(node) && !node.metadata?.isBatchRoot);
    for (const sample of lowResSamples) pushVariant(sample);

    if (!variantIds.length) return null;
    const candidates = variantIds.slice(0, 6).map((id, index) => {
        const node = byId.get(id)!;
        const batchRoot = node.metadata?.batchRootId ? byId.get(node.metadata.batchRootId) : undefined;
        return buildCandidate(node, index, batchRoot);
    });
    const hasLowResSample = candidates.some((item) => item.isLowResSample);
    if (hasLowResSample) return { mode: "sample", candidates };
    if (candidates.length >= 2) return { mode: "multi-version", candidates };
    return null;
}

export function buildCandidatePickPrompt(candidate: AssistantCompareCandidate, action: "upscale" | "proceed") {
    const token = `@[node:${candidate.node.id}]`;
    if (action === "upscale") {
        return `我选中了 ${token}（${candidate.title}）这版试样，请按这个画面和动作方向升级为高清正式版（720p/1080p）并继续推进剩余镜头。`;
    }
    return `我选中了 ${token}（${candidate.title}）作为定稿版本，请以它为准继续后续制作。`;
}
