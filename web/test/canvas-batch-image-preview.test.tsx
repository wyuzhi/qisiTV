import { describe, expect, test } from "bun:test";
import { App as AntdApp } from "antd";
import { renderToStaticMarkup } from "react-dom/server";

import { CanvasNode } from "@/components/canvas/canvas-node";
import { resolveCanvasImageBatchPreview } from "@/lib/canvas/canvas-batch-preview";
import { CanvasProjectContextMenu } from "@/pages/canvas/canvas-project-context-menu";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

const noop = () => {};

function makeBatchNodes(): { root: CanvasNodeData; children: CanvasNodeData[] } {
    const childIds = ["batch-c1", "batch-c2", "batch-c3", "batch-c4"];
    const children: CanvasNodeData[] = childIds.map((id, idx) => ({
        id,
        type: CanvasNodeType.Image,
        title: `多图测试 · ${idx + 1}`,
        position: { x: 460 + (idx % 2) * 376, y: Math.floor(idx / 2) * 324 },
        width: 340,
        height: 240,
        metadata: {
            status: "success",
            batchRootId: "batch-root",
            content: `/api/resources/res-batch-${idx + 1}/file`,
            storageKey: `resource:res-batch-${idx + 1}`,
            naturalWidth: 1600,
            naturalHeight: 900,
            mimeType: "image/png",
            model: "seedream-4.0",
            size: "16:9",
            quality: "2K",
            prompt: `批次图 ${idx + 1}`,
        },
    }));

    const root: CanvasNodeData = {
        id: "batch-root",
        type: CanvasNodeType.Image,
        title: "多图测试",
        position: { x: 0, y: 0 },
        width: 340,
        height: 240,
        metadata: {
            status: "success",
            isBatchRoot: true,
            batchChildIds: childIds,
            primaryImageId: "batch-c1",
            imageBatchExpanded: true,
            content: children[0]!.metadata!.content,
            storageKey: children[0]!.metadata!.storageKey,
            naturalWidth: 1600,
            naturalHeight: 900,
            mimeType: "image/png",
            model: "seedream-4.0",
            size: "16:9",
            quality: "2K",
            prompt: "多图测试提示词",
        },
    };

    return { root, children };
}

describe("multi-image batch node enlargement affordances", () => {
    test("exposes an enlarge/preview button on non-primary batch child cards when selected", () => {
        const { children } = makeBatchNodes();
        const nonPrimaryChild = children[1]!;

        const html = renderToStaticMarkup(
            <CanvasNode
                data={nonPrimaryChild}
                scale={1}
                isSelected
                isRelated={false}
                isFocusRelated={false}
                isConnectionTarget={false}
                showImageInfo={false}
                batchPrimary={false}
                onMouseDown={noop}
                onHoverStart={noop}
                onHoverEnd={noop}
                onConnectStart={noop}
                onResize={noop}
                onContentChange={noop}
                onViewImage={noop}
                onContextMenu={noop}
            />,
        );

        expect(html).toContain('aria-label="放大预览"');
        expect(html).toContain('aria-label="设为主图"');
    });

    test("keeps enlarge/preview accessible on batch child cards even in readOnly mode", () => {
        const { children } = makeBatchNodes();
        const nonPrimaryChild = children[2]!;

        const html = renderToStaticMarkup(
            <CanvasNode
                data={nonPrimaryChild}
                scale={1}
                readOnly
                isSelected
                isRelated={false}
                isFocusRelated={false}
                isConnectionTarget={false}
                showImageInfo={false}
                batchPrimary={false}
                onMouseDown={noop}
                onHoverStart={noop}
                onHoverEnd={noop}
                onConnectStart={noop}
                onResize={noop}
                onContentChange={noop}
                onViewImage={noop}
                onContextMenu={noop}
            />,
        );

        expect(html).toContain('aria-label="放大预览"');
        expect(html).not.toContain('aria-label="设为主图"');
    });

    test("exposes an enlarge/preview button on the batch root card alongside download", () => {
        const { root, children } = makeBatchNodes();

        const html = renderToStaticMarkup(
            <CanvasNode
                data={root}
                scale={1}
                isSelected
                isRelated={false}
                isFocusRelated={false}
                isConnectionTarget={false}
                showImageInfo={false}
                batchCount={children.length}
                batchExpanded={false}
                onMouseDown={noop}
                onHoverStart={noop}
                onHoverEnd={noop}
                onConnectStart={noop}
                onResize={noop}
                onContentChange={noop}
                onViewImage={noop}
                onContextMenu={noop}
            />,
        );

        expect(html).toContain('aria-label="放大预览"');
        expect(html).toContain('aria-label="下载主图"');
    });

    test("resolves all ready batch images for both batch root and non-primary batch child", () => {
        const { root, children } = makeBatchNodes();
        const allNodes = [root, ...children];

        const fromRoot = resolveCanvasImageBatchPreview(root, allNodes);
        expect(fromRoot).not.toBeNull();
        expect(fromRoot?.items.map((item) => item.nodeId)).toEqual(["batch-c1", "batch-c2", "batch-c3", "batch-c4"]);
        expect(fromRoot?.primaryNodeId).toBe("batch-c1");
        expect(fromRoot?.initialItemId).toBe("batch:batch-c1");

        const fromThirdChild = resolveCanvasImageBatchPreview(children[2], allNodes);
        expect(fromThirdChild).not.toBeNull();
        expect(fromThirdChild?.items.map((item) => item.nodeId)).toEqual(["batch-c1", "batch-c2", "batch-c3", "batch-c4"]);
        expect(fromThirdChild?.primaryNodeId).toBe("batch-c1");
        expect(fromThirdChild?.initialItemId).toBe("batch:batch-c3");
    });

    test("skips failed empty batch children while keeping ready siblings previewable, and preserves child own multi-version history", () => {
        const { root, children } = makeBatchNodes();
        const failedChild: CanvasNodeData = {
            ...children[1]!,
            metadata: { status: "error", batchRootId: root.id, errorDetails: "生成失败" },
        };
        const partialNodes = [root, children[0]!, failedChild, children[2]!, children[3]!];
        const partial = resolveCanvasImageBatchPreview(root, partialNodes);
        expect(partial?.items.map((item) => item.nodeId)).toEqual(["batch-c1", "batch-c3", "batch-c4"]);

        const rerolledChild: CanvasNodeData = {
            ...children[2]!,
            metadata: {
                ...children[2]!.metadata,
                imageHistory: [
                    { id: "h1", storageKey: "resource:res-old", content: "/api/resources/res-old/file" },
                    { id: "h2", storageKey: "resource:res-batch-3", content: "/api/resources/res-batch-3/file" },
                ],
            },
        };
        expect(resolveCanvasImageBatchPreview(rerolledChild, [root, children[0]!, children[1]!, rerolledChild, children[3]!])).toBeNull();
    });

    test("disables preview actions in context menu for loading or all-failed empty batch roots, and enables them once a child image is ready", () => {
        const renderContextMenu = (node: CanvasNodeData, nodes: CanvasNodeData[]) =>
            renderToStaticMarkup(
                <AntdApp>
                    <CanvasProjectContextMenu
                        menu={{ type: "node", x: 120, y: 120, nodeId: node.id }}
                        node={node}
                        nodes={nodes}
                        workspaceMode="professional"
                        isProjectLinked={false}
                        canUndo={false}
                        canRedo={false}
                        canPaste={false}
                        selectedCount={1}
                        screenToCanvas={() => ({ x: 0, y: 0 })}
                        onClose={noop}
                        onAddNode={noop}
                        onAddFolder={noop}
                        onChooseStyle={noop}
                        onOpenDirector={noop}
                        onUpload={noop}
                        onOpenAssets={noop}
                        onOpenProjectCharacters={noop}
                        onOpenGenerationHistory={noop}
                        onUndo={noop}
                        onRedo={noop}
                        onPaste={noop}
                        onCopyNode={noop}
                        onCreateGenerationCopy={noop}
                        onDuplicate={noop}
                        onDeleteNode={noop}
                        onDeleteConnection={noop}
                        onSaveAsset={noop}
                        onViewMedia={noop}
                        onEditText={noop}
                        onOpenDrawing={noop}
                        onGenerateImage={noop}
                        onCopyContent={noop}
                        onCopyMediaUrl={noop}
                        onUploadToArkPrivateAsset={noop}
                        onToggleFrame={noop}
                        onSpreadSelection={noop}
                        onCopySelection={noop}
                        onDeleteSelection={noop}
                    />
                </AntdApp>,
            );

        const isMenuButtonDisabled = (html: string, label: string) => {
            const pattern = new RegExp(`<button([^>]*)>(?:(?!<\\/button>).)*?${label}.*?<\\/button>`);
            const match = html.match(pattern);
            expect(match).not.toBeNull();
            return /\bdisabled(?:=|(?=\s|$))/.test(match![1] || "");
        };

        const loadingRoot: CanvasNodeData = {
            id: "batch-loading-root",
            type: CanvasNodeType.Image,
            title: "生成中多图",
            position: { x: 0, y: 0 },
            width: 340,
            height: 240,
            metadata: {
                status: "loading",
                isBatchRoot: true,
                batchChildIds: ["loading-c1", "loading-c2"],
            },
        };
        const loadingChildren: CanvasNodeData[] = ["loading-c1", "loading-c2"].map((id) => ({
            id,
            type: CanvasNodeType.Image,
            title: id,
            position: { x: 400, y: 0 },
            width: 340,
            height: 240,
            metadata: {
                status: "loading",
                batchRootId: loadingRoot.id,
            },
        }));
        const loadingHtml = renderContextMenu(loadingRoot, [loadingRoot, ...loadingChildren]);
        expect(isMenuButtonDisabled(loadingHtml, "全景预览")).toBe(true);
        expect(isMenuButtonDisabled(loadingHtml, "生成信息")).toBe(true);

        const failedRoot: CanvasNodeData = {
            ...loadingRoot,
            id: "batch-failed-root",
            metadata: {
                status: "error",
                isBatchRoot: true,
                batchChildIds: ["failed-c1", "failed-c2"],
            },
        };
        const failedChildren: CanvasNodeData[] = ["failed-c1", "failed-c2"].map((id) => ({
            id,
            type: CanvasNodeType.Image,
            title: id,
            position: { x: 400, y: 0 },
            width: 340,
            height: 240,
            metadata: {
                status: "error",
                batchRootId: failedRoot.id,
                errorDetails: "生成失败",
            },
        }));
        const failedHtml = renderContextMenu(failedRoot, [failedRoot, ...failedChildren]);
        expect(isMenuButtonDisabled(failedHtml, "全景预览")).toBe(true);
        expect(isMenuButtonDisabled(failedHtml, "生成信息")).toBe(true);

        const readyChild: CanvasNodeData = {
            ...loadingChildren[0]!,
            metadata: {
                status: "success",
                batchRootId: loadingRoot.id,
                content: "/api/resources/res-ready-1/file",
                storageKey: "resource:res-ready-1",
            },
        };
        const partialReadyHtml = renderContextMenu(loadingRoot, [loadingRoot, readyChild, loadingChildren[1]!]);
        expect(isMenuButtonDisabled(partialReadyHtml, "全景预览")).toBe(false);
        expect(isMenuButtonDisabled(partialReadyHtml, "生成信息")).toBe(false);
    });
});
