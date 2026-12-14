import { beefTVImageContract } from "@/lib/beeftv-image-contracts";
import { channelForId } from "@/lib/channel-identity";
import { isManagedGatewayEndpoint } from "@/lib/channel-url";
import { modelProtocolDefinition, modelProtocolDefinitionFor, runtimeProtocolDefinitions, type ModelProtocol, type ModelProtocolDefinition, type ModelProtocolWorkflow, type ProtocolConsumedInputs } from "@/lib/model-protocols";
import {
    defaultImageCapabilityConfig,
    imageCapabilityAllowsEmptyPrompt,
    imageCapabilitySupportsDirectMatting,
    imageResponseFormatSelectable,
    imageSizeRequest,
    mergeConfiguredImageCapability,
    normalizeCapabilityString,
    normalizeCapabilityStrings,
    normalizeImageSizeSetting,
    normalizeImageValue,
    resolveImageResponseFormat,
    sanitizeServerImageCapability,
    STANDARD_IMAGE_SIZE_VALUES,
    upgradeGPTImageCapability,
    type ImageCapabilityConfig,
    type ImageControlSpec,
    type ImageOutputFormatConfig,
    type ImageResponseFormat,
    type ImageResponseFormatConfig,
    type ImageSizeParameter,
} from "./model-capabilities-image";
import {
    alignDocumentedVideoRouteLimits,
    DEFAULT_VIDEO_PROMPT_MAX_CHARS,
    defaultVideoCapabilityConfig,
    isSeedance2Family,
    isVideoReferenceMode,
    normalizeVideoGenerationControls,
    normalizeVideoValue,
    resolveVideoRatioValue,
    resolveVideoResolutionValue,
    resolveVideoScenePreset,
    sanitizeServerVideoCapability,
    tightenDocumentedOutputDuration,
    versionedVideoCapability,
    videoDurationAllowed,
    videoDurationOptions,
    videoDurationRequirement,
    videoPrefersReferenceMode,
    videoReferencesForOperation,
    videoResolutionRequest,
    videoSupportsAdvancedControls,
    videoSupportsLastFrameOnly,
    videoSupportsMiddleFrame,
    videoSupportsReferenceOrder,
    videoSupportsTaskTypeConstraints,
    type VideoCapabilityConfig,
    type VideoDamageLevel,
    type VideoGenerationControls,
    type VideoGenerationControlsCapability,
    type VideoPromptExpansionMode,
    type VideoScenePreset,
} from "./model-capabilities-video";

export {
    DEFAULT_VIDEO_PROMPT_MAX_CHARS,
    defaultImageCapabilityConfig,
    imageCapabilityAllowsEmptyPrompt,
    imageCapabilitySupportsDirectMatting,
    imageResponseFormatSelectable,
    imageSizeRequest,
    isSeedance2Family,
    isVideoReferenceMode,
    normalizeCapabilityString,
    normalizeImageSizeSetting,
    normalizeImageValue,
    normalizeVideoGenerationControls,
    normalizeVideoValue,
    resolveImageResponseFormat,
    resolveVideoRatioValue,
    resolveVideoResolutionValue,
    resolveVideoScenePreset,
    sanitizeServerImageCapability,
    sanitizeServerVideoCapability,
    STANDARD_IMAGE_SIZE_VALUES,
    tightenDocumentedOutputDuration,
    upgradeGPTImageCapability,
    versionedVideoCapability,
    videoDurationAllowed,
    videoDurationOptions,
    videoDurationRequirement,
    videoPrefersReferenceMode,
    videoReferencesForOperation,
    videoResolutionRequest,
    videoSupportsAdvancedControls,
    videoSupportsLastFrameOnly,
    videoSupportsMiddleFrame,
    videoSupportsReferenceOrder,
    videoSupportsTaskTypeConstraints,
    type ImageCapabilityConfig,
    type ImageControlSpec,
    type ImageOutputFormatConfig,
    type ImageResponseFormat,
    type ImageResponseFormatConfig,
    type ImageSizeParameter,
    type VideoCapabilityConfig,
    type VideoDamageLevel,
    type VideoGenerationControls,
    type VideoGenerationControlsCapability,
    type VideoPromptExpansionMode,
    type VideoScenePreset,
};

export type AudioCapabilityConfig = {
    operations?: string[];
    voices?: string[];
    defaultVoice?: string;
    formats?: string[];
    defaultFormat?: string;
    speedMin?: number;
    speedMax?: number;
    supportsPitch?: boolean;
    supportsVolume?: boolean;
    supportsInstructions?: boolean;
};

export type ModelCapabilityConfig = {
    version: number;
    text?: TextCapabilityConfig;
    image?: ImageCapabilityConfig;
    video?: VideoCapabilityConfig;
    audio?: AudioCapabilityConfig;
    /** Local display state; never a supplier capability or request option. */
};


export type TextCapabilityConfig = {
    /** Whether the upstream text endpoint accepts SSE streaming responses. */
    streaming?: boolean;
    /** Whether the model exposes a user-selectable reasoning/thinking mode. */
    thinking?: boolean;
    references: {
        promptMaxChars: number;
        maxImages: number;
        maxImageBytes: number;
        maxVideos: number;
        maxVideoBytes: number;
        maxAudios?: number;
        maxAudioBytes?: number;
    };
};

export function normalizeModelCapabilityConfig(config: ModelCapabilityConfig): ModelCapabilityConfig {
    return {
        ...config,
        text: config.text ? { ...config.text, streaming: config.text.streaming !== false } : config.text,
        image: config.image
            ? {
                  ...config.image,
                  size: {
                      ...config.image.size,
                      values: normalizeCapabilityStrings(config.image.size.values),
                      default: normalizeCapabilityString(config.image.size.default),
                  },
                  quality: {
                      ...config.image.quality,
                      values: normalizeCapabilityStrings(config.image.quality.values),
                      default: normalizeCapabilityString(config.image.quality.default),
                  },
              }
            : undefined,
        video: config.video
            ? {
                  ...config.video,
                  ratios: normalizeCapabilityStrings(config.video.ratios),
                  defaultRatio: normalizeCapabilityString(config.video.defaultRatio),
                  resolutions: normalizeCapabilityStrings(config.video.resolutions),
                  defaultResolution: normalizeCapabilityString(config.video.defaultResolution),
                  operations: normalizeCapabilityStrings(config.video.operations),
                  defaultOperation: normalizeCapabilityString(config.video.defaultOperation),
              }
            : undefined,
    };
}

function normalizeWorkflowStrings(values?: string[]): string[] {
    const result: string[] = [];
    for (const raw of values || []) {
        const trimmed = String(raw ?? "").trim();
        if (trimmed && !result.some((item) => item.toLowerCase() === trimmed.toLowerCase())) {
            result.push(trimmed);
        }
    }
    return result;
}

function matchWorkflowString(options: string[], target: string): string {
    const trimmed = target.trim();
    if (!trimmed) return "";
    return options.find((item) => item.trim().toLowerCase() === trimmed.toLowerCase()) || "";
}

function workflowDefaultString(defaults: Record<string, string | number | boolean> | undefined, ...keys: string[]): string {
    if (!defaults) return "";
    for (const key of keys) {
        const trimmedKey = key.trim();
        if (!trimmedKey) continue;
        const value = defaults[trimmedKey];
        const text = typeof value === "string" ? value : typeof value === "number" && Number.isFinite(value) ? String(value) : typeof value === "boolean" ? String(value) : "";
        if (text.trim()) return text.trim();
    }
    return "";
}

function workflowDefaultInt(defaults: Record<string, string | number | boolean> | undefined, ...keys: string[]): number | undefined {
    if (!defaults) return undefined;
    for (const key of keys) {
        const trimmedKey = key.trim();
        if (!trimmedKey) continue;
        const value = defaults[trimmedKey];
        if (typeof value === "number" && Number.isFinite(value) && Number.isInteger(value)) return value;
        if (typeof value === "string" && /^-?\d+$/.test(value.trim())) return Number.parseInt(value.trim(), 10);
    }
    return undefined;
}

export function applyProtocolWorkflowVideoCapability(video: VideoCapabilityConfig, workflow: ModelProtocolWorkflow) {
    const findParam = (...names: string[]) => {
        for (const target of names) {
            const targetLower = target.toLowerCase();
            const found = workflow.parameters.find((item) => {
                const name = item.name.trim();
                const mapped = (item.mapping?.trim() || name).toLowerCase();
                return mapped === targetLower || name.toLowerCase() === targetLower;
            });
            if (found) return found;
        }
        return undefined;
    };
    const ratioParam = findParam("aspectRatio", "ratio", "size");
    const resolutionParam = findParam("resolution");
    const durationParam = findParam("duration");
    const ratios = normalizeWorkflowStrings(ratioParam?.values);
    const resolutions = normalizeWorkflowStrings(resolutionParam?.values);
    if (ratios.length) {
        video.ratios = ratios;
        const defRatio = workflowDefaultString(workflow.defaults, ratioParam!.name, "aspectRatio", "ratio");
        video.defaultRatio = matchWorkflowString(video.ratios, defRatio) || video.ratios[0]!;
    } else if (resolutions.length) {
        video.ratios = [];
        video.defaultRatio = "";
    }
    if (resolutions.length) {
        video.resolutions = resolutions;
        const defRes = workflowDefaultString(workflow.defaults, resolutionParam!.name, "resolution");
        video.defaultResolution = matchWorkflowString(video.resolutions, defRes) || video.resolutions[0]!;
    }
    if (durationParam) {
        const defDuration = workflowDefaultInt(workflow.defaults, durationParam.name, "duration");
        if (durationParam.values?.length) {
            const values: number[] = [];
            for (const raw of durationParam.values) {
                const trimmed = String(raw ?? "").trim();
                if (!/^-?\d+$/.test(trimmed)) continue;
                const parsed = Number.parseInt(trimmed, 10);
                if (parsed > 0 && !values.includes(parsed)) values.push(parsed);
            }
            if (values.length) {
                video.duration = { selection: "enum", values, default: defDuration !== undefined && values.includes(defDuration) ? defDuration : values[0]! };
            }
        } else if (typeof durationParam.min === "number" && typeof durationParam.max === "number" && durationParam.min >= 1 && durationParam.max >= durationParam.min) {
            const min = Math.trunc(durationParam.min);
            const max = Math.trunc(durationParam.max);
            const fallbackDefault = defDuration !== undefined && defDuration >= min && defDuration <= max ? defDuration : Math.min(max, Math.max(min, video.duration.default));
            video.duration = { selection: "range", min, max, step: 1, default: fallbackDefault };
        } else if (defDuration !== undefined && defDuration > 0) {
            video.duration = { selection: "enum", values: [defDuration], default: defDuration };
        }
    }

    const imagesParam = findParam("images", "image");
    const videosParam = findParam("videos", "video");
    const audiosParam = findParam("audios", "audio");
    if (imagesParam || videosParam || audiosParam) {
        const mediaBounds = (param: ModelProtocolWorkflow["parameters"][number] | undefined, defaultMax: number): [number, number] => {
            if (!param) return [0, 0];
            let maxCount = param.type.trim().toLowerCase() !== "array" ? 1 : defaultMax;
            if (typeof param.max === "number" && Number.isFinite(param.max) && param.max >= 0) {
                maxCount = Math.trunc(param.max);
            }
            let minCount = 0;
            if (typeof param.min === "number" && Number.isFinite(param.min) && param.min > 0) {
                minCount = Math.trunc(param.min);
            } else if (param.required && maxCount > 0) {
                minCount = 1;
            }
            if (minCount > maxCount) minCount = maxCount;
            return [minCount, maxCount];
        };
        const [imgMin, imgMax] = mediaBounds(imagesParam, 9);
        const [, vidMax] = mediaBounds(videosParam, 3);
        const [, audMax] = mediaBounds(audiosParam, 3);
        video.references.minImages = imgMin;
        video.references.maxImages = imgMax;
        if (videosParam) {
            video.references.maxVideos = vidMax;
            if (vidMax > 0 && video.references.maxVideoBytes === 0) {
                video.references.maxVideoBytes = 200 * 1024 * 1024;
                video.references.maxVideoDurationSeconds = 15;
            }
        }
        if (audiosParam) {
            video.references.maxAudios = audMax;
            if (audMax > 0 && video.references.maxAudioBytes === 0) {
                video.references.maxAudioBytes = 15 * 1024 * 1024;
                video.references.maxAudioDurationSeconds = 15;
            }
        }
        const promptParam = findParam("prompt");
        const ops: string[] = [];
        const allowsTextToVideo =
            imgMin === 0 &&
            !videosParam?.required &&
            !audiosParam?.required &&
            (Boolean(promptParam) || (imgMax === 0 && vidMax === 0 && audMax === 0));
        if (allowsTextToVideo) ops.push("text_to_video");
        if (imgMax > 0) ops.push("image_to_video");
        if (imgMax > 1 || vidMax > 0 || audMax > 0) ops.push("reference_to_video");
        if (ops.length === 0) ops.push("text_to_video");
        video.operations = ops;
        if (!video.operations.includes(video.defaultOperation)) {
            video.defaultOperation = video.operations[0]!;
        }
    }
}

export function hasUserModelCapability(
    profile?: { capabilitySource?: "user"; capabilityConfig?: ModelCapabilityConfig } | null,
): boolean {
    return profile?.capabilitySource === "user" && Boolean(profile.capabilityConfig);
}

export function hasVersionedModelCapability(
    profile?: {
        capability?: string;
        capabilityConfig?: ModelCapabilityConfig;
        imageCapabilitiesVersion?: string;
        videoCapabilitiesVersion?: string;
        mediaCapabilitiesVersion?: string;
    } | null,
    capability?: string,
): boolean {
    const cap = (capability || profile?.capability || "").trim();
    if (cap === "image") {
        return Boolean(profile?.imageCapabilitiesVersion?.trim() && sanitizeServerImageCapability(profile.capabilityConfig?.image));
    }
    if (cap === "video") {
        return Boolean(versionedVideoCapability(profile?.capabilityConfig?.video, profile?.videoCapabilitiesVersion));
    }
    if (cap === "audio") {
        return Boolean(profile?.mediaCapabilitiesVersion?.trim());
    }
    return false;
}

export function capabilityForAssignedProtocol(
    profile: { model: string; capability?: string; capabilitySource?: "user"; capabilityConfig?: ModelCapabilityConfig },
    protocol: ModelProtocol | undefined,
    protocols?: ModelProtocolDefinition[],
    options?: { keepNonMediaExisting?: boolean },
): { capabilitySource?: "user"; capabilityConfig?: ModelCapabilityConfig } {
    if (hasUserModelCapability(profile)) {
        return { capabilitySource: "user", capabilityConfig: profile.capabilityConfig };
    }
    if ((profile.capability === "image" || profile.capability === "video") && protocol) {
        return { capabilitySource: undefined, capabilityConfig: defaultModelCapabilityConfig(protocol, profile.model, protocols) };
    }
    return {
        capabilitySource: undefined,
        capabilityConfig: options?.keepNonMediaExisting ? profile.capabilityConfig : undefined,
    };
}

function maxProtocolImageSlots(consumed: ProtocolConsumedInputs): number | null {
    if (!consumed.images) return 0;
    if (consumed.multiImage) return null;
    if (consumed.firstFrame && consumed.lastFrame) return consumed.middleFrame ? 3 : 2;
    return 1;
}

function resolveProtocolConsumedInputs(
    protocol: ModelProtocol | undefined,
    capability: "image" | "video",
    protocols?: ModelProtocolDefinition[],
): ProtocolConsumedInputs | undefined {
    const effectiveProtocols = protocols?.length ? protocols : runtimeProtocolDefinitions();
    if (!effectiveProtocols.length || !protocol) return undefined;
    const def = modelProtocolDefinitionFor(protocol, capability, effectiveProtocols) || modelProtocolDefinition(protocol, effectiveProtocols);
    return def?.consumedInputs;
}

function applyProtocolConsumedVideoCapability(video: VideoCapabilityConfig, consumed?: ProtocolConsumedInputs) {
    if (!consumed) return;
    const droppedOps = new Set<string>();
    if (!consumed.videos) {
        for (const op of ["inpaint", "extend", "replace_element", "style_transfer"]) droppedOps.add(op);
    }
    if (!consumed.audios) droppedOps.add("audio_to_video");
    if (!consumed.images) droppedOps.add("image_to_video");
    if (!consumed.images && !consumed.videos && !consumed.audios) droppedOps.add("reference_to_video");
    if (!consumed.draft) {
        droppedOps.add("draft_to_final");
        if (video.draft) video.draft = { supported: false, default: false };
    }
    if (!consumed.returnLastFrame && video.returnLastFrame) {
        video.returnLastFrame = { supported: false, default: false };
    }
    if (!consumed.webSearch && video.webSearch) {
        video.webSearch = { supported: false, default: false };
    }
    if (droppedOps.size > 0 && Array.isArray(video.operations)) {
        const nextOps = video.operations.filter((op) => !droppedOps.has(op));
        video.operations = nextOps.length ? nextOps : ["text_to_video"];
        if (!video.operations.includes(video.defaultOperation)) {
            video.defaultOperation = video.operations[0] || "text_to_video";
        }
        if (video.operationReferences) {
            const pruned: NonNullable<VideoCapabilityConfig["operationReferences"]> = {};
            for (const [op, refs] of Object.entries(video.operationReferences)) {
                if (video.operations.includes(op)) pruned[op] = { ...refs };
            }
            video.operationReferences = pruned;
        }
    }

    const slotCap = maxProtocolImageSlots(consumed);
    if (slotCap === 0) {
        video.references.maxImages = 0;
        video.references.minImages = 0;
        if (video.operationReferences) {
            const nextOps = { ...video.operationReferences };
            for (const [op, refs] of Object.entries(nextOps)) {
                nextOps[op] = { ...refs, maxImages: 0, minImages: 0 };
            }
            video.operationReferences = nextOps;
        }
    } else if (slotCap !== null) {
        video.references.maxImages = Math.min(video.references.maxImages, slotCap);
        video.references.minImages = Math.min(video.references.minImages, video.references.maxImages);
        if (video.operationReferences) {
            const nextOps = { ...video.operationReferences };
            for (const [op, refs] of Object.entries(nextOps)) {
                const maxImages = Math.min(refs.maxImages ?? video.references.maxImages, slotCap);
                nextOps[op] = {
                    ...refs,
                    maxImages,
                    ...(refs.minImages !== undefined ? { minImages: Math.min(refs.minImages, maxImages) } : {}),
                };
            }
            video.operationReferences = nextOps;
        }
    }
    if (!consumed.lastFrame) {
        if (video.operations.includes("image_to_video")) {
            const existingOps = video.operationReferences ? { ...video.operationReferences } : {};
            const existingFrame = existingOps.image_to_video;
            const frameMaxImages = Math.min(1, existingFrame?.maxImages ?? video.references.maxImages, video.references.maxImages);
            existingOps.image_to_video = {
                ...(existingFrame || {}),
                maxImages: frameMaxImages,
                ...(existingFrame?.minImages !== undefined ? { minImages: Math.min(existingFrame.minImages, frameMaxImages) } : {}),
            };
            video.operationReferences = existingOps;
        }
        if (!consumed.firstFrame && !consumed.imageRoles && consumed.multiImage) {
            video.preferReferenceMode = true;
        }
    }
    if (!consumed.middleFrame) {
        video.middleFrame = false;
    }
    if (!consumed.lastFrame) {
        video.lastFrameOnly = false;
    }
    if (!consumed.videos) {
        video.references.maxVideos = 0;
        if (video.operationReferences) {
            const nextOps = { ...video.operationReferences };
            for (const [op, refs] of Object.entries(nextOps)) {
                nextOps[op] = { ...refs, maxVideos: 0 };
            }
            video.operationReferences = nextOps;
        }
    }
    if (!consumed.audios) {
        video.references.maxAudios = 0;
        if (video.operationReferences) {
            const nextOps = { ...video.operationReferences };
            for (const [op, refs] of Object.entries(nextOps)) {
                nextOps[op] = { ...refs, maxAudios: 0 };
            }
            video.operationReferences = nextOps;
        }
    }
    if (!consumed.generateAudio) {
        video.generateAudio = { supported: false, default: false };
    }
    if (!consumed.watermark) {
        video.watermark = { supported: false, default: false };
    }
    if (!consumed.duration) {
        video.durationSupported = false;
    }
}

function applyProtocolConsumedImageCapability(image: ImageCapabilityConfig, consumed?: ProtocolConsumedInputs) {
    if (!consumed) return;
    const slotCap = maxProtocolImageSlots(consumed);
    if (slotCap === 0) {
        image.references.maxImages = 0;
    } else if (slotCap !== null) {
        image.references.maxImages = Math.min(image.references.maxImages, slotCap);
    }
    if (!consumed.mask) {
        image.references.maskSupported = false;
    }
    if (!consumed.imageCount) {
        image.maxOutputs = 1;
    }
    if (!consumed.quality) {
        image.quality = { supported: false, values: [], default: "" };
    }
    if (!consumed.transparentBackground) {
        image.transparentBackground = { supported: false, default: false };
    }
    if (!consumed.outputFormat) {
        image.outputFormat = { supported: false };
    }
}

export function defaultModelCapabilityConfig(
    protocol?: ModelProtocol,
    model = "",
    protocols?: ModelProtocolDefinition[],
    options?: { applyConsumedInputs?: boolean },
): ModelCapabilityConfig {
    const text: TextCapabilityConfig = {
        streaming: protocol !== "likeai-text",
        // 文本模型的视觉能力必须由管理员明确开启，不能根据模型名猜测。
        references: { promptMaxChars: 32000, maxImages: 0, maxImageBytes: 0, maxVideos: 0, maxVideoBytes: 0, maxAudios: 0, maxAudioBytes: 0 },
    };
    const effectiveProtocols = protocols?.length ? protocols : runtimeProtocolDefinitions();
    const video = defaultVideoCapabilityConfig(protocol, model);
    const image = defaultImageCapabilityConfig(protocol, model);
    const separator = model.lastIndexOf("::");
    const wantModel = (separator >= 0 ? model.slice(separator + 2) : model).trim();
    const videoDef = effectiveProtocols.length
        ? (modelProtocolDefinitionFor(protocol, "video", effectiveProtocols) || modelProtocolDefinition(protocol, effectiveProtocols))
        : undefined;
    const imageDef = effectiveProtocols.length
        ? (modelProtocolDefinitionFor(protocol, "image", effectiveProtocols) || modelProtocolDefinition(protocol, effectiveProtocols))
        : undefined;
    const workflow = wantModel
        ? videoDef?.workflows?.find((item) => item.id === wantModel && item.capability === "video")
        : undefined;
    if (workflow) applyProtocolWorkflowVideoCapability(video, workflow);
    if (options?.applyConsumedInputs !== false) {
        applyProtocolConsumedVideoCapability(video, videoDef?.consumedInputs);
        applyProtocolConsumedImageCapability(image, imageDef?.consumedInputs);
    }
    return {
        version: 1,
        text,
        image,
        video,
    };
}

function withManagedAutomaticImageSize(profile: ModelCapabilityConfig, managed: boolean): ModelCapabilityConfig {
    const size = profile.image?.size;
    // Named-tier models (e.g. Seedream 1K/2K) adapt through the tier token itself,
    // and fixed non-1K routes cannot accept 1K-billed "auto".
    if (!managed || !profile.image || size?.parameter !== "size" || !size.allowCustom || size.values.includes("auto")) return profile;
    if (size.values.some((value) => /^\d+(?:\.\d+)?k$/i.test(value))) return profile;
    if (size.presets?.length && !size.presets.some((preset) => preset.tier.toLowerCase() === "1k")) return profile;
    return { ...profile, image: { ...profile.image, size: { ...size, values: [...size.values, "auto"] } } };
}

export function modelCapabilityConfigFor(
    config: { channels: Array<{ id: string; legacyIds?: string[]; models: string[]; baseUrl?: string; credentialRef?: string; interfaceType?: ModelProtocol; modelProfiles?: Array<{ model: string; capability?: string; capabilitySource?: "user"; capabilityConfig?: ModelCapabilityConfig; protocol?: ModelProtocol; imageCapabilitiesVersion?: string; videoCapabilitiesVersion?: string }> }> },
    model: string,
): ModelCapabilityConfig {
    const separator = model.indexOf("::");
    const channelId = separator >= 0 ? model.slice(0, separator) : "";
    const modelName = separator >= 0 ? model.slice(separator + 2) : model;
    const channel = channelForId(config.channels, channelId) || config.channels.find((item) => item.models.includes(modelName));
    // Older desktop config migrations can leave two entries for the same model:
    // a legacy operation-only array followed by the real capability object. The
    // first-match lookup silently selected the malformed legacy entry, so video
    // reference requests were evaluated against stale limits. Prefer a complete
    // capability object while retaining the legacy entry as a fallback.
    const profile = channel?.modelProfiles?.find((item) => item.model === modelName && item.capabilityConfig && !Array.isArray(item.capabilityConfig)) || channel?.modelProfiles?.find((item) => item.model === modelName);
    const protocol = profile?.protocol || channel?.interfaceType;
    const managedChannel = Boolean(channel?.credentialRef) || isManagedGatewayEndpoint(channel?.baseUrl) || channel?.id === "beeftv";
    const managedImage = protocol === "openai-image" && managedChannel;
    if (profile?.imageCapabilitiesVersion && profile.capabilityConfig?.image) {
        return withManagedAutomaticImageSize(structuredClone(profile.capabilityConfig), managedImage);
    }
    const sourcedVideo = versionedVideoCapability(profile?.capabilityConfig?.video, profile?.videoCapabilitiesVersion);
    if (sourcedVideo) return { ...defaultModelCapabilityConfig(undefined, "", undefined, { applyConsumedInputs: false }), video: sourcedVideo };
    const fallback = defaultModelCapabilityConfig(protocol, modelName, undefined, { applyConsumedInputs: !managedChannel });
    // Official gateway contracts also upgrade capabilities cached by older installs.
    if (protocol === "openai-image" && beefTVImageContract(modelName)?.fixedOutputs && isManagedGatewayEndpoint(channel?.baseUrl)) {
        return fallback;
    }
    if (!profile?.capabilityConfig) {
        alignDocumentedVideoRouteLimits(fallback.video, protocol, modelName, channel);
        return fallback;
    }
    const capabilityConfig = normalizeModelCapabilityConfig(profile.capabilityConfig);
    const text = capabilityConfig.text ? { ...fallback.text!, ...capabilityConfig.text, references: { ...fallback.text!.references, ...capabilityConfig.text.references } } : fallback.text;
    const video = (capabilityConfig.video ? { ...fallback.video!, ...capabilityConfig.video, references: { ...fallback.video!.references, ...capabilityConfig.video.references, promptMaxUtf16Units: capabilityConfig.video.references.promptMaxUtf16Units ?? 0 } } : fallback.video)!;
    alignDocumentedVideoRouteLimits(video, protocol, modelName, channel);
    const image = upgradeGPTImageCapability(mergeConfiguredImageCapability(fallback.image!, capabilityConfig.image), protocol, modelName);
    if (!managedChannel && profile.capabilitySource !== "user") {
        applyProtocolConsumedVideoCapability(video, resolveProtocolConsumedInputs(protocol, "video"));
        applyProtocolConsumedImageCapability(image, resolveProtocolConsumedInputs(protocol, "image"));
    }
    return withManagedAutomaticImageSize({ ...fallback, ...capabilityConfig, text, image, video }, managedImage);
}
