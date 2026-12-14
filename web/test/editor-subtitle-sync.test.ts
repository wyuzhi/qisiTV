import { describe, expect, test } from "bun:test";

import { projectEntriesToTimelineClip } from "@/components/canvas/use-timeline-auto-subtitle";
import {
    collectTimelineSubtitleSyncNodeIds,
    extractNodeSubtitleEntriesFromTimeline,
    syncNodeSubtitlesToTimeline,
    syncTimelineSubtitleClips,
    timelineHasNonSubtitleEdits,
} from "@/lib/timeline/timeline-build";
import { applyTimelineSubtitleStyleToNodeStyle } from "@/lib/timeline/timeline-subtitle-presets";
import { MANUAL_SUBTITLE_NODE_ID } from "@/lib/timeline/timeline-ripple";
import { createDefaultTracks } from "@/lib/timeline/timeline-tracks";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";
import { createDefaultSubtitleStyle, type SrtEntry, type TimelineClip, type TimelineProject } from "@/types/timeline";

function makeVideoNode(id: string, durationMs: number, entries: SrtEntry[] = [], subtitleUpdatedAt?: string): CanvasNodeData {
    return {
        id,
        type: CanvasNodeType.Video,
        title: `视频 ${id}`,
        position: { x: 0, y: 0 },
        width: 320,
        height: 180,
        metadata: {
            content: `https://example.com/${id}.mp4`,
            storageKey: `resource:res-${id}`,
            durationMs,
            subtitleEntries: entries,
            subtitleUpdatedAt,
        },
    };
}

describe("字幕时间轴对齐（倍速、裁剪、分段与回写）复现测试", () => {
    test("projectEntriesToTimelineClip 按片段倍速 2x 映射源素材台词，不丢后半段也不错位", () => {
        const clip: TimelineClip = {
            id: "v-2x",
            kind: "video",
            nodeId: "node-v1",
            trackId: "video-1",
            startMs: 1_000,
            durationMs: 5_000,
            sourceStartMs: 0,
            sourceDurationMs: 10_000,
            speed: 2,
        };
        const entries: SrtEntry[] = [
            { index: 1, startMs: 2_000, endMs: 4_000, text: "前半句" },
            { index: 2, startMs: 6_000, endMs: 8_000, text: "后半句" },
        ];
        const projected = projectEntriesToTimelineClip(entries, clip, "subtitle-1", "sub");
        expect(projected).toHaveLength(2);
        expect(projected[0]).toMatchObject({ startMs: 2_000, durationMs: 1_000, text: "前半句" });
        expect(projected[1]).toMatchObject({ startMs: 4_000, durationMs: 1_000, text: "后半句" });
    });

    test("projectEntriesToTimelineClip 按 0.5x 慢速与 sourceStartMs 裁剪偏移准确对齐", () => {
        const clip: TimelineClip = {
            id: "v-half",
            kind: "video",
            nodeId: "node-v1",
            trackId: "video-1",
            startMs: 1_000,
            durationMs: 8_000,
            sourceStartMs: 2_000,
            sourceDurationMs: 10_000,
            speed: 0.5,
        };
        // Timeline covers source 2000..6000ms at 0.5x -> timeline 1000..9000ms.
        // Source 3000..4500ms -> timeline 1000 + (3000-2000)/0.5 = 3000ms, duration 1500/0.5 = 3000ms.
        const entries: SrtEntry[] = [{ index: 1, startMs: 3_000, endMs: 4_500, text: "慢放台词" }];
        const projected = projectEntriesToTimelineClip(entries, clip, "subtitle-1", "sub");
        expect(projected).toHaveLength(1);
        expect(projected[0]).toMatchObject({ startMs: 3_000, durationMs: 3_000, text: "慢放台词" });
    });

    test("syncNodeSubtitlesToTimeline 与 syncTimelineSubtitleClips 正确处理裁剪、倍速与分段后的视频片段", () => {
        const entries: SrtEntry[] = [
            { index: 1, startMs: 1_000, endMs: 2_500, text: "第一段台词" },
            { index: 2, startMs: 4_500, endMs: 5_500, text: "被剪掉的中间台词" },
            { index: 3, startMs: 7_000, endMs: 8_500, text: "第二段台词" },
        ];
        const node = makeVideoNode("node-v1", 10_000, entries, "2026-12-14T00:01:00.000Z");
        // Video split into [0..4000ms -> src 0..4000ms] and [4000..8000ms -> src 6000..10000ms]
        const timeline: TimelineProject = {
            version: 2,
            tracks: createDefaultTracks(),
            durationMs: 8_000,
            updatedAt: "2026-12-14T00:00:00.000Z",
            clips: [
                { id: "v-left", kind: "video", nodeId: "node-v1", trackId: "video-1", startMs: 0, durationMs: 4_000, sourceStartMs: 0, sourceDurationMs: 10_000 },
                { id: "v-right", kind: "video", nodeId: "node-v1", trackId: "video-1", startMs: 4_000, durationMs: 4_000, sourceStartMs: 6_000, sourceDurationMs: 10_000 },
            ],
        };

        const syncedFromNode = syncNodeSubtitlesToTimeline(timeline, "node-v1", entries);
        const subClipsA = syncedFromNode.clips.filter((c) => c.kind === "subtitle").sort((a, b) => a.startMs - b.startMs);
        expect(subClipsA).toHaveLength(2);
        expect(subClipsA[0]).toMatchObject({ startMs: 1_000, durationMs: 1_500, text: "第一段台词" });
        expect(subClipsA[1]).toMatchObject({ startMs: 5_000, durationMs: 1_500, text: "第二段台词" });

        const syncedOnReopen = syncTimelineSubtitleClips(timeline, [node]);
        const subClipsB = syncedOnReopen.clips.filter((c) => c.kind === "subtitle").sort((a, b) => a.startMs - b.startMs);
        expect(subClipsB).toHaveLength(2);
        expect(subClipsB[0]).toMatchObject({ startMs: 1_000, durationMs: 1_500, text: "第一段台词" });
        expect(subClipsB[1]).toMatchObject({ startMs: 5_000, durationMs: 1_500, text: "第二段台词" });
    });

    test("syncTimelineSubtitleClips 在时间线已包含同时间保存的手动字幕时，重开不重复生成也不覆盖", () => {
        const savedAt = "2026-12-14T01:00:00.000Z";
        const node = makeVideoNode(
            "node-v1",
            6_000,
            [{ index: 1, startMs: 1_000, endMs: 3_000, text: "手动台词" }],
            savedAt,
        );
        const timeline: TimelineProject = {
            version: 2,
            tracks: createDefaultTracks(),
            durationMs: 6_000,
            updatedAt: savedAt,
            clips: [
                { id: "v1", kind: "video", nodeId: "node-v1", trackId: "video-1", startMs: 0, durationMs: 6_000, sourceStartMs: 0, sourceDurationMs: 6_000 },
                { id: "sub-manual-1", kind: "subtitle", nodeId: MANUAL_SUBTITLE_NODE_ID, trackId: "subtitle-1", startMs: 1_000, durationMs: 2_000, text: "手动台词" },
            ],
        };
        const reopened = syncTimelineSubtitleClips(timeline, [node]);
        const subs = reopened.clips.filter((c) => c.kind === "subtitle");
        expect(subs).toHaveLength(1);
        expect(subs[0]?.id).toBe("sub-manual-1");
    });

    test("外部字幕弹窗修改含手动字幕的节点（非空条目）时，替换旧 MANUAL_SUBTITLE_NODE_ID 不叠层重复", () => {
        const timeline: TimelineProject = {
            version: 2,
            tracks: createDefaultTracks(),
            durationMs: 10_000,
            updatedAt: "2026-12-14T01:00:00.000Z",
            clips: [
                { id: "v1", kind: "video", nodeId: "node-v1", trackId: "video-1", startMs: 0, durationMs: 10_000, sourceStartMs: 0, sourceDurationMs: 10_000 },
                { id: "sub-manual-1", kind: "subtitle", nodeId: MANUAL_SUBTITLE_NODE_ID, trackId: "subtitle-1", startMs: 1_000, durationMs: 2_000, text: "旧手动字幕一" },
                { id: "sub-manual-2", kind: "subtitle", nodeId: MANUAL_SUBTITLE_NODE_ID, trackId: "subtitle-1", startMs: 4_000, durationMs: 2_000, text: "旧手动字幕二" },
            ],
        };
        const updatedEntries: SrtEntry[] = [
            { index: 1, startMs: 1_000, endMs: 3_000, text: "修改后的字幕一" },
        ];

        const syncedDirect = syncNodeSubtitlesToTimeline(timeline, "node-v1", updatedEntries);
        const directSubs = syncedDirect.clips.filter((c) => c.kind === "subtitle");
        expect(directSubs).toHaveLength(1);
        expect(directSubs[0]).toMatchObject({ nodeId: "node-v1", startMs: 1_000, durationMs: 2_000, text: "修改后的字幕一" });

        const newerNode = makeVideoNode("node-v1", 10_000, updatedEntries, "2026-12-14T01:05:00.000Z");
        const syncedOnReopen = syncTimelineSubtitleClips(timeline, [newerNode]);
        const reopenSubs = syncedOnReopen.clips.filter((c) => c.kind === "subtitle");
        expect(reopenSubs).toHaveLength(1);
        expect(reopenSubs[0]).toMatchObject({ nodeId: "node-v1", startMs: 1_000, durationMs: 2_000, text: "修改后的字幕一" });
    });

    test("extractNodeSubtitleEntriesFromTimeline 反向映射裁剪+2x倍速、手动字幕与重叠音轨字幕回源视频坐标", () => {
        const videoNode = makeVideoNode("node-v1", 12_000);
        const audioNode: CanvasNodeData = {
            id: "node-a1",
            type: CanvasNodeType.Audio,
            title: "旁白音频",
            position: { x: 0, y: 0 },
            width: 240,
            height: 80,
            metadata: { content: "https://example.com/a1.mp3", storageKey: "resource:res-a1", durationMs: 6_000 },
        };
        // Video clip covers source 2000..10000ms at 2x speed -> timeline 1000..5000ms.
        const timeline: TimelineProject = {
            version: 2,
            tracks: createDefaultTracks(),
            durationMs: 6_000,
            updatedAt: "2026-12-14T02:00:00.000Z",
            clips: [
                { id: "v1", kind: "video", nodeId: "node-v1", trackId: "video-1", startMs: 1_000, durationMs: 4_000, sourceStartMs: 2_000, sourceDurationMs: 12_000, speed: 2 },
                { id: "a1", kind: "audio", nodeId: "node-a1", trackId: "audio-1", startMs: 1_000, durationMs: 4_000, sourceStartMs: 0, sourceDurationMs: 6_000 },
                // Timeline 1500..2500 -> source 2000 + (500*2)=3000 .. 2000 + (1500*2)=5000
                { id: "sub-direct", kind: "subtitle", nodeId: "node-v1", trackId: "subtitle-1", startMs: 1_500, durationMs: 1_000, text: "直属倍速台词" },
                // Manual subtitle at timeline 2600..3100 -> source 5200..6200
                { id: "sub-manual", kind: "subtitle", nodeId: MANUAL_SUBTITLE_NODE_ID, trackId: "subtitle-1", startMs: 2_600, durationMs: 500, text: "手动补充字幕" },
                // Audio-derived subtitle at timeline 3500..4500 -> source 7000..9000
                { id: "sub-audio", kind: "subtitle", nodeId: "node-a1", trackId: "subtitle-1", startMs: 3_500, durationMs: 1_000, text: "旁白转写字幕" },
            ],
        };
        const entries = extractNodeSubtitleEntriesFromTimeline(timeline, "node-v1", [videoNode, audioNode]);
        expect(entries).toEqual([
            { index: 1, startMs: 3_000, endMs: 5_000, text: "直属倍速台词" },
            { index: 2, startMs: 5_200, endMs: 6_200, text: "手动补充字幕" },
            { index: 3, startMs: 7_000, endMs: 9_000, text: "旁白转写字幕" },
        ]);
    });

    test("collectTimelineSubtitleSyncNodeIds 包含手动字幕覆盖的视频节点且不误清未入轨的其它画布节点", () => {
        const inTimeline = makeVideoNode("node-v1", 8_000);
        const unrelated = makeVideoNode("node-v2", 8_000, [{ index: 1, startMs: 0, endMs: 2_000, text: "保持不动" }]);
        const nextTimeline: TimelineProject = {
            version: 2,
            tracks: createDefaultTracks(),
            durationMs: 8_000,
            updatedAt: "2026-12-14T02:00:00.000Z",
            clips: [
                { id: "v1", kind: "video", nodeId: "node-v1", trackId: "video-1", startMs: 0, durationMs: 8_000, sourceStartMs: 0, sourceDurationMs: 8_000 },
                { id: "sub-m1", kind: "subtitle", nodeId: MANUAL_SUBTITLE_NODE_ID, trackId: "subtitle-1", startMs: 1_000, durationMs: 2_000, text: "手动字幕" },
            ],
        };
        const targets = collectTimelineSubtitleSyncNodeIds(nextTimeline, null, [inTimeline, unrelated]);
        expect(targets).toEqual(["node-v1"]);

        // 若视频节点 V2 从时间线中整体移出，不应把 V2 纳入回写集合从而清空画布上 V2 自己的字幕。
        const prevWithRemoved: TimelineProject = {
            ...nextTimeline,
            clips: [
                ...nextTimeline.clips,
                { id: "v2", kind: "video", nodeId: "node-v2", trackId: "video-1", startMs: 8_000, durationMs: 8_000, sourceStartMs: 0, sourceDurationMs: 8_000 },
                { id: "sub-v2", kind: "subtitle", nodeId: "node-v2", trackId: "subtitle-1", startMs: 8_000, durationMs: 2_000, text: "保持不动" },
            ],
        };
        const targetsAfterRemove = collectTimelineSubtitleSyncNodeIds(nextTimeline, prevWithRemoved, [inTimeline, unrelated]);
        expect(targetsAfterRemove).toEqual(["node-v1"]);
    });

    test("applyTimelineSubtitleStyleToNodeStyle 与 timelineHasNonSubtitleEdits 准确同步样式并识别画面剪辑", () => {
        const merged = applyTimelineSubtitleStyleToNodeStyle(
            { ...createDefaultSubtitleStyle(), fontSize: 30, highlightTextColor: "#00ff88" },
            { preset: "cinema-yellow", position: "top" },
        );
        expect(merged).toMatchObject({ color: "#ffd84d", position: "top", fontSize: 30, highlightTextColor: "#00ff88" });
        const scaled = applyTimelineSubtitleStyleToNodeStyle(merged, { scale: "lg" });
        expect(scaled.fontSize).toBe(22);

        const videoNode = makeVideoNode("node-v1", 10_000);
        const subtitleOnlyTimeline: TimelineProject = {
            version: 2,
            tracks: createDefaultTracks(),
            durationMs: 10_000,
            updatedAt: "2026-12-14T02:00:00.000Z",
            clips: [
                { id: "v1", kind: "video", nodeId: "node-v1", trackId: "video-1", startMs: 0, durationMs: 10_000, sourceStartMs: 0, sourceDurationMs: 10_000 },
                { id: "s1", kind: "subtitle", nodeId: "node-v1", trackId: "subtitle-1", startMs: 1_000, durationMs: 2_000, text: "字幕" },
            ],
        };
        expect(timelineHasNonSubtitleEdits(subtitleOnlyTimeline, [videoNode])).toBe(false);

        const trimmedTimeline: TimelineProject = {
            ...subtitleOnlyTimeline,
            clips: [
                { id: "v1", kind: "video", nodeId: "node-v1", trackId: "video-1", startMs: 0, durationMs: 6_000, sourceStartMs: 2_000, sourceDurationMs: 10_000 },
            ],
        };
        expect(timelineHasNonSubtitleEdits(trimmedTimeline, [videoNode])).toBe(true);
    });
});
