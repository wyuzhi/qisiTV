import { defaultModelCapabilityConfig, hasUserModelCapability, hasVersionedModelCapability, sanitizeServerImageCapability, versionedVideoCapability, type ModelCapabilityConfig, type VideoCapabilityConfig, type ImageCapabilityConfig } from "@/lib/model-capabilities";
import { modelProtocolCapability, protocolForModelCatalog, protocolForBeefTVCatalog, type ModelProtocol } from "@/lib/model-protocols";
import type { ModelChannel } from "@/stores/use-config-store";
import { isBeefTVEndpoint } from "@/lib/beeftv-video-contracts";
import { beefTVImageContract } from "@/lib/beeftv-image-contracts";
import { sanitizeVideoPriceQuote, type VideoPriceQuote } from "@/lib/video-pricing";
import { isOfficialLikeAI, isQisiAPI, modelCapabilityDefaultsForService } from "@/lib/likeai-service";
import { isDedicatedMediaToolCapability, sanitizeMediaCapabilities, type MediaCapabilities } from "@/lib/media-capabilities";

export type ChannelModelCatalogOption = { value: string; label?: string };

export type ChannelModelCatalogItem = {
    id: string;
    displayName?: string;
    modelType?: "text" | "image" | "video" | "audio";
    supportedEndpointTypes?: string[];
    inputModalities?: string[];
    reasoningEfforts?: string[];
    imageCapabilities?: ImageCapabilityConfig;
    imageCapabilitiesVersion?: string;
    defaultParameters?: {
        aspectRatio?: string;
        durationSeconds?: string;
        resolution?: string;
    };
    options?: {
        aspectRatio?: ChannelModelCatalogOption[];
        durationSeconds?: ChannelModelCatalogOption[];
        resolution?: ChannelModelCatalogOption[];
    };
    supportsImages?: boolean;
    minImages?: number;
    maxImages?: number;
    videoCapabilities?: VideoCapabilityConfig;
    videoCapabilitiesVersion?: string;
    videoPricing?: VideoPriceQuote | null;
    mediaCapabilities?: MediaCapabilities;
    mediaCapabilitiesVersion?: string;
    mediaProtocolVersion?: string;
};

type ChannelModelProfile = NonNullable<ModelChannel["modelProfiles"]>[number];

export function sanitizeChannelModelCatalogItem(value: unknown): ChannelModelCatalogItem | null {
    if (!value || typeof value !== "object") return null;
    const record = value as Record<string, unknown>;
    const id = stringValue(record.id);
    if (!id) return null;
    const modelType = stringValue(record.modelType).toLowerCase();
    const defaultParameters = objectValue(record.defaultParameters);
    const options = objectValue(record.options);
    const imageCapabilities = sanitizeServerImageCapability(record.imageCapabilities);
    const normalizedDefaults = defaultParameters
        ? {
              ...(stringValue(defaultParameters.aspectRatio) ? { aspectRatio: stringValue(defaultParameters.aspectRatio) } : {}),
              ...(stringValue(defaultParameters.durationSeconds) ? { durationSeconds: stringValue(defaultParameters.durationSeconds) } : {}),
              ...(stringValue(defaultParameters.resolution) ? { resolution: stringValue(defaultParameters.resolution) } : {}),
          }
        : undefined;
    const normalizedOptions = options
        ? {
              ...(catalogOptions(options.aspectRatio).length ? { aspectRatio: catalogOptions(options.aspectRatio) } : {}),
              ...(catalogOptions(options.durationSeconds).length ? { durationSeconds: catalogOptions(options.durationSeconds) } : {}),
              ...(catalogOptions(options.resolution).length ? { resolution: catalogOptions(options.resolution) } : {}),
          }
        : undefined;
    return compactCatalogItem({
        id,
        displayName: stringValue(record.displayName),
        ...(record.videoPricing !== undefined ? { videoPricing: sanitizeVideoPriceQuote(record.videoPricing) } : {}),
        modelType: ["text", "image", "video", "audio"].includes(modelType) ? (modelType as ChannelModelCatalogItem["modelType"]) : undefined,
        supportedEndpointTypes: stringArray(record.supportedEndpointTypes),
        ...(imageCapabilities && stringValue(record.imageCapabilitiesVersion) ? { imageCapabilities, imageCapabilitiesVersion: stringValue(record.imageCapabilitiesVersion) } : {}),
        defaultParameters: normalizedDefaults,
        options: normalizedOptions,
        supportsImages: typeof record.supportsImages === "boolean" ? record.supportsImages : undefined,
        minImages: nonNegativeInteger(record.minImages),
        maxImages: nonNegativeInteger(record.maxImages),
        ...(normalizeCatalogInputModalities(record.inputModalities, record.input_modalities).length > 0
            ? { inputModalities: normalizeCatalogInputModalities(record.inputModalities, record.input_modalities) }
            : {}),
        ...(normalizeCatalogReasoningEfforts(record.reasoningEfforts, record.reasoning_efforts).length > 0
            ? { reasoningEfforts: normalizeCatalogReasoningEfforts(record.reasoningEfforts, record.reasoning_efforts) }
            : {}),
        ...catalogVideoFields(record),
        ...catalogMediaFields(record),
    });
}

function normalizeCatalogInputModalities(...rawGroups: unknown[]): string[] {
    const out: string[] = [];
    for (const group of rawGroups) {
        if (!Array.isArray(group)) continue;
        for (const raw of group) {
            if (typeof raw !== "string") continue;
            const lower = raw.trim().toLowerCase();
            const normalized = lower === "vision" || lower.startsWith("image/")
                ? "image"
                : lower === "video/mp4"
                  ? "video"
                  : lower === "audio/wav"
                    ? "audio"
                    : lower === "text" || lower === "image" || lower === "video" || lower === "audio"
                      ? lower
                      : "";
            if (normalized && !out.includes(normalized)) out.push(normalized);
        }
    }
    return out;
}

const CANONICAL_REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export function normalizeCatalogReasoningEfforts(...rawGroups: unknown[]): string[] {
    const present = new Set<string>();
    for (const group of rawGroups) {
        if (!Array.isArray(group)) continue;
        for (const raw of group) {
            const token = typeof raw === "string"
                ? raw
                : raw && typeof raw === "object"
                  ? ((raw as Record<string, unknown>).value ?? (raw as Record<string, unknown>).id ?? "")
                  : "";
            if (typeof token !== "string") continue;
            const lower = token.trim().toLowerCase();
            if (lower === "off" || lower === "disabled" || lower === "none") {
                present.add("none");
            } else if ((CANONICAL_REASONING_EFFORTS as readonly string[]).includes(lower)) {
                present.add(lower);
            }
        }
    }
    return CANONICAL_REASONING_EFFORTS.filter((effort) => present.has(effort));
}

export function catalogModelMapping(
    item: Pick<ChannelModelCatalogItem, "id" | "modelType" | "supportedEndpointTypes" | "mediaCapabilities" | "mediaCapabilitiesVersion">,
    options: { providerNameFallback?: boolean } = {},
): {
    capability?: ChannelModelProfile["capability"];
    protocol?: ModelProtocol;
    skipGeneration?: boolean;
} {
    const id = item.id.trim().toLowerCase();
    const modelType = String(item.modelType || "")
        .trim()
        .toLowerCase();
    const endpoints = (item.supportedEndpointTypes || []).map((value) => value.trim().toLowerCase()).filter(Boolean);
    const mediaCaps = item.mediaCapabilitiesVersion ? sanitizeMediaCapabilities(item.mediaCapabilities) : undefined;
    if (isDedicatedMediaToolCapability(mediaCaps)) return {};
    if (mediaCaps?.audio) return { capability: "audio", protocol: "openai-audio" };
    const imageContract = options.providerNameFallback ? beefTVImageContract(id) : undefined;
    if (imageContract) return { capability: "image", protocol: imageContract.protocol };
    if (endpoints.some((endpoint) => endpoint === "audio.transcriptions" || endpoint === "audio-transcriptions" || endpoint === "transcriptions")) {
        return { skipGeneration: true };
    }
    if (options.providerNameFallback && catalogIsTranscriptionName(id) && (!modelType || modelType === "audio")) {
        return { skipGeneration: true };
    }
    if (endpoints.some((endpoint) => endpoint === "audio.speech" || endpoint === "audio-speech")) {
        return { capability: "audio", protocol: "openai-audio" };
    }
    if (modelType === "audio") return { capability: "audio", protocol: "openai-audio" };
    if (options.providerNameFallback && !modelType && catalogIsSpeechOrMusic(id)) {
        return { capability: "audio", protocol: "openai-audio" };
    }
    return {};
}

export function catalogEndpointCapability(item: ChannelModelCatalogItem): ChannelModelProfile["capability"] | undefined {
    const endpoints = (item.supportedEndpointTypes || []).map(value => value.trim().toLowerCase());
    if (endpoints.includes("openai-video") || endpoints.includes("video")) return "video";
    if (endpoints.includes("image-generation") || endpoints.includes("images.generations")) return "image";
    return catalogModelMapping(item).capability;
}

function catalogNameTokens(id: string) {
    return id
        .trim()
        .toLowerCase()
        .split(/[^a-z0-9]+/u)
        .filter(Boolean);
}

function catalogHasNameToken(id: string, tokens: string[]) {
    const parts = new Set(catalogNameTokens(id));
    return tokens.some((token) => parts.has(token));
}

function catalogIsTranscriptionName(id: string) {
    return catalogHasNameToken(id, ["asr", "stt", "whisper", "transcription", "transcriptions", "transcribe"]);
}

function catalogIsSpeechOrMusic(id: string) {
    if (catalogIsTranscriptionName(id)) return false;
    return catalogHasNameToken(id, ["speech", "tts", "music"]);
}

function isBeefTVCatalogChannel(channel: ModelChannel) {
    if (channel.id === "beeftv" || channel.credentialRef === "beeftv") return true;
    try {
        return isBeefTVEndpoint(channel.baseUrl || "");
    } catch {
        return false;
    }
}

export function mergeFetchedChannelModelProfiles(channel: ModelChannel, catalog: ChannelModelCatalogItem[]): ChannelModelProfile[] {
    const existingByModel = new Map((channel.modelProfiles || []).map((profile) => [profile.model, profile]));
    const next: ChannelModelProfile[] = [];
    for (const item of catalog) {
        const existing = existingByModel.get(item.id);
        const managed = channel.id === "beeftv" || channel.credentialRef === "beeftv";
        const mapped = catalogModelMapping(item, { providerNameFallback: isBeefTVCatalogChannel(channel) });
        const fixedLikeAI = channel.apiFormat === "likeai" && (isOfficialLikeAI(channel.baseUrl) || isQisiAPI(channel.baseUrl));
        const likeAIProtocol = fixedLikeAI && item.modelType ? `likeai-${item.modelType}` : undefined;
        const catalogVideo = versionedVideoCapability(item.videoCapabilities, item.videoCapabilitiesVersion);
        const catalogImage = item.imageCapabilitiesVersion ? sanitizeServerImageCapability(item.imageCapabilities) : null;
        const inferredProtocol = likeAIProtocol || (catalogVideo && managed ? "openai-videos" : mapped.protocol || (isBeefTVCatalogChannel(channel) ? protocolForBeefTVCatalog(item.supportedEndpointTypes) : protocolForModelCatalog(item.supportedEndpointTypes)));
        // Managed and compatible gateways may advertise generic OpenAI endpoints without modelType.
        // An explicit versioned contract still identifies the profile and its quote.
        const inferredCapability = (catalogVideo ? "video" : catalogImage ? "image" : undefined) || mapped.capability || item.modelType || modelProtocolCapability(inferredProtocol);
        const sourcedImage = inferredCapability === "image" ? catalogImage : null;
        if (mapped.skipGeneration) {
            const endpoints = (item.supportedEndpointTypes || []).map((v) => v.trim().toLowerCase());
            const isTranscription = endpoints.some((ep) => ep === "audio.transcriptions" || ep === "audio-transcriptions" || ep === "transcriptions");
            if (!managed && isTranscription) {
                next.push({
                    ...(existing || {}),
                    model: item.id,
                    ...(item.displayName ? { displayName: item.displayName } : {}),
                    capability: "" as unknown as ChannelModelProfile["capability"],
                    protocol: undefined,
                    supportedEndpointTypes: item.supportedEndpointTypes,
                });
            }
            continue;
        }
        const sanitizedMediaCaps = item.mediaCapabilitiesVersion ? sanitizeMediaCapabilities(item.mediaCapabilities) : undefined;
        const supportsManagedMediaV1 = managed || item.mediaProtocolVersion === "managed-media-v1";
        if (sanitizedMediaCaps && isDedicatedMediaToolCapability(sanitizedMediaCaps)) {
            next.push({
                ...(existing || {}),
                model: item.id,
                ...(item.displayName ? { displayName: item.displayName } : {}),
                capability: "" as unknown as ChannelModelProfile["capability"],
                protocol: undefined,
                mediaCapabilities: sanitizedMediaCaps,
                mediaCapabilitiesVersion: supportsManagedMediaV1 ? item.mediaCapabilitiesVersion : undefined,
                mediaProtocolVersion: !managed && supportsManagedMediaV1 ? "managed-media-v1" : undefined,
            });
            continue;
        }
        if (existing) {
            if (!catalogVideo && managed && (!item.modelType || item.modelType === "video") && versionedVideoCapability(existing.capabilityConfig?.video, existing.videoCapabilitiesVersion)) {
                next.push({ ...existing, ...(item.displayName ? { displayName: item.displayName } : {}), videoPricing: sanitizeVideoPriceQuote(item.videoPricing) });
                continue;
            }
            if (!sourcedImage && (inferredCapability || existing.capability) === "image" && existing.imageCapabilitiesVersion && sanitizeServerImageCapability(existing.capabilityConfig?.image)) {
                next.push({ ...existing, ...(item.displayName ? { displayName: item.displayName } : {}) });
                continue;
            }
            if (sourcedImage) {
                next.push({
                    ...existing,
                    model: item.id,
                    capability: "image",
                    protocol: inferredProtocol || existing.protocol || "openai-image",
                    ...(item.displayName ? { displayName: item.displayName } : {}),
                    ...(item.inputModalities?.length && (managed || !existing.inputModalities?.length) ? { inputModalities: item.inputModalities } : {}),
                    ...(item.mediaProtocolVersion === "managed-media-v1" ? { mediaProtocolVersion: "managed-media-v1" } : {}),
                    capabilitySource: undefined,
                    capabilityConfig: { version: 1, image: sourcedImage },
                    imageCapabilitiesVersion: item.imageCapabilitiesVersion,
                });
                continue;
            }
            const protocol = inferredProtocol || existing.protocol;
            const capability = inferredCapability || existing.capability;
            const capabilityChanged = capability !== existing.capability;
            const keepUserCapability = !managed && hasUserModelCapability(existing) && !capabilityChanged;
            const isModuleWorkflowRefresh = (existing.protocol === "comfyui" || channel.interfaceType === "comfyui") && Boolean(item.modelType);
            const sourcedVideo = capability === "video" && !keepUserCapability ? catalogVideo : null;
            const keepSourced = keepUserCapability || (capability === "video" && Boolean(versionedVideoCapability(existing.capabilityConfig?.video, existing.videoCapabilitiesVersion)) && !sourcedVideo);
            const missingManagedVideo = managed && capability === "video" && !sourcedVideo && !keepSourced;
            const patchCapabilityConfig = !missingManagedVideo && !keepSourced && !sourcedVideo && hasCatalogCapabilityConfig(item) && (capability === "image" || capability === "video");
            const refreshModuleCapability = isModuleWorkflowRefresh && !keepUserCapability && !hasVersionedModelCapability(existing, capability);
            const capabilityConfig = sourcedVideo
                ? { version: 1, video: sourcedVideo }
                : keepSourced
                  ? existing.capabilityConfig
                  : likeAIProtocol && (!existing.capabilityConfig || existing.protocol !== likeAIProtocol)
                    ? modelCapabilityDefaultsForService(likeAIProtocol, item.id, channel.baseUrl)
                  : missingManagedVideo ? undefined : patchCapabilityConfig
                    ? catalogCapabilityConfig(item, protocol || channel.interfaceType, capability, capabilityChanged ? undefined : existing.capabilityConfig, false)
                    : refreshModuleCapability
                      ? ((capability === "image" || capability === "video") ? defaultModelCapabilityConfig(protocol || "comfyui", item.id) : undefined)
                      : capabilityChanged
                        ? undefined
                        : existing.capabilityConfig;
            next.push({
                ...existing,
                ...(existing.imageCapabilitiesVersion !== undefined ? { imageCapabilitiesVersion: "", capabilityConfig: undefined } : {}),
                ...(item.videoPricing !== undefined || existing.videoPricing !== undefined ? { videoPricing: sanitizeVideoPriceQuote(item.videoPricing) } : {}),
                ...(item.displayName ? { displayName: item.displayName } : {}),
                ...(item.inputModalities?.length && (managed || !existing.inputModalities?.length) ? { inputModalities: item.inputModalities } : {}),
                ...(item.reasoningEfforts?.length && (managed || !existing.reasoningEfforts?.length) ? { reasoningEfforts: item.reasoningEfforts } : {}),
                ...(item.supportedEndpointTypes?.length && (managed || !existing.supportedEndpointTypes?.length) ? { supportedEndpointTypes: item.supportedEndpointTypes } : {}),
                capability,
                ...(protocol ? { protocol } : {}),
                ...(capabilityChanged || sourcedVideo || missingManagedVideo ? { capabilitySource: undefined } : {}),
                ...(likeAIProtocol || patchCapabilityConfig || refreshModuleCapability || capabilityChanged || sourcedVideo || keepSourced || missingManagedVideo ? { capabilityConfig } : {}),
                ...(missingManagedVideo ? { videoCapabilitiesVersion: undefined } : {}),
                ...(sourcedVideo ? { videoCapabilitiesVersion: item.videoCapabilitiesVersion ?? "" } : {}),
            });
            continue;
        }

        const capability = inferredCapability || modelProtocolCapability(channel.interfaceType);
        const protocol = inferredProtocol || protocolTemplateForNewCatalogModel(capability, channel.interfaceType);
        if (!protocol || !capability) continue;
        const sourcedVideo = capability === "video" ? catalogVideo : null;
        const capabilityConfig = sourcedImage ? { version: 1, image: sourcedImage } : sourcedVideo
            ? { version: 1, video: sourcedVideo }
            : likeAIProtocol ? modelCapabilityDefaultsForService(likeAIProtocol, item.id, channel.baseUrl)
            : managed && capability === "video" ? undefined : capability === "image" || capability === "video"
              ? catalogCapabilityConfig(item, protocol, capability, undefined, true)
              : undefined;
        next.push({
            model: item.id,
            ...(sourcedImage ? { imageCapabilitiesVersion: item.imageCapabilitiesVersion } : {}),
            ...(item.videoPricing !== undefined ? { videoPricing: sanitizeVideoPriceQuote(item.videoPricing) } : {}),
            ...(item.displayName ? { displayName: item.displayName } : {}),
            ...(item.inputModalities?.length ? { inputModalities: item.inputModalities } : {}),
            ...(item.reasoningEfforts?.length ? { reasoningEfforts: item.reasoningEfforts } : {}),
            ...(item.supportedEndpointTypes?.length ? { supportedEndpointTypes: item.supportedEndpointTypes } : {}),
            capability,
            protocol,
            ...(capabilityConfig ? { capabilityConfig } : {}),
            ...(sourcedVideo ? { videoCapabilitiesVersion: item.videoCapabilitiesVersion ?? "" } : {}),
        });
    }
    const isManagedChannel = channel.id === "beeftv" || channel.credentialRef === "beeftv";
    const byModel = new Map(catalog.map(item => [item.id, item]));
    if (!isManagedChannel) {
        return next.map((profile) => {
            const { mediaCapabilities: _oldCapabilities, mediaCapabilitiesVersion: _oldVersion, mediaProtocolVersion: _oldProtocol, ...rest } = profile;
            const item = byModel.get(profile.model);
            if (!item) return rest;
            const fields = catalogMediaFields(item as Record<string, unknown>);
            if (item.mediaProtocolVersion === "managed-media-v1") {
                if (fields.mediaCapabilitiesVersion && fields.mediaCapabilities) {
                    return { ...rest, ...fields, mediaProtocolVersion: "managed-media-v1" };
                }
                if (profile.capability === "image") {
                    return { ...rest, mediaProtocolVersion: "managed-media-v1" };
                }
            }
            if (fields.mediaCapabilities && isDedicatedMediaToolCapability(fields.mediaCapabilities)) {
                return { ...rest, mediaCapabilities: fields.mediaCapabilities };
            }
            return rest;
        });
    }
    return next.map(profile => {
        const fields = catalogMediaFields(byModel.get(profile.model) as Record<string, unknown> | undefined);
        const { mediaCapabilities: _oldCapabilities, mediaCapabilitiesVersion: _oldVersion, mediaProtocolVersion: _oldProtocol, ...rest } = profile;
        return { ...rest, ...fields };
    });
}

export function applyFetchedChannelModelCatalog(
    channel: ModelChannel,
    result: { models: string[]; catalog: ChannelModelCatalogItem[] },
): ModelChannel {
    const unique = (models: string[]) => Array.from(new Set(models.map((model) => model.trim()).filter(Boolean)));
    const profiles = mergeFetchedChannelModelProfiles(channel, result.catalog);
    if (channel.id === "beeftv") return { ...channel, models: unique(result.models), modelProfiles: profiles };
    const existing = new Map((channel.modelProfiles || []).map((profile) => [profile.model, profile]));
    const catalogByModel = new Map(result.catalog.map((item) => [item.id, item]));
    // Refresh updates the catalog without silently enabling new models or removing manual ones.
    return {
        ...channel,
        models: channel.models.length ? channel.models : unique(result.models),
        modelProfiles: profiles.map((profile) => {
            const previous = existing.get(profile.model);
            if (!previous) return profile;
            const item = catalogByModel.get(profile.model);
            const itemMediaCaps = item?.mediaCapabilitiesVersion ? sanitizeMediaCapabilities(item.mediaCapabilities) : undefined;
            const hasServerCapability =
                Boolean(item && (
                    (item.imageCapabilitiesVersion && sanitizeServerImageCapability(item.imageCapabilities))
                    || versionedVideoCapability(item.videoCapabilities, item.videoCapabilitiesVersion)
                    || isDedicatedMediaToolCapability(itemMediaCaps)
                    || item.mediaProtocolVersion === "managed-media-v1"
                )) ||
                previous.mediaProtocolVersion === "managed-media-v1" ||
                Boolean(item && hasCatalogCapabilityConfig(item));
            const isModuleWorkflowRefresh = (previous.protocol === "comfyui" || channel.interfaceType === "comfyui") && Boolean(item?.modelType);
            if ((hasServerCapability || isModuleWorkflowRefresh) && (!hasUserModelCapability(previous) || previous.capability !== profile.capability)) {
                return profile;
            }
            return profile.videoPricing !== undefined ? { ...previous, videoPricing: profile.videoPricing } : previous;
        }).concat((channel.modelProfiles || []).filter((profile) => !profiles.some((item) => item.model === profile.model))
            .map((profile) => profile.videoPricing ? { ...profile, videoPricing: null } : profile)),
    };
}

function protocolTemplateForNewCatalogModel(capability: ChannelModelProfile["capability"] | undefined, channelProtocol: ModelProtocol | undefined): ModelProtocol | undefined {
    if (!capability) return channelProtocol;
    if (modelProtocolCapability(channelProtocol) === capability) return channelProtocol;
    const templates: Record<ChannelModelProfile["capability"], ModelProtocol> = { text: "chat-completion", image: "openai-image", video: "newapi", audio: "openai-audio" };
    return templates[capability];
}

function hasCatalogCapabilityConfig(item: ChannelModelCatalogItem) {
    return Boolean(item.defaultParameters || item.options || item.supportsImages !== undefined || item.minImages !== undefined || item.maxImages !== undefined);
}

function catalogCapabilityConfig(item: ChannelModelCatalogItem, protocol: ModelProtocol | undefined, capability: "image" | "video", existing: ModelCapabilityConfig | undefined, isNew: boolean): ModelCapabilityConfig {
    const fallback = defaultModelCapabilityConfig(protocol, item.id);
    const existingProfile = capability === "image" ? existing?.image : existing?.video;
    const config = structuredClone(existingProfile ? existing! : fallback);
    if (capability === "image") {
        if (item.supportsImages === false) config.image!.references.maxImages = 0;
        else if (item.maxImages !== undefined) config.image!.references.maxImages = item.maxImages;
        return config;
    }

    const video = config.video!;
    if (isNew) {
        video.resolutions = [];
        video.defaultResolution = "";
    }
    const durations = uniqueNumbers(optionValues(item.options?.durationSeconds));
    const defaultDuration = positiveNumber(item.defaultParameters?.durationSeconds);
    if (durations.length) {
        video.duration = { selection: "enum", values: durations, default: durations.includes(defaultDuration) ? defaultDuration : durations[0]! };
    } else if (defaultDuration > 0) {
        video.duration = { selection: "enum", values: [defaultDuration], default: defaultDuration };
    }
    const ratios = optionValues(item.options?.aspectRatio);
    const defaultRatio = item.defaultParameters?.aspectRatio?.trim() || "";
    if (ratios.length) {
        video.ratios = ratios;
        video.defaultRatio = ratios.includes(defaultRatio) ? defaultRatio : ratios[0]!;
    } else if (defaultRatio) {
        video.ratios = [defaultRatio];
        video.defaultRatio = defaultRatio;
    }

    // A catalog-backed video may only emit resolution_name when the provider
    // explicitly advertises compatible values. An empty list means omit it.
    const resolutions = optionValues(item.options?.resolution);
    const defaultResolution = item.defaultParameters?.resolution?.trim() || "";
    if (resolutions.length || defaultResolution) {
        video.resolutions = resolutions.length ? resolutions : [defaultResolution];
        video.defaultResolution = video.resolutions.includes(defaultResolution) ? defaultResolution : video.resolutions[0] || "";
    }

    if (item.supportsImages === false || item.maxImages === 0) {
        video.references.minImages = 0;
        video.references.maxImages = 0;
        video.operations = video.operations.filter((operation) => operation !== "image_to_video");
        if (!video.operations.length) video.operations = ["text_to_video"];
        video.defaultOperation = video.operations.includes(video.defaultOperation) ? video.defaultOperation : video.operations[0]!;
    } else {
        if (item.maxImages !== undefined) video.references.maxImages = item.maxImages;
        if (item.minImages !== undefined) video.references.minImages = item.minImages;
        if (video.references.minImages > 0) {
            video.references.maxImages = Math.max(video.references.minImages, video.references.maxImages);
            video.operations = video.operations.filter((operation) => operation !== "text_to_video");
            if (!video.operations.includes("image_to_video")) video.operations.unshift("image_to_video");
            video.defaultOperation = "image_to_video";
        }
    }
    return config;
}

function compactCatalogItem(item: ChannelModelCatalogItem): ChannelModelCatalogItem {
    const defaultParameters = item.defaultParameters && Object.values(item.defaultParameters).some(Boolean) ? item.defaultParameters : undefined;
    const options = item.options && Object.values(item.options).some((values) => values?.length) ? item.options : undefined;
    return {
        id: item.id,
        ...(item.videoPricing !== undefined ? { videoPricing: sanitizeVideoPriceQuote(item.videoPricing) } : {}),
        ...(item.displayName ? { displayName: item.displayName } : {}),
        ...(item.modelType ? { modelType: item.modelType } : {}),
        ...(item.supportedEndpointTypes?.length ? { supportedEndpointTypes: item.supportedEndpointTypes } : {}),
        ...(item.inputModalities?.length ? { inputModalities: item.inputModalities } : {}),
        ...(item.reasoningEfforts?.length ? { reasoningEfforts: item.reasoningEfforts } : {}),
        ...(defaultParameters ? { defaultParameters } : {}),
        ...(options ? { options } : {}),
        ...(item.supportsImages !== undefined ? { supportsImages: item.supportsImages } : {}),
        ...(item.minImages !== undefined ? { minImages: item.minImages } : {}),
        ...(item.maxImages !== undefined ? { maxImages: item.maxImages } : {}),
        ...(item.imageCapabilities ? { imageCapabilities: item.imageCapabilities, imageCapabilitiesVersion: item.imageCapabilitiesVersion } : {}),
        ...(item.videoCapabilities ? { videoCapabilities: item.videoCapabilities, videoCapabilitiesVersion: item.videoCapabilitiesVersion ?? "" } : {}),
        ...catalogMediaFields(item as Record<string, unknown>),
    };
}

function catalogVideoFields(record: Record<string, unknown>): Pick<ChannelModelCatalogItem, "videoCapabilities" | "videoCapabilitiesVersion"> {
    const version = typeof record.videoCapabilitiesVersion === "string" ? record.videoCapabilitiesVersion.trim() : "";
    const video = versionedVideoCapability(record.videoCapabilities, version);
    if (!video || !version) return {};
    return {
        videoCapabilities: video,
        videoCapabilitiesVersion: version,
    };
}

function catalogMediaFields(record?: Record<string, unknown>): Pick<ChannelModelCatalogItem, "mediaCapabilities" | "mediaCapabilitiesVersion" | "mediaProtocolVersion"> {
    if (!record) return {};
    const version = stringValue(record.mediaCapabilitiesVersion);
    const capabilities = sanitizeMediaCapabilities(record.mediaCapabilities);
    const mediaProtocolVersion = stringValue(record.mediaProtocolVersion) === "managed-media-v1" ? "managed-media-v1" : undefined;
    if (!version || !capabilities) {
        return mediaProtocolVersion ? { mediaProtocolVersion } : {};
    }
    return {
        mediaCapabilities: capabilities,
        mediaCapabilitiesVersion: version,
        ...(mediaProtocolVersion ? { mediaProtocolVersion } : {}),
    };
}

function objectValue(value: unknown) {
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function stringValue(value: unknown) {
    return typeof value === "string" ? value.trim() : "";
}

function stringArray(value: unknown) {
    return Array.isArray(value) ? Array.from(new Set(value.map(stringValue).filter(Boolean))) : [];
}

function catalogOptions(value: unknown): ChannelModelCatalogOption[] {
    if (!Array.isArray(value)) return [];
    const seen = new Set<string>();
    const options: ChannelModelCatalogOption[] = [];
    for (const raw of value) {
        const record = objectValue(raw);
        const optionValue = stringValue(record?.value);
        if (!optionValue || seen.has(optionValue)) continue;
        seen.add(optionValue);
        const label = stringValue(record?.label);
        options.push({ value: optionValue, ...(label ? { label } : {}) });
    }
    return options;
}

function optionValues(options: ChannelModelCatalogOption[] | undefined) {
    return Array.from(new Set((options || []).map((option) => option.value.trim()).filter(Boolean)));
}

function positiveNumber(value: unknown) {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function uniqueNumbers(values: string[]) {
    return Array.from(new Set(values.map(positiveNumber).filter((value) => value > 0)));
}

function nonNegativeInteger(value: unknown) {
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}
