import { describe, expect, test } from "bun:test";

import { CanvasNodeType, type CanvasNodeData } from "../src/types/canvas";
import { findNonOverlappingNodeCenter } from "../src/lib/canvas/canvas-layout";
import { deriveCanvasTitle } from "../src/lib/canvas/derive-canvas-title";
import { wrapSubtitleLines } from "../src/lib/timeline/timeline-subtitle-image";
import {
    dedupeNonOverlappingSubtitleClips,
    hasOverlappingTranscribableClips,
    resolveTranscribableClips,
} from "../src/components/canvas/use-timeline-auto-subtitle";
import type { TimelineProject } from "../src/types/timeline";

function makeNode(id: string, x: number, y: number, width = 320, height = 220, type: CanvasNodeData["type"] = CanvasNodeType.Text): CanvasNodeData {
    return {
        id,
        type,
        title: id,
        position: { x, y },
        width,
        height,
        metadata: {},
    };
}

describe("P0.6 real-creation smoothness helpers", () => {
    test("findNonOverlappingNodeCenter avoids piling on existing nodes at viewport center", () => {
        const existing = [makeNode("n1", 340, 290, 320, 220)];
        const center = { x: 500, y: 400 };
        const nextCenter = findNonOverlappingNodeCenter(center, { width: 320, height: 220 }, existing, 36);
        const nextLeft = nextCenter.x - 160;
        const nextTop = nextCenter.y - 110;
        const overlaps =
            nextLeft < existing[0].position.x + existing[0].width + 36
            && nextLeft + 320 + 36 > existing[0].position.x
            && nextTop < existing[0].position.y + existing[0].height + 36
            && nextTop + 220 + 36 > existing[0].position.y;
        expect(overlaps).toBe(false);
    });

    test("deriveCanvasTitle extracts 《作品名》 and strips conversational lead-in", () => {
        expect(
            deriveCanvasTitle("帮我新建一个 9:16 竖屏都市悬疑微短剧项目《深夜咖啡馆的陌生来电》，先在画布上建好节点"),
        ).toBe("深夜咖啡馆的陌生来电");
        expect(
            deriveCanvasTitle("帮我制作一个 9:16 竖屏都市职场反转短片，开场三秒强冲突"),
        ).toBe("都市职场反转短片");
        expect(
            deriveCanvasTitle("测试", "爆款复刻", ["测试"]),
        ).toBe("爆款复刻");
        expect(
            deriveCanvasTitle("请使用爆款视频复刻工作流：把清代僵尸替换成橘猫道长，复刻 30 秒高燃斗法"),
        ).toBe("把清代僵尸替换成橘猫道长");
        expect(
            deriveCanvasTitle("请使用产品图多语种 UGC 带货工作流：防晒霜 15 秒英文带货，主打通勤防脱妆"),
        ).toBe("防晒霜 15 秒英文带货");
        const viralStarter = "请使用爆款视频复刻工作流：先完整拆解我提供的参考爆款视频（自动识别切点、动态画面动作、原声台词与配乐节奏），列出保留/替换清单和素材分工，默认对齐原片时长与节奏生成分镜表，确认路线与主力模型后先试样验收，再精出全片。";
        expect(
            deriveCanvasTitle(
                `${viralStarter} @橘猫道长·阿橘 @itsshara_30s.mp4\n把原片 30 秒道士招雷大战主角替换成橘猫道长·阿橘：1）先用自动拆镜按切点拆出各段子视频`,
                "爆款视频复刻",
                [viralStarter],
                ["橘猫道长·阿橘", "itsshara_30s.mp4"],
            ),
        ).toBe("把原片 30 秒道士招雷大战主角替换成橘猫道长·阿橘");
        expect(
            deriveCanvasTitle(
                `${viralStarter} @视频 1 @图片 1，把原片 30 秒主角换成橘猫道长`,
                "爆款视频复刻",
                [viralStarter],
                ["视频 1", "图片 1"],
            ),
        ).toBe("把原片 30 秒主角换成橘猫道长");
        expect(
            deriveCanvasTitle(
                `${viralStarter} @视频 1 @图片 1。`,
                "爆款视频复刻",
                [viralStarter],
                ["视频 1", "图片 1"],
            ),
        ).toBe("爆款视频复刻");
        expect(
            deriveCanvasTitle(
                viralStarter,
                undefined,
                [viralStarter],
            ),
        ).toBe("先完整拆解我提供的参考爆款视频（自动识别切点、动态画面动…");
    });

    test("wrapSubtitleLines breaks portrait Chinese subtitles cleanly after commas", () => {
        const measure = (value: string) => Array.from(value).reduce((sum, ch) => sum + (ch.charCodeAt(0) < 128 ? 22 : 40), 0);
        const lines = wrapSubtitleLines("雨下了一整夜，第三杯拿铁凉透之前，", measure, 560);
        expect(lines).toEqual(["雨下了一整夜，", "第三杯拿铁凉透之前，"]);

        // Closing quote after CJK punctuation must not orphan onto the start of line 2.
        const quoted = wrapSubtitleLines("他说：“这杯咖啡凉了。”然后起身离开", (value) => value.length * 20, 220);
        expect(quoted.length).toBeGreaterThanOrEqual(2);
        expect(quoted[1]?.startsWith("”")).toBe(false);
    });

    test("resolveTranscribableClips excludes muted tracks, honors scope, and detects overlap", () => {
        const nodes: CanvasNodeData[] = [
            { ...makeNode("v1", 0, 0, 320, 220, CanvasNodeType.Video), metadata: { storageKey: "resource:res-v1" } },
            { ...makeNode("a1", 0, 0, 320, 220, CanvasNodeType.Audio), metadata: { storageKey: "resource:res-a1" } },
            { ...makeNode("a2", 0, 0, 320, 220, CanvasNodeType.Audio), metadata: { storageKey: "resource:res-a2" } },
        ];
        const draft: TimelineProject = {
            version: 1,
            tracks: [
                { id: "v-track", kind: "video", label: "视频 1", order: 0, visible: true, muted: false },
                { id: "a-track", kind: "audio", label: "音频 1", order: 1, visible: true, muted: false },
                { id: "a-muted", kind: "audio", label: "音频 2", order: 2, visible: true, muted: true },
            ],
            clips: [
                { id: "c-v1", kind: "video", nodeId: "v1", trackId: "v-track", startMs: 0, durationMs: 4000, title: "v1" },
                { id: "c-a1", kind: "audio", nodeId: "a1", trackId: "a-track", startMs: 0, durationMs: 8000, title: "a1" },
                { id: "c-a2", kind: "audio", nodeId: "a2", trackId: "a-muted", startMs: 0, durationMs: 4000, title: "a2" },
            ],
        };

        const all = resolveTranscribableClips(draft, nodes, [], "all_unmuted");
        expect(all.targets.map((item) => item.clip.id)).toEqual(["c-v1", "c-a1"]);
        expect(hasOverlappingTranscribableClips(all.targets)).toBe(true);

        const audioOnly = resolveTranscribableClips(draft, nodes, [], "audio");
        expect(audioOnly.targets.map((item) => item.clip.id)).toEqual(["c-a1"]);
        expect(hasOverlappingTranscribableClips(audioOnly.targets)).toBe(false);

        const videoOnly = resolveTranscribableClips(draft, nodes, [], "video");
        expect(videoOnly.targets.map((item) => item.clip.id)).toEqual(["c-v1"]);

        const selectedOnly = resolveTranscribableClips(draft, nodes, ["c-a1"], "selected");
        expect(selectedOnly.targets.map((item) => item.clip.id)).toEqual(["c-a1"]);

        // Overlapping video + audio subtitle candidates deduplicate in favor of dedicated audio.
        const deduped = dedupeNonOverlappingSubtitleClips([
            {
                sourceKind: "video",
                clip: { id: "s-vid", kind: "subtitle", trackId: "t-sub", nodeId: "n-vid", title: "视频台词", startMs: 0, durationMs: 3000, text: "视频" },
            },
            {
                sourceKind: "audio",
                clip: { id: "s-aud", kind: "subtitle", trackId: "t-sub", nodeId: "n-aud", title: "配阳台词", startMs: 100, durationMs: 2800, text: "音频" },
            },
            {
                sourceKind: "video",
                clip: { id: "s-vid-2", kind: "subtitle", trackId: "t-sub", nodeId: "n-vid", title: "后续台词", startMs: 3200, durationMs: 1500, text: "后续" },
            },
        ]);
        expect(deduped.map((c) => c.id)).toEqual(["s-aud", "s-vid-2"]);
    });
});
