import { useMemo, useState, type DragEvent, type MouseEvent } from "react";
import {
    AtSign,
    AudioLines,
    ChevronDown,
    ChevronRight,
    FileText,
    Folder,
    Image as ImageIcon,
    Layers,
    PanelLeftClose,
    Pencil,
    Search,
    Video,
    X,
} from "lucide-react";

import { CachedResourceImage } from "@/components/cached-resource-image";
import { canvasNodeVideoPreviewStorageKey, canvasNodeVideoPreviewUrl } from "@/lib/canvas/canvas-media-preview";
import { CANVAS_OUTLINE_NODE_DND_TYPE, encodeCanvasNodeDragPayload } from "@/lib/canvas/canvas-node-dnd";
import { buildCanvasNodeOutlineGroups, type CanvasOutlineGroupMode, type CanvasOutlineItem } from "@/lib/canvas/canvas-node-outline";
import { ownedResourceStorageKey } from "@/services/api/resources";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";
import "./canvas-node-outline-panel.css";

type Props = {
    nodes: CanvasNodeData[];
    selectedNodeIds: Set<string>;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    onLocateNode: (nodeId: string, options?: { multi?: boolean }) => void;
    onReferenceNode?: (nodeIds: string[]) => void;
    canReference?: boolean;
};

function OutlineThumb({ node }: { node: CanvasNodeData }) {
    const isDirectImage = node.type === CanvasNodeType.Image || node.type === CanvasNodeType.Panorama || node.type === CanvasNodeType.ColorGrade || node.type === CanvasNodeType.Upscale;
    const mediaSource = node.type === CanvasNodeType.Video
        ? canvasNodeVideoPreviewUrl(node)
        : node.metadata?.drawingPreviewUrl
            || node.metadata?.characterCoverUrl
            || node.metadata?.folder?.themeCover
            || (isDirectImage ? node.metadata?.content : undefined);
    const storageKey = node.type === CanvasNodeType.Video
        ? canvasNodeVideoPreviewStorageKey(node)
        : isDirectImage && mediaSource === node.metadata?.content
            ? ownedResourceStorageKey(node.metadata?.storageKey, mediaSource)
            : ownedResourceStorageKey(undefined, mediaSource);

    const icon = (
        <span aria-hidden="true" className="canvas-outline-thumb">
            {node.type === CanvasNodeType.Video ? <Video size={13} />
                : isDirectImage ? <ImageIcon size={13} />
                    : node.type === CanvasNodeType.Audio ? <AudioLines size={13} />
                        : node.type === CanvasNodeType.Frame || node.type === CanvasNodeType.Workflow ? <Folder size={13} />
                            : node.type === CanvasNodeType.Drawing ? <Pencil size={13} />
                                : <FileText size={13} />}
        </span>
    );

    if (mediaSource || storageKey) {
        return (
            <CachedResourceImage
                storageKey={storageKey || undefined}
                src={mediaSource}
                alt=""
                width={34}
                height={26}
                loading="lazy"
                decoding="async"
                className="canvas-outline-thumb"
                fallback={icon}
                loadingFallback={icon}
            />
        );
    }
    return icon;
}

export function CanvasNodeOutlinePanel({
    nodes,
    selectedNodeIds,
    open,
    onOpenChange,
    onLocateNode,
    onReferenceNode,
    canReference = false,
}: Props) {
    const [mode, setMode] = useState<CanvasOutlineGroupMode>("group");
    const [query, setQuery] = useState("");
    const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});

    const groups = useMemo(
        () => buildCanvasNodeOutlineGroups(nodes, { mode, query }),
        [mode, nodes, query],
    );

    const toggleGroup = (groupId: string) => {
        setCollapsedGroups((current) => ({ ...current, [groupId]: !current[groupId] }));
    };

    const startNodeDrag = (event: DragEvent, nodeIds: string[]) => {
        event.dataTransfer.effectAllowed = "copy";
        event.dataTransfer.setData(CANVAS_OUTLINE_NODE_DND_TYPE, encodeCanvasNodeDragPayload(nodeIds));
    };

    const handleItemClick = (event: MouseEvent, item: CanvasOutlineItem) => {
        const multi = event.metaKey || event.ctrlKey;
        onLocateNode(item.node.id, { multi });
    };

    if (!open) {
        return (
            <button
                type="button"
                className="canvas-outline-trigger"
                data-canvas-no-zoom="true"
                aria-label="展开节点大纲"
                aria-expanded={false}
                onClick={() => onOpenChange(true)}
            >
                <Layers size={15} aria-hidden="true" />
                <span>大纲</span>
                {nodes.length > 0 ? <span className="canvas-outline-trigger-count">{nodes.length}</span> : null}
            </button>
        );
    }

    return (
        <aside
            className="canvas-outline-panel"
            aria-label="画布节点大纲"
            data-canvas-no-zoom="true"
            data-canvas-wheel-scroll="true"
            onWheel={(event) => event.stopPropagation()}
        >
            <div className="canvas-outline-head">
                <span className="canvas-outline-title">
                    <Layers size={14} aria-hidden="true" />
                    <span>节点大纲</span>
                    <span className="canvas-outline-trigger-count">{nodes.length}</span>
                </span>
                <div className="canvas-outline-head-actions">
                    <button
                        type="button"
                        className="canvas-outline-mode-btn"
                        aria-pressed={mode === "group"}
                        onClick={() => setMode("group")}
                    >
                        分组
                    </button>
                    <button
                        type="button"
                        className="canvas-outline-mode-btn"
                        aria-pressed={mode === "type"}
                        onClick={() => setMode("type")}
                    >
                        类型
                    </button>
                    <button
                        type="button"
                        className="canvas-outline-close-btn"
                        aria-label="收起节点大纲"
                        onClick={() => onOpenChange(false)}
                    >
                        <PanelLeftClose size={14} aria-hidden="true" />
                    </button>
                </div>
            </div>

            <div className="canvas-outline-search">
                <label className="canvas-outline-search-field">
                    <Search size={13} aria-hidden="true" />
                    <input
                        type="text"
                        className="canvas-outline-search-input"
                        value={query}
                        onChange={(event) => setQuery(event.target.value)}
                        placeholder="筛选节点名称或分镜…"
                        aria-label="筛选节点"
                    />
                    {query ? (
                        <button
                            type="button"
                            className="canvas-outline-close-btn"
                            aria-label="清空筛选"
                            onClick={() => setQuery("")}
                        >
                            <X size={12} aria-hidden="true" />
                        </button>
                    ) : null}
                </label>
            </div>

            <div className="canvas-outline-list thin-scrollbar">
                {!groups.length ? (
                    <div className="canvas-outline-empty">
                        {query.trim() ? "没有匹配的画布节点" : "画布还没有节点"}
                    </div>
                ) : groups.map((group) => {
                    const collapsed = Boolean(collapsedGroups[group.id]) && !query.trim();
                    return (
                        <section key={group.id} aria-label={group.label}>
                            <div className="flex items-center gap-1">
                                <button
                                    type="button"
                                    className="canvas-outline-group-head"
                                    aria-expanded={!collapsed}
                                    onClick={() => toggleGroup(group.id)}
                                >
                                    {collapsed ? <ChevronRight size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />}
                                    <span className="canvas-outline-group-label" title={group.label}>{group.label}</span>
                                    <span className="canvas-outline-group-count">{group.totalCount}</span>
                                </button>
                                {group.frameNode ? (
                                    <button
                                        type="button"
                                        className="canvas-outline-close-btn"
                                        aria-label={`定位分组 ${group.label}`}
                                        title="定位到画框"
                                        onClick={() => onLocateNode(group.frameNode!.id)}
                                    >
                                        <Folder size={12} aria-hidden="true" />
                                    </button>
                                ) : null}
                            </div>

                            {!collapsed ? (
                                <div className="canvas-outline-items">
                                    {group.items.map((item) => {
                                        const selected = selectedNodeIds.has(item.node.id);
                                        const batchSuffix = item.batchChildren.length ? ` · ${item.batchChildren.length + 1} 版` : "";
                                        return (
                                            <div
                                                key={item.node.id}
                                                className="canvas-outline-row"
                                                data-depth={item.depth}
                                                data-selected={selected ? "true" : undefined}
                                                data-outline-node-id={item.node.id}
                                                draggable={canReference}
                                                onDragStart={(event) => startNodeDrag(event, [item.node.id])}
                                            >
                                                <button
                                                    type="button"
                                                    className="canvas-outline-row-main"
                                                    onClick={(event) => handleItemClick(event, item)}
                                                    title={canReference ? `${item.title}（可拖拽到助手对话）` : item.title}
                                                >
                                                    <OutlineThumb node={item.node} />
                                                    <span className="canvas-outline-row-copy">
                                                        <span className="canvas-outline-row-title">{item.title}</span>
                                                        <span className="canvas-outline-row-sub">{item.subtitle}{batchSuffix}</span>
                                                    </span>
                                                </button>
                                                {canReference && onReferenceNode ? (
                                                    <button
                                                        type="button"
                                                        className="canvas-outline-row-ref"
                                                        aria-label={`引用 ${item.title} 到助手`}
                                                        title="引用到助手对话"
                                                        onClick={(event) => {
                                                            event.stopPropagation();
                                                            onReferenceNode([item.node.id]);
                                                        }}
                                                    >
                                                        <AtSign size={13} aria-hidden="true" />
                                                    </button>
                                                ) : null}
                                            </div>
                                        );
                                    })}
                                </div>
                            ) : null}
                        </section>
                    );
                })}
            </div>
        </aside>
    );
}
