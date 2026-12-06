import type { Dispatch, SetStateAction } from "react";

import type { CanvasPageUiStoreHook } from "@/stores/canvas/use-canvas-page-ui-store";

import type { NodeGenerationContext } from "@/components/canvas/canvas-node-generation";
import type { GenerationTask } from "@/services/api/task-center";
import type { AiConfig } from "@/stores/use-config-store";
import type { StyleExecutionPlan } from "@/lib/canvas/style-profile";
import type { SkillRuntimeMetadata } from "@/services/skill-runtime";
import type { BoundEntityVersionSnapshot, CanvasConnection, CanvasNodeData } from "@/types/canvas";

export const CANVAS_LEAVE_ABORT_REASON = "canvas_leave" as const;

export function isCanvasLeaveAbort(signal: AbortSignal): boolean {
    return signal.aborted && signal.reason === CANVAS_LEAVE_ABORT_REASON;
}

export type CanvasGenerationExecutorDependencies = {
    pageUi: CanvasPageUiStoreHook;
    projectId: string;
    isActiveProject?: () => boolean;
    nodesRef: { current: CanvasNodeData[] };
    setNodes: Dispatch<SetStateAction<CanvasNodeData[]>>;
    setConnections: Dispatch<SetStateAction<CanvasConnection[]>>;
    startGenerationRequest: (targetNodeId: string, originNodeId: string, runningId?: string, controller?: AbortController) => AbortController;
    finishGenerationRequest: (targetNodeId: string, controller: AbortController) => void;
    bindGenerationTask: (targetNodeId: string, task: GenerationTask) => void;
    applyGenerationTaskResult: (targetNodeId: string, task: GenerationTask) => Promise<void>;
    showError: (content: string) => void;
    resolveReferenceLinks?: import("@/services/api/reference-link-replacement").ResolveReferenceLinks;
};

export type CanvasGenerationExecution = CanvasGenerationExecutorDependencies & {
    nodeId: string;
    sourceNode: CanvasNodeData | undefined;
    canvasNodes: CanvasNodeData[];
    canvasConnections: CanvasConnection[];
    prompt: string;
    effectivePrompt: string;
    generationConfig: AiConfig;
    videoBatchCount?: number;
    generationContext: NodeGenerationContext;
    controller: AbortController;
    editingTextNode: boolean;
    styleMetadata: {
        styleProfileJson?: string;
        styleExecutionPlan?: StyleExecutionPlan;
        boundEntityVersions?: BoundEntityVersionSnapshot[];
        [key: string]: unknown;
    };
    skillMetadata: SkillRuntimeMetadata;
    taskContext?: { conversationId?: string; messageId?: string };
    retryContext?: { retryOf: string; attemptGroupId: string; clientOperationId: string };
    clientOperationId?: string;
    audioOperation?: "synthesize" | "video_dubbing";
    persistedAudioModel?: string;
    onSubmissionPlan?: (manifest: import("@/services/api/assistant-continuation").AssistantSubmissionManifest) => Promise<void>;
    registerPendingNodeIds: (nodeIds: string[]) => void;
    onTargetSettled?: (targetNodeId: string) => void;
};
