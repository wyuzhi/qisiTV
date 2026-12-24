import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { App } from "antd";

import { NODE_DEFAULT_SIZE } from "@/constant/canvas";
import { extractNodeFromCanvasFolder, FOLDER_COLLAPSED_HEIGHT, FOLDER_COLLAPSED_WIDTH, FRAME_COLLAPSED_HEIGHT, FRAME_COLLAPSED_WIDTH, getFrameChildIds, isCanvasFolderNode, isFrameNode, unpackCanvasFolder } from "@/lib/canvas/canvas-frame";
import { buildCanvasMediaDownloadFileName } from "@/lib/canvas/canvas-media-download";
import { ownedResourceIdFromMediaRef } from "@/services/api/resources";
import { downloadOwnedOrBrowserMedia, reportOwnedMediaSave } from "@/services/desktop-media-save";
import {
    activeImageHistoryIndex,
    executePrimaryImageHistorySwitch,
    removeCanvasImageHistoryItem,
    resolveCanvasNodeImageHistory,
    syncDiscoveredCanvasNodeHistory,
} from "@/lib/canvas/canvas-image-history";
import { writeCanvasNodePrompt } from "@/lib/canvas/canvas-node-prompt";
import { resolveDefaultCanvasNodeSize } from "@/lib/canvas/canvas-node-size";
import { applyBatchPrimaryImage, applyNodeConfigPatch } from "@/lib/canvas/canvas-project-domain";
import { resetGenerationTaskMetadata } from "@/lib/canvas/canvas-project-generation";
import { canvasNodeFailureView } from "@/lib/canvas/canvas-node-failure-view";
import { ensureCanvasNodeAsset } from "@/services/project-asset-sync";
import { useAssetStore, type AssetCategory } from "@/stores/use-asset-store";
import { CanvasNodeType, type CanvasImageHistoryItem, type CanvasNodeData, type CanvasNodeMetadata, type Position } from "@/types/canvas";
import { useCanvasOwnerLifetime } from "./canvas-owner-epoch";
import { createOwnedCanvasUploadGuard, persistOwnedCanvasUploadNode } from "./canvas-upload-ownership";
import type { CanvasPageUiStoreHook } from "@/stores/canvas/use-canvas-page-ui-store";

type UseCanvasNodeEditorOptions = {
    pageUi: CanvasPageUiStoreHook;
    canvasId: string;
    domainProjectId?: string;
    readOnly?: boolean;
    nodesRef: { current: CanvasNodeData[] };
    setNodes: Dispatch<SetStateAction<CanvasNodeData[]>>;
    /** 点开已关联项目素材的画框时，在画框右侧打开该文件夹。 */
    openProjectAssets?: (initialCategory: string, position: Position | undefined, scope: "canvas" | "timeline", initialFolderId: string) => void;
};

export function useCanvasNodeEditor({
    pageUi,
    canvasId,
    domainProjectId,
    readOnly = false,
    nodesRef,
    setNodes,
    openProjectAssets,
}: UseCanvasNodeEditorOptions) {
    const { message } = App.useApp();
    const queryClient = useQueryClient();
    const canvasIdRef = useRef(canvasId);
    canvasIdRef.current = canvasId;
    const { lifetime, mountedRef } = useCanvasOwnerLifetime(canvasId);
    const [collapsingBatchIds, setCollapsingBatchIds] = useState<Set<string>>(new Set());
    const [openingBatchIds, setOpeningBatchIds] = useState<Set<string>>(new Set());
    const [folderBrowserNodeId, setFolderBrowserNodeId] = useState<string | null>(null);
    const batchMotionTimers = useRef(new Map<string, number>());
    useEffect(() => {
        setFolderBrowserNodeId(null);
    }, [canvasId]);
    useEffect(() => () => {
        batchMotionTimers.current.forEach((timer) => window.clearTimeout(timer));
    }, []);

    const handleNodeResize = useCallback((nodeId: string, width: number, height: number, position?: Position) => {
        setNodes((current) => {
            let changed = false;
            const next = current.map((node) => {
                if (node.id !== nodeId || node.metadata?.locked) return node;
                const nextPosition = position || node.position;
                if (node.width === width && node.height === height && node.position.x === nextPosition.x && node.position.y === nextPosition.y) return node;
                changed = true;
                // 打上「用户手动定过尺寸」标记：图片按真实比例自动适配时要避让它，
                // 否则每次图片重新加载都会把用户拉过的尺寸改回去。
                const resized = { ...node, width, height, position: nextPosition, metadata: { ...node.metadata, manualSize: true } };
                if (!isFrameNode(node) || node.metadata?.frame?.collapsed) return resized;
                return { ...resized, metadata: { ...resized.metadata, frame: { collapsed: false, expandedWidth: width, expandedHeight: height } } };
            });
            return changed ? next : current;
        });
    }, [setNodes]);

    const handleResetNodeSize = useCallback((nodeId: string) => {
        if (readOnly) return;
        setNodes((current) => {
            let changed = false;
            const next = current.map((node) => {
                if (node.id !== nodeId || node.metadata?.locked || isFrameNode(node) || node.type === CanvasNodeType.Upscale) return node;
                const def = resolveDefaultCanvasNodeSize(node);
                const nextPos = {
                    x: node.position.x + (node.width - def.width) / 2,
                    y: node.position.y + (node.height - def.height) / 2,
                };
                if (
                    Math.abs(node.width - def.width) < 0.5 &&
                    Math.abs(node.height - def.height) < 0.5 &&
                    !node.metadata?.manualSize &&
                    !node.metadata?.freeResize
                ) {
                    return node;
                }
                changed = true;
                return {
                    ...node,
                    width: def.width,
                    height: def.height,
                    position: nextPos,
                    metadata: {
                        ...node.metadata,
                        manualSize: undefined,
                        freeResize: undefined,
                    },
                };
            });
            return changed ? next : current;
        });
    }, [readOnly, setNodes]);

    const toggleFrameCollapsed = useCallback((nodeId: string) => {
        const frame = nodesRef.current.find((node) => node.id === nodeId && isFrameNode(node));
        if (!frame) return;
        const collapsed = Boolean(frame.metadata?.frame?.collapsed);
        const childIds = getFrameChildIds(nodeId, nodesRef.current);
        setNodes((current) =>
            current.map((node) => {
                if (node.id !== nodeId) return node;
                const frameState = node.metadata?.frame;
                const folder = isCanvasFolderNode(node);
                return collapsed
                    ? { ...node, width: frameState?.expandedWidth || NODE_DEFAULT_SIZE[CanvasNodeType.Frame].width, height: frameState?.expandedHeight || NODE_DEFAULT_SIZE[CanvasNodeType.Frame].height, metadata: { ...node.metadata, frame: { collapsed: false, expandedWidth: frameState?.expandedWidth || NODE_DEFAULT_SIZE[CanvasNodeType.Frame].width, expandedHeight: frameState?.expandedHeight || NODE_DEFAULT_SIZE[CanvasNodeType.Frame].height } } }
                    : { ...node, width: folder ? FOLDER_COLLAPSED_WIDTH : FRAME_COLLAPSED_WIDTH, height: folder ? FOLDER_COLLAPSED_HEIGHT : FRAME_COLLAPSED_HEIGHT, metadata: { ...node.metadata, frame: { collapsed: true, expandedWidth: node.width, expandedHeight: node.height } } };
            }),
        );
        pageUi.getState().setSelectedNodeIds(new Set([nodeId]));
        pageUi.getState().setSelectedConnectionId(null);
        pageUi.getState().setDialogNodeId((current) => (current && childIds.has(current) ? null : current));
        pageUi.getState().setToolbarNodeId(null);
        pageUi.getState().setHoveredNodeId(null);
    }, [pageUi, canvasId, nodesRef, setNodes]);

    const handleFrameToggle = useCallback((nodeId: string) => {
        const node = nodesRef.current.find((item) => item.id === nodeId);
        const linkedFolderId = node?.metadata?.folder?.assetFolderId;
        if (linkedFolderId) {
            openProjectAssets?.("all", node ? { x: node.position.x + node.width + 40, y: node.position.y } : undefined, "canvas", linkedFolderId);
            return;
        }
        if (node && isCanvasFolderNode(node) && node.metadata?.frame?.collapsed) {
            const ui = pageUi.getState();
            ui.setSelectedNodeIds(new Set([nodeId]));
            ui.setSelectedConnectionId(null);
            ui.setDialogNodeId(null);
            ui.setContextMenu(null);
            ui.setToolbarNodeId(null);
            ui.setHoveredNodeId(null);
            setFolderBrowserNodeId(nodeId);
            return;
        }
        toggleFrameCollapsed(nodeId);
    }, [nodesRef, openProjectAssets, pageUi, toggleFrameCollapsed]);

    const unpackFolder = useCallback((folderId: string) => {
        const result = unpackCanvasFolder(nodesRef.current, folderId);
        if (!result) return;
        nodesRef.current = result.nodes;
        setNodes(result.nodes);
        setFolderBrowserNodeId((current) => (current === folderId ? null : current));
        const ui = pageUi.getState();
        ui.setSelectedNodeIds(new Set(result.unpackedIds));
        ui.setSelectedConnectionId(null);
        ui.setContextMenu(null);
        ui.setToolbarNodeId(null);
        message.success(result.unpackedIds.length ? `已解散文件夹，释放 ${result.unpackedIds.length} 个节点` : "已删除空文件夹");
    }, [message, nodesRef, pageUi, setNodes]);

    const removeNodeFromFolder = useCallback((nodeId: string) => {
        const result = extractNodeFromCanvasFolder(nodesRef.current, nodeId);
        if (!result) return;
        nodesRef.current = result.nodes;
        setNodes(result.nodes);
        message.success("已移出文件夹");
    }, [message, nodesRef, setNodes]);

    const handleNodeTitleChange = useCallback((nodeId: string, title: string) => {
        setNodes((current) => current.map((node) => (node.id === nodeId ? { ...node, title } : node)));
    }, [setNodes]);

    const toggleNodeFreeResize = useCallback((nodeId: string) => {
        setNodes((current) =>
            current.map((node) => {
                if (node.id !== nodeId) return node;
                const freeResize = !node.metadata?.freeResize;
                if ((node.type === CanvasNodeType.Image || node.type === CanvasNodeType.Video) && node.metadata?.locked) return node;
                if (freeResize || (node.type !== CanvasNodeType.Image && node.type !== CanvasNodeType.Video)) return { ...node, metadata: { ...node.metadata, freeResize } };
                const ratio = (node.metadata?.naturalWidth || node.width) / (node.metadata?.naturalHeight || node.height || 1);
                const height = node.width / ratio;
                return { ...node, height, position: { x: node.position.x, y: node.position.y + node.height / 2 - height / 2 }, metadata: { ...node.metadata, freeResize } };
            }),
        );
    }, [setNodes]);

    const handleNodeContentChange = useCallback((nodeId: string, content: string) => {
        setNodes((current) => current.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, content, richText: undefined } } : node)));
    }, [setNodes]);

    const toggleBatchExpanded = useCallback((nodeId: string) => {
        const root = nodesRef.current.find((node) => node.id === nodeId);
        if (!root?.metadata?.isBatchRoot) return;
        const isExpanded = Boolean(root.metadata.imageBatchExpanded);
        window.clearTimeout(batchMotionTimers.current.get(nodeId));
        const updateMotionState = isExpanded ? setCollapsingBatchIds : setOpeningBatchIds;
        const clearMotionState = isExpanded ? setOpeningBatchIds : setCollapsingBatchIds;
        clearMotionState((current) => {
            const next = new Set(current);
            next.delete(nodeId);
            return next;
        });
        updateMotionState((current) => new Set(current).add(nodeId));
        batchMotionTimers.current.set(nodeId, window.setTimeout(() => {
            batchMotionTimers.current.delete(nodeId);
            updateMotionState((current) => {
                const next = new Set(current);
                next.delete(nodeId);
                return next;
            });
        }, isExpanded ? 320 : 445 + (root.metadata.batchChildIds?.length || 1) * 24));
        setNodes((current) => current.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, imageBatchExpanded: !node.metadata?.imageBatchExpanded } } : node)));
    }, [nodesRef, setNodes]);

    const setBatchPrimary = useCallback((child: CanvasNodeData) => {
        const rootId = child.metadata?.batchRootId;
        if (!rootId || (!child.metadata?.content && !child.metadata?.storageKey)) return;
        setNodes((current) =>
            current.map((node) =>
                node.id === rootId
                    ? applyBatchPrimaryImage(node, child)
                    : node,
            ),
        );
    }, [setNodes]);

    const handleNodePromptChange = useCallback((nodeId: string, prompt: string) => {
        setNodes((current) => current.map((node) => {
            if (node.id !== nodeId) return node;
            const previousPrompt = node.metadata?.composerContent ?? node.metadata?.prompt ?? "";
            const promptChanged = prompt !== previousPrompt;
            const moderationFailure = canvasNodeFailureView(node).moderationResetOnPromptEdit;
            const metadata = moderationFailure && promptChanged
                ? resetGenerationTaskMetadata(node.metadata, node.metadata?.content ? "success" : "idle")
                : node.metadata;
            return writeCanvasNodePrompt(node, prompt, {
                metadata,
                clearPromptTemplate: promptChanged && Boolean(metadata?.promptTemplateOperation),
            });
        }));
    }, [setNodes]);

    const persistOwnedEditorNode = useCallback(async (node: CanvasNodeData, category?: AssetCategory) => {
        const guard = createOwnedCanvasUploadGuard({
            lifetime,
            canvasId,
            getLiveCanvasId: () => canvasIdRef.current,
            mounted: () => mountedRef.current,
        });
        const result = await persistOwnedCanvasUploadNode({
            owner: guard.owner,
            getLiveCanvasId: () => canvasIdRef.current,
            getLiveLifetime: () => lifetime.current(),
            mounted: () => mountedRef.current,
            canvasId,
            domainProjectId,
            node,
            signal: guard.signal,
            source: "canvas-manual",
            category,
        }, {
            ensureCanvasNodeAsset,
            setNodes,
            invalidateProject: domainProjectId
                ? async (projectId) => { await queryClient.invalidateQueries({ queryKey: ["project", projectId] }); }
                : undefined,
        });
        return { guard, result };
    }, [canvasId, domainProjectId, lifetime, mountedRef, queryClient, setNodes]);

    const handleConfigNodeChange = useCallback((nodeId: string, patch: Partial<CanvasNodeMetadata>) => {
        setNodes((current) => {
            const next = current.map((node) => (node.id === nodeId ? applyNodeConfigPatch(node, patch) : node));
            // 生成入口读取 nodesRef；同步写入，避免刚修改工作流比例就立即生成时仍提交旧值。
            nodesRef.current = next;
            return next;
        });
        if (!patch.assetCategory) return;
        const node = nodesRef.current.find((item) => item.id === nodeId);
        if (!node?.metadata?.content?.trim()) return;
        const updatedNode = applyNodeConfigPatch(node, patch);
        void persistOwnedEditorNode(updatedNode, patch.assetCategory).then(({ guard, result }) => {
            if (!guard.alive()) return;
            if (result.applied) {
                if (updatedNode.metadata?.skipAutoAssetLibrary) {
                    setNodes((current) => current.map((item) => (item.id === nodeId ? { ...item, metadata: { ...item.metadata, skipAutoAssetLibrary: undefined } } : item)));
                }
                if (result.confirmed) message.success("资产分类已更新");
                else message.warning("文件目前只在这台设备上");
                return;
            }
            if (result.error === undefined) return;
            message.error(result.error instanceof Error ? result.error.message : "资产分类更新失败");
        });
    }, [message, nodesRef, persistOwnedEditorNode, setNodes]);

    const downloadNodeImage = useCallback((node: CanvasNodeData) => {
        if (node.type !== CanvasNodeType.Image && node.type !== CanvasNodeType.Video && node.type !== CanvasNodeType.Audio) return;
        if (!node.metadata?.content && !node.metadata?.storageKey) return void message.error("当前节点没有可下载的媒体");
        void reportOwnedMediaSave(message, downloadOwnedOrBrowserMedia({
            fileName: buildCanvasMediaDownloadFileName(node),
            resourceId: ownedResourceIdFromMediaRef(node.metadata?.storageKey, node.metadata?.content),
            storageKey: node.metadata?.storageKey,
            browserUrl: node.metadata?.content,
        }));
    }, [message]);

    const saveNodeAsset = useCallback(async (node: CanvasNodeData) => {
        if (node.type !== CanvasNodeType.Text && node.type !== CanvasNodeType.Image && node.type !== CanvasNodeType.Video && node.type !== CanvasNodeType.Audio) return message.error("当前节点类型不能保存为素材");
        if (!node.metadata?.content?.trim()) return message.error("当前节点没有可保存的内容");
        const { guard, result } = await persistOwnedEditorNode(node);
        if (!guard.alive()) return;
        if (result.applied) {
            if (node.metadata?.skipAutoAssetLibrary) {
                setNodes((current) => current.map((item) => (item.id === node.id ? { ...item, metadata: { ...item.metadata, skipAutoAssetLibrary: undefined } } : item)));
            }
            if (!result.confirmed) message.warning("文件目前只在这台设备上");
            else message.success(result.linkedToProject ? "已加入项目资产" : "已加入我的素材");
            return;
        }
        if (result.error === undefined) return;
        message.error(result.error instanceof Error ? result.error.message : "素材保存失败");
    }, [message, persistOwnedEditorNode, setNodes]);

    const handleFontSizeChange = useCallback((nodeId: string, fontSize: number) => {
        setNodes((current) => current.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, fontSize } } : node)));
    }, [setNodes]);

    const switchNodePrimaryHistoryImage = useCallback(async (
        nodeId: string,
        targetItem: CanvasImageHistoryItem,
        options?: { silentSuccess?: boolean },
    ): Promise<boolean> => {
        const guard = createOwnedCanvasUploadGuard({
            lifetime,
            canvasId,
            getLiveCanvasId: () => canvasIdRef.current,
            mounted: () => mountedRef.current,
        });
        return executePrimaryImageHistorySwitch({
            nodeId,
            targetItem,
            readOnly,
            silentSuccess: options?.silentSuccess,
            getNodes: () => nodesRef.current,
            getAssets: () => useAssetStore.getState().assets,
            ensureAsset: (candidateNode) =>
                ensureCanvasNodeAsset({
                    canvasId: guard.owner.canvasId,
                    domainProjectId,
                    node: candidateNode,
                    source: "canvas-generation",
                    signal: guard.signal,
                }),
            commitNode: (id, committedNode) => {
                const nextSnapshot = nodesRef.current.map((node) => (node.id === id ? committedNode : node));
                nodesRef.current = nextSnapshot;
                setNodes((current) => current.map((node) => (node.id === id ? committedNode : node)));
            },
            isAlive: () => guard.alive(),
            isAbortedError: (error) => guard.suppress(error),
            onBlocked: (reason) => {
                if (reason === "readonly") return;
                if (reason === "loading") message.warning("当前节点正在生成中，暂不能切换主图");
                else if (reason === "retrievable") message.warning("最新生成结果仍可继续取回，请先取回后再切换主图");
                else message.warning("无法切换该版本为主图");
            },
            onAssetError: (text) => message.error(text),
            onAfterConfirmedAsset: domainProjectId
                ? async () => { await queryClient.invalidateQueries({ queryKey: ["project", domainProjectId] }); }
                : undefined,
            onSuccess: () => message.success("已设为当前节点主图"),
        });
    }, [canvasId, domainProjectId, lifetime, message, mountedRef, nodesRef, queryClient, readOnly, setNodes]);

    const stepNodeHistoryImage = useCallback(async (nodeId: string, offset: -1 | 1): Promise<boolean> => {
        if (readOnly) return false;
        const liveNode = nodesRef.current.find((node) => node.id === nodeId);
        if (!liveNode) return false;
        const items = resolveCanvasNodeImageHistory(liveNode);
        if (!items.length) return false;
        const currentIndex = activeImageHistoryIndex(liveNode, items);
        if (currentIndex >= 0 && items.length <= 1) return false;
        const nextIndex = currentIndex < 0
            ? (offset < 0 ? items.length - 1 : 0)
            : (currentIndex + offset + items.length) % items.length;
        const target = items[nextIndex];
        if (!target) return false;
        return switchNodePrimaryHistoryImage(nodeId, target, { silentSuccess: true });
    }, [nodesRef, readOnly, switchNodePrimaryHistoryImage]);

    const restorePreviousNodeHistoryImage = useCallback(async (nodeId: string): Promise<boolean> => {
        if (readOnly) return false;
        const liveNode = nodesRef.current.find((node) => node.id === nodeId);
        if (!liveNode) return false;
        const items = resolveCanvasNodeImageHistory(liveNode);
        const latest = items[items.length - 1];
        if (!latest) return false;
        return switchNodePrimaryHistoryImage(nodeId, latest, { silentSuccess: true });
    }, [nodesRef, readOnly, switchNodePrimaryHistoryImage]);

    const removeNodeHistoryImage = useCallback((
        nodeId: string,
        itemId: string,
        discoveredItems?: CanvasImageHistoryItem[],
    ) => {
        if (readOnly) return;
        const assets = useAssetStore.getState().assets;
        const nextSnapshot = nodesRef.current.map((node) =>
            node.id === nodeId ? removeCanvasImageHistoryItem(node, itemId, assets, discoveredItems) : node,
        );
        nodesRef.current = nextSnapshot;
        setNodes((current) =>
            current.map((node) =>
                node.id === nodeId ? removeCanvasImageHistoryItem(node, itemId, assets, discoveredItems) : node,
            ),
        );
    }, [nodesRef, readOnly, setNodes]);

    const syncDiscoveredNodeHistory = useCallback((
        nodeId: string,
        discoveredItems?: CanvasImageHistoryItem[],
    ) => {
        if (readOnly || !discoveredItems?.length) return;
        const currentTarget = nodesRef.current.find((node) => node.id === nodeId);
        if (!currentTarget) return;
        const synced = syncDiscoveredCanvasNodeHistory(currentTarget, discoveredItems);
        if (synced === currentTarget) return;
        const nextSnapshot = nodesRef.current.map((node) => (node.id === nodeId ? synced : node));
        nodesRef.current = nextSnapshot;
        setNodes((current) =>
            current.map((node) => (node.id === nodeId ? syncDiscoveredCanvasNodeHistory(node, discoveredItems) : node)),
        );
    }, [nodesRef, readOnly, setNodes]);

    return {
        collapsingBatchIds,
        downloadNodeImage,
        folderBrowserNodeId,
        setFolderBrowserNodeId,
        handleConfigNodeChange,
        handleFontSizeChange,
        handleNodeContentChange,
        handleNodePromptChange,
        handleNodeResize,
        handleResetNodeSize,
        handleNodeTitleChange,
        openingBatchIds,
        persistOwnedEditorNode,
        removeNodeFromFolder,
        removeNodeHistoryImage,
        restorePreviousNodeHistoryImage,
        saveNodeAsset,
        setBatchPrimary,
        stepNodeHistoryImage,
        switchNodePrimaryHistoryImage,
        syncDiscoveredNodeHistory,
        toggleBatchExpanded,
        toggleFrameCollapsed,
        handleFrameToggle,
        toggleNodeFreeResize,
        unpackFolder,
    };
}
