import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ChangeEvent } from "react";
import { getCanvasHydrationHealth, subscribeCanvasHydrationHealth } from "@/services/canvas-hydration-health";
import { useNavigate, useSearchParams } from "react-router";
import { Alert, App, Button, Dropdown, Input } from "antd";
import { AppModal } from "@/components/ui/product/app-modal";
import { Archive, Download, FolderClock, FolderPlus, MoreHorizontal, Plus, Trash2, Upload } from "lucide-react";

import { CollectionGrid, PageHeader, WorkspacePage } from "@/components/layout/workspace-page";
import { archiveWorkspaceProjectWithToast } from "@/components/layout/workspace-archive-toast";
import { ExpandableSearch } from "@/components/layout/expandable-search";
import { WorkspaceLoadingState, WorkspaceState } from "@/components/layout/workspace-state";

import { CanvasFolderCard } from "@/components/canvas/canvas-folder-card";
import { AuthenticatedBackgroundImage } from "@/components/assets/authenticated-media";
import { CanvasDeleteConfirmation } from "@/components/canvas/canvas-delete-confirmation";
import { RecycleBinDialog } from "@/components/canvas/recycle-bin-dialog";
import { LibraryCardShell } from "@/components/canvas/library-card-shell";
import { CreationConversationArchiveDrawer } from "@/pages/create/creation-conversation-archive-drawer";
import { flushCanvasStorePersistence, useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { useCanvasUiStore } from "@/stores/canvas/use-canvas-ui-store";
import { canvasExportProgressLabel, exportCanvasProjectsByIds, type CanvasExportProgress } from "@/lib/canvas/canvas-export";
import { downloadCanvasProjectsMediaByIds } from "@/lib/canvas/canvas-batch-download";
import { restoreCanvasArchive } from "@/lib/canvas/canvas-archive-restore";
import { readCanvasLibraryCover } from "@/lib/canvas/canvas-library-cover";
import { createCanvasLibraryFolder, deleteCanvasLibraryFolder, hydrateCanvasLibraryFolders, persistCanvasFolderCover, renameCanvasLibraryFolder } from "@/lib/canvas/canvas-folder-storage";
import { isWailsNativeShell } from "@/services/desktop-media-save";
import { openWorkspaceWindowWithFeedback } from "@/services/desktop-window";
import { loadCanvasProjectForEditing } from "@/services/local-workspace-sync";
import { usesBrowserLocalResourceStore } from "@/services/workspace-resource-storage";
import { beginLocalCanvasProject, deleteLocalCanvasProjects, hydrateLocalCanvasProjectsFromBackend, syncLocalCanvasProjectToBackend } from "@/services/local-workspace-repository";
import { duplicateWorkspaceCanvasProject } from "@/services/workspace-project-repository";
import {
    buildProjectMemberCanvasMap,
    summarizeWorkspaceProjectActivity,
    useWorkspaceMultiProjectStore,
} from "@/stores/use-workspace-multi-project-store";
import type { CanvasLibrarySummary } from "@/services/api/workspace-data";
import { loadCanvasProjectPage } from "@/lib/workspace-route-modules";
import { useSyncProgressStore } from "@/stores/use-sync-progress-store";
import { useAppearanceStore } from "@/stores/use-appearance-store";
import { cn } from "@/lib/utils";
import { recordDiagnosticEvent } from "@/services/diagnostics/client-diagnostics";
import { canvasIdsForWorkspaceProjects, canvasWorkspaceProjectId, listCanvasWorkspaceProjectRoots, previewNodesForWorkspaceProject, resolveWorkspaceExportCanvasIds } from "@/lib/canvas/canvas-workspace-project";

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
    const moveProjectsToFolder = useCanvasStore((state) => state.moveProjectsToFolder);
    useEffect(() => {
        if (!hydrated) return;
        void hydrateLocalCanvasProjectsFromBackend();
        void hydrateCanvasLibraryFolders().catch((error) => {
            message.error(error instanceof Error ? error.message : "文件夹列表读取失败");
        });
    }, [hydrated, message]);
    const projects = useMemo<CanvasLibrarySummary[]>(() => (
        listCanvasWorkspaceProjectRoots(localProjects).map((project) => ({
            ...project,
            nodeCount: project.summaryNodeCount ?? project.nodes.length,
            previewNodes: previewNodesForWorkspaceProject(localProjects, canvasWorkspaceProjectId(project)),
        }))
    ), [localProjects]);
    const activeProjects = useMemo(() => projects.filter((project) => !project.archivedAt), [projects]);
    const archivedProjects = useMemo(() => projects.filter((project) => Boolean(project.archivedAt)), [projects]);
    const sessionsByCanvas = useWorkspaceMultiProjectStore((state) => state.sessionsByCanvas);
    const activeTasksByCanvas = useWorkspaceMultiProjectStore((state) => state.activeTasksByCanvas);
    const unreadCompletedIds = useWorkspaceMultiProjectStore((state) => state.unreadCompletedIds);
    const liveProjectIds = useMemo(() => {
        const unreadSet = new Set(unreadCompletedIds);
        const memberMap = buildProjectMemberCanvasMap(localProjects);
        const ids = new Set<string>();
        for (const project of projects) {
            const rootId = canvasWorkspaceProjectId(project);
            const activity = summarizeWorkspaceProjectActivity({
                projectId: project.id,
                memberCanvasIds: memberMap.get(rootId) ?? [project.id],
                sessionsByCanvas,
                activeTasksByCanvas,
                unreadSet,
            });
            if (activity.isLive) ids.add(project.id);
        }
        return ids;
    }, [activeTasksByCanvas, localProjects, projects, sessionsByCanvas, unreadCompletedIds]);
    const selectedIds = useCanvasUiStore((state) => state.selectedProjectIds);
    const clearSelectedIds = useCanvasUiStore((state) => state.clearSelectedProjectIds);
    const deleteDialogOpen = useCanvasUiStore((state) => state.deleteProjectIds.length > 0);
    const setDeleteIds = useCanvasUiStore((state) => state.setDeleteProjectIds);
    const selectedCanvasIds = canvasIdsForWorkspaceProjects(localProjects, selectedIds);
    const deleteSelectedProjects = () => {
        setDeleteIds(selectedCanvasIds);
    };
    const [historyOpen, setHistoryOpen] = useState(() => searchParams.get("history") === "all" || searchParams.get("history") === "deleted");
    const [legacyArchiveOpen, setLegacyArchiveOpen] = useState(false);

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
    const createAndEnter = () => {
        setCreationError(false);
        const { id, saved } = beginLocalCanvasProject("未命名项目");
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
            const { workspaceProjectId, count } = await duplicateWorkspaceCanvasProject(localProjects, project);
            message.success(`项目副本已创建，共 ${count} 张画布`);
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
        const scoped = activeProjects.filter((project) => (folderFilter === "all" ? !project.folderId : project.folderId === folderFilter));
        const values = query ? scoped.filter((project) => project.title.toLowerCase().includes(query)) : [...scoped];
        values.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
        return values;
    }, [activeProjects, archivedProjects, archivedView, folderFilter, keyword]);
    const visibleProjects = filteredProjects.slice(0, loadedProjectCount);
    const hasMore = visibleProjects.length < filteredProjects.length;
    // Folder tiles belong to the root library only. Once a folder is opened,
    // the grid represents that folder's contents; rendering the active folder
    // tile again makes an empty folder look like it contains itself.
    const visibleFolders = !archivedView && folderFilter === "all" ? folders : [];
    const activeFolder = archivedView || folderFilter === "all" ? undefined : folders.find((folder) => folder.id === folderFilter);
    const saveFolderRename = () => {
        const nextName = folderName.trim() || "未命名文件夹";
        const id = editingFolderId;
        setFolderName("");
        setEditingFolderId(null);
        setFolderDialogOpen(false);
        if (!id) return;
        void renameCanvasLibraryFolder(id, nextName).catch((error) => {
            message.error(error instanceof Error ? error.message : "文件夹没有保存成功");
        });
    };
    useEffect(() => {
        setLoadedProjectCount(50);
    }, [archivedView, folderFilter, keyword]);
    useEffect(() => {
        clearSelectedIds();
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
    const exportSelected = () => exportCanvasByIds(resolveWorkspaceExportCanvasIds(localProjects, selectedIds));
    const exportWorkspaceProject = (project: CanvasLibrarySummary) => {
        const ids = resolveWorkspaceExportCanvasIds(localProjects, [project.id]);
        return exportCanvasByIds(ids, `${project.title || brandName}-${ids.length}个画布`);
    };
    const downloadWorkspaceProjectMedia = (project: CanvasLibrarySummary) => {
        const ids = resolveWorkspaceExportCanvasIds(localProjects, [project.id]);
        return downloadCanvasProjectsMediaByIds(
            ids,
            async (id) => {
                const cached = useCanvasStore.getState().openProject(id);
                return cached && !cached.summaryOnly ? cached : loadCanvasProjectForEditing(id);
            },
            message,
        );
    };
    const exportFolderProjects = (folder: { id: string; name: string }) => {
        const folderProjectIds = activeProjects.filter((project) => project.folderId === folder.id).map((project) => project.id);
        const ids = resolveWorkspaceExportCanvasIds(localProjects, folderProjectIds);
        if (!ids.length) {
            message.info("当前文件夹暂无可导出的项目");
            return Promise.resolve();
        }
        return exportCanvasByIds(ids, `${folder.name}-${ids.length}个画布`);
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
        const { id, saved } = beginLocalCanvasProject("未命名项目");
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
                    <Button icon={<Upload />} disabled={!hydrated} onClick={() => inputRef.current?.click()}>导入画布</Button>
                    <Button icon={<FolderClock />} onClick={() => setLegacyArchiveOpen(true)}>旧创作对话</Button>
                    <Button icon={<Trash2 />} onClick={() => setHistoryOpen(true)}>回收站</Button>
                    {!archivedView ? (
                        <Button icon={<FolderPlus />} disabled={!hydrated} onClick={() => {
                            void createCanvasLibraryFolder("未命名文件夹").catch((error) => {
                                message.error(error instanceof Error ? error.message : "文件夹没有保存成功");
                            });
                        }}>新建文件夹</Button>
                    ) : null}
                    </div>
                )}
            />

            <div className="collection-content">
                {selectedIds.length || exportProgress ? (
                    <div className="collection-selection-bar">
                        <strong className="mr-auto font-medium">{exportProgress ? "正在导出画布" : `已选 ${selectedIds.length} 个项目`}</strong>
                        <Button size="small" aria-label="导出" disabled={!hydrated} loading={Boolean(exportProgress)} icon={<Download className="size-3.5" />} onClick={() => void exportSelected()}>
                            导出
                        </Button>
                        {exportProgress ? <>
                            <span className="text-sm text-foreground/65" role="status" aria-live="polite">{canvasExportProgressLabel(exportProgress)}</span>
                            <Button size="small" disabled={exportProgress.phase === "saving"} onClick={() => exportController.current?.abort()}>取消导出</Button>
                        </> : null}
                        <Button size="small" danger disabled={!hydrated || Boolean(exportProgress)} onClick={deleteSelectedProjects}>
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
                                    <strong>开始创作</strong>
                                </article>
                                <p className="libtv-create-project-subtitle">创建新的视频项目</p>
                            </div>
                        ) : null}
                        {visibleFolders.map((folder) => <CanvasLibraryFolderTile key={folder.id} folder={folder} onOpen={() => setFolderFilter(folder.id)} onRename={() => { setFolderName(folder.name); setEditingFolderId(folder.id); setFolderDialogOpen(true); } } onExport={() => void exportFolderProjects(folder)} onDelete={() => setDeletingFolder({ id: folder.id, name: folder.name })}
                            onCoverError={(error) => setCoverError(error && `「${folder.name}」：${error}`)} onCoverChange={(dataUrl) => {
                            void persistCanvasFolderCover(folder.id, dataUrl).then(() => {
                                message.success("文件夹封面已更新");
                            }).catch((error) => {
                                message.error(error instanceof Error ? error.message : "封面没有保存成功");
                            });
                        }} />)}
                        {visibleProjects.map((project) => (
                            <CanvasFolderCard
                                key={project.id}
                                project={project}
                                onCoverError={(error) => setCoverError(error && `「${project.title}」：${error}`)}
                                folders={folders}
                                onMoveToFolder={async (folderId) => {
                                    try {
                                        // Keep the menu action transactional: validate the selected
                                        // folder, update the local store, then verify the in-memory
                                        // relation before reporting success. This prevents a stale
                                        // menu/list state from making a failed move look successful.
                                        if (folderId && !folders.some((folder) => folder.id === folderId)) {
                                            throw new Error("目标文件夹不存在");
                                        }
                                        const projectCanvasIds = canvasIdsForWorkspaceProjects(localProjects, [project.id]);
                                        for (const canvasId of projectCanvasIds) {
                                            if (useCanvasStore.getState().openProject(canvasId)?.summaryOnly) {
                                                const loaded = await loadCanvasProjectForEditing(canvasId);
                                                if (!loaded) throw new Error("画布已不存在，无法移动");
                                            }
                                        }
                                        moveProjectsToFolder(projectCanvasIds, folderId);
                                        await flushCanvasStorePersistence();
                                        const movedProject = useCanvasStore.getState().projects.find((item) => item.id === project.id);
                                        if (!movedProject || (movedProject.folderId || undefined) !== (folderId || undefined)) {
                                            throw new Error("项目移动未完成，请重试");
                                        }
                                        if (!usesBrowserLocalResourceStore()) {
                                            await Promise.all(projectCanvasIds.map((id) => syncLocalCanvasProjectToBackend(id)));
                                        }
                                        message.success(folderId ? "已移动到文件夹" : "已移出文件夹");
                                    } catch (error) {
                                        message.error(error instanceof Error ? error.message : "移动项目失败");
                                    }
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
                                    : (keyword || folderFilter !== "all" ? "没有匹配的项目" : "让第一个想法落在画布上")
                        }
                        description={
                            canvasHealth.error
                                || (archivedView
                                    ? (keyword ? "换一个名称试试。" : "在左侧栏或项目卡片中归档的项目会收纳在这里，画布与对话记录都会完整保留。")
                                    : (keyword || folderFilter !== "all" ? "换一个名称或重置筛选条件。" : "图片、分镜和灵感，都可以在这里自由组织。"))
                        }
                        action={
                            canvasHealth.error
                                ? <Button loading={canvasHealth.loading} onClick={() => void hydrateLocalCanvasProjectsFromBackend()}>重试加载</Button>
                                : archivedView
                                    ? (!keyword ? <Button onClick={() => setArchivedView(false)}>返回全部项目</Button> : undefined)
                                    : (!keyword && folderFilter === "all" ? <Button type="primary" icon={<Plus />} disabled={!hydrated} onClick={createAndEnter}>新建项目</Button> : undefined)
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
                title="重命名文件夹"
                open={folderDialogOpen}
                okText="保存"
                okButtonProps={{ type: "default" }}
                cancelText="取消"
                onCancel={() => { setFolderDialogOpen(false); setEditingFolderId(null); setFolderName(""); }}
                onOk={saveFolderRename}
            >
                <Input autoFocus value={folderName} placeholder="例如：短片项目" onChange={(event) => setFolderName(event.target.value)} onPressEnter={saveFolderRename} />
            </AppModal>
            <RecycleBinDialog open={historyOpen} onClose={() => setHistoryOpen(false)} />
            {legacyArchiveOpen ? <CreationConversationArchiveDrawer onClose={() => setLegacyArchiveOpen(false)} /> : null}
            {deletingFolder ? <CanvasDeleteConfirmation title={`删除文件夹「${deletingFolder.name}」？`}
                description={`将删除此文件夹及其中 ${localProjects.filter((project) => project.folderId === deletingFolder.id && !project.archivedAt).length} 个活跃画布，画布里的节点和连线也会一起移除（已归档画布不受影响，会自动移至未分类）。`}
                onCancel={() => setDeletingFolder(null)} onConfirm={async () => {
                    const folderId = deletingFolder.id;
                    const ids = useCanvasStore.getState().projects.filter((project) => project.folderId === folderId && !project.archivedAt).map((project) => project.id);
                    if (ids.length) await deleteLocalCanvasProjects(ids);
                    await deleteCanvasLibraryFolder(folderId);
                    message.success(ids.length ? `已删除文件夹及其中 ${ids.length} 个画布` : "文件夹已删除");
                }} /> : null}
            {deleteDialogOpen ? <Suspense fallback={null}><CanvasDeleteProjectsDialog /></Suspense> : null}
        </WorkspacePage>
    );
}

function CanvasLibraryFolderTile({ folder, onOpen, onRename, onExport, onDelete, onCoverChange, onCoverError }: { folder: { id: string; name: string; updatedAt: string; coverDataUrl?: string; saveError?: string; unsaved?: boolean }; onOpen: () => void; onRename: () => void; onExport: () => void; onDelete: () => void; onCoverChange: (dataUrl: string) => void; onCoverError: (error: string) => void }) {
    const coverInputRef = useRef<HTMLInputElement>(null);
    const chooseCover = async (event: ChangeEvent<HTMLInputElement>) => {
        const file = event.target.files?.[0];
        event.target.value = "";
        if (!file) return;
        onCoverError("");
        try {
            onCoverChange(await readCanvasLibraryCover(file));
        } catch (error) {
            onCoverError(error instanceof Error ? error.message : "封面图片读取失败");
        }
    };
    return (
        <LibraryCardShell
            ariaLabel={`打开文件夹 ${folder.name}`}
            className="libtv-folder-card"
            updatedAt={folder.updatedAt}
            onOpen={onOpen}
            title={folder.saveError ? `${folder.name} · 保存失败` : folder.unsaved ? `${folder.name} · 未保存` : folder.name}
            cover={<AuthenticatedBackgroundImage src={folder.coverDataUrl} className={cn("libtv-folder-cover-art", folder.coverDataUrl && "has-custom-cover")} style={folder.coverDataUrl ? { backgroundSize: "cover", backgroundPosition: "center" } : undefined} />}
            actions={<>
                <Dropdown
                trigger={["click"]}
                placement="bottomRight"
                overlayClassName="project-library-menu folder-library-menu"
                menu={{
                    onClick: ({ domEvent }) => domEvent.stopPropagation(),
                    items: [
                        { key: "open", label: "打开", onClick: onOpen },
                        { key: "rename", label: "重命名", onClick: onRename },
                        { key: "cover", label: "更换封面", onClick: () => coverInputRef.current?.click() },
                        { key: "export", label: "导出文件夹", onClick: onExport },
                        { type: "divider" },
                        { key: "delete", danger: true, label: "删除文件夹", onClick: onDelete },
                    ],
                }}
                >
                    <button type="button" className="product-icon-button libtv-folder-card-more" aria-label={`${folder.name} 文件夹操作`} title="更多操作" onClick={(event) => event.stopPropagation()}><MoreHorizontal /></button>
                </Dropdown>
                <input ref={coverInputRef} type="file" accept="image/*" className="hidden" onChange={chooseCover} />
            </>}
        />
    );
}
