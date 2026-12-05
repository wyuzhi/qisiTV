import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { DEFAULT_SUBTITLE_TRACK_ID, getSubtitleTracks } from "@/lib/timeline/timeline-tracks";
import {
    createTranscriptionCatalogLoader,
    type TranscriptionCatalogLoader,
    type TranscriptionModelOption,
} from "@/lib/timeline/transcription-model-selection";
import { BeefTVConnectionChangedError } from "@/services/api/beeftv-connection";
import { ownedResourceIdFromMediaRef, resourceIdFromStorageKey } from "@/services/api/resources";
import { getTranscriptionCatalog } from "@/services/api/timeline-tasks";
import {
    attachLocalExecutorResult,
    beginLocalExecutorSession,
    isLocalExecutorSessionStop,
    nextLocalExecutorClientOperationId,
    runOwnedTimelineTranscription,
} from "@/services/local-executor-session";
import { useWorkspaceSettingsStore } from "@/stores/use-workspace-settings-store";
import type { CanvasNodeData } from "@/types/canvas";
import type { SrtEntry, TimelineClip, TimelineProject } from "@/types/timeline";

export type TranscribableTimelineClip = {
    clip: TimelineClip;
    resourceId: string;
};

export function resolveClipResourceId(clip: TimelineClip, nodes: CanvasNodeData[]): string | null {
    if (clip.kind !== "video" && clip.kind !== "audio") return null;
    if (clip.directMedia) {
        return resourceIdFromStorageKey(clip.directMedia.storageKey) || null;
    }
    const node = nodes.find((item) => item.id === clip.nodeId);
    if (!node) return null;
    return resourceIdFromStorageKey(node.metadata?.storageKey)
        || ownedResourceIdFromMediaRef(node.metadata?.storageKey, node.metadata?.content)
        || null;
}

/** 将源素材局部字幕条目投影到时间线片段范围，按裁剪起点与时长裁切并偏移到时间线绝对坐标。 */
export function projectEntriesToTimelineClip(
    entries: ReadonlyArray<SrtEntry>,
    clip: TimelineClip,
    subtitleTrackId: string,
    idPrefix: string,
): TimelineClip[] {
    const srcStart = Math.max(0, clip.sourceStartMs || 0);
    const srcEnd = srcStart + Math.max(0, clip.durationMs);
    const out: TimelineClip[] = [];
    entries.forEach((entry, index) => {
        const text = entry.text.trim();
        if (!text) return;
        const clippedStart = Math.max(srcStart, entry.startMs);
        const clippedEnd = Math.min(srcEnd, entry.endMs);
        if (clippedEnd - clippedStart < 100) return;
        const timelineStartMs = Math.max(0, Math.round(clip.startMs + (clippedStart - srcStart)));
        const durationMs = Math.max(100, Math.round(clippedEnd - clippedStart));
        out.push({
            id: `${idPrefix}-${index}-${timelineStartMs}`,
            kind: "subtitle",
            nodeId: clip.nodeId,
            trackId: subtitleTrackId,
            startMs: timelineStartMs,
            durationMs,
            title: text.slice(0, 24),
            text,
            subtitleEntryIndex: index,
        });
    });
    return out;
}

export function resolveTranscribableClips(
    draft: TimelineProject,
    nodes: CanvasNodeData[],
    selectedClipIds: ReadonlyArray<string>,
): { targets: TranscribableTimelineClip[]; fromSelection: boolean } {
    const visibleTracks = new Map(draft.tracks.map((track) => [track.id, track.visible !== false]));
    const selectedSet = new Set(selectedClipIds);
    const allMedia = draft.clips
        .filter((clip) => (clip.kind === "video" || clip.kind === "audio") && visibleTracks.get(clip.trackId) !== false)
        .sort((a, b) => a.startMs - b.startMs);

    const resolveList = (list: TimelineClip[]) =>
        list
            .map((clip) => {
                const resourceId = resolveClipResourceId(clip, nodes);
                return resourceId ? { clip, resourceId } : null;
            })
            .filter((item): item is TranscribableTimelineClip => Boolean(item));

    const selectedTargets = selectedSet.size
        ? resolveList(allMedia.filter((clip) => selectedSet.has(clip.id)))
        : [];
    if (selectedTargets.length) {
        return { targets: selectedTargets, fromSelection: true };
    }
    return { targets: resolveList(allMedia), fromSelection: false };
}

function clipsOverlapRange(clip: TimelineClip, startMs: number, endMs: number): boolean {
    return clip.startMs < endMs && startMs < clip.startMs + clip.durationMs;
}

type UseTimelineAutoSubtitleOptions = {
    open: boolean;
    projectId?: string;
    draft: TimelineProject;
    nodes: CanvasNodeData[];
    selectedClipIds: string[];
    commitDraft: (updater: (current: TimelineProject) => TimelineProject) => void;
    onMarkSubtitleNodesAuthored: (nodeIds: string[]) => void;
    onDone?: (count: number) => void;
};

export function useTimelineAutoSubtitle({
    open,
    projectId,
    draft,
    nodes,
    selectedClipIds,
    commitDraft,
    onMarkSubtitleNodesAuthored,
    onDone,
}: UseTimelineAutoSubtitleOptions) {
    const [models, setModels] = useState<TranscriptionModelOption[]>([]);
    const [model, setModelState] = useState("");
    const [localWhisperConfigured, setLocalWhisperConfigured] = useState<boolean | null>(null);
    const [loadingModels, setLoadingModels] = useState(false);
    const [running, setRunning] = useState(false);
    const [status, setStatus] = useState("");
    const modelRef = useRef(model);
    modelRef.current = model;
    const userSelectedRef = useRef(false);
    const controllerRef = useRef<AbortController | null>(null);
    const busyRef = useRef(false);
    const mountedRef = useRef(true);
    const projectRef = useRef(projectId || "");
    projectRef.current = projectId || "";
    const draftRef = useRef(draft);
    draftRef.current = draft;
    const catalogLoaderRef = useRef<TranscriptionCatalogLoader | null>(null);
    if (!catalogLoaderRef.current) {
        catalogLoaderRef.current = createTranscriptionCatalogLoader({
            fetchCatalog: async (signal) => {
                const catalog = await getTranscriptionCatalog({ signal });
                return {
                    models: catalog.models.map((item) => ({ value: item.id, label: item.displayName || item.id })),
                    localWhisperConfigured: catalog.localWhisperConfigured,
                };
            },
            isMounted: () => mountedRef.current,
            isBusy: () => busyRef.current,
            getCurrentModel: () => modelRef.current,
            isUserSelected: () => userSelectedRef.current,
            onLoadingChange: setLoadingModels,
            onClearStatusBeforeRefresh: () => setStatus(""),
            onCatalogApplied: (resolved) => {
                setModels(resolved.models);
                setLocalWhisperConfigured(resolved.localWhisperConfigured);
                setModelState(resolved.model);
                if (resolved.shouldSetStatus) setStatus(resolved.status);
            },
            onError: (error, { silentOnError, shouldSetStatus }) => {
                if (error instanceof BeefTVConnectionChangedError) return;
                if (!silentOnError && shouldSetStatus) {
                    setStatus(error instanceof Error ? error.message : "读取转写模型失败");
                }
            },
        });
    }

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            catalogLoaderRef.current?.dispose();
            controllerRef.current?.abort();
        };
    }, []);

    const localWhisperBaseUrl = useWorkspaceSettingsStore((state) => state.preferences.localWhisperBaseUrl || "");
    const previousWhisperBaseUrlRef = useRef(localWhisperBaseUrl);

    useEffect(() => {
        if (!open) {
            previousWhisperBaseUrlRef.current = localWhisperBaseUrl;
            catalogLoaderRef.current?.reset();
            controllerRef.current?.abort();
            busyRef.current = false;
            setRunning(false);
            setStatus("");
        }
    }, [open, localWhisperBaseUrl]);

    useEffect(() => {
        if (previousWhisperBaseUrlRef.current === localWhisperBaseUrl) return;
        previousWhisperBaseUrlRef.current = localWhisperBaseUrl;
        if (!open) return;
        void catalogLoaderRef.current?.refresh({ silentOnError: true });
    }, [open, localWhisperBaseUrl]);

    const setModel = useCallback((nextModel: string) => {
        userSelectedRef.current = true;
        setModelState(nextModel);
        setStatus("");
    }, []);

    const { targets, fromSelection } = useMemo(
        () => resolveTranscribableClips(draft, nodes, selectedClipIds),
        [draft, nodes, selectedClipIds],
    );

    const refreshModels = useCallback((options?: { silentOnError?: boolean }) => {
        return catalogLoaderRef.current!.refresh(options);
    }, []);

    const ensureModelsLoaded = useCallback(() => {
        void catalogLoaderRef.current!.ensureLoaded();
    }, []);

    const cancel = useCallback(() => {
        controllerRef.current?.abort();
        busyRef.current = false;
        setRunning(false);
        setStatus("已取消识别");
    }, []);

    const run = useCallback(async () => {
        if (busyRef.current || catalogLoaderRef.current?.isLoading()) return;
        const ownedProjectId = projectRef.current.trim();
        if (!ownedProjectId) {
            setStatus("请先保存项目后再使用自动识别字幕");
            return;
        }
        if (!targets.length) {
            setStatus("时间线上暂无可识别的已入库音视频片段");
            return;
        }
        const clipResourceMap = new Map(targets.map((item) => [item.clip.id, item.resourceId]));
        const uniqueResourceIds = Array.from(new Set(targets.map((item) => item.resourceId)));
        const controller = new AbortController();
        controllerRef.current = controller;
        busyRef.current = true;
        setRunning(true);
        setStatus(`正在准备识别 ${uniqueResourceIds.length} 段素材…`);
        const session = beginLocalExecutorSession(ownedProjectId, {
            controller,
            getLiveProjectId: () => projectRef.current.trim(),
        });

        try {
            const segmentsByResource = new Map<string, SrtEntry[]>();
            for (let i = 0; i < uniqueResourceIds.length; i += 1) {
                const resourceId = uniqueResourceIds[i];
                if (controller.signal.aborted) break;
                setStatus(`正在识别第 ${i + 1}/${uniqueResourceIds.length} 段素材…`);
                const { result } = await runOwnedTimelineTranscription({
                    session,
                    resourceId,
                    projectId: ownedProjectId,
                    model: model || undefined,
                    clientOperationId: nextLocalExecutorClientOperationId(null),
                    onTaskUpdate: (task) => {
                        if (mountedRef.current) {
                            setStatus(`第 ${i + 1}/${uniqueResourceIds.length} 段：${task.stage || "正在转写…"}`);
                        }
                    },
                });
                const entries = (result.segments || [])
                    .filter((seg) => seg.text.trim() && seg.endMs > seg.startMs)
                    .map((seg, index) => ({ ...seg, index: index + 1 }));
                segmentsByResource.set(resourceId, entries);
            }

            await attachLocalExecutorResult(session, () => {
                if (!mountedRef.current) return;
                // 基于最新时间线草稿投影，避免转写耗时期间移动/裁剪片段后字幕错位，且不依赖 React 19 异步 setState updater 副作用回传计数。
                const liveDraft = draftRef.current;
                const liveTargets = liveDraft.clips
                    .filter((clip) => clipResourceMap.has(clip.id))
                    .map((clip) => ({ clip, resourceId: clipResourceMap.get(clip.id)! }));
                if (!liveTargets.length) {
                    setStatus("原目标片段已从时间线移除，未写入字幕");
                    return;
                }
                const existingSubTrack = getSubtitleTracks(liveDraft.tracks)[0];
                const subTrackId = existingSubTrack?.id ?? DEFAULT_SUBTITLE_TRACK_ID;
                const stamp = Date.now();
                const newSubClips: TimelineClip[] = [];
                liveTargets.forEach(({ clip, resourceId }, clipIdx) => {
                    const entries = segmentsByResource.get(resourceId) || [];
                    newSubClips.push(...projectEntriesToTimelineClip(entries, clip, subTrackId, `sub-asr-${stamp}-${clipIdx}`));
                });
                if (!newSubClips.length) {
                    setStatus("未识别到有效语音台词");
                    return;
                }
                const liveRangesByNode = new Map<string, Array<{ startMs: number; endMs: number }>>();
                for (const { clip } of liveTargets) {
                    const ranges = liveRangesByNode.get(clip.nodeId) ?? [];
                    ranges.push({ startMs: clip.startMs, endMs: clip.startMs + clip.durationMs });
                    liveRangesByNode.set(clip.nodeId, ranges);
                }

                commitDraft((current) => {
                    const currentSubTrack = getSubtitleTracks(current.tracks)[0];
                    const resolvedTrackId = currentSubTrack?.id ?? subTrackId;
                    const nextTracks = currentSubTrack
                        ? current.tracks
                        : [
                              ...current.tracks,
                              { id: resolvedTrackId, kind: "subtitle" as const, label: "字幕轨", order: current.tracks.length, locked: true },
                          ];
                    const kept = current.clips.filter((clip) => {
                        if (clip.kind !== "subtitle") return true;
                        const ranges = liveRangesByNode.get(clip.nodeId);
                        if (!ranges) return true;
                        return !ranges.some((range) => clipsOverlapRange(clip, range.startMs, range.endMs));
                    });
                    const positioned = newSubClips.map((clip) => ({ ...clip, trackId: resolvedTrackId }));
                    return {
                        ...current,
                        tracks: nextTracks,
                        clips: [...kept, ...positioned],
                    };
                });
                onMarkSubtitleNodesAuthored(Array.from(liveRangesByNode.keys()));
                setStatus(`已自动生成 ${newSubClips.length} 条字幕，可在下方切换样式或用 ⌘/Ctrl+Z 撤销`);
                onDone?.(newSubClips.length);
            });
        } catch (error) {
            if (mountedRef.current && !isLocalExecutorSessionStop(error)) {
                setStatus(error instanceof Error ? error.message : "自动识别字幕失败");
            }
        } finally {
            busyRef.current = false;
            controllerRef.current = null;
            if (mountedRef.current) setRunning(false);
        }
    }, [commitDraft, model, onDone, onMarkSubtitleNodesAuthored, targets]);

    return {
        models,
        model,
        setModel,
        localWhisperConfigured,
        loadingModels,
        refreshModels,
        ensureModelsLoaded,
        running,
        status,
        targetsCount: targets.length,
        fromSelection,
        run,
        cancel,
    };
}
