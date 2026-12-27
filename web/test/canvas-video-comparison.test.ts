import { describe, expect, test } from "bun:test";

import { comparisonPair, comparisonSources, VideoPairClock, type PlaybackTrack } from "../src/lib/canvas/canvas-video-comparison";
import { CanvasNodeType, type CanvasNodeData } from "../src/types/canvas";

const node = (id: string, type = CanvasNodeType.Video, content?: string, storageKey?: string): CanvasNodeData => ({ id, type, title: id, position: { x: 0, y: 0 }, width: 320, height: 180, metadata: { content, storageKey } });

function track(duration = 5) {
    return {
        currentTime: 0,
        duration,
        paused: true,
        ended: false,
        seeking: false,
        playbackRate: 1,
        starts: 0,
        async play() {
            this.paused = false;
            this.starts++;
        },
        pause() {
            this.paused = true;
        },
    } satisfies PlaybackTrack & { starts: number };
}

test("仅提供已有片源的独立视频节点，不把空节点、图片和重复项加入对比", () => {
    const a = node("a", CanvasNodeType.Video, "blob:demo"),
        b = node("b", CanvasNodeType.Video, "", "local:b");
    expect(comparisonSources([node("no-source"), a, node("photo", CanvasNodeType.Image, "blob:p"), b, a])).toEqual([a, b]);
    expect(comparisonSources([])).toEqual([]);
});

test("版本对比优先使用主版，可在多个版本切换，版本移除后不会自己与自己比较", () => {
    const a = node("a"),
        b = node("b"),
        c = node("c");
    b.metadata = { versionPrimary: true };
    expect(comparisonPair([a, b, c])).toEqual([b, a]);
    expect(comparisonPair([a, b, c], ["c", "a"])).toEqual([c, a]);
    expect(comparisonPair([a, b], ["c", "b"])).toEqual([b, a]);
    expect(comparisonPair([b], ["c", "b"])).toBeNull();
});

describe("同步审片", () => {
    test("打开不播放，按较长版本计时，短版停在末帧，结束后可从头重播", async () => {
        const a = track(3),
            b = track(7);
        const clock = new VideoPairClock(a, b);
        expect(clock.duration).toBe(7);
        expect([a.starts, b.starts]).toEqual([0, 0]);
        await clock.play();
        expect(clock.playing).toBe(true);
        a.currentTime = 2.96;
        b.currentTime = 3.12;
        clock.tick();
        expect(a.currentTime).toBe(3);
        expect(a.paused).toBe(true);
        expect(b.paused).toBe(false);
        b.currentTime = 7;
        b.ended = true;
        b.pause();
        clock.tick();
        expect(clock.playing).toBe(false);
        expect(clock.time).toBe(7);
        await clock.play();
        expect([a.currentTime, b.currentTime, a.starts, b.starts]).toEqual([0, 0, 2, 2]);
    });
    test("重播等两侧都完成片头定位，只启动一轮", async () => {
        const a = track(3),
            b = track(5);
        const clock = new VideoPairClock(a, b);
        clock.seek(5);
        a.seeking = b.seeking = true;
        await clock.play();
        clock.tick();
        a.seeking = false;
        clock.tick();
        await clock.play();
        expect([a.starts, b.starts, a.currentTime, b.currentTime, clock.playing]).toEqual([0, 0, 0, 0, true]);
        b.seeking = false;
        clock.tick();
        clock.tick();
        expect([a.starts, b.starts, a.paused, b.paused]).toEqual([1, 1, false, false]);
    });
    test("回到片头时暂停或拖动，不因迟到的定位完成而播放", async () => {
        for (const action of ["pause", "seek"]) {
            const a = track(),
                b = track();
            const clock = new VideoPairClock(a, b);
            clock.seek(5);
            b.seeking = true;
            await clock.play();
            if (action === "pause") clock.pause();
            else clock.seek(2);
            b.seeking = false;
            clock.tick();
            expect([a.starts, b.starts, clock.playing, clock.time]).toEqual([0, 0, false, action === "pause" ? 0 : 2]);
            await clock.play();
            expect([a.starts, b.starts]).toEqual([1, 1]);
        }
    });
    test("定位结束后重播被拒绝，双侧回到暂停并提示", async () => {
        const a = track(),
            b = track();
        const clock = new VideoPairClock(a, b);
        clock.seek(5);
        a.seeking = true;
        a.play = async () => {
            throw Error("播放被拒绝");
        };
        await clock.play();
        a.seeking = false;
        clock.tick();
        await Promise.resolve();
        await Promise.resolve();
        expect([a.paused, b.paused, clock.playing]).toEqual([true, true, false]);
        expect(clock.notice).toContain("播放中断");
    });
    function localClip() {
        return { ...track(), currentSrc: "blob:clip", readyState: 4, networkState: 1, buffered: { length: 1, start: () => 0, end: () => 5 } };
    }

    test("两个本机视频即使提前结束定位，也要等片头可稳定重播。暂停或拖动取消等待", async () => {
        for (const action of ["wait", "pause", "seek"]) {
            const a = localClip(),
                b = localClip();
            const clock = new VideoPairClock(a, b);
            clock.seek(5);
            a.seeking = true;
            await clock.play();
            a.seeking = false;
            clock.tick(20);
            clock.tick(149);
            expect([a.starts, b.starts, clock.playing]).toEqual([0, 0, true]);
            if (action === "pause") clock.pause();
            if (action === "seek") clock.seek(1.5);
            b.seeking = true;
            clock.tick(160);
            expect([a.starts, b.starts]).toEqual([0, 0]);
            b.seeking = false;
            clock.tick(180);
            clock.tick(200);
            const starts = action === "wait" ? 1 : 0;
            expect([a.starts, b.starts, clock.time]).toEqual([starts, starts, action === "seek" ? 1.5 : 0]);
        }
    });

    test("首次播放、用户手动回到开头和远程视频均不额外等待", async () => {
        for (const kind of ["first", "seek", "remote"]) {
            const a = localClip(),
                b = localClip();
            const clock = new VideoPairClock(a, b);
            if (kind !== "first") clock.seek(5);
            if (kind === "seek") clock.seek(0);
            if (kind === "remote") b.currentSrc = "https://example.test/video.mp4";
            a.seeking = true;
            await clock.play();
            a.seeking = false;
            clock.tick(12);
            expect([a.starts, b.starts, clock.playing]).toEqual([1, 1, true]);
        }
    });

    test("两段本机视频在重播开头停住，已缓冲时只重新定位一次并保留倍速", async () => {
        const a = localClip(),
            b = localClip();
        const clock = new VideoPairClock(a, b);
        clock.setRate(2);
        clock.seek(5);
        await clock.play();
        a.currentTime = b.currentTime = 0.09;
        a.readyState = b.readyState = 2;
        clock.tick(400); // 刚有进度，不能重置
        clock.tick(150);
        expect([a.paused, b.paused, clock.time]).toEqual([false, false, 0.09]);
        clock.tick(350);
        expect([a.paused, b.paused, clock.time, clock.playing]).toEqual([true, true, 0, true]);
        a.seeking = true;
        clock.tick(400);
        expect([a.starts, b.starts]).toEqual([1, 1]);
        a.seeking = false;
        clock.tick(450);
        await Promise.resolve();
        await Promise.resolve();
        clock.tick(900);
        clock.tick(1000);
        expect([a.starts, b.starts, a.playbackRate, b.playbackRate]).toEqual([2, 2, 2, 2]);
    });
    test("重播自动恢复也服从用户暂停", async () => {
        const a = localClip(),
            b = localClip();
        const clock = new VideoPairClock(a, b);
        clock.seek(5);
        await clock.play();
        a.readyState = 2;
        clock.tick(350);
        expect([a.paused, b.paused, clock.playing]).toEqual([true, true, true]);
        clock.pause();
        clock.tick(400);
        expect([a.starts, b.starts, clock.playing]).toEqual([1, 1, false]);
    });
    test("首次播放、远程片源、缓冲不足或片头已过时不自动重播", async () => {
        for (const cause of ["initial", "remote", "loading", "gap", "short", "later", "seeking"]) {
            const a = localClip(),
                b = localClip();
            const clock = new VideoPairClock(a, b);
            if (cause !== "initial") clock.seek(5);
            await clock.play();
            a.currentTime = b.currentTime = cause === "later" ? 1 : 0.1;
            b.readyState = 2;
            if (cause === "remote") a.currentSrc = "https://example.invalid/a.mp4";
            if (cause === "loading") b.networkState = 2;
            if (cause === "gap") b.buffered.start = () => 1;
            if (cause === "short") b.buffered.end = () => 0.15;
            if (cause === "seeking") a.seeking = true;
            clock.tick();
            clock.tick(400);
            clock.tick(800);
            expect([a.paused, b.paused, a.starts, b.starts]).toEqual([false, false, 1, 1]);
        }
    });
    test("拖动暂停双侧。过片尾继续时仅播放较长的一侧，向回拖动会恢复双侧", async () => {
        const a = track(6),
            b = track(2);
        const clock = new VideoPairClock(a, b);
        await clock.play();
        clock.seek(4.2);
        expect([a.paused, b.paused, clock.playing]).toEqual([true, true, false]);
        expect([a.currentTime, b.currentTime]).toEqual([4.2, 2]);
        await clock.play();
        expect([a.starts, b.starts]).toEqual([2, 1]);
        clock.seek(-1);
        expect([a.currentTime, b.currentTime]).toEqual([0, 0]);
        await clock.play();
        expect([a.starts, b.starts]).toEqual([3, 2]);
        clock.seek(100);
        expect(clock.time).toBe(6);
        clock.seek(Number.NaN);
        expect(clock.time).toBe(6);
    });
    test("只纠正看得出来的漂移，寻址中不反复重设；暂停时准确对齐", async () => {
        const a = track(),
            b = track();
        const clock = new VideoPairClock(a, b);
        await clock.play();
        a.currentTime = 1.5;
        b.currentTime = 1.48;
        clock.tick();
        expect(b.currentTime).toBe(1.48);
        a.currentTime = 1.8;
        clock.tick();
        expect(b.currentTime).toBe(1.8);
        b.seeking = true;
        a.currentTime = 2.2;
        clock.tick();
        expect(b.currentTime).toBe(1.8);
        clock.pause();
        expect(b.currentTime).toBe(2.2);
        clock.setRate(0.5);
        expect([a.playbackRate, b.playbackRate]).toEqual([0.5, 0.5]);
    });
    test("一侧无法起播或被系统暂停时，另一侧不会失控续播", async () => {
        const a = track(),
            b = track();
        const clock = new VideoPairClock(a, b);
        b.play = async () => {
            throw Error("decode");
        };
        await clock.play();
        expect([a.paused, b.paused, clock.playing]).toEqual([true, true, false]);
        expect(clock.notice).toBeTruthy();
        b.play = async () => {
            b.paused = false;
        };
        await clock.play();
        b.pause();
        clock.tick();
        expect(a.paused).toBe(true);
        expect(clock.notice).toBeTruthy();
    });
    test("双击播放以及旧播放请求迟到时，不重复调用也不中断下一轮", async () => {
        const a = track(),
            b = track();
        let reject!: (reason: Error) => void;
        const old = new Promise<void>((_, fail) => {
            reject = fail;
        });
        const play = a.play.bind(a);
        a.play = () => {
            void play();
            return old;
        };
        const clock = new VideoPairClock(a, b);
        const starting = clock.play();
        void clock.play();
        expect(a.starts).toBe(1);
        clock.seek(0.5);
        a.play = play;
        await clock.play();
        reject(Error("stale"));
        await starting;
        expect(clock.playing).toBe(true);
        expect(clock.notice).toBe("");
        clock.pause();
        expect(a.paused && b.paused).toBe(true);
    });
    test("一边迟迟无法起播时停在共同位置，迟到的完成事件不唤醒旧播放", async () => {
        const a = track(),
            b = track();
        let finish!: () => void;
        b.play = () =>
            new Promise<void>((resolve) => {
                finish = resolve;
            });
        const clock = new VideoPairClock(a, b);
        const playing = clock.play();
        a.currentTime = 0.28;
        clock.tick();
        expect([clock.time, a.currentTime, a.paused, b.paused]).toEqual([0, 0, true, true]);
        expect(clock.notice).toContain("缓冲");
        finish();
        await playing;
        expect(clock.playing).toBe(false);
    });
    test("播放中一侧卡顿时保留未看完的片段，短片正常结束后不误停", async () => {
        const a = track(5),
            b = { ...track(3), readyState: 4 };
        const clock = new VideoPairClock(a, b);
        await clock.play();
        a.currentTime = 1.2;
        b.currentTime = 1.45;
        Object.assign(a, { readyState: 2 });
        clock.tick();
        expect([clock.time, b.currentTime, clock.playing]).toEqual([1.2, 1.2, false]);
        expect(clock.notice).toContain("缓冲");
        clock.seek(3.5);
        await clock.play();
        b.readyState = 2;
        a.currentTime = 4;
        clock.tick();
        expect([clock.time, clock.playing]).toEqual([4, true]);
    });
    test("无效时长不会触发任何一侧的播放", async () => {
        for (const duration of [0, Number.NaN, Infinity, -1]) {
            const a = track(duration),
                b = track();
            const clock = new VideoPairClock(a, b);
            await clock.play();
            clock.seek(2);
            expect([clock.time, clock.duration, a.starts, b.starts]).toEqual([0, 0, 0, 0]);
        }
    });
});
