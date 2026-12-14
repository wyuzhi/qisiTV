import { ImageRatioGrid } from "./image-ratio-grid";
import { ImageCustomDimensionsControl } from "./image-declared-controls";
import { useState } from "react";
import "./image-size-picker.css";
import { Input, Button } from "antd";
import { imageCapabilityAllowsEmptyPrompt, type ImageCapabilityConfig } from "@/lib/model-capabilities";
import { ALL_IMAGE_RESOLUTIONS, imagePresetForRatio, imagePresetFromPixels, imagePresetValue, imageQualityForSelection, imageQualityForTier, imageResolutionUsesQuality, imageSizePresets, imageTierAvailable } from "@/lib/image-size-presets";
import { buildImageResolutionOptions, type ImageResolutionOption, type ImageResolutionTier } from "@/lib/image-resolution-tiers";

import {
    customAspectRatioLimit,
    declaredImagePixelLimits,
    parseCustomAspectRatio,
    resolveCustomRatioForProfile,
    resolveImageRequestSize,
    validateDeclaredImageSizeWithSuggestion,
    type DeclaredImageSizeSuggestion,
} from "@/services/api/image-validation";

export function ImageSizePicker({
    profile,
    size,
    quality,
    onChange,
    presetsOnly = false,
    compact = false,
}: {
    presetsOnly?: boolean;
    compact?: boolean;
    profile: ImageCapabilityConfig;
    size: string;
    quality?: string;
    onChange: (size: string, quality?: string) => void;
}) {
    const presets = imageSizePresets(profile).filter((preset) => imageTierAvailable(profile, preset.tier));
    const maxRatio = customAspectRatioLimit(profile);
    const visibleTiers = ALL_IMAGE_RESOLUTIONS.filter((value) => presets.some((preset) => preset.tier === value));
    const [chosenTier, setChosenTier] = useState<ImageResolutionTier>("1k");
    const [customPreset, setCustomPreset] = useState<ImageResolutionOption>();
    const [custom, setCustom] = useState("");
    const [error, setError] = useState("");
    const [suggestion, setSuggestion] = useState<DeclaredImageSizeSuggestion | undefined>();
    const qualityTier = ALL_IMAGE_RESOLUTIONS.find((value) => value === (quality || "").toLowerCase());
    const matches = (preset: ImageResolutionOption) => {
        if (imagePresetValue(profile, preset) !== size) return false;
        if (profile.size.parameter !== "aspect_ratio") return true;
        if (imageResolutionUsesQuality(profile)) return imageQualityForTier(profile, preset.tier) === (quality || profile.quality.default);
        return !qualityTier || qualityTier === preset.tier;
    };
    let resolvedLegacySize: string | undefined;
    if (profile.size.parameter === "size" && size.includes(":")) {
        try {
            resolvedLegacySize = resolveImageRequestSize(profile, quality, size)?.value;
        } catch {
            /* 保留旧值，交由请求校验报告错误。 */
        }
    }
    let restoredCustom: ImageResolutionOption | undefined;
    if (profile.size.allowCustom && size !== "auto") {
        try {
            if (profile.size.parameter === "size") restoredCustom = buildImageResolutionOptions([resolvedLegacySize || size])[0];
            else if (profile.size.parameter === "aspect_ratio") {
                const restoredTier = imageResolutionUsesQuality(profile)
                    ? ALL_IMAGE_RESOLUTIONS.find((value) => imageQualityForTier(profile, value) === (quality || profile.quality.default)) || "1k"
                    : (qualityTier && visibleTiers.includes(qualityTier) ? qualityTier : visibleTiers[0]) || "1k";
                restoredCustom = imagePresetForRatio(restoredTier, size, 16);
            }
        } catch {
            /* 无效配置不伪装成已选中的有效预设，交由请求校验处理。 */
        }
    }
    const active =
        (profile.size.allowCustom && customPreset && imageTierAvailable(profile, customPreset.tier) && matches(customPreset) ? customPreset : undefined) ||
        presets.find(matches) ||
        presets.find((preset) => preset.size === resolvedLegacySize) ||
        (profile.size.parameter === "size" && size.includes(":")
            ? presets.find((preset) => preset.tier === "1k" && preset.ratio === size) || presets.find((preset) => preset.ratio === size)
            : undefined) ||
        (restoredCustom && imageTierAvailable(profile, restoredCustom.tier) ? restoredCustom : undefined);
    const available = (value: ImageResolutionTier) => imageTierAvailable(profile, value) && (profile.size.allowCustom || presets.some((preset) => preset.tier === value));
    const tier =
        (active && visibleTiers.includes(active.tier) ? active.tier : undefined) ||
        (profile.size.parameter === "aspect_ratio" && imageResolutionUsesQuality(profile) ? visibleTiers.find((value) => imageQualityForTier(profile, value) === (quality || profile.quality.default)) : undefined) ||
        (qualityTier && visibleTiers.includes(qualityTier) ? qualityTier : undefined) ||
        (visibleTiers.includes(chosenTier) ? chosenTier : visibleTiers[0]) ||
        "1k";
    const choices = presets.filter((preset) => preset.tier === tier);
    const clearFeedback = () => {
        if (error) setError("");
        if (suggestion) setSuggestion(undefined);
    };
    const select = (preset: ImageResolutionOption) => {
        // 比例接口可能只有 1080p 等独立质量选项；自定义比例不依赖 1K/2K/4K 档位，也不改写质量。
        if (profile.size.parameter === "aspect_ratio" && profile.size.allowCustom && visibleTiers.length === 0) {
            setError("");
            onChange(preset.ratio);
            return;
        }
        if (!available(preset.tier)) return;
        setChosenTier(preset.tier);
        setCustomPreset(preset);
        clearFeedback();
        onChange(imagePresetValue(profile, preset), profile.size.parameter === "aspect_ratio" ? imageQualityForSelection(profile, preset.tier) : undefined);
    };
    const makeCustom = (next: ImageResolutionTier, ratio: string): ImageResolutionOption => {
        if (profile.size.parameter === "aspect_ratio") {
            const parsed = parseCustomAspectRatio(ratio, maxRatio);
            return imagePresetForRatio(next, parsed.ratioLabel, maxRatio);
        }
        const resolved = resolveCustomRatioForProfile(profile, next, ratio);
        return {
            tier: next,
            ratio: resolved.ratio,
            width: resolved.width,
            height: resolved.height,
            size: resolved.size,
        };
    };
    const changeTier = (next: ImageResolutionTier) => {
        const ratio = active?.ratio || (size.includes(":") ? size : "1:1");
        const candidate = presets.find((preset) => preset.tier === next && preset.ratio === ratio);
        try {
            if (candidate) select(candidate);
            else if (!presetsOnly && profile.size.allowCustom) select(makeCustom(next, ratio));
            else {
                const first = presets.find((preset) => preset.tier === next);
                if (first) select(first);
            }
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : "尺寸格式无效");
            setSuggestion(undefined);
        }
    };
    const applyPixelDimensions = (width: number, height: number) => {
        try {
            if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
                throw new Error("请输入正整数像素宽高，例如 1024 × 1024");
            }
            if (profile.size.parameter === "aspect_ratio") {
                select(makeCustom(tier, `${width}:${height}`));
                return;
            }
            const check = validateDeclaredImageSizeWithSuggestion(width, height, profile, tier);
            if (!check.ok) {
                setError(check.message);
                setSuggestion(check.suggested);
                return;
            }
            const value = `${width}x${height}`;
            const limits = declaredImagePixelLimits(profile);
            const preset = presets.find((item) => item.size === value) || imagePresetFromPixels(tier, width, height, limits.maxPixels);
            select(preset);
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : "尺寸格式无效");
            setSuggestion(undefined);
        }
    };
    const applyCustomRatio = (rawRatio: string) => {
        try {
            select(makeCustom(tier, rawRatio));
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : "比例格式无效");
            setSuggestion(undefined);
        }
    };
    const previewCustomRatio = (rawRatio: string): string | undefined => {
        try {
            const parsed = parseCustomAspectRatio(rawRatio, maxRatio);
            if (profile.size.parameter === "aspect_ratio") return `将按 ${parsed.ratioLabel} 生成`;
            const resolved = resolveCustomRatioForProfile(profile, tier, rawRatio);
            return `将按 ${tier.toUpperCase()} 生成 ${resolved.width} × ${resolved.height} px`;
        } catch {
            return undefined;
        }
    };
    const applyCustom = () => {
        try {
            if (custom.includes(":") || custom.includes("：") || custom.includes("/")) {
                select(makeCustom(tier, custom));
                return;
            }
            const match = custom.trim().match(/^(\d+)\s*[x×]\s*(\d+)$/i);
            if (!match) throw new Error("输入比例 5:7，或像素 1824x1024");
            applyPixelDimensions(Number(match[1]), Number(match[2]));
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : "尺寸格式无效");
            setSuggestion(undefined);
        }
    };
    if (profile.size.parameter === "none") {
        if (imageCapabilityAllowsEmptyPrompt(profile)) return null;
        return compact ? <div className="image-size-picker">
            <AutomaticImageSizeSetting label="分辨率" />
            <AutomaticImageSizeSetting label="宽高比" />
        </div> : null;
    }
    const resolutionIsAutomatic = profile.size.parameter === "aspect_ratio" && !profile.size.presets?.length && !imageResolutionUsesQuality(profile);
    const namedResolutions = profile.size.parameter === "size" && !visibleTiers.length
        ? profile.size.values.filter((value) => /^\d+(?:\.\d+)?k$/i.test(value))
        : [];
    const resolutionChoices = compact && resolutionIsAutomatic ? [] : visibleTiers;
    const dimensionsBadge = size === "auto" ? "自适应" : active ? `${active.width} × ${active.height} px` : size.replace("x", " × ");
    const isCustomSelection = size !== "auto" && !presets.some(matches);
    const activeCustomBadge = isCustomSelection
        ? profile.size.parameter === "aspect_ratio"
            ? size
            : active
              ? `${active.width}×${active.height}`
              : size
        : undefined;
    const automatic = profile.size.values.includes("auto") ? (
        <button type="button" className={compact ? undefined : "image-size-auto"} aria-pressed={size === "auto"}
            title="由模型决定尺寸" onClick={() => {
                clearFeedback();
                onChange("auto");
            }}>
            {compact ? "自适应" : "自动尺寸"}
        </button>
    ) : null;
    return (
        <div className="image-size-picker">
            {resolutionChoices.length || namedResolutions.length ? (
                <>
                    <div className="image-size-label">分辨率</div>
                    <div className="image-size-tiers">
                        {resolutionChoices.map((value) => (
                            <button type="button" key={value} aria-pressed={size !== "auto" && active?.tier === value} onClick={() => changeTier(value)}>
                                {value.toUpperCase()}
                            </button>
                        ))}
                        {namedResolutions.map((value) => (
                            <button type="button" key={value} aria-pressed={size === value} onClick={() => onChange(value)}>{value.toUpperCase()}</button>
                        ))}
                    </div>
                </>
            ) : compact ? <AutomaticImageSizeSetting label="分辨率" value={active ? dimensionsBadge : undefined} /> : null}
            {compact ? null : automatic}
            {choices.length || (compact && automatic) ? (
                compact ? (
                    <div className="image-size-header">
                        <div className="image-size-label">宽高比</div>
                        <span className="image-size-dims-badge">{resolutionIsAutomatic && size !== "auto" ? (active?.ratio || (size.includes(":") ? size : "自动")) : dimensionsBadge}</span>
                    </div>
                ) : (
                    <div className="image-size-label">宽高比</div>
                )
            ) : compact ? <AutomaticImageSizeSetting label="宽高比" value={active?.ratio} /> : null}
            <ImageRatioGrid
                choices={choices}
                selectedSize={size !== "auto" && active?.tier === tier ? active.size : undefined}
                onSelect={select}
                compactExpandable={compact}
                automatic={compact ? automatic : undefined}
            />
            {!choices.length ? <p className="image-size-hint">未配置预设尺寸{!presetsOnly && profile.size.allowCustom ? "，可输入自定义比例或尺寸" : ""}</p> : null}
            {compact && !presetsOnly && profile.size.allowCustom ? (
                <ImageCustomDimensionsControl
                    activeWidth={active?.width}
                    activeHeight={active?.height}
                    activeCustomBadge={activeCustomBadge}
                    dimensionsSupported={profile.size.parameter === "size"}
                    maxEdge={Math.max(16384, ...presets.map((preset) => Math.max(preset.width, preset.height)))}
                    error={error}
                    suggestion={suggestion}
                    previewRatio={previewCustomRatio}
                    onApply={applyPixelDimensions}
                    onApplyRatio={applyCustomRatio}
                    onApplySuggestion={applyPixelDimensions}
                    onClearError={clearFeedback}
                />
            ) : null}
            {!compact && !presetsOnly && (
                <output aria-live="polite" className="image-size-output">
                    {size === "auto" ? "尺寸由模型决定" : active ? `${active.ratio} · ${active.width} × ${active.height} px` : size.replace("x", " × ")}
                </output>
            )}
            {!compact && !presetsOnly && profile.size.parameter === "aspect_ratio" ? <p className="image-size-hint">尺寸为换算参考，实际像素由模型决定{!imageResolutionUsesQuality(profile) && visibleTiers.length <= 1 ? "；当前协议未配置独立分辨率" : ""}。</p> : null}
            {!compact && !presetsOnly && profile.size.allowCustom ? (
                <details className="image-size-custom">
                    <summary>自定义比例或尺寸</summary>
                    <div className="image-size-custom-input">
                        <Input aria-label="自定义比例或尺寸" placeholder="16:9 或 1824x1024" value={custom} onChange={(event) => { clearFeedback(); setCustom(event.target.value); }} onPressEnter={applyCustom} />
                        <Button onClick={applyCustom}>应用</Button>
                    </div>
                </details>
            ) : null}
            {!compact && error ? (
                <div className="image-custom-wh-feedback">
                    <p role="alert" className="image-size-error">
                        {error}
                    </p>
                    {suggestion ? (
                        <button
                            type="button"
                            className="image-custom-suggestion-btn"
                            onClick={() => applyPixelDimensions(suggestion.width, suggestion.height)}
                        >
                            {suggestion.action === "upscale" ? "按同比例放大为" : "按同比例缩小为"} {suggestion.width} × {suggestion.height}
                        </button>
                    ) : null}
                </div>
            ) : null}
        </div>
    );
}

export function AutomaticImageSizeSetting({ label, value = "由模型决定" }: { label: string; value?: string }) {
    return <div className="image-size-header">
        <div className="image-size-label">{label}</div>
        <span className="image-size-dims-badge">{value}</span>
    </div>;
}
