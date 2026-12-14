import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { projectSourceEntriesToTimelineClip } from "@/lib/timeline/timeline-build";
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
    ensureBackendMediaResourceId,
    hasTranscribableMediaSource,
    isNoAudioStreamError,
} from "@/services/ensure-media-resource";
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
    resourceId: string | null;
    sourceKey: string;
    knownSilent?: boolean;
};

export function resolveClipResourceId(clip: TimelineClip, nodes: CanvasNodeData[]): string | null {
    if (clip.kind !== "video" && clip.kind !== "audio") return null;
    if (clip.directMedia) {
        return resourceIdFromStorageKey(clip.directMedia.storageKey)
            || ownedResourceIdFromMediaRef(clip.directMedia.storageKey, clip.directMedia.url || clip.directMedia.content)
            || null;
    }
    const node = nodes.find((item) => item.id === clip.nodeId);
    if (!node) return null;
    return resourceIdFromStorageKey(node.metadata?.storageKey)
        || ownedResourceIdFromMediaRef(node.metadata?.storageKey, node.metadata?.content)
        || null;
}

function resolveClipTranscribableRef(clip: TimelineClip, nodes: CanvasNodeData[]): TranscribableTimelineClip | null {
    if (clip.kind !== "video" && clip.kind !== "audio") return null;
    const resourceId = resolveClipResourceId(clip, nodes);
    if (clip.directMedia) {
        const ref = {
            storageKey: clip.directMedia.storageKey,
            content: clip.directMedia.url || clip.directMedia.content || clip.directMedia.dataUrl,
        };
        if (!resourceId && !hasTranscribableMediaSource(ref)) return null;
        return {
            clip,
            resourceId,
            sourceKey: resourceId ? `res:${resourceId}` : `direct:${clip.directMedia.storageKey || clip.directMedia.id || clip.id}`,
        };
    }
    const node = nodes.find((item) => item.id === clip.nodeId);
    if (!node) return null;
    const ref = {
        storageKey: node.metadata?.storageKey,
        content: node.metadata?.content,
        uploading: node.metadata?.fileUpload === "uploading",
    };
    if (!resourceId && !hasTranscribableMediaSource(ref)) return null;
    return {
        clip,
        resourceId,
        sourceKey: resourceId ? `res:${resourceId}` : `node:${node.id}:${node.metadata?.storageKey || ""}`,
        knownSilent: clip.kind === "video" && node.metadata?.hasAudio === false,
    };
}

/** 将源素材局部字幕条目投影到时间线片段范围，按裁剪起点、倍速与时长裁切并偏移到时间线绝对坐标。 */
export function projectEntriesToTimelineClip(
    entries: ReadonlyArray<SrtEntry>,
    clip: TimelineClip,
    subtitleTrackId: string,
    idPrefix: string,
): TimelineClip[] {
    return projectSourceEntriesToTimelineClip(entries, clip, subtitleTrackId, idPrefix);
}

export type AutoSubtitleScope = "all_unmuted" | "selected" | "audio" | "video";

export function hasOverlappingTranscribableClips(targets: ReadonlyArray<TranscribableTimelineClip>): boolean {
    if (targets.length < 2) return false;
    const sorted = [...targets].sort((a, b) => a.clip.startMs - b.clip.startMs);
    let maxEnd = sorted[0].clip.startMs + sorted[0].clip.durationMs;
    for (let i = 1; i < sorted.length; i += 1) {
        if (sorted[i].clip.startMs + 50 < maxEnd) return true;
        maxEnd = Math.max(maxEnd, sorted[i].clip.startMs + sorted[i].clip.durationMs);
    }
    return false;
}

export function resolveTranscribableClips(
    draft: TimelineProject,
    nodes: CanvasNodeData[],
    selectedClipIds: ReadonlyArray<string>,
    scope?: AutoSubtitleScope,
): { targets: TranscribableTimelineClip[]; fromSelection: boolean } {
    const activeTracks = new Map(draft.tracks.map((track) => [track.id, track.visible !== false && track.muted !== true]));
    const selectedSet = new Set(selectedClipIds);
    const allMedia = draft.clips
        .filter((clip) => (clip.kind === "video" || clip.kind === "audio") && activeTracks.get(clip.trackId) !== false && (clip.volume ?? 1) > 0)
        .sort((a, b) => a.startMs - b.startMs);

    const resolveList = (list: TimelineClip[]) =>
        list
            .map((clip) => resolveClipTranscribableRef(clip, nodes))
            .filter((item): item is TranscribableTimelineClip => Boolean(item));

    const selectedTargets = selectedSet.size
        ? resolveList(allMedia.filter((clip) => selectedSet.has(clip.id)))
        : [];
    if (scope === "selected") {
        return { targets: selectedTargets, fromSelection: true };
    }
    if (scope === "audio") {
        return { targets: resolveList(allMedia.filter((clip) => clip.kind === "audio")), fromSelection: false };
    }
    if (scope === "video") {
        return { targets: resolveList(allMedia.filter((clip) => clip.kind === "video")), fromSelection: false };
    }
    if (scope === "all_unmuted") {
        return { targets: resolveList(allMedia), fromSelection: false };
    }
    if (selectedTargets.length) {
        return { targets: selectedTargets, fromSelection: true };
    }
    return { targets: resolveList(allMedia), fromSelection: false };
}

function clipsOverlapRange(clip: TimelineClip, startMs: number, endMs: number): boolean {
    return clip.startMs < endMs && startMs < clip.startMs + clip.durationMs;
}

/**
 * Deduplicate newly generated subtitle clips on the same track so overlapping
 * audio/video clips (e.g. a video and its separated voiceover on the same time
 * range) never write stacked double subtitles. Dedicated audio clips take
 * precedence over video clips when their intervals overlap.
 */
export function dedupeNonOverlappingSubtitleClips(
    candidates: Array<{ clip: TimelineClip; sourceKind: "audio" | "video" }>,
): TimelineClip[] {
    const ordered = [...candidates].sort((a, b) => {
        if (a.sourceKind !== b.sourceKind) return a.sourceKind === "audio" ? -1 : 1;
        if (a.clip.startMs !== b.clip.startMs) return a.clip.startMs - b.clip.startMs;
        return b.clip.durationMs - a.clip.durationMs;
    });
    const accepted: TimelineClip[] = [];
    for (const item of ordered) {
        const endMs = item.clip.startMs + item.clip.durationMs;
        if (accepted.some((existing) => clipsOverlapRange(existing, item.clip.startMs, endMs))) {
            continue;
        }
        accepted.push(item.clip);
    }
    return accepted.sort((a, b) => a.startMs - b.startMs);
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
    const [scopePreference, setScopePreference] = useState<AutoSubtitleScope | null>(null);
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
                    models: catalog.models.map((item) => ({ value: item.id, label: item.displayName || item.id, provider: item.provider })),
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
            setScopePreference(null);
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

    const selectedTargetsCount = useMemo(
        () => resolveTranscribableClips(draft, nodes, selectedClipIds, "selected").targets.length,
        [draft, nodes, selectedClipIds],
    );
    const audioTargetsCount = useMemo(
        () => resolveTranscribableClips(draft, nodes, selectedClipIds, "audio").targets.length,
        [draft, nodes, selectedClipIds],
    );
    const videoTargetsCount = useMemo(
        () => resolveTranscribableClips(draft, nodes, selectedClipIds, "video").targets.length,
        [draft, nodes, selectedClipIds],
    );
    const effectiveScope: AutoSubtitleScope = useMemo(() => {
        if (scopePreference === "selected" && selectedTargetsCount === 0) return "all_unmuted";
        if (scopePreference) return scopePreference;
        return selectedTargetsCount > 0 ? "selected" : "all_unmuted";
    }, [scopePreference, selectedTargetsCount]);

    const { targets, fromSelection } = useMemo(
        () => resolveTranscribableClips(draft, nodes, selectedClipIds, effectiveScope),
        [draft, nodes, selectedClipIds, effectiveScope],
    );
    const hasOverlappingTargets = useMemo(() => hasOverlappingTranscribableClips(targets), [targets]);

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
        if (!model && localWhisperConfigured === false) {
            setStatus("请先选择云端转写模型，或在设置中配置本地 Whisper 服务");
            return;
        }
        if (!targets.length) {
            setStatus("时间线上暂无可识别的音视频片段");
            return;
        }
        const clipSourceMap = new Map(targets.map((item) => [item.clip.id, item]));
        const uniqueSources: TranscribableTimelineClip[] = [];
        const seenSourceKeys = new Set<string>();
        let preSkippedSilentCount = 0;
        for (const item of targets) {
            if (seenSourceKeys.has(item.sourceKey)) continue;
            seenSourceKeys.add(item.sourceKey);
            if (item.knownSilent) {
                preSkippedSilentCount += 1;
                continue;
            }
            uniqueSources.push(item);
        }
        if (!uniqueSources.length) {
            setStatus("所选视频均不包含音轨，无法识别语音字幕");
            return;
        }
        const controller = new AbortController();
        controllerRef.current = controller;
        busyRef.current = true;
        setRunning(true);
        setStatus(`正在准备识别 ${uniqueSources.length} 段素材…`);
        const session = beginLocalExecutorSession(ownedProjectId, {
            controller,
            getLiveProjectId: () => projectRef.current.trim(),
        });

        try {
            const segmentsBySourceKey = new Map<string, SrtEntry[]>();
            let skippedSilentCount = preSkippedSilentCount;
            for (let i = 0; i < uniqueSources.length; i += 1) {
                const target = uniqueSources[i];
                if (controller.signal.aborted) break;
                let resourceId = target.resourceId;
                if (!resourceId) {
                    setStatus(`正在准备第 ${i + 1}/${uniqueSources.length} 段本地素材…`);
                    const node = nodes.find((item) => item.id === target.clip.nodeId);
                    const resolved = await ensureBackendMediaResourceId({
                        storageKey: target.clip.directMedia?.storageKey ?? node?.metadata?.storageKey,
                        content: target.clip.directMedia?.url ?? target.clip.directMedia?.content ?? target.clip.directMedia?.dataUrl ?? node?.metadata?.content,
                        kind: target.clip.kind === "audio" ? "audio" : "video",
                        fileName: target.clip.title || node?.title || undefined,
                        width: node?.metadata?.naturalWidth,
                        height: node?.metadata?.naturalHeight,
                        durationMs: target.clip.sourceDurationMs ?? node?.metadata?.durationMs,
                        signal: controller.signal,
                    });
                    resourceId = resolved.resourceId;
                }
                setStatus(`正在识别第 ${i + 1}/${uniqueSources.length} 段素材…`);
                try {
                    const { result } = await runOwnedTimelineTranscription({
                        session,
                        resourceId,
                        projectId: ownedProjectId,
                        model: model || undefined,
                        clientOperationId: nextLocalExecutorClientOperationId(null),
                        onTaskUpdate: (task) => {
                            if (mountedRef.current) {
                                setStatus(`第 ${i + 1}/${uniqueSources.length} 段：${task.stage || "正在转写…"}`);
                            }
                        },
                    });
                    const entries = (result.segments || [])
                        .filter((seg) => seg.text.trim() && seg.endMs > seg.startMs)
                        .map((seg, index) => ({ ...seg, index: index + 1 }));
                    segmentsBySourceKey.set(target.sourceKey, entries);
                } catch (clipError) {
                    if (isLocalExecutorSessionStop(clipError)) throw clipError;
                    if (isNoAudioStreamError(clipError)) {
                        skippedSilentCount += 1;
                        continue;
                    }
                    throw clipError;
                }
            }

            await attachLocalExecutorResult(session, () => {
                if (!mountedRef.current) return;
                // 基于最新时间线草稿投影，避免转写耗时期间移动/裁剪片段后字幕错位，且不依赖 React 19 异步 setState updater 副作用回传计数。
                const liveDraft = draftRef.current;
                const liveTargets = liveDraft.clips
                    .filter((clip) => {
                        const ref = clipSourceMap.get(clip.id);
                        return Boolean(ref && segmentsBySourceKey.has(ref.sourceKey));
                    })
                    .map((clip) => ({ clip, sourceKey: clipSourceMap.get(clip.id)!.sourceKey }));
                if (!liveTargets.length) {
                    if (segmentsBySourceKey.size === 0 && skippedSilentCount > 0) {
                        setStatus("所选视频均不包含音轨，无法识别语音字幕");
                    } else {
                        setStatus("原目标片段已从时间线移除，未写入字幕");
                    }
                    return;
                }
                const existingSubTrack = getSubtitleTracks(liveDraft.tracks)[0];
                const subTrackId = existingSubTrack?.id ?? DEFAULT_SUBTITLE_TRACK_ID;
                const stamp = Date.now();
                const candidateSubClips: Array<{ clip: TimelineClip; sourceKind: "audio" | "video" }> = [];
                liveTargets.forEach(({ clip, sourceKey }, clipIdx) => {
                    const entries = segmentsBySourceKey.get(sourceKey) || [];
                    const sourceKind: "audio" | "video" = clip.kind === "audio" ? "audio" : "video";
                    for (const subClip of projectEntriesToTimelineClip(entries, clip, subTrackId, `sub-asr-${stamp}-${clipIdx}`)) {
                        candidateSubClips.push({ clip: subClip, sourceKind });
                    }
                });
                const newSubClips = dedupeNonOverlappingSubtitleClips(candidateSubClips);
                if (!newSubClips.length) {
                    setStatus(
                        skippedSilentCount > 0
                            ? `未识别到有效语音台词（已跳过 ${skippedSilentCount} 段无音轨视频）`
                            : "未识别到有效语音台词",
                    );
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
                        if (ranges?.some((range) => clipsOverlapRange(clip, range.startMs, range.endMs))) return false;
                        if (clip.trackId === resolvedTrackId && newSubClips.some((sub) => clipsOverlapRange(clip, sub.startMs, sub.startMs + sub.durationMs))) {
                            return false;
                        }
                        return true;
                    });
                    const positioned = newSubClips.map((clip) => ({ ...clip, trackId: resolvedTrackId }));
                    return {
                        ...current,
                        tracks: nextTracks,
                        clips: [...kept, ...positioned],
                    };
                });
                onMarkSubtitleNodesAuthored(Array.from(liveRangesByNode.keys()));
                const silentSuffix = skippedSilentCount > 0 ? `（已跳过 ${skippedSilentCount} 段无音轨视频）` : "";
                setStatus(`已自动生成 ${newSubClips.length} 条字幕${silentSuffix}，可在下方切换样式或用 ⌘/Ctrl+Z 撤销`);
                onDone?.(newSubClips.length);
            });
        } catch (error) {
            if (mountedRef.current && !isLocalExecutorSessionStop(error)) {
                setStatus(isNoAudioStreamError(error) ? "所选视频不含音轨，无法识别语音字幕" : (error instanceof Error ? error.message : "自动识别字幕失败"));
            }
        } finally {
            busyRef.current = false;
            controllerRef.current = null;
            if (mountedRef.current) setRunning(false);
        }
    }, [commitDraft, localWhisperConfigured, model, nodes, onDone, onMarkSubtitleNodesAuthored, targets]);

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
        scope: effectiveScope,
        setScope: setScopePreference,
        hasSelectedTargets: selectedTargetsCount > 0,
        hasAudioTargets: audioTargetsCount > 0,
        hasVideoTargets: videoTargetsCount > 0,
        hasOverlappingTargets,
        run,
        cancel,
    };
}
