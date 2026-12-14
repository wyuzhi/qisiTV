import "./canvas-media-editors.css";
import { App } from "antd";
import { AppModal } from "@/components/ui/product/app-modal";

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type MutableRefObject } from "react";
import { ArrowLeft, Clapperboard } from "lucide-react";

import { canvasThemes } from "@/lib/canvas-theme";
import { useActiveTheme } from "@/stores/canvas/use-canvas-theme-store";
import {
    appendNodeClipToTimeline,
    buildTimelineFromNodes,
    collectTimelineSubtitleSyncNodeIds,
    extractNodeSubtitleEntriesFromTimeline,
    isNodeInTimeline,
    syncTimelineSubtitleClips,
    timelineHasNonSubtitleEdits,
} from "@/lib/timeline/timeline-build";
import { clampClipTransitionIn, effectiveClipSpeed, findAdjacentVisualNeighbors } from "@/lib/timeline/timeline-canonical-plan";
import { findNearestAvailablePlacement } from "@/lib/timeline/timeline-placement";
import {
    MANUAL_SUBTITLE_NODE_ID,
    applyMediaClipNumberPatch,
    closeTrackGaps,
    deleteClipsFromProject,
    findActiveClipAtPlayhead,
    insertManualSubtitleClip,
    resolveFrameStepMs,
    rippleTrimClipEnd,
    rippleTrimClipStart,
    snapVisualClipAndCrossfade,
} from "@/lib/timeline/timeline-ripple";
import { DEFAULT_AUDIO_TRACK_ID, DEFAULT_VIDEO_TRACK_ID, getVisualTracks, normalizeTimelineProject } from "@/lib/timeline/timeline-tracks";
import { MIN_CLIP_DURATION_MS, getFitTimelineZoom, getTimelineTrackWidth, resolveNodeTimelineClipTitle, splitSubtitleClip, zoomIn, zoomOut } from "@/lib/timeline/timeline-view";
import { getVisibleMediaClips } from "@/lib/timeline/timeline-to-ffmpeg";
import type { CanvasNodeData } from "@/types/canvas";
import type { SrtEntry, TimelineClip, TimelineDirectMedia, TimelineProject, TimelineSubtitleOutputStyle } from "@/types/timeline";
import type { PluginTimelineContext } from "@/lib/plugins/plugin-types";

import { CanvasTimelineAutoSubtitlePopover, CanvasTimelineShortcutsPopover } from "./canvas-timeline-auto-subtitle-popover";
import { CanvasTimelineInspector, type TimelineInlineFeedback } from "./canvas-timeline-inspector";
import { CanvasTimelinePluginToolbarActions, CanvasTimelineProjectExportAction } from "./canvas-timeline-plugin-slots";
import { CanvasTimelinePreview } from "./canvas-timeline-preview";
import { CanvasTimelineToolbar, CanvasTimelineTrackArea } from "./canvas-timeline-tracks";
import { useTimelineAutoSubtitle } from "./use-timeline-auto-subtitle";
import { useTimelineClipDrag } from "./use-timeline-clip-drag";
import { useTimelineDraftHistory } from "./use-timeline-draft-history";
import { useTimelineExportActions, type AssembledResourceNodeInput } from "./use-timeline-export-actions";
import { useTimelineKeyboard } from "./use-timeline-keyboard";

export type { AssembledResourceNodeInput };

const BASE_PX_PER_SECOND = 96;
const DEFAULT_IMAGE_CLIP_DURATION_MS = 3_000;

export type ExternalTimelineSeekRequest = {
    seq: number;
    timeMs: number;
    play?: boolean;
};

type CanvasTimelineDialogProps = {
    projectId?: string;
    node?: CanvasNodeData | null;
    open: boolean;
    nodes: CanvasNodeData[];
    timeline: TimelineProject | null;
    externalSeekRequest?: ExternalTimelineSeekRequest | null;
    onConsumeExternalSeek?: (seq: number) => void;
    onClose: () => void;
    onOpenSubtitleDialog?: (nodeId: string) => void;
    onSave: (timeline: TimelineProject) => void | Promise<void>;
    onSaveSubtitles: (nodeId: string, entries: SrtEntry[], subtitleStyle?: TimelineSubtitleOutputStyle, updatedAt?: string) => void;
    onOpenAssetLibrary?: () => void;
    onOpenProjectAssets?: () => void;
    onUploadLocalFiles: (files: File[]) => Promise<TimelineDirectMedia[]>;
    addNodeToTimelineRef?: MutableRefObject<((node: CanvasNodeData) => void) | null>;
    addMediaToTimelineRef?: MutableRefObject<((media: TimelineDirectMedia) => void) | null>;
    onCreateAssembledNode: (blob: Blob, title: string) => Promise<CanvasNodeData | null>;
    onCreateAssembledNodeFromResource?: (input: AssembledResourceNodeInput) => Promise<CanvasNodeData | null>;
};

export async function runTimelineDialogSaveAttempt(save: () => Promise<void>, close: () => void) {
    try {
        await save();
        close();
        return undefined;
    } catch (error) {
        return error;
    }
}

export function CanvasTimelineDialog({
    projectId,
    node = null,
    open,
    nodes,
    timeline,
    externalSeekRequest = null,
    onConsumeExternalSeek,
    onClose,
    onOpenSubtitleDialog,
    onSave,
    onSaveSubtitles,
    onOpenAssetLibrary,
    onOpenProjectAssets,
    onUploadLocalFiles,
    addNodeToTimelineRef,
    addMediaToTimelineRef,
    onCreateAssembledNode,
    onCreateAssembledNodeFromResource,
}: CanvasTimelineDialogProps) {
    const { message: appMessage } = App.useApp();
    const [inlineFeedback, setInlineFeedback] = useState<TimelineInlineFeedback | null>(null);
    const feedbackTimerRef = useRef<number | null>(null);
    const showFeedback = useCallback((tone: TimelineInlineFeedback["tone"], text: string) => {
        if (feedbackTimerRef.current !== null) {
            window.clearTimeout(feedbackTimerRef.current);
            feedbackTimerRef.current = null;
        }
        setInlineFeedback({ tone, text });
        if (tone === "info" || tone === "success") {
            feedbackTimerRef.current = window.setTimeout(() => {
                setInlineFeedback(null);
                feedbackTimerRef.current = null;
            }, 3800);
        }
    }, []);
    const dismissFeedback = useCallback(() => {
        if (feedbackTimerRef.current !== null) {
            window.clearTimeout(feedbackTimerRef.current);
            feedbackTimerRef.current = null;
        }
        setInlineFeedback(null);
    }, []);
    useEffect(() => dismissFeedback, [dismissFeedback]);
    const message = useMemo(() => ({
        info: (text: string) => { showFeedback("info", text); appMessage.info(text); },
        success: (text: string) => { showFeedback("success", text); appMessage.success(text); },
        warning: (text: string) => { showFeedback("warning", text); appMessage.warning(text); },
        error: (text: string) => { showFeedback("error", text); appMessage.error(text); },
    }), [appMessage, showFeedback]);
    const [autoFocusSubtitleClipId, setAutoFocusSubtitleClipId] = useState<string | null>(null);
    const theme = canvasThemes[useActiveTheme()];
    const {
        draft,
        canUndo,
        canRedo,
        resetDraft,
        commitDraft,
        replaceDraft,
        recordSnapshot,
        undo,
        redo,
    } = useTimelineDraftHistory(() => buildTimelineFromNodes([]), open);

    const [playheadMs, setPlayheadMs] = useState(0);
    const [seekSeq, setSeekSeq] = useState(0);
    const seekPlayheadTo = useCallback((ms: number) => {
        setPlayheadMs(ms);
        setSeekSeq((seq) => seq + 1);
    }, []);
    const [zoomLevel, setZoomLevel] = useState(1);
    const [selectedClipIds, setSelectedClipIds] = useState<string[]>([]);
    const [primaryClipId, setPrimaryClipId] = useState<string | null>(null);
    const [snapEnabled, setSnapEnabled] = useState(true);
    const [rippleEnabled, setRippleEnabled] = useState(true);
    const [previewPlaying, setPreviewPlaying] = useState(false);
    const authoredSubtitleNodeIdsRef = useRef<Set<string>>(new Set());
    const subtitleStyleEditedRef = useRef(false);
    const selectedClipId = primaryClipId;
    const selectedClipIdSet = useMemo(() => new Set(selectedClipIds), [selectedClipIds]);
    const selectClips = useCallback((ids: string[], primary: string | null) => {
        const unique = Array.from(new Set(ids));
        const nextPrimary = primary && unique.includes(primary) ? primary : (unique[unique.length - 1] ?? null);
        setSelectedClipIds(unique);
        setPrimaryClipId(nextPrimary);
        setAutoFocusSubtitleClipId((current) => (current && current === nextPrimary ? current : null));
    }, []);
    const [saving, setSaving] = useState(false);
    const [actionFeedback, setActionFeedback] = useState("");
    const gestureSnapshotRef = useRef<TimelineProject | null>(null);
    const defaultBaseTitle = node?.title?.trim() || "成片";
    const {
        exporting,
        finalizingExport,
        exportPercent,
        exportDetail,
        isExportBusy,
        isFinalizingExport,
        abortExport,
        handleExport,
        handleExportFcpxml,
        handleCreateAssembledNode,
    } = useTimelineExportActions({
        open,
        projectId,
        draft,
        nodes,
        defaultBaseTitle,
        message,
        onFeedback: setActionFeedback,
        onCreateAssembledNode,
        onCreateAssembledNodeFromResource,
    });
    const scrollRef = useRef<HTMLDivElement>(null);
    const trackAreaRef = useRef<HTMLDivElement>(null);
    const uploadInputRef = useRef<HTMLInputElement>(null);
    const initializedRef = useRef(false);
    const [draftHydrated, setDraftHydrated] = useState(false);

    useEffect(() => {
        if (!open) {
            initializedRef.current = false;
            authoredSubtitleNodeIdsRef.current.clear();
            subtitleStyleEditedRef.current = false;
            setDraftHydrated(false);
            setAutoFocusSubtitleClipId(null);
            dismissFeedback();
            return;
        }
        if (initializedRef.current) return;
        initializedRef.current = true;
        setActionFeedback("");
        authoredSubtitleNodeIdsRef.current.clear();
        subtitleStyleEditedRef.current = false;
        // When opening the timeline from a specific canvas node on a project with
        // no saved timeline yet, start clean and include only that node instead of
        // pulling every unrelated media/stem node from the canvas.
        const base = timeline
            ? normalizeTimelineProject(timeline)
            : buildTimelineFromNodes(node ? [] : nodes);
        const synced = timeline ? syncTimelineSubtitleClips(base, nodes) : base;
        const appended = node ? appendNodeClipToTimeline(synced, node) : null;
        const next = appended ? appended.timeline : synced;
        resetDraft(next);
        setZoomLevel(1);
        setPreviewPlaying(false);
        const triggerClip = node?.id
            ? next.clips.find((clip) => clip.nodeId === node.id && clip.kind !== "subtitle")
            : null;
        if (triggerClip) {
            seekPlayheadTo(triggerClip.startMs);
            selectClips([triggerClip.id], triggerClip.id);
        } else {
            seekPlayheadTo(0);
            selectClips([], null);
        }
        setDraftHydrated(true);
    }, [open, node?.id, nodes, timeline, resetDraft, seekPlayheadTo, selectClips]);

    const pxPerMs = (BASE_PX_PER_SECOND / 1_000) * zoomLevel;
    const durationMs = Math.max(1_000, draft.durationMs);
    const [viewportWidth, setViewportWidth] = useState(900);
    const trackWidth = useMemo(() => getTimelineTrackWidth(durationMs, zoomLevel, viewportWidth), [durationMs, zoomLevel, viewportWidth]);
    const clampPlayheadMs = useCallback((ms: number) => Math.min(durationMs, Math.max(0, Math.round(ms))), [durationMs]);

    useEffect(() => {
        if (!draftHydrated) return;
        if (playheadMs > durationMs) setPlayheadMs(durationMs);
        else if (playheadMs < 0) setPlayheadMs(0);
    }, [draftHydrated, durationMs, playheadMs]);

    const lastExternalSeekSeqRef = useRef<number>(0);
    useEffect(() => {
        if (!open || !draftHydrated || !externalSeekRequest || externalSeekRequest.seq === lastExternalSeekSeqRef.current) return;
        lastExternalSeekSeqRef.current = externalSeekRequest.seq;
        seekPlayheadTo(clampPlayheadMs(externalSeekRequest.timeMs));
        if (typeof externalSeekRequest.play === "boolean") {
            setPreviewPlaying(externalSeekRequest.play);
        }
        onConsumeExternalSeek?.(externalSeekRequest.seq);
    }, [open, draftHydrated, externalSeekRequest, clampPlayheadMs, onConsumeExternalSeek, seekPlayheadTo]);

    useEffect(() => {
        if (!open) return;
        const measure = () => setViewportWidth(trackAreaRef.current?.clientWidth || 900);
        measure();
        const observer = new ResizeObserver(measure);
        if (trackAreaRef.current) observer.observe(trackAreaRef.current);
        return () => observer.disconnect();
    }, [open]);

    const updateClip = (clipId: string, patch: Partial<TimelineClip>, transient = false) => {
        const apply = transient ? replaceDraft : commitDraft;
        apply((current) => {
            const target = current.clips.find((clip) => clip.id === clipId);
            if (target?.kind === "subtitle" && target.nodeId) {
                authoredSubtitleNodeIdsRef.current.add(target.nodeId);
            }
            return {
                ...current,
                clips: current.clips.map((clip) => (clip.id === clipId ? { ...clip, ...patch } : clip)),
            };
        });
    };

    const updateSelectedMediaNumbers = (patch: Partial<TimelineClip>) => {
        if (!selectedClipId) return;
        gestureSnapshotRef.current = null;
        if (patch.durationMs === undefined && patch.startMs === undefined && patch.transitionIn === undefined) {
            updateClip(selectedClipId, patch, false);
            return;
        }
        commitDraft((current) => applyMediaClipNumberPatch(current, selectedClipId, patch, { ripple: rippleEnabled }));
    };

    const clearAutoFocusSubtitle = useCallback(() => setAutoFocusSubtitleClipId(null), []);

    const handleSnapAndCrossfade = useCallback((clipId: string) => {
        const previewNext = snapVisualClipAndCrossfade(draft, clipId, { ripple: rippleEnabled });
        const enabledCrossfade = previewNext.clips.find((clip) => clip.id === clipId)?.transitionIn?.type === "crossfade";
        commitDraft((current) => snapVisualClipAndCrossfade(current, clipId, { ripple: rippleEnabled }));
        message.success(enabledCrossfade ? "已贴紧前一片段并启用叠化转场" : "已贴紧前一片段（片段过短，暂无法启用叠化）");
    }, [commitDraft, draft, message, rippleEnabled]);

    const addManualSubtitleClip = useCallback((atMs?: number) => {
        const targetStart = Math.max(0, Math.round(atMs ?? playheadMs));
        const clipId = `sub-manual-${Date.now()}`;
        const { startMs: placedStartMs } = insertManualSubtitleClip(draft, targetStart, clipId);
        commitDraft((current) => insertManualSubtitleClip(current, targetStart, clipId).project);
        authoredSubtitleNodeIdsRef.current.add(MANUAL_SUBTITLE_NODE_ID);
        selectClips([clipId], clipId);
        setAutoFocusSubtitleClipId(clipId);
        seekPlayheadTo(Math.max(0, placedStartMs));
        message.success("已添加字幕，请在下方直接输入文字");
    }, [commitDraft, draft, message, playheadMs, seekPlayheadTo, selectClips]);

    const previewSelectedMediaNumbers = (patch: Partial<TimelineClip>) => {
        if (!selectedClipId) return;
        if (!gestureSnapshotRef.current) gestureSnapshotRef.current = draft;
        updateClip(selectedClipId, patch, true);
    };

    const commitMediaNumberGesture = () => {
        if (gestureSnapshotRef.current) {
            recordSnapshot(gestureSnapshotRef.current);
            gestureSnapshotRef.current = null;
        }
    };

    const toggleTrackMute = (trackId: string) => {
        commitDraft((current) => ({
            ...current,
            tracks: current.tracks.map((track) => (track.id === trackId ? { ...track, muted: !track.muted } : track)),
        }));
    };

    const toggleTrackVisibility = (trackId: string) => {
        commitDraft((current) => ({
            ...current,
            tracks: current.tracks.map((track) => (track.id === trackId ? { ...track, visible: track.visible === false ? true : false } : track)),
        }));
    };

    const updateOutputOptions = (nextOutput: TimelineProject["output"]) => {
        if (JSON.stringify(nextOutput?.subtitleStyle ?? null) !== JSON.stringify(draft.output?.subtitleStyle ?? null)) {
            subtitleStyleEditedRef.current = true;
        }
        commitDraft((current) => ({
            ...current,
            output: nextOutput,
        }));
    };

    const updateSubtitleStyle = useCallback((patch: Partial<TimelineSubtitleOutputStyle>) => {
        subtitleStyleEditedRef.current = true;
        commitDraft((current) => ({
            ...current,
            output: {
                ...(current.output || {}),
                burnSubtitles: true,
                subtitleStyle: { ...(current.output?.subtitleStyle || {}), ...patch },
            },
        }));
    }, [commitDraft]);

    const { dragGuide, handleClipPointerDown, handleClipPointerMove, handleClipPointerUp } = useTimelineClipDrag({
        open,
        draft,
        playheadMs,
        pxPerMs,
        snapEnabled,
        rippleEnabled,
        selectedClipIds,
        primaryClipId,
        trackAreaRef,
        onSelectClips: selectClips,
        replaceDraft,
        recordSnapshot,
    });

    const deleteSelectedClip = useCallback(() => {
        if (!selectedClipIds.length) {
            message.info("请先点击选中一个片段");
            return;
        }
        const targets = selectedClipIds.slice();
        draft.clips.forEach((clip) => {
            if (clip.kind === "subtitle" && clip.nodeId && targets.includes(clip.id)) {
                authoredSubtitleNodeIdsRef.current.add(clip.nodeId);
            }
        });
        commitDraft((current) => deleteClipsFromProject(current, targets, { ripple: rippleEnabled }));
        selectClips([], null);
    }, [commitDraft, draft.clips, message, rippleEnabled, selectClips, selectedClipIds]);

    const handleCloseGaps = useCallback(() => {
        const next = closeTrackGaps(draft);
        if (next === draft) {
            message.info("当前轨道暂无多余空隙");
            return;
        }
        commitDraft((current) => closeTrackGaps(current));
        message.success("已收紧轨道空隙");
    }, [commitDraft, draft, message]);

    const trimLeftAtPlayhead = useCallback(() => {
        const clip = findActiveClipAtPlayhead(draft.clips, playheadMs, selectedClipIds);
        if (!clip) {
            message.info("请先将播放头移动到片段内部再向左裁剪（Q）");
            return;
        }
        const outcome = rippleTrimClipStart(draft, clip.id, playheadMs, { ripple: rippleEnabled });
        if (!outcome.ok) {
            message.warning("裁剪点太靠近片段边缘");
            return;
        }
        commitDraft(() => outcome.project);
        seekPlayheadTo(clampPlayheadMs(outcome.nextPlayheadMs));
        selectClips([clip.id], clip.id);
    }, [clampPlayheadMs, commitDraft, draft, message, playheadMs, rippleEnabled, seekPlayheadTo, selectClips, selectedClipIds]);

    const trimRightAtPlayhead = useCallback(() => {
        const clip = findActiveClipAtPlayhead(draft.clips, playheadMs, selectedClipIds);
        if (!clip) {
            message.info("请先将播放头移动到片段内部再向右裁剪（W）");
            return;
        }
        const outcome = rippleTrimClipEnd(draft, clip.id, playheadMs, { ripple: rippleEnabled });
        if (!outcome.ok) {
            message.warning("裁剪点太靠近片段边缘");
            return;
        }
        commitDraft(() => outcome.project);
        seekPlayheadTo(clampPlayheadMs(outcome.nextPlayheadMs));
        selectClips([clip.id], clip.id);
    }, [clampPlayheadMs, commitDraft, draft, message, playheadMs, rippleEnabled, seekPlayheadTo, selectClips, selectedClipIds]);

    const stepPlayheadFrame = useCallback((direction: -1 | 1, largeStep: boolean) => {
        setPreviewPlaying(false);
        const stepMs = largeStep ? 1_000 : resolveFrameStepMs(draft.output?.fps);
        setPlayheadMs((current) => clampPlayheadMs(current + direction * stepMs));
        setSeekSeq((seq) => seq + 1);
    }, [clampPlayheadMs, draft.output?.fps]);

    const handleWheelZoom = useCallback((direction: "in" | "out", anchorClientX: number) => {
        const container = trackAreaRef.current;
        const rect = container?.getBoundingClientRect();
        const offsetX = rect ? Math.max(0, anchorClientX - rect.left) : 0;
        const oldScrollLeft = container?.scrollLeft ?? 0;
        const oldPxPerMs = (BASE_PX_PER_SECOND / 1_000) * zoomLevel;
        const anchorMs = (oldScrollLeft + offsetX) / Math.max(oldPxPerMs, 1e-6);
        const nextZoom = direction === "in" ? zoomIn(zoomLevel) : zoomOut(zoomLevel);
        if (nextZoom === zoomLevel) return;
        setZoomLevel(nextZoom);
        if (container) {
            const nextPxPerMs = (BASE_PX_PER_SECOND / 1_000) * nextZoom;
            requestAnimationFrame(() => {
                container.scrollLeft = Math.max(0, Math.round(anchorMs * nextPxPerMs - offsetX));
            });
        }
    }, [zoomLevel]);

    const autoSubtitle = useTimelineAutoSubtitle({
        open,
        projectId,
        draft,
        nodes,
        selectedClipIds,
        commitDraft,
        onMarkSubtitleNodesAuthored: (nodeIds) => {
            nodeIds.forEach((id) => authoredSubtitleNodeIdsRef.current.add(id));
        },
        onDone: (count) => message.success(`已自动识别并添加 ${count} 条字幕`),
    });

    const resolveTargetTrackFrom = (tracks: TimelineProject["tracks"], kind: "video" | "audio" | "image") => {
        if (kind === "audio") {
            const trackId = tracks.find((track) => track.kind === "audio")?.id ?? DEFAULT_AUDIO_TRACK_ID;
            return tracks.find((track) => track.id === trackId);
        }
        const visualTracks = getVisualTracks(tracks);
        return visualTracks[0] ?? tracks.find((track) => track.id === DEFAULT_VIDEO_TRACK_ID);
    };

    const resolvePlacementStartMsFrom = (clips: TimelineClip[], trackId: string, clipDurationMs: number) => {
        const placement = findNearestAvailablePlacement({ targetStartMs: playheadMs, durationMs: clipDurationMs, trackId, clips });
        return placement.fits
            ? placement.startMs
            : clips.filter((item) => item.trackId === trackId).reduce((max, item) => Math.max(max, item.startMs + item.durationMs), 0);
    };

    const addNodeToTimeline = (targetNode: CanvasNodeData) => {
        const kind = targetNode.type === "video" ? "video" : targetNode.type === "audio" ? "audio" : targetNode.type === "image" ? "image" : null;
        if (!kind) return;
        const targetTrack = resolveTargetTrackFrom(draft.tracks, kind);
        if (!targetTrack || targetTrack.locked) {
            message.warning(kind === "audio" ? "音频轨已锁定或不存在" : "画面轨已锁定或不存在");
            return;
        }
        const fallbackDuration = kind === "image" ? DEFAULT_IMAGE_CLIP_DURATION_MS : 4_000;
        const clipDurationMs = targetNode.metadata?.durationMs && targetNode.metadata.durationMs > 0 ? Math.round(targetNode.metadata.durationMs) : fallbackDuration;
        const clipId = `clip-${targetNode.id}-${Date.now()}`;
        const clipTitle = resolveNodeTimelineClipTitle(targetNode);
        commitDraft((current) => {
            const track = resolveTargetTrackFrom(current.tracks, kind);
            if (!track || track.locked) return current;
            const startMs = resolvePlacementStartMsFrom(current.clips, track.id, clipDurationMs);
            const clip: TimelineClip = {
                id: clipId,
                kind,
                nodeId: targetNode.id,
                trackId: track.id,
                startMs,
                durationMs: clipDurationMs,
                title: clipTitle,
                ...(kind === "image" ? {} : { sourceStartMs: 0, sourceDurationMs: clipDurationMs, volume: 1, fadeInMs: 0, fadeOutMs: 0 }),
            };
            return { ...current, clips: [...current.clips, clip] };
        });
        selectClips([clipId], clipId);
        message.success(`已添加「${clipTitle}」到时间线`);
    };

    useEffect(() => {
        if (!addNodeToTimelineRef) return;
        addNodeToTimelineRef.current = addNodeToTimeline;
        return () => { addNodeToTimelineRef.current = null; };
    }, [addNodeToTimeline, addNodeToTimelineRef]);

    const addDirectMediasToTimeline = (medias: TimelineDirectMedia[]) => {
        if (!medias.length) return;
        const supported: Array<{ media: TimelineDirectMedia; kind: "video" | "audio" | "image" }> = [];
        for (const media of medias) {
            const kind = media.kind === "video" ? "video" : media.kind === "audio" ? "audio" : media.kind === "image" ? "image" : null;
            if (!kind) {
                message.info("文本素材暂不支持直接入轨");
                continue;
            }
            const targetTrack = resolveTargetTrackFrom(draft.tracks, kind);
            if (!targetTrack || targetTrack.locked) {
                message.warning(kind === "audio" ? "音频轨已锁定或不存在" : "画面轨已锁定或不存在");
                continue;
            }
            supported.push({ media, kind });
        }
        if (!supported.length) return;
        const now = Date.now();
        const lastItem = supported[supported.length - 1];
        const lastClipId = `clip-media-${lastItem.media.id}-${now}-${supported.length - 1}`;
        const lastTitle = lastItem.media.title || (lastItem.kind === "video" ? "视频片段" : lastItem.kind === "image" ? "图片片段" : "音频片段");
        commitDraft((current) => {
            const nextClips = [...current.clips];
            let added = 0;
            supported.forEach(({ media, kind }, index) => {
                const track = resolveTargetTrackFrom(current.tracks, kind);
                if (!track || track.locked) return;
                const fallbackDuration = kind === "image" ? DEFAULT_IMAGE_CLIP_DURATION_MS : 4_000;
                const clipDurationMs = media.durationMs && media.durationMs > 0 ? Math.round(media.durationMs) : fallbackDuration;
                const startMs = resolvePlacementStartMsFrom(nextClips, track.id, clipDurationMs);
                const clipId = `clip-media-${media.id}-${now}-${index}`;
                const clipTitle = media.title || (kind === "video" ? "视频片段" : kind === "image" ? "图片片段" : "音频片段");
                nextClips.push({
                    id: clipId,
                    kind,
                    nodeId: `timeline-media-${media.id}-${now}-${index}`,
                    trackId: track.id,
                    startMs,
                    durationMs: clipDurationMs,
                    title: clipTitle,
                    directMedia: media,
                    ...(kind === "image" ? {} : { sourceStartMs: 0, sourceDurationMs: clipDurationMs, volume: 1, fadeInMs: 0, fadeOutMs: 0 }),
                });
                added += 1;
            });
            return added > 0 ? { ...current, clips: nextClips } : current;
        });
        selectClips([lastClipId], lastClipId);
        if (supported.length === 1 && lastTitle) message.success(`已添加「${lastTitle}」到时间线`);
        else if (supported.length > 1) message.success(`已添加 ${supported.length} 个素材到时间线`);
    };

    const addDirectMediaToTimeline = (media: TimelineDirectMedia) => addDirectMediasToTimeline([media]);

    useEffect(() => {
        if (!addMediaToTimelineRef) return;
        addMediaToTimelineRef.current = addDirectMediaToTimeline;
        return () => { addMediaToTimelineRef.current = null; };
    }, [addDirectMediaToTimeline, addMediaToTimelineRef]);

    const splitClipAtPlayhead = useCallback(() => {
        const clip = findActiveClipAtPlayhead(draft.clips, playheadMs, selectedClipIds);
        if (!clip) {
            message.info("请先将播放头移动到片段内部，再执行分割");
            return;
        }
        const cutMs = playheadMs - clip.startMs;
        if (cutMs < MIN_CLIP_DURATION_MS || clip.durationMs - cutMs < MIN_CLIP_DURATION_MS) {
            message.warning("分割点太靠近片段边缘");
            return;
        }
        const speed = clip.kind === "image" ? 1 : effectiveClipSpeed(clip.speed);
        const leftDurationMs = Math.round(cutMs);
        const prevNeighbor = clip.transitionIn
            ? findAdjacentVisualNeighbors(draft.clips, draft.tracks, clip.id, draft.output?.fps ?? 30).prev
            : null;
        const left: TimelineClip = {
            ...clip,
            id: `${clip.id}-left-${Date.now()}`,
            durationMs: leftDurationMs,
            transitionIn: clampClipTransitionIn(clip.transitionIn, leftDurationMs, prevNeighbor),
        };
        const right: TimelineClip = {
            ...clip,
            id: `${clip.id}-right-${Date.now()}`,
            startMs: playheadMs,
            durationMs: Math.round(clip.durationMs - cutMs),
            transitionIn: undefined,
            ...(clip.kind === "image" ? {} : { sourceStartMs: (clip.sourceStartMs || 0) + Math.round(cutMs * speed) }),
        };
        commitDraft((current) => ({ ...current, clips: [...current.clips.filter((item) => item.id !== clip.id), left, right] }));
        selectClips([left.id], left.id);
        message.success("已在播放头处分割片段");
    }, [commitDraft, draft.clips, draft.output?.fps, draft.tracks, message, playheadMs, selectClips, selectedClipIds]);

    const handleSplitSubtitleClip = useCallback((clipId: string) => {
        const target = draft.clips.find((item) => item.id === clipId && item.kind === "subtitle");
        if (!target) return;
        const pair = splitSubtitleClip(target, { playheadMs });
        if (!pair) {
            message.warning("当前字幕过短，无法继续拆分");
            return;
        }
        const [left, right] = pair;
        if (target.nodeId) authoredSubtitleNodeIdsRef.current.add(target.nodeId);
        commitDraft((current) => ({
            ...current,
            clips: current.clips.flatMap((item) => (item.id === clipId ? [left, right] : [item])),
        }));
        selectClips([left.id], left.id);
        message.success("已拆分为两条字幕");
    }, [commitDraft, draft.clips, message, playheadMs, selectClips]);

    useTimelineKeyboard({
        open,
        trackAreaRef,
        onTogglePlay: () => setPreviewPlaying((value) => !value),
        onDeleteSelected: deleteSelectedClip,
        onSplitAtPlayhead: splitClipAtPlayhead,
        onTrimLeftAtPlayhead: trimLeftAtPlayhead,
        onTrimRightAtPlayhead: trimRightAtPlayhead,
        onStepFrame: stepPlayheadFrame,
        onSelectAll: () => {
            const ids = draft.clips.map((clip) => clip.id);
            selectClips(ids, ids[ids.length - 1] ?? null);
        },
        onWheelZoom: handleWheelZoom,
    });

    const handleLocalUpload = async (files: FileList | null) => {
        const list = files ? Array.from(files) : [];
        if (!list.length) return;
        const medias = await onUploadLocalFiles(list);
        addDirectMediasToTimeline(medias);
    };

    const handleClose = () => {
        if (saving || isFinalizingExport()) return;
        abortExport();
        onClose();
    };

    const handleSave = async () => {
        if (saving || isExportBusy()) return;
        const baseTimelineUpdatedMs = Date.parse(timeline?.updatedAt || "") || 0;
        const clearedSubtitleNodeIds = new Set(
            nodes
                .filter((item) => {
                    if (authoredSubtitleNodeIdsRef.current.has(item.id)) return false;
                    if ((item.metadata?.subtitleEntries?.length ?? 0) > 0) return false;
                    const nodeUpdatedMs = Date.parse(item.metadata?.subtitleUpdatedAt || "") || 0;
                    return nodeUpdatedMs > 0 && nodeUpdatedMs > baseTimelineUpdatedMs;
                })
                .map((item) => item.id),
        );
        const savedAt = new Date().toISOString();
        const base = normalizeTimelineProject({ ...draft, updatedAt: savedAt });
        const reconciledClips = clearedSubtitleNodeIds.size
            ? base.clips.filter((clip) => !(clip.kind === "subtitle" && clearedSubtitleNodeIds.has(clip.nodeId)))
            : base.clips;
        const normalized = normalizeTimelineProject({ ...base, clips: reconciledClips, updatedAt: savedAt });
        setSaving(true);
        const error = await runTimelineDialogSaveAttempt(async () => {
            await onSave(normalized);
            const subtitleNodeIds = collectTimelineSubtitleSyncNodeIds(normalized, timeline, nodes);
            const timelineSubtitleStyle = normalized.output?.subtitleStyle;
            subtitleNodeIds.forEach((subNodeId) => {
                const targetNode = nodes.find((item) => item.id === subNodeId);
                const shouldSyncStyle = Boolean(
                    timelineSubtitleStyle && (subtitleStyleEditedRef.current || !targetNode?.metadata?.subtitleStyle),
                );
                onSaveSubtitles(
                    subNodeId,
                    extractNodeSubtitleEntriesFromTimeline(normalized, subNodeId, nodes),
                    shouldSyncStyle ? timelineSubtitleStyle : undefined,
                    savedAt,
                );
            });
            const hasMediaEdits = timelineHasNonSubtitleEdits(normalized, nodes);
            if (hasMediaEdits && subtitleNodeIds.length > 0) {
                message.success("时间线已保存，字幕已同步到画布视频节点（画面剪辑请点「生成新片段」输出到画布）");
            } else if (hasMediaEdits) {
                message.success("时间线已保存（原画布素材保持不变，需输出剪辑后视频请点「生成新片段」）");
            } else if (subtitleNodeIds.length > 0) {
                message.success("时间线已保存，字幕已同步到画布视频节点");
            } else {
                message.success("时间线已保存");
            }
        }, onClose);
        if (error) setActionFeedback(error instanceof Error ? error.message : "时间线保存失败，请重试");
        setSaving(false);
    };

    const addableNodes = nodes.filter((item) => (item.type === "video" || item.type === "audio" || item.type === "image") && Boolean(item.metadata?.content || item.metadata?.storageKey) && !isNodeInTimeline(item.id, draft));
    const selectedSubtitleClip = selectedClipId ? draft.clips.find((clip) => clip.id === selectedClipId && clip.kind === "subtitle") || null : null;
    const selectedMediaClip = selectedClipId ? draft.clips.find((clip) => clip.id === selectedClipId && (clip.kind === "video" || clip.kind === "audio" || clip.kind === "image")) || null : null;
    const hasRenderableMedia = getVisibleMediaClips(draft).length > 0;
    const hasSubtitleTargetNode = Boolean(selectedSubtitleClip?.nodeId && nodes.some((item) => item.id === selectedSubtitleClip.nodeId));

    const resetPlayheadToStart = useCallback(() => {
        setPreviewPlaying(false);
        seekPlayheadTo(0);
        if (trackAreaRef.current) trackAreaRef.current.scrollLeft = 0;
    }, [seekPlayheadTo]);

    const pluginTimelineContext = useMemo<PluginTimelineContext>(() => ({
        projectId: projectId ?? "",
        projectTitle: node?.title || undefined,
        timeline: draft,
        nodes,
        selectedClipIds,
        playheadMs,
        commitTimeline: (next) => {
            const normalized = normalizeTimelineProject(next);
            normalized.clips.forEach((clip) => {
                if (clip.kind === "subtitle" && clip.nodeId) {
                    authoredSubtitleNodeIdsRef.current.add(clip.nodeId);
                }
            });
            commitDraft(() => normalized);
        },
    }), [commitDraft, draft, node?.title, nodes, playheadMs, projectId, selectedClipIds]);

    const title = (
        <div className="flex min-w-0 items-center gap-2.5 pr-10">
            <button
                type="button"
                disabled={saving || finalizingExport}
                onClick={handleClose}
                className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border px-2 text-xs font-medium transition hover:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-primary)] disabled:cursor-not-allowed disabled:opacity-40"
                style={{ borderColor: theme.toolbar.border, background: theme.node.fill, color: theme.node.text }}
            >
                <ArrowLeft className="size-3.5" />
                <span>返回</span>
            </button>
            <span className="grid size-8 shrink-0 place-items-center rounded-lg" style={{ background: theme.accent.primarySoft, color: theme.accent.primary }}>
                <Clapperboard className="size-4" />
            </span>
            <div className="min-w-0">
                <div className="truncate text-[var(--fs-heading-lg)] font-medium leading-6">多轨时间线</div>
            </div>
        </div>
    );

    return (
        <AppModal
            className="canvas-timeline-dialog"
            classNames={{ body: "text-sm" }}
            style={{
                "--editor-bg": theme.node.panel,
                "--editor-panel": theme.node.fill,
                "--editor-line": theme.toolbar.border,
                "--editor-text": theme.node.text,
                "--editor-muted": theme.node.muted,
                "--editor-button-bg": theme.node.fill,
                "--editor-button-line": theme.toolbar.border,
                "--editor-clip-text": canvasThemes.dark.node.text,
            } as CSSProperties}
            styles={{
                container: { height: "min(820px, calc(100dvh - 24px))", display: "flex", flexDirection: "column" },
                header: { flexShrink: 0 },
                body: { minHeight: 0, flex: "1 1 0px", display: "flex", flexDirection: "column", overflow: "hidden", color: theme.node.text },
            }}
            title={title}
            open={open}
            centered
            footer={null}
            width="min(1360px, calc(100vw - 24px))"
            destroyOnHidden
            onCancel={handleClose}
            flush
        >
            <div data-canvas-keyboard-scope className="flex min-h-0 flex-1 flex-col overflow-hidden">
                <CanvasTimelineToolbar
                    theme={theme}
                    playheadMs={playheadMs}
                    onResetPlayhead={resetPlayheadToStart}
                    canUndo={canUndo}
                    canRedo={canRedo}
                    onUndo={undo}
                    onRedo={redo}
                    snapEnabled={snapEnabled}
                    onToggleSnap={() => setSnapEnabled((value) => !value)}
                    rippleEnabled={rippleEnabled}
                    onToggleRipple={() => setRippleEnabled((value) => !value)}
                    onCloseGaps={handleCloseGaps}
                    onZoomOut={() => setZoomLevel((value) => zoomOut(value))}
                    onZoomIn={() => setZoomLevel((value) => zoomIn(value))}
                    onFitZoom={() => setZoomLevel(getFitTimelineZoom(durationMs, viewportWidth))}
                    addableNodes={addableNodes}
                    onAddNodeToTimeline={addNodeToTimeline}
                    onOpenAssetLibrary={onOpenAssetLibrary}
                    onOpenProjectAssets={onOpenProjectAssets}
                    onUploadFiles={(files) => void handleLocalUpload(files)}
                    onSplitClipAtPlayhead={splitClipAtPlayhead}
                    selectedCount={selectedClipIds.length}
                    onDeleteSelectedClip={deleteSelectedClip}
                    onAddManualSubtitle={() => addManualSubtitleClip()}
                    autoSubtitleTrigger={
                        <CanvasTimelineAutoSubtitlePopover
                            theme={theme}
                            models={autoSubtitle.models}
                            model={autoSubtitle.model}
                            onModelChange={autoSubtitle.setModel}
                            localWhisperConfigured={autoSubtitle.localWhisperConfigured}
                            loadingModels={autoSubtitle.loadingModels}
                            onRefreshModels={() => void autoSubtitle.refreshModels()}
                            onOpen={autoSubtitle.ensureModelsLoaded}
                            running={autoSubtitle.running}
                            status={autoSubtitle.status}
                            targetsCount={autoSubtitle.targetsCount}
                            fromSelection={autoSubtitle.fromSelection}
                            scope={autoSubtitle.scope}
                            onScopeChange={autoSubtitle.setScope}
                            hasSelectedTargets={autoSubtitle.hasSelectedTargets}
                            hasAudioTargets={autoSubtitle.hasAudioTargets}
                            hasVideoTargets={autoSubtitle.hasVideoTargets}
                            hasOverlappingTargets={autoSubtitle.hasOverlappingTargets}
                            onRun={() => void autoSubtitle.run()}
                            onCancel={autoSubtitle.cancel}
                            subtitleStyle={draft.output?.subtitleStyle}
                            onChangeSubtitleStyle={updateSubtitleStyle}
                        />
                    }
                    pluginToolbarActions={<CanvasTimelinePluginToolbarActions context={pluginTimelineContext} />}
                    shortcutsTrigger={<CanvasTimelineShortcutsPopover theme={theme} />}
                    uploadInputRef={uploadInputRef}
                />

                <div className="timeline-editor-scroll flex min-h-0 flex-1 flex-col overflow-y-auto">
                    <CanvasTimelinePreview
                        clips={draft.clips}
                        tracks={draft.tracks}
                        output={draft.output}
                        nodes={nodes}
                        playheadMs={playheadMs}
                        seekSeq={seekSeq}
                        playing={previewPlaying}
                        theme={theme}
                        onTogglePlay={() => setPreviewPlaying((value) => !value)}
                        onRequestPause={() => setPreviewPlaying(false)}
                        onPlayheadChange={(ms) => setPlayheadMs(clampPlayheadMs(ms))}
                        onUpdateOutput={updateOutputOptions}
                        onAddManualSubtitle={() => addManualSubtitleClip()}
                        onSelectSubtitleClip={(clipId) => selectClips([clipId], clipId)}
                    />

                    <CanvasTimelineTrackArea
                        draft={draft}
                        nodes={nodes}
                        theme={theme}
                        pxPerMs={pxPerMs}
                        durationMs={durationMs}
                        playheadMs={playheadMs}
                        playing={previewPlaying}
                        trackWidth={trackWidth}
                        selectedClipIds={selectedClipIdSet}
                        dragGuide={dragGuide}
                        trackAreaRef={trackAreaRef}
                        scrollRef={scrollRef}
                        onSeek={(ms) => {
                            setPreviewPlaying(false);
                            seekPlayheadTo(clampPlayheadMs(ms));
                        }}
                        onSelectClips={selectClips}
                        onClipPointerDown={handleClipPointerDown}
                        onClipPointerMove={handleClipPointerMove}
                        onClipPointerUp={handleClipPointerUp}
                        onToggleTrackMute={toggleTrackMute}
                        onToggleTrackVisibility={toggleTrackVisibility}
                        onAddManualSubtitle={(atMs) => addManualSubtitleClip(atMs)}
                        onUploadFiles={(files) => void handleLocalUpload(files)}
                        onTriggerUpload={() => uploadInputRef.current?.click()}
                    />
                </div>

                {actionFeedback && <div role="status" className="px-4 py-2 text-sm">{actionFeedback}</div>}
                <CanvasTimelineInspector
                    draft={draft}
                    nodes={nodes}
                    theme={theme}
                    durationMs={durationMs}
                    exporting={exporting}
                    exportPercent={exportPercent}
                    exportDetail={exportDetail}
                    finalizingExport={finalizingExport}
                    saving={saving}
                    hasRenderableMedia={hasRenderableMedia}
                    hasSubtitleTargetNode={hasSubtitleTargetNode}
                    selectedCount={selectedClipIds.length}
                    selectedSubtitleClip={selectedSubtitleClip}
                    selectedMediaClip={selectedMediaClip}
                    autoFocusSubtitleClipId={autoFocusSubtitleClipId}
                    onConsumeAutoFocusSubtitle={clearAutoFocusSubtitle}
                    inlineFeedback={inlineFeedback}
                    onDismissFeedback={dismissFeedback}
                    subtitleStyle={draft.output?.subtitleStyle}
                    onChangeSubtitleStyle={updateSubtitleStyle}
                    onOpenSubtitleDialog={onOpenSubtitleDialog}
                    onUpdateClip={(clipId, patch) => updateClip(clipId, patch)}
                    onUpdateSelectedMediaNumbers={updateSelectedMediaNumbers}
                    onPreviewSelectedMediaNumbers={previewSelectedMediaNumbers}
                    onCommitMediaNumberGesture={commitMediaNumberGesture}
                    onSnapAndCrossfade={handleSnapAndCrossfade}
                    onSplitClipAtPlayhead={splitClipAtPlayhead}
                    onSplitSubtitleClip={handleSplitSubtitleClip}
                    onDeleteSelected={deleteSelectedClip}
                    onCloseGaps={handleCloseGaps}
                    onClearSelection={() => selectClips([], null)}
                    onAbortExport={abortExport}
                    onExport={() => void handleExport()}
                    onExportFcpxml={() => void handleExportFcpxml()}
                    projectExportAction={(
                        <CanvasTimelineProjectExportAction
                            context={pluginTimelineContext}
                            exporting={exporting}
                            hasRenderableMedia={hasRenderableMedia}
                            onExportFcpxml={() => void handleExportFcpxml()}
                        />
                    )}
                    onCreateAssembledNode={() => void handleCreateAssembledNode()}
                    onClose={handleClose}
                    onSave={() => void handleSave()}
                />
            </div>
        </AppModal>
    );
}
