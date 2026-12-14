import { App as AntApp, ConfigProvider } from "antd";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { createRoot } from "react-dom/client";

import { Minimap } from "../../src/components/canvas/canvas-mini-map";
import { CanvasImageViewerModal } from "../../src/components/canvas/image-viewer/canvas-image-viewer-modal";
import { getAntThemeConfig } from "../../src/lib/app-theme";
import { applyBatchPrimaryImage } from "../../src/lib/canvas/canvas-project-domain";
import { useActiveTheme } from "../../src/stores/canvas/use-canvas-theme-store";
import { CanvasNodeType, type CanvasNodeData, type ViewportTransform } from "../../src/types/canvas";

const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
});

const minimapNodes: CanvasNodeData[] = [
    { id: "m-img-1", type: CanvasNodeType.Image, title: "图片1", position: { x: 0, y: 0 }, width: 340, height: 480, metadata: { status: "success", content: "/img/b1.svg" } },
    { id: "m-img-2", type: CanvasNodeType.Image, title: "女孩 生成角色设定图: 保持面部特征一致", position: { x: 380, y: 0 }, width: 340, height: 480, metadata: { status: "success", content: "/img/b2.svg" } },
    { id: "m-vid-1", type: CanvasNodeType.Video, title: "视频节点1", position: { x: 760, y: 0 }, width: 420, height: 240, metadata: { status: "success" } },
    { id: "m-img-3", type: CanvasNodeType.Image, title: "女孩 生成角色设定图: 背面三视图", position: { x: 380, y: 520 }, width: 340, height: 480, metadata: { status: "success", content: "/img/b3.svg" } },
    { id: "m-img-4", type: CanvasNodeType.Image, title: "女孩 生成角色设定图: 侧面特写", position: { x: 380, y: 1040 }, width: 340, height: 480, metadata: { status: "success", content: "/img/b4.svg" } },
    { id: "m-img-5", type: CanvasNodeType.Image, title: "女孩 生成角色设定图: 全身镜头", position: { x: 380, y: 1560 }, width: 340, height: 480, metadata: { status: "success", content: "/img/b1.svg" } },
];

function makeInitialBatchNodes(): CanvasNodeData[] {
    const childIds = ["batch-c1", "batch-c2", "batch-c3", "batch-c4"];
    const children: CanvasNodeData[] = childIds.map((id, idx) => ({
        id,
        type: CanvasNodeType.Image,
        title: `多图生成 · ${idx + 1}`,
        position: { x: 460 + (idx % 2) * 380, y: Math.floor(idx / 2) * 320 },
        width: 340,
        height: 240,
        metadata: {
            status: "success",
            batchRootId: "batch-root",
            content: `/img/b${idx + 1}.svg`,
            storageKey: `resource:res-b${idx + 1}`,
            naturalWidth: 1600,
            naturalHeight: 900,
            bytes: 40960,
            mimeType: "image/png",
            model: "seedream-4.0",
            size: "16:9",
            quality: "2K",
            prompt: `MULTI IMAGE PROMPT ${idx + 1}`,
            taskId: `task-b${idx + 1}`,
            taskCompletedAt: `2026-12-12T09:0${idx}:00.000Z`,
        },
    }));
    const root: CanvasNodeData = {
        id: "batch-root",
        type: CanvasNodeType.Image,
        title: "多图生成",
        position: { x: 0, y: 0 },
        width: 340,
        height: 240,
        metadata: {
            status: "success",
            isBatchRoot: true,
            batchChildIds: childIds,
            primaryImageId: "batch-c1",
            imageBatchExpanded: false,
            content: children[0]!.metadata!.content,
            storageKey: children[0]!.metadata!.storageKey,
            naturalWidth: 1600,
            naturalHeight: 900,
            bytes: 40960,
            mimeType: "image/png",
            model: "seedream-4.0",
            size: "16:9",
            quality: "2K",
            prompt: "MULTI IMAGE ROOT PROMPT",
        },
    };
    return [root, ...children];
}

declare global {
    interface Window {
        __minimapBatchHarness?: {
            openPreview: (nodeId: string) => void;
            closePreview: () => void;
            getPrimaryImageId: () => string | undefined;
            getViewport: () => ViewportTransform;
            getOpenedInfoNodeId: () => string | null;
        };
    }
}

function HarnessApp() {
    const colorTheme = useActiveTheme();
    const [viewport, setViewport] = useState<ViewportTransform>({ x: 100, y: 80, k: 0.5 });
    const [batchNodes, setBatchNodes] = useState<CanvasNodeData[]>(() => makeInitialBatchNodes());
    const [previewNodeId, setPreviewNodeId] = useState<string | null>(null);
    const [openedInfoNodeId, setOpenedInfoNodeId] = useState<string | null>(null);

    const previewNode = previewNodeId ? batchNodes.find((item) => item.id === previewNodeId) || null : null;
    const rootNode = batchNodes.find((item) => item.id === "batch-root");

    window.__minimapBatchHarness = {
        openPreview: (nodeId) => setPreviewNodeId(nodeId),
        closePreview: () => setPreviewNodeId(null),
        getPrimaryImageId: () => rootNode?.metadata?.primaryImageId,
        getViewport: () => viewport,
        getOpenedInfoNodeId: () => openedInfoNodeId,
    };

    return (
        <QueryClientProvider client={queryClient}>
            <ConfigProvider theme={getAntThemeConfig(colorTheme === "dark")}>
                <AntApp>
                    <div className="relative h-full w-full" style={{ width: 1280, height: 800 }}>
                        <Minimap
                            nodes={minimapNodes}
                            viewport={viewport}
                            viewportSize={{ width: 1280, height: 800 }}
                            onViewportPreviewChange={setViewport}
                            onViewportChange={setViewport}
                        />
                        {previewNode ? (
                            <CanvasImageViewerModal
                                open
                                src={previewNode.metadata?.content || ""}
                                alt={previewNode.title || "图片"}
                                node={previewNode}
                                batchNodes={batchNodes}
                                projectId="proj-batch-test"
                                onClose={() => setPreviewNodeId(null)}
                                onOpenNodeInfo={(id) => setOpenedInfoNodeId(id)}
                                onSetBatchPrimary={(child) => {
                                    const rootId = child.metadata?.batchRootId;
                                    if (!rootId) return;
                                    setBatchNodes((current) => current.map((item) => (item.id === rootId ? applyBatchPrimaryImage(item, child) : item)));
                                }}
                            />
                        ) : null}
                    </div>
                </AntApp>
            </ConfigProvider>
        </QueryClientProvider>
    );
}

createRoot(document.getElementById("root")!).render(<HarnessApp />);
