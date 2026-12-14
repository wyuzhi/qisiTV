import { audioSpeechProfile, resolveEffectiveAudioReferenceCounts, type AudioSpeechProfile } from "@/lib/audio-generation";
import { audioModelSupportsVideoReference } from "@/lib/audio-mode-bundle";
import { isBeefTVEndpoint } from "@/lib/beeftv-video-contracts";
import { channelForId } from "@/lib/channel-identity";
import { sanitizeMediaCapabilities, type MediaCapability } from "@/lib/media-capabilities";
import { defaultImageCapabilityConfig, hasUserModelCapability, imageCapabilityAllowsEmptyPrompt, modelCapabilityConfigFor, normalizeImageValue, normalizeVideoValue, STANDARD_IMAGE_SIZE_VALUES, videoDurationAllowed, videoReferencesForOperation, type ImageCapabilityConfig, type VideoCapabilityConfig } from "@/lib/model-capabilities";
import { normalizeVideoBoolean } from "@/lib/video-generation-options";
import { imageSizePresets, withCustomImageRatioPresets } from "@/lib/image-size-presets";
import { channelModelProfile, filterModelsByCapability, modelOptionName, normalizeModelOptionValue, resolveModelChannel, selectableModelsByCapability, type AiConfig, type ModelCapability } from "@/stores/use-config-store";

export type ModelInputSummary = {
    textCount: number;
    imageCount: number;
    videoCount: number;
    audioCount: number;
    characterCount: number;
    /** Number of connected Character Cards that carry a bound audio voice sample. */
    characterVoiceAudioCount?: number;
    /** True after hydrateNodeGenerationContext has already folded character voice samples into audioCount. */
    characterVoiceSamplesHydrated?: boolean;
};

export type ModelRequirements = {
    capability?: ModelCapability;
    input?: ModelInputSummary;
    videoOperation?: string;
    videoSeconds?: string;
    imageSize?: string;
    options?: Record<string, unknown>;
};

export type DisplayModelGroup = {
    key: string;
    label: string;
    models: string[];
};

export type ModelReferenceLimits = {
    maxImages: number;
    maxVideos: number;
    maxAudios: number;
};

export function groupModelsByDisplayName(config: AiConfig, models: string[]): DisplayModelGroup[] {
    const groups = new Map<string, DisplayModelGroup>();
    models.forEach((model) => {
        const channel = resolveModelChannel(config, model);
        const label = configuredModelDisplayName(config, model);
        const key = `${channel.id}\u0000${label.toLocaleLowerCase()}`;
        const current = groups.get(key);
        if (current) current.models.push(model);
        else groups.set(key, { key, label, models: [model] });
    });
    return Array.from(groups.values());
}

export function configuredModelDisplayName(config: AiConfig, value: string) {
    const model = modelOptionName(value);
    const channel = resolveModelChannel(config, value);
    return channelModelProfile(channel, model)?.displayName?.trim() || model;
}

/**
 * 只有三种能力来源可以限制用户：服务端目录带版本号的声明、部署方配置的系统渠道、用户在「能力与参数」里亲手改过的值。
 * 设置页自动补出的默认能力只用来填充界面选项，不代表上游的真实上限，因此不能置灰模型或裁掉参考素材。
 */
export function hasDeclaredModelCapability(config: AiConfig, model: string, capability: "image" | "video") {
    if (!config?.channels?.length) return false;
    const channel = resolveModelChannel(config, model);
    const profile = channelModelProfile(channel, modelOptionName(model));
    if (!profile?.capabilityConfig?.[capability]) return false;
    const version = capability === "image" ? profile.imageCapabilitiesVersion : profile.videoCapabilitiesVersion;
    return Boolean(version?.trim()) || channel.scope === "system" || hasUserModelCapability(profile);
}

export function hasDeclaredAudioMediaCapability(config: AiConfig, model: string): boolean {
    return Boolean(declaredAudioMediaCapability(config, model));
}

function declaredAudioMediaCapability(config: AiConfig, model: string): MediaCapability | undefined {
    if (!config?.channels?.length) return undefined;
    const channel = resolveModelChannel(config, model);
    const profile = channelModelProfile(channel, modelOptionName(model));
    if (!profile?.mediaCapabilitiesVersion?.trim()) return undefined;
    return sanitizeMediaCapabilities(profile.mediaCapabilities)?.audio;
}

function resolveVoicePreviewUrl(rawUrl?: string, channelBaseUrl?: string): string | undefined {
    const trimmed = String(rawUrl || "").trim();
    if (!trimmed) return undefined;
    if (/^https?:\/\//i.test(trimmed)) return trimmed;
    if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return undefined;
    const base = String(channelBaseUrl || "").trim();
    if (!/^https?:\/\//i.test(base)) return undefined;
    try {
        return new URL(trimmed, new URL(base).origin).toString();
    } catch {
        return undefined;
    }
}

export function resolvedAudioSpeechProfile(config: AiConfig, model: string): AudioSpeechProfile {
    const channel = config?.channels?.length ? resolveModelChannel(config, model) : undefined;
    const modelProfile = channel ? channelModelProfile(channel, modelOptionName(model)) : undefined;
    const sanitized = modelProfile?.mediaCapabilitiesVersion?.trim()
        ? sanitizeMediaCapabilities(modelProfile.mediaCapabilities)
        : undefined;
    const declaredMedia =
        sanitized?.audio ??
        (sanitized?.video?.operations.includes("video_translation") ? sanitized.video : undefined);
    const customAudio = modelProfile?.capabilityConfig?.audio;
    const profile = audioSpeechProfile(model, declaredMedia, customAudio);
    if (!profile.voices.some((item) => item.previewUrl)) return profile;
    return {
        ...profile,
        voices: profile.voices.map((item) => {
            if (!item.previewUrl) return item;
            const resolved = resolveVoicePreviewUrl(item.previewUrl, channel?.baseUrl);
            return resolved ? { ...item, previewUrl: resolved } : { value: item.value, label: item.label };
        }),
    };
}

export type CatalogPresetVoiceOption = {
    voiceKey: string;
    label: string;
    provider: string;
    modelLabel: string;
    previewUrl?: string;
};

export type CatalogPresetVoiceGroup = {
    key: string;
    label: string;
    options: CatalogPresetVoiceOption[];
};

/**
 * Collect concrete preset voices (excluding dynamic "auto") from all configured
 * audio models in the active workspace config, deduplicating sibling models
 * that expose the exact same voice set.
 */
export function collectCatalogPresetVoices(config: AiConfig): CatalogPresetVoiceGroup[] {
    if (!config?.channels?.length) return [];
    const audioModels = selectableModelsByCapability(config, "audio");
    if (!audioModels.length) return [];

    type PendingGroup = {
        signature: string;
        modelLabels: string[];
        options: CatalogPresetVoiceOption[];
    };
    const bySignature = new Map<string, PendingGroup>();
    const optionByVoiceKey = new Map<string, CatalogPresetVoiceOption>();

    for (const model of audioModels) {
        const profile = resolvedAudioSpeechProfile(config, model);
        if (!profile.showVoice || !profile.voices.length) continue;
        const concreteVoices = profile.voices.filter((item) => item.value.trim() && item.value.trim().toLowerCase() !== "auto");
        if (!concreteVoices.length) continue;

        const modelLabel = configuredModelDisplayName(config, model);
        const signature = concreteVoices.map((item) => item.value).join("\u0000");
        const existing = bySignature.get(signature);
        if (existing) {
            if (!existing.modelLabels.includes(modelLabel)) existing.modelLabels.push(modelLabel);
            // Upgrade missing preview URLs strictly by voice key (never positional index).
            for (const voice of concreteVoices) {
                const target = optionByVoiceKey.get(voice.value);
                if (voice.previewUrl && target && !target.previewUrl) {
                    target.previewUrl = voice.previewUrl;
                }
            }
            continue;
        }

        const freshOptions: CatalogPresetVoiceOption[] = [];
        for (const voice of concreteVoices) {
            const seen = optionByVoiceKey.get(voice.value);
            if (seen) {
                if (voice.previewUrl && !seen.previewUrl) {
                    seen.previewUrl = voice.previewUrl;
                }
                continue;
            }
            const opt: CatalogPresetVoiceOption = {
                voiceKey: voice.value,
                label: voice.label,
                provider: modelOptionName(model),
                modelLabel,
                ...(voice.previewUrl ? { previewUrl: voice.previewUrl } : {}),
            };
            optionByVoiceKey.set(voice.value, opt);
            freshOptions.push(opt);
        }
        if (!freshOptions.length) continue;
        bySignature.set(signature, { signature, modelLabels: [modelLabel], options: freshOptions });
    }

    return Array.from(bySignature.values()).map((group) => ({
        key: group.signature,
        label: group.modelLabels.join(" / "),
        options: group.options,
    }));
}

export function audioModelsSupportReferenceKind(config: AiConfig, kind: "image" | "audio" | "video"): boolean {
    const options = selectableModelsByCapability(config, "audio");
    if (!options.length) return kind !== "video";
    const probe: ModelInputSummary = {
        textCount: 0,
        imageCount: kind === "image" ? 1 : 0,
        videoCount: kind === "video" ? 1 : 0,
        audioCount: kind === "audio" ? 1 : 0,
        characterCount: 0,
    };
    return options.some((model) => !modelCompatibilityError(config, model, { capability: "audio", input: probe }));
}

export function audioSubmissionCompatibilityError(config: AiConfig, model: string, input: ModelInputSummary): string {
    const error = modelCompatibilityError(config, model, { capability: "audio", input });
    if (!error) return "";
    const lead = error.startsWith("音频模型") || error.startsWith("角色配音") ? error : `当前音频模型${error}`;
    return `${lead}。请切换兼容模型或调整已连接的参考素材。`;
}

export interface ModelCompatibilityIssue {
    reason: string;
    shortReason: string;
}

export function modelCompatibilityIssue(config: AiConfig, model: string, requirements?: ModelRequirements): ModelCompatibilityIssue | null {
    const capability = requirements?.capability;
    if (!capability) return null;
    const input = requirements?.input;
    const visualInputCount = input ? input.imageCount + input.characterCount : 0;

    if (capability === "image") {
        const hasDeclaredImageCapability = hasDeclaredModelCapability(config, model, "image");
        const image = modelCapabilityConfigFor(config, model).image!;
        // 尺寸兼容不依赖输入摘要：无输入时（如画布重试/工具链）也要按尺寸过滤组内模型。
        if (hasDeclaredImageCapability && image.size.parameter !== "none" && requirements.imageSize && !image.size.allowCustom && !image.size.values.includes(requirements.imageSize)) {
            return { reason: "不支持当前尺寸", shortReason: "不支持当前尺寸" };
        }
        if (!input) return null;
        if (input.videoCount > 0) return { reason: "图片模型不支持参考视频", shortReason: "不支持参考视频" };
        if (input.audioCount > 0) return { reason: "图片模型不支持参考音频", shortReason: "不支持参考音频" };
        if (hasDeclaredImageCapability && visualInputCount > 0 && image.references.maxImages === 0) {
            return { reason: "仅支持文生图，不支持图片重绘", shortReason: "仅支持文生图" };
        }
        if (hasDeclaredImageCapability && visualInputCount > image.references.maxImages) {
            const text = `最多支持 ${image.references.maxImages} 张参考图`;
            return { reason: text, shortReason: text };
        }
        if (hasDeclaredImageCapability && imageCapabilityAllowsEmptyPrompt(image) && visualInputCount === 0) {
            return { reason: "至少需要 1 张参考图", shortReason: "需参考图" };
        }
        return null;
    }

    if (capability === "video") {
        const capabilityConfig = modelCapabilityConfigFor(config, model);
        if (!hasDeclaredModelCapability(config, model, "video")) return null;
        const profile = capabilityConfig.video!;
        if (requirements.videoOperation !== "draft_to_final" && requirements.videoSeconds && !videoDurationAllowed(profile, Number(requirements.videoSeconds))) {
            return { reason: "不支持当前视频时长", shortReason: "不支持当前视频时长" };
        }
        if (!input) return null;
        const operation = resolveVideoOperation(input, requirements.videoOperation, profile);
        const refOperation = profile.operations.includes(operation)
            ? operation
            : visualInputCount > 0 && input.videoCount === 0 && profile.operations.includes("image_to_video")
              ? "image_to_video"
              : operation;
        const refs = videoReferencesForOperation(profile, refOperation);
        const maxImages = refOperation === "image_to_video" ? Math.min(2, refs.maxImages) : refs.maxImages;
        if (visualInputCount < (refs.minImages ?? 0)) {
            const text = `至少需要 ${refs.minImages} 张参考图`;
            return { reason: text, shortReason: text };
        }
        if (visualInputCount > maxImages) {
            const text = `最多支持 ${maxImages} 张参考图`;
            return { reason: text, shortReason: text };
        }
        if (input.videoCount > refs.maxVideos) {
            const text = `最多支持 ${refs.maxVideos} 个参考视频`;
            return { reason: text, shortReason: text };
        }
        if (input.audioCount > refs.maxAudios) {
            const text = `最多支持 ${refs.maxAudios} 个参考音频`;
            return { reason: text, shortReason: text };
        }
        if (operation !== "concat" && !profile.operations.includes(operation)) {
            const text = `不支持${videoOperationLabel(operation)}`;
            return { reason: text, shortReason: text };
        }
        return null;
    }

    if (!input) return null;

    if (capability === "text") {
        return input.audioCount > 0 ? { reason: "文本模型不支持参考音频", shortReason: "不支持参考音频" } : null;
    }

    if (input.videoCount > 0) {
        if (!audioModelSupportsVideoReference(config, model)) {
            return { reason: "音频模型不支持参考视频", shortReason: "不支持参考视频" };
        }
        if (input.videoCount > 1) {
            return { reason: "最多支持 1 个参考视频", shortReason: "最多支持 1 个参考视频" };
        }
    }
    const audioCapability = declaredAudioMediaCapability(config, model);
    const audioRefs = resolveEffectiveAudioReferenceCounts(input, audioCapability);
    if (input.characterCount > 1 && !audioRefs.multiSpeakerVoiceSamples) {
        return { reason: "角色配音一次只能引用一个角色卡", shortReason: "最多支持 1 个角色卡" };
    }
    if (!audioCapability) return null;
    if (input.imageCount > 0 && !audioRefs.supportsImageRef) return { reason: "不支持参考图片", shortReason: "不支持参考图片" };
    if (audioRefs.totalAudioCount > 0 && !audioRefs.supportsAudioRef) return { reason: "不支持参考音频", shortReason: "不支持参考音频" };
    const maxAudios = audioCapability.controls?.audio_urls?.max;
    if (audioRefs.supportsAudioRef && typeof maxAudios === "number" && maxAudios > 0 && audioRefs.totalAudioCount > maxAudios) {
        return { reason: `最多支持 ${maxAudios} 个参考音频`, shortReason: `最多 ${maxAudios} 个参考音频` };
    }
    return null;
}

export function modelCompatibilityError(config: AiConfig, model: string, requirements?: ModelRequirements) {
    return modelCompatibilityIssue(config, model, requirements)?.reason || "";
}

export function modelRequestOptions(config: AiConfig, capability: ModelCapability) {
    switch (capability) {
        case "image":
            return { size: config.size, quality: config.quality, transparentBackground: config.transparentBackground === "true", count: Number(config.count) };
        case "video":
            return { size: config.size, videoSeconds: Number(config.videoSeconds), vquality: config.vquality, videoGenerateAudio: config.videoGenerateAudio === "true", videoWatermark: config.videoWatermark === "true" };
        case "audio":
            return {
                audioVoice: config.audioVoice,
                audioEmotion: config.audioEmotion,
                audioFormat: config.audioFormat,
                audioSampleRate: config.audioSampleRate,
                audioSpeed: Number(config.audioSpeed),
                audioPitch: Number(config.audioPitch),
                audioVolume: Number(config.audioVolume),
                audioInstructions: config.audioInstructions,
                audioRefText: config.audioRefText,
                audioLanguage: config.audioLanguage,
            };
        default:
            return {};
    }
}

export function compatibleModelInGroup(config: AiConfig, models: string[], requirements?: ModelRequirements, preferred?: string) {
    const compatible = models.filter((model) => !modelCompatibilityError(config, model, requirements));
    if (!compatible.length) return "";
    if (compatible.length === 1) return compatible[0];
    return compatible.sort((left, right) => (left === preferred ? -1 : right === preferred ? 1 : 0))[0];
}

export function resolveCompatibleModel(config: AiConfig, selected: string, requirements?: ModelRequirements) {
    if (!requirements?.capability) return selected;
    const options = selectableModelsByCapability(config, requirements.capability);
    if (!options.length) return selected;
    const selectedGroup = groupModelsByDisplayName(config, options).find((group) => group.models.includes(selected));
    if (!selectedGroup) return selected;
    return compatibleModelInGroup(config, selectedGroup.models, requirements, selected);
}

function canvasImageBatchProfile(profile: ImageCapabilityConfig): ImageCapabilityConfig {
    // 普通图片批次拆成单张请求，只有原生固定批次与纯参考图免提示词转换模型沿用渠道输出约束。
    return profile.fixedOutputs || profile.maxOutputs === 15 || imageCapabilityAllowsEmptyPrompt(profile)
        ? profile
        : { ...profile, maxOutputs: 15 };
}

// 同显示名分组的模型族：尺寸/比例/分辨率选项取组内全部模型配置的并集，
// 让用户能看到并选择任意成员支持的能力，选中后由兼容路由落到具体模型。
// 质量、透明背景等其余能力取当前选中（路由后）模型的配置，与创作页面一致。
export function mergedImageCapabilityConfig(config: AiConfig, selected: string): ImageCapabilityConfig {
    const options = selectableModelsByCapability(config, "image");
    const group = options.length ? groupModelsByDisplayName(config, options).find((item) => item.models.includes(selected)) : undefined;
    const models = group?.models.length ? group.models : [selected];
    const profilesByModel = new Map(models.map((model) => {
        const profile = modelCapabilityConfigFor(config, model).image;
        return [model, profile && isBeefTVModelRoute(model, config) ? withCustomImageRatioPresets(profile) : profile] as const;
    }));
    const selectedProfile = profilesByModel.get(selected);
    const profiles = [...profilesByModel.values()].filter((profile): profile is ImageCapabilityConfig => Boolean(profile));
    const base = canvasImageBatchProfile(selectedProfile || profiles[0] || defaultImageCapabilityConfig());
    if (profiles.length <= 1) return base;
    const concreteValues = Array.from(new Set(profiles.flatMap((profile) => profile.size.values).filter((value) => value !== "*")));
    const allowCustom = profiles.some((profile) => profile.size.allowCustom || profile.size.values.includes("*"));
    const values = concreteValues.length ? concreteValues : allowCustom ? [...STANDARD_IMAGE_SIZE_VALUES] : [];
    const presets = profiles.some((profile) => profile.size.presets) ? [...new Map(profiles.flatMap((profile) => imageSizePresets(profile)).map((preset) => [`${preset.tier}:${preset.ratio}:${preset.size}`, preset])).values()] : undefined;
    return { ...base, size: { ...base.size, values, allowCustom, presets } };
}

export function imageModelAllowsEmptyPrompt(config: AiConfig, model: string): boolean {
    return hasDeclaredModelCapability(config, model, "image")
        && imageCapabilityAllowsEmptyPrompt(mergedImageCapabilityConfig(config, model));
}

// 切换模型后初始化图片参数为该模型能力默认值，避免旧参数在目标模型族不兼容导致无法切换。
export function defaultImageParamsForModel(config: AiConfig, model: string): Pick<AiConfig, "size" | "quality" | "transparentBackground" | "outputFormat" | "imageControls"> {
    const image = modelCapabilityConfigFor(config, model).image;
    if (!image) return { size: "1:1", quality: "auto", transparentBackground: "false", outputFormat: "", imageControls: undefined };
    const sizeValues = image.size.values.filter((value) => value !== "*");
    const sizeDefault = image.size.default !== "*" && image.size.default ? image.size.default : sizeValues[0] || "1:1";
    return {
        size: sizeDefault,
        quality: image.quality.default || "auto",
        transparentBackground: String(image.transparentBackground.default ?? false),
        outputFormat: image.outputFormat?.default || "",
        imageControls: undefined,
    };
}

export function resolveMaskEditModel(config: AiConfig, requestedModel?: string) {
    const rawCandidates = [
        requestedModel,
        config.imageModel,
        ...(config.imageModels || []),
        ...selectableModelsByCapability(config, "image"),
        config.model,
        ...(config.models || []),
    ].filter((item): item is string => Boolean(item?.trim()));
    const imageCandidates = filterModelsByCapability(rawCandidates, "image", config.channels);
    // 局部编辑不能因为蒙版能力差异静默切换用户选择的模型。
    return imageCandidates[0] || "";
}

export function normalizeMaskEditQuality(quality: string | undefined, size: string | undefined, supportedValues?: string[], defaultQuality = "auto") {
    if (supportedValues && !supportedValues.length) return defaultQuality || "auto";
    const aliasToStandard: Record<string, string> = { "1k": "low", "2k": "medium", "4k": "high" };
    const aliasToTier: Record<string, string> = { low: "1k", medium: "2k", high: "4k" };
    const resolveSupported = (candidate: string | undefined) => {
        const lower = String(candidate || "").trim().toLowerCase();
        if (!lower) return "";
        if (!supportedValues?.length) return lower;
        const exact = supportedValues.find((item) => item.toLowerCase() === lower);
        if (exact) return exact;
        const mapped = aliasToStandard[lower] || aliasToTier[lower];
        if (mapped) {
            const match = supportedValues.find((item) => item.toLowerCase() === mapped);
            if (match) return match;
        }
        return "";
    };
    const value = String(quality || "").trim().toLowerCase();
    if (value && value !== "auto" && value !== "any") return resolveSupported(value) || defaultQuality || "auto";
    const match = String(size || "").trim().toLowerCase().match(/^(\d+)x(\d+)$/);
    if (!match) return resolveSupported(quality || defaultQuality) || defaultQuality || "auto";
    const pixels = Number(match[1]) * Number(match[2]);
    const tier = pixels <= 2_000_000 ? "1k" : pixels <= 4_300_000 ? "2k" : pixels <= 16_777_216 ? "4k" : pixels <= 75_497_472 ? "8k" : "";
    return (tier && resolveSupported(tier)) || resolveSupported(quality || defaultQuality) || defaultQuality || "auto";
}

export function normalizeMaskEditSize(size: string | undefined, supportedValues: string[] | undefined, defaultSize: string, allowCustom = false) {
    const raw = String(size || "").trim();
    if (!raw) return defaultSize;
    if (!supportedValues?.length || supportedValues.includes("*")) return raw;
    const matched = supportedValues.find((item) => item.toLowerCase() === raw.toLowerCase());
    if (matched) return matched;
    if (allowCustom && /^\d+x\d+$/i.test(raw)) return raw;
    return defaultSize;
}

const MASK_EDIT_MODEL_REQUIREMENTS: ModelRequirements = {
    capability: "image",
    input: { textCount: 0, imageCount: 1, videoCount: 0, audioCount: 0, characterCount: 0 },
};

export function resolvePreferredMaskEditModel(config: AiConfig, preferredModel?: string) {
    const requested = preferredModel?.trim();
    if (!requested) return "";
    const selectable = selectableModelsByCapability(config, "image");
    if (!selectable.length) return "";
    const normalized = normalizeModelOptionValue(requested, config.channels || []);
    if (!normalized || !selectable.includes(normalized)) return "";
    if (modelCompatibilityError(config, normalized, MASK_EDIT_MODEL_REQUIREMENTS)) return "";
    if (modelCapabilityConfigFor(config, normalized).image?.references.maxImages === 0) return "";
    return normalized;
}

export function initialMaskEditConfig(config: AiConfig, preferredModel?: string): AiConfig {
    const remembered = resolvePreferredMaskEditModel(config, preferredModel);
    const targetModel = remembered || resolveMaskEditModel(config, config.imageModel || config.model);
    const defaults = defaultImageParamsForModel(config, targetModel);
    const image = modelCapabilityConfigFor(config, targetModel).image;
    const size = normalizeMaskEditSize(config.size, image?.size.values, defaults.size, image?.size.allowCustom);
    const quality = normalizeMaskEditQuality(config.quality, config.size, image?.quality.supported ? image.quality.values : [], defaults.quality);
    return { ...config, model: targetModel, imageModel: targetModel, size, quality, count: image ? normalizeImageValue(image, { count: config.count }).count : config.count };
}

export type ModelGenerationDefaults = Pick<AiConfig, "size" | "quality" | "transparentBackground" | "count" | "videoSeconds" | "vquality" | "videoGenerateAudio" | "videoWatermark">;

type ModelVideoBooleanOptions = Pick<AiConfig, "videoGenerateAudio" | "videoWatermark">;

export function resolveModelGenerationDefaults(
    config: AiConfig,
    model: string,
    capability: "image" | "video" | undefined,
    explicit: Partial<ModelGenerationDefaults> = {},
    fallback: Partial<ModelGenerationDefaults> = {},
): Partial<ModelGenerationDefaults> {
    if (!capability) return {};
    const channel = resolveModelChannel(config, model);
    const profile = channel.modelProfiles?.find((item) => item.model === modelOptionName(model));
    // A channel model capability profile is an explicit per-model contract too.
    // The persisted global values are legacy defaults and must not override a
    // model's configured duration, ratio, or resolution on a new canvas node.
    const hasModelCapabilityProfile = Boolean(profile?.capabilityConfig);
    const source = (key: keyof ModelGenerationDefaults) => explicit[key] ?? (hasModelCapabilityProfile ? undefined : fallback[key]);
    const capabilityProfile = modelCapabilityConfigFor(config, model);

    if (capability === "image" && capabilityProfile.image) {
        const normalized = normalizeImageValue(canvasImageBatchProfile(capabilityProfile.image), {
            size: source("size"),
            quality: source("quality"),
            count: source("count"),
            transparentBackground: source("transparentBackground"),
        });
        return normalized;
    }

    if (capability === "video" && capabilityProfile.video) {
        const normalized = normalizeVideoValue(capabilityProfile.video, {
            seconds: source("videoSeconds"),
            ratio: source("size"),
            resolution: source("vquality"),
        });
        return {
            videoSeconds: normalized.seconds,
            size: normalized.ratio,
            vquality: normalized.resolution.replace(/p$/i, ""),
            videoGenerateAudio: normalizeVideoBoolean(source("videoGenerateAudio")) ?? String(capabilityProfile.video.generateAudio.default),
            videoWatermark: source("videoWatermark") ?? String(capabilityProfile.video.watermark.default),
        };
    }

    return {};
}

export function resolveModelVideoBooleanOptions(config: AiConfig, model: string, explicit: Partial<ModelVideoBooleanOptions> = {}, fallback: Partial<ModelVideoBooleanOptions> = {}): ModelVideoBooleanOptions {
    const profile = modelCapabilityConfigFor(config, model).video!;
    const defaults = resolveModelGenerationDefaults(config, model, "video", explicit, fallback);
    return {
        videoGenerateAudio: profile.generateAudio.supported ? (defaults.videoGenerateAudio ?? String(profile.generateAudio.default)) : String(profile.generateAudio.default),
        videoWatermark: profile.watermark.supported ? (defaults.videoWatermark ?? String(profile.watermark.default)) : "false",
    };
}

export function maxModelInputCapacity(config: AiConfig, capability: "image" | "video", kind: "image" | "video" | "audio") {
    const options = selectableModelsByCapability(config, capability);
    if (!options.length) return null;
    if (options.some((model) => !hasDeclaredModelCapability(config, model, capability))) return null;
    return options.reduce((maximum, model) => {
        const profile = modelCapabilityConfigFor(config, model);
        const value =
            capability === "image" ? (kind === "image" ? profile.image!.references.maxImages : 0) : kind === "image" ? profile.video!.references.maxImages : kind === "video" ? profile.video!.references.maxVideos : profile.video!.references.maxAudios;
        return Math.max(maximum, value);
    }, 0);
}

export function modelGroupReferenceLimits(config: AiConfig, selected: string, capability: ModelCapability, requirements?: ModelRequirements): ModelReferenceLimits | undefined {
    if (capability !== "image" && capability !== "video") return undefined;
    if (selected && !hasDeclaredModelCapability(config, selected, capability)) return undefined;
    const options = selectableModelsByCapability(config, capability);
    const selectedGroup = groupModelsByDisplayName(config, options).find((group) => group.models.includes(selected));
    const groupModels = selectedGroup?.models || (selected ? [selected] : []);
    const declaredModels = groupModels.filter((model) => hasDeclaredModelCapability(config, model, capability));
    if (!declaredModels.length) return undefined;
    const compatibleModels = requirements ? declaredModels.filter((model) => !modelCompatibilityError(config, model, requirements)) : declaredModels;
    const models = compatibleModels.length ? compatibleModels : declaredModels;
    return models.reduce<ModelReferenceLimits>(
        (limits, model) => {
            const profile = modelCapabilityConfigFor(config, model);
            if (capability === "image") {
                return { ...limits, maxImages: Math.max(limits.maxImages, profile.image!.references.maxImages) };
            }
            const references = profile.video!.references;
            return {
                maxImages: Math.max(limits.maxImages, references.maxImages),
                maxVideos: Math.max(limits.maxVideos, references.maxVideos),
                maxAudios: Math.max(limits.maxAudios, references.maxAudios),
            };
        },
        { maxImages: 0, maxVideos: 0, maxAudios: 0 },
    );
}

export function declaredOrOmniVideoCapability(config: Partial<AiConfig> | undefined, model: string): VideoCapabilityConfig | undefined {
    if (!config || !model) return undefined;
    const safeConfig = { ...config, channels: Array.isArray(config.channels) ? config.channels : [] } as AiConfig;
    const video = modelCapabilityConfigFor(safeConfig, model).video;
    if (!video) return undefined;
    return hasDeclaredModelCapability(safeConfig, model, "video") || video.operations.includes("reference_to_video") ? video : undefined;
}

export function inferVideoOperation(input: ModelInputSummary) {
    const visualInputCount = input.imageCount + input.characterCount;
    // 图片或角色决定图生视频主模式，音频只作为附加参考，不应把组合请求
    // 提升为全模态参考；纯音频输入才使用独立的 audio_to_video 能力。
    if (input.videoCount > 0 || visualInputCount > 2) return "reference_to_video";
    if (visualInputCount > 0) return "image_to_video";
    if (input.audioCount > 0) return "audio_to_video";
    return "text_to_video";
}

export function isBeefTVModelRoute(model: string, config?: Partial<AiConfig>): boolean {
    const trimmed = model.trim();
    if (!trimmed) return false;
    const hasPrefix = trimmed.includes("::");
    const [rawPrefix] = trimmed.split("::");
    const channelId = hasPrefix ? rawPrefix.trim() : "";
    const optionName = modelOptionName(trimmed);
    if (!optionName) return false;
    if (config?.channels?.length) {
        if (!hasPrefix || !channelId) return false;
        const hasModel = (item: AiConfig["channels"][number]) =>
            item.models.includes(optionName) || Boolean(item.modelProfiles?.some((profile) => profile.model === optionName));
        const matched = channelForId(config.channels, channelId);
        const channel = matched && hasModel(matched) ? matched : undefined;
        if (!channel) return false;
        return isBeefTVEndpoint(channel.baseUrl || "") || (!channel.baseUrl?.trim() && channel.id.trim().toLowerCase() === "beeftv");
    }
    if (hasPrefix) return channelId.toLowerCase() === "beeftv";
    return Boolean(config?.baseUrl && isBeefTVEndpoint(config.baseUrl));
}

export type ResolveVideoOperationOptions = {
    hasExplicitFrame?: boolean;
};

export function resolveVideoOperation(
    input: ModelInputSummary,
    storedOperation?: string,
    profile?: VideoCapabilityConfig | null,
    options?: ResolveVideoOperationOptions,
) {
    const visualInputCount = input.imageCount + input.characterCount;
    const totalMediaCount = visualInputCount + input.videoCount + input.audioCount;
    const supportsReferenceVideo = profile ? profile.operations.includes("reference_to_video") : undefined;
    const hasExplicitOpRefs = profile?.operationReferences !== undefined;
    if (storedOperation && !["text_to_video", "image_to_video", "audio_to_video", "extend", "reference_to_video"].includes(storedOperation)) return storedOperation;
    if (storedOperation === "extend" && input.videoCount > 0) return storedOperation;
    if (storedOperation === "reference_to_video" && totalMediaCount > 0 && supportsReferenceVideo !== false) return storedOperation;
    const inferred = inferVideoOperation(input);
    if (inferred === "image_to_video" && supportsReferenceVideo) {
        if (
            profile?.preferReferenceMode &&
            storedOperation !== "image_to_video" &&
            input.imageCount > 0 &&
            !options?.hasExplicitFrame
        ) {
            return "reference_to_video";
        }
        const frameRefs = videoReferencesForOperation(profile!, "image_to_video");
        const frameMaxVideos = hasExplicitOpRefs ? frameRefs.maxVideos : 0;
        const frameMaxAudios = hasExplicitOpRefs ? frameRefs.maxAudios : 0;
        if (
            visualInputCount > Math.min(2, frameRefs.maxImages) ||
            visualInputCount < (frameRefs.minImages ?? 0) ||
            input.videoCount > frameMaxVideos ||
            input.audioCount > frameMaxAudios ||
            input.characterCount > 0
        ) {
            return "reference_to_video";
        }
    }
    if (inferred === "audio_to_video" && supportsReferenceVideo && profile?.operationReferences?.audio_to_video) {
        const audioRefs = videoReferencesForOperation(profile, "audio_to_video");
        if (input.audioCount > audioRefs.maxAudios) return "reference_to_video";
    }
    if (inferred === "reference_to_video" && supportsReferenceVideo === false && input.videoCount === 0 && input.characterCount === 0 && visualInputCount > 0 && profile?.operations.includes("image_to_video")) {
        const frameRefs = videoReferencesForOperation(profile, "image_to_video");
        if (visualInputCount <= Math.min(2, frameRefs.maxImages) && input.audioCount <= frameRefs.maxAudios) return "image_to_video";
    }
    return inferred;
}

function videoOperationLabel(operation: string) {
    if (operation === "text_to_video") return "文生视频";
    if (operation === "image_to_video") return "图生视频";
    if (operation === "audio_to_video") return "音频生视频";
    if (operation === "reference_to_video") return "全模态参考";
    if (operation === "extend") return "视频续写";
    if (operation === "inpaint") return "视频局部修改";
    if (operation === "draft_to_final") return "样片转成片";
    return "当前生成模式";
}
