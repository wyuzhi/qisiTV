import { describe, expect, it } from "bun:test";

import { canPlaceAt, computeClipMovePlan, planClipMove, resolveLeftClampedClipMove } from "../src/lib/timeline/timeline-placement";
import type { TimelineClip } from "../src/types/timeline";

const clip = (id: string, startMs: number, durationMs: number, trackId = "video"): TimelineClip => ({
    id,
    kind: "video",
    nodeId: id,
    trackId,
    startMs,
    durationMs,
});

/** 首尾紧贴的两个片段：前一个片段的右侧完全没有空隙，是报障场景（首个素材拖不动）。 */
const adjacent = [clip("first", 0, 4_000), clip("second", 4_000, 4_000)];

describe("planClipMove 同轨让位", () => {
    it("首个片段向右拖动时，紧贴的下一段一起让位", () => {
        const placement = planClipMove({ clipId: "first", trackId: "video", startMs: 1_250, durationMs: 4_000, clips: adjacent });
        expect(placement?.get("first")).toBe(1_250);
        expect(placement?.get("second")).toBe(5_250);
    });

    it("让位后每段时长不变且轨道内不重叠", () => {
        const clips = [clip("first", 0, 1_000), clip("second", 3_000, 1_000), clip("third", 4_000, 1_000)];
        const placement = planClipMove({ clipId: "first", trackId: "video", startMs: 2_500, durationMs: 1_000, clips })!;
        expect(placement.get("first")).toBe(2_500);
        // second 被压到 first 右缘，third 顺次让位（不是被吞掉或压缩）
        expect(placement.get("second")).toBe(3_500);
        expect(placement.get("third")).toBe(4_500);
        const next = clips.map((item) => ({ ...item, startMs: placement.get(item.id) ?? item.startMs }));
        for (const item of next) {
            expect(canPlaceAt({ trackId: item.trackId, startMs: item.startMs, durationMs: item.durationMs, excludeClipId: item.id, clips: next }).ok).toBe(true);
        }
    });

    it("左侧空间不足（会让某段越过 0）时返回 null，由调用方丢弃本次位移", () => {
        expect(planClipMove({ clipId: "second", trackId: "video", startMs: 3_900, durationMs: 4_000, clips: adjacent })).toBeNull();
    });

    it("左侧有空隙时轻微向左拖动照常让位，越过前段中心点则直接插到前段之前", () => {
        const clips = [clip("first", 2_000, 1_000), clip("second", 3_000, 1_000)];
        // 未越过 first 中心点（2500）：温和推动 first 左移让位
        const nudge = planClipMove({ clipId: "second", trackId: "video", startMs: 2_600, durationMs: 1_000, clips })!;
        expect(nudge.get("second")).toBe(2_600);
        expect(nudge.get("first")).toBe(1_600);
        // 拖过 first 中心点（2500）：直接交换插入到 first 之前
        const swap = planClipMove({ clipId: "second", trackId: "video", startMs: 1_800, durationMs: 1_000, clips })!;
        expect(swap.get("second")).toBe(1_800);
        expect(swap.get("first")).toBe(2_800);
    });

    it("不跨越轨道：另一条轨道的同位置片段不受影响", () => {
        const clips = [clip("first", 0, 4_000), clip("second", 4_000, 4_000), clip("voice", 0, 4_000, "voice")];
        const placement = planClipMove({ clipId: "first", trackId: "video", startMs: 1_000, durationMs: 4_000, clips })!;
        expect(placement.get("second")).toBe(5_000);
        expect(placement.has("voice")).toBe(false);
    });

    it("未发生位移时只返回自身", () => {
        const placement = planClipMove({ clipId: "first", trackId: "video", startMs: 0, durationMs: 4_000, clips: adjacent })!;
        expect([...placement.entries()]).toEqual([["first", 0]]);
    });

    it("向右拖动首段越过后续片段中心点时，后续片段左移补位实现前后顺序交换", () => {
        const clips = [clip("first", 0, 4_000), clip("second", 4_000, 4_000), clip("third", 8_000, 4_000)];
        // 拖到 second 位置（中心点 6000 >= second 中心点 6000）：second 左移到 0，first 落位 4000，third 保持 8000
        const swapSecond = planClipMove({ clipId: "first", trackId: "video", startMs: 4_000, durationMs: 4_000, clips })!;
        expect(swapSecond.get("second")).toBe(0);
        expect(swapSecond.get("first")).toBe(4_000);
        expect(swapSecond.get("third") ?? 8_000).toBe(8_000);

        // 继续拖到 third 位置（startMs = 8000）：second 左移到 0，third 左移到 4000，first 落位 8000
        const swapThird = planClipMove({ clipId: "first", trackId: "video", startMs: 8_000, durationMs: 4_000, clips })!;
        expect(swapThird.get("second")).toBe(0);
        expect(swapThird.get("third")).toBe(4_000);
        expect(swapThird.get("first")).toBe(8_000);
    });

    it("向左拖动越过前方片段中心点时，可直接插入相邻片段之间或最开头并顺移后续片段", () => {
        const clips = [clip("A", 0, 4_000), clip("B", 4_000, 4_000), clip("C", 8_000, 3_000)];
        // C 向左拖到 B 中心点（6000）左侧、A 中心点（2000）右侧：插入 A 与 B 之间
        const between = computeClipMovePlan({ clipId: "C", trackId: "video", startMs: 4_500, durationMs: 3_000, clips })!;
        expect(between.reordered).toBe(true);
        expect(between.insertLineMs).toBe(4_000);
        expect(between.positions.get("C")).toBe(4_000);
        expect(between.positions.get("B")).toBe(7_000);
        expect(between.positions.get("A") ?? 0).toBe(0);

        // C 继续向左拖过 A 中心点（2000）：插入最开头 0ms，A 与 B 顺次右移
        const toStart = computeClipMovePlan({ clipId: "C", trackId: "video", startMs: 500, durationMs: 3_000, clips })!;
        expect(toStart.reordered).toBe(true);
        expect(toStart.insertLineMs).toBe(0);
        expect(toStart.positions.get("C")).toBe(0);
        expect(toStart.positions.get("A")).toBe(3_000);
        expect(toStart.positions.get("B")).toBe(7_000);

        // 长片段向左拖过短片段时同样可顺利插入最开头
        const shortThenLong = [clip("short", 0, 2_000), clip("long", 2_000, 4_000)];
        const swapLong = computeClipMovePlan({ clipId: "long", trackId: "video", startMs: 800, durationMs: 4_000, clips: shortThenLong })!;
        expect(swapLong.reordered).toBe(true);
        expect(swapLong.positions.get("long")).toBe(0);
        expect(swapLong.positions.get("short")).toBe(4_000);
    });

    it("向左拖入已有空隙且与右侧片段无碰撞时，不把右侧片段强行往左吸走", () => {
        const gapped = [clip("A", 0, 2_000), clip("B", 6_000, 2_000), clip("C", 9_000, 2_000)];
        // C 落位 [2500, 4500]，未与 B([6000, 8000]) 重叠，B 必须保持在 6000
        const plan = computeClipMovePlan({ clipId: "C", trackId: "video", startMs: 2_500, durationMs: 2_000, clips: gapped })!;
        expect(plan.reordered).toBe(true);
        expect(plan.positions.get("C")).toBe(2_500);
        expect(plan.positions.has("B")).toBe(false);
    });

    it("向左轻微回拖未越过前方中心点时仍贴靠最近无冲突右缘，不无故推动有间隙的相邻片段", () => {
        const gapped = [clip("A", 0, 1_000), clip("C", 2_000, 3_000), clip("B", 6_000, 2_000)];
        // C 中心点为 3500；拖到 3600 未越过 C 中心点且无法把 A/C 整体左推 -> 返回 null，交由左贴靠落位 5000
        expect(planClipMove({ clipId: "B", trackId: "video", startMs: 3_600, durationMs: 2_000, clips: gapped })).toBeNull();
        const clamped = resolveLeftClampedClipMove({ clipId: "B", trackId: "video", startMs: 3_600, durationMs: 2_000, clips: gapped })!;
        expect([...clamped.entries()]).toEqual([["B", 5_000]]);
    });
});
