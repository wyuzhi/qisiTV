import { useEffect, useMemo, useState } from "react";
import { Button, Segmented } from "antd";
import { AudioLines } from "lucide-react";

import { GenerationCostBadge } from "@/components/generation/generation-cost-badge";
import { AppModal } from "@/components/ui/product/app-modal/app-modal";
import { audioSampleRateLabel } from "@/lib/audio-generation";
import { canvasThemes } from "@/lib/canvas-theme";
import { mediaToolCostTarget } from "@/lib/generation-cost-estimate";
import {
    allowedFormatsFromCapability,
    allowedSampleRatesFromCapability,
    findDeclaredMediaTool,
} from "@/lib/seed-audio-tools";
import { useActiveTheme } from "@/stores/canvas/use-canvas-theme-store";
import { useEffectiveConfig } from "@/stores/use-config-store";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

export type AudioStemSeparationSubmitOptions = {
    modelOption: string;
    prompt: string;
    outputFormat: string;
    sampleRate: string;
};

type CanvasAudioStemSeparationDialogProps = {
    node: CanvasNodeData;
    open: boolean;
    onClose: () => void;
    onConfirm: (node: CanvasNodeData, options: AudioStemSeparationSubmitOptions) => Promise<void> | void;
};

export function CanvasAudioStemSeparationDialog({ node, open, onClose, onConfirm }: CanvasAudioStemSeparationDialogProps) {
    const theme = canvasThemes[useActiveTheme()];
    const config = useEffectiveConfig();
    const tool = findDeclaredMediaTool(config, "audio", "stem_separation");
    const formats = allowedFormatsFromCapability(tool?.capability);
    const sampleRates = allowedSampleRatesFromCapability(tool?.capability);
    const maxPromptChars = tool?.capability.promptMaxChars || 10000;

    const [prompt, setPrompt] = useState("");
    const [outputFormat, setOutputFormat] = useState("mp3");
    const [sampleRate, setSampleRate] = useState("44100");
    const [submitting, setSubmitting] = useState(false);

    useEffect(() => {
        if (!open) return;
        setPrompt("");
        setOutputFormat(formats[0]?.value || "mp3");
        setSampleRate("44100");
        setSubmitting(false);
    }, [open, node.id]);

    const effectiveSampleRate = outputFormat === "ogg_opus" ? "48000" : sampleRate;
    const costTarget = useMemo(
        () => mediaToolCostTarget({ modelKey: open ? tool?.modelOption : undefined, kind: "audio", durationMs: node.metadata?.durationMs }),
        [node.metadata?.durationMs, open, tool?.modelOption],
    );

    const handleSubmit = async () => {
        if (!tool || submitting) return;
        setSubmitting(true);
        try {
            await onConfirm(node, {
                modelOption: tool.modelOption,
                prompt: prompt.trim(),
                outputFormat,
                sampleRate: effectiveSampleRate,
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
                    <AudioLines className="size-4" />
                    <span>音频分轨</span>
                </span>
            }
            width={520}
            footer={
                <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                        <GenerationCostBadge target={costTarget} className="text-xs font-medium" style={{ color: theme.node.muted }} />
                    </div>
                    <div className="flex items-center gap-2">
                        <Button onClick={onClose} disabled={submitting}>取消</Button>
                        <Button type="primary" loading={submitting} disabled={!tool} onClick={() => void handleSubmit()}>
                            开始分轨
                        </Button>
                    </div>
                </div>
            }
        >
            <div className="space-y-4">
                <p className="text-xs leading-relaxed" style={{ color: theme.node.muted }}>
                    {node.type === CanvasNodeType.Video
                        ? "自动提取视频音轨并拆分为人声、音效、背景音乐等独立音轨，自动在画布生成对应音频节点"
                        : "将混音拆分为人声、音效、背景音乐等独立音轨，自动在画布生成对应音频节点"}
                </p>
                {!tool ? (
                    <div className="rounded-[var(--r-md)] border px-3 py-2.5 text-xs" style={{ borderColor: theme.node.edge, color: theme.node.muted }}>
                        当前账号尚未开通音频分轨能力，请先在官方算力渠道中同步模型目录。
                    </div>
                ) : null}

                <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs">
                        <span className="font-medium">分轨指令（可选）</span>
                        <span style={{ color: theme.node.muted }}>{prompt.length} / {maxPromptChars}</span>
                    </div>
                    <textarea
                        data-canvas-keyboard-scope
                        rows={3}
                        maxLength={maxPromptChars}
                        value={prompt}
                        onChange={(e) => setPrompt(e.target.value)}
                        onKeyDown={(e) => e.stopPropagation()}
                        placeholder="描述希望拆分哪些音轨，留空则默认拆分为人声、音效与背景音乐"
                        className="thin-scrollbar w-full resize-none rounded-[var(--r-md)] border bg-transparent px-3 py-2 text-sm leading-5 outline-none"
                        style={{ borderColor: theme.node.stroke, color: theme.node.text }}
                    />
                </div>

                <div className="space-y-3">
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
                            {outputFormat === "ogg_opus" ? <span style={{ color: theme.node.muted }}>OGG Opus 固定 48 kHz</span> : null}
                        </div>
                        <div className="grid grid-cols-3 gap-1.5 sm:grid-cols-6">
                            {sampleRates.map((sr) => {
                                const val = String(sr);
                                const disabled = outputFormat === "ogg_opus" && sr !== 48000;
                                const selected = effectiveSampleRate === val;
                                return (
                                    <button
                                        key={val}
                                        type="button"
                                        disabled={disabled}
                                        className={`h-8 rounded-lg border text-xs transition ${disabled ? "cursor-not-allowed opacity-35" : "cursor-pointer hover:opacity-80"}`}
                                        style={{
                                            borderColor: selected ? theme.node.text : theme.node.stroke,
                                            color: theme.node.text,
                                            background: selected ? theme.node.panel : "transparent",
                                        }}
                                        onClick={() => setSampleRate(val)}
                                    >
                                        {audioSampleRateLabel(sr)}
                                    </button>
                                );
                            })}
                        </div>
                    </div>
                </div>
            </div>
        </AppModal>
    );
}
