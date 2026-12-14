import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { useAppProps } from "antd/es/app/context";
import { confirmDepthComponents } from "@/components/depth-components-panel";
import { nanoid } from "nanoid";

import type { CanvasVideoCropRect } from "@/components/canvas/canvas-video-crop-dialog";
import type { CanvasVideoFrameParams } from "@/components/canvas/canvas-video-frame-dialog";
import { NODE_DEFAULT_SIZE } from "@/constant/canvas";
import { equalSerializedValue } from "@/lib/canvas/canvas-node-metadata-contract";
import { normalizeVideoCropForEncoding } from "@/lib/canvas/video-crop-geometry";
import { audioMetadata, videoMetadata } from "@/lib/canvas/canvas-generation-task-sync";
import { createCanvasNode } from "@/lib/canvas/canvas-project-domain";
import { fitNodeSize, VIDEO_NODE_MAX_SIZE } from "@/lib/canvas/canvas-node-size";
import { mediaResultMetadata } from "@/lib/canvas/canvas-node-semantics";
import { attachOwnedDepthCaptureResult, recoverOwnedDepthCaptureNode, recoverOwnedDepthCaptureNodes } from "@/lib/canvas/canvas-depth-recover";
import { confirmCloudDepthCaptureTool } from "@/components/canvas/canvas-depth-capture-picker";
import { listReadyCloudDepthCaptureTools, runCloudDepthCaptureOnCanvas } from "@/lib/canvas/canvas-cloud-depth-capture";
import { depthCaptureTaskMetadata, depthCaptureWaitFailureMetadata } from "@/lib/canvas/canvas-depth-capture";
import { captureVideoFrames, resolveVideoFramePresetTimeMs } from "@/lib/canvas/canvas-video-frame";
import { resolveCanvasVideoDurationMs } from "@/lib/canvas/canvas-video-duration";
import { buildVideoFrameNodes } from "@/lib/canvas/canvas-video-frame-nodes";
import { mergeVideos, warmFFmpeg, type MergeVideoProgress } from "@/lib/canvas/canvas-video-merge";
import { cropVideo, extractVideoAudio, removeAudioFromVideo, trimVideoSegment, trimVideoSegments } from "@/lib/canvas/canvas-video-segment";
import { applyInlineVideoTrimMetadata, buildInlineVideoSegmentPlacement, normalizeInlineVideoTrimRange, type InlineVideoTrimRange } from "@/lib/canvas/canvas-video-inline-trim";
import { generationErrorMessage } from "@/lib/generation-error";
import { submissionUnknownTaskOutcome } from "@/lib/task-outcome";
import { storeGeneratedVideo } from "@/services/api/video";
import { getMediaBlob, resolveMediaUrl, uploadMediaFile, type UploadedFile } from "@/services/file-storage";
import { resolveImageUrl, uploadImage } from "@/services/image-storage";
import { persistCanvasDocument } from "@/services/local-workspace-repository";
import { queryGenerationTask, type GenerationTask } from "@/services/api/task-center";
import { getResourcePlaybackBlob, ownedResourceIdFromMediaRef, resourceStorageKey } from "@/services/api/resources";
import { canvasNodeDiagnosticContext } from "@/services/diagnostics/canvas-media-diagnostics";
import { recordDiagnosticEvent } from "@/services/diagnostics/client-diagnostics";
import { canDeriveNodeViaBackend, canUseNativeVideoEditTools, deriveMergedVideosViaBackend, deriveNodeCroppedVideoViaBackend, deriveNodeSeparatedAudioViaBackend, deriveNodeTrimmedVideosViaBackend, deriveNodeVideoFramesViaBackend } from "@/services/video-resource-derive";
import { assertLocalExecutorSession, beginLocalExecutorSession, isLocalExecutorSessionStop, isUncertainLocalExecutorSubmit, localExecutorFrozenInputKey, localExecutorIntentAfterError, nextLocalExecutorClientOperationId, runOwnedDepthCapture } from "@/services/local-executor-session";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData } from "@/types/canvas";
import { useConfigStore } from "@/stores/use-config-store";
import type { StartCanvasUploadStatus } from "./use-canvas-upload";
import type { CanvasPageUiStoreHook } from "@/stores/canvas/use-canvas-page-ui-store";
import type { createCanvasMediaOperation } from "./canvas-media-operation";
import { runCanvasVideoSplitShots } from "./canvas-video-split-shots";

const NODE_STATUS_LOADING = "loading" as const;
const NODE_STATUS_SUCCESS = "success" as const;
const NODE_STATUS_ERROR = "error" as const;

export type UseCanvasVideoToolsOptions = {
    pageUi: CanvasPageUiStoreHook;
    projectId: string;
    projectIdRef: { current: string };
    depthObserversRef: { current: Set<AbortController> };
    nodesRef: { current: CanvasNodeData[] };
    connectionsRef: { current: CanvasConnection[] };
    selectedNodeIdsRef: { current: Set<string> };
    setNodes: Dispatch<SetStateAction<CanvasNodeData[]>>;
    setConnections: Dispatch<SetStateAction<CanvasConnection[]>>;
    startUploadStatus: StartCanvasUploadStatus;
    startGenerationRequest?: (targetNodeId: string, originNodeId: string, runningId?: string, controller?: AbortController) => AbortController;
    finishGenerationRequest?: (targetNodeId: string, controller: AbortController) => void;
    bindGenerationTask?: (targetNodeId: string, task: GenerationTask) => void;
    beginMediaOperation: () => ReturnType<typeof createCanvasMediaOperation>;
    persistMediaNodes: (mediaNodes: CanvasNodeData[], mediaConnections?: CanvasConnection[], options?: { signal?: AbortSignal }) => Promise<Map<string, string>>;
    message: useAppProps["message"];
    modal: useAppProps["modal"];
};

export function useCanvasVideoTools({
    pageUi, projectId, projectIdRef, depthObserversRef, nodesRef, connectionsRef, selectedNodeIdsRef,
    setNodes, setConnections, startUploadStatus, startGenerationRequest, finishGenerationRequest, bindGenerationTask, beginMediaOperation, persistMediaNodes, message, modal,
}: UseCanvasVideoToolsOptions) {
    const extractingVideoFramesNodeIdRef = useRef<string | null>(null);
    const mergeVideoRunningRef = useRef(false);
    const [videoCropNodeId, setVideoCropNodeId] = useState<string | null>(null);
    const [frameDialogNodeId, setFrameDialogNodeId] = useState<string | null>(null);
    const [extractingVideoFramesNodeId, setExtractingVideoFramesNodeId] = useState<string | null>(null);
    const [mergeVideoProgress, setMergeVideoProgress] = useState<MergeVideoProgress | null>(null);
    const [segmentRunningMode, setSegmentRunningMode] = useState<"audio" | "split_shots" | null>(null);
    const segmentRunningRef = useRef(false);
    const [inlineVideoEditor, setInlineVideoEditor] = useState<{ nodeId: string; mode: "trim" | "retake" } | null>(null);
    const [inlineTrimRunning, setInlineTrimRunning] = useState(false);
    const inlineTrimRunningRef = useRef(false);

    const clearDeletedVideoNodes = useCallback((removedIds: Set<string>) => {
        const clear = (current: string | null) => (current && removedIds.has(current) ? null : current);
        setVideoCropNodeId(clear);
        setFrameDialogNodeId(clear);
        setInlineVideoEditor((current) => current && removedIds.has(current.nodeId) ? null : current);
    }, []);

    useEffect(() => {
        extractingVideoFramesNodeIdRef.current = null;
        mergeVideoRunningRef.current = false;
        segmentRunningRef.current = false;
        inlineTrimRunningRef.current = false;
        setExtractingVideoFramesNodeId(null);
        setMergeVideoProgress(null);
        setSegmentRunningMode(null);
        setInlineTrimRunning(false);
        setVideoCropNodeId(null);
        setFrameDialogNodeId(null);
        setInlineVideoEditor(null);
    }, [projectId]);

    const cropVideoNode = useCallback(async (node: CanvasNodeData, crop: CanvasVideoCropRect, sourceDimensions: { width: number; height: number }) => {
        const operation = beginMediaOperation();
        if (!operation.isCurrent()) return;
        const source = { url: node.metadata?.content, storageKey: node.metadata?.storageKey };
        if (!source.url && !source.storageKey) return;
        const normalizedCrop = normalizeVideoCropForEncoding(crop, sourceDimensions);
        const childId = nanoid();
        const connection = { id: nanoid(), fromNodeId: node.id, toNodeId: childId };
        const size = fitNodeSize(normalizedCrop.width, normalizedCrop.height, VIDEO_NODE_MAX_SIZE.width, VIDEO_NODE_MAX_SIZE.height);
        const pendingChild: CanvasNodeData = {
            id: childId, type: CanvasNodeType.Video, title: `${node.title || "视频"} · 裁切`,
            position: { x: node.position.x + node.width + 96, y: node.position.y }, width: size.width, height: size.height,
            metadata: mediaResultMetadata("derived", {
                status: NODE_STATUS_LOADING, processingLabel: "正在裁切视频", prompt: `从「${node.title || "视频"}」裁切画面`,
                videoCrop: normalizedCrop, videoCropSourceNodeId: node.id,
                workflowOperation: { id: "video.crop", version: 1, config: { x: normalizedCrop.x / sourceDimensions.width, y: normalizedCrop.y / sourceDimensions.height, width: normalizedCrop.width / sourceDimensions.width, height: normalizedCrop.height / sourceDimensions.height }, inputs: [{ nodeId: node.id, port: "video" }] },
            }),
        };
        // The source remains available as soon as the crop is confirmed. The
        // downstream node owns the asynchronous FFmpeg work and its outcome.
        setNodes((current) => [...current, pendingChild]);
        setConnections((current) => [...current, connection]);
        pageUi.getState().setSelectedNodeIds(new Set([childId]));
        pageUi.getState().setSelectedConnectionId(null);
        setVideoCropNodeId(null);
        try {
            const uploaded = canUseNativeVideoEditTools()
                ? await operation.wait(deriveNodeCroppedVideoViaBackend(node, normalizedCrop, {
                    idempotencyKey: `video-crop:${projectId}:${node.id}:${childId}`,
                    signal: operation.signal, canvasId: projectId,
                }))
                : await operation.wait(uploadMediaFile(await operation.wait(cropVideo(source, normalizedCrop, undefined, operation.signal)), "video"));
            const fitted = fitNodeSize(uploaded.width || normalizedCrop.width, uploaded.height || normalizedCrop.height, VIDEO_NODE_MAX_SIZE.width, VIDEO_NODE_MAX_SIZE.height);
            const completedChild: CanvasNodeData = {
                ...pendingChild, width: fitted.width, height: fitted.height,
                metadata: mediaResultMetadata("derived", {
                    ...videoMetadata(uploaded), prompt: pendingChild.metadata?.prompt, status: NODE_STATUS_SUCCESS,
                    videoCrop: normalizedCrop, videoCropSourceNodeId: node.id, workflowOperation: pendingChild.metadata?.workflowOperation,
                }),
            };
            setNodes((current) => current.map((item) => item.id === childId ? completedChild : item));
            await operation.wait(persistMediaNodes([completedChild], [connection], {}));
        } catch (error) {
            if (!operation.isCurrent()) return;
            const details = error instanceof Error ? error.message : "视频画面裁切失败";
            setNodes((current) => current.map((item) => item.id === childId ? {
                ...item, metadata: { ...item.metadata, status: NODE_STATUS_ERROR, errorDetails: details },
            } : item));
        } finally {
            operation.dispose();
        }
    }, [beginMediaOperation, pageUi, projectId, persistMediaNodes, setConnections, setNodes]);

    const runDepthCaptureForTarget = useCallback(async (
        originalProjectId: string, targetNodeId: string, resourceId: string, clientOperationId: string, frozenInputKey: string,
    ) => {
        const observer = startGenerationRequest
            ? startGenerationRequest(targetNodeId, targetNodeId, targetNodeId, new AbortController())
            : new AbortController();
        depthObserversRef.current.add(observer);
        let submittedTaskId: string | undefined;
        let latestDepthTask: GenerationTask | undefined;
        try {
            const session = beginLocalExecutorSession(originalProjectId, { controller: observer, getLiveProjectId: () => projectIdRef.current });
            await persistCanvasDocument(originalProjectId, { nodes: nodesRef.current, connections: connectionsRef.current });
            assertLocalExecutorSession(session);
            if (!nodesRef.current.some(item => item.id === targetNodeId && item.metadata?.taskClientOperationId === clientOperationId)) return;
            const { task } = await runOwnedDepthCapture({
                session, projectId: originalProjectId, resourceId, nodeId: targetNodeId, clientOperationId,
                onCreated: async (created) => {
                    latestDepthTask = created;
                    submittedTaskId = created.id;
                    nodesRef.current = nodesRef.current.map(item => item.id === targetNodeId && item.metadata?.taskClientOperationId === clientOperationId ? { ...item, metadata: { ...item.metadata, taskId: created.id, taskStatus: created.status, taskClientOperationId: created.clientOperationId || clientOperationId } } : item);
                    setNodes(nodesRef.current);
                    await persistCanvasDocument(originalProjectId, { nodes: nodesRef.current, connections: connectionsRef.current });
                },
                onTaskUpdate: (next) => {
                    latestDepthTask = next;
                    setNodes((current) => {
                        let changed = false;
                        const mapped = current.map((item) => {
                            if (item.id !== targetNodeId || item.metadata?.taskId !== next.id) return item;
                            const nextMetadata = { ...item.metadata, ...depthCaptureTaskMetadata(next) };
                            if (equalSerializedValue(item.metadata, nextMetadata)) return item;
                            changed = true;
                            return { ...item, metadata: nextMetadata };
                        });
                        return changed ? mapped : current;
                    });
                },
            });
            const target = nodesRef.current.find(item => item.id === targetNodeId);
            if (target?.metadata?.taskId === task.id) await attachOwnedDepthCaptureResult({ node: target, task, session, nodesRef, setNodes });
        } catch (error) {
            if (isLocalExecutorSessionStop(error)) return;
            const details = error instanceof Error ? error.message : "深度动作捕捉失败";
            const intent = localExecutorIntentAfterError({ clientOperationId, submittedTaskId, frozenInputKey }, error);
            const uncertain = isUncertainLocalExecutorSubmit(error, submittedTaskId);
            setNodes((current) => current.map((item) => item.id === targetNodeId && item.metadata?.taskClientOperationId === clientOperationId ? {
                ...item,
                metadata: {
                    ...item.metadata, status: NODE_STATUS_ERROR, taskId: submittedTaskId,
                    taskClientOperationId: intent.clientOperationId, taskClientOperationInput: frozenInputKey, taskClientOperationTerminal: intent.terminal,
                    taskOutcome: uncertain ? submissionUnknownTaskOutcome() : undefined,
                    errorDetails: details, ...(!uncertain ? depthCaptureWaitFailureMetadata(error, latestDepthTask || submittedTaskId) : {}),
                },
            } : item));
            message.error(details);
        } finally {
            depthObserversRef.current.delete(observer);
            finishGenerationRequest?.(targetNodeId, observer);
        }
    }, [connectionsRef, depthObserversRef, finishGenerationRequest, message, nodesRef, projectIdRef, setNodes, startGenerationRequest]);

    const depthCaptureNode = useCallback(async (node: CanvasNodeData) => {
        const configState = useConfigStore.getState();
        const readyCloudTools = listReadyCloudDepthCaptureTools(configState.config, configState.isAiConfigReady);
        let selectedCloudTool = readyCloudTools.length === 1 ? readyCloudTools[0] : null;
        if (readyCloudTools.length > 1) {
            const choice = await confirmCloudDepthCaptureTool(modal, readyCloudTools);
            if (!choice || projectIdRef.current !== projectId || !nodesRef.current.some(item => item.id === node.id)) return;
            if (choice.kind === "cloud") selectedCloudTool = choice.tool;
        }
        if (selectedCloudTool) {
            await runCloudDepthCaptureOnCanvas({
                projectId,
                projectIdRef,
                sourceNode: node,
                tool: selectedCloudTool,
                baseConfig: configState.config,
                nodesRef,
                connectionsRef,
                setNodes,
                setConnections,
                pageUi,
                startGenerationRequest,
                finishGenerationRequest,
                bindGenerationTask,
                message,
            });
            return;
        }
        const resourceId = ownedResourceIdFromMediaRef(node.metadata?.storageKey, node.metadata?.content);
        if (!resourceId) {
            message.error("请先等待视频保存到本地资源库，再进行深度动作捕捉");
            return;
        }
        try {
            if (!await confirmDepthComponents(modal)) return;
            if (projectIdRef.current !== projectId || !nodesRef.current.some(item => item.id === node.id)) return;
        } catch (error) { message.error(generationErrorMessage(error)); return; }
        const originalProjectId = projectId;
        const frozenInputKey = localExecutorFrozenInputKey(["depth_capture", originalProjectId, resourceId]);
        const clientOperationId = nextLocalExecutorClientOperationId(null, frozenInputKey);
        const childId = nanoid();
        const connection = { id: nanoid(), fromNodeId: node.id, toNodeId: childId };
        const pendingChild: CanvasNodeData = {
            id: childId, type: CanvasNodeType.Video, title: `${node.title || "视频"} · 深度动作捕捉`,
            position: { x: node.position.x + node.width + 96, y: node.position.y }, width: node.width, height: node.height,
            metadata: mediaResultMetadata("derived", {
                status: NODE_STATUS_LOADING, processingLabel: "检查深度处理组件", taskStage: "检查深度处理组件", taskProgress: 0,
                prompt: `从「${node.title || "视频"}」生成深度动作参考`, depthSourceNodeId: node.id,
                taskClientOperationId: clientOperationId, taskClientOperationInput: frozenInputKey,
            }),
        };
        nodesRef.current = [...nodesRef.current, pendingChild];
        connectionsRef.current = [...connectionsRef.current, connection];
        setNodes(nodesRef.current);
        setConnections((current) => [...current, connection]);
        pageUi.getState().setSelectedNodeIds(new Set([childId]));
        pageUi.getState().setSelectedConnectionId(null);
        await runDepthCaptureForTarget(originalProjectId, childId, resourceId, clientOperationId, frozenInputKey);
    }, [bindGenerationTask, connectionsRef, finishGenerationRequest, message, modal, nodesRef, pageUi, projectId, projectIdRef, runDepthCaptureForTarget, setConnections, setNodes, startGenerationRequest]);

    const retryDepthCaptureNode = useCallback(async (node: CanvasNodeData) => {
        // A known task is recovered before considering a new execution.
        if (node.metadata?.taskId) {
            const observer = startGenerationRequest
                ? startGenerationRequest(node.id, node.id, node.id, new AbortController())
                : new AbortController();
            depthObserversRef.current.add(observer);
            try {
                const session = beginLocalExecutorSession(projectId, { controller: observer, getLiveProjectId: () => projectIdRef.current });
                const existing = await queryGenerationTask(node.metadata.taskId, { signal: observer.signal });
                assertLocalExecutorSession(session);
                if (!nodesRef.current.some(item => item.id === node.id && item.metadata?.taskId === existing.id)) return;
                if (existing.status !== "failed" && existing.status !== "cancelled") {
                    await recoverOwnedDepthCaptureNode({ node, nodesRef, setNodes, session });
                    return;
                }
            } catch (error) {
                if (!isLocalExecutorSessionStop(error)) message.error(generationErrorMessage(error));
                return;
            } finally {
                depthObserversRef.current.delete(observer);
                finishGenerationRequest?.(node.id, observer);
            }
        }
        const sourceNodeId = node.metadata?.depthSourceNodeId;
        const sourceNode = sourceNodeId ? nodesRef.current.find((item) => item.id === sourceNodeId) : undefined;
        const resourceId = sourceNode ? ownedResourceIdFromMediaRef(sourceNode.metadata?.storageKey, sourceNode.metadata?.content) : undefined;
        if (!sourceNode || !resourceId) {
            const details = "原始视频已丢失，无法重新生成深度动作参考";
            setNodes((current) => current.map((item) => item.id === node.id ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_ERROR, errorDetails: details } } : item));
            message.error(details);
            return;
        }
        try {
            if (!await confirmDepthComponents(modal)) return;
            if (projectIdRef.current !== projectId || !nodesRef.current.some(item => item.id === node.id)) return;
        } catch (error) { message.error(generationErrorMessage(error)); return; }
        const originalProjectId = projectId;
        const frozenInputKey = localExecutorFrozenInputKey(["depth_capture", originalProjectId, resourceId]);
        const clientOperationId = nextLocalExecutorClientOperationId({
            clientOperationId: node.metadata?.taskClientOperationId, submittedTaskId: node.metadata?.taskId,
            frozenInputKey: node.metadata?.taskClientOperationInput, terminal: node.metadata?.taskClientOperationTerminal,
        }, frozenInputKey);
        nodesRef.current = nodesRef.current.map((item) => item.id === node.id ? {
            ...item,
            metadata: {
                ...item.metadata, status: NODE_STATUS_LOADING, processingLabel: "检查深度处理组件", taskStage: "检查深度处理组件",
                taskProgress: 0, taskStatus: "queued", taskId: undefined, taskClientOperationId: clientOperationId,
                taskClientOperationInput: frozenInputKey, taskClientOperationTerminal: undefined, errorDetails: undefined,
            },
        } : item);
        setNodes(nodesRef.current);
        await runDepthCaptureForTarget(originalProjectId, node.id, resourceId, clientOperationId, frozenInputKey);
    }, [depthObserversRef, finishGenerationRequest, message, modal, nodesRef, projectId, projectIdRef, runDepthCaptureForTarget, setNodes, startGenerationRequest]);

    const recoverDepthCaptureNodes = useCallback((signal: AbortSignal) => {
        recoverOwnedDepthCaptureNodes({
            nodesRef,
            signal,
            projectId,
            getLiveProjectId: () => projectIdRef.current,
            observers: depthObserversRef.current,
            registerNodeObserver: startGenerationRequest
                ? (nodeId, controller) => {
                      startGenerationRequest(nodeId, nodeId, nodeId, controller);
                      return () => finishGenerationRequest?.(nodeId, controller);
                  }
                : undefined,
            setNodes,
        });
    }, [depthObserversRef, finishGenerationRequest, nodesRef, projectId, projectIdRef, setNodes, startGenerationRequest]);

    const closeFrameDialog = useCallback(() => {
        if (extractingVideoFramesNodeIdRef.current) return;
        setFrameDialogNodeId(null);
    }, []);

    const extractVideoFrames = useCallback(async (node: CanvasNodeData, params: CanvasVideoFrameParams) => {
        const operation = beginMediaOperation();
        if (!operation.isCurrent()) return;
        const content = node.metadata?.content;
        const resourceId = ownedResourceIdFromMediaRef(node.metadata?.storageKey, content);
        const effectiveStorageKey = node.metadata?.storageKey || (resourceId ? resourceStorageKey(resourceId) : "");
        if ((!content && !effectiveStorageKey) || extractingVideoFramesNodeIdRef.current || (!params.timesMs.length && !params.preset)) return;
        const requestedCount = Math.max(1, params.timesMs.length);
        const progress = startUploadStatus("关键帧截取", "提取所选画面", requestedCount + 2);
        extractingVideoFramesNodeIdRef.current = node.id;
        setExtractingVideoFramesNodeId(node.id);
        setFrameDialogNodeId(null);
        try {
            let uploadedFrames: Array<{ timeMs: number; image: Awaited<ReturnType<typeof uploadImage>> }> = [];
            let failedCount = 0;
            let probedDurationMs: number | undefined;
            const existingFrameSlot = nodesRef.current.filter((item) => item.metadata?.videoFrameSourceNodeId === node.id).length;
            const requestSlotKey = params.preset
                ? `preset:${params.preset}`
                : `times:${Array.from(new Set(params.timesMs.filter(Number.isFinite).map((value) => Math.max(0, Math.round(value))))).sort((left, right) => left - right).join(",")}`;
            const backendDerived = canDeriveNodeViaBackend(node)
                ? await operation.wait(deriveNodeVideoFramesViaBackend(
                    node,
                    params.preset ? { preset: params.preset } : { timesMs: params.timesMs },
                    {
                        idempotencyKey: `video-frames:${projectId}:${node.id}:${resourceId || effectiveStorageKey}:${existingFrameSlot}:${requestSlotKey}`,
                        signal: operation.signal,
                        canvasId: projectId,
                    },
                ))
                : null;
            if (backendDerived) {
                uploadedFrames = backendDerived.frames;
                probedDurationMs = backendDerived.durationMs;
                failedCount = backendDerived.failures?.length ?? 0;
            } else {
                const storedBlob = effectiveStorageKey ? await operation.wait(getMediaBlob(effectiveStorageKey).catch(() => null)) : null;
                const resolvedUrl = storedBlob ? "" : await operation.wait(resolveMediaUrl(effectiveStorageKey, content || "").catch(() => content || ""));
                operation.run(() => progress.update("定位并绘制所选画面", 2));
                let captured: Awaited<ReturnType<typeof captureVideoFrames>>;
                try {
                    captured = await operation.wait(captureVideoFrames(storedBlob || resolvedUrl, params.timesMs));
                } catch (captureError) {
                    if (!operation.isCurrent()) return;
                    const playbackBlob = resourceId ? await operation.wait(getResourcePlaybackBlob(resourceStorageKey(resourceId)).catch(() => null)) : null;
                    if (!playbackBlob) throw captureError;
                    captured = await operation.wait(captureVideoFrames(playbackBlob, params.timesMs));
                }
                const uploadFailures: string[] = [];
                for (let index = 0; index < captured.frames.length; index += 1) {
                    const frame = captured.frames[index];
                    try {
                        operation.run(() => progress.update(`保存画面（${index + 1}/${captured.frames.length}）`, index + 3));
                        uploadedFrames.push({ timeMs: frame.timeMs, image: await operation.wait(uploadImage(frame.blob)) });
                    } catch (error) {
                        if (!operation.isCurrent()) return;
                        uploadFailures.push(error instanceof Error ? error.message : "画面图片上传失败");
                    }
                }
                if (!uploadedFrames.length && uploadFailures.length) throw new Error(uploadFailures[0]);
                failedCount = captured.failures.length + uploadFailures.length;
            }
            const frameNodes = buildVideoFrameNodes(node, uploadedFrames, nodesRef.current);
            if (!frameNodes.length) throw new Error("画面图片保存失败");
            const links = frameNodes.map((frameNode) => ({ id: nanoid(), fromNodeId: node.id, toNodeId: frameNode.id }));
            const updatedCurrent = probedDurationMs && probedDurationMs > 0 && !node.metadata?.durationMs
                ? nodesRef.current.map((item) => item.id === node.id ? { ...item, metadata: { ...item.metadata, durationMs: probedDurationMs } } : item)
                : nodesRef.current;
            const nextNodes = [...updatedCurrent, ...frameNodes];
            const nextConnections = [...connectionsRef.current, ...links];
            const selection = new Set(frameNodes.map((frameNode) => frameNode.id));
            nodesRef.current = nextNodes;
            connectionsRef.current = nextConnections;
            selectedNodeIdsRef.current = selection;
            setNodes(nextNodes);
            setConnections(nextConnections);
            pageUi.getState().setSelectedNodeIds(selection);
            pageUi.getState().setSelectedConnectionId(null);
            await operation.wait(persistMediaNodes(frameNodes, links, {}));
            operation.run(() => progress.done(failedCount ? `已截取 ${frameNodes.length} 个关键帧，${failedCount} 个失败` : `已截取 ${frameNodes.length} 个关键帧并创建独立图片节点`));
            if (failedCount) message.warning(`${failedCount} 个时间点提取失败，其余画面已创建`);
            else message.success(`已截取 ${frameNodes.length} 个关键帧，新图片节点已生成在视频右侧`);
        } catch (error) {
            if (!operation.isCurrent()) return;
            const details = error instanceof Error ? error.message : "视频画面提取失败";
            recordDiagnosticEvent({ ...canvasNodeDiagnosticContext(node), canvasId: projectId, category: "action", level: "error", code: "canvas_video_frame_extract_failed", message: details });
            operation.run(() => progress.fail(details));
            message.error(details);
        } finally {
            operation.dispose();
            if (operation.isCurrent()) {
                extractingVideoFramesNodeIdRef.current = null;
                setExtractingVideoFramesNodeId(null);
            }
        }
    }, [beginMediaOperation, pageUi, projectId, connectionsRef, message, nodesRef, persistMediaNodes, selectedNodeIdsRef, setConnections, setNodes, startUploadStatus]);

    // 视频节点工具栏的三个快捷取帧动作直接执行，不再打开批量选帧弹窗。
    const extractVideoFrameAt = useCallback((node: CanvasNodeData, preset: "current" | "first" | "last" = "current") => {
        if (!node.metadata?.content && !node.metadata?.storageKey) {
            message.warning("视频节点为空，无法进行关键帧截取");
            return;
        }
        const video = document.querySelector<HTMLVideoElement>(`[data-node-id="${CSS.escape(node.id)}"] video`);
        const durationMs = resolveCanvasVideoDurationMs(node.metadata?.durationMs, video?.duration);
        const currentMs = video && Number.isFinite(video.currentTime) ? Math.round(video.currentTime * 1000) : 0;
        const timeMs = resolveVideoFramePresetTimeMs(preset, durationMs, currentMs);
        pageUi.getState().setHoveredNodeId(null);
        pageUi.getState().setToolbarNodeId(null);
        if (preset === "last" && (node.metadata?.lastFrameStorageKey || node.metadata?.lastFrameUrl)) {
            void (async () => {
                const operation = beginMediaOperation();
                if (!operation.isCurrent() || extractingVideoFramesNodeIdRef.current) return;
                const progress = startUploadStatus("截取无损尾帧", "读取上游尾帧", 3);
                extractingVideoFramesNodeIdRef.current = node.id;
                setExtractingVideoFramesNodeId(node.id);
                try {
                    let uploaded: Awaited<ReturnType<typeof uploadImage>>;
                    try {
                        const resolved = await operation.wait(resolveImageUrl(node.metadata?.lastFrameStorageKey, node.metadata?.lastFrameUrl || ""));
                        if (!resolved) throw new Error("上游尾帧读取失败");
                        operation.run(() => progress.update("保存无损尾帧画面", 2));
                        uploaded = await operation.wait(uploadImage(resolved));
                    } catch {
                        if (!operation.isCurrent()) return;
                        operation.run(() => progress.done("改用视频画面解码提取尾帧"));
                        extractingVideoFramesNodeIdRef.current = null;
                        setExtractingVideoFramesNodeId(null);
                        await extractVideoFrames(node, { timesMs: [timeMs], preset: "last" });
                        return;
                    }
                    const fallbackDurationMs = Number(node.metadata?.seconds) > 0 ? Math.round(Number(node.metadata?.seconds) * 1000) : 0;
                    const displayTimeMs = durationMs > 0 ? timeMs : fallbackDurationMs > 0 ? Math.max(0, fallbackDurationMs - 1) : 0;
                    const frameNodes = buildVideoFrameNodes(node, [{ timeMs: displayTimeMs, image: uploaded }], nodesRef.current);
                    if (!frameNodes.length) throw new Error("无损尾帧节点创建失败");
                    const links = frameNodes.map((frameNode) => ({ id: nanoid(), fromNodeId: node.id, toNodeId: frameNode.id }));
                    const nextNodes = [...nodesRef.current, ...frameNodes];
                    const nextConnections = [...connectionsRef.current, ...links];
                    const selection = new Set(frameNodes.map((frameNode) => frameNode.id));
                    nodesRef.current = nextNodes;
                    connectionsRef.current = nextConnections;
                    selectedNodeIdsRef.current = selection;
                    setNodes(nextNodes);
                    setConnections(nextConnections);
                    pageUi.getState().setSelectedNodeIds(selection);
                    pageUi.getState().setSelectedConnectionId(null);
                    await operation.wait(persistMediaNodes(frameNodes, links, {}));
                    operation.run(() => progress.done("已提取上游无损尾帧并创建独立图片节点"));
                    message.success("已提取上游无损尾帧，新图片节点已生成在视频右侧");
                } catch (error) {
                    if (!operation.isCurrent()) return;
                    const details = error instanceof Error ? error.message : "无损尾帧提取失败";
                    recordDiagnosticEvent({ ...canvasNodeDiagnosticContext(node), canvasId: projectId, category: "action", level: "error", code: "canvas_video_frame_extract_failed", message: details });
                    operation.run(() => progress.fail(details));
                    message.error(details);
                } finally {
                    operation.dispose();
                    if (operation.isCurrent()) {
                        extractingVideoFramesNodeIdRef.current = null;
                        setExtractingVideoFramesNodeId(null);
                    }
                }
            })();
            return;
        }
        void extractVideoFrames(node, { timesMs: [timeMs], preset: preset === "first" || preset === "last" ? preset : undefined });
    }, [beginMediaOperation, connectionsRef, extractVideoFrames, message, nodesRef, pageUi, persistMediaNodes, projectId, selectedNodeIdsRef, setConnections, setNodes, startUploadStatus]);

    const openInlineVideoTrim = useCallback((node: CanvasNodeData) => {
        if (!node.metadata?.content) {
            message.warning("视频节点为空，无法剪辑");
            return;
        }
        if (inlineTrimRunningRef.current) return;
        pageUi.getState().setHoveredNodeId(null);
        pageUi.getState().setToolbarNodeId(null);
        pageUi.getState().setDialogNodeId(null);
        // Preload the same shared worker while the user sets the trim range.
        // A failure remains non-blocking here and is reported by submission.
        if (!canUseNativeVideoEditTools()) void warmFFmpeg().catch(() => undefined);
        setInlineVideoEditor({ nodeId: node.id, mode: "trim" });
    }, [pageUi, projectId, message]);

    const openInlineVideoRetake = useCallback((node: CanvasNodeData) => {
        if (inlineTrimRunningRef.current) return;
        pageUi.getState().setHoveredNodeId(null);
        pageUi.getState().setToolbarNodeId(null);
        pageUi.getState().setDialogNodeId(null);
        pageUi.getState().setActiveMediaNodeId(null);
        setInlineVideoEditor({ nodeId: node.id, mode: "retake" });
    }, [pageUi]);

    const openVideoCrop = useCallback((node: CanvasNodeData) => {
        if (!node.metadata?.content) {
            message.warning("视频节点为空，无法裁切");
            return;
        }
        pageUi.getState().setHoveredNodeId(null);
        pageUi.getState().setToolbarNodeId(null);
        // The editor remains responsive while FFmpeg initializes in the
        // background; confirmation then reuses this exact worker instance.
        if (!canUseNativeVideoEditTools()) void warmFFmpeg().catch(() => undefined);
        setVideoCropNodeId(node.id);
    }, [pageUi, projectId, message]);

    const closeInlineVideoTrim = useCallback(() => {
        if (!inlineTrimRunningRef.current) setInlineVideoEditor(null);
    }, []);

    const runInlineVideoRanges = useCallback(async (
        node: CanvasNodeData,
        requestedRanges: readonly InlineVideoTrimRange[],
        mode: "trim" | "split",
        probedDurationMs?: number,
    ) => {
        const operation = beginMediaOperation();
        if (!operation.isCurrent()) return;
        if (inlineTrimRunningRef.current || !node.metadata?.content || !requestedRanges.length) return;
        const maxRequestedEnd = Math.max(...requestedRanges.map((item) => item.endMs));
        const sourceDurationMs = Math.max(100, probedDurationMs || node.metadata.durationMs || maxRequestedEnd);
        const ranges = requestedRanges.map((item) => normalizeInlineVideoTrimRange(item, sourceDurationMs));
        const isSplit = mode === "split" && ranges.length > 1;
        inlineTrimRunningRef.current = true;
        setInlineTrimRunning(true);
        const native = canUseNativeVideoEditTools();
        const progress = startUploadStatus(isSplit ? "分段剪辑视频" : "剪辑视频", native ? "准备本机剪辑" : "加载 FFmpeg", 4);
        try {
            const existingTrimCount = nodesRef.current.filter((item) => item.metadata?.videoTrimSourceNodeId === node.id).length;
            let uploadedItems: UploadedFile[];
            if (native) {
                const rangeKey = ranges.map(range => `${range.startMs}-${range.endMs}`).join(",");
                operation.run(() => progress.update("正在使用本机引擎剪辑视频", 2));
                const result = await operation.wait(deriveNodeTrimmedVideosViaBackend(node, ranges, {
                    idempotencyKey: `video-trim:${projectId}:${node.id}:${existingTrimCount}:${rangeKey}`,
                    signal: operation.signal, canvasId: projectId,
                }));
                if (result.videos.length !== ranges.length) throw new Error("本机引擎返回的视频片段不完整");
                uploadedItems = result.videos;
            } else {
                const source = { url: node.metadata.content, storageKey: node.metadata.storageKey };
                const blobs = isSplit
                    ? await operation.wait(trimVideoSegments(
                        source,
                        ranges,
                        sourceDurationMs,
                        (status) => operation.run(() => {
                            const segLabel = status.segmentTotal && status.segmentIndex !== undefined
                                ? `正在切分第 ${status.segmentIndex + 1}/${status.segmentTotal} 段 · ${Math.round(status.progress)}%`
                                : `正在切分片段 · ${Math.round(status.progress)}%`;
                            progress.update(status.phase === "loading" ? "加载 FFmpeg" : status.phase === "reading" ? "读取视频资源" : segLabel, status.phase === "encoding" ? 3 : 2);
                        }),
                        { signal: operation.signal },
                    ))
                    : [await operation.wait(trimVideoSegment(
                        source,
                        ranges[0]!,
                        sourceDurationMs,
                        (status) => operation.run(() => progress.update(status.phase === "loading" ? "加载 FFmpeg" : status.phase === "reading" ? "读取视频资源" : "正在裁切片段 · " + Math.round(status.progress) + "%", status.phase === "encoding" ? 3 : 2)),
                    ))];
                operation.run(() => progress.update(isSplit ? `保存 ${blobs.length} 个视频片段` : "保存剪辑结果", 4));
                uploadedItems = await operation.wait(Promise.all(blobs.map((blob) => uploadMediaFile(blob, "video"))));
            }
            const children: CanvasNodeData[] = uploadedItems.map((uploaded, index) => {
                const range = ranges[index]!;
                const placement = buildInlineVideoSegmentPlacement(node, index, ranges.length, existingTrimCount, isSplit, range);
                return {
                    id: nanoid(),
                    type: CanvasNodeType.Video,
                    title: placement.title,
                    position: placement.position,
                    width: node.width,
                    height: node.height,
                    metadata: mediaResultMetadata("derived", {
                        ...applyInlineVideoTrimMetadata(node.metadata || {}, videoMetadata(uploaded), range),
                        status: NODE_STATUS_SUCCESS,
                        prompt: placement.prompt,
                        videoTrimSourceNodeId: node.id,
                        workflowOperation: { id: "video.trim", version: 1, config: { startSeconds: range.startMs / 1000, endSeconds: range.endMs / 1000 }, inputs: [{ nodeId: node.id, port: "video" }] },
                    }),
                };
            });
            const newConnections: CanvasConnection[] = children.map((child) => ({ id: nanoid(), fromNodeId: node.id, toNodeId: child.id }));
            const nextNodes = [...nodesRef.current, ...children];
            const nextConnections = [...connectionsRef.current, ...newConnections];
            const selectedIds = new Set(children.map((child) => child.id));
            nodesRef.current = nextNodes;
            connectionsRef.current = nextConnections;
            selectedNodeIdsRef.current = selectedIds;
            setNodes(nextNodes);
            setConnections(nextConnections);
            pageUi.getState().setSelectedNodeIds(selectedIds);
            pageUi.getState().setSelectedConnectionId(null);
            pageUi.getState().setDialogNodeId(null);
            await operation.wait(persistMediaNodes(children, newConnections, { signal: operation.signal }));
            setInlineVideoEditor(null);
            if (isSplit) {
                operation.run(() => progress.done(`已拆分为 ${children.length} 个视频片段`));
                message.success(`已拆分为 ${children.length} 个视频片段，原视频已保留`);
            } else {
                const onlyRange = ranges[0]!;
                operation.run(() => progress.done(`已生成 ${((onlyRange.endMs - onlyRange.startMs) / 1000).toFixed(2)} 秒剪辑视频`));
                message.success("已生成新的剪辑视频，原视频已保留");
            }
        } catch (error) {
            if (!operation.isCurrent()) return;
            const details = error instanceof Error ? error.message : (isSplit ? "视频分段失败" : "视频剪辑失败");
            operation.run(() => progress.fail(details));
            message.error(details);
        } finally {
            operation.dispose();
            if (operation.isCurrent()) {
                inlineTrimRunningRef.current = false;
                setInlineTrimRunning(false);
            }
        }
    }, [beginMediaOperation, pageUi, projectId, connectionsRef, message, nodesRef, persistMediaNodes, selectedNodeIdsRef, setConnections, setNodes, startUploadStatus]);

    const confirmInlineVideoTrim = useCallback(
        (node: CanvasNodeData, requestedRange: InlineVideoTrimRange, probedDurationMs?: number) => runInlineVideoRanges(node, [requestedRange], "trim", probedDurationMs),
        [runInlineVideoRanges],
    );

    const confirmInlineVideoSplit = useCallback(
        (node: CanvasNodeData, requestedRanges: InlineVideoTrimRange[], probedDurationMs?: number) => runInlineVideoRanges(node, requestedRanges, "split", probedDurationMs),
        [runInlineVideoRanges],
    );

    // 音视频分离始终处理整段视频，同时产出独立音轨和无声视频，原视频始终保留。
    const runExtractVideoAudio = useCallback(async (node: CanvasNodeData) => {
        const operation = beginMediaOperation();
        if (!operation.isCurrent()) return;
        const sourceIsCurrent = () => {
            const current = nodesRef.current.find((item) => item.id === node.id);
            return operation.isCurrent() && Boolean(current)
                && current?.metadata?.storageKey === node.metadata?.storageKey
                && current?.metadata?.content === node.metadata?.content;
        };
        const assertSourceCurrent = () => {
            if (!sourceIsCurrent()) throw new DOMException("The audio extraction target changed", "AbortError");
        };
        const progress = startUploadStatus("音视频分离", "生成无声视频与音轨", 6);
        try {
            assertSourceCurrent();
            let uploadedVideo: Awaited<ReturnType<typeof uploadMediaFile>>;
            let uploadedAudio: Awaited<ReturnType<typeof uploadMediaFile>>;
            let resolvedDurationMs = node.metadata?.durationMs || 0;
            const resourceId = ownedResourceIdFromMediaRef(node.metadata?.storageKey, node.metadata?.content);
            const existingSplitSlot = nodesRef.current.filter(
                (item) => item.metadata?.videoAudioSourceNodeId === node.id || item.metadata?.audioExtractSourceNodeId === node.id,
            ).length;
            const backendDerived = canUseNativeVideoEditTools()
                ? await operation.wait(deriveNodeSeparatedAudioViaBackend(node, {
                    idempotencyKey: `video-separate:${projectId}:${node.id}:${resourceId || node.metadata?.storageKey || ""}:${existingSplitSlot}`,
                    signal: operation.signal,
                    canvasId: projectId,
                }))
                : null;
            if (backendDerived) {
                uploadedVideo = backendDerived.mutedVideo;
                uploadedAudio = backendDerived.audio;
                resolvedDurationMs = backendDerived.durationMs || resolvedDurationMs || uploadedAudio.durationMs || 0;
            } else {
                const source = { url: node.metadata?.content, storageKey: node.metadata?.storageKey };
                const audio = await operation.wait(extractVideoAudio(source, undefined, node.metadata?.durationMs, (status) => {
                    operation.run(() => progress.update(status.phase === "loading" ? "加载 FFmpeg" : status.phase === "reading" ? "检查视频音轨" : "正在提取音轨 · " + Math.round(status.progress) + "%", status.phase === "encoding" ? 2 : 1));
                }));
                assertSourceCurrent();
                operation.run(() => progress.update("正在生成无声视频", 3));
                const mutedVideo = await operation.wait(removeAudioFromVideo(source, undefined, node.metadata?.durationMs, (status) => {
                    operation.run(() => progress.update(status.phase === "reading" ? "读取视频资源" : "正在生成无声视频 · " + Math.round(status.progress) + "%", status.phase === "encoding" ? 4 : 3));
                }));
                assertSourceCurrent();
                operation.run(() => progress.update("保存两个独立结果", 5));
                [uploadedVideo, uploadedAudio] = await operation.wait(Promise.all([uploadMediaFile(mutedVideo, "video"), uploadMediaFile(audio, "audio")]));
                resolvedDurationMs = resolvedDurationMs || uploadedAudio.durationMs || uploadedVideo.durationMs || 0;
            }
            assertSourceCurrent();
            const videoSpec = NODE_DEFAULT_SIZE[CanvasNodeType.Video];
            const audioSpec = NODE_DEFAULT_SIZE[CanvasNodeType.Audio];
            const outputX = node.position.x + node.width + 96;
            const silentVideo = createCanvasNode(CanvasNodeType.Video, { x: outputX + videoSpec.width / 2, y: node.position.y + videoSpec.height / 2 }, mediaResultMetadata("derived", {
                ...videoMetadata(uploadedVideo), prompt: `从「${node.title || "视频"}」移除声音`, status: NODE_STATUS_SUCCESS,
                videoAudioSourceNodeId: node.id, videoHasAudio: false,
            }));
            silentVideo.title = `${node.title || "视频"} · 无声视频`;
            const audioNode = createCanvasNode(CanvasNodeType.Audio, { x: outputX + audioSpec.width / 2, y: node.position.y + videoSpec.height + 96 + audioSpec.height / 2 }, mediaResultMetadata("derived", {
                ...audioMetadata(uploadedAudio), prompt: `从「${node.title || "视频"}」提取的声音`, status: NODE_STATUS_SUCCESS,
                audioExtractSourceNodeId: node.id, audioExtractStartMs: 0, audioExtractEndMs: resolvedDurationMs > 0 ? resolvedDurationMs : undefined,
            }));
            audioNode.title = `${node.title || "视频"} · 音轨`;
            const outputs = [silentVideo, audioNode];
            const outputIds = new Set(outputs.map((item) => item.id));
            const links = outputs.map((item) => ({ id: nanoid(), fromNodeId: node.id, toNodeId: item.id }));
            const updatedCurrent = resolvedDurationMs > 0 && !node.metadata?.durationMs
                ? nodesRef.current.map((item) => item.id === node.id ? { ...item, metadata: { ...item.metadata, durationMs: resolvedDurationMs } } : item)
                : nodesRef.current;
            nodesRef.current = [...updatedCurrent, ...outputs];
            connectionsRef.current = [...connectionsRef.current, ...links];
            setNodes(nodesRef.current);
            setConnections(connectionsRef.current);
            pageUi.getState().setSelectedNodeIds(outputIds);
            pageUi.getState().setSelectedConnectionId(null);
            const savedAssets = await operation.wait(persistMediaNodes(outputs, links, {}));
            assertSourceCurrent();
            if (outputs.some((output) => !savedAssets.get(output.id))) throw new Error("分离结果尚未确认保存，请重试；不要将当前节点视为已保存的成品");
            operation.run(() => progress.done("已生成并保存无声视频和独立音轨"));
            message.success("已生成并保存无声视频和独立音轨，原视频已保留");
        } catch (error) {
            if (!sourceIsCurrent()) return;
            const details = error instanceof Error ? error.message : "音频提取失败";
            recordDiagnosticEvent({ ...canvasNodeDiagnosticContext(node), canvasId: projectId, category: "action", level: "error", code: "canvas_video_audio_separate_failed", message: details });
            setNodes((current) => current.map((item) => item.id === node.id ? { ...item, metadata: { ...item.metadata, mediaOperationError: details } } : item));
            operation.run(() => progress.fail(details));
            modal.error({ title: "音视频分离未完成", content: details, okText: "知道了" });
        } finally {
            operation.dispose();
        }
    }, [beginMediaOperation, pageUi, projectId, connectionsRef, message, modal, nodesRef, persistMediaNodes, setConnections, setNodes, startUploadStatus]);

    // 音视频分离始终处理整段视频，直接生成独立音轨节点，不再打开范围选择弹窗。
    const extractAudioFromVideo = useCallback((node: CanvasNodeData) => {
        const operation = beginMediaOperation();
        if (!operation.isCurrent()) return;
        if (!node.metadata?.content && !node.metadata?.storageKey) {
            message.warning("视频节点为空，无法进行音视频分离");
            return;
        }
        if (segmentRunningRef.current) return;
        segmentRunningRef.current = true;
        setSegmentRunningMode("audio");
        pageUi.getState().setHoveredNodeId(null);
        pageUi.getState().setToolbarNodeId(null);
        return runExtractVideoAudio(node).finally(() => {
            if (operation.isCurrent()) {
                segmentRunningRef.current = false;
                setSegmentRunningMode(null);
            }
        });
    }, [beginMediaOperation, pageUi, message, runExtractVideoAudio, setSegmentRunningMode]);

    // 本地 FFmpeg 程序化自动拆镜：直接复用后端 canvas.video.split_shots 生成子视频、关键帧与分镜表。
    const splitVideoShotsFromNode = useCallback((node: CanvasNodeData) => {
        const operation = beginMediaOperation();
        if (!operation.isCurrent()) return;
        if (!node.metadata?.content && !node.metadata?.storageKey) {
            message.warning("视频节点为空，无法自动拆镜");
            return;
        }
        if (!canUseNativeVideoEditTools()) {
            message.warning("自动拆镜需要本机 FFmpeg。请先保存画布，在「本机引擎」中连接后重试。");
            return;
        }
        if (segmentRunningRef.current) return;
        segmentRunningRef.current = true;
        setSegmentRunningMode("split_shots");
        pageUi.getState().setHoveredNodeId(null);
        pageUi.getState().setToolbarNodeId(null);
        return runCanvasVideoSplitShots({
            projectId,
            node,
            operation,
            pageUi,
            startUploadStatus,
            message,
            modal,
        }).finally(() => {
            operation.dispose();
            if (operation.isCurrent()) {
                segmentRunningRef.current = false;
                setSegmentRunningMode(null);
            }
        });
    }, [beginMediaOperation, message, modal, pageUi, projectId, setSegmentRunningMode, startUploadStatus]);

    const mergeVideosByIds = useCallback(async (videoNodeIds: string[]) => {
        const operation = beginMediaOperation();
        if (!operation.isCurrent()) return;
        if (mergeVideoRunningRef.current) return;
        const requestedIds = new Set(videoNodeIds);
        const videos = nodesRef.current
            .filter((node) => requestedIds.has(node.id) && node.type === CanvasNodeType.Video && Boolean(node.metadata?.content))
            .sort((left, right) => {
                const leftShot = left.metadata?.shotIndex ?? Number.MAX_SAFE_INTEGER;
                const rightShot = right.metadata?.shotIndex ?? Number.MAX_SAFE_INTEGER;
                return leftShot - rightShot || left.position.y - right.position.y || left.position.x - right.position.x;
            });
        if (videos.length < 2) {
            message.warning("请至少选择两个已有视频");
            return;
        }
        mergeVideoRunningRef.current = true;
        setMergeVideoProgress({ phase: "reading", progress: 0 });
        try {
            const orderedSourceIds = videos.map(node => node.id);
            let uploaded: UploadedFile;
            if (canUseNativeVideoEditTools()) {
                const slot = nodesRef.current.filter(item => {
                    const ids = item.metadata?.videoMergeSourceNodeIds;
                    return item.metadata?.videoEditOperation === "concat" && ids?.length === orderedSourceIds.length && ids.every((id, index) => id === orderedSourceIds[index]);
                }).length;
                setMergeVideoProgress({ phase: "encoding", progress: 35 });
                uploaded = await operation.wait(deriveMergedVideosViaBackend(videos, {
                    idempotencyKey: `video-merge:${projectId}:${orderedSourceIds.join(",")}:${slot}`,
                    signal: operation.signal, canvasId: projectId,
                }));
                setMergeVideoProgress({ phase: "saving", progress: 92 });
            } else {
                const blob = await operation.wait(mergeVideos(videos.map((node) => ({ id: node.id, url: node.metadata?.content, storageKey: node.metadata?.storageKey })), (value) => operation.run(() => setMergeVideoProgress(value)), operation.signal));
                setMergeVideoProgress({ phase: "saving", progress: 98 });
                uploaded = await operation.wait(storeGeneratedVideo({ blob }));
            }
            const size = fitNodeSize(uploaded.width || 1280, uploaded.height || 720, VIDEO_NODE_MAX_SIZE.width, VIDEO_NODE_MAX_SIZE.height);
            const left = Math.max(...videos.map((node) => node.position.x + node.width)) + 120;
            const top = Math.min(...videos.map((node) => node.position.y));
            const mergedNode = createCanvasNode(CanvasNodeType.Video, { x: left + size.width / 2, y: top + size.height / 2 }, mediaResultMetadata("derived", {
                ...videoMetadata(uploaded), prompt: `按选中顺序合并 ${videos.length} 段视频`,
                workflowKind: "final", workflowTitle: "合并成片", videoEditOperation: "concat",
                videoMergeSourceNodeIds: videos.map((node) => node.id), status: NODE_STATUS_SUCCESS,
            }));
            mergedNode.title = `合并成片 · ${videos.length} 段`;
            mergedNode.width = size.width;
            mergedNode.height = size.height;
            mergedNode.position = { x: left, y: top };
            const links = videos.map((node) => ({ id: nanoid(), fromNodeId: node.id, toNodeId: mergedNode.id }));
            const nextNodes = [...nodesRef.current, mergedNode];
            const nextConnections = [...connectionsRef.current, ...links];
            nodesRef.current = nextNodes;
            connectionsRef.current = nextConnections;
            setNodes(nextNodes);
            setConnections(nextConnections);
            const selection = new Set([mergedNode.id]);
            selectedNodeIdsRef.current = selection;
            pageUi.getState().setSelectedNodeIds(selection);
            pageUi.getState().setSelectedConnectionId(null);
            pageUi.getState().setDialogNodeId(null);
            setMergeVideoProgress({ phase: "binding", progress: 98 });
            await operation.wait(persistMediaNodes([mergedNode], links, { signal: operation.signal }));
            setMergeVideoProgress({ phase: "done", progress: 100 });
            message.success(`已合并 ${videos.length} 段视频，成片节点已添加`);
        } catch (error) {
            if (!operation.isCurrent()) return;
            message.error(error instanceof Error ? error.message : "视频合并失败");
        } finally {
            operation.dispose();
            if (operation.isCurrent()) {
                mergeVideoRunningRef.current = false;
                window.setTimeout(() => operation.run(() => setMergeVideoProgress(null)), 700);
            }
        }
    }, [beginMediaOperation, pageUi, projectId, connectionsRef, message, nodesRef, persistMediaNodes, selectedNodeIdsRef, setConnections, setNodes]);

    const mergeSelectedVideos = useCallback(() => mergeVideosByIds(Array.from(selectedNodeIdsRef.current)), [mergeVideosByIds, selectedNodeIdsRef]);

    return {
        clearDeletedVideoNodes, videoCropNodeId, setVideoCropNodeId, cropVideoNode, depthCaptureNode, retryDepthCaptureNode,
        recoverDepthCaptureNodes, closeFrameDialog, extractAudioFromVideo, splitVideoShotsFromNode, extractVideoFrameAt, extractVideoFrames,
        extractingVideoFramesNodeId, frameDialogNodeId, setFrameDialogNodeId, mergeSelectedVideos, mergeVideosByIds,
        mergeVideoProgress, segmentRunningMode, inlineVideoEditor, inlineTrimRunning,
        openInlineVideoTrim, openInlineVideoRetake, openVideoCrop, closeInlineVideoTrim, confirmInlineVideoTrim, confirmInlineVideoSplit,
    };
}
