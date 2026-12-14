import { lazy, Suspense, type ReactNode } from "react";
import { ArrowLeftRight } from "lucide-react";

import { localAssetToInsertPayload } from "@/lib/canvas/asset-insert-payload";
import { CanvasAssetTray } from "@/components/canvas/canvas-asset-tray";
import { CanvasEmotionWorkspace } from "@/components/canvas/canvas-emotion-workspace";
import { CanvasNodeAnglePanel } from "@/components/canvas/canvas-node-angle-dialog";
import { CanvasNodeActionContext } from "@/components/canvas/canvas-node-action-context";
import { CanvasNodeGraphContext } from "@/components/canvas/canvas-node-graph-context";
import { UpscaleNodePanel } from "@/components/canvas/nodes/upscale-node";
import { CanvasNodeToolbar } from "@/components/canvas/canvas-node-toolbar";

const CanvasNodeLightingPanel = lazy(() =>
    import("@/components/canvas/canvas-node-lighting-dialog").then((module) => ({ default: module.CanvasNodeLightingPanel })),
);
const CanvasNodeColorGradePanel = lazy(() =>
    import("@/components/canvas/canvas-node-color-grade-panel").then((module) => ({ default: module.CanvasNodeColorGradePanel })),
);
import { CanvasOverlayLayerContainer } from "@/components/canvas/canvas-overlay-layer";
import { CANVAS_VIDEO_RETAKE_PANEL_HEIGHT, CanvasVideoInlineTrimOverlay } from "@/components/canvas/canvas-video-inline-trim";
import { CanvasConnectionCreateMenu, CanvasNodePanelOverlay } from "@/components/canvas/canvas-workspace-overlays";
import { CANVAS_MAIN_DOCK_CLEARANCE, getNodePanelPosition } from "@/lib/canvas/canvas-viewport";
import { CanvasZoomControls } from "@/components/canvas/canvas-zoom-controls";
import { Minimap } from "@/components/canvas/canvas-mini-map";
import type { CanvasImageEmotionPayload } from "@/components/canvas/canvas-node-emotion-panel";
import { isCanvasImageSourceNode } from "@/lib/canvas/canvas-image-source";
import { isFileUploadOverlayActive } from "@/lib/canvas/canvas-file-upload";
import { canOpenCanvasNodePromptPanel, isCanvasMediaResultNode } from "@/lib/canvas/canvas-node-semantics";
import { isCanvasNodeGenerating } from "@/lib/canvas/canvas-node-task-state";
import { useCanvasPickConnectStore } from "@/lib/canvas/canvas-text-mention";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";
import { shouldMountCanvasPromptPanel } from "./canvas-pointer-chrome";
import { CanvasBottomTools } from "./canvas-bottom-tools";
import { CanvasProjectSelectionToolbar } from "./canvas-project-selection-toolbar";
import type { CanvasProjectStageProps } from "./canvas-project-stage";

export type CanvasProjectStageOverlaysProps = Pick<
    CanvasProjectStageProps,
    | "currentProject"
    | "workspaceMode"
    | "readOnly"
    | "assets"
    | "searchParams"
    | "pageUi"
    | "workflowsRef"
    | "preferences"
    | "viewportState"
    | "viewportController"
    | "document"
    | "nodeGraphContext"
    | "dialogs"
    | "generation"
    | "uploads"
    | "mediaSelection"
    | "actions"
    | "askSelectedNodes"
    | "outlineOpen"
    | "onOutlineOpenChange"
> & { primaryToolbar?: ReactNode };

export function CanvasProjectStageOverlays(props: CanvasProjectStageOverlaysProps) {
    const {
        currentProject,
        workspaceMode,
        readOnly,
        assets,
        searchParams,
        pageUi,
        workflowsRef,
        preferences,
        viewportState,
        viewportController,
        document,
        nodeGraphContext,
        dialogs,
        generation,
        uploads,
        mediaSelection,
        actions,
        askSelectedNodes,
        outlineOpen,
        onOutlineOpenChange,
        primaryToolbar,
    } = props;
    const { containerRef, viewport, viewportRef, size } = viewportState;
    const { fitCanvasContent, handleViewportChange, previewViewport, setZoomScale } = viewportController;
    const { nodes } = document;
    const selectedNodeIds = pageUi((state) => state.selectedNodeIds);
    const nodeImageSettingsOpen = pageUi((state) => state.nodeImageSettingsOpen);
    const setDialogNodeId = pageUi((state) => state.setDialogNodeId);
    const pickTargetId = useCanvasPickConnectStore((state) => state.pickConnectTargetNodeId);
    const {
        changeSnapToGrid,
        focusMode,
        isMiniMapOpen,
        showConnections,
        snapToGrid,
        theme,
        toggleConnections,
        toggleMiniMap,
    } = preferences;
    const {
        openTextNodeEditor,
        setInfoNodeId,
        setPreviewNodeId,
        setSubtitleNodeId,
        setTimelineNodeId,
        textEditorNodeId,
    } = dialogs;
    const {
        mediaTools,
        createUpscaleProcessingNode,
        setAngleNodeId,
        setLightingNodeId,
        setEmotionNodeId,
        setColorGradeNodeId,
        nodeOperations,
        connectionController,
        selectionController,
        toolbarHover,
        nodeEditor,
        renderModel,
        dialogNode,
        isCanvasNodeMoving,
        inlineVideoEditorNode,
        canCreateDrawingFromConnection,
    } = mediaSelection;
    const { dragPreview, isNodeDragging, selectionBoundsElementRef, selectionBox } = selectionController;
    const {
        angleNode,
        canvasImageNodes,
        colorGradeNode,
        emotionNode,
        lightingNode,
        selectedNodeBounds,
        selectedVideoNodes,
        toolbarNode,
    } = renderModel;
    const isMediaGenerating = (toolbarNode?.type === CanvasNodeType.Image || toolbarNode?.type === CanvasNodeType.Video)
        && isCanvasNodeGenerating(toolbarNode);
    const {
        beginBatchConnectionMode,
        cancelPendingConnectionCreate,
        connectionReplaceHover,
        createConnectedNode,
        getConnectionCreateDisabledReason,
        openQuickConnectionMenu,
        pendingConnectionCreate,
    } = connectionController;
    const {
        downloadNodeImage,
        handleConfigNodeChange,
        handleFontSizeChange,
        saveNodeAsset,
        toggleNodeFreeResize,
    } = nodeEditor;
    const openImageRegeneratePanel = (node: CanvasNodeData) => {
        if (readOnly) return;
        setColorGradeNodeId(null);
        setAngleNodeId(null);
        setLightingNodeId(null);
        setEmotionNodeId(null);
        if (node.type === CanvasNodeType.Image && (!canOpenCanvasNodePromptPanel(node) || node.metadata?.generationResultPlacement === "new-version")) {
            handleConfigNodeChange(node.id, { generationResultPlacement: "replace-node" });
        }
        setDialogNodeId((current) => (current === node.id ? null : node.id));
    };
    const {
        alignSelectedNodes,
        arrangeSelectedNodes,
        createReferenceGroup,
        createStoryboardGroup,
        deleteNodes,
        packSelectedIntoFolder,
        toggleNodeLocked,
    } = nodeOperations;
    const {
        angleNodeId,
        annotationNodeId,
        colorGradeNodeId,
        closeInlineVideoTrim,
        confirmInlineVideoTrim,
        confirmInlineVideoSplit,
        createColorGradeNodeFromImage,
        depthCaptureNode,
        emotionNodeId,
        extractAudioFromVideo,
        extractVideoFrameAt,
        extractingVideoFramesNodeId,
        generateAngleNode,
        generateEmotionNode,
        generateLightingNode,
        inlineTrimRunning,
        inlineVideoEditor,
        lightingNodeId,
        maskEditNodeId,
        mergeSelectedVideos,
        mergeVideoProgress,
        openInlineVideoTrim,
        openInlineVideoRetake,
        openPanoramaConfig,
        openPortraitTextureEditor,
        openVideoCrop,
        saveColorGradedImageNode,
        segmentRunningMode,
        setAnnotationNodeId,
        setCropNodeId,
        setMaskEditNodeId,
        setUpscaleNodeId,
        splitImageNode,
        splitVideoShotsFromNode,
    } = mediaTools;

    const openVideoRetakePanel = (node: CanvasNodeData) => {
        const liveViewport = viewportRef.current;
        const { top } = getNodePanelPosition(node, liveViewport, size, 0, CANVAS_VIDEO_RETAKE_PANEL_HEIGHT, null, true);
        const overflow = top + CANVAS_VIDEO_RETAKE_PANEL_HEIGHT + CANVAS_MAIN_DOCK_CLEARANCE - size.height;
        if (overflow > 0) handleViewportChange({ ...liveViewport, y: liveViewport.y - overflow });
        openInlineVideoRetake(node);
    };
    const { renderCanvasNodePanel, retryCanvasNode } = actions;
    const isUpscalePanel = dialogNode?.type === CanvasNodeType.Upscale;

    return (
        <>
            {angleNode?.metadata?.content || angleNode?.metadata?.storageKey ? (
                <CanvasNodePanelOverlay
                    node={angleNode}
                    viewport={viewport}
                    containerRef={containerRef}
                    panelWidth={640}
                    panelHeight={540}
                    allowOverflow
                    dragOffset={dragPreview?.nodeIds.has(angleNode.id) ? { x: dragPreview.x, y: dragPreview.y } : null}
                    isDragging={isNodeDragging && Boolean(dragPreview?.nodeIds.has(angleNode.id))}
                >
                    <CanvasNodeAnglePanel
                        dataUrl={angleNode.metadata?.content || ""}
                        storageKey={angleNode.metadata?.storageKey}
                        onClose={() => setAngleNodeId(null)}
                        onConfirm={(params) => {
                            void generateAngleNode(angleNode, params);
                        }}
                    />
                </CanvasNodePanelOverlay>
            ) : null}

            {lightingNode?.metadata?.content || lightingNode?.metadata?.storageKey ? (
                <CanvasNodePanelOverlay
                    node={lightingNode}
                    viewport={viewport}
                    containerRef={containerRef}
                    panelWidth={600}
                    panelHeight={440}
                    allowOverflow
                    dragOffset={dragPreview?.nodeIds.has(lightingNode.id) ? { x: dragPreview.x, y: dragPreview.y } : null}
                    isDragging={isNodeDragging && Boolean(dragPreview?.nodeIds.has(lightingNode.id))}
                >
                    <Suspense fallback={null}>
                        <CanvasNodeLightingPanel
                            key={lightingNode.id}
                            dataUrl={lightingNode.metadata?.content || ""}
                            storageKey={lightingNode.metadata?.storageKey}
                            onClose={() => setLightingNodeId(null)}
                            onConfirm={(options, prompt) => generateLightingNode(lightingNode, options, prompt)}
                        />
                    </Suspense>
                </CanvasNodePanelOverlay>
            ) : null}

            {colorGradeNode?.metadata?.content || colorGradeNode?.metadata?.storageKey ? (
                <CanvasNodePanelOverlay
                    node={colorGradeNode}
                    viewport={viewport}
                    containerRef={containerRef}
                    panelWidth={400}
                    panelHeight={316}
                    allowOverflow
                    keepBelowNode
                    avoidBottomDock
                    dragOffset={dragPreview?.nodeIds.has(colorGradeNode.id) ? { x: dragPreview.x, y: dragPreview.y } : null}
                    isDragging={isNodeDragging && Boolean(dragPreview?.nodeIds.has(colorGradeNode.id))}
                >
                    <Suspense fallback={null}>
                        <CanvasNodeColorGradePanel
                            key={colorGradeNode.id}
                            nodeId={colorGradeNode.id}
                            onClose={() => setColorGradeNodeId(null)}
                            onSaveNewImage={(grade) => saveColorGradedImageNode(colorGradeNode, grade)}
                            onCreateGradeNode={(grade) => createColorGradeNodeFromImage(colorGradeNode, grade)}
                        />
                    </Suspense>
                </CanvasNodePanelOverlay>
            ) : null}

            {(emotionNode?.metadata?.content || emotionNode?.metadata?.storageKey) && !isCanvasNodeMoving ? (
                <CanvasEmotionWorkspace
                    node={emotionNode}
                    viewport={viewport}
                    containerRef={containerRef}
                    dragOffset={dragPreview?.nodeIds.has(emotionNode.id) ? { x: dragPreview.x, y: dragPreview.y } : null}
                    isDragging={isNodeDragging && Boolean(dragPreview?.nodeIds.has(emotionNode.id))}
                    onClose={() => setEmotionNodeId(null)}
                    onConfirm={(payload: CanvasImageEmotionPayload) => generateEmotionNode(emotionNode, payload)}
                />
            ) : null}

            {dialogNode &&
            !maskEditNodeId &&
            !isCanvasImageSourceNode(dialogNode) &&
            !isFileUploadOverlayActive(dialogNode.metadata) &&
            dialogNode.type !== CanvasNodeType.Script &&
            dialogNode.type !== CanvasNodeType.BatchTable &&
            dialogNode.type !== CanvasNodeType.Drawing &&
            dialogNode.type !== CanvasNodeType.Panorama &&
            !selectionBox &&
            shouldMountCanvasPromptPanel(dialogNode.id, isCanvasNodeMoving, pickTargetId) ? (
                <CanvasNodePanelOverlay
                    node={dialogNode}
                    viewport={viewport}
                    containerRef={containerRef}
                    className={isCanvasNodeMoving ? "invisible" : undefined}
                    panelHeight={isUpscalePanel ? 164 : dialogNode.type === CanvasNodeType.Text ? 148 : undefined}
                    panelMinWidth={isUpscalePanel ? 300 : undefined}
                    panelMaxWidth={isUpscalePanel ? 420 : undefined}
                    allowOverflow={dialogNode.type !== CanvasNodeType.Config}
                    // Media composers follow the LibTV layout: keep the prompt
                    // panel attached below the node, while clamping above the
                    // bottom floating dock so tall 9:16 nodes never get covered.
                    keepBelowNode={isUpscalePanel || dialogNode.type === CanvasNodeType.Image || dialogNode.type === CanvasNodeType.Video || dialogNode.type === CanvasNodeType.Audio || Boolean(dialogNode.metadata?.videoReversePrompt?.factIR)}
                    avoidBottomDock={isUpscalePanel || dialogNode.type === CanvasNodeType.Image || dialogNode.type === CanvasNodeType.Video || dialogNode.type === CanvasNodeType.Audio || dialogNode.type === CanvasNodeType.Text}
                    dragOffset={dragPreview?.nodeIds.has(dialogNode.id) ? { x: dragPreview.x, y: dragPreview.y } : null}
                    isDragging={isNodeDragging && Boolean(dragPreview?.nodeIds.has(dialogNode.id))}
                >
                    {isUpscalePanel ? (
                        <CanvasNodeActionContext.Provider value={mediaSelection.canvasNodeActions}>
                            <CanvasNodeGraphContext.Provider value={nodeGraphContext}>
                                <UpscaleNodePanel key={dialogNode.id} node={dialogNode} theme={theme} readOnly={readOnly} />
                            </CanvasNodeGraphContext.Provider>
                        </CanvasNodeActionContext.Provider>
                    ) : renderCanvasNodePanel(dialogNode)}
                </CanvasNodePanelOverlay>
            ) : null}

            {pendingConnectionCreate ? (
                <CanvasConnectionCreateMenu
                    pending={pendingConnectionCreate}
                    viewport={viewport}
                    viewportSize={size}
                    containerRef={containerRef}
                    canCreateDrawing={canCreateDrawingFromConnection}
                    getDisabledReason={(type) => getConnectionCreateDisabledReason(type, pendingConnectionCreate)}
                    onCreate={(type) => void createConnectedNode(type, pendingConnectionCreate)}
                    onClose={cancelPendingConnectionCreate}
                />
            ) : null}

            {connectionReplaceHover ? (
                <div
                    className="pointer-events-none fixed z-[var(--z-dialog-popover)] flex select-none items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium shadow-lg backdrop-blur-md transition-all"
                    style={{
                        background: theme.toolbar.panel,
                        borderColor: theme.toolbar.border,
                        color: theme.node.text,
                        left: connectionReplaceHover.clientX + 14,
                        top: connectionReplaceHover.clientY + 14,
                        transform: "translateY(-50%)",
                    }}
                >
                    <ArrowLeftRight className="size-3" style={{ color: theme.accent.primary }} />
                    <span>松开替换</span>
                    <span className="rounded px-1.5 py-0.5 text-[10px] font-semibold" style={{ background: theme.accent.primarySoft, color: theme.accent.primary }}>@{connectionReplaceHover.referenceLabel}</span>
                </div>
            ) : null}

            {selectedNodeBounds && !selectionBox && !isCanvasNodeMoving ? (
                <CanvasProjectSelectionToolbar
                    anchorRef={selectionBoundsElementRef}
                    containerRef={containerRef}
                    count={selectedNodeBounds.count}
                    selectedNodeIds={Array.from(selectedNodeIds)}
                    selectedNodes={nodes.filter((item) => selectedNodeIds.has(item.id))}
                    selectedVideoCount={selectedVideoNodes.length}
                    mergingVideos={Boolean(mergeVideoProgress)}
                    onAlign={alignSelectedNodes}
                    onArrange={arrangeSelectedNodes}
                    onPackToFolder={packSelectedIntoFolder}
                    onCreateStoryboard={createStoryboardGroup}
                    onCreateReferenceGroup={createReferenceGroup}
                    onBatchConnect={() => beginBatchConnectionMode(Array.from(selectedNodeIds))}
                    onMergeVideos={() => void mergeSelectedVideos()}
                    onAskAssistant={askSelectedNodes}
                    onSaveWorkflow={readOnly ? undefined : () => workflowsRef.current?.saveSelection()}
                />
            ) : null}

            <CanvasNodeToolbar
                node={isMediaGenerating || isCanvasNodeMoving || nodeImageSettingsOpen || annotationNodeId || Boolean(colorGradeNode) || maskEditNodeId || Boolean(emotionNode) || Boolean(angleNode) || Boolean(lightingNode) || (dialogNode && !isCanvasMediaResultNode(dialogNode)) || textEditorNodeId || inlineVideoEditor?.mode === "retake" ? null : toolbarNode}
                workspaceMode={workspaceMode}
                viewport={viewport}
                containerRef={containerRef}
                onKeep={toolbarHover.keepNodeToolbar}
                onLeave={toolbarHover.hideNodeToolbar}
                onInfo={(node) => (node.metadata?.workflowKind === "character" && node.metadata.characterAssetId ? openTextNodeEditor(node) : setInfoNodeId(node.id))}
                onEditText={openTextNodeEditor}
                onDecreaseFont={(node) => handleFontSizeChange(node.id, Math.max(10, (node.metadata?.fontSize || 14) - 2))}
                onIncreaseFont={(node) => handleFontSizeChange(node.id, Math.min(32, (node.metadata?.fontSize || 14) + 2))}
                onToggleDialog={(node) => {
                    if (node.type === CanvasNodeType.Image) {
                        openImageRegeneratePanel(node);
                        return;
                    }
                    setDialogNodeId((current) => (current === node.id ? null : node.id));
                }}
                onRegenerateImage={readOnly ? undefined : openImageRegeneratePanel}
                onGenerateImage={generation.generateImageFromTextNode}
                onUpload={(node) => uploads.handleUploadRequest(node.id)}
                onDownload={downloadNodeImage}
                onSaveAsset={(node) => void saveNodeAsset(node)}
                onAnnotate={(node) => { setColorGradeNodeId(null); setAngleNodeId(null); setLightingNodeId(null); setEmotionNodeId(null); setAnnotationNodeId(node.id); }}
                onColorGrade={readOnly ? undefined : (node) => { setDialogNodeId(null); setAngleNodeId(null); setLightingNodeId(null); setEmotionNodeId(null); setColorGradeNodeId((current) => (current === node.id ? null : node.id)); }}
                onMaskEdit={(node) => { setDialogNodeId(null); setColorGradeNodeId(null); setAngleNodeId(null); setLightingNodeId(null); setEmotionNodeId(null); setMaskEditNodeId(node.id); }}
                onEmotion={(node) => { setDialogNodeId(null); setColorGradeNodeId(null); setAngleNodeId(null); setLightingNodeId(null); setEmotionNodeId((current) => (current === node.id ? null : node.id)); }}
                onPortraitTexture={openPortraitTextureEditor}
                onCrop={(node) => { setColorGradeNodeId(null); setAngleNodeId(null); setLightingNodeId(null); setEmotionNodeId(null); if (node.type === CanvasNodeType.Video) openVideoCrop(node); else setCropNodeId(node.id); }}
                onSplit={(node, params) => void splitImageNode(node, params)}
                onMatting={readOnly || !generation.canImageMatting ? undefined : (node) => void generation.generateImageMatting(node)}
                onLayerSplit={readOnly ? undefined : (node) => void generation.generateImageLayers(node)}
                onUpscale={(node) => setUpscaleNodeId(node.id)}
                onSuperResolve={createUpscaleProcessingNode}
                onDraftToFinal={generation.generateFinalVideoFromDraftNode}
                onVideoEditOperation={readOnly ? undefined : generation.createVideoEditNodeFromVideo}
                onVideoRetake={!readOnly && toolbarNode?.type === CanvasNodeType.Video && generation.canRetakeVideo(toolbarNode) ? openVideoRetakePanel : undefined}
                onAngle={(node) => { setDialogNodeId(null); setColorGradeNodeId(null); setLightingNodeId(null); setEmotionNodeId(null); setAngleNodeId((current) => (current === node.id ? null : node.id)); }}
                onLighting={(node) => { setDialogNodeId(null); setColorGradeNodeId(null); setAngleNodeId(null); setEmotionNodeId(null); setLightingNodeId((current) => (current === node.id ? null : node.id)); }}
                onPanorama={openPanoramaConfig}
                onViewImage={(node) => setPreviewNodeId(node.id)}
                onExtractVideoFrames={extractVideoFrameAt}
                onExtractAudioFromVideo={(node) => void extractAudioFromVideo(node)}
                onSplitVideoShots={readOnly ? undefined : (node) => void splitVideoShotsFromNode(node)}
                // 视频剪辑使用视频节点下方的内嵌时间轴，不再打开旧的片段重拍弹窗。
                onTrimVideoSegments={openInlineVideoTrim}
                onSubtitleErase={mediaTools.openVideoSubtitleErase}
                onStemSeparation={readOnly ? undefined : mediaTools.openAudioStemSeparation}
                onVideoDubbing={readOnly ? undefined : mediaTools.openVideoDubbing}
                onVideoTranslation={readOnly ? undefined : mediaTools.openVideoTranslation}
                onDepthCapture={(node) => void depthCaptureNode(node)}
                onSubtitles={(node) => setSubtitleNodeId(node.id)}
                onTimeline={(node) => setTimelineNodeId(node.id)}
                extractingVideoFrames={toolbarNode?.id === extractingVideoFramesNodeId}
                extractingAudio={segmentRunningMode === "audio"}
                splittingVideoShots={segmentRunningMode === "split_shots"}
                trimmingVideo={inlineTrimRunning}
                onReversePrompt={(node) => (node.type === CanvasNodeType.Video ? mediaTools.openVideoReversePrompt(node) : mediaTools.createImageReversePromptNodes(node))}
                onRetry={retryCanvasNode}
                onToggleFreeResize={(node) => toggleNodeFreeResize(node.id)}
                onToggleLocked={(node) => toggleNodeLocked(node.id)}
                onQuickReference={readOnly ? undefined : (node) => openQuickConnectionMenu(node, "source")}
                onDelete={(node) => deleteNodes(new Set([node.id]))}
            />

            {isMiniMapOpen && !focusMode ? <Minimap nodes={nodes} viewport={viewport} viewportSize={size} canvasContainerRef={containerRef} onViewportPreviewChange={previewViewport} onViewportChange={handleViewportChange} /> : null}

            <CanvasBottomTools primary={primaryToolbar} auxiliary={!focusMode ? (
                <CanvasOverlayLayerContainer
                    overlayId="asset-tray"
                    fallbackZIndex="var(--z-panel)"
                    className="canvas-libtv-overlay-toolbar"
                    onMouseDown={(event) => event.stopPropagation()}
                    onPointerDown={(event) => event.stopPropagation()}
                    onWheel={(event) => event.stopPropagation()}
                >
                    <CanvasAssetTray
                        libraryAssets={assets.filter((asset): asset is Extract<typeof asset, { kind: "entity" | "image" | "video" | "audio" | "text" }> => ["entity", "image", "video", "audio", "text"].includes(asset.kind))}
                        canvasImages={canvasImageNodes}
                        showLibrary={!currentProject?.projectId}
                        activeNodeId={selectedNodeIds.size === 1 ? Array.from(selectedNodeIds)[0] : null}
                        closeOnSignal={Boolean(outlineOpen)}
                        onOpenChange={(nextOpen) => {
                            if (nextOpen) onOutlineOpenChange?.(false);
                        }}
                        onInsertAsset={(asset) => void uploads.handleAssetsInsert([localAssetToInsertPayload(asset)])}
                        onInsertExternalAsset={(payload) => void uploads.handleAssetsInsert([payload])}
                        onFocusCanvasImage={viewportController.focusCanvasImageNode}
                    />
                    <CanvasZoomControls
                        scale={viewport.k}
                        containerRef={containerRef}
                        onScaleChange={setZoomScale}
                        onFitContent={fitCanvasContent}
                        onAutoArrange={nodeOperations.autoArrangeCanvasNodes}
                        snapToGrid={snapToGrid}
                        onSnapToGridChange={changeSnapToGrid}
                        showConnections={showConnections}
                        onToggleConnections={toggleConnections}
                        isMiniMapOpen={isMiniMapOpen}
                        onToggleMiniMap={toggleMiniMap}
                    />
                </CanvasOverlayLayerContainer>
            ) : null} />

            {inlineVideoEditorNode && inlineVideoEditor ? (
                <CanvasVideoInlineTrimOverlay
                    key={`${currentProject?.id}:${inlineVideoEditor.nodeId}:${inlineVideoEditor.mode}`}
                    node={inlineVideoEditorNode}
                    viewport={viewport}
                    containerRef={containerRef}
                    dragOffset={dragPreview?.nodeIds.has(inlineVideoEditorNode.id) ? { x: dragPreview.x, y: dragPreview.y } : null}
                    isDragging={isNodeDragging && Boolean(dragPreview?.nodeIds.has(inlineVideoEditorNode.id))}
                    busy={inlineTrimRunning}
                    onCancel={closeInlineVideoTrim}
                    {...(inlineVideoEditor.mode === "retake" ? {
                        onRetake: (range, durationMs, prompt) => {
                            if (generation.generateVideoRetake(inlineVideoEditorNode, range, durationMs, prompt)) closeInlineVideoTrim();
                        },
                    } : {
                        onConfirm: (range, durationMs) => void confirmInlineVideoTrim(inlineVideoEditorNode, range, durationMs),
                        onSplitConfirm: (ranges, durationMs) => void confirmInlineVideoSplit(inlineVideoEditorNode, ranges, durationMs),
                    })}
                />
            ) : null}
        </>
    );
}
