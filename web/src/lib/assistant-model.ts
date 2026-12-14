import type { ModelProtocol } from "@/lib/model-protocols";
import {
    ASSISTANT_THINKING_LEVELS,
    normalizeAssistantThinkingLevels,
    type AssistantModelInfo,
    type AssistantThinkingLevel,
} from "@/services/api/agent-assistant-types";
import { decodeChannelModel, encodeChannelModel, modelOptionsFromChannels, normalizeModelOptionValue, type AiConfig, type ModelChannel } from "@/stores/use-config-store";

/**
 * 画布助手只能走这几种对话协议：它需要多轮工具调用，
 * 生图/视频/音频协议和单轮补全协议都无法承载这个回路。
 */
export const ASSISTANT_MODEL_PROTOCOLS: ModelProtocol[] = [
    "chat-completion",
    "claude-api",
    "anthropic-messages",
    "claude-messages",
    "openai-response",
    "openai-responses",
    "responses",
    "gemini-generate-content",
    "google-gemini-generate-content",
];

/** 文本能力未显式声明协议时，优先按渠道接口格式映射，其余按 chat-completion 处理。 */
const DEFAULT_TEXT_PROTOCOL: ModelProtocol = "chat-completion";

function channelFallbackProtocol(channel: ModelChannel): ModelProtocol {
    const explicit = channel.interfaceType?.trim();
    if (explicit) return explicit;
    const apiFormat = String(channel.apiFormat || "").trim().toLowerCase();
    if (apiFormat === "claude" || apiFormat === "anthropic") return "claude-api";
    if (apiFormat === "gemini") return "gemini-generate-content";
    if (!apiFormat || apiFormat === "openai") return DEFAULT_TEXT_PROTOCOL;
    return "unsupported";
}

function protocolSupported(protocol: ModelProtocol | undefined, fallback: ModelProtocol = DEFAULT_TEXT_PROTOCOL) {
    return ASSISTANT_MODEL_PROTOCOLS.includes(protocol?.trim() || fallback);
}

function channelAssistantModels(channel: ModelChannel, defaultTextModel: string) {
    if (channel.enabled === false) return [];
    const fallbackProtocol = channelFallbackProtocol(channel);
    const channelModels = new Set(channel.models);
    const profiledModels = new Set((channel.modelProfiles || []).map((profile) => profile.model.trim()));
    const available = (channel.modelProfiles || [])
        .filter((profile) => profile.capability === "text" && protocolSupported(profile.protocol, fallbackProtocol))
        .map((profile) => profile.model.trim())
        .filter((model) => model && channelModels.has(model));
    const isCustomChannel = channel.scope !== "system" && !channel.pinned && !channel.credentialRef;
    if (isCustomChannel && fallbackProtocol === "claude-api") {
        // Claude / Anthropic Messages 协议纯文本，无 modelProfiles 的历史或助手新增渠道也直接可选。
        for (const model of channel.models) {
            const trimmed = model.trim();
            if (trimmed && !profiledModels.has(trimmed) && !available.includes(trimmed)) {
                available.push(trimmed);
            }
        }
    }
    const textSelection = decodeChannelModel(defaultTextModel);
    if (isCustomChannel &&
        textSelection?.channelId === channel.id && channel.models.includes(textSelection.model) &&
        !profiledModels.has(textSelection.model) && !available.includes(textSelection.model)) {
        if (protocolSupported(fallbackProtocol, fallbackProtocol)) available.push(textSelection.model);
    }
    return available.map((model) => encodeChannelModel(channel.id, model));
}

/** 助手可选模型包含自定义渠道里没有能力档案的默认文本模型。 */
export function assistantModelOptions(config: AiConfig): string[] {
    const generationModels = new Set(modelOptionsFromChannels(config.channels));
    const seen = new Set<string>();
    const options: string[] = [];
    const defaultTextModel = normalizeModelOptionValue(config.textModel, config.channels);
    for (const channel of config.channels) {
        for (const option of channelAssistantModels(channel, defaultTextModel)) {
            if (!generationModels.has(option) || seen.has(option)) continue;
            seen.add(option);
            options.push(option);
        }
    }
    return options;
}

/**
 * 归一化已保存的助手模型：空值表示跟随默认文本模型，
 * 无效值返回空值供界面提示，不代表可以改用另一模型。
 */
export function normalizeAssistantModel(config: AiConfig, value: unknown): string {
    const candidate = normalizeModelOptionValue(value, config.channels);
    if (!candidate || !decodeChannelModel(candidate)) return "";
    return assistantModelOptions(config).includes(candidate) ? candidate : "";
}

/** 助手实际使用的模型：未单独选择时跟随默认文本模型。 */
export function resolveAssistantModel(config: AiConfig): string {
    return normalizeAssistantModel(config, config.assistantModel || config.textModel);
}

/**
 * 当前助手模型实际支持的思考档位：
 * 1. 优先采用运行中宿主从 Pi SDK 读回的真实档位（需与当前选中模型一致）；
 * 2. 宿主尚未就绪或刚切模型时，回退到服务端 /v1/models 下发并落盘的 reasoningEfforts；
 * 3. 均未声明时（如未返回档位的第三方 BYOK 渠道），保留默认五档供用户调节。
 */
export function resolveAssistantSupportedThinkingLevels(
    config: AiConfig,
    selectedModel: string,
    hostModel?: AssistantModelInfo | null,
): AssistantThinkingLevel[] {
    const decoded = decodeChannelModel(selectedModel);
    const channel = decoded ? config.channels.find((item) => item.id === decoded.channelId) : undefined;
    const aliasedModel = decoded ? (channel?.modelAliases?.[decoded.model]?.trim() || decoded.model) : "";
    const hostMatchesSelected = Boolean(
        hostModel?.supportedThinkingLevels?.length && (
            !decoded ||
            (hostModel.channelId === decoded.channelId && hostModel.id === aliasedModel)
        ),
    );
    if (hostMatchesSelected) {
        const fromHost = normalizeAssistantThinkingLevels(hostModel?.supportedThinkingLevels);
        if (fromHost.length > 0) return fromHost;
    }
    const profile = channel?.modelProfiles?.find((item) => item.model.trim() === aliasedModel || (decoded && item.model.trim() === decoded.model));
    const fromCatalog = normalizeAssistantThinkingLevels(profile?.reasoningEfforts);
    if (fromCatalog.length > 0) return fromCatalog;
    return [...ASSISTANT_THINKING_LEVELS];
}
