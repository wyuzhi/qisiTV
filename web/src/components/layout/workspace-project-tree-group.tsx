import { Dropdown, Tooltip, type MenuProps } from "antd";
import {
    ArrowUpDown,
    Check,
    Download,
    Folder,
    FolderOpen,
    MoreVertical,
    Pencil,
    Plus,
    Search,
    Trash2,
    X,
} from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";

import { isCanvasDragEvent, readDraggedCanvasIds } from "@/lib/canvas/canvas-drag-move";
import { projectCanvasSortModeLabel, type ProjectCanvasSortMode } from "@/lib/canvas/canvas-project-groups";
import { resolveCanvasProjectDisplayTitle } from "@/lib/canvas/canvas-workspace-project";
import type { CanvasFolder, CanvasProject } from "@/stores/canvas/use-canvas-store";
import { projectPhaseRank, type WorkspaceProjectActivity } from "@/stores/use-workspace-multi-project-store";

const INITIAL_VISIBLE_CANVASES = 12;
const SHOW_INLINE_FILTER_THRESHOLD = 14;

export type WorkspaceProjectTreeGroupProps = {
    folder: CanvasFolder;
    canvases: readonly CanvasProject[];
    allProjects: readonly CanvasProject[];
    activeCanvasId: string;
    expanded: boolean;
    sortMode: ProjectCanvasSortMode;
    activityByProject: ReadonlyMap<string, WorkspaceProjectActivity>;
    isMenuOpen: boolean;
    isEditing: boolean;
    editingName: string;
    isCreatingCanvas: boolean;
    isExporting: boolean;
    onToggleExpanded: () => void;
    onOpenMenuChange: (open: boolean) => void;
    onEditingNameChange: (value: string) => void;
    onStartRename: () => void;
    onCommitRename: () => void;
    onCancelRename: () => void;
    onCreateCanvas: () => void;
    onChangeSortMode: (mode: ProjectCanvasSortMode) => void;
    onExportProject: () => void;
    onDeleteProject: () => void;
    onDropCanvases?: (canvasIds: string[]) => void;
    renderCanvasRow: (canvas: CanvasProject) => ReactNode;
};

function summarizeGroupActivity(
    canvases: readonly CanvasProject[],
    activityByProject: ReadonlyMap<string, WorkspaceProjectActivity>,
): { phase: WorkspaceProjectActivity["phase"]; subtitle: string } | null {
    let best: WorkspaceProjectActivity | null = null;
    for (const canvas of canvases) {
        const act = activityByProject.get(canvas.id);
        if (!act || act.phase === "idle") continue;
        if (!best || projectPhaseRank(act.phase, act.unread) < projectPhaseRank(best.phase, best.unread)) {
            best = act;
        }
    }
    return best ? { phase: best.phase, subtitle: best.subtitle } : null;
}

export function WorkspaceProjectTreeGroup({
    folder,
    canvases,
    allProjects,
    activeCanvasId,
    expanded,
    sortMode,
    activityByProject,
    isMenuOpen,
    isEditing,
    editingName,
    isCreatingCanvas,
    isExporting,
    onToggleExpanded,
    onOpenMenuChange,
    onEditingNameChange,
    onStartRename,
    onCommitRename,
    onCancelRename,
    onCreateCanvas,
    onChangeSortMode,
    onExportProject,
    onDeleteProject,
    onDropCanvases,
    renderCanvasRow,
}: WorkspaceProjectTreeGroupProps) {
    const [dragOver, setDragOver] = useState(false);
    const [showAll, setShowAll] = useState(false);
    const [filterKeyword, setFilterKeyword] = useState("");

    const groupActivity = useMemo(
        () => summarizeGroupActivity(canvases, activityByProject),
        [activityByProject, canvases],
    );

    const containsActive = useMemo(
        () => Boolean(activeCanvasId) && canvases.some((canvas) => canvas.id === activeCanvasId),
        [activeCanvasId, canvases],
    );

    const trimmedQuery = filterKeyword.trim().toLowerCase();
    const filteredCanvases = useMemo(() => {
        if (!trimmedQuery) return canvases;
        return canvases.filter((canvas) =>
            resolveCanvasProjectDisplayTitle(canvas, allProjects).toLowerCase().includes(trimmedQuery),
        );
    }, [allProjects, canvases, trimmedQuery]);

    // 超过 12 张画布时做窗口化展示，但始终保证当前打开的画布落在视野里，避免 100 集撑爆侧栏。
    const { visibleCanvases, hiddenCount } = useMemo(() => {
        if (showAll || trimmedQuery || filteredCanvases.length <= INITIAL_VISIBLE_CANVASES) {
            return { visibleCanvases: filteredCanvases, hiddenCount: 0 };
        }
        const activeIndex = activeCanvasId
            ? filteredCanvases.findIndex((canvas) => canvas.id === activeCanvasId)
            : -1;
        if (activeIndex < INITIAL_VISIBLE_CANVASES) {
            return {
                visibleCanvases: filteredCanvases.slice(0, INITIAL_VISIBLE_CANVASES),
                hiddenCount: filteredCanvases.length - INITIAL_VISIBLE_CANVASES,
            };
        }
        const half = Math.floor(INITIAL_VISIBLE_CANVASES / 2);
        const start = Math.max(0, Math.min(activeIndex - half, filteredCanvases.length - INITIAL_VISIBLE_CANVASES));
        return {
            visibleCanvases: filteredCanvases.slice(start, start + INITIAL_VISIBLE_CANVASES),
            hiddenCount: filteredCanvases.length - INITIAL_VISIBLE_CANVASES,
        };
    }, [activeCanvasId, filteredCanvases, showAll, trimmedQuery]);

    const folderMenuItems: MenuProps["items"] = [
        {
            key: "new-canvas",
            icon: <Plus size={14} strokeWidth={1.9} />,
            label: "新建画布",
            disabled: isCreatingCanvas,
            onClick: onCreateCanvas,
        },
        {
            key: "sort-mode",
            icon: <ArrowUpDown size={14} strokeWidth={1.8} />,
            label: `排序：${projectCanvasSortModeLabel(sortMode)}`,
            children: (["name", "updated", "created"] as const).map((mode) => ({
                key: `sort:${mode}`,
                label: (
                    <span className="workspace-group-menu-row">
                        <span>{projectCanvasSortModeLabel(mode)}</span>
                        {sortMode === mode ? <Check size={13} aria-hidden="true" /> : null}
                    </span>
                ),
                onClick: () => onChangeSortMode(mode),
            })),
        },
        { type: "divider" },
        {
            key: "rename",
            icon: <Pencil size={14} strokeWidth={1.8} />,
            label: "重命名项目",
            onClick: onStartRename,
        },
        {
            key: "export",
            icon: <Download size={14} strokeWidth={1.8} />,
            label: "导出整个项目",
            disabled: isExporting || canvases.length === 0,
            onClick: onExportProject,
        },
        { type: "divider" },
        {
            key: "delete",
            icon: <Trash2 size={14} strokeWidth={1.8} />,
            danger: true,
            label: "删除项目",
            onClick: onDeleteProject,
        },
    ];

    const FolderIcon = expanded ? FolderOpen : Folder;

    return (
        <div
            className="workspace-project-tree-node"
            data-expanded={expanded ? "true" : "false"}
            data-has-active={containsActive ? "true" : "false"}
            data-project-folder-id={folder.id}
            onDragOver={(event) => {
                if (!onDropCanvases || !isCanvasDragEvent(event)) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = "move";
                if (!dragOver) setDragOver(true);
            }}
            onDragLeave={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                    setDragOver(false);
                }
            }}
            onDrop={(event) => {
                if (!onDropCanvases || !isCanvasDragEvent(event)) return;
                event.preventDefault();
                setDragOver(false);
                const ids = readDraggedCanvasIds(event.dataTransfer);
                if (ids.length > 0) onDropCanvases(ids);
            }}
        >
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
                    items: folderMenuItems,
                    onClick: ({ domEvent }) => domEvent.stopPropagation(),
                    "aria-label": `项目 ${folder.name} 操作`,
                }}
            >
                <div
                    className="workspace-project-folder-row"
                    data-expanded={expanded ? "true" : "false"}
                    data-has-active={containsActive ? "true" : "false"}
                    data-menu-open={isMenuOpen ? "true" : "false"}
                    data-editing={isEditing ? "true" : "false"}
                    data-drop-target={dragOver ? "true" : "false"}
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
                            aria-label={`重命名项目 ${folder.name}`}
                            value={editingName}
                            autoFocus
                            onFocus={(event) => event.currentTarget.select()}
                            onChange={(event) => onEditingNameChange(event.target.value)}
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
                                className="workspace-project-folder-main"
                                aria-expanded={expanded}
                                title={`${folder.name}（${canvases.length} 张画布）`}
                                onClick={onToggleExpanded}
                            >
                                <span className="workspace-project-folder-icon" aria-hidden="true">
                                    <FolderIcon size={14.5} strokeWidth={1.7} />
                                </span>
                                <span className="workspace-project-folder-name">{folder.name}</span>
                            </button>
                            <div className="workspace-project-folder-trail">
                                <span className="workspace-project-folder-meta" aria-hidden="true">
                                    {!expanded && groupActivity ? (
                                        <span
                                            className="workspace-project-status-dot"
                                            data-phase={groupActivity.phase}
                                            title={groupActivity.subtitle}
                                        />
                                    ) : null}
                                    {canvases.length > 0 ? (
                                        <span className="workspace-project-folder-count">{canvases.length}</span>
                                    ) : null}
                                </span>
                                <div className="workspace-project-folder-actions">
                                    <Tooltip title="在此项目新建画布" mouseEnterDelay={0.35} placement="top">
                                        <button
                                            type="button"
                                            className="workspace-active-project-action-btn"
                                            aria-label={`在项目 ${folder.name} 新建画布`}
                                            disabled={isCreatingCanvas}
                                            onClick={(event) => {
                                                event.stopPropagation();
                                                onCreateCanvas();
                                            }}
                                        >
                                            <Plus size={14.5} strokeWidth={1.9} aria-hidden="true" />
                                        </button>
                                    </Tooltip>
                                    <Tooltip title={isMenuOpen ? "" : "项目选项"} mouseEnterDelay={0.35} placement="top">
                                        <button
                                            type="button"
                                            className="workspace-active-project-more-btn"
                                            aria-label={`项目选项 ${folder.name}`}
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

            {expanded ? (
                <div className="workspace-project-folder-children" role="group" aria-label={`${folder.name} 下的画布`}>
                    {canvases.length >= SHOW_INLINE_FILTER_THRESHOLD ? (
                        <div className="workspace-project-folder-filter">
                            <Search size={12} strokeWidth={1.9} className="workspace-project-folder-filter-icon" aria-hidden="true" />
                            <input
                                type="text"
                                value={filterKeyword}
                                onChange={(event) => setFilterKeyword(event.target.value)}
                                placeholder={`筛选 ${canvases.length} 张画布…`}
                                aria-label={`筛选项目 ${folder.name} 内的画布`}
                                className="workspace-project-folder-filter-input"
                            />
                            {filterKeyword ? (
                                <button
                                    type="button"
                                    className="workspace-project-folder-filter-clear"
                                    aria-label="清空筛选"
                                    onClick={() => setFilterKeyword("")}
                                >
                                    <X size={11.5} strokeWidth={2} />
                                </button>
                            ) : null}
                        </div>
                    ) : null}

                    {visibleCanvases.length > 0 ? (
                        <div className="workspace-active-projects-list">
                            {visibleCanvases.map((canvas) => renderCanvasRow(canvas))}
                        </div>
                    ) : canvases.length === 0 ? (
                        <div className="workspace-project-folder-empty">
                            <span>暂无画布</span>
                            <button
                                type="button"
                                className="workspace-project-folder-empty-btn"
                                disabled={isCreatingCanvas}
                                onClick={onCreateCanvas}
                            >
                                新建画布
                            </button>
                        </div>
                    ) : (
                        <div className="workspace-project-folder-empty">
                            <span>没有匹配的画布</span>
                        </div>
                    )}

                    {!trimmedQuery && (hiddenCount > 0 || (showAll && filteredCanvases.length > INITIAL_VISIBLE_CANVASES)) ? (
                        <button
                            type="button"
                            className="workspace-project-folder-more-toggle"
                            onClick={() => setShowAll((current) => !current)}
                        >
                            {showAll ? "收起部分画布" : `展开全部 ${filteredCanvases.length} 张画布`}
                        </button>
                    ) : null}
                </div>
            ) : null}
        </div>
    );
}
