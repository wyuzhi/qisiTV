import { Button } from "antd";
import { RotateCcw, Star, Volume2, VolumeX } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type SyntheticEvent } from "react";

import { useResourceVideoPlayback } from "@/hooks/use-resource-video-playback";
import { useVideoAudioTrack } from "@/hooks/use-video-audio-track";
import { canvasThemes } from "@/lib/canvas-theme";
import { inferVideoHasAudio } from "@/lib/canvas/canvas-media-preview";
import { formatVideoTimestampLabel } from "@/lib/canvas/canvas-video-timestamp";
import { buildLibTVVideoSourceUrl } from "@/lib/canvas/libtv-import";
import { useActiveTheme } from "@/stores/canvas/use-canvas-theme-store";
import type { CanvasNodeData } from "@/types/canvas";

type Props = {
    side: "A" | "B";
    source: CanvasNodeData;
    options: CanvasNodeData[];
    otherId: string;
    onSelect: (id: string) => void;
    onReady: (video: HTMLVideoElement | null) => void;
    audible: boolean;
    onAudio: () => void;
    onSetPrimary?: (nodeId: string) => void;
    finished: boolean;
};

function title(node: CanvasNodeData, index: number) {
    const prefix = node.metadata?.versionLabel?.trim() || String(index + 1);
    return `${prefix} · ${node.title?.trim() || "未命名视频"}${node.metadata?.versionPrimary ? "（主版本）" : ""}`;
}

export function ComparisonTrack({ side, source, options, otherId, onSelect, onReady, audible, onAudio, finished, onSetPrimary }: Props) {
    const scheme = useActiveTheme();
    const theme = canvasThemes[scheme];
    const { metadata } = source;
    const content = metadata?.content || "";
    const fallback = metadata?.importSource?.provider === "libtv" ? buildLibTVVideoSourceUrl(content) : content;
    const playback = useResourceVideoPlayback(metadata?.storageKey || "", fallback);
    const { noAudio, probeVideoAudio } = useVideoAudioTrack(playback.url, inferVideoHasAudio(metadata));
    const [duration, setDuration] = useState(0);
    const [slow, setSlow] = useState(false);
    const videoRef = useRef<HTMLVideoElement>(null);
    const unavailable = Boolean(playback.error || (!playback.loading && !playback.url));
    const active = audible && !noAudio;
    const label = title(source, options.indexOf(source));
    const primary = Boolean(metadata?.versionPrimary);
    const starLabel = primary ? `视频 ${side} 是主版本` : `将视频 ${side} 设为主版本`;

    useLayoutEffect(() => {
        const element = videoRef.current;
        setDuration(0);
        setSlow(false);
        return () => {
            element?.pause();
            onReady(null);
        };
    }, [playback.url, unavailable, onReady]);

    useEffect(() => {
        if (duration || unavailable) return;
        const timer = window.setTimeout(() => setSlow(true), 15000);
        return () => window.clearTimeout(timer);
    }, [duration, unavailable, playback.url]);

    const ready = (event: SyntheticEvent<HTMLVideoElement>) => {
        const video = event.currentTarget;
        if (video !== videoRef.current || playback.rejectUndecodableVideo(video)) return;
        if (!Number.isFinite(video.duration) || video.duration <= 0 || !video.videoWidth) return;
        probeVideoAudio(video, { elementOnly: true });
        setDuration(video.duration);
        onReady(video);
    };
    const retry = () => {
        videoRef.current?.pause();
        onReady(null);
        setSlow(false);
        setDuration(0);
        playback.retry();
    };
    const audioLabel = noAudio ? "无音轨" : active ? "静音" : `听 ${side}`;
    const showRetry = unavailable || (!duration && slow);
    return (
        <section className="min-w-0" aria-label={`视频 ${side}`}>
            <div className="mb-2 flex min-w-0 items-center gap-2 text-xs">
                <span className="grid size-7 shrink-0 place-items-center rounded-[var(--r-sm)] font-semibold" style={{ background: theme.node.text, color: theme.node.fill }}>
                    {side}
                </span>
                {options.length > 2 ? (
                    <select
                        className="h-8 min-w-0 flex-1 truncate rounded-[var(--r-sm)] border px-2 text-sm font-medium"
                        style={{ background: theme.node.panel, color: theme.node.text, borderColor: theme.node.stroke, colorScheme: scheme }}
                        aria-label={`选择视频 ${side}`}
                        value={source.id}
                        title={label}
                        onChange={(event) => onSelect(event.currentTarget.value)}
                    >
                        {options.map((item, i) => (
                            <option disabled={item.id === otherId} key={item.id} value={item.id}>
                                {title(item, i)}
                            </option>
                        ))}
                    </select>
                ) : (
                    <strong className="line-clamp-2 min-w-0 flex-1 break-all text-xs leading-4 sm:block sm:truncate sm:text-sm" title={label}>
                        {metadata?.versionLabel ? label : source.title || "未命名视频"}
                    </strong>
                )}
                {duration > 0 && <span className={onSetPrimary && !finished ? "sr-only tabular-nums sm:not-sr-only" : "shrink-0 tabular-nums"}>{finished ? "已到片尾" : formatVideoTimestampLabel(duration)}</span>}
                {onSetPrimary && (
                    <Button
                        type="text"
                        size="small"
                        title={starLabel}
                        aria-label={starLabel}
                        aria-pressed={primary}
                        disabled={!duration || primary}
                        style={primary ? { color: theme.node.text, background: theme.accent.primarySoft } : undefined}
                        icon={<Star className={primary ? "size-4 fill-current" : "size-4"} />}
                        onClick={() => onSetPrimary(source.id)}
                    />
                )}
                <Button
                    className="shrink-0"
                    size="small"
                    disabled={!duration || noAudio}
                    aria-pressed={active}
                    aria-label={`视频 ${side} ${noAudio ? "无音轨" : "声音"}`}
                    title={audioLabel}
                    icon={active ? <Volume2 className="size-4" /> : <VolumeX className="size-4" />}
                    onClick={onAudio}
                >
                    {audioLabel}
                </Button>
            </div>
            <div
                className="relative grid h-[clamp(110px,calc(39dvh-98px),320px)] place-items-center overflow-hidden rounded-[var(--r-lg)] sm:h-[clamp(170px,52dvh,640px)]"
                style={{ background: "var(--director-workspace-bg)", color: "var(--director-dock-fg-strong)" }}
            >
                {playback.url && !unavailable && (
                    <video
                        key={playback.url}
                        ref={videoRef}
                        className="absolute inset-0 size-full object-contain"
                        aria-label={`视频 ${side} ${source.title || ""}`}
                        src={playback.url}
                        playsInline
                        muted={!active}
                        preload="auto"
                        disablePictureInPicture
                        onLoadedMetadata={ready}
                        onLoadedData={ready}
                        onCanPlay={ready}
                        onDurationChange={ready}
                        onError={() => {
                            onReady(null);
                            playback.videoFallbackProps.onError();
                        }}
                    />
                )}
                {!duration && (
                    <div className="relative flex flex-col items-center gap-2 p-3 text-center text-sm" role="status">
                        <span>{unavailable ? "无法播放，请检查原视频是否可用" : slow ? "读取时间较长，可继续等待" : "正在读取视频…"}</span>
                        {showRetry && (
                            <Button size="small" icon={<RotateCcw className="size-3" />} onClick={retry}>
                                重新读取 {side}
                            </Button>
                        )}
                    </div>
                )}
            </div>
        </section>
    );
}
