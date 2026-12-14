import { Dropdown, Tooltip, type MenuProps } from "antd";
import {
    Archive,
    ArrowUpRight,
    Check,
    Copy,
    Download,
    ExternalLink,
    FolderInput,
    FolderMinus,
    FolderPlus,
    ImageDown,
    MessageSquare,
    MoreVertical,
    Pencil,
    Trash2,
} from "lucide-react";

import { writeDraggedCanvasIds } from "@/lib/canvas/canvas-drag-move";
import { resolveCanvasProjectDisplayTitle } from "@/lib/canvas/canvas-workspace-project";
import type { CanvasFolder, CanvasProject } from "@/stores/canvas/use-canvas-store";
import type { WorkspaceProjectActivity } from "@/stores/use-workspace-multi-project-store";

export type WorkspaceProjectRowProps = {
    project: CanvasProject;
    allProjects: readonly CanvasProject[];
    folders: readonly CanvasFolder[];
    activity?: WorkspaceProjectActivity;
    isCurrent: boolean;
    indented?: boolean;
    projectBadge?: string;
    onCanvasRoute: boolean;
    isMenuOpen: boolean;
    isEditing: boolean;
    editingTitle: string;
    isArchiving: boolean;
    isBusy: boolean;
    onOpenMenuChange: (open: boolean) => void;
    onEditingTitleChange: (value: string) => void;
    onStartRename: () => void;
    onCommitRename: () => void;
    onCancelRename: () => void;
    onOpen: (targetCanvasId: string, destination?: "default" | "canvas" | "studio") => void;
    onOpenInNewWindow: (targetCanvasId: string, title: string) => void;
    onDuplicate: () => void;
    onDownloadMedia: () => void;
    onExport: () => void;
    onArchive: () => void;
    onDelete: () => void;
    onMoveToFolder: (folderId?: string) => void;
    onCreateFolderAndMove: () => void;
};

export function WorkspaceProjectRow({
    project,
    allProjects,
    folders,
    activity,
    isCurrent,
    indented = false,
    projectBadge,
    onCanvasRoute,
    isMenuOpen,
    isEditing,
    editingTitle,
    isArchiving,
    isBusy,
    onOpenMenuChange,
    onEditingTitleChange,
    onStartRename,
    onCommitRename,
    onCancelRename,
    onOpen,
    onOpenInNewWindow,
    onDuplicate,
    onDownloadMedia,
    onExport,
    onArchive,
    onDelete,
    onMoveToFolder,
    onCreateFolderAndMove,
}: WorkspaceProjectRowProps) {
    const dotPhase = activity?.phase ?? "idle";
    const hasLiveState = dotPhase !== "idle";
    const isLive = Boolean(activity?.isLive);
    const subtitle = activity?.subtitle ?? "";
    const targetCanvasId = activity?.targetCanvasId ?? project.id;
    const label = resolveCanvasProjectDisplayTitle(project, allProjects);
    const inProject = Boolean(project.folderId && folders.some((folder) => folder.id === project.folderId));
    const unitNoun = "画布";

    const moveMenuChildren: NonNullable<MenuProps["items"]> = [
        ...folders.map((folder) => ({
            key: `move:${folder.id}`,
            label: (
                <span className="workspace-group-menu-row">
                    <span className="truncate max-w-[150px]">{folder.name}</span>
                    {project.folderId === folder.id ? <Check size={13} aria-hidden="true" /> : null}
                </span>
            ),
            onClick: () => {
                if (project.folderId !== folder.id) onMoveToFolder(folder.id);
            },
        })),
        ...(inProject
            ? [
                  ...(folders.length > 0 ? [{ type: "divider" as const }] : []),
                  {
                      key: "move:root",
                      icon: <FolderMinus size={13.5} strokeWidth={1.8} />,
                      label: "移出项目（设为散画布）",
                      onClick: () => onMoveToFolder(undefined),
                  },
              ]
            : []),
        ...(folders.length > 0 || inProject ? [{ type: "divider" as const }] : []),
        {
            key: "move:new-project",
            icon: <FolderPlus size={13.5} strokeWidth={1.8} />,
            label: "新建项目并移入",
            onClick: onCreateFolderAndMove,
        },
    ];

    const rowMenuItems: MenuProps["items"] = [
        {
            key: "new-window",
            icon: <ExternalLink size={14} strokeWidth={1.8} />,
            label: "在新窗口打开",
            onClick: () => onOpenInNewWindow(targetCanvasId, label),
        },
        {
            key: "switch-view",
            icon: onCanvasRoute
                ? <MessageSquare size={14} strokeWidth={1.8} />
                : <ArrowUpRight size={14} strokeWidth={1.8} />,
            label: onCanvasRoute ? "切到 Agent 对话" : "在画布中打开",
            onClick: () => onOpen(targetCanvasId, onCanvasRoute ? "studio" : "canvas"),
        },
        {
            key: "move-to-project",
            icon: <FolderInput size={14} strokeWidth={1.8} />,
            label: inProject ? "移至其他项目" : "移入项目",
            children: moveMenuChildren,
        },
        { type: "divider" },
        {
            key: "rename",
            icon: <Pencil size={14} strokeWidth={1.8} />,
            label: "重命名",
            onClick: onStartRename,
        },
        {
            key: "duplicate",
            icon: <Copy size={14} strokeWidth={1.8} />,
            label: "创建副本",
            onClick: onDuplicate,
        },
        {
            key: "download-media",
            icon: <ImageDown size={14} strokeWidth={1.8} />,
            label: "下载全部素材",
            disabled: isBusy,
            onClick: onDownloadMedia,
        },
        {
            key: "export",
            icon: <Download size={14} strokeWidth={1.8} />,
            label: `导出${unitNoun}`,
            disabled: isBusy,
            onClick: onExport,
        },
        {
            key: "archive",
            icon: <Archive size={14} strokeWidth={1.8} />,
            label: isLive ? `归档${unitNoun}（运行中不可归档）` : `归档${unitNoun}`,
            disabled: isLive || isArchiving,
            onClick: onArchive,
        },
        { type: "divider" },
        {
            key: "delete",
            icon: <Trash2 size={14} strokeWidth={1.8} />,
            danger: true,
            label: `删除${unitNoun}`,
            onClick: onDelete,
        },
    ];

    const tooltipParts = [label, projectBadge, subtitle].filter(Boolean);

    return (
        <Dropdown
            trigger={["click"]}
            placement="rightTop"
            align={{ overflow: { adjustX: true, shiftX: true, shiftY: true } }}
            disabled={isEditing}
            open={isMenuOpen && !isEditing}
            onOpenChange={(open) => {
                if (!open) onOpenMenuChange(false);
            }}
            destroyOnHidden
            classNames={{ root: "workspace-project-row-dropdown" }}
            menu={{
                items: rowMenuItems,
                onClick: ({ domEvent }) => domEvent.stopPropagation(),
                "aria-label": `${unitNoun}操作`,
            }}
        >
            <div
                className="workspace-active-project-row"
                draggable={!isEditing && !isBusy}
                onDragStart={(event) => {
                    if (isEditing || isBusy) {
                        event.preventDefault();
                        return;
                    }
                    writeDraggedCanvasIds(event.dataTransfer, [project.id]);
                }}
                data-current={isCurrent ? "true" : "false"}
                data-indented={indented ? "true" : "false"}
                data-menu-open={isMenuOpen ? "true" : "false"}
                data-editing={isEditing ? "true" : "false"}
                onContextMenu={(event) => {
                    if (isEditing) return;
                    event.preventDefault();
                    onOpenMenuChange(true);
                }}
            >
                {isEditing ? (
                    <input
                        type="text"
                        className="workspace-active-project-rename-input"
                        aria-label={`重命名${unitNoun} ${label}`}
                        value={editingTitle}
                        autoFocus
                        onFocus={(event) => event.currentTarget.select()}
                        onChange={(event) => onEditingTitleChange(event.target.value)}
                        onBlur={onCommitRename}
                        onKeyDown={(event) => {
                            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                            if (event.key === "Enter") {
                                event.preventDefault();
                                event.stopPropagation();
                                onCommitRename();
                            } else if (event.key === "Escape") {
                                event.preventDefault();
                                event.stopPropagation();
                                onCancelRename();
                            }
                        }}
                    />
                ) : (
                    <>
                        <button
                            type="button"
                            className="workspace-active-project-main"
                            title={tooltipParts.join(" · ")}
                            onClick={() => onOpen(targetCanvasId)}
                            onKeyDown={(event) => {
                                if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
                                event.preventDefault();
                                onOpenMenuChange(true);
                            }}
                        >
                            <span className="workspace-active-project-title">{label}</span>
                            {projectBadge ? (
                                <span className="workspace-active-project-parent-tag">{projectBadge}</span>
                            ) : null}
                        </button>
                        <div className="workspace-active-project-trail">
                            {hasLiveState ? (
                                <span className="workspace-active-project-dot-slot" aria-hidden="true">
                                    <span
                                        className="workspace-project-status-dot"
                                        data-phase={dotPhase}
                                        title={subtitle || undefined}
                                    />
                                </span>
                            ) : null}
                            <div className="workspace-active-project-actions">
                                <Tooltip
                                    title={isLive ? "运行中，完成后可归档" : "归档"}
                                    mouseEnterDelay={0.35}
                                    placement="top"
                                >
                                    <button
                                        type="button"
                                        className="workspace-active-project-action-btn"
                                        aria-label={`归档画布 ${label}`}
                                        disabled={isLive || isArchiving}
                                        onClick={(event) => {
                                            event.stopPropagation();
                                            onArchive();
                                        }}
                                    >
                                        <Archive size={14.5} strokeWidth={1.75} aria-hidden="true" />
                                    </button>
                                </Tooltip>
                                <Tooltip
                                    title={isMenuOpen ? "" : "更多选项"}
                                    mouseEnterDelay={0.35}
                                    placement="top"
                                >
                                    <button
                                        type="button"
                                        className="workspace-active-project-more-btn"
                                        aria-label={`更多选项 ${label}`}
                                        aria-haspopup="menu"
                                        aria-expanded={isMenuOpen}
                                        onClick={(event) => {
                                            event.stopPropagation();
                                            onOpenMenuChange(!isMenuOpen);
                                        }}
                                    >
                                        <MoreVertical size={14} strokeWidth={1.9} aria-hidden="true" />
                                    </button>
                                </Tooltip>
                            </div>
                        </div>
                    </>
                )}
            </div>
        </Dropdown>
    );
}
