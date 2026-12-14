import type { Dispatch, SetStateAction } from "react";
import type { useAppProps } from "antd/es/app/context";
import { nanoid } from "nanoid";

import type { VideoReversePromptSubmitOptions } from "@/components/canvas/canvas-video-reverse-prompt-dialog";
import { findAvailableGenerationGroupPosition } from "@/lib/canvas/canvas-generation-layout";
import {
    buildDownstreamVideoNodesFromReversePrompt,
    buildReversePromptResultTitle,
} from "@/lib/canvas/video-reverse-prompt";
import { generationErrorMessage } from "@/lib/generation-error";
import { analyzeMediaFacts } from "@/services/api/operations";
import type { CanvasPageUiStoreHook } from "@/stores/canvas/use-canvas-page-ui-store";
import type { AiConfig } from "@/stores/use-config-store";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData } from "@/types/canvas";
import type { createCanvasMediaOperation } from "./canvas-media-operation";

export type RunCanvasVideoReversePromptDeps = {
    projectId: string;
    nodesRef: { current: CanvasNodeData[] };
    connectionsRef: { current: CanvasConnection[] };
    setNodes: Dispatch<SetStateAction<CanvasNodeData[]>>;
    setConnections: Dispatch<SetStateAction<CanvasConnection[]>>;
    pageUi: CanvasPageUiStoreHook;
    prepareUpscaleResource: (node: CanvasNodeData) => Promise<string>;
    beginMediaOperation: () => ReturnType<typeof createCanvasMediaOperation>;
    persistMediaNodes: (mediaNodes: CanvasNodeData[], mediaConnections?: CanvasConnection[], options?: { signal?: AbortSignal }) => Promise<Map<string, string>>;
    message: useAppProps["message"];
};

export async function runCanvasVideoReversePrompt(
    node: CanvasNodeData,
    options: VideoReversePromptSubmitOptions,
    deps: RunCanvasVideoReversePromptDeps,
): Promise<void> {
    const operation = deps.beginMediaOperation();
    if (!operation.isCurrent()) return;
    if (node.type !== CanvasNodeType.Video || (!node.metadata?.content && !node.metadata?.storageKey)) {
        deps.message.warning("视频节点为空，无法反推提示词");
        return;
    }

    const resultId = nanoid();
    const gap = 96;
    const resultWidth = 468;
    const resultHeight = 440;
    const resultPosition = findAvailableGenerationGroupPosition(
        deps.nodesRef.current,
        { x: node.position.x + node.width + gap, y: node.position.y },
        { width: resultWidth, height: resultHeight },
    );
    const resultTitle = buildReversePromptResultTitle(node.title || "视频", options.outputMode, options.targetModel);
    const pendingNode: CanvasNodeData = {
        id: resultId,
        type: CanvasNodeType.Text,
        title: resultTitle,
        position: resultPosition,
        width: resultWidth,
        height: resultHeight,
        metadata: {
            content: "",
            status: "loading",
            fontSize: 13,
            processingLabel: "正在提取视频视听事实（FFmpeg + Omni）…",
            generatedFromNodeId: node.id,
        },
    };
    const connection: CanvasConnection = { id: nanoid(), fromNodeId: node.id, toNodeId: resultId };

    const nextNodes = [...deps.nodesRef.current, pendingNode];
    const nextConnections = [...deps.connectionsRef.current, connection];
    deps.nodesRef.current = nextNodes;
    deps.connectionsRef.current = nextConnections;
    deps.setNodes(nextNodes);
    deps.setConnections(nextConnections);
    deps.pageUi.getState().setHoveredNodeId(null);
    deps.pageUi.getState().setToolbarNodeId(null);
    deps.pageUi.getState().setSelectedNodeIds(new Set([resultId]));
    deps.pageUi.getState().setSelectedConnectionId(null);
    deps.pageUi.getState().setDialogNodeId(null);

    try {
        const resourceId = await operation.wait(deps.prepareUpscaleResource(node));
        const opResult = await operation.wait(
            analyzeMediaFacts({
                canvasId: deps.projectId,
                resourceId,
                outputMode: options.outputMode,
                targetModel: options.targetModel,
                includeNegative: options.includeNegative,
                includeAudio: options.includeAudio,
                separateLocks: options.separateLocks,
                replacementSubject: options.replacementSubject,
                signal: operation.signal,
            }),
        );
        const data = opResult.result;
        const compiled = data.compiled;
        const liveNode = deps.nodesRef.current.find((item) => item.id === resultId);
        if (!liveNode) return;
        const finalizedTitle = buildReversePromptResultTitle(node.title || "视频", compiled.outputMode, options.targetModel);
        const finalizedNode: CanvasNodeData = {
            ...liveNode,
            title: finalizedTitle,
            metadata: {
                ...liveNode.metadata,
                status: "success",
                processingLabel: undefined,
                errorDetails: undefined,
                content: compiled.text,
                richText: undefined,
                videoReversePrompt: {
                    sourceNodeId: node.id,
                    reviewModel: data.reviewModel,
                    chunksAnalyzed: data.chunksAnalyzed,
                    factIR: data.factIR,
                    outputMode: compiled.outputMode,
                    targetModel: options.targetModel,
                    targetFamily: compiled.targetFamily,
                    includeNegative: options.includeNegative,
                    includeAudio: options.includeAudio,
                    separateLocks: options.separateLocks,
                    replacementSubject: options.replacementSubject,
                    compiled,
                },
            },
        };
        deps.nodesRef.current = deps.nodesRef.current.map((item) => (item.id === resultId ? finalizedNode : item));
        deps.setNodes((current) => current.map((item) => (item.id === resultId ? finalizedNode : item)));
        await operation.wait(deps.persistMediaNodes([finalizedNode], [connection], { signal: operation.signal }));
        const shotCount = (data.factIR.shots ?? []).length;
        deps.message.success(`反推完成（已缓存 ${shotCount} 个镜头事实，可零成本切换模型与形态）`);
    } catch (error) {
        if (!operation.isCurrent()) return;
        const details = generationErrorMessage(error);
        const liveNode = deps.nodesRef.current.find((item) => item.id === resultId);
        if (liveNode) {
            const failedNode: CanvasNodeData = {
                ...liveNode,
                metadata: {
                    ...liveNode.metadata,
                    status: "error",
                    processingLabel: undefined,
                    errorDetails: details,
                },
            };
            deps.nodesRef.current = deps.nodesRef.current.map((item) => (item.id === resultId ? failedNode : item));
            deps.setNodes((current) => current.map((item) => (item.id === resultId ? failedNode : item)));
        }
        deps.message.error(`视频反推失败：${details}`);
    } finally {
        operation.dispose();
    }
}

export function spawnCanvasVideoNodesFromReversePrompt(
    textNode: CanvasNodeData,
    config: AiConfig,
    deps: Pick<RunCanvasVideoReversePromptDeps, "nodesRef" | "connectionsRef" | "setNodes" | "setConnections" | "pageUi" | "message">,
): void {
    const built = buildDownstreamVideoNodesFromReversePrompt(textNode, config, deps.nodesRef.current);
    if (!built || built.nodes.length === 0) {
        deps.message.warning("当前反推结果没有可生成的提示词内容");
        return;
    }
    const nextNodes = [...deps.nodesRef.current, ...built.nodes];
    const nextConnections = [...deps.connectionsRef.current, ...built.connections];
    deps.nodesRef.current = nextNodes;
    deps.connectionsRef.current = nextConnections;
    deps.setNodes(nextNodes);
    deps.setConnections(nextConnections);
    const first = built.nodes[0]!;
    deps.pageUi.getState().setSelectedNodeIds(new Set(built.nodes.map((item) => item.id)));
    deps.pageUi.getState().setSelectedConnectionId(null);
    deps.pageUi.getState().setDialogNodeId(first.id);
    deps.message.success(
        built.nodes.length > 1
            ? `已生成 ${built.nodes.length} 个分段视频节点，可直接逐段生成`
            : "已生成下游视频节点，核对参数后即可开始生成",
    );
}
