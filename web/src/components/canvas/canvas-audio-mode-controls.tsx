import { useEffect, useMemo, useRef, useState } from "react";
import { Button, Input, Segmented, Select } from "antd";
import { Film, Link2, Plus, Trash2, Upload } from "lucide-react";
import { nanoid } from "nanoid";

import {
    audioModeLabel,
    resolveVideoTranslationControlsSpec,
    type AudioModeBundle,
    type CanvasAudioBundleMode,
} from "@/lib/audio-mode-bundle";
import type { CanvasTheme } from "@/lib/canvas-theme";
import type { MediaCapability } from "@/lib/media-capabilities";
import type { CanvasNodeData, CanvasNodeMetadata } from "@/types/canvas";

type AuxMode = "none" | "glossaries" | "subtitle";

export function CanvasAudioModeSwitcher({
    bundle,
    selectedMode,
    theme,
    onChange,
}: {
    bundle: AudioModeBundle;
    selectedMode: CanvasAudioBundleMode;
    theme: CanvasTheme;
    onChange: (mode: CanvasAudioBundleMode) => void;
}) {
    if (bundle.availableModes.length <= 1) return null;
    return (
        <div
            role="tablist"
            aria-label="音频工作模式"
            data-canvas-no-drag
            className="inline-flex shrink-0 items-center gap-0.5 rounded-full p-0.5"
            style={{ background: theme.toolbar.itemHover }}
            onMouseDown={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
        >
            {bundle.availableModes.map((item) => {
                const active = selectedMode === item;
                return (
                    <button
                        key={item}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        className="h-5 cursor-pointer rounded-full px-2 text-[11px] font-medium leading-none transition-colors"
                        style={{
                            background: active ? theme.toolbar.activeBg : "transparent",
                            color: active ? theme.toolbar.activeText : theme.node.muted,
                        }}
                        onClick={() => onChange(item)}
                    >
                        {audioModeLabel(item)}
                    </button>
                );
            })}
        </div>
    );
}

export function CanvasAudioAutoDubbingBanner({ theme }: { theme: CanvasTheme }) {
    return (
        <div
            data-testid="canvas-audio-auto-dubbing-banner"
            className="mx-2.5 mb-1 mt-1 inline-flex w-fit items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium"
            style={{
                borderColor: theme.toolbar.border,
                background: theme.toolbar.itemHover,
                color: theme.node.text,
            }}
        >
            <Film className="size-3 shrink-0" aria-hidden="true" />
            <span>已连入视频 · 视频配音模式</span>
        </div>
    );
}

export function CanvasAudioTranslationInlineControls({
    node,
    capability,
    hasConnectedVideo,
    pickConnectActive,
    theme,
    onConfigChange,
    onTogglePickConnect,
}: {
    node: CanvasNodeData;
    capability?: MediaCapability;
    hasConnectedVideo: boolean;
    pickConnectActive: boolean;
    theme: CanvasTheme;
    onConfigChange: (nodeId: string, patch: Partial<CanvasNodeMetadata>) => void;
    onTogglePickConnect: () => void;
}) {
    const srtInputRef = useRef<HTMLInputElement>(null);

    const { languageOptions, enhancementOptions, defaultLanguage, defaultEnhancement } = useMemo(
        () => resolveVideoTranslationControlsSpec(capability),
        [capability],
    );

    const targetLanguage = node.metadata?.videoTranslationTargetLanguage || defaultLanguage;
    const dialogueEnhancement = node.metadata?.videoTranslationDialogueEnhancement || defaultEnhancement;
    const auxMode: AuxMode = node.metadata?.videoTranslationAuxMode || "none";
    const glossaries = node.metadata?.videoTranslationGlossaries?.length
        ? node.metadata.videoTranslationGlossaries
        : [{ source: "", target: "" }];
    const [glossaryRowKeys, setGlossaryRowKeys] = useState<string[]>(() =>
        Array.from({ length: glossaries.length }, () => nanoid()),
    );
    useEffect(() => {
        setGlossaryRowKeys((prev) => {
            if (prev.length === glossaries.length) return prev;
            if (prev.length > glossaries.length) return prev.slice(0, glossaries.length);
            return [...prev, ...Array.from({ length: glossaries.length - prev.length }, () => nanoid())];
        });
    }, [glossaries.length]);
    const subtitleText = node.metadata?.videoTranslationSubtitleText || "";

    const handleSrtFileChange = async (file?: File) => {
        if (!file) return;
        const text = (await file.text()).trim();
        onConfigChange(node.id, { videoTranslationAuxMode: "subtitle", videoTranslationSubtitleText: text });
    };

    return (
        <div
            data-testid="canvas-audio-translation-controls"
            className="space-y-2.5 px-2.5 py-2"
            onPointerDown={(event) => event.stopPropagation()}
            onMouseDown={(event) => event.stopPropagation()}
        >
            {!hasConnectedVideo ? (
                <div
                    className="flex items-center justify-between gap-2 rounded-[var(--r-md)] border px-2.5 py-1.5 text-xs"
                    style={{ borderColor: theme.toolbar.border, background: theme.toolbar.itemHover, color: theme.node.muted }}
                >
                    <span>将 1 个中/英文视频连入此节点，自动翻译并保留原音色与双语字幕</span>
                    <button
                        type="button"
                        className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md border px-2 py-0.5 text-xs font-medium transition-colors"
                        style={{
                            borderColor: pickConnectActive ? theme.node.activeStroke : theme.toolbar.border,
                            color: theme.node.text,
                            background: pickConnectActive ? theme.toolbar.activeBg : "transparent",
                        }}
                        onClick={onTogglePickConnect}
                    >
                        <Link2 className="size-3" aria-hidden="true" />
                        <span>{pickConnectActive ? "点击画布视频…" : "连线视频"}</span>
                    </button>
                </div>
            ) : null}

            <div className="grid gap-2.5 sm:grid-cols-[1.25fr_1fr]">
                <div className="space-y-1">
                    <div className="text-xs font-medium" style={{ color: theme.node.muted }}>
                        目标语言（{languageOptions.length} 种）
                    </div>
                    <Select
                        size="small"
                        showSearch
                        optionFilterProp="label"
                        className="w-full"
                        value={targetLanguage}
                        options={languageOptions}
                        onChange={(val) => onConfigChange(node.id, { videoTranslationTargetLanguage: String(val) })}
                    />
                </div>
                <div className="space-y-1">
                    <div className="text-xs font-medium" style={{ color: theme.node.muted }}>
                        人声对白增强
                    </div>
                    <Segmented
                        size="small"
                        block
                        value={dialogueEnhancement}
                        options={enhancementOptions}
                        onChange={(val) => onConfigChange(node.id, { videoTranslationDialogueEnhancement: String(val) })}
                    />
                </div>
            </div>

            <div
                className="space-y-2 rounded-[var(--r-md)] border px-2.5 py-2"
                style={{ borderColor: theme.toolbar.border, background: theme.toolbar.itemHover }}
            >
                <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium" style={{ color: theme.node.muted }}>
                        翻译辅助（二选一）
                    </span>
                    <Segmented
                        size="small"
                        value={auxMode}
                        options={[
                            { label: "无", value: "none" },
                            { label: "术语表", value: "glossaries" },
                            { label: "目标字幕 SRT", value: "subtitle" },
                        ]}
                        onChange={(val) => onConfigChange(node.id, { videoTranslationAuxMode: val as AuxMode })}
                    />
                </div>

                {auxMode === "glossaries" ? (
                    <div className="space-y-1.5 pt-0.5">
                        {glossaries.map((entry, idx) => (
                            <div key={glossaryRowKeys[idx] ?? `glossary-row-${idx}`} className="flex items-center gap-1.5">
                                <Input
                                    size="small"
                                    maxLength={50}
                                    placeholder="原文术语（≤50字）"
                                    value={entry.source}
                                    onKeyDown={(e) => e.stopPropagation()}
                                    onChange={(e) =>
                                        onConfigChange(node.id, {
                                            videoTranslationGlossaries: glossaries.map((row, i) =>
                                                i === idx ? { ...row, source: e.target.value } : row,
                                            ),
                                        })
                                    }
                                />
                                <Input
                                    size="small"
                                    maxLength={50}
                                    placeholder="目标译文（≤50字）"
                                    value={entry.target}
                                    onKeyDown={(e) => e.stopPropagation()}
                                    onChange={(e) =>
                                        onConfigChange(node.id, {
                                            videoTranslationGlossaries: glossaries.map((row, i) =>
                                                i === idx ? { ...row, target: e.target.value } : row,
                                            ),
                                        })
                                    }
                                />
                                <Button
                                    size="small"
                                    type="text"
                                    aria-label="删除术语"
                                    icon={<Trash2 className="size-3" />}
                                    disabled={glossaries.length <= 1}
                                    onClick={() => {
                                        setGlossaryRowKeys((prev) => prev.filter((_, i) => i !== idx));
                                        onConfigChange(node.id, {
                                            videoTranslationGlossaries: glossaries.filter((_, i) => i !== idx),
                                        });
                                    }}
                                />
                            </div>
                        ))}
                        <div className="flex items-center justify-between gap-2">
                            <Button
                                size="small"
                                type="dashed"
                                disabled={glossaries.length >= 20}
                                icon={<Plus className="size-3" />}
                                onClick={() => {
                                    if (glossaries.length >= 20) return;
                                    setGlossaryRowKeys((prev) => [...prev, nanoid()]);
                                    onConfigChange(node.id, {
                                        videoTranslationGlossaries: [...glossaries, { source: "", target: "" }],
                                    });
                                }}
                            >
                                添加术语
                            </Button>
                            <span className="text-xs tabular-nums" style={{ color: theme.node.muted }}>
                                {glossaries.length} / 20
                            </span>
                        </div>
                    </div>
                ) : null}

                {auxMode === "subtitle" ? (
                    <div className="space-y-1.5 pt-0.5">
                        <div className="flex items-center justify-between gap-2 text-xs">
                            <span style={{ color: theme.node.muted }}>目标语言 UTF-8 SRT（单段 ≤15 秒）</span>
                            <Button size="small" icon={<Upload className="size-3" />} onClick={() => srtInputRef.current?.click()}>
                                导入 .srt
                            </Button>
                            <input
                                ref={srtInputRef}
                                type="file"
                                accept=".srt,text/plain"
                                className="hidden"
                                onChange={(e) => {
                                    void handleSrtFileChange(e.target.files?.[0]);
                                    e.target.value = "";
                                }}
                            />
                        </div>
                        <textarea
                            rows={3}
                            value={subtitleText}
                            onChange={(e) => onConfigChange(node.id, { videoTranslationSubtitleText: e.target.value })}
                            onKeyDown={(e) => e.stopPropagation()}
                            placeholder={"1\n00:00:00,000 --> 00:00:03,000\nHello, welcome to BeefTV."}
                            className="thin-scrollbar w-full resize-none rounded-[var(--r-md)] border bg-transparent px-2.5 py-1.5 font-mono text-xs leading-5 outline-none"
                            style={{ borderColor: theme.node.stroke, color: theme.node.text }}
                        />
                    </div>
                ) : null}
            </div>
        </div>
    );
}
