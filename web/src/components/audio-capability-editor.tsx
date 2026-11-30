import { InputNumber, Segmented, Select } from "antd";
import { Switch } from "@/components/ui/base/switch";
import type { AudioCapabilityConfig, ModelCapabilityConfig } from "@/lib/model-capabilities";
import { audioFormatOptions, audioVoiceOptions, minimaxSpeechVoiceOptions, seedAudioVoiceOptions } from "@/lib/audio-generation";

const DEFAULT_AUDIO_CAPABILITY: AudioCapabilityConfig = {
    operations: ["synthesize"],
    voices: audioVoiceOptions.map((item) => item.value),
    defaultVoice: "alloy",
    formats: ["mp3", "wav", "opus", "aac", "flac", "pcm"],
    defaultFormat: "mp3",
    speedMin: 0.25,
    speedMax: 4,
    supportsPitch: false,
    supportsVolume: false,
    supportsInstructions: true,
};

const ALL_SUGGESTED_VOICES = Array.from(
    new Map(
        [...audioVoiceOptions, ...minimaxSpeechVoiceOptions, ...seedAudioVoiceOptions].map((item) => [
            item.value,
            { label: `${item.label} (${item.value})`, value: item.value },
        ]),
    ).values(),
);

export function AudioCapabilityEditor({
    value,
    onChange,
    disabled = false,
}: {
    value?: ModelCapabilityConfig;
    onChange?: (value: ModelCapabilityConfig) => void;
    disabled?: boolean;
}) {
    const profile: AudioCapabilityConfig = {
        ...DEFAULT_AUDIO_CAPABILITY,
        ...(value?.audio || {}),
    };
    const isMusicOnly = Boolean(profile.operations?.includes("generate") && !profile.operations?.includes("synthesize"));

    const update = (patch: Partial<AudioCapabilityConfig>) => {
        onChange?.({
            version: 1,
            audio: {
                ...profile,
                ...patch,
            },
        });
    };

    const voices = profile.voices || [];
    const formats = profile.formats?.length ? profile.formats : ["mp3"];

    return (
        <div className="admin-capability-editor space-y-3 rounded-md bg-muted/10 p-3">
            <div className="admin-capability-editor-heading flex flex-wrap items-start justify-between gap-2">
                <div>
                    <div className="text-sm font-medium">音频能力参数</div>
                    <div className="mt-0.5 text-[var(--fs-tiny)] text-foreground/48">定义语音或音乐模型支持的音色、格式与语速范围</div>
                </div>
                <span className="text-[var(--fs-tiny)] text-foreground/40">当前模型独立生效</span>
            </div>

            <div className="space-y-2 rounded-lg bg-muted/10 p-3">
                <div className="text-xs font-semibold text-foreground/70">生成模式</div>
                <Segmented
                    block
                    disabled={disabled}
                    value={isMusicOnly ? "generate" : "synthesize"}
                    options={[
                        { label: "语音合成 (TTS)", value: "synthesize" },
                        { label: "音乐 / 音效生成", value: "generate" },
                    ]}
                    onChange={(mode) => {
                        if (mode === "generate") {
                            update({
                                operations: ["generate"],
                                voices: [],
                                defaultVoice: "",
                                formats: ["mp3"],
                                defaultFormat: "mp3",
                                speedMin: 1,
                                speedMax: 1,
                                supportsPitch: false,
                                supportsVolume: false,
                                supportsInstructions: false,
                            });
                        } else {
                            update({
                                operations: ["synthesize"],
                                voices: voices.length ? voices : DEFAULT_AUDIO_CAPABILITY.voices,
                                defaultVoice: profile.defaultVoice || "alloy",
                                speedMin: profile.speedMin || 0.25,
                                speedMax: Math.max(profile.speedMax || 4, 2),
                            });
                        }
                    }}
                />
            </div>

            {!isMusicOnly ? (
                <div className="space-y-3 rounded-lg bg-muted/10 p-3">
                    <div className="text-xs font-semibold text-foreground/70">音色与语速</div>
                    <div className="grid gap-3 sm:grid-cols-2">
                        <label className="block min-w-0">
                            <span className="mb-1 block text-[var(--fs-tiny)] text-foreground/48">可用音色</span>
                            <Select
                                mode="tags"
                                className="w-full"
                                disabled={disabled}
                                value={voices}
                                tokenSeparators={[","]}
                                placeholder="选择或输入服务商音色 ID"
                                options={ALL_SUGGESTED_VOICES}
                                onChange={(nextVoices) =>
                                    update({
                                        voices: nextVoices,
                                        defaultVoice: nextVoices.includes(profile.defaultVoice || "") ? profile.defaultVoice : nextVoices[0] || "",
                                    })
                                }
                            />
                        </label>
                        <label className="block min-w-0">
                            <span className="mb-1 block text-[var(--fs-tiny)] text-foreground/48">默认音色</span>
                            <Select
                                className="w-full"
                                disabled={disabled || !voices.length}
                                value={profile.defaultVoice || voices[0] || undefined}
                                options={voices.map((v) => ({ label: v, value: v }))}
                                onChange={(defaultVoice) => update({ defaultVoice })}
                            />
                        </label>
                        <label className="block min-w-0">
                            <span className="mb-1 block text-[var(--fs-tiny)] text-foreground/48">最低语速</span>
                            <InputNumber
                                className="w-full"
                                disabled={disabled}
                                min={0.1}
                                max={profile.speedMax || 4}
                                step={0.05}
                                value={profile.speedMin ?? 0.25}
                                onChange={(v) => update({ speedMin: v || 0.25 })}
                            />
                        </label>
                        <label className="block min-w-0">
                            <span className="mb-1 block text-[var(--fs-tiny)] text-foreground/48">最高语速</span>
                            <InputNumber
                                className="w-full"
                                disabled={disabled}
                                min={profile.speedMin || 0.25}
                                max={8}
                                step={0.05}
                                value={profile.speedMax ?? 4}
                                onChange={(v) => update({ speedMax: v || 4 })}
                            />
                        </label>
                    </div>
                </div>
            ) : null}

            <div className="space-y-3 rounded-lg bg-muted/10 p-3">
                <div className="text-xs font-semibold text-foreground/70">输出格式与附加控制</div>
                <div className="grid gap-3 sm:grid-cols-2">
                    <label className="block min-w-0">
                        <span className="mb-1 block text-[var(--fs-tiny)] text-foreground/48">支持格式</span>
                        <Select
                            mode="tags"
                            className="w-full"
                            disabled={disabled}
                            value={formats}
                            tokenSeparators={[","]}
                            options={audioFormatOptions.map((item) => ({ label: item.label, value: item.value }))}
                            onChange={(nextFormats) => {
                                const cleaned = nextFormats.map((item) => item.trim().toLowerCase()).filter(Boolean);
                                update({
                                    formats: cleaned,
                                    defaultFormat: cleaned.includes(profile.defaultFormat || "") ? profile.defaultFormat : cleaned[0] || "mp3",
                                });
                            }}
                        />
                    </label>
                    <label className="block min-w-0">
                        <span className="mb-1 block text-[var(--fs-tiny)] text-foreground/48">默认格式</span>
                        <Select
                            className="w-full"
                            disabled={disabled}
                            value={profile.defaultFormat || formats[0]}
                            options={formats.map((f) => ({ label: f.toUpperCase(), value: f }))}
                            onChange={(defaultFormat) => update({ defaultFormat })}
                        />
                    </label>
                </div>
                {!isMusicOnly ? (
                    <div className="grid gap-2 sm:grid-cols-3">
                        <ToggleCard label="声调调节" checked={Boolean(profile.supportsPitch)} disabled={disabled} onChange={(supportsPitch) => update({ supportsPitch })} />
                        <ToggleCard label="音量调节" checked={Boolean(profile.supportsVolume)} disabled={disabled} onChange={(supportsVolume) => update({ supportsVolume })} />
                        <ToggleCard label="声音指令" checked={Boolean(profile.supportsInstructions)} disabled={disabled} onChange={(supportsInstructions) => update({ supportsInstructions })} />
                    </div>
                ) : null}
            </div>
        </div>
    );
}

function ToggleCard({ label, checked, disabled, onChange }: { label: string; checked: boolean; disabled: boolean; onChange: (checked: boolean) => void }) {
    return (
        <div className="flex items-center justify-between gap-2 rounded-md border border-border/60 px-3 py-2">
            <span className="text-xs font-medium">{label}</span>
            <Switch size="sm" aria-label={label} disabled={disabled} checked={checked} onChange={onChange} />
        </div>
    );
}
