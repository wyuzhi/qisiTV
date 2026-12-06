// 时间线视图数学（移植自 lingji-cut 的 timeline-view.ts，按本项目类型精简）。
// 提供缩放钳制、像素/毫秒换算、标尺刻度与时间格式化。

import type { CanvasNodeData } from "@/types/canvas";
import type { TimelineClip, TimelineTrack } from "@/types/timeline";
import { findBestBreakPoint } from "./srt-resegment";

const GENERIC_CLIP_TITLE_RE = /^(?:视频|音频|图片|视频节点|音频节点|图片节点|视频片段|音频片段|图片片段|未命名|新视频|新音频|新图片)(?:\s*#?\d+)?$/i;
const MENTION_TAG_RE = /@\[(?:node|asset|external):[^\]]+\]/g;

function cleanPromptSnippet(prompt: string | undefined, maxChars = 18): string {
    const cleaned = (prompt || "")
        .replace(MENTION_TAG_RE, "")
        .replace(/\s+/g, " ")
        .trim();
    if (!cleaned) return "";
    return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars)}…` : cleaned;
}

function isMeaningfulClipTitle(title: string | undefined): boolean {
    const trimmed = title?.trim() || "";
    return Boolean(trimmed) && !GENERIC_CLIP_TITLE_RE.test(trimmed);
}

export function resolveNodeTimelineClipTitle(node: CanvasNodeData): string {
    const fallback = node.type === "video" ? "视频片段" : node.type === "audio" ? "音频片段" : node.type === "image" ? "图片片段" : "片段";
    if (isMeaningfulClipTitle(node.title)) return node.title.trim();
    const promptSnippet = cleanPromptSnippet(node.metadata?.composerContent ?? node.metadata?.prompt);
    if (promptSnippet) return promptSnippet;
    const rawMeta = node.metadata as Record<string, unknown> | undefined;
    const rawFile = typeof rawMeta?.fileName === "string"
        ? rawMeta.fileName.trim()
        : typeof rawMeta?.originalFileName === "string"
          ? rawMeta.originalFileName.trim()
          : "";
    if (rawFile) {
        const stem = rawFile.replace(/\.[^.]+$/, "").trim();
        if (isMeaningfulClipTitle(stem)) return stem.length > 22 ? `${stem.slice(0, 22)}…` : stem;
    }
    return node.title?.trim() || fallback;
}

export function getTimelineClipTitle(clip: TimelineClip, nodes: CanvasNodeData[]): string {
    if (clip.kind === "subtitle") {
        return clip.text?.trim() || clip.title?.trim() || "字幕";
    }
    if (isMeaningfulClipTitle(clip.title)) return clip.title!.trim();
    if (isMeaningfulClipTitle(clip.directMedia?.title)) return clip.directMedia!.title!.trim();
    const node = nodes.find((item) => item.id === clip.nodeId);
    if (node) return resolveNodeTimelineClipTitle(node);
    return clip.title?.trim() || clip.directMedia?.title?.trim()
        || ({ video: "视频片段", audio: "音频片段", image: "图片片段", subtitle: "字幕", text: "文字" }[clip.kind]);
}

export function getTimelinePreviewMediaSource(clip: TimelineClip, nodes: readonly CanvasNodeData[]) {
    const direct = clip.directMedia;
    const node = nodes.find((item) => item.id === clip.nodeId);
    return direct
        ? { storageKey: direct.storageKey || "", fallback: direct.url || direct.dataUrl || direct.content || "" }
        : { storageKey: node?.metadata?.storageKey || "", fallback: node?.metadata?.content || "" };
}

/**
 * 统一画面片段解析：预览画面与播放时钟必须按同一顺序（可见轨道 → 轨道顺序 → 起点）
 * 决定当前时刻的活跃画面，避免多轨叠加图片/视频时预览与时钟各选各的导致光标卡死。
 */
export function resolveActiveVisualClip(
    clips: readonly TimelineClip[],
    tracks: readonly TimelineTrack[],
    timeMs: number,
): TimelineClip | null {
    const trackMap = new Map(tracks.map((track) => [track.id, track]));
    const candidates = clips
        .filter((clip) => {
            if (clip.kind !== "video" && clip.kind !== "image") return false;
            const track = trackMap.get(clip.trackId);
            if (track?.visible === false) return false;
            return timeMs >= clip.startMs && timeMs < clip.startMs + clip.durationMs;
        })
        .sort((a, b) => {
            const orderA = trackMap.get(a.trackId)?.order ?? 0;
            const orderB = trackMap.get(b.trackId)?.order ?? 0;
            if (orderA !== orderB) return orderA - orderB;
            return a.startMs - b.startMs;
        });
    return candidates[0] ?? null;
}

/**
 * 将单条字幕片段在语义断点或播放头位置拆分成两条首尾相接的字幕片段。
 * 文本按中文标点/英文标点/空格优先切分，时长按字符比例（或播放头位置）分配并遵守最小时长。
 */
export function splitSubtitleClip(
    clip: TimelineClip,
    options?: { playheadMs?: number; idSuffix?: string },
): [TimelineClip, TimelineClip] | null {
    if (clip.kind !== "subtitle") return null;
    const text = (clip.text || "").trim();
    if (clip.durationMs < MIN_CLIP_DURATION_MS * 2 || text.length < 2) return null;

    const playheadMs = options?.playheadMs;
    const hasPlayheadCut =
        typeof playheadMs === "number" &&
        playheadMs >= clip.startMs + MIN_CLIP_DURATION_MS &&
        playheadMs <= clip.startMs + clip.durationMs - MIN_CLIP_DURATION_MS;

    const targetRatio = hasPlayheadCut ? (playheadMs - clip.startMs) / clip.durationMs : 0.5;
    const targetLen = Math.max(1, Math.min(text.length - 1, Math.round(text.length * targetRatio)));
    let cut = findBestBreakPoint(text, targetLen);
    if (cut <= 0 || cut >= text.length) cut = targetLen;

    let frontText = text.slice(0, cut).replace(/\s+$/, "");
    let backText = text.slice(cut).replace(/^\s+/, "");
    if (!frontText || !backText) {
        frontText = text.slice(0, targetLen);
        backText = text.slice(targetLen);
    }
    if (!frontText || !backText) return null;

    const rawFirstDuration = hasPlayheadCut
        ? Math.round(playheadMs - clip.startMs)
        : Math.round((clip.durationMs * frontText.length) / (frontText.length + backText.length));
    const firstDurationMs = Math.max(MIN_CLIP_DURATION_MS, Math.min(clip.durationMs - MIN_CLIP_DURATION_MS, rawFirstDuration));
    const secondDurationMs = clip.durationMs - firstDurationMs;
    const suffix = options?.idSuffix || String(Date.now());
    const baseSourceStart = clip.sourceStartMs || 0;

    const left: TimelineClip = {
        ...clip,
        id: `${clip.id}-a-${suffix}`,
        durationMs: firstDurationMs,
        title: frontText,
        text: frontText,
        sourceStartMs: baseSourceStart,
        sourceDurationMs: firstDurationMs,
    };
    const right: TimelineClip = {
        ...clip,
        id: `${clip.id}-b-${suffix}`,
        startMs: clip.startMs + firstDurationMs,
        durationMs: secondDurationMs,
        title: backText,
        text: backText,
        sourceStartMs: baseSourceStart + firstDurationMs,
        sourceDurationMs: secondDurationMs,
    };
    return [left, right];
}

/**
 * 时间线预览的占位文案。片段存在但视频还在准备时不能显示「无视频片段」，
 * 否则用户会以为播放头下方没有剪辑。
 */
export function getTimelinePreviewPlaceholder(input: { hasClip: boolean; hasSource: boolean; hasVideoUrl: boolean; failed: boolean }): string {
    if (!input.hasClip) return "该位置无视频片段";
    if (input.hasVideoUrl) return "";
    if (input.failed || !input.hasSource) return "视频暂不可用";
    return "正在准备视频";
}

export const MIN_CLIP_DURATION_MS = 100;
export const BASE_TIMELINE_PX_PER_SECOND = 96;
const MIN_TIMELINE_TRACK_WIDTH = 960;
const MIN_TIMELINE_ZOOM = 0.02;
const MAX_TIMELINE_ZOOM = 4;
const TIMELINE_ZOOM_STEP = 1.25;

type ZoomDirection = "in" | "out";

function roundZoom(value: number): number {
    return Math.round(value * 100) / 100;
}

export function clampTimelineZoom(zoomLevel: number): number {
    return roundZoom(Math.min(MAX_TIMELINE_ZOOM, Math.max(MIN_TIMELINE_ZOOM, zoomLevel)));
}

export function getBaseTimelineWidth(durationMs: number): number {
    return Math.max(MIN_TIMELINE_TRACK_WIDTH, Math.ceil(Math.max(1_000, durationMs) / 1_000) * BASE_TIMELINE_PX_PER_SECOND);
}

/** 缩放级别对应的像素/毫秒。时间线面板用它做独立的等比映射，拖动片段时轨道随内容扩展，比例保持恒定。 */
export function getTimelinePxPerMs(zoomLevel: number): number {
    return (BASE_TIMELINE_PX_PER_SECOND * clampTimelineZoom(zoomLevel)) / 1_000;
}

export function getNextTimelineZoom(zoomLevel: number, direction: ZoomDirection): number {
    const nextZoom = direction === "in" ? zoomLevel * TIMELINE_ZOOM_STEP : zoomLevel / TIMELINE_ZOOM_STEP;
    return clampTimelineZoom(nextZoom);
}

export function zoomIn(zoomLevel: number): number {
    return getNextTimelineZoom(zoomLevel, "in");
}

export function zoomOut(zoomLevel: number): number {
    return getNextTimelineZoom(zoomLevel, "out");
}

export function getFitTimelineZoom(durationMs: number, viewportWidth: number): number {
    const safeViewportWidth = Math.max(320, viewportWidth);
    return clampTimelineZoom(safeViewportWidth / getBaseTimelineWidth(durationMs));
}

export function getTimelineTrackWidth(durationMs: number, zoomLevel: number, viewportWidth: number): number {
    const safeViewportWidth = Math.max(320, viewportWidth);
    const zoomedWidth = Math.round(getBaseTimelineWidth(durationMs) * clampTimelineZoom(zoomLevel));
    return Math.max(safeViewportWidth, zoomedWidth);
}

export function getTimelineVisualEndMs(clips: { startMs: number; durationMs: number }[]): number {
    return clips.reduce((max, clip) => Math.max(max, clip.startMs + clip.durationMs), 0);
}

/** 标尺刻度间隔（毫秒），保证刻度间隔像素不小于 64px。 */
export function getRulerTickStep(pxPerMs: number): number {
    const steps = [100, 250, 500, 1_000, 2_000, 5_000, 10_000, 15_000, 30_000, 60_000, 120_000, 300_000];
    const target = 64 / Math.max(pxPerMs, 1e-6);
    return steps.find((step) => step >= target) ?? steps[steps.length - 1];
}

/** 毫秒 → 标尺/播放头时间文案（mm:ss.d）。 */
export function formatTimelineTime(ms: number): string {
    const safeMs = Math.max(0, Math.round(ms));
    const totalSeconds = Math.floor(safeMs / 1_000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    const tenths = Math.floor((safeMs % 1_000) / 100);
    return `${minutes.toString().padStart(2, "0")}:${seconds.toString().padStart(2, "0")}.${tenths}`;
}
