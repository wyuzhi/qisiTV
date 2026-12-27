import { Button } from "antd";
import { ChevronLeft, ChevronRight, Pause, Play, RotateCcw } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";

import { canvasThemes } from "@/lib/canvas-theme";
import { comparisonPair, VideoPairClock } from "@/lib/canvas/canvas-video-comparison";
import { formatVideoTimestampLabel } from "@/lib/canvas/canvas-video-timestamp";
import { isVideoSpaceShortcutIgnoredTarget } from "@/lib/video-player-policy";
import { useActiveTheme } from "@/stores/canvas/use-canvas-theme-store";
import type { CanvasNodeData } from "@/types/canvas";

import { ComparisonTrack } from "./canvas-video-comparison-track";

const STEP = 0.1;
const RATES = [0.5, 1, 2];

function timestamp(time: number) {
    const label = formatVideoTimestampLabel(time);
    return label.includes(".") ? label : label + ".0";
}

function usePairClock(a: HTMLVideoElement | null, b: HTMLVideoElement | null) {
    const clock = useMemo(() => (a && b ? new VideoPairClock(a, b) : null), [a, b]);
    const [state, setState] = useState({ time: 0, playing: false, notice: "" });
    const [rate, setRate] = useState(1);
    const sync = useCallback(() => {
        setState({ time: clock?.time || 0, playing: Boolean(clock?.playing), notice: clock?.notice || "" });
    }, [clock]);

    useLayoutEffect(() => {
        clock?.seek(0);
        sync();
        return () => clock?.pause();
    }, [clock, sync]);
    useLayoutEffect(() => {
        clock?.setRate(rate);
    }, [clock, rate]);

    useEffect(() => {
        if (!clock || !state.playing) return;
        let frame = 0;
        let progressAt = performance.now();
        let lastTime = clock.time;
        let updateAt = 0;
        const advance = (now: number) => {
            clock.tick(now - progressAt);
            if (lastTime !== clock.time) {
                lastTime = clock.time;
                progressAt = now;
            } else if (clock.playing && now - progressAt > 6000) {
                clock.pause("视频读取较慢，已同步暂停。请稍后继续。");
            }
            if (!clock.playing || now >= updateAt) {
                sync();
                updateAt = now + 40;
            }
            if (clock.playing) frame = requestAnimationFrame(advance);
        };
        const pauseWhenHidden = () => {
            if (!document.hidden || !clock.playing) return;
            clock.pause();
            sync();
        };
        document.addEventListener("visibilitychange", pauseWhenHidden);
        pauseWhenHidden();
        frame = requestAnimationFrame(advance);
        return () => {
            cancelAnimationFrame(frame);
            document.removeEventListener("visibilitychange", pauseWhenHidden);
        };
    }, [clock, state.playing, sync]);

    const toggle = () => {
        if (clock?.playing) clock.pause();
        else if (clock) void clock.play();
        sync();
    };
    const seek = (seconds: number) => {
        clock?.seek(seconds);
        sync();
    };
    return { ...state, duration: clock?.duration || 0, rate, setRate, toggle, seek };
}

type Props = { sources: CanvasNodeData[]; onSetPrimary?: (nodeId: string) => void };

export default function CanvasVideoComparison({ sources, onSetPrimary }: Props) {
    // 设为主版本只改变标记，不交换左右画面或重启播放。
    const [selection, setSelection] = useState(() => comparisonPair(sources)?.map((node) => node.id) ?? []);
    const pair = comparisonPair(sources, selection);
    if (!pair) return <p role="status">请选择两个已有素材的视频节点。</p>;
    return <Session key={JSON.stringify(pair.map((item) => item.id))} sources={sources} pair={pair} onChange={setSelection} onSetPrimary={onSetPrimary} />;
}

function Session({
    sources,
    pair: [first, second],
    onChange,
    onSetPrimary,
}: Props & {
    pair: readonly [CanvasNodeData, CanvasNodeData];
    onChange: (ids: string[]) => void;
}) {
    const scheme = useActiveTheme();
    const theme = canvasThemes[scheme];
    const root = useRef<HTMLDivElement>(null);
    const [audio, setAudio] = useState<"A" | "B" | null>(null);
    const [a, setA] = useState<HTMLVideoElement | null>(null);
    const [b, setB] = useState<HTMLVideoElement | null>(null);
    const { playing, time, duration, rate, setRate, notice, seek, toggle } = usePairClock(a, b);
    const ended = duration > 0 && time >= duration;

    useEffect(() => {
        // 暂停画布上此前单独播放的节点，避免与对比音轨混在一起。
        document.querySelectorAll<HTMLVideoElement>("[data-canvas-video-surface] video").forEach((video) => {
            if (!video.paused) video.pause();
        });
        root.current?.focus({ preventScroll: true });
    }, []);

    const keydown = (event: KeyboardEvent<HTMLDivElement>) => {
        if (event.key === "Tab" || event.key === "Escape" || event.metaKey || event.ctrlKey || event.altKey) return;
        event.stopPropagation();
        if (event.target instanceof HTMLSelectElement) return;
        if (event.key === " " || event.code === "Space") {
            if (isVideoSpaceShortcutIgnoredTarget(event.target) && !(event.target instanceof HTMLInputElement)) return;
            event.preventDefault();
            if (!event.repeat) toggle();
        } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
            event.preventDefault();
            seek(time + (event.key === "ArrowLeft" ? -STEP : STEP));
        }
    };

    return (
        <div
            className="space-y-2 outline-none sm:space-y-3"
            data-canvas-no-zoom
            data-canvas-wheel-scroll
            data-video-comparison
            tabIndex={-1}
            ref={root}
            onKeyDown={keydown}
            onPointerDown={(event) => {
                event.stopPropagation();
                if (!isVideoSpaceShortcutIgnoredTarget(event.target)) root.current?.focus({ preventScroll: true });
            }}
            style={{ color: theme.node.text }}
        >
            <div className="grid min-w-0 gap-2 sm:grid-cols-2 sm:gap-3">
                <ComparisonTrack
                    side="A"
                    source={first}
                    onSetPrimary={onSetPrimary}
                    options={sources}
                    otherId={second.id}
                    onSelect={(id) => onChange([id, second.id])}
                    onReady={setA}
                    audible={audio === "A"}
                    onAudio={() => setAudio(audio === "A" ? null : "A")}
                    finished={Boolean(a && time >= a.duration)}
                />
                <ComparisonTrack
                    side="B"
                    source={second}
                    onSetPrimary={onSetPrimary}
                    options={sources}
                    otherId={first.id}
                    onSelect={(id) => onChange([first.id, id])}
                    onReady={setB}
                    audible={audio === "B"}
                    onAudio={() => setAudio(audio === "B" ? null : "B")}
                    finished={Boolean(b && time >= b.duration)}
                />
            </div>

            <div className="flex items-center gap-3 text-xs font-medium tabular-nums">
                <span>{timestamp(time)}</span>
                <input
                    type="range"
                    className="h-7 min-w-0 flex-1 cursor-pointer disabled:cursor-default"
                    style={{ accentColor: theme.accent.primary, touchAction: "pan-y" }}
                    min={0}
                    max={duration || 1}
                    step="any"
                    disabled={!duration}
                    aria-label="同步播放进度"
                    aria-valuetext={timestamp(time)}
                    value={time}
                    onChange={(event) => seek(event.currentTarget.valueAsNumber)}
                />
                <span>{timestamp(duration)}</span>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-1 sm:gap-3">
                <div className="flex items-center gap-1.5">
                    <Button aria-label="后退 0.1 秒" title="后退 0.1 秒" disabled={!duration || time <= 0} icon={<ChevronLeft className="size-4" />} onClick={() => seek(time - STEP)} />
                    <Button type="primary" disabled={!duration} className="min-w-24" icon={playing ? <Pause className="size-4" /> : ended ? <RotateCcw className="size-4" /> : <Play className="size-4" />} onClick={toggle}>
                        {playing ? "暂停" : ended ? "重播" : "同步播放"}
                    </Button>
                    <Button aria-label="前进 0.1 秒" title="前进 0.1 秒" disabled={!duration || ended} icon={<ChevronRight className="size-4" />} onClick={() => seek(time + STEP)} />
                </div>
                <span className="hidden text-xs md:block">空格播放或暂停　← → 微调 0.1 秒</span>
                <select
                    aria-label="同步播放速度"
                    value={rate}
                    onChange={(event) => setRate(Number(event.target.value))}
                    className="h-9 w-[60px] rounded-[var(--r-md)] border px-1 text-sm sm:hidden"
                    style={{ colorScheme: scheme, background: theme.node.panel, color: theme.node.text, borderColor: theme.node.stroke }}
                >
                    {RATES.map((speed) => (
                        <option value={speed} key={speed}>
                            {speed}×
                        </option>
                    ))}
                </select>
                <div className="hidden items-center gap-1 sm:flex" role="group" aria-label="同步播放速度">
                    {RATES.map((speed) => (
                        <Button type="text" key={speed} aria-pressed={rate === speed} onClick={() => setRate(speed)} style={rate === speed ? { background: theme.accent.primarySoft, fontWeight: 600 } : undefined}>
                            {speed}×
                        </Button>
                    ))}
                </div>
            </div>
            {notice && (
                <p className="text-center text-sm" role="status">
                    {notice}
                </p>
            )}
        </div>
    );
}
