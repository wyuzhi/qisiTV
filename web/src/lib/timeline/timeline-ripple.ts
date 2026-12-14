import { clampVisualTransitions, effectiveClipSpeed, maxAllowedTransitionDurationMs } from "@/lib/timeline/timeline-canonical-plan";
import { findNearestAvailablePlacement } from "@/lib/timeline/timeline-placement";
import { DEFAULT_SUBTITLE_TRACK_ID, getSubtitleTracks } from "@/lib/timeline/timeline-tracks";
import { MIN_CLIP_DURATION_MS } from "@/lib/timeline/timeline-view";
import type { TimelineClip, TimelineProject, TimelineTrack } from "@/types/timeline";

export const MANUAL_SUBTITLE_NODE_ID = "timeline-manual-subtitle";
const DEFAULT_MANUAL_SUBTITLE_DURATION_MS = 3_000;

const RIPPLE_ELIGIBLE_TRACK_KINDS = new Set<TimelineTrack["kind"]>(["video", "image", "audio"]);

export function resolveFrameStepMs(fps?: number): number {
    const safeFps = typeof fps === "number" && Number.isFinite(fps) && fps >= 1 && fps <= 120 ? fps : 30;
    return Math.max(1, Math.round(1_000 / safeFps));
}

function isRippleEligibleTrack(tracks: TimelineTrack[], trackId: string): boolean {
    const track = tracks.find((item) => item.id === trackId);
    return Boolean(track && RIPPLE_ELIGIBLE_TRACK_KINDS.has(track.kind));
}

/** 选取播放头所在的目标媒体片段：优先已选中片段，其次视觉轨片段，再次音频轨片段。 */
export function findActiveClipAtPlayhead(
    clips: TimelineClip[],
    playheadMs: number,
    preferredClipIds?: ReadonlyArray<string> | ReadonlySet<string>,
): TimelineClip | null {
    const preferred = preferredClipIds instanceof Set ? preferredClipIds : new Set(preferredClipIds ?? []);
    const candidates = clips.filter(
        (item) =>
            (item.kind === "video" || item.kind === "audio" || item.kind === "image") &&
            playheadMs > item.startMs &&
            playheadMs < item.startMs + item.durationMs,
    );
    if (!candidates.length) return null;
    const selectedMatch = candidates.find((item) => preferred.has(item.id));
    if (selectedMatch) return selectedMatch;
    return candidates.find((item) => item.kind === "video" || item.kind === "image") ?? candidates[0];
}

function shiftTrackLaterClipsLeft(
    clips: TimelineClip[],
    trackId: string,
    afterMs: number,
    shiftMs: number,
    minStartMs: number,
): TimelineClip[] {
    if (shiftMs <= 0) return clips;
    const trackOthers = clips
        .filter((item) => item.trackId === trackId)
        .sort((a, b) => a.startMs - b.startMs);
    const updates = new Map<string, number>();
    let floorMs = Math.max(0, minStartMs);
    for (const clip of trackOthers) {
        if (clip.startMs < afterMs) {
            floorMs = Math.max(floorMs, clip.startMs + clip.durationMs);
            continue;
        }
        const nextStart = Math.max(floorMs, clip.startMs - shiftMs);
        updates.set(clip.id, nextStart);
        floorMs = nextStart + clip.durationMs;
    }
    return clips.map((clip) => {
        const nextStart = updates.get(clip.id);
        return nextStart !== undefined ? { ...clip, startMs: nextStart } : clip;
    });
}

/** 删除一个或多个片段；开启 ripple 时同轨后续片段自动向前吸附补齐空隙（字幕轨不自动偏移以防台词错位）。 */
export function deleteClipsFromProject(
    project: TimelineProject,
    clipIds: ReadonlyArray<string>,
    options: { ripple: boolean },
): TimelineProject {
    const deleteSet = new Set(clipIds);
    if (!deleteSet.size) return project;
    const removed = project.clips.filter((clip) => deleteSet.has(clip.id));
    if (!removed.length) return project;

    let remaining = project.clips.filter((clip) => !deleteSet.has(clip.id));
    if (options.ripple) {
        const removedByTrack = new Map<string, TimelineClip[]>();
        for (const clip of removed) {
            if (!isRippleEligibleTrack(project.tracks, clip.trackId)) continue;
            const list = removedByTrack.get(clip.trackId) ?? [];
            list.push(clip);
            removedByTrack.set(clip.trackId, list);
        }

        for (const [trackId, deletedClips] of removedByTrack) {
            const sortedDeleted = deletedClips.slice().sort((a, b) => a.startMs - b.startMs);
            const trackRemaining = remaining
                .filter((clip) => clip.trackId === trackId)
                .sort((a, b) => a.startMs - b.startMs);
            const updates = new Map<string, number>();
            let cursorMs = 0;
            for (const clip of trackRemaining) {
                let shiftMs = 0;
                for (const del of sortedDeleted) {
                    if (del.startMs + del.durationMs <= clip.startMs) {
                        shiftMs += del.durationMs;
                    }
                }
                const nextStart = Math.max(cursorMs, clip.startMs - shiftMs);
                updates.set(clip.id, nextStart);
                cursorMs = nextStart + clip.durationMs;
            }
            remaining = remaining.map((clip) => {
                const nextStart = updates.get(clip.id);
                return nextStart !== undefined ? { ...clip, startMs: nextStart } : clip;
            });
        }
    }

    return { ...project, clips: clampVisualTransitions(remaining, project.tracks, project.output?.fps) };
}

export type TrimAtPlayheadResult =
    | { ok: true; project: TimelineProject; nextPlayheadMs: number }
    | { ok: false; reason: "not-found" | "too-short" };

/** 向左裁剪（Q）：裁掉播放头左侧部分；开启 ripple 时该片段与后续片段整体左移补齐空隙。 */
export function rippleTrimClipStart(
    project: TimelineProject,
    clipId: string,
    playheadMs: number,
    options: { ripple: boolean },
): TrimAtPlayheadResult {
    const clip = project.clips.find((item) => item.id === clipId);
    if (!clip || clip.kind === "subtitle") return { ok: false, reason: "not-found" };
    const cutMs = Math.round(playheadMs - clip.startMs);
    const nextDurationMs = Math.round(clip.durationMs - cutMs);
    if (cutMs <= 0 || nextDurationMs < MIN_CLIP_DURATION_MS) {
        return { ok: false, reason: "too-short" };
    }
    const ripple = options.ripple && isRippleEligibleTrack(project.tracks, clip.trackId);
    const nextStartMs = ripple ? clip.startMs : Math.round(playheadMs);
    const speed = effectiveClipSpeed(clip.speed);
    const updatedClip: TimelineClip = {
        ...clip,
        startMs: nextStartMs,
        durationMs: nextDurationMs,
        ...(clip.kind === "image" ? {} : { sourceStartMs: (clip.sourceStartMs || 0) + Math.round(cutMs * speed) }),
    };
    let nextClips = project.clips.map((item) => (item.id === clip.id ? updatedClip : item));
    if (ripple) {
        nextClips = shiftTrackLaterClipsLeft(
            nextClips,
            clip.trackId,
            clip.startMs + clip.durationMs,
            cutMs,
            updatedClip.startMs + updatedClip.durationMs,
        );
    }
    return {
        ok: true,
        project: { ...project, clips: clampVisualTransitions(nextClips, project.tracks, project.output?.fps) },
        nextPlayheadMs: nextStartMs,
    };
}

/** 向右裁剪（W）：裁掉播放头右侧部分；开启 ripple 时同轨后续片段自动左移贴紧。 */
export function rippleTrimClipEnd(
    project: TimelineProject,
    clipId: string,
    playheadMs: number,
    options: { ripple: boolean },
): TrimAtPlayheadResult {
    const clip = project.clips.find((item) => item.id === clipId);
    if (!clip || clip.kind === "subtitle") return { ok: false, reason: "not-found" };
    const nextDurationMs = Math.round(playheadMs - clip.startMs);
    const removedMs = Math.round(clip.durationMs - nextDurationMs);
    if (removedMs <= 0 || nextDurationMs < MIN_CLIP_DURATION_MS) {
        return { ok: false, reason: "too-short" };
    }
    const ripple = options.ripple && isRippleEligibleTrack(project.tracks, clip.trackId);
    const updatedClip: TimelineClip = { ...clip, durationMs: nextDurationMs };
    let nextClips = project.clips.map((item) => (item.id === clip.id ? updatedClip : item));
    if (ripple) {
        nextClips = shiftTrackLaterClipsLeft(
            nextClips,
            clip.trackId,
            clip.startMs + clip.durationMs,
            removedMs,
            updatedClip.startMs + updatedClip.durationMs,
        );
    }
    return {
        ok: true,
        project: { ...project, clips: clampVisualTransitions(nextClips, project.tracks, project.output?.fps) },
        nextPlayheadMs: Math.round(playheadMs),
    };
}

/** 拖拽边缘裁剪松手后，如开启向前吸附且片段被缩短，自动收紧本次裁剪留下的空隙。 */
export function closeGapAfterEdgeTrim(
    beforeProject: TimelineProject,
    afterProject: TimelineProject,
    clipId: string,
    mode: "trim-start" | "trim-end",
): TimelineProject {
    const before = beforeProject.clips.find((item) => item.id === clipId);
    const after = afterProject.clips.find((item) => item.id === clipId);
    if (!before || !after || !isRippleEligibleTrack(afterProject.tracks, after.trackId)) {
        return afterProject;
    }
    if (mode === "trim-start") {
        const delta = after.startMs - before.startMs;
        if (delta <= 0) return afterProject;
        const shiftedClip: TimelineClip = { ...after, startMs: before.startMs };
        const replaced = afterProject.clips.map((item) => (item.id === clipId ? shiftedClip : item));
        const closed = shiftTrackLaterClipsLeft(
            replaced,
            after.trackId,
            before.startMs + before.durationMs,
            delta,
            shiftedClip.startMs + shiftedClip.durationMs,
        );
        return { ...afterProject, clips: clampVisualTransitions(closed, afterProject.tracks, afterProject.output?.fps) };
    }
    const beforeEnd = before.startMs + before.durationMs;
    const afterEnd = after.startMs + after.durationMs;
    const delta = beforeEnd - afterEnd;
    if (delta <= 0) return afterProject;
    const closed = shiftTrackLaterClipsLeft(afterProject.clips, after.trackId, beforeEnd, delta, afterEnd);
    return { ...afterProject, clips: clampVisualTransitions(closed, afterProject.tracks, afterProject.output?.fps) };
}

/** 一键向前收紧轨道空隙（默认收紧全部视频/图片/音频轨，不改动字幕轨对齐）。 */
export function closeTrackGaps(project: TimelineProject, trackIds?: ReadonlyArray<string>): TimelineProject {
    const targetTrackIds = new Set(
        trackIds && trackIds.length
            ? trackIds.filter((id) => isRippleEligibleTrack(project.tracks, id))
            : project.tracks.filter((track) => RIPPLE_ELIGIBLE_TRACK_KINDS.has(track.kind)).map((track) => track.id),
    );
    if (!targetTrackIds.size) return project;

    const updates = new Map<string, number>();
    let changed = false;
    for (const trackId of targetTrackIds) {
        const ordered = project.clips
            .filter((clip) => clip.trackId === trackId)
            .sort((a, b) => a.startMs - b.startMs);
        let cursor = 0;
        for (const clip of ordered) {
            if (clip.startMs !== cursor) {
                updates.set(clip.id, cursor);
                changed = true;
            }
            cursor += clip.durationMs;
        }
    }
    if (!changed) return project;
    const compacted = project.clips.map((clip) => {
        const nextStart = updates.get(clip.id);
        return nextStart !== undefined ? { ...clip, startMs: nextStart } : clip;
    });
    return {
        ...project,
        clips: clampVisualTransitions(compacted, project.tracks, project.output?.fps),
    };
}

/**
 * 多选片段同步平移：保持选中片段相对间距不变，自动钳制到不越界（>=0）且不与同轨未选中片段碰撞的最大安全位移。
 */
export function planMultiClipMove(args: {
    clipIds: ReadonlyArray<string>;
    deltaMs: number;
    clips: TimelineClip[];
}): Map<string, number> | null {
    const selectedSet = new Set(args.clipIds);
    const selected = args.clips.filter((clip) => selectedSet.has(clip.id));
    if (!selected.length) return null;

    const minOriginalStart = selected.reduce((min, clip) => Math.min(min, clip.startMs), Number.POSITIVE_INFINITY);
    let safeDelta = Math.max(-minOriginalStart, Math.round(args.deltaMs));

    if (safeDelta !== 0) {
        const unselectedByTrack = new Map<string, TimelineClip[]>();
        for (const clip of args.clips) {
            if (selectedSet.has(clip.id)) continue;
            const list = unselectedByTrack.get(clip.trackId) ?? [];
            list.push(clip);
            unselectedByTrack.set(clip.trackId, list);
        }

        if (safeDelta > 0) {
            for (const clip of selected) {
                const others = unselectedByTrack.get(clip.trackId);
                if (!others?.length) continue;
                const clipEnd = clip.startMs + clip.durationMs;
                for (const other of others) {
                    if (other.startMs >= clipEnd) {
                        safeDelta = Math.min(safeDelta, other.startMs - clipEnd);
                    } else if (other.startMs + other.durationMs > clip.startMs) {
                        return null;
                    }
                }
            }
        } else {
            for (const clip of selected) {
                const others = unselectedByTrack.get(clip.trackId);
                if (!others?.length) continue;
                for (const other of others) {
                    const otherEnd = other.startMs + other.durationMs;
                    if (otherEnd <= clip.startMs) {
                        safeDelta = Math.max(safeDelta, otherEnd - clip.startMs);
                    } else if (other.startMs < clip.startMs + clip.durationMs) {
                        return null;
                    }
                }
            }
        }
    }

    const result = new Map<string, number>();
    for (const clip of selected) {
        result.set(clip.id, Math.max(0, clip.startMs + safeDelta));
    }
    return result;
}

/** Shift+点击连选：若起止片段在同一轨道，返回两者区间内的全部同轨片段 ID。 */
export function selectTrackRangeClips(
    clips: TimelineClip[],
    anchorClipId: string,
    targetClipId: string,
): string[] {
    const anchor = clips.find((item) => item.id === anchorClipId);
    const target = clips.find((item) => item.id === targetClipId);
    if (!anchor || !target) return target ? [target.id] : [];
    if (anchor.trackId !== target.trackId) return [anchor.id, target.id];
    const minStart = Math.min(anchor.startMs, target.startMs);
    const maxEnd = Math.max(anchor.startMs + anchor.durationMs, target.startMs + target.durationMs);
    return clips
        .filter((item) => item.trackId === anchor.trackId && item.startMs + item.durationMs > minStart && item.startMs < maxEnd)
        .sort((a, b) => a.startMs - b.startMs)
        .map((item) => item.id);
}

/** 更新媒体片段起点/时长/倍速等数值，自动顺移冲突后续片段；开启 ripple 且时长缩短时同步左移补齐空隙。 */
export function applyMediaClipNumberPatch(
    project: TimelineProject,
    clipId: string,
    patch: Partial<TimelineClip>,
    options: { ripple: boolean },
): TimelineProject {
    const target = project.clips.find((clip) => clip.id === clipId);
    if (!target) return project;
    const updatedTarget = { ...target, ...patch };
    const sameTrackLater = project.clips
        .filter((clip) => clip.trackId === target.trackId && clip.id !== clipId && clip.startMs >= target.startMs)
        .sort((a, b) => a.startMs - b.startMs);
    const shiftedStarts = new Map<string, number>();
    const oldEnd = target.startMs + target.durationMs;
    const newEnd = updatedTarget.startMs + updatedTarget.durationMs;
    const shrinkMs = oldEnd - newEnd;
    if (options.ripple && shrinkMs > 0 && updatedTarget.startMs === target.startMs && isRippleEligibleTrack(project.tracks, target.trackId)) {
        let floorMs = newEnd;
        for (const next of sameTrackLater) {
            const pulled = Math.max(floorMs, next.startMs - shrinkMs);
            if (pulled !== next.startMs) shiftedStarts.set(next.id, pulled);
            floorMs = pulled + next.durationMs;
        }
    } else {
        let cursor = newEnd;
        for (const next of sameTrackLater) {
            if (next.startMs < cursor) {
                shiftedStarts.set(next.id, cursor);
                cursor += next.durationMs;
            } else {
                cursor = next.startMs + next.durationMs;
            }
        }
    }
    const nextClips = project.clips.map((clip) => {
        if (clip.id === clipId) return updatedTarget;
        const shifted = shiftedStarts.get(clip.id);
        return shifted !== undefined ? { ...clip, startMs: shifted } : clip;
    });
    return {
        ...project,
        clips: clampVisualTransitions(nextClips, project.tracks, project.output?.fps),
    };
}

/** 将有前导空隙的视觉片段一键贴紧前一片段并启用叠化转场。 */
export function snapVisualClipAndCrossfade(
    project: TimelineProject,
    clipId: string,
    options: { ripple: boolean },
): TimelineProject {
    const target = project.clips.find((clip) => clip.id === clipId);
    if (!target || (target.kind !== "video" && target.kind !== "image")) return project;
    const preceding = project.clips
        .filter((clip) => clip.trackId === target.trackId && clip.id !== clipId && (clip.kind === "video" || clip.kind === "image") && clip.startMs + clip.durationMs <= target.startMs)
        .sort((a, b) => (b.startMs + b.durationMs) - (a.startMs + a.durationMs))[0];
    if (!preceding) return project;
    const prevEnd = preceding.startMs + preceding.durationMs;
    const gapMs = target.startMs - prevEnd;
    const maxDur = maxAllowedTransitionDurationMs("crossfade", target.durationMs, preceding);
    const nextTransition = maxDur >= MIN_CLIP_DURATION_MS
        ? { type: "crossfade" as const, durationMs: Math.min(500, maxDur) }
        : target.transitionIn;
    const snapped = project.clips.map((clip) => {
        if (clip.id === clipId) {
            return { ...clip, startMs: prevEnd, transitionIn: nextTransition };
        }
        if (options.ripple && gapMs > 0 && clip.trackId === target.trackId && clip.startMs > target.startMs) {
            return { ...clip, startMs: Math.max(prevEnd + target.durationMs, clip.startMs - gapMs) };
        }
        return clip;
    });
    return {
        ...project,
        clips: clampVisualTransitions(snapped, project.tracks, project.output?.fps),
    };
}

/** 在时间线字幕轨插入一条手动编辑的独立字幕片段（自动避开同轨已有字幕重叠）。 */
export function insertManualSubtitleClip(
    project: TimelineProject,
    atMs: number,
    clipId: string,
): { project: TimelineProject; startMs: number } {
    const targetStart = Math.max(0, Math.round(atMs));
    const existingSubTrack = getSubtitleTracks(project.tracks)[0];
    const subTrackId = existingSubTrack?.id ?? DEFAULT_SUBTITLE_TRACK_ID;
    const nextTracks = existingSubTrack
        ? project.tracks
        : [
              ...project.tracks,
              { id: subTrackId, kind: "subtitle" as const, label: "字幕 1", order: project.tracks.length },
          ];
    const placement = findNearestAvailablePlacement({
        targetStartMs: targetStart,
        durationMs: DEFAULT_MANUAL_SUBTITLE_DURATION_MS,
        trackId: subTrackId,
        clips: project.clips,
    });
    const startMs = placement.fits
        ? placement.startMs
        : project.clips
            .filter((item) => item.trackId === subTrackId)
            .reduce((max, item) => Math.max(max, item.startMs + item.durationMs), 0);
    const nextClip: TimelineClip = {
        id: clipId,
        kind: "subtitle",
        nodeId: MANUAL_SUBTITLE_NODE_ID,
        trackId: subTrackId,
        startMs,
        durationMs: DEFAULT_MANUAL_SUBTITLE_DURATION_MS,
        title: "新字幕",
        text: "输入字幕文字",
    };
    return {
        startMs,
        project: {
            ...project,
            tracks: nextTracks,
            clips: [...project.clips, nextClip],
        },
    };
}
