import { useEffect, useState } from "react";
import { ChevronDown, ChevronRight, Link2, Unlink2 } from "lucide-react";

import { Switch } from "@/components/ui/base/switch";
import type { ImageCapabilityConfig, ImageControlSpec } from "@/lib/model-capabilities";
import type { AiConfig } from "@/stores/use-config-store";

const CONTROL_LABELS: Record<string, string> = {
    complexity: "画面复杂度",
    frame_count: "GIF 帧数",
    frame_duration_ms: "单帧时长 (ms)",
    "svg.reasoning.effort": "SVG 推理强度",
    layer_decomposition: "图层拆分",
    "layer_decomposition_options.max_images": "最大图层数",
    "layer_decomposition_options.text_recognition": "文字识别拆分",
    watermark: "AI 水印",
    "optimize_prompt_options.mode": "提示词优化",
    revise: "提示词自动润色",
    footnote: "底部角标",
    seed: "随机种子",
};

const ENUM_VALUE_LABELS: Record<string, string> = {
    low: "低",
    medium: "中",
    high: "高",
    standard: "标准",
    fast: "快速",
    auto: "自动",
};

const SEEDREAM_NATIVE_KEYS = new Set(["layer_decomposition", "watermark", "optimize_prompt_options.mode"]);
const OPAQUE_ONLY_FORMATS = new Set(["jpeg", "jpg", "svg"]);

function controlLabel(key: string): string {
    if (CONTROL_LABELS[key]) return CONTROL_LABELS[key];
    const leaf = key.split(".").pop() || key;
    return leaf.replace(/_/g, " ");
}

function enumValueLabel(value: string | number | boolean): string {
    const raw = String(value);
    return ENUM_VALUE_LABELS[raw.toLowerCase()] || raw;
}

export function isImageControlVisible(spec: ImageControlSpec, context: Record<string, string | number | boolean>): boolean {
    if (!spec.visible_when || !Object.keys(spec.visible_when).length) return true;
    return Object.entries(spec.visible_when).every(([depKey, expected]) => {
        const actual = context[depKey];
        if (typeof expected === "boolean") return Boolean(actual) === expected;
        return String(actual ?? "").toLowerCase() === String(expected).toLowerCase();
    });
}

export function effectiveImageOutputFormat(profile: ImageCapabilityConfig, config: AiConfig, seedream: string): string {
    const transparent = profile.transparentBackground.supported && config.transparentBackground === "true";
    const fallback = String(profile.outputFormat.default || profile.outputFormat.values?.[0] || "png").trim().toLowerCase() || "png";
    const transparentFallback = profile.outputFormat.values?.map((value) => value.trim().toLowerCase()).find((value) => !OPAQUE_ONLY_FORMATS.has(value)) || "png";
    if (seedream && transparent) return "png";
    const raw = seedream ? config.seedreamOutputFormat : config.outputFormat;
    const candidate = String(raw || "").trim().toLowerCase();
    const resolved = !candidate
        ? fallback
        : seedream && !profile.outputFormat.values?.length
          ? candidate === "jpeg" ? "jpeg" : "png"
          : profile.outputFormat.values?.length
            ? profile.outputFormat.values.includes(candidate) ? candidate : fallback
            : candidate;
    return transparent && OPAQUE_ONLY_FORMATS.has(resolved) ? transparentFallback : resolved;
}

export function ImageOutputFormatOptions({ profile, config, seedream, onChange }: {
    profile: ImageCapabilityConfig;
    config: AiConfig;
    seedream: string;
    onChange: (format: string) => void;
}) {
    const formatValues = profile.outputFormat.supported
        ? profile.outputFormat.values?.length ? profile.outputFormat.values : seedream ? ["png", "jpeg"] : []
        : [];
    const transparent = profile.transparentBackground.supported && config.transparentBackground === "true";
    const activeFormat = effectiveImageOutputFormat(profile, config, seedream);
    return formatValues.length > 1 ? (
        <div className="image-control-pills" role="group" aria-label="图片格式">
            {formatValues.map((value) => {
                const disabled = transparent && OPAQUE_ONLY_FORMATS.has(value);
                return <button key={value} type="button" className="image-control-pill" disabled={disabled}
                    title={disabled ? "该格式不支持透明背景" : value.toUpperCase()}
                    aria-pressed={activeFormat === value} onClick={() => onChange(value)}>{value.toUpperCase()}</button>;
            })}
        </div>
    ) : (
        <span className="image-size-hint">{(formatValues[0] || profile.outputFormat.default)?.toUpperCase() || "由模型决定"}</span>
    );
}

export function imageDeclaredSummaryParts(profile: ImageCapabilityConfig, config: AiConfig, seedream: string): string[] {
    const parts: string[] = [];
    if (!seedream && profile.outputFormat.supported && (profile.outputFormat.values?.length || 0) > 1) {
        const format = effectiveImageOutputFormat(profile, config, seedream);
        const defaultFormat = (profile.outputFormat.default || profile.outputFormat.values?.[0] || "png").toLowerCase();
        if (format && format !== defaultFormat) {
            parts.push(format.toUpperCase());
        }
    }
    const controls = profile.controls;
    if (controls && config.imageControls) {
        const complexity = config.imageControls.complexity;
        const defaultComplexity = controls.complexity?.default;
        if (typeof complexity === "string" && complexity && complexity !== defaultComplexity) {
            parts.push(`复杂度${enumValueLabel(complexity)}`);
        }
    }
    return parts;
}

export function ImageCustomDimensionsControl({
    activeWidth,
    activeHeight,
    error,
    onApply,
}: {
    activeWidth?: number;
    activeHeight?: number;
    error?: string;
    onApply: (width: number, height: number) => void;
}) {
    const [open, setOpen] = useState(false);
    const [locked, setLocked] = useState(true);
    const [widthDraft, setWidthDraft] = useState(String(activeWidth || 1024));
    const [heightDraft, setHeightDraft] = useState(String(activeHeight || 1024));

    useEffect(() => {
        if (activeWidth && activeHeight) {
            setWidthDraft(String(activeWidth));
            setHeightDraft(String(activeHeight));
        }
    }, [activeWidth, activeHeight]);

    const ratio = activeWidth && activeHeight ? activeWidth / activeHeight : 1;

    const handleWidthChange = (next: string) => {
        setWidthDraft(next);
        if (!locked) return;
        const parsed = Number(next);
        if (Number.isFinite(parsed) && parsed > 0 && ratio > 0) {
            setHeightDraft(String(Math.max(16, Math.round(parsed / ratio / 16) * 16)));
        }
    };

    const handleHeightChange = (next: string) => {
        setHeightDraft(next);
        if (!locked) return;
        const parsed = Number(next);
        if (Number.isFinite(parsed) && parsed > 0 && ratio > 0) {
            setWidthDraft(String(Math.max(16, Math.round((parsed * ratio) / 16) * 16)));
        }
    };

    const submit = () => {
        const w = Math.round(Number(widthDraft));
        const h = Math.round(Number(heightDraft));
        onApply(w, h);
    };

    return (
        <div className="image-custom-wh-disclosure" data-canvas-keyboard-scope data-canvas-no-zoom>
            <button
                type="button"
                className="image-custom-wh-toggle"
                aria-expanded={open}
                onClick={() => setOpen((current) => !current)}
            >
                <span>自定义像素尺寸</span>
                {open ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />}
            </button>
            {open ? (
                <div
                    className="image-custom-wh-row"
                    onKeyDown={(event) => {
                        event.stopPropagation();
                        if (event.key === "Enter") {
                            event.preventDefault();
                            submit();
                        }
                    }}
                >
                    <label className="image-custom-wh-field">
                        <span>W</span>
                        <input
                            aria-label="自定义宽度像素"
                            type="number"
                            min={64}
                            max={16384}
                            step={16}
                            value={widthDraft}
                            onChange={(event) => handleWidthChange(event.target.value)}
                            onMouseDown={(event) => event.stopPropagation()}
                        />
                    </label>
                    <button
                        type="button"
                        className="image-custom-wh-lock"
                        aria-label={locked ? "解锁宽高比" : "锁定宽高比"}
                        aria-pressed={locked}
                        title={locked ? "已锁定当前比例" : "自由输入宽高"}
                        onClick={() => setLocked((current) => !current)}
                    >
                        {locked ? <Link2 size={13} aria-hidden /> : <Unlink2 size={13} aria-hidden />}
                    </button>
                    <label className="image-custom-wh-field">
                        <span>H</span>
                        <input
                            aria-label="自定义高度像素"
                            type="number"
                            min={64}
                            max={16384}
                            step={16}
                            value={heightDraft}
                            onChange={(event) => handleHeightChange(event.target.value)}
                            onMouseDown={(event) => event.stopPropagation()}
                        />
                    </label>
                    <button type="button" className="image-custom-wh-apply" onClick={submit}>
                        应用
                    </button>
                </div>
            ) : null}
            {open && error ? (
                <p role="alert" className="image-size-error mt-1">
                    {error}
                </p>
            ) : null}
        </div>
    );
}

export function ImageDeclaredControls({
    profile,
    config,
    seedream,
    onControlsChange,
}: {
    profile: ImageCapabilityConfig;
    config: AiConfig;
    seedream: string;
    onControlsChange: (controls: Record<string, string | number | boolean>) => void;
}) {
    const [advancedOpen, setAdvancedOpen] = useState(false);
    const activeFormat = effectiveImageOutputFormat(profile, config, seedream);

    const currentValues = config.imageControls || {};
    const visibilityContext: Record<string, string | number | boolean> = {
        ...currentValues,
        output_format: activeFormat,
        ...(seedream ? { layer_decomposition: config.seedreamMode === "layers", watermark: config.seedreamWatermark === "true" } : {}),
    };

    const entries = Object.entries(profile.controls || {}).filter(([key, spec]) => {
        if (seedream && SEEDREAM_NATIVE_KEYS.has(key)) return false;
        return isImageControlVisible(spec, visibilityContext);
    });

    const contextualEntries = entries.filter(([, spec]) => Boolean(spec.visible_when && Object.keys(spec.visible_when).length));
    const generalEntries = entries.filter(([, spec]) => !spec.visible_when || !Object.keys(spec.visible_when).length);

    if (!entries.length) return null;

    const setControlValue = (key: string, nextValue: string | number | boolean | undefined) => {
        const next = { ...currentValues };
        if (nextValue === undefined || nextValue === "") {
            delete next[key];
        } else {
            next[key] = nextValue;
        }
        onControlsChange(next);
    };

    const renderControl = ([key, spec]: [string, ImageControlSpec]) => {
        const label = controlLabel(key);
        const rawValue = currentValues[key] ?? spec.default;

        if (spec.enum?.length) {
            const active = rawValue !== undefined ? String(rawValue) : String(spec.enum[0]);
            return (
                <div key={key} className="image-setting-inline">
                    <span>{label}</span>
                    <div className="image-control-pills" role="group" aria-label={label}>
                        {spec.enum.map((option) => {
                            const optStr = String(option);
                            return (
                                <button
                                    key={optStr}
                                    type="button"
                                    className="image-control-pill"
                                    aria-pressed={active === optStr}
                                    onClick={() => setControlValue(key, option)}
                                >
                                    {enumValueLabel(option)}
                                </button>
                            );
                        })}
                    </div>
                </div>
            );
        }

        if (spec.type === "boolean") {
            const checked = Boolean(rawValue);
            return (
                <div key={key} className="image-output-row">
                    <span>{label}</span>
                    <Switch
                        size="sm"
                        aria-label={label}
                        checked={checked}
                        onChange={(nextChecked) => setControlValue(key, nextChecked)}
                    />
                </div>
            );
        }

        if (spec.type === "integer" || spec.type === "number") {
            const draft = rawValue === undefined ? "" : String(rawValue);
            return (
                <label key={key} className="image-control-input-row" data-canvas-keyboard-scope data-canvas-no-zoom>
                    <span>{label}</span>
                    <input
                        aria-label={label}
                        type="number"
                        className="image-control-input"
                        min={spec.min}
                        max={spec.max}
                        step={spec.step ?? (spec.type === "integer" ? 1 : 0.1)}
                        placeholder="自动"
                        value={draft}
                        onKeyDown={(event) => event.stopPropagation()}
                        onMouseDown={(event) => event.stopPropagation()}
                        onChange={(event) => {
                            const text = event.target.value.trim();
                            if (!text) {
                                setControlValue(key, undefined);
                                return;
                            }
                            const num = Number(text);
                            if (!Number.isFinite(num)) return;
                            setControlValue(key, spec.type === "integer" ? Math.round(num) : num);
                        }}
                    />
                </label>
            );
        }

        return (
            <label key={key} className="image-control-input-row" data-canvas-keyboard-scope data-canvas-no-zoom>
                <span>{label}</span>
                <input
                    aria-label={label}
                    type="text"
                    className="image-control-input"
                    maxLength={spec.max_chars}
                    placeholder="可选"
                    value={rawValue === undefined ? "" : String(rawValue)}
                    onKeyDown={(event) => event.stopPropagation()}
                    onMouseDown={(event) => event.stopPropagation()}
                    onChange={(event) => setControlValue(key, event.target.value)}
                />
            </label>
        );
    };

    const collapseGeneral = generalEntries.length >= 2;
    const advancedSummary = generalEntries
        .map(([key, spec]) => {
            const val = currentValues[key] ?? spec.default;
            if (spec.type === "boolean") return `${controlLabel(key)} ${val ? "开" : "关"}`;
            if (val === undefined || val === "") return `${controlLabel(key)} 自动`;
            return `${controlLabel(key)} ${enumValueLabel(val)}`;
        })
        .join(" · ");

    return (
        <>
            {contextualEntries.map(renderControl)}
            {collapseGeneral ? (
                <div className="image-advanced-disclosure">
                    <button
                        type="button"
                        className="image-advanced-toggle"
                        aria-expanded={advancedOpen}
                        onClick={() => setAdvancedOpen((current) => !current)}
                    >
                        <span>更多参数</span>
                        <span className="image-advanced-summary">{advancedSummary}</span>
                        {advancedOpen ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />}
                    </button>
                    {advancedOpen ? <div className="image-advanced-body media-output-options">{generalEntries.map(renderControl)}</div> : null}
                </div>
            ) : (
                generalEntries.map(renderControl)
            )}
        </>
    );
}
