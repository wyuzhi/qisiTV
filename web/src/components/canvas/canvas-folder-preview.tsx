import React, { useEffect, useMemo, useState } from "react";
import { FileAudio, FileText, Pencil, Plus, SlidersHorizontal, Sparkles, Video } from "lucide-react";

import { CachedResourceImage } from "@/components/cached-resource-image";
import { resolveCanvasFolderThemeCover } from "@/lib/canvas/canvas-folder-theme";
import { canvasNodeVideoPreviewStorageKey, canvasNodeVideoPreviewUrl } from "@/lib/canvas/canvas-media-preview";
import type { CanvasNodeData } from "@/types/canvas";
import { CanvasNodeType } from "@/types/canvas";

export const CanvasFolderPreview = React.memo(function CanvasFolderPreview({
    data,
    childNodes,
    active,
    isDropTarget,
    readOnly,
    canOpen = !readOnly,
    onToggleCollapsed,
    onTitleChange,
}: {
    data: CanvasNodeData;
    childNodes: CanvasNodeData[];
    active: boolean;
    isDropTarget: boolean;
    readOnly: boolean;
    canOpen?: boolean;
    onToggleCollapsed: (nodeId: string) => void;
    onTitleChange: (nodeId: string, title: string) => void;
}) {
    const [editing, setEditing] = useState(false);
    const [title, setTitle] = useState(data.title);
    const previewNodes = useMemo(
        () => childNodes.filter(canPreviewFolderNode).slice(-3),
        [childNodes],
    );
    const themeCover = resolveCanvasFolderThemeCover(data.metadata?.folder?.theme, data.metadata?.folder?.themeCover);

    useEffect(() => setTitle(data.title), [data.title]);

    const commitTitle = () => {
        const next = title.trim() || "未命名文件夹";
        setTitle(next);
        setEditing(false);
        onTitleChange(data.id, next);
    };

    return (
        <div className={`canvas-folder-preview canvas-folder-preview-glass${active ? " is-active" : ""}${isDropTarget ? " is-drop-target" : ""}`}>
            <div className="canvas-folder-back" aria-hidden>
                <FolderThemeMedia source={themeCover} />
            </div>

            <div className="canvas-folder-preview-stack" aria-hidden>
                {(previewNodes.length ? previewNodes : [undefined, undefined]).map((node, index) => (
                    <div key={node?.id || `folder-placeholder-${index}`} className={`canvas-folder-preview-card canvas-folder-preview-card-${index + 1}`}>
                        <FolderNodeMedia node={node} />
                    </div>
                ))}
            </div>

            <div className="canvas-folder-front">
                <div className="canvas-folder-front-media" aria-hidden>
                    <FolderThemeMedia source={themeCover} />
                </div>
                <div className="canvas-folder-front-tint" aria-hidden />

                <div className="canvas-folder-copy">
                    {editing ? (
                        <input
                            autoFocus
                            className="canvas-folder-title-input"
                            value={title}
                            onChange={(event) => setTitle(event.target.value)}
                            onBlur={commitTitle}
                            onMouseDown={(event) => event.stopPropagation()}
                            onKeyDown={(event) => {
                                if (event.key === "Enter") commitTitle();
                                if (event.key === "Escape") {
                                    setTitle(data.title);
                                    setEditing(false);
                                }
                            }}
                        />
                    ) : (
                        <button
                            type="button"
                            className="canvas-folder-title"
                            title={readOnly ? data.title : `${data.title} · 点击重命名`}
                            onClick={(event) => {
                                event.stopPropagation();
                                if (!readOnly) setEditing(true);
                            }}
                            onDoubleClick={(event) => {
                                event.stopPropagation();
                                if (!readOnly) setEditing(true);
                            }}
                        >
                            <span>{data.title}</span>
                            {!readOnly ? <Pencil aria-hidden /> : null}
                        </button>
                    )}
                    <span className="canvas-folder-meta">{`${childNodes.length} 项内容`}</span>
                </div>

                {canOpen ? (
                    <button
                        type="button"
                        className="canvas-folder-action canvas-folder-add"
                        aria-label={readOnly ? "打开素材文件夹" : "打开文件夹"}
                        title={readOnly ? "打开素材文件夹" : "打开文件夹"}
                        onMouseDown={(event) => event.stopPropagation()}
                        onClick={(event) => {
                            event.stopPropagation();
                            onToggleCollapsed(data.id);
                        }}
                    >
                        <Plus />
                    </button>
                ) : readOnly && childNodes.length > 0 ? (
                    <span className="canvas-folder-count">{childNodes.length}</span>
                ) : null}
            </div>
        </div>
    );
});

function canPreviewFolderNode(node: CanvasNodeData) {
    return node.type !== CanvasNodeType.Frame;
}

function FolderThemeMedia({ source }: { source: string }) {
    return <CachedResourceImage src={source} alt="" loading="eager" decoding="async" draggable={false} />;
}

function FolderNodeMedia({ node }: { node?: CanvasNodeData }) {
    if (node?.type === CanvasNodeType.Image && (node.metadata?.content || node.metadata?.previewContent || node.metadata?.storageKey)) {
        return <CachedResourceImage storageKey={node.metadata?.storageKey} src={node.metadata?.content || node.metadata?.previewContent} alt="" loading="lazy" decoding="async" draggable={false} fallback={<FileText className="canvas-folder-file-icon" />} loadingFallback={<span className="canvas-folder-file-sheet" />} />;
    }
    const videoPreview = node ? canvasNodeVideoPreviewUrl(node) : "";
    const videoPreviewKey = node ? canvasNodeVideoPreviewStorageKey(node) : "";
    if (videoPreview || videoPreviewKey) {
        return <CachedResourceImage storageKey={videoPreviewKey || undefined} src={videoPreview} alt="" loading="lazy" decoding="async" draggable={false} fallback={<Video className="canvas-folder-file-icon" />} loadingFallback={<Video className="canvas-folder-file-icon" />} />;
    }
    if (node?.type === CanvasNodeType.Drawing && (node.metadata?.drawingPreviewUrl || node.metadata?.content || node.metadata?.storageKey)) {
        return <CachedResourceImage storageKey={node.metadata?.storageKey} src={node.metadata?.drawingPreviewUrl || node.metadata?.content} alt="" loading="lazy" decoding="async" draggable={false} fallback={<FileText className="canvas-folder-file-icon" />} loadingFallback={<span className="canvas-folder-file-sheet" />} />;
    }
    if (node?.type === CanvasNodeType.Video) return <Video className="canvas-folder-file-icon" />;
    if (node?.type === CanvasNodeType.Audio) return <FileAudio className="canvas-folder-file-icon" />;
    if (node?.type === CanvasNodeType.Skill) return <Sparkles className="canvas-folder-file-icon" />;
    if (node?.type === CanvasNodeType.Config) return <SlidersHorizontal className="canvas-folder-file-icon" />;
    if (node?.type === CanvasNodeType.Text || node?.type === CanvasNodeType.Script) {
        return <span className="canvas-folder-text-preview">{node.metadata?.content || node.title}</span>;
    }
    if (node) return <FileText className="canvas-folder-file-icon" />;
    return <span className="canvas-folder-file-sheet" />;
}
