import { describe, expect, test } from "bun:test";

import {
    applyInlineVideoTrimMetadata,
    buildInlineVideoSegmentPlacement,
    formatInlineVideoTrimDuration,
    formatInlineVideoTrimDurationInput,
    formatInlineVideoTrimPoint,
    inlineVideoSplitRanges,
    inlineVideoTrimKeyboardStepMs,
    insertInlineVideoSplitPoint,
    moveInlineVideoSplitPoint,
    moveInlineVideoTrimRange,
    normalizeInlineVideoSplitPoints,
    normalizeInlineVideoTrimRange,
    parseInlineVideoTrimTimeMs,
    removeInlineVideoSplitPoint,
    seedInlineVideoSplitPointsFromRange,
    snapInlineVideoSplitPointMs,
    snapInlineVideoTrimHandleMs,
    updateInlineVideoTrimDuration,
    updateInlineVideoTrimEnd,
    updateInlineVideoTrimStart,
} from "../src/lib/canvas/canvas-video-inline-trim";
import { trimVideoSegments } from "../src/lib/canvas/canvas-video-segment";

describe("inline video trim range", () => {
    test("keeps a 100ms minimum selection while clamping both handles to the source", () => {
        expect(normalizeInlineVideoTrimRange({ startMs: -500, endMs: 40 }, 12_000)).toEqual({ startMs: 0, endMs: 100 });
        expect(normalizeInlineVideoTrimRange({ startMs: 11_980, endMs: 15_000 }, 12_000)).toEqual({ startMs: 11_900, endMs: 12_000 });
    });

    test("moves the whole selection without changing its duration or crossing source bounds", () => {
        expect(moveInlineVideoTrimRange({ startMs: 2_000, endMs: 5_000 }, -4_000, 12_000)).toEqual({ startMs: 0, endMs: 3_000 });
        expect(moveInlineVideoTrimRange({ startMs: 8_000, endMs: 11_000 }, 4_000, 12_000)).toEqual({ startMs: 9_000, endMs: 12_000 });
    });

    test("updates start, end, and duration with three-way linkage and clamping", () => {
        // Exact customer workflow: trim 30.08s video down to 30.00s.
        expect(updateInlineVideoTrimDuration({ startMs: 0, endMs: 30_080 }, 30_000, 30_080)).toEqual({ startMs: 0, endMs: 30_000 });
        // If start + target duration exceeds source end, shift start left so duration is still honored.
        expect(updateInlineVideoTrimDuration({ startMs: 5_000, endMs: 30_080 }, 30_000, 30_080)).toEqual({ startMs: 80, endMs: 30_080 });
        expect(updateInlineVideoTrimDuration({ startMs: 2_000, endMs: 10_000 }, 15_000, 30_080)).toEqual({ startMs: 2_000, endMs: 17_000 });
        expect(updateInlineVideoTrimDuration({ startMs: 2_000, endMs: 10_000 }, 99_000, 30_080)).toEqual({ startMs: 0, endMs: 30_080 });

        expect(updateInlineVideoTrimStart({ startMs: 0, endMs: 30_000 }, 1_500, 30_080)).toEqual({ startMs: 1_500, endMs: 30_000 });
        expect(updateInlineVideoTrimStart({ startMs: 0, endMs: 2_000 }, 2_500, 30_080)).toEqual({ startMs: 2_500, endMs: 2_600 });
        expect(updateInlineVideoTrimEnd({ startMs: 5_000, endMs: 30_080 }, 30_000, 30_080)).toEqual({ startMs: 5_000, endMs: 30_000 });
        expect(updateInlineVideoTrimEnd({ startMs: 5_000, endMs: 30_080 }, 2_000, 30_080)).toEqual({ startMs: 1_900, endMs: 2_000 });
    });
});

describe("inline video trim time formatting and parsing", () => {
    test("formats points and durations with carry-safe centisecond rounding", () => {
        expect(formatInlineVideoTrimPoint(0)).toBe("00:00.00");
        expect(formatInlineVideoTrimPoint(30_080)).toBe("00:30.08");
        expect(formatInlineVideoTrimPoint(59_996)).toBe("01:00.00");
        expect(formatInlineVideoTrimPoint(3_661_250)).toBe("1:01:01.25");
        expect(formatInlineVideoTrimDuration(30_080)).toBe("30.08 s");
        expect(formatInlineVideoTrimDuration(30_000)).toBe("30.00 s");
        expect(formatInlineVideoTrimDurationInput(30_080)).toBe("30.08");
    });

    test("parses loose seconds and colon timecodes while rejecting invalid inputs", () => {
        expect(parseInlineVideoTrimTimeMs("30")).toBe(30_000);
        expect(parseInlineVideoTrimTimeMs("30s")).toBe(30_000);
        expect(parseInlineVideoTrimTimeMs("30 秒")).toBe(30_000);
        expect(parseInlineVideoTrimTimeMs("30.08")).toBe(30_080);
        expect(parseInlineVideoTrimTimeMs(".5")).toBe(500);
        expect(parseInlineVideoTrimTimeMs("0:30")).toBe(30_000);
        expect(parseInlineVideoTrimTimeMs("00:30.08")).toBe(30_080);
        expect(parseInlineVideoTrimTimeMs("00：30。08")).toBe(30_080);
        expect(parseInlineVideoTrimTimeMs("1:02:03.45")).toBe(3_723_450);

        expect(parseInlineVideoTrimTimeMs("")).toBeNull();
        expect(parseInlineVideoTrimTimeMs("-5")).toBeNull();
        expect(parseInlineVideoTrimTimeMs("abc")).toBeNull();
        expect(parseInlineVideoTrimTimeMs("1:2:3:4")).toBeNull();
        expect(parseInlineVideoTrimTimeMs("00:30.08.1")).toBeNull();
        expect(parseInlineVideoTrimTimeMs(`${"9".repeat(400)}:00`)).toBeNull();
    });
});

describe("inline video trim snapping and keyboard step", () => {
    test("snaps a 30.08s video end handle to exact 30.00s on a compact 300px track", () => {
        // 1px left on a 300px track for a 30.08s video lands at ~29.98s, which snaps to 30.00s.
        expect(snapInlineVideoTrimHandleMs("end", 29_980, 0, 30_080, 300)).toEqual({ valueMs: 30_000, snapped: true });
        // Moving far enough away breaks free cleanly.
        expect(snapInlineVideoTrimHandleMs("end", 29_600, 0, 30_080, 300)).toEqual({ valueMs: 29_600, snapped: false });
        // Holding Shift/Alt disables snapping for exact frame adjustments.
        expect(snapInlineVideoTrimHandleMs("end", 29_980, 0, 30_080, 300, { disableSnap: true })).toEqual({ valueMs: 29_980, snapped: false });
        // Also snaps selected span duration to whole seconds when start is non-integer.
        expect(snapInlineVideoTrimHandleMs("end", 31_460, 1_500, 35_000, 300)).toEqual({ valueMs: 31_500, snapped: true });
    });

    test("resolves default, Shift coarse, and Alt fine keyboard steps", () => {
        expect(inlineVideoTrimKeyboardStepMs({})).toBe(100);
        expect(inlineVideoTrimKeyboardStepMs({ shiftKey: true })).toBe(1000);
        expect(inlineVideoTrimKeyboardStepMs({ altKey: true })).toBe(10);
    });
});

describe("inline video trim metadata", () => {
    test("replaces the current media while retaining the original source and selected range", () => {
        const metadata = applyInlineVideoTrimMetadata(
            {
                content: "blob:original",
                storageKey: "resources/original",
                durationMs: 12_000,
                naturalWidth: 1920,
                naturalHeight: 1080,
                assetId: "old-asset",
                prompt: "uploaded clip",
            },
            {
                content: "blob:trimmed",
                storageKey: "resources/trimmed",
                durationMs: 3_000,
                naturalWidth: 1920,
                naturalHeight: 1080,
            },
            { startMs: 2_000, endMs: 5_000 },
        );

        expect(metadata).toMatchObject({
            content: "blob:trimmed",
            storageKey: "resources/trimmed",
            durationMs: 3_000,
            assetId: undefined,
            prompt: "uploaded clip",
            videoTrimStartMs: 2_000,
            videoTrimEndMs: 5_000,
            videoTrimSource: {
                content: "blob:original",
                storageKey: "resources/original",
                durationMs: 12_000,
                naturalWidth: 1920,
                naturalHeight: 1080,
            },
        });
    });
});

function buildMinimalMp4Bytes(): Uint8Array {
    const box = (type: string, payload: Uint8Array) => {
        const out = new Uint8Array(8 + payload.byteLength);
        new DataView(out.buffer).setUint32(0, out.byteLength);
        for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
        out.set(payload, 8);
        return out;
    };
    const concat = (...parts: Uint8Array[]) => {
        const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
        const out = new Uint8Array(total);
        let offset = 0;
        for (const part of parts) {
            out.set(part, offset);
            offset += part.byteLength;
        }
        return out;
    };
    const ftyp = box("ftyp", new TextEncoder().encode("isom\0\0\x02\0isom"));
    const hdlrPayload = new Uint8Array(12);
    hdlrPayload.set(new TextEncoder().encode("vide"), 8);
    const stszPayload = new Uint8Array(12);
    new DataView(stszPayload.buffer).setUint32(8, 1);
    const trak = box("trak", concat(box("hdlr", hdlrPayload), box("stsz", stszPayload)));
    const moov = box("moov", trak);
    const mdat = box("mdat", new Uint8Array([1, 2, 3, 4]));
    return concat(ftyp, moov, mdat);
}

describe("inline video split points and batch export", () => {
    test("splits a 30s clip at 15s into front and back 15s segments, and supports multi-cut splits", () => {
        expect(inlineVideoSplitRanges([15_000], 30_000)).toEqual([
            { startMs: 0, endMs: 15_000 },
            { startMs: 15_000, endMs: 30_000 },
        ]);
        expect(inlineVideoSplitRanges([20_000, 10_000], 30_000)).toEqual([
            { startMs: 0, endMs: 10_000 },
            { startMs: 10_000, endMs: 20_000 },
            { startMs: 20_000, endMs: 30_000 },
        ]);
        expect(inlineVideoSplitRanges([], 30_000)).toEqual([]);
        expect(normalizeInlineVideoSplitPoints([40, 15_000, 15_050, 29_980], 30_000)).toEqual([15_000]);
    });

    test("inserts, moves without crossing neighbors, removes, and seeds split points from trim range", () => {
        const first = insertInlineVideoSplitPoint([], 15_000, 30_000);
        expect(first).toEqual({ pointsMs: [15_000], addedMs: 15_000 });
        expect(insertInlineVideoSplitPoint(first.pointsMs, 15_040, 30_000)).toEqual({
            pointsMs: [15_000],
            addedMs: null,
            reason: "too_close",
        });

        const second = insertInlineVideoSplitPoint(first.pointsMs, 22_000, 30_000);
        expect(second.pointsMs).toEqual([15_000, 22_000]);
        // Moving point 0 past point 1 clamps cleanly at point 1 - 100ms.
        expect(moveInlineVideoSplitPoint(second.pointsMs, 0, 25_000, 30_000)).toEqual([21_900, 22_000]);
        expect(removeInlineVideoSplitPoint(second.pointsMs, 0)).toEqual([22_000]);

        // Switching from trim (0–15s on 30s video) seeds the 15s cut point automatically.
        expect(seedInlineVideoSplitPointsFromRange({ startMs: 0, endMs: 15_000 }, 30_000)).toEqual([15_000]);
        expect(seedInlineVideoSplitPointsFromRange({ startMs: 5_000, endMs: 20_000 }, 30_000)).toEqual([5_000, 20_000]);
        expect(seedInlineVideoSplitPointsFromRange({ startMs: 0, endMs: 30_000 }, 30_000)).toEqual([]);
    });

    test("snaps split marker softly to midpoint and whole seconds unless Shift/Alt disables snap", () => {
        expect(snapInlineVideoSplitPointMs(14_960, [], -1, 30_000, 300)).toEqual({ valueMs: 15_000, snapped: true });
        expect(snapInlineVideoSplitPointMs(14_960, [], -1, 30_000, 300, { disableSnap: true })).toEqual({ valueMs: 14_960, snapped: false });
    });

    test("trimVideoSegments reuses a single FFmpeg lease and writes the source video once for all parts", async () => {
        const writtenFiles: string[] = [];
        const deletedFiles: string[] = [];
        const execCalls: string[][] = [];
        const validMp4 = buildMinimalMp4Bytes();
        const progressEvents: Array<{ phase: string; segmentIndex?: number; segmentTotal?: number }> = [];

        const blobs = await trimVideoSegments(
            { url: "blob:source" },
            [
                { startMs: 0, endMs: 15_000 },
                { startMs: 15_000, endMs: 30_000 },
            ],
            30_000,
            (event) => progressEvents.push({ phase: event.phase, segmentIndex: event.segmentIndex, segmentTotal: event.segmentTotal }),
            {
                readSourceBlob: async () => new Blob([new Uint8Array([9, 8, 7])], { type: "video/mp4" }),
                leaseRunner: async (task) => task({
                    filePrefix: "job-",
                    ffmpeg: {
                        writeFile: async (name: string) => { writtenFiles.push(name); },
                        exec: async (args: string[]) => { execCalls.push(args); return 0; },
                        readFile: async () => validMp4,
                        deleteFile: async (name: string) => { deletedFiles.push(name); },
                        ffprobe: async () => 0,
                    } as never,
                }),
            },
        );

        expect(blobs).toHaveLength(2);
        expect(writtenFiles).toEqual(["job-segment-input.mp4"]);
        expect(execCalls).toHaveLength(2);
        expect(execCalls[0]).toContain("-ss");
        expect(execCalls[0]).toContain("0");
        expect(execCalls[0]).toContain("15");
        expect(execCalls[1]).toContain("15");
        expect(deletedFiles).toContain("job-segment-input.mp4");
        expect(deletedFiles).toContain("job-segment-split-0.mp4");
        expect(deletedFiles).toContain("job-segment-split-1.mp4");
        expect(progressEvents.some((event) => event.phase === "encoding" && event.segmentIndex === 0 && event.segmentTotal === 2)).toBe(true);
        expect(progressEvents.some((event) => event.phase === "encoding" && event.segmentIndex === 1 && event.segmentTotal === 2)).toBe(true);
    });

    test("trimVideoSegments cleans up input and partial output files when a later segment fails", async () => {
        const deletedFiles: string[] = [];
        const validMp4 = buildMinimalMp4Bytes();
        let execCount = 0;

        await expect(trimVideoSegments(
            { url: "blob:source" },
            [
                { startMs: 0, endMs: 15_000 },
                { startMs: 15_000, endMs: 30_000 },
            ],
            30_000,
            undefined,
            {
                readSourceBlob: async () => new Blob([new Uint8Array([1, 2, 3])], { type: "video/mp4" }),
                leaseRunner: async (task) => task({
                    filePrefix: "fail-",
                    ffmpeg: {
                        writeFile: async () => undefined,
                        exec: async () => {
                            execCount += 1;
                            return execCount === 1 ? 0 : 1;
                        },
                        readFile: async () => validMp4,
                        deleteFile: async (name: string) => { deletedFiles.push(name); },
                        ffprobe: async () => 0,
                    } as never,
                }),
            },
        )).rejects.toThrow("第 2 段视频切分失败");

        expect(deletedFiles).toContain("fail-segment-input.mp4");
        expect(deletedFiles).toContain("fail-segment-split-0.mp4");
        expect(deletedFiles).toContain("fail-segment-split-1.mp4");
    });

    test("places split video nodes vertically without overlap and preserves trim placement for single clip", () => {
        const source = { position: { x: 100, y: 200 }, width: 320, height: 180, title: "海滩素材" };
        const first = buildInlineVideoSegmentPlacement(source, 0, 2, 0, true, { startMs: 0, endMs: 15_000 });
        const second = buildInlineVideoSegmentPlacement(source, 1, 2, 0, true, { startMs: 15_000, endMs: 30_000 });

        expect(first.title).toBe("海滩素材 · 片段 1");
        expect(second.title).toBe("海滩素材 · 片段 2");
        expect(first.position).toEqual({ x: 516, y: 200 });
        expect(second.position).toEqual({ x: 516, y: 444 });
        expect(second.position.y).toBeGreaterThanOrEqual(first.position.y + source.height);

        const singleTrim = buildInlineVideoSegmentPlacement(source, 0, 1, 1, false, { startMs: 0, endMs: 15_000 });
        expect(singleTrim.title).toBe("海滩素材 · 剪辑片段");
        expect(singleTrim.position).toEqual({ x: 516, y: 248 });
    });
});
