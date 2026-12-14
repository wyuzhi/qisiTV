import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

import type { ExternalTimelineSeekRequest } from "@/components/canvas/canvas-timeline-dialog";
import { navigateToSettings, openAccountSettingsModal } from "@/lib/settings-navigation";
import { subscribeCanvasUiCommand, type CanvasUiCommand } from "@/services/canvas-external-writes";
import type { CanvasPageUiStoreHook } from "@/stores/canvas/use-canvas-page-ui-store";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";
import { isDirector3DPluginCurrentlyEnabled } from "@/lib/plugins/builtin/director-3d-plugin";
import type { CanvasWorkflowsHandle } from "./canvas-workflow-workspace";
import type { useCanvasProjectDialogs } from "./use-canvas-project-dialogs";
import type { useCanvasMediaTools } from "./use-canvas-media-tools";
import type { useCanvasViewportController } from "./use-canvas-viewport-controller";

export type CanvasUiCommandBridgeTarget = {
    readOnly: boolean;
    nodesRef: { current: CanvasNodeData[] };
    selectedNodeIdsRef: { current: Set<string> };
    pageUi: CanvasPageUiStoreHook;
    viewportController: Pick<
        ReturnType<typeof useCanvasViewportController>,
        "focusCanvasNode" | "fitCanvasContent" | "fitCanvasSelection" | "setZoomScale"
    >;
    dialogs: Pick<
        ReturnType<typeof useCanvasProjectDialogs>,
        | "setTimelineOpen"
        | "setTimelineNodeId"
        | "setPreviewNodeId"
        | "setInfoNodeId"
        | "setSubtitleNodeId"
        | "setTextEditorNodeId"
        | "setCharacterReferenceNodeId"
        | "setScriptEditorNodeId"
        | "setDirectorNodeId"
        | "setDrawingNodeId"
        | "setGenerationHistoryOpen"
        | "setStylePickerOpen"
        | "setNodeSearchOpen"
        | "openTextNodeEditor"
        | "openDrawingNode"
    >;
    mediaTools: Pick<
        ReturnType<typeof useCanvasMediaTools>,
        | "setSubtitleEraseNodeId"
        | "setFrameDialogNodeId"
        | "closeFrameDialog"
        | "setMaskEditNodeId"
        | "setCropNodeId"
        | "setAnnotationNodeId"
        | "setAngleNodeId"
        | "setLightingNodeId"
        | "setColorGradeNodeId"
        | "setEmotionNodeId"
        | "setUpscaleNodeId"
    >;
    openAssistant?: () => void;
    closeAssistant?: () => void;
    setCloudSyncOpen?: (open: boolean) => void;
    openSettings?: (section: string) => void;
    workflowsRef?: RefObject<CanvasWorkflowsHandle | null>;
    requestTimelineSeek: (timeMs: number, play?: boolean) => void;
    clearTimelineSeek?: () => void;
};

function closeAllOverlayPanels(target: CanvasUiCommandBridgeTarget) {
    const { dialogs, mediaTools, pageUi } = target;
    dialogs.setPreviewNodeId(null);
    dialogs.setInfoNodeId(null);
    dialogs.setSubtitleNodeId(null);
    dialogs.setTextEditorNodeId(null);
    dialogs.setCharacterReferenceNodeId(null);
    dialogs.setScriptEditorNodeId(null);
    dialogs.setDirectorNodeId(null);
    dialogs.setDrawingNodeId(null);
    dialogs.setGenerationHistoryOpen(false);
    dialogs.setStylePickerOpen(false);
    dialogs.setNodeSearchOpen(false);
    target.setCloudSyncOpen?.(false);
    mediaTools.setSubtitleEraseNodeId(null);
    mediaTools.closeFrameDialog();
    mediaTools.setMaskEditNodeId(null);
    mediaTools.setCropNodeId(null);
    mediaTools.setAnnotationNodeId(null);
    mediaTools.setAngleNodeId(null);
    mediaTools.setLightingNodeId(null);
    mediaTools.setColorGradeNodeId(null);
    mediaTools.setEmotionNodeId(null);
    mediaTools.setUpscaleNodeId(null);
    pageUi.getState().setDialogNodeId(null);
    pageUi.getState().setContextMenu(null);
}

export function executeCanvasUiCommand(command: CanvasUiCommand, target: CanvasUiCommandBridgeTarget): boolean {
    if (!command || typeof command.action !== "string") return false;
    const nodes = target.nodesRef.current || [];
    const findNode = (id?: string) => (id ? nodes.find((node) => node.id === id) || null : null);

    switch (command.action) {
        case "focus_node": {
            if (command.nodeId) {
                const node = findNode(command.nodeId);
                if (!node) return false;
                target.viewportController.focusCanvasNode(node.id, {
                    openPromptPanel: command.openPromptPanel,
                    openToolbar: command.openToolbar,
                });
                return true;
            }
            const matched = (command.nodeIds || [])
                .map((id) => findNode(id))
                .filter((node): node is CanvasNodeData => node !== null);
            if (matched.length === 0) return false;
            const selection = new Set(matched.map((node) => node.id));
            target.selectedNodeIdsRef.current = selection;
            target.pageUi.getState().setSelectedNodeIds(selection);
            target.pageUi.getState().setSelectedConnectionId(null);
            target.pageUi.getState().setContextMenu(null);
            target.viewportController.fitCanvasSelection();
            return true;
        }
        case "fit_view": {
            if (command.scope === "selection") {
                return target.viewportController.fitCanvasSelection();
            }
            return target.viewportController.fitCanvasContent();
        }
        case "select_nodes": {
            const validIds = (command.nodeIds || []).filter((id) => Boolean(findNode(id)));
            const selection = new Set(validIds);
            target.selectedNodeIdsRef.current = selection;
            target.pageUi.getState().setSelectedNodeIds(selection);
            target.pageUi.getState().setSelectedConnectionId(null);
            target.pageUi.getState().setContextMenu(null);
            return true;
        }
        case "set_zoom": {
            if (typeof command.scale !== "number" || !Number.isFinite(command.scale)) return false;
            target.viewportController.setZoomScale(command.scale);
            return true;
        }
        case "open_timeline": {
            if (target.readOnly) return false;
            const node = command.nodeId ? findNode(command.nodeId) : null;
            target.dialogs.setTimelineNodeId(node ? node.id : null);
            target.dialogs.setTimelineOpen(true);
            if (typeof command.timeMs === "number" && Number.isFinite(command.timeMs) && command.timeMs >= 0) {
                target.requestTimelineSeek(command.timeMs, command.play);
            }
            return true;
        }
        case "seek_timeline": {
            if (target.readOnly) return false;
            if (typeof command.timeMs !== "number" || !Number.isFinite(command.timeMs) || command.timeMs < 0) return false;
            target.dialogs.setTimelineOpen(true);
            target.requestTimelineSeek(command.timeMs, command.play);
            return true;
        }
        case "close_timeline": {
            target.clearTimelineSeek?.();
            target.dialogs.setTimelineOpen(false);
            target.dialogs.setTimelineNodeId(null);
            return true;
        }
        case "open_panel": {
            const panel = command.panel || "";
            const node = command.nodeId ? findNode(command.nodeId) : null;
            switch (panel) {
                case "preview":
                    if (!node) return false;
                    target.dialogs.setPreviewNodeId(node.id);
                    return true;
                case "info":
                    if (!node) return false;
                    target.dialogs.setInfoNodeId(node.id);
                    return true;
                case "subtitle":
                    if (!node || target.readOnly || node.type !== CanvasNodeType.Video) return false;
                    target.dialogs.setSubtitleNodeId(node.id);
                    return true;
                case "subtitle_erase":
                    if (!node || target.readOnly || node.type !== CanvasNodeType.Video) return false;
                    target.mediaTools.setSubtitleEraseNodeId(node.id);
                    return true;
                case "frames":
                    if (!node || target.readOnly || node.type !== CanvasNodeType.Video) return false;
                    target.mediaTools.setFrameDialogNodeId(node.id);
                    return true;
                case "mask_edit":
                    if (!node || target.readOnly || node.type !== CanvasNodeType.Image) return false;
                    target.viewportController.focusCanvasNode(node.id, { openPromptPanel: false, openToolbar: false });
                    target.mediaTools.setMaskEditNodeId(node.id);
                    return true;
                case "crop":
                    if (!node || target.readOnly || node.type !== CanvasNodeType.Image) return false;
                    target.viewportController.focusCanvasNode(node.id, { openPromptPanel: false, openToolbar: false });
                    target.mediaTools.setCropNodeId(node.id);
                    return true;
                case "annotation":
                    if (!node || target.readOnly || node.type !== CanvasNodeType.Image) return false;
                    target.viewportController.focusCanvasNode(node.id, { openPromptPanel: false, openToolbar: false });
                    target.mediaTools.setAnnotationNodeId(node.id);
                    return true;
                case "angle":
                    if (!node || target.readOnly || node.type !== CanvasNodeType.Image) return false;
                    target.viewportController.focusCanvasNode(node.id, { openPromptPanel: false, openToolbar: false });
                    target.mediaTools.setAngleNodeId(node.id);
                    return true;
                case "lighting":
                    if (!node || target.readOnly || node.type !== CanvasNodeType.Image) return false;
                    target.viewportController.focusCanvasNode(node.id, { openPromptPanel: false, openToolbar: false });
                    target.mediaTools.setLightingNodeId(node.id);
                    return true;
                case "emotion":
                    if (!node || target.readOnly || node.type !== CanvasNodeType.Image) return false;
                    target.viewportController.focusCanvasNode(node.id, { openPromptPanel: false, openToolbar: false });
                    target.mediaTools.setEmotionNodeId(node.id);
                    return true;
                case "image_resize":
                    if (!node || target.readOnly || node.type !== CanvasNodeType.Image) return false;
                    target.viewportController.focusCanvasNode(node.id, { openPromptPanel: false, openToolbar: false });
                    target.mediaTools.setUpscaleNodeId(node.id);
                    return true;
                case "text_editor":
                    if (!node || target.readOnly || node.type !== CanvasNodeType.Text) return false;
                    target.dialogs.openTextNodeEditor(node);
                    return true;
                case "script_editor":
                    if (!node || node.type !== CanvasNodeType.Script) return false;
                    target.dialogs.setScriptEditorNodeId(node.id);
                    return true;
                case "director":
                    if (
                        !isDirector3DPluginCurrentlyEnabled() ||
                        !node ||
                        target.readOnly ||
                        (node.type !== CanvasNodeType.Director && !node.metadata?.directorSceneId)
                    ) {
                        return false;
                    }
                    target.dialogs.setDirectorNodeId(node.id);
                    return true;
                case "drawing":
                    if (!node || target.readOnly || node.type !== CanvasNodeType.Drawing) return false;
                    target.dialogs.openDrawingNode(node);
                    return true;
                case "history":
                    target.dialogs.setGenerationHistoryOpen(true);
                    return true;
                case "style_picker":
                    if (target.readOnly) return false;
                    target.dialogs.setStylePickerOpen(true);
                    return true;
                case "node_search":
                    target.dialogs.setNodeSearchOpen(true);
                    return true;
                case "assistant":
                    target.openAssistant?.();
                    return true;
                case "workflows":
                    if (target.readOnly) return false;
                    target.workflowsRef?.current?.openLibrary();
                    return true;
                case "cloud_sync":
                    if (target.readOnly || !target.setCloudSyncOpen) return false;
                    target.setCloudSyncOpen(true);
                    return true;
                default:
                    return false;
            }
        }
        case "close_panel": {
            const panel = command.panel || "all";
            switch (panel) {
                case "all":
                    closeAllOverlayPanels(target);
                    target.clearTimelineSeek?.();
                    target.dialogs.setTimelineOpen(false);
                    target.dialogs.setTimelineNodeId(null);
                    target.workflowsRef?.current?.closeLibrary();
                    target.closeAssistant?.();
                    return true;
                case "preview":
                    target.dialogs.setPreviewNodeId(null);
                    return true;
                case "info":
                    target.dialogs.setInfoNodeId(null);
                    return true;
                case "subtitle":
                    target.dialogs.setSubtitleNodeId(null);
                    return true;
                case "subtitle_erase":
                    target.mediaTools.setSubtitleEraseNodeId(null);
                    return true;
                case "frames":
                    target.mediaTools.closeFrameDialog();
                    return true;
                case "mask_edit":
                    target.mediaTools.setMaskEditNodeId(null);
                    return true;
                case "crop":
                    target.mediaTools.setCropNodeId(null);
                    return true;
                case "annotation":
                    target.mediaTools.setAnnotationNodeId(null);
                    return true;
                case "angle":
                    target.mediaTools.setAngleNodeId(null);
                    return true;
                case "lighting":
                    target.mediaTools.setLightingNodeId(null);
                    return true;
                case "emotion":
                    target.mediaTools.setEmotionNodeId(null);
                    return true;
                case "image_resize":
                    target.mediaTools.setUpscaleNodeId(null);
                    return true;
                case "text_editor":
                    target.dialogs.setTextEditorNodeId(null);
                    target.dialogs.setCharacterReferenceNodeId(null);
                    return true;
                case "script_editor":
                    target.dialogs.setScriptEditorNodeId(null);
                    return true;
                case "director":
                    target.dialogs.setDirectorNodeId(null);
                    return true;
                case "drawing":
                    target.dialogs.setDrawingNodeId(null);
                    return true;
                case "history":
                    target.dialogs.setGenerationHistoryOpen(false);
                    return true;
                case "style_picker":
                    target.dialogs.setStylePickerOpen(false);
                    return true;
                case "node_search":
                    target.dialogs.setNodeSearchOpen(false);
                    return true;
                case "assistant":
                    target.closeAssistant?.();
                    return true;
                case "workflows":
                    target.workflowsRef?.current?.closeLibrary();
                    return true;
                case "cloud_sync":
                    if (!target.setCloudSyncOpen) return false;
                    target.setCloudSyncOpen(false);
                    return true;
                default:
                    return false;
            }
        }
        case "open_settings": {
            const section = (command.settingsSection || "general").trim().toLowerCase();
            if (target.openSettings) {
                target.openSettings(section);
                return true;
            }
            if (section === "storage" || section === "channels" || section === "prompts" || section === "mcp") {
                navigateToSettings({ section });
                return true;
            }
            if (section === "account" || section === "general" || section === "models" || section === "plugins" || section === "diagnostics") {
                openAccountSettingsModal(section);
                return true;
            }
            openAccountSettingsModal("general");
            return true;
        }
        default:
            return false;
    }
}

export function useCanvasUiCommandBridge(
    projectId: string,
    target: Omit<CanvasUiCommandBridgeTarget, "requestTimelineSeek" | "clearTimelineSeek">,
) {
    const [timelineSeekRequest, setTimelineSeekRequest] = useState<ExternalTimelineSeekRequest | null>(null);
    const seqRef = useRef(0);
    const consumeTimelineSeekRequest = useCallback((seq: number) => {
        setTimelineSeekRequest((current) => (current?.seq === seq ? null : current));
    }, []);
    const targetRef = useRef<CanvasUiCommandBridgeTarget>({
        ...target,
        requestTimelineSeek: () => {},
        clearTimelineSeek: () => {},
    });
    targetRef.current = {
        ...target,
        requestTimelineSeek(timeMs: number, play?: boolean) {
            seqRef.current += 1;
            setTimelineSeekRequest({ seq: seqRef.current, timeMs, play });
        },
        clearTimelineSeek() {
            setTimelineSeekRequest(null);
        },
    };

    useEffect(() => {
        setTimelineSeekRequest(null);
    }, [projectId]);

    useEffect(() => {
        if (!projectId) return;
        return subscribeCanvasUiCommand(projectId, (command) => {
            // 多标签页打开同一画布时，后台隐藏标签页忽略 UI 指令，避免误操作非当前窗口。
            if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
            executeCanvasUiCommand(command, targetRef.current);
        });
    }, [projectId]);

    return { timelineSeekRequest, consumeTimelineSeekRequest };
}
