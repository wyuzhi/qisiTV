import { useState } from "react";
import type { ImageResolutionTier } from "@/lib/image-resolution-tiers";
import { seedreamResolutionTiers, seedreamSizePresets } from "@/lib/seedream-image";
import type { ImageCapabilityConfig } from "@/lib/model-capabilities";
import {
    declaredTierTargetPixels,
    resolveCustomRatioForProfile,
    validateDeclaredImageSizeWithSuggestion,
    type DeclaredImageSizeSuggestion,
} from "@/services/api/image-validation";
import { ImageCustomDimensionsControl } from "./image-declared-controls";
import { ImageRatioGrid } from "./image-ratio-grid";
import { AutomaticImageSizeSetting } from "./image-size-picker";

// A named tier lets the provider choose the aspect ratio. An explicit ratio
// uses pixel dimensions; layer decomposition only accepts a tier or "auto".
export function SeedreamSizePicker({ profile, size, layers, onChange }: {
    profile: ImageCapabilityConfig; size: string; layers: boolean; onChange: (size: string) => void;
}) {
    const [error, setError] = useState("");
    const [suggestion, setSuggestion] = useState<DeclaredImageSizeSuggestion | undefined>();
    const [customRatio, setCustomRatio] = useState("");
    const tiers = seedreamResolutionTiers(profile);
    const tierLookup = new Map(tiers.map((value) => [value.toLowerCase(), value]));
    const declaredPresets = (profile.size.presets || [])
        .map((preset) => {
            const matchedTier = tierLookup.get(preset.tier.toLowerCase());
            return matchedTier ? { ...preset, tier: matchedTier } : null;
        })
        .filter((item): item is NonNullable<typeof item> => Boolean(item));
    const presets = declaredPresets.length ? declaredPresets : seedreamSizePresets(tiers);
    const effectiveProfile: ImageCapabilityConfig = declaredPresets.length
        ? profile
        : {
              ...profile,
              size: {
                  ...profile.size,
                  presets: presets.map((preset) => ({
                      ...preset,
                      tier: preset.tier.toLowerCase() as ImageResolutionTier,
                  })),
              },
          };
    const selected = presets.find((preset) => preset.size === size);
    const namedTier = tiers.find((value) => value.toLowerCase() === size.toLowerCase());
    const customMatch = !selected && !namedTier ? size.trim().match(/^(\d+)x(\d+)$/i) : null;
    const customDims = customMatch ? { width: Number(customMatch[1]), height: Number(customMatch[2]) } : undefined;
    const inferredCustomTier = customDims && tiers.length
        ? tiers.reduce((best, candidate) => {
              const pixels = customDims.width * customDims.height;
              const bestDiff = Math.abs(Math.log(pixels / declaredTierTargetPixels(effectiveProfile, best)));
              const candDiff = Math.abs(Math.log(pixels / declaredTierTargetPixels(effectiveProfile, candidate)));
              return candDiff < bestDiff ? candidate : best;
          }, tiers[0])
        : undefined;
    const activeTier = namedTier || selected?.tier || inferredCustomTier;
    const tier = activeTier || tiers.find((value) => value.toLowerCase() === profile.size.default.toLowerCase()) || tiers[0] || profile.size.default;
    const defaultTierPreset =
        presets.find((preset) => preset.tier === tier && preset.ratio === "1:1") ||
        presets.find((preset) => preset.tier === tier);
    const dimsBadge = selected ? `${selected.width} × ${selected.height} px` : customDims ? `${customDims.width} × ${customDims.height} px` : namedTier ? "自适应" : undefined;

    const clearFeedback = () => {
        if (error) setError("");
        if (suggestion) setSuggestion(undefined);
    };

    const applyCustomPixels = (width: number, height: number) => {
        const check = validateDeclaredImageSizeWithSuggestion(width, height, effectiveProfile, tier);
        if (!check.ok) {
            setError(check.message);
            setSuggestion(check.suggested);
            return;
        }
        clearFeedback();
        setCustomRatio(`${width}:${height}`);
        onChange(`${width}x${height}`);
    };

    const applyCustomRatio = (rawRatio: string) => {
        try {
            const resolved = resolveCustomRatioForProfile(effectiveProfile, tier, rawRatio);
            clearFeedback();
            setCustomRatio(resolved.ratio);
            onChange(resolved.size);
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : "比例格式无效");
            setSuggestion(undefined);
        }
    };

    const previewCustomRatio = (rawRatio: string): string | undefined => {
        try {
            const resolved = resolveCustomRatioForProfile(effectiveProfile, tier, rawRatio);
            return `将按 ${tier} 生成 ${resolved.width} × ${resolved.height} px`;
        } catch {
            return undefined;
        }
    };

    const handleTierClick = (value: string) => {
        clearFeedback();
        if (!layers && selected) {
            const matched = presets.find((preset) => preset.ratio === selected.ratio && preset.tier === value);
            if (matched) {
                onChange(matched.size);
                return;
            }
        }
        if (!layers && customDims && profile.size.allowCustom) {
            try {
                const resolved = resolveCustomRatioForProfile(effectiveProfile, value, customRatio || `${customDims.width}:${customDims.height}`);
                onChange(resolved.size);
                return;
            } catch {
                // Fall back to tier adaptive if ratio cannot be represented at the target tier.
            }
        }
        setCustomRatio("");
        onChange(value);
    };

    return (
        <div className="image-size-picker">
            <div className="image-size-label">分辨率</div>
            <div className="image-size-tiers">
                {tiers.map((value) => (
                    <button
                        type="button"
                        key={value}
                        aria-pressed={activeTier === value}
                        onClick={() => handleTierClick(value)}
                    >
                        {value}
                    </button>
                ))}
                {layers && (
                    <button type="button" aria-pressed={size === "auto"} onClick={() => onChange("auto")}>
                        跟随原图
                    </button>
                )}
            </div>
            {!layers && profile.size.allowCustom ? (
                <>
                    <div className="image-size-header">
                        <div className="image-size-label">宽高比</div>
                        {dimsBadge ? <span className="image-size-dims-badge">{dimsBadge}</span> : null}
                    </div>
                    <ImageRatioGrid
                        choices={presets.filter((preset) => preset.tier === tier)}
                        selectedSize={selected?.size}
                        onSelect={(preset) => {
                            clearFeedback();
                            setCustomRatio("");
                            onChange(preset.size);
                        }}
                        compactExpandable
                        automatic={
                            <button
                                type="button"
                                aria-pressed={Boolean(namedTier)}
                                onClick={() => {
                                    clearFeedback();
                                    setCustomRatio("");
                                    onChange(tier);
                                }}
                            >
                                自适应
                            </button>
                        }
                    />
                    <ImageCustomDimensionsControl
                        activeWidth={selected?.width || customDims?.width || defaultTierPreset?.width}
                        activeHeight={selected?.height || customDims?.height || defaultTierPreset?.height}
                        activeCustomBadge={customDims ? `${customDims.width}×${customDims.height}` : undefined}
                        error={error}
                        suggestion={suggestion}
                        previewRatio={previewCustomRatio}
                        onApply={applyCustomPixels}
                        onApplyRatio={applyCustomRatio}
                        onApplySuggestion={applyCustomPixels}
                        onClearError={clearFeedback}
                    />
                </>
            ) : <AutomaticImageSizeSetting label="宽高比" value={layers ? "跟随原图" : "自适应"} />}
        </div>
    );
}
