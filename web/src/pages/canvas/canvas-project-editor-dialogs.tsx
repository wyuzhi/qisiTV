import { QueryClientContext } from "@tanstack/react-query";
import { lazyCanvasDialog } from "@/components/canvas/lazy-canvas-tool";
import { useContext, useEffect, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import { App } from "antd";
import { usePersonalAssetLibrary } from "@/hooks/use-personal-asset-library";
import { buildEntityCardDraftFromNode, getLiveEntityCardsSnapshot, publishLiveEntityCards, refreshCanvasEntityReferenceNodes } from "@/lib/entity-card";
import { buildDirectorCanvasImageNodes } from "@/lib/canvas/director/director-scene-image-sources";
import type { AssetPickerMediaKind } from "@/components/assets/asset-library-picker-modal";
import { useAssetStore } from "@/stores/use-asset-store";
import { syncNodeSubtitlesToTimeline } from "@/lib/timeline/timeline-build";
import { applyTimelineSubtitleStyleToNodeStyle } from "@/lib/timeline/timeline-subtitle-presets";
import { CanvasNodeType } from "@/types/canvas";
import type { useCanvasDocumentState } from "./use-canvas-document-state";
import type { useCanvasProjectDialogs } from "./use-canvas-project-dialogs";
import type { useCanvasRenderModel } from "./use-canvas-render-model";
import type { useCanvasGenerationOrchestration } from "./use-canvas-generation-orchestration";
import type { useCanvasNodeEditor } from "./use-canvas-node-editor";
import type { useCanvasMediaTools } from "./use-canvas-media-tools";
import type { useCanvasDirector } from "./use-canvas-director";
import type { useCanvasStyleWorkflow } from "./use-canvas-style-workflow";

import type { InsertAssetPayload } from "@/lib/canvas/asset-insert-payload";
import type { uploadImage } from "@/services/image-storage";
import { CanvasNodeInfoModal } from "@/components/canvas/canvas-node-toolbar";
import { CanvasScriptEditor } from "@/components/canvas/canvas-script-editor";
import type { CanvasImageUpscaleParams } from "@/components/canvas/canvas-node-upscale-dialog";
import type { CanvasVideoFrameParams } from "@/components/canvas/canvas-video-frame-dialog";
import type { PanoramaGenerateConfig } from "@/components/canvas/canvas-panorama-config-modal";
import type { CanvasDrawingEngine } from "@/lib/canvas/canvas-drawing-engine";
import { useDirector3DPluginEnabled } from "@/lib/plugins/builtin/director-3d-plugin";
import type { CanvasTheme } from "@/lib/canvas-theme";
import type { ProjectDetail } from "@/services/api/projects";
import type { AiConfig } from "@/stores/use-config-store";
import { type CanvasNodeData, type CanvasNodeMetadata, type ViewportTransform } from "@/types/canvas";
import type { TimelineDirectMedia, TimelineProject } from "@/types/timeline";

import { CanvasProjectMediaDialogs } from "./canvas-project-media-dialogs";
import { CanvasProjectStatusDialogs } from "./canvas-project-status-dialogs";

const AssetPickerModal = lazyCanvasDialog("素材库", () => import("@/components/canvas/asset-picker-modal").then(module => module.AssetPickerModal));
const CanvasEntityReferenceDialog = lazyCanvasDialog("角色与场景参考", () => import("@/components/canvas/canvas-character-reference-modal").then(module => module.CanvasEntityReferenceDialog));
const EntityCardModal = lazyCanvasDialog("资产卡片", () => import("@/components/assets/entity-card-modal").then(module => module.EntityCardModal));
const CanvasFolderBrowserModal = lazyCanvasDialog("文件夹", () => import("@/components/canvas/canvas-folder-browser-modal").then(module => module.CanvasFolderBrowserModal));
const CanvasGenerationHistoryPicker = lazyCanvasDialog("生成历史", () => import("@/components/canvas/canvas-generation-history-picker").then(module => module.CanvasGenerationHistoryPicker));
const CanvasNodeSearchModal = lazyCanvasDialog("查找节点", () => import("@/components/canvas/canvas-node-search-modal").then(module => module.CanvasNodeSearchModal));
const CanvasPanoramaConfigModal = lazyCanvasDialog("全景设置", () => import("@/components/canvas/canvas-panorama-config-modal").then(module => module.CanvasPanoramaConfigModal));
const CanvasProjectAssetModal = lazyCanvasDialog("项目资产", () => import("@/components/canvas/canvas-project-asset-modal").then(module => module.CanvasProjectAssetModal));
const CanvasStylePickerModal = lazyCanvasDialog("风格选择", () => import("@/components/canvas/canvas-style-picker-modal").then(module => module.CanvasStylePickerModal));
const CanvasSubtitleDialog = lazyCanvasDialog("字幕编辑器", () => import("@/components/canvas/canvas-subtitle-dialog").then(module => module.CanvasSubtitleDialog));
const CanvasTextEditorModal = lazyCanvasDialog("文字编辑器", () => import("@/components/canvas/canvas-text-editor-modal").then(module => module.CanvasTextEditorModal));
const CanvasTimelineDialog = lazyCanvasDialog("时间线", () => import("@/components/canvas/canvas-timeline-dialog").then(module => module.CanvasTimelineDialog));
const CanvasVersionCompareModal = lazyCanvasDialog("版本对比", () => import("@/components/canvas/canvas-version-compare-modal").then(module => module.CanvasVersionCompareModal));
const CanvasVideoFrameDialog = lazyCanvasDialog("视频截帧", () => import("@/components/canvas/canvas-video-frame-dialog").then(module => module.CanvasVideoFrameDialog));
const CanvasVideoSubtitleEraseDialog = lazyCanvasDialog("字幕擦除", () => import("@/components/canvas/video-subtitle-erase-dialog").then(module => module.CanvasVideoSubtitleEraseDialog));
const CanvasAudioStemSeparationDialog = lazyCanvasDialog("音轨分离", () => import("@/components/canvas/canvas-audio-stem-separation-dialog").then(module => module.CanvasAudioStemSeparationDialog));
const CanvasVideoDubbingDialog = lazyCanvasDialog("视频配音", () => import("@/components/canvas/canvas-video-dubbing-dialog").then(module => module.CanvasVideoDubbingDialog));
const CanvasVideoTranslationDialog = lazyCanvasDialog("视频翻译", () => import("@/components/canvas/canvas-video-translation-dialog").then(module => module.CanvasVideoTranslationDialog));
const CanvasVideoReversePromptDialog = lazyCanvasDialog("视频提示词反推", () => import("@/components/canvas/canvas-video-reverse-prompt-dialog").then(module => module.CanvasVideoReversePromptDialog));
const CanvasDirectorWorkbench = lazyCanvasDialog("3D 导演台", () => import("@/components/canvas/director/canvas-director-workbench").then(module => module.CanvasDirectorWorkbench));
const CanvasDrawingEditorModal = lazyCanvasDialog("绘图编辑器", () => import("@/components/canvas/canvas-drawing-editor-modal").then(module => module.CanvasDrawingEditorModal));

export type CanvasProjectEditorDialogsProps = {
    projectId: string;
    readOnly?: boolean;
    theme: CanvasTheme;
    config: AiConfig;
    document: ReturnType<typeof useCanvasDocumentState>;
    dialogs: ReturnType<typeof useCanvasProjectDialogs>;
    renderModel: ReturnType<typeof useCanvasRenderModel>;
    generation: ReturnType<typeof useCanvasGenerationOrchestration>;
    nodeEditor: ReturnType<typeof useCanvasNodeEditor>;
    mediaTools: ReturnType<typeof useCanvasMediaTools>;
    styles: ReturnType<typeof useCanvasStyleWorkflow>;
    director: ReturnType<typeof useCanvasDirector>;
    viewport: ViewportTransform;
    viewportSize: { width: number; height: number };
    onFocusNode: (nodeId: string) => void;
    onSearchFocusNode: (nodeId: string) => void;
    onOpenNodePromptPanel?: (nodeId: string) => void;
    timeline: {
        project: TimelineProject | null;
        onSave: (next: TimelineProject) => void | Promise<void>;
        onUpdate: (next: TimelineProject) => void;
        onOpenAssetLibrary: () => void;
        onOpenProjectAssets: () => void;
        onUploadLocalFiles: (files: File[]) => Promise<TimelineDirectMedia[]>;
        addNodeToTimelineRef: MutableRefObject<((node: CanvasNodeData) => void) | null>;
        addMediaToTimelineRef: MutableRefObject<((media: TimelineDirectMedia) => void) | null>;
        onCreateAssembledNode: (blob: Blob, title: string) => Promise<CanvasNodeData | null>;
        onCreateAssembledNodeFromResource?: (input: { resourceId: string; title: string; durationMs?: number; width?: number; height?: number; size?: number; mimeType?: string }) => Promise<CanvasNodeData | null>;
        externalSeekRequest?: { seq: number; timeMs: number; play?: boolean } | null;
        onConsumeExternalSeek?: (seq: number) => void;
    };
    directorOnboardingScope: string;
    onDeleteNodes: (nodeIds: Set<string>) => void;
    onAddDirectorImage: (image: Awaited<ReturnType<typeof uploadImage>>, title: string, signal: AbortSignal) => Promise<{ assetId?: string; persisted?: boolean } | void>;
    onFlush: () => void | Promise<void>;
    onClearCanvas: () => void;
    onSetPrimaryVersion: (nodeId: string) => void;
    assets: {
        pickerOpen: boolean;
        multiple: boolean;
        onInsertLibrary: (payloads: InsertAssetPayload[]) => void | Promise<void>;
        onClosePicker: () => void;
        projectOpen: boolean;
        detail?: ProjectDetail;
        initialCategory?: string;
        initialMediaKind?: AssetPickerMediaKind | "all";
        initialFolderId?: string;
        onCloseProject: () => void;
        onInsertProject: (payloads: InsertAssetPayload[]) => void | Promise<void>;
        onInsertFolder?: (folderId: string) => Promise<void> | void;
    };
};

function CanvasEntityReferenceSync({ nodes, setNodes }: { nodes: CanvasNodeData[]; setNodes: Dispatch<SetStateAction<CanvasNodeData[]>> }) {
    const storeAssets = useAssetStore((state) => state.assets);
    const personalAssets = usePersonalAssetLibrary(true);
    useEffect(() => {
        const merged = [...personalAssets, ...storeAssets];
        publishLiveEntityCards(merged, nodes);
        if (!merged.length) return;
        setNodes((current) => refreshCanvasEntityReferenceNodes(current, merged));
    }, [personalAssets, storeAssets, nodes, setNodes]);
    return null;
}

export function CanvasProjectEditorDialogs({
    projectId, readOnly = false, theme, config, document, dialogs, renderModel, generation,
    nodeEditor, mediaTools, styles, director, viewport, viewportSize, onFocusNode, onSearchFocusNode, onOpenNodePromptPanel,
    timeline, directorOnboardingScope, onDeleteNodes, onAddDirectorImage,
    onFlush, onClearCanvas, onSetPrimaryVersion, assets,
}: CanvasProjectEditorDialogsProps) {
    const { message } = App.useApp();
    const director3DEnabled = useDirector3DPluginEnabled();
    const { nodes, connections, setNodes } = document;
    const queryClient = useContext(QueryClientContext);
    const hasUnpinnedEntityNode = Boolean(queryClient) && nodes.some(
        (node) =>
            (!readOnly && node.metadata?.workflowKind === "character" && Boolean(node.metadata.characterAssetId) && node.metadata.characterVersionPolicy !== "pinned") ||
            Boolean(node.metadata?.boundEntityVersions?.length),
    );
    const { nodeById, infoNode, previewNode, activeScriptNode, activeDirectorScene, versionCompareNodes } = renderModel;
    const findNode = (id: string | null) => id ? nodeById.get(id) || null : null;
    const folderBrowserNode = findNode(nodeEditor.folderBrowserNodeId);
    const folderBrowserChildren = folderBrowserNode ? renderModel.frameChildrenById.get(folderBrowserNode.id) || [] : [];
    const subtitleNode = findNode(dialogs.subtitleNodeId);
    const subtitleEraseNode = findNode(mediaTools.subtitleEraseNodeId);
    const stemSeparationNode = findNode(mediaTools.stemSeparationNodeId);
    const videoDubbingNode = findNode(mediaTools.videoDubbingNodeId);
    const videoTranslationNode = findNode(mediaTools.videoTranslationNodeId);
    const videoReversePromptNode = findNode(mediaTools.videoReversePromptNodeId);
    const timelineNode = findNode(dialogs.timelineNodeId);
    const frameNode = findNode(mediaTools.frameDialogNodeId);
    const characterNode = findNode(dialogs.characterReferenceNodeId);
    const textNode = findNode(dialogs.textEditorNodeId);
    const drawingNode = findNode(dialogs.drawingNodeId);
    const saveText = (nodeId: string, title: string, content: string, richText?: Record<string, unknown>) => {
        setNodes(current => current.map(node => node.id === nodeId ? { ...node, title, metadata: { ...node.metadata, content, richText } } : node));
    };
    const saveDrawing = (nodeId: string, summary: { engine: CanvasDrawingEngine; revision: number; updatedAt: string; shapeCount: number; pageCount: number }) => {
        setNodes(current => current.map(node => node.id === nodeId ? { ...node, metadata: { ...node.metadata,
            drawingEngine: summary.engine, drawingRevision: summary.revision, drawingUpdatedAt: summary.updatedAt,
            drawingShapeCount: summary.shapeCount, drawingPageCount: summary.pageCount,
        } } : node));
        message.success("绘图已保存");
    };
    const saveSubtitles = (nodeId: string, patch: Partial<CanvasNodeMetadata>) => {
        nodeEditor.handleConfigNodeChange(nodeId, patch);
        if (timeline.project && "subtitleEntries" in patch) {
            const next = syncNodeSubtitlesToTimeline(timeline.project, nodeId, patch.subtitleEntries || []);
            if (next !== timeline.project) timeline.onUpdate(next);
        }
    };
    return (
        <>
            {hasUnpinnedEntityNode ? <CanvasEntityReferenceSync nodes={nodes} setNodes={setNodes} /> : null}
            {dialogs.nodeSearchOpen ? (
                <CanvasNodeSearchModal open nodes={nodes} onClose={() => dialogs.setNodeSearchOpen(false)} onFocus={onSearchFocusNode} />
            ) : null}
            {folderBrowserNode ? (
                <CanvasFolderBrowserModal
                    folder={folderBrowserNode}
                    childNodes={folderBrowserChildren}
                    readOnly={readOnly}
                    onClose={() => nodeEditor.setFolderBrowserNodeId(null)}
                    onRenameNode={(nodeId, title) => { if (!readOnly) nodeEditor.handleNodeTitleChange(nodeId, title); }}
                    onOpenNode={(node) => {
                        nodeEditor.setFolderBrowserNodeId(null);
                        if ((node.type === CanvasNodeType.Image || node.type === CanvasNodeType.Video) && (node.metadata?.content || node.metadata?.previewContent)) {
                            dialogs.setPreviewNodeId(node.id);
                            return;
                        }
                        if (!readOnly && node.type === CanvasNodeType.Text) {
                            dialogs.openTextNodeEditor(node);
                            return;
                        }
                        if (!readOnly && node.type === CanvasNodeType.Drawing) {
                            dialogs.openDrawingNode(node);
                            return;
                        }
                        if (!readOnly && node.type === CanvasNodeType.Script) {
                            dialogs.setScriptEditorNodeId(node.id);
                            return;
                        }
                        dialogs.setInfoNodeId(node.id);
                    }}
                    onExtractNode={(nodeId) => { if (!readOnly) nodeEditor.removeNodeFromFolder(nodeId); }}
                    onUnpackFolder={(folderId) => { if (!readOnly) nodeEditor.unpackFolder(folderId); }}
                    onDeleteNode={(nodeId) => { if (!readOnly) onDeleteNodes(new Set([nodeId])); }}
                />
            ) : null}
            {dialogs.generationHistoryOpen ? (
                <CanvasGenerationHistoryPicker projectId={projectId} open onClose={() => dialogs.setGenerationHistoryOpen(false)} onSelect={task => void generation.insertGenerationHistoryTask(task)} />
            ) : null}
            {dialogs.stylePickerOpen ? (
                <CanvasStylePickerModal open value={renderModel.activeStylePresetId} applying={styles.styleApplying} onClose={() => dialogs.setStylePickerOpen(false)} onSelect={styles.selectCanvasStyle} />
            ) : null}
            <CanvasNodeInfoModal node={infoNode} open={Boolean(infoNode)} readOnly={readOnly} onClose={() => dialogs.setInfoNodeId(null)} onMetadataChange={readOnly ? undefined : nodeEditor.handleConfigNodeChange} />
            {subtitleNode ? <CanvasSubtitleDialog node={subtitleNode} open projectId={projectId} config={config} onClose={() => dialogs.setSubtitleNodeId(null)} onSave={saveSubtitles} /> : null}
            {subtitleEraseNode ? <CanvasVideoSubtitleEraseDialog node={subtitleEraseNode} open initialEraseType={mediaTools.subtitleEraseInitialType} onClose={() => mediaTools.setSubtitleEraseNodeId(null)} onPrepareResource={mediaTools.prepareUpscaleResource} onConfirm={mediaTools.submitVideoSubtitleErase} /> : null}
            {stemSeparationNode ? <CanvasAudioStemSeparationDialog node={stemSeparationNode} open onClose={() => mediaTools.setStemSeparationNodeId(null)} onConfirm={mediaTools.submitAudioStemSeparation} /> : null}
            {videoDubbingNode ? <CanvasVideoDubbingDialog node={videoDubbingNode} allNodes={nodes} open onClose={() => mediaTools.setVideoDubbingNodeId(null)} onConfirm={mediaTools.submitVideoDubbing} /> : null}
            {videoTranslationNode ? <CanvasVideoTranslationDialog node={videoTranslationNode} open onClose={() => mediaTools.setVideoTranslationNodeId(null)} onConfirm={mediaTools.submitVideoTranslation} /> : null}
            {videoReversePromptNode ? <CanvasVideoReversePromptDialog node={videoReversePromptNode} open onClose={() => mediaTools.setVideoReversePromptNodeId(null)} onConfirm={mediaTools.submitVideoReversePrompt} onFallbackLegacy={mediaTools.createImageReversePromptNodes} /> : null}
            {frameNode ? <CanvasVideoFrameDialog node={frameNode} open onClose={mediaTools.closeFrameDialog} onConfirm={params => { if (frameNode) void mediaTools.extractVideoFrames(frameNode, params); }} /> : null}
            {dialogs.timelineOpen || timelineNode ? (
                <CanvasTimelineDialog
                    projectId={projectId}
                    node={timelineNode}
                    open
                    nodes={nodes}
                    timeline={timeline.project}
                    externalSeekRequest={timeline.externalSeekRequest}
                    onConsumeExternalSeek={timeline.onConsumeExternalSeek}
                    onClose={() => {
                        if (timeline.externalSeekRequest) {
                            timeline.onConsumeExternalSeek?.(timeline.externalSeekRequest.seq);
                        }
                        dialogs.setTimelineOpen?.(false);
                        dialogs.setTimelineNodeId(null);
                    }}
                    onOpenSubtitleDialog={nodeId => {
                        dialogs.setTimelineOpen?.(false);
                        dialogs.setTimelineNodeId(null);
                        dialogs.setSubtitleNodeId(nodeId);
                    }}
                    onSave={timeline.onSave}
                    onSaveSubtitles={(nodeId, entries, subtitleStyle, updatedAt) => {
                        const targetNode = findNode(nodeId);
                        nodeEditor.handleConfigNodeChange(nodeId, {
                            subtitleEntries: entries,
                            ...(entries.length ? {} : { subtitleHighlights: [] }),
                            ...(subtitleStyle ? { subtitleStyle: applyTimelineSubtitleStyleToNodeStyle(targetNode?.metadata?.subtitleStyle, subtitleStyle) } : {}),
                            subtitleUpdatedAt: updatedAt || new Date().toISOString(),
                        });
                    }}
                    onOpenAssetLibrary={timeline.onOpenAssetLibrary}
                    onOpenProjectAssets={timeline.onOpenProjectAssets}
                    onUploadLocalFiles={timeline.onUploadLocalFiles}
                    addNodeToTimelineRef={timeline.addNodeToTimelineRef}
                    addMediaToTimelineRef={timeline.addMediaToTimelineRef}
                    onCreateAssembledNode={timeline.onCreateAssembledNode}
                    onCreateAssembledNodeFromResource={timeline.onCreateAssembledNodeFromResource}
                />
            ) : null}
            {characterNode ? (
                <CanvasEntityReferenceDialog
                    node={characterNode}
                    open
                    readOnly={readOnly}
                    canvasId={projectId}
                    canvasNodes={nodes}
                    onClose={() => dialogs.setCharacterReferenceNodeId(null)}
                    onSaved={(saved) => {
                        const existingLive = getLiveEntityCardsSnapshot().filter((item) => item.id !== saved.id);
                        publishLiveEntityCards([saved, ...existingLive]);
                        setNodes((current) => refreshCanvasEntityReferenceNodes(current, [saved]));
                    }}
                />
            ) : null}
            {textNode ? (
                <CanvasTextEditorModal node={textNode} open onClose={() => dialogs.setTextEditorNodeId(null)} onSave={saveText} />
            ) : null}
            {drawingNode ? (
                <CanvasDrawingEditorModal key={drawingNode.id} node={drawingNode} projectId={projectId} open onClose={() => dialogs.setDrawingNodeId(null)} onSaved={saveDrawing}
                    onCopy={copy => {
                        setNodes(current => [...current, copy]);
                        dialogs.setDrawingNodeId(copy.id);
                        message.success("已新建可编辑的副本，原稿已保留");
                    }} />
            ) : null}
            {mediaTools.panoramaConfigNodeId ? (
                <CanvasPanoramaConfigModal
                    open
                    onCancel={() => mediaTools.setPanoramaConfigNodeId(null)}
                    onConfirm={(prompt, config) => { const node = findNode(mediaTools.panoramaConfigNodeId); if (node) mediaTools.createPanoramaViewerWithConfig(node, prompt, config); }}
                    onCopyPrompt={prompt => { void navigator.clipboard?.writeText(prompt).then(() => message.success("已复制全景提示词")); }}
                    initialNodeId={mediaTools.panoramaConfigNodeId}
                    previewImageUrl={nodes.find((node) => node.id === mediaTools.panoramaConfigNodeId)?.metadata?.content}
                    nodes={nodes}
                />
            ) : null}
            <CanvasScriptEditor
                node={activeScriptNode}
                nodes={nodes}
                selectedCanvasNodeIds={renderModel.selectedNodeIds}
                readOnly={readOnly}
                open={Boolean(activeScriptNode)}
                onClose={() => dialogs.setScriptEditorNodeId(null)}
                onUpdateRows={rows => { if (activeScriptNode) generation.replaceScriptRows(activeScriptNode.id, rows); }}
                onVisibleColumnsChange={visibleColumns => { if (!activeScriptNode || !visibleColumns.length) return; setNodes(current => current.map(node => node.id === activeScriptNode.id ? { ...node, metadata: { ...node.metadata, storyboardVisibleColumnsCustomized: true, storyboard: { rows: node.metadata?.storyboard?.rows || [], visibleColumns, referenceNodeIds: node.metadata?.storyboard?.referenceNodeIds || [] } } } : node)); }}
                onGenerateImages={rowIds => { if (activeScriptNode) void generation.generateScriptImages(activeScriptNode.id, rowIds); }}
                onGenerateVideos={rowIds => { if (!activeScriptNode) return; if (activeScriptNode.metadata?.storyboardVideoInputMode === "keyframe") void generation.generateScriptVideos(activeScriptNode.id, rowIds); else void generation.createAndGenerateScriptVideos(activeScriptNode.id, rowIds); }}
                onVideoInputModeChange={storyboardVideoInputMode => { if (activeScriptNode) nodeEditor.handleConfigNodeChange(activeScriptNode.id, { storyboardVideoInputMode }); }}
            />
            {director3DEnabled && dialogs.directorNodeId && activeDirectorScene ? (
                <CanvasDirectorWorkbench
                    open
                    scene={activeDirectorScene}
                    projectId={projectId}
                    imageNodes={buildDirectorCanvasImageNodes(nodes)}
                    onClose={() => dialogs.setDirectorNodeId(null)}
                    onChange={director.saveDirectorScene}
                    onApply={director.applyDirectorOutput}
                    onShouldCaptureCover={director.shouldCaptureCover}
                    onCaptureCover={director.captureDirectorCover}
                    onDeleteImageNode={nodeId => onDeleteNodes(new Set([nodeId]))}
                    onAddCanvasImage={onAddDirectorImage}
                    onFlush={onFlush}
                    onboardingScope={directorOnboardingScope}
                />
            ) : null}
            {dialogs.versionCompareRootId ? (
                <CanvasVersionCompareModal open versions={versionCompareNodes} onClose={() => dialogs.setVersionCompareRootId(null)} onSetPrimary={onSetPrimaryVersion} onFocus={nodeId => { dialogs.setVersionCompareRootId(null); onFocusNode(nodeId); }} />
            ) : null}
            <CanvasProjectMediaDialogs
                upscaleNode={renderModel.upscaleNode}
                onCloseUpscale={() => mediaTools.setUpscaleNodeId(null)}
                onUpscale={(node, params) => {
                    void mediaTools.upscaleImageNode(node, params).catch(() => {
                        message.error("图片放大或保存失败。请检查原图和存储空间，确认画布中是否已有结果。");
                    });
                }}
            />
            <CanvasProjectStatusDialogs
                projectId={projectId}
                readOnly={readOnly}
                theme={theme}
                task={generation.taskDetail}
                taskLogs={generation.taskDetailLogs}
                taskLoading={generation.taskDetailLoading}
                taskError={generation.taskDetailError}
                onCloseTask={() => generation.setTaskDetail(null)}
                onCancelTask={generation.cancelCanvasTask}
                onRetrieveTask={task => void generation.retrieveTaskResult(task)}
                retrievingTaskId={generation.retrievingTaskId}
                previewNode={previewNode}
                previewVideoNodes={nodes}
                onSelectPreviewNode={(nodeId) => dialogs.setPreviewNodeId(nodeId)}
                onClosePreview={() => dialogs.setPreviewNodeId(null)}
                onSelectPrimaryImage={(nodeId, item) => nodeEditor.switchNodePrimaryHistoryImage(nodeId, item)}
                onSetBatchPrimary={readOnly ? undefined : nodeEditor.setBatchPrimary}
                onRemoveHistoryItem={(nodeId, itemId, discoveredItems) => nodeEditor.removeNodeHistoryImage(nodeId, itemId, discoveredItems)}
                onSyncDiscoveredHistory={(nodeId, discoveredItems) => nodeEditor.syncDiscoveredNodeHistory(nodeId, discoveredItems)}
                onApplyImageParameters={(nodeId, patch) => {
                    nodeEditor.handleConfigNodeChange(nodeId, { ...patch, generationResultPlacement: "replace-node" });
                    onOpenNodePromptPanel?.(nodeId);
                }}
                onOpenNodeInfo={(nodeId) => dialogs.setInfoNodeId(nodeId)}
                clearConfirmOpen={dialogs.clearConfirmOpen}
                onCancelClear={() => dialogs.setClearConfirmOpen(false)}
                onConfirmClear={onClearCanvas}
            />
            {assets.pickerOpen ? (
                <AssetPickerModal open multiple={assets.multiple} onInsert={assets.onInsertLibrary} onClose={assets.onClosePicker} />
            ) : null}
            {assets.projectOpen ? (
                <CanvasProjectAssetModal
                    open
                    detail={assets.detail}
                    canvasId={projectId}
                    canvasNodes={nodes}
                    initialCategory={assets.initialCategory}
                    initialMediaKind={assets.initialMediaKind}
                    initialFolderId={assets.initialFolderId}
                    onClose={assets.onCloseProject}
                    onInsert={assets.onInsertProject}
                    onInsertFolder={assets.onInsertFolder}
                />
            ) : null}
            {dialogs.saveAsEntityCardTarget ? (() => {
                const sourceNode = nodes.find((item) => item.id === dialogs.saveAsEntityCardTarget?.nodeId);
                if (!sourceNode) return null;
                return (
                    <EntityCardModal
                        open
                        mode="create"
                        initialCategory={dialogs.saveAsEntityCardTarget.category}
                        initialDraft={buildEntityCardDraftFromNode(sourceNode, dialogs.saveAsEntityCardTarget.category)}
                        defaultCanvasId={projectId}
                        canvasNodes={nodes}
                        onClose={() => dialogs.setSaveAsEntityCardTarget(null)}
                    />
                );
            })() : null}
        </>
    );
}

export type { PanoramaGenerateConfig, CanvasImageUpscaleParams, CanvasVideoFrameParams };
