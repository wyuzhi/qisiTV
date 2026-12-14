import { useEffect, useMemo, useRef, useState } from "react";
import { Button, Input, Select } from "antd";
import { Sparkles, WandSparkles } from "lucide-react";

import { Switch } from "@/components/ui/base/switch";
import { AppModal } from "@/components/ui/product/app-modal/app-modal";
import { canvasThemes } from "@/lib/canvas-theme";
import {
    buildReverseTargetModelOptions,
    defaultReverseTargetModel,
    FACT_OUTPUT_MODE_OPTIONS,
    inferTargetDialectFamily,
    targetModelDialectHint,
} from "@/lib/canvas/video-reverse-prompt";
import { resolveConfiguredVideoReviewModel } from "@/lib/media-review-model";
import { navigateToSettings } from "@/lib/settings-navigation";
import type { FactOutputMode } from "@/services/api/operations";
import { useActiveTheme } from "@/stores/canvas/use-canvas-theme-store";
import { modelOptionName, useEffectiveConfig } from "@/stores/use-config-store";
import type { CanvasNodeData } from "@/types/canvas";

export type VideoReversePromptSubmitOptions = {
    outputMode: FactOutputMode;
    targetModel: string;
    includeNegative: boolean;
    includeAudio: boolean;
    separateLocks: boolean;
    replacementSubject?: string;
};

type CanvasVideoReversePromptDialogProps = {
    node: CanvasNodeData;
    open: boolean;
    onClose: () => void;
    onConfirm: (node: CanvasNodeData, options: VideoReversePromptSubmitOptions) => Promise<void> | void;
    onFallbackLegacy?: (node: CanvasNodeData) => void;
};

export function CanvasVideoReversePromptDialog({
    node,
    open,
    onClose,
    onConfirm,
    onFallbackLegacy,
}: CanvasVideoReversePromptDialogProps) {
    const theme = canvasThemes[useActiveTheme()];
    const config = useEffectiveConfig();

    const targetOptions = useMemo(() => buildReverseTargetModelOptions(config), [config]);
    const defaultTarget = useMemo(() => defaultReverseTargetModel(config), [config]);
    const defaultTargetRef = useRef(defaultTarget);
    defaultTargetRef.current = defaultTarget;
    const reviewModel = useMemo(() => resolveConfiguredVideoReviewModel(config), [config]);
    const hasVideoReviewModel = Boolean(reviewModel);

    const [outputMode, setOutputMode] = useState<FactOutputMode>("video_prompt");
    const [targetModel, setTargetModel] = useState<string>(defaultTarget);
    const [includeNegative, setIncludeNegative] = useState(true);
    const [includeAudio, setIncludeAudio] = useState(true);
    const [separateLocks, setSeparateLocks] = useState(true);
    const [replacementSubject, setReplacementSubject] = useState("");

    useEffect(() => {
        if (!open) return;
        setOutputMode("video_prompt");
        setTargetModel(defaultTargetRef.current);
        setIncludeNegative(true);
        setIncludeAudio(true);
        setSeparateLocks(true);
        setReplacementSubject("");
    }, [open, node.id]);

    const dialectFamily = inferTargetDialectFamily(targetModel);
    const showTargetModel = outputMode === "video_prompt" || outputMode === "frame_and_video";
    const showReplacementInput = showTargetModel && dialectFamily === "happywan";
    const dialectHint = targetModelDialectHint(targetModel);

    const handleSubmit = () => {
        if (!hasVideoReviewModel) return;
        const payload: VideoReversePromptSubmitOptions = {
            outputMode,
            targetModel,
            includeNegative,
            includeAudio,
            separateLocks,
            replacementSubject: showReplacementInput ? replacementSubject.trim() || undefined : undefined,
        };
        // Immediately close the modal so the canvas loading node carries progress instead of blocking the screen.
        onClose();
        void onConfirm(node, payload);
    };

    const durationSec = node.metadata?.durationMs ? Math.round(node.metadata.durationMs / 1000) : 0;

    return (
        <AppModal
            open={open}
            onCancel={onClose}
            title={
                <span className="inline-flex items-center gap-2">
                    <WandSparkles className="size-4" />
                    <span>视频反推提示词</span>
                </span>
            }
            width={600}
            footer={
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2.5 text-xs" style={{ color: theme.node.muted }}>
                        {hasVideoReviewModel ? (
                            <span className="truncate">解析引擎：{modelOptionName(reviewModel) || reviewModel}</span>
                        ) : (
                            <button
                                type="button"
                                className="underline transition-opacity hover:opacity-80"
                                style={{ color: theme.node.muted }}
                                onClick={() => {
                                    onClose();
                                    navigateToSettings({ section: "models" });
                                }}
                            >
                                未配置视频理解模型，前往设置
                            </button>
                        )}
                        {onFallbackLegacy ? (
                            <button
                                type="button"
                                className="shrink-0 underline transition-opacity hover:opacity-80"
                                style={{ color: theme.node.muted }}
                                onClick={() => {
                                    onClose();
                                    onFallbackLegacy(node);
                                }}
                            >
                                自定义提示词模式
                            </button>
                        ) : null}
                    </div>
                    <div className="flex items-center gap-2">
                        <Button onClick={onClose}>
                            取消
                        </Button>
                        <Button
                            type="primary"
                            icon={<Sparkles className="size-3.5" />}
                            disabled={!hasVideoReviewModel}
                            onClick={handleSubmit}
                        >
                            开始反推
                        </Button>
                    </div>
                </div>
            }
        >
            <div data-canvas-keyboard-scope className="space-y-4 text-xs" style={{ color: theme.node.text }}>
                <p className="leading-relaxed" style={{ color: theme.node.muted }}>
                    用本地 FFmpeg 切点测量 + 多模态 Omni 一次提取视频视听事实（最长 60 秒）；生成后可在结果节点顶部
                    <strong className="mx-0.5 font-medium" style={{ color: theme.node.text }}>零重看、¥0 秒切</strong>
                    任意输出形态与目标视频模型。
                    {durationSec > 60 ? ` 当前视频约 ${durationSec} 秒，将优先解析前 60 秒核心内容。` : ""}
                </p>

                {!hasVideoReviewModel ? (
                    <div
                        className="rounded-[var(--r-md)] border px-3 py-2.5 text-xs leading-relaxed"
                        style={{ borderColor: theme.node.edge, background: theme.node.panel, color: theme.node.muted }}
                    >
                        请在「设置 → 模型服务」选择支持视频理解的模型，启用视频输入，并设为默认多模态模型。
                    </div>
                ) : null}

                <div className="space-y-1.5">
                    <div className="text-xs font-medium">输出形态</div>
                    <div className="grid gap-2 sm:grid-cols-2">
                        {FACT_OUTPUT_MODE_OPTIONS.map((item, index) => {
                            const active = outputMode === item.value;
                            const isFullRow = FACT_OUTPUT_MODE_OPTIONS.length % 2 === 1 && index === FACT_OUTPUT_MODE_OPTIONS.length - 1;
                            return (
                                <button
                                    key={item.value}
                                    type="button"
                                    aria-pressed={active}
                                    onClick={() => setOutputMode(item.value)}
                                    className={`rounded-[var(--r-md)] border px-3 py-2 text-left transition-colors${isFullRow ? " sm:col-span-2" : ""}`}
                                    style={{
                                        background: active ? theme.accent.primarySoft : theme.node.panel,
                                        borderColor: active ? theme.accent.primary : theme.node.edge,
                                        color: theme.node.text,
                                    }}
                                >
                                    <div className="text-xs font-medium" style={{ color: active ? theme.accent.primary : theme.node.text }}>
                                        {item.label}
                                    </div>
                                    <div className="mt-0.5 text-[11px] leading-snug" style={{ color: theme.node.muted }}>
                                        {item.description}
                                    </div>
                                </button>
                            );
                        })}
                    </div>
                </div>

                {showTargetModel ? (
                    <div className="space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-medium">目标视频模型方言</span>
                            <span className="text-[11px]" style={{ color: theme.node.muted }}>
                                自动适配时长分段与语法
                            </span>
                        </div>
                        <Select
                            className="w-full"
                            value={targetModel}
                            onChange={(value) => setTargetModel(String(value))}
                            options={targetOptions.map((opt) => ({
                                value: opt.value,
                                label: opt.configured ? `${opt.label}（已启用）` : opt.label,
                            }))}
                        />
                        <p className="text-[11px] leading-relaxed" style={{ color: theme.node.muted }}>
                            {dialectHint}
                        </p>
                    </div>
                ) : null}

                {showReplacementInput ? (
                    <div className="space-y-1.5">
                        <div className="text-xs font-medium">替换目标主体（可选 · HappyWan 元素替换）</div>
                        <Input
                            value={replacementSubject}
                            onChange={(event) => setReplacementSubject(event.target.value)}
                            onKeyDown={(event) => event.stopPropagation()}
                            placeholder="例如：把主角替换为一只穿道袍的橘猫武士（留空则保留占位符）"
                        />
                    </div>
                ) : null}

                {outputMode !== "fact_json" ? (
                    <div
                        className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--r-md)] border px-3.5 py-2.5"
                        style={{ background: theme.node.panel, borderColor: theme.node.edge }}
                    >
                        <label className="inline-flex cursor-pointer items-center gap-2 text-xs">
                            <Switch size="sm" checked={includeNegative} onChange={setIncludeNegative} />
                            <span>负向与零字幕</span>
                        </label>
                        <label className="inline-flex cursor-pointer items-center gap-2 text-xs">
                            <Switch size="sm" checked={includeAudio} onChange={setIncludeAudio} />
                            <span>包含音效与配乐</span>
                        </label>
                        <label className="inline-flex cursor-pointer items-center gap-2 text-xs">
                            <Switch size="sm" checked={separateLocks} onChange={setSeparateLocks} />
                            <span>独立角色/场景锁</span>
                        </label>
                    </div>
                ) : null}
            </div>
        </AppModal>
    );
}
