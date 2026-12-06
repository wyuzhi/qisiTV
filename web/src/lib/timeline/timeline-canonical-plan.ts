/** Versioned semantic timeline plan compiled by Go internal/editing. */

import type { TimelineClip, TimelineSubtitleOutputStyle, TimelineTrack, TimelineTransition, TimelineTransitionType } from "@/types/timeline";

export const CANONICAL_PLAN_VERSION = 1;
export const MAX_TRANSITION_MS = 2000;

export type CanonicalPlanOutput = {
    width: number;
    height: number;
    fps: number;
    sampleRate: number;
    burnSubtitles: boolean;
    subtitleStyle?: TimelineSubtitleOutputStyle;
    normalizeLoudness?: boolean;
};

export type CanonicalSegment = {
    kind: "video" | "image" | "gap";
    clipId?: string;
    sourceId?: string;
    startMs: number;
    durationMs: number;
    sourceStartMs?: number;
    volume: number;
    fadeInMs?: number;
    fadeOutMs?: number;
    speed?: number;
    transitionIn?: TimelineTransition;
    muted?: boolean;
    hasAudio: boolean;
};

export type CanonicalAudioClip = {
    clipId: string;
    sourceId: string;
    startMs: number;
    durationMs: number;
    sourceStartMs: number;
    volume: number;
    fadeInMs?: number;
    fadeOutMs?: number;
    speed?: number;
    muted?: boolean;
};

export type CanonicalSubtitle = {
    clipId: string;
    startMs: number;
    durationMs: number;
    text: string;
};

export type CanonicalTimelinePlan = {
    version: number;
    output: CanonicalPlanOutput;
    durationMs: number;
    segments: CanonicalSegment[];
    audio: CanonicalAudioClip[];
    subtitles: CanonicalSubtitle[];
    subtitleSrt?: string;
};

export type CanonicalSourceMeta = {
    id: string;
    kind?: string;
    hasAudio?: boolean | null;
    hasVideo?: boolean | null;
    durationMs?: number;
};

export type CanonicalPlanOptions = {
    width?: number;
    height?: number;
    fps?: number;
    sampleRate?: number;
    burnSubtitles?: boolean;
    subtitleStyle?: TimelineSubtitleOutputStyle;
    normalizeLoudness?: boolean;
};

export const DURATION_TOLERANCE_MS = 100;

export type CanonicalSourceFacts = {
    hasAudio: boolean;
    hasVideo: boolean;
    durationMs: number;
};

export function assertCanonicalPlan(plan: CanonicalTimelinePlan): void {
    if (!plan || plan.version !== CANONICAL_PLAN_VERSION) {
        throw new Error("不支持的渲染计划版本");
    }
    const hasVisual = plan.segments?.some((segment) => segment.kind !== "gap");
    if (!hasVisual && !(plan.audio?.length)) {
        throw new Error("时间线没有可渲染的媒体片段");
    }
}

export function effectiveClipSpeed(speed?: number): number {
    if (typeof speed !== "number" || !Number.isFinite(speed) || speed <= 0) return 1;
    return speed;
}

export function requiredSourceDurationMs(durationMs: number, speed?: number): number {
    const s = effectiveClipSpeed(speed);
    if (Math.abs(s - 1) < 1e-6) return durationMs;
    return Math.round(durationMs * s);
}

/** 严格对齐 Go editing.isSubHalfFrameGap：gap * fps < 500 视为无间隙紧邻。 */
export function isSubHalfFrameGap(gapMs: number, fps = 30): boolean {
    const safeFps = typeof fps === "number" && Number.isFinite(fps) && fps > 0 ? fps : 30;
    return gapMs >= 0 && gapMs * safeFps < 500;
}

function orderedVisibleVisualClips(clips: readonly TimelineClip[], tracks: readonly TimelineTrack[]): TimelineClip[] {
    const trackMap = new Map(tracks.map((track) => [track.id, track]));
    return clips
        .filter((clip) => (clip.kind === "video" || clip.kind === "image") && trackMap.get(clip.trackId)?.visible !== false)
        .sort((a, b) => a.startMs - b.startMs || a.id.localeCompare(b.id));
}

/** 查找可见画面轨上与目标片段紧邻的前后画面片段（排序与间隙判定与 Go editing.Compile 同源）。 */
export function findAdjacentVisualNeighbors(
    clips: readonly TimelineClip[],
    tracks: readonly TimelineTrack[],
    clipId: string,
    fps = 30,
): { prev: TimelineClip | null; next: TimelineClip | null } {
    const ordered = orderedVisibleVisualClips(clips, tracks);
    const idx = ordered.findIndex((clip) => clip.id === clipId);
    if (idx < 0) return { prev: null, next: null };
    const current = ordered[idx];
    const prevCandidate = idx > 0 ? ordered[idx - 1] : null;
    const prev = prevCandidate && isSubHalfFrameGap(current.startMs - (prevCandidate.startMs + prevCandidate.durationMs), fps) ? prevCandidate : null;
    const nextCandidate = idx + 1 < ordered.length ? ordered[idx + 1] : null;
    const next = nextCandidate && isSubHalfFrameGap(nextCandidate.startMs - (current.startMs + current.durationMs), fps) ? nextCandidate : null;
    return { prev, next };
}

/** 计算与 Go editing.validateSegmentTransitions 完全同源的最大合法入场转场时长（0 表示不可用）。 */
export function maxAllowedTransitionDurationMs(
    type: TimelineTransitionType,
    clipDurationMs: number,
    prevClip: TimelineClip | null,
): number {
    if (!Number.isFinite(clipDurationMs) || clipDurationMs <= 0) return 0;
    if (type === "crossfade") {
        if (!prevClip || prevClip.durationMs <= 1 || clipDurationMs <= 1) return 0;
        const prevUsed = prevClip.transitionIn?.type === "crossfade" ? Math.max(0, prevClip.transitionIn.durationMs) : 0;
        const prevRoom = prevClip.durationMs - prevUsed - 1;
        return Math.max(0, Math.min(MAX_TRANSITION_MS, clipDurationMs - 1, prevRoom));
    }
    if (!prevClip) {
        return Math.max(0, Math.min(MAX_TRANSITION_MS, Math.floor(clipDurationMs)));
    }
    // Go: half = (d + 1) / 2 <= min(prev.DurationMs, seg.DurationMs) <=> d <= 2 * min(...)
    return Math.max(0, Math.min(MAX_TRANSITION_MS, 2 * Math.floor(Math.min(prevClip.durationMs, clipDurationMs))));
}

/** 按新片段时长与紧邻前段夹紧或清除入场转场，避免编辑后产出后端拒绝的非法转场。 */
export function clampClipTransitionIn(
    transitionIn: TimelineTransition | undefined,
    clipDurationMs: number,
    prevClip: TimelineClip | null,
): TimelineTransition | undefined {
    if (!transitionIn) return undefined;
    const maxMs = maxAllowedTransitionDurationMs(transitionIn.type, clipDurationMs, prevClip);
    if (maxMs < 1) return undefined;
    const nextDur = Math.max(1, Math.min(maxMs, Math.round(transitionIn.durationMs)));
    return { type: transitionIn.type, durationMs: nextDur };
}

export function clampVisualTransitions(clips: TimelineClip[], tracks: readonly TimelineTrack[], fps?: number): TimelineClip[] {
    if (!clips.some((clip) => clip.transitionIn)) return clips;
    const changed = new Map<string, TimelineClip>();
    let previous: TimelineClip | null = null;
    for (const clip of orderedVisibleVisualClips(clips, tracks)) {
        const adjacent = previous && isSubHalfFrameGap(clip.startMs - previous.startMs - previous.durationMs, fps) ? previous : null;
        const transitionIn = clampClipTransitionIn(clip.transitionIn, clip.durationMs, adjacent);
        previous = clip;
        if (transitionIn?.durationMs !== clip.transitionIn?.durationMs) {
            previous = { ...clip, transitionIn };
            changed.set(clip.id, previous);
        }
    }
    return changed.size ? clips.map((clip) => changed.get(clip.id) ?? clip) : clips;
}

export function resolvePreviewCrossfade(
    incoming: TimelineClip | null,
    clips: readonly TimelineClip[],
    tracks: readonly TimelineTrack[],
    timeMs: number,
    fps?: number,
) {
    const transition = incoming?.transitionIn;
    if (!incoming || transition?.type !== "crossfade") return null;
    const elapsed = timeMs - incoming.startMs;
    if (elapsed < 0 || elapsed >= transition.durationMs) return null;
    const { prev } = findAdjacentVisualNeighbors(clips, tracks, incoming.id, fps);
    if (!prev || transition.durationMs > maxAllowedTransitionDurationMs("crossfade", incoming.durationMs, prev)) return null;
    return { outgoing: prev, durationMs: transition.durationMs, progress: elapsed / transition.durationMs };
}

/** Bind probe results onto an already compiled plan. Does not re-select content. */
export function applySourceFacts(plan: CanonicalTimelinePlan, facts: Record<string, CanonicalSourceFacts>): void {
    for (const segment of plan.segments || []) {
        if (segment.kind === "gap") {
            segment.hasAudio = false;
            continue;
        }
        const fact = facts[segment.sourceId || ""];
        if (!fact) throw new Error("找不到素材：" + (segment.clipId || segment.sourceId || ""));
        if (segment.kind === "image") {
            segment.hasAudio = false;
            continue;
        }
        if (segment.kind === "video") {
            if (!fact.hasVideo) throw new Error("素材缺少所需音视频轨：" + (segment.clipId || ""));
            if (fact.durationMs <= 0) throw new Error("无法解析素材：" + (segment.clipId || ""));
            if ((segment.sourceStartMs || 0) + requiredSourceDurationMs(segment.durationMs, segment.speed) > fact.durationMs + DURATION_TOLERANCE_MS) {
                throw new Error("素材时长不足，请调整裁剪范围：" + (segment.clipId || ""));
            }
            segment.hasAudio = fact.hasAudio && !segment.muted;
        }
    }
    for (const clip of plan.audio || []) {
        const fact = facts[clip.sourceId];
        if (!fact) throw new Error("找不到素材：" + clip.clipId);
        if (!fact.hasAudio) throw new Error("独立音频素材没有可用音轨");
        if (fact.durationMs <= 0) throw new Error("无法解析素材：" + clip.clipId);
        if (clip.sourceStartMs + requiredSourceDurationMs(clip.durationMs, clip.speed) > fact.durationMs + DURATION_TOLERANCE_MS) {
            throw new Error("素材时长不足，请调整裁剪范围：" + clip.clipId);
        }
    }
}

export function canonicalSourceIds(plan: CanonicalTimelinePlan): string[] {
    const ids = new Set<string>();
    for (const segment of plan.segments) {
        if (segment.kind !== "gap" && segment.sourceId) ids.add(segment.sourceId);
    }
    for (const clip of plan.audio || []) {
        if (clip.sourceId) ids.add(clip.sourceId);
    }
    return [...ids];
}
