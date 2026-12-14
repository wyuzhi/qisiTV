import { Button, Popover, Segmented } from "antd";
import { Captions, Keyboard, Sparkles } from "lucide-react";

import { CanvasCatalogModelPicker } from "@/components/canvas/canvas-catalog-model-picker";
import { navigateToSettings } from "@/lib/settings-navigation";
import type { CanvasTheme } from "@/lib/canvas-theme";
import {
    buildTranscriptionPickerOptions,
    describeTranscriptionMode,
} from "@/lib/timeline/transcription-model-selection";
import {
    TIMELINE_SUBTITLE_POSITIONS,
    TIMELINE_SUBTITLE_PRESETS,
    TIMELINE_SUBTITLE_SCALES,
    resolveTimelineSubtitleStyle,
} from "@/lib/timeline/timeline-subtitle-presets";
import type { AutoSubtitleScope } from "./use-timeline-auto-subtitle";
import type { SubtitlePosition, TimelineSubtitleOutputStyle, TimelineSubtitlePresetId, TimelineSubtitleScale } from "@/types/timeline";

type AutoSubtitlePopoverProps = {
    theme: CanvasTheme;
    models: Array<{ value: string; label: string }>;
    model: string;
    onModelChange: (model: string) => void;
    localWhisperConfigured: boolean | null;
    loadingModels: boolean;
    onRefreshModels: () => void;
    onOpen?: () => void;
    running: boolean;
    status: string;
    targetsCount: number;
    fromSelection: boolean;
    scope?: AutoSubtitleScope;
    onScopeChange?: (scope: AutoSubtitleScope) => void;
    hasSelectedTargets?: boolean;
    hasAudioTargets?: boolean;
    hasVideoTargets?: boolean;
    hasOverlappingTargets?: boolean;
    onRun: () => void;
    onCancel: () => void;
    subtitleStyle?: TimelineSubtitleOutputStyle;
    onChangeSubtitleStyle: (patch: Partial<TimelineSubtitleOutputStyle>) => void;
};

export function CanvasTimelineAutoSubtitlePopover({
    theme,
    models,
    model,
    onModelChange,
    localWhisperConfigured,
    loadingModels,
    onRefreshModels,
    onOpen,
    running,
    status,
    targetsCount,
    fromSelection,
    scope = "all_unmuted",
    onScopeChange,
    hasSelectedTargets = false,
    hasAudioTargets = true,
    hasVideoTargets = true,
    hasOverlappingTargets = false,
    onRun,
    onCancel,
    subtitleStyle,
    onChangeSubtitleStyle,
}: AutoSubtitlePopoverProps) {
    const resolved = resolveTimelineSubtitleStyle(subtitleStyle);

    const localWhisperMissing = !model && localWhisperConfigured === false;

    const content = (
        <div
            data-canvas-no-zoom
            className="flex w-80 flex-col gap-3 text-xs"
            onPointerDown={(event) => event.stopPropagation()}
        >
            <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between">
                    <span className="font-medium" style={{ color: theme.node.text }}>自动识别字幕</span>
                    <span className="tabular-nums" style={{ color: theme.node.muted }}>
                        {targetsCount > 0
                            ? (fromSelection ? `已选 ${targetsCount} 段音视频` : scope === "audio" ? `音频轨 ${targetsCount} 段` : scope === "video" ? `视频轨 ${targetsCount} 段` : `未静音 ${targetsCount} 段`)
                            : "无可识别音视频"}
                    </span>
                </div>
                {onScopeChange ? (
                    <Segmented
                        size="small"
                        block
                        aria-label="字幕识别范围"
                        disabled={running}
                        value={scope}
                        onChange={(value) => onScopeChange(value as AutoSubtitleScope)}
                        options={[
                            { label: "未静音", value: "all_unmuted" },
                            { label: "仅选中", value: "selected", disabled: !hasSelectedTargets },
                            { label: "仅音频", value: "audio", disabled: !hasAudioTargets },
                            { label: "仅视频", value: "video", disabled: !hasVideoTargets },
                        ]}
                    />
                ) : null}
                {hasOverlappingTargets ? (
                    <div className="text-[11px] leading-4" style={{ color: "var(--status-warning, #f59e0b)" }}>
                        当前范围包含时间重叠的音视频，建议切到「仅音频」或「仅选中」避免字幕重叠。
                    </div>
                ) : null}
                <div className="flex items-center gap-1.5">
                    <div className="min-w-0 flex-1">
                        <CanvasCatalogModelPicker
                            label="转写模型"
                            capability="audio"
                            preferenceKey="transcription"
                            value={model}
                            onChange={onModelChange}
                            disabled={running || loadingModels}
                            options={buildTranscriptionPickerOptions(models, localWhisperConfigured)}
                        />
                    </div>
                    <Button size="small" loading={loadingModels} disabled={running} onClick={onRefreshModels}>
                        刷新
                    </Button>
                </div>
                <div className="flex flex-col items-start gap-1 text-[12px] leading-[18px]" style={{ color: theme.node.muted }}>
                    <span>
                        {describeTranscriptionMode({
                            model,
                            modelsCount: models.length,
                            localWhisperConfigured,
                            surface: "timeline",
                        })}
                    </span>
                    {localWhisperConfigured === false && !model ? (
                        <Button size="small" type="link" className="h-auto px-0 text-[12px]" onClick={() => navigateToSettings({ section: "general" })}>
                            前往设置本地 Whisper 服务
                        </Button>
                    ) : null}
                </div>
                <div className="flex items-center gap-2">
                    <Button
                        size="small"
                        type="primary"
                        icon={<Sparkles className="size-3.5" />}
                        loading={running}
                        disabled={targetsCount === 0 || loadingModels || localWhisperMissing}
                        onClick={onRun}
                    >
                        {running ? "识别中…" : "开始识别字幕"}
                    </Button>
                    {running ? (
                        <Button size="small" onClick={onCancel}>
                            取消
                        </Button>
                    ) : null}
                </div>
                {status ? (
                    <div role="status" className="text-[12px] leading-[18px]" style={{ color: theme.accent.primary }}>
                        {status}
                    </div>
                ) : null}
            </div>

            <div className="flex flex-col gap-2 border-t pt-2.5" style={{ borderColor: theme.toolbar.border }}>
                <span className="font-medium" style={{ color: theme.node.text }}>字幕样式（实时预览并烧录进成片）</span>
                <div className="grid grid-cols-2 gap-1.5" role="radiogroup" aria-label="字幕样式预设">
                    {TIMELINE_SUBTITLE_PRESETS.map((preset) => {
                        const active = resolved.preset === preset.id;
                        return (
                            <button
                                key={preset.id}
                                type="button"
                                role="radio"
                                aria-checked={active}
                                onClick={() => onChangeSubtitleStyle({ preset: preset.id as TimelineSubtitlePresetId })}
                                className="flex flex-col items-start gap-0.5 rounded-md border px-2 py-1.5 text-left transition hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-primary)]"
                                style={{
                                    borderColor: active ? theme.accent.primary : theme.toolbar.border,
                                    background: active ? theme.accent.primarySoft : theme.node.fill,
                                }}
                            >
                                <span
                                    className="rounded px-1.5 py-0.5 text-[12px] font-semibold leading-tight"
                                    style={{
                                        color: preset.fillColor,
                                        background: preset.boxFill || "#1e222b",
                                        textShadow: preset.strokeFactor > 0 && preset.strokeColor !== "transparent"
                                            ? `0 0 2px ${preset.strokeColor}, 0 0 3px ${preset.strokeColor}`
                                            : preset.shadowColor
                                              ? `0 1px 3px ${preset.shadowColor}`
                                              : undefined,
                                    }}
                                >
                                    {preset.label}
                                </span>
                                <span className="text-[12px] leading-tight" style={{ color: theme.node.muted }}>
                                    {preset.description}
                                </span>
                            </button>
                        );
                    })}
                </div>
                <div className="flex items-center justify-between gap-2">
                    <span style={{ color: theme.node.muted }}>位置</span>
                    <Segmented<SubtitlePosition>
                        size="small"
                        aria-label="字幕位置"
                        value={resolved.position}
                        options={TIMELINE_SUBTITLE_POSITIONS.map((item) => ({ label: item.label, value: item.value }))}
                        onChange={(position) => onChangeSubtitleStyle({ position })}
                    />
                </div>
                <div className="flex items-center justify-between gap-2">
                    <span style={{ color: theme.node.muted }}>字号</span>
                    <Segmented<TimelineSubtitleScale>
                        size="small"
                        aria-label="字幕字号"
                        value={resolved.scale}
                        options={TIMELINE_SUBTITLE_SCALES.map((item) => ({ label: item.label, value: item.value }))}
                        onChange={(scale) => onChangeSubtitleStyle({ scale })}
                    />
                </div>
            </div>
        </div>
    );

    return (
        <Popover
            trigger="click"
            placement="bottomLeft"
            zIndex={1120}
            styles={{
                container: {
                    background: theme.node.panel,
                    border: `1px solid ${theme.toolbar.border}`,
                    boxShadow: theme.node.hoverShadow,
                },
            }}
            content={content}
            onOpenChange={(nextOpen) => { if (nextOpen) onOpen?.(); }}
        >
            <Button size="small" icon={<Captions className="size-3.5" />} loading={running}>
                自动字幕
            </Button>
        </Popover>
    );
}

const TIMELINE_SHORTCUT_ITEMS: ReadonlyArray<{ keys: string; desc: string }> = [
    { keys: "Space", desc: "播放 / 暂停预览" },
    { keys: "Q", desc: "向左裁剪（裁掉播放头左侧）" },
    { keys: "W", desc: "向右裁剪（裁掉播放头右侧）" },
    { keys: "Ctrl / ⌘ + B", desc: "在播放头处分割片段" },
    { keys: "← / →", desc: "逐帧前进 / 后退（加 Shift 步进 1 秒）" },
    { keys: "Ctrl / ⌘ + 滚轮", desc: "以指针为中心缩放时间轴" },
    { keys: "Delete / Backspace", desc: "删除当前选中片段" },
    { keys: "Ctrl / ⌘ + Z", desc: "撤销（加 Shift 重做）" },
    { keys: "Shift / ⌘ 点击 · 框选", desc: "多选片段并一起拖动或批量删除" },
];

export function CanvasTimelineShortcutsPopover({ theme }: { theme: CanvasTheme }) {
    const content = (
        <div
            data-canvas-no-zoom
            className="flex w-72 flex-col gap-1.5 text-xs"
            onPointerDown={(event) => event.stopPropagation()}
        >
            <div className="mb-0.5 font-medium" style={{ color: theme.node.text }}>时间线快捷键</div>
            {TIMELINE_SHORTCUT_ITEMS.map((item) => (
                <div key={item.keys} className="flex items-center justify-between gap-2 leading-5">
                    <span style={{ color: theme.node.muted }}>{item.desc}</span>
                    <kbd
                        className="shrink-0 rounded border px-1.5 py-0.5 font-mono text-[12px] leading-none"
                        style={{ borderColor: theme.toolbar.border, background: theme.node.fill, color: theme.node.text }}
                    >
                        {item.keys}
                    </kbd>
                </div>
            ))}
        </div>
    );

    return (
        <Popover
            trigger="click"
            placement="bottomRight"
            zIndex={1120}
            styles={{
                container: {
                    background: theme.node.panel,
                    border: `1px solid ${theme.toolbar.border}`,
                    boxShadow: theme.node.hoverShadow,
                },
            }}
            content={content}
        >
            <Button size="small" aria-label="查看快捷键" title="时间线快捷键" icon={<Keyboard className="size-3.5" />} />
        </Popover>
    );
}
