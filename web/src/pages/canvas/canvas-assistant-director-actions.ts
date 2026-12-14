import { formatVideoTimestampLabel } from "@/lib/canvas/canvas-video-timestamp";
import type { AssistantGenerationProposal } from "@/services/api/agent-assistant";
import { modelOptionName, resolveModelChannel, type AiConfig } from "@/stores/use-config-store";
import type { CanvasNodeData } from "@/types/canvas";

export { formatVideoTimestampLabel };

export type DirectorStyleStarter = {
    id: string;
    label: string;
    hint: string;
    draft: string;
};

/** 对应官方技能 beeftv-director-styles 的 5 套旗舰导演风格起手模板。 */
export const DIRECTOR_STYLE_STARTERS: readonly DirectorStyleStarter[] = [
    {
        id: "cinematic-action",
        label: "电影实拍动作",
        hint: "16:9 · 强光影动势与拟音",
        draft: "请读取导演风格模板库，按「电影级实拍动作」风格帮我拍一条约 30 秒的 16:9 短片。先花 0 元用简短导演简报和我确认三段剧情与试样策略，我的主题是：",
    },
    {
        id: "dark-fantasy",
        label: "暗黑奇幻史诗",
        hint: "16:9 · 体积雾与巨物尺度",
        draft: "请读取导演风格模板库，按「暗黑奇幻史诗」风格帮我拍一条约 30 秒的 16:9 短片（含主角三视图锚点与高潮接镜）。先用简短导演简报和我确认，主题是：",
    },
    {
        id: "tech-doc",
        label: "自然/科技纪录",
        hint: "长焦观察 · 统一克制旁白",
        draft: "请读取导演风格模板库，按「自然 / 科技硬核纪录」风格帮我拍一条约 45 秒的短片（统一旁白音色 + 克制 BGM）。先用简短导演简报和我确认，主题是：",
    },
    {
        id: "pixar-twist",
        label: "皮克斯 3D 反转",
        hint: "角色表演 · 喜剧停顿反转",
        draft: "请读取导演风格模板库，按「皮克斯风 3D 反转动画」风格帮我拍一条约 25 秒的短片（先锁主角 3D 三视图，再做反转爆点）。先用简短导演简报和我确认，主题是：",
    },
    {
        id: "portrait-minidoc",
        label: "电影人物微纪录",
        hint: "50mm 窗光 · 手部 B-roll",
        draft: "请读取导演风格模板库，按「电影感人物微纪录」风格帮我拍一条约 30 秒的短片（50mm 自然窗光 + 贴耳独白与生活环境音）。先用简短导演简报和我确认，主题是：",
    },
];

export type AssistantComposerRequest = {
    id: number;
    text: string;
    nodeIds?: string[];
    autoSend?: boolean;
    insertNodeTokens?: boolean;
};

export type ProposalLowResSampleAction = {
    sampleResolution: string;
    nodeId: string;
    title: string;
    totalVideoCount: number;
    label: string;
    prompt: string;
};

export type ProposalReproposeAction = {
    label: string;
    nodeIds: string[];
    prompt: string;
};

const REPROPOSE_FEEDBACK_KEYWORDS = ["重新提出", "重新生成提议", "重新确认"];

export function proposalFeedbackNeedsRepropose(feedback: string | undefined): boolean {
    const text = feedback?.trim();
    if (!text) return false;
    return REPROPOSE_FEEDBACK_KEYWORDS.some((keyword) => text.includes(keyword));
}

export function resolveProposalReproposeAction(
    proposal: AssistantGenerationProposal,
    feedback: string | undefined,
    nodes?: readonly CanvasNodeData[],
): ProposalReproposeAction | null {
    if (!proposalFeedbackNeedsRepropose(feedback)) return null;
    const liveNodeSet = Array.isArray(nodes) ? new Set(nodes.map((item) => item.id)) : null;
    const rawIds = [
        ...(proposal.nodeIds || []),
        ...(proposal.production?.targets?.map((item) => item.nodeId) || []),
        ...(proposal.targets?.map((item) => item.nodeId) || []),
    ].filter(Boolean);
    const nodeIds = [...new Set(rawIds)].filter((id) => !liveNodeSet || liveNodeSet.has(id));
    const kindLabel = proposal.regenerate ? "原地重做" : "生成";
    if (!nodeIds.length) {
        return {
            label: "重新提出方案",
            nodeIds: [],
            prompt: `请按当前最新画布和生成设置，重新提出刚才的${kindLabel}方案。`,
        };
    }
    const previewMentions = nodeIds.slice(0, 4).map((id) => `@[node:${id}]`).join("、");
    const suffix = nodeIds.length > 4 ? ` 等 ${nodeIds.length} 个节点` : "";
    return {
        label: "重新提出方案",
        nodeIds,
        prompt: `请按当前最新画布和生成设置，重新提出 ${previewMentions}${suffix} 的${kindLabel}方案。`,
    };
}

type VideoTargetCandidate = {
    nodeId: string;
    title: string;
    modelKey: string;
    resolution: string;
};

function normalizeResolution(value: unknown): string {
    return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function pickLowSampleResolution(resolutions: string[] | undefined): string | null {
    if (!Array.isArray(resolutions) || resolutions.length < 2) return null;
    let lowTier: string | null = null;
    let hasHighTier = false;
    for (const raw of resolutions) {
        const res = normalizeResolution(raw);
        if (res === "480p") {
            lowTier = "480p";
        } else if ((res === "360p" || res === "540p") && !lowTier) {
            lowTier = res;
        } else if (res === "720p" || res === "768p" || res === "1080p" || res === "2k" || res === "4k") {
            hasHighTier = true;
        }
    }
    return lowTier && hasHighTier ? lowTier : null;
}

function collectProposalVideoTargets(proposal: AssistantGenerationProposal, nodes?: CanvasNodeData[]): VideoTargetCandidate[] {
    const hasCanvasNodes = Array.isArray(nodes);
    const nodeMap = new Map((nodes || []).map((item) => [item.id, item]));
    const readyNodeIds = proposal.nodeIds?.length ? new Set(proposal.nodeIds) : null;
    const isLiveNode = (nodeId: string) => !hasCanvasNodes || nodeMap.has(nodeId);
    const structured = proposal.production?.targets?.length
        ? proposal.production.targets
        : proposal.targets?.length
            ? proposal.targets
            : null;

    if (structured) {
        return structured
            .filter((item) => item.kind === "video" && (!readyNodeIds || readyNodeIds.has(item.nodeId)) && isLiveNode(item.nodeId))
            .map((item) => {
                const node = nodeMap.get(item.nodeId);
                return {
                    nodeId: item.nodeId,
                    title: item.title?.trim() || node?.title?.trim() || "第 1 个视频镜头",
                    modelKey: item.modelKey || proposal.modelKey || proposal.model || "",
                    resolution: normalizeResolution(item.parameters?.vQuality || item.parameters?.vquality || item.parameters?.resolution || node?.metadata?.vquality),
                };
            });
    }

    if (proposal.kind !== "video") return [];
    return (proposal.nodeIds || [])
        .filter((nodeId) => isLiveNode(nodeId))
        .map((nodeId, index) => {
            const node = nodeMap.get(nodeId);
            return {
                nodeId,
                title: node?.title?.trim() || `第 ${index + 1} 个视频镜头`,
                modelKey: proposal.modelKey || proposal.model || "",
                resolution: normalizeResolution(node?.metadata?.vquality),
            };
        });
}

/**
 * 判断待确认的批量视频生成方案是否适合提供「先 480p 试样第 1 镜」快捷操作。
 * 仅在：非原地重做、含 >=2 条视频、目标模型支持低清试样档且当前计划不是低清时返回。
 */
export function resolveProposalLowResSampleAction(
    proposal: AssistantGenerationProposal,
    config: AiConfig,
    nodes?: CanvasNodeData[],
): ProposalLowResSampleAction | null {
    if (proposal.regenerate) return null;
    const videoTargets = collectProposalVideoTargets(proposal, nodes);
    if (videoTargets.length < 2) return null;

    const first = videoTargets[0];
    if (!first?.nodeId || !first.modelKey) return null;

    const channel = resolveModelChannel(config, first.modelKey);
    const modelName = modelOptionName(first.modelKey);
    const profile = channel.modelProfiles?.find((item) => item.model === modelName);
    const videoCap = profile?.capabilityConfig?.video;
    const sampleResolution = pickLowSampleResolution(videoCap?.resolutions);
    if (!sampleResolution) return null;

    const plannedResolution = first.resolution || normalizeResolution(videoCap?.defaultResolution);
    if (plannedResolution === sampleResolution) return null;

    const safeTitle = first.title.replace(/[「」]/g, "").trim() || "第 1 个视频镜头";
    return {
        sampleResolution,
        nodeId: first.nodeId,
        title: safeTitle,
        totalVideoCount: videoTargets.length,
        label: `先 ${sampleResolution} 试样第 1 镜`,
        prompt: `先不要批量生成全部 ${videoTargets.length} 条高清视频。请先把 @[node:${first.nodeId}]（「${safeTitle}」）临时调到 ${sampleResolution} 单独提议试样，等我看完动作与节奏满意后，再批量生成高清正式版。`,
    };
}

/** 图片涂鸦标注完成后，「发给助手重做」发给助手的精准返工指令。 */
export function buildAnnotationReworkPrompt(sourceNode: Pick<CanvasNodeData, "id">, annotatedNodeId: string, instruction?: string): string {
    const base = `我刚在 @[node:${sourceNode.id}] 上画了修改标注，标注图已保存为 @[node:${annotatedNodeId}]。请先看标注图确认我圈出或写明的位置，然后只针对标注部位重修原图（保持其他画面与角色一致），具体修改要求：`;
    const clean = instruction?.trim();
    return clean ? `${base}${clean}` : base;
}

/** 视频播放器点击「让助手改这一秒」后，发给助手的时间点局部精修指令。 */
export function buildVideoTimestampReworkPrompt(node: Pick<CanvasNodeData, "id">, seconds: number, instruction?: string): string {
    const clamped = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
    const ms = Math.round(clamped * 1000);
    const label = formatVideoTimestampLabel(clamped);
    const base = `请重点查看 @[node:${node.id}] 第 ${label}（约 ${ms}ms）附近的画面、动作与声音，我想局部调整这里：`;
    const clean = instruction?.trim();
    return clean ? `${base}${clean}` : base;
}
