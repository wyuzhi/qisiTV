import { nanoid } from "nanoid";

import { NODE_DEFAULT_SIZE } from "@/constant/canvas";
import { combineAbortSignals } from "@/lib/abort-signal";
import { canGenerateMediaInPlace, findAvailableGenerationGroupPosition } from "@/lib/canvas/canvas-generation-layout";
import { nodeSizeFromRatio } from "@/lib/canvas/canvas-node-size";
import { nextCanvasVersionLabel } from "@/lib/canvas/canvas-layout";
import { buildAudioGenerationMetadata, clearInPlaceMediaOutputMetadata, generationReferenceUrls, isGenerationCanceled, resetGenerationTaskMetadata, runCanvasGenerationTaskToConsumer } from "@/lib/canvas/canvas-project-generation";
import { canvasGenerationPromptMetadata } from "@/lib/canvas/canvas-generation-submission";
import { mediaResultMetadata } from "@/lib/canvas/canvas-node-semantics";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { projectCancelledCanvasSubmission, projectCanvasGenerationSubmission, rebaseCanvasGenerationTarget } from "@/lib/canvas/canvas-generation-live-target";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData, type CanvasNodeMetadata } from "@/types/canvas";
import { normalizeVideoGenerationCount } from "@/lib/video-generation-options";

import { canvasGenerationFailureMetadata } from "./canvas-generation-failure";
import { isCanvasLeaveAbort, type CanvasGenerationExecution } from "./canvas-generation-executor-types";

const NODE_STATUS_LOADING = "loading" as const;
const NODE_STATUS_SUCCESS = "success" as const;

export { clearInPlaceMediaOutputMetadata };

export async function executeVideoGeneration({
    resolveReferenceLinks,
    nodeId,
    sourceNode,
    canvasNodes,
    nodesRef,
    prompt,
    effectivePrompt,
    generationConfig,
    videoBatchCount,
    generationContext,
    controller,
    projectId,
    isActiveProject,
    canvasConnections,
    setNodes,
    setConnections,
    startGenerationRequest,
    finishGenerationRequest,
    bindGenerationTask,
    applyGenerationTaskResult,
    registerPendingNodeIds,
    onTargetSettled,
    showError,
    styleMetadata,
    skillMetadata,
    taskContext,
    retryContext,
    clientOperationId,
    onSubmissionPlan,
}: CanvasGenerationExecution, videoGenerationMetadata: CanvasNodeMetadata, runTask = runCanvasGenerationTaskToConsumer) {
    const isCanvasActive = () => !isActiveProject || isActiveProject();
    const count = normalizeVideoGenerationCount(videoBatchCount);
    const spec = nodeSizeFromRatio(generationConfig.size, NODE_DEFAULT_SIZE[CanvasNodeType.Video].width, NODE_DEFAULT_SIZE[CanvasNodeType.Video].height) || NODE_DEFAULT_SIZE[CanvasNodeType.Video];
    const hasSourceVideo = sourceNode?.type === CanvasNodeType.Video && Boolean(sourceNode.metadata?.content || sourceNode.metadata?.storageKey);
    const reuseSourceNode = canGenerateMediaInPlace(sourceNode, CanvasNodeType.Video) && (count === 1 || !hasSourceVideo);
    const isExistingVideoNode = hasSourceVideo && !reuseSourceNode;
    const submissions = Array.from({ length: count }, (_, index) => ({
        nodeId: index === 0 && reuseSourceNode ? nodeId : nanoid(),
        operationId: count > 1 && clientOperationId ? `${clientOperationId}:${index}` : clientOperationId,
    }));
    if (onSubmissionPlan) {
        if (!clientOperationId) throw new Error("生成提交缺少确认标识");
        await onSubmissionPlan({ sourceNodeId: nodeId, submissions: submissions.map(({ nodeId, operationId }) => ({ operationId: operationId!, outputNodeIds: [nodeId] })) });
        controller.signal.throwIfAborted();
        if (!isCanvasActive()) throw new DOMException("The canvas operation was abandoned", "AbortError");
        if (!(nodesRef?.current || canvasNodes).some(node => node.id === nodeId)) throw new Error("原节点已删除，未开始生成");
    }
    const versionRootId = count === 1 && isExistingVideoNode && sourceNode ? sourceNode.metadata?.versionOfNodeId || sourceNode.id : undefined;
    const parent = sourceNode?.position || { x: 0, y: 0 };
    const storedVideoProject = projectId ? useCanvasStore.getState().projects.find((project) => project.id === projectId) : undefined;
    const workingVideoConnections = storedVideoProject?.connections?.length ? storedVideoProject.connections : canvasConnections;
    const workingNodes = nodesRef?.current?.length ? nodesRef.current : storedVideoProject?.nodes?.length ? storedVideoProject.nodes : canvasNodes;
    const gap = 48;
    const newNodeCount = count - Number(reuseSourceNode);
    const preferredPosition = { x: parent.x + (sourceNode?.width || spec.width) + 96, y: parent.y };
    const batchPosition = count > 1 ? findAvailableGenerationGroupPosition(workingNodes, preferredPosition, {
        width: spec.width,
        height: newNodeCount * spec.height + (newNodeCount - 1) * gap,
    }) : preferredPosition;
    const videoNodes: CanvasNodeData[] = submissions.map(({ nodeId: targetId }, index) => {
        const reuse = reuseSourceNode && targetId === nodeId;
        const resultPosition = { ...batchPosition, y: batchPosition.y + (index - Number(reuseSourceNode)) * (spec.height + gap) };
        return {
            id: targetId,
            type: CanvasNodeType.Video,
            title: effectivePrompt.slice(0, 32) || "Generated Video",
            position: reuse ? sourceNode!.position : resultPosition,
            width: reuse ? sourceNode!.width : spec.width,
            height: reuse ? sourceNode!.height : spec.height,
            metadata: mediaResultMetadata("generated", {
                ...(reuse ? resetGenerationTaskMetadata(sourceNode?.metadata, NODE_STATUS_LOADING) : {}),
                ...canvasGenerationPromptMetadata(prompt, effectivePrompt),
                status: NODE_STATUS_LOADING,
                errorDetails: undefined,
                generationErrorCode: undefined,
                generationErrorSummary: undefined,
                generationProviderCode: undefined,
                taskFailureDiagnostics: undefined,
                outputParameterWarning: undefined,
                taskOutcome: undefined,
                failedPromptFingerprint: undefined,
                model: generationConfig.model,
                size: generationConfig.size,
                seconds: generationConfig.videoSeconds,
                vquality: generationConfig.vquality,
                generateAudio: generationConfig.videoGenerateAudio,
                watermark: generationConfig.videoWatermark,
                draft: generationConfig.videoDraft,
                references: generationReferenceUrls(generationContext),
                ...videoGenerationMetadata,
                ...styleMetadata,
                ...skillMetadata,
                generatedFromNodeId: nodeId,
            }),
        };
    });
    registerPendingNodeIds(submissions.map(({ nodeId }) => nodeId));
    // 待生成版本先加入版本族，但只有成功结果才能替换当前主版本。
    const applyVideoNodes = (current: CanvasNodeData[]): CanvasNodeData[] => {
        if (reuseSourceNode) return [...current.map((node) => node.id === nodeId ? rebaseCanvasGenerationTarget(node, videoNodes[0], sourceNode) : node), ...videoNodes.slice(1)];
        if (!versionRootId) return [...current.map((node) => node.id === nodeId ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_SUCCESS } } : node), ...videoNodes];
        const rootId = versionRootId;
        const nextLabel = nextCanvasVersionLabel(rootId, current);
        const hasPrimaryVersion = current.some((node) => (node.metadata?.versionOfNodeId || node.id) === rootId && node.metadata?.versionPrimary);
        return [
            ...current.map((node) => {
                if ((node.metadata?.versionOfNodeId || node.id) !== rootId) return node;
                return { ...node, metadata: { ...node.metadata, versionOfNodeId: rootId, versionLabel: node.metadata?.versionLabel || "A", versionPrimary: node.metadata?.versionPrimary || (!hasPrimaryVersion && node.id === nodeId), status: node.id === nodeId ? NODE_STATUS_SUCCESS : node.metadata?.status } };
            }),
            { ...videoNodes[0], metadata: { ...videoNodes[0].metadata, versionOfNodeId: rootId, versionLabel: nextLabel, versionPrimary: false } },
        ];
    };
    const inheritedConnections = workingVideoConnections.filter((connection) => connection.toNodeId === nodeId);
    const newVideoConnections: CanvasConnection[] = submissions.flatMap(({ nodeId: targetId }) => {
        if (targetId === nodeId) return [];
        if (isExistingVideoNode || reuseSourceNode) {
            return inheritedConnections.map((connection) => ({ ...connection, id: nanoid(), toNodeId: targetId }));
        }
        return [{ id: nanoid(), fromNodeId: nodeId, toNodeId: targetId }];
    });
    if (workingNodes?.length) {
        const nextNodes = applyVideoNodes(workingNodes);
        const nextConnections = [...(workingVideoConnections || []), ...newVideoConnections];
        if (projectId) {
            useCanvasStore.getState().updateProject(projectId, { nodes: nextNodes, ...(newVideoConnections.length ? { connections: nextConnections } : {}) });
        }
        if (isCanvasActive()) {
            if (nodesRef) nodesRef.current = nextNodes;
            setNodes(nextNodes);
            if (newVideoConnections.length) setConnections(nextConnections);
        }
    } else if (isCanvasActive()) {
        setNodes(applyVideoNodes);
        // 重新生成已有视频时，新节点继承源视频的上游连接，与源视频保持并行关系，而不是作为其下游子节点。
        if (newVideoConnections.length) {
            setConnections((current) => [...current, ...newVideoConnections]);
        }
    }

    // Preparation may be registered under the same node as the first output.
    // Release that registration without aborting the batch's independent lifetime.
    if (count > 1) finishGenerationRequest(nodeId, controller);
    const targets = submissions.map((submission) => ({
        ...submission,
        targetController: count === 1 ? controller : new AbortController(),
    }));
    const activeTargets = new Set(targets.map(({ targetController }) => targetController));
    const referenceLifetime = count > 1 && resolveReferenceLinks ? new AbortController() : undefined;
    const referenceSignal = referenceLifetime ? combineAbortSignals([controller.signal, referenceLifetime.signal]) : undefined;
    const stopSharedReferences = () => {
        if (referenceLifetime && [...activeTargets].every((target) => target.signal.aborted)) referenceLifetime.abort();
    };

    const runVideoTask = async ({ nodeId: videoId, operationId, targetController }: (typeof targets)[number]) => {
        const signal = targetController === controller ? controller.signal : combineAbortSignals([controller.signal, targetController.signal]);
        const isCurrent = () => !signal.aborted && isCanvasActive();
        startGenerationRequest(videoId, nodeId, nodeId, targetController);
        if (referenceLifetime) targetController.signal.addEventListener("abort", stopSharedReferences, { once: true });
        try {
            await runTask(
                {
                    projectId,
                    nodeId: videoId,
                    ...retryContext,
                    ...(operationId ? { clientOperationId: operationId } : {}),
                    mode: "video",
                    resolveReferenceLinks: referenceSignal && resolveReferenceLinks
                        ? (references, _signal, target) => resolveReferenceLinks(references, referenceSignal, target)
                        : resolveReferenceLinks,
                    prompt: effectivePrompt,
                    config: generationConfig,
                    referenceImages: generationContext.referenceImages,
                    referenceVideos: generationContext.referenceVideos,
                    referenceAudios: generationContext.referenceAudios,
                    signal,
                    metadata: {
                        sourceNodeId: nodeId,
                        ...taskContext,
                        resolvedCharacterVersions: generationContext.resolvedCharacterVersions,
                        resolvedCharacterVoices: generationContext.resolvedCharacterVoices,
                        promptTemplateOperation: sourceNode?.metadata?.promptTemplateOperation,
                        promptTemplateVariables: sourceNode?.metadata?.promptTemplateVariables,
                        ...videoGenerationMetadata,
                        ...styleMetadata,
                        ...skillMetadata,
                    },
                },
                {
                    isCurrent,
                    onSubmission: (metadata) => {
                        if (!isCurrent()) return;
                        projectCanvasGenerationSubmission(nodesRef, setNodes, [videoId], metadata);
                    },
                    bindTask: (task) => bindGenerationTask(videoId, task),
                    consumeTask: (task) => applyGenerationTaskResult(videoId, task),
                },
            );
            return "fulfilled";
        } catch (error) {
            if (signal.aborted || isGenerationCanceled(error)) {
                if (isCanvasActive() && !isCanvasLeaveAbort(signal)) {
                    projectCancelledCanvasSubmission(nodesRef, setNodes, videoId);
                }
                if (count === 1) throw error;
                return "cancelled";
            }
            if (count === 1) throw error;
            if (!isCanvasActive()) return "cancelled";
            const failure = canvasGenerationFailureMetadata(error, { ...generationContext, mode: "video" });
            projectCanvasGenerationSubmission(nodesRef, setNodes, [videoId], { ...failure, status: "error" });
            return "failed";
        } finally {
            targetController.signal.removeEventListener("abort", stopSharedReferences);
            activeTargets.delete(targetController);
            stopSharedReferences();
            finishGenerationRequest(videoId, targetController);
            if (count > 1) onTargetSettled?.(videoId);
        }
    };
    const outcomes = await Promise.all(targets.map(runVideoTask));
    const failures = outcomes.filter((outcome) => outcome === "failed").length;
    if (failures && !controller.signal.aborted && isCanvasActive()) {
        showError(`${failures} 条视频未完成，可在相应节点查看原因。`);
    }
    return outcomes.includes("fulfilled");
}

export async function executeAudioGeneration({
    resolveReferenceLinks,
    nodeId,
    sourceNode,
    canvasNodes,
    canvasConnections,
    nodesRef,
    prompt,
    effectivePrompt,
    generationConfig,
    generationContext,
    controller,
    projectId,
    isActiveProject,
    setNodes,
    setConnections,
    startGenerationRequest,
    finishGenerationRequest,
    bindGenerationTask,
    applyGenerationTaskResult,
    registerPendingNodeIds,
    taskContext,
    styleMetadata,
    skillMetadata,
    retryContext,
    clientOperationId,
    audioOperation,
    persistedAudioModel,
}: CanvasGenerationExecution) {
    const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Audio];
    const reuseSourceNode = canGenerateMediaInPlace(sourceNode, CanvasNodeType.Audio);
    const isExistingAudioNode = sourceNode?.type === CanvasNodeType.Audio && Boolean(sourceNode.metadata?.content);
    const audioId = reuseSourceNode ? nodeId : nanoid();
    const parent = sourceNode?.position || { x: 0, y: 0 };
    const metadataAudioConfig = persistedAudioModel
        ? { ...generationConfig, model: persistedAudioModel, audioModel: persistedAudioModel }
        : generationConfig;
    const audioNode: CanvasNodeData = {
        id: audioId,
        type: CanvasNodeType.Audio,
        title: effectivePrompt.slice(0, 32) || "Generated Audio",
        position: reuseSourceNode ? sourceNode!.position : { x: parent.x + (sourceNode?.width || spec.width) + 96, y: parent.y + ((sourceNode?.height || spec.height) - spec.height) / 2 },
        width: reuseSourceNode ? sourceNode!.width : spec.width,
        height: reuseSourceNode ? sourceNode!.height : spec.height,
        metadata: mediaResultMetadata("generated", {
            ...(reuseSourceNode ? clearInPlaceMediaOutputMetadata(sourceNode?.metadata) : {}),
            ...canvasGenerationPromptMetadata(prompt, effectivePrompt),
            status: NODE_STATUS_LOADING,
            references: generationReferenceUrls(generationContext),
            ...buildAudioGenerationMetadata(metadataAudioConfig),
            boundEntityVersions: styleMetadata?.boundEntityVersions,
            ...skillMetadata,
            generatedFromNodeId: nodeId,
        }),
    };
    registerPendingNodeIds([audioId]);
    const applyAudioNodes = (current: CanvasNodeData[]): CanvasNodeData[] =>
        reuseSourceNode ? current.map((node) => (node.id === nodeId ? rebaseCanvasGenerationTarget(node, audioNode, sourceNode) : node)) : [...current.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_SUCCESS } } : node)), audioNode];
    const newAudioConnection: CanvasConnection | null = !reuseSourceNode && !isExistingAudioNode ? { id: nanoid(), fromNodeId: nodeId, toNodeId: audioId } : null;
    const storedAudioProject = projectId ? useCanvasStore.getState().projects.find((project) => project.id === projectId) : undefined;
    const workingAudioConnections = storedAudioProject?.connections?.length ? storedAudioProject.connections : canvasConnections;
    const workingNodes = nodesRef?.current?.length ? nodesRef.current : storedAudioProject?.nodes?.length ? storedAudioProject.nodes : canvasNodes;
    if (workingNodes?.length) {
        const nextNodes = applyAudioNodes(workingNodes);
        const nextConnections = newAudioConnection ? [...(workingAudioConnections || []), newAudioConnection] : workingAudioConnections;
        if (projectId) {
            useCanvasStore.getState().updateProject(projectId, newAudioConnection ? { nodes: nextNodes, connections: nextConnections } : { nodes: nextNodes });
        }
        if (!isActiveProject || isActiveProject()) {
            if (nodesRef) nodesRef.current = nextNodes;
            setNodes(nextNodes);
            if (newAudioConnection) setConnections(nextConnections);
        }
    } else if (!isActiveProject || isActiveProject()) {
        setNodes(applyAudioNodes);
        if (newAudioConnection) setConnections((current) => [...current, newAudioConnection]);
    }

    startGenerationRequest(audioId, nodeId, nodeId, controller);
    const isCurrent = () => !controller.signal.aborted && (!isActiveProject || isActiveProject());
    try {
        await runCanvasGenerationTaskToConsumer(
            {
                projectId,
                nodeId: audioId,
                ...retryContext,
                ...(clientOperationId ? { clientOperationId } : {}),
                mode: "audio",
                resolveReferenceLinks,
                prompt: effectivePrompt,
                config: generationConfig,
                referenceImages: generationContext.referenceImages,
                referenceVideos: generationContext.referenceVideos,
                referenceAudios: generationContext.referenceAudios,
                signal: controller.signal,
                metadata: {
                    sourceNodeId: nodeId,
                    ...taskContext,
                    ...(audioOperation ? { audioOperation } : {}),
                    ...(generationConfig.audioSampleRate ? { audioSampleRate: generationConfig.audioSampleRate } : {}),
                    resolvedCharacterVersions: generationContext.resolvedCharacterVersions,
                    resolvedCharacterVoiceKey: generationContext.resolvedCharacterVoices[0]?.voiceKey,
                    ...(styleMetadata?.boundEntityVersions ? { boundEntityVersions: styleMetadata.boundEntityVersions } : {}),
                    ...skillMetadata,
                },
            },
            {
                isCurrent,
                onSubmission: (metadata) => {
                    if (!isCurrent()) return;
                    projectCanvasGenerationSubmission(nodesRef, setNodes, [audioId], metadata);
                },
                bindTask: (task) => bindGenerationTask(audioId, task),
                consumeTask: (task) => applyGenerationTaskResult(audioId, task),
            },
        );
    } finally {
        finishGenerationRequest(audioId, controller);
    }
}
