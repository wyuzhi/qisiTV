import { isBrowserWorkspace } from "@/services/browser-workspace";
import { App, Dropdown, Tooltip, type MenuProps } from "antd";
import { Archive, Check, ChevronDown, Clock, FolderKanban, FolderPlus, Layers, Plus } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";

import { CanvasDeleteConfirmation } from "@/components/canvas/canvas-delete-confirmation";
import { archiveWorkspaceProjectWithToast, showWorkspaceArchiveToast } from "@/components/layout/workspace-archive-toast";
import {
    buildStatusBuckets,
    buildTimeBuckets,
    readStoredSidebarGroupBy,
    writeStoredSidebarGroupBy,
    type ProjectBucket,
    type SidebarProjectGroupBy,
} from "@/components/layout/workspace-project-buckets";
import { WorkspaceProjectRow } from "@/components/layout/workspace-project-row";
import { WorkspaceProjectTreeGroup } from "@/components/layout/workspace-project-tree-group";
import { exportCanvasProjectsByIds } from "@/lib/canvas/canvas-export";
import { createCanvasLibraryFolder, renameCanvasLibraryFolder } from "@/lib/canvas/canvas-folder-storage";
import {
    groupCanvasesByProject,
    readSidebarExpandedProjects,
    resolveSidebarFolderExpanded,
    useProjectCanvasSortModes,
    writeProjectSortMode,
    writeSidebarExpandedProjects,
    type ProjectCanvasSortMode,
} from "@/lib/canvas/canvas-project-groups";
import { resolveCanvasProjectDisplayTitle } from "@/lib/canvas/canvas-workspace-project";
import { isCanvasEditorPath } from "@/lib/workspace-routes";
import { isWailsNativeShell } from "@/services/desktop-media-save";
import { openWorkspaceWindowWithFeedback } from "@/services/desktop-window";
import { loadCanvasProjectForEditing } from "@/services/local-workspace-sync";
import {
    createCanvasInProjectFolder,
    deleteWorkspaceCanvasProjects,
    deleteWorkspaceProjectFolder,
    duplicateWorkspaceCanvasProject,
    moveWorkspaceCanvasesToFolder,
    PartialCanvasDeleteError,
    renameWorkspaceCanvasProject,
} from "@/services/workspace-project-repository";
import { downloadWorkspaceCanvasMedia, exportWorkspaceCanvasBackup } from "@/services/workspace-project-transfer";
import { useCanvasStore, type CanvasFolder, type CanvasProject } from "@/stores/canvas/use-canvas-store";
import { useCanvasUiStore } from "@/stores/canvas/use-canvas-ui-store";
import { useAssetStore } from "@/stores/use-asset-store";
import {
    projectPhaseRank,
    resolveActiveCanvasId,
    summarizeWorkspaceProjectActivity,
    useWorkspaceMultiProjectStore,
    type WorkspaceProjectActivity,
} from "@/stores/use-workspace-multi-project-store";
import { WorkspaceSidebarApprovalTrigger } from "./workspace-running-capsule";
import "./workspace-active-projects.css";
import "./workspace-project-tree.css";

type InlineRenameTarget = {
    kind: "project" | "folder";
    key: string;
    id: string;
    initialValue: string;
    value: string;
};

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
    const [groupBy, setGroupBy] = useState<SidebarProjectGroupBy>(readStoredSidebarGroupBy);
    const [onlyActive, setOnlyActive] = useState(false);
    const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
    const [expandedFolders, setExpandedFolders] = useState<Record<string, boolean>>(readSidebarExpandedProjects);
    const sortModesByFolder = useProjectCanvasSortModes();
    const [openMenuKey, setOpenMenuKey] = useState<string | null>(null);
    const [archivingProjectId, setArchivingProjectId] = useState<string | null>(null);
    const [busyProjectId, setBusyProjectId] = useState<string | null>(null);
    const [creatingInFolderId, setCreatingInFolderId] = useState<string | null>(null);
    const [exportingFolderId, setExportingFolderId] = useState<string | null>(null);
    const [editingTarget, setEditingTarget] = useState<InlineRenameTarget | null>(null);
    const [deletingProject, setDeletingProject] = useState<{ id: string; title: string; canvasIds: string[]; inProject: boolean } | null>(null);
    const [deletingFolder, setDeletingFolder] = useState<{ id: string; name: string } | null>(null);
    const renameCanceledRef = useRef(false);
    const renameSavingRef = useRef(false);

    const localProjects = useCanvasStore((state) => state.projects);
    const localFolders = useCanvasStore((state) => state.folders);
    const removeSelectedIds = useCanvasUiStore((state) => state.removeSelectedProjectIds);
    const cleanupImages = useAssetStore((state) => state.cleanupImages);
    const sessionsByCanvas = useWorkspaceMultiProjectStore((state) => state.sessionsByCanvas);
    const activeTasksByCanvas = useWorkspaceMultiProjectStore((state) => state.activeTasksByCanvas);
    const pendingApprovals = useWorkspaceMultiProjectStore((state) => state.pendingApprovals);
    const unreadCompletedIds = useWorkspaceMultiProjectStore((state) => state.unreadCompletedIds);
    const conversationCanvasIds = useWorkspaceMultiProjectStore((state) => state.conversationCanvasIds);
    const markCanvasVisited = useWorkspaceMultiProjectStore((state) => state.markCanvasVisited);

    const activeCanvasId = useMemo(
        () => resolveActiveCanvasId(pathname, search),
        [pathname, search],
    );
    const folderNameById = useMemo(
        () => new Map(localFolders.map((folder) => [folder.id, folder.name])),
        [localFolders],
    );
    const unreadSet = useMemo(() => new Set(unreadCompletedIds), [unreadCompletedIds]);
    const conversationCanvasIdSet = useMemo(() => new Set(conversationCanvasIds), [conversationCanvasIds]);

    const activityByProject = useMemo(() => {
        const map = new Map<string, WorkspaceProjectActivity>();
        for (const project of localProjects) {
            map.set(
                project.id,
                summarizeWorkspaceProjectActivity({
                    projectId: project.id,
                    memberCanvasIds: [project.id],
                    sessionsByCanvas,
                    activeTasksByCanvas,
                    unreadSet,
                }),
            );
        }
        return map;
    }, [activeTasksByCanvas, localProjects, sessionsByCanvas, unreadSet]);

    const archivedCount = useMemo(
        () => localProjects.filter((project) => Boolean(project.archivedAt)).length,
        [localProjects],
    );
    const visibleRootProjects = useMemo(
        () => localProjects.filter((project) => !project.archivedAt || Boolean(activityByProject.get(project.id)?.isLive)),
        [activityByProject, localProjects],
    );
    const sortedProjects = useMemo(() => {
        return visibleRootProjects.slice().sort((a, b) => {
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

    const liveProjects = useMemo(
        () => sortedProjects.filter((project) => Boolean(activityByProject.get(project.id)?.isLive)),
        [activityByProject, sortedProjects],
    );
    const activeCount = liveProjects.length;
    const effectiveOnlyActive = onlyActive && activeCount > 0;
    const useProjectTreeMode = groupBy === "project" && !effectiveOnlyActive;

    const { projectGroups, ungroupedCanvases } = useMemo(
        () => groupCanvasesByProject(localFolders, sortedProjects, {
            sortModeForFolder: (folderId) => sortModesByFolder[folderId] ?? "name",
            allCanvases: localProjects,
        }),
        [localFolders, localProjects, sortModesByFolder, sortedProjects],
    );

    const activeCanvasFolderId = useMemo(() => {
        if (!activeCanvasId) return "";
        const target = localProjects.find((project) => project.id === activeCanvasId);
        return target?.folderId && folderNameById.has(target.folderId) ? target.folderId : "";
    }, [activeCanvasId, folderNameById, localProjects]);

    useEffect(() => {
        if (!activeCanvasFolderId) return;
        setExpandedFolders((prev) => {
            if (prev[activeCanvasFolderId] === true) return prev;
            const next = { ...prev, [activeCanvasFolderId]: true };
            writeSidebarExpandedProjects(next);
            return next;
        });
    }, [activeCanvasFolderId]);

    const firstFolderId = projectGroups[0]?.folder.id ?? "";

    const flatBuckets = useMemo(() => {
        if (useProjectTreeMode) return [];
        if (groupBy === "status") {
            return buildStatusBuckets(sortedProjects, effectiveOnlyActive, activityByProject);
        }
        return buildTimeBuckets(effectiveOnlyActive ? [] : sortedProjects, {
            includeLive: true,
            liveProjects,
            idleCap: 14,
        });
    }, [activityByProject, effectiveOnlyActive, groupBy, liveProjects, sortedProjects, useProjectTreeMode]);

    const ungroupedTimeBuckets = useMemo(() => {
        if (!useProjectTreeMode) return [];
        const liveIdSet = new Set(liveProjects.map((project) => project.id));
        const nonLiveUngrouped = ungroupedCanvases.filter((project) => !liveIdSet.has(project.id));
        return buildTimeBuckets(nonLiveUngrouped, { includeLive: false, idleCap: 14 });
    }, [liveProjects, ungroupedCanvases, useProjectTreeMode]);

    if (collapsed) return null;

    const onStudioRoute = !isBrowserWorkspace() && (pathname === "/" || pathname === "/create" || pathname === "/launch");
    const onCanvasRoute = !isBrowserWorkspace() && isCanvasEditorPath(pathname);

    const closeMenu = (key?: string) => {
        setOpenMenuKey((current) => (!key || current === key ? null : current));
    };

    const handleOpenProject = (targetCanvasId: string, destination: "default" | "canvas" | "studio" = "default") => {
        closeMenu();
        onNavigate();
        markCanvasVisited(targetCanvasId);
        if (!isBrowserWorkspace() && destination === "studio") {
            void navigate(`/?canvasId=${encodeURIComponent(targetCanvasId)}`);
            return;
        }
        if (destination === "default" && onStudioRoute) {
            // 仅当目标项目存在 Agent 对话或正在运行 Agent/待确认，且并非重复点击当前已打开项目时，才留在 Agent 对话页。
            const alreadySelectedHere = activeCanvasId === targetCanvasId;
            const session = sessionsByCanvas[targetCanvasId];
            const hasActiveAgent = Boolean(session && (session.busy || session.phase === "approval"));
            const hasConversation = conversationCanvasIdSet.has(targetCanvasId);
            if (!alreadySelectedHere && (hasActiveAgent || hasConversation)) {
                void navigate(`/?canvasId=${encodeURIComponent(targetCanvasId)}`);
                return;
            }
        }
        void navigate(`/canvas/${encodeURIComponent(targetCanvasId)}`);
    };

    const handleOpenProjectInNewWindow = (targetCanvasId: string, title: string) => {
        closeMenu();
        markCanvasVisited(targetCanvasId);
        void openWorkspaceWindowWithFeedback({ path: `/canvas/${encodeURIComponent(targetCanvasId)}`, title }, message);
    };

    const handleSetArchived = async (project: CanvasProject, archived: boolean, rowKey: string) => {
        if (archivingProjectId === project.id) return;
        setArchivingProjectId(project.id);
        closeMenu(rowKey);
        try {
            await archiveWorkspaceProjectWithToast({
                id: project.id,
                title: resolveCanvasProjectDisplayTitle(project, localProjects),
                archived,
                isLive: Boolean(activityByProject.get(project.id)?.isLive),
            });
        } finally {
            setArchivingProjectId((current) => (current === project.id ? null : current));
        }
    };

    const startInlineRename = (kind: "project" | "folder", key: string, id: string, initialValue: string) => {
        renameCanceledRef.current = false;
        renameSavingRef.current = false;
        closeMenu();
        setEditingTarget({ kind, key, id, initialValue, value: initialValue });
    };

    const cancelInlineRename = () => {
        renameCanceledRef.current = true;
        setEditingTarget(null);
    };

    const commitInlineRename = async (expectedKey: string, hasLegacyCanvasTitle = false) => {
        if (renameCanceledRef.current || renameSavingRef.current || editingTarget?.key !== expectedKey) {
            renameCanceledRef.current = false;
            return;
        }
        renameSavingRef.current = true;
        const snapshot = editingTarget;
        const nextValue = snapshot.value.trim();
        setEditingTarget(null);
        try {
            if (!nextValue) return;
            if (snapshot.kind === "folder") {
                if (nextValue === snapshot.initialValue) return;
                await renameCanvasLibraryFolder(snapshot.id, nextValue);
            } else {
                if (nextValue === snapshot.initialValue && !hasLegacyCanvasTitle) return;
                await renameWorkspaceCanvasProject(snapshot.id, nextValue);
            }
        } catch (error) {
            showWorkspaceArchiveToast({
                kind: "error",
                title: error instanceof Error ? error.message : snapshot.kind === "folder" ? "重命名项目失败" : "重命名失败",
            });
        } finally {
            renameSavingRef.current = false;
        }
    };

    const handleChangeGroupBy = (next: SidebarProjectGroupBy) => {
        setGroupBy(next);
        writeStoredSidebarGroupBy(next);
    };

    const handleCreateFolder = async (moveCanvasId?: string) => {
        closeMenu();
        try {
            const folderId = await createCanvasLibraryFolder("未命名项目");
            if (groupBy !== "project") handleChangeGroupBy("project");
            setExpandedFolders((prev) => {
                const next = { ...prev, [folderId]: true };
                writeSidebarExpandedProjects(next);
                return next;
            });
            if (moveCanvasId) {
                await moveWorkspaceCanvasesToFolder([moveCanvasId], folderId);
            }
            const created = useCanvasStore.getState().folders.find((item) => item.id === folderId);
            if (created) startInlineRename("folder", `folder:${created.id}`, created.id, created.name);
        } catch (error) {
            showWorkspaceArchiveToast({
                kind: "error",
                title: error instanceof Error ? error.message : "新建项目失败",
            });
        }
    };

    const handleCreateCanvasInFolder = async (folder: CanvasFolder) => {
        if (creatingInFolderId === folder.id) return;
        closeMenu(`folder:${folder.id}`);
        setCreatingInFolderId(folder.id);
        try {
            const created = await createCanvasInProjectFolder(folder.id);
            setExpandedFolders((prev) => {
                const next = { ...prev, [folder.id]: true };
                writeSidebarExpandedProjects(next);
                return next;
            });
            handleOpenProject(created.id, "canvas");
        } catch (error) {
            showWorkspaceArchiveToast({
                kind: "error",
                title: error instanceof Error ? error.message : "新建画布失败，请重试",
            });
        } finally {
            setCreatingInFolderId((current) => (current === folder.id ? null : current));
        }
    };

    const handleMoveCanvasesToFolder = async (canvasIds: string[], targetFolderId?: string, rowKey?: string) => {
        if (rowKey) closeMenu(rowKey);
        const uniqueIds = [...new Set(canvasIds.filter(Boolean))];
        if (!uniqueIds.length) return;
        try {
            const moved = await moveWorkspaceCanvasesToFolder(uniqueIds, targetFolderId);
            if (moved.length === 0) return;
            if (targetFolderId) {
                setExpandedFolders((prev) => {
                    const next = { ...prev, [targetFolderId]: true };
                    writeSidebarExpandedProjects(next);
                    return next;
                });
                const folderName = folderNameById.get(targetFolderId);
                message.success(
                    moved.length > 1
                        ? `已将 ${moved.length} 张画布移入${folderName ? `「${folderName}」` : "项目"}`
                        : (folderName ? `已移入「${folderName}」` : "已移入项目"),
                );
            } else {
                message.success("已移出项目");
            }
        } catch (error) {
            showWorkspaceArchiveToast({
                kind: "error",
                title: error instanceof Error ? error.message : "移动画布失败",
            });
        }
    };

    const handleMoveCanvasToFolder = (project: CanvasProject, rowKey: string, targetFolderId?: string) =>
        handleMoveCanvasesToFolder([project.id], targetFolderId, rowKey);

    const handleDuplicateProject = async (project: CanvasProject) => {
        closeMenu();
        try {
            const title = resolveCanvasProjectDisplayTitle(project, localProjects);
            const { workspaceProjectId } = await duplicateWorkspaceCanvasProject(localProjects, { id: project.id, title });
            handleOpenProject(workspaceProjectId);
        } catch (error) {
            showWorkspaceArchiveToast({
                kind: "error",
                title: error instanceof Error ? error.message : "复制失败，请重试",
            });
        }
    };

    const runProjectTransfer = async (project: CanvasProject, kind: "download" | "export") => {
        closeMenu();
        if (busyProjectId === project.id) return;
        setBusyProjectId(project.id);
        try {
            if (kind === "download") await downloadWorkspaceCanvasMedia({ canvasId: project.id, message });
            else await exportWorkspaceCanvasBackup({ canvasId: project.id, message });
        } catch (error) {
            showWorkspaceArchiveToast({
                kind: "error",
                title: error instanceof Error ? error.message : kind === "download" ? "下载素材失败，请重试" : "导出失败，请重试",
            });
        } finally {
            setBusyProjectId((current) => (current === project.id ? null : current));
        }
    };

    const handleExportFolder = async (folder: CanvasFolder, canvasIds: string[]) => {
        closeMenu(`folder:${folder.id}`);
        if (!canvasIds.length || exportingFolderId === folder.id) return;
        setExportingFolderId(folder.id);
        try {
            let skippedCount = 0;
            const saved = await exportCanvasProjectsByIds(
                canvasIds,
                (id) => loadCanvasProjectForEditing(id),
                {
                    archiveTitle: `${folder.name}-${canvasIds.length}个画布`,
                    folders: localFolders,
                    allowMissingMedia: true,
                    onSkipped: (count) => { skippedCount = count; },
                },
            );
            if (saved !== "cancelled") {
                if (skippedCount > 0) message.warning(`已导出项目备份，自动跳过 ${skippedCount} 个缺失素材`);
                else if (saved === "saved" && isWailsNativeShell()) message.success("项目备份已保存");
            }
        } catch (error) {
            showWorkspaceArchiveToast({
                kind: "error",
                title: error instanceof Error ? error.message : "导出项目失败，请重试",
            });
        } finally {
            setExportingFolderId((current) => (current === folder.id ? null : current));
        }
    };

    const toggleFolderExpanded = (folderId: string) => {
        setExpandedFolders((prev) => {
            const current = resolveSidebarFolderExpanded(prev, folderId, activeCanvasFolderId, firstFolderId);
            const next = { ...prev, [folderId]: !current };
            writeSidebarExpandedProjects(next);
            return next;
        });
    };

    const handleChangeFolderSort = (folderId: string, mode: ProjectCanvasSortMode) => {
        closeMenu(`folder:${folderId}`);
        writeProjectSortMode(folderId, mode);
    };

    const groupMenuItems: MenuProps["items"] = [
        ...([
            ["project", "按项目"],
            ["time", "按时间"],
            ["status", "按状态"],
        ] as const).map(([key, label]) => ({
            key,
            label: (
                <span className="workspace-group-menu-row">
                    <span>{label}</span>
                    {groupBy === key ? <Check size={13} aria-hidden="true" /> : null}
                </span>
            ),
            onClick: () => handleChangeGroupBy(key),
        })),
        { type: "divider" },
        {
            key: "new-folder",
            icon: <FolderPlus size={13.5} strokeWidth={1.8} />,
            label: "新建项目",
            onClick: () => { void handleCreateFolder(); },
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

    const modeButtonLabel = effectiveOnlyActive
        ? "进行中"
        : groupBy === "status"
            ? "状态"
            : groupBy === "time"
                ? "时间"
                : "分组";

    const modeButtonIcon = groupBy === "status"
        ? <Layers size={11.5} strokeWidth={1.9} aria-hidden="true" />
        : useProjectTreeMode
            ? <FolderKanban size={11.5} strokeWidth={1.9} aria-hidden="true" />
            : <Clock size={11.5} strokeWidth={1.9} aria-hidden="true" />;

    const groupModeTrigger = (
        <Dropdown trigger={["click"]} placement="bottomRight" menu={{ items: groupMenuItems }}>
            <button
                type="button"
                className="workspace-project-group-mode-btn"
                aria-label="切换项目分组方式"
                title="切换项目分组方式（按项目 / 按时间 / 按状态）"
            >
                {modeButtonIcon}
                <span>{modeButtonLabel}</span>
            </button>
        </Dropdown>
    );

    const renderProjectRow = (
        project: CanvasProject,
        scopePrefix: string,
        options: { indented?: boolean; showParentTag?: boolean } = {},
    ) => {
        const rowKey = `${scopePrefix}:${project.id}`;
        const label = resolveCanvasProjectDisplayTitle(project, localProjects);
        const parentTag = options.showParentTag && project.folderId ? folderNameById.get(project.folderId) : undefined;
        const isEditing = editingTarget?.kind === "project" && editingTarget.key === rowKey;
        return (
            <WorkspaceProjectRow
                key={rowKey}
                project={project}
                allProjects={localProjects}
                folders={localFolders}
                activity={activityByProject.get(project.id)}
                isCurrent={activeCanvasId === project.id}
                indented={options.indented}
                projectBadge={parentTag}
                onCanvasRoute={onCanvasRoute}
                isMenuOpen={openMenuKey === rowKey}
                isEditing={isEditing}
                editingTitle={isEditing ? editingTarget.value : ""}
                isArchiving={archivingProjectId === project.id}
                isBusy={busyProjectId === project.id}
                onOpenMenuChange={(open) => setOpenMenuKey(open ? rowKey : openMenuKey === rowKey ? null : openMenuKey)}
                onEditingTitleChange={(value) => setEditingTarget((curr) => (curr?.key === rowKey ? { ...curr, value } : curr))}
                onStartRename={() => startInlineRename("project", rowKey, project.id, label)}
                onCommitRename={() => { void commitInlineRename(rowKey, Boolean(project.canvasTitle)); }}
                onCancelRename={cancelInlineRename}
                onOpen={handleOpenProject}
                onOpenInNewWindow={handleOpenProjectInNewWindow}
                onDuplicate={() => { void handleDuplicateProject(project); }}
                onDownloadMedia={() => { void runProjectTransfer(project, "download"); }}
                onExport={() => { void runProjectTransfer(project, "export"); }}
                onArchive={() => { void handleSetArchived(project, true, rowKey); }}
                onDelete={() => {
                    closeMenu(rowKey);
                    setDeletingProject({
                        id: project.id,
                        title: label,
                        canvasIds: [project.id],
                        inProject: Boolean(project.folderId && folderNameById.has(project.folderId)),
                    });
                }}
                onMoveToFolder={(targetFolderId) => { void handleMoveCanvasToFolder(project, rowKey, targetFolderId); }}
                onCreateFolderAndMove={() => { void handleCreateFolder(project.id); }}
            />
        );
    };

    const renderBucket = (bucket: ProjectBucket, options: { showModeTrigger?: boolean; showParentTag?: boolean } = {}) => {
        const isCollapsed = Boolean(collapsedGroups[bucket.key]);
        return (
            <div key={bucket.key} className="workspace-project-group">
                <div className="workspace-project-group-divider">
                    <button
                        type="button"
                        className="workspace-project-group-toggle"
                        aria-expanded={!isCollapsed}
                        onClick={() => setCollapsedGroups((prev) => ({ ...prev, [bucket.key]: !prev[bucket.key] }))}
                    >
                        <span>{bucket.label}</span>
                        {bucket.showCount ? <span className="workspace-project-group-count">{bucket.projects.length}</span> : null}
                        <ChevronDown
                            size={11}
                            strokeWidth={2}
                            className="workspace-project-group-chevron"
                            data-collapsed={isCollapsed ? "true" : "false"}
                            aria-hidden="true"
                        />
                    </button>
                    {options.showModeTrigger ? groupModeTrigger : null}
                </div>

                {!isCollapsed ? (
                    <div className="workspace-active-projects-list">
                        {bucket.projects.map((project) =>
                            renderProjectRow(project, bucket.key, { showParentTag: options.showParentTag }),
                        )}
                    </div>
                ) : null}
            </div>
        );
    };

    const hasLiveInTreeMode = useProjectTreeMode && liveProjects.length > 0;
    const deletingFolderActiveCount = deletingFolder
        ? localProjects.filter((project) => project.folderId === deletingFolder.id && !project.archivedAt).length
        : 0;

    return (
        <section className="workspace-active-projects" aria-label="项目列表">
            <WorkspaceSidebarApprovalTrigger count={pendingApprovals.length} currentCanvasId={activeCanvasId} />

            {useProjectTreeMode ? (
                <>
                    {hasLiveInTreeMode
                        ? renderBucket(
                              { key: "tree:live", label: "进行中", showCount: true, projects: liveProjects },
                              { showModeTrigger: true, showParentTag: true },
                          )
                        : null}

                    <div className="workspace-project-group">
                        <div className="workspace-project-group-divider">
                            <span className="workspace-project-group-label">
                                <span>项目</span>
                                <span className="workspace-project-group-count">{projectGroups.length}</span>
                            </span>
                            <div className="workspace-project-group-controls">
                                <Tooltip title="新建项目" mouseEnterDelay={0.35} placement="top">
                                    <button
                                        type="button"
                                        className="workspace-project-group-add-btn"
                                        aria-label="新建项目"
                                        onClick={() => { void handleCreateFolder(); }}
                                    >
                                        <Plus size={13} strokeWidth={2} aria-hidden="true" />
                                    </button>
                                </Tooltip>
                                {!hasLiveInTreeMode ? groupModeTrigger : null}
                            </div>
                        </div>

                        <div className="workspace-project-tree-list">
                            {projectGroups.length === 0 ? (
                                <button
                                    type="button"
                                    className="workspace-project-empty-create-btn"
                                    onClick={() => { void handleCreateFolder(); }}
                                >
                                    <FolderPlus size={14} strokeWidth={1.75} aria-hidden="true" />
                                    <span>新建项目，收纳多张画布</span>
                                </button>
                            ) : projectGroups.map(({ folder, canvases }) => {
                                const folderKey = `folder:${folder.id}`;
                                const isEditingFolder = editingTarget?.kind === "folder" && editingTarget.key === folderKey;
                                return (
                                    <WorkspaceProjectTreeGroup
                                        key={folder.id}
                                        folder={folder}
                                        canvases={canvases}
                                        allProjects={localProjects}
                                        activeCanvasId={activeCanvasId}
                                        expanded={resolveSidebarFolderExpanded(expandedFolders, folder.id, activeCanvasFolderId, firstFolderId)}
                                        sortMode={sortModesByFolder[folder.id] ?? "name"}
                                        activityByProject={activityByProject}
                                        isMenuOpen={openMenuKey === folderKey}
                                        isEditing={isEditingFolder}
                                        editingName={isEditingFolder ? editingTarget.value : ""}
                                        isCreatingCanvas={creatingInFolderId === folder.id}
                                        isExporting={exportingFolderId === folder.id}
                                        onToggleExpanded={() => toggleFolderExpanded(folder.id)}
                                        onOpenMenuChange={(open) => setOpenMenuKey(open ? folderKey : openMenuKey === folderKey ? null : openMenuKey)}
                                        onEditingNameChange={(value) => setEditingTarget((curr) => (curr?.key === folderKey ? { ...curr, value } : curr))}
                                        onStartRename={() => startInlineRename("folder", folderKey, folder.id, folder.name)}
                                        onCommitRename={() => { void commitInlineRename(folderKey); }}
                                        onCancelRename={cancelInlineRename}
                                        onCreateCanvas={() => { void handleCreateCanvasInFolder(folder); }}
                                        onChangeSortMode={(mode) => handleChangeFolderSort(folder.id, mode)}
                                        onExportProject={() => { void handleExportFolder(folder, canvases.map((item) => item.id)); }}
                                        onDeleteProject={() => {
                                            closeMenu(folderKey);
                                            setDeletingFolder({ id: folder.id, name: folder.name });
                                        }}
                                        onDropCanvases={(ids) => { void handleMoveCanvasesToFolder(ids, folder.id); }}
                                        renderCanvasRow={(canvas) => renderProjectRow(canvas, `tree:${folder.id}`, { indented: true })}
                                    />
                                );
                            })}
                        </div>
                    </div>

                    {ungroupedTimeBuckets.map((bucket) => renderBucket(bucket))}
                </>
            ) : flatBuckets.length === 0 ? (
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
                flatBuckets.map((bucket, index) =>
                    renderBucket(bucket, { showModeTrigger: index === 0, showParentTag: localFolders.length > 0 }),
                )
            )}

            {deletingProject ? (
                <CanvasDeleteConfirmation
                    title={`删除画布「${deletingProject.title}」？`}
                    description={
                        deletingProject.inProject
                            ? "只删除这一张画布，项目里的其他画布不受影响。"
                            : "将删除此画布，里面的节点和连线也会一起移除。"
                    }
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
                                if (remainingIds.length > 0) setDeletingProject({ ...target, canvasIds: remainingIds });
                            }
                            throw error;
                        } finally {
                            if (deletedIds.length > 0) {
                                void cleanupImages().catch((error) => {
                                    console.warn("画布删除后的本地媒体清理已跳过", error);
                                });
                                removeSelectedIds(deletedIds);
                                if (activeCanvasId === target.id || deletedIds.includes(activeCanvasId)) {
                                    void navigate("/", { replace: true });
                                }
                            }
                        }
                        message.success(`已删除画布「${target.title}」`);
                    }}
                />
            ) : null}

            {deletingFolder ? (
                <CanvasDeleteConfirmation
                    title={`删除项目「${deletingFolder.name}」？`}
                    description={
                        deletingFolderActiveCount > 0
                            ? `将删除此项目及其中 ${deletingFolderActiveCount} 张活跃画布（已归档画布不受影响，会自动转为未分组）。`
                            : "将删除此空项目，不影响其他画布。"
                    }
                    onCancel={() => setDeletingFolder(null)}
                    onConfirm={async () => {
                        const target = deletingFolder;
                        const { deletedCanvasIds } = await deleteWorkspaceProjectFolder(target.id, {
                            onPartialCleanup: (partialDeleted) => {
                                if (partialDeleted.includes(activeCanvasId)) {
                                    void navigate("/", { replace: true });
                                }
                            },
                        });
                        if (deletedCanvasIds.includes(activeCanvasId)) {
                            void navigate("/", { replace: true });
                        }
                        message.success(
                            deletedCanvasIds.length > 0
                                ? `已删除项目「${target.name}」及其中 ${deletedCanvasIds.length} 张画布`
                                : `已删除项目「${target.name}」`,
                        );
                    }}
                />
            ) : null}
        </section>
    );
}
