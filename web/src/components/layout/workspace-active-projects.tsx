import { App, Dropdown, Tooltip, type MenuProps } from "antd";
import {
    Archive,
    ArrowUpRight,
    Check,
    ChevronDown,
    Clock,
    Copy,
    Download,
    ExternalLink,
    ImageDown,
    Layers,
    MessageSquare,
    MoreVertical,
    Pencil,
    Trash2,
} from "lucide-react";
import { useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useLocation, useNavigate } from "react-router";

import { CanvasDeleteConfirmation } from "@/components/canvas/canvas-delete-confirmation";
import { archiveWorkspaceProjectWithToast, showWorkspaceArchiveToast } from "@/components/layout/workspace-archive-toast";
import {
    canvasIdsForWorkspaceProjects,
    canvasWorkspaceProjectId,
    listCanvasWorkspaceProjectRoots,
} from "@/lib/canvas/canvas-workspace-project";
import { scopedLocalStorage } from "@/lib/user-scope";
import { isCanvasEditorPath } from "@/lib/workspace-routes";
import { openWorkspaceWindowWithFeedback } from "@/services/desktop-window";
import {
    deleteWorkspaceCanvasProjects,
    duplicateWorkspaceCanvasProject,
    PartialCanvasDeleteError,
    renameWorkspaceCanvasProject,
} from "@/services/workspace-project-repository";
import { downloadWorkspaceCanvasMedia, exportWorkspaceCanvasBackup } from "@/services/workspace-project-transfer";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { useCanvasUiStore } from "@/stores/canvas/use-canvas-ui-store";
import { useAssetStore } from "@/stores/use-asset-store";
import {
    buildProjectMemberCanvasMap,
    projectPhaseRank,
    resolveActiveCanvasId,
    summarizeWorkspaceProjectActivity,
    useWorkspaceMultiProjectStore,
    type WorkspaceProjectActivity,
} from "@/stores/use-workspace-multi-project-store";
import { WorkspaceSidebarApprovalTrigger } from "./workspace-running-capsule";
import "./workspace-active-projects.css";

type SidebarProjectGroupBy = "time" | "status";
type SidebarProject = ReturnType<typeof useCanvasStore.getState>["projects"][number];

type ProjectBucket = {
    key: string;
    label: string;
    showCount?: boolean;
    projects: SidebarProject[];
};

const GROUP_BY_STORAGE_KEY = "workspace_sidebar_projects_group_by";

function readStoredGroupBy(): SidebarProjectGroupBy {
    return scopedLocalStorage.getItem(GROUP_BY_STORAGE_KEY) === "status" ? "status" : "time";
}

function timeBucketFor(updatedAt: string, now: Date): { key: string; label: string; order: number } {
    const parsed = new Date(updatedAt);
    if (Number.isNaN(parsed.getTime())) {
        return { key: "time:earlier", label: "更早", order: 4 };
    }
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const startOfTarget = new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate()).getTime();
    const diffDays = Math.floor((startOfToday - startOfTarget) / 86_400_000);
    if (diffDays <= 0) return { key: "time:today", label: "今天", order: 1 };
    if (diffDays === 1) return { key: "time:yesterday", label: "昨天", order: 2 };
    if (diffDays < 7) return { key: "time:week", label: "近 7 天", order: 3 };
    return { key: "time:earlier", label: "更早", order: 4 };
}

function buildProjectBuckets(
    projects: SidebarProject[],
    groupBy: SidebarProjectGroupBy,
    onlyActive: boolean,
    activityByProject: ReadonlyMap<string, WorkspaceProjectActivity>,
): ProjectBucket[] {
    // 先完整提取全部正在运行、生成中或待确认的项目，永不被历史项目数量截断
    const liveAll = projects.filter((project) => Boolean(activityByProject.get(project.id)?.isLive));
    const liveIds = new Set(liveAll.map((project) => project.id));
    const idleCapped = onlyActive
        ? []
        : projects.filter((project) => !liveIds.has(project.id)).slice(0, 14);

    if (liveAll.length === 0 && idleCapped.length === 0) return [];

    if (groupBy === "status") {
        const approval: SidebarProject[] = [];
        const running: SidebarProject[] = [];
        const unread: SidebarProject[] = [];
        const rest: SidebarProject[] = [];

        for (const project of liveAll) {
            const activity = activityByProject.get(project.id);
            if (activity?.hasApproval) approval.push(project);
            else running.push(project);
        }
        for (const project of idleCapped) {
            const activity = activityByProject.get(project.id);
            if (activity?.unread) unread.push(project);
            else rest.push(project);
        }

        const hasLiveBucket = approval.length > 0 || running.length > 0 || unread.length > 0;
        const buckets: ProjectBucket[] = [];
        if (approval.length > 0) {
            buckets.push({ key: "status:approval", label: "待确认", showCount: true, projects: approval });
        }
        if (running.length > 0) {
            buckets.push({ key: "status:running", label: "进行中", showCount: true, projects: running });
        }
        if (unread.length > 0) {
            buckets.push({ key: "status:unread", label: "刚完成", showCount: true, projects: unread });
        }
        if (rest.length > 0) {
            buckets.push({
                key: "status:rest",
                label: hasLiveBucket ? "其余" : "全部项目",
                projects: rest,
            });
        }
        return buckets;
    }

    // 按时间分组：所有后台进行中的项目置顶为「进行中」，其余历史项目按今天/昨天/近7天/更早自然归组
    const timeMap = new Map<string, { label: string; order: number; projects: SidebarProject[] }>();
    const now = new Date();

    for (const project of idleCapped) {
        const bucket = timeBucketFor(project.updatedAt, now);
        const existing = timeMap.get(bucket.key);
        if (existing) {
            existing.projects.push(project);
        } else {
            timeMap.set(bucket.key, { label: bucket.label, order: bucket.order, projects: [project] });
        }
    }

    const buckets: ProjectBucket[] = [];
    if (liveAll.length > 0) {
        buckets.push({
            key: "time:live",
            label: "进行中",
            showCount: true,
            projects: liveAll,
        });
    }

    const sortedTimeBuckets = [...timeMap.entries()].sort((a, b) => a[1].order - b[1].order);
    for (const [key, entry] of sortedTimeBuckets) {
        buckets.push({ key, label: entry.label, projects: entry.projects });
    }
    return buckets;
}

function openRowContextMenuFromKeyboard(event: KeyboardEvent<HTMLElement>) {
    if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
    event.preventDefault();
    const { left, bottom } = event.currentTarget.getBoundingClientRect();
    event.currentTarget.dispatchEvent(new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: left + 10,
        clientY: bottom,
    }));
}

export function WorkspaceActiveProjects({
    collapsed,
    onNavigate,
}: {
    collapsed: boolean;
    onNavigate: () => void;
}) {
    const { message } = App.useApp();
    const navigate = useNavigate();
    const { pathname, search } = useLocation();
    const [groupBy, setGroupBy] = useState<SidebarProjectGroupBy>(readStoredGroupBy);
    const [onlyActive, setOnlyActive] = useState(false);
    const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
    const [openMenu, setOpenMenu] = useState<{ projectId: string; source: "more" | "context" } | null>(null);
    const [archivingProjectId, setArchivingProjectId] = useState<string | null>(null);
    const [busyProjectId, setBusyProjectId] = useState<string | null>(null);
    const [editingProjectId, setEditingProjectId] = useState<string | null>(null);
    const [editingTitle, setEditingTitle] = useState("");
    const [deletingProject, setDeletingProject] = useState<{ id: string; title: string; canvasIds: string[] } | null>(null);
    const renameCanceledRef = useRef(false);
    const renameSavingRef = useRef(false);

    const localProjects = useCanvasStore((state) => state.projects);
    const removeSelectedIds = useCanvasUiStore((state) => state.removeSelectedProjectIds);
    const cleanupImages = useAssetStore((state) => state.cleanupImages);
    const sessionsByCanvas = useWorkspaceMultiProjectStore((state) => state.sessionsByCanvas);
    const activeTasksByCanvas = useWorkspaceMultiProjectStore((state) => state.activeTasksByCanvas);
    const pendingApprovals = useWorkspaceMultiProjectStore((state) => state.pendingApprovals);
    const unreadCompletedIds = useWorkspaceMultiProjectStore((state) => state.unreadCompletedIds);
    const markCanvasVisited = useWorkspaceMultiProjectStore((state) => state.markCanvasVisited);

    const activeCanvasId = useMemo(
        () => resolveActiveCanvasId(pathname, search),
        [pathname, search],
    );

    const activeWorkspaceProjectId = useMemo(() => {
        if (!activeCanvasId) return "";
        const match = localProjects.find((project) => project.id === activeCanvasId);
        return match ? canvasWorkspaceProjectId(match) : activeCanvasId;
    }, [activeCanvasId, localProjects]);

    const unreadSet = useMemo(() => new Set(unreadCompletedIds), [unreadCompletedIds]);

    const memberCanvasMap = useMemo(
        () => buildProjectMemberCanvasMap(localProjects),
        [localProjects],
    );

    const allRootProjects = useMemo(
        () => listCanvasWorkspaceProjectRoots(localProjects),
        [localProjects],
    );

    const activityByProject = useMemo(() => {
        const map = new Map<string, WorkspaceProjectActivity>();
        for (const project of allRootProjects) {
            const rootId = canvasWorkspaceProjectId(project);
            map.set(
                project.id,
                summarizeWorkspaceProjectActivity({
                    projectId: project.id,
                    memberCanvasIds: memberCanvasMap.get(rootId) ?? [project.id],
                    sessionsByCanvas,
                    activeTasksByCanvas,
                    unreadSet,
                }),
            );
        }
        return map;
    }, [activeTasksByCanvas, allRootProjects, memberCanvasMap, sessionsByCanvas, unreadSet]);

    const archivedCount = useMemo(
        () => allRootProjects.filter((project) => Boolean(project.archivedAt)).length,
        [allRootProjects],
    );

    const visibleRootProjects = useMemo(
        () => allRootProjects.filter((project) => !project.archivedAt || Boolean(activityByProject.get(project.id)?.isLive)),
        [activityByProject, allRootProjects],
    );

    const sortedProjects = useMemo(() => {
        return visibleRootProjects
            .slice()
            .sort((a, b) => {
                if (groupBy === "status") {
                    const actA = activityByProject.get(a.id);
                    const actB = activityByProject.get(b.id);
                    const rankDiff = projectPhaseRank(actA?.phase, Boolean(actA?.unread))
                        - projectPhaseRank(actB?.phase, Boolean(actB?.unread));
                    if (rankDiff !== 0) return rankDiff;
                }
                return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
            });
    }, [activityByProject, groupBy, visibleRootProjects]);

    const activeCount = useMemo(
        () => sortedProjects.filter((project) => Boolean(activityByProject.get(project.id)?.isLive)).length,
        [activityByProject, sortedProjects],
    );

    const effectiveOnlyActive = onlyActive && activeCount > 0;

    const buckets = useMemo(
        () => buildProjectBuckets(sortedProjects, groupBy, effectiveOnlyActive, activityByProject),
        [activityByProject, effectiveOnlyActive, groupBy, sortedProjects],
    );

    if (collapsed) {
        return null;
    }

    const onStudioRoute = pathname === "/" || pathname === "/create" || pathname === "/launch";
    const onCanvasRoute = isCanvasEditorPath(pathname);

    const closeRowMenu = (projectId?: string) => {
        setOpenMenu((current) => {
            if (!current) return null;
            if (projectId && current.projectId !== projectId) return current;
            return null;
        });
    };

    const handleOpenProject = (targetCanvasId: string, destination: "default" | "canvas" | "studio" = "default") => {
        closeRowMenu();
        onNavigate();
        markCanvasVisited(targetCanvasId);
        if (destination === "studio" || (destination === "default" && onStudioRoute)) {
            void navigate(`/?canvasId=${encodeURIComponent(targetCanvasId)}`);
            return;
        }
        void navigate(`/canvas/${encodeURIComponent(targetCanvasId)}`);
    };

    const handleOpenProjectInNewWindow = (targetCanvasId: string, title: string) => {
        closeRowMenu();
        markCanvasVisited(targetCanvasId);
        void openWorkspaceWindowWithFeedback(
            { path: `/canvas/${encodeURIComponent(targetCanvasId)}`, title },
            message,
        );
    };

    const handleSetArchived = async (project: Pick<SidebarProject, "id" | "title">, archived: boolean) => {
        if (archivingProjectId === project.id) return;
        setArchivingProjectId(project.id);
        closeRowMenu(project.id);
        try {
            await archiveWorkspaceProjectWithToast({
                id: project.id,
                title: project.title,
                archived,
                isLive: Boolean(activityByProject.get(project.id)?.isLive),
            });
        } finally {
            setArchivingProjectId((current) => (current === project.id ? null : current));
        }
    };

    const startInlineRename = (project: SidebarProject) => {
        renameCanceledRef.current = false;
        renameSavingRef.current = false;
        closeRowMenu();
        setEditingProjectId(project.id);
        setEditingTitle(project.title?.trim() || "未命名项目");
    };

    const cancelInlineRename = () => {
        renameCanceledRef.current = true;
        setEditingProjectId(null);
        setEditingTitle("");
    };

    const commitInlineRename = async (project: SidebarProject) => {
        if (renameCanceledRef.current || renameSavingRef.current || editingProjectId !== project.id) {
            renameCanceledRef.current = false;
            return;
        }
        renameSavingRef.current = true;
        const nextTitle = editingTitle.trim();
        const prevTitle = project.title?.trim() || "未命名项目";
        setEditingProjectId(null);
        setEditingTitle("");
        try {
            if (!nextTitle || nextTitle === prevTitle) return;
            await renameWorkspaceCanvasProject(project.id, nextTitle);
        } catch (error) {
            showWorkspaceArchiveToast({
                kind: "error",
                title: error instanceof Error ? error.message : "重命名失败",
            });
        } finally {
            renameSavingRef.current = false;
        }
    };

    const handleDuplicateProject = async (project: SidebarProject) => {
        closeRowMenu();
        try {
            const { workspaceProjectId } = await duplicateWorkspaceCanvasProject(localProjects, project);
            handleOpenProject(workspaceProjectId);
        } catch (error) {
            showWorkspaceArchiveToast({
                kind: "error",
                title: error instanceof Error ? error.message : "复制项目失败，请重试",
            });
        }
    };

    const runProjectTransfer = async (
        project: SidebarProject,
        kind: "download" | "export",
    ) => {
        closeRowMenu();
        if (busyProjectId === project.id) return;
        setBusyProjectId(project.id);
        try {
            if (kind === "download") {
                await downloadWorkspaceCanvasMedia({ canvasId: project.id, singleCanvasOnly: false, message });
            } else {
                await exportWorkspaceCanvasBackup({ canvasId: project.id, singleCanvasOnly: false, message });
            }
        } catch (error) {
            showWorkspaceArchiveToast({
                kind: "error",
                title: error instanceof Error ? error.message : kind === "download" ? "下载素材失败，请重试" : "导出项目失败，请重试",
            });
        } finally {
            setBusyProjectId((current) => (current === project.id ? null : current));
        }
    };

    const requestDeleteProject = (project: SidebarProject) => {
        closeRowMenu();
        const canvasIds = canvasIdsForWorkspaceProjects(localProjects, [project.id]);
        setDeletingProject({
            id: project.id,
            title: project.title?.trim() || "未命名项目",
            canvasIds: canvasIds.length > 0 ? canvasIds : [project.id],
        });
    };

    const handleChangeGroupBy = (next: SidebarProjectGroupBy) => {
        setGroupBy(next);
        scopedLocalStorage.setItem(GROUP_BY_STORAGE_KEY, next);
    };

    const toggleGroup = (key: string) => {
        setCollapsedGroups((prev) => ({ ...prev, [key]: !prev[key] }));
    };

    const groupMenuItems: MenuProps["items"] = [
        {
            key: "time",
            label: (
                <span className="workspace-group-menu-row">
                    <span>按时间</span>
                    {groupBy === "time" ? <Check size={13} aria-hidden="true" /> : null}
                </span>
            ),
            onClick: () => handleChangeGroupBy("time"),
        },
        {
            key: "status",
            label: (
                <span className="workspace-group-menu-row">
                    <span>按状态</span>
                    {groupBy === "status" ? <Check size={13} aria-hidden="true" /> : null}
                </span>
            ),
            onClick: () => handleChangeGroupBy("status"),
        },
        ...(activeCount > 0
            ? [
                  { type: "divider" as const },
                  {
                      key: "only-active",
                      label: (
                          <span className="workspace-group-menu-row">
                              <span>仅看进行中 ({activeCount})</span>
                              {effectiveOnlyActive ? <Check size={13} aria-hidden="true" /> : null}
                          </span>
                      ),
                      onClick: () => setOnlyActive((current) => !current),
                  },
              ]
            : []),
        ...(archivedCount > 0
            ? [
                  { type: "divider" as const },
                  {
                      key: "view-archived",
                      icon: <Archive size={13.5} strokeWidth={1.8} />,
                      label: `查看已归档 (${archivedCount})`,
                      onClick: () => {
                          onNavigate();
                          void navigate("/project?archived=1");
                      },
                  },
              ]
            : []),
    ];

    const groupModeTrigger = (
        <Dropdown trigger={["click"]} placement="bottomRight" menu={{ items: groupMenuItems }}>
            <button
                type="button"
                className="workspace-project-group-mode-btn"
                aria-label="切换项目分组方式"
                title="切换项目分组方式（按时间 / 按状态）"
            >
                {groupBy === "status" ? (
                    <Layers size={11.5} strokeWidth={1.9} aria-hidden="true" />
                ) : (
                    <Clock size={11.5} strokeWidth={1.9} aria-hidden="true" />
                )}
                <span>{effectiveOnlyActive ? "进行中" : groupBy === "status" ? "状态" : "时间"}</span>
            </button>
        </Dropdown>
    );

    return (
        <section className="workspace-active-projects" aria-label="项目列表">
            <WorkspaceSidebarApprovalTrigger count={pendingApprovals.length} currentCanvasId={activeCanvasId} />

            {buckets.length === 0 ? (
                <div className="workspace-project-group">
                    <div className="workspace-project-group-divider">
                        <span className="workspace-project-group-label">今天</span>
                        {groupModeTrigger}
                    </div>
                    <div className="px-2.5 py-1 text-xs text-foreground/45">
                        {archivedCount > 0 ? "当前无未归档项目" : "暂无项目"}
                    </div>
                </div>
            ) : (
                buckets.map((bucket, index) => {
                    const isCollapsed = Boolean(collapsedGroups[bucket.key]);
                    return (
                        <div key={bucket.key} className="workspace-project-group">
                            <div className="workspace-project-group-divider">
                                <button
                                    type="button"
                                    className="workspace-project-group-toggle"
                                    aria-expanded={!isCollapsed}
                                    onClick={() => toggleGroup(bucket.key)}
                                >
                                    <span>{bucket.label}</span>
                                    {bucket.showCount ? (
                                        <span className="workspace-project-group-count">{bucket.projects.length}</span>
                                    ) : null}
                                    <ChevronDown
                                        size={11}
                                        strokeWidth={2}
                                        className="workspace-project-group-chevron"
                                        data-collapsed={isCollapsed ? "true" : "false"}
                                        aria-hidden="true"
                                    />
                                </button>
                                {index === 0 ? groupModeTrigger : null}
                            </div>

                            {!isCollapsed ? (
                                <div className="workspace-active-projects-list">
                                    {bucket.projects.map((project) => {
                                        const activity = activityByProject.get(project.id);
                                        const dotPhase = activity?.phase ?? "idle";
                                        const hasLiveState = dotPhase !== "idle";
                                        const isLive = Boolean(activity?.isLive);
                                        const subtitle = activity?.subtitle ?? "";
                                        const targetCanvasId = activity?.targetCanvasId ?? project.id;
                                        const isCurrent = activeWorkspaceProjectId === canvasWorkspaceProjectId(project);
                                        const isMoreMenuOpen = openMenu?.projectId === project.id && openMenu.source === "more";
                                        const isContextMenuOpen = openMenu?.projectId === project.id && openMenu.source === "context";
                                        const isMenuOpen = isMoreMenuOpen || isContextMenuOpen;
                                        const isEditing = editingProjectId === project.id;
                                        const isArchiving = archivingProjectId === project.id;
                                        const isProjectBusy = busyProjectId === project.id;
                                        const label = project.title?.trim() || "未命名项目";

                                        const rowMenuItems: MenuProps["items"] = [
                                            {
                                                key: "new-window",
                                                icon: <ExternalLink size={14} strokeWidth={1.8} />,
                                                label: "在新窗口打开",
                                                onClick: () => handleOpenProjectInNewWindow(targetCanvasId, label),
                                            },
                                            {
                                                key: "switch-view",
                                                icon: onCanvasRoute
                                                    ? <MessageSquare size={14} strokeWidth={1.8} />
                                                    : <ArrowUpRight size={14} strokeWidth={1.8} />,
                                                label: onCanvasRoute ? "切到 Agent 对话" : "在画布中打开",
                                                onClick: () => handleOpenProject(targetCanvasId, onCanvasRoute ? "studio" : "canvas"),
                                            },
                                            { type: "divider" },
                                            {
                                                key: "rename",
                                                icon: <Pencil size={14} strokeWidth={1.8} />,
                                                label: "重命名",
                                                onClick: () => startInlineRename(project),
                                            },
                                            {
                                                key: "duplicate",
                                                icon: <Copy size={14} strokeWidth={1.8} />,
                                                label: "创建副本",
                                                onClick: () => { void handleDuplicateProject(project); },
                                            },
                                            {
                                                key: "download-media",
                                                icon: <ImageDown size={14} strokeWidth={1.8} />,
                                                label: "下载全部素材",
                                                disabled: isProjectBusy,
                                                onClick: () => { void runProjectTransfer(project, "download"); },
                                            },
                                            {
                                                key: "export",
                                                icon: <Download size={14} strokeWidth={1.8} />,
                                                label: "导出项目",
                                                disabled: isProjectBusy,
                                                onClick: () => { void runProjectTransfer(project, "export"); },
                                            },
                                            {
                                                key: "archive",
                                                icon: <Archive size={14} strokeWidth={1.8} />,
                                                label: isLive ? "归档项目（运行中不可归档）" : "归档项目",
                                                disabled: isLive || isArchiving,
                                                onClick: () => { void handleSetArchived(project, true); },
                                            },
                                            { type: "divider" },
                                            {
                                                key: "delete",
                                                icon: <Trash2 size={14} strokeWidth={1.8} />,
                                                danger: true,
                                                label: "删除项目",
                                                onClick: () => requestDeleteProject(project),
                                            },
                                        ];

                                        return (
                                            <Dropdown
                                                key={project.id}
                                                trigger={["contextMenu"]}
                                                placement="bottomLeft"
                                                disabled={isEditing}
                                                open={isContextMenuOpen && !isEditing}
                                                onOpenChange={(open) => setOpenMenu((current) => (
                                                    open
                                                        ? { projectId: project.id, source: "context" }
                                                        : current?.projectId === project.id && current.source === "context"
                                                            ? null
                                                            : current
                                                ))}
                                                destroyOnHidden
                                                overlayClassName="workspace-project-row-dropdown"
                                                menu={{
                                                    items: rowMenuItems,
                                                    onClick: ({ domEvent }) => domEvent.stopPropagation(),
                                                    "aria-label": "项目操作",
                                                }}
                                            >
                                                <div
                                                    className="workspace-active-project-row"
                                                    data-current={isCurrent ? "true" : "false"}
                                                    data-menu-open={isMenuOpen ? "true" : "false"}
                                                    data-editing={isEditing ? "true" : "false"}
                                                >
                                                    {isEditing ? (
                                                        <input
                                                            type="text"
                                                            className="workspace-active-project-rename-input"
                                                            aria-label={`重命名项目 ${label}`}
                                                            value={editingTitle}
                                                            autoFocus
                                                            onFocus={(event) => event.currentTarget.select()}
                                                            onChange={(event) => setEditingTitle(event.target.value)}
                                                            onBlur={() => { void commitInlineRename(project); }}
                                                            onKeyDown={(event) => {
                                                                if (event.nativeEvent.isComposing || event.keyCode === 229) {
                                                                    return;
                                                                }
                                                                if (event.key === "Enter") {
                                                                    event.preventDefault();
                                                                    event.stopPropagation();
                                                                    void commitInlineRename(project);
                                                                } else if (event.key === "Escape") {
                                                                    event.preventDefault();
                                                                    event.stopPropagation();
                                                                    cancelInlineRename();
                                                                }
                                                            }}
                                                        />
                                                    ) : (
                                                        <>
                                                            <button
                                                                type="button"
                                                                className="workspace-active-project-main"
                                                                title={subtitle ? `${label} · ${subtitle}` : label}
                                                                onClick={() => handleOpenProject(targetCanvasId)}
                                                                onKeyDown={openRowContextMenuFromKeyboard}
                                                            >
                                                                <span className="workspace-active-project-title">{label}</span>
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
                                                                            aria-label={`归档项目 ${label}`}
                                                                            disabled={isLive || isArchiving}
                                                                            onClick={(event) => {
                                                                                event.stopPropagation();
                                                                                void handleSetArchived(project, true);
                                                                            }}
                                                                        >
                                                                            <Archive size={14.5} strokeWidth={1.75} aria-hidden="true" />
                                                                        </button>
                                                                    </Tooltip>
                                                                    <Tooltip
                                                                        title={isMoreMenuOpen ? "" : "更多选项"}
                                                                        mouseEnterDelay={0.35}
                                                                        placement="top"
                                                                    >
                                                                        <span className="inline-flex">
                                                                            <Dropdown
                                                                                trigger={["click"]}
                                                                                placement="bottomRight"
                                                                                open={isMoreMenuOpen}
                                                                                onOpenChange={(open) => setOpenMenu((current) => (
                                                                                    open
                                                                                        ? { projectId: project.id, source: "more" }
                                                                                        : current?.projectId === project.id && current.source === "more"
                                                                                            ? null
                                                                                            : current
                                                                                ))}
                                                                                destroyOnHidden
                                                                                overlayClassName="workspace-project-row-dropdown"
                                                                                menu={{
                                                                                    items: rowMenuItems,
                                                                                    onClick: ({ domEvent }) => domEvent.stopPropagation(),
                                                                                    "aria-label": "项目操作",
                                                                                }}
                                                                            >
                                                                                <button
                                                                                    type="button"
                                                                                    className="workspace-active-project-more-btn"
                                                                                    aria-label={`更多选项 ${label}`}
                                                                                    aria-expanded={isMoreMenuOpen}
                                                                                    onClick={(event) => event.stopPropagation()}
                                                                                >
                                                                                    <MoreVertical size={14} strokeWidth={1.9} aria-hidden="true" />
                                                                                </button>
                                                                            </Dropdown>
                                                                        </span>
                                                                    </Tooltip>
                                                                </div>
                                                            </div>
                                                        </>
                                                    )}
                                                </div>
                                            </Dropdown>
                                        );
                                    })}
                                </div>
                            ) : null}
                        </div>
                    );
                })
            )}

            {deletingProject ? (
                <CanvasDeleteConfirmation
                    title={`删除项目「${deletingProject.title}」？`}
                    description={`将删除此项目包含的 ${deletingProject.canvasIds.length} 个本地画布，里面的节点和连线也会一起移除。`}
                    onCancel={() => setDeletingProject(null)}
                    onConfirm={async () => {
                        const target = deletingProject;
                        let deletedIds = target.canvasIds;
                        try {
                            await deleteWorkspaceCanvasProjects(target.canvasIds);
                        } catch (error) {
                            deletedIds = error instanceof PartialCanvasDeleteError ? error.deletedIds : [];
                            if (deletedIds.length > 0) {
                                const remainingIds = target.canvasIds.filter((id) => !deletedIds.includes(id));
                                if (remainingIds.length > 0) {
                                    setDeletingProject({ ...target, canvasIds: remainingIds });
                                }
                            }
                            throw error;
                        } finally {
                            if (deletedIds.length > 0) {
                                void cleanupImages().catch((error) => {
                                    console.warn("画布删除后的本地媒体清理已跳过", error);
                                });
                                removeSelectedIds(deletedIds);
                                if (activeWorkspaceProjectId === target.id || deletedIds.includes(activeCanvasId)) {
                                    void navigate("/", { replace: true });
                                }
                            }
                        }
                        message.success(`已删除项目「${target.title}」`);
                    }}
                />
            ) : null}
        </section>
    );
}
