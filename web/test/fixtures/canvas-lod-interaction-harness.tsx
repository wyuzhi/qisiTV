import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { InfiniteCanvas } from "../../src/components/canvas/infinite-canvas";
import { CanvasLodLayer } from "../../src/components/canvas/canvas-lod-layer";
import { CanvasNodeContent } from "../../src/components/canvas/canvas-node-content";
import { canvasThemes } from "../../src/lib/canvas-theme";
import { CanvasNodeType, type CanvasNodeData } from "../../src/types/canvas";
import { getCanvasLodThumbnail } from "../../src/lib/canvas/canvas-lod-thumbnails";

const node: CanvasNodeData = { id: "image", type: CanvasNodeType.Image, title: "Image", position: { x: 400, y: 400 }, width: 400, height: 400, metadata: { content: "" } };
const upscaleNode: CanvasNodeData = { ...node, id: "upscale", type: CanvasNodeType.Upscale, title: "画质提升", position: { x: 880, y: 400 }, width: 720, height: 405 };
const overviewNodes: CanvasNodeData[] = [
    node,
    upscaleNode,
    { ...node, id: "video", type: CanvasNodeType.Video, title: "Video", position: { x: 1680, y: 400 } },
    { ...node, id: "brief", type: CanvasNodeType.Text, title: "制作简报", position: { x: 400, y: 920 }, metadata: { content: "交付说明" } },
    { ...node, id: "script", type: CanvasNodeType.Script, title: "分镜脚本", position: { x: 880, y: 920 }, width: 720, height: 405 },
    { ...node, id: "audio", type: CanvasNodeType.Audio, title: "最终混音", position: { x: 1680, y: 920 }, height: 120, metadata: { storageKey: "resource:audio" } },
];
const noop = () => {};

function Harness() {
    const containerRef = useRef<HTMLDivElement>(null);
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const [viewport, setViewport] = useState({ x: 0, y: 0, k: .25 });
    const [selected, setSelected] = useState(false);
    const [readOnly, setReadOnly] = useState(false);
    const [hoveredId, setHoveredId] = useState<string | null>(null);
    const counters = useRef({ presses: 0, opens: 0 });
    const select = () => { counters.current.presses++; setSelected(true); };
    const open = () => { counters.current.opens++; };
    Object.assign(window, {
        lodProbe: () => ({ ...counters.current, viewport, selected }),
        setLodReadOnly: setReadOnly,
    });
    useEffect(() => {
        Object.assign(window, { lodHarnessReady: true, lodReadOnlyReady: readOnly });
    }, [readOnly]);
    return <InfiniteCanvas interactive={!readOnly} boxSelectEnabled containerRef={containerRef} viewport={viewport} onViewportChange={setViewport}
        graphicsLayer={<CanvasLodLayer {...{ interactive: !readOnly }} containerRef={containerRef} active viewport={viewport} nodes={overviewNodes} nodeStackOrder={[]} selectedNodeIds={new Set(selected ? [node.id] : [])} theme={canvasThemes.light}
            onNodePointerDown={select} onNodeContextMenu={noop} onNodeDoubleClick={open} onHoverNodeChange={setHoveredId} />}>
        {selected && <div data-node-id={node.id} data-canvas-node-type={node.type} style={{ position: "absolute", left: 400, top: 400, width: 400, height: 400, background: "#f00" }} onMouseDown={select} onDoubleClick={open} />}
        {hoveredId === upscaleNode.id && (
            <div data-node-id={upscaleNode.id} data-canvas-node-type={upscaleNode.type}
                style={{ position: "absolute", left: upscaleNode.position.x, top: upscaleNode.position.y, width: upscaleNode.width, height: upscaleNode.height }}>
                <CanvasNodeContent node={upscaleNode} theme={canvasThemes.light} scale={viewport.k}
                    isEditingContent={false} textareaRef={textareaRef} isBatchRoot={false} batchCount={0}
                    batchExpanded={false} batchOpening={false} batchRecovering={false} mentionReferences={[]}
                    onContentChange={noop} onStopEditing={noop} />
            </div>
        )}
    </InfiniteCanvas>;
}

Object.assign(window, { async lodRetryProbe() {
    const decode = HTMLImageElement.prototype.decode;
    let attempts = 0;
    HTMLImageElement.prototype.decode = function () {
        if (++attempts === 1) return Promise.reject(new Error("transient decode"));
        return decode.call(this);
    };
    try {
        const image = { ...node, id: "retry", metadata: { content: "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="red"/></svg>') } };
        await new Promise<void>(resolve => getCanvasLodThumbnail(image, resolve));
        const failed = getCanvasLodThumbnail(image, noop);
        await new Promise(resolve => setTimeout(resolve, 1100));
        const next = getCanvasLodThumbnail(image, noop);
        if (next === null) await new Promise<void>(resolve => getCanvasLodThumbnail(image, resolve));
        return { failed, ready: typeof getCanvasLodThumbnail(image, noop) === "object" && getCanvasLodThumbnail(image, noop) !== null, attempts };
    } finally { HTMLImageElement.prototype.decode = decode; }
} });

createRoot(document.getElementById("root")!).render(<Harness />);
