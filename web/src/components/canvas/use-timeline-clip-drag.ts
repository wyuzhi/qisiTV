import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";

import { useTimelineEdgeAutoScroll } from "@/components/canvas/use-timeline-edge-auto-scroll";
import { clampVisualTransitions, effectiveClipSpeed, requiredSourceDurationMs } from "@/lib/timeline/timeline-canonical-plan";
import { canPlaceAt, clampClipDurationByNeighbors, computeClipMovePlan, resolveLeftClampedClipMove } from "@/lib/timeline/timeline-placement";
import { closeGapAfterEdgeTrim, planMultiClipMove, selectTrackRangeClips } from "@/lib/timeline/timeline-ripple";
import { computeSnap } from "@/lib/timeline/timeline-snap";
import { MIN_CLIP_DURATION_MS } from "@/lib/timeline/timeline-view";
import type { TimelineClip, TimelineProject } from "@/types/timeline";

const SNAP_THRESHOLD_PX = 8;

export type ClipDragMode = "move" | "trim-start" | "trim-end";

export type TimelineClipDragGuide = {
    clipId: string;
    trackId: string;
    insertLineMs: number | null;
    reordered: boolean;
};

type DragState =
    | { mode: "move"; pointerId: number; startScrollLeft: number; captureElement: HTMLElement | null; clipId: string; trackId: string; startClientX: number; originalStartMs: number; reordered: boolean; clips: TimelineClip[]; beforeDraft: TimelineProject }
    | { mode: "multi-move"; pointerId: number; startScrollLeft: number; captureElement: HTMLElement | null; clipIds: string[]; anchorClipId: string; startClientX: number; moved: boolean; clips: TimelineClip[]; beforeDraft: TimelineProject }
    | { mode: "trim-start"; pointerId: number; startScrollLeft: number; captureElement: HTMLElement | null; clipId: string; startClientX: number; originalStartMs: number; originalDurationMs: number; originalSourceStartMs: number; beforeDraft: TimelineProject }
    | { mode: "trim-end"; pointerId: number; startScrollLeft: number; captureElement: HTMLElement | null; clipId: string; startClientX: number; originalStartMs: number; originalDurationMs: number; beforeDraft: TimelineProject }
    | null;

type UseTimelineClipDragOptions = {
    open: boolean;
    draft: TimelineProject;
    playheadMs: number;
    pxPerMs: number;
    snapEnabled: boolean;
    rippleEnabled: boolean;
    selectedClipIds: string[];
    primaryClipId: string | null;
    trackAreaRef: RefObject<HTMLDivElement | null>;
    onSelectClips: (clipIds: string[], primaryId: string | null) => void;
    replaceDraft: (updater: (current: TimelineProject) => TimelineProject) => void;
    recordSnapshot: (beforeGesture: TimelineProject) => void;
};

/** 管理时间线片段单选/多选拖动移动与左右边缘裁剪，拖动期间免入历史，松手时整体提交单步撤销快照。 */
export function useTimelineClipDrag({
    open,
    draft,
    playheadMs,
    pxPerMs,
    snapEnabled,
    rippleEnabled,
    selectedClipIds,
    primaryClipId,
    trackAreaRef,
    onSelectClips,
    replaceDraft,
    recordSnapshot,
}: UseTimelineClipDragOptions) {
    const [clipDragging, setClipDragging] = useState(false);
    const [dragGuide, setDragGuide] = useState<TimelineClipDragGuide | null>(null);
    const dragRef = useRef<DragState>(null);
    const draftRef = useRef(draft);
    draftRef.current = draft;
    const rippleEnabledRef = useRef(rippleEnabled);
    rippleEnabledRef.current = rippleEnabled;
    const { updateEdgeAutoScroll, stopEdgeAutoScroll } = useTimelineEdgeAutoScroll(trackAreaRef);

    const updateClipTransient = (clipId: string, patch: Partial<TimelineClip>) => {
        replaceDraft((current) => ({
            ...current,
            clips: current.clips.map((clip) => (clip.id === clipId ? { ...clip, ...patch } : clip)),
        }));
    };

    const moveClip = (clipId: string, candidateStartMs: number, snapshot: TimelineClip[]) => {
        const clip = snapshot.find((item) => item.id === clipId);
        if (!clip) return;
        const clampedCandidateMs = Math.max(0, candidateStartMs);
        const snapped = snapEnabled
            ? computeSnap({ candidateMs: clampedCandidateMs, playheadMs, clips: snapshot, excludeClipId: clipId, pxPerMs, thresholdPx: SNAP_THRESHOLD_PX, enabled: true })
            : { snappedMs: clampedCandidateMs, targets: [] };
        const nextStartMs = Math.max(0, Math.round(snapped.snappedMs));
        const plan = computeClipMovePlan({ clipId, trackId: clip.trackId, startMs: nextStartMs, durationMs: clip.durationMs, clips: snapshot });
        let placement = plan?.positions ?? null;
        if (!placement && nextStartMs < clip.startMs) {
            placement = resolveLeftClampedClipMove({ clipId, trackId: clip.trackId, startMs: nextStartMs, durationMs: clip.durationMs, clips: snapshot });
        }
        if (!placement) return;
        const reordered = Boolean(plan?.reordered);
        const insertLineMs = plan?.insertLineMs ?? null;
        if (dragRef.current?.mode === "move") {
            dragRef.current.reordered = reordered;
        }
        setDragGuide((current) => {
            if (current && current.clipId === clipId && current.trackId === clip.trackId && current.insertLineMs === insertLineMs && current.reordered === reordered) {
                return current;
            }
            return { clipId, trackId: clip.trackId, insertLineMs, reordered };
        });
        const snapshotStarts = new Map(snapshot.map((item) => [item.id, item.startMs]));
        replaceDraft((current) => ({
            ...current,
            clips: current.clips.map((item) => {
                const baselineStartMs = snapshotStarts.get(item.id);
                if (baselineStartMs === undefined) return item;
                return { ...item, startMs: placement.get(item.id) ?? baselineStartMs };
            }),
        }));
    };

    const moveMultipleClips = (clipIds: string[], deltaMs: number, snapshot: TimelineClip[]) => {
        const placement = planMultiClipMove({ clipIds, deltaMs, clips: snapshot });
        if (!placement) return;
        const snapshotStarts = new Map(snapshot.map((item) => [item.id, item.startMs]));
        replaceDraft((current) => ({
            ...current,
            clips: current.clips.map((item) => {
                const baselineStartMs = snapshotStarts.get(item.id);
                if (baselineStartMs === undefined) return item;
                return { ...item, startMs: placement.get(item.id) ?? baselineStartMs };
            }),
        }));
    };

    const trimClipStart = (clipId: string, deltaMs: number, original: { startMs: number; durationMs: number; sourceStartMs: number }) => {
        const currentClips = draftRef.current.clips;
        const clip = currentClips.find((item) => item.id === clipId);
        if (!clip) return;
        const rightEdgeMs = original.startMs + original.durationMs;
        const isImage = clip.kind === "image";
        const speed = isImage ? 1 : effectiveClipSpeed(clip.speed);
        const minStartMs = isImage || clip.sourceStartMs === undefined ? 0 : Math.max(0, original.startMs - Math.floor(original.sourceStartMs / speed));
        const newStartMs = Math.max(minStartMs, Math.min(rightEdgeMs - MIN_CLIP_DURATION_MS, original.startMs + deltaMs));
        const newDurationMs = rightEdgeMs - newStartMs;
        const sourceDurationMs = isImage ? undefined : clip.sourceDurationMs;
        let sourceStartMs = original.sourceStartMs + Math.round((newStartMs - original.startMs) * speed);
        if (sourceDurationMs !== undefined) {
            sourceStartMs = Math.max(0, Math.min(Math.max(0, sourceDurationMs - requiredSourceDurationMs(newDurationMs, speed)), sourceStartMs));
        }
        const collision = canPlaceAt({ trackId: clip.trackId, startMs: newStartMs, durationMs: newDurationMs, excludeClipId: clipId, clips: currentClips });
        if (!collision.ok) return;
        updateClipTransient(clipId, {
            startMs: Math.round(newStartMs),
            durationMs: Math.round(newDurationMs),
            ...(!isImage && clip.sourceStartMs !== undefined ? { sourceStartMs: Math.round(sourceStartMs) } : {}),
        });
    };

    const trimClipEnd = (clipId: string, deltaMs: number, original: { startMs: number; durationMs: number }) => {
        const currentClips = draftRef.current.clips;
        const clip = currentClips.find((item) => item.id === clipId);
        if (!clip) return;
        const isImage = clip.kind === "image";
        const speed = isImage ? 1 : effectiveClipSpeed(clip.speed);
        const maxDurationMs = !isImage && clip.sourceDurationMs !== undefined && clip.sourceStartMs !== undefined
            ? Math.max(0, Math.floor((clip.sourceDurationMs - clip.sourceStartMs) / speed))
            : undefined;
        const maxDuration = clampClipDurationByNeighbors({
            clipId,
            startMs: original.startMs,
            requestedDurationMs: original.durationMs + deltaMs,
            trackId: clip.trackId,
            clips: currentClips,
            maxDurationMs,
        });
        updateClipTransient(clipId, { durationMs: Math.round(Math.max(MIN_CLIP_DURATION_MS, maxDuration)) });
    };

    const applyClipPointerMoveRef = useRef<(pointerId: number, clientX: number) => void>(() => undefined);

    const finishClipDrag = useCallback((pointerId?: number) => {
        const drag = dragRef.current;
        if (!drag) return;
        if (pointerId !== undefined && drag.pointerId !== pointerId) return;
        dragRef.current = null;
        stopEdgeAutoScroll();
        setClipDragging(false);
        setDragGuide(null);
        if (drag.mode === "multi-move" && !drag.moved) {
            onSelectClips([drag.anchorClipId], drag.anchorClipId);
        }
        replaceDraft((current) => {
            const afterEdge = rippleEnabledRef.current && (drag.mode === "trim-start" || drag.mode === "trim-end")
                ? closeGapAfterEdgeTrim(drag.beforeDraft, current, drag.clipId, drag.mode)
                : current;
            const clamped = clampVisualTransitions(afterEdge.clips, afterEdge.tracks, afterEdge.output?.fps);
            if (clamped === afterEdge.clips) return afterEdge;
            return { ...afterEdge, clips: clamped };
        });
        recordSnapshot(drag.beforeDraft);
        const captureEl = drag.captureElement;
        if (captureEl?.hasPointerCapture?.(drag.pointerId)) {
            try {
                captureEl.releasePointerCapture(drag.pointerId);
            } catch {
                // 指针已释放或未捕获时忽略
            }
        }
    }, [onSelectClips, recordSnapshot, replaceDraft, stopEdgeAutoScroll]);

    useEffect(() => {
        if (!clipDragging) return;
        const onWindowPointerMove = (event: PointerEvent) => applyClipPointerMoveRef.current(event.pointerId, event.clientX);
        const onWindowPointerEnd = (event: PointerEvent) => finishClipDrag(event.pointerId);
        const onWindowBlur = () => finishClipDrag();
        window.addEventListener("pointermove", onWindowPointerMove);
        window.addEventListener("pointerup", onWindowPointerEnd);
        window.addEventListener("pointercancel", onWindowPointerEnd);
        window.addEventListener("blur", onWindowBlur);
        return () => {
            window.removeEventListener("pointermove", onWindowPointerMove);
            window.removeEventListener("pointerup", onWindowPointerEnd);
            window.removeEventListener("pointercancel", onWindowPointerEnd);
            window.removeEventListener("blur", onWindowBlur);
        };
    }, [clipDragging, finishClipDrag]);

    useEffect(() => {
        if (!open) finishClipDrag();
        return () => finishClipDrag();
    }, [finishClipDrag, open]);

    const handleClipPointerDown = (event: ReactPointerEvent<HTMLDivElement>, clipId: string, mode: ClipDragMode) => {
        const clip = draft.clips.find((item) => item.id === clipId);
        if (!clip) return;
        event.preventDefault();
        event.stopPropagation();

        if (mode === "move" && (event.metaKey || event.ctrlKey)) {
            const exists = selectedClipIds.includes(clipId);
            const nextIds = exists ? selectedClipIds.filter((id) => id !== clipId) : [...selectedClipIds, clipId];
            onSelectClips(nextIds, exists ? (nextIds[nextIds.length - 1] ?? null) : clipId);
            return;
        }

        if (mode === "move" && event.shiftKey && primaryClipId) {
            const rangeIds = selectTrackRangeClips(draft.clips, primaryClipId, clipId);
            onSelectClips(rangeIds, clipId);
            return;
        }

        const targetEl = event.currentTarget as HTMLElement;
        const captureElement = targetEl.closest<HTMLElement>("[data-timeline-clip-id]") ?? targetEl;
        try {
            captureElement.setPointerCapture(event.pointerId);
        } catch {
            // 合成指针环境不支持捕获时忽略
        }
        const startScrollLeft = trackAreaRef.current?.scrollLeft ?? 0;

        const isMultiMove = mode === "move" && selectedClipIds.length > 1 && selectedClipIds.includes(clipId);
        if (isMultiMove) {
            onSelectClips(selectedClipIds, clipId);
            setClipDragging(true);
            dragRef.current = {
                mode: "multi-move",
                pointerId: event.pointerId,
                startScrollLeft,
                captureElement,
                clipIds: selectedClipIds.slice(),
                anchorClipId: clipId,
                startClientX: event.clientX,
                moved: false,
                clips: draft.clips,
                beforeDraft: draft,
            };
            return;
        }

        onSelectClips([clipId], clipId);
        setClipDragging(true);
        if (mode === "move") {
            setDragGuide({ clipId, trackId: clip.trackId, insertLineMs: null, reordered: false });
            dragRef.current = { mode, pointerId: event.pointerId, startScrollLeft, captureElement, clipId, trackId: clip.trackId, startClientX: event.clientX, originalStartMs: clip.startMs, reordered: false, clips: draft.clips, beforeDraft: draft };
        } else if (mode === "trim-start") {
            dragRef.current = {
                mode, pointerId: event.pointerId, startScrollLeft, captureElement, clipId, startClientX: event.clientX,
                originalStartMs: clip.startMs, originalDurationMs: clip.durationMs, originalSourceStartMs: clip.sourceStartMs || 0, beforeDraft: draft,
            };
        } else {
            dragRef.current = { mode, pointerId: event.pointerId, startScrollLeft, captureElement, clipId, startClientX: event.clientX, originalStartMs: clip.startMs, originalDurationMs: clip.durationMs, beforeDraft: draft };
        }
    };

    const applyClipStepAtClientX = (clientX: number) => {
        const drag = dragRef.current;
        if (!drag) return;
        const container = trackAreaRef.current;
        const scrollDeltaPx = (container?.scrollLeft ?? 0) - drag.startScrollLeft;
        const deltaMs = Math.round((clientX - drag.startClientX + scrollDeltaPx) / Math.max(pxPerMs, 1e-6));
        if (drag.mode === "move") moveClip(drag.clipId, drag.originalStartMs + deltaMs, drag.clips);
        else if (drag.mode === "multi-move") {
            if (Math.abs(clientX - drag.startClientX + scrollDeltaPx) >= 3) {
                drag.moved = true;
            }
            if (drag.moved) moveMultipleClips(drag.clipIds, deltaMs, drag.clips);
        }
        else if (drag.mode === "trim-start") trimClipStart(drag.clipId, deltaMs, { startMs: drag.originalStartMs, durationMs: drag.originalDurationMs, sourceStartMs: drag.originalSourceStartMs });
        else trimClipEnd(drag.clipId, deltaMs, { startMs: drag.originalStartMs, durationMs: drag.originalDurationMs });
    };

    const applyClipPointerMove = (pointerId: number, clientX: number) => {
        const drag = dragRef.current;
        if (!drag || pointerId !== drag.pointerId) return;
        const allowScroll = (clientX < drag.startClientX && (trackAreaRef.current?.scrollLeft ?? 0) > 0) || clientX > drag.startClientX;
        updateEdgeAutoScroll(clientX, applyClipStepAtClientX, allowScroll);
    };
    applyClipPointerMoveRef.current = applyClipPointerMove;

    return {
        dragGuide,
        handleClipPointerDown,
        handleClipPointerMove: (event: ReactPointerEvent<HTMLDivElement>) => applyClipPointerMove(event.pointerId, event.clientX),
        handleClipPointerUp: (event: ReactPointerEvent<HTMLDivElement>) => finishClipDrag(event.pointerId),
    };
}
