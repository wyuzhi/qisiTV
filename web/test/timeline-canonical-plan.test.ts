import { describe, expect, test } from "bun:test";

import {
    applySourceFacts,
    assertCanonicalPlan,
    canonicalSourceIds,
    clampClipTransitionIn,
    isSubHalfFrameGap,
    maxAllowedTransitionDurationMs,
} from "../src/lib/timeline/timeline-canonical-plan";
import { loadEditingPlan } from "./helpers/editing-fixtures";

describe("canonical plan facts", () => {
    test("applySourceFacts 把无音轨视频改静音，不重排片段", () => {
        const plan = structuredClone(loadEditingPlan("gap-silent-fade.plan.json"));
        const sourceIds = canonicalSourceIds(plan);
        expect(sourceIds).toEqual(["tone", "silent", "voice"]);
        applySourceFacts(plan, {
            tone: { hasVideo: true, hasAudio: true, durationMs: 1000 },
            silent: { hasVideo: true, hasAudio: false, durationMs: 1000 },
            voice: { hasAudio: true, hasVideo: false, durationMs: 2000 },
        });
        expect(plan.segments[0].hasAudio).toBe(true);
        expect(plan.segments[2].hasAudio).toBe(false);
        expect(plan.segments.map((segment) => segment.kind)).toEqual(["video", "gap", "video"]);
    });

    test("素材时长不足必须失败且不丢弃计划片段", () => {
        const plan = structuredClone(loadEditingPlan("gap-silent-fade.plan.json"));
        expect(() => applySourceFacts(plan, {
            tone: { hasVideo: true, hasAudio: true, durationMs: 100 },
            silent: { hasVideo: true, hasAudio: false, durationMs: 1000 },
            voice: { hasAudio: true, hasVideo: false, durationMs: 2000 },
        })).toThrow("素材时长不足");
        expect(plan.segments).toHaveLength(3);
        expect(plan.audio).toHaveLength(1);
    });

    test("不支持的计划版本必须失败", () => {
        const plan = structuredClone(loadEditingPlan("gap-mix.plan.json"));
        plan.version = 2;
        expect(() => assertCanonicalPlan(plan)).toThrow("不支持的渲染计划版本");
    });

    test("倍速片段按 durationMs * speed 校验素材时长", () => {
        const makePlan = (speed: number) => ({
            version: 1,
            output: { width: 1280, height: 720, fps: 30, sampleRate: 44100, burnSubtitles: false },
            durationMs: 2000,
            segments: [{ kind: "video" as const, clipId: "fast", sourceId: "v0", startMs: 0, durationMs: 2000, sourceStartMs: 0, volume: 1, speed, hasAudio: true }],
            audio: [],
            subtitles: [],
        });
        // 2x 2000ms 需要 4000ms 源素材：3000ms 应失败，4000ms 应通过
        expect(() => applySourceFacts(makePlan(2), { v0: { hasVideo: true, hasAudio: true, durationMs: 3000 } })).toThrow("素材时长不足");
        expect(() => applySourceFacts(makePlan(2), { v0: { hasVideo: true, hasAudio: true, durationMs: 4000 } })).not.toThrow();
        // 0.5x 2000ms 仅需 1000ms 源素材：1000ms 应通过
        expect(() => applySourceFacts(makePlan(0.5), { v0: { hasVideo: true, hasAudio: true, durationMs: 1000 } })).not.toThrow();
    });

    test("转场时长约束与 Go editing.validateSegmentTransitions 严格同源", () => {
        // 紧邻判断严格对齐 gap * fps < 500
        expect(isSubHalfFrameGap(19, 25)).toBe(true);
        expect(isSubHalfFrameGap(20, 25)).toBe(false);
        expect(isSubHalfFrameGap(9, 50)).toBe(true);
        expect(isSubHalfFrameGap(10, 50)).toBe(false);

        const prev600 = { id: "c2", kind: "video" as const, nodeId: "n2", trackId: "v", startMs: 1000, durationMs: 1000, transitionIn: { type: "crossfade" as const, durationMs: 600 } };
        // 连续叠化：前段 1000ms 已消耗 600ms，仅剩 399ms 合法余量
        expect(maxAllowedTransitionDurationMs("crossfade", 1000, prev600)).toBe(399);
        expect(clampClipTransitionIn({ type: "crossfade", durationMs: 500 }, 1000, prev600)).toEqual({ type: "crossfade", durationMs: 399 });

        // dip_to_black 有相邻前段（300ms）时半程受前段限制：ceil(d/2) <= 300 => d <= 600
        const prevShort = { id: "c1", kind: "video" as const, nodeId: "n1", trackId: "v", startMs: 0, durationMs: 300 };
        expect(maxAllowedTransitionDurationMs("dip_to_black", 2000, prevShort)).toBe(600);
        expect(clampClipTransitionIn({ type: "dip_to_black", durationMs: 1000 }, 2000, prevShort)).toEqual({ type: "dip_to_black", durationMs: 600 });

        // 100ms 短片段叠化上限严格 < 100ms（99ms），不向上抬升至 100ms
        const prevNormal = { id: "c0", kind: "video" as const, nodeId: "n0", trackId: "v", startMs: 0, durationMs: 2000 };
        expect(maxAllowedTransitionDurationMs("crossfade", 100, prevNormal)).toBe(99);
        // 分割后左段缩至 400ms 时，原 800ms 叠化自动夹紧到 399ms
        expect(clampClipTransitionIn({ type: "crossfade", durationMs: 800 }, 400, prevNormal)).toEqual({ type: "crossfade", durationMs: 399 });
    });
});
