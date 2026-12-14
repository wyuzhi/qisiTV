import { describe, expect, test } from "bun:test";

import { projectEntriesToTimelineClip, resolveTranscribableClips } from "@/components/canvas/use-timeline-auto-subtitle";
import {
    buildTimelineFcpxml,
    buildTimelineSrtContent,
    exportTimelineFcpxmlPackage,
    fcpxmlExportNotes,
    sanitizeArchiveSegment,
    toFcpxmlTime,
} from "@/lib/timeline/timeline-fcpxml";
import {
    closeGapAfterEdgeTrim,
    closeTrackGaps,
    deleteClipsFromProject,
    findActiveClipAtPlayhead,
    planMultiClipMove,
    resolveFrameStepMs,
    rippleTrimClipEnd,
    rippleTrimClipStart,
    selectTrackRangeClips,
} from "@/lib/timeline/timeline-ripple";
import { resolveTimelineSubtitleStyle, TIMELINE_SUBTITLE_PRESETS } from "@/lib/timeline/timeline-subtitle-presets";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";
import type { TimelineProject } from "@/types/timeline";

function sampleProject(): TimelineProject {
    return {
        version: 2,
        durationMs: 12_000,
        tracks: [
            { id: "v1", kind: "video", label: "主视频轨", order: 0 },
            { id: "a1", kind: "audio", label: "音频轨", order: 1 },
            { id: "s1", kind: "subtitle", label: "字幕轨", order: 2, locked: true },
        ],
        clips: [
            { id: "c1", kind: "video", nodeId: "n1", trackId: "v1", startMs: 0, durationMs: 4_000, sourceStartMs: 0, sourceDurationMs: 6_000, title: "镜头1", volume: 1 },
            { id: "c2", kind: "video", nodeId: "n2", trackId: "v1", startMs: 4_000, durationMs: 4_000, sourceStartMs: 0, sourceDurationMs: 6_000, title: "镜头2", volume: 1 },
            { id: "c3", kind: "video", nodeId: "n3", trackId: "v1", startMs: 8_000, durationMs: 4_000, sourceStartMs: 0, sourceDurationMs: 6_000, title: "镜头3", volume: 1 },
            { id: "a1c1", kind: "audio", nodeId: "na1", trackId: "a1", startMs: 1_000, durationMs: 5_000, sourceStartMs: 0, sourceDurationMs: 8_000, title: "配乐", volume: 0.5 },
            { id: "sub1", kind: "subtitle", nodeId: "n1", trackId: "s1", startMs: 500, durationMs: 2_000, text: "第一句台词" },
            { id: "sub2", kind: "subtitle", nodeId: "n2", trackId: "s1", startMs: 4_500, durationMs: 2_000, text: "第二句台词" },
        ],
    };
}

describe("FCPXML handoff", () => {
    test("retimes video and audio around nonzero in-points without changing the timeline duration", () => {
        const draft = sampleProject();
        draft.clips = draft.clips.filter(c => c.id === "c1" || c.id === "a1c1");
        Object.assign(draft.clips[0], { speed: 2, sourceStartMs: 1000, durationMs: 2000 });
        Object.assign(draft.clips[1], { speed: 0.5, sourceStartMs: 500, durationMs: 3000 });
        const xml = buildTimelineFcpxml({ draft, title: "剪辑测试", width: 1280, height: 720, fps: 30,
            assets: draft.clips.map((clip, i) => ({ assetId: "r" + (i + 2), sourceKey: clip.nodeId,
                fileName: i + ".mp4", relPath: "media/" + i + ".mp4", title: clip.title!, kind: i ? "audio" : "video",
                hasAudio: true, hasVideo: !i, durationMs: clip.sourceDurationMs! })),
        });
        const point = (t: number, v: number) => `<timept time="${toFcpxmlTime(t, 30)}" value="${toFcpxmlTime(v, 30)}" interp="linear"/>`;
        expect(xml).toContain(point(1000, 1000));
        expect(xml).toContain(point(3000, 5000));
        expect(xml).toContain(point(500, 500));
        expect(xml).toContain(point(3500, 2000));
        expect(xml).toContain(`<sequence format="r1" duration="${toFcpxmlTime(draft.durationMs, 30)}"`);
        expect(fcpxmlExportNotes(draft)).toEqual([]);
    });

    test("declining omitted effects reads no source and hidden tracks do not trigger a warning", async () => {
        const draft = sampleProject();
        draft.clips[1].transitionIn = { type: "crossfade", durationMs: 500 };
        draft.clips[3].fadeInMs = 300;
        const notes = fcpxmlExportNotes(draft);
        expect(notes).toHaveLength(2);
        expect(notes[0]).toContain("硬切");
        let confirmed = false;
        await expect(exportTimelineFcpxmlPackage({ draft, nodes: [], title: "剪辑",
            confirmOmissions: async actual => { confirmed = true; expect(actual).toEqual(notes); return false; },
        })).rejects.toMatchObject({ name: "AbortError" });
        expect(confirmed).toBe(true);
        draft.tracks[0].visible = false;
        draft.tracks[1].muted = true;
        expect(fcpxmlExportNotes(draft)).toEqual([]);
    });
});

describe("timeline ripple editing & multi-select helpers", () => {
    test("ripple delete closes gap on video track while keeping subtitle track timing intact", () => {
        const next = deleteClipsFromProject(sampleProject(), ["c2"], { ripple: true });
        expect(next.clips.find((c) => c.id === "c2")).toBeUndefined();
        expect(next.clips.find((c) => c.id === "c1")?.startMs).toBe(0);
        expect(next.clips.find((c) => c.id === "c3")?.startMs).toBe(4_000);
        // Deleting a subtitle must NOT ripple-shift later subtitles out of speech sync.
        const subRemoved = deleteClipsFromProject(sampleProject(), ["sub1"], { ripple: true });
        expect(subRemoved.clips.find((c) => c.id === "sub2")?.startMs).toBe(4_500);
    });

    test("non-ripple delete preserves downstream clip positions", () => {
        const next = deleteClipsFromProject(sampleProject(), ["c2"], { ripple: false });
        expect(next.clips.find((c) => c.id === "c3")?.startMs).toBe(8_000);
    });

    test.each([false, true])("deleting the first visual clip clears an orphaned crossfade (ripple=%s)", (ripple) => {
        const project = sampleProject();
        const incoming = project.clips.find((clip) => clip.id === "c2")!;
        incoming.transitionIn = { type: "crossfade", durationMs: 500 };
        const retained = project.clips.find((clip) => clip.id === "c3")!;
        retained.transitionIn = { type: "crossfade", durationMs: 600 };

        const updated = deleteClipsFromProject(project, ["c1"], { ripple });

        expect(updated.clips.find((clip) => clip.id === "c2")?.transitionIn).toBeUndefined();
        expect(updated.clips.find((clip) => clip.id === "c3")?.transitionIn).toEqual(retained.transitionIn);
        expect(incoming.transitionIn).toEqual({ type: "crossfade", durationMs: 500 });
    });

    test("Q (rippleTrimClipStart) and W (rippleTrimClipEnd) trim and pull downstream clips forward", () => {
        const base = sampleProject();
        const qRes = rippleTrimClipStart(base, "c2", 5_500, { ripple: true });
        expect(qRes.ok).toBe(true);
        if (qRes.ok) {
            expect(qRes.nextPlayheadMs).toBe(4_000);
            const c2 = qRes.project.clips.find((c) => c.id === "c2")!;
            expect(c2.startMs).toBe(4_000);
            expect(c2.durationMs).toBe(2_500);
            expect(c2.sourceStartMs).toBe(1_500);
            expect(qRes.project.clips.find((c) => c.id === "c3")?.startMs).toBe(6_500);
        }

        const wRes = rippleTrimClipEnd(base, "c1", 2_500, { ripple: true });
        expect(wRes.ok).toBe(true);
        if (wRes.ok) {
            expect(wRes.nextPlayheadMs).toBe(2_500);
            expect(wRes.project.clips.find((c) => c.id === "c1")?.durationMs).toBe(2_500);
            expect(wRes.project.clips.find((c) => c.id === "c2")?.startMs).toBe(2_500);
            expect(wRes.project.clips.find((c) => c.id === "c3")?.startMs).toBe(6_500);
        }
    });

    test("closeGapAfterEdgeTrim and closeTrackGaps pack video/audio clips tightly from 0ms", () => {
        const before = sampleProject();
        const afterTrimEnd: TimelineProject = {
            ...before,
            clips: before.clips.map((c) => (c.id === "c1" ? { ...c, durationMs: 2_000 } : c)),
        };
        const closed = closeGapAfterEdgeTrim(before, afterTrimEnd, "c1", "trim-end");
        expect(closed.clips.find((c) => c.id === "c2")?.startMs).toBe(2_000);
        expect(closed.clips.find((c) => c.id === "c3")?.startMs).toBe(6_000);

        const gapped = deleteClipsFromProject(before, ["c1"], { ripple: false });
        const packed = closeTrackGaps(gapped);
        expect(packed.clips.find((c) => c.id === "c2")?.startMs).toBe(0);
        expect(packed.clips.find((c) => c.id === "c3")?.startMs).toBe(4_000);
        expect(packed.clips.find((c) => c.id === "a1c1")?.startMs).toBe(0);
        expect(packed.clips.find((c) => c.id === "sub1")?.startMs).toBe(500);
    });

    test("multi-clip move shifts selected clips together and stops cleanly at unselected neighbors", () => {
        const base = deleteClipsFromProject(sampleProject(), ["c1"], { ripple: false });
        const movedLeft = planMultiClipMove({ clipIds: ["c2", "c3"], deltaMs: -10_000, clips: base.clips });
        expect(movedLeft?.get("c2")).toBe(0);
        expect(movedLeft?.get("c3")).toBe(4_000);

        // Moving c2+c3 left with c1 still at 0..4000 clamps against c1's right edge
        const clamped = planMultiClipMove({ clipIds: ["c2", "c3"], deltaMs: -1_000, clips: sampleProject().clips });
        expect(clamped?.get("c2")).toBe(4_000);
        expect(clamped?.get("c3")).toBe(8_000);
    });

    test("range selection, active clip preference, and frame step calculation", () => {
        const base = sampleProject();
        expect(selectTrackRangeClips(base.clips, "c1", "c3")).toEqual(["c1", "c2", "c3"]);
        expect(findActiveClipAtPlayhead(base.clips, 2_000, ["a1c1"])?.id).toBe("a1c1");
        expect(findActiveClipAtPlayhead(base.clips, 2_000)?.id).toBe("c1");
        expect(resolveFrameStepMs(30)).toBe(33);
        expect(resolveFrameStepMs(24)).toBe(42);
        expect(resolveFrameStepMs(60)).toBe(17);
    });
});

describe("timeline auto-subtitle projection & style presets", () => {
    test("projectEntriesToTimelineClip clips source transcript to trimmed segment and offsets to timeline", () => {
        const clip = {
            id: "c-trimmed",
            kind: "video" as const,
            nodeId: "node-1",
            trackId: "v1",
            startMs: 5_000,
            durationMs: 3_000,
            sourceStartMs: 2_000,
            sourceDurationMs: 10_000,
        };
        const entries = [
            { index: 1, startMs: 0, endMs: 1_500, text: "裁掉的前段" },
            { index: 2, startMs: 1_500, endMs: 3_500, text: "跨过入点" },
            { index: 3, startMs: 4_000, endMs: 6_000, text: "跨过出点" },
        ];
        const projected = projectEntriesToTimelineClip(entries, clip, "s1", "sub-test");
        expect(projected).toHaveLength(2);
        expect(projected[0]).toMatchObject({ startMs: 5_000, durationMs: 1_500, text: "跨过入点", nodeId: "node-1" });
        expect(projected[1]).toMatchObject({ startMs: 7_000, durationMs: 1_000, text: "跨过出点", nodeId: "node-1" });
    });

    test("resolveTranscribableClips prefers selected clips and resolves resource ids", () => {
        const nodes: CanvasNodeData[] = [
            { id: "n1", type: CanvasNodeType.Video, title: "v1", position: { x: 0, y: 0 }, width: 320, height: 180, metadata: { storageKey: "resource:res-1" } },
            { id: "n2", type: CanvasNodeType.Video, title: "v2", position: { x: 0, y: 0 }, width: 320, height: 180, metadata: { storageKey: "resource:res-2" } },
        ];
        const all = resolveTranscribableClips(sampleProject(), nodes, []);
        expect(all.fromSelection).toBe(false);
        expect(all.targets.map((t) => t.resourceId)).toEqual(["res-1", "res-2"]);

        const selected = resolveTranscribableClips(sampleProject(), nodes, ["c2"]);
        expect(selected.fromSelection).toBe(true);
        expect(selected.targets.map((t) => t.resourceId)).toEqual(["res-2"]);
    });

    test("subtitle presets resolve safely", () => {
        expect(TIMELINE_SUBTITLE_PRESETS).toHaveLength(5);
        expect(resolveTimelineSubtitleStyle(undefined)).toMatchObject({ preset: "classic-white", position: "bottom", scale: "md", fontScale: 1 });
        expect(resolveTimelineSubtitleStyle({ preset: "cinema-yellow", position: "top", scale: "lg" })).toMatchObject({
            preset: "cinema-yellow",
            position: "top",
            scale: "lg",
            fillColor: "#ffd84d",
            fontScale: 1.2,
        });
    });
});

describe("timeline FCPXML & SRT export builders", () => {
    test("emits valid FCPXML v1.10 with gaps, trimmed offsets, connected audio volume, and SRT", () => {
        const project = deleteClipsFromProject(sampleProject(), ["c2"], { ripple: false });
        const xml = buildTimelineFcpxml({
            draft: project,
            assets: [
                { assetId: "r2", sourceKey: "n1", fileName: "01_shot1.mp4", relPath: "media/01_shot1.mp4", title: "镜头1 & 开场", kind: "video", durationMs: 6_000, hasVideo: true, hasAudio: true },
                { assetId: "r3", sourceKey: "n3", fileName: "02_shot3.mp4", relPath: "media/02_shot3.mp4", title: "镜头3", kind: "video", durationMs: 6_000, hasVideo: true, hasAudio: true },
                { assetId: "r4", sourceKey: "na1", fileName: "03_bgm.mp3", relPath: "media/03_bgm.mp3", title: "配乐", kind: "audio", durationMs: 8_000, hasVideo: false, hasAudio: true },
            ],
            title: "测试短剧 <第一集>",
            width: 1920,
            height: 1080,
            fps: 30,
        });
        expect(xml).toContain(`<fcpxml version="1.10">`);
        expect(xml).toContain(`name="测试短剧 &lt;第一集&gt;"`);
        expect(xml).toContain(`name="镜头1 &amp; 开场"`);
        expect(xml).toContain(`src="media/01_shot1.mp4"`);
        expect(xml).not.toContain(`file://./`);
        expect(xml).toContain(`frameDuration="100/3000s"`);
        expect(xml).toContain(`<gap name="空隙" offset="${toFcpxmlTime(4_000, 30)}"`);
        expect(xml).toContain(`lane="-1"`);
        expect(xml).toContain(`<adjust-volume amount="-6.0dB"/>`);
        expect(sanitizeArchiveSegment("镜头 1/2:测试*", "clip")).toBe("镜头_1_2_测试");

        const srt = buildTimelineSrtContent(project);
        expect(srt).toContain("00:00:00,500 --> 00:00:02,500\n第一句台词");
        expect(srt).toContain("00:00:04,500 --> 00:00:06,500\n第二句台词");
    });

    test("FCPXML attaches audio in parent local time coordinates and keeps non-frame-aligned spine strictly contiguous", () => {
        const project: TimelineProject = {
            version: 2,
            durationMs: 7_000,
            tracks: [
                { id: "v1", kind: "video", label: "主视频轨", order: 0 },
                { id: "a1", kind: "audio", label: "音频轨", order: 1 },
            ],
            clips: [
                // 经过 Q 左裁剪：sourceStartMs = 3000ms (90 frames at 30fps)，且 startMs = 10ms（不足半帧，不应生成 0s gap）
                { id: "v1c1", kind: "video", nodeId: "nv1", trackId: "v1", startMs: 10, durationMs: 3_020, sourceStartMs: 3_000, sourceDurationMs: 8_000, title: "左裁镜头" },
                { id: "v1c2", kind: "video", nodeId: "nv2", trackId: "v1", startMs: 3_500, durationMs: 2_500, sourceStartMs: 0, sourceDurationMs: 5_000, title: "后段镜头" },
                // 第 1 段音频落在第 1 段视频内（1000ms = 30 frames），局部 offset 应为 parent.start(90) + (30 - 0) = 120 frames = 12000/3000s
                { id: "a1c1", kind: "audio", nodeId: "na1", trackId: "a1", startMs: 1_000, durationMs: 1_500, sourceStartMs: 0, sourceDurationMs: 3_000, title: "前段旁白" },
                // 第 2 段音频落在第 2 段视频内（4500ms = 135 frames），应挂在第 2 段视频下而非第 1 段视频下
                { id: "a1c2", kind: "audio", nodeId: "na2", trackId: "a1", startMs: 4_500, durationMs: 1_500, sourceStartMs: 0, sourceDurationMs: 3_000, title: "后段旁白" },
            ],
        };
        const xml = buildTimelineFcpxml({
            draft: project,
            assets: [
                { assetId: "r2", sourceKey: "nv1", fileName: "01_v1.mp4", relPath: "media/01_v1.mp4", title: "v1", kind: "video", durationMs: 8_000, hasVideo: true, hasAudio: true },
                { assetId: "r3", sourceKey: "nv2", fileName: "02_v2.mp4", relPath: "media/02_v2.mp4", title: "v2", kind: "video", durationMs: 5_000, hasVideo: true, hasAudio: true },
                { assetId: "r4", sourceKey: "na1", fileName: "03_a1.mp3", relPath: "media/03_a1.mp3", title: "a1", kind: "audio", durationMs: 3_000, hasVideo: false, hasAudio: true },
                { assetId: "r5", sourceKey: "na2", fileName: "04_a2.mp3", relPath: "media/04_a2.mp3", title: "a2", kind: "audio", durationMs: 3_000, hasVideo: false, hasAudio: true },
            ],
            title: "对齐回归",
            width: 1920,
            height: 1080,
            fps: 30,
        });
        expect(xml).not.toContain(`<gap name="空隙" offset="0s" start="0s" duration="0s"`);
        // 第 1 段视频 start=9000/3000s，内部挂的前段旁白局部 offset 应为 12000/3000s (90+30 frames)
        expect(xml).toContain(`name="前段旁白"`);
        expect(xml).toContain(`ref="r4" lane="-1" offset="12000/3000s"`);
        // 后段旁白应挂在 r3 (后段镜头) 内部，offset = 0 + (135 - 105) = 30 frames = 3000/3000s
        const v2Idx = xml.indexOf(`ref="r3"`);
        const a2Idx = xml.indexOf(`ref="r5" lane="-1" offset="3000/3000s"`);
        expect(v2Idx).toBeGreaterThan(-1);
        expect(a2Idx).toBeGreaterThan(v2Idx);
    });
});
