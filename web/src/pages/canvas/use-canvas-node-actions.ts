import { useCallback, useMemo } from "react";

import type { CanvasNodeActionContextValue } from "@/components/canvas/canvas-node-action-context";
import type { CanvasPageUiStoreHook } from "@/stores/canvas/use-canvas-page-ui-store";
import type { CanvasNodeData } from "@/types/canvas";

type UseCanvasNodeActionsParams = {
    pageUi: CanvasPageUiStoreHook;
    replaceCanvasNodeMedia: CanvasNodeActionContextValue["upload"];
    downloadNodeImage: CanvasNodeActionContextValue["download"];
    duplicateNode: (nodeId: string) => void;
    deleteNodes: (nodeIds: Set<string>) => void;
    updateNodeMetadataFromContent: CanvasNodeActionContextValue["updateMetadata"];
    updateNodeFromContent: CanvasNodeActionContextValue["updateNode"];
    updateMediaNodeFromContent: CanvasNodeActionContextValue["updateMediaNode"];
    addPanoramaCaptureNode: CanvasNodeActionContextValue["addPanoramaCaptureNode"];
    prepareUpscaleResource?: CanvasNodeActionContextValue["prepareUpscaleResource"];
    startUpscaleBatch: CanvasNodeActionContextValue["startUpscaleBatch"];
    recoverAIUpscale: CanvasNodeActionContextValue["recoverUpscaleResult"];
    stepImageHistory?: CanvasNodeActionContextValue["stepImageHistory"];
    restorePreviousHistoryImage?: CanvasNodeActionContextValue["restorePreviousHistoryImage"];
    focusNode?: CanvasNodeActionContextValue["focusNode"];
    editGenerationInput?: CanvasNodeActionContextValue["editGenerationInput"];
    canEditGenerationInput?: CanvasNodeActionContextValue["canEditGenerationInput"];
    askVideoAtTime?: CanvasNodeActionContextValue["askVideoAtTime"];
    sendAnnotationToAssistant?: CanvasNodeActionContextValue["sendAnnotationToAssistant"];
    spawnReversePromptVideoNodes?: CanvasNodeActionContextValue["spawnReversePromptVideoNodes"];
};

export function useCanvasNodeActions({
    pageUi,
    replaceCanvasNodeMedia,
    downloadNodeImage,
    duplicateNode,
    deleteNodes,
    updateNodeMetadataFromContent,
    updateNodeFromContent,
    updateMediaNodeFromContent,
    addPanoramaCaptureNode,
    prepareUpscaleResource,
    startUpscaleBatch,
    recoverAIUpscale,
    stepImageHistory,
    restorePreviousHistoryImage,
    focusNode,
    editGenerationInput,
    canEditGenerationInput,
    askVideoAtTime,
    sendAnnotationToAssistant,
    spawnReversePromptVideoNodes,
}: UseCanvasNodeActionsParams): CanvasNodeActionContextValue {
    const duplicateNodeFromContent = useCallback((node: CanvasNodeData) => duplicateNode(node.id), [duplicateNode]);
    const deleteNodeFromContent = useCallback((node: CanvasNodeData) => deleteNodes(new Set([node.id])), [deleteNodes]);
    return useMemo<CanvasNodeActionContextValue>(
        () => ({
            pageUi,
            upload: replaceCanvasNodeMedia,
            download: downloadNodeImage,
            duplicate: duplicateNodeFromContent,
            deleteNode: deleteNodeFromContent,
            updateMetadata: updateNodeMetadataFromContent,
            updateNode: updateNodeFromContent,
            updateMediaNode: updateMediaNodeFromContent,
            addPanoramaCaptureNode,
            prepareUpscaleResource,
            startUpscaleBatch,
            recoverUpscaleResult: recoverAIUpscale,
            stepImageHistory,
            restorePreviousHistoryImage,
            focusNode,
            editGenerationInput,
            canEditGenerationInput,
            askVideoAtTime,
            sendAnnotationToAssistant,
            spawnReversePromptVideoNodes,
        }),
        [
            addPanoramaCaptureNode,
            askVideoAtTime,
            canEditGenerationInput,
            deleteNodeFromContent,
            downloadNodeImage,
            duplicateNodeFromContent,
            editGenerationInput,
            focusNode,
            pageUi,
            recoverAIUpscale,
            replaceCanvasNodeMedia,
            restorePreviousHistoryImage,
            sendAnnotationToAssistant,
            spawnReversePromptVideoNodes,
            prepareUpscaleResource,
            startUpscaleBatch,
            stepImageHistory,
            updateMediaNodeFromContent,
            updateNodeFromContent,
            updateNodeMetadataFromContent,
        ],
    );
}
