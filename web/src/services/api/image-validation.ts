import { IMAGE_TIER_TARGET_PIXELS } from "@/lib/image-size-presets";
import { imageSizeRequest, type ImageCapabilityConfig } from "@/lib/model-capabilities";
import type { ReferenceImage } from "@/types/image";

const QUALITY_BASE: Record<string, number> = {
    low: 1024,
    medium: 2048,
    high: 2880,
    standard: 1024,
    hd: 2048,
};
const QUALITY_ALIASES: Record<string, string> = {
    "1k": "low",
    "2k": "medium",
    "4k": "high",
};
const DEFAULT_IMAGE_SHORT_SIDE = 1024;
const IMAGE_SIZE_STEP = 16;
const IMAGE_MIN_PIXELS = 655360;
const IMAGE_MAX_PIXELS = 8294400;
const IMAGE_MAX_EDGE = 3840;
const IMAGE_MAX_RATIO = 3;
const DECLARED_IMAGE_MIN_PIXELS = 65536;
const DECLARED_IMAGE_LEGACY_MAX_PIXELS = 16777216;
export const DECLARED_IMAGE_MAX_PIXELS = 75497472;
const DECLARED_IMAGE_MAX_EDGE = 65536;
const DECLARED_IMAGE_MAX_RATIO = 16;
const VOLCENGINE_ARK_IMAGE_MAX_PIXELS = 4624220;

export function normalizeQuality(quality: string) {
    const value = quality.trim().toLowerCase();
    const normalized = QUALITY_ALIASES[value] || value;
    return QUALITY_BASE[normalized] ? normalized : undefined;
}

/** grok2api / xAI Imagine：画布 quality 映射为 resolution（1k/2k）。 */
export function normalizeGrokImageResolution(quality: string | undefined) {
    const value = (quality || "").trim().toLowerCase();
    if (!value || value === "auto") return undefined;
    if (value === "1k" || value === "low" || value === "standard") return "1k";
    if (value === "2k" || value === "medium" || value === "hd" || value === "high" || value === "4k") return "2k";
    return undefined;
}

/** Map "quality + ratio" to an explicit pixel dimension like "3840x2160". */
export function resolveSize(quality: string | undefined, ratio: string): string {
    const parsedRatio = parseImageRatio(ratio);
    const basePixels = quality ? QUALITY_BASE[quality] : undefined;
    const isLandscape = parsedRatio.width >= parsedRatio.height;
    const longRatio = isLandscape ? parsedRatio.width / parsedRatio.height : parsedRatio.height / parsedRatio.width;
    let longSide: number;
    let shortSide: number;

    if (basePixels) {
        const targetPixels = basePixels * basePixels;
        const longSideRaw = Math.sqrt(targetPixels * longRatio);
        longSide = Math.floor(longSideRaw / IMAGE_SIZE_STEP) * IMAGE_SIZE_STEP;
        shortSide = Math.round(longSide / longRatio / IMAGE_SIZE_STEP) * IMAGE_SIZE_STEP;
    } else {
        shortSide = DEFAULT_IMAGE_SHORT_SIDE;
        longSide = Math.round((shortSide * longRatio) / IMAGE_SIZE_STEP) * IMAGE_SIZE_STEP;
    }

    const width = isLandscape ? longSide : shortSide;
    const height = isLandscape ? shortSide : longSide;
    validateImageSize(width, height);
    return `${width}x${height}`;
}

export function parseImageRatio(value: string) {
    const parts = value.split(":");
    if (parts.length !== 2) throw new Error("图像尺寸格式不支持，请使用 auto、9:16 或 1024x1024");
    const w = Number(parts[0]);
    const h = Number(parts[1]);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) throw new Error("图像比例必须是正数，例如 9:16");
    if (Math.max(w, h) / Math.min(w, h) > IMAGE_MAX_RATIO) throw new Error("图像宽高比不能超过 3:1，请调整尺寸");
    return { width: w, height: h };
}

export function parseImageDimensions(value: string) {
    const match = value.match(/^(\d+)x(\d+)$/i);
    if (!match) return null;
    return { width: Number(match[1]), height: Number(match[2]) };
}

export function validateImageSize(width: number, height: number, requireStepAlignment = true) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) throw new Error("图像尺寸必须是正整数，例如 1024x1024");
    if (requireStepAlignment && (width % IMAGE_SIZE_STEP !== 0 || height % IMAGE_SIZE_STEP !== 0)) throw new Error("图像尺寸的宽高必须是 16 的倍数，请调整尺寸");
    if (Math.max(width, height) > IMAGE_MAX_EDGE) throw new Error("图像尺寸最长边不能超过 3840px，请调整尺寸");
    if (Math.max(width, height) / Math.min(width, height) > IMAGE_MAX_RATIO) throw new Error("图像宽高比不能超过 3:1，请调整尺寸");
    const pixels = width * height;
    if (pixels < IMAGE_MIN_PIXELS || pixels > IMAGE_MAX_PIXELS) throw new Error("图像总像素需在 655360 到 8294400 之间，请调整尺寸");
}

export type DeclaredImageSizeSuggestion = {
    width: number;
    height: number;
    size: string;
    action: "upscale" | "downscale";
};

export type DeclaredImageSizeCheck =
    | { ok: true }
    | { ok: false; message: string; suggested?: DeclaredImageSizeSuggestion };

export function formatImagePixelArea(pixels: number, precise = false): string {
    if (pixels >= 10_000) {
        if (precise) return `${(pixels / 10_000).toFixed(2).replace(/\.?0+$/, "")} 万像素`;
        return `${Math.round(pixels / 10_000)} 万像素`;
    }
    return `${pixels} 像素`;
}

/** Standalone aspect ratios without a pixel contract retain the original
 * range. A wider declared ratio expands it for that profile only. */
export function customAspectRatioLimit(profile: ImageCapabilityConfig) {
    if (profile.size.parameter !== "aspect_ratio") return DECLARED_IMAGE_MAX_RATIO;
    const ratios = [...profile.size.values, ...(profile.size.presets ?? []).map(p => p.ratio)];
    let limit = IMAGE_MAX_RATIO;
    for (const value of ratios) {
        if (!value.includes(":")) continue;
        const [width, height] = value.split(":").map(Number);
        if (width > 0 && height > 0 && Number.isFinite(width) && Number.isFinite(height)) {
            limit = Math.max(limit, width / height, height / width);
        }
    }
    return Math.min(limit, DECLARED_IMAGE_MAX_RATIO);
}

export function parseCustomAspectRatio(raw: string, maxRatio = DECLARED_IMAGE_MAX_RATIO): { width: number; height: number; ratioLabel: string } {
    const match = raw.trim().match(/^(\d+(?:\.\d+)?)\s*[:：/]\s*(\d+(?:\.\d+)?)$/);
    if (!match) throw new Error("请输入比例，例如 5:7 或 25:35");
    const width = Number(match[1]);
    const height = Number(match[2]);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
        throw new Error("比例必须是大于 0 的数字，例如 5:7");
    }
    if (width > 100_000 || height > 100_000) {
        throw new Error("比例数字过大，请简化后输入，例如 5:7");
    }
    if (Math.max(width, height) / Math.min(width, height) > maxRatio) {
        throw new Error(`宽高比不能超过 ${maxRatio}:1，请调整比例`);
    }
    const decimals = Math.min(4, Math.max(match[1].split(".")[1]?.length || 0, match[2].split(".")[1]?.length || 0));
    const scale = 10 ** decimals;
    let scaledW = Math.round(width * scale);
    let scaledH = Math.round(height * scale);
    if (scaledW <= 0 || scaledH <= 0) {
        const minSide = Math.min(width, height);
        scaledW = Math.max(1, Math.round((width / minSide) * 1000));
        scaledH = Math.max(1, Math.round((height / minSide) * 1000));
    }
    let divisor = dimensionGCD(scaledW, scaledH);
    let labelW = scaledW / divisor;
    let labelH = scaledH / divisor;
    if (labelW > 99_999 || labelH > 99_999) {
        const downscale = 99_999 / Math.max(labelW, labelH);
        labelW = Math.max(1, Math.round(labelW * downscale));
        labelH = Math.max(1, Math.round(labelH * downscale));
        divisor = dimensionGCD(labelW, labelH);
        labelW /= divisor;
        labelH /= divisor;
    }
    return { width, height, ratioLabel: `${labelW}:${labelH}` };
}

export function declaredImagePixelLimits(profile?: ImageCapabilityConfig): { minPixels: number; maxPixels: number } {
    const minPixels = profile?.size.minPixels && profile.size.minPixels > 0 ? profile.size.minPixels : DECLARED_IMAGE_MIN_PIXELS;
    if (profile?.size.maxPixels && profile.size.maxPixels > 0) {
        return { minPixels, maxPixels: Math.min(profile.size.maxPixels, DECLARED_IMAGE_MAX_PIXELS) };
    }
    const has8KPreset = Boolean(
        profile?.size.presets?.some((preset) => preset.tier === "8k" || preset.width * preset.height > DECLARED_IMAGE_LEGACY_MAX_PIXELS),
    );
    return { minPixels, maxPixels: has8KPreset ? DECLARED_IMAGE_MAX_PIXELS : DECLARED_IMAGE_LEGACY_MAX_PIXELS };
}

export function declaredTierTargetPixels(profile?: ImageCapabilityConfig, tier?: string): number {
    const limits = declaredImagePixelLimits(profile);
    const normalizedTier = (tier || "").trim().toLowerCase();
    const tierPresets = normalizedTier ? (profile?.size.presets || []).filter((preset) => preset.tier.toLowerCase() === normalizedTier) : [];
    let target: number | undefined;
    const square = tierPresets.find((preset) => preset.ratio === "1:1" || preset.width === preset.height);
    if (square) {
        target = square.width * square.height;
    } else if (tierPresets.length) {
        const areas = tierPresets.map((preset) => preset.width * preset.height).sort((a, b) => a - b);
        target = areas[Math.floor(areas.length / 2)];
    } else if (normalizedTier && normalizedTier in IMAGE_TIER_TARGET_PIXELS) {
        target = IMAGE_TIER_TARGET_PIXELS[normalizedTier as keyof typeof IMAGE_TIER_TARGET_PIXELS];
    } else {
        target = IMAGE_TIER_TARGET_PIXELS["1k"];
    }
    return Math.min(limits.maxPixels, Math.max(limits.minPixels, target));
}

export function declaredRatioMaxEdge(profile?: ImageCapabilityConfig): number {
    const presets = profile?.size.presets;
    if (presets?.length) {
        const presetMax = Math.max(...presets.map((preset) => Math.max(preset.width, preset.height)));
        if (presetMax > 0) return Math.min(DECLARED_IMAGE_MAX_EDGE, Math.max(presetMax, 2048));
    }
    return DECLARED_IMAGE_MAX_EDGE;
}

export function fitDimensionsToPixelLimits(
    ratioW: number,
    ratioH: number,
    options: {
        targetPixels: number;
        minPixels: number;
        maxPixels: number;
        maxEdge?: number;
        maxRatio?: number;
        preferredStep?: number;
    },
): { width: number; height: number; size: string } | undefined {
    const { minPixels, maxPixels } = options;
    const maxEdge = Math.min(DECLARED_IMAGE_MAX_EDGE, options.maxEdge && options.maxEdge > 0 ? options.maxEdge : DECLARED_IMAGE_MAX_EDGE);
    const maxRatio = options.maxRatio && options.maxRatio > 0 ? options.maxRatio : DECLARED_IMAGE_MAX_RATIO;
    if (!Number.isFinite(ratioW) || !Number.isFinite(ratioH) || ratioW <= 0 || ratioH <= 0) return undefined;
    if (minPixels > maxPixels || maxEdge <= 0) return undefined;
    const targetRatio = ratioW / ratioH;
    const longRatio = Math.max(ratioW, ratioH) / Math.min(ratioW, ratioH);
    if (longRatio > maxRatio) return undefined;
    // Do not silently distort the user's aspect ratio when maxEdge cannot hold minPixels at this ratio.
    if (maxEdge * (maxEdge / longRatio) < minPixels) return undefined;

    const clampedTarget = Math.min(maxPixels, Math.max(minPixels, options.targetPixels));
    let idealW = Math.sqrt(clampedTarget * targetRatio);
    let idealH = Math.sqrt(clampedTarget / targetRatio);
    if (Math.max(idealW, idealH) > maxEdge) {
        const scale = maxEdge / Math.max(idealW, idealH);
        idealW *= scale;
        idealH *= scale;
    }

    const steps = Array.from(new Set([options.preferredStep ?? IMAGE_SIZE_STEP, 2, 1])).filter((step) => step >= 1);
    const isValid = (w: number, h: number) =>
        w > 0 &&
        h > 0 &&
        Math.max(w, h) <= maxEdge &&
        Math.max(w, h) / Math.min(w, h) <= maxRatio &&
        w * h >= minPixels &&
        w * h <= maxPixels;

    for (const step of steps) {
        const edgeCap = Math.floor(maxEdge / step) * step;
        if (edgeCap < step) continue;
        let w = Math.min(edgeCap, Math.max(step, Math.round(idealW / step) * step));
        let h = Math.min(edgeCap, Math.max(step, Math.round(idealH / step) * step));

        for (let iter = 0; iter < 128 && w * h < minPixels; iter++) {
            const canGrowW = w + step <= edgeCap;
            const canGrowH = h + step <= edgeCap;
            if (!canGrowW && !canGrowH) break;
            if (canGrowW && canGrowH) {
                const errW = Math.abs(Math.log(((w + step) / h) / targetRatio));
                const errH = Math.abs(Math.log((w / (h + step)) / targetRatio));
                if (errW <= errH) w += step;
                else h += step;
            } else if (canGrowW) {
                w += step;
            } else {
                h += step;
            }
        }
        for (let iter = 0; iter < 128 && w * h > maxPixels; iter++) {
            const canShrinkW = w - step >= step;
            const canShrinkH = h - step >= step;
            if (!canShrinkW && !canShrinkH) break;
            if (canShrinkW && canShrinkH) {
                const errW = Math.abs(Math.log(((w - step) / h) / targetRatio));
                const errH = Math.abs(Math.log((w / (h - step)) / targetRatio));
                if (errW <= errH) w -= step;
                else h -= step;
            } else if (canShrinkW) {
                w -= step;
            } else {
                h -= step;
            }
        }

        let bestWithinTarget: { width: number; height: number; score: number } | undefined;
        let bestOverall: { width: number; height: number; score: number } | undefined;
        for (const dw of [-step, 0, step]) {
            for (const dh of [-step, 0, step]) {
                const cw = w + dw;
                const ch = h + dh;
                if (!isValid(cw, ch)) continue;
                const ratioError = Math.abs(Math.log((cw / ch) / targetRatio));
                const areaError = Math.abs(Math.log((cw * ch) / clampedTarget));
                const score = ratioError * 10 + areaError * 0.25;
                if (cw * ch <= clampedTarget && (!bestWithinTarget || score < bestWithinTarget.score)) {
                    bestWithinTarget = { width: cw, height: ch, score };
                }
                if (!bestOverall || score < bestOverall.score) {
                    bestOverall = { width: cw, height: ch, score };
                }
            }
        }
        const best = bestWithinTarget || bestOverall;
        if (best) return { width: best.width, height: best.height, size: `${best.width}x${best.height}` };
    }
    return undefined;
}

function fitDimensionsForProfile(
    ratioW: number,
    ratioH: number,
    targetPixels: number,
    profile?: ImageCapabilityConfig,
): { width: number; height: number; size: string } | undefined {
    const limits = declaredImagePixelLimits(profile);
    const maxEdge = declaredRatioMaxEdge(profile);
    return (
        fitDimensionsToPixelLimits(ratioW, ratioH, {
            targetPixels,
            minPixels: limits.minPixels,
            maxPixels: limits.maxPixels,
            maxEdge,
        }) ||
        (maxEdge < DECLARED_IMAGE_MAX_EDGE
            ? fitDimensionsToPixelLimits(ratioW, ratioH, {
                  targetPixels,
                  minPixels: limits.minPixels,
                  maxPixels: limits.maxPixels,
                  maxEdge: DECLARED_IMAGE_MAX_EDGE,
              })
            : undefined)
    );
}

export function resolveCustomRatioForProfile(
    profile: ImageCapabilityConfig,
    tier: string | undefined,
    rawRatio: string,
): { width: number; height: number; size: string; ratio: string } {
    const parsed = parseCustomAspectRatio(rawRatio, DECLARED_IMAGE_MAX_RATIO);
    const normalizedTier = (tier || "").trim().toLowerCase();
    const tierPresets = normalizedTier ? (profile.size.presets || []).filter((preset) => preset.tier.toLowerCase() === normalizedTier) : [];
    const matchedPreset = tierPresets.find((preset) => {
        if (preset.ratio === parsed.ratioLabel) return true;
        const [pw, ph] = preset.ratio.split(":").map(Number);
        return Number.isFinite(pw) && Number.isFinite(ph) && Math.abs(pw / ph - parsed.width / parsed.height) <= 1e-6;
    });
    if (matchedPreset) {
        return { width: matchedPreset.width, height: matchedPreset.height, size: matchedPreset.size, ratio: matchedPreset.ratio };
    }

    const targetPixels = declaredTierTargetPixels(profile, tier);
    const fitted = fitDimensionsForProfile(parsed.width, parsed.height, targetPixels, profile);
    if (!fitted) {
        throw new Error("该比例在当前模型的像素限制内无法换算，请调整比例");
    }
    return { ...fitted, ratio: parsed.ratioLabel };
}

type DeclaredImageBoundsIssue =
    | { kind: "ok" }
    | { kind: "invalid" | "too-small" | "too-large"; message: string };

function formatBoundaryPixelPair(actual: number, limit: number): [string, string] {
    const roundedActual = formatImagePixelArea(actual);
    const roundedLimit = formatImagePixelArea(limit);
    if (roundedActual !== roundedLimit) return [roundedActual, roundedLimit];
    return [formatImagePixelArea(actual, true), formatImagePixelArea(limit, true)];
}

function checkDeclaredImageBounds(width: number, height: number, minPixels: number, maxPixels: number): DeclaredImageBoundsIssue {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
        return { kind: "invalid", message: "请输入正整数像素宽高，例如 1024 × 1024" };
    }
    if (Math.max(width, height) > DECLARED_IMAGE_MAX_EDGE) {
        return { kind: "invalid", message: `单边像素不能超过 ${DECLARED_IMAGE_MAX_EDGE}px，请调整尺寸` };
    }
    if (Math.max(width, height) / Math.min(width, height) > DECLARED_IMAGE_MAX_RATIO) {
        return { kind: "invalid", message: `宽高比不能超过 ${DECLARED_IMAGE_MAX_RATIO}:1，请调整尺寸` };
    }
    const pixels = width * height;
    if (pixels < minPixels) {
        const [actualText, limitText] = formatBoundaryPixelPair(pixels, minPixels);
        return {
            kind: "too-small",
            message: `当前尺寸偏小（约 ${actualText}），至少需要 ${limitText}`,
        };
    }
    if (pixels > maxPixels) {
        const [actualText, limitText] = formatBoundaryPixelPair(pixels, maxPixels);
        return {
            kind: "too-large",
            message: `当前尺寸偏大（约 ${actualText}），最多支持 ${limitText}`,
        };
    }
    return { kind: "ok" };
}

export function validateDeclaredImageSizeWithSuggestion(
    width: number,
    height: number,
    profile?: ImageCapabilityConfig,
    tier?: string,
): DeclaredImageSizeCheck {
    const limits = declaredImagePixelLimits(profile);
    const issue = checkDeclaredImageBounds(width, height, limits.minPixels, limits.maxPixels);
    if (issue.kind === "ok") return { ok: true };
    if (issue.kind === "invalid") return { ok: false, message: issue.message };

    const targetPixels = issue.kind === "too-small" ? Math.max(limits.minPixels, declaredTierTargetPixels(profile, tier)) : limits.maxPixels;
    const fitted = fitDimensionsForProfile(width, height, targetPixels, profile);
    return {
        ok: false,
        message: issue.message,
        suggested: fitted ? { ...fitted, action: issue.kind === "too-small" ? "upscale" : "downscale" } : undefined,
    };
}

export function validateDeclaredImageSize(width: number, height: number, limits?: { minPixels?: number; maxPixels?: number }) {
    const minPixels = limits?.minPixels && limits.minPixels > 0 ? limits.minPixels : DECLARED_IMAGE_MIN_PIXELS;
    const maxPixels = limits?.maxPixels && limits.maxPixels > 0 ? Math.min(limits.maxPixels, DECLARED_IMAGE_MAX_PIXELS) : DECLARED_IMAGE_LEGACY_MAX_PIXELS;
    const issue = checkDeclaredImageBounds(width, height, minPixels, maxPixels);
    if (issue.kind !== "ok") throw new Error(issue.message);
}

export function resolveRequestSize(quality: string | undefined, size: string) {
    const value = size.trim();
    if (!value || value.toLowerCase() === "auto") return undefined;
    const dimensions = parseImageDimensions(value);
    if (dimensions) {
        validateImageSize(dimensions.width, dimensions.height);
        return `${dimensions.width}x${dimensions.height}`;
    }
    if (value.includes(":")) return resolveSize(quality, value);
    throw new Error("图像尺寸格式不支持，请使用 auto、9:16 或 1024x1024");
}

export function resolveAspectRatio(value: string) {
    const normalized = value.trim().toLowerCase().replace("×", "x");
    if (normalized.includes(":")) return normalized;
    const dimensions = parseImageDimensions(normalized);
    if (!dimensions) throw new Error("图像比例格式不支持，请使用 3:4 或 1024x1360");
    const divisor = dimensionGCD(dimensions.width, dimensions.height);
    return `${dimensions.width / divisor}:${dimensions.height / divisor}`;
}

function dimensionGCD(left: number, right: number) {
    while (right) [left, right] = [right, left % right];
    return Math.max(1, left);
}

export function resolveImageRequestSize(profile: ImageCapabilityConfig, quality: string | undefined, size: string) {
    const request = imageSizeRequest(profile, size);
    if (!request) return undefined;
    if (request.parameter === "aspect_ratio" && !profile.size.allowCustom && profile.size.presets?.length) {
        const rawQuality = (quality || profile.quality.default || "").trim().toLowerCase();
        const normalized = normalizeQuality(rawQuality);
        const tier =
            rawQuality === "0.5k" || rawQuality === "1.5k" || rawQuality === "3k" || rawQuality === "8k"
                ? rawQuality
                : normalized === "low"
                  ? "1k"
                  : normalized === "medium"
                    ? "2k"
                    : normalized === "high"
                      ? "4k"
                      : undefined;
        if (tier && !profile.size.presets.some((preset) => preset.tier === tier && preset.ratio === request.value)) {
            throw new Error("当前分辨率不支持所选图片宽高比");
        }
    }
    const dimensions = parseImageDimensions(request.value);
    const isDeclaredPreset =
        Boolean(dimensions) &&
        (profile.size.values.includes(request.value) || Boolean(profile.size.presets?.some((preset) => preset.size === request.value)));
    // 模型声明的精确预设（含 0.5K/1.5K/3K/4K/8K 及超宽比例）使用声明尺寸包络校验，不被旧 GPT-2 的 3:1 / 8.29MP 限制误拒。
    if (request.parameter === "size" && dimensions && isDeclaredPreset) {
        validateDeclaredImageSize(dimensions.width, dimensions.height, { maxPixels: DECLARED_IMAGE_MAX_PIXELS });
        return request;
    }
    const value = request.parameter === "size" ? resolveRequestSize(quality, request.value) : resolveAspectRatio(request.value);
    return value ? { parameter: request.parameter, value } : undefined;
}

export function validateImageCapability(profile: ImageCapabilityConfig, references: ReferenceImage[], mask?: ReferenceImage) {
    if (references.length > profile.references.maxImages) throw new Error(`当前图片模型最多支持 ${profile.references.maxImages} 张参考图`);
    if (mask && !profile.references.maskSupported) throw new Error("当前图片模型不支持蒙版编辑");
    if (profile.references.maxImageBytes > 0 && references.some((image) => (image.bytes || 0) > profile.references.maxImageBytes)) throw new Error("参考图片文件超过当前模型大小限制");
}

export function normalizeVolcengineArkImageSize(size: string | undefined) {
    if (!size) return undefined;
    const dimensions = parseImageDimensions(size);
    if (!dimensions || dimensions.width * dimensions.height <= VOLCENGINE_ARK_IMAGE_MAX_PIXELS) return size;
    const scale = Math.sqrt(VOLCENGINE_ARK_IMAGE_MAX_PIXELS / (dimensions.width * dimensions.height));
    let width = Math.floor((dimensions.width * scale) / 2) * 2;
    let height = Math.floor((dimensions.height * scale) / 2) * 2;
    while (width > 2 && height > 2 && width * height > VOLCENGINE_ARK_IMAGE_MAX_PIXELS) {
        if (width >= height) width -= 2;
        else height -= 2;
    }
    return `${width}x${height}`;
}
