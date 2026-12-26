import { useCallback, useEffect, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { App } from "antd";
import copyToClipboard from "copy-to-clipboard";
import { nanoid } from "nanoid";

import { cutCanvasSelection } from "@/lib/canvas/canvas-cut-selection";
import { NODE_DEFAULT_SIZE } from "@/constant/canvas";
import { FOLDER_COLLAPSED_HEIGHT, FOLDER_COLLAPSED_WIDTH, FRAME_HEADER_HEIGHT, getFrameChildIds, getFrameChildren, isFrameNode, packNodesIntoCollapsedFolder } from "@/lib/canvas/canvas-frame";
import { alignCanvasNodes, findNonOverlappingNodeCenter, layoutCanvasAuto, layoutCanvasFlow, layoutCanvasNodes, nextCanvasVersionLabel, spreadCanvasNodes, type CanvasAlignmentMode } from "@/lib/canvas/canvas-layout";
import { applyCanvasConnectionPromptSync } from "@/lib/canvas/canvas-resource-references";
import { cleanupRemovedConnectionsReferenceMetadata } from "@/lib/canvas/canvas-reference-replace";
import { createCanvasNode, isHiddenBatchChild, removeCanvasNodes } from "@/lib/canvas/canvas-project-domain";
import { CANVAS_NODES_CLIPBOARD_PREFIX, CANVAS_NODES_JSON_CLIPBOARD_PREFIX } from "@/lib/canvas/canvas-clipboard";
import { isolateCopiedDirectorScenes, isolateCopiedNodeMetadata, nextCopiedNodeTitle } from "@/lib/canvas/canvas-node-copy";
import { newCanvasMediaGeneratorMetadata } from "@/lib/canvas/canvas-generation-config";
import { canOpenCanvasNodePromptPanel } from "@/lib/canvas/canvas-node-semantics";
import { getCanvasNodeCreationDisabledReason } from "@/lib/canvas/canvas-feature-availability";
import { CanvasNodeType, type CanvasConnection, type CanvasFolderStyle, type CanvasFolderTheme, type CanvasNodeData, type CanvasNodeMetadata, type CanvasNodeTypeId, type Position } from "@/types/canvas";
import { cloneCanvasDrawing, removeCanvasDrawing } from "@/lib/canvas/canvas-drawing-storage";
import { isLocalWorkspaceMode } from "@/services/workspace-mode";
import { syncLocalCanvasSnapshot } from "@/services/local-workspace-sync";
import type { CanvasDrawingEngine } from "@/lib/canvas/canvas-drawing-engine";
import { useEffectiveConfig } from "@/stores/use-config-store";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import type { DirectorScene } from "@/types/director";
import { hasCancellableCanvasNodeTask } from "@/lib/canvas/canvas-node-task-state";
import { cancelWorkflowRun } from "@/services/api/canvas-workflows";
import { cancelGenerationTask } from "@/services/api/task-center";
import { canvasTaskConfirmation } from "./canvas-task-confirmation";
import type { CanvasPageUiStoreHook } from "@/stores/canvas/use-canvas-page-ui-store";

type CanvasClipboard = {
    marker: string;
    nodes: CanvasNodeData[];
    connections: CanvasConnection[];
    directorScenes?: DirectorScene[];
};

const CANVAS_NODES_CLIPBOARD_STORAGE_KEY = "open-ai-canvas:nodes-clipboard";

type UseCanvasNodeOperationsOptions = {
    pageUi: CanvasPageUiStoreHook;
    projectId: string;
    viewportScale?: number;
    defaultDrawingEngine: CanvasDrawingEngine;
    nodesRef: { current: CanvasNodeData[] };
    connectionsRef: { current: CanvasConnection[] };
    selectedNodeIdsRef: { current: Set<string> };
    getCanvasCenter: () => Position;
    setNodes: Dispatch<SetStateAction<CanvasNodeData[]>>;
    setConnections: Dispatch<SetStateAction<CanvasConnection[]>>;
    onNodesDeleted: (removedIds: Set<string>, nextNodes: CanvasNodeData[], removedNodes: CanvasNodeData[]) => void;
};

export function useCanvasNodeOperations({
    pageUi,
    projectId,
    viewportScale = 1,
    defaultDrawingEngine,
    nodesRef,
    connectionsRef,
    selectedNodeIdsRef,
    getCanvasCenter,
    setNodes,
    setConnections,
    onNodesDeleted,
}: UseCanvasNodeOperationsOptions) {
    const { message, modal } = App.useApp();
    const deletionContext = useRef({ projectId });
    if (deletionContext.current.projectId !== projectId) deletionContext.current = { projectId };
    const mounted = useRef(true);
    const deleteConfirmation = useRef<{ destroy?: () => void } | null>(null);
    const recoveryConfirmation = useRef<{ destroy?: () => void } | null>(null);
    useLayoutEffect(() => {
        mounted.current = true;
        const dismiss = () => {
            const pending = deleteConfirmation.current;
            deleteConfirmation.current = null;
            pending?.destroy?.();
            recoveryConfirmation.current?.destroy?.();
            recoveryConfirmation.current = null;
        };
        return () => {
            mounted.current = false;
            dismiss();
        };
    }, [projectId]);
    const effectiveConfig = useEffectiveConfig();
    const clipboardRef = useRef<CanvasClipboard | null>(null);
    const preferCopiedNodesRef = useRef(false);
    const markerWritePendingRef = useRef(false);
    const markerWriteSequenceRef = useRef(0);
    const internalMarkerWriteRef = useRef(false);
    const [hasCopiedNodes, setHasCopiedNodes] = useState(false);

    const releaseCopiedNodesPastePriority = useCallback(() => {
        if (internalMarkerWriteRef.current) return;
        markerWriteSequenceRef.current += 1;
        markerWritePendingRef.current = false;
        preferCopiedNodesRef.current = false;
    }, []);

    const shouldPreferCopiedNodes = useCallback(() => markerWritePendingRef.current || preferCopiedNodesRef.current, []);

    useEffect(() => {
        window.addEventListener("copy", releaseCopiedNodesPastePriority);
        window.addEventListener("cut", releaseCopiedNodesPastePriority);
        window.addEventListener("blur", releaseCopiedNodesPastePriority);
        return () => {
            window.removeEventListener("copy", releaseCopiedNodesPastePriority);
            window.removeEventListener("cut", releaseCopiedNodesPastePriority);
            window.removeEventListener("blur", releaseCopiedNodesPastePriority);
        };
    }, [releaseCopiedNodesPastePriority]);

    const commitNodes = useCallback((nextNodes: CanvasNodeData[]) => {
        nodesRef.current = nextNodes;
        setNodes(nextNodes);
    }, [nodesRef, setNodes]);

    const commitConnections = useCallback((nextConnections: CanvasConnection[]) => {
        connectionsRef.current = nextConnections;
        setConnections(nextConnections);
    }, [connectionsRef, setConnections]);

    const isolateDirectorCopies = useCallback((copies: CanvasNodeData[], idMap: ReadonlyMap<string, string>, sourceScenes?: DirectorScene[]) => {
        const store = useCanvasStore.getState();
        const project = store.projects.find((item) => item.id === projectId);
        const isolated = isolateCopiedDirectorScenes(copies, sourceScenes || project?.directorScenes || [], idMap);
        if (project && isolated.scenes.length) store.updateProject(projectId, { directorScenes: [...project.directorScenes, ...isolated.scenes] });
        return isolated.nodes;
    }, [projectId]);

    const cloneDrawingForNode = useCallback((source: CanvasNodeData, target: CanvasNodeData, failureMessage: string) => {
        const sourceDrawingId = source.metadata?.drawingId;
        const targetDrawingId = target.metadata?.drawingId;
        if (!projectId || !sourceDrawingId || !targetDrawingId) return;
        void cloneCanvasDrawing(projectId, sourceDrawingId, targetDrawingId).then((saved) => {
            if (!saved) {
                if (source.metadata?.drawingShapeCount) message.warning("原绘图内容未在本机找到，已创建空白副本");
                return;
            }
            // 克隆落盘后提升修订号，确保已经挂载的新卡片重新读取派生预览。
            commitNodes(nodesRef.current.map((node) => node.id === target.id ? {
                ...node,
                metadata: {
                    ...node.metadata,
                    drawingEngine: saved.engine,
                    drawingRevision: saved.revision,
                    drawingUpdatedAt: saved.updatedAt,
                    drawingShapeCount: saved.shapeCount,
                    drawingPageCount: saved.pageCount,
                },
            } : node));
        }).catch(() => message.error(failureMessage));
    }, [commitNodes, message, nodesRef, projectId]);

    const selectNodes = useCallback((ids: Set<string>) => {
        selectedNodeIdsRef.current = ids;
        const ui = pageUi.getState();
        ui.setSelectedNodeIds(ids);
        ui.setSelectedConnectionId(null);
    }, [pageUi, projectId, selectedNodeIdsRef]);

    const createNode = useCallback((type: CanvasNodeTypeId, position?: Position) => {
        const disabledReason = getCanvasNodeCreationDisabledReason(type);
        if (disabledReason) {
            message.info(disabledReason);
            return;
        }
        const metadata: CanvasNodeMetadata | undefined = type === CanvasNodeType.Drawing
            ? { drawingEngine: defaultDrawingEngine }
            : type === CanvasNodeType.Config
                ? { generationMode: "image", workflowProvider: "model" }
                : type === CanvasNodeType.Image || type === CanvasNodeType.Video || type === CanvasNodeType.Audio
                    ? newCanvasMediaGeneratorMetadata(effectiveConfig, type === CanvasNodeType.Image ? "image" : type === CanvasNodeType.Video ? "video" : "audio")
                : undefined;
        const center = position || getCanvasCenter();
        // Only menu-created nodes use the implicit canvas center; find open
        // space nearby so newly created cards do not pile on top of existing ones.
        const defaultSize = NODE_DEFAULT_SIZE[type as keyof typeof NODE_DEFAULT_SIZE] ?? { width: 320, height: 220 };
        const creationPosition = position || findNonOverlappingNodeCenter(center, defaultSize, nodesRef.current);
        const node = createCanvasNode(type, creationPosition, metadata);
        // Keep the processing controls below the card within the initial view.
        if (type === CanvasNodeType.Upscale && !position) node.position.y -= 220 / Math.max(0.5, viewportScale || 1);
        if (type === CanvasNodeType.Text) {
            const nextNumber = nodesRef.current.filter((item) => item.type === CanvasNodeType.Text).length + 1;
            node.title = `文本节点 ${nextNumber}`;
        }
        if (type === CanvasNodeType.Image || type === CanvasNodeType.Video || type === CanvasNodeType.Audio) {
            const nextNumber = nodesRef.current.filter((item) => item.type === type).length + 1;
            const label = type === CanvasNodeType.Image ? "图片节点" : type === CanvasNodeType.Video ? "视频节点" : "音频节点";
            node.title = `${label} ${nextNumber}`;
        }
        commitNodes([...nodesRef.current, node]);
        selectNodes(new Set([node.id]));
        const { setDialogNodeId } = pageUi.getState();
        if (type === CanvasNodeType.Script) setDialogNodeId(null);
        if (canOpenCanvasNodePromptPanel(node) && type !== CanvasNodeType.Text) setDialogNodeId(node.id);
    }, [pageUi, commitNodes, defaultDrawingEngine, effectiveConfig, getCanvasCenter, message, nodesRef, projectId, selectNodes, viewportScale]);

    const createFolder = useCallback((position?: Position, linked?: { id: string; projectId: string; title: string; style: CanvasFolderStyle; theme: CanvasFolderTheme; createdAt: string }) => {
        const folder = createCanvasNode(CanvasNodeType.Frame, position || getCanvasCenter(), {
            frame: {
                collapsed: true,
                expandedWidth: NODE_DEFAULT_SIZE[CanvasNodeType.Frame].width,
                expandedHeight: NODE_DEFAULT_SIZE[CanvasNodeType.Frame].height,
            },
            folder: {
                style: linked?.style || "glass",
                theme: linked?.theme || "aurora",
                createdAt: linked?.createdAt || new Date().toISOString(),
                assetFolderId: linked?.id,
                projectId: linked?.projectId,
            },
        });
        folder.title = linked?.title || "我的文件";
        folder.width = FOLDER_COLLAPSED_WIDTH;
        folder.height = FOLDER_COLLAPSED_HEIGHT;
        commitNodes([...nodesRef.current, folder]);
        selectNodes(new Set([folder.id]));
        message.success(linked ? "素材文件夹已放到画布，打开可浏览其中内容" : "文件夹已创建，可拖入任意非容器节点");
    }, [commitNodes, getCanvasCenter, message, nodesRef, selectNodes]);

    const packSelectedIntoFolder = useCallback(() => {
        const packed = packNodesIntoCollapsedFolder(nodesRef.current, selectedNodeIdsRef.current, (position, count) => {
            const folder = createCanvasNode(CanvasNodeType.Frame, position, {
                frame: {
                    collapsed: true,
                    expandedWidth: NODE_DEFAULT_SIZE[CanvasNodeType.Frame].width,
                    expandedHeight: NODE_DEFAULT_SIZE[CanvasNodeType.Frame].height,
                },
                folder: { style: "glass", theme: "aurora", createdAt: new Date().toISOString() },
            });
            folder.title = "我的文件";
            folder.width = FOLDER_COLLAPSED_WIDTH;
            folder.height = FOLDER_COLLAPSED_HEIGHT;
            return folder;
        });
        if (!packed) {
            message.warning("请至少选择两个非容器节点");
            return;
        }
        commitNodes(packed.nodes);
        selectNodes(new Set([packed.folderId]));
        message.success(`已将 ${packed.count} 个节点收纳到文件夹`);
    }, [commitNodes, message, nodesRef, selectNodes, selectedNodeIdsRef]);

    const arrangeSelectedNodes = useCallback((mode: "row" | "column" | "grid" | "flow") => {
        const selected = nodesRef.current.filter((node) => selectedNodeIdsRef.current.has(node.id) && !node.metadata?.locked && !isFrameNode(node));
        if (selected.length < 2) return;
        const positions = mode === "flow" ? layoutCanvasFlow(selected, connectionsRef.current) : layoutCanvasNodes(selected, mode);
        commitNodes(nodesRef.current.map((node) => positions.has(node.id) ? { ...node, position: positions.get(node.id)! } : node));
        message.success(mode === "flow" ? "已按连线整理" : "已整理选中节点");
    }, [commitNodes, connectionsRef, message, nodesRef, selectedNodeIdsRef]);

    const autoArrangeCanvasNodes = useCallback(() => {
        const currentNodes = nodesRef.current;
        const selectedIds = selectedNodeIdsRef.current;
        const arrangeable = currentNodes.filter((node) => !node.metadata?.locked && !isFrameNode(node) && !isHiddenBatchChild(node, currentNodes));
        const selectedArrangeable = selectedIds.size > 0 ? arrangeable.filter((node) => selectedIds.has(node.id)) : [];
        // Only scope arrangement to selection when 2+ nodes are explicitly
        // multi-selected; with 0 or 1 selected node, tidy the whole canvas.
        const arrangeSelection = selectedArrangeable.length >= 2;
        const candidates = arrangeSelection ? selectedArrangeable : arrangeable.filter((node) => !node.parentId);
        if (candidates.length < 2) {
            message.info("画布中至少需要两个可整理节点");
            return;
        }

        const positions = layoutCanvasAuto(candidates, connectionsRef.current);
        commitNodes(currentNodes.map((node) => positions.has(node.id) ? { ...node, position: positions.get(node.id)! } : node));
        message.success(arrangeSelection ? "已按媒体分类整理选中节点" : "已按媒体分类整理画布");
    }, [commitNodes, connectionsRef, message, nodesRef, selectedNodeIdsRef]);

    const spreadSelectedNodes = useCallback(() => {
        const currentNodes = nodesRef.current;
        const selected = currentNodes.filter((node) => selectedNodeIdsRef.current.has(node.id) && !node.metadata?.locked && !isFrameNode(node) && !isHiddenBatchChild(node, currentNodes));
        if (selected.length < 2) {
            message.info("请至少选择两个可整理节点");
            return;
        }
        const positions = spreadCanvasNodes(selected);
        if (!positions.size) return;
        commitNodes(currentNodes.map((node) => positions.has(node.id) ? { ...node, position: positions.get(node.id)! } : node));
        message.success("已按相对布局加大间距");
    }, [commitNodes, message, nodesRef, selectedNodeIdsRef]);

    const alignSelectedNodes = useCallback((mode: CanvasAlignmentMode) => {
        const selected = nodesRef.current.filter((node) => selectedNodeIdsRef.current.has(node.id) && !node.metadata?.locked && !isFrameNode(node));
        if (selected.length < 2 || ((mode === "distributeX" || mode === "distributeY") && selected.length < 3)) return;
        const positions = alignCanvasNodes(selected, mode);
        commitNodes(nodesRef.current.map((node) => positions.has(node.id) ? { ...node, position: positions.get(node.id)! } : node));
        message.success(mode === "distributeX" || mode === "distributeY" ? "已等距分布选中节点" : "已对齐选中节点");
    }, [commitNodes, message, nodesRef, selectedNodeIdsRef]);

    const createStoryboardGroup = useCallback(() => {
        const images = nodesRef.current
            .filter((node) => selectedNodeIdsRef.current.has(node.id) && !node.metadata?.locked && node.type === CanvasNodeType.Image && Boolean(node.metadata?.content))
            .sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x);
        if (images.length < 2) {
            message.warning("请至少选择两张已有图片");
            return;
        }
        const gap = 24;
        const padding = 24;
        const columns = Math.min(4, Math.ceil(Math.sqrt(images.length)));
        const rows = Math.ceil(images.length / columns);
        const cellWidth = Math.max(...images.map((node) => node.width));
        const cellHeight = Math.max(...images.map((node) => node.height));
        const left = Math.min(...images.map((node) => node.position.x));
        const top = Math.min(...images.map((node) => node.position.y));
        const frameWidth = padding * 2 + columns * cellWidth + (columns - 1) * gap;
        const frameHeight = FRAME_HEADER_HEIGHT + padding * 2 + rows * cellHeight + (rows - 1) * gap;
        const frame = createCanvasNode(CanvasNodeType.Frame, { x: left + frameWidth / 2 - padding, y: top + frameHeight / 2 - FRAME_HEADER_HEIGHT - padding }, {
            workflowKind: "storyboard",
            workflowTitle: "分镜组",
            frame: { collapsed: false, expandedWidth: frameWidth, expandedHeight: frameHeight },
        });
        frame.title = `分镜组 · ${images.length} 镜`;
        frame.position = { x: left - padding, y: top - FRAME_HEADER_HEIGHT - padding };
        frame.width = frameWidth;
        frame.height = frameHeight;
        const imageIndex = new Map(images.map((node, index) => [node.id, index]));
        const nextNodes: CanvasNodeData[] = [
            ...nodesRef.current.map((node) => {
                const index = imageIndex.get(node.id);
                if (index === undefined) return node;
                const column = index % columns;
                const row = Math.floor(index / columns);
                return {
                    ...node,
                    parentId: frame.id,
                    position: {
                        x: frame.position.x + padding + column * (cellWidth + gap) + (cellWidth - node.width) / 2,
                        y: frame.position.y + FRAME_HEADER_HEIGHT + padding + row * (cellHeight + gap) + (cellHeight - node.height) / 2,
                    },
                    metadata: { ...node.metadata, workflowKind: node.metadata?.workflowKind || "shot", shotIndex: node.metadata?.shotIndex || index + 1 },
                };
            }),
            frame,
        ];
        commitNodes(nextNodes);
        selectNodes(new Set([frame.id]));
        message.success(`已创建 ${images.length} 镜分镜组`);
    }, [commitNodes, message, nodesRef, selectNodes, selectedNodeIdsRef]);

    const createReferenceGroup = useCallback(() => {
        const media = nodesRef.current
            .filter((node) => selectedNodeIdsRef.current.has(node.id) && !node.metadata?.locked && (node.type === CanvasNodeType.Image || node.type === CanvasNodeType.Video) && Boolean(node.metadata?.content))
            .sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x);
        if (media.length < 2) {
            message.warning("请至少选择两个已有图片或视频节点");
            return;
        }
        const gap = 20;
        const padding = 24;
        const columns = Math.min(3, Math.ceil(Math.sqrt(media.length)));
        const rows = Math.ceil(media.length / columns);
        const cellWidth = Math.max(...media.map((node) => node.width));
        const cellHeight = Math.max(...media.map((node) => node.height));
        const left = Math.min(...media.map((node) => node.position.x));
        const top = Math.min(...media.map((node) => node.position.y));
        const frameWidth = padding * 2 + columns * cellWidth + (columns - 1) * gap;
        const frameHeight = FRAME_HEADER_HEIGHT + padding * 2 + rows * cellHeight + (rows - 1) * gap;
        const frame = createCanvasNode(CanvasNodeType.Frame, { x: left + frameWidth / 2, y: top + frameHeight / 2 }, {
            workflowKind: "reference_set",
            workflowTitle: "引用组",
            referenceAssetNodeIds: media.map((node) => node.id),
            frame: { collapsed: false, expandedWidth: frameWidth, expandedHeight: frameHeight },
        });
        frame.title = `引用组 · ${media.length} 项`;
        frame.position = { x: left - padding, y: top - FRAME_HEADER_HEIGHT - padding };
        frame.width = frameWidth;
        frame.height = frameHeight;
        const mediaIndex = new Map(media.map((node, index) => [node.id, index]));
        commitNodes([
            ...nodesRef.current.map((node) => {
                const index = mediaIndex.get(node.id);
                if (index === undefined) return node;
                const column = index % columns;
                const row = Math.floor(index / columns);
                return {
                    ...node,
                    parentId: frame.id,
                    position: {
                        x: frame.position.x + padding + column * (cellWidth + gap) + (cellWidth - node.width) / 2,
                        y: frame.position.y + FRAME_HEADER_HEIGHT + padding + row * (cellHeight + gap) + (cellHeight - node.height) / 2,
                    },
                    metadata: { ...node.metadata, referenceSetId: frame.id },
                };
            }),
            frame,
        ]);
        selectNodes(new Set([frame.id]));
        message.success(`已创建 ${media.length} 项引用组，折叠后可作为路由节点`);
    }, [commitNodes, message, nodesRef, selectNodes, selectedNodeIdsRef]);

    const toggleNodeLocked = useCallback((nodeId: string) => {
        const target = nodesRef.current.find((node) => node.id === nodeId);
        if (!target) return;
        const locked = !target.metadata?.locked;
        commitNodes(nodesRef.current.map((node) => node.id === nodeId ? { ...node, metadata: { ...node.metadata, locked } } : node));
        message.success(locked ? "节点已锁定位置和尺寸" : "节点已解锁");
    }, [commitNodes, message, nodesRef]);

    const removeNodes = useCallback((ids: Set<string>) => {
        if (!ids.size) return;
        const previousNodes = nodesRef.current;
        const previousConnections = connectionsRef.current;
        const result = removeCanvasNodes(previousNodes, ids);
        const removedNodes = previousNodes.filter((node) => result.removedIds.has(node.id));
        const nextConnections = previousConnections.filter((connection) => !result.removedIds.has(connection.fromNodeId) && !result.removedIds.has(connection.toNodeId));
        const promptSyncedNodes = applyCanvasConnectionPromptSync(previousNodes, previousConnections, result.nodes, nextConnections);
        const nextNodes = cleanupRemovedConnectionsReferenceMetadata(promptSyncedNodes, previousConnections, nextConnections, result.removedIds, previousNodes);
        commitNodes(nextNodes);
        commitConnections(nextConnections);
        selectNodes(new Set());
        pageUi.getState().clearRemovedNodes(result.removedIds);
        onNodesDeleted(result.removedIds, nextNodes, removedNodes);
        const context = deletionContext.current;
        const drawingIds = removedNodes.flatMap(node => node.type === CanvasNodeType.Drawing && node.metadata?.drawingId ? [node.metadata.drawingId] : []);
        if (drawingIds.length) {
            void Promise.all(drawingIds.map(id => removeCanvasDrawing(projectId, id))).catch(() => {
                if (mounted.current && deletionContext.current === context) message.warning("绘图节点已删除，但本地绘图缓存清理失败");
            });
        }
        // Persist the exact deletion before an external refresh can restore an older graph.
        if (isLocalWorkspaceMode()) {
            void syncLocalCanvasSnapshot(projectId, { nodes: nextNodes, connections: nextConnections })
                .catch(error => console.error("删除节点后的本地后端同步失败", error));
        }
    }, [pageUi, projectId, message, commitConnections, commitNodes, connectionsRef, nodesRef, onNodesDeleted, selectNodes]);

    const deleteNodes = useCallback((ids: Set<string>) => {
        if (!ids.size || deleteConfirmation.current || !mounted.current) return;
        const requestedIds = new Set(ids);
        const removedIds = removeCanvasNodes(nodesRef.current, requestedIds).removedIds;
        const removedNodes = nodesRef.current.filter((node) => removedIds.has(node.id));
        const activeBatchItems = removedNodes.flatMap((node) => node.metadata?.generationBatches?.flatMap((batch) =>
            batch.items.filter((item) => ["waiting", "submitting", "queued", "running"].includes(item.status))) || []);
        const hasActiveWorkflow = removedNodes.some(node => ["queued", "running"].includes(node.metadata?.reusableWorkflow?.run?.status || "") || node.metadata?.reusableWorkflow?.intent);
        if (!hasActiveWorkflow && !removedNodes.some((node) => hasCancellableCanvasNodeTask(node)) && !activeBatchItems.length) {
            removeNodes(requestedIds);
            return;
        }
        const context = deletionContext.current;
        const pending: { destroy?: () => void } = {};
        deleteConfirmation.current = pending;
        const isCurrent = () => mounted.current && deletionContext.current === context;
        const confirmation = modal.confirm({
            ...canvasTaskConfirmation,
            title: "删除正在生成的节点？",
            content: "任务已提交后可能产生费用。",
            okText: "确认删除",
            cancelText: "取消",
            afterClose: () => { if (deleteConfirmation.current === pending) deleteConfirmation.current = null; },
            onOk: async () => {
                if (deleteConfirmation.current !== pending || !isCurrent()) return;
                const currentRemovedIds = removeCanvasNodes(nodesRef.current, requestedIds).removedIds;
                const currentRemovedNodes = nodesRef.current.filter((node) => currentRemovedIds.has(node.id));
                const taskIds = new Set([
                    ...currentRemovedNodes.filter((node) => hasCancellableCanvasNodeTask(node)).map((node) => node.metadata?.taskId),
                    ...currentRemovedNodes.flatMap((node) => node.metadata?.generationBatches?.flatMap((batch) =>
                        batch.items.filter((item) => ["submitting", "queued", "running"].includes(item.status)).map((item) => item.taskId)) || []),
                ].filter((id): id is string => Boolean(id)));
                // Start cancellation before removing nodes; failures must not block deletion.
                const workflowRuns = new Set(currentRemovedNodes.flatMap(node => {
                    const run = node.metadata?.reusableWorkflow?.run;
                    return run && ["queued", "running"].includes(run.status) ? [run.id] : [];
                }));
                const cancellations = [...[...taskIds].map((id) => cancelGenerationTask(id)), ...[...workflowRuns].map(id => cancelWorkflowRun(id))];
                removeNodes(requestedIds);
                const results = await Promise.allSettled(cancellations);
                if (isCurrent() && results.some((result) => result.status === "rejected")) {
                    message.warning("节点已删除，未能取消的任务将继续运行。");
                }
            },
        });
        pending.destroy = confirmation.destroy;
    }, [message, modal, nodesRef, removeNodes]);

    const deleteConnection = useCallback((connectionId: string) => {
        const previousNodes = nodesRef.current;
        const previousConnections = connectionsRef.current;
        const nextConnections = previousConnections.filter((item) => item.id !== connectionId);
        const promptSyncedNodes = applyCanvasConnectionPromptSync(previousNodes, previousConnections, previousNodes, nextConnections);
        const nextNodes = cleanupRemovedConnectionsReferenceMetadata(promptSyncedNodes, previousConnections, nextConnections, undefined, previousNodes);
        if (nextNodes !== previousNodes) commitNodes(nextNodes);
        commitConnections(nextConnections);
        const ui = pageUi.getState();
        ui.setSelectedConnectionId((current) => current === connectionId ? null : current);
        ui.setContextMenu((current) => current?.type === "connection" && current.connectionId === connectionId ? null : current);
    }, [pageUi, commitConnections, commitNodes, connectionsRef, nodesRef, projectId]);

    const duplicateNode = useCallback((nodeId: string, duplicateMode: "variant" | "copy" = "variant") => {
        const source = nodesRef.current.find((node) => node.id === nodeId);
        if (!source) return;
        const sources = isFrameNode(source) ? [source, ...getFrameChildren(source.id, nodesRef.current)] : [source];
        const idMap = new Map(sources.map((node, index) => [node.id, `${node.type}-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 7)}`]));
        const versionRootId = duplicateMode === "variant" && !isFrameNode(source) ? source.metadata?.versionOfNodeId || source.id : undefined;
        const versionLabel = versionRootId ? nextCanvasVersionLabel(versionRootId, nodesRef.current) : undefined;
        const copyTitle = duplicateMode === "copy" ? nextCopiedNodeTitle(source.title, nodesRef.current.map((node) => node.title)) : undefined;
        const copiedNodes = isolateDirectorCopies(sources.map((node) => {
            const metadata = isolateCopiedNodeMetadata(node, idMap);
            if (node.type === CanvasNodeType.Drawing) {
                metadata.drawingId = `${idMap.get(node.id)}-document`;
                metadata.drawingRevision = 0;
                metadata.drawingUpdatedAt = undefined;
                metadata.drawingShapeCount = 0;
                metadata.drawingPageCount = 1;
            }
            if (node.id === source.id && versionRootId) {
                metadata.versionOfNodeId = versionRootId;
                metadata.versionLabel = versionLabel;
                metadata.versionPrimary = false;
            }
            return {
                ...node,
                id: idMap.get(node.id)!,
                title: node.id === source.id ? copyTitle || `${node.title.replace(/ · [A-Z]$/, "")} · ${versionLabel || "副本"}` : node.title,
                position: { x: node.position.x + 36, y: node.position.y + 36 },
                parentId: node.parentId ? idMap.get(node.parentId) || node.parentId : undefined,
                metadata,
            };
        }), idMap);
        const copiedIds = new Set(sources.map((node) => node.id));
        const copiedConnections = connectionsRef.current
            .filter((connection) => copiedIds.has(connection.fromNodeId) && copiedIds.has(connection.toNodeId))
            .map((connection) => ({ ...connection, id: nanoid(), fromNodeId: idMap.get(connection.fromNodeId)!, toNodeId: idMap.get(connection.toNodeId)! }));
        if (!isFrameNode(source)) {
            connectionsRef.current.filter((connection) => connection.toNodeId === source.id && !copiedIds.has(connection.fromNodeId)).forEach((connection) => copiedConnections.push({ ...connection, id: nanoid(), toNodeId: idMap.get(source.id)! }));
        }
        const id = idMap.get(source.id)!;
        const nextNodes = [
            ...nodesRef.current.map((node) => node.id === source.id && versionRootId && !node.metadata?.versionLabel ? { ...node, title: `${node.title} · A`, metadata: { ...node.metadata, versionOfNodeId: versionRootId, versionLabel: "A", versionPrimary: true, generationResultPlacement: "replace-node" as const } } : node),
            ...copiedNodes,
        ];
        commitNodes(nextNodes);
        commitConnections([...connectionsRef.current, ...copiedConnections]);
        selectNodes(new Set([id]));
        const sourceByTargetId = new Map(sources.map((sourceNode) => [idMap.get(sourceNode.id), sourceNode]));
        copiedNodes.filter((node) => node.type === CanvasNodeType.Drawing).forEach((targetNode) => {
            const sourceNode = sourceByTargetId.get(targetNode.id);
            if (sourceNode) cloneDrawingForNode(sourceNode, targetNode, "绘图副本保存失败，请重新复制");
        });
        pageUi.getState().setDialogNodeId(canOpenCanvasNodePromptPanel(copiedNodes.find((node) => node.id === id)) ? id : null);
    }, [pageUi, cloneDrawingForNode, commitConnections, commitNodes, connectionsRef, isolateDirectorCopies, nodesRef, projectId, selectNodes]);

    const createGenerationReplacement = useCallback((nodeId: string) => {
        const context = deletionContext.current;
        if (!nodesRef.current.some(node => node.id === nodeId)) return;
        recoveryConfirmation.current?.destroy?.();
        const confirmation = modal.confirm({
            ...canvasTaskConfirmation,
            title: "新建节点继续生成？",
            content: "将保留原节点，并带上原提示词、参数和素材连接，新节点不会自动生成。之后点击生成可能再次计费，请先确认历史中没有所需结果。",
            okText: "新建节点",
            cancelText: "取消",
            onOk: () => {
                if (!mounted.current || deletionContext.current !== context) return;
                duplicateNode(nodeId, "copy");
            },
            afterClose: () => { if (recoveryConfirmation.current === confirmation) recoveryConfirmation.current = null; },
        });
        recoveryConfirmation.current = confirmation;
    }, [duplicateNode, modal, nodesRef]);

    const setPrimaryVersion = useCallback((nodeId: string) => {
        const target = nodesRef.current.find((node) => node.id === nodeId);
        if (!target) return;
        const rootId = target.metadata?.versionOfNodeId || target.id;
        commitNodes(nodesRef.current.map((node) => (node.metadata?.versionOfNodeId || node.id) === rootId ? { ...node, metadata: { ...node.metadata, versionPrimary: node.id === nodeId } } : node));
        message.success(`已将 ${target.metadata?.versionLabel || target.title} 设为主版本`);
    }, [commitNodes, message, nodesRef]);

    const copyNodesToClipboard = useCallback((targetIds: Set<string>) => {
        if (!targetIds.size) return;
        const copyIds = new Set(targetIds);
        nodesRef.current.forEach((node) => {
            if (targetIds.has(node.id) && isFrameNode(node)) getFrameChildIds(node.id, nodesRef.current).forEach((childId) => copyIds.add(childId));
        });
        const copiedNodes = nodesRef.current
            .filter((node) => copyIds.has(node.id))
            .map((node) => ({ ...node, position: { ...node.position }, metadata: node.metadata ? { ...node.metadata, frame: node.metadata.frame ? { ...node.metadata.frame } : undefined } : undefined }));
        if (!copiedNodes.length) return;
        const copiedConnections = connectionsRef.current.filter((connection) => copyIds.has(connection.fromNodeId) && copyIds.has(connection.toNodeId)).map((connection) => ({ ...connection }));
        const sceneIds = new Set(copiedNodes.map((node) => node.metadata?.directorSceneId));
        const directorScenes = structuredClone((useCanvasStore.getState().projects.find((item) => item.id === projectId)?.directorScenes || []).filter((scene) => sceneIds.has(scene.id)));
        const marker = `${CANVAS_NODES_CLIPBOARD_PREFIX}${nanoid()}`;
        clipboardRef.current = { marker, nodes: copiedNodes, connections: copiedConnections, directorScenes };
        let persisted = false;
        try {
            sessionStorage.setItem(CANVAS_NODES_CLIPBOARD_STORAGE_KEY, JSON.stringify(clipboardRef.current));
            persisted = true;
        } catch {
            // 大型媒体节点可能超过浏览器存储配额，当前页面内仍可正常粘贴。
            try { sessionStorage.removeItem(CANVAS_NODES_CLIPBOARD_STORAGE_KEY); } catch { /* storage unavailable */ }
        }
        setHasCopiedNodes(true);
        // 写入完成前或写入失败时优先内部节点，避免快速粘贴读到系统残留图片。
        const sequence = markerWriteSequenceRef.current + 1;
        markerWriteSequenceRef.current = sequence;
        markerWritePendingRef.current = true;
        preferCopiedNodesRef.current = true;
        const settle = (written: boolean) => {
            if (markerWriteSequenceRef.current !== sequence) return;
            markerWritePendingRef.current = false;
            preferCopiedNodesRef.current = !written;
        };
        try {
            internalMarkerWriteRef.current = true;
            void copyToClipboard(marker, { format: "text/plain" }).then(settle, () => settle(false));
        } catch {
            settle(false);
        } finally {
            internalMarkerWriteRef.current = false;
        }
        return persisted;
    }, [connectionsRef, nodesRef, projectId]);

    const cutSelectedNodes = useCallback(() => {
        const warning = cutCanvasSelection(nodesRef.current, selectedNodeIdsRef.current, copyNodesToClipboard, deleteNodes);
        if (warning) message.warning(warning);
    }, [copyNodesToClipboard, deleteNodes, message, nodesRef, selectedNodeIdsRef]);

    const copySelectedNodes = useCallback(() => {
        copyNodesToClipboard(new Set(selectedNodeIdsRef.current));
    }, [copyNodesToClipboard, selectedNodeIdsRef]);

    const cloneNodesWithOffset = useCallback((sources: CanvasNodeData[], sourceConnections: CanvasConnection[], dx: number, dy: number, sourceScenes?: DirectorScene[]): string[] => {
        if (!sources.length) return [];
        const idMap = new Map(sources.map((node, index) => [node.id, `${node.type}-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 7)}`]));
        const copiedSourceIds = new Set(sources.map((node) => node.id));
        const reservedTitles = new Set(nodesRef.current.map((node) => node.title));
        const nextNodes = isolateDirectorCopies(sources.map((node) => {
            const metadata = isolateCopiedNodeMetadata(node, idMap);
            const title = nextCopiedNodeTitle(node.title, reservedTitles);
            reservedTitles.add(title);
            if (node.type === CanvasNodeType.Drawing && metadata) {
                metadata.drawingId = `${idMap.get(node.id)}-document`;
                metadata.drawingRevision = 0;
                metadata.drawingUpdatedAt = undefined;
                metadata.drawingShapeCount = 0;
                metadata.drawingPageCount = 1;
            }
            return {
                ...node,
                id: idMap.get(node.id)!,
                title,
                position: { x: node.position.x + dx, y: node.position.y + dy },
                parentId: node.parentId ? idMap.get(node.parentId) : undefined,
                metadata,
            };
        }), idMap, sourceScenes);
        // 1) 内部连线；2) 仍保留到画布上未复制参考节点的入边（只复制结果节点时常见）。
        const nextConnections = sourceConnections.flatMap((connection, index) => {
            const fromNodeId = idMap.get(connection.fromNodeId);
            const toNodeId = idMap.get(connection.toNodeId);
            return fromNodeId && toNodeId ? [{ ...connection, id: `conn-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 7)}`, fromNodeId, toNodeId }] : [];
        });
        connectionsRef.current.forEach((connection) => {
            if (!copiedSourceIds.has(connection.toNodeId) || copiedSourceIds.has(connection.fromNodeId)) return;
            const toNodeId = idMap.get(connection.toNodeId);
            if (!toNodeId) return;
            // 参考节点仍在画布上时，粘贴结果应重新挂上同一入边。
            if (!nodesRef.current.some((node) => node.id === connection.fromNodeId)) return;
            nextConnections.push({ ...connection, id: nanoid(), toNodeId });
        });
        commitNodes([...nodesRef.current, ...nextNodes]);
        commitConnections([...connectionsRef.current, ...nextConnections]);
        const sourceByTargetId = new Map(sources.map((sourceNode) => [idMap.get(sourceNode.id), sourceNode]));
        nextNodes.filter((node) => node.type === CanvasNodeType.Drawing).forEach((targetNode) => {
            const sourceNode = sourceByTargetId.get(targetNode.id);
            if (sourceNode) cloneDrawingForNode(sourceNode, targetNode, "绘图副本保存失败，请重新粘贴");
        });
        const topLevelIds = new Set(nextNodes.filter((node) => !node.parentId).map((node) => node.id));
        selectNodes(topLevelIds);
        const ui = pageUi.getState();
        ui.setContextMenu(null);
        const primaryNode = nextNodes.find((node) => !node.parentId);
        ui.setDialogNodeId(canOpenCanvasNodePromptPanel(primaryNode) ? primaryNode!.id : null);
        return Array.from(topLevelIds);
    }, [pageUi, cloneDrawingForNode, commitConnections, commitNodes, connectionsRef, isolateDirectorCopies, nodesRef, selectNodes]);

    const duplicateNodesByDelta = useCallback((sourceIds: string[], delta: Position): string[] => {
        if (!sourceIds.length || (delta.x === 0 && delta.y === 0)) return [];
        const copyIds = new Set(nodesRef.current.filter((node) => sourceIds.includes(node.id) && !node.metadata?.locked).map((node) => node.id));
        if (!copyIds.size) return [];
        nodesRef.current.forEach((node) => {
            if (copyIds.has(node.id) && isFrameNode(node)) {
                getFrameChildIds(node.id, nodesRef.current).forEach((childId) => {
                    const child = nodesRef.current.find((item) => item.id === childId);
                    if (child && !child.metadata?.locked) copyIds.add(childId);
                });
            }
        });
        const sources = nodesRef.current.filter((node) => copyIds.has(node.id));
        const sourceConnections = connectionsRef.current.filter((conn) => copyIds.has(conn.fromNodeId) && copyIds.has(conn.toNodeId));
        return cloneNodesWithOffset(sources, sourceConnections, delta.x, delta.y);
    }, [cloneNodesWithOffset, connectionsRef, nodesRef]);

    const pasteCopiedNodes = useCallback((position?: Position) => {
        const clipboard = clipboardRef.current;
        if (!clipboard?.nodes.length) return false;
        const center = position || getCanvasCenter();
        const bounds = clipboard.nodes.reduce((current, node) => ({
            left: Math.min(current.left, node.position.x),
            top: Math.min(current.top, node.position.y),
            right: Math.max(current.right, node.position.x + node.width),
            bottom: Math.max(current.bottom, node.position.y + node.height),
        }), { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity });
        const dx = center.x - (bounds.left + bounds.right) / 2;
        const dy = center.y - (bounds.top + bounds.bottom) / 2;
        return cloneNodesWithOffset(clipboard.nodes, clipboard.connections, dx, dy, clipboard.directorScenes).length > 0;
    }, [cloneNodesWithOffset, getCanvasCenter]);

    const restoreCopiedNodesFromText = useCallback((value: string) => {
        const isMarker = value.startsWith(CANVAS_NODES_CLIPBOARD_PREFIX);
        const isLegacyJSON = value.startsWith(CANVAS_NODES_JSON_CLIPBOARD_PREFIX);
        if (!isMarker && !isLegacyJSON) return false;
        try {
            if (isMarker && clipboardRef.current?.marker === value) return true;
            const serialized = isLegacyJSON ? value.slice(CANVAS_NODES_JSON_CLIPBOARD_PREFIX.length) : sessionStorage.getItem(CANVAS_NODES_CLIPBOARD_STORAGE_KEY);
            if (!serialized) return false;
            const parsed = JSON.parse(serialized) as Partial<CanvasClipboard>;
            if ((isMarker && parsed.marker !== value) || !Array.isArray(parsed.nodes) || !parsed.nodes.length) return false;
            if (parsed.connections && !Array.isArray(parsed.connections)) return false;
            if (parsed.directorScenes && !Array.isArray(parsed.directorScenes)) return false;
            clipboardRef.current = { marker: value, nodes: parsed.nodes, connections: parsed.connections || [], directorScenes: parsed.directorScenes };
            setHasCopiedNodes(true);
            preferCopiedNodesRef.current = true;
            markerWritePendingRef.current = false;
            return true;
        } catch {
            return false;
        }
    }, []);

    return {
        alignSelectedNodes,
        autoArrangeCanvasNodes,
        arrangeSelectedNodes,
        spreadSelectedNodes,
        copyNodesToClipboard,
        copySelectedNodes,
        cutSelectedNodes,
        createFolder,
        createNode,
        createGenerationReplacement,
        createReferenceGroup,
        createStoryboardGroup,
        deleteConnection,
        deleteNodes,
        duplicateNode,
        duplicateNodesByDelta,
        hasCopiedNodes,
        packSelectedIntoFolder,
        pasteCopiedNodes,
        restoreCopiedNodesFromText,
        releaseCopiedNodesPastePriority,
        setPrimaryVersion,
        shouldPreferCopiedNodes,
        toggleNodeLocked,
    };
}
