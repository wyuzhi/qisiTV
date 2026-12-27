import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { App, ConfigProvider, theme as antdTheme } from "antd";

import "@/components/canvas/canvas-angle-scene.css";
import "@/lib/canvas/tool-registry/definitions";
import { CanvasNodeActionContext, type CanvasNodeActionContextValue } from "@/components/canvas/canvas-node-action-context";
import { CanvasNodeGraphContext, type CanvasNodeGraphContextValue } from "@/components/canvas/canvas-node-graph-context";
import { CanvasNodeAnglePanel } from "@/components/canvas/canvas-node-angle-dialog";
import { CanvasNodeColorGradePanel } from "@/components/canvas/canvas-node-color-grade-panel";
import { CanvasFileUploadContent } from "@/components/canvas/canvas-file-upload-content";
import { CanvasNodeContent } from "@/components/canvas/canvas-node-content";
import { CanvasNodeLightingPanel } from "@/components/canvas/canvas-node-lighting-dialog";
import { CanvasNodeToolbar } from "@/components/canvas/canvas-node-toolbar";
import { ColorGradeNodeContent } from "@/components/canvas/nodes/color-grade-node";
import { CompareNodeContent } from "@/components/canvas/nodes/compare-node";
import { canvasThemes, type CanvasColorTheme } from "@/lib/canvas-theme";
import type { CanvasColorGrade } from "@/lib/canvas/canvas-color-grade";
import type { CanvasImageLightingOptions } from "@/lib/canvas/canvas-lighting";
import { setDirectMediaAssetsEnabled } from "@/services/media-asset-url";
import { useCanvasThemeStore } from "@/stores/canvas/use-canvas-theme-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

setDirectMediaAssetsEnabled(true);

const params = new URLSearchParams(window.location.search);
const initialTheme = (params.get("theme") === "light" ? "light" : "dark") as CanvasColorTheme;
useThemeStore.setState({ theme: initialTheme });
useCanvasThemeStore.setState({ theme: initialTheme, active: true, followGlobal: false });
document.documentElement.classList.toggle("dark", initialTheme === "dark");
document.documentElement.setAttribute("data-theme", initialTheme);
document.documentElement.style.colorScheme = initialTheme;

const sampleImageNode: CanvasNodeData = {
    id: "img-main",
    type: CanvasNodeType.Image,
    title: "人像样片",
    position: { x: 180, y: 120 },
    width: 320,
    height: 240,
    metadata: {
        storageKey: "resource:res-portrait-1",
        content: params.get("storage") === "only" ? undefined : "/api/resources/res-portrait-1/file",
        mimeType: "image/jpeg",
        status: "success",
        naturalWidth: 1600,
        naturalHeight: 1200,
    },
};

const secondImageNode: CanvasNodeData = {
    id: "img-second",
    type: CanvasNodeType.Image,
    title: "人像样片 B",
    position: { x: 560, y: 120 },
    width: 320,
    height: 240,
    metadata: {
        storageKey: "resource:res-portrait-2",
        content: "/api/resources/res-portrait-2/file",
        mimeType: "image/jpeg",
        status: "success",
        naturalWidth: 1600,
        naturalHeight: 1200,
    },
};

const colorGradeNodeData: CanvasNodeData = {
    id: "cg-node-1",
    type: CanvasNodeType.ColorGrade,
    title: "调色节点",
    position: { x: 0, y: 0 },
    width: 260,
    height: 300,
    metadata: {
        colorGrade: { brightness: 112, contrast: 110, saturate: 120, hueRotate: -8 },
    },
};

const compareNodeData: CanvasNodeData = {
    id: "cmp-node-1",
    type: CanvasNodeType.Compare,
    title: "A/B 对比",
    position: { x: 0, y: 0 },
    width: 260,
    height: 220,
    metadata: {},
};

const recordedEvents: Array<Record<string, unknown>> = [];
Object.assign(window, { __uxEvents: recordedEvents });

function ShowcaseApp() {
    const mode = params.get("view") || "all";
    const themeName = useCanvasThemeStore((state) => state.theme);
    const theme = canvasThemes[themeName];
    const stageRef = useRef<HTMLDivElement>(null);
    const [stageReady, setStageReady] = useState(false);
    const [gradeNodeMeta, setGradeNodeMeta] = useState(colorGradeNodeData);

    useEffect(() => {
        setStageReady(true);
    }, []);

    const fileInput = useRef<HTMLInputElement>(null);
    if (mode === "upload-retry") {
        const node: CanvasNodeData = { ...sampleImageNode, metadata: { fileUpload: "error" } };
        return (
            <CanvasNodeActionContext.Provider value={{ upload: () => fileInput.current?.click() }}>
                <input ref={fileInput} type="file" accept="image/*" hidden />
                <div
                    data-testid="upload-node"
                    style={{ position: "relative", width: node.width, height: node.height }}
                    onPointerDown={(event) => { event.currentTarget.dataset.pointerDown = "true"; }}
                    onMouseDown={(event) => { event.currentTarget.dataset.mouseDown = "true"; }}
                >
                    <CanvasFileUploadContent node={node} theme={theme} />
                </div>
            </CanvasNodeActionContext.Provider>
        );
    }

    const noop = () => undefined;
    const nodesById = new Map<string, CanvasNodeData>([
        [sampleImageNode.id, sampleImageNode],
        [secondImageNode.id, secondImageNode],
        [gradeNodeMeta.id, gradeNodeMeta],
        [compareNodeData.id, compareNodeData],
    ]);
    const upstreamByNodeId = new Map<string, CanvasNodeData[]>([
        [gradeNodeMeta.id, [sampleImageNode]],
        [compareNodeData.id, [sampleImageNode, secondImageNode]],
    ]);
    const graphValue: CanvasNodeGraphContextValue = {
        getNode: (nodeId) => nodesById.get(nodeId),
        getUpstreamNodes: (nodeId) => upstreamByNodeId.get(nodeId) ?? [],
    };
    const actionValue: CanvasNodeActionContextValue = {
        updateMetadata: (_id, patch) => {
            setGradeNodeMeta((current) => ({ ...current, metadata: { ...current.metadata, ...patch } }));
        },
    };

    return (
        <ConfigProvider theme={{ algorithm: themeName === "dark" ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm }}>
            <App>
                <div
                    className={themeName === "dark" ? "dark" : ""}
                    style={{
                        minHeight: "100vh",
                        background: theme.canvas.background,
                        color: theme.node.text,
                        padding: 24,
                        fontFamily: "-apple-system, BlinkMacSystemFont, 'PingFang SC', 'Helvetica Neue', sans-serif",
                        ["--fg" as string]: theme.node.text,
                        ["--bg" as string]: theme.node.panel,
                        ["--dock-surface" as string]: theme.toolbar.panel,
                        ["--dock-border" as string]: theme.toolbar.border,
                        ["--elevation-overlay" as string]: `0 16px 40px ${theme.spatial.shadow}`,
                        ["--dock-radius-tight" as string]: "12px",
                        ["--dock-item-radius" as string]: "8px",
                        ["--node-radius" as string]: "12px",
                        ["--r-sm" as string]: "6px",
                        ["--r-md" as string]: "8px",
                        ["--r-lg" as string]: "12px",
                        ["--r-2xl" as string]: "16px",
                        ["--fs-tiny" as string]: "11px",
                        ["--fs-label" as string]: "12px",
                        ["--fs-caption" as string]: "13px",
                        ["--z-node-toolbar" as string]: "40",
                    }}
                >
                    <CanvasNodeGraphContext.Provider value={graphValue}>
                        <CanvasNodeActionContext.Provider value={actionValue}>
                            {(mode === "all" || mode === "toolbar") ? (
                                <div
                                    ref={stageRef}
                                    data-testid="toolbar-stage"
                                    style={{ position: "relative", width: 960, height: 340, marginBottom: 24 }}
                                >
                                    <div
                                        data-node-id={sampleImageNode.id}
                                        style={{
                                            position: "absolute",
                                            left: 320,
                                            top: 96,
                                            width: 320,
                                            height: 220,
                                            borderRadius: 12,
                                            overflow: "hidden",
                                            border: `1px solid ${theme.node.stroke}`,
                                            background: theme.node.fill,
                                        }}
                                    >
                                        <CanvasNodeContent
                                            node={sampleImageNode}
                                            theme={theme}
                                            scale={1}
                                            isEditingContent={false}
                                            textareaRef={{ current: null }}
                                            isBatchRoot={false}
                                            batchCount={0}
                                            batchExpanded={false}
                                            batchOpening={false}
                                            batchRecovering={false}
                                            onContentChange={noop}
                                            onStopEditing={noop}
                                            mentionReferences={[]}
                                        />
                                    </div>
                                    <CanvasNodeToolbar
                                        node={stageReady ? sampleImageNode : null}
                                        viewport={{ x: 0, y: 0, k: 1 }}
                                        containerRef={stageRef}
                                        onKeep={noop}
                                        onLeave={noop}
                                        onInfo={noop}
                                        onEditText={noop}
                                        onDecreaseFont={noop}
                                        onIncreaseFont={noop}
                                        onToggleDialog={noop}
                                        onAnnotate={() => recordedEvents.push({ type: "annotate" })}
                                        onColorGrade={() => recordedEvents.push({ type: "colorGrade" })}
                                        onGenerateImage={noop}
                                        onUpload={noop}
                                        onDownload={noop}
                                        onSaveAsset={noop}
                                        onMaskEdit={noop}
                                        onEmotion={noop}
                                        onPortraitTexture={noop}
                                        onCrop={() => recordedEvents.push({ type: "crop" })}
                                        onSplit={noop}
                                        onMatting={() => recordedEvents.push({ type: "matting" })}
                                        onLayerSplit={() => recordedEvents.push({ type: "layerSplit" })}
                                        onUpscale={() => recordedEvents.push({ type: "upscale" })}
                                        onSuperResolve={noop}
                                        onAngle={noop}
                                        onLighting={() => recordedEvents.push({ type: "lighting" })}
                                        onPanorama={noop}
                                        onViewImage={noop}
                                        onExtractVideoFrames={noop}
                                        onExtractAudioFromVideo={noop}
                                        onTrimVideoSegments={noop}
                                        onDepthCapture={noop}
                                        onSubtitleErase={noop}
                                        onSubtitles={noop}
                                        onTimeline={noop}
                                        extractingVideoFrames={false}
                                        extractingAudio={false}
                                        trimmingVideo={false}
                                        onReversePrompt={noop}
                                        onRetry={noop}
                                        onToggleFreeResize={noop}
                                        onToggleLocked={noop}
                                        onDelete={noop}
                                    />
                                </div>
                            ) : null}

                            {(mode === "all" || mode === "lighting") ? (
                                <div data-testid="lighting-stage" style={{ width: 600, marginBottom: 24 }}>
                                    <CanvasNodeLightingPanel
                                        dataUrl={sampleImageNode.metadata!.content!}
                                        storageKey={sampleImageNode.metadata!.storageKey}
                                        onClose={() => recordedEvents.push({ type: "lightingClose" })}
                                        onConfirm={(options: CanvasImageLightingOptions, prompt: string) => {
                                            recordedEvents.push({ type: "lightingConfirm", options, prompt });
                                        }}
                                    />
                                </div>
                            ) : null}

                            {(mode === "all" || mode === "color-grade") ? (
                                <div data-testid="color-grade-stage" style={{ display: "flex", alignItems: "flex-start", gap: 24, marginBottom: 24 }}>
                                    <div
                                        data-testid="live-grade-image-card"
                                        style={{
                                            width: 300,
                                            height: 225,
                                            borderRadius: 12,
                                            overflow: "hidden",
                                            border: `1px solid ${theme.node.stroke}`,
                                            background: theme.node.fill,
                                        }}
                                    >
                                        <CanvasNodeContent
                                            node={sampleImageNode}
                                            theme={theme}
                                            scale={1}
                                            isEditingContent={false}
                                            textareaRef={{ current: null }}
                                            isBatchRoot={false}
                                            batchCount={0}
                                            batchExpanded={false}
                                            batchOpening={false}
                                            batchRecovering={false}
                                            onContentChange={noop}
                                            onStopEditing={noop}
                                            mentionReferences={[]}
                                        />
                                    </div>
                                    <div style={{ width: 400 }}>
                                        <CanvasNodeColorGradePanel
                                            nodeId={sampleImageNode.id}
                                            onClose={() => recordedEvents.push({ type: "colorGradeClose" })}
                                            onSaveNewImage={(grade: CanvasColorGrade) => {
                                                recordedEvents.push({ type: "colorGradeSave", grade });
                                            }}
                                            onCreateGradeNode={(grade: CanvasColorGrade) => {
                                                recordedEvents.push({ type: "colorGradeNode", grade });
                                            }}
                                        />
                                    </div>
                                </div>
                            ) : null}

                            {(mode === "all" || mode === "angle") ? (
                                <div data-testid="angle-stage" style={{ width: 640, marginBottom: 24 }}>
                                    <CanvasNodeAnglePanel
                                        dataUrl={sampleImageNode.metadata!.content!}
                                        storageKey={sampleImageNode.metadata!.storageKey}
                                        onClose={noop}
                                        onConfirm={noop}
                                    />
                                </div>
                            ) : null}

                            {(mode === "all" || mode === "nodes") ? (
                                <div data-testid="desktop-nodes-stage" style={{ display: "flex", gap: 20 }}>
                                    <div data-testid="color-grade-node-card" style={{ width: 260, height: 320, borderRadius: 12, overflow: "hidden", border: `1px solid ${theme.node.stroke}` }}>
                                        <ColorGradeNodeContent node={gradeNodeMeta} theme={theme} />
                                    </div>
                                    <div data-testid="compare-node-card" style={{ width: 280, height: 220, borderRadius: 12, overflow: "hidden", border: `1px solid ${theme.node.stroke}` }}>
                                        <CompareNodeContent node={compareNodeData} theme={theme} />
                                    </div>
                                </div>
                            ) : null}
                        </CanvasNodeActionContext.Provider>
                    </CanvasNodeGraphContext.Provider>
                </div>
            </App>
        </ConfigProvider>
    );
}

createRoot(document.getElementById("root")!).render(<ShowcaseApp />);
