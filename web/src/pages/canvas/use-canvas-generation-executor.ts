import { isCanvasNodeGenerating } from "@/lib/canvas/canvas-node-task-state";
import { createClientId } from "@/lib/client-id";
import { useCallback, useRef, type Dispatch, type SetStateAction } from "react";
import { App } from "antd";

import { compileNodeGenerationReferences, buildNodeGenerationContext, hydrateNodeGenerationContext } from "@/components/canvas/canvas-node-generation";
import type { CanvasNodeGenerationMode } from "@/components/canvas/canvas-node-prompt-panel";
import { buildVideoGenerationMetadata, isGenerationCanceled, MISSING_GENERATION_TASK_IDENTITY_DETAILS } from "@/lib/canvas/canvas-project-generation";
import { buildConfirmedGenerationConfig } from "./canvas-assistant-proposal-execution";
import type { ConfirmedGenerationInputs } from "./canvas-assistant-proposal-snapshot";
import { canReleaseCanvasGenerationSource, canvasGenerationPromptMetadata, canvasGenerationRequestFingerprint, runCanvasGenerationSubmissionOnce } from "@/lib/canvas/canvas-generation-submission";
import { canvasVideoOperationPreference, normalizeAudioConfigForEffectiveModel, resolvedCanvasGenerationRequirements, supportsCanvasVideoReferenceModes } from "@/lib/canvas/canvas-generation-config";
import { isGenerationTaskCapacityError } from "@/lib/canvas/canvas-generation-batch";
import { buildPortraitTexturePrompt } from "@/lib/canvas/canvas-portrait-texture";
import { composeMidjourneyPrompt, isMidjourneyImageModel } from "@/lib/midjourney-image";
import { buildCameraPrompt } from "@/lib/canvas/camera-prompt-library";
import { buildTextRewritePrompt } from "@/lib/prompts";
import { resolveCanvasStyleExecution } from "@/lib/canvas/canvas-style-execution";
import { generationErrorMessage } from "@/lib/generation-error";
import { navigateToSettings } from "@/lib/settings-navigation";
import { applyAudioCharacterVoiceAndRefs, shouldPrependAudioCharacterBindings } from "@/lib/audio-generation";
import { audioModelReferenceLimits, resolveEffectiveAudioNodeState } from "@/lib/audio-mode-bundle";
import { renderAudioCharacterVoiceBindings } from "@/lib/canvas/generation-reference-contract";
import { buildBoundEntityVersionSnapshots, countCharacterCardVoiceSamples } from "@/lib/entity-card";
import { audioSubmissionCompatibilityError, imageModelAllowsEmptyPrompt, modelGroupReferenceLimits, modelRequestOptions, resolvedAudioSpeechProfile, type ModelRequirements } from "@/lib/model-selection";
import { referencedAssetIdsInPrompt } from "@/lib/canvas/canvas-resource-references";
import type { Skill } from "@/services/api/skills";
import { skillRuntime } from "@/services/skill-runtime";
import { loadWorkspaceAssetsForUse } from "@/services/workspace-asset-read";
import { recordDiagnosticEvent } from "@/services/diagnostics/client-diagnostics";
import { findGenerationTaskByOperation, queryGenerationTask, waitForGenerationTask, type GenerationTask } from "@/services/api/task-center";
import { useConfigStore, useEffectiveConfig, resolveModelRequestConfig } from "@/stores/use-config-store";
import { seedanceReferenceRatioWarning } from "@/lib/seedance-channel-warning";
import { useAssetStore, type Asset } from "@/stores/use-asset-store";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData, type CanvasNodeMetadata, type CanvasVideoReferenceMode } from "@/types/canvas";

import { executeImageGeneration } from "./canvas-image-generation-executor";
import { executeAudioGeneration, executeVideoGeneration } from "./canvas-media-generation-executors";
import { executeTextGeneration } from "./canvas-text-generation-executor";
import { isCanvasLeaveAbort } from "./canvas-generation-executor-types";
import type { CanvasOwnerLifetime } from "./canvas-owner-epoch";
import { canvasGenerationFailureMetadata, canvasImagePendingResultMessage } from "./canvas-generation-failure";
import { canvasNodeHasPendingOutcomeResult, isNodeRegenerateBlocked, isNodeRegenerateConfirm, notChargedTaskOutcome, readNodeTaskOutcome, taskOutcomeCopy } from "@/lib/task-outcome";
import { createReferenceLinkResolver } from "@/components/generation-reference-links";
import { emitPluginEvent } from "@/lib/plugins/plugin-events";
import { runGenerationBeforeSubmitHooks } from "@/lib/plugins/slot-registry";
import { confirmCanvasGeneration, waitForCanvasPreparation } from "./canvas-generation-preflight";
import { useCreationPreferencesStore } from "@/stores/use-creation-preferences-store";
import { startOperation } from "@/stores/use-operation-progress";
import type { CanvasPageUiStoreHook } from "@/stores/canvas/use-canvas-page-ui-store";

type UseCanvasGenerationExecutorOptions = {
    pageUi: CanvasPageUiStoreHook;
    projectId: string;
    ownerLifetime?: CanvasOwnerLifetime;
    getLiveProjectId?: () => string;
    domainProjectId?: string;
    addedSkills: Skill[];
    assets: Asset[];
    nodesRef: { current: CanvasNodeData[] };
    connectionsRef: { current: CanvasConnection[] };
    setNodes: Dispatch<SetStateAction<CanvasNodeData[]>>;
    setConnections: Dispatch<SetStateAction<CanvasConnection[]>>;
    setRunningNodeId: Dispatch<SetStateAction<string | null>>;
    startGenerationRequest: (targetNodeId: string, originNodeId: string, runningId?: string, controller?: AbortController) => AbortController;
    finishGenerationRequest: (targetNodeId: string, controller: AbortController) => void;
    bindGenerationTask: (targetNodeId: string, task: GenerationTask) => void;
    applyGenerationTaskResult: (targetNodeId: string, task: GenerationTask) => Promise<void>;
};

const NODE_STATUS_IDLE = "idle" as const;
const NODE_STATUS_LOADING = "loading" as const;
const NODE_STATUS_SUCCESS = "success" as const;
const NODE_STATUS_ERROR = "error" as const;

export type CanvasNodeGenerationOptions = {
    rememberVideoDefaults?: boolean;
    confirmedModelKey?: string;
    confirmedInputs?: ConfirmedGenerationInputs;
    /** 一次确认的稳定身份。重复提交必须复用，服务端据此回读原任务。 */
    clientOperationId?: string;
    controller?: AbortController;
    waitForTaskCapacity?: boolean;
    context?: { conversationId?: string; messageId?: string };
    retryContext?: { retryOf: string; attemptGroupId: string; clientOperationId: string };
    onTaskUpdate?: (task: GenerationTask) => void;
    onSubmissionPlan?: (manifest: import("@/services/api/assistant-continuation").AssistantSubmissionManifest) => Promise<void>;
    skipDuplicateConfirmation?: boolean;
};

export function useCanvasGenerationExecutor({
    pageUi,
    projectId,
    ownerLifetime,
    getLiveProjectId,
    domainProjectId,
    addedSkills,
    assets,
    nodesRef,
    connectionsRef,
    setNodes,
    setConnections,
    setRunningNodeId,
    startGenerationRequest,
    finishGenerationRequest,
    bindGenerationTask,
    applyGenerationTaskResult,
}: UseCanvasGenerationExecutorOptions) {
    const { message, modal } = App.useApp();
    const effectiveConfig = useEffectiveConfig();
    const isAiConfigReady = useConfigStore((state) => state.isAiConfigReady);
    const submissionLocksRef = useRef(new Map<string, Promise<unknown>>());
    const confirmDuplicateSubmission = useCallback(
        (signal: AbortSignal) =>
            confirmCanvasGeneration((callbacks) => modal.confirm({
                    title: "再次生成相同内容？",
                    content: "当前节点已使用相同提示词、模型、参数和参考素材提交过任务。再次生成会新建任务，并可能再次消耗积分。",
                    okText: "仍然生成",
                    cancelText: "取消",
                    centered: true,
                    ...callbacks,
                }), signal),
        [modal],
    );

    return useCallback(
        (nodeId: string, mode: CanvasNodeGenerationMode, prompt: string, options?: CanvasNodeGenerationOptions) =>
            runCanvasGenerationSubmissionOnce(
                submissionLocksRef.current,
                nodeId,
                async (releaseSubmission) => {
                    const capturedOwner = ownerLifetime?.capture(projectId);
                    const isActiveProject = () =>
                        capturedOwner
                            ? ownerLifetime!.matches(capturedOwner, getLiveProjectId ? getLiveProjectId() : projectId)
                            : getLiveProjectId
                              ? getLiveProjectId() === projectId
                              : true;
                    let stage = "validation";
                    const attemptId = createClientId();
                    let preparing = false;
                    let preparationProgress: ReturnType<typeof startOperation> | undefined;
                    let sourceReleased = false;
                    let selectedModel = options?.confirmedModelKey || "";
                    let refSummary = "";
                    const startedAt = performance.now();
                    const diagnostic = (code: string, level: "info" | "warning" | "error" = "info", detail = "") => {
                        const meta = [ `mode=${mode}`, selectedModel ? `model=${selectedModel}` : "", refSummary, detail ].filter(Boolean).join(" ");
                        recordDiagnosticEvent({
                            category: "action", level, code, reason: stage, canvasId: projectId, requestId: attemptId,
                            message: meta ? `画布生成提交：${code} (${meta})` : `画布生成提交：${code}`, durationMs: Math.round(performance.now() - startedAt),
                        });
                    };
                    diagnostic("generation_submit_started");
                    const controller = options?.controller ?? new AbortController();
                    const preparationMessageKey = `canvas-generation-preparation-${attemptId}`;
                    const setPreflightNotice = (errText: string) => {
                        if (!isActiveProject()) return;
                        setNodes((current) =>
                            isActiveProject()
                                ? current.map((node) => node.id === nodeId
                                      ? { ...node, metadata: { ...node.metadata, generationPreflightError: errText } }
                                      : node)
                                : current,
                        );
                    };
                    const reportError = (error: unknown) => {
                        if (controller.signal.aborted || isGenerationCanceled(error)) return;
                        const errText = generationErrorMessage(error);
                        diagnostic(error instanceof Error && error.name === "CanvasPreparationTimeoutError" ? "generation_preflight_timeout" : "generation_preflight_failed", "error", errText);
                        if (["validation", "references", "skills", "parameters"].includes(stage)) {
                            setPreflightNotice(errText);
                        }
                        message.error(errText);
                    };
                    try {
                        controller.signal.throwIfAborted();
                        const frozen = structuredClone(options?.confirmedInputs ?? { nodes: nodesRef.current, connections: connectionsRef.current, config: effectiveConfig, assets, skills: addedSkills });
                        const inputNodes = frozen.nodes;
                        const inputConnections = frozen.connections;
                        const inputConfig = frozen.config;
                        let inputAssets = frozen.assets;
                        const inputSkills = frozen.skills;
                        const sourceNode = inputNodes.find((node) => node.id === nodeId);
                        const rememberVideoReferenceMode = options?.rememberVideoDefaults && sourceNode?.type === CanvasNodeType.Video;
                        const preferredReferenceMode = rememberVideoReferenceMode
                            ? useCreationPreferencesStore.getState().preferences.videoReferenceMode ?? "all"
                            : undefined;
                        const pendingSubmissions = nodesRef.current.filter((node) => (node.id === nodeId || node.metadata?.generatedFromNodeId === nodeId) && ["submitting", "unknown"].includes(node.metadata?.generationSubmissionState || ""));
                        if (pendingSubmissions.length) {
                            startGenerationRequest(nodeId, nodeId, nodeId, controller);
                            for (const target of pendingSubmissions) {
                                const taskId = target.metadata?.taskId;
                                const operationId = target.metadata?.taskClientOperationId;
                                if (!taskId && !operationId?.trim()) throw new Error(MISSING_GENERATION_TASK_IDENTITY_DETAILS);
                                const task = taskId
                                    ? await queryGenerationTask(taskId, { signal: controller.signal })
                                    : await findGenerationTaskByOperation(operationId!, projectId, controller.signal);
                                controller.signal.throwIfAborted();
                                if (!task) {
                                    if (!taskId) {
                                        // findGenerationTaskByOperation only returns undefined on authoritative 404 (network/5xx throws).
                                        // Release stale submission markers so the user can regenerate instead of looping forever.
                                        if (isActiveProject()) {
                                            setNodes((current) =>
                                                current.map((item) =>
                                                    item.id === target.id && item.metadata?.taskClientOperationId === operationId
                                                        ? {
                                                              ...item,
                                                              metadata: {
                                                                  ...item.metadata,
                                                                  status: "error" as const,
                                                                  generationSubmissionState: undefined,
                                                                  taskClientOperationId: undefined,
                                                                  taskOutcome: notChargedTaskOutcome(),
                                                                  taskStage: undefined,
                                                                  errorDetails: "上次提交没有找到，可以重新生成",
                                                              },
                                                          }
                                                        : item,
                                                ),
                                            );
                                        }
                                        const releaseText = "上次提交未送达，已解除占用，可以直接重新生成";
                                        setPreflightNotice(releaseText);
                                        message.info(releaseText);
                                        continue;
                                    }
                                    const warningText = "尚未查到上次提交的任务，请稍后再查询，暂勿重新生成";
                                    setPreflightNotice(warningText);
                                    message.warning(warningText);
                                    continue;
                                }
                                if (task.projectId && task.projectId !== projectId) throw new Error("生成任务不属于当前画布");
                                bindGenerationTask(target.id, task);
                                const completed = await waitForGenerationTask(task.id, { signal: controller.signal, initialTask: task, onTaskUpdate: (update) => bindGenerationTask(target.id, update) });
                                controller.signal.throwIfAborted();
                                await applyGenerationTaskResult(target.id, completed);
                            }
                            return;
                        }
                        const liveNode = nodesRef.current.find((node) => node.id === nodeId);
                        const guardNode = liveNode ?? sourceNode;
                        if (mode === "image" && (canvasNodeHasPendingOutcomeResult(guardNode, nodesRef.current) || canvasNodeHasPendingOutcomeResult(sourceNode, inputNodes))) {
                            diagnostic("generation_pending_result", "warning");
                            const pendingText = canvasImagePendingResultMessage(guardNode, nodesRef.current);
                            setPreflightNotice(pendingText);
                            message.warning(pendingText);
                            return;
                        }
                        if (isCanvasNodeGenerating(liveNode)) {
                            diagnostic("generation_task_active", "warning");
                            message.info("该节点的生成任务仍在进行中，请等待完成后再生成");
                            return;
                        }
                        if (isNodeRegenerateBlocked(guardNode?.metadata) || isNodeRegenerateBlocked(sourceNode?.metadata)) {
                            diagnostic("generation_retry_blocked", "warning");
                            const blockedMeta = isNodeRegenerateBlocked(guardNode?.metadata) ? guardNode?.metadata : sourceNode?.metadata;
                            const blockedText = blockedMeta?.errorDetails || taskOutcomeCopy(readNodeTaskOutcome(blockedMeta)).message;
                            setPreflightNotice(blockedText);
                            message.warning(blockedText);
                            return;
                        }
                        if (sourceNode?.type === CanvasNodeType.Video && sourceNode.metadata?.videoEditOperation === "concat") {
                            diagnostic("generation_concat_source", "warning");
                            const concatText = "合并成片节点不直接重新生成，请重新选择源视频合并";
                            setPreflightNotice(concatText);
                            message.info(concatText);
                            return;
                        }
                        let generationConfig: ReturnType<typeof buildConfirmedGenerationConfig>;
                        try {
                            generationConfig = buildConfirmedGenerationConfig(inputConfig, sourceNode, mode, undefined, options?.confirmedModelKey);
                            selectedModel = generationConfig.model;
                        } catch (error) {
                            reportError(error);
                            return;
                        }
                        const hasLiveBatchChildren =
                            sourceNode?.type === CanvasNodeType.Image && (sourceNode.metadata?.batchChildIds || []).some((childId) => inputNodes.some((node) => node.id === childId && node.metadata?.batchRootId === sourceNode.id));
                        const hasStaleImageBatchState =
                            mode === "image" && sourceNode?.type === CanvasNodeType.Image && !sourceNode.metadata?.content && Boolean(sourceNode.metadata?.isBatchRoot || sourceNode.metadata?.batchChildIds?.length) && !hasLiveBatchChildren;
                        if (hasStaleImageBatchState) {
                            setNodes((current) =>
                                current.map((node) => {
                                    if (node.id !== sourceNode.id) return node;
                                    const metadata = { ...node.metadata };
                                    delete metadata.isBatchRoot;
                                    delete metadata.batchChildIds;
                                    delete metadata.primaryImageId;
                                    delete metadata.imageBatchExpanded;
                                    delete metadata.batchUsesReferenceImages;
                                    return { ...node, metadata };
                                }),
                            );
                        }
                        if (!isAiConfigReady(generationConfig, generationConfig.model)) {
                            diagnostic("generation_config_missing", "warning");
                            navigateToSettings({ continueCreation: true });
                            return;
                        }

                        const sourceTextContent = sourceNode?.type === CanvasNodeType.Text ? sourceNode.metadata?.content?.trim() || "" : "";
                        const editingTextNode = mode === "text" && Boolean(sourceTextContent);
                        let generationPrompt = mode === "image" && sourceNode?.metadata?.portraitTexture ? buildPortraitTexturePrompt(prompt, sourceNode.metadata.portraitTexture) : prompt;
                        if (mode === "image" && sourceNode?.metadata?.cameraControl?.enabled) {
                            const cameraControl = sourceNode.metadata.cameraControl;
                            const cameraPrompt = buildCameraPrompt({ cameraId: cameraControl.camera, lensId: cameraControl.lens, focalLengthMm: cameraControl.focalLength, apertureF: cameraControl.aperture });
                            generationPrompt = `${generationPrompt}\n${cameraPrompt}`;
                        }
                        const isPreparingEmptyImage = mode === "image" && sourceNode?.type === CanvasNodeType.Image && !sourceNode.metadata?.content;

                        let rawGenerationContext: Awaited<ReturnType<typeof hydrateNodeGenerationContext>>;
                        let audioOperation: "synthesize" | "video_dubbing" | undefined;
                        let persistedAudioModel: string | undefined;
                        startGenerationRequest(nodeId, nodeId, nodeId, controller);
                        preparing = true;
                        setRunningNodeId(nodeId);
                        if (mode === "video") preparationProgress = startOperation("准备视频素材", { target: { projectId, nodeId }, detail: "正在准备参考素材" });
                        else message.loading({ key: preparationMessageKey, content: "正在准备参考素材…", duration: 0 });
                        stage = "references";
                        setNodes((current) => current.map((node) => node.id === nodeId && node.metadata?.generationPreflightError
                            ? { ...node, metadata: { ...node.metadata, generationPreflightError: undefined } }
                            : node));
                        diagnostic("generation_preflight_stage");
                        // 视频协议只保留输入框文本（显式 @文本 引用仍会展开为真实内容）。
                        const promptOnly = mode === "video";
                        try {
                            // 素材库列表按需加载，显式引用不能仅凭是否出现在列表中判断失效。
                            const missingAssetIds = referencedAssetIdsInPrompt(generationPrompt).filter((id) => !inputAssets.some((asset) => asset.id === id));
                            if (missingAssetIds.length) {
                                await waitForCanvasPreparation(() => loadWorkspaceAssetsForUse(missingAssetIds), controller.signal);
                                const loaded = useAssetStore.getState().assets.filter((asset) => missingAssetIds.includes(asset.id));
                                inputAssets = [...inputAssets, ...structuredClone(loaded)];
                            }
                            const baseContext = buildNodeGenerationContext(
                                nodeId,
                                inputNodes,
                                inputConnections,
                                editingTextNode ? buildTextRewritePrompt(sourceTextContent, prompt) : generationPrompt,
                                inputAssets,
                                promptOnly,
                                { preserveMediaBindings: mode === "video" },
                            );
                            const baseCharacterVoiceAudioCount = countCharacterCardVoiceSamples(baseContext.characterReferences, inputAssets, inputNodes);
                            const requirements = generationModelRequirements(mode, baseContext, sourceNode, generationConfig, preferredReferenceMode, true, baseCharacterVoiceAudioCount, false);
                            if (requirements?.input) {
                                const { imageCount = 0, videoCount = 0, audioCount = 0, characterCount = 0 } = requirements.input;
                                refSummary = `refs=i:${imageCount},v:${videoCount},a:${audioCount},c:${characterCount}`;
                            }
                            generationConfig = buildConfirmedGenerationConfig(inputConfig, sourceNode, mode, requirements, options?.confirmedModelKey);
                            selectedModel = generationConfig.model;
                            const referenceLimits = mode === "audio"
                                ? audioModelReferenceLimits(inputConfig, generationConfig.model)
                                : modelGroupReferenceLimits(inputConfig, generationConfig.model, mode, requirements);
                            const includeCharacterVoiceSamples = (mode === "video" || mode === "audio") && Boolean(referenceLimits?.maxAudios);
                            rawGenerationContext = await waitForCanvasPreparation(() => hydrateNodeGenerationContext(baseContext, projectId, domainProjectId, mode, includeCharacterVoiceSamples, !promptOnly && mode !== "audio", referenceLimits), controller.signal);
                            const hydratedCharacterVoiceAudioCount = (rawGenerationContext.characterReferenceBindings || []).filter((item) => item.audioIds.length > 0).length;
                            const hydratedRequirements = generationModelRequirements(mode, rawGenerationContext, sourceNode, generationConfig, preferredReferenceMode, mode === "audio", hydratedCharacterVoiceAudioCount, true);
                            if (hydratedRequirements?.input) {
                                const { imageCount = 0, videoCount = 0, audioCount = 0, characterCount = 0 } = hydratedRequirements.input;
                                refSummary = `refs=i:${imageCount},v:${videoCount},a:${audioCount},c:${characterCount}`;
                            }
                            generationConfig = buildConfirmedGenerationConfig(inputConfig, sourceNode, mode, hydratedRequirements, options?.confirmedModelKey);
                            selectedModel = generationConfig.model;
                            if (mode === "audio" && hydratedRequirements.input) {
                                const audioState = resolveEffectiveAudioNodeState({
                                    config: inputConfig,
                                    modelOption: generationConfig.model,
                                    node: sourceNode,
                                    inputSummary: hydratedRequirements.input,
                                    referenceVideos: rawGenerationContext.referenceVideos,
                                    referenceAudios: rawGenerationContext.referenceAudios,
                                });
                                if (audioState.bundle) {
                                    if (audioState.compatibilityError) throw new Error(audioState.compatibilityError);
                                    if (audioState.effectiveOperation === "stem_separation") {
                                        throw new Error("请直接在当前音频节点点击「开始分离」提交声音分离任务");
                                    }
                                    if (audioState.effectiveOperation === "video_translation") {
                                        throw new Error("请直接在当前音频节点点击「开始翻译」提交视频翻译任务");
                                    }
                                    if (audioState.effectiveOperation === "video_dubbing") {
                                        persistedAudioModel = generationConfig.model;
                                        audioOperation = "video_dubbing";
                                        generationConfig = normalizeAudioConfigForEffectiveModel(
                                            inputConfig,
                                            generationConfig,
                                            audioState.effectiveModelOption,
                                        );
                                        selectedModel = generationConfig.model;
                                    }
                                } else {
                                    const compatibilityError = audioSubmissionCompatibilityError(inputConfig, generationConfig.model, hydratedRequirements.input);
                                    if (compatibilityError) throw new Error(compatibilityError);
                                }
                            }
                        } catch (error) {
                            reportError(error);
                            return;
                        }

                        let skillExecution: Awaited<ReturnType<typeof skillRuntime.prepare<"canvas">>>;
                        stage = "skills";
                        diagnostic("generation_preflight_stage");
                        try {
                            skillExecution = await waitForCanvasPreparation(() => skillRuntime.prepare({ profile: "canvas", prompt: rawGenerationContext.prompt, skills: inputSkills }), controller.signal);
                        } catch (error) {
                            reportError(error);
                            return;
                        }
                        let effectivePrompt = skillExecution.prompt.trim();
                        let videoGenerationMetadata: CanvasNodeMetadata | undefined;
                        if (mode === "video") {
                            const connectedImageNodeIds = rawGenerationContext.referenceImages.map((image) => image.id);
                            const operation = canvasVideoOperationPreference(generationConfig, sourceNode, {
                                textCount: rawGenerationContext.textCount,
                                imageCount: rawGenerationContext.imageCount,
                                videoCount: rawGenerationContext.videoCount,
                                audioCount: rawGenerationContext.audioCount,
                                characterCount: rawGenerationContext.characterReferences.length,
                            }, preferredReferenceMode, undefined, connectedImageNodeIds);
                            const videoSource = sourceNode && operation !== sourceNode.metadata?.videoEditOperation
                                ? { ...sourceNode, metadata: { ...sourceNode.metadata, videoEditOperation: operation } }
                                : sourceNode;
                            videoGenerationMetadata = buildVideoGenerationMetadata(videoSource, rawGenerationContext, generationConfig);
                            try {
                                rawGenerationContext = compileNodeGenerationReferences({ ...rawGenerationContext, prompt: effectivePrompt }, generationConfig, videoGenerationMetadata.videoEditOperation);
                                effectivePrompt = rawGenerationContext.prompt;
                            } catch (error) {
                                diagnostic("generation_reference_rejected", "error", generationErrorMessage(error));
                                modal.error({ title: "参考素材需要调整", content: generationErrorMessage(error) });
                                return;
                            }
                        } else if (
                            mode === "audio" &&
                            shouldPrependAudioCharacterBindings(
                                resolvedAudioSpeechProfile(inputConfig, generationConfig.model),
                                rawGenerationContext.characterReferenceBindings,
                            )
                        ) {
                            const audioBindingsNote = renderAudioCharacterVoiceBindings(rawGenerationContext.characterReferenceBindings || [], rawGenerationContext);
                            if (audioBindingsNote) effectivePrompt = [audioBindingsNote, effectivePrompt].filter(Boolean).join("\n\n");
                        }
                        stage = "parameters";
                        const boundEntityVersions = buildBoundEntityVersionSnapshots(rawGenerationContext.characterReferences, inputAssets, inputNodes);
                        let styleMetadata: Record<string, unknown> = { boundEntityVersions: boundEntityVersions.length ? boundEntityVersions : undefined };
                        if (mode === "image" || mode === "video" || mode === "audio") {
                            const hookResult = await runGenerationBeforeSubmitHooks({
                                nodeId,
                                nodeType: mode,
                                prompt: effectivePrompt,
                                model: generationConfig.model,
                                params: { size: generationConfig.size, quality: generationConfig.quality },
                                referenceImages: rawGenerationContext.referenceImages.map((item) => item.url || item.dataUrl || "").filter(Boolean),
                                metadata: sourceNode?.metadata as Record<string, unknown> | undefined,
                            });
                            effectivePrompt = hookResult.prompt;
                            if (hookResult.notifications.length > 0) {
                                for (const note of hookResult.notifications) {
                                    message.info(note);
                                }
                                styleMetadata = {
                                    ...styleMetadata,
                                    ...hookResult.metadata,
                                    pluginAdjustedBy: hookResult.adjustedByPlugins.map((item) => item.pluginName),
                                };
                            }
                        }
                        if (mode === "image" && !imageModelAllowsEmptyPrompt(generationConfig, generationConfig.model)) {
                            try {
                                const styleRuntime = resolveCanvasStyleExecution(inputNodes, sourceNode, effectivePrompt, generationConfig, mode);
                                if (styleRuntime) {
                                    effectivePrompt = styleRuntime.prompt;
                                    styleMetadata = { ...styleMetadata, styleProfileJson: styleRuntime.profileJson, styleExecutionPlan: styleRuntime.plan };
                                }
                            } catch (error) {
                                reportError(error);
                                return;
                            }
                        }
                        const generationContext = { ...rawGenerationContext, prompt: effectivePrompt };
                        if (isNodeRegenerateConfirm(sourceNode?.metadata) && modal?.confirm) {
                            const copy = taskOutcomeCopy(readNodeTaskOutcome(sourceNode?.metadata), undefined, {
                                providerCancelStatus: sourceNode?.metadata?.taskProviderCancelStatus,
                            });
                            stage = "duplicate_confirmation";
                            diagnostic("generation_confirmation_waiting");
                            const confirmed = await confirmCanvasGeneration(
                                (callbacks) =>
                                    modal.confirm({
                                        title: copy.confirmTitle || "确认重新生成？",
                                        content: copy.confirmContent || copy.message,
                                        okText: "确认重新生成",
                                        cancelText: "取消",
                                        centered: true,
                                        ...callbacks,
                                    }),
                                controller.signal,
                            );
                            if (!confirmed) {
                                diagnostic("generation_confirmation_cancelled");
                                return;
                            }
                        }
                        if (mode === "audio") {
                            const audioProfile = resolvedAudioSpeechProfile(inputConfig, generationConfig.model);
                            if (generationContext.characterReferences.length) {
                                const voiceSampleChars = (generationContext.characterReferenceBindings || []).filter((item) => item.audioIds.length > 0).length;
                                const hasVoiceSampleRefs = voiceSampleChars >= generationContext.characterReferences.length;
                                if (generationContext.characterReferences.length !== 1 && !hasVoiceSampleRefs) {
                                    reportError(new Error("角色配音一次只能引用一个角色卡"));
                                    return;
                                }
                                const voice = generationContext.resolvedCharacterVoices[0];
                                const hasReferenceMedia = generationContext.referenceImages.length > 0 || generationContext.referenceAudios.length > 0;
                                if (!voice && !hasReferenceMedia) {
                                    reportError(new Error("角色尚未绑定可用声音，无法创建角色配音任务"));
                                    return;
                                }
                                const applied = applyAudioCharacterVoiceAndRefs({
                                    profile: audioProfile,
                                    currentVoice: generationConfig.audioVoice,
                                    currentInstructions: generationConfig.audioInstructions,
                                    referenceAudioCount: generationContext.referenceAudios.length,
                                    characterCount: generationContext.characterReferences.length,
                                    characterVoice: voice,
                                    characterVoiceSampleInjected: voiceSampleChars > 0,
                                });
                                generationConfig = {
                                    ...generationConfig,
                                    audioVoice: applied.audioVoice,
                                    audioInstructions: applied.audioInstructions,
                                };
                                if (applied.notice) {
                                    message.info(applied.notice);
                                }
                            } else if (generationContext.referenceAudios.length > 0) {
                                const applied = applyAudioCharacterVoiceAndRefs({
                                    profile: audioProfile,
                                    currentVoice: generationConfig.audioVoice,
                                    currentInstructions: generationConfig.audioInstructions,
                                    referenceAudioCount: generationContext.referenceAudios.length,
                                    characterCount: 0,
                                });
                                generationConfig = {
                                    ...generationConfig,
                                    audioVoice: applied.audioVoice,
                                    audioInstructions: applied.audioInstructions,
                                };
                            }
                        }
                        if (!effectivePrompt && (mode === "text" || mode === "audio")) {
                            reportError(new Error("请输入生成内容"));
                            return;
                        }

                        const videoBatchCount = mode === "video" && options?.rememberVideoDefaults && !options.retryContext
                            ? Number(generationConfig.count) || 1
                            : 1;
                        const fingerprintPrompt = mode === "image" && isMidjourneyImageModel(generationConfig.model)
                            ? composeMidjourneyPrompt(effectivePrompt, generationConfig)
                            : effectivePrompt;
                        const requestFingerprint = canvasGenerationRequestFingerprint({
                            nodeId,
                            mode,
                            prompt: fingerprintPrompt,
                            model: generationConfig.model,
                            options: {
                                ...modelRequestOptions(generationConfig, mode),
                                ...(videoGenerationMetadata?.videoScenePreset ? { videoScenePreset: videoGenerationMetadata.videoScenePreset } : {}),
                                ...(videoGenerationMetadata?.videoStartFrameNodeId ? { videoStartFrameNodeId: videoGenerationMetadata.videoStartFrameNodeId } : {}),
                                ...(videoGenerationMetadata?.videoEndFrameNodeId ? { videoEndFrameNodeId: videoGenerationMetadata.videoEndFrameNodeId } : {}),
                                ...(videoGenerationMetadata?.videoMiddleFrameNodeId ? { videoMiddleFrameNodeId: videoGenerationMetadata.videoMiddleFrameNodeId } : {}),
                                ...(videoBatchCount > 1 ? { count: videoBatchCount } : {}),
                            },
                            operation: videoGenerationMetadata?.videoEditOperation ?? audioOperation ?? sourceNode?.metadata?.videoEditOperation,
                            audioInstructions: generationConfig.audioInstructions,
                            promptTemplateOperation: sourceNode?.metadata?.promptTemplateOperation,
                            promptTemplateVariables: sourceNode?.metadata?.promptTemplateVariables,
                            context: generationContext,
                        });
                        const duplicateConfirmationRequired = !options?.skipDuplicateConfirmation && !options?.retryContext && sourceNode?.metadata?.lastGenerationRequestFingerprint === requestFingerprint;
                        message.destroy(preparationMessageKey);
                        stage = "duplicate_confirmation";
                        if (duplicateConfirmationRequired) {
                            diagnostic("generation_confirmation_waiting");
                            if (!(await confirmDuplicateSubmission(controller.signal))) {
                                diagnostic("generation_confirmation_cancelled");
                                return;
                            }
                        }

                        const ratioWarning = mode === "video" ? seedanceReferenceRatioWarning({
                            ...resolveModelRequestConfig(generationConfig, generationConfig.model),
                            videoCount: generationContext.referenceVideos.length,
                            ratio: generationConfig.size,
                            operation: videoGenerationMetadata?.videoEditOperation ?? sourceNode?.metadata?.videoEditOperation,
                        }) : undefined;
                        if (ratioWarning) {
                            stage = "ratio_confirmation";
                            diagnostic("generation_confirmation_waiting");
                            const accepted = await confirmCanvasGeneration((callbacks) => modal.confirm({ ...ratioWarning, centered: true, ...callbacks }), controller.signal);
                            if (!accepted) {
                                diagnostic("generation_confirmation_cancelled");
                                return;
                            }
                        }

                        controller.signal.throwIfAborted();
                        if (!isActiveProject()) return;
                        if (mode === "video" && options?.rememberVideoDefaults) {
                            useCreationPreferencesStore.getState().confirmVideoSettings(generationConfig, sourceNode?.metadata?.videoH3Options);
                        }
                        stage = "dispatch";
                        preparationProgress?.dismiss();
                        diagnostic("generation_dispatch_started");
                        if (isPreparingEmptyImage) {
                            setNodes((current) =>
                                isActiveProject()
                                    ? current.map((node) =>
                                          node.id === nodeId
                                              ? {
                                                    ...node,
                                                    metadata: {
                                                        ...node.metadata,
                                                        prompt,
                                                        composerContent: prompt,
                                                        status: NODE_STATUS_LOADING,
                                                        taskStage: "正在准备生成任务",
                                                        taskProgress: 0,
                                                        taskCreatedAt: new Date().toISOString(),
                                                        errorDetails: undefined,
                                                        generationErrorCode: undefined,
                                                        generationErrorSummary: undefined,
                                                        generationProviderCode: undefined,
                                                        taskFailureDiagnostics: undefined,
                                                        taskOutcome: undefined,
                                                        failedPromptFingerprint: undefined,
                                                        failedInputFingerprint: undefined,
                                                    },
                                                }
                                              : node,
                                      )
                                    : current,
                            );
                        }

                        // 已有内容节点只是本次生成的来源；任务状态归新目标所有，不能覆盖已成功结果。
                        const markSourceStatus = !sourceNode?.metadata?.content && !editingTextNode;
                        const hasPreviousResult = Boolean(sourceNode?.metadata?.content || sourceNode?.metadata?.storageKey);
                        const statusPrompt = sourceNode?.type === CanvasNodeType.Config ? effectivePrompt : prompt;
                        if (markSourceStatus)
                            setNodes((current) =>
                                isActiveProject()
                                    ? current.map((node) =>
                                          node.id === nodeId
                                              ? {
                                                    ...node,
                                                    metadata: { ...node.metadata, ...canvasGenerationPromptMetadata(prompt, statusPrompt), status: NODE_STATUS_LOADING, errorDetails: undefined, generationErrorCode: undefined, generationErrorSummary: undefined, generationProviderCode: undefined, taskFailureDiagnostics: undefined, taskOutcome: undefined, failedPromptFingerprint: undefined, failedInputFingerprint: undefined },
                                                }
                                              : node,
                                      )
                                    : current,
                            );

                        let pendingNodeIds: string[] = [];
                        const boundTaskIds = new Set<string>();
                        const releasedTargets = new Set<string>();
                        const releaseSourceNode = () => {
                            if (sourceReleased || controller.signal.aborted) return;
                            sourceReleased = true;
                            preparing = false;
                            finishGenerationRequest(nodeId, controller);
                            setRunningNodeId((current) => current === nodeId ? null : current);
                            releaseSubmission();
                        };
                        const tryReleaseBatchSource = (targetNodeId: string) => {
                            if (sourceReleased || controller.signal.aborted || videoBatchCount <= 1) return;
                            if (!pendingNodeIds.length || pendingNodeIds.includes(nodeId)) return;
                            releasedTargets.add(targetNodeId);
                            if (pendingNodeIds.every((id) => releasedTargets.has(id))) releaseSourceNode();
                        };
                        const execution = {
                            pageUi,
                            projectId,
                            isActiveProject,
                            nodesRef,
                            nodeId,
                            sourceNode,
                            // 收费输入保持确认时的快照；目标节点写回必须使用当前画布。
                            // 另一目标可能已在重复生成确认等待期间完成，不能把整图回滚到旧结果。
                            canvasNodes: nodesRef.current,
                            canvasConnections: connectionsRef.current,
                            prompt,
                            effectivePrompt,
                            generationConfig,
                            videoBatchCount,
                            generationContext,
                            controller,
                            editingTextNode,
                            styleMetadata,
                            skillMetadata: skillExecution.metadata,
                            taskContext: options?.context,
                            retryContext: options?.retryContext,
                            onSubmissionPlan: options?.onSubmissionPlan,
                            clientOperationId:
                                options?.clientOperationId ||
                                options?.retryContext?.clientOperationId ||
                                (sourceNode?.metadata?.taskClientOperationId && !sourceNode?.metadata?.taskId ? sourceNode.metadata.taskClientOperationId : undefined) ||
                                `canvas:${createClientId()}`,
                            audioOperation,
                            persistedAudioModel,
                            setNodes,
                            setConnections,
                            startGenerationRequest,
                            finishGenerationRequest,
                            bindGenerationTask: (targetNodeId: string, task: GenerationTask) => {
                                const firstBinding = boundTaskIds.size === 0;
                                if (!boundTaskIds.has(task.id)) {
                                    boundTaskIds.add(task.id);
                                    recordDiagnosticEvent({ category: "task", level: "info", code: "generation_submission_bound", message: "画布提交已关联生成任务", requestId: attemptId, canvasId: projectId, taskId: task.id, canvasBinding: { source: "client", nodeId: targetNodeId, clientOperationId: task.clientOperationId } });
                                    emitPluginEvent("generation.submitted", { nodeId: targetNodeId, nodeType: mode, model: generationConfig.model, prompt: effectivePrompt, taskId: task.id });
                                }
                                bindGenerationTask(targetNodeId, task);
                                if (!sourceReleased && !controller.signal.aborted && canReleaseCanvasGenerationSource(nodeId, targetNodeId, task)) {
                                    if (videoBatchCount === 1) releaseSourceNode();
                                    else tryReleaseBatchSource(targetNodeId);
                                }
                                if (firstBinding && (!isActiveProject || isActiveProject())) setNodes((current) => {
                                    if (isActiveProject && !isActiveProject()) return current;
                                    const source = current.find((node) => node.id === nodeId);
                                    if (!source || source.metadata?.lastGenerationRequestFingerprint === requestFingerprint) return current;
                                    return current.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, lastGenerationRequestFingerprint: requestFingerprint } } : node));
                                });
                                options?.onTaskUpdate?.(task);
                            },
                            applyGenerationTaskResult,
                            showError: (content: string) => message.error(content),
                            resolveReferenceLinks: createReferenceLinkResolver(modal),
                            registerPendingNodeIds: (nodeIds: string[]) => {
                                pendingNodeIds = nodeIds;
                            },
                            onTargetSettled: tryReleaseBatchSource,
                        };

                        try {
                            if (mode === "image") await executeImageGeneration(execution);
                            else if (videoGenerationMetadata) {
                                if (!(await executeVideoGeneration(execution, videoGenerationMetadata))) return;
                                if (rememberVideoReferenceMode && supportsCanvasVideoReferenceModes(generationConfig, generationConfig.model)) {
                                    const operation = videoGenerationMetadata.videoEditOperation;
                                    if (operation === "reference_to_video" || operation === "image_to_video") {
                                        useCreationPreferencesStore.getState().rememberVideoReferenceMode(operation === "reference_to_video" ? "all" : "frames");
                                    }
                                }
                            }
                            else if (mode === "audio") await executeAudioGeneration(execution);
                            else await executeTextGeneration(execution);
                            emitPluginEvent("generation.completed", { nodeId, nodeType: mode });
                        } catch (error) {
                            if (isGenerationCanceled(error) || isCanvasLeaveAbort(controller.signal) || (isActiveProject && !isActiveProject())) return;
                            const failure = canvasGenerationFailureMetadata(error, { ...generationContext, mode });
                            emitPluginEvent("generation.failed", { nodeId, nodeType: mode, error: failure.errorDetails });
                            if (options?.waitForTaskCapacity && isGenerationTaskCapacityError(error)) {
                                setNodes((current) =>
                                    isActiveProject()
                                        ? current.map((node) => {
                                              if (node.id !== nodeId && !pendingNodeIds.includes(node.id)) return node;
                                              const metadata = { ...(node.metadata || {}), status: NODE_STATUS_IDLE, errorDetails: undefined };
                                              delete metadata.taskId;
                                              delete metadata.taskStatus;
                                              delete metadata.taskProgress;
                                              delete metadata.taskStage;
                                              delete metadata.taskCreatedAt;
                                              delete metadata.taskUpdatedAt;
                                              delete metadata.taskStartedAt;
                                              delete metadata.taskCompletedAt;
                                              delete metadata.taskDurationMs;
                                              return { ...node, metadata };
                                          })
                                        : current,
                                );
                                return;
                            }
                            message.error(failure.errorDetails);
                            setNodes((current) =>
                                isActiveProject()
                                    ? current.map((node) => {
                                          if (node.id !== nodeId && !pendingNodeIds.includes(node.id)) return node;
                                          if (node.id === nodeId && !pendingNodeIds.includes(node.id)) {
                                              if (sourceReleased) return node;
                                              if (hasPreviousResult) {
                                                  return { ...node, metadata: { ...node.metadata, status: NODE_STATUS_SUCCESS, errorDetails: undefined, generationErrorCode: undefined, generationErrorSummary: undefined, generationProviderCode: undefined, taskFailureDiagnostics: undefined, failedPromptFingerprint: undefined, failedInputFingerprint: undefined } };
                                              }
                                              if (!markSourceStatus) return node;
                                          }
                                          return { ...node, metadata: { ...node.metadata, status: NODE_STATUS_ERROR, ...failure } };
                                      })
                                    : current,
                            );
                        }
                    } catch (error) {
                        reportError(error);
                    } finally {
                        diagnostic(controller.signal.aborted ? "generation_submission_aborted" : "generation_submission_finished");
                        message.destroy(preparationMessageKey);
                        finishGenerationRequest(nodeId, controller);
                        preparationProgress?.dismiss();
                        if (preparing) setRunningNodeId((current) => current === nodeId ? null : current);
                    }
                },
                () => {
                    recordDiagnosticEvent({ category: "action", level: "warning", code: "generation_duplicate_click", canvasId: projectId, message: "该节点已有生成请求正在提交或执行" });
                    message.info({ key: `canvas-generation-submission-${nodeId}`, content: "该节点已有生成请求正在提交或执行，请勿重复点击" });
                },
            ),
        [
            addedSkills,
            applyGenerationTaskResult,
            bindGenerationTask,
            confirmDuplicateSubmission,
            domainProjectId,
            effectiveConfig,
            finishGenerationRequest,
            getLiveProjectId,
            isAiConfigReady,
            message,
            modal,
            nodesRef,
            ownerLifetime,
            connectionsRef,
            projectId,
            setConnections,
            setNodes,
            setRunningNodeId,
            startGenerationRequest,
        ],
    );
}


function generationModelRequirements(
    mode: CanvasNodeGenerationMode,
    input: Pick<Awaited<ReturnType<typeof hydrateNodeGenerationContext>>, "textCount" | "imageCount" | "videoCount" | "audioCount" | "characterReferences" | "referenceImages">,
    sourceNode: CanvasNodeData | undefined,
    config: ReturnType<typeof useEffectiveConfig>,
    preferredReferenceMode?: CanvasVideoReferenceMode,
    includeCharacterMinimum = false,
    characterVoiceAudioCount = 0,
    characterVoiceSamplesHydrated = false,
): ModelRequirements {
    return resolvedCanvasGenerationRequirements(config, sourceNode, mode, {
            textCount: input.textCount,
            imageCount: input.imageCount,
            videoCount: input.videoCount,
            audioCount: input.audioCount,
            characterCount: includeCharacterMinimum ? input.characterReferences.length : 0,
            characterVoiceAudioCount,
            characterVoiceSamplesHydrated,
    }, preferredReferenceMode, input.referenceImages.map((image) => image.id));
}
