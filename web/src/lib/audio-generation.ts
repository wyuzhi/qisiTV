import type { MediaCapability } from "@/lib/media-capabilities";
import type { AudioCapabilityConfig } from "@/lib/model-capabilities";

export const audioVoiceOptions = [
    { value: "alloy", label: "Alloy" },
    { value: "ash", label: "Ash" },
    { value: "ballad", label: "Ballad" },
    { value: "coral", label: "Coral" },
    { value: "echo", label: "Echo" },
    { value: "fable", label: "Fable" },
    { value: "nova", label: "Nova" },
    { value: "onyx", label: "Onyx" },
    { value: "sage", label: "Sage" },
    { value: "shimmer", label: "Shimmer" },
    { value: "verse", label: "Verse" },
    { value: "marin", label: "Marin" },
    { value: "cedar", label: "Cedar" },
];

export const audioFormatOptions = [
    { value: "mp3", label: "MP3" },
    { value: "wav", label: "WAV" },
    { value: "opus", label: "Opus" },
    { value: "aac", label: "AAC" },
    { value: "flac", label: "FLAC" },
    { value: "pcm", label: "PCM" },
];

const EXTRA_DECLARED_AUDIO_FORMAT_LABELS: Array<{ value: string; label: string }> = [
    { value: "ogg_opus", label: "OGG Opus" },
];

// MiniMax native TTS content types: mp3/wav/flac/aac/pcm. Opus is OpenAI-only;
// TokenHub will forward it, but MiniMax does not declare a content type for it.
export const minimaxAudioFormatOptions = audioFormatOptions.filter((item) => item.value !== "opus");

// BeefTV MiniMax speech: voice is a MiniMax system/cloned ID, not OpenAI alloy.
// Documented example is male-qn-qingse; these are the T2A 系统音色.
export const minimaxSpeechVoiceOptions = [
    { value: "male-qn-qingse", label: "青涩青年" },
    { value: "male-qn-jingying", label: "精英青年" },
    { value: "male-qn-badao", label: "霸道青年" },
    { value: "male-qn-daxuesheng", label: "青年大学生" },
    { value: "female-shaonv", label: "少女" },
    { value: "female-yujie", label: "御姐" },
    { value: "female-chengshu", label: "成熟女性" },
    { value: "female-tianmei", label: "甜美女性" },
    { value: "presenter_male", label: "男主持人" },
    { value: "presenter_female", label: "女主持人" },
    { value: "audiobook_male_1", label: "男有声书 1" },
    { value: "audiobook_male_2", label: "男有声书 2" },
    { value: "audiobook_female_1", label: "女有声书 1" },
    { value: "audiobook_female_2", label: "女有声书 2" },
];

export const seedAudioVoiceOptions = [
    { value: "auto", label: "自动（全能参考）" },
    { value: "zh_female_cancan_uranus_bigtts", label: "灿灿女声" },
    { value: "zh_female_vv_uranus_bigtts", label: "薇薇少女" },
    { value: "zh_female_xiaohe_uranus_bigtts", label: "温柔小荷" },
    { value: "zh_female_shuangkuaisisi_uranus_bigtts", label: "爽快思思" },
    { value: "zh_male_m191_uranus_bigtts", label: "云舟男声" },
    { value: "zh_male_taocheng_uranus_bigtts", label: "阳光小天" },
    { value: "zh_male_dayi_uranus_bigtts", label: "磁性大壹" },
    { value: "zh_male_liufei_uranus_bigtts", label: "儒雅刘飞" },
];

export type AudioSpeechKind = "declared" | "openai" | "minimax-speech" | "minimax-music" | "seed-audio";

export type AudioSpeechVoiceOption = {
    value: string;
    label: string;
    previewUrl?: string;
};

export type AudioSpeechProfile = {
    kind: AudioSpeechKind;
    declared?: boolean;
    voices: AudioSpeechVoiceOption[];
    formats: Array<{ value: string; label: string }>;
    defaultVoice: string;
    defaultFormat: string;
    sampleRateOptions?: number[];
    defaultSampleRate?: string;
    defaultBitrate?: number;
    speedMin: number;
    speedMax: number;
    speedOptions: string[];
    pitchMin?: number;
    pitchMax?: number;
    volumeMin?: number;
    volumeMax?: number;
    supportsMediaReferences?: boolean;
    showVoice: boolean;
    showSampleRate?: boolean;
    showSpeed: boolean;
    showPitch: boolean;
    showVolume: boolean;
    showInstructions: boolean;
};

const OPENAI_SPEECH_VOICES = new Set(audioVoiceOptions.map((item) => item.value));
const MINIMAX_SPEECH_VOICES = new Set(minimaxSpeechVoiceOptions.map((item) => item.value));
const SEED_AUDIO_VOICES = new Set(seedAudioVoiceOptions.map((item) => item.value));
const ALL_KNOWN_PRESET_VOICES = new Set([...OPENAI_SPEECH_VOICES, ...MINIMAX_SPEECH_VOICES, ...SEED_AUDIO_VOICES]);

export function audioModelId(model: string) {
    const trimmed = model.trim();
    const separator = trimmed.lastIndexOf("::");
    return (separator >= 0 ? trimmed.slice(separator + 2) : trimmed).toLowerCase();
}

export function audioSpeechKind(model: string): AudioSpeechKind {
    const id = audioModelId(model);
    if (id.includes("seed-audio") || id.includes("custom-model-sa")) return "seed-audio";
    if (id.includes("minimax-speech")) return "minimax-speech";
    if (id.includes("minimax-music")) return "minimax-music";
    return "openai";
}

function legacyFallbackProfile(model: string): AudioSpeechProfile {
    const kind = audioSpeechKind(model);
    if (kind === "seed-audio") {
        return {
            kind,
            voices: seedAudioVoiceOptions,
            formats: audioFormatOptions.filter((item) => item.value === "mp3"),
            defaultVoice: "auto",
            defaultFormat: "mp3",
            speedMin: 0.5,
            speedMax: 2,
            speedOptions: ["0.5", "0.75", "1", "1.25", "1.5", "2"],
            pitchMin: -12,
            pitchMax: 12,
            volumeMin: 0.5,
            volumeMax: 2,
            supportsMediaReferences: true,
            showVoice: true,
            showSpeed: true,
            showPitch: true,
            showVolume: true,
            showInstructions: true,
        };
    }
    if (kind === "minimax-speech") {
        return {
            kind,
            voices: minimaxSpeechVoiceOptions,
            formats: minimaxAudioFormatOptions,
            defaultVoice: "male-qn-qingse",
            defaultFormat: "mp3",
            speedMin: 0.5,
            speedMax: 2,
            speedOptions: ["0.5", "0.75", "1", "1.25", "1.5", "2"],
            pitchMin: -12,
            pitchMax: 12,
            volumeMin: 0.5,
            volumeMax: 2,
            showVoice: true,
            showSpeed: true,
            showPitch: false,
            showVolume: false,
            showInstructions: false,
        };
    }
    if (kind === "minimax-music") {
        return {
            kind,
            voices: [],
            formats: audioFormatOptions.filter((item) => item.value === "mp3"),
            defaultVoice: "",
            defaultFormat: "mp3",
            defaultBitrate: 256000,
            speedMin: 1,
            speedMax: 1,
            speedOptions: ["1"],
            showVoice: false,
            showSpeed: false,
            showPitch: false,
            showVolume: false,
            showInstructions: false,
        };
    }
    return {
        kind,
        voices: audioVoiceOptions,
        formats: audioFormatOptions,
        defaultVoice: "alloy",
        defaultFormat: "mp3",
        speedMin: 0.25,
        speedMax: 4,
        speedOptions: ["0.75", "1", "1.25", "1.5"],
        pitchMin: -12,
        pitchMax: 12,
        volumeMin: 0.5,
        volumeMax: 2,
        showVoice: true,
        showSpeed: true,
        showPitch: false,
        showVolume: false,
        showInstructions: true,
    };
}

export function audioSpeechProfile(model = "", declaredMedia?: MediaCapability | null, customAudio?: AudioCapabilityConfig | null): AudioSpeechProfile {
    const knownVoiceLabels = new Map([...audioVoiceOptions, ...minimaxSpeechVoiceOptions, ...seedAudioVoiceOptions].map((item) => [item.value, item.label]));
    const knownFormatLabels = new Map([...audioFormatOptions, ...EXTRA_DECLARED_AUDIO_FORMAT_LABELS].map((item) => [item.value, item.label]));

    // Official / server-declared capability is the single source of truth:
    // never infer controls, formats, or features from model name substrings.
    let base: AudioSpeechProfile;
    if (declaredMedia) {
        const opts = new Set(declaredMedia.options || []);
        const controls = declaredMedia.controls || {};
        const voiceCtrl = controls.voice;
        const supportsVoice = Boolean(voiceCtrl) || opts.has("voice");
        let voices: AudioSpeechVoiceOption[] = [];
        let defaultVoice = "";
        if (voiceCtrl?.enum?.length) {
            voices = voiceCtrl.enum.map((v) => {
                const key = String(v);
                const previewUrl = voiceCtrl.preview_urls?.[key]?.trim();
                return {
                    value: key,
                    label: voiceCtrl.labels?.[key] || knownVoiceLabels.get(key) || key,
                    ...(previewUrl ? { previewUrl } : {}),
                };
            });
            defaultVoice = voiceCtrl.default ? String(voiceCtrl.default) : voices[0]?.value || "";
        } else if (supportsVoice) {
            // Transitional compatibility for older cached catalog snapshots
            // that advertised `voice` before server `controls.voice.enum` shipped.
            const legacy = legacyFallbackProfile(model);
            voices = legacy.voices.map((item) => {
                const previewUrl = voiceCtrl?.preview_urls?.[item.value]?.trim();
                return previewUrl ? { ...item, previewUrl } : item;
            });
            defaultVoice = voiceCtrl?.default ? String(voiceCtrl.default) : legacy.defaultVoice;
        }

        const formatCtrl = controls.output_format || controls.format;
        const rawFormats = formatCtrl?.enum?.length
            ? formatCtrl.enum.map(String)
            : declaredMedia.outputFormats?.length
              ? declaredMedia.outputFormats
              : ["mp3"];
        const formats = rawFormats.map((key) => ({
            value: key,
            label: formatCtrl?.labels?.[key] || knownFormatLabels.get(key) || key.toUpperCase(),
        }));
        const defaultFormat = formatCtrl?.default ? String(formatCtrl.default) : formats[0]?.value || "mp3";

        const sampleRateCtrl = controls.sample_rate;
        const sampleRates = sampleRateCtrl?.enum?.length
            ? sampleRateCtrl.enum.map(Number).filter((n) => Number.isFinite(n) && n > 0)
            : [];
        const showSampleRate = sampleRates.length > 0;
        const defaultSampleRate = showSampleRate
            ? sampleRateCtrl?.default
                ? String(sampleRateCtrl.default)
                : String(sampleRates[sampleRates.length - 1])
            : undefined;

        const bitrateDefault = typeof controls.bitrate?.default === "number" && controls.bitrate.default > 0 ? controls.bitrate.default : undefined;

        const showSpeed = Boolean(controls.speed) || opts.has("speed");
        const speedMin = typeof controls.speed?.min === "number" ? controls.speed.min : 0.5;
        const speedMax = typeof controls.speed?.max === "number" ? controls.speed.max : 2;
        const speedCandidates = ["0.5", "0.75", "1", "1.25", "1.5", "2"];
        const speedOptions = showSpeed
            ? speedCandidates.filter((v) => {
                  const n = Number(v);
                  return n >= speedMin && n <= speedMax;
              })
            : ["1"];

        const showPitch = Boolean(controls.pitch) || opts.has("pitch");
        const pitchMin = typeof controls.pitch?.min === "number" ? controls.pitch.min : -12;
        const pitchMax = typeof controls.pitch?.max === "number" ? controls.pitch.max : 12;

        const showVolume = Boolean(controls.volume) || opts.has("volume");
        const volumeMin = typeof controls.volume?.min === "number" ? controls.volume.min : 0.5;
        const volumeMax = typeof controls.volume?.max === "number" ? controls.volume.max : 2;

        const showInstructions = Boolean(controls.instructions) || opts.has("instructions");
        const supportsMediaReferences = Boolean(declaredMedia.referenceKinds?.some((k) => k === "image" || k === "audio"));

        base = {
            kind: "declared",
            declared: true,
            voices,
            formats,
            defaultVoice,
            defaultFormat,
            ...(showSampleRate ? { showSampleRate: true, sampleRateOptions: sampleRates, defaultSampleRate } : { showSampleRate: false }),
            ...(bitrateDefault ? { defaultBitrate: bitrateDefault } : {}),
            speedMin,
            speedMax,
            speedOptions: speedOptions.length ? speedOptions : ["1"],
            pitchMin,
            pitchMax,
            volumeMin,
            volumeMax,
            supportsMediaReferences,
            showVoice: voices.length > 0,
            showSpeed,
            showPitch,
            showVolume,
            showInstructions,
        };
    } else {
        base = legacyFallbackProfile(model);
    }
    if (customAudio) {
        const isMusicOnly = Boolean(customAudio.operations?.includes("generate") && !customAudio.operations?.includes("synthesize"));
        const basePreviewByValue = new Map(base.voices.filter((item) => item.previewUrl).map((item) => [item.value, item.previewUrl!]));
        const voices = customAudio.voices?.length
            ? customAudio.voices.map((v) => {
                  const previewUrl = basePreviewByValue.get(v);
                  return { value: v, label: knownVoiceLabels.get(v) || v, ...(previewUrl ? { previewUrl } : {}) };
              })
            : isMusicOnly
              ? []
              : base.voices;
        const formats = customAudio.formats?.length
            ? customAudio.formats.map((v) => ({ value: v, label: knownFormatLabels.get(v) || v.toUpperCase() }))
            : base.formats;
        base = {
            ...base,
            voices,
            formats,
            defaultVoice: customAudio.defaultVoice || voices[0]?.value || "",
            defaultFormat: customAudio.defaultFormat || formats[0]?.value || "mp3",
            speedMin: customAudio.speedMin || base.speedMin,
            speedMax: customAudio.speedMax || base.speedMax,
            showVoice: !isMusicOnly && voices.length > 0,
            showSpeed: !isMusicOnly,
            showPitch: Boolean(customAudio.supportsPitch),
            showVolume: Boolean(customAudio.supportsVolume),
            showInstructions: Boolean(customAudio.supportsInstructions),
        };
    }
    return base;
}

export function normalizeAudioVoiceValue(value: string, model?: string, profileOverride?: AudioSpeechProfile) {
    const profile = profileOverride || audioSpeechProfile(model);
    if (!profile.showVoice) return "";
    const trimmed = String(value || "").trim();
    if (profile.voices.some((item) => item.value === trimmed)) return trimmed;
    if (profile.declared) {
        if (!trimmed || trimmed === "中文") return profile.defaultVoice;
        const supportsBigttsFamily = profile.voices.some((item) => item.value.endsWith("_bigtts") || item.value.startsWith("ICL_"));
        // Reject preset voices belonging to a different model family when switching models,
        // while preserving custom/cloned voice IDs (and bigtts/ICL IDs when the declared voice list belongs to that family).
        if (ALL_KNOWN_PRESET_VOICES.has(trimmed) || (!supportsBigttsFamily && (trimmed.endsWith("_bigtts") || trimmed.startsWith("ICL_")))) {
            return profile.defaultVoice;
        }
        return trimmed;
    }
    if (profile.kind === "seed-audio") {
        if (!trimmed || OPENAI_SPEECH_VOICES.has(trimmed) || MINIMAX_SPEECH_VOICES.has(trimmed) || trimmed === "中文") return profile.defaultVoice;
        return trimmed;
    }
    if (profile.kind === "minimax-speech") {
        if (!trimmed || trimmed === "auto" || trimmed.endsWith("_bigtts") || trimmed.startsWith("ICL_") || OPENAI_SPEECH_VOICES.has(trimmed) || trimmed === "中文") return profile.defaultVoice;
        return trimmed;
    }
    return OPENAI_SPEECH_VOICES.has(trimmed) ? trimmed : profile.defaultVoice;
}

export function normalizeAudioFormatValue(value: string, model?: string, profileOverride?: AudioSpeechProfile) {
    const profile = profileOverride || audioSpeechProfile(model);
    const trimmed = String(value || "")
        .trim()
        .toLowerCase();
    return profile.formats.some((item) => item.value === trimmed) ? trimmed : profile.defaultFormat;
}

export function normalizeAudioSpeedValue(value: string, model?: string, profileOverride?: AudioSpeechProfile) {
    const profile = profileOverride || audioSpeechProfile(model);
    if (!String(value ?? "").trim()) return "1";
    const speed = Number(value);
    if (!Number.isFinite(speed) || speed <= 0) return "1";
    return String(Math.max(profile.speedMin, Math.min(profile.speedMax, Number(speed.toFixed(2)))));
}

export function normalizeAudioPitchValue(value: string, profileOverride?: AudioSpeechProfile) {
    const pitch = Number(value);
    if (!Number.isFinite(pitch)) return "0";
    const min = profileOverride?.pitchMin ?? -12;
    const max = profileOverride?.pitchMax ?? 12;
    return String(Math.max(min, Math.min(max, Number(pitch.toFixed(2)))));
}

export function normalizeAudioVolumeValue(value: string, profileOverride?: AudioSpeechProfile) {
    if (!String(value ?? "").trim()) return "1";
    const volume = Number(value);
    if (!Number.isFinite(volume) || volume <= 0) return "1";
    const min = profileOverride?.volumeMin ?? 0.5;
    const max = profileOverride?.volumeMax ?? 2;
    return String(Math.max(min, Math.min(max, Number(volume.toFixed(2)))));
}

export function audioVoiceLabel(value: string, model?: string, profileOverride?: AudioSpeechProfile) {
    const profile = profileOverride || audioSpeechProfile(model);
    const voice = normalizeAudioVoiceValue(value, model, profile);
    return profile.voices.find((item) => item.value === voice)?.label || voice;
}

export function audioFormatLabel(value: string, model?: string, profileOverride?: AudioSpeechProfile) {
    const profile = profileOverride || audioSpeechProfile(model);
    const format = normalizeAudioFormatValue(value, model, profile);
    return profile.formats.find((item) => item.value === format)?.label || format;
}

export function audioSpeedLabel(value: string, model?: string, profileOverride?: AudioSpeechProfile) {
    return `${normalizeAudioSpeedValue(value, model, profileOverride)}x`;
}

export function audioPitchLabel(value: string, profileOverride?: AudioSpeechProfile) {
    const pitch = normalizeAudioPitchValue(value, profileOverride);
    return `${Number(pitch) > 0 ? "+" : ""}${pitch}`;
}

export function audioVolumeLabel(value: string, profileOverride?: AudioSpeechProfile) {
    return `${Math.round(Number(normalizeAudioVolumeValue(value, profileOverride)) * 100)}%`;
}

export function resolveAudioSpeechSettings(
    model: string,
    values: {
        audioVoice?: string;
        audioFormat?: string;
        audioSampleRate?: string;
        audioSpeed?: string;
        audioPitch?: string;
        audioVolume?: string;
        audioInstructions?: string;
    },
    profileOverride?: AudioSpeechProfile,
) {
    const profile = profileOverride || audioSpeechProfile(model);
    const audioFormat = normalizeAudioFormatValue(values.audioFormat || "", model, profile);
    return {
        audioVoice: normalizeAudioVoiceValue(values.audioVoice || "", model, profile),
        audioFormat,
        audioSampleRate: profile.showSampleRate ? normalizeAudioSampleRateValue(values.audioSampleRate, audioFormat, profile) : "",
        audioSpeed: normalizeAudioSpeedValue(values.audioSpeed || "", model, profile),
        audioPitch: profile.showPitch ? normalizeAudioPitchValue(values.audioPitch || "", profile) : "0",
        audioVolume: profile.showVolume ? normalizeAudioVolumeValue(values.audioVolume || "", profile) : "1",
        audioInstructions: profile.showInstructions ? String(values.audioInstructions || "") : "",
    };
}

export function normalizeAudioSampleRateValue(value: string | undefined, format: string, profileOverride?: AudioSpeechProfile) {
    if (format === "ogg_opus") return "48000";
    const options = profileOverride?.sampleRateOptions || [];
    if (!options.length) return "";
    const num = Number(value);
    if (Number.isFinite(num) && options.includes(num)) return String(num);
    return profileOverride?.defaultSampleRate || String(options[options.length - 1]);
}

export function audioSampleRateLabel(value: string | number) {
    const num = Number(value);
    if (!Number.isFinite(num) || num <= 0) return "";
    return `${num / 1000} kHz`;
}

export function audioSettingsSummary(
    config: { model?: string; audioVoice?: string; audioFormat?: string; audioSampleRate?: string; audioSpeed?: string; audioPitch?: string; audioVolume?: string },
    profileOverride?: AudioSpeechProfile,
) {
    const model = config.model || "";
    const profile = profileOverride || audioSpeechProfile(model);
    const parts: string[] = [];
    if (profile.showVoice) parts.push(audioVoiceLabel(config.audioVoice || "", model, profile));
    const format = normalizeAudioFormatValue(config.audioFormat || "", model, profile);
    parts.push(audioFormatLabel(format, model, profile));
    if (profile.showSampleRate) {
        const sr = normalizeAudioSampleRateValue(config.audioSampleRate, format, profile);
        if (sr) parts.push(audioSampleRateLabel(sr));
    }
    if (profile.defaultBitrate) parts.push(`${Math.round(profile.defaultBitrate / 1000)} kbps`);
    if (profile.showSpeed) parts.push(audioSpeedLabel(config.audioSpeed || "", model, profile));
    if (profile.showPitch && Number(normalizeAudioPitchValue(config.audioPitch || "", profile)) !== 0) parts.push(`音调${audioPitchLabel(config.audioPitch || "", profile)}`);
    if (profile.showVolume && Number(normalizeAudioVolumeValue(config.audioVolume || "", profile)) !== 1) parts.push(`音量${audioVolumeLabel(config.audioVolume || "", profile)}`);
    return parts.join(" · ");
}

export function audioMimeType(format: string) {
    if (format === "wav") return "audio/wav";
    if (format === "opus" || format === "ogg_opus") return "audio/ogg";
    if (format === "aac") return "audio/aac";
    if (format === "flac") return "audio/flac";
    if (format === "pcm") return "audio/pcm";
    return "audio/mpeg";
}
