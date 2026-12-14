// 从画布节点构建时间线数据：视频/音频节点自动入轨，字幕条目转成字幕片段。
// 构建是单向快照：时间线保存后用户可自由拖拽，重新构建不覆盖已有时间线。

import type { CanvasNodeData } from "@/types/canvas";
import type { SrtEntry, TimelineClip, TimelineProject } from "@/types/timeline";
import { effectiveClipSpeed, requiredSourceDurationMs } from "./timeline-canonical-plan";
import { MANUAL_SUBTITLE_NODE_ID } from "./timeline-ripple";
import { DEFAULT_AUDIO_TRACK_ID, DEFAULT_SUBTITLE_TRACK_ID, DEFAULT_VIDEO_TRACK_ID, createDefaultTracks, getVisualTracks } from "./timeline-tracks";
import { MIN_CLIP_DURATION_MS, getTimelineVisualEndMs, resolveNodeTimelineClipTitle } from "./timeline-view";

function nodeDurationMs(node: CanvasNodeData, fallbackMs = 4_000): number {
    const durationMs = node.metadata?.durationMs;
    return durationMs && durationMs > 0 ? Math.round(durationMs) : fallbackMs;
}

function parseTimestampMs(raw?: string): number {
    if (!raw) return 0;
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : 0;
}

function overlapMs(aStart: number, aEnd: number, bStart: number, bEnd: number): number {
    return Math.min(aEnd, bEnd) - Math.max(aStart, bStart);
}

/**
 * 将源素材局部字幕条目投影到时间线媒体片段范围：
 * 按片段 sourceStartMs、durationMs 与倍速 speed 裁切并映射到时间线绝对坐标。
 */
export function projectSourceEntriesToTimelineClip(
    entries: ReadonlyArray<SrtEntry>,
    clip: TimelineClip,
    subtitleTrackId: string,
    idPrefix: string,
): TimelineClip[] {
    const speed = effectiveClipSpeed(clip.speed);
    const srcStart = Math.max(0, clip.sourceStartMs || 0);
    const clipDuration = Math.max(0, clip.durationMs);
    const srcSpan = requiredSourceDurationMs(clipDuration, speed);
    const srcEnd = srcStart + srcSpan;
    const clipEndMs = clip.startMs + clipDuration;
    const out: TimelineClip[] = [];

    entries.forEach((entry, index) => {
        const text = (entry.text || "").trim();
        if (!text) return;
        const clippedStart = Math.max(srcStart, entry.startMs);
        const clippedEnd = Math.min(srcEnd, entry.endMs);
        if (clippedEnd <= clippedStart) return;
        const relStartMs = Math.round((clippedStart - srcStart) / speed);
        const relEndMs = Math.round((clippedEnd - srcStart) / speed);
        const timelineStartMs = Math.max(0, clip.startMs + relStartMs);
        const timelineEndMs = Math.min(clipEndMs, clip.startMs + relEndMs);
        const durationMs = timelineEndMs - timelineStartMs;
        if (durationMs < MIN_CLIP_DURATION_MS) return;
        out.push({
            id: `${idPrefix}-${index}-${timelineStartMs}`,
            kind: "subtitle",
            nodeId: clip.nodeId,
            trackId: subtitleTrackId,
            startMs: timelineStartMs,
            durationMs,
            title: text.slice(0, 24),
            sourceStartMs: clippedStart,
            sourceDurationMs: Math.max(0, clippedEnd - clippedStart),
            subtitleEntryIndex: entry.index ?? index,
            text,
        });
    });

    return out;
}

/**
 * 从画布节点生成时间线片段。
 * - 视频节点 → 视频轨片段（顺序排布，首尾相接）；
 * - 音频节点 → 音频轨片段（顺序排布）；
 * - 视频节点的字幕条目 → 字幕轨片段（相对该视频片段起点偏移）。
 */
export function buildTimelineFromNodes(nodes: CanvasNodeData[]): TimelineProject {
    const videoNodes = nodes.filter((node) => node.type === "video" && Boolean(node.metadata?.content || node.metadata?.storageKey));
    const audioNodes = nodes.filter((node) => node.type === "audio" && Boolean(node.metadata?.content || node.metadata?.storageKey));
    const clips: TimelineClip[] = [];

    let videoCursorMs = 0;
    for (const node of videoNodes) {
        const durationMs = nodeDurationMs(node);
        const videoClip: TimelineClip = {
            id: `clip-${node.id}`,
            kind: "video",
            nodeId: node.id,
            trackId: DEFAULT_VIDEO_TRACK_ID,
            startMs: videoCursorMs,
            durationMs,
            title: resolveNodeTimelineClipTitle(node),
            sourceStartMs: 0,
            sourceDurationMs: durationMs,
        };
        clips.push(videoClip);

        const entries = node.metadata?.subtitleEntries || [];
        clips.push(...projectSourceEntriesToTimelineClip(entries, videoClip, DEFAULT_SUBTITLE_TRACK_ID, `clip-${node.id}-sub`));
        videoCursorMs += durationMs;
    }

    let audioCursorMs = 0;
    for (const node of audioNodes) {
        const durationMs = nodeDurationMs(node);
        clips.push({
            id: `clip-${node.id}`,
            kind: "audio",
            nodeId: node.id,
            trackId: DEFAULT_AUDIO_TRACK_ID,
            startMs: audioCursorMs,
            durationMs,
            title: resolveNodeTimelineClipTitle(node),
            sourceStartMs: 0,
            sourceDurationMs: durationMs,
            volume: 1,
            fadeInMs: 0,
            fadeOutMs: 0,
        });
        audioCursorMs += durationMs;
    }

    return {
        version: 2,
        tracks: createDefaultTracks(),
        clips,
        durationMs: getTimelineVisualEndMs(clips),
        updatedAt: new Date().toISOString(),
    };
}

/** 判断某个节点是否已经出现在时间线中（按 nodeId 去重）。 */
export function isNodeInTimeline(nodeId: string, timeline: TimelineProject | null | undefined): boolean {
    return Boolean(timeline?.clips.some((clip) => clip.nodeId === nodeId));
}

/** 若触发节点尚未入轨且带有可剪辑媒体内容，将其追加到对应轨道末尾（并带上节点字幕）。 */
export function appendNodeClipToTimeline(
    timeline: TimelineProject,
    node: CanvasNodeData,
): { timeline: TimelineProject; clipId: string } | null {
    const kind = node.type === "video" ? "video" : node.type === "audio" ? "audio" : node.type === "image" ? "image" : null;
    if (!kind || (!node.metadata?.content && !node.metadata?.storageKey)) return null;
    if (isNodeInTimeline(node.id, timeline)) return null;
    const track = kind === "audio"
        ? timeline.tracks.find((item) => item.kind === "audio") ?? timeline.tracks.find((item) => item.id === DEFAULT_AUDIO_TRACK_ID)
        : getVisualTracks(timeline.tracks)[0] ?? timeline.tracks.find((item) => item.id === DEFAULT_VIDEO_TRACK_ID);
    if (!track || track.locked) return null;
    const durationMs = nodeDurationMs(node, kind === "image" ? 3_000 : 4_000);
    const startMs = timeline.clips
        .filter((clip) => clip.trackId === track.id)
        .reduce((max, clip) => Math.max(max, clip.startMs + clip.durationMs), 0);
    const clipId = `clip-${node.id}`;
    const mediaClip: TimelineClip = {
        id: clipId,
        kind,
        nodeId: node.id,
        trackId: track.id,
        startMs,
        durationMs,
        title: resolveNodeTimelineClipTitle(node),
        ...(kind === "image" ? {} : { sourceStartMs: 0, sourceDurationMs: durationMs, volume: 1, fadeInMs: 0, fadeOutMs: 0 }),
    };
    const nextClips: TimelineClip[] = [...timeline.clips, mediaClip];
    if (kind === "video") {
        const subtitleTrackId = timeline.tracks.find((item) => item.kind === "subtitle")?.id ?? DEFAULT_SUBTITLE_TRACK_ID;
        nextClips.push(...projectSourceEntriesToTimelineClip(node.metadata?.subtitleEntries || [], mediaClip, subtitleTrackId, `clip-${node.id}-sub`));
    }
    return {
        clipId,
        timeline: {
            ...timeline,
            clips: nextClips,
            durationMs: getTimelineVisualEndMs(nextClips),
            updatedAt: new Date().toISOString(),
        },
    };
}

function projectEntriesForVideoClips(
    videoClips: ReadonlyArray<TimelineClip>,
    nodeId: string,
    entries: ReadonlyArray<SrtEntry>,
    subtitleTrackId: string,
): TimelineClip[] {
    if (!entries.length) return [];
    const ordered = videoClips.slice().sort((a, b) => a.startMs - b.startMs);
    if (!ordered.length) {
        const out: TimelineClip[] = [];
        entries.forEach((entry, index) => {
            const text = (entry.text || "").trim();
            if (!text) return;
            const startMs = Math.max(0, Math.round(entry.startMs));
            const endMs = Math.max(startMs + MIN_CLIP_DURATION_MS, Math.round(entry.endMs));
            out.push({
                id: `clip-${nodeId}-sub-${index}-${startMs}`,
                kind: "subtitle",
                nodeId,
                trackId: subtitleTrackId,
                startMs,
                durationMs: endMs - startMs,
                title: text.slice(0, 24),
                sourceStartMs: startMs,
                sourceDurationMs: endMs - startMs,
                subtitleEntryIndex: entry.index ?? index,
                text,
            });
        });
        return out;
    }
    const projected: TimelineClip[] = [];
    ordered.forEach((videoClip, clipIdx) => {
        const prefix = ordered.length === 1 ? `clip-${nodeId}-sub` : `clip-${nodeId}-seg${clipIdx}-sub`;
        projected.push(...projectSourceEntriesToTimelineClip(entries, videoClip, subtitleTrackId, prefix));
    });
    return projected;
}

function stripNodeSubtitleClips(
    clips: ReadonlyArray<TimelineClip>,
    nodeId: string,
    videoClips: ReadonlyArray<TimelineClip>,
): TimelineClip[] {
    const otherVideoClips = clips.filter((clip) => clip.kind === "video" && clip.nodeId !== nodeId);
    return clips.filter((clip) => {
        if (clip.kind !== "subtitle") return true;
        if (clip.nodeId === nodeId) return false;
        if (clip.nodeId === MANUAL_SUBTITLE_NODE_ID && videoClips.length > 0) {
            const subEnd = clip.startMs + clip.durationMs;
            const overlapsTarget = videoClips.some((vc) => overlapMs(clip.startMs, subEnd, vc.startMs, vc.startMs + vc.durationMs) >= MIN_CLIP_DURATION_MS);
            const overlapsOther = otherVideoClips.some((vc) => overlapMs(clip.startMs, subEnd, vc.startMs, vc.startMs + vc.durationMs) >= MIN_CLIP_DURATION_MS);
            if (overlapsTarget && !overlapsOther) return false;
        }
        return true;
    });
}

/**
 * 将节点字幕条目同步回项目时间线：按该节点全部视频片段的裁剪起点、倍速与位置重建字幕片段；
 * 同时替换仅落在该节点画面上的旧手动字幕，避免外部编辑后新旧字幕叠层重复。
 */
export function syncNodeSubtitlesToTimeline(timeline: TimelineProject, nodeId: string, entries: SrtEntry[]): TimelineProject {
    const subtitleTrackId = timeline.tracks.find((track) => track.kind === "subtitle")?.id ?? DEFAULT_SUBTITLE_TRACK_ID;
    const videoClips = timeline.clips.filter((clip) => clip.nodeId === nodeId && clip.kind === "video");
    const hasSubtitleClips = timeline.clips.some((clip) => clip.nodeId === nodeId && clip.kind === "subtitle");
    if (!videoClips.length && !hasSubtitleClips) return timeline;
    const clips = stripNodeSubtitleClips(timeline.clips, nodeId, videoClips);
    clips.push(...projectEntriesForVideoClips(videoClips, nodeId, entries, subtitleTrackId));
    return {
        ...timeline,
        clips,
        durationMs: getTimelineVisualEndMs(clips),
        updatedAt: new Date().toISOString(),
    };
}

/**
 * 打开时间线弹窗时的兜底同步：
 * - 当节点字幕更新时间严格晚于时间线更新时间（如在独立字幕弹窗或外部工具中修改/清空），
 *   移除该节点直属字幕与仅落在该节点画面上的旧手动字幕，按当前裁剪、倍速与分段坐标重建；
 * - 当时间线尚未包含该节点（含手动/音频重叠）任何字幕而节点已有字幕时，导入节点字幕；
 * - 当时间线本身已是最新保存（含手动字幕或时间线内精细编辑）时，原样保留，不覆写也不重复生成。
 */
export function syncTimelineSubtitleClips(timeline: TimelineProject, nodes: CanvasNodeData[]): TimelineProject {
    const subtitleTrackId = timeline.tracks.find((track) => track.kind === "subtitle")?.id ?? DEFAULT_SUBTITLE_TRACK_ID;
    const timelineUpdatedMs = parseTimestampMs(timeline.updatedAt);
    const videoClipsByNode = new Map<string, TimelineClip[]>();
    for (const clip of timeline.clips) {
        if (clip.kind !== "video" || !clip.nodeId) continue;
        const list = videoClipsByNode.get(clip.nodeId) ?? [];
        list.push(clip);
        videoClipsByNode.set(clip.nodeId, list);
    }

    let changed = false;
    let clips = [...timeline.clips];
    for (const [nodeId, videoClips] of videoClipsByNode) {
        const node = nodes.find((item) => item.id === nodeId);
        if (!node) continue;
        const entries = node.metadata?.subtitleEntries || [];
        const nodeUpdatedMs = parseTimestampMs(node.metadata?.subtitleUpdatedAt);
        const nodeIsNewer = nodeUpdatedMs > 0 && nodeUpdatedMs > timelineUpdatedMs;
        const hasDirectSubs = clips.some((clip) => clip.kind === "subtitle" && clip.nodeId === nodeId);
        const hasCoveringSubs = hasDirectSubs || clips.some(
            (clip) =>
                clip.kind === "subtitle"
                && Boolean(clip.text?.trim())
                && videoClips.some((vc) => overlapMs(clip.startMs, clip.startMs + clip.durationMs, vc.startMs, vc.startMs + vc.durationMs) >= MIN_CLIP_DURATION_MS),
        );

        const shouldRebuild = nodeIsNewer || (entries.length > 0 && !hasCoveringSubs);
        if (!shouldRebuild) continue;

        if (nodeIsNewer) {
            const stripped = stripNodeSubtitleClips(clips, nodeId, videoClips);
            if (stripped.length !== clips.length) {
                clips = stripped;
                changed = true;
            }
        } else if (hasDirectSubs) {
            clips = clips.filter((clip) => !(clip.kind === "subtitle" && clip.nodeId === nodeId));
            changed = true;
        }
        if (entries.length > 0) {
            const rebuilt = projectEntriesForVideoClips(videoClips, nodeId, entries, subtitleTrackId);
            if (rebuilt.length > 0) {
                clips.push(...rebuilt);
                changed = true;
            }
        }
    }

    if (!changed) return timeline;
    return {
        ...timeline,
        clips,
        durationMs: getTimelineVisualEndMs(clips),
        updatedAt: timeline.updatedAt || new Date().toISOString(),
    };
}

/**
 * 将时间线字幕片段反向投影回画布视频节点的源素材坐标（支持裁剪 sourceStartMs、倍速 speed、
 * 分段视频、手动字幕与重叠音轨字幕），确保在剪辑界面保存后画布节点字幕准确同步。
 */
export function extractNodeSubtitleEntriesFromTimeline(
    timeline: TimelineProject,
    nodeId: string,
    nodes?: ReadonlyArray<CanvasNodeData>,
): SrtEntry[] {
    const videoClips = timeline.clips
        .filter((clip) => clip.nodeId === nodeId && clip.kind === "video")
        .sort((a, b) => a.startMs - b.startMs);
    const videoNodeIds = new Set(
        timeline.clips.filter((clip) => clip.kind === "video" && clip.nodeId).map((clip) => clip.nodeId),
    );
    const audioNodeIds = new Set(
        (nodes || []).filter((item) => item.type === "audio").map((item) => item.id),
    );
    const directSubs = timeline.clips.filter(
        (clip) => clip.kind === "subtitle" && clip.nodeId === nodeId && Boolean(clip.text?.trim()),
    );
    const extraSubs = videoClips.length > 0
        ? timeline.clips.filter((clip) => {
              if (clip.kind !== "subtitle" || !clip.text?.trim() || clip.nodeId === nodeId) return false;
              const isManual = clip.nodeId === MANUAL_SUBTITLE_NODE_ID;
              const isAudioDerived = !videoNodeIds.has(clip.nodeId) && (
                  audioNodeIds.has(clip.nodeId)
                  || timeline.clips.some((other) => other.kind === "audio" && other.nodeId === clip.nodeId)
              );
              if (!isManual && !isAudioDerived) return false;
              const subEnd = clip.startMs + clip.durationMs;
              const overlapsVideo = videoClips.some((vc) => overlapMs(clip.startMs, subEnd, vc.startMs, vc.startMs + vc.durationMs) >= MIN_CLIP_DURATION_MS);
              if (!overlapsVideo) return false;
              // 若同一时间段已有该视频节点的直属字幕，仅保留手动字幕或无重叠的音轨字幕。
              if (!isManual && directSubs.some((direct) => overlapMs(clip.startMs, subEnd, direct.startMs, direct.startMs + direct.durationMs) >= MIN_CLIP_DURATION_MS)) {
                  return false;
              }
              return true;
          })
        : [];

    const rawEntries: Array<{ startMs: number; endMs: number; text: string }> = [];
    const mapSubtitle = (clip: TimelineClip, isDirect: boolean) => {
        const text = (clip.text || "").trim();
        if (!text) return;
        const subStart = clip.startMs;
        const subEnd = clip.startMs + Math.max(MIN_CLIP_DURATION_MS, clip.durationMs);
        if (!videoClips.length) {
            rawEntries.push({
                startMs: Math.max(0, Math.round(subStart)),
                endMs: Math.max(Math.round(subStart) + MIN_CLIP_DURATION_MS, Math.round(subEnd)),
                text,
            });
            return;
        }
        const overlapping = videoClips.filter((vc) => overlapMs(subStart, subEnd, vc.startMs, vc.startMs + vc.durationMs) >= MIN_CLIP_DURATION_MS);
        const targets = overlapping.length
            ? overlapping
            : isDirect
                ? [videoClips.reduce((best, candidate) => {
                      const bestDist = Math.abs(best.startMs - subStart);
                      const candDist = Math.abs(candidate.startMs - subStart);
                      return candDist < bestDist ? candidate : best;
                  }, videoClips[0])]
                : [];
        for (const vc of targets) {
            const ovStart = overlapping.length > 1 || !isDirect ? Math.max(subStart, vc.startMs) : subStart;
            const ovEnd = overlapping.length > 1 || !isDirect ? Math.min(subEnd, vc.startMs + vc.durationMs) : subEnd;
            if (ovEnd - ovStart < MIN_CLIP_DURATION_MS) continue;
            const speed = effectiveClipSpeed(vc.speed);
            const vcSrcStart = Math.max(0, vc.sourceStartMs || 0);
            const startMs = Math.max(0, Math.round(vcSrcStart + (ovStart - vc.startMs) * speed));
            const endMs = Math.max(startMs + MIN_CLIP_DURATION_MS, Math.round(vcSrcStart + (ovEnd - vc.startMs) * speed));
            rawEntries.push({ startMs, endMs, text });
        }
    };

    directSubs.forEach((clip) => mapSubtitle(clip, true));
    extraSubs.forEach((clip) => mapSubtitle(clip, false));

    const sorted = rawEntries.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
    const deduped: SrtEntry[] = [];
    for (const entry of sorted) {
        const prev = deduped[deduped.length - 1];
        if (prev && prev.startMs === entry.startMs && prev.endMs === entry.endMs && prev.text === entry.text) {
            continue;
        }
        deduped.push({ index: deduped.length + 1, ...entry });
    }
    return deduped;
}

/** 收集时间线保存时需要回写字幕/样式的画布视频节点 ID（包含手动字幕或重叠音轨字幕覆盖到的视频节点，不误清已从时间线移除的视频节点）。 */
export function collectTimelineSubtitleSyncNodeIds(
    nextTimeline: TimelineProject,
    previousTimeline: TimelineProject | null | undefined,
    nodes: ReadonlyArray<CanvasNodeData>,
): string[] {
    const nodeById = new Map(nodes.map((item) => [item.id, item]));
    const ids = new Set<string>();
    const addIfRealNode = (id?: string) => {
        if (id && id !== MANUAL_SUBTITLE_NODE_ID && nodeById.has(id)) ids.add(id);
    };

    const nextVideoClips = nextTimeline.clips.filter((clip) => clip.kind === "video");
    const nextVideoNodeIds = new Set(nextVideoClips.map((clip) => clip.nodeId).filter(Boolean));
    const prevVideoNodeIds = new Set(
        (previousTimeline?.clips || []).filter((clip) => clip.kind === "video").map((clip) => clip.nodeId).filter(Boolean),
    );

    for (const clip of nextTimeline.clips) {
        if (clip.kind === "subtitle") addIfRealNode(clip.nodeId);
    }
    for (const clip of previousTimeline?.clips || []) {
        if (clip.kind !== "subtitle" || !clip.nodeId) continue;
        // 仅当视频节点仍在当前时间线中（或原本就无视频片段）时，才在删除字幕后回写清空；
        // 若整个视频片段被移出时间线，则保留画布原节点自己的字幕。
        if (nextVideoNodeIds.has(clip.nodeId) || !prevVideoNodeIds.has(clip.nodeId)) {
            addIfRealNode(clip.nodeId);
        }
    }
    for (const node of nodes) {
        if (nextVideoNodeIds.has(node.id) && (node.metadata?.subtitleEntries?.length ?? 0) > 0) {
            ids.add(node.id);
        }
    }

    // 任意手动字幕或非视频节点的字幕与当前时间线中某个画布视频片段重叠时，该视频节点也必须纳入回写集合。
    const subtitleClips = [
        ...(previousTimeline?.clips || []).filter((clip) => clip.kind === "subtitle"),
        ...nextTimeline.clips.filter((clip) => clip.kind === "subtitle"),
    ];
    if (subtitleClips.length > 0 && nextVideoClips.length > 0) {
        for (const vc of nextVideoClips) {
            if (!nodeById.has(vc.nodeId)) continue;
            if (subtitleClips.some((sub) => overlapMs(sub.startMs, sub.startMs + sub.durationMs, vc.startMs, vc.startMs + vc.durationMs) >= MIN_CLIP_DURATION_MS)) {
                ids.add(vc.nodeId);
            }
        }
    }

    return Array.from(ids);
}

/** 判断时间线是否包含除字幕以外的画面/音频剪辑修改（裁剪、分段、变速、转场、音轨混音或多段拼接）。 */
export function timelineHasNonSubtitleEdits(
    timeline: TimelineProject,
    nodes: ReadonlyArray<CanvasNodeData>,
): boolean {
    const mediaClips = timeline.clips.filter((clip) => clip.kind !== "subtitle");
    if (!mediaClips.length) return false;
    if (mediaClips.length > 1) return true;
    const only = mediaClips[0];
    if (only.kind !== "video") return true;
    const sourceNode = nodes.find((item) => item.id === only.nodeId);
    const fullDuration = sourceNode?.metadata?.durationMs || only.sourceDurationMs || only.durationMs;
    if ((only.sourceStartMs || 0) > 50) return true;
    if (Math.abs(only.durationMs - fullDuration) > 250) return true;
    if (Math.abs(effectiveClipSpeed(only.speed) - 1) > 1e-4) return true;
    if (only.transitionIn) return true;
    if (typeof only.volume === "number" && Math.abs(only.volume - 1) > 1e-4) return true;
    if ((only.fadeInMs || 0) > 0 || (only.fadeOutMs || 0) > 0) return true;
    if (timeline.tracks.some((track) => track.id === only.trackId && (track.muted || track.visible === false))) return true;
    return false;
}
