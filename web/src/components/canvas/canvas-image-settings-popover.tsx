import { ImageSettingsPanel, imageCountDisplay, imageQualityLabel, imageSizeLabel } from "@/components/image-settings-panel";
import { imageDeclaredSummaryParts } from "@/components/image-declared-controls";
import { canvasThemes } from "@/lib/canvas-theme";
import { imageCapabilityAllowsEmptyPrompt, normalizeImageValue } from "@/lib/model-capabilities";
import { mergedImageCapabilityConfig } from "@/lib/model-selection";
import { useActiveTheme } from "@/stores/canvas/use-canvas-theme-store";
import type { AiConfig } from "@/stores/use-config-store";
import { seedreamFamily, seedreamSizeLabel } from "@/lib/seedream-image";
import { isMidjourneyImageModel, midjourneySettingsSummary } from "@/lib/midjourney-image";
import { CanvasGenerationSettingsPopover, type CanvasSettingsPlacement } from "./canvas-generation-settings-portal";

type CanvasImageSettingsPopoverProps = {
    config: AiConfig;
    onConfigChange: (key: keyof AiConfig, value: string) => void;
    onImageControlsChange?: (controls: Record<string, string | number | boolean>) => void;
    onMissingConfig?: () => void;
    onOpenChange?: (open: boolean) => void;
    buttonClassName?: string;
    getPopupContainer?: (triggerNode: HTMLElement) => HTMLElement;
    placement?: CanvasSettingsPlacement;
    autoAdjustOverflow?: boolean;
    showCount?: boolean;
    summaryOverride?: string;
};

export function CanvasImageSettingsPopover({ config, onConfigChange, onImageControlsChange, onOpenChange, buttonClassName, placement = "topLeft", showCount = true, summaryOverride }: CanvasImageSettingsPopoverProps) {
    const theme = canvasThemes[useActiveTheme()];
    const profile = mergedImageCapabilityConfig(config, config.model || config.imageModel);
    const normalized = normalizeImageValue(profile, config);
    const activeModel = config.model || config.imageModel;
    const seedream = seedreamFamily(activeModel);
    const isMidjourney = isMidjourneyImageModel(activeModel);
    const layers = config.seedreamMode === "layers";
    const sizeLabel = (seedream && seedreamSizeLabel(profile, normalized.size, layers)) || imageSizeLabel(normalized.size, profile);
    const countDisplay = imageCountDisplay(config, profile, seedream);
    const declaredSummary = imageDeclaredSummaryParts(profile, config, seedream);
    const isReferenceOnlyTransform = imageCapabilityAllowsEmptyPrompt(profile);
    const summaryParts = [
        ...(seedream && layers ? ["图层拆分"] : []),
        ...(profile.size.parameter !== "none" ? [sizeLabel] : []),
        ...(profile.quality.supported ? [imageQualityLabel(normalized.quality)] : []),
        ...(showCount && (!isReferenceOnlyTransform || profile.maxOutputs > 1) ? [`${normalized.count} ${countDisplay.unit}`] : []),
        ...(countDisplay.groupLimit ? [`每组最多 ${countDisplay.groupLimit} 张`] : []),
        ...(profile.transparentBackground.supported && normalized.transparentBackground === "true" ? ["透明"] : []),
        ...declaredSummary,
        ...(isMidjourney ? midjourneySettingsSummary(config) : []),
    ];
    const summary = summaryOverride || summaryParts.join(" · ") || "设置";
    const hasSettings =
        profile.size.parameter !== "none" ||
        profile.quality.supported ||
        profile.transparentBackground.supported ||
        (profile.outputFormat.supported && (profile.outputFormat.values?.length || 0) > 1) ||
        Boolean(profile.controls && Object.keys(profile.controls).length) ||
        (showCount && profile.maxOutputs > 1);
    if (!hasSettings) return null;


    return (
        <CanvasGenerationSettingsPopover summary={summary} theme={theme} placement={placement} buttonClassName={buttonClassName} onOpenChange={onOpenChange}>
            <ImageSettingsPanel showTitle={false} config={config} onConfigChange={onConfigChange} onImageControlsChange={onImageControlsChange} theme={theme} showCount={showCount} quickCount={3} className="space-y-3" />
        </CanvasGenerationSettingsPopover>
    );
}
