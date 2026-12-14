import { sanitizeChannelModelCatalogItem, type ChannelModelCatalogItem } from "@/lib/channel-model-catalog";
import { isBrowserWorkspace } from "@/services/browser-workspace";
import { fetchBrowserLikeAIModels } from "@/services/browser-likeai-client";
import { createChannelTransport } from "@/services/api/channel-transport";
import { readAxiosError, validateGeminiPayload } from "@/services/api/image-response";
import { geminiApiUrl, geminiHeaders } from "@/services/api/image-transport";
import { BeefTVConnectionChangedError, getBeefTVConnectionEpoch } from "@/services/api/beeftv-connection";
import { ApiError, http } from "@/services/api/request";
import { buildApiUrl, type AiConfig, type ModelChannel } from "@/stores/use-config-store";

const defaultGeminiConfig: Pick<AiConfig, "baseUrl" | "apiKey" | "apiFormat" | "model" | "systemPrompt"> = {
    baseUrl: "https://generativelanguage.googleapis.com",
    apiKey: "",
    apiFormat: "gemini",
    model: "",
    systemPrompt: "",
};

type GeminiModelPayload = { models?: Array<{ name?: string }> };
type OpenAIModelRecord = {
    id?: string;
    name?: string;
    display_name?: string;
    model_type?: string;
    supported_endpoint_types?: string[];
    input_modalities?: string[];
    inputModalities?: string[];
    reasoning_efforts?: unknown;
    reasoningEfforts?: unknown;
    video_capabilities?: unknown;
    image_capabilities?: unknown;
    image_capabilities_version?: string;
    video_capabilities_version?: string;
    video_pricing?: unknown;
    media_capabilities?: unknown;
    media_capabilities_version?: string;
};
type OpenAIModelPayload = { data?: OpenAIModelRecord[]; media_protocol?: { version?: string; supported_media_types?: string[] }; error?: { message?: string } };

async function fetchOpenAIModelCatalog(config: Pick<ModelChannel, "baseUrl" | "apiKey" | "apiFormat" | "headers" | "credentialRef">) {
    const payload = await createChannelTransport(config, "image").get<OpenAIModelPayload>(buildApiUrl(config.baseUrl, "/models"));
    const mediaProtocolVersion = payload.media_protocol?.version?.trim() === "managed-media-v1" ? "managed-media-v1" : undefined;
    const supportsManagedImage = Boolean(mediaProtocolVersion && payload.media_protocol?.supported_media_types?.includes("image"));
    return (payload.data || [])
        .map((model) => {
            const hasManagedMedia = Boolean(
                mediaProtocolVersion && (
                    model.media_capabilities ||
                    model.media_capabilities_version ||
                    (supportsManagedImage && (model.model_type === "image" || model.image_capabilities || model.image_capabilities_version))
                ),
            );
            return sanitizeChannelModelCatalogItem({
                id: model.id || model.name,
                displayName: model.display_name || model.name,
                modelType: model.model_type,
                supportedEndpointTypes: model.supported_endpoint_types,
                inputModalities: model.input_modalities ?? model.inputModalities,
                reasoningEfforts: model.reasoning_efforts ?? model.reasoningEfforts,
                imageCapabilities: model.image_capabilities,
                imageCapabilitiesVersion: model.image_capabilities_version,
                videoCapabilities: model.video_capabilities,
                videoCapabilitiesVersion: model.video_capabilities_version,
                videoPricing: model.video_pricing,
                mediaCapabilities: model.media_capabilities,
                mediaCapabilitiesVersion: model.media_capabilities_version,
                ...(hasManagedMedia ? { mediaProtocolVersion } : {}),
            });
        })
        .filter((item): item is ChannelModelCatalogItem => Boolean(item));
}

export async function fetchImageModels(config: Pick<AiConfig, "baseUrl" | "apiKey" | "apiFormat">) {
    try {
        if (config.apiFormat === "gemini") {
            const requestConfig = { ...defaultGeminiConfig, ...config };
            const payload = await createChannelTransport(requestConfig, "image").get<GeminiModelPayload>(geminiApiUrl(requestConfig), { headers: geminiHeaders(requestConfig) });
            validateGeminiPayload(payload);
            return (payload.models || [])
                .map((model) => model.name?.replace(/^models\//, ""))
                .filter((id): id is string => Boolean(id))
                .sort((a, b) => a.localeCompare(b));
        }
        const catalog = await fetchOpenAIModelCatalog(config);
        return catalog.map((model) => model.id).sort((a, b) => a.localeCompare(b));
    } catch (error) {
        throw new Error(readAxiosError(error, "读取模型失败"));
    }
}

export type ChannelModelFetchResult = { models: string[]; catalog: ChannelModelCatalogItem[] };

export async function fetchChannelModels(channel: ModelChannel, viaBackend = false, signal?: AbortSignal): Promise<ChannelModelFetchResult> {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    if (isBrowserWorkspace() && channel.apiFormat === "likeai") {
        const result = await fetchBrowserLikeAIModels(channel.apiKey, channel.baseUrl, signal);
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
        return result;
    }
    const managed = channel.id === "beeftv" && (channel.pinned || Boolean(channel.credentialRef));
    const connectionEpoch = getBeefTVConnectionEpoch();
    if (managed || channel.apiFormat === "likeai") {
        viaBackend = true;
    }
    if (!viaBackend) {
        if (channel.apiFormat !== "gemini") {
            const catalog = await fetchOpenAIModelCatalog(channel);
            return { models: catalog.map((item) => item.id).sort((a, b) => a.localeCompare(b)), catalog };
        }
        const models = await fetchImageModels(channel);
        return { models, catalog: models.map((id) => ({ id })) };
    }
    try {
        // 登录态由同源后端代取模型目录，避免每个 OpenAI 兼容服务分别维护浏览器 CORS 白名单。
        const result = await http.post<{ models?: Array<string | ChannelModelCatalogItem> }>(managed ? "/beeftv/connection/models" : "/ai/models", managed ? {} : {
            baseUrl: channel.baseUrl,
            apiKey: managed ? "" : channel.apiKey,
            apiFormat: channel.apiFormat,
            headers: channel.headers,
            channelId: managed ? channel.id : undefined,
            credentialRef: managed ? "beeftv" : undefined,
            // 渠道用插件 JS 接口时，后端改由插件列出模型。
            protocol: channel.interfaceType || undefined,
        }, { timeout: 30_000, signal });
        if (managed && connectionEpoch !== getBeefTVConnectionEpoch()) throw new BeefTVConnectionChangedError();
        const catalog = new Map<string, ChannelModelCatalogItem>();
        for (const item of result.models || []) {
            const entry = typeof item === "string" ? sanitizeChannelModelCatalogItem({ id: item }) : sanitizeChannelModelCatalogItem(item);
            if (!entry) continue;
            const existing = catalog.get(entry.id);
            catalog.set(entry.id, existing || entry);
        }
        // Managed BeefTV catalog order is server-curated; preserve it instead of sorting alphabetically.
        const models = managed ? Array.from(catalog.keys()) : Array.from(catalog.keys()).sort((a, b) => a.localeCompare(b));
        const sortedCatalog = managed ? Array.from(catalog.values()) : Array.from(catalog.values()).sort((a, b) => a.id.localeCompare(b.id));
        return { models, catalog: sortedCatalog };
    } catch (error) {
        // The backend has already classified and sanitized catalogue errors.
        // Running generation-error classification again turns a precise 502
        // auth/unsupported-catalog message into a generic unavailable message.
        if (error instanceof ApiError || error instanceof BeefTVConnectionChangedError || (error instanceof DOMException && error.name === "AbortError")) throw error;
        throw new Error(readAxiosError(error, "读取模型失败"));
    }
}
