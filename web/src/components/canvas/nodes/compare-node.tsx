import { useRef, useState } from "react";
import { Columns2, RotateCcw } from "lucide-react";

import { useUpstreamNodes } from "@/components/canvas/canvas-node-graph-context";
import { useNodeResourceUrl } from "@/components/canvas/use-node-resource-url";
import { getNodeResourceKind } from "@/lib/canvas/node-registry";
import type { CanvasTheme } from "@/lib/canvas-theme";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

type CompareNodeContentProps = {
    node: CanvasNodeData;
    theme: CanvasTheme;
};

const EMPTY_IMAGE_NODE: CanvasNodeData = {
    id: "__compare-empty__",
    type: CanvasNodeType.Image,
    title: "",
    position: { x: 0, y: 0 },
    width: 1,
    height: 1,
    metadata: {},
};

/**
 * A/B 对比节点：吃两个图片上游，中间一根滑杆左右拖动对比。
 *
 * 分割位置只存组件内 state，不落 metadata——它是「看的时候临时挪一下」，
 * 不是画布内容；CanvasNodeContentProps 也只给了 onContentChange(content)，
 * 为它另开一条写元数据的通道不值得。
 */
export function CompareNodeContent({ node, theme }: CompareNodeContentProps) {
    const upstream = useUpstreamNodes(node.id);
    const images = upstream.filter((item) => getNodeResourceKind(item) === "image" && (item.metadata?.content || item.metadata?.storageKey));
    const [split, setSplit] = useState(50);
    const hostRef = useRef<HTMLDivElement | null>(null);
    const draggingRef = useRef(false);

    const beforeNode = images[0];
    const afterNode = images[1];
    const { url: before, loading: beforeLoading, error: beforeError, fail: beforeFail, retry: retryBefore } = useNodeResourceUrl(beforeNode || EMPTY_IMAGE_NODE, Boolean(beforeNode), 1024);
    const { url: after, loading: afterLoading, error: afterError, fail: afterFail, retry: retryAfter } = useNodeResourceUrl(afterNode || EMPTY_IMAGE_NODE, Boolean(afterNode), 1024);

    if (!beforeNode || !afterNode) {
        return (
            <div className="flex h-full w-full flex-col items-center justify-center gap-2 px-4 text-center" style={{ color: theme.node.muted }}>
                <Columns2 className="size-5 opacity-60" />
                <span style={{ fontSize: "var(--fs-label)" }}>{images.length === 1 ? "再连一张图片即可对比" : "连接两张图片进行对比"}</span>
            </div>
        );
    }

    if (beforeError || afterError) {
        return (
            <div className="flex h-full w-full flex-col items-center justify-center gap-2 px-4 text-center" style={{ color: theme.node.muted }}>
                <span style={{ fontSize: "var(--fs-label)" }}>对比预览加载失败</span>
                <button
                    type="button"
                    className="inline-flex items-center gap-1 rounded-[var(--r-sm)] border px-2 py-0.5 text-[var(--fs-label)] transition hover:opacity-85"
                    style={{ borderColor: theme.node.stroke, color: theme.node.text }}
                    onMouseDown={(event) => event.stopPropagation()}
                    onClick={() => {
                        if (beforeError) retryBefore();
                        if (afterError) retryAfter();
                    }}
                >
                    <RotateCcw className="size-3" />重试
                </button>
            </div>
        );
    }

    if (beforeLoading || afterLoading || !before || !after) {
        return (
            <div className="flex h-full w-full flex-col items-center justify-center gap-2 px-4 text-center" style={{ color: theme.node.muted }}>
                <Columns2 className="size-5 opacity-60" />
                <span style={{ fontSize: "var(--fs-label)" }}>对比预览加载中…</span>
            </div>
        );
    }

    const moveTo = (clientX: number) => {
        const rect = hostRef.current?.getBoundingClientRect();
        if (!rect?.width) return;
        setSplit(Math.max(0, Math.min(100, ((clientX - rect.left) / rect.width) * 100)));
    };

    return (
        <div
            ref={hostRef}
            className="relative h-full w-full select-none overflow-hidden"
            data-canvas-no-zoom
            style={{ background: theme.node.fill, cursor: "ew-resize" }}
            onMouseDown={(event) => event.stopPropagation()}
            onPointerDown={(event) => {
                draggingRef.current = true;
                event.currentTarget.setPointerCapture(event.pointerId);
                moveTo(event.clientX);
            }}
            onPointerMove={(event) => { if (draggingRef.current) moveTo(event.clientX); }}
            onPointerUp={(event) => {
                draggingRef.current = false;
                if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
            }}
        >
            <img src={after} alt="B" className="absolute inset-0 h-full w-full object-contain" draggable={false} onError={afterFail} />
            {/* 上层按分割位置裁切，露出下层的 B */}
            <img src={before} alt="A" className="absolute inset-0 h-full w-full object-contain" draggable={false} onError={beforeFail} style={{ clipPath: `inset(0 ${100 - split}% 0 0)` }} />
            <div className="pointer-events-none absolute inset-y-0 w-px bg-white/90 shadow-[0_0_0_1px_rgba(0,0,0,.35)]" style={{ left: `${split}%` }}>
                <span className="absolute left-1/2 top-1/2 grid size-6 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full border border-white/80 bg-black/65 text-white shadow-md backdrop-blur-sm">
                    <Columns2 className="size-3" />
                </span>
            </div>
            <span className="pointer-events-none absolute left-2 top-2 rounded-[var(--r-sm)] bg-black/55 px-1.5 py-0.5 text-white backdrop-blur-sm" style={{ fontSize: "var(--fs-label)" }}>A</span>
            <span className="pointer-events-none absolute right-2 top-2 rounded-[var(--r-sm)] bg-black/55 px-1.5 py-0.5 text-white backdrop-blur-sm" style={{ fontSize: "var(--fs-label)" }}>B</span>
        </div>
    );
}
