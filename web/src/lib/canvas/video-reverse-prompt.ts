import { nanoid } from "nanoid";

import { NODE_DEFAULT_SIZE } from "@/constant/canvas";
import { findAvailableGenerationGroupPosition } from "@/lib/canvas/canvas-generation-layout";
import { isDedicatedMediaToolCapability, type MediaCapabilities } from "@/lib/media-capabilities";
import { modelCapabilityConfigFor } from "@/lib/model-capabilities";
import type { FactOutputMode } from "@/services/api/operations";
import { encodeChannelModel, modelOptionName, type AiConfig } from "@/stores/use-config-store";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData } from "@/types/canvas";

export type FactOutputModeOption = {
    value: FactOutputMode;
    label: string;
    shortLabel: string;
    description: string;
};

export const FACT_OUTPUT_MODE_OPTIONS: readonly FactOutputModeOption[] = [
    {
        value: "video_prompt",
        label: "视频生片提示词",
        shortLabel: "视频提示词",
        description: "按目标模型方言直接编译为可粘贴生片的提示词",
    },
    {
        value: "storyboard_table",
        label: "结构化分镜表",
        shortLabel: "分镜表",
        description: "逐镜头输出时间轴、景别、运镜、画面与声音笔记",
    },
    {
        value: "frame_and_video",
        label: "首帧图 + 视频双词",
        shortLabel: "首帧+视频",
        description: "先用生图模型锁死首帧画风与构图，再图生视频",
    },
    {
        value: "style_dna",
        label: "风格与运镜 DNA",
        shortLabel: "风格 DNA",
        description: "提炼影调、配色、光影、镜头语言与剪辑节奏，跨镜头复用",
    },
    {
        value: "fact_json",
        label: "结构化事实 JSON",
        shortLabel: "事实 JSON",
        description: "输出完整 MediaFactIR JSON，供 Agent 或脚本二次处理",
    },
];

export type ReverseTargetModelOption = {
    value: string;
    label: string;
    dialectFamily: string;
    configured: boolean;
};

const CANONICAL_TARGET_PRESETS: ReadonlyArray<{ value: string; label: string; dialectFamily: string }> = [
    { value: "seedance-2.5", label: "Seedance 2.5（支持 30s 时间戳分镜）", dialectFamily: "seedance-2.5" },
    { value: "seedance-2.0", label: "Seedance 2.0（去时间戳 · 超 15s 自动分段）", dialectFamily: "seedance-2.0" },
    { value: "happywan", label: "HappyWan（元素替换 4 段式）", dialectFamily: "happywan" },
    { value: "kling-3.0", label: "Kling 3.0（多镜头分镜）", dialectFamily: "kling-3.0" },
    { value: "wan-3.0", label: "Wan 3.0（15s 连贯动作）", dialectFamily: "wan-3.0" },
    { value: "minimax-h3", label: "MiniMax Hailuo（短镜头高动态）", dialectFamily: "minimax-h3" },
];

export function inferTargetDialectFamily(rawModel: string): string {
    const lower = modelOptionName(rawModel || "").trim().toLowerCase();
    if (!lower) return "seedance-2.5";
    if (lower.includes("happywan") || lower.includes("happy-wan")) return "happywan";
    if (lower.includes("seedance") && (lower.includes("2.5") || lower.includes("2-5"))) return "seedance-2.5";
    if (lower.includes("seedance")) return "seedance-2.0";
    if (lower.includes("kling-video-v3") || lower.includes("kling-v3") || lower.includes("kling-3")) return "kling-3.0";
    if (lower.includes("kling")) return "kling";
    if (lower.includes("wan3") || lower.includes("wan-3")) return "wan-3.0";
    if (lower.includes("wan")) return "wan";
    if (lower.includes("hailuo") || lower.includes("minimax") || /\bh3\b/.test(lower)) return "minimax-h3";
    return "generic";
}

export function targetModelDialectHint(rawModel: string): string {
    switch (inferTargetDialectFamily(rawModel)) {
        case "seedance-2.5":
            return "支持最长 30 秒单段生成，保留逐镜头时间戳分镜与原生多轨音效/对白描述。";
        case "seedance-2.0":
            return "自动去除时间码改写为连贯画面叙述；原片超过 15 秒时自动拆为 Part 1 / Part 2。";
        case "happywan":
            return "输出 4 段式元素替换提示词（替换目标 + 清除原特征 + 严保环境与节奏 + 音轨要求），可直接连原视频运行元素替换。";
        case "kling-3.0":
            return "按 Kling 多镜头（Shot 1 / Shot 2…）结构编排运镜与动作，超 15 秒自动分段。";
        case "wan-3.0":
            return "聚焦 15 秒内主体运动、光影层次与连贯镜头描述，超长自动分段。";
        case "minimax-h3":
            return "按 10 秒短镜头切分，强调清晰动态变化与镜头推进节奏。";
        default:
            return "输出结构清晰、去冗余的通用视频生成提示词，可按需一键切换其他模型方言。";
    }
}

export function buildReverseTargetModelOptions(config: AiConfig): ReverseTargetModelOption[] {
    const options: ReverseTargetModelOption[] = [];
    const seenValues = new Set<string>();
    const seenFamilies = new Set<string>();

    for (const channel of config.channels || []) {
        if (channel.enabled === false) continue;
        for (const model of channel.models || []) {
            const profile = channel.modelProfiles?.find((item) => item.model === model);
            if (profile?.capability !== "video") continue;
            if (isDedicatedMediaToolCapability(profile.mediaCapabilities as MediaCapabilities | undefined)) continue;
            const value = encodeChannelModel(channel.id, model);
            if (seenValues.has(value)) continue;
            seenValues.add(value);
            const family = inferTargetDialectFamily(model);
            seenFamilies.add(family);
            options.push({
                value,
                label: model,
                dialectFamily: family,
                configured: true,
            });
        }
    }

    for (const preset of CANONICAL_TARGET_PRESETS) {
        if (seenFamilies.has(preset.dialectFamily)) continue;
        options.push({
            value: preset.value,
            label: preset.label,
            dialectFamily: preset.dialectFamily,
            configured: false,
        });
    }
    return options;
}

export function defaultReverseTargetModel(config: AiConfig): string {
    if (config.videoModel?.trim()) return config.videoModel.trim();
    const configured = buildReverseTargetModelOptions(config).find((item) => item.configured);
    return configured?.value || "seedance-2.5";
}

export function resolveWorkspaceVideoModelForTarget(config: AiConfig, targetModel: string): string {
    const trimmed = targetModel.trim();
    if (!trimmed) return config.videoModel || "";
    const configuredOptions = buildReverseTargetModelOptions(config).filter((item) => item.configured);
    const exact = configuredOptions.find((item) => item.value === trimmed || modelOptionName(item.value).toLowerCase() === trimmed.toLowerCase());
    if (exact) return exact.value;
    const family = inferTargetDialectFamily(trimmed);
    const sameFamily = configuredOptions.find((item) => item.dialectFamily === family);
    if (sameFamily) return sameFamily.value;
    return config.videoModel || configuredOptions[0]?.value || "";
}

export function buildReversePromptResultTitle(sourceTitle: string, outputMode: FactOutputMode, targetModel?: string): string {
    const base = (sourceTitle || "视频").trim().slice(0, 18);
    const modeSpec = FACT_OUTPUT_MODE_OPTIONS.find((item) => item.value === outputMode);
    const modeLabel = modeSpec?.shortLabel || "反推结果";
    if (outputMode === "video_prompt" || outputMode === "frame_and_video") {
        const shortModel = modelOptionName(targetModel || "").trim();
        return shortModel ? `${base} · ${modeLabel} (${shortModel})` : `${base} · ${modeLabel}`;
    }
    return `${base} · ${modeLabel}`;
}

function resolveClipSecondsForModel(
    config: AiConfig,
    modelOption: string,
    rawSec: number,
    fallbackCapSec: number,
    preferAdaptive: boolean,
): string {
    const duration = modelOption ? modelCapabilityConfigFor(config, modelOption).video?.duration : undefined;
    if (preferAdaptive && duration?.values?.includes(-1)) return "-1";
    const clampedTarget = Math.max(4, Math.min(fallbackCapSec, Math.round(rawSec) || 10));
    const positiveValues = (duration?.values || []).filter((item) => item > 0).sort((a, b) => a - b);
    if (positiveValues.length > 0) {
        return String(positiveValues.find((item) => item >= clampedTarget) ?? positiveValues[positiveValues.length - 1]!);
    }
    const minSec = duration?.min && duration.min > 0 ? duration.min : 4;
    const maxSec = duration?.max && duration.max >= minSec ? duration.max : fallbackCapSec;
    return String(Math.max(minSec, Math.min(maxSec, clampedTarget)));
}

function resolveClipSizeForModel(config: AiConfig, modelOption: string, preferAdaptive: boolean): string {
    const videoCap = modelOption ? modelCapabilityConfigFor(config, modelOption).video : undefined;
    const values = videoCap?.ratios || [];
    if (preferAdaptive && values.includes("adaptive")) return "adaptive";
    if (values.includes("16:9")) return "16:9";
    if (videoCap?.defaultRatio) return videoCap.defaultRatio;
    return values[0] || (preferAdaptive ? "adaptive" : "16:9");
}

export function buildDownstreamVideoNodesFromReversePrompt(
    textNode: CanvasNodeData,
    config: AiConfig,
    existingNodes: CanvasNodeData[] = [],
): { nodes: CanvasNodeData[]; connections: CanvasConnection[] } | null {
    const state = textNode.metadata?.videoReversePrompt;
    if (!state) return null;
    const compiled = state.compiled;
    const targetFamily = state.targetFamily || inferTargetDialectFamily(state.targetModel);
    const resolvedModel = resolveWorkspaceVideoModelForTarget(config, state.targetModel);
    const videoCap = resolvedModel ? modelCapabilityConfigFor(config, resolvedModel).video : undefined;
    const sourceNodeAlive = Boolean(
        state.sourceNodeId && (existingNodes.length === 0 || existingNodes.some((item) => item.id === state.sourceNodeId)),
    );
    const isReplaceElement =
        state.outputMode === "video_prompt" &&
        targetFamily === "happywan" &&
        Boolean(videoCap?.operations.includes("replace_element")) &&
        sourceNodeAlive;

    const rawParts =
        compiled?.parts && compiled.parts.length > 0
            ? compiled.parts
            : [
                  {
                      partIndex: 1,
                      startSec: 0,
                      endSec: Math.max(5, Math.round(state.factIR.mediaMeta.analyzedSec || state.factIR.mediaMeta.durationSec || 10)),
                      prompt: (compiled?.videoPrompt || textNode.metadata?.content || "").trim(),
                  },
              ];
    const parts = rawParts.filter((part) => part.prompt.trim().length > 0);
    if (parts.length === 0) return null;

    const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Video];
    const gapX = 96;
    const gapY = 36;
    const groupHeight = parts.length * spec.height + Math.max(0, parts.length - 1) * gapY;
    const origin = existingNodes.length
        ? findAvailableGenerationGroupPosition(
              existingNodes,
              { x: textNode.position.x + textNode.width + gapX, y: textNode.position.y },
              { width: spec.width, height: groupHeight },
          )
        : { x: textNode.position.x + textNode.width + gapX, y: textNode.position.y };
    const startX = origin.x;
    const baseY = origin.y;
    const nodes: CanvasNodeData[] = [];
    const connections: CanvasConnection[] = [];

    for (let i = 0; i < parts.length; i += 1) {
        const part = parts[i]!;
        const seconds = resolveClipSecondsForModel(
            config,
            resolvedModel,
            part.endSec - part.startSec,
            compiled?.maxClipSec || 15,
            isReplaceElement,
        );
        const size = resolveClipSizeForModel(config, resolvedModel, isReplaceElement);
        const nodeId = nanoid();
        const title =
            parts.length > 1
                ? `${textNode.title || "反推生片"} · Part ${part.partIndex}`
                : `${isReplaceElement ? "元素替换" : "反推生片"} · ${modelOptionName(resolvedModel || state.targetModel) || "视频"}`;
        nodes.push({
            id: nodeId,
            type: CanvasNodeType.Video,
            title: title.slice(0, 36),
            position: { x: startX, y: baseY + i * (spec.height + gapY) },
            width: spec.width,
            height: spec.height,
            metadata: {
                status: "idle",
                model: resolvedModel || undefined,
                prompt: part.prompt,
                composerContent: part.prompt,
                seconds,
                size,
                generateAudio: state.includeAudio ? "true" : "false",
                watermark: "false",
                draft: "false",
                ...(isReplaceElement ? { videoEditOperation: "replace_element" as const } : {}),
                generatedFromNodeId: textNode.id,
            },
        });
        connections.push({ id: nanoid(), fromNodeId: textNode.id, toNodeId: nodeId });
        if (isReplaceElement && state.sourceNodeId) {
            connections.push({ id: nanoid(), fromNodeId: state.sourceNodeId, toNodeId: nodeId });
        }
    }

    return { nodes, connections };
}
