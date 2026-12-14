import { persistBrowserCanvas, restoreDeletedBrowserCanvas, setBrowserProjectArchived } from "@/services/browser-canvas-repository";
import { isBrowserWorkspace } from "@/services/browser-workspace";
import { deleteCanvasLibraryFolder } from "@/lib/canvas/canvas-folder-storage";
import { suggestNextCanvasTitleInProject } from "@/lib/canvas/canvas-project-groups";
import { setCanvasProjectArchived } from "@/services/api/workspace-data";
import { PartialCanvasDeleteError } from "@/services/local-workspace-delete";
import { beginLocalCanvasProject, createLocalCanvasProject, deleteLocalCanvasProjects, syncLocalCanvasProjectToBackend } from "@/services/local-workspace-repository";
import { loadCanvasProjectForEditing } from "@/services/local-workspace-sync";
import { isLocalWorkspaceMode } from "@/services/workspace-mode";
import { usesBrowserLocalResourceStore } from "@/services/workspace-resource-storage";
import { useCanvasHistoryStore } from "@/stores/canvas/use-canvas-history-store";
import { flushCanvasStorePersistence, useCanvasStore, type CanvasProject } from "@/stores/canvas/use-canvas-store";
import { useCanvasUiStore } from "@/stores/canvas/use-canvas-ui-store";
import { useAssetStore } from "@/stores/use-asset-store";

import type { LocalCanvasContent } from "@/services/local-workspace-state";

export { PartialCanvasDeleteError };

/** Single project-storage boundary for workspace UI code. */
export async function createWorkspaceCanvasProject(title: string, projectId?: string, initialContent?: LocalCanvasContent) {
    return createLocalCanvasProject(title, projectId, initialContent);
}

/**
 * 在指定项目分组（CanvasLibraryFolder）下直接新建画布并持久化归属关系。
 * 未传标题时自动按项目内已有集号/画布号顺延命名（如 第 06 集 → 第 07 集）。
 * 若后端落库失败则回滚未确认内存草稿，避免侧栏残留幽灵画布。
 */
export async function createCanvasInProjectFolder(
    folderId: string,
    title?: string,
): Promise<{ id: string; title: string }> {
    const cleanFolderId = folderId.trim();
    if (!cleanFolderId) throw new Error("缺少目标项目");
    const state = useCanvasStore.getState();
    if (!state.folders.some((folder) => folder.id === cleanFolderId)) {
        throw new Error("目标项目不存在或已被删除");
    }
    const existingInFolder = state.projects.filter((project) => project.folderId === cleanFolderId && !project.archivedAt);
    const resolvedTitle = title?.trim() || suggestNextCanvasTitleInProject(existingInFolder, state.projects);
    const { id, saved } = beginLocalCanvasProject(resolvedTitle, undefined, { folderId: cleanFolderId });
    try {
        await saved;
        return { id, title: resolvedTitle };
    } catch (error) {
        try {
            await deleteLocalCanvasProjects([id], { recordHistory: false });
        } catch {
            useCanvasStore.getState().deleteProjects([id]);
        }
        throw error;
    }
}

/**
 * 统一删除项目分组及其活跃画布（已归档画布不受影响，由后端删除文件夹时自动解除归属）。
 * 实时读取当前活跃画布，正确处理 PartialCanvasDeleteError 并清理多选与本地媒体缓存，
 * 供左侧栏与 /project 页面共用单一编排路径。
 */
export async function deleteWorkspaceProjectFolder(
    folderId: string,
    options: { onPartialCleanup?: (deletedCanvasIds: string[]) => void } = {},
): Promise<{ deletedCanvasIds: string[] }> {
    const cleanFolderId = folderId.trim();
    if (!cleanFolderId) throw new Error("缺少项目 ID");
    const activeIds = useCanvasStore
        .getState()
        .projects
        .filter((project) => project.folderId === cleanFolderId && !project.archivedAt)
        .map((project) => project.id);

    let deletedCanvasIds: string[] = [];
    if (activeIds.length > 0) {
        try {
            await deleteLocalCanvasProjects(activeIds);
            deletedCanvasIds = activeIds;
        } catch (error) {
            deletedCanvasIds = error instanceof PartialCanvasDeleteError ? error.deletedIds : [];
            if (deletedCanvasIds.length > 0) {
                useCanvasUiStore.getState().removeSelectedProjectIds(deletedCanvasIds);
                void useAssetStore.getState().cleanupImages().catch(() => undefined);
                options.onPartialCleanup?.(deletedCanvasIds);
            }
            throw error;
        }
        useCanvasUiStore.getState().removeSelectedProjectIds(deletedCanvasIds);
        void useAssetStore.getState().cleanupImages().catch(() => undefined);
    }

    await deleteCanvasLibraryFolder(cleanFolderId);
    return { deletedCanvasIds };
}

/**
 * 事务化批量移动画布到目标项目分组（folderId 为空表示移出项目、变为未分组画布）。
 * 逐一确保摘要态画布先读取完整文档再落库，防止覆盖未加载节点。
 */
export async function moveWorkspaceCanvasesToFolder(
    canvasIds: readonly string[],
    folderId?: string,
): Promise<string[]> {
    const cleanIds = [...new Set(canvasIds.map((id) => id.trim()).filter(Boolean))];
    if (cleanIds.length === 0) return [];
    const targetFolderId = folderId?.trim() || undefined;
    const state = useCanvasStore.getState();
    if (targetFolderId && !state.folders.some((folder) => folder.id === targetFolderId)) {
        throw new Error("目标项目不存在");
    }
    const loadedIds: string[] = [];
    for (const id of cleanIds) {
        const existing = useCanvasStore.getState().openProject(id);
        if (!existing) continue;
        if ((existing.folderId || undefined) === targetFolderId) continue;
        if (existing.summaryOnly) {
            const loaded = await loadCanvasProjectForEditing(id);
            if (!loaded) throw new Error("画布已不存在，无法移动");
        }
        loadedIds.push(id);
    }
    if (loadedIds.length === 0) return [];
    if (isBrowserWorkspace()) return moveBrowserCanvases(loadedIds, targetFolderId);
    useCanvasStore.getState().moveProjectsToFolder(loadedIds, targetFolderId);
    await flushCanvasStorePersistence();
    const afterProjects = useCanvasStore.getState().projects;
    for (const id of loadedIds) {
        const moved = afterProjects.find((item) => item.id === id);
        if (!moved || (moved.folderId || undefined) !== targetFolderId) {
            throw new Error("画布移动未完成，请重试");
        }
    }
    if (!usesBrowserLocalResourceStore()) {
        for (const id of loadedIds) {
            await syncLocalCanvasProjectToBackend(id);
        }
    }
    return loadedIds;
}

// Existing directories remain stable. Reorganize copies on explicit backup
// so a failed move cannot orphan media or create two writable manifests.
async function moveBrowserCanvases(ids: string[], target?: string) {
    const previous = new Map<string, string | undefined>();
    const { getProjectFolderState } = await import("@/services/browser-project-folder");
    const selection = getProjectFolderState().selectionVersion;
    const current = () => isBrowserWorkspace() && getProjectFolderState().selectionVersion === selection;
    try {
        for (const id of ids) {
            if (!current()) throw new DOMException("项目根目录已切换", "AbortError");
            const canvas = useCanvasStore.getState().openProject(id);
            if (!canvas) throw new Error("画布已不存在，无法移动");
            previous.set(id, canvas.folderId);
            useCanvasStore.getState().moveProjectsToFolder([id], target);
            await persistBrowserCanvas(id);
        }
        return ids;
    } catch (error) {
        const failures: unknown[] = [];
        // Only compensate our own moves, keeping unrelated live edits.
        for (const [id, before] of previous) {
            if (!current()) break;
            const canvas = useCanvasStore.getState().openProject(id);
            if (!canvas || canvas.folderId !== target) continue;
            useCanvasStore.getState().moveProjectsToFolder([id], before);
            try { await persistBrowserCanvas(id); } catch (rollback) { failures.push(rollback); }
        }
        if (failures.length) throw new AggregateError([error, ...failures], "部分画布分组尚未保存，请检查项目文件夹后重试。");
        throw error;
    }
}

export async function deleteWorkspaceCanvasProjects(ids: readonly string[]) {
    return deleteLocalCanvasProjects(ids);
}

export async function setWorkspaceCanvasProjectArchived(
    id: string,
    archived: boolean,
): Promise<{ archivedIds: string[]; archivedAt?: string }> {
    const cleanId = id.trim();
    if (!cleanId) throw new Error("缺少项目 ID");
    if (isBrowserWorkspace()) {
        const result = await setBrowserProjectArchived(cleanId, archived);
        useCanvasUiStore.getState().removeSelectedProjectIds(result.archivedIds);
        return result;
    }
    const response = await setCanvasProjectArchived(cleanId, archived);
    const archivedIds = Array.isArray(response.archivedIds) && response.archivedIds.length > 0
        ? response.archivedIds
        : [cleanId];
    const archivedAt = response.archivedAt || response.project?.archivedAt || undefined;
    useCanvasStore.getState().setProjectsArchived(archivedIds, archivedAt ?? null);
    useCanvasUiStore.getState().removeSelectedProjectIds(archivedIds);
    await flushCanvasStorePersistence();
    return { archivedIds, archivedAt };
}

export async function renameWorkspaceCanvasProject(id: string, title: string): Promise<string> {
    const cleanId = id.trim();
    const trimmed = title.trim();
    if (!cleanId || !trimmed) return "";
    const loaded = await loadCanvasProjectForEditing(cleanId);
    if (!loaded) throw new Error("项目已不存在，无法重命名");
    if (loaded.title === trimmed && !loaded.canvasTitle) return trimmed;
    useCanvasStore.getState().renameProject(cleanId, trimmed);
    await flushCanvasStorePersistence();
    await syncLocalCanvasProjectToBackend(cleanId);
    return trimmed;
}

export function extractDuplicatedCanvasContent(source: CanvasProject) {
    const {
        id: _id, revision: _revision, remoteContentHash: _remoteContentHash,
        workspaceProjectId: _workspaceProjectId, projectId: _projectId, title: _title, canvasTitle: _canvasTitle,
        createdAt: _createdAt, updatedAt: _updatedAt, archivedAt: _archivedAt,
        summaryOnly: _summaryOnly, summaryNodeCount: _summaryNodeCount, summaryMediaKeys: _summaryMediaKeys,
        ...content
    } = source;
    return structuredClone(content);
}

export async function duplicateWorkspaceCanvasProject(
    localProjects: readonly CanvasProject[],
    project: Pick<CanvasProject, "id" | "title">,
): Promise<{ workspaceProjectId: string; count: number }> {
    const unpersistedIds: string[] = [];
    try {
        const target = localProjects.find((item) => item.id === project.id);
        if (!target) throw new Error("项目不存在");
        const source = target.summaryOnly
            ? await loadCanvasProjectForEditing(target.id)
            : target;
        if (!source || source.summaryOnly) throw new Error("项目不存在或读取未完成");
        const { id, saved } = beginLocalCanvasProject(
            `${project.title || "未命名项目"} 副本`,
            source.projectId,
            extractDuplicatedCanvasContent(source),
        );
        unpersistedIds.push(id);
        await saved;
        unpersistedIds.pop();
        return { workspaceProjectId: id, count: 1 };
    } catch (error) {
        if (unpersistedIds.length > 0) {
            try {
                await deleteLocalCanvasProjects(unpersistedIds, { recordHistory: false });
            } catch (rollbackError) {
                const detail = error instanceof Error && error.message.trim() ? error.message.trim() : "复制失败";
                const rollbackDetail = rollbackError instanceof Error && rollbackError.message.trim()
                    ? rollbackError.message.trim()
                    : "后端不可用";
                throw new Error(`${detail}（副本回滚清理未确认：${rollbackDetail}）`);
            }
        }
        throw error;
    }
}

export function prepareRestoredDeletedCanvas(project: CanvasProject): CanvasProject {
    const {
        summaryOnly: _summaryOnly,
        summaryNodeCount: _summaryNodeCount,
        summaryMediaKeys: _summaryMediaKeys,
        remoteContentHash: _remoteContentHash,
        archivedAt: _archivedAt,
        ...rest
    } = project;
    return {
        ...rest,
        revision: 0,
        updatedAt: new Date().toISOString(),
    };
}

export async function restoreDeletedCanvasProjects(
    ids: readonly string[],
): Promise<{ restoredIds: string[]; failedIds: string[]; firstError?: unknown }> {
    const historyState = useCanvasHistoryStore.getState();
    if (isBrowserWorkspace()) {
        const restoredIds: string[] = [];
        const failedIds: string[] = [];
        let firstError: unknown;
        for (const id of new Set(ids)) {
            const item = historyState.deletedProjects.find((entry) => entry.id === id);
            if (!item) continue;
            try {
                await restoreDeletedBrowserCanvas(item);
                useCanvasHistoryStore.getState().removeDeletedHistoryItem(id);
                restoredIds.push(id);
            } catch (error) {
                failedIds.push(id);
                firstError ??= error;
            }
        }
        return { restoredIds, failedIds, firstError };
    }
    const canvasState = useCanvasStore.getState();
    const candidates: CanvasProject[] = [];
    const skippedSummaryIds: string[] = [];
    for (const id of ids) {
        const item = historyState.deletedProjects.find((entry) => entry.id === id);
        if (!item) continue;
        if (!item.project || item.project.summaryOnly) {
            skippedSummaryIds.push(item.id);
            continue;
        }
        const restored = prepareRestoredDeletedCanvas(item.project);
        canvasState.restoreProject(restored);
        candidates.push(restored);
    }
    const summaryError = skippedSummaryIds.length > 0
        ? new Error("部分历史记录仅包含摘要，无法直接恢复")
        : undefined;
    if (candidates.length === 0) {
        return { restoredIds: [], failedIds: skippedSummaryIds, firstError: summaryError };
    }
    try {
        await flushCanvasStorePersistence();
    } catch (error) {
        useCanvasStore.getState().deleteProjects(candidates.map((item) => item.id));
        return {
            restoredIds: [],
            failedIds: [...candidates.map((item) => item.id), ...skippedSummaryIds],
            firstError: error,
        };
    }
    const restoredIds: string[] = [];
    const failedIds: string[] = [];
    let firstError: unknown;
    if (isLocalWorkspaceMode()) {
        for (const restored of candidates) {
            try {
                await syncLocalCanvasProjectToBackend(restored.id, { allowRestoreDeleted: true });
                restoredIds.push(restored.id);
            } catch (error) {
                failedIds.push(restored.id);
                if (firstError === undefined) firstError = error;
            }
        }
        if (failedIds.length > 0) {
            await deleteLocalCanvasProjects(failedIds, { recordHistory: false }).catch(() => {
                useCanvasStore.getState().deleteProjects(failedIds);
            });
        }
    } else {
        restoredIds.push(...candidates.map((item) => item.id));
    }
    const removeDeletedItem = useCanvasHistoryStore.getState().removeDeletedHistoryItem;
    for (const id of restoredIds) removeDeletedItem(id);
    if (skippedSummaryIds.length > 0) {
        failedIds.push(...skippedSummaryIds);
        if (firstError === undefined) firstError = summaryError;
    }
    return { restoredIds, failedIds, firstError };
}
