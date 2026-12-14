// 助手面板里所有用户可见文案的唯一来源：机器可读原因、操作名和改动摘要都在这里
// 翻译成用户语。组件只负责排版，不自己拼文案，避免同一种状态在两处写出两句话。
import type { AgentLifecycleEvent, AgentToolCall, AssistantGenerationProposal, AssistantScriptProposal, AssistantSkillSelection, AssistantTurnChange, AssistantUndoFailure, GenerationExternalAssetTargetView } from "@/services/api/agent-assistant";
import { hasCanvasMentionBoundary } from "@/lib/canvas/canvas-mention-boundary";
import type { CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import type { CanvasNodeData } from "@/types/canvas";
import type { Asset } from "@/stores/use-asset-store";
import type { AiConfig } from "@/stores/use-config-store";
import { modelCapabilityConfigFor } from "@/lib/model-capabilities";
import { authoritativeNodeOutcome } from "@/lib/canvas/canvas-node-failure-state";

export type AssistantStatusAction = "model-settings" | "retry";

export type AssistantStatusNotice = {
    text: string;
    actionLabel?: string;
    action?: AssistantStatusAction;
    /** 正在启动时要更频繁地复查状态，其余情况按常规节奏。 */
    starting?: boolean;
};

/** 兜底文案：原因缺失或后端给了我们还不认识的值时用这一句。 */
export const ASSISTANT_UNAVAILABLE_FALLBACK = "助手暂时用不了，请稍后再试";

export function assistantStatusNotice(reason: string | undefined): AssistantStatusNotice {
    switch (reason) {
        case "model_not_configured":
        case "model_protocol_unsupported":
            return { text: "还没有可用的助手模型", actionLabel: "去模型配置", action: "model-settings" };
        case "credential_missing":
            return { text: "BeefTV 还没连接好", actionLabel: "去连接", action: "model-settings" };
        case "host_starting":
            return { text: "助手正在启动…", starting: true };
        case "host_busy":
            return { text: "配置已更新，当前任务完成后会自动切换", starting: true };
        case "host_start_failed":
        case "host_unreachable":
            return { text: "助手没有启动成功", actionLabel: "重试", action: "retry" };
        case "forbidden":
            return { text: "当前页面无法使用创作助手，请刷新或重新打开画布", actionLabel: "重试", action: "retry" };
        case "desktop_token_required":
            return { text: "当前页面与桌面端连接已失效，请重启 BeefTV 或重新打开窗口", actionLabel: "重试", action: "retry" };
        default:
            return { text: ASSISTANT_UNAVAILABLE_FALLBACK, actionLabel: "重试", action: "retry" };
    }
}

/** 工具名是内部标识，用户只该看到「做了什么」。 */
export function assistantActionLabel(tool: string | undefined): string {
    const name = (tool || "").trim();
    if (name.startsWith("asset.")) return "读取素材";
    if (name.startsWith("mcp__cua_driver__")) {
        const sub = name.slice("mcp__cua_driver__".length);
        switch (sub) {
            case "list_apps":
                return "查看本机软件";
            case "list_windows":
                return "查找外部软件窗口";
            case "get_window_state":
            case "zoom":
                return "查看外部软件画面";
            case "get_desktop_state":
                return "查看桌面画面";
            case "get_browser_state":
                return "查看浏览器页面";
            case "verify_state":
                return "复核软件窗口状态";
            case "check_permissions":
            case "health_report":
                return "检查本机操控权限";
            case "launch_app":
                return "后台打开外部软件";
            case "run_steps":
            case "run_script":
                return "执行外部软件操作步骤";
            case "click":
            case "double_click":
            case "right_click":
            case "drag":
            case "scroll":
            case "type_text":
            case "set_value":
            case "press_key":
            case "hotkey":
            case "invoke_menu":
            case "set_window_frame":
                return "操作外部软件界面";
            default:
                return "调用本机软件操控";
        }
    }
    if (name.startsWith("mcp__")) return "调用外部工具";
    switch (name) {
        case "media.overview":
        case "media_overview":
            return "浏览素材";
        case "media.inspect":
        case "media_inspect":
            return "查看和听取素材";
        case "media.check":
        case "media_check":
            return "检查媒体文件";
        case "canvas.nodes.create":
            return "新建节点";
        case "canvas.node.update":
            return "修改节点";
        case "canvas.timeline.update":
            return "修改时间线";
        case "canvas.edge.create":
            return "连线";
        case "canvas.get":
        case "canvas.search":
            return "读取画布";
        case "canvas.generation.propose":
            return "准备生成";
        case "canvas.generation.submit":
            return "生成素材";
        case "canvas.generation.regenerate":
            return "原地重做素材";
        case "canvas.create":
            return "新建画布";
        case "task.cancel":
            return "取消任务";
        case "file.read":
        case "file_read":
            return "读取文件";
        case "file.export":
        case "file_export":
            return "导出交付文件";
        case "project.bible.get":
        case "project_bible_get":
            return "读取创作设定集";
        case "project.bible.update":
        case "project_bible_update":
            return "更新创作设定集";
        case "business.list":
        case "business_list":
        case "business.call":
        case "business_call":
            return "调用工作区接口";
        case "canvas.video.split_shots":
        case "canvas_video_split_shots":
            return "自动拆解视频分镜";
        case "canvas.project.export":
            return "导出工程";
        case "skill.script.run":
        case "skill_script_run":
            return "运行技能脚本";
        case "workspace.settings.get":
        case "workspace_settings_get":
            return "读取工作区设置";
        case "workspace.settings.update":
        case "workspace_settings_update":
            return "修改工作区设置";
        case "workspace.storage.inspect":
        case "workspace_storage_inspect":
            return "扫描工作区存储";
        case "workspace.storage.cleanup":
        case "workspace_storage_cleanup":
            return "清理工作区存储";
        case "workspace.cloud_sync.status":
        case "workspace_cloud_sync_status":
            return "查看云同步状态";
        case "workspace.cloud_sync.list":
        case "workspace_cloud_sync_list":
            return "查看云同步画布列表";
        case "workspace.cloud_sync.push":
        case "workspace_cloud_sync_push":
            return "上传画布到云端";
        case "workspace.cloud_sync.pull":
        case "workspace_cloud_sync_pull":
            return "从云端拉取画布";
        case "workspace.cloud_sync.revisions":
        case "workspace_cloud_sync_revisions":
            return "查看云端历史版本";
        case "workspace.cloud_sync.restore":
        case "workspace_cloud_sync_restore":
            return "恢复云端历史版本";
        case "workspace.cloud_sync.remove":
        case "workspace_cloud_sync_remove":
            return "将画布移出云端";
        case "workspace.cloud_sync.purge_trash":
        case "workspace_cloud_sync_purge_trash":
            return "清空云端回收站";
        case "workspace.cloud_sync.preferences":
        case "workspace_cloud_sync_preferences":
            return "同步个人偏好与助手指令";
        case "workspace.cloud_sync.set_space":
        case "workspace_cloud_sync_set_space":
            return "切换工作空间与算力余额池";
        default:
            return "改动画布";
    }
}

/** 失败的那一步用一句话说清楚是哪件事没成。 */
export function assistantFailedActionText(call: AgentToolCall): string {
    return `${assistantActionLabel(call.tool)}没有成功`;
}

/**
 * 这一轮改了什么：只数真实落地的对象，不复述用户的选择数量。
 * 没有任何改动时返回 null，卡片整块不出现。
 */
export function assistantChangeSummary(change: AssistantTurnChange | null | undefined): string | null {
    if (!change) return null;
    const parts: string[] = [];
    const changes = change.canvasChanges?.length ? change.canvasChanges : [change];
    if (change.canvasChanges?.length) parts.push(`修改了 ${new Set(change.canvasChanges.map(item => item.canvasId)).size} 个画布`);
    const created = changes.reduce((total, item) => total + (item.createdNodeIds?.length ?? 0), 0);
    const updated = changes.reduce((total, item) => total + (item.updatedNodeIds?.length ?? 0), 0);
    const deleted = changes.reduce((total, item) => total + (item.deletedNodeIds?.length ?? 0), 0);
    const edges = changes.reduce((total, item) => total + (item.createdEdgeIds?.length ?? 0), 0);
    const deletedEdges = changes.reduce((total, item) => total + (item.deletedEdgeIds?.length ?? 0), 0);
    if (created > 0) parts.push(`新建 ${created} 个节点`);
    if (updated > 0) parts.push(`修改 ${updated} 个节点`);
    if (deleted > 0) parts.push(`删除 ${deleted} 个节点`);
    if (edges > 0) parts.push(`连了 ${edges} 条线`);
    if (deletedEdges > 0) parts.push(`删除 ${deletedEdges} 条线`);
    if (changes.some(item => item.timelineUpdated)) parts.push("修改时间线");
    if (changes.some(item => item.documentUpdated)) parts.push("修改画布内容");
    if (!parts.length) return null;
    return parts.join("，");
}

/** 改动卡片要定位的对象：新建的和被改过的都算。 */
export function assistantChangedNodeIds(change: AssistantTurnChange | null | undefined): string[] {
    if (!change) return [];
    const ids = new Set<string>();
    const deleted = new Set(change.deletedNodeIds || []);
    for (const id of change.createdNodeIds || []) if (!deleted.has(id)) ids.add(id);
    for (const id of change.updatedNodeIds || []) if (!deleted.has(id)) ids.add(id);
    return [...ids];
}

export function assistantUndoFailureText(failure: AssistantUndoFailure): string {
    switch (failure) {
        case "canvas_changed":
            return "这之后画布又改过，不能直接撤销";
        case "already_undone":
            return "这一轮已经撤销过了";
        case "no_change":
            return "这一轮没有改动画布";
        default:
            return "撤销没有成功，请再试一次";
    }
}

export type AssistantProductionScope = "full-production" | "staged-plan" | "single-step";

export type AssistantProductionProposalParts = {
    scope: AssistantProductionScope;
    header: string;
    summaryLabel: string;
    targetLines: string[];
    footer: string;
};

const PROPOSAL_PARAMETER_LABELS: Record<string, string> = {
    size: "画幅",
    quality: "质量",
    vquality: "分辨率",
    seconds: "时长（秒）",
    generateAudio: "生成声音",
    promptExpansionMode: "提示词增强",
    damageLevel: "磨损程度",
    seed: "随机种子",
    videoMiddleFrameTime: "中间帧时间",
    returnLastFrame: "返回尾帧",
    videoWebSearch: "联网搜索",
    videoScenePreset: "场景增强",
    audioVoice: "音色",
    audioEmotion: "情绪",
    audioSpeed: "语速",
    audioPitch: "声调",
    audioVolume: "音量",
    audioFormat: "音频格式",
    audioSampleRate: "采样率",
    audioOperation: "音频模式",
    audioInstructions: "声音指令",
    audioRefText: "参考音频原文",
    audioLanguage: "目标语种",
    transparentBackground: "透明背景",
    watermark: "水印",
    seedreamOutputFormat: "图片格式",
    seedreamOptimize: "提示词优化",
    seedreamWatermark: "图片水印",
};

type ProposalTargetLike = {
    nodeId: string;
    title?: string;
    kind: "image" | "video" | "audio";
    model?: string;
    modelKey?: string;
    prompt: string;
    parameters?: Record<string, string> | null;
    referenceNodeIds?: string[] | null;
    externalAssets?: GenerationExternalAssetTargetView[] | null;
    estimate?: { text?: string };
};

function formatProposalExternalAssetLabel(item: GenerationExternalAssetTargetView): string {
    const kindLabel = item.kind === "video" ? "视频" : item.kind === "audio" ? "音频" : "图片";
    const sourceName = item.providerAsset?.sourceName?.trim();
    const title = item.title?.trim() || item.id;
    return `外部素材：${sourceName ? `${sourceName} · ` : ""}${title}（${kindLabel}）`;
}

function formatProposalScenePresetLabel(value: string, targetModel: string, config?: AiConfig): string | null {
    const normalized = value.trim().toLowerCase();
    if (!normalized || normalized === "none") return null;
    if (config && targetModel) {
        const matched = modelCapabilityConfigFor(config, targetModel).video?.scenePresets?.find((item) => item.id === normalized);
        if (matched?.label) return matched.label;
    }
    return normalized === "auto" ? "智能匹配" : value;
}

export type FormatAssistantMentionOptions = {
    nodes?: readonly CanvasNodeData[];
    references?: readonly CanvasResourceReference[];
    assets?: readonly Asset[];
    targetTitlesById?: ReadonlyMap<string, string>;
    externalAssets?: ReadonlyArray<{ id?: string; title?: string }>;
};

/** 将原始节点与素材引用占位符格式化为用户可读的标签。 */
export function formatAssistantMentionText(text: string, options: FormatAssistantMentionOptions = {}): string {
    if (!text || !text.includes("@[")) return text;
    const { nodes, references, assets, targetTitlesById, externalAssets } = options;
    return text.replace(/@\[(node|asset|external):([^\]\s]+)\]/g, (token, kind: string, id: string, offset: number, source: string) => {
        let label = "";
        if (kind === "node") {
            const matchedNode = nodes?.find((item) => item.id === id);
            const matchedRef = references?.find((item) => item.nodeId === id && !item.assetId && !item.externalAssetId);
            label = matchedNode?.title?.trim()
                || targetTitlesById?.get(id)?.trim()
                || matchedRef?.title?.trim()
                || matchedRef?.label?.trim()
                || "画布节点";
        } else if (kind === "asset") {
            const matchedRef = references?.find((item) => item.assetId === id);
            const matchedAsset = assets?.find((item) => item.id === id);
            label = matchedRef?.title?.trim()
                || matchedRef?.label?.trim()
                || matchedAsset?.title?.trim()
                || "素材";
        } else if (kind === "external") {
            const matchedExternal = externalAssets?.find((item) => item.id === id);
            const matchedRef = references?.find((item) => item.externalAssetId === id);
            label = matchedExternal?.title?.trim()
                || matchedRef?.title?.trim()
                || matchedRef?.label?.trim()
                || "外部素材";
        }
        if (!label) return token;
        const end = offset + token.length;
        return hasCanvasMentionBoundary(source, end) ? `@${label}` : `@${label} `;
    });
}

function formatProposalTargetLine(
    target: ProposalTargetLike,
    allTargets: readonly ProposalTargetLike[],
    fallbackModel: string,
    awaitingConfirmation: boolean,
    config?: AiConfig,
    nodes?: readonly CanvasNodeData[],
    references?: readonly CanvasResourceReference[],
): string {
    const parameters = target.parameters || {};
    const targetModelKey = target.modelKey || target.model || fallbackModel;
    const params = Object.entries(parameters).filter(([key]) => PROPOSAL_PARAMETER_LABELS[key]).flatMap(([key, value]) => {
        if (key === "videoScenePreset") {
            const label = formatProposalScenePresetLabel(value, targetModelKey, config);
            return label ? [`${PROPOSAL_PARAMETER_LABELS[key]}：${label}`] : [];
        }
        const display = key === "seedreamOptimize" ? (value === "standard" ? "标准" : value === "fast" ? "快速" : value)
            : key === "promptExpansionMode" ? ({ balanced: "均衡", quality: "高质量", fast: "快速", disabled: "关闭" }[value] ?? value)
            : key === "damageLevel" ? ({ light: "轻度", medium: "中度", heavy: "重度" }[value] ?? value)
            : key === "videoMiddleFrameTime" ? `${value}s`
            : key === "seedreamWatermark" || key === "returnLastFrame" || key === "videoWebSearch" ? (value === "true" ? "开启" : "关闭")
            : key === "seedreamOutputFormat" ? value.toUpperCase() : value;
        return [`${PROPOSAL_PARAMETER_LABELS[key]}：${display}`];
    }).join(" · ");
    const targetTitlesById = new Map<string, string>();
    for (const item of allTargets) {
        if (item.nodeId && item.title?.trim()) targetTitlesById.set(item.nodeId, item.title.trim());
    }
    const nodeRefs = (Array.isArray(target.referenceNodeIds) ? target.referenceNodeIds : [])
        .map((id) => targetTitlesById.get(id) || nodes?.find((item) => item.id === id)?.title?.trim() || "已有参考素材");
    const externalRefs = (Array.isArray(target.externalAssets) ? target.externalAssets : [])
        .filter((item) => item && (item.id || item.title))
        .map(formatProposalExternalAssetLabel);
    const refs = [...nodeRefs, ...externalRefs];
    const modelLabel = target.model || target.modelKey?.split("::").pop() || fallbackModel.split("::").pop() || fallbackModel;
    const displayPrompt = formatAssistantMentionText(target.prompt, { nodes, references, targetTitlesById, externalAssets: target.externalAssets ?? undefined });
    return [
        `${target.title || target.nodeId} · ${modelLabel} · ${parameters.count || "1"} 个`,
        ...(params ? [params] : []),
        ...(refs.length ? [`参考：${refs.join("、")}`] : []),
        ...(awaitingConfirmation && target.estimate?.text ? [`费用：${target.estimate.text}`] : []),
        `${target.kind === "audio" ? "台词" : "提示词"}：${displayPrompt}`,
    ].join("\n");
}

/** 拆出普通生成单的逐项明细（提示词、模型、参数、参考与报价状态），供卡片折叠展开。 */
export function assistantOrderTargetLines(
    proposal: AssistantGenerationProposal,
    awaitingConfirmation = true,
    config?: AiConfig,
    nodes?: readonly CanvasNodeData[],
    references?: readonly CanvasResourceReference[],
): string[] {
    if (proposal.production) return [];
    const targets = proposal.targets?.length ? proposal.targets : proposal.order?.targetViews || [];
    if (!targets.length) return [];
    return targets.map((t) => formatProposalTargetLine(t, targets, proposal.modelKey || proposal.model, awaitingConfirmation, config, nodes, references));
}

/** 区分整片制作（多模态或带后续依赖的视频管线）、单类型分步方案与单步生成，避免单图生成误显「制作整片」。 */
export function assistantProductionScope(proposal: AssistantGenerationProposal): AssistantProductionScope | null {
    if (!proposal.production) return null;
    const targets = Array.isArray(proposal.production.targets) ? proposal.production.targets : [];
    const distinctKinds = new Set(targets.map((target) => target.kind));
    const hasVideo = distinctKinds.has("video");
    const initialNodeIds = new Set(Array.isArray(proposal.nodeIds) ? proposal.nodeIds : []);
    const targetNodeIds = new Set(targets.map((target) => target.nodeId));
    const hasChainedStages = targets.some(
        (target) =>
            !initialNodeIds.has(target.nodeId) ||
            (Array.isArray(target.referenceNodeIds) && target.referenceNodeIds.some((refId) => targetNodeIds.has(refId))),
    );
    if (distinctKinds.size > 1 || (hasVideo && hasChainedStages)) return "full-production";
    if (hasChainedStages) return "staged-plan";
    return "single-step";
}

export function isMergedMultiModelProposal(proposal: AssistantGenerationProposal): boolean {
    if (proposal.kind === "mixed") return true;
    const orderTargets = proposal.targets?.length ? proposal.targets : proposal.order?.targetViews || [];
    if (orderTargets.length > 1) {
        const distinctModels = new Set(orderTargets.map((item) => item.modelKey || item.model).filter(Boolean));
        if (distinctModels.size > 1 || !proposal.modelKey) return true;
    }
    return false;
}

export function assistantProposalConfirmLabel(proposal: AssistantGenerationProposal): string {
    if (proposal.regenerate) return "确认并原地重做";
    const scope = assistantProductionScope(proposal);
    if (scope === "full-production") return "确认并制作整片";
    if (scope === "staged-plan") return "确认制作方案";
    if (scope === "single-step") return "确认并生成";
    if (isMergedMultiModelProposal(proposal)) return "一键确认生成";
    return "生成";
}

function formatPresentKindCounts(images: number, videos: number, audio: number): string {
    const parts: string[] = [];
    if (images > 0) parts.push(`${images} 张图片`);
    if (videos > 0) parts.push(`${videos} 段视频`);
    if (audio > 0) parts.push(`${audio} 段配音`);
    return parts.join("、") || "0 项素材";
}

/** 拆出制作/生成方案的概览、逐项明细与确认提示，供卡片默认收起明细、按需展开。 */
export function assistantProductionProposalParts(
    proposal: AssistantGenerationProposal,
    awaitingConfirmation = true,
    config?: AiConfig,
    nodes?: readonly CanvasNodeData[],
    references?: readonly CanvasResourceReference[],
): AssistantProductionProposalParts | null {
    const scope = assistantProductionScope(proposal);
    if (!scope || !proposal.production) return null;
    const targets = Array.isArray(proposal.production.targets) ? proposal.production.targets : [];
    const images = targets.filter(t => t.kind === "image").length;
    const videos = targets.filter(t => t.kind === "video");
    const audio = targets.filter(t => t.kind === "audio");
    const priceSummary = awaitingConfirmation ? proposal.production.estimate?.text : "";
    const targetLines = targets.map((t) => formatProposalTargetLine(t, targets, proposal.modelKey || proposal.model, awaitingConfirmation, config, nodes, references));
    if (scope === "full-production") {
        const header = `整片制作方案：${images} 张图片、${videos.length} 段视频、${audio.length} 段配音${priceSummary ? `\n${priceSummary}` : ""}`;
        const footer = awaitingConfirmation ? "确认后按此方案生成素材，并自动完成声音、字幕和剪辑（请点击下方按钮确认开始）。素材按所选渠道计费；失败后确认新方案重新生成也会重新计费，新增或修改生成内容时会重新确认。" : "";
        return { scope, header, summaryLabel: `查看 ${targetLines.length} 项镜头与提示词明细`, targetLines, footer };
    }
    const countSummary = formatPresentKindCounts(images, videos.length, audio.length);
    const titlePrefix = proposal.regenerate
        ? "原地重做方案"
        : scope === "staged-plan"
            ? "分步生成方案"
            : "生成方案";
    const header = `${titlePrefix}：${countSummary}${priceSummary ? `\n${priceSummary}` : ""}`;
    const footer = awaitingConfirmation
        ? `${proposal.regenerate ? "确认后将在原节点重新生成上述素材（原有结果会保留在素材库，" : scope === "staged-plan" ? "确认后按依赖顺序依次生成素材（" : "确认后按此方案生成素材（"}请点击下方按钮确认开始）。素材按所选渠道计费；失败后确认新方案重新生成也会重新计费，新增或修改生成内容时会重新确认。`
        : "";
    return { scope, header, summaryLabel: `查看 ${targetLines.length} 项生成明细`, targetLines, footer };
}

/** 提议可能来自自建渠道，不能把所有费用都归到 BeefTV 官方算力。没有后端估算的旧提议仍显示渠道单价。 */
export function assistantProposalText(
    proposal: AssistantGenerationProposal,
    priceLines: string[] = [],
    awaitingConfirmation = true,
    modelDisplayLabel?: string,
    config?: AiConfig,
    nodes?: readonly CanvasNodeData[],
    references?: readonly CanvasResourceReference[],
): string {
    const count = proposal.nodeIds?.length ?? 0;
    const productionParts = assistantProductionProposalParts(proposal, awaitingConfirmation, config, nodes, references);
    if (productionParts) {
        return [productionParts.header, ...productionParts.targetLines, ...(productionParts.footer ? [productionParts.footer] : [])].join("\n\n");
    }
    if (isMergedMultiModelProposal(proposal)) {
        const orderTargets = proposal.targets?.length ? proposal.targets : proposal.order?.targetViews || [];
        const images = orderTargets.filter((item) => item.kind === "image").length;
        const videos = orderTargets.filter((item) => item.kind === "video").length;
        const audio = orderTargets.filter((item) => item.kind === "audio").length;
        const summaryLabel = orderTargets.length ? formatPresentKindCounts(images, videos, audio) : `${count} 项素材`;
        const distinctModels = [...new Set(orderTargets.map((item) => item.model || item.modelKey?.split("::").pop()).filter(Boolean))];
        const modelSuffix = distinctModels.length > 1 ? ` · ${distinctModels.length} 个模型合并确认` : distinctModels.length === 1 ? ` · ${distinctModels[0]}` : "";
        const title = proposal.regenerate
            ? `合并原地重做：${summaryLabel}${modelSuffix}`
            : `合并生成方案：${summaryLabel}${modelSuffix}`;
        const prices = proposal.estimate?.text ? [proposal.estimate.text] : priceLines;
        const confirmNote = proposal.regenerate
            ? "确认后一次提交全部重做任务，按所选渠道计费；原有结果保留在素材库。"
            : "确认后一次提交全部就绪任务，按所选渠道计费。";
        return awaitingConfirmation ? `${title}\n${prices.length ? prices.join("\n") + "\n" : ""}${confirmNote}` : title;
    }
    const target = proposal.kind === "video" ? "视频" : proposal.kind === "audio" ? "音频" : "图片";
    const modelLabel = modelDisplayLabel?.trim() || proposal.model;
    const title = proposal.regenerate
        ? `在原节点重新生成 ${count} 个${target} · ${modelLabel}`
        : `为 ${count} 个节点生成${target} · ${modelLabel}`;
    const prices = proposal.estimate?.text ? [proposal.estimate.text] : priceLines;
    const confirmNote = proposal.regenerate
        ? "确认后开始，按所选渠道计费；原有结果会保留在素材库。"
        : "确认后开始，按所选渠道计费。";
    return awaitingConfirmation ? `${title}\n${prices.length ? prices.join("\n") + "\n" : ""}${confirmNote}` : title;
}

/** Match the submitted proposal, including fan-out images; old results on the source node are not receipts. */
export function assistantProposalProgress(proposal: AssistantGenerationProposal, nodes: CanvasNodeData[]) {
    const byId = new Map(nodes.map(node => [node.id, node]));
    const outputs = new Map<string, CanvasNodeData>();
    let unknown = false, batchUnverified = false, planned = 0;
    const productionTargets = Array.isArray(proposal.production?.targets) ? proposal.production.targets : null;
    for (const sourceId of new Set(productionTargets?.map(t => t.nodeId) || proposal.nodeIds || [])) {
        const operationId = `proposal:${proposal.proposalId}:${sourceId}`;
        const matches = (node: CanvasNodeData) => {
            const actual = node.metadata?.taskClientOperationId || "";
            return actual === operationId || (actual.startsWith(`${operationId}:`) && /^\d+$/.test(actual.slice(operationId.length + 1)));
        };
        const matched = nodes.filter(matches);
        if (!matched.length) { if (proposal.production) planned++; else unknown = true; continue; }
        const roots = new Set(matched.flatMap(node => (node.metadata?.isBatchRoot || node.metadata?.generationOutputNodeIds?.includes(node.id)) ? [node.id] : node.metadata?.batchRootId ? [node.metadata.batchRootId] : []));
        if (roots.size) {
            for (const rootId of roots) {
                const root = byId.get(rootId);
                // Layout children and count are editable; only the original submission
                // targets can establish that every output has reached a terminal state.
                const expected = root?.metadata?.generationOutputNodeIds;
                const children = expected?.length ? expected : root?.metadata?.batchChildIds;
                if (!expected?.length) { unknown = true; batchUnverified = true; }
                if (!children?.length) { unknown = true; batchUnverified = true; continue; }
                for (const childId of children) {
                    const child = byId.get(childId);
                    if (!child || !matches(child)) { unknown = true; batchUnverified = true; continue; }
                    outputs.set(child.id, child);
                }
            }
        } else {
            // Indexed submissions without their batch root cannot tell us the expected count.
            if (matched.length !== 1 || matched[0].metadata?.taskClientOperationId !== operationId) unknown = true;
            for (const node of matched) outputs.set(node.id, node);
        }
    }
    let complete = 0, failed = 0, pending = planned, retrieving = 0;
    for (const node of outputs.values()) {
        const meta = node.metadata || {};
        const phase = authoritativeNodeOutcome(meta)?.phase;
        const bound = meta.status === "success" && Boolean(meta.content || meta.storageKey);
        if (phase === "running" || phase === "fetching" || phase === "retrievable") {
            pending++;
        } else if (phase === "ready") {
            if (bound) complete++;
            else pending++;
        } else if (phase === "failed") {
            failed++;
        } else if (meta.taskStatus === "failed" || meta.taskStatus === "cancelled" || meta.status === "error") {
            failed++;
        } else if (meta.taskStatus === "succeeded") {
            if (bound) complete++;
            else retrieving++;
        } else if (meta.taskStatus === "queued" || meta.taskStatus === "running" || meta.generationSubmissionState === "submitting") {
            pending++;
        } else {
            unknown = true;
        }
    }
    const ready = !unknown && outputs.size > 0 && pending === 0 && retrieving === 0;
    const phase: "pending" | "unverified" | "done" | "partial_failed" | "failed" = unknown
        ? "unverified"
        : pending > 0 || retrieving > 0 || outputs.size === 0
            ? "pending"
            : failed > 0 && complete === 0
                ? "failed"
                : failed > 0
                    ? "partial_failed"
                    : "done";
    const visibleResults = failed ? `${complete} 个结果已就绪，${failed} 个结果因任务失败或取消而未生成。` : `${complete}/${outputs.size} 个可见结果已就绪。`;
    const text = unknown ? batchUnverified ? `${visibleResults} 无法确认这批结果是否完整。可在画布选择已就绪结果发给助手检查。` : "部分生成状态待确认，请查看任务列表。"
        : pending ? `生成中，${complete}/${outputs.size + planned} 个结果已就绪。`
        : retrieving ? `${complete}/${outputs.size} 个结果已就绪，其余结果还不可用。请查看节点上的取回提示。`
        : failed ? `${complete} 个结果已就绪，${failed} 个结果因任务失败或取消而未生成。`
        : assistantProductionScope(proposal) === "full-production" ? `${complete} 个素材已保存，后续制作与交付进度见助手消息。`
        : proposal.production ? `${complete} 个素材已保存，后续进度见助手消息。` : `${complete} 个结果已就绪，可以请助手检查。`;
    return { ready, phase, complete, failed, text, nodeIds: [...outputs.keys()] };
}

export const ASSISTANT_CHECK_RESULTS_PROMPT = "检查这次生成的结果是否符合对应分镜要求，再继续不需要我确认的步骤。先查看已有产物，保留成功结果；如果有失败，说明原因和调整建议，不要重复提交已开始的生成任务。";

export function appendAssistantDraft(draft: string, prompt: string) {
    if (draft.includes(prompt)) return draft;
    return draft.trim() ? `${draft}\n\n${prompt}` : prompt;
}

export const ASSISTANT_STARTER_PROMPTS = [
    "把剧本拆成分镜草案",
    "给选中的镜头补充景别和情绪",
    "整理画布并按顺序连线",
    "检查哪些镜头还缺参考图",
];

export const ASSISTANT_ATTACHMENT_LIMIT = 16;

const ASSISTANT_TOOL_ACTIVITY: Record<string, [string, string]> = {
    media_overview: ["正在读取素材概要。", "已读取素材概要"],
    media_inspect: ["正在检查选定素材。", "已读取选定素材"],
    media_check: ["正在检查黑屏、音轨和文件信息。", "已检查媒体文件信息"],
    canvas_get: ["正在读取画布。", "已读取画布"],
    model_catalog: ["正在查看可用模型和报价。", "已读取模型目录"],
    asset_list: ["正在查看素材库与主体卡。", "已查看素材库"],
    asset_get: ["正在读取素材详情。", "已读取素材"],
    asset_entity_upsert: ["正在创建或更新主体卡。", "已更新主体卡"],
    project_bible_get: ["正在读取项目创作设定集。", "已读取创作设定集"],
    project_bible_update: ["正在更新项目创作设定集。", "已更新创作设定集"],
    project_canvas_search: ["正在查找同项目画布。", "已查找同项目画布"],
    project_media_search: ["正在查找同项目素材。", "已查找同项目素材"],
    canvas_nodes_create: ["正在创建画布节点。", "已创建画布节点"],
    canvas_nodes_configure: ["正在配置生成参数。", "已配置生成参数"],
    canvas_node_configure: ["正在配置生成参数。", "已配置生成参数"],
    canvas_node_update: ["正在更新画布内容。", "已更新画布内容"],
    canvas_edge_create: ["正在连接参考素材。", "已连接参考素材"],
    canvas_script_prepare: ["正在编写分镜表与分镜草案。", "已准备好分镜表"],
    canvas_script_rows_append: ["正在编排分镜。", "已编排分镜"],
    canvas_script_row_update: ["正在更新分镜。", "已更新分镜"],
    canvas_timeline_update: ["正在安排剪辑时间线。", "已保存剪辑时间线"],
    canvas_timeline_render: ["正在提交成片合成。", "已提交成片合成"],
    canvas_timeline_deliver: ["正在合成视频并保存可编辑工程。", "已完成交付操作"],
    canvas_generation_propose: ["正在准备生成方案。", "已准备生成方案"],
    skill_script_run: ["正在准备技能脚本。", "已完成技能脚本操作"],
    workspace_storage_inspect: ["正在扫描工作区存储占用。", "已扫描工作区存储占用"],
    workspace_storage_cleanup: ["正在清理工作区存储空间。", "已完成工作区存储清理"],
};

/** 只显示官方活动和已核对的操作回执，不把工具完成等同于创作质量验收。 */
export function assistantLifecycleText(event: Pick<AgentLifecycleEvent, "phase" | "toolName" | "success" | "stage" | "saved" | "total"> | string | null | undefined): string | null {
    const phase = typeof event === "string" ? event : event?.phase;
    switch (phase) {
        case "business": {
            if (!event || typeof event === "string") return null;
            const count = Number.isSafeInteger(event.total) && event.total! > 0 && event.total! <= 1000 &&
                Number.isSafeInteger(event.saved) && event.saved! >= 0 && event.saved! <= event.total!
                ? ` ${event.saved}/${event.total} 个任务的结果已保存。` : "";
            switch (event.stage) {
                case "processing": return `正在生成素材。${count}`;
                case "downloading": return `正在取回生成结果。${count}`;
                case "saving": return `生成已有结果，正在保存文件。${count}`;
                case "saved": return "文件已保存，正在继续处理。";
                case "binding": return "文件已保存，正在更新画布。";
                case "rendering": return "正在合成视频。";
                case "exporting": return "视频已可用，正在导出可编辑工程。";
                case "checking": return "正在检查时间线。";
                case "observation_unavailable": return "原任务已保留，进度暂时无法读取。";
                default: return null;
            }
        }
        case "tool": case "tool_end": {
            const tool = typeof event === "string" ? "" : event?.toolName?.replaceAll(".", "_") || "";
            const activity = ASSISTANT_TOOL_ACTIVITY[tool] || (tool.startsWith("mcp__") ? (() => {
                const label = assistantActionLabel(tool);
                return [`正在${label}。`, `已完成${label}`] as [string, string];
            })() : undefined);
            if (!activity) return null;
            if (phase === "tool") return activity[0];
            return typeof event !== "string" && event?.success === true
                ? `${activity[1]}，正在继续制作。` : "正在核对操作结果，继续处理。";
        }
        case "compaction":
            return "正在整理对话内容，方便继续。";
        case "approval":
            return "等待你确认继续执行。";
        case "retry":
            return "模型暂时没响应，正在再试一次。";
        default:
            return null;
    }
}

/** 这里只提供继续对话入口，不重发原请求，也不保证后台任务已恢复。 */
export function assistantTurnCanContinue(reason: string | null | undefined): boolean {
    return [
        "turn_timeout",
        "turn_interrupted",
        "turn_request_budget_exhausted",
        "turn_tool_step_budget_exhausted",
        "partial_output_stream_interrupted",
        "model_output_truncated",
        "stream_ended_without_finish_reason",
        "upstream_eof_before_first_byte",
        "stream_idle_timeout",
        "provider_rate_limited",
        "provider_unavailable",
        "model_request_failed",
        "model_error",
        "model_network_error",
        "provider_error",
    ].includes(reason || "");
}

export const ASSISTANT_CONTINUE_PROMPT = "继续完成上一条要求。先检查当前画布和已经完成的操作，保留已有结果；不要重复创建节点或重新提交已开始的生成任务。";
export const ASSISTANT_UNDONE_INCOMPLETE_TEXT = "这一轮未完成，已经产生的画布改动已撤销。";

const REASONING_TAG_PREFIXES = ["</thinking>", "<thinking>", "</think>", "<think>"];

function stripDanglingReasoningTag(text: string) {
    const start = text.lastIndexOf("<");
    return start >= 0 && REASONING_TAG_PREFIXES.some((tag) => tag.startsWith(text.slice(start).toLowerCase()))
        ? text.slice(0, start) : text;
}

/**
 * 官方会话把推理放在独立的 thinking 块里，不进入回复。
 * 有的模型仍把 <thinking> 或 <think> 直接写进正文；那是草稿，不是给用户的话。
 * 代码示例里的同名标记保留。未闭合的思考区块隐藏到正文末尾，不猜测答案起点。
 */
export function assistantVisibleReply(text: string): string {
    const tokens = /\x60+|~{3,}|<\/?(?:think|thinking)>/gi;
    const reasoning: string[] = [];
    let output = "";
    let index = 0;
    for (let token = tokens.exec(text); token; token = tokens.exec(text)) {
        if (!reasoning.length) output += text.slice(index, token.index);
        const marker = token[0];
        index = tokens.lastIndex;
        if (marker[0] === "\x60" || marker[0] === "~") {
            const delimiters = new RegExp(`${marker[0]}+`, "g");
            delimiters.lastIndex = index;
            let end = delimiters.exec(text);
            while (end && (marker.length >= 3 ? end[0].length < marker.length : end[0].length !== marker.length)) {
                end = delimiters.exec(text);
            }
            index = end ? delimiters.lastIndex : text.length;
            if (!reasoning.length) output += text.slice(token.index, index);
            tokens.lastIndex = index;
        } else if (marker[1] !== "/") {
            reasoning.push(marker.slice(1, -1).toLowerCase());
        } else if (reasoning.at(-1) === marker.slice(2, -1).toLowerCase()) {
            reasoning.pop();
        }
    }
    if (!reasoning.length) output += stripDanglingReasoningTag(text.slice(index));
    return output.trim();
}

/** 修改看节点，连线看两端；媒体读取失败会影响审片结论，按同一片段判断是否后来成功。 */
function assistantActionTarget(call: AgentToolCall): string | null {
    const args = call.args || {};
    switch (call.tool) {
        case "media.overview":
        case "media.inspect":
        case "media.check":
        case "media_overview":
        case "media_inspect":
        case "media_check":
            return `media:${JSON.stringify(args)}`;
        case "canvas.node.update":
            return `update:${String(args.nodeId ?? "")}`;
        case "canvas.timeline.update":
            return "timeline";
        case "canvas.edge.create":
            return `edge:${String(args.fromNodeId ?? "")}>${String(args.toNodeId ?? "")}`;
        case "canvas.nodes.create":
            // 模型重试新建时常会调整标题或数量：之后任何一次新建成功都算这一步已完成。
            return "create";
        case "canvas.generation.propose":
            return `propose:${Array.isArray(args.nodeIds) ? args.nodeIds.join("|") : ""}`;
        default:
            return null;
    }
}

function mediaCallResolvedResourceId(
    call: AgentToolCall,
    context?: { nodes?: CanvasNodeData[]; attachments?: ReadonlyArray<{ nodeId?: string; assetId?: string; resourceId?: string }> },
): string {
    const args = call.args || {};
    const direct = String(
        args.resourceId
        || call.mediaFacts?.source?.resourceId
        || call.mediaEvidence?.[0]?.source?.resourceId
        || "",
    ).trim();
    if (direct) return direct;
    const nodeId = typeof args.nodeId === "string" ? args.nodeId.trim() : "";
    if (nodeId) {
        const matchedNode = context?.nodes?.find((node) => node.id === nodeId);
        const storageKey = matchedNode?.metadata?.storageKey?.trim() || "";
        if (storageKey.startsWith("resource:")) {
            return storageKey.slice("resource:".length).trim();
        }
        const matchedAttachment = context?.attachments?.find((item) => item.nodeId === nodeId && item.resourceId);
        if (matchedAttachment?.resourceId) return matchedAttachment.resourceId.trim();
    }
    const assetId = typeof args.assetId === "string" ? args.assetId.trim() : "";
    if (assetId) {
        const matchedAttachment = context?.attachments?.find((item) => item.assetId === assetId && item.resourceId);
        if (matchedAttachment?.resourceId) return matchedAttachment.resourceId.trim();
    }
    return "";
}

/**
 * 这一轮里最后仍没做成的事：失败后又重试成功的步骤不再提示，
 * 同类失败合并成一句，避免把助手的中间重试当成错误摆给用户。
 */
export function assistantUnresolvedFailures(
    calls: AgentToolCall[] | undefined,
    context?: { nodes?: CanvasNodeData[]; attachments?: ReadonlyArray<{ nodeId?: string; assetId?: string; resourceId?: string }> },
): string[] {
    const list = calls || [];
    const counts = new Map<string, number>();
    list.forEach((call, index) => {
        if (!call.isError) return;
        const target = assistantActionTarget(call);
        if (!target) return;
        const resolved = list.slice(index + 1).some((later) => {
            if (later.isError || later.tool !== call.tool) return false;
            if (assistantActionTarget(later) === target) return true;
            // 有依赖关系的节点首次同批 propose 失败后，改用分步生产方案覆盖原全部节点，属于重试成功。
            if (call.tool === "canvas.generation.propose") {
                const beforeIds = Array.isArray(call.args?.nodeIds) ? call.args.nodeIds.map(String).filter(Boolean) : [];
                if (beforeIds.length === 0) return false;
                const covered = new Set<string>([
                    ...(Array.isArray(later.args?.nodeIds) ? later.args.nodeIds.map(String) : []),
                    ...(Array.isArray(later.args?.productionNodeIds) ? later.args.productionNodeIds.map(String) : []),
                ]);
                return beforeIds.every((id) => covered.has(id));
            }
            // 同一节点的 overview 补齐缺失 resourceId，或从 resourceId 切到可证实指向同一资源的 nodeId/assetId 后成功，属于原步骤的重试。
            // 不合并不同素材、片段、版本，也不让 overview 代替 inspect。
            if (!['media.overview', 'media_overview'].includes(call.tool)) return false;
            const before = call.args || {};
            const after = later.args || {};
            if (before.resourceId && !before.nodeId && !before.assetId && Boolean(after.nodeId || after.assetId)) {
                const resolvedResourceId = mediaCallResolvedResourceId(later, context);
                if (!resolvedResourceId || resolvedResourceId !== String(before.resourceId).trim()) {
                    return false;
                }
                const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
                keys.delete('resourceId');
                keys.delete('nodeId');
                keys.delete('assetId');
                return [...keys].every(key => JSON.stringify(before[key]) === JSON.stringify(after[key]));
            }
            if (before.resourceId || !after.resourceId || (!before.nodeId && !before.assetId)) return false;
            const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
            keys.delete('resourceId');
            return [...keys].every(key => JSON.stringify(before[key]) === JSON.stringify(after[key]));
        });
        if (resolved) return;
        const label = call.tool === "canvas.generation.propose" && /^production_seedream_multiple_outputs(?::|$)/.test(call.error || "")
            ? "整片制作暂不支持 Seedream 图层拆分或组图。请先在画布生成图片，再用已有图片继续制作。"
            : call.tool.replace("_", ".") === "media.inspect"
            ? call.args?.mode === "audio" ? "有音频片段听取未完成"
                : call.args?.mode === "video" ? "有视频片段查看未完成"
                    : !call.args?.mode || call.args.mode === "frames" ? "有素材的画面查看未完成" : `${assistantActionLabel(call.tool)}没有成功`
            : `${assistantActionLabel(call.tool)}没有成功`;
        counts.set(label, (counts.get(label) ?? 0) + 1);
    });
    return [...counts.entries()].map(([label, count]) => (count > 1 ? `${label}（${count} 处）` : label));
}

export function assistantScriptInterpreterLabel(interpreter: AssistantScriptProposal["interpreter"]): string {
    switch (interpreter) {
        case "python3":
            return "Python 3";
        case "bash":
            return "Bash";
        case "node":
            return "Node.js";
        default:
            return String(interpreter || "");
    }
}

export function assistantScriptProposalLines(proposal: AssistantScriptProposal, awaitingConfirmation = true): string[] {
    const skillTitle = proposal.version ? `${proposal.skillName}（${proposal.version}）` : proposal.skillName;
    const lines = [
        `运行技能脚本 · ${skillTitle}`,
        `脚本路径：${proposal.scriptPath}`,
        `运行方式：${assistantScriptInterpreterLabel(proposal.interpreter)}`,
        `启动参数：${proposal.args?.length ? proposal.args.join(" ") : "无"}`,
    ];
    if (proposal.hasStdin && proposal.stdinPreview) {
        lines.push(`标准输入：${proposal.stdinPreview}`);
    }
    if (proposal.note?.trim()) {
        lines.push(`说明：${proposal.note.trim()}`);
    }
    if (awaitingConfirmation) {
        lines.push(`在独立临时目录中运行，限时 ${proposal.timeoutSec || 120} 秒，不会修改已安装的技能文件，也不会读取你的模型密钥。`);
    }
    return lines;
}

export function assistantScriptResultStatusText(proposal: AssistantScriptProposal): string {
    const result = proposal.result;
    if (!result) {
        if (proposal.status === "running") return "正在运行脚本…";
        if (proposal.status === "cancelled") return "已停止运行";
        if (proposal.status === "failed") return "运行未成功";
        if (proposal.status === "completed") return "已完成";
        return "待确认";
    }
    const seconds = Math.max(0.1, Math.round((result.durationMs || 0) / 100) / 10);
    if (result.cancelled || proposal.status === "cancelled") return `已停止运行（耗时 ${seconds} 秒）`;
    if (result.timedOut) return `运行超时（限时 ${proposal.timeoutSec || 120} 秒）`;
    if (result.exitCode === 0 && proposal.status === "completed") return `已完成（耗时 ${seconds} 秒）`;
    return `运行未成功（退出码 ${result.exitCode}，耗时 ${seconds} 秒）`;
}
