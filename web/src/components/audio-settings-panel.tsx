import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { ChevronDown, Mic, Square, Volume2 } from "lucide-react";

import { GenerationSettingsOption } from "@/components/generation/generation-settings-option";
import "./image-size-picker.css";
import { ImageSettingsTheme } from "@/components/image-settings-panel";
import {
    audioFormatLabel,
    audioPitchLabel,
    audioSampleRateLabel,
    audioSpeedLabel,
    audioVolumeLabel,
    normalizeAudioEmotionValue,
    normalizeAudioFormatValue,
    normalizeAudioLanguageValue,
    normalizeAudioPitchValue,
    normalizeAudioSampleRateValue,
    normalizeAudioSpeedValue,
    normalizeAudioVoiceValue,
    normalizeAudioVolumeValue,
    volumeSliderToValue,
    volumeValueToSlider,
} from "@/lib/audio-generation";
import type { CanvasTheme } from "@/lib/canvas-theme";
import { resolvedAudioSpeechProfile } from "@/lib/model-selection";
import { getPlayingAudioVoiceId, isPlayableVoicePreviewUrl, previewAudioVoice, stopAudioVoicePreview } from "@/lib/voice-preview-player";
import type { AiConfig } from "@/stores/use-config-store";

export { resolvedAudioSpeechProfile };

type AudioSettingKey =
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

const FALLBACK_AUDIO_LANGUAGE_OPTIONS: Array<{ value: string; label: string }> = [
    { value: "Chinese", label: "中文" },
    { value: "English", label: "英语" },
    { value: "Japanese", label: "日语" },
    { value: "Korean", label: "韩语" },
    { value: "German", label: "德语" },
    { value: "French", label: "法语" },
    { value: "Russian", label: "俄语" },
    { value: "Portuguese", label: "葡萄牙语" },
    { value: "Spanish", label: "西班牙语" },
    { value: "Italian", label: "意大利语" },
];

type AudioSettingsPanelProps = {
    config: AiConfig;
    onConfigChange: (key: AudioSettingKey, value: string) => void;
    theme: CanvasTheme;
    showTitle?: boolean;
    hasReferenceAudio?: boolean;
    className?: string;
};

export function AudioSettingsPanel({
    config,
    onConfigChange,
    theme,
    showTitle = true,
    hasReferenceAudio = false,
    className = "w-[var(--panel-width-compact)] space-y-3 rounded-2xl px-1 py-0.5",
}: AudioSettingsPanelProps) {
    const model = config.model || config.audioModel;
    const profile = resolvedAudioSpeechProfile(config, model);
    const voice = normalizeAudioVoiceValue(config.audioVoice, model, profile);
    const emotion = normalizeAudioEmotionValue(config.audioEmotion, profile);
    const format = normalizeAudioFormatValue(config.audioFormat, model, profile);
    const sampleRate = normalizeAudioSampleRateValue(config.audioSampleRate, format, profile);
    const speed = normalizeAudioSpeedValue(config.audioSpeed, model, profile);
    const pitch = normalizeAudioPitchValue(config.audioPitch, profile);
    const volume = normalizeAudioVolumeValue(config.audioVolume, profile);
    const refText = config.audioRefText || "";
    const languageOptions: Array<{ value: string; label: string }> = [
        { value: "", label: "自动" },
        ...(profile.languages?.length ? profile.languages : FALLBACK_AUDIO_LANGUAGE_OPTIONS),
    ];
    const language = normalizeAudioLanguageValue(config.audioLanguage, profile);
    const sampleRates = profile.showSampleRate ? profile.sampleRateOptions ?? [] : [];
    const customVoice = voice && !profile.voices.some((item) => item.value === voice) ? voice : "";
    const [playingVoice, setPlayingVoice] = useState<string | null>(() => getPlayingAudioVoiceId());
    const [previewError, setPreviewError] = useState("");
    const [advancedOpen, setAdvancedOpen] = useState(false);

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

    const hasAdvancedControls = Boolean(
        profile.formats.length > 1 ||
            sampleRates.length > 0 ||
            profile.showRefText ||
            profile.showLanguage,
    );
    const advancedSummaryParts: string[] = [];
    if (profile.formats.length > 0) {
        advancedSummaryParts.push(audioFormatLabel(format, model, profile));
    }
    if (sampleRates.length > 0 && sampleRate) {
        advancedSummaryParts.push(audioSampleRateLabel(sampleRate));
    }
    if (profile.showLanguage && language) {
        advancedSummaryParts.push(languageOptions.find((item) => item.value === language)?.label || language);
    }
    if (profile.showRefText && refText.trim()) {
        advancedSummaryParts.push("已填原文");
    }
    const advancedSummary = advancedSummaryParts.join(" · ");

    const volumeMin = profile.volumeMin ?? 0.5;
    const volumeMax = profile.volumeMax ?? 2;
    const volumeSliderPos = volumeValueToSlider(Number(volume), volumeMin, volumeMax);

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
                                        if (isPreviewingCurrentVoice) {
                                            stopAudioVoicePreview();
                                            setPlayingVoice(null);
                                            return;
                                        }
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
                        {hasReferenceAudio && profile.supportsAutoVoice ? (
                            <div
                                className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5"
                                style={{ background: theme.toolbar.activeBg, color: theme.node.text }}
                            >
                                <span className="inline-flex min-w-0 items-center gap-1.5">
                                    <Mic className="size-3 shrink-0" aria-hidden />
                                    <span
                                        className="truncate"
                                        title={voice === "auto" ? "已连入参考音频，将自动克隆其音色" : "已连入参考音频，生成时优先克隆"}
                                    >
                                        {voice === "auto" ? "已连入参考音频，将自动克隆其音色" : "已连入参考音频，生成时优先克隆"}
                                    </span>
                                </span>
                                {voice !== "auto" ? (
                                    <button
                                        type="button"
                                        className="image-control-pill shrink-0"
                                        style={{ background: theme.toolbar.itemHover, color: theme.node.text }}
                                        onClick={() => onConfigChange("audioVoice", "auto")}
                                    >
                                        切回克隆
                                    </button>
                                ) : null}
                            </div>
                        ) : null}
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
                {profile.showEmotion && profile.emotions?.length ? (
                    <SettingGroup title="情绪" color={theme.node.muted}>
                        <div className="grid grid-cols-5 gap-1.5">
                            <GenerationSettingsOption
                                selected={!emotion}
                                theme={theme}
                                onClick={() => onConfigChange("audioEmotion", "")}
                            >
                                自动
                            </GenerationSettingsOption>
                            {profile.emotions.map((item) => (
                                <GenerationSettingsOption
                                    key={item.value}
                                    selected={emotion === item.value}
                                    theme={theme}
                                    title={item.label}
                                    onClick={() => onConfigChange("audioEmotion", item.value)}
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
                                <AudioAdjustment
                                    label="声调"
                                    displayValue={audioPitchLabel(pitch, profile)}
                                    sliderValue={Number(pitch)}
                                    sliderMin={profile.pitchMin ?? -12}
                                    sliderMax={profile.pitchMax ?? 12}
                                    step={1}
                                    theme={theme}
                                    canReset={Number(pitch) !== 0}
                                    onReset={() => onConfigChange("audioPitch", "0")}
                                    onChange={(raw) => onConfigChange("audioPitch", String(Math.round(raw)))}
                                />
                            ) : null}
                            {profile.showVolume ? (
                                <AudioAdjustment
                                    label="音量"
                                    displayValue={audioVolumeLabel(volume, profile)}
                                    sliderValue={volumeSliderPos}
                                    sliderMin={0}
                                    sliderMax={100}
                                    step={1}
                                    theme={theme}
                                    canReset={Number(volume) !== 1}
                                    onReset={() => onConfigChange("audioVolume", "1")}
                                    onChange={(pos) => onConfigChange("audioVolume", volumeSliderToValue(pos, volumeMin, volumeMax))}
                                />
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
                {hasAdvancedControls ? (
                    <div className="image-advanced-disclosure">
                        <button
                            type="button"
                            className="image-advanced-toggle"
                            aria-expanded={advancedOpen}
                            onClick={() => setAdvancedOpen((prev) => !prev)}
                        >
                            <span>高级输出</span>
                            <span className="inline-flex min-w-0 items-center gap-1.5">
                                {advancedSummary ? <span className="image-advanced-summary">{advancedSummary}</span> : null}
                                <ChevronDown className={`size-3.5 transition-transform duration-150 ${advancedOpen ? "rotate-180" : ""}`} aria-hidden />
                            </span>
                        </button>
                        {advancedOpen ? (
                            <div className="image-advanced-body space-y-2.5">
                                {profile.showLanguage ? (
                                    <SettingGroup title="目标语种" color={theme.node.muted}>
                                        <div className="grid grid-cols-3 gap-1.5">
                                            {languageOptions.map((item) => (
                                                <GenerationSettingsOption
                                                    key={item.value || "auto"}
                                                    selected={language === item.value}
                                                    theme={theme}
                                                    title={item.label}
                                                    onClick={() => onConfigChange("audioLanguage", item.value)}
                                                >
                                                    <span className="block truncate">{item.label}</span>
                                                </GenerationSettingsOption>
                                            ))}
                                        </div>
                                    </SettingGroup>
                                ) : null}
                                {profile.showRefText ? (
                                    <SettingGroup
                                        title="克隆参考原文（可选）"
                                        color={theme.node.muted}
                                        action={
                                            refText.length > 0 ? (
                                                <span className="image-size-dims-badge tabular-nums" style={{ color: theme.node.muted }}>
                                                    {refText.length}/500
                                                </span>
                                            ) : undefined
                                        }
                                    >
                                        <textarea
                                            data-canvas-keyboard-scope
                                            aria-label="克隆参考音频原文"
                                            maxLength={500}
                                            value={refText}
                                            placeholder="连入参考音频时可选填写对应原文，有助于提升克隆还原度"
                                            className="thin-scrollbar block h-12 w-full resize-y rounded-md px-2.5 py-1.5 leading-normal focus-visible:outline focus-visible:outline-1"
                                            style={{ background: theme.toolbar.itemHover, color: theme.node.text, outlineColor: theme.node.muted }}
                                            onKeyDown={(event) => event.stopPropagation()}
                                            onChange={(event) => onConfigChange("audioRefText", event.target.value)}
                                        />
                                    </SettingGroup>
                                ) : null}
                                {sampleRates.length ? (
                                    <SettingGroup
                                        title="采样率"
                                        color={theme.node.muted}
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
                                                <button
                                                    key={item.value}
                                                    type="button"
                                                    className="image-control-pill"
                                                    aria-pressed={format === item.value}
                                                    onClick={() => {
                                                        onConfigChange("audioFormat", item.value);
                                                        if (item.value === "ogg_opus" && profile.showSampleRate) onConfigChange("audioSampleRate", "48000");
                                                    }}
                                                >
                                                    {item.label}
                                                </button>
                                            ))}
                                        </div>
                                    ) : (
                                        <span className="image-size-hint">{profile.formats[0]?.label}</span>
                                    )}
                                </div>
                            </div>
                        ) : null}
                    </div>
                ) : profile.formats.length > 0 ? (
                    <div className="image-setting-inline">
                        <span className="shrink-0 leading-4" style={{ color: theme.node.muted }}>输出格式</span>
                        <span className="image-size-hint">{profile.formats[0]?.label}</span>
                    </div>
                ) : null}
            </div>
        </ImageSettingsTheme>
    );
}

function AudioAdjustment({
    label,
    displayValue,
    sliderValue,
    sliderMin,
    sliderMax,
    step,
    theme,
    canReset,
    onReset,
    onChange,
}: {
    label: string;
    displayValue: string;
    sliderValue: number;
    sliderMin: number;
    sliderMax: number;
    step: number;
    theme: CanvasTheme;
    canReset?: boolean;
    onReset?: () => void;
    onChange: (value: number) => void;
}) {
    const fillPercent = ((sliderValue - sliderMin) / Math.max(sliderMax - sliderMin, step)) * 100;
    return (
        <div className="grid min-w-0 gap-1 rounded-md px-2 py-1" style={{ background: theme.toolbar.itemHover }}>
            <span className="flex items-center justify-between gap-2">
                <span>{label}</span>
                {canReset && onReset ? (
                    <button
                        type="button"
                        title={`重置${label}`}
                        className="cursor-pointer border-0 bg-transparent p-0 tabular-nums text-inherit underline-offset-2 hover:underline"
                        onClick={onReset}
                    >
                        {displayValue}
                    </button>
                ) : (
                    <span className="tabular-nums">{displayValue}</span>
                )}
            </span>
            <input
                aria-label={label}
                type="range"
                min={sliderMin}
                max={sliderMax}
                step={step}
                value={sliderValue}
                aria-valuetext={displayValue}
                className="video-duration-range m-0 block w-full cursor-pointer"
                style={{
                    "--video-duration-fill": `${Math.max(0, Math.min(100, fillPercent))}%`,
                    "--video-duration-track": theme.toolbar.itemHover,
                    "--video-duration-progress": theme.toolbar.activeBg,
                    "--video-duration-thumb": theme.node.text,
                } as CSSProperties}
                onChange={(event) => onChange(Number(event.target.value))}
            />
        </div>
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
