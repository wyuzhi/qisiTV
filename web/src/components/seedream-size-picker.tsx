import { useState } from "react";
import { seedreamResolutionTiers, seedreamSizePresets } from "@/lib/seedream-image";
import type { ImageCapabilityConfig } from "@/lib/model-capabilities";
import { validateDeclaredImageSize } from "@/services/api/image-validation";
import { ImageCustomDimensionsControl } from "./image-declared-controls";
import { ImageRatioGrid } from "./image-ratio-grid";
import { AutomaticImageSizeSetting } from "./image-size-picker";

// A named tier lets the provider choose the aspect ratio. An explicit ratio
// uses pixel dimensions; layer decomposition only accepts a tier or "auto".
export function SeedreamSizePicker({ profile, size, layers, onChange }: {
    profile: ImageCapabilityConfig; size: string; layers: boolean; onChange: (size: string) => void;
}) {
    const [error, setError] = useState("");
    const tiers = seedreamResolutionTiers(profile);
    const tierLookup = new Map(tiers.map((value) => [value.toLowerCase(), value]));
    const declaredPresets = (profile.size.presets || [])
        .map((preset) => {
            const matchedTier = tierLookup.get(preset.tier.toLowerCase());
            return matchedTier ? { ...preset, tier: matchedTier } : null;
        })
        .filter((item): item is NonNullable<typeof item> => Boolean(item));
    const presets = declaredPresets.length ? declaredPresets : seedreamSizePresets(tiers);
    const selected = presets.find((preset) => preset.size === size);
    const namedTier = tiers.find((value) => value.toLowerCase() === size.toLowerCase());
    const customMatch = !selected && !namedTier ? size.trim().match(/^(\d+)x(\d+)$/i) : null;
    const customDims = customMatch ? { width: Number(customMatch[1]), height: Number(customMatch[2]) } : undefined;
    const activeTier = namedTier || selected?.tier;
    const tier = activeTier || profile.size.default;
    const dimsBadge = selected ? `${selected.width} × ${selected.height} px` : customDims ? `${customDims.width} × ${customDims.height} px` : namedTier ? "自适应" : undefined;

    const applyCustomPixels = (width: number, height: number) => {
        try {
            if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
                throw new Error("请输入正整数像素宽高");
            }
            validateDeclaredImageSize(width, height);
            setError("");
            onChange(`${width}x${height}`);
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : "尺寸格式无效");
        }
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
                        onClick={() =>
                            onChange(
                                (!layers && selected && presets.find((preset) => preset.ratio === selected.ratio && preset.tier === value)?.size) || value,
                            )
                        }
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
                            setError("");
                            onChange(preset.size);
                        }}
                        compactExpandable
                        automatic={
                            <button
                                type="button"
                                aria-pressed={Boolean(namedTier)}
                                onClick={() => {
                                    setError("");
                                    onChange(tier);
                                }}
                            >
                                自适应
                            </button>
                        }
                    />
                    <ImageCustomDimensionsControl
                        activeWidth={selected?.width || customDims?.width}
                        activeHeight={selected?.height || customDims?.height}
                        error={error}
                        onApply={applyCustomPixels}
                    />
                </>
            ) : <AutomaticImageSizeSetting label="宽高比" value={layers ? "跟随原图" : "自适应"} />}
        </div>
    );
}
