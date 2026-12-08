import { useEffect, useState } from "react";
import { Slider } from "antd";
import { motion, useReducedMotion } from "motion/react";
import { Check, Eye, GitBranchPlus, LoaderCircle, Palette, RotateCcw, X } from "lucide-react";

import { SpotlightSurface } from "@/components/ui/aceternity/spotlight-surface";
import { Tooltip } from "@/components/ui/base/tooltip";
import { aceternityMotion } from "@/lib/aceternity-motion";
import { canvasThemes } from "@/lib/canvas-theme";
import {
    clearLiveColorGradePreview,
    COLOR_GRADE_PRESETS,
    DEFAULT_COLOR_GRADE,
    isNeutralColorGrade,
    sameColorGrade,
    setLiveColorGradePreview,
    type CanvasColorGrade,
} from "@/lib/canvas/canvas-color-grade";
import { useActiveTheme } from "@/stores/canvas/use-canvas-theme-store";
import "./canvas-angle-scene.css";

type CanvasNodeColorGradePanelProps = {
    nodeId: string;
    onClose: () => void;
    onSaveNewImage: (grade: CanvasColorGrade) => void | Promise<void>;
    onCreateGradeNode?: (grade: CanvasColorGrade) => void;
};

const COLOR_SLIDERS: Array<{
    key: keyof CanvasColorGrade;
    label: string;
    min: number;
    max: number;
    defaultValue: number;
    suffix: string;
}> = [
    { key: "brightness", label: "亮度", min: 0, max: 200, defaultValue: 100, suffix: "%" },
    { key: "contrast", label: "对比度", min: 0, max: 200, defaultValue: 100, suffix: "%" },
    { key: "saturate", label: "饱和度", min: 0, max: 200, defaultValue: 100, suffix: "%" },
    { key: "hueRotate", label: "色相", min: -180, max: 180, defaultValue: 0, suffix: "°" },
];

/**
 * 原地基础调色浮层：贴在图片节点下方，实时将 CSS filter 预览到画布原图节点，
 * 支持按住对比原图、一键保存为新图片节点或转为无损调色节点。
 */
export function CanvasNodeColorGradePanel({
    nodeId,
    onClose,
    onSaveNewImage,
    onCreateGradeNode,
}: CanvasNodeColorGradePanelProps) {
    const theme = canvasThemes[useActiveTheme()];
    const reducedMotion = useReducedMotion();
    const [grade, setGrade] = useState<CanvasColorGrade>(DEFAULT_COLOR_GRADE);
    const [comparingOriginal, setComparingOriginal] = useState(false);
    const [submitting, setSubmitting] = useState(false);

    useEffect(() => {
        setGrade(DEFAULT_COLOR_GRADE);
        setComparingOriginal(false);
    }, [nodeId]);

    useEffect(() => {
        setLiveColorGradePreview(nodeId, comparingOriginal ? null : grade);
        return () => clearLiveColorGradePreview(nodeId);
    }, [comparingOriginal, grade, nodeId]);

    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            onClose();
        };
        window.addEventListener("keydown", onKeyDown, true);
        return () => window.removeEventListener("keydown", onKeyDown, true);
    }, [onClose]);

    const neutral = isNeutralColorGrade(grade);
    const activePreset = COLOR_GRADE_PRESETS.find((preset) => sameColorGrade(preset.grade, grade));
    const updateChannel = (key: keyof CanvasColorGrade, value: number) => {
        setGrade((current) => ({ ...current, [key]: value }));
    };

    const handleSave = async () => {
        if (neutral || submitting) return;
        setSubmitting(true);
        try {
            await onSaveNewImage(grade);
        } catch {
            // 错误提示由调用方负责展示；这里兜底避免未捕获 Promise 拒绝。
        } finally {
            setSubmitting(false);
        }
    };

    return (
        <SpotlightSurface
            data-canvas-no-zoom
            data-canvas-keyboard-scope
            data-image-color-grade-panel="true"
            spotlightColor={theme.toolbar.itemHover}
            initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 8, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            transition={reducedMotion ? { duration: 0 } : aceternityMotion.spring.panel}
            className="aceternity-floating-panel w-full overflow-hidden rounded-[var(--r-2xl)] border backdrop-blur-2xl"
            style={{
                background: theme.spatial.elevated,
                borderColor: theme.toolbar.border,
                color: theme.node.text,
                boxShadow: `0 24px 68px ${theme.spatial.shadow}`,
            }}
            onMouseDown={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
            onWheel={(event) => event.stopPropagation()}
        >
            <div className="flex h-11 items-center gap-2 border-b px-3" style={{ borderColor: theme.toolbar.border }}>
                <span className="grid size-7 shrink-0 place-items-center rounded-[var(--r-md)]" style={{ background: theme.toolbar.itemHover }}>
                    <Palette className="size-3.5" />
                </span>
                <span className="text-[var(--fs-caption)] font-semibold">基础调色</span>
                <span className="min-w-0 flex-1" />
                <Tooltip title="按住查看原图对比">
                    <button
                        type="button"
                        disabled={neutral}
                        aria-label="按住对比原图"
                        aria-pressed={comparingOriginal}
                        className="inline-flex h-7 items-center gap-1 rounded-[var(--dock-item-radius)] border px-2 text-[var(--fs-label)] font-medium transition-colors disabled:opacity-40"
                        style={{
                            background: comparingOriginal ? theme.accent.primarySoft : "transparent",
                            borderColor: comparingOriginal ? theme.node.activeStroke : theme.toolbar.border,
                            color: comparingOriginal ? theme.node.text : theme.node.muted,
                        }}
                        onPointerDown={() => setComparingOriginal(true)}
                        onPointerUp={() => setComparingOriginal(false)}
                        onPointerLeave={() => setComparingOriginal(false)}
                        onPointerCancel={() => setComparingOriginal(false)}
                    >
                        <Eye className="size-3.5" />
                        <span>原图</span>
                    </button>
                </Tooltip>
                <Tooltip title="关闭（Esc）">
                    <button
                        type="button"
                        aria-label="关闭基础调色"
                        className="grid size-7 place-items-center rounded-full transition hover:bg-black/5 dark:hover:bg-white/10"
                        onClick={onClose}
                    >
                        <X className="size-3.5" />
                    </button>
                </Tooltip>
            </div>

            <div className="space-y-3 p-3">
                <div className="grid grid-cols-3 gap-1.5" role="group" aria-label="快捷调色预设">
                    {COLOR_GRADE_PRESETS.map((preset) => {
                        const selected = activePreset?.id === preset.id;
                        return (
                            <button
                                key={preset.id}
                                type="button"
                                aria-pressed={selected}
                                className="inline-flex h-7 min-w-0 items-center justify-center gap-1.5 rounded-[var(--r-md)] border px-2 text-[var(--fs-label)] font-medium transition-colors"
                                style={{
                                    background: selected ? theme.node.activeStroke : theme.toolbar.itemHover,
                                    borderColor: selected ? theme.node.activeStroke : theme.toolbar.border,
                                    color: selected ? theme.node.panel : theme.node.text,
                                }}
                                onClick={() => setGrade(preset.grade)}
                            >
                                <span
                                    aria-hidden="true"
                                    className="size-2.5 shrink-0 rounded-full border border-black/15"
                                    style={{ background: preset.swatch }}
                                />
                                <span className="truncate">{preset.label}</span>
                            </button>
                        );
                    })}
                </div>

                <div
                    className="space-y-1.5 rounded-[var(--r-lg)] border px-3 py-2"
                    style={{ background: theme.toolbar.itemHover, borderColor: theme.toolbar.border }}
                >
                    {COLOR_SLIDERS.map((slider) => {
                        const value = grade[slider.key];
                        const changed = value !== slider.defaultValue;
                        return (
                            <div key={slider.key} className="grid h-7 grid-cols-[52px_minmax(0,1fr)_48px] items-center gap-2">
                                <span className="text-[var(--fs-label)] font-medium" style={{ color: theme.node.muted }}>
                                    {slider.label}
                                </span>
                                <Slider
                                    className="canvas-angle-slider m-0"
                                    min={slider.min}
                                    max={slider.max}
                                    value={value}
                                    tooltip={{ open: false }}
                                    onChange={(next) => updateChannel(slider.key, next)}
                                    aria-label={slider.label}
                                />
                                <button
                                    type="button"
                                    title={changed ? `点击复位${slider.label}` : slider.label}
                                    className="rounded px-1 text-right text-[var(--fs-label)] font-semibold tabular-nums transition-colors hover:bg-black/5 dark:hover:bg-white/10"
                                    style={{ color: changed ? theme.node.text : theme.node.muted }}
                                    onClick={() => {
                                        if (changed) updateChannel(slider.key, slider.defaultValue);
                                    }}
                                >
                                    {value}{slider.suffix}
                                </button>
                            </div>
                        );
                    })}
                </div>
            </div>

            <div className="flex h-11 items-center gap-1.5 border-t px-3" style={{ borderColor: theme.toolbar.border }}>
                <button
                    type="button"
                    disabled={neutral || submitting}
                    className="inline-flex h-8 items-center gap-1 rounded-[var(--dock-item-radius)] px-2 text-[var(--fs-label)] font-medium transition hover:bg-black/5 disabled:opacity-40 dark:hover:bg-white/10"
                    style={{ color: theme.node.muted }}
                    onClick={() => setGrade(DEFAULT_COLOR_GRADE)}
                >
                    <RotateCcw className="size-3.5" />
                    <span>重置</span>
                </button>
                <span className="flex-1" />
                {onCreateGradeNode ? (
                    <Tooltip title="创建可反复调节的无损调色节点并连接到原图">
                        <button
                            type="button"
                            disabled={submitting}
                            className="inline-flex h-8 items-center gap-1.5 rounded-[var(--dock-item-radius)] border px-2.5 text-[var(--fs-label)] font-medium transition hover:bg-black/5 disabled:opacity-45 dark:hover:bg-white/10"
                            style={{ borderColor: theme.toolbar.border, color: theme.node.text }}
                            onClick={() => onCreateGradeNode(grade)}
                        >
                            <GitBranchPlus className="size-3.5" />
                            <span>调色节点</span>
                        </button>
                    </Tooltip>
                ) : null}
                <motion.button
                    type="button"
                    disabled={neutral || submitting}
                    whileHover={reducedMotion || neutral || submitting ? undefined : { y: -1 }}
                    whileTap={reducedMotion || neutral || submitting ? undefined : { scale: 0.97 }}
                    className="inline-flex h-8 items-center gap-1.5 rounded-[var(--dock-item-radius)] px-3 text-[var(--fs-label)] font-semibold disabled:cursor-not-allowed disabled:opacity-45"
                    style={{ background: theme.node.activeStroke, color: theme.node.panel }}
                    onClick={() => void handleSave()}
                >
                    {submitting ? <LoaderCircle className="size-3.5 animate-spin" /> : <Check className="size-3.5" />}
                    <span>{submitting ? "保存中" : "保存新图"}</span>
                </motion.button>
            </div>
        </SpotlightSurface>
    );
}
