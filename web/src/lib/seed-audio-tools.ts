import { sanitizeMediaCapabilities, type MediaCapability } from "@/lib/media-capabilities";
import { protocolSupportsMediaOperation, runtimeProtocolDefinitions, type ModelProtocolDefinition } from "@/lib/model-protocols";
import { modelOptionName, type AiConfig, type ModelChannel } from "@/stores/use-config-store";

export type SeedAudioToolSource = "managed" | "compatible-media-v1" | "protocol-plugin";

export type SeedAudioToolMatch = {
    modelOption: string;
    modelId: string;
    modelLabel: string;
    channelId: string;
    channelName: string;
    isManagedBeefTV: boolean;
    source: SeedAudioToolSource;
    capability: MediaCapability;
};

export const SEED_AUDIO_TRANSLATION_LANG_LABELS: Record<string, string> = {
    zh: "简体中文 (zh)",
    en: "英语 (en)",
    ja: "日语 (ja)",
    ko: "韩语 (ko)",
    de: "德语 (de)",
    fr: "法语 (fr)",
    "pt-BR": "巴西葡萄牙语 (pt-BR)",
    th: "泰语 (th)",
    id: "印尼语 (id)",
    vi: "越南语 (vi)",
    ms: "马来语 (ms)",
    fil: "菲律宾语 (fil)",
    it: "意大利语 (it)",
    ru: "俄语 (ru)",
    nl: "荷兰语 (nl)",
    pl: "波兰语 (pl)",
    tr: "土耳其语 (tr)",
    sv: "瑞典语 (sv)",
    "es-ES": "西班牙语 - 西班牙 (es-ES)",
    "es-MX": "西班牙语 - 墨西哥 (es-MX)",
    ar: "阿拉伯语 (ar)",
    "pt-PT": "葡萄牙语 - 葡萄牙 (pt-PT)",
    fi: "芬兰语 (fi)",
    da: "丹麦语 (da)",
    no: "挪威语 (no)",
    cs: "捷克语 (cs)",
    hu: "匈牙利语 (hu)",
    el: "希腊语 (el)",
    ro: "罗马尼亚语 (ro)",
    hi: "印地语 (hi)",
};

export const SEED_AUDIO_TRANSLATION_LANG_CODES = Object.keys(SEED_AUDIO_TRANSLATION_LANG_LABELS);

export const SEED_AUDIO_DIALOGUE_ENHANCEMENT_OPTIONS: Array<{ value: "off" | "low" | "medium" | "high"; label: string }> = [
    { value: "off", label: "关闭" },
    { value: "low", label: "低" },
    { value: "medium", label: "中" },
    { value: "high", label: "高" },
];

export const SEED_AUDIO_STEM_TYPE_LABELS: Record<string, string> = {
    speaker: "人声",
    vocal: "人声",
    vocals: "人声",
    voice: "人声",
    speech: "人声",
    sfx: "音效",
    sound_effects: "音效",
    bgm: "背景音乐",
    music: "背景音乐",
    accompaniment: "伴奏",
    drums: "鼓点",
    bass: "贝斯",
    composite: "复合音轨",
    other: "其他音轨",
};

export type MediaToolOperation =
    | "stem_separation"
    | "video_dubbing"
    | "video_translation"
    | "depth_capture"
    | "upscale"
    | "subtitle_erase"
    | "watermark_erase"
    | "privacy_protect";

export function isManagedBeefTVChannel(channel: ModelChannel): boolean {
    return channel.id === "beeftv" || channel.credentialRef === "beeftv";
}

function defaultProtocolPluginCapability(operation: MediaToolOperation, kind: "audio" | "video" | "image"): MediaCapability {
    const referenceKinds: MediaCapability["referenceKinds"] =
        operation === "stem_separation"
            ? ["audio"]
            : operation === "video_dubbing"
              ? ["video", "audio"]
              : operation === "video_translation"
                ? ["video", "subtitle"]
                : operation === "upscale"
                  ? [kind === "image" ? "image" : "video"]
                  : ["video"];
    return {
        operations: [operation],
        referenceKinds,
        options: [],
        maxOutputs: operation === "stem_separation" ? 8 : 1,
    };
}

function toolMatchPriority(source: SeedAudioToolSource): number {
    if (source === "managed") return 0;
    if (source === "compatible-media-v1") return 1;
    return 2;
}

export function listDeclaredMediaTools(
    config: AiConfig,
    kind: "audio" | "video" | "image",
    operation: MediaToolOperation,
    definitions: ModelProtocolDefinition[] = runtimeProtocolDefinitions(),
): SeedAudioToolMatch[] {
    const matches: SeedAudioToolMatch[] = [];
    const seen = new Set<string>();

    for (const channel of config.channels || []) {
        if (channel.enabled === false) continue;
        const managed = isManagedBeefTVChannel(channel);
        const channelName = channel.name?.trim() || (managed ? "官方算力" : channel.id);
        const profiles = channel.modelProfiles || [];
        const profileModels = new Set<string>();

        for (const profile of profiles) {
            const modelId = profile.model?.trim();
            if (!modelId) continue;
            profileModels.add(modelId);
            const modelOption = `${channel.id}::${modelId}`;
            if (seen.has(modelOption)) continue;

            const caps = profile.mediaCapabilitiesVersion?.trim() ? sanitizeMediaCapabilities(profile.mediaCapabilities) : undefined;
            const directCap = kind === "audio" || kind === "video" ? caps?.[kind] : undefined;
            let declaredCap = directCap?.operations?.includes(operation) ? directCap : undefined;
            if (!declaredCap && operation === "upscale" && caps?.upscale?.operations?.includes("upscale")) {
                const refs = caps.upscale.referenceKinds || [];
                const refMatches = refs.length > 0 ? refs.includes(kind) : (!profile.capability || profile.capability === kind);
                if (refMatches) declaredCap = caps.upscale;
            }
            if (declaredCap?.operations?.includes(operation)) {
                if (managed) {
                    seen.add(modelOption);
                    matches.push({
                        modelOption,
                        modelId,
                        modelLabel: profile.displayName?.trim() || modelId,
                        channelId: channel.id,
                        channelName,
                        isManagedBeefTV: true,
                        source: "managed",
                        capability: declaredCap,
                    });
                    continue;
                }
                if (profile.mediaProtocolVersion === "managed-media-v1") {
                    seen.add(modelOption);
                    matches.push({
                        modelOption,
                        modelId,
                        modelLabel: profile.displayName?.trim() || modelId,
                        channelId: channel.id,
                        channelName,
                        isManagedBeefTV: false,
                        source: "compatible-media-v1",
                        capability: declaredCap,
                    });
                    continue;
                }
            }

            if (!managed) {
                const effectiveProtocol = profile.protocol || channel.interfaceType;
                const capabilityMatches = !profile.capability || profile.capability === kind;
                if (capabilityMatches && protocolSupportsMediaOperation(effectiveProtocol, kind, operation, definitions)) {
                    seen.add(modelOption);
                    matches.push({
                        modelOption,
                        modelId,
                        modelLabel: profile.displayName?.trim() || modelId,
                        channelId: channel.id,
                        channelName,
                        isManagedBeefTV: false,
                        source: "protocol-plugin",
                        capability: declaredCap || defaultProtocolPluginCapability(operation, kind),
                    });
                }
            }
        }

        if (!managed && protocolSupportsMediaOperation(channel.interfaceType, kind, operation, definitions)) {
            for (const rawModel of channel.models || []) {
                const modelId = modelOptionName(rawModel);
                if (!modelId || profileModels.has(modelId)) continue;
                const modelOption = `${channel.id}::${modelId}`;
                if (seen.has(modelOption)) continue;
                seen.add(modelOption);
                matches.push({
                    modelOption,
                    modelId,
                    modelLabel: modelId,
                    channelId: channel.id,
                    channelName,
                    isManagedBeefTV: false,
                    source: "protocol-plugin",
                    capability: defaultProtocolPluginCapability(operation, kind),
                });
            }
        }
    }

    return matches.sort((a, b) => toolMatchPriority(a.source) - toolMatchPriority(b.source));
}

export function findDeclaredMediaTool(
    config: AiConfig,
    kind: "audio" | "video" | "image",
    operation: MediaToolOperation,
    definitions: ModelProtocolDefinition[] = runtimeProtocolDefinitions(),
): SeedAudioToolMatch | null {
    return listDeclaredMediaTools(config, kind, operation, definitions)[0] ?? null;
}

export function formatSeedAudioStemLabel(stemType?: string, description?: string, index = 0): string {
    const normalized = String(stemType || "").trim().toLowerCase();
    const baseLabel = SEED_AUDIO_STEM_TYPE_LABELS[normalized] || (normalized ? stemType!.trim() : `音轨 ${index + 1}`);
    const desc = String(description || "").trim();
    if (!desc || desc.toLowerCase() === baseLabel.toLowerCase() || desc.toLowerCase() === normalized) return baseLabel;
    const shortDesc = desc.length > 22 ? `${desc.slice(0, 22)}…` : desc;
    return `${baseLabel} · ${shortDesc}`;
}

export function translationLanguageLabel(code: string, cap?: MediaCapability | null): string {
    return cap?.controls?.target_language?.labels?.[code] || SEED_AUDIO_TRANSLATION_LANG_LABELS[code] || code;
}

export function allowedDialogueEnhancementOptions(cap?: MediaCapability | null): Array<{ value: string; label: string }> {
    const ctrl = cap?.controls?.dialogue_enhancement;
    const raw = ctrl?.enum?.length ? ctrl.enum.map(String) : SEED_AUDIO_DIALOGUE_ENHANCEMENT_OPTIONS.map((item) => item.value);
    const fallbackLabels = new Map<string, string>(SEED_AUDIO_DIALOGUE_ENHANCEMENT_OPTIONS.map((item) => [item.value, item.label]));
    return raw.map((value) => ({
        value,
        label: ctrl?.labels?.[value] || fallbackLabels.get(value) || value,
    }));
}

export function allowedFormatsFromCapability(cap?: MediaCapability | null): Array<{ value: string; label: string }> {
    const ctrl = cap?.controls?.output_format;
    const raw = ctrl?.enum?.length ? ctrl.enum.map(String) : ["mp3", "wav", "ogg_opus"];
    return raw.map((value) => ({
        value,
        label: ctrl?.labels?.[value] || (value === "ogg_opus" ? "OGG Opus" : value.toUpperCase()),
    }));
}

export function allowedSampleRatesFromCapability(cap?: MediaCapability | null): number[] {
    const raw = cap?.controls?.sample_rate?.enum;
    if (raw?.length) {
        const nums = raw.map(Number).filter((n) => Number.isFinite(n) && n > 0);
        if (nums.length) return nums;
    }
    return [8000, 16000, 24000, 32000, 44100, 48000];
}
