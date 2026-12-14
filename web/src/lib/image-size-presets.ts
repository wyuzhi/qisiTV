import { buildImageResolutionOptions, IMAGE_TIER_ORDER, type ImageResolutionOption, type ImageResolutionTier } from "./image-resolution-tiers";
import type { ImageCapabilityConfig } from "./model-capabilities";

export const IMAGE_RESOLUTIONS: ImageResolutionTier[] = ["1k", "2k", "4k"];
export const ALL_IMAGE_RESOLUTIONS: ImageResolutionTier[] = IMAGE_TIER_ORDER;
export const IMAGE_RATIOS = ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "4:5", "5:4", "21:9"];
const standardSizes: Record<string, Partial<Record<ImageResolutionTier, string>>> = {
    "1:1": { "0.5k": "512x512", "1k": "1024x1024", "1.5k": "1536x1536", "2k": "2048x2048", "3k": "3072x3072", "4k": "2880x2880", "8k": "8192x8192" },
    "16:9": { "1k": "1824x1024", "1.5k": "2048x1152", "2k": "2560x1440", "3k": "3328x1872", "4k": "3840x2160", "8k": "10880x6120" },
    "9:16": { "1k": "1024x1824", "1.5k": "1152x2048", "2k": "1440x2560", "3k": "1872x3328", "4k": "2160x3840", "8k": "6120x10880" },
    "4:3": { "1k": "1360x1024", "1.5k": "1792x1344", "2k": "2304x1728", "3k": "2880x2160", "4k": "3264x2448", "8k": "9344x7008" },
    "3:4": { "1k": "1024x1360", "1.5k": "1344x1792", "2k": "1728x2304", "3k": "2160x2880", "4k": "2448x3264", "8k": "7008x9344" },
    "3:2": { "1k": "1536x1024", "1.5k": "1872x1248", "2k": "2496x1664", "3k": "3072x2048", "4k": "3504x2336", "8k": "9984x6656" },
    "2:3": { "1k": "1024x1536", "1.5k": "1248x1872", "2k": "1664x2496", "3k": "2048x3072", "4k": "2336x3504", "8k": "6656x9984" },
    "4:5": { "1k": "1024x1280", "1.5k": "1344x1680", "2k": "1792x2240", "3k": "2240x2800", "4k": "2560x3200", "8k": "7268x9088" },
    "5:4": { "1k": "1280x1024", "1.5k": "1680x1344", "2k": "2240x1792", "3k": "2800x2240", "4k": "3200x2560", "8k": "9088x7268" },
    "21:9": { "1k": "2048x880", "1.5k": "2352x1008", "2k": "3024x1296", "3k": "4032x1728", "4k": "3808x1632", "8k": "12244x5248" },
    "9:21": { "1k": "880x2048", "1.5k": "1008x2352", "2k": "1296x3024", "3k": "1728x4032", "4k": "1632x3808", "8k": "5248x12244" },
};
export const IMAGE_TIER_TARGET_PIXELS: Record<ImageResolutionTier, number> = {
    "0.5k": 262_144,
    "1k": 1_048_576,
    "1.5k": 2_359_296,
    "2k": 4_194_304,
    "3k": 9_437_184,
    "4k": 8_294_400,
    "8k": 67_108_864,
};

export function imagePresetForRatio(tier: ImageResolutionTier, input: string, maxRatio = 3): ImageResolutionOption {
    const match = input.trim().match(/^(\d{1,5})\s*[:：]\s*(\d{1,5})$/);
    if (!match) throw new Error("请输入宽高比，例如 16:9");
    const inputWidth = Number(match[1]), inputHeight = Number(match[2]);
    if (!inputWidth || !inputHeight || Math.max(inputWidth, inputHeight) / Math.min(inputWidth, inputHeight) > maxRatio) throw new Error(`宽高比必须为正数，且不超过 ${maxRatio}:1`);
    const [w, h] = dimensionRatio(`${inputWidth}:${inputHeight}`);
    const ratio =
        Object.keys(standardSizes).find((value) => {
            const [width, height] = value.split(":").map(Number);
            return width * h === height * w;
        }) || `${w}:${h}`;
    if (!ALL_IMAGE_RESOLUTIONS.includes(tier)) throw new Error("分辨率档位不受支持");
    const standard = standardSizes[ratio]?.[tier];
    const pixels = IMAGE_TIER_TARGET_PIXELS[tier];
    const maxEdge = tier === "8k" ? 22528 : tier === "3k" ? 4096 : 3840;
    let width = Math.max(16, Math.round(Math.sqrt((pixels * w) / h) / 16) * 16);
    let height = Math.max(16, Math.round((width * h) / w / 16) * 16);
    while (width * height > pixels || Math.max(width, height) > maxEdge) {
        if (width >= height) {
            width -= 16;
            height = Math.max(16, Math.round((width * h) / w / 16) * 16);
        } else {
            height -= 16;
            width = Math.max(16, Math.round((height * w) / h / 16) * 16);
        }
    }
    if (standard) [width, height] = standard.split("x").map(Number);
    return { tier, ratio, width, height, size: `${width}x${height}` };
}

export function imagePresetFromPixels(tier: ImageResolutionTier, width: number, height: number, maxPixels?: number): ImageResolutionOption {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
        throw new Error("请输入正整数像素尺寸，例如 1920x1080");
    }
    const pixelLimit = maxPixels && maxPixels > 0 ? maxPixels : tier === "8k" ? 75_497_472 : 16_777_216;
    if (Math.max(width, height) > 65536 || Math.max(width, height) / Math.min(width, height) > 16 || width * height < 65536 || width * height > pixelLimit) {
        const limitText = pixelLimit > 16_777_216 ? "75,497,472 像素（8K）" : "4096×4096（16,777,216 像素）";
        throw new Error(`像素尺寸需在 256×256 到 ${limitText} 之间，且宽高比不超过 16:1`);
    }
    let a = width,
        b = height;
    while (b) [a, b] = [b, a % b];
    const ratio =
        Object.keys(standardSizes).find((value) => {
            const [rw, rh] = value.split(":").map(Number);
            return Math.abs(width / height - rw / rh) / (rw / rh) <= 0.025;
        }) || `${width / a}:${height / a}`;
    return { tier, ratio, width, height, size: `${width}x${height}` };
}

export function imageQualityForTier(profile: ImageCapabilityConfig, tier: ImageResolutionTier) {
    const aliases: Record<ImageResolutionTier, string[]> = {
        "0.5k": ["0.5k"],
        "1k": ["1k", "low"],
        "1.5k": ["1.5k"],
        "2k": ["2k", "medium"],
        "3k": ["3k"],
        "4k": ["4k", "high"],
        "8k": ["8k"],
    };
    return profile.quality.supported ? profile.quality.values.find((value) => aliases[tier].includes(value.toLowerCase())) : undefined;
}

export function imageResolutionUsesQuality(profile: ImageCapabilityConfig) {
    return profile.size.parameter === "aspect_ratio" && ALL_IMAGE_RESOLUTIONS.some((tier) => imageQualityForTier(profile, tier));
}

export function imageTierAvailable(profile: ImageCapabilityConfig, tier: ImageResolutionTier) {
    // 质量参数能映射档位时按上游质量裁剪；管理员尺寸预设存在时再取交集，避免默认 low/medium/high 把未启用的 1K 显示出来。
    if (profile.size.parameter !== "aspect_ratio") return profile.size.parameter !== "none";
    const configuredTiers = new Set(profile.size.presets?.map((preset) => preset.tier));
    if (imageResolutionUsesQuality(profile)) {
        if (!imageQualityForTier(profile, tier)) return false;
        return configuredTiers.size ? configuredTiers.has(tier) : true;
    }
    if (configuredTiers.size) return configuredTiers.has(tier);
    // 无质量映射且无显式预设，但配置了比例值（如 agnes-image-2.5-pro / 自定义 aspect_ratio 模型）时开放默认 1k 展示。
    if (tier === "1k" && !profile.quality.supported && profile.size.values.some((v) => v.includes(":"))) return true;
    return false;
}

export function imageQualityForSelection(profile: ImageCapabilityConfig, tier: ImageResolutionTier) {
    return imageQualityForTier(profile, tier) || (!imageResolutionUsesQuality(profile) && imageTierAvailable(profile, tier) ? tier : undefined);
}

export function imageSizePresets(profile: ImageCapabilityConfig): ImageResolutionOption[] {
    if (profile.size.parameter === "none") return [];
    if (profile.size.presets) return profile.size.presets;
    const pixels = buildImageResolutionOptions(profile.size.values);
    const qualityTiers = profile.size.parameter === "aspect_ratio" ? ALL_IMAGE_RESOLUTIONS.filter((tier) => imageQualityForTier(profile, tier)) : [];
    const tiers: ImageResolutionTier[] =
        qualityTiers.length > 0
            ? qualityTiers
            : profile.size.parameter === "aspect_ratio" && profile.size.values.some((v) => v.includes(":"))
              ? ["1k"]
              : [];
    const ratios = tiers.flatMap((tier) =>
        profile.size.values.flatMap((ratio) => {
            try {
                const preset = imagePresetForRatio(tier, ratio, 16);
                return pixels.some((pixel) => pixel.ratio === preset.ratio) ? [] : [preset];
            } catch {
                return [];
            }
        }),
    );
    return [...pixels, ...ratios];
}

export function withCustomImageRatioPresets(profile: ImageCapabilityConfig): ImageCapabilityConfig {
    const { size } = profile;
    const { presets } = size;
    if (size.parameter !== "size" || !size.allowCustom || !presets?.length) return profile;
    const minPixels = size.minPixels && size.minPixels > 0 ? size.minPixels : 655360;
    const maxPixelsLimit = size.maxPixels && size.maxPixels > 0 ? size.maxPixels : Number.POSITIVE_INFINITY;

    const additions = ALL_IMAGE_RESOLUTIONS.flatMap((tier) => {
        const declared = presets.filter((preset) => preset.tier === tier);
        if (!declared.length) return [];
        const maxEdge = Math.max(...declared.map(({ width, height }) => Math.max(width, height)));
        const maxArea = Math.min(maxPixelsLimit, Math.max(...declared.map(({ width, height }) => width * height)));
        if (maxArea < minPixels) return [];
        return Object.keys(standardSizes).flatMap((ratio) => {
            if (declared.some((preset) => preset.ratio === ratio)) return [];
            const preferred = imagePresetForRatio(tier, ratio);
            const preferredArea = preferred.width * preferred.height;
            if (Math.max(preferred.width, preferred.height) <= maxEdge && preferredArea >= minPixels && preferredArea <= maxArea) return [preferred];

            // Keep the exact ratio and the existing custom pixel input's 16px alignment.
            const [widthRatio, heightRatio] = dimensionRatio(ratio);
            const step = 16 * Math.floor(Math.min(
                maxEdge / Math.max(widthRatio, heightRatio),
                Math.sqrt(maxArea / widthRatio / heightRatio),
            ) / 16);
            if (!step) return [];
            const width = step * widthRatio;
            const height = step * heightRatio;
            if (width * height < minPixels) return [];
            return [{ tier, ratio, width, height, size: `${width}x${height}` }];
        });
    });
    return additions.length ? { ...profile, size: { ...size, presets: [...presets, ...additions] } } : profile;
}

function dimensionRatio(ratio: string) {
    const [width, height] = ratio.split(":").map(Number);
    let a = width, b = height;
    while (b) [a, b] = [b, a % b];
    return [width / a, height / a];
}

export function imagePresetValue(profile: ImageCapabilityConfig, preset: ImageResolutionOption) {
    if (!profile.size.presets && !profile.size.allowCustom && preset.tier === "1k" && profile.size.values.includes(preset.ratio) && !profile.size.values.includes(preset.size)) return preset.ratio;
    return profile.size.parameter === "aspect_ratio" ? preset.ratio : preset.size;
}

export function imageSizeConfigWithPresets(profile: ImageCapabilityConfig, presets: ImageResolutionOption[]): ImageCapabilityConfig["size"] {
    const values = [...new Set(presets.map((preset) => (profile.size.parameter === "aspect_ratio" ? preset.ratio : preset.size)))];
    if (profile.size.values.includes("auto")) values.unshift("auto");
    if (!values.length) values.push("auto");
    return { ...profile.size, presets, values, default: values.includes(profile.size.default) ? profile.size.default : values[0] || "auto" };
}
