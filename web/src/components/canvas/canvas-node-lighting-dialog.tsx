import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { Slider } from "antd";
import { motion, useReducedMotion } from "motion/react";
import { LoaderCircle, RotateCcw, Send, Sun, X } from "lucide-react";

import { SpotlightSurface } from "@/components/ui/aceternity/spotlight-surface";
import { Switch } from "@/components/ui/base/switch";
import { Tooltip } from "@/components/ui/base/tooltip";
import { aceternityMotion } from "@/lib/aceternity-motion";
import { canvasThemes } from "@/lib/canvas-theme";
import {
    buildLightingLabel,
    buildLightingPrompt,
    defaultLightingOptions,
    describeLightingDirection,
    LIGHT_COLOR_PRESETS,
    LIGHT_POSITIONS,
    lightAnglesToPadPoint,
    lightingHemisphereForAzimuth,
    padPointToLightAngles,
    STYLE_PRESETS,
    switchLightingHemisphere,
    type CanvasImageLightingOptions,
    type LightingHemisphere,
} from "@/lib/canvas/canvas-lighting";
import {
    isProtectedResourceFileUrl,
    ownedResourceStorageKey,
    resourceIdFromStorageKey,
} from "@/services/api/resources";
import { resolvePreviewImageUrl } from "@/services/image-storage";
import { canUseSameOriginResourceAsset, resourcePreviewAssetUrl } from "@/services/media-asset-url";
import { cacheResourceObjectUrl, peekCachedResourceObjectUrl } from "@/services/resource-blob-cache";
import { useActiveTheme } from "@/stores/canvas/use-canvas-theme-store";
import "./canvas-angle-scene.css";

export {
    buildLightingLabel,
    buildLightingPrompt,
    defaultLightingOptions,
    LIGHT_POSITIONS,
    STYLE_PRESETS,
    type CanvasImageLightingOptions,
};

const LIGHTING_PREVIEW_SIZE = 512;

function initialLightingPreviewSrc(storageKey: string, safeFallback: string) {
    const resourceId = resourceIdFromStorageKey(storageKey);
    if (resourceId && canUseSameOriginResourceAsset()) {
        return resourcePreviewAssetUrl(resourceId, LIGHTING_PREVIEW_SIZE);
    }
    if (storageKey) {
        return peekCachedResourceObjectUrl(storageKey, LIGHTING_PREVIEW_SIZE) || peekCachedResourceObjectUrl(storageKey) || safeFallback;
    }
    return safeFallback;
}

function hexToRgbTuple(hex: string) {
    const clean = hex.replace("#", "").trim();
    const full = clean.length === 3 ? clean.split("").map((char) => char + char).join("") : clean;
    if (!/^[0-9a-fA-F]{6}$/.test(full)) return "255, 255, 255";
    const value = Number.parseInt(full, 16);
    return `${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255}`;
}

export function CanvasNodeLightingPanel({
    dataUrl,
    storageKey: rawStorageKey,
    onClose,
    onConfirm,
}: {
    dataUrl: string;
    storageKey?: string;
    onClose: () => void;
    onConfirm: (options: CanvasImageLightingOptions, prompt: string) => boolean | void | Promise<boolean | void>;
}) {
    const themeName = useActiveTheme();
    const theme = canvasThemes[themeName];
    const reducedMotion = useReducedMotion();
    const [options, setOptions] = useState<CanvasImageLightingOptions>(defaultLightingOptions);
    const [hemisphere, setHemisphere] = useState<LightingHemisphere>(() => lightingHemisphereForAzimuth(defaultLightingOptions.azimuth));
    const [customNote, setCustomNote] = useState("");
    const [submitting, setSubmitting] = useState(false);

    const storageKey = ownedResourceStorageKey(rawStorageKey, dataUrl);
    const safeFallback = isProtectedResourceFileUrl(dataUrl) ? "" : dataUrl;
    const [resolvedSrc, setResolvedSrc] = useState(() => initialLightingPreviewSrc(storageKey, safeFallback));
    const fallbackAttemptedRef = useRef("");
    const activeTargetRef = useRef("");

    useEffect(() => {
        let cancelled = false;
        const targetId = `${storageKey}::${dataUrl}`;
        activeTargetRef.current = targetId;
        fallbackAttemptedRef.current = "";
        const initial = initialLightingPreviewSrc(storageKey, safeFallback);
        setResolvedSrc(initial);
        const resourceId = resourceIdFromStorageKey(storageKey);
        if (storageKey && !(resourceId && canUseSameOriginResourceAsset())) {
            void resolvePreviewImageUrl(storageKey, dataUrl, { cacheMiss: true, renderable: true })
                .then((url) => {
                    if (!cancelled) {
                        setResolvedSrc(isProtectedResourceFileUrl(url) ? safeFallback : url || safeFallback);
                    }
                })
                .catch(() => {
                    if (!cancelled) setResolvedSrc(safeFallback);
                });
        }
        return () => { cancelled = true; };
    }, [dataUrl, safeFallback, storageKey]);

    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key !== "Escape" || event.isComposing) return;
            event.preventDefault();
            event.stopPropagation();
            onClose();
        };
        window.addEventListener("keydown", onKeyDown, true);
        return () => window.removeEventListener("keydown", onKeyDown, true);
    }, [onClose]);

    const handleImageError = useCallback(() => {
        if (!storageKey) return;
        const targetId = `${storageKey}::${dataUrl}`;
        if (fallbackAttemptedRef.current === targetId) return;
        fallbackAttemptedRef.current = targetId;
        const resourceId = resourceIdFromStorageKey(storageKey);
        const fallbackPromise = resourceId
            ? cacheResourceObjectUrl(storageKey, resolvedSrc.startsWith("blob:"))
            : resolvePreviewImageUrl(storageKey, dataUrl, { cacheMiss: true, renderable: true });
        void fallbackPromise
            .then((url) => {
                if (activeTargetRef.current !== targetId) return;
                const nextUrl = isProtectedResourceFileUrl(url) ? safeFallback : url || safeFallback;
                if (nextUrl && nextUrl !== resolvedSrc) setResolvedSrc(nextUrl);
            })
            .catch(() => {
                if (activeTargetRef.current === targetId && safeFallback && safeFallback !== resolvedSrc) {
                    setResolvedSrc(safeFallback);
                }
            });
    }, [dataUrl, resolvedSrc, safeFallback, storageKey]);

    const updateOption = <Key extends keyof CanvasImageLightingOptions>(key: Key, value: CanvasImageLightingOptions[Key]) => {
        setOptions((current) => ({ ...current, [key]: value }));
    };

    const handleHemisphereChange = (nextHemisphere: LightingHemisphere) => {
        setHemisphere(nextHemisphere);
        setOptions((current) => {
            const next = switchLightingHemisphere(current.azimuth, current.elevation, nextHemisphere);
            return { ...current, azimuth: next.azimuth, elevation: next.elevation };
        });
    };

    const handlePositionPreset = (azimuth: number, elevation: number) => {
        setHemisphere(lightingHemisphereForAzimuth(azimuth));
        setOptions((current) => ({ ...current, azimuth, elevation }));
    };

    const handlePadPoint = (x: number, y: number) => {
        const next = padPointToLightAngles(x, y, hemisphere);
        setOptions((current) => ({ ...current, azimuth: next.azimuth, elevation: next.elevation }));
    };

    const handleReset = () => {
        setOptions(defaultLightingOptions);
        setHemisphere(lightingHemisphereForAzimuth(defaultLightingOptions.azimuth));
        setCustomNote("");
    };

    const handleGenerate = async () => {
        if (submitting) return;
        setSubmitting(true);
        try {
            const prompt = buildLightingPrompt(options, customNote);
            await onConfirm(options, prompt);
        } catch {
            // 错误提示由调用方负责展示；这里兜底避免未捕获 Promise 拒绝。
        } finally {
            setSubmitting(false);
        }
    };

    const padPoint = useMemo(
        () => lightAnglesToPadPoint(options.azimuth, options.elevation, hemisphere),
        [hemisphere, options.azimuth, options.elevation],
    );
    const activePreset = STYLE_PRESETS.find((preset) => preset.id === options.stylePreset);
    const directionSummary = describeLightingDirection(options.azimuth, options.elevation);
    const activeColorHex = options.lightColor || "#ffffff";
    const isCustomColor = !LIGHT_COLOR_PRESETS.some((item) => item.hex.toLowerCase() === activeColorHex.toLowerCase());

    return (
        <SpotlightSurface
            data-canvas-no-zoom
            data-canvas-keyboard-scope
            data-image-lighting-panel="true"
            spotlightColor={theme.toolbar.itemHover}
            initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 8, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            transition={reducedMotion ? { duration: 0 } : aceternityMotion.spring.panel}
            className="aceternity-floating-panel canvas-angle-panel w-full overflow-hidden rounded-[var(--r-2xl)] border backdrop-blur-2xl"
            style={{
                background: theme.spatial.elevated,
                borderColor: theme.toolbar.border,
                color: theme.node.text,
                boxShadow: `0 28px 80px ${theme.spatial.shadow}`,
            }}
            onMouseDown={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
            onWheel={(event) => event.stopPropagation()}
        >
            <div className="flex h-11 items-center gap-2 border-b px-3" style={{ borderColor: theme.toolbar.border }}>
                <span className="grid size-7 shrink-0 place-items-center rounded-[var(--r-md)]" style={{ background: theme.toolbar.itemHover }}>
                    <Sun className="size-3.5" />
                </span>
                <span className="text-[var(--fs-caption)] font-semibold">打光调整</span>
                <span className="min-w-0 flex-1" />
                <Tooltip title="关闭（Esc）">
                    <button
                        type="button"
                        aria-label="关闭打光调整"
                        className="grid size-7 place-items-center rounded-full transition hover:bg-black/5 dark:hover:bg-white/10"
                        onClick={onClose}
                    >
                        <X className="size-3.5" />
                    </button>
                </Tooltip>
            </div>

            <div className="grid grid-cols-1 gap-2.5 p-2.5 sm:grid-cols-[264px_minmax(0,1fr)]">
                {/* 左侧：正/背面切换 + 直接点拖 2D 光位预览盘 + 6 方位快捷点选 */}
                <div className="flex flex-col gap-2">
                    <div className="canvas-angle-seg" role="group" aria-label="光源前后方位">
                        <button
                            type="button"
                            aria-pressed={hemisphere === "front"}
                            onClick={() => handleHemisphereChange("front")}
                        >
                            正面主光
                        </button>
                        <button
                            type="button"
                            aria-pressed={hemisphere === "back"}
                            onClick={() => handleHemisphereChange("back")}
                        >
                            背面逆光
                        </button>
                    </div>

                    <LightingStagePad
                        imageSrc={resolvedSrc}
                        padPoint={padPoint}
                        hemisphere={hemisphere}
                        lightColor={activeColorHex}
                        presetTint={activePreset?.color}
                        brightness={options.brightness}
                        rimLight={options.rimLight}
                        darkSurface={themeName === "dark"}
                        directionLabel={directionSummary}
                        onPointChange={handlePadPoint}
                        onImageError={handleImageError}
                    />

                    <div className="grid grid-cols-3 gap-1" role="group" aria-label="快捷光位">
                        {LIGHT_POSITIONS.map((pos) => {
                            const selected = options.azimuth === pos.azimuth && options.elevation === pos.elevation;
                            return (
                                <button
                                    key={pos.label}
                                    type="button"
                                    aria-pressed={selected}
                                    className="h-7 rounded-[var(--r-md)] border text-[var(--fs-label)] font-medium transition-colors"
                                    style={{
                                        background: selected ? theme.node.activeStroke : theme.toolbar.itemHover,
                                        borderColor: selected ? theme.node.activeStroke : theme.toolbar.border,
                                        color: selected ? theme.node.panel : theme.node.text,
                                    }}
                                    onClick={() => handlePositionPreset(pos.azimuth, pos.elevation)}
                                >
                                    {pos.label}
                                </button>
                            );
                        })}
                    </div>
                </div>

                {/* 右侧：光色 / 亮度 / 轮廓光 / 氛围预设 / 简短补充说明 */}
                <div
                    className="flex min-w-0 flex-col justify-start gap-3 rounded-[var(--r-lg)] border p-3"
                    style={{ background: theme.toolbar.itemHover, borderColor: theme.toolbar.border }}
                >
                    <div className="space-y-3">
                        {/* 光色选择 */}
                        <div className="space-y-1.5">
                            <div className="flex items-center justify-between text-[var(--fs-label)]">
                                <span className="font-medium" style={{ color: theme.node.muted }}>光色</span>
                                <span className="font-medium" style={{ color: theme.node.text }}>
                                    {LIGHT_COLOR_PRESETS.find((item) => item.hex.toLowerCase() === activeColorHex.toLowerCase())?.label || activeColorHex.toUpperCase()}
                                </span>
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5">
                                {LIGHT_COLOR_PRESETS.map((preset) => {
                                    const selected = activeColorHex.toLowerCase() === preset.hex.toLowerCase();
                                    return (
                                        <Tooltip key={preset.id} title={preset.label}>
                                            <button
                                                type="button"
                                                aria-label={`光色：${preset.label}`}
                                                aria-pressed={selected}
                                                className="grid size-7 place-items-center rounded-full border transition-transform hover:scale-105"
                                                style={{
                                                    borderColor: selected ? theme.node.activeStroke : theme.toolbar.border,
                                                    boxShadow: selected ? `0 0 0 2px ${theme.accent.primarySoft}` : undefined,
                                                }}
                                                onClick={() => updateOption("lightColor", preset.hex)}
                                            >
                                                <span
                                                    className="size-5 rounded-full border border-black/15"
                                                    style={{ background: preset.hex }}
                                                />
                                            </button>
                                        </Tooltip>
                                    );
                                })}
                                <Tooltip title="自定义光色">
                                    <label
                                        className="relative grid size-7 cursor-pointer place-items-center overflow-hidden rounded-full border transition-transform hover:scale-105"
                                        style={{
                                            borderColor: isCustomColor ? theme.node.activeStroke : theme.toolbar.border,
                                            boxShadow: isCustomColor ? `0 0 0 2px ${theme.accent.primarySoft}` : undefined,
                                        }}
                                    >
                                        <span
                                            aria-hidden="true"
                                            className="size-5 rounded-full border border-black/15"
                                            style={{
                                                background: isCustomColor
                                                    ? activeColorHex
                                                    : "conic-gradient(from 0deg, #f87171, #fbbf24, #34d399, #38bdf8, #a78bfa, #f472b6, #f87171)",
                                            }}
                                        />
                                        <input
                                            type="color"
                                            aria-label="自定义光色"
                                            value={activeColorHex}
                                            onChange={(event) => updateOption("lightColor", event.target.value)}
                                            className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
                                        />
                                    </label>
                                </Tooltip>
                            </div>
                        </div>

                        {/* 亮度与轮廓光 */}
                        <div className="space-y-1">
                            <div className="grid h-7 grid-cols-[56px_minmax(0,1fr)_42px] items-center gap-2">
                                <span className="text-[var(--fs-label)] font-medium" style={{ color: theme.node.muted }}>主光亮度</span>
                                <Slider
                                    className="canvas-angle-slider m-0"
                                    min={0}
                                    max={100}
                                    value={options.brightness}
                                    tooltip={{ open: false }}
                                    onChange={(value) => updateOption("brightness", value)}
                                    aria-label="主光亮度"
                                />
                                <span className="text-right text-[var(--fs-label)] font-semibold tabular-nums">{options.brightness}%</span>
                            </div>
                            <div className="flex h-7 items-center justify-between">
                                <span className="text-[var(--fs-label)] font-medium" style={{ color: theme.node.muted }}>边缘轮廓光</span>
                                <Switch
                                    size="sm"
                                    checked={options.rimLight}
                                    onChange={(checked) => updateOption("rimLight", checked)}
                                    aria-label="边缘轮廓光"
                                />
                            </div>
                        </div>

                        {/* 氛围预设 */}
                        <div className="space-y-1.5">
                            <div className="flex items-center justify-between text-[var(--fs-label)]">
                                <span className="font-medium" style={{ color: theme.node.muted }}>氛围风格</span>
                                {activePreset ? (
                                    <button
                                        type="button"
                                        className="text-[var(--fs-label)] opacity-70 transition-opacity hover:opacity-100"
                                        onClick={() => updateOption("stylePreset", "")}
                                    >
                                        清除
                                    </button>
                                ) : null}
                            </div>
                            <div className="grid grid-cols-2 gap-1.5" role="group" aria-label="氛围风格">
                                {STYLE_PRESETS.map((preset) => {
                                    const selected = options.stylePreset === preset.id;
                                    return (
                                        <button
                                            key={preset.id}
                                            type="button"
                                            aria-pressed={selected}
                                            className="flex h-7 min-w-0 items-center gap-1.5 rounded-[var(--r-md)] border px-2 text-left text-[var(--fs-label)] font-medium transition-colors"
                                            style={{
                                                background: selected ? theme.node.activeStroke : theme.spatial.surface,
                                                borderColor: selected ? theme.node.activeStroke : theme.toolbar.border,
                                                color: selected ? theme.node.panel : theme.node.text,
                                            }}
                                            onClick={() => updateOption("stylePreset", selected ? "" : preset.id)}
                                        >
                                            <span
                                                aria-hidden="true"
                                                className="size-2.5 shrink-0 rounded-full border border-white/25"
                                                style={{ background: preset.color }}
                                            />
                                            <span className="truncate">{preset.name}</span>
                                        </button>
                                    );
                                })}
                            </div>
                        </div>
                    </div>

                    {/* 简洁的一行补充描述 */}
                    <input
                        type="text"
                        aria-label="补充打光说明"
                        value={customNote}
                        onChange={(event) => setCustomNote(event.target.value)}
                        onKeyDown={(event) => {
                            event.stopPropagation();
                            if (event.key === "Enter" && !event.nativeEvent.isComposing) void handleGenerate();
                        }}
                        placeholder="补充说明（可选，如：窗边柔光）"
                        className="h-8 w-full rounded-[var(--r-md)] border px-2.5 text-[var(--fs-label)] outline-none placeholder:opacity-55"
                        style={{
                            background: theme.spatial.surface,
                            borderColor: theme.toolbar.border,
                            color: theme.node.text,
                        }}
                    />
                </div>
            </div>

            <div className="flex h-11 items-center gap-2 border-t px-3" style={{ borderColor: theme.toolbar.border }}>
                <span className="min-w-0 flex-1 truncate text-[var(--fs-label)]" style={{ color: theme.node.muted }}>
                    <strong className="font-semibold" style={{ color: theme.node.text }}>{activePreset?.name || directionSummary}</strong>
                    <span className="ml-1.5 tabular-nums">· 亮度 {options.brightness}%{options.rimLight ? " · 轮廓光" : ""}</span>
                </span>
                <button
                    type="button"
                    disabled={submitting}
                    className="inline-flex h-8 shrink-0 items-center gap-1 rounded-[var(--dock-item-radius)] px-2 text-[var(--fs-label)] font-medium transition hover:bg-black/5 disabled:opacity-45 dark:hover:bg-white/10"
                    onClick={handleReset}
                >
                    <RotateCcw className="size-3.5" />
                    <span>重置</span>
                </button>
                <motion.button
                    type="button"
                    disabled={submitting}
                    whileHover={reducedMotion || submitting ? undefined : { y: -1 }}
                    whileTap={reducedMotion || submitting ? undefined : { scale: 0.97 }}
                    className="canvas-angle-generate inline-flex h-8 shrink-0 items-center gap-1.5 rounded-[var(--dock-item-radius)] px-3 text-[var(--fs-label)] font-semibold disabled:cursor-wait disabled:opacity-60"
                    style={{ background: theme.node.activeStroke, color: theme.node.panel }}
                    onClick={() => void handleGenerate()}
                >
                    {submitting ? <LoaderCircle className="size-3.5 animate-spin" /> : <Send className="size-3.5" />}
                    <span>{submitting ? "提交中" : "生成打光"}</span>
                </motion.button>
            </div>
        </SpotlightSurface>
    );
}

function LightingStagePad({
    imageSrc,
    padPoint,
    hemisphere,
    lightColor,
    presetTint,
    brightness,
    rimLight,
    darkSurface,
    directionLabel,
    onPointChange,
    onImageError,
}: {
    imageSrc: string;
    padPoint: { x: number; y: number };
    hemisphere: LightingHemisphere;
    lightColor: string;
    presetTint?: string;
    brightness: number;
    rimLight: boolean;
    darkSurface: boolean;
    directionLabel: string;
    onPointChange: (x: number, y: number) => void;
    onImageError: () => void;
}) {
    const padRef = useRef<HTMLDivElement>(null);
    const [dragging, setDragging] = useState(false);

    const updateFromPointer = (event: ReactPointerEvent<HTMLDivElement>) => {
        const rect = padRef.current?.getBoundingClientRect();
        if (!rect?.width || !rect.height) return;
        // 留出边缘 10% 给光球半径，让中心在 [10%, 90%] 内丝滑拖动不裁切
        const rx = ((event.clientX - rect.left) / rect.width - 0.5) / 0.4;
        const ry = (0.5 - (event.clientY - rect.top) / rect.height) / 0.4;
        const dist = Math.hypot(rx, ry);
        const clampedX = dist > 1 ? rx / dist : rx;
        const clampedY = dist > 1 ? ry / dist : ry;
        onPointChange(clampedX, clampedY);
    };

    const handleLeftPct = 50 + padPoint.x * 40;
    const handleTopPct = 50 - padPoint.y * 40;
    const rgb = hexToRgbTuple(lightColor);
    const presetRgb = presetTint ? hexToRgbTuple(presetTint) : null;
    const intensity = 0.25 + (brightness / 100) * 0.75;
    const imgBrightness = 0.65 + (brightness / 100) * 0.65;
    const oppositeLeftPct = 50 - padPoint.x * 36;
    const oppositeTopPct = 50 + padPoint.y * 36;

    const glowStyle: CSSProperties = {
        background: hemisphere === "front"
            ? `radial-gradient(circle at ${handleLeftPct}% ${handleTopPct}%, rgba(${rgb}, ${(0.62 * intensity).toFixed(2)}) 0%, rgba(${rgb}, ${(0.22 * intensity).toFixed(2)}) 40%, transparent 74%)`
            : `radial-gradient(circle at ${handleLeftPct}% ${handleTopPct}%, rgba(${rgb}, ${(0.52 * intensity).toFixed(2)}) 0%, rgba(${rgb}, ${(0.18 * intensity).toFixed(2)}) 34%, transparent 66%)`,
    };

    const shadowStyle: CSSProperties = {
        background: `radial-gradient(circle at ${oppositeLeftPct}% ${oppositeTopPct}%, rgba(0, 0, 0, ${(0.52 - (brightness / 100) * 0.26).toFixed(2)}) 0%, transparent 68%)`,
    };

    return (
        <div
            ref={padRef}
            role="slider"
            tabIndex={0}
            aria-label="主光位置"
            aria-valuetext={`${directionLabel}，亮度 ${brightness}%`}
            data-lighting-pad="true"
            className={`relative aspect-square w-full select-none overflow-hidden rounded-[var(--r-lg)] border touch-none outline-none focus-visible:ring-2 ${dragging ? "cursor-grabbing" : "cursor-crosshair"}`}
            style={{
                background: darkSurface ? "#16171a" : "#eceef2",
                borderColor: darkSurface ? "rgba(255,255,255,0.12)" : "rgba(15,23,42,0.12)",
            }}
            onPointerDown={(event) => {
                event.preventDefault();
                event.stopPropagation();
                event.currentTarget.setPointerCapture(event.pointerId);
                setDragging(true);
                updateFromPointer(event);
            }}
            onPointerMove={(event) => {
                if (!dragging) return;
                event.preventDefault();
                updateFromPointer(event);
            }}
            onPointerUp={(event) => {
                setDragging(false);
                if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                    event.currentTarget.releasePointerCapture(event.pointerId);
                }
            }}
            onPointerCancel={() => setDragging(false)}
            onKeyDown={(event) => {
                const step = 0.15;
                if (event.key === "ArrowLeft") { event.preventDefault(); onPointChange(Math.max(-1, padPoint.x - step), padPoint.y); }
                else if (event.key === "ArrowRight") { event.preventDefault(); onPointChange(Math.min(1, padPoint.x + step), padPoint.y); }
                else if (event.key === "ArrowUp") { event.preventDefault(); onPointChange(padPoint.x, Math.min(1, padPoint.y + step)); }
                else if (event.key === "ArrowDown") { event.preventDefault(); onPointChange(padPoint.x, Math.max(-1, padPoint.y - step)); }
            }}
        >
            {/* 引导圆环与十字准星 */}
            <svg
                aria-hidden="true"
                viewBox="0 0 200 200"
                className="pointer-events-none absolute inset-0 size-full"
                style={{ color: darkSurface ? "rgba(255,255,255,0.12)" : "rgba(15,23,42,0.12)" }}
            >
                <circle cx="100" cy="100" r="80" fill="none" stroke="currentColor" strokeWidth="1" strokeDasharray={hemisphere === "back" ? "4 4" : undefined} />
                <circle cx="100" cy="100" r="46" fill="none" stroke="currentColor" strokeWidth="1" opacity="0.6" />
                <line x1="20" y1="100" x2="180" y2="100" stroke="currentColor" strokeWidth="1" opacity="0.55" />
                <line x1="100" y1="20" x2="100" y2="180" stroke="currentColor" strokeWidth="1" opacity="0.55" />
            </svg>

            {/* 背面逆光层：画在主体后方，形成自然背光轮廓 */}
            {hemisphere === "back" ? (
                <div className="pointer-events-none absolute inset-0" style={glowStyle} />
            ) : null}

            {/* 真实原图预览主体 */}
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-9">
                <div
                    className="relative flex max-h-full max-w-full items-center justify-center overflow-hidden rounded-[var(--r-md)] shadow-lg transition-shadow duration-150"
                    style={{
                        boxShadow: rimLight || hemisphere === "back"
                            ? `0 0 0 1.5px rgba(${rgb}, 0.85), 0 0 22px rgba(${rgb}, ${(0.45 * intensity).toFixed(2)}), 0 10px 28px rgba(0,0,0,0.4)`
                            : "0 10px 26px rgba(0,0,0,0.32)",
                    }}
                >
                    {imageSrc ? (
                        <img
                            src={imageSrc}
                            alt="打光预览原图"
                            draggable={false}
                            onError={onImageError}
                            className="block max-h-[168px] max-w-[168px] object-contain"
                            style={{ filter: `brightness(${imgBrightness.toFixed(2)})` }}
                        />
                    ) : (
                        <div className="grid size-28 place-items-center bg-black/20 text-[var(--fs-label)] opacity-60">预览图加载中</div>
                    )}
                    {/* 氛围预设色罩 */}
                    {presetRgb ? (
                        <div
                            className="pointer-events-none absolute inset-0 mix-blend-soft-light"
                            style={{ background: `rgba(${presetRgb}, 0.35)` }}
                        />
                    ) : null}
                    {/* 主体表面受光与背光阴影 */}
                    <div className="pointer-events-none absolute inset-0 mix-blend-multiply" style={shadowStyle} />
                    {hemisphere === "front" ? (
                        <div className="pointer-events-none absolute inset-0 mix-blend-screen" style={glowStyle} />
                    ) : null}
                </div>
            </div>

            {/* 方位文字角标 */}
            <span className="pointer-events-none absolute left-2 top-2 rounded-[var(--r-sm)] bg-black/50 px-1.5 py-0.5 text-[var(--fs-label)] font-medium text-white/90 backdrop-blur-sm">
                {directionLabel}
            </span>

            {/* 光源到主体的方向虚线 */}
            <svg aria-hidden="true" viewBox="0 0 100 100" className="pointer-events-none absolute inset-0 size-full">
                <line
                    x1={handleLeftPct}
                    y1={handleTopPct}
                    x2="50"
                    y2="50"
                    stroke={`rgba(${rgb}, 0.55)`}
                    strokeWidth="0.7"
                    strokeDasharray="2 2"
                />
            </svg>

            {/* 可直接点拖的光源手柄 */}
            <div
                data-lighting-handle="true"
                className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2"
                style={{ left: `${handleLeftPct}%`, top: `${handleTopPct}%` }}
            >
                <span
                    className="grid size-7 place-items-center rounded-full border-2 transition-transform"
                    style={{
                        background: lightColor,
                        borderColor: hemisphere === "back" ? "rgba(255,255,255,0.95)" : "rgba(17,24,39,0.75)",
                        borderStyle: hemisphere === "back" ? "dashed" : "solid",
                        boxShadow: `0 0 ${Math.round(12 + intensity * 14)}px rgba(${rgb}, 0.9), 0 2px 8px rgba(0,0,0,0.45)`,
                        transform: dragging ? "scale(1.12)" : "scale(1)",
                    }}
                >
                    <Sun className="size-3.5 text-neutral-900" strokeWidth={2.2} />
                </span>
            </div>
        </div>
    );
}
