import { useEffect, useRef, type ReactNode } from "react";
import { Button, Input, InputNumber, Progress, Select } from "antd";
import type { TextAreaRef } from "antd/es/input/TextArea";
import { Tooltip } from "@/components/ui/base/tooltip";
import { ArrowLeftToLine, Captions, Clapperboard, FolderArchive, Scissors, Trash2, Volume2, Wand2, X } from "lucide-react";

export type TimelineInlineFeedback = {
    tone: "info" | "success" | "warning" | "error";
    text: string;
};

function msToSec(ms: number): number {
    return Math.round(ms / 10) / 100;
}

function secToMs(sec: number): number {
    return Math.round(sec * 1000);
}

import type { CanvasTheme } from "@/lib/canvas-theme";
import {
    clampClipTransitionIn,
    effectiveClipSpeed,
    findAdjacentVisualNeighbors,
    maxAllowedTransitionDurationMs,
    requiredSourceDurationMs,
} from "@/lib/timeline/timeline-canonical-plan";
import { TIMELINE_SUBTITLE_PRESETS, resolveTimelineSubtitleStyle } from "@/lib/timeline/timeline-subtitle-presets";
import { MIN_CLIP_DURATION_MS, formatTimelineTime, getTimelineClipTitle } from "@/lib/timeline/timeline-view";
import type { CanvasNodeData } from "@/types/canvas";
import type { TimelineClip, TimelineProject, TimelineSubtitleOutputStyle, TimelineSubtitlePresetId, TimelineTransitionType } from "@/types/timeline";
import { SubtitleTimeInput } from "./subtitle-time-input";

const SPEED_PRESETS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4] as const;
const DEFAULT_TRANSITION_MS = 500;

export type CanvasTimelineInspectorProps = {
    draft: TimelineProject;
    nodes?: CanvasNodeData[];
    theme: CanvasTheme;
    durationMs: number;
    exporting: boolean;
    exportPercent: number;
    exportDetail: string;
    finalizingExport: boolean;
    saving: boolean;
    hasRenderableMedia: boolean;
    hasSubtitleTargetNode: boolean;
    selectedCount?: number;
    selectedSubtitleClip: TimelineClip | null;
    selectedMediaClip: TimelineClip | null;
    autoFocusSubtitleClipId?: string | null;
    onConsumeAutoFocusSubtitle?: () => void;
    inlineFeedback?: TimelineInlineFeedback | null;
    onDismissFeedback?: () => void;
    subtitleStyle?: TimelineSubtitleOutputStyle;
    onChangeSubtitleStyle?: (patch: Partial<TimelineSubtitleOutputStyle>) => void;
    onOpenSubtitleDialog?: (nodeId: string) => void;
    onUpdateClip: (clipId: string, patch: Partial<TimelineClip>) => void;
    onUpdateSelectedMediaNumbers: (patch: Partial<TimelineClip>) => void;
    onPreviewSelectedMediaNumbers: (patch: Partial<TimelineClip>) => void;
    onCommitMediaNumberGesture: () => void;
    onSnapAndCrossfade?: (clipId: string) => void;
    onSplitClipAtPlayhead: () => void;
    onSplitSubtitleClip?: (clipId: string) => void;
    onDeleteSelected?: () => void;
    onCloseGaps?: () => void;
    onClearSelection?: () => void;
    onAbortExport: () => void;
    onExport: () => void;
    onExportFcpxml?: () => void;
    projectExportAction?: ReactNode;
    onCreateAssembledNode: () => void;
    onClose: () => void;
    onSave: () => void;
};

export function CanvasTimelineInspector({
    draft,
    nodes = [],
    theme,
    durationMs,
    exporting,
    exportPercent,
    exportDetail,
    finalizingExport,
    saving,
    hasRenderableMedia,
    hasSubtitleTargetNode,
    selectedCount = 0,
    selectedSubtitleClip,
    selectedMediaClip,
    autoFocusSubtitleClipId,
    onConsumeAutoFocusSubtitle,
    inlineFeedback,
    onDismissFeedback,
    subtitleStyle,
    onChangeSubtitleStyle,
    onOpenSubtitleDialog,
    onUpdateClip,
    onUpdateSelectedMediaNumbers,
    onPreviewSelectedMediaNumbers,
    onCommitMediaNumberGesture,
    onSnapAndCrossfade,
    onSplitClipAtPlayhead,
    onSplitSubtitleClip,
    onDeleteSelected,
    onCloseGaps,
    onClearSelection,
    onAbortExport,
    onExport,
    onExportFcpxml,
    projectExportAction,
    onCreateAssembledNode,
    onClose,
    onSave,
}: CanvasTimelineInspectorProps) {
    const subtitleInputRef = useRef<TextAreaRef>(null);
    useEffect(() => {
        if (!autoFocusSubtitleClipId || selectedSubtitleClip?.id !== autoFocusSubtitleClipId) return;
        const timer = window.setTimeout(() => {
            subtitleInputRef.current?.focus({ cursor: "all" });
            onConsumeAutoFocusSubtitle?.();
        }, 30);
        return () => window.clearTimeout(timer);
    }, [autoFocusSubtitleClipId, onConsumeAutoFocusSubtitle, selectedSubtitleClip?.id]);

    const resolvedSubtitleStyle = resolveTimelineSubtitleStyle(subtitleStyle);
    const isMultiSelected = selectedCount > 1;
    const trackLabel = (trackId: string) => draft.tracks.find((track) => track.id === trackId)?.label || trackId;
    const isImageClip = selectedMediaClip?.kind === "image";
    const isVisualClip = selectedMediaClip?.kind === "video" || selectedMediaClip?.kind === "image";
    const supportsAudioControls = selectedMediaClip?.kind === "video" || selectedMediaClip?.kind === "audio";
    const effectiveSpeed = isImageClip ? 1 : effectiveClipSpeed(selectedMediaClip?.speed);

    const selectedMediaRightEdgeMs = selectedMediaClip ? selectedMediaClip.startMs + selectedMediaClip.durationMs : 0;
    const selectedMediaMinStartMs = selectedMediaClip
        ? (selectedMediaClip.sourceStartMs ? Math.max(0, selectedMediaClip.startMs - Math.floor(selectedMediaClip.sourceStartMs / effectiveSpeed)) : 0)
        : 0;
    const selectedMediaMaxStartMs = selectedMediaClip
        ? (isImageClip ? 3_600_000 : Math.max(selectedMediaMinStartMs, selectedMediaRightEdgeMs - MIN_CLIP_DURATION_MS))
        : 0;
    const selectedMediaSourceDurationMs = isImageClip ? undefined : selectedMediaClip?.sourceDurationMs;
    const selectedMediaMaxDurationMs = selectedMediaSourceDurationMs !== undefined
        ? Math.max(MIN_CLIP_DURATION_MS, Math.floor(Math.max(0, selectedMediaSourceDurationMs - (selectedMediaClip?.sourceStartMs || 0)) / effectiveSpeed))
        : 3_600_000;
    const selectedMediaMaxSourceStartMs = selectedMediaSourceDurationMs !== undefined
        ? Math.max(0, selectedMediaSourceDurationMs - requiredSourceDurationMs(selectedMediaClip?.durationMs || 0, effectiveSpeed))
        : 3_600_000;

    const volumePercent = Math.round((selectedMediaClip?.volume ?? 1) * 100);
    const fadeInMs = Math.max(0, Math.min(3000, Math.round(selectedMediaClip?.fadeInMs ?? 0)));
    const fadeOutMs = Math.max(0, Math.min(3000, Math.round(selectedMediaClip?.fadeOutMs ?? 0)));

    const speedOptions = (SPEED_PRESETS as readonly number[]).some((preset) => Math.abs(preset - effectiveSpeed) < 1e-6)
        ? SPEED_PRESETS.map((preset) => ({ value: preset, label: `${preset}x` }))
        : [...SPEED_PRESETS, effectiveSpeed]
            .slice()
            .sort((a, b) => a - b)
            .map((preset) => ({ value: preset, label: `${Number(preset.toFixed(2))}x` }));

    const adjacentPrevVisual = selectedMediaClip && isVisualClip
        ? findAdjacentVisualNeighbors(draft.clips, draft.tracks, selectedMediaClip.id, draft.output?.fps ?? 30).prev
        : null;
    const precedingGapVisual = selectedMediaClip && isVisualClip && !adjacentPrevVisual
        ? draft.clips
            .filter(
                (other) =>
                    other.id !== selectedMediaClip.id
                    && other.trackId === selectedMediaClip.trackId
                    && (other.kind === "video" || other.kind === "image")
                    && other.startMs + other.durationMs < selectedMediaClip.startMs,
            )
            .sort((a, b) => (b.startMs + b.durationMs) - (a.startMs + a.durationMs))[0] ?? null
        : null;
    const hasPrecedingGapVisual = Boolean(precedingGapVisual);
    const canCrossfadeAfterSnap = Boolean(
        precedingGapVisual
        && selectedMediaClip
        && maxAllowedTransitionDurationMs("crossfade", selectedMediaClip.durationMs, precedingGapVisual) >= MIN_CLIP_DURATION_MS,
    );
    const isDarkTheme = theme.accent.onPrimary === "#131313";

    const transitionType: "none" | TimelineTransitionType = selectedMediaClip?.transitionIn?.type ?? "none";
    const maxCrossfadeMs = selectedMediaClip && isVisualClip
        ? maxAllowedTransitionDurationMs("crossfade", selectedMediaClip.durationMs, adjacentPrevVisual)
        : 0;
    const maxDipMs = selectedMediaClip && isVisualClip
        ? maxAllowedTransitionDurationMs("dip_to_black", selectedMediaClip.durationMs, adjacentPrevVisual)
        : 0;
    const maxTransitionMs = transitionType === "crossfade"
        ? maxCrossfadeMs
        : transitionType === "dip_to_black"
            ? maxDipMs
            : 0;
    const minTransitionInputMs = Math.min(MIN_CLIP_DURATION_MS, Math.max(1, maxTransitionMs));
    const transitionDurationMs = maxTransitionMs > 0
        ? Math.max(1, Math.min(maxTransitionMs, Math.round(selectedMediaClip?.transitionIn?.durationMs ?? DEFAULT_TRANSITION_MS)))
        : 0;

    const handleChangeDuration = (value: number | null) => {
        if (!selectedMediaClip) return;
        const nextDurationMs = Math.max(MIN_CLIP_DURATION_MS, Math.min(selectedMediaMaxDurationMs, value ?? selectedMediaClip.durationMs));
        const patch: Partial<TimelineClip> = { durationMs: nextDurationMs };
        if (selectedMediaClip.transitionIn) {
            patch.transitionIn = clampClipTransitionIn(selectedMediaClip.transitionIn, nextDurationMs, adjacentPrevVisual);
        }
        onUpdateSelectedMediaNumbers(patch);
    };

    const handleChangeSpeed = (nextSpeed: number) => {
        if (!selectedMediaClip || !Number.isFinite(nextSpeed) || nextSpeed <= 0) return;
        const sourceSpan = requiredSourceDurationMs(selectedMediaClip.durationMs, effectiveSpeed);
        const maxSpan = selectedMediaSourceDurationMs !== undefined
            ? Math.max(MIN_CLIP_DURATION_MS, selectedMediaSourceDurationMs - (selectedMediaClip.sourceStartMs || 0))
            : sourceSpan;
        const clampedSpan = Math.min(sourceSpan, maxSpan);
        const nextDurationMs = Math.max(MIN_CLIP_DURATION_MS, Math.round(clampedSpan / nextSpeed));
        const patch: Partial<TimelineClip> = {
            speed: Math.abs(nextSpeed - 1) < 1e-6 ? undefined : nextSpeed,
            durationMs: nextDurationMs,
        };
        if (selectedMediaClip.transitionIn) {
            patch.transitionIn = clampClipTransitionIn(selectedMediaClip.transitionIn, nextDurationMs, adjacentPrevVisual);
        }
        onUpdateSelectedMediaNumbers(patch);
    };

    const handleChangeTransitionType = (nextType: "none" | TimelineTransitionType) => {
        if (!selectedMediaClip) return;
        if (nextType === "none") {
            onUpdateSelectedMediaNumbers({ transitionIn: undefined });
            return;
        }
        const limit = maxAllowedTransitionDurationMs(nextType, selectedMediaClip.durationMs, adjacentPrevVisual);
        if (limit < 1) {
            onUpdateSelectedMediaNumbers({ transitionIn: undefined });
            return;
        }
        const nextDur = Math.max(1, Math.min(limit, selectedMediaClip.transitionIn?.durationMs ?? DEFAULT_TRANSITION_MS));
        onUpdateSelectedMediaNumbers({ transitionIn: { type: nextType, durationMs: nextDur } });
    };

    return (
        <>
            {exporting ? (
                <div className="flex items-center gap-3 border-t px-4 py-2" style={{ borderColor: theme.toolbar.border, background: theme.toolbar.panel }}>
                    <div className="min-w-0 flex-1">
                        <Progress percent={exportPercent} size="small" format={() => exportDetail} />
                    </div>
                    <Button size="small" disabled={finalizingExport} onClick={onAbortExport}>
                        取消导出
                    </Button>
                </div>
            ) : null}

            {isMultiSelected ? (
                <div className="flex flex-wrap items-center gap-2 border-t px-4 py-2 text-xs leading-[18px]" style={{ borderColor: theme.toolbar.border, background: theme.toolbar.panel }}>
                    <span className="font-medium tabular-nums" style={{ color: theme.accent.primary }}>
                        已选中 {selectedCount} 个片段
                    </span>
                    <span style={{ color: theme.node.muted }}>拖动任意选中片段可整体平移，按 Delete / Backspace 批量删除</span>
                    <div className="ml-auto flex items-center gap-1.5">
                        {onCloseGaps ? (
                            <Button size="small" icon={<ArrowLeftToLine className="size-3.5" />} onClick={onCloseGaps}>
                                收紧空隙
                            </Button>
                        ) : null}
                        {onDeleteSelected ? (
                            <Button size="small" danger icon={<Trash2 className="size-3.5" />} onClick={onDeleteSelected}>
                                批量删除
                            </Button>
                        ) : null}
                        {onClearSelection ? (
                            <Button size="small" onClick={onClearSelection}>
                                取消选中
                            </Button>
                        ) : null}
                    </div>
                </div>
            ) : null}

            {!isMultiSelected && selectedSubtitleClip ? (
                <div className="border-t px-4 py-2" style={{ borderColor: theme.toolbar.border, background: theme.toolbar.panel }}>
                    <div className="mb-1.5 flex flex-wrap items-center gap-2 text-xs leading-[18px]">
                        <span className="font-medium" style={{ color: theme.accent.primary }}>
                            字幕编辑
                        </span>
                        <span style={{ color: theme.node.muted }}>保存后更新工程字幕</span>
                        {onChangeSubtitleStyle ? (
                            <Select
                                size="small"
                                aria-label="字幕预设样式"
                                className="w-28"
                                value={resolvedSubtitleStyle.preset}
                                options={TIMELINE_SUBTITLE_PRESETS.map((item) => ({ value: item.id, label: item.label }))}
                                onChange={(preset: TimelineSubtitlePresetId) => onChangeSubtitleStyle({ preset })}
                            />
                        ) : null}
                        <div className="ml-auto flex items-center gap-1.5">
                            {onSplitSubtitleClip ? (
                                <Tooltip title="按标点或播放头位置拆分成两条时间衔接的字幕">
                                    <Button
                                        size="small"
                                        icon={<Scissors className="size-3.5" />}
                                        disabled={selectedSubtitleClip.durationMs < MIN_CLIP_DURATION_MS * 2 || (selectedSubtitleClip.text || "").trim().length < 2}
                                        onClick={() => onSplitSubtitleClip(selectedSubtitleClip.id)}
                                    >
                                        拆分为两条
                                    </Button>
                                </Tooltip>
                            ) : null}
                            {onOpenSubtitleDialog && selectedSubtitleClip.nodeId && hasSubtitleTargetNode ? (
                                <Button size="small" icon={<Captions className="size-3.5" />} onClick={() => onOpenSubtitleDialog(selectedSubtitleClip.nodeId)}>
                                    精细编辑（SRT/高亮/样式）
                                </Button>
                            ) : null}
                        </div>
                    </div>
                    <div className="flex items-start gap-3">
                        <Input.TextArea
                            ref={subtitleInputRef}
                            autoSize={{ minRows: 1, maxRows: 3 }}
                            value={selectedSubtitleClip.text || ""}
                            placeholder="输入字幕文字（实时预览在画面中）"
                            className="flex-1"
                            onChange={(event) => onUpdateClip(selectedSubtitleClip.id, { text: event.target.value })}
                        />
                        <div className="flex shrink-0 items-center gap-1.5 text-xs leading-[18px] tabular-nums">
                            <SubtitleTimeInput
                                targetKey={`${selectedSubtitleClip.id}:start`}
                                value={msToSec(selectedSubtitleClip.startMs)}
                                precision={2}
                                step={0.1}
                                suffix="s"
                                ariaLabel="字幕起点"
                                className="w-[82px]"
                                onCommit={(startSec) => {
                                    const nextStartMs = Math.max(0, secToMs(startSec));
                                    const oldEndMs = selectedSubtitleClip.startMs + selectedSubtitleClip.durationMs;
                                    if (nextStartMs <= oldEndMs - MIN_CLIP_DURATION_MS) {
                                        const nextDurationMs = oldEndMs - nextStartMs;
                                        if (nextStartMs === selectedSubtitleClip.startMs && nextDurationMs === selectedSubtitleClip.durationMs) return;
                                        onUpdateClip(selectedSubtitleClip.id, { startMs: nextStartMs, durationMs: nextDurationMs });
                                        return;
                                    }
                                    if (nextStartMs === selectedSubtitleClip.startMs) return;
                                    onUpdateClip(selectedSubtitleClip.id, { startMs: nextStartMs });
                                }}
                            />
                            <span style={{ color: theme.node.muted }}>→</span>
                            <SubtitleTimeInput
                                targetKey={`${selectedSubtitleClip.id}:end`}
                                value={msToSec(selectedSubtitleClip.startMs + selectedSubtitleClip.durationMs)}
                                precision={2}
                                step={0.1}
                                suffix="s"
                                ariaLabel="字幕终点"
                                className="w-[82px]"
                                onCommit={(endSec) => {
                                    const nextDurationMs = Math.max(MIN_CLIP_DURATION_MS, secToMs(endSec) - selectedSubtitleClip.startMs);
                                    if (nextDurationMs === selectedSubtitleClip.durationMs) return;
                                    onUpdateClip(selectedSubtitleClip.id, { durationMs: nextDurationMs });
                                }}
                            />
                        </div>
                    </div>
                </div>
            ) : null}

            {!isMultiSelected && selectedMediaClip ? (
                <div className="border-t px-4 py-2" style={{ borderColor: theme.toolbar.border, background: theme.toolbar.panel }}>
                    <div className="mb-1.5 flex items-center gap-2 text-xs leading-[18px]">
                        <span className="font-medium" style={{ color: theme.accent.primary }}>
                            {isImageClip ? "图片片段" : selectedMediaClip.kind === "audio" ? "音频片段" : "视频片段"}
                        </span>
                        <span className="min-w-0 flex-1 truncate" style={{ color: theme.node.muted }}>
                            {getTimelineClipTitle(selectedMediaClip, nodes) || trackLabel(selectedMediaClip.trackId)}
                        </span>
                        {supportsAudioControls ? (
                            <span className="canvas-timeline-source-range shrink-0 rounded px-1.5 py-0.5 text-[11px] tabular-nums" style={{ background: theme.node.fill, color: theme.node.muted }}>
                                素材 {formatTimelineTime(selectedMediaClip.sourceStartMs || 0)}–{formatTimelineTime((selectedMediaClip.sourceStartMs || 0) + requiredSourceDurationMs(selectedMediaClip.durationMs, effectiveSpeed))}
                            </span>
                        ) : null}
                        <Button size="small" icon={<Scissors className="size-3.5" />} onClick={onSplitClipAtPlayhead}>
                            在播放头分割
                        </Button>
                    </div>
                    <div className="canvas-timeline-inspector-controls text-xs leading-[18px]">
                        <span className="inline-flex shrink-0 items-center gap-1.5">
                            <span className="font-medium" style={{ color: theme.node.muted }}>起点</span>
                            <InputNumber
                                size="small"
                                min={msToSec(selectedMediaMinStartMs)}
                                max={msToSec(selectedMediaMaxStartMs)}
                                step={0.1}
                                precision={2}
                                suffix="s"
                                aria-label="片段起点"
                                className="w-[82px]"
                                value={msToSec(selectedMediaClip.startMs)}
                                onChange={(value) => {
                                    const nextMs = value === null ? selectedMediaClip.startMs : secToMs(value);
                                    onUpdateSelectedMediaNumbers({ startMs: Math.max(selectedMediaMinStartMs, Math.min(selectedMediaMaxStartMs, nextMs)) });
                                }}
                            />
                        </span>
                        <span className="inline-flex shrink-0 items-center gap-1.5">
                            <span className="font-medium" style={{ color: theme.node.muted }}>时长</span>
                            <InputNumber
                                size="small"
                                min={msToSec(MIN_CLIP_DURATION_MS)}
                                max={msToSec(selectedMediaMaxDurationMs)}
                                step={0.1}
                                precision={2}
                                suffix="s"
                                aria-label="片段时长"
                                className="w-[82px]"
                                value={msToSec(selectedMediaClip.durationMs)}
                                onChange={(value) => handleChangeDuration(value === null ? null : secToMs(value))}
                            />
                        </span>
                        {supportsAudioControls ? (
                            <>
                                <span className="inline-flex shrink-0 items-center gap-1.5">
                                    <span className="font-medium" style={{ color: theme.node.muted }}>倍速</span>
                                    <Select
                                        size="small"
                                        aria-label="片段倍速"
                                        className="w-[70px]"
                                        value={effectiveSpeed}
                                        options={speedOptions}
                                        onChange={handleChangeSpeed}
                                    />
                                </span>
                                <span className="inline-flex shrink-0 items-center gap-1.5">
                                    <Volume2 className="size-3.5 shrink-0" style={{ color: theme.node.muted }} aria-hidden="true" />
                                    <span className="font-medium" style={{ color: theme.node.muted }}>音量</span>
                                    <input
                                        type="range"
                                        min={0}
                                        max={200}
                                        step={5}
                                        aria-label="片段音量滑块"
                                        className="h-4 w-16 cursor-pointer accent-[var(--color-primary)]"
                                        value={volumePercent}
                                        onChange={(event) => onPreviewSelectedMediaNumbers({ volume: Math.max(0, Math.min(2, Number(event.target.value) / 100)) })}
                                        onPointerUp={() => onCommitMediaNumberGesture()}
                                        onKeyUp={() => onCommitMediaNumberGesture()}
                                        onBlur={() => onCommitMediaNumberGesture()}
                                    />
                                    <InputNumber
                                        size="small"
                                        min={0}
                                        max={200}
                                        step={5}
                                        aria-label="片段音量"
                                        suffix="%"
                                        className="w-[70px]"
                                        value={volumePercent}
                                        onChange={(val) => onUpdateSelectedMediaNumbers({ volume: Math.max(0, Math.min(2, (val ?? 100) / 100)) })}
                                    />
                                </span>
                                <span className="inline-flex shrink-0 items-center gap-1.5">
                                    <span className="font-medium" style={{ color: theme.node.muted }}>淡入</span>
                                    <InputNumber
                                        size="small"
                                        min={0}
                                        max={3}
                                        step={0.1}
                                        precision={2}
                                        aria-label="淡入时长"
                                        suffix="s"
                                        className="w-[76px]"
                                        value={msToSec(fadeInMs)}
                                        onChange={(val) => onUpdateSelectedMediaNumbers({ fadeInMs: Math.max(0, Math.min(3000, secToMs(val ?? 0))) })}
                                    />
                                </span>
                                <span className="inline-flex shrink-0 items-center gap-1.5">
                                    <span className="font-medium" style={{ color: theme.node.muted }}>淡出</span>
                                    <InputNumber
                                        size="small"
                                        min={0}
                                        max={3}
                                        step={0.1}
                                        precision={2}
                                        aria-label="淡出时长"
                                        suffix="s"
                                        className="w-[76px]"
                                        value={msToSec(fadeOutMs)}
                                        onChange={(val) => onUpdateSelectedMediaNumbers({ fadeOutMs: Math.max(0, Math.min(3000, secToMs(val ?? 0))) })}
                                    />
                                </span>
                            </>
                        ) : (
                            <span style={{ color: theme.node.muted }}>
                                可拖动左右边缘或输入秒数调整图片展示时长
                            </span>
                        )}
                        {isVisualClip ? (
                            <span className="inline-flex shrink-0 items-center gap-1.5">
                                <span className="font-medium" style={{ color: theme.node.muted }}>入场转场</span>
                                <Select
                                    size="small"
                                    aria-label="入场转场"
                                    className="w-[96px]"
                                    value={transitionType}
                                    options={[
                                        { value: "none", label: "无" },
                                        {
                                            value: "crossfade",
                                            label: maxCrossfadeMs < MIN_CLIP_DURATION_MS ? "叠化（需衔接）" : "叠化",
                                            disabled: maxCrossfadeMs < MIN_CLIP_DURATION_MS,
                                        },
                                        { value: "dip_to_black", label: "黑场过渡", disabled: maxDipMs < 1 },
                                    ]}
                                    onChange={handleChangeTransitionType}
                                />
                                {transitionType !== "none" && maxTransitionMs > 0 ? (
                                    <InputNumber
                                        size="small"
                                        min={msToSec(minTransitionInputMs)}
                                        max={msToSec(maxTransitionMs)}
                                        step={0.1}
                                        precision={2}
                                        aria-label="转场时长"
                                        suffix="s"
                                        className="w-[76px]"
                                        value={msToSec(transitionDurationMs)}
                                        onChange={(val) => {
                                            const nextDur = Math.max(minTransitionInputMs, Math.min(maxTransitionMs, val === null ? DEFAULT_TRANSITION_MS : secToMs(val)));
                                            onUpdateSelectedMediaNumbers({ transitionIn: { type: transitionType, durationMs: nextDur } });
                                        }}
                                    />
                                ) : hasPrecedingGapVisual && onSnapAndCrossfade ? (
                                    <button
                                        type="button"
                                        className="rounded px-1.5 py-0.5 text-[11px] font-medium transition hover:opacity-85"
                                        style={{ background: theme.accent.primarySoft, color: theme.accent.primary }}
                                        onClick={() => onSnapAndCrossfade(selectedMediaClip.id)}
                                    >
                                        {canCrossfadeAfterSnap ? "贴紧前段以启用叠化" : "贴紧前一片段"}
                                    </button>
                                ) : null}
                            </span>
                        ) : null}
                    </div>
                </div>
            ) : null}

            <div className="media-editor-footer flex flex-wrap items-center gap-3" style={{ borderColor: theme.toolbar.border, background: theme.toolbar.panel }}>
                <span className="text-xs leading-[18px] tabular-nums" style={{ color: theme.node.muted }}>
                    总时长 {formatTimelineTime(durationMs)} · {draft.clips.length} 个片段 · {draft.tracks.length} 条轨道
                </span>
                {inlineFeedback ? (
                    <div
                        role={inlineFeedback.tone === "error" || inlineFeedback.tone === "warning" ? "alert" : "status"}
                        data-timeline-inline-feedback={inlineFeedback.tone}
                        title={inlineFeedback.text}
                        className="inline-flex max-w-full items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs leading-[18px]"
                        style={{
                            borderColor: inlineFeedback.tone === "error"
                                ? (isDarkTheme ? "rgba(248, 113, 113, 0.45)" : "rgba(185, 28, 28, 0.35)")
                                : inlineFeedback.tone === "warning"
                                    ? (isDarkTheme ? "rgba(252, 211, 77, 0.4)" : "rgba(146, 64, 14, 0.3)")
                                    : theme.toolbar.border,
                            background: inlineFeedback.tone === "error"
                                ? (isDarkTheme ? "rgba(239, 68, 68, 0.16)" : "rgba(220, 38, 38, 0.08)")
                                : inlineFeedback.tone === "warning"
                                    ? theme.accent.warningSoft
                                    : theme.node.fill,
                            color: inlineFeedback.tone === "error"
                                ? (isDarkTheme ? "#fca5a5" : "#b91c1c")
                                : inlineFeedback.tone === "warning"
                                    ? theme.accent.warningText
                                    : theme.node.text,
                        }}
                    >
                        <span className="break-words">{inlineFeedback.text}</span>
                        {onDismissFeedback ? (
                            <button
                                type="button"
                                aria-label="关闭提示"
                                className="shrink-0 opacity-70 transition hover:opacity-100"
                                onClick={onDismissFeedback}
                            >
                                <X className="size-3" />
                            </button>
                        ) : null}
                    </div>
                ) : null}
                <div className="ml-auto flex items-center gap-2">
                    <Button size="small" type="primary" icon={<Clapperboard className="size-3.5" />} loading={exporting} disabled={!hasRenderableMedia} onClick={onExport}>
                        导出成片
                    </Button>
                    {projectExportAction !== undefined ? (
                        projectExportAction
                    ) : onExportFcpxml ? (
                        <Tooltip title="导出 FCPXML 工程 + 有序素材 + SRT 字幕包，可直接导入达芬奇 / Final Cut Pro / Premiere 精剪">
                            <Button size="small" icon={<FolderArchive className="size-3.5" />} loading={exporting} disabled={!hasRenderableMedia} onClick={onExportFcpxml}>
                                导出剪辑工程
                            </Button>
                        </Tooltip>
                    ) : null}
                    <Tooltip title="将当前时间线渲染为新视频节点放到画布（保留原视频素材）">
                        <Button size="small" icon={<Wand2 className="size-3.5" />} loading={exporting} disabled={!hasRenderableMedia} onClick={onCreateAssembledNode}>
                            生成新片段
                        </Button>
                    </Tooltip>
                    <Button size="small" disabled={saving || finalizingExport} onClick={onClose}>
                        取消
                    </Button>
                    <Tooltip title="保存时间线并同步字幕与样式到对应画布视频节点；画面裁剪/拼接等请点「生成新片段」输出到画布">
                        <Button size="small" type="primary" loading={saving} disabled={saving || exporting || !draft.clips.length} onClick={onSave}>
                            保存
                        </Button>
                    </Tooltip>
                </div>
            </div>
        </>
    );
}
