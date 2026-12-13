import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { Square, Volume2 } from "lucide-react";

import { GenerationSettingsOption } from "@/components/generation/generation-settings-option";
import "./image-size-picker.css";
import { ImageSettingsTheme } from "@/components/image-settings-panel";
import { audioPitchLabel, audioSampleRateLabel, audioSpeedLabel, audioVolumeLabel, normalizeAudioFormatValue, normalizeAudioPitchValue, normalizeAudioSampleRateValue, normalizeAudioSpeedValue, normalizeAudioVolumeValue, normalizeAudioVoiceValue } from "@/lib/audio-generation";
import type { CanvasTheme } from "@/lib/canvas-theme";
import { resolvedAudioSpeechProfile } from "@/lib/model-selection";
import { getPlayingAudioVoiceId, isPlayableVoicePreviewUrl, previewAudioVoice, stopAudioVoicePreview } from "@/lib/voice-preview-player";
import type { AiConfig } from "@/stores/use-config-store";

export { resolvedAudioSpeechProfile };

type AudioSettingKey = "audioVoice" | "audioFormat" | "audioSampleRate" | "audioSpeed" | "audioPitch" | "audioVolume" | "audioInstructions";

type AudioSettingsPanelProps = {
    config: AiConfig;
    onConfigChange: (key: AudioSettingKey, value: string) => void;
    theme: CanvasTheme;
    showTitle?: boolean;
    className?: string;
};

export function AudioSettingsPanel({ config, onConfigChange, theme, showTitle = true, className = "w-[var(--panel-width-compact)] space-y-3 rounded-2xl px-1 py-0.5" }: AudioSettingsPanelProps) {
    const model = config.model || config.audioModel;
    const profile = resolvedAudioSpeechProfile(config, model);
    const voice = normalizeAudioVoiceValue(config.audioVoice, model, profile);
    const format = normalizeAudioFormatValue(config.audioFormat, model, profile);
    const sampleRate = normalizeAudioSampleRateValue(config.audioSampleRate, format, profile);
    const speed = normalizeAudioSpeedValue(config.audioSpeed, model, profile);
    const pitch = normalizeAudioPitchValue(config.audioPitch, profile);
    const volume = normalizeAudioVolumeValue(config.audioVolume, profile);
    const sampleRates = profile.showSampleRate ? profile.sampleRateOptions ?? [] : [];
    const customVoice = voice && !profile.voices.some((item) => item.value === voice) ? voice : "";
    const [playingVoice, setPlayingVoice] = useState<string | null>(() => getPlayingAudioVoiceId());
    const [previewError, setPreviewError] = useState("");

    useEffect(() => () => stopAudioVoicePreview(), []);
    useEffect(() => {
        const active = getPlayingAudioVoiceId();
        if (active && active !== voice) {
            stopAudioVoicePreview();
            setPlayingVoice(null);
        }
        setPreviewError("");
    }, [voice]);
    const currentVoicePreviewUrl = profile.voices.find((item) => item.value === voice)?.previewUrl?.trim() || "";
    const canPreviewCurrentVoice = Boolean(voice && isPlayableVoicePreviewUrl(currentVoicePreviewUrl));
    const isPreviewingCurrentVoice = Boolean(voice && playingVoice === voice);
    const customSpeed = profile.speedOptions.includes(speed) ? "" : speed;
    const commitSpeed = (input: HTMLInputElement) => {
        const next = normalizeAudioSpeedValue(input.value || speed, model, profile);
        input.value = profile.speedOptions.includes(next) ? "" : next;
        if (next !== speed) onConfigChange("audioSpeed", next);
    };

    return (
        <ImageSettingsTheme theme={theme}>
            <div className={`generation-settings-typography ${className}`} style={{ color: theme.node.text, "--image-hover": theme.toolbar.itemHover, "--image-active": theme.toolbar.activeBg } as CSSProperties} onMouseDown={(event) => event.stopPropagation()}>
                {showTitle ? <div className="text-base font-semibold">音频设置</div> : null}
                {profile.showVoice ? (
                    <SettingGroup
                        title="音色"
                        color={theme.node.muted}
                        action={
                            canPreviewCurrentVoice ? (
                                <button
                                    type="button"
                                    aria-label={isPreviewingCurrentVoice ? "停止试听" : "试听当前音色"}
                                    aria-pressed={isPreviewingCurrentVoice}
                                    className="image-control-pill inline-flex shrink-0 items-center gap-1"
                                    style={{ background: isPreviewingCurrentVoice ? theme.toolbar.activeBg : theme.toolbar.itemHover, color: theme.node.text }}
                                    onClick={() => {
                                        setPreviewError("");
                                        void previewAudioVoice(voice, currentVoicePreviewUrl, setPlayingVoice, {
                                            speed: Number(speed) || 1,
                                            onError: (msg) => setPreviewError(msg),
                                        });
                                    }}
                                >
                                    {isPreviewingCurrentVoice ? <Square className="size-3" aria-hidden /> : <Volume2 className="size-3" aria-hidden />}
                                    <span>{isPreviewingCurrentVoice ? "停止试听" : "试听"}</span>
                                </button>
                            ) : undefined
                        }
                    >
                        {previewError ? (
                            <div className="image-size-error text-xs" role="alert">
                                {previewError}
                            </div>
                        ) : null}
                        {customVoice ? (
                            <div className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5" style={{ background: theme.toolbar.activeBg }}>
                                <span className="shrink-0" style={{ color: theme.node.muted }}>当前音色</span>
                                <span className="truncate" title={customVoice}>{customVoice}</span>
                            </div>
                        ) : null}
                        <div className="grid grid-cols-3 gap-1.5">
                            {profile.voices.map((item) => (
                                <GenerationSettingsOption
                                    key={item.value}
                                    selected={voice === item.value}
                                    theme={theme}
                                    title={item.label}
                                    onClick={() => {
                                        setPreviewError("");
                                        if (item.value !== voice && isPreviewingCurrentVoice) stopAudioVoicePreview();
                                        onConfigChange("audioVoice", item.value);
                                    }}
                                >
                                    <span className="block truncate">{item.label}</span>
                                </GenerationSettingsOption>
                            ))}
                        </div>
                    </SettingGroup>
                ) : null}
                {profile.showSpeed ? (
                    <SettingGroup title="语速" color={theme.node.muted}>
                        <div className="grid grid-cols-4 gap-1.5">
                            {profile.speedOptions.map((value) => (
                                <GenerationSettingsOption key={value} selected={speed === value} theme={theme} onClick={() => onConfigChange("audioSpeed", value)}>
                                    {audioSpeedLabel(value, model, profile)}
                                </GenerationSettingsOption>
                            ))}
                            <label className="flex h-8 min-w-0 overflow-hidden rounded-md" style={{ background: theme.toolbar.itemHover }}>
                                <input
                                    key={speed}
                                    data-canvas-keyboard-scope
                                    aria-label="自定义语速"
                                    type="number"
                                    min={profile.speedMin}
                                    max={profile.speedMax}
                                    step={0.05}
                                    placeholder="输入"
                                    defaultValue={customSpeed}
                                    className="min-w-0 flex-1 bg-transparent px-2 text-center tabular-nums outline-none placeholder:text-current placeholder:opacity-55 [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                                    onKeyDown={(event) => {
                                        event.stopPropagation();
                                        if (event.key !== "Enter") return;
                                        event.preventDefault();
                                        event.currentTarget.blur();
                                    }}
                                    onBlur={(event) => commitSpeed(event.currentTarget)}
                                />
                            </label>
                        </div>
                    </SettingGroup>
                ) : null}
                {profile.showPitch || profile.showVolume ? (
                    <SettingGroup title="声音调节" color={theme.node.muted}>
                        <div className="media-output-options">
                            {profile.showPitch ? (
                                <AudioAdjustment label="声调" displayValue={audioPitchLabel(pitch, profile)} value={pitch} min={profile.pitchMin ?? -12} max={profile.pitchMax ?? 12} step={1} theme={theme} onChange={(value) => onConfigChange("audioPitch", value)} />
                            ) : null}
                            {profile.showVolume ? (
                                <AudioAdjustment label="音量" displayValue={audioVolumeLabel(volume, profile)} value={volume} min={profile.volumeMin ?? 0.5} max={profile.volumeMax ?? 2} step={0.05} theme={theme} onChange={(value) => onConfigChange("audioVolume", value)} />
                            ) : null}
                        </div>
                    </SettingGroup>
                ) : null}
                {profile.showInstructions ? (
                    <SettingGroup title="声音指令" color={theme.node.muted}>
                        <textarea
                            data-canvas-keyboard-scope
                            aria-label="声音指令"
                            value={config.audioInstructions || ""}
                            placeholder="例如：温柔、自然，适合旁白。"
                            className="thin-scrollbar block h-14 w-full resize-y rounded-md px-2.5 py-2 leading-normal focus-visible:outline focus-visible:outline-1"
                            style={{ background: theme.toolbar.itemHover, color: theme.node.text, outlineColor: theme.node.muted }}
                            onKeyDown={(event) => event.stopPropagation()}
                            onChange={(event) => onConfigChange("audioInstructions", event.target.value)}
                        />
                    </SettingGroup>
                ) : null}
                {sampleRates.length ? (
                    <SettingGroup title="采样率" color={theme.node.muted}
                        action={format === "ogg_opus" ? <span className="image-size-dims-badge" style={{ color: theme.node.muted }}>OGG Opus 固定 48 kHz</span> : undefined}
                    >
                        <div className="grid grid-cols-3 gap-1.5">
                            {sampleRates.map((rate) => (
                                <GenerationSettingsOption
                                    key={rate}
                                    selected={sampleRate === String(rate)}
                                    disabled={format === "ogg_opus" && rate !== 48000}
                                    theme={theme}
                                    onClick={() => onConfigChange("audioSampleRate", String(rate))}
                                >
                                    {audioSampleRateLabel(rate)}
                                </GenerationSettingsOption>
                            ))}
                        </div>
                    </SettingGroup>
                ) : null}
                <div className="image-setting-inline">
                    <span className="shrink-0 leading-4" style={{ color: theme.node.muted }}>音频格式</span>
                    {profile.formats.length > 1 ? (
                        <div className="image-control-pills" role="group" aria-label="音频格式">
                            {profile.formats.map((item) => (
                                <button key={item.value} type="button" className="image-control-pill" aria-pressed={format === item.value} onClick={() => {
                                    onConfigChange("audioFormat", item.value);
                                    if (item.value === "ogg_opus" && profile.showSampleRate) onConfigChange("audioSampleRate", "48000");
                                }}>
                                    {item.label}
                                </button>
                            ))}
                        </div>
                    ) : (
                        <span className="image-size-hint">{profile.formats[0]?.label}</span>
                    )}
                </div>
            </div>
        </ImageSettingsTheme>
    );
}

function AudioAdjustment({ label, displayValue, value, min, max, step, theme, onChange }: {
    label: string;
    displayValue: string;
    value: string;
    min: number;
    max: number;
    step: number;
    theme: CanvasTheme;
    onChange: (value: string) => void;
}) {
    return (
        <label className="grid min-w-0 gap-1 rounded-md px-2 py-1" style={{ background: theme.toolbar.itemHover }}>
            <span className="flex items-center justify-between gap-2">
                <span>{label}</span>
                <span className="tabular-nums">{displayValue}</span>
            </span>
            <input aria-label={label} type="range" min={min} max={max} step={step} value={value} aria-valuetext={displayValue} className="video-duration-range m-0 block w-full cursor-pointer"
                style={{
                    "--video-duration-fill": `${(Number(value) - min) / Math.max(max - min, step) * 100}%`,
                    "--video-duration-track": theme.toolbar.itemHover,
                    "--video-duration-progress": theme.toolbar.activeBg,
                    "--video-duration-thumb": theme.node.text,
                } as CSSProperties} onChange={(event) => onChange(event.target.value)} />
        </label>
    );
}

function SettingGroup({ title, color, action, children }: { title: string; color: string; action?: ReactNode; children: ReactNode }) {
    return (
        <div className="space-y-1.5" role="group" aria-label={title}>
            <div className="flex min-w-0 items-center justify-between gap-2">
                <div className="leading-4" style={{ color }}>{title}</div>
                {action}
            </div>
            {children}
        </div>
    );
}
