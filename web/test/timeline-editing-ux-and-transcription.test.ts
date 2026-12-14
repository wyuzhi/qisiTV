import { describe, expect, it } from "bun:test";

import { resolveTranscribableClips } from "../src/components/canvas/use-timeline-auto-subtitle";
import { generationErrorMessage } from "../src/lib/generation-error";
import {
    MANUAL_SUBTITLE_NODE_ID,
    applyMediaClipNumberPatch,
    insertManualSubtitleClip,
    snapVisualClipAndCrossfade,
} from "../src/lib/timeline/timeline-ripple";
import { createDefaultTracks } from "../src/lib/timeline/timeline-tracks";
import { hasTranscribableMediaSource, isNoAudioStreamError } from "../src/services/ensure-media-resource";
import { CanvasNodeType, type CanvasNodeData } from "../src/types/canvas";
import type { TimelineProject } from "../src/types/timeline";

function makeNode(id: string, type: CanvasNodeType, metadata: Record<string, unknown>): CanvasNodeData {
    return {
        id,
        type,
        title: id,
        position: { x: 0, y: 0 },
        metadata,
    } as CanvasNodeData;
}

describe("本地上传素材转写与无音轨容错（Quoted Bugs #1 & #2）", () => {
    it("本地已保存到 IndexedDB 的音视频节点不再被误判为不可转写，上传中节点仍受保护", () => {
        expect(hasTranscribableMediaSource({ storageKey: "video:local:abc123", content: "blob:http://127.0.0.1/1" })).toBe(true);
        expect(hasTranscribableMediaSource({ storageKey: "audio:local:xyz789", content: "blob:http://127.0.0.1/2" })).toBe(true);
        expect(hasTranscribableMediaSource({ storageKey: "video:local:abc123", uploading: true })).toBe(false);
        expect(hasTranscribableMediaSource({})).toBe(false);

        const nodes = [
            makeNode("local-vid", CanvasNodeType.Video, { storageKey: "video:local:abc123", content: "blob:http://127.0.0.1/1" }),
            makeNode("local-aud", CanvasNodeType.Audio, { storageKey: "audio:local:xyz789", content: "blob:http://127.0.0.1/2" }),
            makeNode("silent-vid", CanvasNodeType.Video, { storageKey: "resource:res-silent", hasAudio: false }),
        ];
        const draft: TimelineProject = {
            version: 2,
            tracks: createDefaultTracks(),
            durationMs: 8000,
            updatedAt: "2026-12-10T00:00:00Z",
            clips: [
                { id: "c1", kind: "video", nodeId: "local-vid", trackId: "video-1", startMs: 0, durationMs: 4000, volume: 1 },
                { id: "c2", kind: "audio", nodeId: "local-aud", trackId: "audio-1", startMs: 0, durationMs: 4000, volume: 1 },
                { id: "c3", kind: "video", nodeId: "silent-vid", trackId: "video-1", startMs: 4000, durationMs: 4000, volume: 1 },
            ],
        };

        const resolved = resolveTranscribableClips(draft, nodes, [], "all_unmuted");
        expect(resolved.targets).toHaveLength(3);
        expect(resolved.targets[0].resourceId).toBeNull();
        expect(resolved.targets[1].resourceId).toBeNull();
        expect(resolved.targets[2].resourceId).toBe("res-silent");
        expect(resolved.targets[2].knownSilent).toBe(true);
    });

    it("无音轨报错与 ffmpeg Invalid argument 不被错误映射为「模型不接受当前参数」", () => {
        const rawFFmpeg = "音频预处理失败（ffmpeg）: [out#0/wav] Output file does not contain any stream. Error opening output file: Invalid argument";
        const cleanChinese = "该视频不含音轨，无法识别语音字幕";

        expect(isNoAudioStreamError(new Error(cleanChinese))).toBe(true);
        expect(isNoAudioStreamError(new Error(rawFFmpeg))).toBe(true);
        expect(isNoAudioStreamError({ code: "no_audio_stream", message: "failed" })).toBe(true);

        const mappedClean = generationErrorMessage(cleanChinese);
        expect(mappedClean).not.toContain("模型不接受当前参数");
        const mappedFFmpeg = generationErrorMessage(rawFFmpeg);
        expect(mappedFFmpeg).not.toContain("模型不接受当前参数");
    });
});

describe("时间线轻量高质感交互（倍速自动左移、一键贴紧叠化、手动字幕）", () => {
    const baseProject = (): TimelineProject => ({
        version: 2,
        tracks: createDefaultTracks(),
        durationMs: 12_000,
        updatedAt: "2026-12-10T00:00:00Z",
        clips: [
            { id: "v1", kind: "video", nodeId: "n1", trackId: "video-1", startMs: 0, durationMs: 4_000, sourceStartMs: 0, sourceDurationMs: 4_000 },
            { id: "v2", kind: "video", nodeId: "n2", trackId: "video-1", startMs: 4_000, durationMs: 4_000, sourceStartMs: 0, sourceDurationMs: 4_000 },
            { id: "v3", kind: "video", nodeId: "n3", trackId: "video-1", startMs: 8_000, durationMs: 4_000, sourceStartMs: 0, sourceDurationMs: 4_000 },
        ],
    });

    it("开启自动左移时，倍速缩短片段自动拉紧后续片段不留空隙", () => {
        const next = applyMediaClipNumberPatch(baseProject(), "v1", { speed: 2, durationMs: 2_000 }, { ripple: true });
        expect(next.clips.find((c) => c.id === "v1")?.durationMs).toBe(2_000);
        expect(next.clips.find((c) => c.id === "v2")?.startMs).toBe(2_000);
        expect(next.clips.find((c) => c.id === "v3")?.startMs).toBe(6_000);
    });

    it("片段前存在空隙时，snapVisualClipAndCrossfade 一键贴紧并启用 500ms 叠化", () => {
        const gapped = baseProject();
        gapped.clips[1].startMs = 5_500;
        gapped.clips[2].startMs = 9_500;
        const snapped = snapVisualClipAndCrossfade(gapped, "v2", { ripple: true });
        const v2 = snapped.clips.find((c) => c.id === "v2")!;
        expect(v2.startMs).toBe(4_000);
        expect(v2.transitionIn).toEqual({ type: "crossfade", durationMs: 500 });
        expect(snapped.clips.find((c) => c.id === "v3")?.startMs).toBe(8_000);
    });

    it("倍速缩短或贴紧叠化后自动夹紧后续片段非法转场，防止后端编辑编译报错", () => {
        const withTransitions = baseProject();
        withTransitions.clips[1].transitionIn = { type: "crossfade", durationMs: 1_500 };
        withTransitions.clips[2].transitionIn = { type: "crossfade", durationMs: 1_500 };

        // 1. 关闭自动左移时缩短 v1（留出空隙），v2 的叠化应被自动清除
        const gappedAfterShorten = applyMediaClipNumberPatch(withTransitions, "v1", { speed: 4, durationMs: 1_000 }, { ripple: false });
        expect(gappedAfterShorten.clips.find((c) => c.id === "v2")?.transitionIn).toBeUndefined();

        // 2. 开启自动左移时把 v1 缩短到 1000ms，v2 的 1500ms 叠化必须被夹紧到 <= 999ms
        const rippledAfterShorten = applyMediaClipNumberPatch(withTransitions, "v1", { speed: 4, durationMs: 1_000 }, { ripple: true });
        expect(rippledAfterShorten.clips.find((c) => c.id === "v2")?.transitionIn?.durationMs).toBe(999);

        // 3. 关闭自动左移时对 v2 一键贴紧前段（在 v2 与 v3 之间留出空隙），v3 的叠化必须被清除
        const gappedV2 = baseProject();
        gappedV2.clips[1].startMs = 5_000;
        gappedV2.clips[2].startMs = 9_000;
        gappedV2.clips[2].transitionIn = { type: "crossfade", durationMs: 500 };
        const snapped = snapVisualClipAndCrossfade(gappedV2, "v2", { ripple: false });
        expect(snapped.clips.find((c) => c.id === "v2")?.transitionIn).toEqual({ type: "crossfade", durationMs: 500 });
        expect(snapped.clips.find((c) => c.id === "v3")?.transitionIn).toBeUndefined();
    });

    it("insertManualSubtitleClip 在播放头位置插入手动字幕并自动避开已有字幕重叠", () => {
        const first = insertManualSubtitleClip(baseProject(), 1_000, "sub-1");
        const clip1 = first.project.clips.find((c) => c.id === "sub-1")!;
        expect(clip1).toMatchObject({
            kind: "subtitle",
            nodeId: MANUAL_SUBTITLE_NODE_ID,
            startMs: 1_000,
            durationMs: 3_000,
        });

        const second = insertManualSubtitleClip(first.project, 2_000, "sub-2");
        const clip2 = second.project.clips.find((c) => c.id === "sub-2")!;
        expect(clip2.startMs).toBe(4_000);
    });
});
