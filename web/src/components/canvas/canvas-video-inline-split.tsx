import { useEffect, useImperativeHandle, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type Ref } from "react";
import { Plus, Scissors, X } from "lucide-react";

import {
    INLINE_VIDEO_SPLIT_MAX_POINTS,
    INLINE_VIDEO_SPLIT_MIN_SEGMENT_MS,
    INLINE_VIDEO_TRIM_FINE_DRAG_FACTOR,
    formatInlineVideoTrimDuration,
    formatInlineVideoTrimPoint,
    inlineVideoSplitRanges,
    inlineVideoTrimKeyboardStepMs,
    insertInlineVideoSplitPoint,
    moveInlineVideoSplitPoint,
    parseInlineVideoTrimTimeMs,
    removeInlineVideoSplitPoint,
    snapInlineVideoSplitPointMs,
} from "@/lib/canvas/canvas-video-inline-trim";

export type CanvasVideoInlineSplitHandle = {
    commitPendingInput: () => number[];
};

type SplitDragSession = {
    index: number;
    pointerId: number;
    lastClientX: number;
    wasFineDrag: boolean;
    rawMs: number;
    lastCommittedMs: number;
};

type SplitEditTarget =
    | { kind: "add" }
    | { kind: "point"; index: number };

type CanvasVideoInlineSplitProps = {
    ref?: Ref<CanvasVideoInlineSplitHandle>;
    durationMs: number;
    busy: boolean;
    visibleFrames: string[];
    showFrameStatus: boolean;
    frameStatus: "loading" | "ready" | "unavailable";
    splitPoints: number[];
    selectedPointIndex: number | null;
    modeToggle: ReactNode;
    onSplitPointsChange: (nextPoints: number[], nextSelectedIndex: number | null, previewMs?: number) => void;
    onSelectPoint: (index: number | null) => void;
    onPreviewSeek: (timeMs: number) => void;
};

export function CanvasVideoInlineSplit({
    ref,
    durationMs,
    busy,
    visibleFrames,
    showFrameStatus,
    frameStatus,
    splitPoints,
    selectedPointIndex,
    modeToggle,
    onSplitPointsChange,
    onSelectPoint,
    onPreviewSeek,
}: CanvasVideoInlineSplitProps) {
    const timelineRef = useRef<HTMLDivElement>(null);
    const dragRef = useRef<SplitDragSession | null>(null);
    const inputRef = useRef<HTMLInputElement>(null);
    const skipBlurCommitRef = useRef(false);
    const [hoverMs, setHoverMs] = useState<number | null>(null);
    const [snappedIndex, setSnappedIndex] = useState<number | null>(null);
    const [editTarget, setEditTarget] = useState<SplitEditTarget | null>(null);
    const [draftValue, setDraftValue] = useState("");
    const [feedbackHint, setFeedbackHint] = useState<string | null>(null);

    const canSplit = durationMs >= INLINE_VIDEO_SPLIT_MIN_SEGMENT_MS * 2;
    const ranges = useMemo(() => inlineVideoSplitRanges(splitPoints, durationMs), [durationMs, splitPoints]);
    const activeIndex = selectedPointIndex !== null && selectedPointIndex >= 0 && selectedPointIndex < splitPoints.length
        ? selectedPointIndex
        : splitPoints.length > 0 ? splitPoints.length - 1 : null;
    const activePointMs = activeIndex !== null ? splitPoints[activeIndex] : undefined;

    useEffect(() => {
        if (!editTarget) return;
        const input = inputRef.current;
        if (!input) return;
        input.focus();
        input.select();
    }, [editTarget]);

    useEffect(() => {
        if (!feedbackHint) return;
        const timer = window.setTimeout(() => setFeedbackHint(null), 2200);
        return () => window.clearTimeout(timer);
    }, [feedbackHint]);

    const commitEditDraft = (target: SplitEditTarget, raw: string): number[] => {
        const parsedMs = parseInlineVideoTrimTimeMs(raw);
        setEditTarget(null);
        if (parsedMs === null || !canSplit) return splitPoints;
        if (target.kind === "add") {
            const inserted = insertInlineVideoSplitPoint(splitPoints, parsedMs, durationMs);
            if (inserted.addedMs === null) {
                setFeedbackHint(inserted.reason === "too_many" ? `最多支持 ${INLINE_VIDEO_SPLIT_MAX_POINTS} 个切点` : "切点过于靠近边缘或已有切点");
                return splitPoints;
            }
            const nextIndex = inserted.pointsMs.indexOf(inserted.addedMs);
            setFeedbackHint(null);
            onSplitPointsChange(inserted.pointsMs, nextIndex >= 0 ? nextIndex : null, inserted.addedMs);
            return inserted.pointsMs;
        }
        const moved = moveInlineVideoSplitPoint(splitPoints, target.index, parsedMs, durationMs);
        const nextMs = moved[target.index];
        onSplitPointsChange(moved, target.index, nextMs);
        return moved;
    };

    useImperativeHandle(ref, () => ({
        commitPendingInput: () => {
            if (!editTarget) return splitPoints;
            skipBlurCommitRef.current = true;
            return commitEditDraft(editTarget, draftValue);
        },
    }));

    const openAddInput = () => {
        if (busy || !canSplit) return;
        skipBlurCommitRef.current = false;
        setEditTarget({ kind: "add" });
        setDraftValue(formatInlineVideoTrimPoint(hoverMs ?? Math.round(durationMs / 2)));
    };

    const openPointInput = (index: number) => {
        const pointMs = splitPoints[index];
        if (busy || !canSplit || pointMs === undefined) return;
        skipBlurCommitRef.current = false;
        onSelectPoint(index);
        setEditTarget({ kind: "point", index });
        setDraftValue(formatInlineVideoTrimPoint(pointMs));
    };

    const handleInputBlur = () => {
        if (skipBlurCommitRef.current) {
            skipBlurCommitRef.current = false;
            return;
        }
        // Adding a brand-new cut point requires explicit Enter (or confirm button) so
        // clicking away onto the filmstrip, Cancel, or Trim never inserts a phantom cut.
        if (editTarget?.kind === "add") {
            setEditTarget(null);
            return;
        }
        if (editTarget) commitEditDraft(editTarget, draftValue);
    };

    const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "Enter") {
            event.preventDefault();
            skipBlurCommitRef.current = true;
            if (editTarget) commitEditDraft(editTarget, draftValue);
            return;
        }
        if (event.key === "Escape") {
            event.preventDefault();
            skipBlurCommitRef.current = true;
            setEditTarget(null);
            return;
        }
        if ((event.key === "ArrowUp" || event.key === "ArrowDown") && editTarget?.kind === "point") {
            event.preventDefault();
            if (!canSplit) return;
            const step = inlineVideoTrimKeyboardStepMs(event) * (event.key === "ArrowUp" ? 1 : -1);
            const currentMs = parseInlineVideoTrimTimeMs(draftValue) ?? splitPoints[editTarget.index] ?? 0;
            const moved = moveInlineVideoSplitPoint(splitPoints, editTarget.index, currentMs + step, durationMs);
            const nextMs = moved[editTarget.index];
            if (nextMs !== undefined) {
                onSplitPointsChange(moved, editTarget.index, nextMs);
                setDraftValue(formatInlineVideoTrimPoint(nextMs));
            }
        }
    };

    const resolveTimelineMs = (clientX: number, disableSnap: boolean) => {
        const timeline = timelineRef.current;
        if (!timeline || !canSplit) return null;
        const rect = timeline.getBoundingClientRect();
        if (rect.width <= 0) return null;
        const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
        const rawMs = ratio * durationMs;
        return snapInlineVideoSplitPointMs(rawMs, splitPoints, -1, durationMs, rect.width, { disableSnap }).valueMs;
    };

    const handleTimelinePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
        if (busy || !canSplit || dragRef.current || event.button !== 0) return;
        event.preventDefault();
        if (editTarget) skipBlurCommitRef.current = true;
        const candidateMs = resolveTimelineMs(event.clientX, event.shiftKey || event.altKey);
        if (candidateMs === null) return;
        const inserted = insertInlineVideoSplitPoint(splitPoints, candidateMs, durationMs);
        if (inserted.addedMs === null) {
            setEditTarget(null);
            setFeedbackHint(inserted.reason === "too_many" ? `最多支持 ${INLINE_VIDEO_SPLIT_MAX_POINTS} 个切点` : "切点过于靠近边缘或已有切点");
            return;
        }
        const nextIndex = inserted.pointsMs.indexOf(inserted.addedMs);
        setFeedbackHint(null);
        setEditTarget(null);
        onSplitPointsChange(inserted.pointsMs, nextIndex >= 0 ? nextIndex : null, inserted.addedMs);
    };

    const handleTimelinePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
        if (busy || !canSplit || dragRef.current) return;
        const candidateMs = resolveTimelineMs(event.clientX, event.shiftKey || event.altKey);
        if (candidateMs === null) return;
        setHoverMs(candidateMs);
        onPreviewSeek(candidateMs);
    };

    const handleTimelinePointerLeave = () => {
        setHoverMs(null);
    };

    const handleSplitHalf = () => {
        if (busy || !canSplit) return;
        const midpoint = Math.round(durationMs / 2);
        const inserted = insertInlineVideoSplitPoint(splitPoints, midpoint, durationMs);
        if (inserted.addedMs === null) return;
        const nextIndex = inserted.pointsMs.indexOf(inserted.addedMs);
        setFeedbackHint(null);
        setEditTarget(null);
        onSplitPointsChange(inserted.pointsMs, nextIndex >= 0 ? nextIndex : null, inserted.addedMs);
    };

    const handleRemovePoint = (index: number) => {
        if (busy) return;
        const nextPoints = removeInlineVideoSplitPoint(splitPoints, index);
        const nextSelected = nextPoints.length ? Math.min(index, nextPoints.length - 1) : null;
        if (editTarget?.kind === "point") setEditTarget(null);
        onSplitPointsChange(nextPoints, nextSelected, nextSelected !== null ? nextPoints[nextSelected] : undefined);
    };

    const beginMarkerDrag = (index: number, event: ReactPointerEvent<HTMLButtonElement>) => {
        const currentMs = splitPoints[index];
        if (busy || !canSplit || currentMs === undefined) return;
        event.preventDefault();
        event.stopPropagation();
        event.currentTarget.focus({ preventScroll: true });
        skipBlurCommitRef.current = true;
        setEditTarget(null);
        setHoverMs(null);
        setSnappedIndex(null);
        onSelectPoint(index);
        onPreviewSeek(currentMs);
        dragRef.current = {
            index,
            pointerId: event.pointerId,
            lastClientX: event.clientX,
            wasFineDrag: event.shiftKey,
            rawMs: currentMs,
            lastCommittedMs: currentMs,
        };
        event.currentTarget.setPointerCapture(event.pointerId);
    };

    const continueMarkerDrag = (event: ReactPointerEvent<HTMLButtonElement>) => {
        const session = dragRef.current;
        const timeline = timelineRef.current;
        if (!session || session.pointerId !== event.pointerId || !timeline || !canSplit) return;
        const trackWidth = Math.max(1, timeline.getBoundingClientRect().width);
        const stepPx = event.clientX - session.lastClientX;
        session.lastClientX = event.clientX;
        if (event.shiftKey !== session.wasFineDrag) {
            session.wasFineDrag = event.shiftKey;
            session.rawMs = session.lastCommittedMs;
        }
        const scale = event.shiftKey ? INLINE_VIDEO_TRIM_FINE_DRAG_FACTOR : 1;
        const stepMs = (stepPx / trackWidth) * durationMs * scale;
        const prevBoundary = session.index === 0 ? 0 : (splitPoints[session.index - 1] ?? 0);
        const nextBoundary = session.index === splitPoints.length - 1 ? durationMs : (splitPoints[session.index + 1] ?? durationMs);
        const minBound = prevBoundary + INLINE_VIDEO_SPLIT_MIN_SEGMENT_MS;
        const maxBound = nextBoundary - INLINE_VIDEO_SPLIT_MIN_SEGMENT_MS;
        session.rawMs = minBound <= maxBound
            ? Math.min(maxBound, Math.max(minBound, session.rawMs + stepMs))
            : Math.min(durationMs, Math.max(0, session.rawMs + stepMs));
        const disableSnap = event.shiftKey || event.altKey;
        const snap = snapInlineVideoSplitPointMs(session.rawMs, splitPoints, session.index, durationMs, trackWidth, { disableSnap });
        const nextPoints = moveInlineVideoSplitPoint(splitPoints, session.index, snap.valueMs, durationMs);
        const committedMs = nextPoints[session.index] ?? session.lastCommittedMs;
        session.lastCommittedMs = committedMs;
        setSnappedIndex(snap.snapped && committedMs === snap.valueMs ? session.index : null);
        onSplitPointsChange(nextPoints, session.index, committedMs);
    };

    const endMarkerDrag = (event: ReactPointerEvent<HTMLButtonElement>) => {
        const session = dragRef.current;
        if (!session || session.pointerId !== event.pointerId) return;
        dragRef.current = null;
        setSnappedIndex(null);
        if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    };

    const handleMarkerKeyDown = (index: number, event: KeyboardEvent<HTMLButtonElement>) => {
        if (busy || !canSplit) return;
        if (event.key === "Backspace" || event.key === "Delete") {
            event.preventDefault();
            event.stopPropagation();
            handleRemovePoint(index);
            return;
        }
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        event.stopPropagation();
        const currentMs = splitPoints[index];
        if (currentMs === undefined) return;
        const delta = inlineVideoTrimKeyboardStepMs(event) * (event.key === "ArrowLeft" ? -1 : 1);
        const nextPoints = moveInlineVideoSplitPoint(splitPoints, index, currentMs + delta, durationMs);
        onSplitPointsChange(nextPoints, index, nextPoints[index]);
    };

    const hoverPercent = hoverMs !== null && durationMs > 0 ? (hoverMs / durationMs) * 100 : null;
    const summaryText = feedbackHint
        ? feedbackHint
        : ranges.length >= 2
            ? `将生成 ${ranges.length} 段`
            : canSplit
                ? "点击画面切分"
                : "视频过短，无法分段";

    return (
        <div className="canvas-video-trim-track">
            <div className="canvas-video-trim-timebar is-split" role="group" aria-label="视频分段控制">
                <div className="canvas-video-trim-endpoints">
                    {modeToggle}
                    {editTarget?.kind === "point" && activeIndex !== null ? (
                        <label className="canvas-video-trim-time-chip is-editing">
                            <span className="canvas-video-trim-time-prefix">{`切点 ${activeIndex + 1}`}</span>
                            <input
                                ref={inputRef}
                                type="text"
                                inputMode="decimal"
                                aria-label="输入切点时间"
                                className="canvas-video-trim-time-input"
                                value={draftValue}
                                onChange={(event) => setDraftValue(event.target.value)}
                                onKeyDown={handleInputKeyDown}
                                onBlur={handleInputBlur}
                            />
                        </label>
                    ) : activeIndex !== null && activePointMs !== undefined ? (
                        <div className="canvas-video-split-active-chip">
                            <button
                                type="button"
                                className={`canvas-video-trim-time-chip${snappedIndex === activeIndex ? " is-snapped" : ""}`}
                                aria-label={`切点 ${activeIndex + 1} ${formatInlineVideoTrimPoint(activePointMs)}，点击手动输入`}
                                title="点击修改切点时间，如 15 或 00:15.00"
                                disabled={busy || !canSplit}
                                onClick={() => openPointInput(activeIndex)}
                            >
                                <span className="canvas-video-trim-time-prefix">{`切点 ${activeIndex + 1}`}</span>
                                <span className="canvas-video-trim-time-value">{formatInlineVideoTrimPoint(activePointMs)}</span>
                            </button>
                            <button
                                type="button"
                                className="canvas-video-split-chip-remove"
                                aria-label={`移除切点 ${activeIndex + 1}`}
                                title="移除当前切点"
                                disabled={busy}
                                onClick={() => handleRemovePoint(activeIndex)}
                            >
                                <span aria-hidden><X /></span>
                            </button>
                        </div>
                    ) : null}

                    {editTarget?.kind === "add" ? (
                        <label className="canvas-video-trim-time-chip is-editing">
                            <span className="canvas-video-trim-time-prefix">切点</span>
                            <input
                                ref={inputRef}
                                type="text"
                                inputMode="decimal"
                                aria-label="输入新切点时间"
                                placeholder="如 15"
                                className="canvas-video-trim-time-input"
                                value={draftValue}
                                onChange={(event) => setDraftValue(event.target.value)}
                                onKeyDown={handleInputKeyDown}
                                onBlur={handleInputBlur}
                            />
                        </label>
                    ) : (
                        <button
                            type="button"
                            className="canvas-video-split-action-chip"
                            aria-label="输入时间添加切点"
                            title="输入具体时间添加切点，如 15 或 00:15.00"
                            disabled={busy || !canSplit || splitPoints.length >= INLINE_VIDEO_SPLIT_MAX_POINTS}
                            onClick={openAddInput}
                        >
                            <Plus />
                            <span>切点</span>
                        </button>
                    )}

                    {splitPoints.length === 0 && canSplit ? (
                        <button
                            type="button"
                            className="canvas-video-split-action-chip"
                            aria-label="从中间均分为两段"
                            title="在视频正中间添加切点，拆成前后两半"
                            disabled={busy}
                            onClick={handleSplitHalf}
                        >
                            <Scissors />
                            <span>从中间分</span>
                        </button>
                    ) : null}
                </div>

                <div className="canvas-video-trim-duration-group">
                    <span className={`canvas-video-split-summary${feedbackHint ? " is-warning" : ranges.length >= 2 ? " is-ready" : ""}`} role="status" aria-label="分段状态">
                        {summaryText}
                    </span>
                </div>
            </div>

            <div
                className="canvas-video-trim-timeline is-split"
                ref={timelineRef}
                data-video-trim-filmstrip="true"
                data-video-split-track="true"
                onPointerDown={handleTimelinePointerDown}
                onPointerMove={handleTimelinePointerMove}
                onPointerLeave={handleTimelinePointerLeave}
            >
                <div className="canvas-video-trim-strip" aria-hidden>
                    <div className="canvas-video-trim-frames">
                        {visibleFrames.map((frame, index) => <span key={index} style={frame ? { backgroundImage: `url(${JSON.stringify(frame)})` } : undefined} />)}
                    </div>
                </div>

                <div className="canvas-video-split-segments">
                    {ranges.map((segment, index) => {
                        const leftPercent = durationMs > 0 ? (segment.startMs / durationMs) * 100 : 0;
                        const widthPercent = durationMs > 0 ? ((segment.endMs - segment.startMs) / durationMs) * 100 : 0;
                        const segDuration = segment.endMs - segment.startMs;
                        return (
                            <div
                                key={`${segment.startMs}-${segment.endMs}`}
                                className={`canvas-video-split-segment ${index % 2 === 0 ? "is-even" : "is-odd"}`}
                                style={{ left: `${leftPercent}%`, width: `${Math.max(0, widthPercent)}%` }}
                                aria-label={`第 ${index + 1} 段 ${formatInlineVideoTrimPoint(segment.startMs)} 到 ${formatInlineVideoTrimPoint(segment.endMs)}，时长 ${formatInlineVideoTrimDuration(segDuration)}`}
                            >
                                {widthPercent >= 16 ? (
                                    <span className="canvas-video-split-segment-badge">
                                        {`${index + 1} · ${formatInlineVideoTrimDuration(segDuration)}`}
                                    </span>
                                ) : null}
                            </div>
                        );
                    })}
                </div>

                {hoverPercent !== null && hoverMs !== null ? (
                    <div className="canvas-video-split-hover-guide" style={{ left: `${hoverPercent}%` }} aria-hidden>
                        <span className="canvas-video-split-hover-time">{formatInlineVideoTrimPoint(hoverMs)}</span>
                    </div>
                ) : null}

                {splitPoints.map((pointMs, index) => {
                    const percent = durationMs > 0 ? (pointMs / durationMs) * 100 : 0;
                    const isSelected = activeIndex === index;
                    const isSnapped = snappedIndex === index;
                    return (
                        <div
                            key={index}
                            className={`canvas-video-split-marker-wrap${isSelected ? " is-selected" : ""}${isSnapped ? " is-snapped" : ""}`}
                            style={{ left: `${percent}%` }}
                            onClick={(event) => event.stopPropagation()}
                            onPointerDown={(event) => event.stopPropagation()}
                            onPointerMove={(event) => {
                                event.stopPropagation();
                                setHoverMs(null);
                            }}
                        >
                            <button
                                type="button"
                                className="canvas-video-split-marker"
                                aria-label={`调整切点 ${index + 1}（${formatInlineVideoTrimPoint(pointMs)}）`}
                                title={`拖动调整切点 ${index + 1}（Shift 精细拖动，←/→ 微调，Delete 删除）`}
                                onPointerDown={(event) => beginMarkerDrag(index, event)}
                                onPointerMove={continueMarkerDrag}
                                onPointerUp={endMarkerDrag}
                                onPointerCancel={endMarkerDrag}
                                onKeyDown={(event) => handleMarkerKeyDown(index, event)}
                                onFocus={() => {
                                    onSelectPoint(index);
                                    onPreviewSeek(pointMs);
                                }}
                            >
                                <span className="canvas-video-split-marker-head" />
                                <span className="canvas-video-split-marker-blade" />
                            </button>
                            <button
                                type="button"
                                className="canvas-video-split-marker-delete"
                                aria-label={`删除切点 ${index + 1}`}
                                title="删除此切点"
                                disabled={busy}
                                onPointerDown={(event) => event.stopPropagation()}
                                onClick={(event) => {
                                    event.stopPropagation();
                                    handleRemovePoint(index);
                                }}
                            >
                                <span aria-hidden><X /></span>
                            </button>
                        </div>
                    );
                })}

                {showFrameStatus ? <span className="canvas-video-trim-frame-status" role="status">{frameStatus === "unavailable" ? "缩略图不可用" : "正在读取缩略图"}</span> : null}
            </div>
        </div>
    );
}
