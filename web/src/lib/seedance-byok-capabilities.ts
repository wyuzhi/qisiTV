import { isManagedGatewayEndpoint } from "@/lib/channel-url";
import { isVolcengineArkVideoProtocol, type ModelProtocol } from "@/lib/model-protocols";
import type { VideoCapabilityConfig } from "@/lib/model-capabilities-video";

type SeedanceBYOKPreset = {
    pattern?: RegExp;
    maxImages: number;
    maxVideos: number;
    maxAudios: number;
    maxMediaDurationSeconds: number;
    maxOutputDurationSeconds: number;
    resolutionsCap?: readonly string[];
    videoJSONResolutions: readonly string[];
    extraOperations: readonly string[];
    supportsDraftOn480p: boolean;
    supportsAdaptiveRatio: boolean;
    taskTypeConstraints: boolean;
    arkEnumDuration: boolean;
};

const SEEDANCE_20_DEFAULT_BYOK_PRESET: SeedanceBYOKPreset = {
    maxImages: 9,
    maxVideos: 3,
    maxAudios: 3,
    maxMediaDurationSeconds: 15,
    maxOutputDurationSeconds: 15,
    videoJSONResolutions: ["720p", "1080p"],
    extraOperations: ["reference_to_video"],
    supportsDraftOn480p: false,
    supportsAdaptiveRatio: false,
    taskTypeConstraints: false,
    arkEnumDuration: false,
};

const SEEDANCE_BYOK_PRESETS: readonly SeedanceBYOKPreset[] = [
    {
        pattern: /^(?:(?:doubao|dreamina)-)?seedance-2[.-]5(?:-|$)/,
        maxImages: 30,
        maxVideos: 10,
        maxAudios: 10,
        maxMediaDurationSeconds: 30,
        maxOutputDurationSeconds: 30,
        videoJSONResolutions: ["480p", "720p", "1080p"],
        extraOperations: ["reference_to_video", "audio_to_video", "inpaint", "replace_element", "style_transfer", "extend"],
        supportsDraftOn480p: true,
        supportsAdaptiveRatio: true,
        taskTypeConstraints: true,
        arkEnumDuration: true,
    },
    {
        pattern: /^(?:(?:doubao|dreamina)-)?seedance-2[.-]0-(?:fast|mini)(?:-|$)/,
        maxImages: 9,
        maxVideos: 3,
        maxAudios: 3,
        maxMediaDurationSeconds: 15,
        maxOutputDurationSeconds: 15,
        resolutionsCap: ["480p", "720p"],
        videoJSONResolutions: ["720p"],
        extraOperations: ["reference_to_video", "inpaint", "replace_element", "style_transfer", "extend"],
        supportsDraftOn480p: false,
        supportsAdaptiveRatio: false,
        taskTypeConstraints: false,
        arkEnumDuration: false,
    },
];

const SEEDANCE_2_PROTOCOLS = new Set<string>([
    "openai",
    "openai-videos",
    "newapi",
    "newapi-channel-1",
    "newapi-channel-2",
    "video-generations-json",
    "seedance-videos-compatible",
    "full-video",
    "volcengine-ark-video",
    "volcengine-ark-agent-plan-video",
]);

function resolveSeedanceBYOKPreset(modelName: string): SeedanceBYOKPreset {
    const base = String(modelName).trim().toLowerCase().split("/").pop() || "";
    return SEEDANCE_BYOK_PRESETS.find((preset) => preset.pattern?.test(base)) || SEEDANCE_20_DEFAULT_BYOK_PRESET;
}

export function isSeedance2Family(protocol: ModelProtocol | undefined, modelName: string) {
    return Boolean((!protocol || SEEDANCE_2_PROTOCOLS.has(protocol)) && String(modelName).toLowerCase().includes("seedance-2"));
}

function overlayOfficialSeedance2References(base: VideoCapabilityConfig["references"], preset: SeedanceBYOKPreset): VideoCapabilityConfig["references"] {
    return {
        ...base,
        maxImages: preset.maxImages,
        maxVideos: preset.maxVideos,
        maxVideoBytes: 200 * 1024 * 1024,
        maxVideoDurationSeconds: preset.maxMediaDurationSeconds,
        minVideoDurationSeconds: 2,
        maxVideoTotalDurationSeconds: preset.maxMediaDurationSeconds,
        maxAudios: preset.maxAudios,
        maxAudioBytes: 15 * 1024 * 1024,
        maxAudioDurationSeconds: preset.maxMediaDurationSeconds,
        minAudioDurationSeconds: 2,
        maxAudioTotalDurationSeconds: preset.maxMediaDurationSeconds,
        maxImageBytes: base.maxImageBytes || 30 * 1024 * 1024,
        minImageWidth: 300,
        maxImageWidth: 6000,
        minImageHeight: 300,
        maxImageHeight: 6000,
        minImageAspect: 0.4,
        maxImageAspect: 2.5,
        minVideoWidth: 300,
        maxVideoWidth: 6000,
        minVideoHeight: 300,
        maxVideoHeight: 6000,
        minVideoAspect: 0.4,
        maxVideoAspect: 2.5,
        minVideoPixels: 409600,
        maxVideoPixels: 8295044,
    };
}

export function applySeedanceBYOKDefaults(video: VideoCapabilityConfig, protocol: ModelProtocol | undefined, model: string) {
    if (!isSeedance2Family(protocol, model)) return;
    const preset = resolveSeedanceBYOKPreset(model);
    if (protocol === "video-generations-json" && preset.videoJSONResolutions.length) {
        video.resolutions = [...preset.videoJSONResolutions];
    }
    if (protocol === "newapi") video.generateAudio = { supported: true, default: true };
    video.returnLastFrame = { supported: true, default: false };
    video.references = overlayOfficialSeedance2References(video.references, preset);
    video.operations = Array.from(new Set([...video.operations, ...preset.extraOperations]));
    if (preset.resolutionsCap?.length) {
        const capLower = new Set(preset.resolutionsCap.map((value) => value.toLowerCase()));
        const filtered = video.resolutions.filter((value) => capLower.has(value.trim().toLowerCase()));
        video.resolutions = filtered.length ? filtered : [...preset.resolutionsCap];
        if (!video.resolutions.some((value) => value.trim().toLowerCase() === video.defaultResolution.trim().toLowerCase())) {
            video.defaultResolution = video.resolutions.find((value) => value.trim().toLowerCase() === "720p") || video.resolutions[0] || "720p";
        }
    }
    video.taskTypeConstraints = preset.taskTypeConstraints;
    if (preset.supportsAdaptiveRatio && !video.ratios.includes("adaptive")) {
        video.ratios = [...video.ratios, "adaptive"];
    }
    if (preset.supportsDraftOn480p && video.resolutions.some((value) => value.toLowerCase() === "480p")) {
        video.draft = { supported: true, default: false };
        if (!video.operations.includes("draft_to_final")) {
            video.operations.push("draft_to_final");
        }
    }
    if (video.duration.selection === "range") {
        const min = Math.max(4, video.duration.min || 0);
        const max = Math.max(video.duration.max || 0, preset.maxOutputDurationSeconds);
        const def = Math.max(min, video.duration.default);
        if (min !== video.duration.min || max !== video.duration.max || def !== video.duration.default) {
            video.duration = { ...video.duration, min, max, default: def };
        }
    }
    const base = String(model).trim().toLowerCase().split("/").pop() || "";
    if (isVolcengineArkVideoProtocol(protocol) && (/^dreamina-seedance-2[.-](?:0|5)(?:-|$)/.test(base) || preset.arkEnumDuration)) {
        video.duration = { ...video.duration, selection: "enum", min: 4, values: [-1, ...Array.from({ length: (video.duration.max || 15) - 3 }, (_, index) => index + 4)] };
        if (!video.ratios.includes("adaptive")) video.ratios = [...video.ratios, "adaptive"];
    }
}

// 输出时长下限官方 4 秒：区间、连续（fractionalMin）和枚举三种已保存配置都要收紧，
// 枚举里的 -1（自动）保留，管理员配得更严的数值（比如枚举只剩 [5,10]）不受影响。
export function tightenDocumentedOutputDuration(duration: VideoCapabilityConfig["duration"]): VideoCapabilityConfig["duration"] {
    const minimum = 4;
    if (duration.selection === "enum") {
        const values = (duration.values || []).filter((value) => value === -1 || value >= minimum);
        // 过滤后没有合法时长时保留空列表：这份配置没有可提交的时长，提交校验会拒绝，
        // 而不是退回原来的低于 4 秒的值。
        const kept = values.length ? (values.includes(duration.default) ? duration.default : values.find((value) => value !== -1) ?? values[0]) : duration.default;
        return { ...duration, values, default: kept };
    }
    const min = Math.max(minimum, duration.min || 0);
    const fractionalMin = duration.continuous && duration.fractionalMin && duration.fractionalMin < minimum ? minimum : duration.fractionalMin;
    const fallback = Math.max(minimum, duration.default);
    if (min === duration.min && fractionalMin === duration.fractionalMin && fallback === duration.default) return duration;
    return { ...duration, min, ...(duration.continuous ? { fractionalMin } : {}), default: fallback };
}

// 官方文档写的下限只收紧、不放宽，所以旧安装里存下来的 1 秒输出、1.8 秒音频也会被改到文档值；
// 管理员已经配得更严的数值保持不变。
export function alignDocumentedVideoRouteLimits(video: VideoCapabilityConfig | undefined, protocol: ModelProtocol | undefined, modelName: string, channel?: { id?: string; baseUrl?: string }) {
    if (!video) return;
    if (
        protocol === "newapi-channel-2" &&
        /^wan3(?:\.0)?(?:-video)?$/i.test(modelName.trim()) &&
        video.operations.includes("reference_to_video") &&
        video.references.maxImages === 9 &&
        video.references.maxVideos === 3 &&
        video.references.maxAudios === 3
    ) {
        video.operations = video.operations.filter((item) => item !== "reference_to_video");
        if (!video.operations.includes(video.defaultOperation)) video.defaultOperation = video.operations[0] || "text_to_video";
        video.references.maxImages = 1;
        video.references.maxVideos = 0;
        video.references.maxAudios = 0;
        return;
    }
    if (!isSeedance2Family(protocol, modelName)) return;
    const materialHost = isManagedGatewayEndpoint(channel?.baseUrl) || channel?.id === "beeftv";
    if ((isVolcengineArkVideoProtocol(protocol) || materialHost) && video.references.minVideoPixels === 409600 && video.references.maxVideoPixels === 8295044) video.references.minVideoPixels = 407696;
    // 输出时长下限官方 4 秒：区间、连续（fractionalMin）和枚举三种配置都要收紧，枚举里的 -1（自动）保留。
    video.duration = tightenDocumentedOutputDuration(video.duration);
    if ((video.references.minAudioDurationSeconds || 0) < 2) video.references.minAudioDurationSeconds = 2;
}
