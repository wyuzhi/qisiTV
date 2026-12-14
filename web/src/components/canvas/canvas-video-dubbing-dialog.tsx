import { useEffect, useMemo, useState } from "react";
import { Button, Segmented, Select } from "antd";
import { Mic } from "lucide-react";

import { CanvasMediaToolModelField } from "@/components/canvas/canvas-media-tool-model-field";
import { GenerationCostBadge } from "@/components/generation/generation-cost-badge";
import { AppModal } from "@/components/ui/product/app-modal/app-modal";
import { audioPitchLabel, audioSampleRateLabel, audioVolumeLabel } from "@/lib/audio-generation";
import { canvasThemes } from "@/lib/canvas-theme";
import { mediaToolCostTarget } from "@/lib/generation-cost-estimate";
import { useRuntimeProtocolCatalogVersion } from "@/lib/model-protocols";
import {
    allowedFormatsFromCapability,
    allowedSampleRatesFromCapability,
    listDeclaredMediaTools,
} from "@/lib/seed-audio-tools";
import { useActiveTheme } from "@/stores/canvas/use-canvas-theme-store";
import { useEffectiveConfig } from "@/stores/use-config-store";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

export type VideoDubbingSubmitOptions = {
    modelOption: string;
    prompt: string;
    referenceAudioNodeIds: string[];
    outputFormat: string;
    sampleRate: string;
    speed: string;
    pitch: string;
    volume: string;
};

type CanvasVideoDubbingDialogProps = {
    node: CanvasNodeData;
    allNodes: CanvasNodeData[];
    open: boolean;
    onClose: () => void;
    onConfirm: (node: CanvasNodeData, options: VideoDubbingSubmitOptions) => Promise<void> | void;
};

export function CanvasVideoDubbingDialog({ node, allNodes, open, onClose, onConfirm }: CanvasVideoDubbingDialogProps) {
    const theme = canvasThemes[useActiveTheme()];
    const config = useEffectiveConfig();
    const protocolCatalogVersion = useRuntimeProtocolCatalogVersion();
    const tools = useMemo(
        () => listDeclaredMediaTools(config, "audio", "video_dubbing"),
        [config, protocolCatalogVersion],
    );
    const [selectedModelOption, setSelectedModelOption] = useState("");
    const tool = useMemo(
        () => tools.find((item) => item.modelOption === selectedModelOption) || tools[0] || null,
        [selectedModelOption, tools],
    );
    const formats = useMemo(() => allowedFormatsFromCapability(tool?.capability), [tool?.capability]);
    const sampleRates = useMemo(() => allowedSampleRatesFromCapability(tool?.capability), [tool?.capability]);
    const maxPromptChars = tool?.capability.promptMaxChars || 10000;

    const readyAudioNodes = useMemo(
        () => allNodes.filter((n) => n.type === CanvasNodeType.Audio && Boolean(n.metadata?.storageKey || n.metadata?.content)),
        [allNodes],
    );

    const [prompt, setPrompt] = useState("");
    const [refAudioIds, setRefAudioIds] = useState<string[]>([]);
    const [outputFormat, setOutputFormat] = useState("mp3");
    const [sampleRate, setSampleRate] = useState("44100");
    const [speed, setSpeed] = useState("1");
    const [pitch, setPitch] = useState("0");
    const [volume, setVolume] = useState("1");
    const [submitting, setSubmitting] = useState(false);

    useEffect(() => {
        if (!open) return;
        const initialTool = tools[0] || null;
        const initialFormats = allowedFormatsFromCapability(initialTool?.capability);
        const initialRates = allowedSampleRatesFromCapability(initialTool?.capability);
        setSelectedModelOption(initialTool?.modelOption || "");
        setPrompt("");
        setRefAudioIds([]);
        setOutputFormat(initialFormats[0]?.value || "mp3");
        setSampleRate(initialRates.includes(44100) ? "44100" : String(initialRates[initialRates.length - 1] || 44100));
        setSpeed("1");
        setPitch("0");
        setVolume("1");
        setSubmitting(false);
    }, [open, node.id]);

    useEffect(() => {
        if (!open || !tool) return;
        if (!formats.some((item) => item.value === outputFormat)) {
            setOutputFormat(formats[0]?.value || "mp3");
        }
        if (outputFormat !== "ogg_opus" && !sampleRates.some((item) => String(item) === sampleRate)) {
            setSampleRate(sampleRates.includes(44100) ? "44100" : String(sampleRates[sampleRates.length - 1] || 44100));
        }
    }, [formats, open, outputFormat, sampleRate, sampleRates, tool]);

    const effectiveSampleRate = outputFormat === "ogg_opus" ? "48000" : sampleRate;
    const canSubmit = Boolean(tool && prompt.trim().length > 0 && !submitting);
    const costTarget = useMemo(
        () => mediaToolCostTarget({ modelKey: open && tool?.isManagedBeefTV ? tool.modelOption : undefined, kind: "audio", durationMs: node.metadata?.durationMs }),
        [node.metadata?.durationMs, open, tool?.isManagedBeefTV, tool?.modelOption],
    );

    const handleSubmit = async () => {
        if (!tool || !prompt.trim() || submitting) return;
        setSubmitting(true);
        try {
            await onConfirm(node, {
                modelOption: tool.modelOption,
                prompt: prompt.trim(),
                referenceAudioNodeIds: refAudioIds.slice(0, 6),
                outputFormat,
                sampleRate: effectiveSampleRate,
                speed,
                pitch,
                volume,
            });
            onClose();
        } finally {
            setSubmitting(false);
        }
    };

    return (
        <AppModal
            open={open}
            onCancel={() => {
                if (!submitting) onClose();
            }}
            title={
                <span className="inline-flex items-center gap-2">
                    <Mic className="size-4" />
                    <span>视频配音</span>
                </span>
            }
            width={560}
            footer={
                <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                        <GenerationCostBadge target={costTarget} className="text-xs font-medium" style={{ color: theme.node.muted }} />
                    </div>
                    <div className="flex items-center gap-2">
                        <Button onClick={onClose} disabled={submitting}>取消</Button>
                        <Button type="primary" loading={submitting} disabled={!canSubmit} onClick={() => void handleSubmit()}>
                            开始配音
                        </Button>
                    </div>
                </div>
            }
        >
            <div className="space-y-4">
                <div className="space-y-1">
                    <p className="text-xs leading-relaxed" style={{ color: theme.node.muted }}>
                        结合视频画面节奏生成口型同步对白、音色与情绪配音，生成独立音频节点
                    </p>
                    <p className="text-[11px] leading-relaxed" style={{ color: theme.node.muted }}>
                        提示：原视频若有强动作音效容易盖过人声，建议先用「声音分离」拆出背景音，或在时间线单独叠加配音轨。
                    </p>
                </div>
                <CanvasMediaToolModelField
                    tools={tools}
                    selectedModelOption={tool?.modelOption || ""}
                    onSelectModelOption={setSelectedModelOption}
                    toolLabel="视频配音"
                    theme={theme}
                />

                <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs">
                        <span className="font-medium">台词与声音指令（必填）</span>
                        <span style={{ color: theme.node.muted }}>{prompt.length} / {maxPromptChars}</span>
                    </div>
                    <textarea
                        data-canvas-keyboard-scope
                        rows={4}
                        maxLength={maxPromptChars}
                        value={prompt}
                        onChange={(e) => setPrompt(e.target.value)}
                        onKeyDown={(e) => e.stopPropagation()}
                        placeholder="写明完整台词及说话人音色、情绪、语速与氛围；如有多个参考音频，请在指令中说明各自对应角色"
                        className="thin-scrollbar w-full resize-none rounded-[var(--r-md)] border bg-transparent px-3 py-2 text-sm leading-5 outline-none"
                        style={{ borderColor: theme.node.stroke, color: theme.node.text }}
                    />
                </div>

                <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs">
                        <span className="font-medium">参考音色音频（可选，最多 6 个画布音频节点）</span>
                        <span style={{ color: theme.node.muted }}>{refAudioIds.length} / 6</span>
                    </div>
                    <Select
                        mode="multiple"
                        maxCount={6}
                        allowClear
                        className="w-full"
                        placeholder={readyAudioNodes.length ? "选择画布中的音频节点作为参考音色" : "画布暂无可用音频节点（不选则按指令自动设计音色）"}
                        disabled={!readyAudioNodes.length}
                        value={refAudioIds}
                        onChange={(values) => setRefAudioIds(values.slice(0, 6))}
                        options={readyAudioNodes.map((audioNode) => ({
                            value: audioNode.id,
                            label: audioNode.title || "音频节点",
                        }))}
                    />
                </div>

                <div className="grid gap-3 sm:grid-cols-3">
                    <div className="space-y-1">
                        <div className="flex items-center justify-between text-xs">
                            <span style={{ color: theme.node.muted }}>语速</span>
                            <span className="tabular-nums">{speed}x</span>
                        </div>
                        <input aria-label="语速" type="range" min={0.5} max={2} step={0.05} className="w-full accent-current" value={speed} onChange={(e) => setSpeed(e.target.value)} />
                    </div>
                    <div className="space-y-1">
                        <div className="flex items-center justify-between text-xs">
                            <span style={{ color: theme.node.muted }}>声调</span>
                            <span className="tabular-nums">{audioPitchLabel(pitch)}</span>
                        </div>
                        <input aria-label="声调" type="range" min={-12} max={12} step={1} className="w-full accent-current" value={pitch} onChange={(e) => setPitch(e.target.value)} />
                    </div>
                    <div className="space-y-1">
                        <div className="flex items-center justify-between text-xs">
                            <span style={{ color: theme.node.muted }}>音量</span>
                            <span className="tabular-nums">{audioVolumeLabel(volume)}</span>
                        </div>
                        <input aria-label="音量" type="range" min={0.5} max={2} step={0.05} className="w-full accent-current" value={volume} onChange={(e) => setVolume(e.target.value)} />
                    </div>
                </div>

                <div className="grid gap-3 sm:grid-cols-[1.35fr_1fr]">
                    <div className="space-y-1.5">
                        <div className="text-xs font-medium">输出格式</div>
                        <Segmented
                            block
                            value={outputFormat}
                            options={formats.map((f) => ({ label: f.label, value: f.value }))}
                            onChange={(val) => {
                                const next = String(val);
                                setOutputFormat(next);
                                if (next === "ogg_opus") setSampleRate("48000");
                            }}
                        />
                    </div>
                    <div className="space-y-1.5">
                        <div className="flex items-center justify-between text-xs">
                            <span className="font-medium">采样率</span>
                            {outputFormat === "ogg_opus" ? <span style={{ color: theme.node.muted }}>固定 48 kHz</span> : null}
                        </div>
                        <Select
                            className="w-full"
                            disabled={outputFormat === "ogg_opus"}
                            value={effectiveSampleRate}
                            onChange={(val) => setSampleRate(String(val))}
                            options={sampleRates.map((sr) => ({ value: String(sr), label: audioSampleRateLabel(sr) }))}
                        />
                    </div>
                </div>
            </div>
        </AppModal>
    );
}
