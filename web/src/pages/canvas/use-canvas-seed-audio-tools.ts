import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { nanoid } from "nanoid";

import type { AudioStemSeparationSubmitOptions } from "@/components/canvas/canvas-audio-stem-separation-dialog";
import type { VideoDubbingSubmitOptions } from "@/components/canvas/canvas-video-dubbing-dialog";
import type { VideoTranslationSubmitOptions } from "@/components/canvas/canvas-video-translation-dialog";
import { registerVideoAudioReferenceExtractor } from "@/components/canvas/canvas-node-generation-hydrate";
import { audioMimeType } from "@/lib/audio-generation";
import { clearInPlaceMediaOutputMetadata } from "@/lib/canvas/canvas-project-generation";
import { mediaResultMetadata } from "@/lib/canvas/canvas-node-semantics";
import { isCanvasNodeGenerating } from "@/lib/canvas/canvas-node-task-state";
import { extractReferenceAudioFromVideoForTool } from "@/lib/canvas/extract-video-audio";

registerVideoAudioReferenceExtractor(extractReferenceAudioFromVideoForTool);
import { generationErrorMessage } from "@/lib/generation-error";
import { formatSeedAudioStemLabel, translationLanguageLabel } from "@/lib/seed-audio-tools";
import { parseSubtitleText } from "@/lib/timeline/srt-parser";
import { runBackendGenerationTask } from "@/services/api/generation-task";
import { resourceFileUrl, resourceIdFromStorageKey, resourceStorageKey } from "@/services/api/resources";
import type { GenerationTask } from "@/services/api/task-center";
import { bindBackendCanvasGenerationResult } from "@/services/canvas-generation-consumer";
import { syncLocalCanvasSnapshot } from "@/services/local-workspace-sync";
import { flushCanvasStorePersistence, useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { useAssetStore } from "@/stores/use-asset-store";
import { useConfigStore } from "@/stores/use-config-store";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData } from "@/types/canvas";
import type { ReferenceAudio, ReferenceVideo } from "@/types/media";
import {
    applyReuseLoadingMetadata,
    audioReferenceFromNode,
    DERIVED_AUDIO_CARD_SIZE,
    mapCanvasNodeById,
    nextDerivedNodePosition,
    videoReferenceFromNode,
} from "./canvas-seed-audio-helpers";

type UseCanvasSeedAudioToolsOptions = {
    projectId: string;
    projectIdRef: { current: string };
    nodesRef: { current: CanvasNodeData[] };
    connectionsRef: { current: CanvasConnection[] };
    setNodes: Dispatch<SetStateAction<CanvasNodeData[]>>;
    setConnections: Dispatch<SetStateAction<CanvasConnection[]>>;
    startGenerationRequest: (targetNodeId: string, originNodeId: string, runningId?: string, controller?: AbortController) => AbortController;
    finishGenerationRequest: (targetNodeId: string, controller: AbortController) => void;
    bindGenerationTask: (targetNodeId: string, task: GenerationTask) => void;
    persistMediaNodes: (nodes: CanvasNodeData[], connections?: CanvasConnection[], options?: { signal?: AbortSignal }) => Promise<Map<string, string>>;
    message: { success: (text: string) => void; warning: (text: string) => void; error: (text: string) => void };
};

export function useCanvasSeedAudioTools({
    projectId,
    projectIdRef,
    nodesRef,
    connectionsRef,
    setNodes,
    setConnections,
    startGenerationRequest,
    finishGenerationRequest,
    bindGenerationTask,
    persistMediaNodes,
    message,
}: UseCanvasSeedAudioToolsOptions) {
    const [stemSeparationNodeId, setStemSeparationNodeId] = useState<string | null>(null);
    const [videoDubbingNodeId, setVideoDubbingNodeId] = useState<string | null>(null);
    const [videoTranslationNodeId, setVideoTranslationNodeId] = useState<string | null>(null);
    const inFlightOriginIdsRef = useRef<Set<string>>(new Set());

    useEffect(() => {
        setStemSeparationNodeId(null);
        setVideoDubbingNodeId(null);
        setVideoTranslationNodeId(null);
        inFlightOriginIdsRef.current.clear();
    }, [projectId]);

    const clearDeletedSeedAudioNodes = useCallback((removedIds: Set<string>) => {
        const clear = (current: string | null) => (current && removedIds.has(current) ? null : current);
        setStemSeparationNodeId(clear);
        setVideoDubbingNodeId(clear);
        setVideoTranslationNodeId(clear);
    }, []);

    const persistCanvasSnapshot = useCallback(async () => {
        useCanvasStore.getState().updateProject(projectId, {
            nodes: nodesRef.current,
            connections: connectionsRef.current,
        });
        await flushCanvasStorePersistence();
        await syncLocalCanvasSnapshot(projectId, {
            nodes: nodesRef.current,
            connections: connectionsRef.current,
        }).catch(() => undefined);
    }, [connectionsRef, nodesRef, projectId]);

    const appendPendingTarget = useCallback(async (node: CanvasNodeData, conn?: CanvasConnection) => {
        nodesRef.current = [...nodesRef.current, node];
        if (conn) connectionsRef.current = [...connectionsRef.current, conn];
        setNodes(nodesRef.current);
        if (conn) setConnections(connectionsRef.current);
        await persistCanvasSnapshot();
    }, [connectionsRef, nodesRef, persistCanvasSnapshot, setConnections, setNodes]);

    const markTargetFailure = useCallback(async (nodeId: string, titleOverride: string | undefined, error: unknown, latestTask: GenerationTask | null) => {
        const msg = generationErrorMessage(error);
        const applyError = (items: CanvasNodeData[]) =>
            items.map((item) =>
                item.id === nodeId
                    ? {
                          ...item,
                          ...(titleOverride ? { title: titleOverride } : {}),
                          metadata: {
                              ...item.metadata,
                              status: "error" as const,
                              errorDetails: msg,
                              generationSubmissionState: undefined,
                              ...(latestTask?.id ? { taskId: latestTask.id } : {}),
                              ...(latestTask?.status ? { taskStatus: latestTask.status } : {}),
                              ...(latestTask?.outcome ? { taskOutcome: latestTask.outcome } : {}),
                          },
                      }
                    : item,
            );
        nodesRef.current = applyError(nodesRef.current);
        setNodes(applyError);
        await persistCanvasSnapshot();
        message.error(msg);
    }, [message, nodesRef, persistCanvasSnapshot, setNodes]);

    const submitAudioStemSeparation = useCallback(async (
        sourceNode: CanvasNodeData,
        options: AudioStemSeparationSubmitOptions,
        extra?: {
            reuseTargetNodeId?: string;
            sourceAudioOverride?: ReferenceAudio;
            sourceVideoOverride?: ReferenceVideo;
            persistedBaseModel?: string;
        },
    ) => {
        const baseConfig = useConfigStore.getState().config;
        const spec = DERIVED_AUDIO_CARD_SIZE;
        const reuseTargetId = extra?.reuseTargetNodeId;
        if (reuseTargetId) {
            if (inFlightOriginIdsRef.current.has(reuseTargetId)) return;
            const currentOrigin = nodesRef.current.find((item) => item.id === reuseTargetId);
            if (isCanvasNodeGenerating(currentOrigin)) return;
            inFlightOriginIdsRef.current.add(reuseTargetId);
        }
        const reuseNode = reuseTargetId
            ? nodesRef.current.find((item) => item.id === reuseTargetId && item.type === CanvasNodeType.Audio)
            : undefined;
        const previousReuseSnapshot = reuseNode
            ? { title: reuseNode.title, metadata: { ...reuseNode.metadata } }
            : undefined;
        const placeholderId = reuseNode?.id || nanoid();
        const hasRealSourceNode = !extra?.sourceAudioOverride && !extra?.sourceVideoOverride && sourceNode.id !== placeholderId;
        const isVideoSource = sourceNode.type === CanvasNodeType.Video || Boolean(extra?.sourceVideoOverride);
        const sourceLabel = sourceNode.title || (isVideoSource ? "视频" : "音频");
        const initialTitle = isVideoSource ? `${sourceLabel} · 提取音轨中` : `${sourceLabel} · 分轨中`;
        const persistedModel = extra?.persistedBaseModel || (reuseNode?.metadata?.model || options.modelOption);
        const clientOperationId = nanoid();
        let locked = Boolean(reuseTargetId);
        let clearedPreviousOutput = false;
        try {
            if (reuseNode) {
                clearedPreviousOutput = !isVideoSource;
                const updateReuse = (items: CanvasNodeData[]) =>
                    mapCanvasNodeById(items, placeholderId, (item) => ({
                        ...item,
                        title: initialTitle,
                        metadata: applyReuseLoadingMetadata(item.metadata, {
                            clearPreviousOutput: clearedPreviousOutput,
                            clientOperationId,
                            model: persistedModel,
                            extra: {
                                ...(hasRealSourceNode
                                    ? { seedAudioToolOperation: "stem_separation" as const, generatedFromNodeId: sourceNode.id }
                                    : { seedAudioToolOperation: undefined, generatedFromNodeId: undefined }),
                                prompt: options.prompt,
                                audioFormat: options.outputFormat,
                                audioSampleRate: options.sampleRate,
                            },
                        }),
                    }));
                nodesRef.current = updateReuse(nodesRef.current);
                setNodes(updateReuse);
                await persistCanvasSnapshot();
            } else {
                const placeholderNode: CanvasNodeData = {
                    id: placeholderId,
                    type: CanvasNodeType.Audio,
                    title: initialTitle,
                    position: nextDerivedNodePosition(nodesRef.current, sourceNode, spec.width, spec.height),
                    width: spec.width,
                    height: spec.height,
                    metadata: mediaResultMetadata("derived", {
                        status: "loading",
                        generationSubmissionState: "submitting",
                        taskClientOperationId: clientOperationId,
                        ...(hasRealSourceNode
                            ? { seedAudioToolOperation: "stem_separation" as const, generatedFromNodeId: sourceNode.id }
                            : {}),
                        model: extra?.persistedBaseModel || options.modelOption,
                        prompt: options.prompt,
                        audioFormat: options.outputFormat,
                        audioSampleRate: options.sampleRate,
                    }),
                };
                const placeholderConn = hasRealSourceNode
                    ? { id: nanoid(), fromNodeId: sourceNode.id, toNodeId: placeholderId }
                    : undefined;
                await appendPendingTarget(placeholderNode, placeholderConn);
            }
        } catch (error) {
            if (locked && reuseTargetId) {
                inFlightOriginIdsRef.current.delete(reuseTargetId);
                locked = false;
            }
            throw error;
        }

        const runningOriginId = reuseNode ? placeholderId : sourceNode.id;
        const controller = startGenerationRequest(placeholderId, runningOriginId, runningOriginId, new AbortController());
        const resetReuseIdle = () => {
            if (!reuseNode || projectIdRef.current !== projectId) return;
            const reset = (items: CanvasNodeData[]) =>
                mapCanvasNodeById(items, placeholderId, (item) =>
                    previousReuseSnapshot && !clearedPreviousOutput
                        ? { ...item, title: previousReuseSnapshot.title, metadata: { ...previousReuseSnapshot.metadata } }
                        : { ...item, metadata: { ...item.metadata, status: "idle" as const, generationSubmissionState: undefined, taskClientOperationId: undefined } },
                );
            nodesRef.current = reset(nodesRef.current);
            setNodes(reset);
            void persistCanvasSnapshot();
        };
        void (async () => {
        const taskRef: { current: GenerationTask | null } = { current: null };
        try {
            let stemSourceAudio: ReferenceAudio;
            if (extra?.sourceAudioOverride) {
                stemSourceAudio = extra.sourceAudioOverride;
            } else if (isVideoSource) {
                stemSourceAudio = await extractReferenceAudioFromVideoForTool({
                    sourceNode: sourceNode.type === CanvasNodeType.Video ? sourceNode : undefined,
                    videoRef: extra?.sourceVideoOverride,
                    projectId,
                    clientOperationId,
                    signal: controller.signal,
                });
                if (controller.signal.aborted || projectIdRef.current !== projectId) {
                    resetReuseIdle();
                    return;
                }
                clearedPreviousOutput = Boolean(reuseNode);
                const updateStage = (items: CanvasNodeData[]) =>
                    mapCanvasNodeById(items, placeholderId, (item) => ({
                        ...item,
                        title: `${sourceLabel} · 分轨中`,
                        metadata: reuseNode
                            ? applyReuseLoadingMetadata(item.metadata, {
                                  clearPreviousOutput: true,
                                  clientOperationId,
                                  model: persistedModel,
                                  extra: {
                                      ...(hasRealSourceNode
                                          ? { seedAudioToolOperation: "stem_separation" as const, generatedFromNodeId: sourceNode.id }
                                          : { seedAudioToolOperation: undefined, generatedFromNodeId: undefined }),
                                      prompt: options.prompt,
                                      audioFormat: options.outputFormat,
                                      audioSampleRate: options.sampleRate,
                                  },
                              })
                            : item.metadata,
                    }));
                nodesRef.current = updateStage(nodesRef.current);
                setNodes(updateStage);
                if (reuseNode) await persistCanvasSnapshot();
            } else {
                stemSourceAudio = audioReferenceFromNode(sourceNode);
            }
            const parsed = await runBackendGenerationTask({
                projectId,
                mode: "audio",
                prompt: options.prompt,
                clientOperationId,
                config: {
                    ...baseConfig,
                    model: options.modelOption,
                    audioModel: options.modelOption,
                    audioFormat: options.outputFormat,
                    audioSampleRate: options.sampleRate,
                    audioInstructions: "",
                },
                referenceAudios: [stemSourceAudio],
                signal: controller.signal,
                metadata: {
                    source: "canvas",
                    nodeId: placeholderId,
                    sourceNodeId: sourceNode.id,
                    audioOperation: "stem_separation",
                    audioSampleRate: options.sampleRate,
                },
                onTaskUpdate: (task) => {
                    taskRef.current = task;
                    if (!controller.signal.aborted && projectIdRef.current === projectId) {
                        bindGenerationTask(placeholderId, task);
                    }
                },
            });
            const latestTask = taskRef.current;
            if (controller.signal.aborted || projectIdRef.current !== projectId || !latestTask) {
                resetReuseIdle();
                return;
            }
            const stems = (parsed.audios?.length ? parsed.audios : parsed.audio ? [parsed.audio] : []).filter(Boolean);
            if (!stems.length) {
                throw new Error("分轨任务未返回音轨结果");
            }
            // Bind output 0 through canonical backend task-bind so task_effects settles cleanly.
            await bindBackendCanvasGenerationResult({
                canvasId: projectId,
                nodeId: placeholderId,
                task: latestTask,
                outputIndex: 0,
                signal: controller.signal,
                isCurrent: () => !controller.signal.aborted && projectIdRef.current === projectId,
                nodesRef,
                setNodes,
            });
            const firstStem = stems[0];
            const firstDurationMs = typeof firstStem.durationMs === "number" ? firstStem.durationMs : typeof firstStem.duration === "number" ? Math.round(firstStem.duration * 1000) : undefined;
            const updatePrimary = (items: CanvasNodeData[]) =>
                items.map((item) =>
                    item.id === placeholderId
                        ? {
                              ...item,
                              title: formatSeedAudioStemLabel(firstStem.stem_type, firstStem.description, 0),
                              metadata: {
                                  ...item.metadata,
                                  model: persistedModel,
                                  prompt: firstStem.description || options.prompt,
                                  ...(firstDurationMs ? { durationMs: firstDurationMs } : {}),
                                  mimeType: firstStem.mimeType || item.metadata?.mimeType || audioMimeType(options.outputFormat),
                              },
                          }
                        : item,
                );
            nodesRef.current = updatePrimary(nodesRef.current);
            setNodes(updatePrimary);

            const extraStemNodes: CanvasNodeData[] = [];
            const extraStemConns: CanvasConnection[] = [];
            const boundPrimaryNode = nodesRef.current.find((item) => item.id === placeholderId);
            const fallbackStemDurationMs = boundPrimaryNode?.metadata?.durationMs ?? stemSourceAudio.durationMs ?? sourceNode.metadata?.durationMs;
            const currentAssets = useAssetStore.getState().assets;
            for (let idx = 1; idx < stems.length; idx++) {
                const stem = stems[idx];
                const matchingOutput = latestTask.outputs?.find((o) => (o.outputIndex ?? 0) === idx);
                const hydratedAsset = matchingOutput?.materializedAssetId
                    ? currentAssets.find((asset) => asset.id === matchingOutput.materializedAssetId && asset.kind === "audio")
                    : undefined;
                const hydratedAudioData = hydratedAsset?.kind === "audio" ? hydratedAsset.data : undefined;
                const storageKey = stem.storageKey || (matchingOutput?.resourceId ? resourceStorageKey(matchingOutput.resourceId) : "");
                const resourceId = resourceIdFromStorageKey(storageKey);
                const contentUrl = resourceId ? resourceFileUrl(resourceId) : stem.url || stem.dataUrl || "";
                const nodeId = nanoid();
                const durationMs =
                    (typeof stem.durationMs === "number" && stem.durationMs > 0 ? stem.durationMs : undefined) ??
                    (typeof stem.duration === "number" && stem.duration > 0 ? Math.round(stem.duration * 1000) : undefined) ??
                    hydratedAudioData?.durationMs ??
                    fallbackStemDurationMs;
                const position = nextDerivedNodePosition(
                    [...nodesRef.current, ...extraStemNodes],
                    sourceNode,
                    spec.width,
                    spec.height,
                );
                extraStemNodes.push({
                    id: nodeId,
                    type: CanvasNodeType.Audio,
                    title: formatSeedAudioStemLabel(stem.stem_type, stem.description, idx),
                    position,
                    width: spec.width,
                    height: spec.height,
                    metadata: mediaResultMetadata("derived", {
                        status: "success",
                        content: contentUrl,
                        storageKey: storageKey || undefined,
                        assetId: matchingOutput?.materializedAssetId || undefined,
                        bytes: hydratedAudioData?.bytes,
                        mimeType: stem.mimeType || hydratedAudioData?.mimeType || audioMimeType(options.outputFormat),
                        durationMs,
                        model: extra?.persistedBaseModel || options.modelOption,
                        prompt: stem.description || options.prompt,
                        audioFormat: options.outputFormat,
                        audioSampleRate: options.sampleRate,
                        taskId: latestTask.id,
                        taskOutputIndex: idx,
                        ...(hasRealSourceNode
                            ? { seedAudioToolOperation: "stem_separation" as const, generatedFromNodeId: sourceNode.id }
                            : {}),
                    }),
                });
                if (hasRealSourceNode) {
                    extraStemConns.push({ id: nanoid(), fromNodeId: sourceNode.id, toNodeId: nodeId });
                }
            }
            if (extraStemNodes.length > 0) {
                nodesRef.current = [...nodesRef.current, ...extraStemNodes];
                connectionsRef.current = [...connectionsRef.current, ...extraStemConns];
                setNodes(nodesRef.current);
                setConnections(connectionsRef.current);
                await persistMediaNodes(extraStemNodes, extraStemConns, { signal: controller.signal });
            }
            await persistCanvasSnapshot();
            message.success(`音频分轨完成，已生成 ${stems.length} 条独立音轨`);
        } catch (error) {
            if (controller.signal.aborted) {
                resetReuseIdle();
                return;
            }
            await markTargetFailure(placeholderId, `${sourceLabel} · 分轨失败`, error, taskRef.current);
        } finally {
            finishGenerationRequest(placeholderId, controller);
            if (locked && reuseTargetId) {
                inFlightOriginIdsRef.current.delete(reuseTargetId);
            }
        }
        })();
    }, [appendPendingTarget, bindGenerationTask, connectionsRef, finishGenerationRequest, markTargetFailure, message, nodesRef, persistCanvasSnapshot, persistMediaNodes, projectId, projectIdRef, setConnections, setNodes, startGenerationRequest]);

    const submitVideoDubbing = useCallback(async (sourceNode: CanvasNodeData, options: VideoDubbingSubmitOptions) => {
        const baseConfig = useConfigStore.getState().config;
        const spec = DERIVED_AUDIO_CARD_SIZE;
        const targetId = nanoid();
        const clientOperationId = nanoid();
        const targetNode: CanvasNodeData = {
            id: targetId,
            type: CanvasNodeType.Audio,
            title: `${sourceNode.title || "视频"} · 配音`,
            position: nextDerivedNodePosition(nodesRef.current, sourceNode, spec.width, spec.height),
            width: spec.width,
            height: spec.height,
            metadata: mediaResultMetadata("derived", {
                status: "loading",
                generationSubmissionState: "submitting",
                taskClientOperationId: clientOperationId,
                seedAudioToolOperation: "video_dubbing",
                model: options.modelOption,
                prompt: options.prompt,
                audioFormat: options.outputFormat,
                audioSampleRate: options.sampleRate,
                audioSpeed: options.speed,
                audioPitch: options.pitch,
                audioVolume: options.volume,
                generatedFromNodeId: sourceNode.id,
            }),
        };
        const conn: CanvasConnection = { id: nanoid(), fromNodeId: sourceNode.id, toNodeId: targetId };
        await appendPendingTarget(targetNode, conn);

        const refAudios = options.referenceAudioNodeIds
            .map((id) => nodesRef.current.find((n) => n.id === id))
            .filter((n): n is CanvasNodeData => Boolean(n && n.type === CanvasNodeType.Audio))
            .map((n) => audioReferenceFromNode(n));

        const controller = startGenerationRequest(targetId, sourceNode.id, sourceNode.id, new AbortController());
        void (async () => {
        const taskRef: { current: GenerationTask | null } = { current: null };
        try {
            await runBackendGenerationTask({
                projectId,
                mode: "audio",
                prompt: options.prompt,
                clientOperationId,
                config: {
                    ...baseConfig,
                    model: options.modelOption,
                    audioModel: options.modelOption,
                    audioFormat: options.outputFormat,
                    audioSampleRate: options.sampleRate,
                    audioSpeed: options.speed,
                    audioPitch: options.pitch,
                    audioVolume: options.volume,
                    audioInstructions: "",
                },
                referenceVideos: [videoReferenceFromNode(sourceNode)],
                referenceAudios: refAudios,
                signal: controller.signal,
                metadata: {
                    source: "canvas",
                    nodeId: targetId,
                    sourceNodeId: sourceNode.id,
                    audioOperation: "video_dubbing",
                    audioSampleRate: options.sampleRate,
                },
                onTaskUpdate: (task) => {
                    taskRef.current = task;
                    if (!controller.signal.aborted && projectIdRef.current === projectId) {
                        bindGenerationTask(targetId, task);
                    }
                },
            });
            const latestTask = taskRef.current;
            if (controller.signal.aborted || projectIdRef.current !== projectId || !latestTask) return;
            await bindBackendCanvasGenerationResult({
                canvasId: projectId,
                nodeId: targetId,
                task: latestTask,
                outputIndex: 0,
                signal: controller.signal,
                isCurrent: () => !controller.signal.aborted && projectIdRef.current === projectId,
                nodesRef,
                setNodes,
            });
            await persistCanvasSnapshot();
            message.success("视频配音完成");
        } catch (error) {
            if (controller.signal.aborted) return;
            await markTargetFailure(targetId, undefined, error, taskRef.current);
        } finally {
            finishGenerationRequest(targetId, controller);
        }
        })();
    }, [appendPendingTarget, bindGenerationTask, finishGenerationRequest, markTargetFailure, message, nodesRef, persistCanvasSnapshot, projectId, projectIdRef, setNodes, startGenerationRequest]);

    const submitVideoTranslation = useCallback(async (
        sourceNode: CanvasNodeData,
        options: VideoTranslationSubmitOptions,
        extra?: { companionAudioTargetNodeId?: string; sourceVideoOverride?: ReferenceVideo; persistedBaseModel?: string },
    ) => {
        const baseConfig = useConfigStore.getState().config;
        const langLabel = options.targetLanguageLabel || translationLanguageLabel(options.targetLanguage);
        const targetId = nanoid();
        const clientOperationId = nanoid();
        const companionTargetId = extra?.companionAudioTargetNodeId;
        if (companionTargetId) {
            if (inFlightOriginIdsRef.current.has(companionTargetId)) return;
            const currentOrigin = nodesRef.current.find((item) => item.id === companionTargetId);
            if (isCanvasNodeGenerating(currentOrigin)) return;
            inFlightOriginIdsRef.current.add(companionTargetId);
        }
        const companionOrigin = companionTargetId
            ? nodesRef.current.find((item) => item.id === companionTargetId && item.type === CanvasNodeType.Audio)
            : undefined;
        const persistedModel = extra?.persistedBaseModel || companionOrigin?.metadata?.model || options.modelOption;
        const hasDistinctVideoSource = !extra?.sourceVideoOverride && sourceNode.type === CanvasNodeType.Video && sourceNode.id !== companionTargetId;
        const anchorNode = companionOrigin || sourceNode;
        const videoWidth = sourceNode.type === CanvasNodeType.Video ? sourceNode.width : 360;
        const videoHeight = sourceNode.type === CanvasNodeType.Video ? sourceNode.height : 220;
        const targetNode: CanvasNodeData = {
            id: targetId,
            type: CanvasNodeType.Video,
            title: `${sourceNode.title || "视频"} · ${langLabel}`,
            position: nextDerivedNodePosition(nodesRef.current, anchorNode, videoWidth, videoHeight),
            width: videoWidth,
            height: videoHeight,
            metadata: mediaResultMetadata("derived", {
                status: "loading",
                generationSubmissionState: "submitting",
                taskClientOperationId: clientOperationId,
                ...(hasDistinctVideoSource
                    ? { seedAudioToolOperation: "video_translation" as const, generatedFromNodeId: sourceNode.id }
                    : {}),
                model: options.modelOption,
                naturalWidth: sourceNode.metadata?.naturalWidth,
                naturalHeight: sourceNode.metadata?.naturalHeight,
            }),
        };
        const conn = hasDistinctVideoSource ? { id: nanoid(), fromNodeId: sourceNode.id, toNodeId: targetId } : undefined;
        let locked = Boolean(companionTargetId);
        try {
            if (companionOrigin) {
                const markCompanionLoading = (items: CanvasNodeData[]) =>
                    mapCanvasNodeById(items, companionOrigin.id, (item) => ({
                        ...item,
                        metadata: applyReuseLoadingMetadata(item.metadata, {
                            clearPreviousOutput: false,
                            clientOperationId,
                            model: persistedModel,
                        }),
                    }));
                nodesRef.current = markCompanionLoading(nodesRef.current);
                setNodes(markCompanionLoading);
            }
            await appendPendingTarget(targetNode, conn);
        } catch (error) {
            if (locked && companionTargetId) {
                inFlightOriginIdsRef.current.delete(companionTargetId);
                locked = false;
            }
            throw error;
        }

        const runningOriginId = companionOrigin ? companionOrigin.id : sourceNode.id;
        const controller = startGenerationRequest(targetId, runningOriginId, runningOriginId, new AbortController());
        if (companionOrigin) {
            startGenerationRequest(companionOrigin.id, runningOriginId, runningOriginId, controller);
        }
        const settleCompanionIdle = (status: "idle" | "error", errorDetails?: string, persist = false) => {
            if (!companionOrigin) return;
            const updateCompanion = (items: CanvasNodeData[]) =>
                mapCanvasNodeById(items, companionOrigin.id, (item) => ({
                    ...item,
                    metadata: {
                        ...item.metadata,
                        status,
                        generationSubmissionState: undefined,
                        taskClientOperationId: undefined,
                        ...(errorDetails !== undefined ? { errorDetails } : {}),
                    },
                }));
            nodesRef.current = updateCompanion(nodesRef.current);
            setNodes(updateCompanion);
            if (persist) void persistCanvasSnapshot();
        };
        void (async () => {
        const taskRef: { current: GenerationTask | null } = { current: null };
        try {
            const parsed = await runBackendGenerationTask({
                projectId,
                mode: "video",
                prompt: "",
                clientOperationId,
                config: {
                    ...baseConfig,
                    model: options.modelOption,
                    videoModel: options.modelOption,
                    audioFormat: options.outputFormat,
                    audioSampleRate: options.sampleRate,
                },
                referenceVideos: [extra?.sourceVideoOverride ?? videoReferenceFromNode(sourceNode)],
                signal: controller.signal,
                metadata: {
                    source: "canvas",
                    nodeId: targetId,
                    sourceNodeId: sourceNode.id,
                    videoOperation: "video_translation",
                    targetLanguage: options.targetLanguage,
                    dialogueEnhancement: options.dialogueEnhancement,
                    glossaries: options.glossaries,
                    subtitleText: options.subtitleText,
                    audioFormat: options.outputFormat,
                    audioSampleRate: options.sampleRate,
                },
                onTaskUpdate: (task) => {
                    taskRef.current = task;
                    if (!controller.signal.aborted && projectIdRef.current === projectId) {
                        bindGenerationTask(targetId, task);
                    }
                },
            });
            const latestTask = taskRef.current;
            if (controller.signal.aborted || projectIdRef.current !== projectId || !latestTask) {
                if (companionOrigin && projectIdRef.current === projectId) {
                    settleCompanionIdle("idle", undefined, true);
                }
                return;
            }
            await bindBackendCanvasGenerationResult({
                canvasId: projectId,
                nodeId: targetId,
                task: latestTask,
                outputIndex: 0,
                signal: controller.signal,
                isCurrent: () => !controller.signal.aborted && projectIdRef.current === projectId,
                nodesRef,
                setNodes,
            });
            const subtitleText =
                parsed.metadata?.subtitles?.translated_text ||
                parsed.metadata?.subtitles?.translatedText ||
                parsed.metadata?.subtitles?.origin_text ||
                parsed.metadata?.subtitles?.originText ||
                "";
            const subtitleEntries = subtitleText ? parseSubtitleText(subtitleText) : [];
            if (subtitleEntries.length > 0) {
                const updatedAt = new Date().toISOString();
                const applySubtitles = (items: CanvasNodeData[]) =>
                    items.map((item) =>
                        item.id === targetId
                            ? {
                                  ...item,
                                  metadata: {
                                      ...item.metadata,
                                      subtitleEntries,
                                      subtitleUpdatedAt: updatedAt,
                                  },
                              }
                            : item,
                    );
                nodesRef.current = applySubtitles(nodesRef.current);
                setNodes(applySubtitles);
            }
            const companionAudio = parsed.audio;
            const audioOutput = latestTask.outputs?.find((o) => o.mediaType === "audio");
            const audioStorageKey = companionAudio?.storageKey || (audioOutput?.resourceId ? resourceStorageKey(audioOutput.resourceId) : "");
            if (audioStorageKey || companionAudio?.url) {
                const audioSpec = DERIVED_AUDIO_CARD_SIZE;
                const audioResId = resourceIdFromStorageKey(audioStorageKey);
                const audioNodeId = nanoid();
                const hydratedAudioAsset = audioOutput?.materializedAssetId
                    ? useAssetStore.getState().assets.find((asset) => asset.id === audioOutput.materializedAssetId && asset.kind === "audio")
                    : undefined;
                const hydratedAudioData = hydratedAudioAsset?.kind === "audio" ? hydratedAudioAsset.data : undefined;
                const boundTargetNode = nodesRef.current.find((item) => item.id === targetId);
                const audioDurationMs =
                    (typeof companionAudio?.duration === "number" && companionAudio.duration > 0 ? Math.round(companionAudio.duration * 1000) : undefined) ??
                    (typeof companionAudio?.durationMs === "number" && companionAudio.durationMs > 0 ? companionAudio.durationMs : undefined) ??
                    hydratedAudioData?.durationMs ??
                    boundTargetNode?.metadata?.durationMs;
                const reuseCompanionNode = companionTargetId
                    ? nodesRef.current.find((item) => item.id === companionTargetId && item.type === CanvasNodeType.Audio)
                    : undefined;
                const companionMetadata = mediaResultMetadata("derived", {
                    status: "success",
                    generationSubmissionState: undefined,
                    content: audioResId ? resourceFileUrl(audioResId) : companionAudio?.url || "",
                    storageKey: audioStorageKey || undefined,
                    assetId: audioOutput?.materializedAssetId || undefined,
                    bytes: hydratedAudioData?.bytes,
                    mimeType: companionAudio?.mimeType || hydratedAudioData?.mimeType || audioMimeType(options.outputFormat),
                    durationMs: audioDurationMs,
                    model: reuseCompanionNode ? persistedModel : options.modelOption,
                    taskId: latestTask.id,
                    taskOutputIndex: audioOutput?.outputIndex ?? 1,
                    ...(hasDistinctVideoSource
                        ? { seedAudioToolOperation: "video_translation" as const, generatedFromNodeId: sourceNode.id }
                        : { seedAudioToolOperation: undefined, generatedFromNodeId: undefined }),
                });
                if (reuseCompanionNode) {
                    const updatedCompanion: CanvasNodeData = {
                        ...reuseCompanionNode,
                        title: `${sourceNode.title || "视频"} · ${langLabel} 配音轨`,
                        metadata: {
                            ...clearInPlaceMediaOutputMetadata(reuseCompanionNode.metadata),
                            ...companionMetadata,
                        },
                    };
                    nodesRef.current = mapCanvasNodeById(nodesRef.current, updatedCompanion.id, () => updatedCompanion);
                    setNodes(nodesRef.current);
                    await persistMediaNodes([updatedCompanion], [], { signal: controller.signal });
                } else {
                    const audioNode: CanvasNodeData = {
                        id: audioNodeId,
                        type: CanvasNodeType.Audio,
                        title: `${sourceNode.title || "视频"} · ${langLabel} 配音轨`,
                        position: nextDerivedNodePosition(nodesRef.current, sourceNode, audioSpec.width, audioSpec.height, 36),
                        width: audioSpec.width,
                        height: audioSpec.height,
                        metadata: companionMetadata,
                    };
                    const audioConns: CanvasConnection[] = hasDistinctVideoSource
                        ? [{ id: nanoid(), fromNodeId: sourceNode.id, toNodeId: audioNodeId }]
                        : [];
                    nodesRef.current = [...nodesRef.current, audioNode];
                    if (audioConns.length) connectionsRef.current = [...connectionsRef.current, ...audioConns];
                    setNodes(nodesRef.current);
                    if (audioConns.length) setConnections(connectionsRef.current);
                    await persistMediaNodes([audioNode], audioConns, { signal: controller.signal });
                }
            } else if (companionOrigin) {
                settleCompanionIdle("idle");
            }
            await persistCanvasSnapshot();
            message.success(`视频翻译配音（${langLabel}）已完成`);
        } catch (error) {
            if (controller.signal.aborted) {
                if (projectIdRef.current === projectId) {
                    settleCompanionIdle("idle", undefined, true);
                }
                return;
            }
            settleCompanionIdle("error", generationErrorMessage(error));
            await markTargetFailure(targetId, undefined, error, taskRef.current);
        } finally {
            finishGenerationRequest(targetId, controller);
            if (companionOrigin) {
                finishGenerationRequest(companionOrigin.id, controller);
            }
            if (locked && companionTargetId) {
                inFlightOriginIdsRef.current.delete(companionTargetId);
            }
        }
        })();
    }, [appendPendingTarget, bindGenerationTask, connectionsRef, finishGenerationRequest, markTargetFailure, message, nodesRef, persistCanvasSnapshot, persistMediaNodes, projectId, projectIdRef, setConnections, setNodes, startGenerationRequest]);

    return {
        stemSeparationNodeId,
        setStemSeparationNodeId,
        openAudioStemSeparation: useCallback((node: CanvasNodeData) => setStemSeparationNodeId(node.id), []),
        submitAudioStemSeparation,
        videoDubbingNodeId,
        setVideoDubbingNodeId,
        openVideoDubbing: useCallback((node: CanvasNodeData) => setVideoDubbingNodeId(node.id), []),
        submitVideoDubbing,
        videoTranslationNodeId,
        setVideoTranslationNodeId,
        openVideoTranslation: useCallback((node: CanvasNodeData) => setVideoTranslationNodeId(node.id), []),
        submitVideoTranslation,
        clearDeletedSeedAudioNodes,
    };
}
