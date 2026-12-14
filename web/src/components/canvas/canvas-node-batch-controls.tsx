import type { ReactNode } from "react";
import { ChevronRight, Copy, Download, Maximize2, RefreshCw, ScanSearch, Star, Trash2 } from "lucide-react";

import type { canvasThemes } from "@/lib/canvas-theme";
import type { CanvasNodeData } from "@/types/canvas";

type CanvasTheme = (typeof canvasThemes)[keyof typeof canvasThemes];

export function BatchToggleBadge({
    count,
    expanded,
    theme,
    onToggle,
}: {
    count: number;
    expanded: boolean;
    theme: CanvasTheme;
    onToggle: () => void;
}) {
    return (
        <button
            type="button"
            className="canvas-node-tool-button inline-flex h-7 shrink-0 items-center gap-1 rounded-md border px-2 text-[var(--fs-tiny)] font-semibold backdrop-blur-md"
            style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.node.text }}
            aria-expanded={expanded}
            aria-label={expanded ? "收起图片组" : "展开图片组"}
            onClick={(event) => {
                event.stopPropagation();
                onToggle();
            }}
            onMouseDown={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
        >
            <span className="leading-none" style={{ color: theme.accent.primary }}>{count}</span>
            <ChevronRight className={`size-3 opacity-55 transition-transform ${expanded ? "rotate-90" : ""}`} />
        </button>
    );
}

export function BatchPrimaryBadge({
    visible,
    selected,
    theme,
    onSelect,
}: {
    visible: boolean;
    selected: boolean;
    theme: CanvasTheme;
    onSelect: () => void;
}) {
    return (
        <button
            type="button"
            className={`canvas-node-tool-button inline-flex h-7 shrink-0 items-center gap-1 rounded-md border px-2 text-[var(--fs-tiny)] font-medium backdrop-blur-md transition-opacity ${visible ? "opacity-100" : "pointer-events-none opacity-0"}`}
            style={{
                background: theme.toolbar.panel,
                borderColor: selected ? theme.accent.primary : theme.toolbar.border,
                color: selected ? theme.accent.primary : theme.node.text,
            }}
            aria-label={selected ? "当前主图" : "设置为主图"}
            aria-pressed={selected}
            onClick={(event) => {
                event.stopPropagation();
                onSelect();
            }}
            onMouseDown={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
        >
            <Star className={`size-3 ${selected ? "fill-current" : ""}`} style={{ color: theme.accent.primary }} />
            {selected ? "当前主图" : "主图"}
        </button>
    );
}

export function BatchChildActionButton({
    theme,
    label,
    icon,
    onClick,
    danger = false,
}: {
    theme: CanvasTheme;
    label: string;
    icon: ReactNode;
    onClick: () => void;
    danger?: boolean;
}) {
    return (
        <button
            type="button"
            data-canvas-no-zoom
            className="canvas-node-inline-action grid size-8 place-items-center rounded-[var(--r-sm)] p-0 backdrop-blur-xl transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
            style={{ color: danger ? theme.accent.danger : theme.node.text, outlineColor: theme.accent.primary }}
            title={label}
            aria-label={label}
            onClick={(event) => {
                event.stopPropagation();
                onClick();
            }}
            onMouseDown={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
        >
            {icon}
        </button>
    );
}

export function BatchChildActionBar({
    data,
    theme,
    readOnly,
    hasImageContent,
    hasImageMedia,
    batchPrimary,
    canReload,
    batchRegenerateVisible,
    onViewImage,
    onDownload,
    onDuplicate,
    onSetBatchPrimary,
    onReloadResource,
    onRetry,
    onOpenTaskDetails,
    onDelete,
}: {
    data: CanvasNodeData;
    theme: CanvasTheme;
    readOnly: boolean;
    hasImageContent: boolean;
    hasImageMedia: boolean;
    batchPrimary: boolean;
    canReload: boolean;
    batchRegenerateVisible: boolean;
    onViewImage?: (node: CanvasNodeData) => void;
    onDownload?: (node: CanvasNodeData) => void;
    onDuplicate?: (node: CanvasNodeData) => void;
    onSetBatchPrimary?: (node: CanvasNodeData) => void;
    onReloadResource?: (node: CanvasNodeData) => void;
    onRetry?: (node: CanvasNodeData) => void;
    onOpenTaskDetails?: (node: CanvasNodeData) => void;
    onDelete?: (node: CanvasNodeData) => void;
}) {
    const isError = data.metadata?.status === "error";
    const showPreview = hasImageMedia && Boolean(onViewImage);
    const showWritableMedia = !readOnly && hasImageContent;
    const showErrorActions = !readOnly && isError;
    if (!showPreview && !showWritableMedia && !showErrorActions) return null;

    return (
        <div
            className="absolute inset-x-0 bottom-2 z-[var(--node-z-overlay)] flex justify-center"
            onMouseDown={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
        >
            <div className="flex items-center gap-0.5 rounded-[var(--r-md)] border px-1 py-1 backdrop-blur-xl" style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border }}>
                {showPreview ? <BatchChildActionButton theme={theme} label="放大预览" icon={<Maximize2 className="size-3.5" />} onClick={() => onViewImage?.(data)} /> : null}
                {showWritableMedia ? <BatchChildActionButton theme={theme} label="下载图片" icon={<Download className="size-3.5" />} onClick={() => onDownload?.(data)} /> : null}
                {showWritableMedia ? <BatchChildActionButton theme={theme} label="创建副本" icon={<Copy className="size-3.5" />} onClick={() => onDuplicate?.(data)} /> : null}
                {showWritableMedia ? (
                    <BatchChildActionButton theme={theme} label={batchPrimary ? "当前主图" : "设为主图"} icon={<Star className={`size-3.5 ${batchPrimary ? "fill-current" : ""}`} style={{ color: theme.accent.primary }} />} onClick={() => onSetBatchPrimary?.(data)} />
                ) : null}
                {!readOnly && canReload ? <BatchChildActionButton theme={theme} label="继续取回" icon={<Download className="size-3.5" />} onClick={() => onReloadResource?.(data)} /> : null}
                {!readOnly && batchRegenerateVisible ? <BatchChildActionButton theme={theme} label="重新生成" icon={<RefreshCw className="size-3.5" />} onClick={() => onRetry?.(data)} /> : null}
                {showErrorActions && data.metadata?.taskId && onOpenTaskDetails ? <BatchChildActionButton theme={theme} label="查看原任务" icon={<ScanSearch className="size-3.5" />} onClick={() => onOpenTaskDetails(data)} /> : null}
                {showErrorActions ? <BatchChildActionButton theme={theme} label="删除" icon={<Trash2 className="size-3.5" />} danger onClick={() => onDelete?.(data)} /> : null}
            </div>
        </div>
    );
}

export function BatchRootActionBar({
    data,
    theme,
    readOnly,
    hasImageContent,
    hasImageMedia,
    onViewImage,
    onDownload,
}: {
    data: CanvasNodeData;
    theme: CanvasTheme;
    readOnly: boolean;
    hasImageContent: boolean;
    hasImageMedia: boolean;
    onViewImage?: (node: CanvasNodeData) => void;
    onDownload?: (node: CanvasNodeData) => void;
}) {
    const showPreview = hasImageMedia && Boolean(onViewImage);
    const showDownload = !readOnly && hasImageContent;
    if (!showPreview && !showDownload) return null;

    return (
        <div
            className="absolute bottom-2 right-2 z-[var(--node-z-overlay)] flex items-center gap-1"
            onMouseDown={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
        >
            {showPreview ? <BatchChildActionButton theme={theme} label="放大预览" icon={<Maximize2 className="size-3.5" />} onClick={() => onViewImage?.(data)} /> : null}
            {showDownload ? <BatchChildActionButton theme={theme} label="下载主图" icon={<Download className="size-3.5" />} onClick={() => onDownload?.(data)} /> : null}
        </div>
    );
}
