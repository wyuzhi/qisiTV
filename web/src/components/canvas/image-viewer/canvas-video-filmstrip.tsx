import { ChevronLeft, ChevronRight, Video } from "lucide-react";
import { useEffect, useRef, useState, type WheelEvent } from "react";

import { CachedResourceImage } from "@/components/cached-resource-image";
import type { CanvasTheme } from "@/lib/canvas-theme";
import { canvasNodeVideoPreviewStorageKey, canvasNodeVideoPreviewUrl } from "@/lib/canvas/canvas-media-preview";
import { formatDuration } from "@/lib/image-utils";
import {
    captureCanvasVideoPosterBlobUrl,
    getCachedCanvasVideoPreviewBlob,
    resolveServerVideoPosterUrl,
    subscribeCanvasVideoPosterReady,
} from "@/services/canvas-video-preview";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

const ROW_BAND_PX = 80;

function compareVideoReadingOrder(a: CanvasNodeData, b: CanvasNodeData): number {
    const rowDiff = Math.round(a.position.y / ROW_BAND_PX) - Math.round(b.position.y / ROW_BAND_PX);
    if (rowDiff !== 0) return rowDiff;
    if (a.position.x !== b.position.x) return a.position.x - b.position.x;
    if (a.position.y !== b.position.y) return a.position.y - b.position.y;
    return a.id.localeCompare(b.id);
}

/** 收集画布内所有可播放的视频节点，按从上到下、从左到右阅读顺序排列，并确保当前打开的视频始终在列表里。 */
export function collectPlayableCanvasVideoNodes(nodes: CanvasNodeData[], currentNode?: CanvasNodeData | null): CanvasNodeData[] {
    const playable = nodes.filter(
        (item) => item.type === CanvasNodeType.Video && Boolean(item.metadata?.content || item.metadata?.storageKey),
    );
    const hasCurrent = currentNode ? playable.some((item) => item.id === currentNode.id) : true;
    const merged = currentNode && currentNode.type === CanvasNodeType.Video && !hasCurrent
        ? [...playable, currentNode]
        : playable;
    return [...merged].sort(compareVideoReadingOrder);
}

export function formatFilmstripDuration(durationMs?: number): string {
    if (!durationMs || !Number.isFinite(durationMs) || durationMs <= 0) return "";
    const totalSeconds = Math.max(1, Math.round(durationMs / 1000));
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export function formatFilmstripIndex(index: number): string {
    return String(index + 1).padStart(2, "0");
}

export function isVideoViewerArrowShortcutIgnoredTarget(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;
    if (target.isContentEditable) return true;
    const tag = target.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
    return Boolean(target.closest('[role="slider"], [role="spinbutton"], .vds-time-slider, .vds-volume-slider'));
}

export function CanvasVideoStepper({
    currentIndex,
    total,
    theme,
    onPrev,
    onNext,
}: {
    currentIndex: number;
    total: number;
    theme: CanvasTheme;
    onPrev: () => void;
    onNext: () => void;
}) {
    if (total <= 1 || currentIndex < 0) return null;
    const canPrev = currentIndex > 0;
    const canNext = currentIndex < total - 1;
    return (
        <div
            data-testid="canvas-video-stepper"
            className="inline-flex h-7 shrink-0 items-center gap-0.5 rounded-full border px-1"
            style={{ borderColor: theme.toolbar.border, background: theme.toolbar.itemHover }}
        >
            <button
                type="button"
                data-testid="canvas-video-stepper-prev"
                aria-label="上一条视频"
                title="上一条视频 (←)"
                disabled={!canPrev}
                className="grid size-5 place-items-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-35 hover:bg-black/8 dark:hover:bg-white/10"
                style={{ color: theme.node.text }}
                onClick={onPrev}
            >
                <ChevronLeft className="size-3.5" />
            </button>
            <span
                data-testid="canvas-video-stepper-counter"
                className="px-1.5 text-xs"
                style={{ color: theme.node.label, fontVariantNumeric: "tabular-nums" }}
            >
                {currentIndex + 1} / {total}
            </span>
            <button
                type="button"
                data-testid="canvas-video-stepper-next"
                aria-label="下一条视频"
                title="下一条视频 (→)"
                disabled={!canNext}
                className="grid size-5 place-items-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-35 hover:bg-black/8 dark:hover:bg-white/10"
                style={{ color: theme.node.text }}
                onClick={onNext}
            >
                <ChevronRight className="size-3.5" />
            </button>
        </div>
    );
}

function VideoFilmstripThumb({
    node,
    observerRootRef,
}: {
    node: CanvasNodeData;
    observerRootRef: React.RefObject<HTMLDivElement | null>;
}) {
    const holderRef = useRef<HTMLDivElement>(null);
    const mediaSource = canvasNodeVideoPreviewUrl(node);
    const previewStorageKey = canvasNodeVideoPreviewStorageKey(node);
    const serverPoster = resolveServerVideoPosterUrl(node);
    const sourceKey = node.metadata?.storageKey || "";
    const sourceContent = node.metadata?.content || "";
    const importSource = node.metadata?.importSource;
    const importProvider = importSource?.provider || "";
    const identity = JSON.stringify([node.id, sourceKey, sourceContent, importProvider, previewStorageKey, mediaSource, serverPoster]);

    const [failedState, setFailedState] = useState<{ identity: string; serverFailed: boolean; previewFailed: boolean }>({
        identity: "",
        serverFailed: false,
        previewFailed: false,
    });
    const serverFailed = failedState.identity === identity && failedState.serverFailed;
    const previewFailed = failedState.identity === identity && failedState.previewFailed;
    const activeServerPoster = !serverFailed ? serverPoster : "";
    const hasDirectPreview = !previewFailed && Boolean(mediaSource || previewStorageKey);
    const needsCapture = !activeServerPoster && !hasDirectPreview && Boolean(sourceKey || sourceContent);

    const [captured, setCaptured] = useState<{ identity: string; url: string }>({ identity: "", url: "" });
    const capturedUrl = captured.identity === identity ? captured.url : "";

    useEffect(() => {
        if (!needsCapture || !holderRef.current) return;
        const previewNode = {
            metadata: {
                storageKey: sourceKey,
                content: sourceContent,
                ...(importSource ? { importSource } : {}),
            },
        };
        let active = true;
        let ownedUrl = "";
        let controller: AbortController | undefined;

        const applyUrl = (url: string) => {
            if (!url || !active || ownedUrl) {
                if (url) URL.revokeObjectURL(url);
                return;
            }
            ownedUrl = url;
            setCaptured({ identity, url });
        };

        const cached = getCachedCanvasVideoPreviewBlob(previewNode);
        if (cached) {
            applyUrl(URL.createObjectURL(cached));
            return () => {
                active = false;
                if (ownedUrl) URL.revokeObjectURL(ownedUrl);
            };
        }

        const unsubscribeReady = subscribeCanvasVideoPosterReady(previewNode, () => {
            if (!active || ownedUrl) return;
            const blob = getCachedCanvasVideoPreviewBlob(previewNode);
            if (blob) applyUrl(URL.createObjectURL(blob));
        });

        const load = () => {
            if (ownedUrl || (controller && !controller.signal.aborted)) return;
            const current = new AbortController();
            controller = current;
            void captureCanvasVideoPosterBlobUrl(previewNode, { signal: current.signal })
                .then((url) => {
                    if (current.signal.aborted || !active) {
                        if (url) URL.revokeObjectURL(url);
                        return;
                    }
                    applyUrl(url);
                })
                .catch(() => undefined);
        };

        const observer = typeof IntersectionObserver === "undefined"
            ? undefined
            : new IntersectionObserver(
                (entries) => {
                    if (entries.some((entry) => entry.isIntersecting)) load();
                },
                { root: observerRootRef.current, rootMargin: "120px" },
            );
        if (observer) observer.observe(holderRef.current);
        else load();

        return () => {
            active = false;
            unsubscribeReady();
            observer?.disconnect();
            controller?.abort();
            if (ownedUrl) {
                const toRevoke = ownedUrl;
                URL.revokeObjectURL(toRevoke);
                setCaptured((prev) => (prev.url === toRevoke ? { identity: "", url: "" } : prev));
            }
        };
    }, [identity, importSource, needsCapture, observerRootRef, sourceContent, sourceKey]);

    const fallback = (
        <div className="grid size-full place-items-center bg-black/40 text-white/55">
            <Video className="size-4" />
        </div>
    );

    const markServerFailed = () => {
        setFailedState((prev) => ({
            identity,
            serverFailed: true,
            previewFailed: prev.identity === identity ? prev.previewFailed : false,
        }));
    };

    const markPreviewFailed = () => {
        setFailedState((prev) => ({
            identity,
            serverFailed: prev.identity === identity ? prev.serverFailed : false,
            previewFailed: true,
        }));
    };

    return (
        <div ref={holderRef} className="size-full">
            {activeServerPoster ? (
                <CachedResourceImage
                    key={activeServerPoster}
                    src={activeServerPoster}
                    observerRootRef={observerRootRef}
                    alt=""
                    className="size-full object-cover"
                    draggable={false}
                    fallback={fallback}
                    onLoadError={markServerFailed}
                />
            ) : hasDirectPreview ? (
                <CachedResourceImage
                    storageKey={previewStorageKey || undefined}
                    src={mediaSource}
                    previewSize={256}
                    observerRootRef={observerRootRef}
                    alt=""
                    className="size-full object-cover"
                    draggable={false}
                    fallback={fallback}
                    onLoadError={markPreviewFailed}
                />
            ) : capturedUrl ? (
                <img
                    src={capturedUrl}
                    alt=""
                    className="size-full object-cover"
                    draggable={false}
                />
            ) : fallback}
        </div>
    );
}

export function CanvasVideoFilmstrip({
    videos,
    activeNodeId,
    theme,
    onSelectNode,
}: {
    videos: CanvasNodeData[];
    activeNodeId: string;
    theme: CanvasTheme;
    onSelectNode: (nodeId: string) => void;
}) {
    const stripRef = useRef<HTMLDivElement | null>(null);
    const itemRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

    useEffect(() => {
        const el = itemRefs.current.get(activeNodeId);
        if (el && typeof el.scrollIntoView === "function") {
            el.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" });
        }
    }, [activeNodeId]);

    if (videos.length <= 1) return null;

    const handleWheel = (event: WheelEvent<HTMLDivElement>) => {
        const el = stripRef.current;
        if (!el) return;
        if (Math.abs(event.deltaY) > Math.abs(event.deltaX) && el.scrollWidth > el.clientWidth) {
            el.scrollLeft += event.deltaY;
        }
    };

    return (
        <div
            ref={stripRef}
            data-testid="canvas-video-filmstrip"
            data-canvas-wheel-scroll
            onWheel={handleWheel}
            className="thin-scrollbar shrink-0 overflow-x-auto border-t px-4 py-2.5"
            style={{ background: theme.node.panel, borderColor: theme.toolbar.border }}
        >
            <div className="mx-auto flex w-max items-center gap-2.5">
                {videos.map((item, idx) => {
                    const active = item.id === activeNodeId;
                    const label = item.title?.trim() || `视频 ${idx + 1}`;
                    const durationText = formatFilmstripDuration(item.metadata?.durationMs);
                    const durationAccessible = item.metadata?.durationMs ? `，时长 ${formatDuration(item.metadata.durationMs)}` : "";
                    return (
                        <button
                            key={item.id}
                            ref={(el) => {
                                if (el) itemRefs.current.set(item.id, el);
                                else itemRefs.current.delete(item.id);
                            }}
                            type="button"
                            data-testid={`canvas-video-filmstrip-item-${idx}`}
                            aria-label={`${formatFilmstripIndex(idx)} ${label}${durationAccessible}`}
                            aria-pressed={active}
                            title={label}
                            className="group flex w-[144px] shrink-0 flex-col gap-1 text-left focus-visible:outline focus-visible:outline-2"
                            style={{ outlineColor: theme.accent.primary }}
                            onClick={() => onSelectNode(item.id)}
                        >
                            <div
                                className="relative h-[68px] w-[144px] overflow-hidden rounded-[var(--r-md)] border-2 bg-black/50 transition-opacity"
                                style={{
                                    borderColor: active ? theme.node.activeStroke : "transparent",
                                    opacity: active ? 1 : 0.72,
                                }}
                            >
                                <VideoFilmstripThumb node={item} observerRootRef={stripRef} />
                                <span
                                    className="absolute left-1.5 top-1.5 rounded px-1.5 py-0.5 text-[11px] font-semibold leading-none"
                                    style={{
                                        background: active ? theme.node.activeStroke : "rgba(0, 0, 0, 0.70)",
                                        color: active ? theme.canvas.background : "#ffffff",
                                        fontVariantNumeric: "tabular-nums",
                                    }}
                                >
                                    {formatFilmstripIndex(idx)}
                                </span>
                                {durationText ? (
                                    <span
                                        className="absolute bottom-1.5 right-1.5 rounded bg-black/72 px-1.5 py-0.5 text-[11px] leading-none text-white"
                                        style={{ fontVariantNumeric: "tabular-nums" }}
                                    >
                                        {durationText}
                                    </span>
                                ) : null}
                            </div>
                            <span
                                className="block w-full truncate px-0.5 text-xs leading-4"
                                style={{
                                    color: active ? theme.node.text : theme.node.label,
                                    fontWeight: active ? 600 : 500,
                                }}
                            >
                                {label}
                            </span>
                        </button>
                    );
                })}
            </div>
        </div>
    );
}
