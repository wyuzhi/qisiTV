import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Button, Select, Switch } from "antd";
import { Pause, Play, Plus } from "lucide-react";

import {
    TIMELINE_FPS_OPTIONS,
    TIMELINE_OUTPUT_PRESETS,
    applyOutputPreset,
    getOutputPresetKey,
    resolveEffectiveOutputOptions,
    type TimelineOutputPresetKey,
} from "@/lib/timeline/timeline-output-presets";
import {
    TIMELINE_SUBTITLE_PRESETS,
    resolveTimelineSubtitleStyle,
} from "@/lib/timeline/timeline-subtitle-presets";
import { canvasThemes } from "@/lib/canvas-theme";
import { acquireCanvasVideoSource } from "@/services/canvas-video-source";
import { resolveImageUrl } from "@/services/image-storage";
import { findAdjacentVisualNeighbors, resolvePreviewCrossfade } from "@/lib/timeline/timeline-canonical-plan";
import { formatTimelineTime, getTimelineClipTitle, getTimelinePreviewMediaSource, getTimelinePreviewPlaceholder, resolveActiveVisualClip } from "@/lib/timeline/timeline-view";
import { rasterizeTimelineSubtitle } from "@/lib/timeline/timeline-subtitle-image";
import { useTimelinePreviewPlayback } from "@/hooks/use-timeline-preview-playback";
import type { TimelineClip, TimelineProject, TimelineSubtitlePresetId, TimelineTrack } from "@/types/timeline";
import type { CanvasNodeData } from "@/types/canvas";

type CanvasTheme = (typeof canvasThemes)[keyof typeof canvasThemes];

type CanvasTimelinePreviewProps = {
    clips: TimelineClip[];
    tracks?: TimelineTrack[];
    output?: TimelineProject["output"];
    nodes: CanvasNodeData[];
    playheadMs: number;
    seekSeq?: number;
    playing: boolean;
    theme: CanvasTheme;
    onTogglePlay: () => void;
    onRequestPause: () => void;
    onPlayheadChange: (ms: number) => void;
    onUpdateOutput?: (next: TimelineProject["output"]) => void;
    onAddManualSubtitle?: () => void;
    onSelectSubtitleClip?: (clipId: string) => void;
};

const EMPTY_TRACKS: TimelineTrack[] = [];

type TimelinePreviewMediaProps = {
    clip: TimelineClip;
    nodes: CanvasNodeData[];
    videoRef: RefObject<HTMLVideoElement | null>;
    opacity: number;
    mediaOpacity: number;
    outgoing: boolean;
    syncVideo: (forceSeek?: boolean) => void;
    onSourceError: (clip: TimelineClip, outgoing: boolean, hasSource: boolean) => void;
};

function TimelinePreviewMedia({ clip, nodes, videoRef, opacity, mediaOpacity, outgoing, syncVideo, onSourceError }: TimelinePreviewMediaProps) {
    const { storageKey, fallback } = getTimelinePreviewMediaSource(clip, nodes);
    const hasSource = Boolean(storageKey || fallback);
    const key = JSON.stringify([clip.kind, storageKey, fallback]);
    const [resolved, setResolved] = useState<{ key: string; url: string }>();
    const sourceContext = useRef({ clip, outgoing, onSourceError });
    sourceContext.current = { clip, outgoing, onSourceError };

    useEffect(() => {
        const controller = new AbortController();
        let release: (() => void) | undefined;
        const fail = () => {
            if (controller.signal.aborted) return;
            setResolved({ key, url: "" });
            const context = sourceContext.current;
            context.onSourceError(context.clip, context.outgoing, hasSource);
        };
        if (!hasSource) {
            fail();
        } else if (clip.kind === "video") {
            void acquireCanvasVideoSource(storageKey, fallback, controller.signal).then((source) => {
                if (controller.signal.aborted) { source.release(); return; }
                release = source.release;
                setResolved({ key, url: source.url });
            }).catch(fail);
        } else {
            void resolveImageUrl(storageKey, fallback).then((url) => {
                if (controller.signal.aborted) return;
                if (url) setResolved({ key, url });
                else fail();
            }).catch(fail);
        }
        return () => { controller.abort(); release?.(); };
    }, [clip.kind, fallback, hasSource, key, storageKey]);

    const url = resolved?.key === key ? resolved.url : "";
    return (
        <div className="absolute inset-0 grid place-items-center bg-black" style={{ opacity }}>
            {url && clip.kind === "video" ? (
                <video
                    key={key}
                    ref={videoRef}
                    className="block h-full w-full object-contain"
                    style={{ opacity: mediaOpacity }}
                    src={url}
                    playsInline
                    preload="auto"
                    onLoadedMetadata={() => syncVideo(true)}
                    onCanPlay={() => syncVideo(false)}
                    onError={() => syncVideo(false)}
                />
            ) : url ? (
                <img className="block h-full w-full object-contain" style={{ opacity: mediaOpacity }} src={url} alt={outgoing ? "" : clip.title || "图片片段"} data-timeline-image-preview />
            ) : !outgoing ? (
                <div className="px-4 text-center text-xs text-white/70">
                    {getTimelinePreviewPlaceholder({ hasClip: true, hasSource, hasVideoUrl: false, failed: resolved?.key === key })}
                </div>
            ) : null}
        </div>
    );
}

/**
 * 时间线弹窗的所见即所得预览：显示播放头所在视频或图片片段，并叠加当前字幕。
 * 同一时钟同步视频、静帧与独立音轨；右侧就近提供画幅/帧率/字幕烧录输出规格。
 */
export function CanvasTimelinePreview({
    clips,
    tracks = EMPTY_TRACKS,
    output,
    nodes,
    playheadMs,
    seekSeq,
    playing,
    theme,
    onTogglePlay,
    onRequestPause,
    onPlayheadChange,
    onUpdateOutput,
    onAddManualSubtitle,
    onSelectSubtitleClip,
}: CanvasTimelinePreviewProps) {
    const videoRef = useRef<HTMLVideoElement>(null);
    const outgoingVideoRef = useRef<HTMLVideoElement>(null);
    const [playbackError, setPlaybackError] = useState("");
    const [subtitleImage, setSubtitleImage] = useState<{ key: string; url?: string; error?: string } | null>(null);
    // 复用统一输出规格解析：显式预设直接透传，「自适应首素材」时按首个可见素材尺寸预览，缺省回退 1920×1080。
    const effectiveOutput = useMemo(
        () => resolveEffectiveOutputOptions({ version: 2, tracks, clips, durationMs: 0, output }, nodes),
        [clips, nodes, output, tracks],
    );
    const outputWidth = effectiveOutput.width || 1920;
    const outputHeight = effectiveOutput.height || 1080;
    const activeVisualClip = useMemo(
        () => resolveActiveVisualClip(clips, tracks, playheadMs),
        [clips, playheadMs, tracks],
    );
    const crossfade = resolvePreviewCrossfade(activeVisualClip, clips, tracks, playheadMs, effectiveOutput.fps);
    const outgoingClip = crossfade?.outgoing;
    const visualOpacity = useMemo(() => {
        if (!activeVisualClip) return 1;
        const { prev, next } = findAdjacentVisualNeighbors(clips, tracks, activeVisualClip.id, effectiveOutput.fps || 30);
        let opacity = 1;
        const localMs = Math.max(0, playheadMs - activeVisualClip.startMs);
        if (activeVisualClip.transitionIn?.type === "dip_to_black") {
            const d = activeVisualClip.transitionIn.durationMs;
            const fadeInMs = prev ? d - Math.floor(d / 2) : d;
            if (fadeInMs > 0 && localMs < fadeInMs) {
                opacity = Math.min(opacity, localMs / fadeInMs);
            }
        }
        if (next?.transitionIn?.type === "dip_to_black") {
            const fadeOutMs = Math.floor(next.transitionIn.durationMs / 2);
            const remainingMs = activeVisualClip.durationMs - localMs;
            if (fadeOutMs > 0 && remainingMs < fadeOutMs) {
                opacity = Math.min(opacity, Math.max(0, remainingMs / fadeOutMs));
            }
        }
        return Math.max(0, Math.min(1, opacity));
    }, [activeVisualClip, clips, effectiveOutput.fps, playheadMs, tracks]);
    const visibleTracks = useMemo(() => new Map(tracks.map(track => [track.id, track.visible !== false])), [tracks]);
    const activeSubtitleClip = useMemo(
        () => clips.find((clip) => clip.kind === "subtitle" && visibleTracks.get(clip.trackId) !== false && playheadMs >= clip.startMs && playheadMs < clip.startMs + clip.durationMs && Boolean(clip.text?.trim())) || null,
        [clips, playheadMs, visibleTracks],
    );
    const subtitleText = output?.burnSubtitles === false ? "" : activeSubtitleClip?.text || "";
    const resolvedSubtitleStyle = useMemo(() => resolveTimelineSubtitleStyle(output?.subtitleStyle), [output?.subtitleStyle]);
    const subtitleStyleKey = `${resolvedSubtitleStyle.preset}|${resolvedSubtitleStyle.position}|${resolvedSubtitleStyle.scale}`;
    const subtitleKey = JSON.stringify([subtitleText, outputWidth, outputHeight, subtitleStyleKey]);

    useEffect(() => {
        if (!subtitleText) return;
        let cancelled = false;
        let url: string | undefined;
        void rasterizeTimelineSubtitle(subtitleText, outputWidth, outputHeight, output?.subtitleStyle).then((bytes) => {
            if (cancelled) return;
            url = URL.createObjectURL(new Blob([new Uint8Array(bytes).buffer], { type: "image/png" }));
            setSubtitleImage({ key: subtitleKey, url });
        }).catch((error: unknown) => {
            if (!cancelled) setSubtitleImage({ key: subtitleKey, error: error instanceof Error ? error.message : "字幕预览失败" });
        });
        return () => {
            cancelled = true;
            if (url) URL.revokeObjectURL(url);
        };
    }, [subtitleText, subtitleKey, outputWidth, outputHeight, output?.subtitleStyle]);

    const currentSubtitleImage = subtitleText && subtitleImage?.key === subtitleKey ? subtitleImage : null;
    const { syncVideoMetadata, markVideoSourceFailed } = useTimelinePreviewPlayback({
        clips,
        tracks,
        nodes,
        playheadMs,
        seekSeq,
        playing,
        videoRef,
        activeVideoClipId: activeVisualClip?.kind === "video" ? activeVisualClip.id : null,
        outgoingVideoRef,
        outgoingVideoClipId: outgoingClip?.kind === "video" ? outgoingClip.id : null,
        fps: effectiveOutput.fps,
        onPlayheadChange,
        onRequestPause,
        onPlaybackError: setPlaybackError,
    });

    useEffect(() => setPlaybackError(""), [activeVisualClip?.id]);

    const handleSourceError: TimelinePreviewMediaProps["onSourceError"] = (clip, outgoing, hasSource) => {
        if (clip.kind === "video") markVideoSourceFailed(clip.id);
        if (outgoing || !hasSource) return;
        if (clip.kind === "video") {
            setPlaybackError("视频预览未能载入，请重新打开剪辑后重试。");
            onRequestPause();
        } else {
            setPlaybackError("图片预览未能载入，请检查原素材。");
        }
    };

    const previewDisplay = useMemo(() => {
        const ratio = outputWidth / outputHeight;
        const inverse = outputHeight / outputWidth;
        return {
            width: `min(100cqw, calc(100cqh * ${ratio}))`,
            height: `min(100cqh, calc(100cqw * ${inverse}))`,
        };
    }, [outputWidth, outputHeight]);

    const presetKey = getOutputPresetKey(output);
    const presetOptions = [
        ...TIMELINE_OUTPUT_PRESETS.map((item) => ({ value: item.key, label: item.label })),
        ...(presetKey === "custom" && output?.width && output?.height
            ? [{ value: "custom" as const, label: `自定义 (${output.width}×${output.height})` }]
            : []),
    ];
    const currentFps = output?.fps ?? 30;
    const fpsOptions = TIMELINE_FPS_OPTIONS.includes(currentFps as (typeof TIMELINE_FPS_OPTIONS)[number])
        ? TIMELINE_FPS_OPTIONS.map((fps) => ({ value: fps, label: `${fps} fps` }))
        : [...TIMELINE_FPS_OPTIONS.map((fps) => ({ value: fps, label: `${fps} fps` })), { value: currentFps, label: `${currentFps} fps` }];
    const burnSubtitles = output?.burnSubtitles !== false;
    const normalizeLoudness = output?.normalizeLoudness === true;

    return (
        <div className="canvas-timeline-preview flex items-stretch gap-4 border-b px-5 py-3" style={{ borderColor: theme.toolbar.border, background: theme.toolbar.panel }}>
            <div
                className="canvas-timeline-preview-monitor relative grid shrink-0 place-items-center overflow-hidden rounded-lg border bg-black"
                style={{
                    width: "var(--timeline-preview-w, clamp(320px, 34vw, 440px))",
                    height: "var(--timeline-preview-h, clamp(180px, 23vh, 246px))",
                    borderColor: theme.toolbar.border,
                    containerType: "size",
                }}
                data-canvas-no-zoom
            >
                {activeVisualClip ? (
                    <div className="relative bg-black" data-timeline-output-frame style={previewDisplay}>
                        {[outgoingClip, activeVisualClip].map((clip, index) => clip && (
                            <TimelinePreviewMedia
                                key={clip.id}
                                clip={clip}
                                nodes={nodes}
                                videoRef={index === 0 ? outgoingVideoRef : videoRef}
                                opacity={index === 0 ? 1 : crossfade?.progress ?? 1}
                                mediaOpacity={index === 0 ? 1 : visualOpacity}
                                outgoing={index === 0}
                                syncVideo={syncVideoMetadata}
                                onSourceError={handleSourceError}
                            />
                        ))}
                        {currentSubtitleImage?.url ? <img className="pointer-events-none absolute inset-0 h-full w-full" src={currentSubtitleImage.url} alt="" data-timeline-subtitle-preview /> : null}
                    </div>
                ) : (
                    <div className="px-4 text-center text-xs text-white/70">
                        {getTimelinePreviewPlaceholder({ hasClip: false, hasSource: false, hasVideoUrl: false, failed: false })}
                    </div>
                )}
                <button
                    type="button"
                    className="absolute inset-0 z-10 grid place-items-center"
                    aria-label={playing ? "暂停预览" : "播放预览"}
                    onClick={(event) => {
                        event.stopPropagation();
                        setPlaybackError("");
                        onTogglePlay();
                    }}
                >
                    <span className="grid size-11 place-items-center rounded-full bg-black/45 text-white backdrop-blur transition hover:scale-105 hover:bg-black/65">
                        {playing ? <Pause className="size-4 fill-current" /> : <Play className="size-4 fill-current" />}
                    </span>
                </button>
            </div>
            <div className="flex min-w-0 flex-1 flex-col justify-between gap-2.5">
                <div className="flex flex-col gap-2">
                    <div className="flex items-center justify-between gap-2 text-xs leading-[18px]">
                        <div className="flex min-w-0 items-center gap-2">
                            <span className="truncate font-medium" style={{ color: theme.accent.primary }}>
                                {activeVisualClip ? getTimelineClipTitle(activeVisualClip, nodes) : "无画面片段"}
                            </span>
                            <span className="shrink-0 tabular-nums" style={{ color: theme.node.muted }}>
                                {activeVisualClip ? `${formatTimelineTime(activeVisualClip.startMs)} ~ ${formatTimelineTime(activeVisualClip.startMs + activeVisualClip.durationMs)}` : ""}
                            </span>
                        </div>
                        <span className="shrink-0 text-[11px] tabular-nums" style={{ color: theme.node.muted }}>
                            {outputWidth}×{outputHeight} · {currentFps}fps
                        </span>
                    </div>
                    <div
                        className="flex min-h-10 items-center justify-between gap-2 rounded-lg border px-3 py-1.5 text-xs leading-5"
                        style={{ borderColor: theme.toolbar.border, background: theme.node.fill }}
                    >
                        {activeSubtitleClip ? (
                            <button
                                type="button"
                                className="min-w-0 flex-1 truncate text-left transition hover:opacity-80"
                                style={{ color: theme.node.text }}
                                title="点击选中并编辑此条字幕"
                                onClick={() => onSelectSubtitleClip?.(activeSubtitleClip.id)}
                            >
                                {activeSubtitleClip.text}
                            </button>
                        ) : (
                            <span className="min-w-0 flex-1 truncate" style={{ color: theme.node.muted }}>
                                当前时间点无字幕
                            </span>
                        )}
                        {onAddManualSubtitle && !activeSubtitleClip ? (
                            <Button size="small" icon={<Plus className="size-3" />} onClick={onAddManualSubtitle}>
                                添加字幕
                            </Button>
                        ) : null}
                    </div>
                </div>
                {onUpdateOutput ? (
                    <div
                        className="canvas-timeline-output-bar flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border px-3 py-2 text-xs leading-[18px]"
                        style={{ borderColor: theme.toolbar.border, background: theme.node.fill }}
                    >
                        <span className="inline-flex items-center gap-1.5">
                            <span className="font-medium" style={{ color: theme.node.muted }}>输出画幅</span>
                            <Select
                                size="small"
                                aria-label="输出画幅"
                                className="min-w-36"
                                value={presetKey}
                                options={presetOptions}
                                onChange={(value: TimelineOutputPresetKey) => {
                                    if (value === "custom") return;
                                    onUpdateOutput(applyOutputPreset(output, value));
                                }}
                            />
                        </span>
                        <span className="inline-flex items-center gap-1.5">
                            <span className="font-medium" style={{ color: theme.node.muted }}>帧率</span>
                            <Select
                                size="small"
                                aria-label="输出帧率"
                                className="w-[84px]"
                                value={currentFps}
                                options={fpsOptions}
                                onChange={(fps: number) => onUpdateOutput({ ...(output || {}), fps })}
                            />
                            {currentFps >= 60 ? (
                                <span
                                    style={{ color: theme.node.muted }}
                                    title="仅按所选帧率封装成片；低帧率素材不会自动 AI 补帧"
                                >
                                    （仅封装帧率，不自动补帧）
                                </span>
                            ) : null}
                        </span>
                        <label className="inline-flex cursor-pointer items-center gap-1.5">
                            <Switch
                                size="small"
                                aria-label="烧录字幕"
                                checked={burnSubtitles}
                                onChange={(checked) => onUpdateOutput({ ...(output || {}), burnSubtitles: checked })}
                            />
                            <span className="font-medium" style={{ color: theme.node.muted }}>烧录字幕</span>
                        </label>
                        <label className="inline-flex cursor-pointer items-center gap-1.5">
                            <Switch
                                size="small"
                                aria-label="响度均衡"
                                checked={normalizeLoudness}
                                onChange={(checked) => onUpdateOutput({ ...(output || {}), normalizeLoudness: checked })}
                            />
                            <span className="font-medium" style={{ color: theme.node.muted }}>响度均衡</span>
                        </label>
                        {burnSubtitles ? (
                            <span className="inline-flex items-center gap-1.5">
                                <span className="font-medium" style={{ color: theme.node.muted }}>字幕样式</span>
                                <Select
                                    size="small"
                                    aria-label="字幕样式"
                                    className="w-28"
                                    value={resolvedSubtitleStyle.preset}
                                    options={TIMELINE_SUBTITLE_PRESETS.map((item) => ({ value: item.id, label: item.label }))}
                                    onChange={(preset: TimelineSubtitlePresetId) =>
                                        onUpdateOutput({
                                            ...(output || {}),
                                            subtitleStyle: { ...(output?.subtitleStyle || {}), preset },
                                        })
                                    }
                                />
                            </span>
                        ) : null}
                    </div>
                ) : null}
                {currentSubtitleImage?.error ? (
                    <div role="alert" className="text-xs break-words" style={{ color: theme.accent.onPrimary === "#131313" ? "#fca5a5" : "#b91c1c" }}>
                        {currentSubtitleImage.error}
                    </div>
                ) : null}
                {playbackError ? (
                    <div role="alert" className="text-xs break-words" style={{ color: theme.accent.onPrimary === "#131313" ? "#fca5a5" : "#b91c1c" }}>
                        {playbackError}
                    </div>
                ) : null}
            </div>
        </div>
    );
}
