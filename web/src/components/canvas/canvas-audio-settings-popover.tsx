import { AudioSettingsPanel } from "@/components/audio-settings-panel";
import { audioSettingsSummary } from "@/lib/audio-generation";
import { canvasThemes } from "@/lib/canvas-theme";
import { resolvedAudioSpeechProfile } from "@/lib/model-selection";
import { useActiveTheme } from "@/stores/canvas/use-canvas-theme-store";
import type { AiConfig } from "@/stores/use-config-store";
import { CanvasGenerationSettingsPopover, type CanvasSettingsPlacement } from "./canvas-generation-settings-portal";

export type CanvasAudioSettingKey =
    | "audioVoice"
    | "audioEmotion"
    | "audioFormat"
    | "audioSampleRate"
    | "audioSpeed"
    | "audioPitch"
    | "audioVolume"
    | "audioInstructions"
    | "audioRefText"
    | "audioLanguage";

type CanvasAudioSettingsPopoverProps = {
    config: AiConfig;
    onConfigChange: (key: CanvasAudioSettingKey, value: string) => void;
    buttonClassName?: string;
    placement?: CanvasSettingsPlacement;
    summaryOverride?: string;
    hasReferenceAudio?: boolean;
};

export function CanvasAudioSettingsPopover({
    config,
    onConfigChange,
    buttonClassName,
    placement = "topLeft",
    summaryOverride,
    hasReferenceAudio = false,
}: CanvasAudioSettingsPopoverProps) {
    const theme = canvasThemes[useActiveTheme()];
    const resolvedProfile = resolvedAudioSpeechProfile(config, config.model || config.audioModel);
    const summary = summaryOverride || audioSettingsSummary(config, resolvedProfile);

    return (
        <CanvasGenerationSettingsPopover summary={summary} theme={theme} placement={placement} buttonClassName={buttonClassName} triggerMaxWidth={buttonClassName ? 200 : 170}>
            <AudioSettingsPanel
                showTitle={false}
                config={config}
                onConfigChange={onConfigChange}
                theme={theme}
                hasReferenceAudio={hasReferenceAudio}
                className="space-y-3"
            />
        </CanvasGenerationSettingsPopover>
    );
}
