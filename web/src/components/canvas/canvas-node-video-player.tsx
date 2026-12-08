import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type SyntheticEvent } from "react";
import { createPortal } from "react-dom";
import { Maximize2, Minimize2, Pause, Play, Sparkles, Volume2, VolumeX, X } from "lucide-react";

import { useVideoAudioTrack } from "@/hooks/use-video-audio-track";
import { formatVideoTimestampLabel } from "@/lib/canvas/canvas-video-timestamp";
import { isUndecodableVideoTrack, isVideoSpaceShortcutIgnoredTarget, normalizeVideoPlayerMimeType } from "@/lib/video-player-policy";
import { CanvasAssistantReworkBubble } from "./canvas-assistant-rework-bubble";

type FullscreenDocument = Document & {
    webkitFullscreenElement?: Element | null;
    webkitExitFullscreen?: () => Promise<void> | void;
};

type WebkitFullscreenVideo = HTMLVideoElement & {
    webkitEnterFullscreen?: () => void;
    webkitExitFullscreen?: () => void;
    webkitDisplayingFullscreen?: boolean;
};

export type CanvasNodeVideoPlayerProps = {
    src: string;
    mimeType?: string;
    title?: string;
    className?: string;
    brandColor?: string;
    preload?: "none" | "metadata" | "auto";
    autoPlay?: boolean;
    dataCanvasNoZoom?: boolean;
    hasAudio?: boolean;
    children?: ReactNode;
    onPlay?: () => void;
    onError?: () => void;
    onFirstFramePresented?: () => void;
    onAskAssistantAtTime?: (seconds: number, instruction?: string, options?: { autoSend?: boolean }) => void;
};

/**
 * 在画布视口缩放手势进行中暂停活动视频解码，保留当前已解码帧，缩放结束后自动恢复。
 * 纯平移不中断正在播放的视频与声音；用户主动暂停的视频不会在缩放结束后被误恢复。
 */
export function bindCanvasViewportVideoPause(
    root: HTMLElement,
    video: HTMLVideoElement,
    onGestureSettled?: () => void,
): () => void {
    const viewport = root.closest<HTMLElement>("[data-canvas-viewport]");
    if (!viewport || typeof MutationObserver === "undefined") return () => undefined;

    let pausedByGesture = false;
    const syncGestureState = () => {
        const zooming = viewport.dataset.canvasViewportZooming === "true";
        if (zooming) {
            if (!video.paused && !video.ended) {
                pausedByGesture = true;
                video.pause();
            }
            return;
        }
        if (pausedByGesture) {
            pausedByGesture = false;
            void video.play().catch(() => undefined);
        }
        onGestureSettled?.();
    };

    const handlePlayDuringGesture = () => {
        if (viewport.dataset.canvasViewportZooming === "true" && !video.paused) {
            pausedByGesture = true;
            video.pause();
        }
    };

    const observer = new MutationObserver(syncGestureState);
    observer.observe(viewport, { attributes: true, attributeFilter: ["data-canvas-viewport-zooming"] });
    video.addEventListener("play", handlePlayDuringGesture);
    syncGestureState();

    return () => {
        observer.disconnect();
        video.removeEventListener("play", handlePlayDuringGesture);
        pausedByGesture = false;
    };
}

function formatVideoClock(seconds: number): string {
    if (!Number.isFinite(seconds) || seconds <= 0) return "0:00";
    const total = Math.max(0, Math.floor(seconds));
    const mins = Math.floor(total / 60);
    const secs = total % 60;
    return `${mins}:${String(secs).padStart(2, "0")}`;
}

/**
 * 画布节点专用轻量原生视频播放器：不挂载重型第三方播放器自定义元素树与 ResizeObserver，
 * 不使用 backdrop-filter，并在视口手势期间自动挂起解码。弹窗/工作台预览仍用完整 VideoPlayer。
 */
export function CanvasNodeVideoPlayer({
    src,
    mimeType,
    title = "视频",
    className,
    brandColor = "#f5f5f5",
    preload = "metadata",
    autoPlay = false,
    dataCanvasNoZoom = true,
    hasAudio,
    children,
    onPlay,
    onError,
    onFirstFramePresented,
    onAskAssistantAtTime,
}: CanvasNodeVideoPlayerProps) {
    const rootRef = useRef<HTMLDivElement>(null);
    const videoRef = useRef<HTMLVideoElement>(null);
    const reworkButtonRef = useRef<HTMLButtonElement>(null);
    const reworkBubbleContainerRef = useRef<HTMLDivElement>(null);
    const firstSourceRef = useRef<string | null>(null);
    const firstFrameRequestedRef = useRef(false);
    const autoPlayAttemptedRef = useRef(false);
    const deferredAutoPlayRef = useRef(false);
    const decodeFailureReportedRef = useRef(false);
    const callbacksRef = useRef({ onPlay, onError, onFirstFramePresented });
    callbacksRef.current = { onPlay, onError, onFirstFramePresented };

    const [playing, setPlaying] = useState(false);
    const [currentTime, setCurrentTime] = useState(0);
    const [duration, setDuration] = useState(0);
    const [userMuted, setUserMuted] = useState(false);
    const [isFullscreen, setIsFullscreen] = useState(false);
    const [reworkTime, setReworkTime] = useState<number | null>(null);
    const [reworkPosition, setReworkPosition] = useState<{ left: number; top: number } | null>(null);

    useLayoutEffect(() => {
        if (reworkTime === null) {
            setReworkPosition(null);
            return;
        }
        const updatePosition = () => {
            const anchor = reworkButtonRef.current ?? rootRef.current;
            if (!anchor) return;
            const anchorRect = anchor.getBoundingClientRect();
            const bubbleRect = reworkBubbleContainerRef.current?.getBoundingClientRect();
            const width = bubbleRect?.width || 340;
            const height = bubbleRect?.height || 108;
            const rawLeft = anchorRect.left + anchorRect.width / 2 - width / 2;
            const left = Math.max(12, Math.min(window.innerWidth - width - 12, rawLeft));
            const aboveTop = anchorRect.top - height - 10;
            const top = aboveTop >= 12 ? aboveTop : Math.min(window.innerHeight - height - 12, anchorRect.bottom + 10);
            setReworkPosition({ left, top });
        };
        updatePosition();
        window.addEventListener("resize", updatePosition);
        window.addEventListener("scroll", updatePosition, true);
        return () => {
            window.removeEventListener("resize", updatePosition);
            window.removeEventListener("scroll", updatePosition, true);
        };
    }, [reworkTime]);

    const normalizedType = normalizeVideoPlayerMimeType(mimeType);
    const { detectedHasAudio, noAudio, probeVideoAudio } = useVideoAudioTrack(src, hasAudio);
    const effectiveMuted = noAudio || userMuted;

    useEffect(() => {
        const video = videoRef.current;
        if (!video) return;
        if (!effectiveMuted && video.volume === 0) {
            video.volume = 1;
        }
        if (video.muted !== effectiveMuted) {
            video.muted = effectiveMuted;
        }
    }, [effectiveMuted, src, normalizedType]);

    const tryInitialAutoPlay = (video: HTMLVideoElement) => {
        if (!autoPlay || autoPlayAttemptedRef.current) return;
        if (rootRef.current?.closest<HTMLElement>("[data-canvas-viewport]")?.dataset.canvasViewportZooming === "true") {
            deferredAutoPlayRef.current = true;
            return;
        }
        deferredAutoPlayRef.current = false;
        autoPlayAttemptedRef.current = true;
        void video.play().catch((error: unknown) => {
            const errorName = (error as { name?: string } | undefined)?.name;
            if (errorName === "NotAllowedError" && !video.muted) {
                setUserMuted(true);
                video.muted = true;
                void video.play().catch(() => undefined);
            }
        });
    };

    const tryInitialAutoPlayRef = useRef(tryInitialAutoPlay);
    tryInitialAutoPlayRef.current = tryInitialAutoPlay;

    useEffect(() => {
        setPlaying(false);
        setCurrentTime(0);
        setDuration(0);
        setReworkTime(null);
        firstFrameRequestedRef.current = false;
        autoPlayAttemptedRef.current = false;
        deferredAutoPlayRef.current = false;
        decodeFailureReportedRef.current = false;
        const sourceKey = `${src}::${normalizedType}`;
        if (firstSourceRef.current !== null && firstSourceRef.current !== sourceKey) {
            videoRef.current?.load();
        }
        firstSourceRef.current = sourceKey;
    }, [src, normalizedType]);

    useEffect(() => {
        const root = rootRef.current;
        const video = videoRef.current;
        if (!root || !video) return;
        return bindCanvasViewportVideoPause(root, video, () => {
            if (deferredAutoPlayRef.current && !decodeFailureReportedRef.current) {
                tryInitialAutoPlayRef.current(video);
            }
        });
    }, []);

    const reportDecodeFailure = () => {
        if (decodeFailureReportedRef.current) return;
        decodeFailureReportedRef.current = true;
        callbacksRef.current.onError?.();
    };

    const rejectUndecodableVideo = (video: HTMLVideoElement) => {
        if (!isUndecodableVideoTrack(video)) return false;
        video.pause();
        reportDecodeFailure();
        return true;
    };

    const markFirstFrame = (video: HTMLVideoElement) => {
        if (firstFrameRequestedRef.current) return;
        firstFrameRequestedRef.current = true;
        if (typeof video.requestVideoFrameCallback === "function") {
            video.requestVideoFrameCallback(() => callbacksRef.current.onFirstFramePresented?.());
            return;
        }
        requestAnimationFrame(() => requestAnimationFrame(() => callbacksRef.current.onFirstFramePresented?.()));
    };

    const stopCanvasEvent = (event: SyntheticEvent) => {
        if (dataCanvasNoZoom) event.stopPropagation();
    };

    useEffect(() => {
        const root = rootRef.current;
        const video = videoRef.current as WebkitFullscreenVideo | null;
        if (!root || !video) return;
        const syncFullscreen = () => {
            const doc = document as FullscreenDocument;
            const fsElement = doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
            const active = Boolean(
                (fsElement && (fsElement === root || fsElement === video || root.contains(fsElement))) ||
                video.webkitDisplayingFullscreen,
            );
            setIsFullscreen(active);
        };
        const handleWebkitEnd = () => setIsFullscreen(false);
        const handleWebkitBegin = () => setIsFullscreen(true);
        document.addEventListener("fullscreenchange", syncFullscreen);
        document.addEventListener("webkitfullscreenchange", syncFullscreen);
        video.addEventListener("webkitbeginfullscreen", handleWebkitBegin);
        video.addEventListener("webkitendfullscreen", handleWebkitEnd);
        syncFullscreen();
        return () => {
            document.removeEventListener("fullscreenchange", syncFullscreen);
            document.removeEventListener("webkitfullscreenchange", syncFullscreen);
            video.removeEventListener("webkitbeginfullscreen", handleWebkitBegin);
            video.removeEventListener("webkitendfullscreen", handleWebkitEnd);
        };
    }, []);

    const exitFullscreen = () => {
        const doc = document as FullscreenDocument;
        const video = videoRef.current as WebkitFullscreenVideo | null;
        if (doc.fullscreenElement && typeof doc.exitFullscreen === "function") {
            void doc.exitFullscreen().catch(() => undefined);
            return;
        }
        if (doc.webkitFullscreenElement && typeof doc.webkitExitFullscreen === "function") {
            void Promise.resolve(doc.webkitExitFullscreen()).catch(() => undefined);
            return;
        }
        video?.webkitExitFullscreen?.();
    };

    const toggleFullscreen = () => {
        if (isFullscreen) {
            exitFullscreen();
            return;
        }
        const root = rootRef.current;
        const video = videoRef.current as WebkitFullscreenVideo | null;
        if (root && typeof root.requestFullscreen === "function") {
            void root.requestFullscreen().catch(() => {
                if (video && typeof video.requestFullscreen === "function") {
                    void video.requestFullscreen().catch(() => undefined);
                } else {
                    video?.webkitEnterFullscreen?.();
                }
            });
            return;
        }
        if (video && typeof video.requestFullscreen === "function") {
            void video.requestFullscreen().catch(() => undefined);
            return;
        }
        video?.webkitEnterFullscreen?.();
    };

    const togglePlay = () => {
        const video = videoRef.current;
        if (!video || decodeFailureReportedRef.current) return;
        if (video.paused || video.ended) {
            void video.play().catch(() => undefined);
        } else {
            video.pause();
        }
    };

    const togglePlayRef = useRef(togglePlay);
    togglePlayRef.current = togglePlay;

    useEffect(() => {
        if (!isFullscreen) return;
        // 进入全屏时把焦点从全屏按钮移到播放容器，避免按空格误触发按钮退出全屏。
        rootRef.current?.focus({ preventScroll: true });
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.defaultPrevented || event.repeat || event.metaKey || event.ctrlKey || event.altKey) return;
            if (event.key !== " " && event.code !== "Space") return;
            if (isVideoSpaceShortcutIgnoredTarget(event.target)) return;
            event.preventDefault();
            togglePlayRef.current();
        };
        window.addEventListener("keydown", handleKeyDown);
        return () => window.removeEventListener("keydown", handleKeyDown);
    }, [isFullscreen]);

    const progressMax = duration > 0 ? duration : 1;
    const progressValue = duration > 0 ? Math.min(currentTime, duration) : 0;
    const controlsVisibilityClass = playing
        ? "pointer-events-none opacity-0 group-hover/canvas-video:pointer-events-auto group-hover/canvas-video:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100"
        : "opacity-95 group-hover/canvas-video:opacity-100";

    return (
        <div
            ref={rootRef}
            tabIndex={-1}
            data-canvas-video-surface="native"
            data-canvas-video-fullscreen={isFullscreen ? "true" : undefined}
            data-canvas-no-zoom={dataCanvasNoZoom ? "true" : undefined}
            data-no-audio={noAudio ? "true" : undefined}
            data-controls-open={!playing ? "true" : undefined}
            className={`group/canvas-video relative flex h-full w-full select-none items-center justify-center overflow-hidden bg-black outline-none ${className || ""}`}
            style={{ "--video-brand": brandColor, "--canvas-video-controls-height": "3.5rem" } as CSSProperties}
        >
            <video
                ref={videoRef}
                title={title}
                playsInline
                preload={preload}
                muted={effectiveMuted}
                className="h-full w-full object-contain"
                onClick={(event) => {
                    stopCanvasEvent(event);
                    togglePlay();
                }}
                onLoadedMetadata={(event) => {
                    const video = event.currentTarget;
                    if (rejectUndecodableVideo(video)) return;
                    if (Number.isFinite(video.duration) && video.duration > 0) setDuration(video.duration);
                    probeVideoAudio(video);
                    tryInitialAutoPlay(video);
                }}
                onLoadedData={(event) => {
                    const video = event.currentTarget;
                    if (rejectUndecodableVideo(video)) return;
                    markFirstFrame(video);
                    probeVideoAudio(video);
                    tryInitialAutoPlay(video);
                }}
                onCanPlay={(event) => {
                    const video = event.currentTarget;
                    if (rejectUndecodableVideo(video)) return;
                    markFirstFrame(video);
                    probeVideoAudio(video);
                    tryInitialAutoPlay(video);
                }}
                onPlay={() => {
                    setPlaying(true);
                    callbacksRef.current.onPlay?.();
                }}
                onPlaying={(event) => {
                    if (detectedHasAudio === undefined) {
                        probeVideoAudio(event.currentTarget, { elementOnly: true });
                    }
                }}
                onPause={() => setPlaying(false)}
                onEnded={() => setPlaying(false)}
                onTimeUpdate={(event) => {
                    const video = event.currentTarget;
                    setCurrentTime(video.currentTime);
                    if (detectedHasAudio === undefined) {
                        probeVideoAudio(video, { elementOnly: true });
                    }
                }}
                onVolumeChange={(event) => {
                    const video = event.currentTarget;
                    if (noAudio) {
                        if (!video.muted) video.muted = true;
                        return;
                    }
                    const domMuted = video.muted || video.volume === 0;
                    setUserMuted((prev) => (prev === domMuted ? prev : domMuted));
                }}
                onDurationChange={(event) => {
                    const next = event.currentTarget.duration;
                    if (Number.isFinite(next) && next > 0) setDuration(next);
                }}
                onError={reportDecodeFailure}
            >
                <source src={src} type={normalizedType} />
            </video>
            {children}
            {isFullscreen ? (
                <button
                    type="button"
                    aria-label="退出全屏播放"
                    title="退出全屏 (Esc)"
                    className={`absolute right-4 top-4 z-[var(--node-z-overlay)] grid size-9 place-items-center rounded-full border border-white/15 bg-black/65 text-white transition-opacity hover:bg-black/85 focus-visible:outline focus-visible:outline-2 focus-visible:outline-white ${controlsVisibilityClass}`}
                    onPointerDown={stopCanvasEvent}
                    onMouseDown={stopCanvasEvent}
                    onClick={(event) => {
                        stopCanvasEvent(event);
                        exitFullscreen();
                    }}
                >
                    <X className="size-4" />
                </button>
            ) : null}
            {reworkTime !== null && onAskAssistantAtTime && typeof document !== "undefined" ? createPortal(
                <div
                    ref={reworkBubbleContainerRef}
                    className="fixed z-[var(--z-popover,1060)]"
                    style={reworkPosition ? { left: reworkPosition.left, top: reworkPosition.top } : { left: 12, top: 12, visibility: "hidden" }}
                >
                    <CanvasAssistantReworkBubble
                        title={`修改 ${formatVideoTimestampLabel(reworkTime)} 附近`}
                        placeholder="描述这里想怎么调整，回车直接发送…"
                        className="w-[min(340px,calc(100vw-24px))]"
                        onClose={() => setReworkTime(null)}
                        onSubmit={(instruction, options) => {
                            const locked = reworkTime;
                            setReworkTime(null);
                            onAskAssistantAtTime(locked, instruction, options);
                        }}
                    />
                </div>,
                document.body,
            ) : null}
            <div
                role="group"
                aria-label={`${title} 播放控制`}
                className={`absolute inset-x-0 bottom-0 z-[var(--node-z-overlay)] flex min-h-[var(--canvas-video-controls-height)] items-center gap-2 bg-gradient-to-t from-black/85 via-black/45 to-transparent px-2.5 pb-2 pt-5 text-white transition-opacity ${controlsVisibilityClass}`}
                onPointerDown={stopCanvasEvent}
                onMouseDown={stopCanvasEvent}
                onClick={stopCanvasEvent}
                onDoubleClick={stopCanvasEvent}
                onWheel={stopCanvasEvent}
                onKeyDown={stopCanvasEvent}
            >
                <button
                    type="button"
                    aria-label={playing ? "暂停" : "播放"}
                    className="grid size-7 shrink-0 place-items-center rounded-full bg-white/15 text-white hover:bg-white/25 focus-visible:outline focus-visible:outline-2 focus-visible:outline-white"
                    onClick={togglePlay}
                >
                    {playing ? <Pause className="size-3.5 fill-current" /> : <Play className="ml-0.5 size-3.5 fill-current" />}
                </button>
                <span className="shrink-0 text-[var(--fs-label)] leading-none text-white/85 tabular-nums">
                    {formatVideoClock(currentTime)} / {duration > 0 ? formatVideoClock(duration) : "--:--"}
                </span>
                <input
                    type="range"
                    aria-label="播放进度"
                    min={0}
                    max={progressMax}
                    step={0.05}
                    value={progressValue}
                    disabled={duration <= 0}
                    className="h-1 min-w-0 flex-1 cursor-pointer accent-white disabled:cursor-default disabled:opacity-45"
                    onChange={(event) => {
                        const video = videoRef.current;
                        const next = Number(event.target.value);
                        setCurrentTime(next);
                        if (video && Number.isFinite(next)) video.currentTime = next;
                    }}
                />
                {onAskAssistantAtTime ? (
                    <button
                        ref={reworkButtonRef}
                        type="button"
                        aria-label={`让助手修改 ${formatVideoClock(currentTime)} 附近`}
                        aria-expanded={reworkTime !== null}
                        title={`让助手修改此处 (${formatVideoClock(currentTime)})`}
                        className={`grid size-7 shrink-0 place-items-center rounded-full text-white/95 transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-white ${reworkTime !== null ? "bg-white/28" : "bg-white/14 hover:bg-white/25"}`}
                        onClick={() => {
                            if (reworkTime !== null) {
                                setReworkTime(null);
                                return;
                            }
                            const video = videoRef.current;
                            if (video && !video.paused) video.pause();
                            const time = video?.currentTime ?? currentTime;
                            if (isFullscreen) exitFullscreen();
                            setReworkTime(time);
                        }}
                    >
                        <Sparkles className="size-3.5" aria-hidden="true" />
                    </button>
                ) : null}
                <button
                    type="button"
                    aria-label={effectiveMuted ? "取消静音" : "静音"}
                    aria-disabled={noAudio}
                    disabled={noAudio}
                    className="grid size-7 shrink-0 place-items-center rounded-full text-white/90 hover:bg-white/15 disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-white"
                    onClick={() => {
                        if (noAudio) return;
                        const nextMuted = !userMuted;
                        const video = videoRef.current;
                        if (video) {
                            if (!nextMuted && video.volume === 0) video.volume = 1;
                            video.muted = nextMuted;
                        }
                        setUserMuted(nextMuted);
                    }}
                >
                    {effectiveMuted ? <VolumeX className="size-3.5" /> : <Volume2 className="size-3.5" />}
                </button>
                <button
                    type="button"
                    aria-label={isFullscreen ? "退出全屏" : "全屏"}
                    title={isFullscreen ? "退出全屏" : "全屏"}
                    aria-pressed={isFullscreen}
                    className="grid size-7 shrink-0 place-items-center rounded-full text-white/90 hover:bg-white/15 focus-visible:outline focus-visible:outline-2 focus-visible:outline-white"
                    onClick={toggleFullscreen}
                >
                    {isFullscreen ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
                </button>
            </div>
        </div>
    );
}
