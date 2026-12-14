import { App, Dropdown, Input, Tooltip } from "antd";
import { ArchiveRestore, LoaderCircle, MoreHorizontal } from "lucide-react";
import { useEffect, useRef, useState, type ChangeEvent } from "react";

import { ProjectPreview } from "@/components/canvas/canvas-project-card";
import { LibraryCardShell } from "@/components/canvas/library-card-shell";
import { writeDraggedCanvasIds } from "@/lib/canvas/canvas-drag-move";
import { readCanvasLibraryCover } from "@/lib/canvas/canvas-library-cover";
import { localForageStorageForScope } from "@/lib/localforage-storage";
import type { CanvasLibrarySummary } from "@/services/api/workspace-data";
import { renameWorkspaceCanvasProject } from "@/services/workspace-project-repository";
import { useCanvasUiStore } from "@/stores/canvas/use-canvas-ui-store";
import { cn } from "@/lib/utils";
import { readProjectCover } from "@/lib/canvas/project-cover-storage";

type CanvasFolderCardProps = {
    project: CanvasLibrarySummary;
    folders?: Array<{ id: string; name: string }>;
    onMoveToFolder?: (folderId?: string) => void;
    onDuplicate?: () => Promise<void>;
    onDownloadMedia?: () => void | Promise<void>;
    onExport?: () => void | Promise<void>;
    onToggleArchive?: () => void | Promise<void>;
    onDelete?: () => void;
    onOpenInNewWindow?: () => void;
    onClick: () => void;
    onCoverError: (error: string) => void;
    onPrefetch?: () => void;
    opening?: boolean;
    organizeMode?: boolean;
};

/** 画布库中的文件夹封面：单一卡片表面承载预览和信息，避免相邻卡片互相侵入。 */
export function CanvasFolderCard({ project, folders = [], onMoveToFolder, onDuplicate, onDownloadMedia, onExport, onToggleArchive, onDelete, onOpenInNewWindow, onClick, onCoverError, onPrefetch, opening = false, organizeMode = false }: CanvasFolderCardProps) {
    const { message } = App.useApp();
    const selectedIds = useCanvasUiStore((state) => state.selectedProjectIds);
    const editingId = useCanvasUiStore((state) => state.editingProjectId);
    const editingTitle = useCanvasUiStore((state) => state.editingProjectTitle);
    const startEditing = useCanvasUiStore((state) => state.startEditingProject);
    const setEditingTitle = useCanvasUiStore((state) => state.setEditingProjectTitle);
    const stopEditing = useCanvasUiStore((state) => state.stopEditingProject);
    const toggleSelected = useCanvasUiStore((state) => state.toggleSelectedProjectId);
    const editing = editingId === project.id;
    const selected = selectedIds.includes(project.id);
    const isArchived = Boolean(project.archivedAt);
    const coverInputRef = useRef<HTMLInputElement>(null);
    const [coverUrl, setCoverUrl] = useState<string>();

    useEffect(() => {
        let active = true;
        const coverKey = `qisitv-project-cover:${project.id}`;
        const storage = localForageStorageForScope();
        void Promise.resolve(storage.getItem(coverKey))
            .then((indexedCover) => {
                if (indexedCover) {
                    if (active) setCoverUrl(indexedCover);
                    return;
                }
                let legacyCover: string | null = null;
                try {
                    legacyCover = readProjectCover(localStorage, project.id) ?? null;
                } catch {
                    /* private browsing */
                }
                if (legacyCover) {
                    if (active) setCoverUrl(legacyCover);
                    void Promise.resolve(storage.setItem(coverKey, legacyCover))
                        .then(() => {
                            try { localStorage.removeItem(coverKey); } catch { /* ignore */ }
                        })
                        .catch(() => { /* ignore */ });
                } else if (active) {
                    setCoverUrl(undefined);
                }
            })
            .catch(() => {
                try {
                    if (active) setCoverUrl(readProjectCover(localStorage, project.id));
                } catch {
                    /* private browsing */
                }
            });
        return () => {
            active = false;
        };
    }, [project.id]);

    const changeCover = async (event: ChangeEvent<HTMLInputElement>) => {
        const file = event.target.files?.[0];
        event.target.value = "";
        if (!file) return;
        onCoverError("");
        try {
            const dataUrl = await readCanvasLibraryCover(file);
            const coverKey = `qisitv-project-cover:${project.id}`;
            setCoverUrl(dataUrl);
            void Promise.resolve(localForageStorageForScope().setItem(coverKey, dataUrl))
                .then(() => {
                    try { localStorage.removeItem(coverKey); } catch { /* ignore */ }
                })
                .catch(() => {
                    try { localStorage.setItem(coverKey, dataUrl); } catch { /* quota */ }
                });
            message.success("项目封面已更新");
        } catch (error) {
            onCoverError(error instanceof Error ? error.message : "封面图片读取失败");
        }
    };

    const saveTitle = async () => {
        if (!editing) return;
        stopEditing();
        try {
            await renameWorkspaceCanvasProject(project.id, editingTitle);
        } catch (error) { message.error(error instanceof Error ? error.message : "重命名失败"); }
    };

    const canDrag = !editing && !opening && !isArchived;

    return (
        <LibraryCardShell
            ariaLabel={organizeMode ? `选择画布 ${project.title}` : `打开画布 ${project.title}`}
            className={cn("canvas-collection-card", selected && "is-selected", editing && "is-editing", opening && "is-opening", isArchived && "is-archived")}
            updatedAt={project.updatedAt}
            onOpen={() => {
                if (organizeMode) {
                    toggleSelected(project.id, !selected);
                    return;
                }
                onClick();
            }}
            openDisabled={editing || opening}
            draggable={canDrag}
            onDragStart={(event) => {
                if (!canDrag) {
                    event.preventDefault();
                    return;
                }
                const draggedIds = selected && selectedIds.length > 1 ? selectedIds : [project.id];
                writeDraggedCanvasIds(event.dataTransfer, draggedIds);
            }}
            onPointerEnter={onPrefetch}
            onPointerDown={onPrefetch}
            onFocusCapture={onPrefetch}
            cover={
                <div className="canvas-collection-preview-content">
                    <ProjectPreview project={{ id: project.id, nodes: project.previewNodes }} emptyVariant="libtv" />
                    {coverUrl ? <img className="canvas-collection-custom-cover" src={coverUrl} alt="" /> : null}
                    {opening ? <div className="canvas-collection-opening"><LoaderCircle className="size-5 animate-spin" /><span>正在打开</span></div> : null}
                </div>
            }
            title={editing ? (
                <Input
                    className="canvas-collection-title-input"
                    value={editingTitle}
                    onChange={(event) => setEditingTitle(event.target.value)}
                    onClick={(event) => event.stopPropagation()}
                    onBlur={saveTitle}
                    onKeyDown={(event) => {
                        if (event.key === "Enter") saveTitle();
                        if (event.key === "Escape") stopEditing();
                    }}
                    autoFocus
                />
            ) : project.title}
            actions={<>
                <span className={cn("canvas-collection-select", (selected || organizeMode) && "is-visible")} onClick={(event) => event.stopPropagation()}>
                <input
                    type="checkbox"
                    checked={selected}
                    onChange={(event) => toggleSelected(project.id, event.target.checked)}
                    aria-label={`选择 ${project.title}`}
                />
                </span>

                <div className="canvas-collection-actions" onClick={(event) => event.stopPropagation()}>
                {isArchived && onToggleArchive ? (
                    <Tooltip title="撤销归档" mouseEnterDelay={0.3} placement="top">
                        <button
                            type="button"
                            className="product-icon-button canvas-collection-restore"
                            aria-label={`撤销归档 ${project.title}`}
                            onClick={(event) => {
                                event.stopPropagation();
                                void onToggleArchive();
                            }}
                        >
                            <ArchiveRestore size={14} strokeWidth={1.85} />
                        </button>
                    </Tooltip>
                ) : null}
                <Dropdown
                    trigger={["click"]}
                    placement="bottomRight"
                    overlayClassName="project-library-menu"
                    menu={{
                        onClick: ({ domEvent }) => domEvent.stopPropagation(),
                        items: [
                            { key: "open", label: "打开", onClick: onClick },
                            ...(isArchived && onToggleArchive ? [{ key: "unarchive", label: "撤销归档", onClick: () => void onToggleArchive() }] : []),
                            ...(onOpenInNewWindow ? [{ key: "open-new-window", label: "在新窗口打开", onClick: onOpenInNewWindow }] : []),
                            { key: "rename", label: "重命名", onClick: () => startEditing(project.id, project.title) },
                            { key: "cover", label: "修改封面", onClick: () => coverInputRef.current?.click() },
                            { key: "duplicate", label: "创建副本", onClick: () => void onDuplicate?.() },
                            ...(onDownloadMedia ? [{ key: "download-media", label: "下载全部素材", onClick: () => void onDownloadMedia() }] : []),
                            ...(onExport ? [{ key: "export", label: "导出画布", onClick: () => void onExport() }] : []),
                            ...(!isArchived && (Boolean(project.folderId) || folders.some((folder) => folder.id !== project.folderId))
                                ? [{
                                    key: "move",
                                    label: project.folderId ? "移至其他项目" : "移入项目",
                                    children: [
                                        ...(project.folderId
                                            ? [{ key: "root", label: "移出项目（设为散画布）", onClick: () => onMoveToFolder?.(undefined) }]
                                            : []),
                                        ...folders
                                            .filter((folder) => folder.id !== project.folderId)
                                            .map((folder) => ({ key: folder.id, label: folder.name, onClick: () => onMoveToFolder?.(folder.id) })),
                                    ],
                                }]
                                : []),
                            ...(!isArchived && onToggleArchive ? [{ key: "archive", label: "归档画布", onClick: () => void onToggleArchive() }] : []),
                            { type: "divider" },
                            { key: "delete", danger: true, label: "删除画布", onClick: () => onDelete?.() },
                        ],
                    }}
                >
                    <button type="button" className="product-icon-button canvas-collection-more" aria-label={`${project.title} 画布操作`} title="更多操作" onClick={(event) => event.stopPropagation()}>
                        <MoreHorizontal />
                    </button>
                </Dropdown>
                </div>
                <input ref={coverInputRef} type="file" accept="image/*" className="hidden" onChange={changeCover} />
            </>}
        />
    );
}
