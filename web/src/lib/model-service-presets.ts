import type { AiConfig, ModelChannel, ModelCapability } from "@/stores/use-config-store";
import { buildApiUrl, createModelChannel } from "@/stores/use-config-store";
import { defaultModelCapabilityConfig, hasUserModelCapability, hasVersionedModelCapability } from "@/lib/model-capabilities";
import { inferProtocolCapabilityFromModel, modelProtocolDefinition, modelProtocolDefinitionFor, protocolForEndpointHint, type ModelProtocolDefinition } from "@/lib/model-protocols";
import { modelCapabilityDefaultsForService, isOfficialLikeAI, isQisiAPI, likeAIEndpointError, normalizeServiceBaseUrl, QISI_API_BASE_URL, OFFICIAL_LIKEAI_BASE_URL } from "@/lib/likeai-service";
import { cleanChannelBaseUrl, isRawChannelBaseUrl } from "@/lib/channel-url";
import { catalogEndpointCapability, type ChannelModelCatalogItem } from "@/lib/channel-model-catalog";
import { serviceCredentialGuide } from "@/lib/service-credentials";
import {
    BUILTIN_PRESETS,
    COMPATIBLE_CANDIDATES,
    YSDUI_CHANNEL_ID,
    allKnownBuiltinPresets,
    builtinPreset,
    builtinProtocolsAvailable,
    isBuiltinPartnerLiveAt,
    subscribeBuiltinPresets,
    upgradeBuiltinModelProfile,
} from "@/lib/builtin-service-presets";

export type ModelServicePresetId = "compatible" | "openai" | "gemini" | "ark" | typeof YSDUI_CHANNEL_ID | (string & {});

export type ModelServicePresetItem = {
    id: ModelServicePresetId;
    readonly name: string;
    readonly subtitle: string;
    readonly icon: string;
    readonly baseUrl: string;
    readonly website?: string;
    apiFormat: "openai" | "gemini" | "likeai";
};

const QISI_SERVICE_PRESETS: readonly ModelServicePresetItem[] = [
    { id: "qisi-api", name: "qisi API", subtitle: "图片 · Seedance 视频", icon: "OpenAI", baseUrl: QISI_API_BASE_URL, apiFormat: "likeai" },
    { id: "likeai", name: "LikeAI", subtitle: "图片 · 视频 · 音频 · AI 超清", icon: "OpenAI", baseUrl: OFFICIAL_LIKEAI_BASE_URL, apiFormat: "likeai" },
];

const COMPATIBLE_PRESET: ModelServicePresetItem = {
    id: "compatible",
    name: "第三方模型服务",
    subtitle: "OpenAI 兼容 API · 中转服务",
    icon: "OpenAI",
    baseUrl: "",
    apiFormat: "openai",
};

const DIRECT_SERVICE_PRESETS: readonly ModelServicePresetItem[] = [
    { id: "openai", name: "OpenAI", subtitle: "文本 · 图片（Sora 已停用）", icon: "OpenAI", baseUrl: "https://api.openai.com/v1", apiFormat: "openai" },
    { id: "gemini", name: "Google Gemini", subtitle: "文本 · 图片（Veo 已停用）", icon: "Gemini", baseUrl: "https://generativelanguage.googleapis.com", apiFormat: "gemini" },
    { id: "ark", name: "火山方舟", subtitle: "文本 · 即梦图片 · Seedance 视频", icon: "Volcengine", baseUrl: "https://ark.cn-beijing.volces.com/api/v3", apiFormat: "openai" },
];

function makeBuiltinPresetEntry(id: string): ModelServicePresetItem {
    return {
        id,
        get name() {
            return builtinPreset(id)?.name ?? id;
        },
        get subtitle() {
            return builtinPreset(id)?.subtitle ?? "多模态算力服务";
        },
        get icon() {
            const raw = builtinPreset(id)?.icon;
            if (id === "ll2" && (!raw || raw === "OpenAI")) return "LL2";
            return raw ?? "OpenAI";
        },
        get baseUrl() {
            return builtinPreset(id)?.baseUrl ?? "";
        },
        get website() {
            const entry = builtinPreset(id);
            if (!entry || !isBuiltinPartnerLiveAt(entry)) return undefined;
            return entry.keysUrl ?? entry.websiteUrl;
        },
        apiFormat: "openai",
    };
}

function orderedBuiltinPresetIds(): string[] {
    return Object.entries(BUILTIN_PRESETS)
        .sort((a, b) => (a[1].order ?? 999) - (b[1].order ?? 999))
        .map(([id]) => id);
}

function orderedAllKnownPresetIds(): string[] {
    return allKnownBuiltinPresets()
        .sort((a, b) => (a[1].order ?? 999) - (b[1].order ?? 999))
        .map(([id]) => id);
}

export const MODEL_SERVICE_PRESETS: ModelServicePresetItem[] = [];

function syncModelServicePresetsArray() {
    MODEL_SERVICE_PRESETS.splice(
        0,
        MODEL_SERVICE_PRESETS.length,
        ...QISI_SERVICE_PRESETS,
        COMPATIBLE_PRESET,
        ...orderedAllKnownPresetIds().map((id) => makeBuiltinPresetEntry(id)),
        ...DIRECT_SERVICE_PRESETS,
    );
}
syncModelServicePresetsArray();
subscribeBuiltinPresets(syncModelServicePresetsArray);

/** 返回左侧「合作伙伴」分区展示的在期合作商列表；编辑已存渠道时保留该渠道所属的已到期或已下线合作商。 */
export function partnerServicePresets(includePresetId?: ModelServicePresetId, nowMs = Date.now()): ModelServicePresetItem[] {
    const items = orderedBuiltinPresetIds()
        .filter((id) => {
            const plugin = BUILTIN_PRESETS[id];
            if (!plugin || plugin.partner === false) return false;
            return isBuiltinPartnerLiveAt(plugin, nowMs) || id === includePresetId;
        })
        .map((id) => makeBuiltinPresetEntry(id));
    if (includePresetId && !items.some((item) => item.id === includePresetId)) {
        const retired = builtinPreset(includePresetId);
        if (retired && retired.partner !== false) {
            items.push(makeBuiltinPresetEntry(includePresetId));
        }
    }
    return items;
}

export function standardServicePresets(): ModelServicePresetItem[] {
    return [...QISI_SERVICE_PRESETS, COMPATIBLE_PRESET, ...DIRECT_SERVICE_PRESETS];
}

export function presetKeysUrl(id: ModelServicePresetId, nowMs = Date.now()): string | undefined {
    const entry = builtinPreset(id);
    return entry && isBuiltinPartnerLiveAt(entry, nowMs) ? entry.keysUrl : undefined;
}

export function presetPluginId(id: ModelServicePresetId): string | undefined {
    return builtinPreset(id)?.pluginId;
}

export function presetPromoText(id: ModelServicePresetId, nowMs = Date.now()): string | undefined {
    const entry = builtinPreset(id);
    return entry && isBuiltinPartnerLiveAt(entry, nowMs) ? entry.promoText : undefined;
}

export const CAPABILITY_LABELS: Record<ModelCapability, string> = { text: "文本", image: "图片", video: "视频", audio: "音频" };

/** 预设自带的模型数量；用于设置页说明文案，不再从渠道对象上读。 */
export function presetModelCount(id: ModelServicePresetId): number {
    return builtinPreset(id)?.models.length ?? 0;
}

export function builtinPresetDescription(id: ModelServicePresetId): string {
    return builtinPreset(id)?.presetDescription ?? "";
}

export function builtinPresetIntro(id: ModelServicePresetId): string {
    return builtinPreset(id)?.providerIntro ?? "";
}

export function isBuiltinPresetService(id: ModelServicePresetId): boolean {
    return Boolean(builtinPreset(id));
}

export function isTopazUpscaleChannel(channel: Pick<ModelChannel, "id" | "models">): boolean {
    return channel.id === "fal-topaz-upscale" || channel.models.some(model => model.replace(/^\/+/, "").startsWith("topaz/upscale/"));
}

/** Editing an endpoint must never re-use a saved credential across the HTTP LikeAI boundary. */
export function patchModelServiceConnection(channel: ModelChannel, patch: Partial<ModelChannel>): ModelChannel {
    const next = { ...channel, ...patch };
    if (patch.baseUrl === undefined) return next;
    const previousUrl = normalizeServiceBaseUrl(channel.baseUrl);
    const nextUrl = normalizeServiceBaseUrl(next.baseUrl);
    if (previousUrl === nextUrl || (previousUrl !== OFFICIAL_LIKEAI_BASE_URL && nextUrl !== OFFICIAL_LIKEAI_BASE_URL)) return next;
    return { ...next, apiKey: "", secretKey: "", headers: [], credentialRef: undefined, hasApiKey: false, hasSecretKey: false };
}

export function servicePresetFor(channel: ModelChannel): ModelServicePresetId {
    if (isQisiAPI(channel.baseUrl)) return "qisi-api";
    if (isOfficialLikeAI(channel.baseUrl)) return "likeai";
    if (builtinPreset(channel.id)) return channel.id as ModelServicePresetId;
    try {
        const parsed = new URL(channel.baseUrl.replace(/#$/, ""));
        const host = parsed.hostname.toLowerCase();
        for (const [id, plugin] of allKnownBuiltinPresets()) {
            if (plugin.hosts.includes(host) || plugin.hostSuffixes.some((suffix) => host.endsWith(suffix))) return id as ModelServicePresetId;
        }
        if (host === "api.openai.com") return "openai";
        // Google 官方 OpenAI 兼容入口（/v1beta/openai）保持通用兼容预设，避免被误切到 Gemini 原生协议。
        if (host === "generativelanguage.googleapis.com" && !/\/openai(?:\/|$)/i.test(parsed.pathname)) return "gemini";
        if (/^ark\.[a-z0-9-]+\.(?:volces|bytepluses)\.com$/.test(host)) return "ark";
    } catch { /* An unfinished connection has no provider identity yet. */ }
    return "compatible";
}

export function presetCatalogFor(id: ModelServicePresetId): ChannelModelCatalogItem[] {
    return (builtinPreset(id)?.models ?? []).map((item) => ({
        id: item.model,
        displayName: item.displayName,
        modelType: item.capability as ModelCapability,
    }));
}

// 内置接口自带的服务商预设（DeepSeek、Kimi 等）：同一种接口，只是名字和默认地址不同。
export type VendorPreset = { id: string; label: string; baseUrl: string; protocol: string };
export function vendorPresets(protocols: ModelProtocolDefinition[]): VendorPreset[] {
    const seen = new Set<string>();
    return protocols.flatMap((protocol) => protocol.enabled === false ? [] : (protocol.presets || []).map((preset) => ({ ...preset, protocol: protocol.value })))
        .filter((preset) => !seen.has(preset.id) && Boolean(seen.add(preset.id)));
}
export function vendorPresetFor(channel: Pick<ModelChannel, "baseUrl">, presets: VendorPreset[]): VendorPreset | undefined {
    const address = channel.baseUrl.trim().replace(/\/+$/, "").toLowerCase();
    return address ? presets.find((preset) => preset.baseUrl.replace(/\/+$/, "").toLowerCase() === address) : undefined;
}
export function createVendorPresetChannel(preset: VendorPreset, channelId: string): ModelChannel {
    return {
        ...createModelChannel({ id: channelId, apiFormat: "openai" }),
        name: preset.label,
        baseUrl: preset.baseUrl,
        interfaceType: preset.protocol,
    };
}

// 插件用 JS 接入的生成服务，在「选择服务商」里各占一项。
export function pluginServices(protocols: ModelProtocolDefinition[]): ModelProtocolDefinition[] {
    const seen = new Set<string>();
    return protocols.filter((item) => item.module && item.enabled !== false && !seen.has(item.value) && seen.add(item.value));
}

export function createPluginServiceChannel(service: ModelProtocolDefinition, channelId: string): ModelChannel {
    return {
        ...createModelChannel({ id: channelId, apiFormat: "openai" }),
        name: service.label,
        baseUrl: service.baseUrl || "",
        interfaceType: service.value,
    };
}

export function ysduiProtocolsAvailable(protocols: ModelProtocolDefinition[]): boolean {
    return builtinProtocolsAvailable(YSDUI_CHANNEL_ID, protocols);
}

export function createServicePresetChannel(id: ModelServicePresetId, channelId: string, protocols?: ModelProtocolDefinition[]): ModelChannel {
    const preset = MODEL_SERVICE_PRESETS.find((item) => item.id === id) ?? COMPATIBLE_PRESET;
    const plugin = builtinPreset(id);
    if (plugin) {
        // 新建预设渠道时还没有旧渠道；已有渠道的自定义模型由插件自己的同步流程合并。
        const built = plugin.buildChannel({ apiKey: "", baseUrl: preset.baseUrl, selectedModels: undefined, existingChannel: undefined });
        return {
            ...createModelChannel({ id: channelId, apiFormat: preset.apiFormat }),
            name: preset.name,
            baseUrl: preset.baseUrl,
            models: built.models,
            modelProfiles: built.modelProfiles.map((profile) => {
                const definition = protocols?.find((p) => p.value === profile.protocol && p.capability === profile.capability && p.enabled !== false);
                return {
                    ...profile,
                    capability: profile.capability as ModelCapability,
                    protocol: definition?.value,
                    authType: definition?.authType,
                    capabilityConfig: profile.capabilityConfig as NonNullable<ModelChannel["modelProfiles"]>[number]["capabilityConfig"],
                };
            }),
        };
    }
    return {
        ...createModelChannel({ id: channelId, apiFormat: preset.apiFormat }),
        name: id === "compatible" ? "" : preset.name,
        baseUrl: preset.baseUrl,
    };
}

function compatibleDefaultCandidatesForBaseUrl(baseUrl: string): Partial<Record<ModelCapability, string>> | undefined {
    try {
        const parsed = new URL(baseUrl.replace(/#$/, ""));
        const host = parsed.hostname.toLowerCase();
        const lowerPath = parsed.pathname.replace(/\/+$/, "").toLowerCase();
        const anthropicPath = lowerPath.endsWith("/v1") ? lowerPath.slice(0, -3) : lowerPath;
        // Anthropic 兼容入口（如 api.anthropic.com、.../anthropic、.../anthropic/v1、.../apps/anthropic）只接受 /v1/messages。
        if (host === "api.anthropic.com" || anthropicPath === "/anthropic" || anthropicPath.endsWith("/anthropic")) {
            return { ...COMPATIBLE_CANDIDATES, text: "claude-api" };
        }
        // 中转站 /v1beta 原生 Gemini 代理（不含 /v1beta/openai）默认走 Gemini 原生文本/生图协议；视频协议仍须显式选择。
        if (lowerPath === "/v1beta" || lowerPath.endsWith("/v1beta")) {
            return { ...COMPATIBLE_CANDIDATES, text: "gemini-generate-content", image: "gemini-image" };
        }
    } catch { /* ignore invalid or unfinished URL */ }
    return undefined;
}

// Endpoint metadata is a hint, only resolve to protocols the host actually offers.
export function serviceModelProfile(channel: ModelChannel, item: ChannelModelCatalogItem, protocols: ModelProtocolDefinition[], explicitCapability?: ModelCapability): NonNullable<ModelChannel["modelProfiles"]>[number] {
    const preset = channel.apiFormat === "gemini" ? "gemini" : servicePresetFor(channel);
    const plugin = builtinPreset(preset);
    const rawExisting = channel.modelProfiles?.find((profile) => profile.model === item.id);
    const existing = rawExisting ? upgradeBuiltinModelProfile(rawExisting, channel) : rawExisting;
    if (existing?.protocol && !explicitCapability) {
        const matching = protocols.filter((p) => p.value === existing.protocol && p.enabled !== false);
        if (matching.some((p) => p.module)) {
            const nextCapability = item.modelType || existing.capability;
            const usable = (nextCapability ? matching.find((p) => p.capability === nextCapability) : undefined) ?? matching[0];
            const capabilityChanged = Boolean(nextCapability && existing.capability && nextCapability !== existing.capability);
            const keepUser = hasUserModelCapability(existing) && !capabilityChanged;
            const keepVersioned = !capabilityChanged && hasVersionedModelCapability(existing, nextCapability);
            const nextConfig = keepUser || keepVersioned
                ? existing.capabilityConfig
                : (nextCapability === "image" || nextCapability === "video") && usable
                  ? defaultModelCapabilityConfig(usable.value, item.id, protocols)
                  : undefined;
            const inputModalities = item.inputModalities?.length ? item.inputModalities : existing.inputModalities;
            const reasoningEfforts = item.reasoningEfforts?.length ? item.reasoningEfforts : existing.reasoningEfforts;
            return {
                ...existing,
                displayName: item.displayName || existing.displayName,
                capability: nextCapability,
                protocol: usable?.value ?? existing.protocol,
                ...(inputModalities?.length ? { inputModalities } : {}),
                ...(reasoningEfforts?.length ? { reasoningEfforts } : {}),
                authType: usable ? usable.authType : existing.authType,
                capabilitySource: keepUser ? "user" : undefined,
                capabilityConfig: nextConfig,
            };
        }
        const definition = modelProtocolDefinition(existing.protocol, protocols);
        const usable = definition && definition.enabled !== false ? definition : undefined;
        const workflow = usable?.workflows?.find((w) => w.id === item.id && w.capability === "video");
        const projectedWorkflowConfig =
            workflow && !hasUserModelCapability(existing) && !hasVersionedModelCapability(existing, "video")
                ? defaultModelCapabilityConfig(usable!.value, item.id, protocols)
                : undefined;
        const repairedCapabilityConfig =
            projectedWorkflowConfig && JSON.stringify(projectedWorkflowConfig) !== JSON.stringify(existing.capabilityConfig)
                ? projectedWorkflowConfig
                : existing.capabilityConfig;
        const nextInputModalities = item.inputModalities?.length ? item.inputModalities : existing.inputModalities;
        const inputModalitiesChanged = JSON.stringify(nextInputModalities || []) !== JSON.stringify(existing.inputModalities || []);
        const nextReasoningEfforts = item.reasoningEfforts?.length ? item.reasoningEfforts : existing.reasoningEfforts;
        const reasoningEffortsChanged = JSON.stringify(nextReasoningEfforts || []) !== JSON.stringify(existing.reasoningEfforts || []);
        // 旧 ID 落盘时换成现在的 ID，下次打开就是新 ID。
        if (usable && (usable.value !== existing.protocol || usable.authType !== existing.authType || repairedCapabilityConfig !== existing.capabilityConfig || inputModalitiesChanged || reasoningEffortsChanged)) {
            return { ...existing, protocol: usable.value, authType: usable.authType, capabilityConfig: repairedCapabilityConfig, ...(nextInputModalities?.length ? { inputModalities: nextInputModalities } : {}), ...(nextReasoningEfforts?.length ? { reasoningEfforts: nextReasoningEfforts } : {}) };
        }
        const currentProtocol = existing.protocol;
        const fromBuiltin = plugin?.protocolPrefixes.some((prefix) => currentProtocol.startsWith(prefix)) ?? false;
        if (usable || !fromBuiltin) {
            return (inputModalitiesChanged || reasoningEffortsChanged) ? { ...existing, ...(nextInputModalities?.length ? { inputModalities: nextInputModalities } : {}), ...(nextReasoningEfforts?.length ? { reasoningEfforts: nextReasoningEfforts } : {}) } : existing;
        }
    }
    const presetModel = plugin?.models.find((presetItem) => presetItem.model === item.id);
    if (presetModel && (!explicitCapability || explicitCapability === presetModel.capability)) {
        const definition = protocols.find((protocol) => protocol.value === presetModel.protocol && protocol.capability === presetModel.capability && protocol.enabled !== false);
        return {
            ...existing,
            model: presetModel.model,
            displayName: existing?.displayName || presetModel.displayName,
            capability: presetModel.capability as ModelCapability,
            protocol: definition?.value,
            authType: definition ? definition.authType : existing?.authType,
            ...("defaultOptions" in presetModel && presetModel.defaultOptions ? { defaultOptions: presetModel.defaultOptions } : {}),
            capabilityConfig: existing?.capability === presetModel.capability && existing?.capabilityConfig
                ? existing.capabilityConfig
                : presetModel.capabilityConfig as NonNullable<ModelChannel["modelProfiles"]>[number]["capabilityConfig"],
        };
    }
    const fullvideoFull = ["sd-native-full-2.0", "sd-native-full-2.5", "原生不卡人脸-全参2.0", "原生不卡人脸-全参2.5"].includes(item.id);
    const capability = explicitCapability || existing?.capability || item.modelType || catalogEndpointCapability(item) || (fullvideoFull ? "video" : inferProtocolCapabilityFromModel(item.id));
    const baseCandidates: Partial<Record<ModelServicePresetId, Partial<Record<ModelCapability, string>>>> = {
        compatible: COMPATIBLE_CANDIDATES,
        "qisi-api": { text: "likeai-text", image: "likeai-image", video: "likeai-video", audio: "likeai-audio" },
        likeai: { text: "likeai-text", image: "likeai-image", video: "likeai-video", audio: "likeai-audio" },
        openai: { text: "openai-response", image: "openai-image", video: "newapi" },
        gemini: { text: "gemini-generate-content", image: "gemini-image", video: "gemini-veo" },
        ark: { text: "chat-completion", image: "volcengine-ark-image", video: "volcengine-ark-video" },
    };
    const urlDefaultCandidates = preset === "compatible" ? compatibleDefaultCandidatesForBaseUrl(channel.baseUrl) : undefined;
    const candidates = plugin?.candidates ?? urlDefaultCandidates ?? baseCandidates[preset] ?? {};
    const presetEndpointOverrides: Record<string, string> = {
        "openai-video": "newapi",
        "openai-videos": "newapi",
        "video-generations-json": "video-generations-json",
        "volcengine-ark-video": "volcengine-ark-video",
        ...(capability === "image" ? { gemini: "gemini-image" } : {}),
    };
    const endpoint = item.supportedEndpointTypes
        ?.map((value) => protocolForEndpointHint([value], presetEndpointOverrides))
        .find((id) => Boolean(id) && protocols.some((p) => p.value === id && p.capability === capability && p.enabled !== false));
    const inherited = modelProtocolDefinitionFor(channel.interfaceType, capability, protocols)?.value;
    let proposed = inherited || endpoint || candidates[capability];
    // Model names identify a family, not a provider's wire protocol. Ask the
    // user to select its contract unless the catalog explicitly declares it.
    if (fullvideoFull && capability === "video" && !inherited) proposed = item.supportedEndpointTypes?.includes("full-video") ? "full-video" : undefined;
    const definition = protocols.find((p) => p.value === proposed && p.capability === capability && p.enabled !== false);
    const protocol = definition?.value;
    const inputModalities = item.inputModalities?.length ? item.inputModalities : existing?.inputModalities;
    const reasoningEfforts = item.reasoningEfforts?.length ? item.reasoningEfforts : existing?.reasoningEfforts;
    const supportedEndpointTypes = item.supportedEndpointTypes?.length ? item.supportedEndpointTypes : existing?.supportedEndpointTypes;
    const mediaProtocolVersion = item.mediaProtocolVersion === "managed-media-v1" ? "managed-media-v1" : existing?.mediaProtocolVersion;
    return { ...existing, model: item.id, displayName: existing?.displayName || item.displayName, capability, protocol, ...(inputModalities?.length ? { inputModalities } : {}), ...(reasoningEfforts?.length ? { reasoningEfforts } : {}), ...(supportedEndpointTypes?.length ? { supportedEndpointTypes } : {}), ...(mediaProtocolVersion ? { mediaProtocolVersion } : {}), authType: definition ? definition.authType : existing?.authType, capabilitySource: existing?.capability === capability ? existing.capabilitySource : undefined, capabilityConfig: existing?.capability === capability && existing.capabilityConfig ? existing.capabilityConfig : (capability === "image" || capability === "video") && protocol ? modelCapabilityDefaultsForService(protocol, item.id, channel.baseUrl, protocols) : undefined };
}

export function channelAllowsEmptyAPIKey(channel: Pick<ModelChannel, "models" | "modelProfiles" | "interfaceType">, protocols?: ModelProtocolDefinition[]) {
    const models = (channel.models || []).map((model) => model.trim()).filter(Boolean);
    // 还没选模型时，按渠道默认接口判断；插件服务（如本机 ComfyUI）可能不需要密钥。
    if (!models.length) return Boolean(channel.interfaceType) && modelProtocolDefinition(channel.interfaceType, protocols)?.authType === "none";
    return models.every((model) => {
        const profile = channel.modelProfiles?.find((item) => item.model === model);
        const protocolId = profile?.protocol || channel.interfaceType;
        if (!protocolId) return false;
        const listed = modelProtocolDefinition(protocolId, protocols);
        const auth = listed ? listed.authType : profile?.authType;
        return auth === "none";
    });
}

export function serviceConnectionError(channel: ModelChannel, options?: { protocols?: ModelProtocolDefinition[]; requireCredential?: boolean }): string {
    const endpointError = channel.apiFormat === "likeai" && likeAIEndpointError(channel.baseUrl);
    if (endpointError) return endpointError;
    if (channel.referenceAssetOrigin?.trim()) {
        try {
            const origin = new URL(channel.referenceAssetOrigin.trim());
            if (!["https:", "http:"].includes(origin.protocol) || origin.username || origin.password || origin.search || origin.hash || origin.pathname !== "/") return "素材服务地址只填写源站，不包含路径、账号或查询参数。公网请使用 HTTPS；本机、局域网或 CGNAT 可使用 HTTP 和端口";
        } catch { return "请填写完整的素材服务地址"; }
    }
    try {
        const rawBaseUrl = channel.baseUrl.trim();
        const targetBaseUrl = isRawChannelBaseUrl(rawBaseUrl) ? cleanChannelBaseUrl(rawBaseUrl) : rawBaseUrl;
        const url = new URL(targetBaseUrl);
        if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return "请填写不含账号、查询参数或片段的 HTTP(S) 服务地址";
        if (/\/(chat\/completions|responses|images\/generations|models)\/?$/i.test(url.pathname)) return "请填写服务的基础地址，不要包含模型或生成接口路径";
    } catch { return "请填写完整的服务地址，例如 https://api.example.com/v1"; }
    if (options?.requireCredential !== false) {
        const credential = serviceCredentialGuide(channel, options?.protocols);
        if (credential.conflict) return credential.conflict;
        if (!channel.apiKey.trim() && !channel.hasApiKey && !channelAllowsEmptyAPIKey(channel, options?.protocols)) return `请填写 ${credential.apiKeyLabel}`;
        // 空的 Secret Key 栏有两种意思：还没填，或者后端已经存着一份（回读时被清空）。后端会把
        // 「这份密钥到底存没存」作为 hasApiKey/hasSecretKey 返回，只认这个标记，不靠
        // 「连接已经存在」推断——改协议后旧的空密钥仍然是空，后端沿用不了任何东西。
        if (credential.secretKeyRequired && !channel.secretKey?.trim() && channel.hasSecretKey !== true) return `请填写 ${credential.secretKeyLabel}：这个接口要两个密钥，缺一个会签名失败`;
    }
    return "";
}

export function modelCatalogRequestURL(channel: ModelChannel) {
    if (!channel.baseUrl.trim()) return "";
    try {
        if (channel.apiFormat === "likeai") return `${channel.baseUrl.replace(/\/+$/, "")}/task/models`;
        if (channel.apiFormat === "gemini") return `${channel.baseUrl.replace(/\/+$/, "").replace(/\/v1beta$/, "")}/v1beta/models`;
        return buildApiUrl(channel.baseUrl, "/models");
    } catch { return ""; }
}

export function mergeSavedServiceChannel<T extends Pick<AiConfig, "channels" | "model" | "imageModel" | "videoModel" | "textModel" | "audioModel" | "assistantModel" | "mediaReviewModel">>(
    latest: T,
    channel: ModelChannel,
): { channels: ModelChannel[]; baseConfig: T; mergedChannel: ModelChannel } {
    const preset = servicePresetFor(channel);
    const isSinglePreset = isBuiltinPresetService(preset);
    const exact = latest.channels.find((item) => item.id === channel.id);
    const existing = exact ?? (isSinglePreset ? latest.channels.find((item) => servicePresetFor(item) === preset) : undefined);
    const mergedChannel = existing ? { ...channel, id: existing.id } : channel;
    const removedIds = new Set<string>();
    if (existing && isSinglePreset) {
        for (const item of latest.channels) {
            if (item.id !== existing.id && servicePresetFor(item) === preset) {
                removedIds.add(item.id);
            }
        }
    }
    const channels = existing
        ? latest.channels
            .filter((item) => !removedIds.has(item.id))
            .map((item) => item.id === existing.id ? mergedChannel : item)
        : [...latest.channels, mergedChannel];
    const allowedModels = new Set(mergedChannel.models);
    const remapModel = (val?: string) => {
        if (!val || !existing || removedIds.size === 0) return val || "";
        for (const removedId of removedIds) {
            if (val.startsWith(`${removedId}::`)) {
                const modelName = val.slice(removedId.length + 2);
                return allowedModels.has(modelName) ? `${existing.id}::${modelName}` : "";
            }
        }
        return val;
    };
    const baseConfig = removedIds.size > 0
        ? {
            ...latest,
            model: remapModel(latest.model),
            imageModel: remapModel(latest.imageModel),
            videoModel: remapModel(latest.videoModel),
            textModel: remapModel(latest.textModel),
            audioModel: remapModel(latest.audioModel),
            assistantModel: remapModel(latest.assistantModel),
            mediaReviewModel: remapModel(latest.mediaReviewModel),
        }
        : latest;
    return { channels, baseConfig, mergedChannel };
}
