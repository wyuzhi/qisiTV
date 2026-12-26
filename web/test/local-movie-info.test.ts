import { describe, expect, test } from "bun:test";

import { readLocalMovieInfo, readMovieAudio } from "../src/lib/iso-bmff";
import { detectVideoAudioTrackFromUrl } from "../src/lib/video-poster";

function fields(length: number, values: Record<number, number> = {}) {
    const bytes = new Uint8Array(length);
    const view = new DataView(bytes.buffer);
    for (const [offset, number] of Object.entries(values)) view.setUint32(Number(offset), number);
    return bytes;
}

function box(type: string, ...entries: Uint8Array[]) {
    const data = fields(8 + entries.reduce((n, bytes) => n + bytes.length, 0));
    data.set(fields(4, { 0: data.length }));
    data.set(new TextEncoder().encode(type), 4);
    let pos = 8;
    for (const entry of entries) {
        data.set(entry, pos);
        pos += entry.length;
    }
    return data;
}

function handler(type: string) {
    return box("mdia", box("hdlr", fields(8), new TextEncoder().encode(type)));
}

function movie(version: 0 | 1, rotated: boolean) {
    const timing = version === 0 ? fields(20, { 12: 1000, 16: 4096 }) : fields(32, { 0: 1 << 24, 20: 90000, 28: 368640 });
    const track = fields(version === 0 ? 40 : 52, { 0: version << 24 });
    const matrix = rotated ? fields(36, { 4: 65536, 12: -65536 }) : fields(36, { 0: 65536, 16: 65536 });
    const dims = fields(8, { 0: 864 << 16, 4: 496 << 16 });
    return box("moov", box("mvhd", timing), box("trak", handler("vide"), box("tkhd", track, matrix, dims)));
}

describe("本机视频导入", () => {
    test("常规和长时长头部均可读取，竖拍矩阵交换显示宽高", async () => {
        expect(await readLocalMovieInfo(new Blob([box("ftyp"), movie(0, false)]))).toEqual({ width: 864, height: 496, durationMs: 4096, hasAudio: false });
        expect(await readLocalMovieInfo(new Blob([movie(1, true)]))).toEqual({ width: 496, height: 864, durationMs: 4096, hasAudio: false });
    });

    test("越过 4 GiB 的扩展 mdat，只读取文件头和尾部的 moov", async () => {
        const length = 2 ** 32 + 32;
        const media = box("mdat", fields(8, { 0: 1, 4: 32 }));
        media.set(fields(4, { 0: 1 }));
        const moov = box("moov", box("trak", handler("vide")), box("trak", handler("soun")));
        const reads: [number, number][] = [];
        const file = {
            size: length + moov.length,
            slice(start: number, end: number) {
                reads.push([start, end]);
                return new Blob([start === 0 ? media : moov.slice(0, end - start)]);
            },
        } as Blob;
        expect(await readLocalMovieInfo(file)).toEqual({ hasAudio: true });
        expect(reads).toEqual([[0, 16], [length, length + 16], [length, length + moov.length]]);
    });

    test("截断、未知轨道和伪造的内嵌 moov 不作为无声证据，也不扫描媒体正文", async () => {
        const silent = movie(0, false);
        expect(await readLocalMovieInfo(new Blob([silent.slice(0, -1)]))).toBeUndefined();
        expect(readMovieAudio(box("mdat", silent))).toBeUndefined();
        expect(readMovieAudio(box("moov", box("trak", handler("vide")), box("trak")))).toBeUndefined();
        expect(readMovieAudio(box("moov", box("trak", handler("vide")), fields(7)))).toBeUndefined();
        expect(readMovieAudio(new Uint8Array([4, 7, ...silent]), true)).toBe(false);
        const oversized = box("moov", fields(8));
        oversized.set(fields(4, { 0: 5000000 }));
        let calls = 0;
        expect(await readLocalMovieInfo({ size: 5000000, slice() { calls++; return new Blob([oversized]); } } as Blob)).toBeUndefined();
        expect(calls).toBe(1);
    });

    test("未知时长不猜测，音轨识别仍有效", async () => {
        const unknown = box("moov", box("mvhd", fields(20, { 12: 90000, 16: 0xffffffff })), box("trak", handler("soun")));
        const info = await readLocalMovieInfo(new Blob([unknown]));
        expect(info?.hasAudio).toBe(true);
        expect(info?.durationMs).toBeUndefined();
    });

    test("远程探测在无长度的超量分块响应上主动取消读取", async () => {
        const original = globalThis.fetch;
        let cancelled = false;
        let chunks = 0;
        globalThis.fetch = (async () => new Response(new ReadableStream({
            pull(controller) {
                if (++chunks > 8) return controller.close();
                controller.enqueue(new Uint8Array(512 * 1024));
            },
            cancel() { cancelled = true; },
        }), { status: 206 })) as typeof fetch;
        try {
            expect(await detectVideoAudioTrackFromUrl("https://media.example/range-limit-test.mp4")).toBeUndefined();
            expect(cancelled).toBe(true);
            expect(chunks).toBeLessThan(8);
        } finally {
            globalThis.fetch = original;
        }
    });
});
