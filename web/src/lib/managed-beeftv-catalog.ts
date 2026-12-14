import { canonicalChannelModel, filterModelsByCapability, modelOptionsFromChannels, type AiConfig, type ModelChannel } from "@/stores/use-config-store";

export function shouldRefreshBeefTVCatalog(previous: string | undefined, next: string) {
    if (next === "connected" && previous !== "connected") return true;
    return next === "disconnected" && Boolean(previous) && previous !== "disconnected";
}

export function canAdoptManagedMediaReview(options: {
    beforeMediaReview: string;
    currentMediaReview: string;
    hadUnsavedLocalEdit: boolean;
    isDirty: boolean;
    serverRevision: number;
    localRevision: number;
}) {
    return (
        !options.hadUnsavedLocalEdit &&
        !options.isDirty &&
        options.serverRevision >= options.localRevision &&
        !options.currentMediaReview &&
        options.currentMediaReview === options.beforeMediaReview
    );
}

export function mergeManagedBeefTVCatalog(
    current: AiConfig,
    server: AiConfig,
    adoptAuthorizedAssistant = false,
    adoptManagedMediaReview = false,
): AiConfig {
    const serverBeef = server.channels.find((channel) => channel.id === "beeftv");
    const serverIds = new Set(server.channels.map((channel) => channel.id));
    let found = false;
    // 固定服务由后端维护，重连后移除的旧官方服务也从本地目录移除。
    const channels = current.channels.filter((channel) => !channel.pinned || serverIds.has(channel.id)).map((channel) => {
        if (channel.id !== "beeftv") return channel;
        found = true;
        if (!serverBeef) {
            return { ...channel, models: [], modelProfiles: [], apiKey: "", secretKey: "", credentialRef: undefined, hasApiKey: false, hasSecretKey: false };
        }
        return {
            ...channel,
            name: serverBeef.name || channel.name,
            ...(serverBeef.publicAlias !== undefined ? { publicAlias: serverBeef.publicAlias } : {}),
            ...(serverBeef.sortOrder !== undefined ? { sortOrder: serverBeef.sortOrder } : {}),
            ...(serverBeef.modelAliases !== undefined ? { modelAliases: { ...serverBeef.modelAliases } } : {}),
            ...(serverBeef.presetVersion !== undefined ? { presetVersion: serverBeef.presetVersion } : {}),
            ...(serverBeef.interfaceType !== undefined ? { interfaceType: serverBeef.interfaceType } : {}),
            apiFormat: serverBeef.apiFormat || channel.apiFormat,
            models: [...(serverBeef.models || [])],
            modelProfiles: (serverBeef.modelProfiles || []).map((item) => ({ ...item })),
            apiKey: "",
            secretKey: "",
            credentialRef: serverBeef.credentialRef,
            legacyIds: serverBeef.legacyIds,
            hasApiKey: serverBeef.hasApiKey,
            hasSecretKey: serverBeef.hasSecretKey,
            baseUrl: serverBeef.baseUrl || channel.baseUrl,
            ...(serverBeef.referenceAssetOrigin !== undefined ? { referenceAssetOrigin: serverBeef.referenceAssetOrigin } : {}),
        };
    });
    if (serverBeef && !found) {
        channels.unshift({
            ...serverBeef,
            apiKey: "",
            secretKey: "",
            models: [...(serverBeef.models || [])],
            modelProfiles: (serverBeef.modelProfiles || []).map((item) => ({ ...item })),
        });
    }
    const mergedPreferences = current.userModelPreferences || server.userModelPreferences;
    const base = {
        ...current,
        ...(adoptAuthorizedAssistant ? { assistantModel: server.assistantModel } : {}),
        ...(adoptManagedMediaReview && !current.mediaReviewModel && server.mediaReviewModel
            ? { mediaReviewModel: server.mediaReviewModel }
            : {}),
        ...(mergedPreferences ? { userModelPreferences: mergedPreferences } : {}),
    };
    const merged = withChannels(base, channels);
    // Preserve legacy root mirrors when already set so silent catalog reloads
    // (which skip autosave writeback) never diverge in memory from disk.
    return {
        ...merged,
        baseUrl: current.baseUrl || merged.baseUrl,
        apiKey: current.apiKey || merged.apiKey,
        apiFormat: current.apiFormat || merged.apiFormat,
    };
}

export function withChannels(config: AiConfig, channels: ModelChannel[]): AiConfig {
    const canonical = (value: string) => canonicalChannelModel(value, channels);
    config = { ...config, model: canonical(config.model), assistantModel: canonical(config.assistantModel), mediaReviewModel: canonical(config.mediaReviewModel), imageModel: canonical(config.imageModel), videoModel: canonical(config.videoModel), textModel: canonical(config.textModel), audioModel: canonical(config.audioModel) };
    const models = modelOptionsFromChannels(channels);
    const imageModels = filterModelsByCapability(models, "image", channels);
    const videoModels = filterModelsByCapability(models, "video", channels);
    const textModels = filterModelsByCapability(models, "text", channels);
    const audioModels = filterModelsByCapability(models, "audio", channels);
    return {
        ...config,
        channels,
        models,
        model: normalizeDefaultModel(config.model, models),
        assistantModel: config.channels.some((channel) => !channels.some((item) => item.id === channel.id) && config.assistantModel?.startsWith(`${channel.id}::`)) ? "" : config.assistantModel,
        mediaReviewModel: config.channels.some((channel) => !channels.some((item) => item.id === channel.id) && config.mediaReviewModel?.startsWith(`${channel.id}::`)) ? "" : config.mediaReviewModel,
        baseUrl: channels[0]?.baseUrl || config.baseUrl,
        apiKey: channels[0]?.apiKey || config.apiKey,
        apiFormat: channels[0]?.apiFormat || config.apiFormat,
        imageModels,
        videoModels,
        textModels,
        audioModels,
        imageModel: normalizeDefaultModel(config.imageModel, imageModels),
        videoModel: normalizeDefaultModel(config.videoModel, videoModels),
        textModel: normalizeDefaultModel(config.textModel, textModels),
        audioModel: normalizeDefaultModel(config.audioModel, audioModels),
    };
}

function normalizeDefaultModel(value: string, options: string[]) {
    return options.includes(value) ? value : options[0] || "";
}
