import assert from "node:assert/strict";
import test from "node:test";

import { canRecoverManagedToolNode } from "@/lib/canvas/canvas-ai-upscale-task";
import { createCanvasPageUiStore } from "@/stores/canvas/use-canvas-page-ui-store";
import { useSettingsModalStore } from "@/stores/use-settings-modal-store";
import { notifyCanvasUiCommand, subscribeCanvasUiCommand, type CanvasUiCommand } from "@/services/canvas-external-writes";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";
import { executeCanvasUiCommand, type CanvasUiCommandBridgeTarget } from "./use-canvas-ui-command-bridge";

function createTestTarget(readOnly = false) {
    const pageUi = createCanvasPageUiStore();
    const nodes: CanvasNodeData[] = [
        {
            id: "node-video-1",
            type: CanvasNodeType.Video,
            title: "高潮镜",
            position: { x: 100, y: 120 },
            width: 720,
            height: 405,
            metadata: {},
        },
        {
            id: "node-text-1",
            type: CanvasNodeType.Text,
            title: "脚本笔记",
            position: { x: 900, y: 120 },
            width: 360,
            height: 240,
            metadata: {},
        },
        {
            id: "node-image-1",
            type: CanvasNodeType.Image,
            title: "镜1首帧",
            position: { x: 1320, y: 120 },
            width: 720,
            height: 405,
            metadata: {},
        },
    ];
    const nodesRef = { current: nodes };
    const selectedNodeIdsRef = { current: new Set<string>() };
    const log: Array<{ fn: string; args: unknown[] }> = [];
    const record = (fn: string, ...args: unknown[]) => {
        log.push({ fn, args });
    };
    const callsOf = (fn: string) => log.filter((entry) => entry.fn === fn).map((entry) => entry.args);

    const target: CanvasUiCommandBridgeTarget = {
        readOnly,
        nodesRef,
        selectedNodeIdsRef,
        pageUi,
        viewportController: {
            focusCanvasNode: (nodeId, options) => record("focusCanvasNode", nodeId, options),
            fitCanvasContent: () => {
                record("fitCanvasContent");
                return true;
            },
            fitCanvasSelection: () => {
                record("fitCanvasSelection");
                return true;
            },
            setZoomScale: (scale) => record("setZoomScale", scale),
        },
        dialogs: {
            setTimelineOpen: (open) => record("setTimelineOpen", open),
            setTimelineNodeId: (id) => record("setTimelineNodeId", id),
            setPreviewNodeId: (id) => record("setPreviewNodeId", id),
            setInfoNodeId: (id) => record("setInfoNodeId", id),
            setSubtitleNodeId: (id) => record("setSubtitleNodeId", id),
            setTextEditorNodeId: (id) => record("setTextEditorNodeId", id),
            setCharacterReferenceNodeId: (id) => record("setCharacterReferenceNodeId", id),
            setScriptEditorNodeId: (id) => record("setScriptEditorNodeId", id),
            setDirectorNodeId: (id) => record("setDirectorNodeId", id),
            setDrawingNodeId: (id) => record("setDrawingNodeId", id),
            setGenerationHistoryOpen: (open) => record("setGenerationHistoryOpen", open),
            setStylePickerOpen: (open) => record("setStylePickerOpen", open),
            setNodeSearchOpen: (open) => record("setNodeSearchOpen", open),
            openTextNodeEditor: (node) => record("openTextNodeEditor", node.id),
            openDrawingNode: (node) => record("openDrawingNode", node.id),
        },
        mediaTools: {
            setSubtitleEraseNodeId: (id) => record("setSubtitleEraseNodeId", id),
            setFrameDialogNodeId: (id) => record("setFrameDialogNodeId", id),
            closeFrameDialog: () => record("closeFrameDialog"),
            setMaskEditNodeId: (id) => record("setMaskEditNodeId", id),
            setCropNodeId: (id) => record("setCropNodeId", id),
            setAnnotationNodeId: (id) => record("setAnnotationNodeId", id),
            setAngleNodeId: (id) => record("setAngleNodeId", id),
            setLightingNodeId: (id) => record("setLightingNodeId", id),
            setColorGradeNodeId: (id) => record("setColorGradeNodeId", id),
            setEmotionNodeId: (id) => record("setEmotionNodeId", id),
            setUpscaleNodeId: (id) => record("setUpscaleNodeId", id),
        },
        openAssistant: () => record("openAssistant"),
        closeAssistant: () => record("closeAssistant"),
        setCloudSyncOpen: (open) => record("setCloudSyncOpen", open),
        openSettings: (section) => record("openSettings", section),
        workflowsRef: {
            current: {
                openLibrary: () => record("openLibrary"),
                toggleLibrary: () => record("toggleLibrary"),
                closeLibrary: () => record("closeLibrary"),
                saveSelection: () => record("saveSelection"),
            },
        },
        requestTimelineSeek: (timeMs, play) => record("requestTimelineSeek", timeMs, play),
    };
    return { target, callsOf, pageUi, selectedNodeIdsRef };
}

test("focuses single and multiple nodes, fits view, selects nodes, and sets zoom", () => {
    const { target, callsOf, pageUi } = createTestTarget();

    assert.equal(executeCanvasUiCommand({ id: "1", canvasId: "c1", action: "focus_node", nodeId: "node-video-1", openToolbar: true }, target), true);
    assert.deepEqual(callsOf("focusCanvasNode"), [["node-video-1", { openPromptPanel: undefined, openToolbar: true }]]);

    assert.equal(executeCanvasUiCommand({ id: "2", canvasId: "c1", action: "focus_node", nodeIds: ["node-video-1", "node-text-1"] }, target), true);
    assert.equal(callsOf("fitCanvasSelection").length, 1);
    assert.deepEqual([...pageUi.getState().selectedNodeIds], ["node-video-1", "node-text-1"]);

    assert.equal(executeCanvasUiCommand({ id: "3", canvasId: "c1", action: "fit_view", scope: "selection" }, target), true);
    assert.equal(callsOf("fitCanvasSelection").length, 2);

    assert.equal(executeCanvasUiCommand({ id: "4", canvasId: "c1", action: "select_nodes", nodeIds: ["node-video-1", "missing"] }, target), true);
    assert.deepEqual([...pageUi.getState().selectedNodeIds], ["node-video-1"]);

    assert.equal(executeCanvasUiCommand({ id: "5", canvasId: "c1", action: "set_zoom", scale: 1.5 }, target), true);
    assert.deepEqual(callsOf("setZoomScale"), [[1.5]]);
});

test("opens, seeks, and closes timeline editor and node panels", () => {
    const { target, callsOf } = createTestTarget();

    assert.equal(executeCanvasUiCommand({ id: "6", canvasId: "c1", action: "open_timeline", nodeId: "node-video-1", timeMs: 5200, play: true }, target), true);
    assert.deepEqual(callsOf("setTimelineNodeId"), [["node-video-1"]]);
    assert.deepEqual(callsOf("setTimelineOpen"), [[true]]);
    assert.deepEqual(callsOf("requestTimelineSeek"), [[5200, true]]);

    assert.equal(executeCanvasUiCommand({ id: "7", canvasId: "c1", action: "seek_timeline", timeMs: 9100, play: false }, target), true);
    assert.deepEqual(callsOf("requestTimelineSeek"), [[5200, true], [9100, false]]);

    assert.equal(executeCanvasUiCommand({ id: "8", canvasId: "c1", action: "open_panel", panel: "preview", nodeId: "node-video-1" }, target), true);
    assert.deepEqual(callsOf("setPreviewNodeId"), [["node-video-1"]]);

    assert.equal(executeCanvasUiCommand({ id: "9", canvasId: "c1", action: "open_panel", panel: "subtitle_erase", nodeId: "node-video-1" }, target), true);
    assert.deepEqual(callsOf("setSubtitleEraseNodeId"), [["node-video-1"]]);

    assert.equal(executeCanvasUiCommand({ id: "10", canvasId: "c1", action: "open_panel", panel: "text_editor", nodeId: "node-text-1" }, target), true);
    assert.deepEqual(callsOf("openTextNodeEditor"), [["node-text-1"]]);

    assert.equal(executeCanvasUiCommand({ id: "10b", canvasId: "c1", action: "open_panel", panel: "workflows" }, target), true);
    assert.equal(callsOf("openLibrary").length, 1);

    assert.equal(executeCanvasUiCommand({ id: "10f", canvasId: "c1", action: "open_panel", panel: "cloud_sync" }, target), true);
    assert.deepEqual(callsOf("setCloudSyncOpen"), [[true]]);
    assert.equal(executeCanvasUiCommand({ id: "10g", canvasId: "c1", action: "close_panel", panel: "cloud_sync" }, target), true);
    assert.deepEqual(callsOf("setCloudSyncOpen"), [[true], [false]]);

    assert.equal(executeCanvasUiCommand({ id: "10c", canvasId: "c1", action: "open_panel", panel: "mask_edit", nodeId: "node-image-1" }, target), true);
    assert.deepEqual(callsOf("setMaskEditNodeId"), [["node-image-1"]]);
    assert.equal(executeCanvasUiCommand({ id: "10d", canvasId: "c1", action: "open_panel", panel: "angle", nodeId: "node-image-1" }, target), true);
    assert.deepEqual(callsOf("setAngleNodeId"), [["node-image-1"]]);
    assert.equal(executeCanvasUiCommand({ id: "10e", canvasId: "c1", action: "open_panel", panel: "crop", nodeId: "node-video-1" }, target), false);
    assert.equal(callsOf("setCropNodeId").length, 0);

    assert.equal(executeCanvasUiCommand({ id: "11", canvasId: "c1", action: "close_panel", panel: "all" }, target), true);
    assert.deepEqual(callsOf("setPreviewNodeId"), [["node-video-1"], [null]]);
    assert.deepEqual(callsOf("setMaskEditNodeId"), [["node-image-1"], [null]]);
    assert.deepEqual(callsOf("setAngleNodeId"), [["node-image-1"], [null]]);
    assert.deepEqual(callsOf("setColorGradeNodeId"), [[null]]);
    assert.deepEqual(callsOf("setTimelineOpen"), [[true], [true], [false]]);
    assert.equal(callsOf("closeLibrary").length, 1);
    assert.equal(callsOf("closeAssistant").length, 1);

    assert.equal(executeCanvasUiCommand({ id: "11b", canvasId: "c1", action: "open_settings", settingsSection: "storage" }, target), true);
    assert.equal(executeCanvasUiCommand({ id: "11c", canvasId: "c1", action: "open_settings", settingsSection: "mcp" }, target), true);
    assert.equal(executeCanvasUiCommand({ id: "11d", canvasId: "c1", action: "open_settings" }, target), true);
    assert.deepEqual(callsOf("openSettings"), [["storage"], ["mcp"], ["general"]]);
});

test("respects readOnly mode, enforces node types, and recognizes managed recovery metadata", () => {
    const { target, callsOf } = createTestTarget(true);

    assert.equal(executeCanvasUiCommand({ id: "12", canvasId: "c1", action: "open_timeline", timeMs: 1000 }, target), false);
    assert.equal(callsOf("setTimelineOpen").length, 0);

    assert.equal(executeCanvasUiCommand({ id: "12b", canvasId: "c1", action: "open_panel", panel: "text_editor", nodeId: "node-text-1" }, target), false);
    assert.equal(executeCanvasUiCommand({ id: "12c", canvasId: "c1", action: "open_panel", panel: "director", nodeId: "node-video-1" }, target), false);
    assert.equal(executeCanvasUiCommand({ id: "12d", canvasId: "c1", action: "open_panel", panel: "cloud_sync" }, target), false);
    assert.equal(callsOf("openTextNodeEditor").length, 0);
    assert.equal(callsOf("setDirectorNodeId").length, 0);
    assert.equal(callsOf("setCloudSyncOpen").length, 0);

    assert.equal(executeCanvasUiCommand({ id: "13", canvasId: "c1", action: "focus_node", nodeId: "does-not-exist" }, target), false);
    assert.equal(callsOf("focusCanvasNode").length, 0);

    assert.equal(executeCanvasUiCommand({ id: "14", canvasId: "c1", action: "open_panel", panel: "preview", nodeId: "node-video-1" }, target), true);
    assert.deepEqual(callsOf("setPreviewNodeId"), [["node-video-1"]]);

    const writable = createTestTarget(false);
    assert.equal(executeCanvasUiCommand({ id: "14b", canvasId: "c1", action: "open_panel", panel: "subtitle_erase", nodeId: "node-text-1" }, writable.target), false);
    assert.equal(executeCanvasUiCommand({ id: "14c", canvasId: "c1", action: "open_panel", panel: "frames", nodeId: "node-text-1" }, writable.target), false);
    assert.equal(writable.callsOf("setSubtitleEraseNodeId").length, 0);
    assert.equal(writable.callsOf("setFrameDialogNodeId").length, 0);

    // Agent-created failed upscale & smart-erase nodes must expose safe managed recovery.
    assert.equal(canRecoverManagedToolNode({
        id: "node-upscale-1",
        type: CanvasNodeType.Video,
        title: "高潮镜 · AI超分",
        position: { x: 0, y: 0 },
        width: 720,
        height: 405,
        metadata: {
            status: "error",
            taskId: "task-up-1",
            taskClientOperationId: "agent-op:0123456789abcdef0123456789abcdef",
            generatedFromNodeId: "node-video-1",
            generationMode: "video",
            workflowOperation: { id: "video.ai-upscale", version: 1, config: {}, inputs: [] },
        },
    }), true);
    assert.equal(canRecoverManagedToolNode({
        id: "node-erase-1",
        type: CanvasNodeType.Video,
        title: "高潮镜 · 去字幕",
        position: { x: 0, y: 0 },
        width: 720,
        height: 405,
        metadata: {
            status: "error",
            taskId: "task-er-1",
            taskClientOperationId: "agent-op:fedcba9876543210fedcba9876543210",
            generatedFromNodeId: "node-video-1",
            videoSubtitleEraseSourceNodeId: "node-video-1",
            videoSmartEraseType: "subtitle",
        },
    }), true);
});

test("routes canvas UI commands by canvasId without leaking across canvases", () => {
    const receivedA: CanvasUiCommand[] = [];
    const receivedB: CanvasUiCommand[] = [];
    const unsubA = subscribeCanvasUiCommand("c-a", (cmd) => receivedA.push(cmd));
    const unsubB = subscribeCanvasUiCommand("c-b", (cmd) => receivedB.push(cmd));

    notifyCanvasUiCommand("c-a", { id: "u1", canvasId: "c-a", action: "fit_view", scope: "all" });
    assert.equal(receivedA.length, 1);
    assert.equal(receivedB.length, 0);

    unsubA();
    unsubB();
});

test("routes open_settings mcp directly through the default settings modal path when no custom handler is injected", () => {
    const { target } = createTestTarget();
    const { openSettings: _ignored, ...defaultTarget } = target;
    const prevHostMounted = useSettingsModalStore.getState().hostMounted;
    useSettingsModalStore.getState().setHostMounted(true);
    useSettingsModalStore.getState().closeSettings();
    try {
        assert.equal(executeCanvasUiCommand({ id: "mcp-default", canvasId: "c1", action: "open_settings", settingsSection: "mcp" }, defaultTarget), true);
        assert.equal(useSettingsModalStore.getState().open, true);
        assert.equal(useSettingsModalStore.getState().section, "mcp");
    } finally {
        useSettingsModalStore.getState().closeSettings();
        useSettingsModalStore.getState().setHostMounted(prevHostMounted);
    }
});
