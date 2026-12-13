import { resolveEffectiveAudioReferenceCounts } from "@/lib/audio-generation";
import {
    isDedicatedMediaToolCapability,
    sanitizeMediaCapabilities,
    type MediaCapability,
} from "@/lib/media-capabilities";
import {
    allowedDialogueEnhancementOptions,
    allowedFormatsFromCapability,
    allowedSampleRatesFromCapability,
    isManagedBeefTVChannel,
    SEED_AUDIO_TRANSLATION_LANG_CODES,
    translationLanguageLabel,
    type SeedAudioToolMatch,
} from "@/lib/seed-audio-tools";
import {
    channelModelProfile,
    modelOptionName,
    resolveModelChannel,
    type AiConfig,
} from "@/stores/use-config-store";
import type { CanvasNodeData } from "@/types/canvas";
import type { ReferenceAudio, ReferenceVideo } from "@/types/media";

export type CanvasAudioBundleMode = "dubbing" | "stem_separation" | "video_translation";

export type AudioBundleInputSummary = {
    imageCount: number;
    videoCount: number;
    audioCount: number;
    characterCount: number;
    characterVoiceAudioCount?: number;
    characterVoiceSamplesHydrated?: boolean;
};

export type AudioModeBundle = {
    baseModelOption: string;
    baseModelId: string;
    channelId: string;
    baseCapability: MediaCapability;
    videoDubbing?: SeedAudioToolMatch;
    stemSeparation?: SeedAudioToolMatch;
    videoTranslation?: SeedAudioToolMatch;
    availableModes: CanvasAudioBundleMode[];
    hasModes: boolean;
    subtitle: string;
};

export type EffectiveAudioNodeState = {
    bundle: AudioModeBundle | null;
    selectedMode: CanvasAudioBundleMode;
    effectiveOperation: "synthesize" | "video_dubbing" | "stem_separation" | "video_translation";
    effectiveModelOption: string;
    effectiveMediaKind: "audio" | "video";
    effectiveCapability?: MediaCapability;
    autoVideoDubbing: boolean;
    requiresPrompt: boolean;
    durationSeconds?: number;
    compatibilityError: string;
    placeholder: string;
    submitLabel: string;
};

/**
 * Strictly capability-driven sibling tool discovery: for any declared audio model
 * on an enabled channel, locate sibling dedicated media tools (`video_dubbing`,
 * `stem_separation`, `video_translation`) on the same channel whose model id is a
 * scoped variant (`${baseModelId}-*`). Zero hardcoded official model names.
 */
export function audioModelReferenceLimits(
    config: AiConfig,
    modelOption: string | undefined,
): { maxImages: number; maxVideos: number; maxAudios: number } | undefined {
    const bundle = resolveAudioModelBundle(config, modelOption);
    if (bundle) {
        const refKinds = bundle.baseCapability.referenceKinds;
        const maxAudios = refKinds.includes("audio") ? (bundle.baseCapability.controls?.audio_urls?.max ?? 6) : 0;
        const maxImages = refKinds.includes("image") ? 1 : 0;
        const maxVideos = bundle.videoDubbing ? 1 : 0;
        if (maxAudios > 0 || maxImages > 0 || maxVideos > 0) {
            return { maxImages, maxVideos, maxAudios };
        }
    }
    const trimmed = modelOption?.trim() || "";
    if (!trimmed) return undefined;
    const channel = resolveModelChannel(config, trimmed);
    const profile = channelModelProfile(channel, modelOptionName(trimmed));
    const caps = sanitizeMediaCapabilities(profile?.mediaCapabilities);
    if (!caps?.audio || isDedicatedMediaToolCapability(caps)) return undefined;
    const synthCap = caps.audio;
    const maxAudios = synthCap.referenceKinds.includes("audio") ? (synthCap.controls?.audio_urls?.max ?? 6) : 0;
    const maxImages = synthCap.referenceKinds.includes("image") ? 1 : 0;
    return { maxImages, maxVideos: 0, maxAudios };
}

export function resolveAudioModelBundle(config: AiConfig, modelOption: string | undefined): AudioModeBundle | null {
    const trimmed = modelOption?.trim() || "";
    if (!trimmed) return null;
    const channel = resolveModelChannel(config, trimmed);
    if (!channel?.enabled || !channel.modelProfiles?.length) return null;
    const isManagedChannel = isManagedBeefTVChannel(channel);
    const baseModelId = modelOptionName(trimmed);
    const baseProfile = channelModelProfile(channel, baseModelId);
    if (!baseProfile?.mediaCapabilitiesVersion?.trim()) return null;
    if (!isManagedChannel && baseProfile.mediaProtocolVersion !== "managed-media-v1") return null;
    const baseCapability = sanitizeMediaCapabilities(baseProfile.mediaCapabilities)?.audio;
    if (!baseCapability) return null;

    const baseCaps = sanitizeMediaCapabilities(baseProfile.mediaCapabilities);

    // Collect all non-dedicated audio base model IDs on the channel so each dedicated
    // sibling tool binds strictly to its longest matching base model prefix.
    const channelBaseAudioIds = channel.modelProfiles
        .filter((profile) => {
            if (!profile.mediaCapabilitiesVersion?.trim()) return false;
            if (!isManagedChannel && profile.mediaProtocolVersion !== "managed-media-v1") return false;
            if (isDedicatedMediaToolCapability(profile.mediaCapabilities)) return false;
            return Boolean(sanitizeMediaCapabilities(profile.mediaCapabilities)?.audio);
        })
        .map((profile) => profile.model);

    const channelName = channel.name?.trim() || (isManagedChannel ? "官方算力" : channel.id);
    const makeToolMatch = (modelId: string, displayName: string | undefined, capability: MediaCapability): SeedAudioToolMatch => ({
        modelOption: `${channel.id}::${modelId}`,
        channelId: channel.id,
        channelName,
        modelId,
        modelLabel: displayName?.trim() || modelId,
        isManagedBeefTV: isManagedChannel,
        source: isManagedChannel ? "managed" : "compatible-media-v1",
        capability,
    });

    let videoDubbing: SeedAudioToolMatch | undefined = baseCapability.operations.includes("video_dubbing")
        ? makeToolMatch(baseModelId, baseProfile.displayName, baseCapability)
        : undefined;
    let stemSeparation: SeedAudioToolMatch | undefined = baseCapability.operations.includes("stem_separation")
        ? makeToolMatch(baseModelId, baseProfile.displayName, baseCapability)
        : undefined;
    let videoTranslation: SeedAudioToolMatch | undefined = baseCaps?.video?.operations.includes("video_translation")
        ? makeToolMatch(baseModelId, baseProfile.displayName, baseCaps.video)
        : undefined;

    const dedicatedSiblings = channel.modelProfiles
        .filter((profile) => {
            if (!profile.model.startsWith(`${baseModelId}-`)) return false;
            if (!profile.mediaCapabilitiesVersion?.trim()) return false;
            if (!isManagedChannel && profile.mediaProtocolVersion !== "managed-media-v1") return false;
            if (!isDedicatedMediaToolCapability(profile.mediaCapabilities)) return false;
            let longestBase = baseModelId;
            for (const candidate of channelBaseAudioIds) {
                if (candidate.length > longestBase.length && profile.model.startsWith(`${candidate}-`)) {
                    longestBase = candidate;
                }
            }
            return longestBase === baseModelId;
        })
        .sort((a, b) => a.model.localeCompare(b.model));

    for (const profile of dedicatedSiblings) {
        const caps = sanitizeMediaCapabilities(profile.mediaCapabilities);
        if ((!videoDubbing || videoDubbing.modelId === baseModelId) && caps?.audio?.operations.includes("video_dubbing")) {
            videoDubbing = makeToolMatch(profile.model, profile.displayName, caps.audio);
        }
        if ((!stemSeparation || stemSeparation.modelId === baseModelId) && caps?.audio?.operations.includes("stem_separation")) {
            stemSeparation = makeToolMatch(profile.model, profile.displayName, caps.audio);
        }
        if ((!videoTranslation || videoTranslation.modelId === baseModelId) && caps?.video?.operations.includes("video_translation")) {
            videoTranslation = makeToolMatch(profile.model, profile.displayName, caps.video);
        }
    }

    if (!videoDubbing && !stemSeparation && !videoTranslation) return null;

    const availableModes: CanvasAudioBundleMode[] = ["dubbing"];
    if (stemSeparation) availableModes.push("stem_separation");
    if (videoTranslation) availableModes.push("video_translation");

    const capabilityLabels = [
        "配音",
        videoDubbing ? "视频配音" : "",
        stemSeparation ? "分轨" : "",
        videoTranslation ? "翻译" : "",
    ].filter(Boolean);

    return {
        baseModelOption: `${channel.id}::${baseModelId}`,
        baseModelId,
        channelId: channel.id,
        baseCapability,
        videoDubbing,
        stemSeparation,
        videoTranslation,
        availableModes,
        hasModes: availableModes.length > 1 || Boolean(videoDubbing),
        subtitle: capabilityLabels.join(" · "),
    };
}

export function audioModelBundleSubtitle(config: AiConfig, modelOption: string | undefined): string {
    return resolveAudioModelBundle(config, modelOption)?.subtitle ?? "";
}

export function audioModelSupportsVideoReference(config: AiConfig, modelOption: string | undefined): boolean {
    const trimmed = modelOption?.trim() || "";
    if (!trimmed) return false;
    const channel = resolveModelChannel(config, trimmed);
    const profile = channel ? channelModelProfile(channel, modelOptionName(trimmed)) : undefined;
    const declaredAudio = profile?.mediaCapabilitiesVersion?.trim()
        ? sanitizeMediaCapabilities(profile.mediaCapabilities)?.audio
        : undefined;
    if (declaredAudio?.referenceKinds.includes("video")) return true;
    const bundle = resolveAudioModelBundle(config, trimmed);
    return Boolean(bundle?.videoDubbing || bundle?.videoTranslation || bundle?.stemSeparation);
}

/** Shared resolved-model check for whether an audio node is currently in video translation mode. */
export function isAudioNodeVideoTranslationMode(config: AiConfig, node: CanvasNodeData | undefined): boolean {
    if (!node || node.metadata?.audioMode !== "video_translation") return false;
    const candidate = node.metadata?.model?.trim() || config.audioModel?.trim() || "";
    if (candidate) {
        const direct = resolveAudioModelBundle(config, candidate);
        if (direct) return Boolean(direct.videoTranslation);
        const channel = resolveModelChannel(config, candidate);
        if (channel?.enabled) return false;
    }
    for (const channel of config.channels ?? []) {
        if (!channel.enabled || !channel.modelProfiles?.length) continue;
        for (const profile of channel.modelProfiles) {
            if (profile.capability !== "audio") continue;
            if (isDedicatedMediaToolCapability(profile.mediaCapabilities)) continue;
            return Boolean(resolveAudioModelBundle(config, `${channel.id}::${profile.model}`)?.videoTranslation);
        }
    }
    return false;
}

const CANVAS_MEDIA_MENTION_RE =
    /@\[(node|asset|external):[^\]]+\]|@(?:图片|图|[Ii][Mm][Aa][Gg][Ee]|视频|[Vv][Ii][Dd][Ee][Oo]|音频|[Aa][Uu][Dd][Ii][Oo]|文本|角色|绘图)\d+/gu;
const CANVAS_MENTION_BOUNDARY_CHAR = /[\s,.!?;:，。！？；：、()[\]{}【】（）`"'|]/;

/** Strip canvas `@` media mention tokens from a stem-separation prompt so pure `@` references leave the prompt empty. */
export function stripCanvasMediaMentionTokens(prompt: string): string {
    const matches = [...prompt.matchAll(CANVAS_MEDIA_MENTION_RE)].filter((match) => {
        if (match[1]) return true;
        const next = prompt[(match.index || 0) + match[0].length];
        return !next || CANVAS_MENTION_BOUNDARY_CHAR.test(next);
    });
    if (!matches.length) return prompt.trim();
    let result = "";
    let lastIndex = 0;
    for (const match of matches) {
        if (match.index === undefined) continue;
        result += prompt.slice(lastIndex, match.index);
        lastIndex = match.index + match[0].length;
    }
    result += prompt.slice(lastIndex);
    return result.replace(/[ \t]{2,}/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

export function audioModeLabel(mode: CanvasAudioBundleMode): string {
    if (mode === "stem_separation") return "声音分离";
    if (mode === "video_translation") return "视频翻译";
    return "全能配音";
}

function durationSecondsFromMedia(item?: { durationMs?: number }): number | undefined {
    const ms = item?.durationMs;
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return undefined;
    return Math.round((ms / 1000) * 100) / 100;
}

export function resolveEffectiveAudioNodeState({
    config,
    modelOption,
    node,
    inputSummary,
    referenceVideos = [],
    referenceAudios = [],
}: {
    config: AiConfig;
    modelOption: string;
    node?: CanvasNodeData;
    inputSummary?: AudioBundleInputSummary;
    referenceVideos?: ReadonlyArray<Pick<ReferenceVideo, "durationMs">>;
    referenceAudios?: ReadonlyArray<Pick<ReferenceAudio, "durationMs">>;
}): EffectiveAudioNodeState {
    const bundle = resolveAudioModelBundle(config, modelOption);
    const rawMode = node?.metadata?.audioMode;
    const selectedMode: CanvasAudioBundleMode =
        bundle && rawMode && bundle.availableModes.includes(rawMode) ? rawMode : "dubbing";

    const imageCount = inputSummary?.imageCount ?? 0;
    const videoCount = inputSummary?.videoCount ?? 0;
    const audioCount = inputSummary?.audioCount ?? 0;
    const characterCount = inputSummary?.characterCount ?? 0;
    const refInput = {
        imageCount,
        audioCount,
        characterCount,
        characterVoiceAudioCount: inputSummary?.characterVoiceAudioCount ?? 0,
        characterVoiceSamplesHydrated: inputSummary?.characterVoiceSamplesHydrated,
    };

    if (!bundle) {
        return {
            bundle: null,
            selectedMode: "dubbing",
            effectiveOperation: "synthesize",
            effectiveModelOption: modelOption,
            effectiveMediaKind: "audio",
            autoVideoDubbing: false,
            requiresPrompt: true,
            compatibilityError: "",
            placeholder: "描述你想要的音频效果，可用 @ 引用音频",
            submitLabel: "生成",
        };
    }

    if (selectedMode === "stem_separation" && bundle.stemSeparation) {
        let compatibilityError = "";
        if (imageCount > 0 || characterCount > 0) {
            compatibilityError = "声音分离只支持连接 1 个音频或视频节点";
        } else if (audioCount + videoCount === 0) {
            compatibilityError = "请先连接 1 个音频或视频节点（或用 @ 引用）再开始声音分离";
        } else if (audioCount + videoCount > 1) {
            compatibilityError = "声音分离一次只能处理 1 个音频或视频";
        }
        return {
            bundle,
            selectedMode,
            effectiveOperation: "stem_separation",
            effectiveModelOption: bundle.stemSeparation.modelOption,
            effectiveMediaKind: "audio",
            effectiveCapability: bundle.stemSeparation.capability,
            autoVideoDubbing: false,
            requiresPrompt: false,
            durationSeconds: durationSecondsFromMedia(referenceAudios[0] ?? referenceVideos[0]),
            compatibilityError,
            placeholder: "可选：指定要分离的音轨（如：提取人声和背景音乐），留空默认拆分人声、配乐与音效（连入视频将自动提取音轨）",
            submitLabel: "开始分离",
        };
    }

    if (selectedMode === "video_translation" && bundle.videoTranslation) {
        let compatibilityError = "";
        if (audioCount > 0 || imageCount > 0 || characterCount > 0) {
            compatibilityError = "视频翻译只支持连接视频节点";
        } else if (videoCount === 0) {
            compatibilityError = "请先连接 1 个视频节点再开始视频翻译";
        } else if (videoCount > 1) {
            compatibilityError = "视频翻译一次只能处理 1 个视频";
        }
        return {
            bundle,
            selectedMode,
            effectiveOperation: "video_translation",
            effectiveModelOption: bundle.videoTranslation.modelOption,
            effectiveMediaKind: "video",
            effectiveCapability: bundle.videoTranslation.capability,
            autoVideoDubbing: false,
            requiresPrompt: false,
            durationSeconds: durationSecondsFromMedia(referenceVideos[0]),
            compatibilityError,
            placeholder: "连接 1 个中/英文视频并选择目标语言，无需输入提示词",
            submitLabel: "开始翻译",
        };
    }

    // Default mode: 全能配音 (automatically routes to video_dubbing when 1 video is connected).
    if (videoCount > 0) {
        if (!bundle.videoDubbing) {
            return {
                bundle,
                selectedMode: "dubbing",
                effectiveOperation: "synthesize",
                effectiveModelOption: modelOption,
                effectiveMediaKind: "audio",
                effectiveCapability: bundle.baseCapability,
                autoVideoDubbing: false,
                requiresPrompt: true,
                compatibilityError: "当前渠道未开通视频配音能力，请移除参考视频或切换至视频翻译",
                placeholder: "输入台词、多人对话或音效描述；可用 @音频1~6 克隆音色",
                submitLabel: "生成",
            };
        }
        const maxAudios = bundle.videoDubbing.capability.controls?.audio_urls?.max ?? 6;
        const dubbingRefs = resolveEffectiveAudioReferenceCounts(refInput, bundle.videoDubbing.capability);
        let compatibilityError = "";
        if (videoCount > 1) {
            compatibilityError = "视频配音一次最多支持 1 个参考视频";
        } else if (imageCount > 0 || (characterCount > 0 && !dubbingRefs.allCharactersHaveVoiceSamples)) {
            compatibilityError = "视频配音不支持同时连接参考图或未绑定声音样本的角色卡";
        } else if (dubbingRefs.totalAudioCount > maxAudios) {
            compatibilityError = `视频配音最多支持 ${maxAudios} 个参考音频`;
        }
        return {
            bundle,
            selectedMode: "dubbing",
            effectiveOperation: "video_dubbing",
            effectiveModelOption: bundle.videoDubbing.modelOption,
            effectiveMediaKind: "audio",
            effectiveCapability: bundle.videoDubbing.capability,
            autoVideoDubbing: videoCount === 1,
            requiresPrompt: true,
            durationSeconds: durationSecondsFromMedia(referenceVideos[0]),
            compatibilityError,
            placeholder: "输入贴合视频画面的台词、音效或旁白描述（可用 @音频1~6 指定角色音色）",
            submitLabel: "视频配音",
        };
    }

    const maxRefAudios = bundle.baseCapability.controls?.audio_urls?.max ?? 6;
    const baseRefs = resolveEffectiveAudioReferenceCounts(refInput, bundle.baseCapability);
    let compatibilityError = "";
    if (characterCount > 1 && !baseRefs.multiSpeakerVoiceSamples) {
        compatibilityError = "角色配音一次只能引用一个角色卡";
    } else if (imageCount > 0 && !baseRefs.supportsImageRef) {
        compatibilityError = "当前模型不支持连接参考图";
    } else if (baseRefs.totalAudioCount > 0 && !baseRefs.supportsAudioRef) {
        compatibilityError = "当前模型不支持连接参考音频";
    } else if (imageCount > 0 && baseRefs.totalAudioCount > 0) {
        compatibilityError = "全能配音不能同时混用参考图和参考音频";
    } else if (imageCount > 1) {
        compatibilityError = "全能配音最多支持 1 张参考图";
    } else if (baseRefs.totalAudioCount > maxRefAudios) {
        compatibilityError = `全能配音最多支持 ${maxRefAudios} 个参考音频`;
    }
    return {
        bundle,
        selectedMode: "dubbing",
        effectiveOperation: "synthesize",
        effectiveModelOption: modelOption,
        effectiveMediaKind: "audio",
        effectiveCapability: bundle.baseCapability,
        autoVideoDubbing: false,
        requiresPrompt: true,
        compatibilityError,
        placeholder: bundle.videoDubbing
            ? "输入台词、多人对话或音效描述；可用 @音频1~6 克隆音色，连入视频自动进入视频配音"
            : "输入台词、多人对话或音效描述；可用 @音频1~6 克隆音色或连入参考图生音色",
        submitLabel: "生成",
    };
}

export function resolveAudioOutputFormatAndSampleRate(
    capability: MediaCapability | undefined,
    node: CanvasNodeData | undefined,
    nodeConfig: Pick<AiConfig, "audioFormat" | "audioSampleRate">,
): { outputFormat: string; sampleRate: string } {
    const formats = allowedFormatsFromCapability(capability);
    const sampleRates = allowedSampleRatesFromCapability(capability);
    const rawFormat = node?.metadata?.audioFormat || nodeConfig.audioFormat || formats[0]?.value || "mp3";
    const outputFormat = formats.some((item) => item.value === rawFormat) ? rawFormat : formats[0]?.value || "mp3";
    const rawRate = node?.metadata?.audioSampleRate || nodeConfig.audioSampleRate || "44100";
    const sampleRate =
        outputFormat === "ogg_opus"
            ? "48000"
            : sampleRates.some((item) => String(item) === rawRate)
              ? rawRate
              : sampleRates.includes(44100)
                ? "44100"
                : String(sampleRates[sampleRates.length - 1] || 44100);
    return { outputFormat, sampleRate };
}

export function resolveVideoTranslationControlsSpec(capability: MediaCapability | undefined): {
    languageOptions: Array<{ value: string; label: string }>;
    enhancementOptions: Array<{ value: string; label: string }>;
    defaultLanguage: string;
    defaultEnhancement: string;
} {
    const declaredLangs = capability?.controls?.target_language?.enum;
    const langCodes = declaredLangs?.length ? declaredLangs.map(String) : SEED_AUDIO_TRANSLATION_LANG_CODES;
    const languageOptions = langCodes.map((code) => ({
        value: code,
        label: translationLanguageLabel(code, capability),
    }));
    const declaredDefaultLang = capability?.controls?.target_language?.default
        ? String(capability.controls.target_language.default)
        : "";
    const defaultLanguage =
        (declaredDefaultLang && langCodes.includes(declaredDefaultLang) ? declaredDefaultLang : "") ||
        (langCodes.includes("en") ? "en" : langCodes[0] || "en");

    const enhancementOptions = allowedDialogueEnhancementOptions(capability);
    const declaredDefaultEnh = capability?.controls?.dialogue_enhancement?.default
        ? String(capability.controls.dialogue_enhancement.default)
        : "";
    const defaultEnhancement =
        (declaredDefaultEnh && enhancementOptions.some((o) => o.value === declaredDefaultEnh) ? declaredDefaultEnh : "") ||
        enhancementOptions[0]?.value ||
        "off";

    return { languageOptions, enhancementOptions, defaultLanguage, defaultEnhancement };
}

export function buildAudioStemSeparationSubmitOptions({
    node,
    nodeConfig,
    capability,
    modelOption,
    prompt,
}: {
    node: CanvasNodeData | undefined;
    nodeConfig: Pick<AiConfig, "audioFormat" | "audioSampleRate">;
    capability: MediaCapability | undefined;
    modelOption: string;
    prompt: string;
}) {
    const { outputFormat, sampleRate } = resolveAudioOutputFormatAndSampleRate(capability, node, nodeConfig);
    return {
        modelOption,
        prompt: stripCanvasMediaMentionTokens(prompt),
        outputFormat,
        sampleRate,
    };
}

export function buildAudioVideoTranslationSubmitOptions({
    node,
    nodeConfig,
    capability,
    modelOption,
}: {
    node: CanvasNodeData | undefined;
    nodeConfig: Pick<AiConfig, "audioFormat" | "audioSampleRate">;
    capability: MediaCapability | undefined;
    modelOption: string;
}) {
    const { outputFormat, sampleRate } = resolveAudioOutputFormatAndSampleRate(capability, node, nodeConfig);
    const { defaultLanguage, defaultEnhancement } = resolveVideoTranslationControlsSpec(capability);
    const targetLanguage = node?.metadata?.videoTranslationTargetLanguage || defaultLanguage;
    const dialogueEnhancement = node?.metadata?.videoTranslationDialogueEnhancement || defaultEnhancement;
    const auxMode = node?.metadata?.videoTranslationAuxMode || "none";
    const glossaries =
        auxMode === "glossaries"
            ? (node?.metadata?.videoTranslationGlossaries || [])
                  .map((row) => ({ source: row.source.trim(), target: row.target.trim() }))
                  .filter((row) => row.source.length > 0 && row.target.length > 0)
            : [];
    const subtitleText = auxMode === "subtitle" ? (node?.metadata?.videoTranslationSubtitleText || "").trim() : "";
    return {
        modelOption,
        targetLanguage,
        targetLanguageLabel: translationLanguageLabel(targetLanguage, capability),
        dialogueEnhancement,
        glossaries,
        subtitleText,
        outputFormat,
        sampleRate,
    };
}
