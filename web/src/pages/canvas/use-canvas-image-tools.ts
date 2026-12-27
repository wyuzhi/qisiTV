import { useCallback, useEffect, useState, type Dispatch, type SetStateAction } from "react";
import type { useAppProps } from "antd/es/app/context";
import { nanoid } from "nanoid";

import type { CanvasImageCropRect } from "@/components/canvas/canvas-node-crop-dialog";
import type { CanvasImageMaskEditPayload } from "@/components/canvas/canvas-node-mask-edit-dialog";
import type { CanvasImageUpscaleParams } from "@/components/canvas/canvas-node-upscale-dialog";
import { buildAngleLabel, buildAnglePrompt, type CanvasImageAngleParams } from "@/lib/canvas/canvas-angle";
import { buildLightingLabel, type CanvasImageLightingOptions } from "@/lib/canvas/canvas-lighting";
import { clearLiveColorGradePreview, renderColorGradedBlob, type CanvasColorGrade } from "@/lib/canvas/canvas-color-grade";
import type { CanvasImageEmotionPayload } from "@/components/canvas/canvas-node-emotion-panel";
import { NODE_DEFAULT_SIZE } from "@/constant/canvas";
import { cropDataUrl, splitDataUrl, upscaleDataUrl, type ImageSplitParams as CanvasImageSplitParams } from "@/lib/canvas/canvas-image-data";
import { isValidGridSplit, layoutGridSplitCells } from "@/lib/canvas/canvas-grid-split";
import { imageMetadata, reuseGeneratedMediaStorageKey } from "@/lib/canvas/canvas-generation-task-sync";
import { placeImageResults } from "@/lib/canvas/canvas-image-result-layout";
import { findAvailableGenerationGroupPosition, imageGenerationChildPosition, imageGenerationGroupSize } from "@/lib/canvas/canvas-generation-layout";
import { canvasGenerationPromptMetadata } from "@/lib/canvas/canvas-generation-submission";
import { cancelIncompleteImageBatch } from "@/lib/canvas/canvas-image-batch-retry";
import { createCanvasNode } from "@/lib/canvas/canvas-project-domain";
import { resolveCanvasStyleExecution } from "@/lib/canvas/canvas-style-execution";
import { buildGenerationConfig, buildImageGenerationMetadata, nodeReferenceImage, isGenerationCanceled, runBackendCanvasGenerationTask } from "@/lib/canvas/canvas-project-generation";
import { fitNodeSize } from "@/lib/canvas/canvas-node-size";
import { buildFullImageEmotionEdit } from "@/lib/canvas/canvas-emotion";
import { DEFAULT_PORTRAIT_TEXTURE_SETTINGS } from "@/lib/canvas/canvas-portrait-texture";
import { IMAGE_PROMPT_REVERSE, VIDEO_PROMPT_REVERSE } from "@/lib/prompts";
import { createPortraitTextureNode } from "@/lib/canvas/canvas-image-source";
import { mediaResultMetadata } from "@/lib/canvas/canvas-node-semantics";
import { generationErrorMessage } from "@/lib/generation-error";
import { formatMaskEditPrompt, imageEditOutputGroups, imageEditPlan } from "@/lib/canvas/canvas-image-edit-plan";
import { modelCapabilityConfigFor } from "@/lib/model-capabilities";
import { resolveReversePromptModel } from "@/lib/media-review-model";
import { defaultImageParamsForModel, normalizeMaskEditQuality, normalizeMaskEditSize, resolveMaskEditModel } from "@/lib/model-selection";
import { navigateToSettings } from "@/lib/settings-navigation";
import { resourceIdFromStorageKey } from "@/services/api/resources";
import { resolveImageUrl, uploadImage } from "@/services/image-storage";
import type { GenerationTask } from "@/services/api/task-center";
import { defaultConfig, useConfigStore, useEffectiveConfig, type AiConfig } from "@/stores/use-config-store";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData, type CanvasNodeMetadata } from "@/types/canvas";
import type { CanvasPageUiStoreHook } from "@/stores/canvas/use-canvas-page-ui-store";
import { canvasGenerationFailureMetadata } from "./canvas-generation-failure";
import type { createCanvasMediaOperation } from "./canvas-media-operation";

const NODE_STATUS_LOADING = "loading" as const;
const NODE_STATUS_SUCCESS = "success" as const;
const NODE_STATUS_ERROR = "error" as const;
const NODE_STATUS_IDLE = "idle" as const;

export function buildReversePromptNodePair(node: CanvasNodeData, textModel?: string) {
    const isVideo = node.type === CanvasNodeType.Video;
    const reverseInstruction = isVideo ? VIDEO_PROMPT_REVERSE : IMAGE_PROMPT_REVERSE;
    const gap = 96;
    const textSpec = NODE_DEFAULT_SIZE[CanvasNodeType.Text];
    const resultSpec = NODE_DEFAULT_SIZE[CanvasNodeType.Text];
    const centerY = node.position.y + node.height / 2;
    const textNode: CanvasNodeData = {
        ...createCanvasNode(CanvasNodeType.Text, { x: node.position.x + node.width + gap + textSpec.width / 2, y: centerY }, { content: reverseInstruction, status: NODE_STATUS_SUCCESS, fontSize: 14 }),
        title: isVideo ? "视频反推提示词" : "反推提示词",
    };
    const resultNode: CanvasNodeData = {
        ...createCanvasNode(CanvasNodeType.Text, { x: textNode.position.x + textNode.width + gap + resultSpec.width / 2, y: centerY }, {
            content: "", generationMode: "text", model: textModel || defaultConfig.textModel,
            count: 1, composerContent: isVideo ? "参考视频：@视频1\n任务说明：@文本1" : "参考图片：@图片1\n任务说明：@文本1",
        }),
        title: isVideo ? "视频反推提示词结果" : "反推提示词结果",
    };
    const connections: CanvasConnection[] = [
        { id: nanoid(), fromNodeId: node.id, toNodeId: resultNode.id },
        { id: nanoid(), fromNodeId: textNode.id, toNodeId: resultNode.id },
    ];
    return { textNode, resultNode, connections };
}

export type UseCanvasImageToolsOptions = {
    revealImageResults?: (source: CanvasNodeData, images: CanvasNodeData[]) => void;
    pageUi: CanvasPageUiStoreHook;
    projectId: string;
    nodesRef: { current: CanvasNodeData[] };
    setNodes: Dispatch<SetStateAction<CanvasNodeData[]>>;
    setConnections: Dispatch<SetStateAction<CanvasConnection[]>>;
    setRunningNodeId: Dispatch<SetStateAction<string | null>>;
    startGenerationRequest: (targetNodeId: string, originNodeId: string, runningId?: string, controller?: AbortController) => AbortController;
    finishGenerationRequest: (targetNodeId: string, controller: AbortController) => void;
    bindGenerationTask: (targetNodeId: string, task: GenerationTask) => void;
    beginMediaOperation: () => ReturnType<typeof createCanvasMediaOperation>;
    persistMediaNodes: (mediaNodes: CanvasNodeData[], mediaConnections?: CanvasConnection[], options?: { signal?: AbortSignal }) => Promise<Map<string, string>>;
    message: useAppProps["message"];
};

export function useCanvasImageTools({
    pageUi, projectId, nodesRef, setNodes, setConnections, setRunningNodeId, revealImageResults,
    startGenerationRequest, finishGenerationRequest, bindGenerationTask, beginMediaOperation, persistMediaNodes, message,
}: UseCanvasImageToolsOptions) {
    const effectiveConfig = useEffectiveConfig();
    const isAiConfigReady = useConfigStore((state) => state.isAiConfigReady);
    const [cropNodeId, setCropNodeId] = useState<string | null>(null);
    const [annotationNodeId, setAnnotationNodeId] = useState<string | null>(null);
    const [colorGradeNodeId, setColorGradeNodeId] = useState<string | null>(null);
    const [maskEditNodeId, setMaskEditNodeId] = useState<string | null>(null);
    const [upscaleNodeId, setUpscaleNodeId] = useState<string | null>(null);
    const [angleNodeId, setAngleNodeId] = useState<string | null>(null);
    const [lightingNodeId, setLightingNodeId] = useState<string | null>(null);
    const [emotionNodeId, setEmotionNodeId] = useState<string | null>(null);

    const clearDeletedImageNodes = useCallback((removedIds: Set<string>) => {
        const clear = (current: string | null) => (current && removedIds.has(current) ? null : current);
        setCropNodeId(clear);
        setAnnotationNodeId(clear);
        setColorGradeNodeId((current) => {
            if (current && removedIds.has(current)) {
                clearLiveColorGradePreview(current);
                return null;
            }
            return current;
        });
        setMaskEditNodeId(clear);
        setUpscaleNodeId(clear);
        setAngleNodeId(clear);
        setLightingNodeId(clear);
        setEmotionNodeId(clear);
    }, []);

    useEffect(() => {
        setCropNodeId(null);
        setAnnotationNodeId(null);
        setColorGradeNodeId(null);
        clearLiveColorGradePreview();
        setMaskEditNodeId(null);
        setUpscaleNodeId(null);
        setAngleNodeId(null);
        setLightingNodeId(null);
        setEmotionNodeId(null);
    }, [projectId]);

    const resolveImageEditStyle = useCallback((node: CanvasNodeData, prompt: string, config: AiConfig) => {
        try {
            const runtime = resolveCanvasStyleExecution(nodesRef.current, node, prompt, config, "image");
            return {
                prompt: runtime?.prompt || prompt,
                metadata: runtime ? { styleProfileJson: runtime.profileJson, styleExecutionPlan: runtime.plan } : {},
            };
        } catch (error) {
            message.error(generationErrorMessage(error));
            return null;
        }
    }, [message, nodesRef]);

    const createImageReversePromptNodes = useCallback((node: CanvasNodeData) => {
        const isVideo = node.type === CanvasNodeType.Video;
        if ((node.type !== CanvasNodeType.Image && !isVideo) || (!node.metadata?.content && !node.metadata?.storageKey)) {
            message.warning(isVideo ? "视频节点为空，无法反推提示词" : "图片节点为空，无法反推提示词");
            return;
        }
        const reverseModel = resolveReversePromptModel(effectiveConfig, isVideo ? "video" : "image", defaultConfig.textModel);
        const { textNode, resultNode, connections } = buildReversePromptNodePair(node, reverseModel);
        setNodes((current) => [...current, textNode, resultNode]);
        setConnections((current) => [...current, ...connections]);
        pageUi.getState().setSelectedNodeIds(new Set([resultNode.id]));
        pageUi.getState().setSelectedConnectionId(null);
        pageUi.getState().setDialogNodeId(resultNode.id);
        pageUi.getState().setContextMenu(null);
    }, [pageUi, projectId, effectiveConfig, message, setConnections, setNodes]);

    const openPortraitTextureEditor = useCallback((node: CanvasNodeData) => {
        if (node.type !== CanvasNodeType.Image || !node.metadata?.content) {
            message.warning("图片节点为空，无法调节人物质感");
            return;
        }
        const portraitTextureSettings = { ...DEFAULT_PORTRAIT_TEXTURE_SETTINGS, ...node.metadata?.portraitTexture };
        const child = createPortraitTextureNode(node, nanoid());
        child.metadata = { ...child.metadata, portraitTexture: portraitTextureSettings };
        const { setHoveredNodeId, setToolbarNodeId, setSelectedNodeIds, setSelectedConnectionId, setDialogNodeId } = pageUi.getState();
        setHoveredNodeId(null);
        setToolbarNodeId(null);
        setNodes((current) => [...current, child]);
        setConnections((current) => [...current, { id: nanoid(), fromNodeId: node.id, toNodeId: child.id }]);
        setSelectedNodeIds(new Set([child.id]));
        setSelectedConnectionId(null);
        setDialogNodeId(child.id);
    }, [pageUi, projectId, message, setConnections, setNodes]);

    const prepareImageResults = useCallback((sourceId: string) => {
        const source = nodesRef.current.find((node) => node.id === sourceId);
        const selection = pageUi.getState().selectedNodeIds;
        return (images: CanvasNodeData[], showDialog = false) => {
            const current = nodesRef.current.find((node) => node.id === sourceId);
            const key = source?.metadata?.storageKey;
            if (!source || !current || current.type !== source.type || key !== current.metadata?.storageKey
                || (!key && source.metadata?.content !== current.metadata?.content)) {
                message.warning("原图已更换或移除，本次处理结果未放入画布");
                return null;
            }
            if (!images.length) return null;
            const placed = placeImageResults(current, nodesRef.current, images);
            const links = placed.map((child) => ({ id: nanoid(), fromNodeId: current.id, toNodeId: child.id }));
            // 同一帧完成的下一次编辑和视野跟随都需要立刻读到新位置。
            nodesRef.current = [...nodesRef.current, ...placed];
            setNodes((previous) => [...previous, ...placed]);
            setConnections((previous) => [...previous, ...links]);

            const ui = pageUi.getState();
            if (selection.size === ui.selectedNodeIds.size && [...selection].every((id) => ui.selectedNodeIds.has(id))) {
                ui.setSelectedNodeIds(new Set(placed.map((child) => child.id)));
                ui.setSelectedConnectionId(null);
                ui.setDialogNodeId(showDialog ? placed[0].id : null);
                revealImageResults?.(current, placed);
            }
            return { placed, links };
        };
    }, [message, nodesRef, pageUi, revealImageResults, setConnections, setNodes]);

    const cropImageNode = useCallback(async (node: CanvasNodeData, crop: CanvasImageCropRect) => {
        const operation = beginMediaOperation();
        if (!operation.isCurrent()) return;
        if (!node.metadata?.content) return;
        const addResults = prepareImageResults(node.id);
        try {
            const source = await operation.wait(resolveImageUrl(node.metadata.storageKey, node.metadata.content, { cacheMiss: true }));
            const cropped = await operation.wait(cropDataUrl(source, crop));
            const image = await operation.wait(uploadImage(cropped));
            const size = fitNodeSize(image.width, image.height, node.width, node.height);
            const childId = nanoid();
            const child: CanvasNodeData = { id: childId, type: CanvasNodeType.Image, title: `${node.title || "图片"} · 裁剪`, position: { x: 0, y: 0 }, width: size.width, height: size.height, metadata: mediaResultMetadata("derived", { ...imageMetadata(image), prompt: node.metadata?.prompt, generatedFromNodeId: node.id,
                workflowOperation: { id: "image.crop", version: 1, config: { x: crop.x, y: crop.y, width: crop.width, height: crop.height }, inputs: [{ nodeId: node.id, port: "image" }] },
            }) };
            const result = addResults([child], true);
            if (!result) return;
            setCropNodeId(null);
            await operation.wait(persistMediaNodes(result.placed, result.links, {}));
        } catch (error) {
            if (!operation.isCurrent()) return;
            message.error(error instanceof Error ? `裁切失败：${error.message}` : "裁切失败，请重试");
        }
    }, [beginMediaOperation, message, persistMediaNodes, prepareImageResults]);

    const saveAnnotatedImageNode = useCallback(async (node: CanvasNodeData, dataUrl: string): Promise<string | null> => {
        const operation = beginMediaOperation();
        if (!operation.isCurrent()) return null;
        const addResults = prepareImageResults(node.id);
        try {
            const image = await operation.wait(uploadImage(dataUrl));
            const size = fitNodeSize(image.width, image.height, node.width, node.height);
            const childId = nanoid();
            const child: CanvasNodeData = { id: childId, type: CanvasNodeType.Image, title: `${node.title || "图片"} · 标注`, position: { x: 0, y: 0 }, width: size.width, height: size.height, metadata: mediaResultMetadata("derived", { ...imageMetadata(image), prompt: node.metadata?.prompt, generatedFromNodeId: node.id, skipAutoAssetLibrary: true }) };
            const result = addResults([child]);
            if (!result) return null;
            setAnnotationNodeId(null);
            await operation.wait(persistMediaNodes(result.placed, result.links, {}));
            message.success("标注图片已保存为新节点");
            return childId;
        } catch (error) {
            if (!operation.isCurrent()) return null;
            message.error(error instanceof Error ? `保存标注失败：${error.message}` : "保存标注失败，请重试");
            return null;
        }
    }, [beginMediaOperation, message, persistMediaNodes, prepareImageResults]);

    const splitImageNode = useCallback(async (node: CanvasNodeData, params: CanvasImageSplitParams) => {
        const operation = beginMediaOperation();
        if (!operation.isCurrent()) return;
        const addResults = prepareImageResults(node.id);
        try {
            if (!node.metadata?.content || !isValidGridSplit(params)) return;
            const source = await operation.wait(resolveImageUrl(node.metadata.storageKey, node.metadata.content, { cacheMiss: true }));
            const pieces = await operation.wait(splitDataUrl(source, params));
            const sizedPieces = await operation.wait(Promise.all(pieces.map(async (piece) => {
                const image = await operation.wait(uploadImage(piece.dataUrl));
                return { piece, image, size: fitNodeSize(image.width, image.height) };
            })));
            const positions = layoutGridSplitCells(
                { x: 0, y: 0 },
                sizedPieces.map(({ piece, size }) => ({ row: piece.row, column: piece.column, width: size.width, height: size.height })),
            );
            const childNodes = sizedPieces.map(({ piece, image, size }, index) => ({
                id: nanoid(), type: CanvasNodeType.Image, title: `${node.title || "图片"} · 宫格 ${piece.row + 1}-${piece.column + 1}`,
                position: positions[index] || { x: 0, y: 0 }, width: size.width, height: size.height,
                metadata: mediaResultMetadata("derived", { ...imageMetadata(image), prompt: node.metadata?.prompt, manualSize: true, generatedFromNodeId: node.id }),
            } satisfies CanvasNodeData));
            const result = addResults(childNodes);
            if (!result) return;
            await operation.wait(persistMediaNodes(result.placed, result.links, {}));
            message.success(`已切分为 ${childNodes.length} 个子节点`);
        } catch (error) {
            if (operation.isCurrent()) throw error;
        }
    }, [beginMediaOperation, message, persistMediaNodes, prepareImageResults]);

    const saveColorGradedImageNode = useCallback(async (node: CanvasNodeData, grade: CanvasColorGrade) => {
        const operation = beginMediaOperation();
        if (!operation.isCurrent()) return;
        if (!node.metadata?.content && !node.metadata?.storageKey) return;
        const addResults = prepareImageResults(node.id);
        try {
            const { blob } = await operation.wait(renderColorGradedBlob({
                url: node.metadata?.content || "",
                storageKey: node.metadata?.storageKey,
            }, grade));
            const image = await operation.wait(uploadImage(blob));
            const size = fitNodeSize(image.width, image.height, node.width, node.height);
            const childId = nanoid();
            const child: CanvasNodeData = {
                id: childId,
                type: CanvasNodeType.Image,
                title: `${node.title || "图片"} · 调色`,
                position: { x: 0, y: 0 },
                width: size.width,
                height: size.height,
                metadata: mediaResultMetadata("derived", {
                    ...imageMetadata(image),
                    prompt: node.metadata?.prompt,
                    generatedFromNodeId: node.id,
                }),
            };
            const result = addResults([child]);
            if (!result) return;
            setColorGradeNodeId(null);
            clearLiveColorGradePreview(node.id);
            await operation.wait(persistMediaNodes(result.placed, result.links, {}));
            message.success("调色图片已保存为新节点");
        } catch (error) {
            if (!operation.isCurrent()) return;
            message.error(error instanceof Error ? `调色保存失败：${error.message}` : "调色保存失败，请重试");
        }
    }, [beginMediaOperation, message, persistMediaNodes, prepareImageResults]);

    const createColorGradeNodeFromImage = useCallback((node: CanvasNodeData, grade: CanvasColorGrade) => {
        if (!node.metadata?.content && !node.metadata?.storageKey) return;
        const spec = NODE_DEFAULT_SIZE[CanvasNodeType.ColorGrade];
        const centerX = node.position.x + node.width + 96 + spec.width / 2;
        const centerY = node.position.y + node.height / 2;
        const gradeNode: CanvasNodeData = {
            ...createCanvasNode(CanvasNodeType.ColorGrade, { x: centerX, y: centerY }, { colorGrade: grade }),
            title: `${node.title || "图片"} · 调色节点`,
        };
        const connection = { id: nanoid(), fromNodeId: node.id, toNodeId: gradeNode.id };
        setNodes((current) => [...current, gradeNode]);
        setConnections((current) => [...current, connection]);
        pageUi.getState().setSelectedNodeIds(new Set([gradeNode.id]));
        pageUi.getState().setSelectedConnectionId(null);
        pageUi.getState().setDialogNodeId(null);
        setColorGradeNodeId(null);
        clearLiveColorGradePreview(node.id);
    }, [pageUi, setConnections, setNodes]);

    const generateImageEditNode = useCallback(async (node: CanvasNodeData, payload: Omit<CanvasImageMaskEditPayload, "maskDataUrl"> & { maskDataUrl?: string; title?: string; editType?: "mask" | "angle" | "emotion" | "lighting"; nodeMetadata?: Partial<CanvasNodeMetadata>; onAccepted?: () => void }): Promise<boolean> => {
        const operation = beginMediaOperation();
        if (!operation.isCurrent()) return false;
        try {
            if (!node.metadata?.content && !node.metadata?.storageKey) return false;
            const baseGenerationConfig = buildGenerationConfig(effectiveConfig, node, "image");
            const requestedModel = payload.generationConfig?.model || payload.generationConfig?.imageModel || baseGenerationConfig.model;
            const selectedModel = resolveMaskEditModel(
                { ...effectiveConfig, ...baseGenerationConfig, imageModel: effectiveConfig.imageModel || baseGenerationConfig.imageModel, imageModels: effectiveConfig.imageModels, models: effectiveConfig.models },
                requestedModel,
            );
            const modelDefaults = defaultImageParamsForModel(baseGenerationConfig, selectedModel);
            const selectedImageProfile = modelCapabilityConfigFor(baseGenerationConfig, selectedModel).image;
            if (selectedImageProfile?.references.maxImages === 0) {
                message.error("当前图片模型仅支持文生图，不支持图片重绘");
                return false;
            }
            const editPlan = imageEditPlan(selectedImageProfile!, Number(payload.generationConfig?.count || 1));
            const localComposite = Boolean(payload.maskDataUrl) && editPlan.mode === "local-composite";
            const explicitSize = payload.generationConfig?.size;
            const rawSize = explicitSize || node.metadata?.size || modelDefaults.size;
            const generationConfig = {
                ...baseGenerationConfig,
                ...payload.generationConfig,
                model: selectedModel,
                imageModel: selectedModel,
                quality: normalizeMaskEditQuality(payload.generationConfig?.quality || node.metadata?.quality || baseGenerationConfig.quality || modelDefaults.quality, rawSize, selectedImageProfile?.quality?.supported ? selectedImageProfile.quality.values : [], modelDefaults.quality),
                count: String(editPlan.count),
                // 原图像素尺寸不是模型的输出尺寸合同；非高级设置时使用模型默认尺寸，避免把节点尺寸误发给上游。
                size: normalizeMaskEditSize(rawSize, selectedImageProfile?.size?.values ?? [], modelDefaults.size, Boolean(explicitSize) && Boolean(selectedImageProfile?.size?.allowCustom)),
            };
            if (!isAiConfigReady(generationConfig, generationConfig.model)) {
                navigateToSettings({ continueCreation: true });
                return false;
            }
            const userPrompt = payload.prompt.trim();
            const prompt = payload.maskDataUrl ? formatMaskEditPrompt(userPrompt, localComposite) : userPrompt;
            const source = nodeReferenceImage(node);
            if (!source) return false;
            const styleExecution = resolveImageEditStyle(node, prompt, generationConfig);
            if (!styleExecution) return false;
            const { prompt: effectivePrompt, metadata: styleMetadata } = styleExecution;
            const requestedCount = Math.max(1, Number(generationConfig.count) || 1);
            const generationMetadata = buildImageGenerationMetadata("edit", generationConfig, requestedCount, [source]);
            let uploadedMaskKey: string | undefined;
            if (payload.maskDataUrl && !payload.nodeMetadata?.emotionEdit) {
                try {
                    const uploadedMask = await operation.wait(uploadImage(payload.maskDataUrl));
                    uploadedMaskKey = uploadedMask.storageKey?.trim() || undefined;
                } catch (error) {
                    if (!operation.isCurrent()) return false;
                    message.error(generationErrorMessage(error));
                    return false;
                }
            }
            const extraNodeMetadata: Partial<CanvasNodeMetadata> = payload.nodeMetadata?.emotionEdit
                ? { ...payload.nodeMetadata, emotionEdit: { ...payload.nodeMetadata.emotionEdit, editMode: editPlan.mode, fullImage: true } }
                : payload.maskDataUrl
                    ? { ...payload.nodeMetadata, maskEdit: { sourceNodeId: node.id, editMode: editPlan.mode, ...(uploadedMaskKey ? { maskStorageKey: uploadedMaskKey } : {}) } }
                    : (payload.nodeMetadata || {});
            const maskReference = payload.maskDataUrl
                ? resourceIdFromStorageKey(uploadedMaskKey)
                    ? { id: `${node.id}-mask`, name: "mask.png", type: "image/png", dataUrl: "", storageKey: uploadedMaskKey }
                    : { id: `${node.id}-mask`, name: "mask.png", type: "image/png", dataUrl: payload.maskDataUrl, ...(uploadedMaskKey ? { storageKey: uploadedMaskKey } : {}) }
                : undefined;
            if (localComposite) message.info("当前模型使用选区标记与本地蒙版融合，未选区域保留原图");
            if (payload.onAccepted) payload.onAccepted();
            else setMaskEditNodeId(null);
            const rootId = nanoid();
            const childIds = requestedCount > 1 ? Array.from({ length: requestedCount }, () => nanoid()) : [];
            const targetIds = requestedCount > 1 ? childIds : [rootId];
            const imageSize = { width: node.width, height: node.height };
            const preferredPosition = { x: node.position.x + node.width + 96, y: node.position.y };
            const rootPosition = findAvailableGenerationGroupPosition(nodesRef.current, preferredPosition, imageGenerationGroupSize(imageSize, imageSize, childIds.length));
            const baseTitle = payload.title || userPrompt.slice(0, 28) || "局部编辑结果";
            const rootNode: CanvasNodeData = {
                id: rootId, type: CanvasNodeType.Image, title: payload.title || userPrompt.slice(0, 32) || "局部编辑结果",
                position: rootPosition, width: node.width, height: node.height,
                metadata: {
                    ...canvasGenerationPromptMetadata(userPrompt, effectivePrompt), status: NODE_STATUS_LOADING,
                    isBatchRoot: requestedCount > 1, batchChildIds: requestedCount > 1 ? childIds : undefined,
                    batchFailedCount: requestedCount > 1 ? 0 : undefined,
                    imageBatchExpanded: requestedCount > 1 ? true : undefined,
                    ...generationMetadata, ...styleMetadata, ...extraNodeMetadata,
                },
            };
            const childNodes: CanvasNodeData[] = childIds.map((id, index) => ({
                id, type: CanvasNodeType.Image, title: `${baseTitle} · ${index + 1}`,
                position: imageGenerationChildPosition(rootNode.position, rootNode.width, imageSize, index),
                width: node.width, height: node.height,
                metadata: {
                    ...canvasGenerationPromptMetadata(userPrompt, effectivePrompt), status: NODE_STATUS_LOADING,
                    batchRootId: rootId, ...generationMetadata, ...styleMetadata, ...extraNodeMetadata, taskOutputIndex: index % editPlan.outputsPerRequest,
                },
            }));
            setRunningNodeId(rootId);
            nodesRef.current = [...nodesRef.current, rootNode, ...childNodes];
            setNodes((current) => [...current, rootNode, ...childNodes]);
            setConnections((current) => [...current, { id: nanoid(), fromNodeId: node.id, toNodeId: rootId }, ...childIds.map((childId) => ({ id: nanoid(), fromNodeId: rootId, toNodeId: childId }))]);
            pageUi.getState().setSelectedNodeIds(new Set([rootId, ...childIds]));
            pageUi.getState().setSelectedConnectionId(null);
            pageUi.getState().setDialogNodeId(rootId);
            const controller = startGenerationRequest(rootId, node.id, rootId);
            targetIds.forEach((targetId) => startGenerationRequest(targetId, node.id, rootId, controller));
            let hasSuccess = false;
            let failureCount = 0;
            let representativeError: string | undefined;
            const editKind = payload.editType || (payload.maskDataUrl ? "mask" : "angle");
            try {
                await operation.wait(Promise.all(imageEditOutputGroups(targetIds, editPlan.outputsPerRequest).map(async (outputNodeIds) => {
                    const targetId = outputNodeIds[0]!;
                    const completedOutputIds = new Set<string>();
                    try {
                        const result = await operation.wait(runBackendCanvasGenerationTask({
                            projectId, nodeId: targetId, mode: "image", prompt: effectivePrompt,
                            config: { ...generationConfig, count: String(editPlan.outputsPerRequest) }, referenceImages: [source],
                            mask: maskReference,
                            signal: controller.signal, metadata: { sourceNodeId: node.id, edit: editKind, outputNodeIds, ...(localComposite ? { maskEditMode: "local-composite" } : {}), ...(extraNodeMetadata.emotionEdit ? { emotion: extraNodeMetadata.emotionEdit } : {}), ...styleMetadata },
                            onTaskCreated: (task) => operation.run(() => outputNodeIds.forEach((id) => bindGenerationTask(id, task))),
                        }));
                        for (const [outputIndex, targetId] of outputNodeIds.entries()) {
                            const image = result.images?.[outputIndex];
                            const imageSource = image?.dataUrl || image?.url || "";
                            const reuseImageKey = reuseGeneratedMediaStorageKey(image?.storageKey, imageSource);
                            if (!imageSource && !reuseImageKey) throw new Error("后端任务没有返回图片");
                            const uploaded = reuseImageKey
                                ? {
                                      url: await operation.wait(resolveImageUrl(reuseImageKey, imageSource)),
                                      storageKey: reuseImageKey,
                                      width: image?.width || node.metadata?.naturalWidth || node.width,
                                      height: image?.height || node.metadata?.naturalHeight || node.height,
                                      bytes: image?.bytes || 0,
                                      mimeType: image?.mimeType || "image/png",
                                  }
                                : await operation.wait(uploadImage(imageSource));
                            const size = fitNodeSize(uploaded.width, uploaded.height, node.width, node.height);
                            const currentNode = nodesRef.current.find((item) => item.id === targetId);
                            if (!currentNode) throw new Error("局部编辑节点已被删除");
                            const finalizedNode = { ...currentNode, width: size.width, height: size.height, metadata: { ...currentNode.metadata, ...imageMetadata(uploaded), prompt: effectivePrompt, ...generationMetadata, ...extraNodeMetadata, taskOutputIndex: outputIndex } };
                            setNodes((current) => current.map((item) => {
                                if (item.id === targetId) return finalizedNode;
                                if (item.id !== rootId || requestedCount <= 1 || item.metadata?.primaryImageId) return item;
                                return { ...item, width: size.width, height: size.height, metadata: { ...item.metadata, ...imageMetadata(uploaded), primaryImageId: targetId, status: NODE_STATUS_SUCCESS } };
                            }));
                            await operation.wait(persistMediaNodes([finalizedNode], [], {}));
                            hasSuccess = true;
                            completedOutputIds.add(targetId);
                        }
                    } catch (error) {
                        if (!operation.isCurrent()) return;
                        if (isGenerationCanceled(error)) return;
                        failureCount += outputNodeIds.filter((id) => !completedOutputIds.has(id)).length;
                        const failure = canvasGenerationFailureMetadata(error, {
                            mode: "image",
                            prompt: effectivePrompt,
                            referenceImages: [source],
                            ...(maskReference ? { mask: maskReference } : {}),
                        });
                        const details = failure.errorDetails || generationErrorMessage(error);
                        representativeError = details;
                        setNodes((current) =>
                            current.map((item) =>
                                outputNodeIds.includes(item.id) && !completedOutputIds.has(item.id)
                                    ? { ...item, metadata: { ...item.metadata, ...failure, status: NODE_STATUS_ERROR, errorDetails: details } }
                                    : item,
                            ),
                        );
                    } finally {
                        if (operation.isCurrent()) outputNodeIds.forEach((id) => finishGenerationRequest(id, controller));
                    }
                })));
                if (controller.signal.aborted) {
                    setNodes((current) => {
                        const cancelled = cancelIncompleteImageBatch(rootId, childIds, current, []);
                        if (cancelled.removedIds.length) {
                            const removed = new Set(cancelled.removedIds);
                            setConnections((connections) => connections.filter((connection) => !removed.has(connection.fromNodeId) && !removed.has(connection.toNodeId)));
                        }
                        return cancelled.nodes.map((item) => {
                            if (item.id !== rootId || item.metadata?.content) return item;
                            return { ...item, metadata: { ...item.metadata, status: NODE_STATUS_IDLE, errorDetails: undefined } };
                        });
                    });
                    return true;
                }
                if (failureCount > 0) message.error(hasSuccess ? "部分局部编辑失败" : representativeError || "局部编辑失败");
                setNodes((current) => current.map((item) => {
                    if (item.id !== rootId) return item;
                    return {
                        ...item,
                        metadata: {
                            ...item.metadata, status: hasSuccess ? NODE_STATUS_SUCCESS : NODE_STATUS_ERROR,
                            batchFailedCount: requestedCount > 1 ? failureCount : undefined,
                            ...(hasSuccess ? { errorDetails: undefined } : { errorDetails: representativeError || "局部编辑失败" }),
                        },
                    };
                }));
            } finally {
                if (operation.isCurrent()) {
                    if (requestedCount > 1) finishGenerationRequest(rootId, controller);
                    setRunningNodeId(null);
                }
            }
            return true;
        } catch (error) {
            if (operation.isCurrent()) throw error;
            return false;
        }
    }, [beginMediaOperation, pageUi, bindGenerationTask, effectiveConfig, finishGenerationRequest, isAiConfigReady, message, nodesRef, persistMediaNodes, projectId, resolveImageEditStyle, setConnections, setNodes, setRunningNodeId, startGenerationRequest]);

    const upscaleImageNode = useCallback(async (node: CanvasNodeData, params: CanvasImageUpscaleParams) => {
        const operation = beginMediaOperation();
        if (!operation.isCurrent()) return;
        const addResults = prepareImageResults(node.id);
        try {
            const { storageKey, content = "" } = node.metadata ?? {};
            setUpscaleNodeId(null);
            const source = await operation.wait(resolveImageUrl(storageKey, content, { cacheMiss: true, renderable: true }));
            if (!source) throw new Error("无法读取原图");
            const upscaled = await operation.wait(upscaleDataUrl(source, params));
            const image = await operation.wait(uploadImage(upscaled));
            const size = fitNodeSize(image.width, image.height);
            const childId = nanoid();
            const child: CanvasNodeData = { id: childId, type: CanvasNodeType.Image, title: `${node.title || "图片"} · 放大`, position: { x: 0, y: 0 }, width: size.width, height: size.height, metadata: mediaResultMetadata("derived", { ...imageMetadata(image), prompt: node.metadata?.prompt, generatedFromNodeId: node.id,
                workflowOperation: { id: "image.resize", version: 1, config: { longEdge: params.targetLongEdge, algorithm: params.algorithm }, inputs: [{ nodeId: node.id, port: "image" }] },
            }) };
            const result = addResults([child], true);
            if (!result) return;
            await operation.wait(persistMediaNodes(result.placed, result.links, {}));
        } catch (error) {
            if (operation.isCurrent()) throw error;
        }
    }, [beginMediaOperation, persistMediaNodes, prepareImageResults]);

    const generateAngleNode = useCallback(async (node: CanvasNodeData, params: CanvasImageAngleParams) => {
        return generateImageEditNode(node, {
            prompt: buildAnglePrompt(params),
            title: buildAngleLabel(params),
            generationConfig: { count: "1" },
            onAccepted: () => setAngleNodeId(null),
        });
    }, [generateImageEditNode, setAngleNodeId]);

    const generateLightingNode = useCallback(async (node: CanvasNodeData, options: CanvasImageLightingOptions, prompt: string) => {
        if (!node.metadata?.content && !node.metadata?.storageKey) return false;
        return generateImageEditNode(node, {
            prompt,
            title: buildLightingLabel(options),
            editType: "lighting",
            generationConfig: { count: "1" },
            onAccepted: () => setLightingNodeId(null),
        });
    }, [generateImageEditNode, setLightingNodeId]);

    const generateEmotionNode = useCallback(async (node: CanvasNodeData, payload: CanvasImageEmotionPayload) => {
        if (!node.metadata?.content && !node.metadata?.storageKey) return false;
        const edit = buildFullImageEmotionEdit(payload);
        return generateImageEditNode(node, {
            ...edit,
            title: `${payload.characterName} · ${payload.label}`,
            editType: "emotion",
            onAccepted: () => setEmotionNodeId(null),
            nodeMetadata: {
                emotionEdit: {
                    sourceNodeId: node.id,
                    characterName: payload.characterName,
                    presetId: payload.presetId,
                    intimacy: payload.intimacy,
                    arousal: payload.arousal,
                    label: payload.label,
                    faceBox: payload.faceBox,
                    sourceWidth: payload.imageWidth,
                    sourceHeight: payload.imageHeight,
                    fullImage: true,
                },
            },
            generationConfig: { count: "1" },
        });
    }, [generateImageEditNode, setEmotionNodeId]);

    return {
        clearDeletedImageNodes, angleNodeId, lightingNodeId, emotionNodeId, annotationNodeId, colorGradeNodeId,
        createImageReversePromptNodes, openPortraitTextureEditor, cropImageNode, cropNodeId,
        saveColorGradedImageNode, createColorGradeNodeFromImage,
        generateAngleNode, generateLightingNode, maskEditImageNode: generateImageEditNode, maskEditNodeId, saveAnnotatedImageNode,
        setAngleNodeId, setLightingNodeId, generateEmotionNode, setEmotionNodeId, setAnnotationNodeId, setColorGradeNodeId,
        setCropNodeId, setMaskEditNodeId, setUpscaleNodeId, splitImageNode, upscaleImageNode, upscaleNodeId,
    };
}
