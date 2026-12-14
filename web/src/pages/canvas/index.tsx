import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { getCanvasHydrationHealth, subscribeCanvasHydrationHealth } from "@/services/canvas-hydration-health";
import { useNavigate, useSearchParams } from "react-router";
import { Alert, App, Button, Dropdown, Input } from "antd";
import { AppModal } from "@/components/ui/product/app-modal";
import { Archive, ArrowUpDown, Check, CheckSquare, Cloud, Download, FolderClock, FolderInput, FolderMinus, FolderPlus, Plus, Trash2, Upload } from "lucide-react";

import { CollectionGrid, PageHeader, WorkspacePage } from "@/components/layout/workspace-page";
import { archiveWorkspaceProjectWithToast } from "@/components/layout/workspace-archive-toast";
import { ExpandableSearch } from "@/components/layout/expandable-search";
import { WorkspaceLoadingState, WorkspaceState } from "@/components/layout/workspace-state";

import { CanvasFolderCard } from "@/components/canvas/canvas-folder-card";
import { CanvasDeleteConfirmation } from "@/components/canvas/canvas-delete-confirmation";
import { CanvasLibraryFolderTile } from "@/components/canvas/canvas-library-folder-tile";
import { ImportExistingCanvasesModal } from "@/components/canvas/import-existing-canvases-modal";
import { RecycleBinDialog } from "@/components/canvas/recycle-bin-dialog";
import { CloudSyncModal, useCloudSyncAvailable } from "@/components/cloud-sync/CloudSyncModal";
import { resolveCloudSyncAvailability, useCloudSyncAccountKey } from "@/components/cloud-sync/use-cloud-sync-available";
import { useOptionalBeefTVConnection } from "@/components/layout/beeftv-connection-provider";
import { navigateToSettings } from "@/lib/settings-navigation";
import { CreationConversationArchiveDrawer } from "@/pages/create/creation-conversation-archive-drawer";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { useCanvasUiStore } from "@/stores/canvas/use-canvas-ui-store";
import { canvasExportProgressLabel, exportCanvasProjectsByIds, type CanvasExportProgress } from "@/lib/canvas/canvas-export";
import { downloadCanvasProjectsMediaByIds } from "@/lib/canvas/canvas-batch-download";
import { restoreCanvasArchive } from "@/lib/canvas/canvas-archive-restore";
import {
    projectCanvasSortModeLabel,
    sortCanvasesInProject,
    useProjectCanvasSortModes,
    writeProjectSortMode,
    type ProjectCanvasSortMode,
} from "@/lib/canvas/canvas-project-groups";
import { createCanvasLibraryFolder, hydrateCanvasLibraryFolders, persistCanvasFolderCover, renameCanvasLibraryFolder } from "@/lib/canvas/canvas-folder-storage";
import { isWailsNativeShell } from "@/services/desktop-media-save";
import { openWorkspaceWindowWithFeedback } from "@/services/desktop-window";
import { loadCanvasProjectForEditing } from "@/services/local-workspace-sync";
import { beginLocalCanvasProject, hydrateLocalCanvasProjectsFromBackend } from "@/services/local-workspace-repository";
import {
    createCanvasInProjectFolder,
    deleteWorkspaceProjectFolder,
    duplicateWorkspaceCanvasProject,
    moveWorkspaceCanvasesToFolder,
} from "@/services/workspace-project-repository";
import {
    summarizeWorkspaceProjectActivity,
    useWorkspaceMultiProjectStore,
} from "@/stores/use-workspace-multi-project-store";
import type { CanvasLibrarySummary } from "@/services/api/workspace-data";
import { loadCanvasProjectPage } from "@/lib/workspace-route-modules";
import { useSyncProgressStore } from "@/stores/use-sync-progress-store";
import { useAppearanceStore } from "@/stores/use-appearance-store";
import { recordDiagnosticEvent } from "@/services/diagnostics/client-diagnostics";
import { previewNodesForWorkspaceProject, resolveCanvasProjectDisplayTitle } from "@/lib/canvas/canvas-workspace-project";

const CanvasDeleteProjectsDialog = lazy(() => import("@/components/canvas/canvas-delete-projects-dialog").then((module) => ({ default: module.CanvasDeleteProjectsDialog })));

export function canAutoOpenCanvasEntry(input: {
    hydrated: boolean;
    alreadyOpened: boolean;
    mode: string | null;
    canvasHealth: { loading: boolean; error: string };
}) {
    if (!input.hydrated || input.alreadyOpened) return false;
    if (input.mode !== "new" && input.mode !== "recent" && input.mode !== "handoff") return false;
    // A new local canvas can be created while older projects are still
    // hydrating. Waiting for every historical canvas leaves this route on
    // the loading screen when one large project or cache write is slow.
    if (input.mode !== "new" && (input.canvasHealth.loading || input.canvasHealth.error)) return false;
    return true;
}

export default function CanvasPage() {
    const canvasHealth = useSyncExternalStore(subscribeCanvasHydrationHealth, getCanvasHydrationHealth);
    const { message } = App.useApp();
    const brandName = useAppearanceStore((state) => state.appearance.brandName);
    const navigate = useNavigate();
    const [searchParams, setSearchParams] = useSearchParams();
    const inputRef = useRef<HTMLInputElement>(null);
    const autoOpenRef = useRef(false);
    const [keyword, setKeyword] = useState("");
    const [folderFilter, setFolderFilter] = useState("all");
    const archivedView = searchParams.get("archived") === "1";
    const setArchivedView = useCallback((next: boolean) => {
        setSearchParams((prev) => {
            const updated = new URLSearchParams(prev);
            if (next) updated.set("archived", "1");
            else updated.delete("archived");
            return updated;
        }, { replace: true });
    }, [setSearchParams]);
    const [folderDialogOpen, setFolderDialogOpen] = useState(false);
    const [folderName, setFolderName] = useState("");
    const [editingFolderId, setEditingFolderId] = useState<string | null>(null);
    const [deletingFolder, setDeletingFolder] = useState<{ id: string; name: string } | null>(null);
    const sortModesByFolder = useProjectCanvasSortModes();
    const [batchMoving, setBatchMoving] = useState(false);
    const [organizeMode, setOrganizeMode] = useState(false);
    const [importExistingOpen, setImportExistingOpen] = useState(false);
    const loadMoreRef = useRef<HTMLDivElement>(null);
    const [loadedProjectCount, setLoadedProjectCount] = useState(50);
    const [creationError, setCreationError] = useState(false);
    const [coverError, setCoverError] = useState("");
    const exportController = useRef<AbortController | null>(null);
    const [exportProgress, setExportProgress] = useState<CanvasExportProgress | null>(null);
    const [exportError, setExportError] = useState("");
    useEffect(() => () => exportController.current?.abort(), []);
    const hydrated = useCanvasStore((state) => state.hydrated);
    const localProjects = useCanvasStore((state) => state.projects);
    const folders = useCanvasStore((state) => state.folders);
    useEffect(() => {
        if (!hydrated) return;
        void hydrateLocalCanvasProjectsFromBackend();
        void hydrateCanvasLibraryFolders().catch((error) => {
            message.error(error instanceof Error ? error.message : "项目列表读取失败");
        });
    }, [hydrated, message]);
    const projects = useMemo<CanvasLibrarySummary[]>(() => (
        localProjects.map((project) => ({
            ...project,
            title: resolveCanvasProjectDisplayTitle(project, localProjects),
            nodeCount: project.summaryNodeCount ?? project.nodes.length,
            previewNodes: previewNodesForWorkspaceProject(localProjects, project.id),
        }))
    ), [localProjects]);
    const activeProjects = useMemo(() => projects.filter((project) => !project.archivedAt), [projects]);
    const archivedProjects = useMemo(() => projects.filter((project) => Boolean(project.archivedAt)), [projects]);
    const sessionsByCanvas = useWorkspaceMultiProjectStore((state) => state.sessionsByCanvas);
    const activeTasksByCanvas = useWorkspaceMultiProjectStore((state) => state.activeTasksByCanvas);
    const unreadCompletedIds = useWorkspaceMultiProjectStore((state) => state.unreadCompletedIds);
    const liveProjectIds = useMemo(() => {
        const unreadSet = new Set(unreadCompletedIds);
        const ids = new Set<string>();
        for (const project of projects) {
            const activity = summarizeWorkspaceProjectActivity({
                projectId: project.id,
                memberCanvasIds: [project.id],
                sessionsByCanvas,
                activeTasksByCanvas,
                unreadSet,
            });
            if (activity.isLive) ids.add(project.id);
        }
        return ids;
    }, [activeTasksByCanvas, projects, sessionsByCanvas, unreadCompletedIds]);
    const selectedIds = useCanvasUiStore((state) => state.selectedProjectIds);
    const setSelectedIds = useCanvasUiStore((state) => state.setSelectedProjectIds);
    const clearSelectedIds = useCanvasUiStore((state) => state.clearSelectedProjectIds);
    const deleteDialogOpen = useCanvasUiStore((state) => state.deleteProjectIds.length > 0);
    const setDeleteIds = useCanvasUiStore((state) => state.setDeleteProjectIds);
    const selectedCanvasIds = useMemo(() => {
        const known = new Set(localProjects.map((project) => project.id));
        return [...new Set(selectedIds.filter((id) => known.has(id)))];
    }, [localProjects, selectedIds]);
    const deleteSelectedProjects = () => {
        setDeleteIds(selectedCanvasIds);
    };
    const [historyOpen, setHistoryOpen] = useState(() => searchParams.get("history") === "all" || searchParams.get("history") === "deleted");
    const [legacyArchiveOpen, setLegacyArchiveOpen] = useState(false);
    const [cloudSyncOpen, setCloudSyncOpen] = useState(false);
    const beeftvConn = useOptionalBeefTVConnection();
    const cloudSyncAccountKey = useCloudSyncAccountKey();
    const cloudSyncAvailable = useCloudSyncAvailable();

    useEffect(() => {
        if (!hydrated || searchParams.get("panel") !== "cloud-sync") return;
        if (beeftvConn?.loading) return;
        const clearPanelParam = () => {
            setSearchParams((prev) => {
                if (prev.get("panel") !== "cloud-sync") return prev;
                const next = new URLSearchParams(prev);
                next.delete("panel");
                return next;
            }, { replace: true });
        };
        if (!cloudSyncAccountKey) {
            clearPanelParam();
            navigateToSettings({ section: "account" });
            message.info("登录 BeefTV 账号即可免费启用画布云同步");
            return;
        }
        let cancelled = false;
        void resolveCloudSyncAvailability(cloudSyncAccountKey).then((enabled) => {
            if (cancelled) return;
            clearPanelParam();
            if (enabled) {
                setCloudSyncOpen(true);
            } else {
                message.info("当前账号暂未开通画布云同步");
            }
        });
        return () => {
            cancelled = true;
        };
    }, [beeftvConn?.loading, cloudSyncAccountKey, hydrated, message, searchParams, setSearchParams]);

    const mode = searchParams.get("mode");
    const agentMode = mode === "new" || mode === "recent" || mode === "choose";
    const handoffMode = mode === "handoff";
    const forwardedQuery = agentMode || handoffMode || searchParams.get("agent") === "1" ? `?${searchParams.toString()}` : "";
    const preloadProject = useCallback(() => {
        void loadCanvasProjectPage();
    }, []);
    const enterProject = useCallback(
        (id: string, replace = false) => {
            preloadProject();
            navigate(`/canvas/${id}${forwardedQuery}`, { replace });
        },
        [forwardedQuery, navigate, preloadProject],
    );
    const activeFolder = archivedView || folderFilter === "all" ? undefined : folders.find((folder) => folder.id === folderFilter);
    const effectiveFolderFilter = activeFolder ? activeFolder.id : "all";
    const activeFolderSortMode: ProjectCanvasSortMode = activeFolder ? (sortModesByFolder[activeFolder.id] ?? "name") : "updated";
    useEffect(() => {
        if (!hydrated || archivedView || folderFilter === "all" || activeFolder) return;
        setFolderFilter("all");
    }, [activeFolder, archivedView, folderFilter, hydrated]);
    const createAndEnter = () => {
        setCreationError(false);
        if (activeFolder) {
            void createCanvasInProjectFolder(activeFolder.id)
                .then((created) => {
                    if (searchParams.get("stay") !== "1") enterProject(created.id, searchParams.get("assetPicker") === "1");
                })
                .catch((error) => {
                    setCreationError(true);
                    message.error(error instanceof Error ? error.message : "创建画布失败，请重试");
                });
            return;
        }
        const { id, saved } = beginLocalCanvasProject("未命名画布");
        void saved.then(() => {
            // Only enter after the desktop repository has accepted the new canvas.
            if (searchParams.get("stay") !== "1") enterProject(id, searchParams.get("assetPicker") === "1");
        }).catch((error) => {
            setCreationError(true);
            message.error(error instanceof Error ? error.message : "创建项目失败，请重试");
        });
    };
    const duplicateCanvasProject = useCallback(async (project: CanvasLibrarySummary) => {
        try {
            const { workspaceProjectId } = await duplicateWorkspaceCanvasProject(localProjects, project);
            message.success("项目副本已创建");
            enterProject(workspaceProjectId);
        } catch (error) {
            message.error(error instanceof Error ? error.message : "复制项目失败，请重试");
        }
    }, [enterProject, localProjects, message]);
    const toggleProjectArchive = useCallback(async (project: Pick<CanvasLibrarySummary, "id" | "title" | "archivedAt">, forceNext?: boolean) => {
        const nextArchived = forceNext ?? !project.archivedAt;
        await archiveWorkspaceProjectWithToast({
            id: project.id,
            title: project.title,
            archived: nextArchived,
            isLive: liveProjectIds.has(project.id),
        });
    }, [liveProjectIds]);
    const filteredProjects = useMemo(() => {
        const query = keyword.trim().toLowerCase();
        if (archivedView) {
            const values = query
                ? archivedProjects.filter((project) => project.title.toLowerCase().includes(query))
                : [...archivedProjects];
            values.sort((a, b) => new Date(b.archivedAt || b.updatedAt).getTime() - new Date(a.archivedAt || a.updatedAt).getTime());
            return values;
        }
        // The root library represents uncategorized work alongside folder tiles.
        // Categorized projects must disappear from the root after being moved and
        // only reappear when their folder is opened.
        const scoped = activeProjects.filter((project) => (effectiveFolderFilter === "all" ? !project.folderId : project.folderId === effectiveFolderFilter));
        const values = query ? scoped.filter((project) => project.title.toLowerCase().includes(query)) : [...scoped];
        if (activeFolder) {
            return sortCanvasesInProject(values, activeFolderSortMode, localProjects);
        }
        values.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
        return values;
    }, [activeFolder, activeFolderSortMode, activeProjects, archivedProjects, archivedView, effectiveFolderFilter, keyword, localProjects]);
    const visibleProjects = filteredProjects.slice(0, loadedProjectCount);
    const hasMore = visibleProjects.length < filteredProjects.length;
    // Folder tiles belong to the root library only. Once a folder is opened,
    // the grid represents that folder's contents; rendering the active folder
    // tile again makes an empty folder look like it contains itself.
    const visibleFolders = !archivedView && effectiveFolderFilter === "all" ? folders : [];
    const ungroupedActiveProjects = useMemo(
        () => activeProjects.filter((project) => !project.folderId),
        [activeProjects],
    );
    const batchMoveTargetFolders = useMemo(
        () => (activeFolder ? folders.filter((folder) => folder.id !== activeFolder.id) : folders),
        [activeFolder, folders],
    );
    const folderCanvasCount = useMemo(() => {
        const counts = new Map<string, number>();
        for (const project of activeProjects) {
            if (!project.folderId) continue;
            counts.set(project.folderId, (counts.get(project.folderId) ?? 0) + 1);
        }
        return counts;
    }, [activeProjects]);
    const moveCanvasIdsIntoFolder = useCallback(async (canvasIds: string[], targetFolderId?: string, createNewProject?: boolean): Promise<boolean> => {
        const uniqueIds = [...new Set(canvasIds.filter(Boolean))];
        if (!uniqueIds.length || batchMoving) return false;
        setBatchMoving(true);
        try {
            let resolvedFolderId = targetFolderId;
            if (createNewProject) {
                resolvedFolderId = await createCanvasLibraryFolder("未命名项目");
            }
            const moved = await moveWorkspaceCanvasesToFolder(uniqueIds, resolvedFolderId);
            if (moved.length === 0 && !createNewProject) {
                return false;
            }
            clearSelectedIds();
            setOrganizeMode(false);
            if (resolvedFolderId) {
                const folderTitle = useCanvasStore.getState().folders.find((item) => item.id === resolvedFolderId)?.name;
                if (moved.length > 0) {
                    message.success(`已将 ${moved.length} 张画布移入${folderTitle ? `「${folderTitle}」` : "项目"}`);
                }
                if (createNewProject) {
                    setFolderName("未命名项目");
                    setEditingFolderId(resolvedFolderId);
                    setFolderDialogOpen(true);
                }
            } else if (moved.length > 0) {
                message.success(`已将 ${moved.length} 张画布移出项目`);
            }
            return true;
        } catch (error) {
            message.error(error instanceof Error ? error.message : "移动画布失败");
            return false;
        } finally {
            setBatchMoving(false);
        }
    }, [batchMoving, clearSelectedIds, message]);
    const batchMoveSelected = useCallback(
        (targetFolderId?: string, createNewProject?: boolean) =>
            moveCanvasIdsIntoFolder(selectedCanvasIds, targetFolderId, createNewProject),
        [moveCanvasIdsIntoFolder, selectedCanvasIds],
    );
    const saveFolderRename = () => {
        const nextName = folderName.trim() || "未命名项目";
        const id = editingFolderId;
        setFolderName("");
        setEditingFolderId(null);
        setFolderDialogOpen(false);
        if (!id) return;
        void renameCanvasLibraryFolder(id, nextName).catch((error) => {
            message.error(error instanceof Error ? error.message : "项目没有保存成功");
        });
    };
    useEffect(() => {
        setLoadedProjectCount(50);
    }, [archivedView, folderFilter, keyword]);
    useEffect(() => {
        clearSelectedIds();
        setOrganizeMode(false);
        setImportExistingOpen(false);
    }, [archivedView, clearSelectedIds, folderFilter]);
    useEffect(() => {
        const node = loadMoreRef.current;
        if (!node || !hasMore) return;
        const observer = new IntersectionObserver(
            ([entry]) => {
                if (!entry?.isIntersecting) return;
                setLoadedProjectCount((count) => Math.min(count + 50, filteredProjects.length));
            },
            { rootMargin: "600px" },
        );
        observer.observe(node);
        return () => observer.disconnect();
    }, [filteredProjects.length, visibleProjects.length, hasMore]);
    const exportCanvasByIds = async (canvasIds: readonly string[], archiveTitle?: string) => {
        if (exportController.current || !canvasIds.length) return;
        const controller = new AbortController();
        exportController.current = controller;
        setExportError("");
        setExportProgress({ phase: "loading" });
        try {
            let skippedCount = 0;
            const saved = await exportCanvasProjectsByIds(
                canvasIds,
                (id) => loadCanvasProjectForEditing(id),
                {
                    archiveTitle: archiveTitle || `${brandName}画布-${canvasIds.length}个画布`,
                    folders,
                    allowMissingMedia: true,
                    signal: controller.signal,
                    onProgress: setExportProgress,
                    onSkipped: (count) => { skippedCount = count; },
                },
            );
            if (saved !== "cancelled") {
                if (skippedCount > 0) message.warning(`已导出备份，已自动跳过 ${skippedCount} 个缺失或无法读取的素材`);
                else if (saved === "saved" && isWailsNativeShell()) message.success("已保存到所选位置");
            }
        } catch (error) {
            if (controller.signal.aborted) {
                recordDiagnosticEvent({ category: "action", level: "info", code: "canvas_export_cancelled", message: "已取消画布导出" });
            } else {
                setExportError(error instanceof Error ? error.message : "导出失败，请重试");
                recordDiagnosticEvent({ category: "action", level: "error", code: "canvas_export_failed", message: "画布导出失败" });
            }
        } finally {
            exportController.current = null;
            setExportProgress(null);
        }
    };
    const exportSelected = () => exportCanvasByIds([...new Set(selectedIds.filter(Boolean))]);
    const exportWorkspaceProject = (project: CanvasLibrarySummary) => {
        return exportCanvasByIds([project.id], `${project.title || brandName}-项目备份`);
    };
    const downloadWorkspaceProjectMedia = (project: CanvasLibrarySummary) => {
        return downloadCanvasProjectsMediaByIds(
            [project.id],
            async (id) => {
                const cached = useCanvasStore.getState().openProject(id);
                return cached && !cached.summaryOnly ? cached : loadCanvasProjectForEditing(id);
            },
            message,
        );
    };
    const exportFolderProjects = (folder: { id: string; name: string }) => {
        const ids = [...new Set(activeProjects.filter((project) => project.folderId === folder.id).map((project) => project.id))];
        if (!ids.length) {
            message.info("当前项目暂无可导出的画布");
            return Promise.resolve();
        }
        return exportCanvasByIds(ids, `${folder.name}-${ids.length}张画布`);
    };
    const importCanvas = async (file?: File) => {
        if (!file) return;
        const hideLoading = message.loading({ content: "正在解压并准备导入画布...", duration: 0 });
        try {
            const result = await restoreCanvasArchive(file, {
                onProjectProgress: (projectId, progress) => {
                    useSyncProgressStore.getState().setProjectProgress(projectId, progress);
                },
            });
            hideLoading();
            if (result.skippedFiles?.length) {
                message.warning(`已导入 ${result.count} 个画布，跳过 ${result.skippedFiles.length} 项缺失内容`);
            } else {
                message.success(result.storage === "backend"
                    ? `已导入 ${result.count} 个画布`
                    : `已导入 ${result.count} 个画布并保存到本地`);
            }
        } catch (error) {
            hideLoading();
            console.error("导入画布失败", error);
            message.error(error instanceof Error ? `导入失败：${error.message}` : "导入失败，请选择有效的画布压缩包");
        } finally {
            if (inputRef.current) inputRef.current.value = "";
        }
    };

    useEffect(() => {
        if (!canAutoOpenCanvasEntry({ hydrated, alreadyOpened: autoOpenRef.current, mode, canvasHealth })) return;
        autoOpenRef.current = true;
        const recentTarget = activeProjects[0]?.id || projects[0]?.id;
        if (mode === "recent" && recentTarget) {
            enterProject(recentTarget);
            return;
        }
        const { id, saved } = beginLocalCanvasProject("未命名画布");
        void saved.then(() => enterProject(id, searchParams.get("assetPicker") === "1")).catch((error) => {
            setCreationError(true);
            message.error(error instanceof Error ? error.message : "创建项目失败，请重试");
        });
    }, [activeProjects, hydrated, message, mode, projects, canvasHealth, enterProject, searchParams]);

    if (!creationError && !canvasHealth.error && (mode === "new" || mode === "recent" || mode === "handoff")) return <main className="flex h-full items-center justify-center bg-background text-sm text-stone-500">正在打开画布...</main>;

    return (
        <WorkspacePage className="studio-collection-page lib-tv-project-page">
            <PageHeader
                title={archivedView ? "已归档" : activeFolder?.name || "全部项目"}
                leading={archivedView ? (
                    <button type="button" className="libtv-project-breadcrumb-button" onClick={() => setArchivedView(false)}>全部项目 /</button>
                ) : activeFolder ? (
                    <button type="button" className="libtv-project-breadcrumb-button" onClick={() => setFolderFilter("all")}>全部项目 /</button>
                ) : undefined}
                actions={(
                    <div className="libtv-project-actions">
                    <ExpandableSearch value={keyword} placeholder={archivedView ? "搜索已归档项目" : "搜索项目"} onChange={setKeyword} />
                    <Button
                        icon={<Archive />}
                        type={archivedView ? "primary" : "default"}
                        aria-pressed={archivedView}
                        onClick={() => {
                            if (archivedView) {
                                setArchivedView(false);
                            } else {
                                setFolderFilter("all");
                                setArchivedView(true);
                            }
                        }}
                    >
                        {archivedProjects.length > 0 ? `已归档 (${archivedProjects.length})` : "已归档"}
                    </Button>
                    {cloudSyncAvailable ? <Button icon={<Cloud />} disabled={!hydrated} onClick={() => setCloudSyncOpen(true)}>云同步</Button> : null}
                    <Button icon={<Upload />} disabled={!hydrated} onClick={() => inputRef.current?.click()}>导入画布</Button>
                    <Button icon={<FolderClock />} onClick={() => setLegacyArchiveOpen(true)}>旧创作对话</Button>
                    <Button icon={<Trash2 />} onClick={() => setHistoryOpen(true)}>回收站</Button>
                    {!archivedView && (organizeMode || visibleProjects.length > 0) ? (
                        <Button
                            icon={<CheckSquare className="size-3.5" />}
                            type={organizeMode ? "primary" : "default"}
                            disabled={!hydrated}
                            onClick={() => {
                                setOrganizeMode((prev) => {
                                    if (prev) clearSelectedIds();
                                    return !prev;
                                });
                            }}
                        >
                            {organizeMode ? "完成整理" : "整理画布"}
                        </Button>
                    ) : null}
                    {!archivedView && activeFolder && ungroupedActiveProjects.length > 0 ? (
                        <Button
                            icon={<FolderInput className="size-3.5" />}
                            disabled={!hydrated}
                            onClick={() => setImportExistingOpen(true)}
                        >
                            移入已有画布
                        </Button>
                    ) : null}
                    {!archivedView && activeFolder ? (
                        <Dropdown
                            trigger={["click"]}
                            placement="bottomRight"
                            menu={{
                                items: (["name", "updated", "created"] as const).map((sortKey) => ({
                                    key: sortKey,
                                    label: (
                                        <span className="workspace-group-menu-row">
                                            <span>{projectCanvasSortModeLabel(sortKey)}</span>
                                            {activeFolderSortMode === sortKey ? <Check size={13} aria-hidden="true" /> : null}
                                        </span>
                                    ),
                                    onClick: () => { writeProjectSortMode(activeFolder.id, sortKey); },
                                })),
                            }}
                        >
                            <Button icon={<ArrowUpDown />}>{projectCanvasSortModeLabel(activeFolderSortMode)}</Button>
                        </Dropdown>
                    ) : null}
                    {!archivedView && !activeFolder ? (
                        <Button icon={<FolderPlus />} disabled={!hydrated} onClick={() => {
                            void createCanvasLibraryFolder("未命名项目").then((newId) => {
                                setFolderName("未命名项目");
                                setEditingFolderId(newId);
                                setFolderDialogOpen(true);
                            }).catch((error) => {
                                message.error(error instanceof Error ? error.message : "项目没有保存成功");
                            });
                        }}>新建项目</Button>
                    ) : null}
                    </div>
                )}
            />

            <div className="collection-content">
                {organizeMode || selectedIds.length || exportProgress ? (
                    <div className="collection-selection-bar">
                        <strong className="mr-auto font-medium">
                            {exportProgress
                                ? "正在导出画布"
                                : selectedCanvasIds.length > 0
                                    ? `已选 ${selectedCanvasIds.length} 张画布`
                                    : activeFolder
                                        ? "点选画布可批量移至其他项目、移出项目或导出"
                                        : "点选画布可批量归入项目，也可直接拖到项目卡片上"}
                        </strong>
                        {!archivedView && !exportProgress && visibleProjects.length > 0 ? (
                            <Button
                                size="small"
                                disabled={!hydrated || batchMoving}
                                onClick={() => {
                                    const visibleIds = visibleProjects.map((item) => item.id);
                                    const allSelected = visibleIds.every((id) => selectedIds.includes(id));
                                    if (allSelected) clearSelectedIds();
                                    else setSelectedIds(visibleIds);
                                }}
                            >
                                {visibleProjects.every((item) => selectedIds.includes(item.id)) ? "取消全选" : "全选本页"}
                            </Button>
                        ) : null}
                        {!archivedView && !exportProgress ? (
                            <Dropdown
                                trigger={["click"]}
                                placement="bottomRight"
                                disabled={!hydrated || selectedCanvasIds.length === 0}
                                menu={{
                                    items: [
                                        ...batchMoveTargetFolders.map((folder) => ({
                                            key: `batch-move:${folder.id}`,
                                            label: folder.name,
                                            onClick: () => { void batchMoveSelected(folder.id); },
                                        })),
                                        ...(activeFolder
                                            ? [
                                                  ...(batchMoveTargetFolders.length > 0 ? [{ type: "divider" as const }] : []),
                                                  {
                                                      key: "batch-move:root",
                                                      icon: <FolderMinus size={14} />,
                                                      label: "移出项目（设为散画布）",
                                                      onClick: () => { void batchMoveSelected(undefined); },
                                                  },
                                              ]
                                            : []),
                                        ...(batchMoveTargetFolders.length > 0 || activeFolder ? [{ type: "divider" as const }] : []),
                                        {
                                            key: "batch-move:new",
                                            icon: <FolderPlus size={14} />,
                                            label: "新建项目并移入",
                                            onClick: () => { void batchMoveSelected(undefined, true); },
                                        },
                                    ],
                                }}
                            >
                                <Button size="small" type={selectedCanvasIds.length > 0 ? "primary" : "default"} disabled={!hydrated || selectedCanvasIds.length === 0} loading={batchMoving} icon={<FolderInput className="size-3.5" />}>
                                    移入项目
                                </Button>
                            </Dropdown>
                        ) : null}
                        <Button size="small" aria-label="导出" disabled={!hydrated || batchMoving || selectedCanvasIds.length === 0} loading={Boolean(exportProgress)} icon={<Download className="size-3.5" />} onClick={() => void exportSelected()}>
                            导出
                        </Button>
                        {exportProgress ? <>
                            <span className="text-sm text-foreground/65" role="status" aria-live="polite">{canvasExportProgressLabel(exportProgress)}</span>
                            <Button size="small" disabled={exportProgress.phase === "saving"} onClick={() => exportController.current?.abort()}>取消导出</Button>
                        </> : null}
                        <Button size="small" danger disabled={!hydrated || batchMoving || Boolean(exportProgress) || selectedCanvasIds.length === 0} onClick={deleteSelectedProjects}>
                            删除
                        </Button>
                    </div>
                ) : null}

                {exportError ? <p role="alert" className="mb-4 whitespace-pre-wrap break-words text-sm text-destructive">{exportError}</p> : null}
                {coverError ? (
                    <div className="sticky top-2 z-10 mb-4">
                        <Alert type="error" title={coverError} showIcon closable={{ closeIcon: true, onClose: () => setCoverError("") }} />
                    </div>
                ) : null}

                {canvasHealth.error ? <div role="alert" className="mb-4 flex flex-wrap items-center gap-3 text-sm"><span>{canvasHealth.error}</span><Button loading={canvasHealth.loading} onClick={() => void hydrateLocalCanvasProjectsFromBackend()}>重试加载</Button></div> : null}
                {!hydrated ? (
                    <WorkspaceLoadingState label="正在恢复画布" detail="读取本地工作区画布" />
                ) : visibleProjects.length || (!archivedView && !keyword) ? (
                    <CollectionGrid className="canvas-collection-grid">
                        {!archivedView ? (
                            <div className="libtv-create-project-entry">
                                <article className="libtv-create-project-card" role="button" tabIndex={0} onClick={createAndEnter} onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); createAndEnter(); } }}>
                                    <div className="libtv-create-project-icon"><Plus /></div>
                                    <strong>{activeFolder ? "新建画布" : "开始创作"}</strong>
                                </article>
                                <p className="libtv-create-project-subtitle">{activeFolder ? "在此项目新建画布" : "创建新的空白画布"}</p>
                            </div>
                        ) : null}
                        {visibleFolders.map((folder) => <CanvasLibraryFolderTile key={folder.id} folder={folder} canvasCount={folderCanvasCount.get(folder.id) ?? 0} onOpen={() => setFolderFilter(folder.id)} onRename={() => { setFolderName(folder.name); setEditingFolderId(folder.id); setFolderDialogOpen(true); } } onExport={() => void exportFolderProjects(folder)} onDelete={() => setDeletingFolder({ id: folder.id, name: folder.name })}
                            onDropCanvases={(ids) => { void moveCanvasIdsIntoFolder(ids, folder.id); }}
                            onCoverError={(error) => setCoverError(error && `「${folder.name}」：${error}`)} onCoverChange={(dataUrl) => {
                            void persistCanvasFolderCover(folder.id, dataUrl).then(() => {
                                message.success("项目封面已更新");
                            }).catch((error) => {
                                message.error(error instanceof Error ? error.message : "封面没有保存成功");
                            });
                        }} />)}
                        {visibleProjects.map((project) => (
                            <CanvasFolderCard
                                key={project.id}
                                project={project}
                                organizeMode={organizeMode}
                                onCoverError={(error) => setCoverError(error && `「${project.title}」：${error}`)}
                                folders={folders}
                                onMoveToFolder={(folderId) => {
                                    void moveCanvasIdsIntoFolder([project.id], folderId);
                                }}
                                onDuplicate={() => duplicateCanvasProject(project)}
                                onDownloadMedia={() => { void downloadWorkspaceProjectMedia(project); }}
                                onExport={() => exportWorkspaceProject(project)}
                                onToggleArchive={() => toggleProjectArchive(project)}
                                onDelete={() => {
                                    setDeleteIds([project.id]);
                                }}
                                onOpenInNewWindow={() => {
                                    void openWorkspaceWindowWithFeedback(
                                        { path: `/canvas/${encodeURIComponent(project.id)}`, title: project.title },
                                        message,
                                    );
                                }}
                                onClick={() => enterProject(project.id)}
                                onPrefetch={preloadProject}
                            />
                        ))}
                    </CollectionGrid>
                ) : (
                    <WorkspaceState
                        icon="canvas"
                        title={
                            canvasHealth.error
                                ? "项目暂时无法加载"
                                : archivedView
                                    ? (keyword ? "没有匹配的已归档项目" : "暂无已归档项目")
                                    : (keyword || effectiveFolderFilter !== "all" ? "没有匹配的项目" : "让第一个想法落在画布上")
                        }
                        description={
                            canvasHealth.error
                                || (archivedView
                                    ? (keyword ? "换一个名称试试。" : "在左侧栏或项目卡片中归档的项目会收纳在这里，画布与对话记录都会完整保留。")
                                    : (keyword || effectiveFolderFilter !== "all" ? "换一个名称或重置筛选条件。" : "图片、分镜和灵感，都可以在这里自由组织。"))
                        }
                        action={
                            canvasHealth.error
                                ? <Button loading={canvasHealth.loading} onClick={() => void hydrateLocalCanvasProjectsFromBackend()}>重试加载</Button>
                                : archivedView
                                    ? (!keyword ? <Button onClick={() => setArchivedView(false)}>返回全部项目</Button> : undefined)
                                    : (!keyword && effectiveFolderFilter === "all" ? <Button type="primary" icon={<Plus />} disabled={!hydrated} onClick={createAndEnter}>新建项目</Button> : undefined)
                        }
                    />
                )}
                {hydrated && visibleProjects.length && hasMore ? (
                    <div ref={loadMoreRef} className="library-load-more" aria-live="polite">
                        继续下滑加载更多
                    </div>
                ) : null}
            </div>

            <input ref={inputRef} type="file" accept="application/zip,.zip" className="hidden" onChange={(event) => void importCanvas(event.target.files?.[0])} />
            <AppModal
                className="libtv-folder-dialog"
                wrapClassName="libtv-folder-dialog-wrap"
                title="命名项目"
                open={folderDialogOpen}
                okText="保存"
                okButtonProps={{ type: "default" }}
                cancelText="取消"
                onCancel={() => { setFolderDialogOpen(false); setEditingFolderId(null); setFolderName(""); }}
                onOk={saveFolderRename}
            >
                <Input autoFocus value={folderName} placeholder="例如：霸总短剧 / 品牌广告系列" onFocus={(event) => event.currentTarget.select()} onChange={(event) => setFolderName(event.target.value)} onPressEnter={saveFolderRename} />
            </AppModal>
            <RecycleBinDialog open={historyOpen} onClose={() => setHistoryOpen(false)} />
            <CloudSyncModal
                open={cloudSyncOpen}
                onClose={() => setCloudSyncOpen(false)}
            />
            {activeFolder ? (
                <ImportExistingCanvasesModal
                    open={importExistingOpen}
                    folderName={activeFolder.name}
                    canvases={ungroupedActiveProjects}
                    moving={batchMoving}
                    onCancel={() => setImportExistingOpen(false)}
                    onConfirm={async (ids) => {
                        const ok = await moveCanvasIdsIntoFolder(ids, activeFolder.id);
                        if (ok) setImportExistingOpen(false);
                    }}
                />
            ) : null}
            {legacyArchiveOpen ? <CreationConversationArchiveDrawer onClose={() => setLegacyArchiveOpen(false)} /> : null}
            {deletingFolder ? <CanvasDeleteConfirmation title={`删除项目「${deletingFolder.name}」？`}
                description={`将删除此项目及其中 ${localProjects.filter((project) => project.folderId === deletingFolder.id && !project.archivedAt).length} 张活跃画布，画布里的节点和连线也会一起移除（已归档画布不受影响，会自动转为未分组）。`}
                onCancel={() => setDeletingFolder(null)} onConfirm={async () => {
                    const folderId = deletingFolder.id;
                    const { deletedCanvasIds } = await deleteWorkspaceProjectFolder(folderId);
                    message.success(deletedCanvasIds.length ? `已删除项目及其中 ${deletedCanvasIds.length} 张画布` : "项目已删除");
                }} /> : null}
            {deleteDialogOpen ? <Suspense fallback={null}><CanvasDeleteProjectsDialog /></Suspense> : null}
        </WorkspacePage>
    );
}
