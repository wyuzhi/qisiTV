import type { Dispatch, SetStateAction } from "react";
import { nanoid } from "nanoid";

import { mediaResultMetadata } from "@/lib/canvas/canvas-node-semantics";
import { isGenerationCanceled, resetGenerationTaskMetadata } from "@/lib/canvas/canvas-project-generation";
import { generationErrorMessage } from "@/lib/generation-error";
import { listDeclaredMediaTools, type SeedAudioToolMatch } from "@/lib/seed-audio-tools";
import { canvasGenerationFailureMetadata, canvasTaskFailureMetadata } from "@/pages/canvas/canvas-generation-failure";
import { runBackendGenerationTask } from "@/services/api/generation-task";
import { resourceFileUrl, resourceIdFromStorageKey } from "@/services/api/resources";
import type { GenerationTask } from "@/services/api/task-center";
import { bindBackendCanvasGenerationResult } from "@/services/canvas-generation-consumer";
import { syncLocalCanvasSnapshot } from "@/services/local-workspace-sync";
import type { CanvasPageUiStoreHook } from "@/stores/canvas/use-canvas-page-ui-store";
import { flushCanvasStorePersistence, useCanvasStore } from "@/stores/canvas/use-canvas-store";
import type { AiConfig } from "@/stores/use-config-store";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData } from "@/types/canvas";
import type { ReferenceVideo } from "@/types/media";

export function isCloudDepthCaptureNode(node: CanvasNodeData): boolean {
    return Boolean(node.metadata?.depthSourceNodeId) && node.metadata?.taskType === "canvas_video";
}

export function listReadyCloudDepthCaptureTools(
    config: AiConfig,
    isAiConfigReady: (config: AiConfig, model: string) => boolean,
): SeedAudioToolMatch[] {
    return listDeclaredMediaTools(config, "video", "depth_capture").filter((tool) => {
        const toolConfig: AiConfig = { ...config, model: tool.modelOption, videoModel: tool.modelOption };
        return isAiConfigReady(toolConfig, tool.modelOption);
    });
}

export function findCloudDepthCaptureTool(
    config: AiConfig,
    isAiConfigReady: (config: AiConfig, model: string) => boolean,
    preferredModelOption?: string,
): SeedAudioToolMatch | null {
    const ready = listReadyCloudDepthCaptureTools(config, isAiConfigReady);
    if (!ready.length) return null;
    if (preferredModelOption) {
        const matched = ready.find((tool) => tool.modelOption === preferredModelOption);
        if (matched) return matched;
    }
    return ready[0];
}

export function videoReferenceForDepthNode(node: CanvasNodeData): ReferenceVideo | null {
    const storageKey = node.metadata?.storageKey?.trim() || "";
    const content = node.metadata?.content?.trim() || "";
    const resourceId = resourceIdFromStorageKey(storageKey);
    const url = content || (resourceId ? resourceFileUrl(resourceId) : "");
    if (!storageKey && !url) return null;
    return {
        id: node.id,
        name: node.title || "视频",
        type: node.metadata?.mimeType || "video/mp4",
        url,
        storageKey: storageKey || undefined,
        durationMs: node.metadata?.durationMs,
        width: node.metadata?.naturalWidth,
        height: node.metadata?.naturalHeight,
    };
}

type CloudDepthExecutionParams = {
    projectId: string;
    projectIdRef: { current: string };
    sourceNode: CanvasNodeData;
    targetId: string;
    tool: SeedAudioToolMatch;
    baseConfig: AiConfig;
    clientOperationId: string;
    nodesRef: { current: CanvasNodeData[] };
    connectionsRef: { current: CanvasConnection[] };
    setNodes: Dispatch<SetStateAction<CanvasNodeData[]>>;
    startGenerationRequest?: (targetNodeId: string, originNodeId: string, runningId?: string, controller?: AbortController) => AbortController;
    finishGenerationRequest?: (targetNodeId: string, controller: AbortController) => void;
    bindGenerationTask?: (targetNodeId: string, task: GenerationTask) => void;
    message: { success: (text: string) => void; error: (text: string) => void };
};

async function persistSnapshot(
    projectId: string,
    nodesRef: { current: CanvasNodeData[] },
    connectionsRef: { current: CanvasConnection[] },
) {
    useCanvasStore.getState().updateProject(projectId, {
        nodes: nodesRef.current,
        connections: connectionsRef.current,
    });
    await flushCanvasStorePersistence();
    await syncLocalCanvasSnapshot(projectId, {
        nodes: nodesRef.current,
        connections: connectionsRef.current,
    }).catch(() => undefined);
}

async function executeCloudDepthTask({
    projectId,
    projectIdRef,
    sourceNode,
    targetId,
    tool,
    baseConfig,
    clientOperationId,
    nodesRef,
    connectionsRef,
    setNodes,
    startGenerationRequest,
    finishGenerationRequest,
    bindGenerationTask,
    message,
}: CloudDepthExecutionParams): Promise<void> {
    const videoRef = videoReferenceForDepthNode(sourceNode);
    if (!videoRef) {
        const msg = "请先等待视频保存完成，再进行深度动作捕捉";
        message.error(msg);
        return;
    }

    const controller = startGenerationRequest
        ? startGenerationRequest(targetId, sourceNode.id, sourceNode.id, new AbortController())
        : new AbortController();
    const taskRef: { current: GenerationTask | null } = { current: null };

    try {
        await runBackendGenerationTask({
            projectId,
            mode: "video",
            prompt: "",
            clientOperationId,
            config: {
                ...baseConfig,
                model: tool.modelOption,
                videoModel: tool.modelOption,
            },
            referenceVideos: [videoRef],
            signal: controller.signal,
            metadata: {
                source: "canvas",
                nodeId: targetId,
                sourceNodeId: sourceNode.id,
                videoOperation: "depth_capture",
            },
            onTaskUpdate: (task) => {
                taskRef.current = task;
                if (!controller.signal.aborted && projectIdRef.current === projectId) {
                    bindGenerationTask?.(targetId, task);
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
        await persistSnapshot(projectId, nodesRef, connectionsRef);
        message.success("深度动作捕捉完成");
    } catch (error) {
        if (controller.signal.aborted || projectIdRef.current !== projectId || isGenerationCanceled(error)) return;
        const latestTask = taskRef.current;
        const applyError = (items: CanvasNodeData[]) =>
            items.map((item) => {
                if (item.id !== targetId) return item;
                const failure = latestTask
                    ? canvasTaskFailureMetadata(latestTask, item.metadata, error)
                    : canvasGenerationFailureMetadata(error, {
                          mode: "video",
                          prompt: "",
                          referenceVideos: [videoRef],
                      });
                const failureOutcome =
                    "taskOutcome" in failure && failure.taskOutcome && typeof failure.taskOutcome === "object"
                        ? (failure.taskOutcome as { reason?: string })
                        : undefined;
                const submissionUnknown =
                    failure.generationErrorCode === "submission_uncertain" ||
                    failureOutcome?.reason === "submission_unknown";
                return {
                    ...item,
                    metadata: {
                        ...item.metadata,
                        ...failure,
                        status: "error" as const,
                        generationSubmissionState: submissionUnknown ? ("unknown" as const) : undefined,
                        ...(latestTask?.id ? { taskId: latestTask.id } : {}),
                        ...(latestTask?.status ? { taskStatus: latestTask.status } : {}),
                    },
                };
            });
        nodesRef.current = applyError(nodesRef.current);
        setNodes(applyError);
        await persistSnapshot(projectId, nodesRef, connectionsRef);
        message.error(generationErrorMessage(error));
    } finally {
        finishGenerationRequest?.(targetId, controller);
    }
}

export async function runCloudDepthCaptureOnCanvas(
    params: Omit<CloudDepthExecutionParams, "targetId" | "clientOperationId"> & {
        pageUi: CanvasPageUiStoreHook;
        setConnections: Dispatch<SetStateAction<CanvasConnection[]>>;
    },
): Promise<void> {
    const { sourceNode, tool, nodesRef, connectionsRef, setNodes, setConnections, pageUi, projectId, message } = params;
    if (!videoReferenceForDepthNode(sourceNode)) {
        message.error("请先等待视频保存完成，再进行深度动作捕捉");
        return;
    }

    const childId = nanoid();
    const clientOperationId = nanoid();
    const pendingChild: CanvasNodeData = {
        id: childId,
        type: CanvasNodeType.Video,
        title: `${sourceNode.title || "视频"} · 深度动作捕捉`,
        position: { x: sourceNode.position.x + sourceNode.width + 96, y: sourceNode.position.y },
        width: sourceNode.width,
        height: sourceNode.height,
        metadata: mediaResultMetadata("derived", {
            status: "loading",
            taskType: "canvas_video",
            processingLabel: "正在云端深度动作捕捉",
            generationSubmissionState: "submitting",
            taskClientOperationId: clientOperationId,
            model: tool.modelOption,
            depthSourceNodeId: sourceNode.id,
            generatedFromNodeId: sourceNode.id,
            naturalWidth: sourceNode.metadata?.naturalWidth,
            naturalHeight: sourceNode.metadata?.naturalHeight,
        }),
    };
    const connection: CanvasConnection = { id: nanoid(), fromNodeId: sourceNode.id, toNodeId: childId };
    nodesRef.current = [...nodesRef.current, pendingChild];
    connectionsRef.current = [...connectionsRef.current, connection];
    setNodes(nodesRef.current);
    setConnections(connectionsRef.current);
    pageUi.getState().setSelectedNodeIds(new Set([childId]));
    pageUi.getState().setSelectedConnectionId(null);
    await persistSnapshot(projectId, nodesRef, connectionsRef);

    await executeCloudDepthTask({
        ...params,
        targetId: childId,
        clientOperationId,
    });
}

export async function retryCloudDepthCaptureOnCanvas(params: {
    projectId: string;
    projectIdRef: { current: string };
    node: CanvasNodeData;
    baseConfig: AiConfig;
    isAiConfigReady: (config: AiConfig, model: string) => boolean;
    nodesRef: { current: CanvasNodeData[] };
    connectionsRef: { current: CanvasConnection[] };
    setNodes: Dispatch<SetStateAction<CanvasNodeData[]>>;
    startGenerationRequest?: (targetNodeId: string, originNodeId: string, runningId?: string, controller?: AbortController) => AbortController;
    finishGenerationRequest?: (targetNodeId: string, controller: AbortController) => void;
    bindGenerationTask?: (targetNodeId: string, task: GenerationTask) => void;
    message: { success: (text: string) => void; error: (text: string) => void };
}): Promise<void> {
    const { node, baseConfig, isAiConfigReady, nodesRef, connectionsRef, setNodes, projectId, message } = params;
    const tool = findCloudDepthCaptureTool(baseConfig, isAiConfigReady, node.metadata?.model);
    if (!tool) {
        const msg = "当前未连接支持云端深度动作捕捉的模型渠道";
        message.error(msg);
        return;
    }
    const sourceNodeId = node.metadata?.depthSourceNodeId || node.metadata?.generatedFromNodeId;
    const sourceNode = sourceNodeId ? nodesRef.current.find((item) => item.id === sourceNodeId) : undefined;
    if (!sourceNode || !videoReferenceForDepthNode(sourceNode)) {
        const msg = "原始视频已丢失，无法重新生成深度动作参考";
        message.error(msg);
        return;
    }

    const clientOperationId = nanoid();
    const applyReset = (items: CanvasNodeData[]) =>
        items.map((item) =>
            item.id === node.id
                ? {
                      ...item,
                      metadata: {
                          ...resetGenerationTaskMetadata(item.metadata, "loading"),
                          taskType: "canvas_video" as const,
                          processingLabel: "正在云端深度动作捕捉",
                          generationSubmissionState: "submitting" as const,
                          taskClientOperationId: clientOperationId,
                          model: tool.modelOption,
                      },
                  }
                : item,
        );
    nodesRef.current = applyReset(nodesRef.current);
    setNodes(applyReset);
    await persistSnapshot(projectId, nodesRef, connectionsRef);

    await executeCloudDepthTask({
        projectId,
        projectIdRef: params.projectIdRef,
        sourceNode,
        targetId: node.id,
        tool,
        baseConfig,
        clientOperationId,
        nodesRef,
        connectionsRef,
        setNodes,
        startGenerationRequest: params.startGenerationRequest,
        finishGenerationRequest: params.finishGenerationRequest,
        bindGenerationTask: params.bindGenerationTask,
        message,
    });
}
