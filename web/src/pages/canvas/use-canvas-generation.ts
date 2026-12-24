import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { App } from "antd";
import { startOperation } from "@/stores/use-operation-progress";

import { combineAbortSignals } from "@/lib/abort-signal";
import { canCanvasNodeAcceptGenerationTask, generationTaskNodeId } from "@/lib/canvas/canvas-generation-task-sync";
import { triggerAutoDownloadForCompletedTask } from "@/lib/auto-download-preference";
import { useWorkspaceSettingsStore } from "@/stores/use-workspace-settings-store";
import { canRecoverTaskOutcome, notChargedTaskOutcome, readTaskOutcome, submissionUnknownTaskOutcome } from "@/lib/task-outcome";
import { canvasNodeResourceId } from "@/lib/canvas/canvas-resource-id";
import { bindBackendCanvasGenerationResult, CanvasGenerationDurableAckError, CanvasGenerationMaterializationError, CanvasGenerationOutputMissingError } from "@/services/canvas-generation-consumer";
import { ensureCanvasNodeAsset, retryCanvasAssetSyncAfterRateLimit } from "@/services/project-asset-sync";
import { findGenerationTaskByOperation, listGenerationTasks, recoverTask, subscribeGenerationTasks, type GenerationTask } from "@/services/api/task-center";
import { useTaskDetails } from "@/hooks/use-task-details";
import { readNodeLiveTaskTelemetry } from "@/stores/use-generation-task-telemetry";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";
import { resolveCanvasWorkspaceProjectTitle } from "@/lib/canvas/canvas-workspace-project";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { CANVAS_LEAVE_ABORT_REASON } from "./canvas-generation-executor-types";
import { isLocalWorkspaceMode } from "@/services/workspace-mode";
import { canvasNodeNeedsGenerationRecovery, consumeGenerationRecoveryRestore, isGenerationRecoveryRestored, MISSING_GENERATION_TASK_IDENTITY_DETAILS } from "@/lib/canvas/canvas-project-generation";
import { generationFailureMetadata } from "@/lib/generation-error";
import { canvasGenerationTaskNodes, canvasTaskFailureMetadata, textReplayRecoveryErrorMessage } from "./canvas-generation-failure";
import { runGenerationConsumer } from "@/services/generation-consumer-lifecycle";
import { consumeCanvasGenerationContinuation } from "./use-canvas-operation-history";

type CanvasGenerationRequest = {
    targetNodeId: string;
    originNodeId: string;
    runningNodeId: string;
    controller: AbortController;
};

export type CanvasResourceReloadFeedback = { id: string; nodeTitle: string; phase: "loading" | "success" | "error"; content: string };

type UseCanvasGenerationOptions = {
    projectId: string;
    domainProjectId?: string;
    projectLoaded: boolean;
    nodes: CanvasNodeData[];
    nodesRef: { current: CanvasNodeData[] };
    setNodes: Dispatch<SetStateAction<CanvasNodeData[]>>;
};

const NODE_STATUS_LOADING = "loading" as const;
const NODE_STATUS_SUCCESS = "success" as const;
const NODE_STATUS_ERROR = "error" as const;
const INTERRUPTED_GENERATION_DETAILS = "页面刷新后本地生成已中断，请重新生成。";

function recoveryTaskIdentity(node: CanvasNodeData) {
    return node.metadata?.taskId || node.metadata?.agentGenerationContinuation?.taskId || "";
}

// 恢复器对一个节点的认领：只有认领还在、节点仍是认领时的任务身份，恢复结果才写回这个节点。
type GenerationRecoveryClaim = { node: CanvasNodeData; identity: string };

export function subscribeCanvasGenerationRecoveryTasks(ids: readonly string[], listener: (task: GenerationTask) => void, subscribe: (ids: readonly string[], listener: (task: GenerationTask) => void) => () => void = subscribeGenerationTasks) {
    return subscribe(Array.from(new Set(ids)), listener);
}

export type CanvasGenerationRecoveryContext = {
    projectId: string;
    controller: AbortController;
    signal: AbortSignal;
    isCurrentProject: () => boolean;
};

export function createCanvasGenerationRecoveryCoordinator() {
    let active:
        | {
              token: symbol;
              controller: AbortController;
          }
        | undefined;
    let transitionTail = Promise.resolve();

    return {
        switchProject(projectId: string, operation: (context: CanvasGenerationRecoveryContext) => Promise<void>) {
            active?.controller.abort();
            const token = Symbol(projectId);
            const controller = new AbortController();
            const previousTail = transitionTail;
            const settled = previousTail.then(async () => {
                if (controller.signal.aborted) throw new DOMException("The operation was aborted", "AbortError");
                await operation({
                    projectId,
                    controller,
                    signal: controller.signal,
                    isCurrentProject: () => active?.token === token && !controller.signal.aborted,
                });
            });
            active = { token, controller };
            transitionTail = settled.then(
                () => undefined,
                () => undefined,
            );
            return settled;
        },
        async abortAndDrain() {
            active?.controller.abort();
            active = undefined;
            await transitionTail;
        },
    };
}

export async function recoverCanvasGenerationTaskNode(input: {
    projectId: string;
    node: CanvasNodeData;
    completed: GenerationTask;
    continuationOnly: boolean;
    nodesRef: { current: CanvasNodeData[] };
    setNodes: Dispatch<SetStateAction<CanvasNodeData[]>>;
    applyGenerationTaskResult: (nodeId: string, task: GenerationTask) => Promise<void>;
    signal: AbortSignal;
    isCurrentProject?: () => boolean;
    consumeContinuation?: typeof consumeCanvasGenerationContinuation;
}) {
    const isCurrentProject = () => !input.signal.aborted && (input.isCurrentProject?.() ?? true);
    if (!isCurrentProject()) return;
    const consumeContinuation = input.consumeContinuation ?? consumeCanvasGenerationContinuation;
    try {
        if (input.completed.projectId && input.completed.projectId !== input.projectId) throw new Error("生成任务不属于当前画布");
        if (!isCurrentProject()) return;
        if (input.completed.status === "text_replay") {
            throw new Error(textReplayRecoveryErrorMessage(input.completed));
        }
        if (input.completed.status === "failed" || input.completed.status === "cancelled") {
            throw new Error(input.completed.error || (input.completed.status === "cancelled" ? "任务已取消" : "任务失败"));
        }
        if (!input.continuationOnly) {
            if (!isCurrentProject()) return;
            await input.applyGenerationTaskResult(input.node.id, input.completed);
        }
        if (!isCurrentProject()) return;
        const continuation = input.nodesRef.current.find((item) => item.id === input.node.id)?.metadata?.agentGenerationContinuation ?? input.node.metadata?.agentGenerationContinuation;
        if (continuation?.status === "pending" && continuation.taskId === input.completed.id) {
            await consumeContinuation(
                input.completed,
                continuation,
                (nextContinuation) => {
                    if (!isCurrentProject()) return;
                    input.setNodes((current) =>
                        current.map((item) =>
                            item.id === input.node.id
                                ? {
                                      ...item,
                                      metadata: {
                                          ...item.metadata,
                                          agentGenerationContinuation: nextContinuation,
                                          ...(nextContinuation.effectKey
                                              ? {
                                                    generationEffectKeys: Array.from(new Set([...(item.metadata?.generationEffectKeys || []), nextContinuation.effectKey])),
                                                }
                                              : {}),
                                      },
                                  }
                                : item,
                        ),
                    );
                },
                { projectId: input.projectId, nodeId: input.node.id, nodesRef: input.nodesRef, setNodes: input.setNodes },
                input.signal,
            );
        }
    } catch (error) {
        if (!isCurrentProject() || (error instanceof Error && error.name === "AbortError")) return;
        const failure = canvasTaskFailureMetadata(input.completed, input.nodesRef.current.find((item) => item.id === input.node.id)?.metadata || input.node.metadata, error);
        input.setNodes((current) =>
            current.map((item) =>
                item.id === input.node.id
                    ? {
                          ...item,
                          metadata: {
                              ...item.metadata,
                              status: input.continuationOnly ? item.metadata?.status : NODE_STATUS_ERROR,
                              ...(input.continuationOnly ? {} : failure),
                              ...(item.metadata?.agentGenerationContinuation?.status === "pending"
                                  ? {
                                        agentGenerationContinuation: { ...item.metadata.agentGenerationContinuation, status: "failed" as const },
                                    }
                                  : {}),
                          },
                      }
                    : item,
            ),
        );
    }
}

export function useCanvasGeneration({ projectId, domainProjectId, projectLoaded, nodes, nodesRef, setNodes }: UseCanvasGenerationOptions) {
    const { message } = App.useApp();
    const queryClient = useQueryClient();
    const generationRequestsRef = useRef(new Map<string, CanvasGenerationRequest>());
    const bindAbortControllersRef = useRef(new Map<string, Set<AbortController>>());
    const recoveringTaskIdsRef = useRef(new Set<string>());
    // 正在恢复的节点及其认领：同一节点同一任务同时只交给恢复器一次；新认领或新请求会顶掉旧认领。
    const recoveringNodesRef = useRef(new Map<string, GenerationRecoveryClaim>());
    const lateRecoveryRef = useRef<(() => void) | null>(null);
    const autoSavedTaskIdsRef = useRef(new Set<string>());
    const consumerControllerRef = useRef(new AbortController());
    const projectIdRef = useRef(projectId);
    projectIdRef.current = projectId;
    const recoveryCoordinatorRef = useRef<ReturnType<typeof createCanvasGenerationRecoveryCoordinator> | null>(null);
    if (!recoveryCoordinatorRef.current) recoveryCoordinatorRef.current = createCanvasGenerationRecoveryCoordinator();
    const [runningNodeId, setRunningNodeId] = useState<string | null>(null);
    const [taskDetail, setTaskDetail] = useState<GenerationTask | null>(null);
    const [retrievingTaskId, setRetrievingTaskId] = useState<string | null>(null);
    const [resourceReloadFeedback, setResourceReloadFeedback] = useState<CanvasResourceReloadFeedback[]>([]);
    const dismissResourceReloadFeedback = (id: string) => setResourceReloadFeedback((items) => items.filter((item) => item.id !== id));
    const retrievalRef = useRef<object | null>(null);
    const taskDetailQuery = useTaskDetails(taskDetail?.id, projectId);
    const localMode = isLocalWorkspaceMode();

    useEffect(() => { setTaskDetail(null); setResourceReloadFeedback([]); }, [projectId]);

    const abortNodeBindControllers = useCallback((nodeId: string) => {
        const active = bindAbortControllersRef.current.get(nodeId);
        if (!active) return;
        for (const item of active) item.abort();
        bindAbortControllersRef.current.delete(nodeId);
    }, []);

    const startGenerationRequest = useCallback((targetNodeId: string, originNodeId: string, runningId = originNodeId, controller = new AbortController()) => {
        const previous = generationRequestsRef.current.get(targetNodeId);
        if (previous?.controller !== controller) previous?.controller.abort();
        abortNodeBindControllers(targetNodeId);
        // 用户在这些节点上开始了新请求：之前的恢复不再拥有它们，旧任务的结果不会写回。
        [targetNodeId, originNodeId, runningId].forEach((id) => recoveringNodesRef.current.delete(id));
        generationRequestsRef.current.set(targetNodeId, { targetNodeId, originNodeId, runningNodeId: runningId, controller });
        return controller;
    }, [abortNodeBindControllers]);

    const finishGenerationRequest = useCallback((targetNodeId: string, controller: AbortController) => {
        const request = generationRequestsRef.current.get(targetNodeId);
        if (request?.controller === controller) generationRequestsRef.current.delete(targetNodeId);
    }, []);

    const cancelNodeGeneration = useCallback((nodeId: string) => {
        for (const [key, request] of generationRequestsRef.current.entries()) {
            if (key === nodeId || request.targetNodeId === nodeId || request.originNodeId === nodeId || request.runningNodeId === nodeId) {
                request.controller.abort();
                generationRequestsRef.current.delete(key);
            }
        }
        abortNodeBindControllers(nodeId);
        recoveringNodesRef.current.delete(nodeId);
        setRunningNodeId((current) => (current === nodeId ? null : current));
    }, [abortNodeBindControllers]);

    const openNodeTaskDetails = useCallback(
        async (node: CanvasNodeData) => {
            const taskId = node.metadata?.taskId;
            if (!taskId) return;
            const liveTelemetry = readNodeLiveTaskTelemetry(node.metadata);
            setTaskDetail({
                id: taskId,
                type: "",
                status: ((liveTelemetry?.status ?? node.metadata?.taskStatus) as GenerationTask["status"]) || "running",
                stage: liveTelemetry?.stage ?? node.metadata?.taskStage,
                progress: liveTelemetry?.progress ?? node.metadata?.taskProgress,
                prompt: node.metadata?.prompt || "",
                attempts: 1,
                createdAt: node.metadata?.taskCreatedAt || new Date().toISOString(),
                updatedAt: liveTelemetry?.updatedAt || node.metadata?.taskUpdatedAt || new Date().toISOString(),
            });
        },
        [],
    );

    const bindGenerationTask = useCallback(
        (targetNodeId: string, task: GenerationTask) => {
            if (projectIdRef.current !== projectId) return;
            const current = task.type === "canvas_image" || nodesRef.current.some((node) => node.id === targetNodeId)
                ? nodesRef.current
                : useCanvasStore.getState().openProject(projectId)?.nodes ?? nodesRef.current;
            const next = canvasGenerationTaskNodes(current, targetNodeId, task);
            if (next === current) return;
            // 成功终态可能在同一轮到达；消费结果前就要让保存器看见 taskId。
            useCanvasStore.getState().updateProject(projectId, { nodes: next });
            nodesRef.current = next;
            // A receipt can share a React batch with another node's recovery.
            // Apply it to the queued state too, so that update is not replaced
            // by the earlier nodesRef snapshot.
            setNodes(current => projectIdRef.current === projectId ? canvasGenerationTaskNodes(current, targetNodeId, task) : current);
        },
        [nodesRef, projectId, setNodes],
    );

    const saveGeneratedAsset = useCallback(
        async (node: CanvasNodeData, taskId: string, signal?: AbortSignal) => {
            const result = await retryCanvasAssetSyncAfterRateLimit(() => ensureCanvasNodeAsset({ canvasId: projectId, domainProjectId, node, source: "canvas-generation", taskId, signal }), { signal });
            setNodes((current) => current.map((item) => (item.id === node.id ? { ...item, metadata: { ...item.metadata, assetId: result.assetId } } : item)));
            if (domainProjectId) await queryClient.invalidateQueries({ queryKey: ["project", domainProjectId] });
        },
        [domainProjectId, projectId, queryClient, setNodes],
    );

    const applyGenerationTaskResult = useCallback(
        async (nodeId: string, task: GenerationTask, isNodeOwned: () => boolean = () => true) => {
            const capturedCanvasId = projectId;
            const controller = consumerControllerRef.current;
            const isCurrentNodeOwned = () => {
                if (!isNodeOwned()) return false;
                const liveNode = nodesRef.current.find((node) => node.id === nodeId);
                return Boolean(liveNode && canCanvasNodeAcceptGenerationTask(liveNode, task));
            };
            const nodeBindController = new AbortController();
            const isCurrentCanvas = () =>
                projectIdRef.current === capturedCanvasId
                && !controller.signal.aborted
                && !nodeBindController.signal.aborted
                && isCurrentNodeOwned();
            if (!isCurrentCanvas()) throw new DOMException("The canvas operation was abandoned", "AbortError");
            if (task.status !== "succeeded") {
                const outcome = readTaskOutcome(task);
                if (canRecoverTaskOutcome(outcome) && isCurrentCanvas()) {
                    setNodes((current) => current.map((node) => (node.id === nodeId && canCanvasNodeAcceptGenerationTask(node, task) ? { ...node, metadata: { ...node.metadata, taskOutcome: outcome } } : node)));
                }
                throw new Error(task.error || (task.status === "cancelled" ? "任务已取消" : "任务失败"));
            }
            let bindSet = bindAbortControllersRef.current.get(nodeId);
            if (!bindSet) {
                bindSet = new Set();
                bindAbortControllersRef.current.set(nodeId, bindSet);
            }
            bindSet.add(nodeBindController);
            const bindSignal = combineAbortSignals([controller.signal, nodeBindController.signal]);
            let saving: ReturnType<typeof startOperation> | undefined;
            try {
                await bindBackendCanvasGenerationResult({
                    canvasId: capturedCanvasId,
                    nodeId,
                    task,
                    outputIndex: nodesRef.current.find((node) => node.id === nodeId)?.metadata?.taskOutputIndex ?? 0,
                    signal: bindSignal,
                    isCurrent: isCurrentCanvas,
                    isNodeOwned: isCurrentNodeOwned,
                    nodesRef,
                    setNodes,
                    onPhaseChange: task.type === "canvas_video" ? (phase) => {
                        saving?.dismiss();
                        saving = undefined;
                        if (phase !== "saving" || !isCurrentCanvas()) return;
                        saving = startOperation("保存生成结果", { target: { projectId: capturedCanvasId, nodeId, taskId: task.id }, detail: "正在保存视频并更新画布" });
                        saving.update({ phase: "processing" });
                    } : undefined,
                });
                if (!isCurrentCanvas()) throw new DOMException("The canvas operation was abandoned", "AbortError");
                const boundNode = nodesRef.current.find((node) => node.id === nodeId);
                if (boundNode && (boundNode.type === CanvasNodeType.Image || boundNode.type === CanvasNodeType.Video || boundNode.type === CanvasNodeType.Audio) && boundNode.metadata?.content && !useWorkspaceSettingsStore.getState().backendAutoDownload) {
                    const outputIdx = boundNode.metadata?.taskOutputIndex;
                    const downloadTaskId = typeof outputIdx === "number" && outputIdx > 0 ? `${task.id}:${outputIdx}` : task.id;
                    const mediaType = boundNode.type === CanvasNodeType.Video ? "video" : boundNode.type === CanvasNodeType.Audio ? "audio" : "image";
                    void triggerAutoDownloadForCompletedTask({
                        taskId: downloadTaskId,
                        url: boundNode.metadata.content,
                        storageKey: boundNode.metadata.storageKey,
                        title: boundNode.title,
                        projectName: resolveCanvasWorkspaceProjectTitle(useCanvasStore.getState().projects, capturedCanvasId),
                        mediaType,
                        mimeType: boundNode.metadata.mimeType,
                        onError: (err) => message.warning(err instanceof Error && err.message.trim() ? `自动下载未完成：${err.message}` : "自动下载未完成，请检查存储设置中的自动下载目录"),
                    });
                }
            } catch (error) {
                if (error instanceof Error && error.name === "AbortError") throw error;
                throw error instanceof CanvasGenerationDurableAckError || error instanceof CanvasGenerationMaterializationError || error instanceof CanvasGenerationOutputMissingError ? error : new CanvasGenerationDurableAckError(error);
            } finally {
                saving?.dismiss();
                const currentSet = bindAbortControllersRef.current.get(nodeId);
                if (currentSet) {
                    currentSet.delete(nodeBindController);
                    if (currentSet.size === 0) bindAbortControllersRef.current.delete(nodeId);
                }
            }
        },
        [message, nodesRef, projectId, setNodes],
    );

    const retrieveTaskResult = useCallback(async (task: GenerationTask) => {
        if (retrievalRef.current) return;
        const retrieval = {};
        retrievalRef.current = retrieval;
        const signal = consumerControllerRef.current.signal;
        setRetrievingTaskId(task.id);
        const feedback = (phase: CanvasResourceReloadFeedback["phase"], content: string) => {
            if (signal.aborted || projectIdRef.current !== projectId) return;
            const nodeTitle = nodesRef.current.find((item) => item.metadata?.taskId === task.id)?.title || "视频任务";
            setResourceReloadFeedback((items) => [...items.filter((item) => item.id !== task.id), { id: task.id, nodeTitle, phase, content }].slice(-5));
        };
        feedback("loading", "正在取回原任务结果，不会重新生成。");
        try {
            const recoveredTask = await recoverTask(task.id, { signal });
            if (signal.aborted) return;
            await queryClient.cancelQueries({ queryKey: ["task-details", projectId, task.id] });
            if (signal.aborted) return;
            queryClient.setQueryData(["task-details", projectId, task.id], (current: { task: GenerationTask; logs: unknown[] } | undefined) => ({ task: recoveredTask, logs: current?.logs ?? [] }));
            if (recoveredTask.status === "succeeded" || readTaskOutcome(recoveredTask)?.phase === "ready") {
                const node = nodesRef.current.find((item) => item.metadata?.taskId === task.id);
                if (!node) throw new Error("视频已取回，请在生成历史中查看");
                await applyGenerationTaskResult(node.id, recoveredTask);
                if (signal.aborted) return;
                message.success("视频已取回并放回画布，未重新生成");
                feedback("success", "原结果已放回画布，未重新生成；项目文件夹保存状态见左上角。");
            } else {
                const reason = recoveredTask.recoveryLastError || (recoveredTask.errorCode === "download_failed" ? recoveredTask.error : undefined);
                if (reason) { message.error(reason); feedback("error", reason); }
                else { message.info("原任务仍未取回，请查看任务状态"); feedback("loading", "原任务仍未取回，请查看任务状态"); }
            }
            void queryClient.invalidateQueries({ queryKey: ["task-details", projectId, task.id] });
        } catch (error) {
            if (!signal.aborted) {
                const detail = error instanceof Error ? error.message : "暂时无法取回结果，请稍后再试";
                message.error(detail);
                feedback("error", detail);
            }
        } finally {
            if (!signal.aborted) void queryClient.invalidateQueries({ queryKey: ["canvas-active-tasks", projectId] });
            if (retrievalRef.current === retrieval) {
                retrievalRef.current = null;
                setRetrievingTaskId(null);
            }
        }
    }, [applyGenerationTaskResult, message, nodesRef, projectId, queryClient]);

    const observeSubscribedGenerationTask = useCallback(
        (taskId: string, signal: AbortSignal, onUpdate?: (task: GenerationTask) => void) =>
            new Promise<GenerationTask>((resolve, reject) => {
                let unsubscribe: (() => void) | undefined;
                let settled = false;
                const cleanup = () => {
                    signal.removeEventListener("abort", onAbort);
                    unsubscribe?.();
                };
                const onAbort = () => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    reject(new DOMException("Aborted", "AbortError"));
                };
                const onTask = (task: GenerationTask) => {
                    if (settled) return;
                    onUpdate?.(task);
                    if (task.status !== "succeeded" && task.status !== "failed" && task.status !== "cancelled" && task.status !== "text_replay") return;
                    settled = true;
                    cleanup();
                    resolve(task);
                };
                if (signal.aborted) return onAbort();
                signal.addEventListener("abort", onAbort, { once: true });
                unsubscribe = subscribeCanvasGenerationRecoveryTasks([taskId], onTask);
                if (settled) unsubscribe();
            }),
        [],
    );

    // 本次会话里正在执行的生成请求（目标、配置、运行节点）由它自己的消费者负责，恢复器不碰，避免误停、误标错或重复订阅。
    const isLiveRequestNode = useCallback((nodeId: string) => Array.from(generationRequestsRef.current.values()).some((request) => request.targetNodeId === nodeId || request.originNodeId === nodeId || request.runningNodeId === nodeId), []);

    const selectRecoveryNodes = useCallback(
        (candidates: CanvasNodeData[]) =>
            candidates.filter((node) => {
                if (!canvasNodeNeedsGenerationRecovery(node) || isLiveRequestNode(node.id)) return false;
                const identity = recoveryTaskIdentity(node);
                return recoveringNodesRef.current.get(node.id)?.identity !== identity && !(identity && recoveringTaskIdsRef.current.has(identity));
            }),
        [isLiveRequestNode],
    );

    const claimRecoveryNodes = useCallback(
        (selected: CanvasNodeData[]) =>
            selected.map((node) => {
                const claim: GenerationRecoveryClaim = { node, identity: recoveryTaskIdentity(node) };
                recoveringNodesRef.current.set(node.id, claim);
                return claim;
            }),
        [],
    );

    const recoverInterruptedGenerationTasks = useCallback(
        async (startedProjectId: string, signal: AbortSignal, isCurrentProject: () => boolean, lateClaims?: GenerationRecoveryClaim[]) => {
            if (!isCurrentProject()) return;
            let claims = lateClaims;
            if (!claims) {
                claims = claimRecoveryNodes(selectRecoveryNodes(nodesRef.current));
                // 首次扫描已覆盖当前全部节点，这次恢复的记录不再交给后到补扫。
                consumeGenerationRecoveryRestore(nodesRef.current);
            }
            const recoveryNodes = claims.map((claim) => claim.node);
            const recoveredNodeIds = new Set(recoveryNodes.map((node) => node.id));
            const needsDiscovery = recoveryNodes.some((node) => !node.metadata?.taskId && !node.metadata?.agentGenerationContinuation?.taskId);
            const projectTasks = needsDiscovery && !localMode
                ? (
                      await listGenerationTasks(100, { projectId: startedProjectId }, undefined, signal).catch((error) => {
                          if (!isCurrentProject()) throw error;
                          return [];
                      })
                  ).filter((task) => task.projectId === startedProjectId && task.type.startsWith("canvas_"))
                : [];
            if (!isCurrentProject()) return;
            await Promise.all(
                claims.map(async (claim) => {
                    const { node } = claim;
                    // 节点只接受认领时的任务（或为它找到的任务）的结果；任务身份变了、用户又发起了请求或认领被顶掉，就不再写回。
                    const allowedIdentities = new Set([claim.identity]);
                    const ownsNode = (item: CanvasNodeData) => isCurrentProject() && !isLiveRequestNode(item.id) && allowedIdentities.has(recoveryTaskIdentity(item));
                    const owns = () => {
                        if (!isCurrentProject() || recoveringNodesRef.current.get(node.id) !== claim) return false;
                        const current = nodesRef.current.find((item) => item.id === node.id);
                        return Boolean(current && ownsNode(current));
                    };
                    try {
                        const expectedOpId = !node.metadata?.taskId ? node.metadata?.taskClientOperationId?.trim() || "" : "";
                        let discoveredTask = projectTasks.find((task) =>
                            generationTaskNodeId(task) === node.id
                            && (!expectedOpId || task.clientOperationId === expectedOpId),
                        );
                        let operationLookupFailed = false;
                        if (expectedOpId) {
                            try {
                                discoveredTask = await findGenerationTaskByOperation(expectedOpId, startedProjectId, signal);
                                if (discoveredTask && generationTaskNodeId(discoveredTask) !== node.id) discoveredTask = undefined;
                                if (discoveredTask && !discoveredTask.clientOperationId) {
                                    discoveredTask = { ...discoveredTask, clientOperationId: expectedOpId };
                                }
                            } catch {
                                // A failed lookup cannot prove that the paid submission was rejected.
                                operationLookupFailed = true;
                            }
                        }
                        const taskId = node.metadata?.taskId || node.metadata?.agentGenerationContinuation?.taskId || discoveredTask?.id;
                        if (!taskId) {
                            if (!owns()) return;
                            setNodes((current) =>
                                current.map((item) =>
                                    item.id === node.id && ownsNode(item)
                                        ? {
                                              ...item,
                                              metadata: {
                                                  ...item.metadata,
                                                  status: NODE_STATUS_ERROR,
                                                  ...(item.metadata?.taskClientOperationId
                                                      ? operationLookupFailed
                                                          ? {
                                                                // 查询失败不能证明上次提交被拒绝；保留「待确认」，再次点击只会查原任务。
                                                                generationSubmissionState: "unknown" as const,
                                                                taskOutcome: submissionUnknownTaskOutcome(),
                                                                taskStage: "提交结果待确认",
                                                                errorDetails: "尚未查到上次提交的任务，请稍后重新打开画布查询，暂勿重新生成",
                                                            }
                                                          : {
                                                                generationSubmissionState: undefined,
                                                                taskClientOperationId: undefined,
                                                                taskOutcome: notChargedTaskOutcome(),
                                                                taskStage: undefined,
                                                                errorDetails: "上次提交没有找到，可以重新生成",
                                                            }
                                                      : { errorDetails: ["submitting", "unknown"].includes(item.metadata?.generationSubmissionState || "") ? MISSING_GENERATION_TASK_IDENTITY_DETAILS : INTERRUPTED_GENERATION_DETAILS }),
                                              },
                                          }
                                        : item,
                                ),
                            );
                            return;
                        }
                        allowedIdentities.add(taskId);
                        if (recoveringTaskIdsRef.current.has(taskId)) return;
                        recoveringTaskIdsRef.current.add(taskId);
                        const continuationOnly = !node.metadata?.taskId && node.metadata?.agentGenerationContinuation?.taskId === taskId && !discoveredTask;
                        try {
                            const completed = await observeSubscribedGenerationTask(taskId, signal, (task) => {
                                if (owns() && !continuationOnly) bindGenerationTask(node.id, task);
                            });
                            if (!owns()) return;
                            await recoverCanvasGenerationTaskNode({
                                projectId: startedProjectId,
                                node,
                                completed,
                                continuationOnly,
                                nodesRef,
                                setNodes,
                                applyGenerationTaskResult: (nodeId, task) => applyGenerationTaskResult(nodeId, task, owns),
                                signal,
                                isCurrentProject: owns,
                            });
                        } catch (error) {
                            if (!owns() || (error instanceof Error && error.name === "AbortError")) return;
                            const currentMetadata = nodesRef.current.find((item) => item.id === node.id)?.metadata || node.metadata;
                            const failure = generationFailureMetadata(error, currentMetadata?.prompt || "", currentMetadata?.references || []);
                            if (failure.failedInputFingerprint && currentMetadata?.failedInputFingerprint) {
                                failure.failedInputFingerprint = currentMetadata.failedInputFingerprint;
                                failure.failedPromptFingerprint = currentMetadata.failedPromptFingerprint;
                            }
                            setNodes((current) =>
                                current.map((item) =>
                                    item.id === node.id && ownsNode(item)
                                        ? {
                                              ...item,
                                              metadata: {
                                                  ...item.metadata,
                                                  status: continuationOnly ? item.metadata?.status : NODE_STATUS_ERROR,
                                                  ...(continuationOnly ? {} : failure),
                                                  ...(item.metadata?.agentGenerationContinuation?.status === "pending"
                                                      ? {
                                                            agentGenerationContinuation: { ...item.metadata.agentGenerationContinuation, status: "failed" as const },
                                                        }
                                                      : {}),
                                              },
                                          }
                                        : item,
                                ),
                            );
                        } finally {
                            recoveringTaskIdsRef.current.delete(taskId);
                        }
                    } finally {
                        if (recoveringNodesRef.current.get(node.id) === claim) recoveringNodesRef.current.delete(node.id);
                    }
                }),
            );
            if (!isCurrentProject()) return;
            setNodes((current) =>
                isCurrentProject()
                    ? current.map((node) => {
                          if (!node.metadata?.isBatchRoot || !node.metadata.batchChildIds?.length || node.metadata.taskId) return node;
                          // 本次会话正在生成的批次由它自己的请求维护；后到快照只重算含本轮恢复节点的批次。
                          if (isLiveRequestNode(node.id) || (lateClaims && !node.metadata.batchChildIds.some((id) => recoveredNodeIds.has(id)))) return node;
                          const children = node.metadata.batchChildIds.map((id) => current.find((item) => item.id === id)).filter(Boolean) as CanvasNodeData[];
                          const primary = children.find((item) => item.id === node.metadata?.primaryImageId && item.metadata?.content) || children.find((item) => item.metadata?.content);
                          const loading = children.some((item) => item.metadata?.status === NODE_STATUS_LOADING);
                          const failed = children.find((item) => item.metadata?.status === NODE_STATUS_ERROR);
                          const nextMetadata: NonNullable<CanvasNodeData["metadata"]> = {
                              ...node.metadata,
                              ...(primary
                                  ? {
                                        content: primary.metadata?.content,
                                        storageKey: primary.metadata?.storageKey,
                                        mimeType: primary.metadata?.mimeType,
                                        bytes: primary.metadata?.bytes,
                                        naturalWidth: primary.metadata?.naturalWidth,
                                        naturalHeight: primary.metadata?.naturalHeight,
                                        primaryImageId: primary.id,
                                    }
                                  : {
                                        content: undefined,
                                        storageKey: undefined,
                                        mimeType: undefined,
                                        bytes: undefined,
                                        naturalWidth: undefined,
                                        naturalHeight: undefined,
                                        primaryImageId: undefined,
                                    }),
                              status: primary ? NODE_STATUS_SUCCESS : loading ? NODE_STATUS_LOADING : NODE_STATUS_ERROR,
                              errorDetails: primary ? undefined : failed?.metadata?.errorDetails || "全部图片生成失败",
                          };
                          const nextNode: CanvasNodeData = { ...node, metadata: nextMetadata };
                          const primaryResourceId = primary ? canvasNodeResourceId(primary) : "";
                          const rootResourceId = canvasNodeResourceId(nextNode);
                          if (primary?.metadata?.assetId && primaryResourceId && rootResourceId && primaryResourceId === rootResourceId) {
                              nextMetadata.assetId = primary.metadata.assetId;
                          } else {
                              delete nextMetadata.assetId;
                          }
                          return nextNode;
                      })
                    : current,
            );
        },
        [applyGenerationTaskResult, bindGenerationTask, claimRecoveryNodes, isLiveRequestNode, localMode, nodesRef, observeSubscribedGenerationTask, selectRecoveryNodes, setNodes],
    );

    useEffect(() => {
        const coordinator = recoveryCoordinatorRef.current!;
        if (!projectLoaded) {
            void coordinator.abortAndDrain();
            return;
        }
        void coordinator
            .switchProject(projectId, async (context) => {
                recoveringTaskIdsRef.current.clear();
                recoveringNodesRef.current.clear();
                consumerControllerRef.current = context.controller;
                const scans = new Set<Promise<void>>();
                const scan = (lateClaims?: GenerationRecoveryClaim[]) => {
                    const run = runGenerationConsumer(context.signal, async (signal) => recoverInterruptedGenerationTasks(context.projectId, signal, () => !signal.aborted && context.isCurrentProject(), lateClaims));
                    scans.add(run);
                    void run.then(
                        () => scans.delete(run),
                        () => scans.delete(run),
                    );
                    return run;
                };
                // 画布先用缓存打开、云端版本随后才到时，后到快照里待恢复的节点沿用同一个恢复上下文补订阅；
                // 切换画布或卸载时随这个上下文一起中止，并在下一画布开始恢复前等它们收尾。
                // 只看这次快照恢复交来的节点：普通刷新合并的节点、本次会话里分镜等流程自己维护的节点都不在其中。
                const recoverLateNodes = () => {
                    if (!context.isCurrentProject()) return;
                    const restored = nodesRef.current.filter(isGenerationRecoveryRestored);
                    if (!restored.length) return;
                    const claims = claimRecoveryNodes(selectRecoveryNodes(restored));
                    // 只交出一次；跳过的节点（本次会话的请求、已在恢复的同一任务）也一并清掉。
                    consumeGenerationRecoveryRestore(restored);
                    if (!claims.length) return;
                    scan(claims).catch((error) => {
                        if (!(error instanceof Error && error.name === "AbortError")) throw error;
                    });
                };
                lateRecoveryRef.current = recoverLateNodes;
                try {
                    await scan();
                    await new Promise<void>((resolve) => {
                        if (context.signal.aborted) resolve();
                        else context.signal.addEventListener("abort", () => resolve(), { once: true });
                    });
                } finally {
                    if (lateRecoveryRef.current === recoverLateNodes) lateRecoveryRef.current = null;
                    await Promise.allSettled(scans);
                }
            })
            .catch((error) => {
                if (!(error instanceof Error && error.name === "AbortError")) throw error;
            });
        return () => {
            void coordinator.abortAndDrain();
        };
    }, [claimRecoveryNodes, nodesRef, projectId, projectLoaded, recoverInterruptedGenerationTasks, selectRecoveryNodes]);

    useEffect(() => {
        if (projectLoaded) lateRecoveryRef.current?.();
    }, [nodes, projectLoaded]);

    // 本地任务同样持久化在任务表中，优先由上面的任务恢复流程按 taskId 对账。
    // 这里只把没有持久任务身份的孤立 loading 快照标记为中断，避免覆盖已完成任务。
    useEffect(() => {
        if (!projectLoaded || !localMode) return;
        setNodes((current) => {
            let changed = false;
            const next = current.map((node) => {
                const metadata = node.metadata;
                if (!metadata || metadata.content || metadata.taskId || metadata.taskClientOperationId || metadata.agentGenerationContinuation?.status === "pending" || generationRequestsRef.current.has(node.id)) return node;
                const staleNotChargedSubmission = metadata.status === NODE_STATUS_ERROR
                    && readTaskOutcome(metadata.taskOutcome)?.reason === "not_charged"
                    && Boolean(metadata.generationSubmissionState);
                if (metadata.status !== NODE_STATUS_LOADING && !staleNotChargedSubmission) return node;
                changed = true;
                return {
                    ...node,
                    metadata: {
                        ...metadata,
                        status: NODE_STATUS_ERROR,
                        generationSubmissionState: undefined,
                        taskOutcome: notChargedTaskOutcome(),
                        taskStatus: "failed" as const,
                        taskStage: undefined,
                        taskUpdatedAt: new Date().toISOString(),
                        errorDetails: staleNotChargedSubmission ? (metadata.errorDetails || INTERRUPTED_GENERATION_DETAILS) : INTERRUPTED_GENERATION_DETAILS,
                    },
                };
            });
            return changed ? next : current;
        });
    }, [localMode, projectLoaded, setNodes]);

    useEffect(
        () => () => {
            void recoveryCoordinatorRef.current?.abortAndDrain();
            consumerControllerRef.current.abort(CANVAS_LEAVE_ABORT_REASON);
            generationRequestsRef.current.forEach((request) => request.controller.abort(CANVAS_LEAVE_ABORT_REASON));
            generationRequestsRef.current.clear();
        },
        [projectId],
    );

    useEffect(() => {
        if (!projectLoaded || localMode) return;
        nodes.forEach((node) => {
            const taskId = node.metadata?.taskId;
            if (!taskId || !node.metadata?.content || node.metadata.status !== NODE_STATUS_SUCCESS || (node.type !== CanvasNodeType.Image && node.type !== CanvasNodeType.Video && node.type !== CanvasNodeType.Audio)) return;
            const saveKey = `${taskId}:${node.id}:${domainProjectId || "personal"}`;
            if (autoSavedTaskIdsRef.current.has(saveKey)) return;
            autoSavedTaskIdsRef.current.add(saveKey);
            void runGenerationConsumer(consumerControllerRef.current.signal, async (signal) => {
                await saveGeneratedAsset(node, taskId, signal);
            }).catch((error) => {
                autoSavedTaskIdsRef.current.delete(saveKey);
                if (error instanceof Error && error.name === "AbortError") return;
                message.warning({
                    key: `canvas-asset-sync:${projectId}`,
                    content: error instanceof Error ? `生成结果已保留，但项目资产同步失败：${error.message}` : "生成结果已保留，但项目资产同步失败",
                    duration: 4,
                });
            });
        });
    }, [domainProjectId, localMode, message, nodes, projectId, projectLoaded, saveGeneratedAsset]);

    return {
        applyGenerationTaskResult,
        bindGenerationTask,
        cancelNodeGeneration,
        finishGenerationRequest,
        openNodeTaskDetails,
        retrieveTaskResult,
        retrievingTaskId,
        resourceReloadFeedback,
        dismissResourceReloadFeedback,
        runningNodeId,
        setRunningNodeId,
        setTaskDetail,
        startGenerationRequest,
        taskDetail: taskDetail ? taskDetailQuery.data?.task ?? taskDetail : null,
        taskDetailLoading: taskDetailQuery.isLoading,
        taskDetailError: taskDetailQuery.isError,
        taskDetailLogs: taskDetailQuery.data?.logs ?? [],
    };
}
