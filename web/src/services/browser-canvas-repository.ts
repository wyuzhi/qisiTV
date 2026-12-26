import { sameCanvasContent } from "@/lib/canvas/canvas-content";
import { canvasIdsForWorkspaceProjects } from "@/lib/canvas/canvas-workspace-project";
import { getActiveUserScope } from "@/lib/user-scope";
import { isBrowserWorkspace } from "@/services/browser-workspace";
import { assertBrowserManifestWritable } from "@/services/browser-engine-migration";
import { ensureFolderReady, getProjectFolderState, initializeProjectFolder, persistProjectToFolder, restoreDeletedProjectFromFolder, restoreFolderProjects } from "@/services/browser-project-folder";
import { flushCanvasStorePersistence, useCanvasStore, type CanvasProject } from "@/stores/canvas/use-canvas-store";
import { useCanvasHistoryStore, type DeletedCanvasHistoryItem } from "@/stores/canvas/use-canvas-history-store";
import { projectSyncProgress, useSyncProgressStore } from "@/stores/use-sync-progress-store";

type PendingSave = {
    completion: Promise<void>;
    snapshot: CanvasProject | null;
    selection?: number;
    bindDraft: boolean;
};
const saves = new Map<string, PendingSave>();
const deleting = new Set<string>();

function assertOwner(scope: string) {
    if (!isBrowserWorkspace() || getActiveUserScope() !== scope) throw new DOMException("网页工作区已改变，请重新操作", "AbortError");
}

function assertBrowserSelection(scope: string, selection: number | undefined) {
    assertOwner(scope);
    if (selection !== getProjectFolderState().selectionVersion) throw new DOMException("项目根目录已切换，请重新打开项目", "AbortError");
}

export function readBrowserCanvas(id: string) {
    const project = useCanvasStore.getState().openProject(id);
    if (project) assertBrowserManifestWritable(project);
    return project;
}

export function browserCanvasSavePending(id: string) {
    const progress = projectSyncProgress(id);
    return saves.has(`${getActiveUserScope()}\0${id}`) || Boolean(progress && progress.phase !== "done");
}

/** An unbound canvas is a browser draft. A chosen folder remains authoritative:
 * lost permission or a failed write never becomes a successful cache-only save. */
export function persistBrowserCanvas(id: string, options: { bindDraft?: boolean } = {}): Promise<void> {
    const scope = getActiveUserScope();
    const selection = getProjectFolderState().selectionVersion;
    const assertSelection = () => assertBrowserSelection(scope, selection);
    const key = `${scope}\0${id}`;
    const pending = saves.get(key);
    const snapshot = useCanvasStore.getState().openProject(id);
    const bindDraft = options.bindDraft === true;
    // A live Agent update also wakes the editor's autosave. Share its acknowledgement
    // only for the exact same immutable document and directory operation. A later edit
    // or an explicit draft binding must still queue behind the current write.
    if (pending && snapshot && pending.snapshot === snapshot && pending.selection === selection
        && pending.bindDraft === bindDraft && !deleting.has(key) && isBrowserWorkspace()) return pending.completion;

    const writeSnapshot = async () => {
        assertSelection();
        if (deleting.has(key)) throw new Error("网页画布正在删除");
        const project = readBrowserCanvas(id);
        if (!project) throw new Error("网页画布不存在");
        useSyncProgressStore.getState().setProjectProgress(id, { phase: "saving", storageTarget: undefined, message: "正在保存网页画布" }, scope);
        await initializeProjectFolder();
        assertSelection();
        // Preserve an editable draft even when its selected directory is offline.
        await flushCanvasStorePersistence();
        assertSelection();
        // Starting a canvas may coincide with a folder refresh. Only actual
        // permission failure should interrupt a directory-backed save.
        if (getProjectFolderState().status === "scanning") {
            await ensureFolderReady();
            assertSelection();
        }
        const folder = getProjectFolderState();
        const writeToFolder = !project.browserDraftOnly || options.bindDraft || Boolean(folder.projectDirectories[id]);
        if (options.bindDraft && !folder.rootName) throw new Error("请先选择草稿要保存到的项目目录");
        if (writeToFolder && folder.rootName && !folder.ready) throw new Error(folder.error || "项目文件夹权限已失效；修改仅暂存在浏览器，请重新授权后保存。");
        if (folder.ready && writeToFolder) {
            const { browserDraftOnly: _draft, ...snapshot } = project;
            const saved = await persistProjectToFolder(snapshot, { bindDraft: options.bindDraft });
            assertSelection();
            const live = readBrowserCanvas(id);
            if (!live || (live.revision ?? 0) !== (project.revision ?? 0)) throw new Error("保存期间画布版本已改变，请重新打开项目。");
            const acknowledged = { ...live, browserDraftOnly: undefined, revision: saved.revision };
            const currentSave = saves.get(key);
            if (currentSave?.completion === tail && live === project) currentSave.snapshot = acknowledged;
            useCanvasStore.setState((state) => ({ projects: state.projects.map((current) => current === live ? acknowledged : current) }));
            await flushCanvasStorePersistence();
            assertSelection();
            if (readBrowserCanvas(id) !== acknowledged || live.archivedAt !== project.archivedAt || !sameCanvasContent(live, project)) return false;
            useSyncProgressStore.getState().setProjectProgress(id, { phase: "done", storageTarget: "project-folder", message: "已写入项目文件夹" }, scope);
        } else {
            if (readBrowserCanvas(id) !== project) return false;
            useSyncProgressStore.getState().setProjectProgress(id, { phase: "done", storageTarget: "browser-cache", message: "已暂存在此浏览器，尚未写入项目文件夹" }, scope);
        }
        return true;
    };
    const run = (pending?.completion ?? Promise.resolve()).catch(() => undefined).then(async () => {
        // Only retry a successfully committed but superseded local snapshot.
        // No write error or provider request is retried by this loop.
        for (let attempt = 0; attempt < 3; attempt++) {
            if (await writeSnapshot()) return;
            if (saves.get(key)?.completion !== tail) return;
        }
        throw new Error("画布仍在编辑，请稍后保存最新修改。");
    });
    const tail = run.catch((error: unknown) => {
        if (selection === getProjectFolderState().selectionVersion) useSyncProgressStore.getState().setProjectProgress(id, { phase: "error", storageTarget: undefined, message: error instanceof Error ? error.message : "网页画布保存失败" }, scope);
        throw error;
    }).finally(() => { if (saves.get(key)?.completion === tail) saves.delete(key); });
    saves.set(key, { completion: tail, snapshot, selection, bindDraft });
    return tail;
}

async function retainImportedDrafts(ids: readonly string[], scope: string) {
    if (!isBrowserWorkspace() || getActiveUserScope() !== scope) return;
    const remaining = new Set(ids);
    const bound = getProjectFolderState().projectDirectories;
    // Only unbound copies may be offered for manual migration. Never downgrade a confirmed directory write.
    useCanvasStore.setState((state) => ({
        projects: state.projects.map((project) => remaining.has(project.id) && !bound[project.id] && !project.revision
            ? { ...project, browserDraftOnly: true as const }
            : project),
    }));
    await flushCanvasStorePersistence();
    assertOwner(scope);
    for (const id of remaining) {
        if (readBrowserCanvas(id)?.browserDraftOnly && !getProjectFolderState().projectDirectories[id]) {
            useSyncProgressStore.getState().setProjectProgress(id, {
                phase: "done", storageTarget: "browser-cache", message: "仅暂存在此浏览器，请在本机项目中保存草稿",
            }, scope);
        }
    }
}

/** Capture before unzipping. Commit only after all media and drawings are restored.
 * Import cleanup must never roll back an earlier successful directory write. */
export function captureBrowserArchiveDestination() {
    const scope = getActiveUserScope();
    const selection = getProjectFolderState().selectionVersion;
    return async (ids: readonly string[]) => {
        let saved = 0;
        let target: "browser-cache" | "project-folder" | undefined;
        try {
            for (const id of ids) {
                assertBrowserSelection(scope, selection);
                await persistBrowserCanvas(id);
                assertBrowserSelection(scope, selection);
                const receipt = projectSyncProgress(id, scope);
                const expected = getProjectFolderState().rootName ? "project-folder" : "browser-cache";
                if (receipt?.phase !== "done" || receipt.storageTarget !== expected) throw new Error("未能确认保存位置");
                target = expected;
                saved++;
            }
            return target;
        } catch (error) {
            const counts = `已确认保存 ${saved} 个画布，另有 ${ids.length - saved} 个未确认。`;
            const detail = error instanceof Error ? error.message.replace(/[。！.]+$/, "") : "保存失败";
            try {
                await retainImportedDrafts(ids.slice(saved), scope);
            } catch (cacheError) {
                throw new AggregateError([error, cacheError], `${counts}浏览器草稿也未确认保存，请保留原 ZIP 并检查可用空间。${detail}`);
            }
            throw new Error(`${counts}${detail}。请先检查本机草稿，勿重复导入。`, { cause: error });
        }
    };
}

export async function hydrateBrowserCanvases() {
    const scope = getActiveUserScope();
    const selection = getProjectFolderState().selectionVersion;
    const baseline = useCanvasStore.getState().projects;
    await initializeProjectFolder();
    assertBrowserSelection(scope, selection);
    if (getProjectFolderState().status === "scanning") await ensureFolderReady();
    assertBrowserSelection(scope, selection);
    if (!getProjectFolderState().ready) {
        // Progress is intentionally session-only. Reconfirm restored drafts
        // through the same awaited cache boundary after a reload; a remembered
        // directory with revoked permission still fails this save explicitly.
        let failure: unknown;
        for (const project of useCanvasStore.getState().projects) {
            assertBrowserSelection(scope, selection);
            try { await persistBrowserCanvas(project.id); }
            catch (error) { failure ??= error; }
        }
        if (failure) throw failure;
        return false;
    }
    const projects = await restoreFolderProjects();
    assertBrowserSelection(scope, selection);
    const { mergeBrowserFolderProjects } = await import("@/services/browser-folder-workspace");
    assertBrowserSelection(scope, selection);
    await mergeBrowserFolderProjects(projects, new Set(), baseline);
    assertOwner(scope);
    return true;
}

export async function deleteBrowserCanvases(ids: readonly string[], recordHistory = true) {
    const scope = getActiveUserScope();
    const selection = getProjectFolderState().selectionVersion;
    const removed: CanvasProject[] = [];
    for (const id of new Set(ids)) {
        const key = `${scope}\0${id}`;
        if (deleting.has(key)) throw new Error("网页画布正在删除");
        deleting.add(key);
        try {
            assertBrowserSelection(scope, selection);
            await saves.get(key)?.completion.catch(() => undefined);
            assertBrowserSelection(scope, selection);
            const project = readBrowserCanvas(id);
            if (!project) continue;
            await initializeProjectFolder();
            assertBrowserSelection(scope, selection);
            if (getProjectFolderState().status === "scanning") {
                await ensureFolderReady();
                assertBrowserSelection(scope, selection);
            }
            const folder = getProjectFolderState();
            let folderDeletionRevision: number | undefined;
            if (folder.rootName && (!project.browserDraftOnly || folder.projectDirectories[id])) {
                if (!folder.ready) throw new Error("请先恢复项目文件夹权限，再删除项目。");
                folderDeletionRevision = (await persistProjectToFolder(project, { deleted: true })).revision;
                assertBrowserSelection(scope, selection);
            }
            // After the disk deletion succeeds its recovery receipt must survive
            // even if the unrelated browser-cache update fails.
            if (recordHistory && folderDeletionRevision !== undefined) useCanvasHistoryStore.getState().recordDeletedProjects([project], folderDeletionRevision);
            useCanvasStore.getState().deleteProjects([id]);
            try { await flushCanvasStorePersistence(); }
            catch (error) {
                if (isBrowserWorkspace() && getActiveUserScope() === scope && (!folder.rootName || project.browserDraftOnly) && !useCanvasStore.getState().openProject(id)) useCanvasStore.setState((state) => ({ projects: [...state.projects, project] }));
                throw error;
            }
            assertBrowserSelection(scope, selection);
            if (recordHistory && folderDeletionRevision === undefined) useCanvasHistoryStore.getState().recordDeletedProjects([project]);
            useSyncProgressStore.getState().setProjectProgress(id, null, scope);
            removed.push(project);
        } finally { deleting.delete(key); }
    }
    return removed;
}

export async function restoreDeletedBrowserCanvas(item: DeletedCanvasHistoryItem) {
    const scope = getActiveUserScope();
    const selection = getProjectFolderState().selectionVersion;
    const project = item.project;
    if (!project || project.summaryOnly) throw new Error("此记录没有完整项目，请从原项目文件夹恢复");
    assertBrowserManifestWritable(project);
    await initializeProjectFolder();
    assertBrowserSelection(scope, selection);
    const folder = getProjectFolderState();
    const diskBacked = item.folderDeletionRevision !== undefined || (project.revision ?? 0) > 0 || Boolean(folder.projectDirectories[project.id]);
    const { archivedAt: _archivedAt, ...draft } = project;
    // Older receipts kept the revision immediately preceding the tombstone.
    const expected = item.folderDeletionRevision ?? (project.revision ?? 0) + 1;
    const existing = readBrowserCanvas(project.id);
    if (existing) {
        if (diskBacked && (!folder.ready || !folder.projectDirectories[project.id] || existing.revision !== expected + 1)) {
            throw new Error("该编号已有活动项目，请重新打开原项目目录");
        }
        if (!diskBacked && existing !== project && existing.createdAt !== project.createdAt) throw new Error("该编号已有活动项目");
    } else {
        const restored = diskBacked ? await restoreDeletedProjectFromFolder(project.id, expected) : draft;
        assertBrowserSelection(scope, selection);
        useCanvasStore.getState().restoreProject(restored);
    }
    await flushCanvasStorePersistence();
    assertBrowserSelection(scope, selection);
}

export async function setBrowserProjectArchived(id: string, archived: boolean) {
    const scope = getActiveUserScope();
    const selection = getProjectFolderState().selectionVersion;
    const ids = canvasIdsForWorkspaceProjects(useCanvasStore.getState().projects, [id]);
    if (!ids.length) throw new Error("项目不存在");
    const archivedAt = archived ? new Date().toISOString() : undefined;
    const previous = new Map<string, string | undefined>();
    try {
        for (const canvasId of ids) {
            assertBrowserSelection(scope, selection);
            const project = readBrowserCanvas(canvasId);
            if (!project) throw new Error("项目已不存在");
            if (Boolean(project.archivedAt) === archived) continue;
            previous.set(canvasId, project.archivedAt);
            useCanvasStore.getState().setProjectsArchived([canvasId], archivedAt ?? null);
            await persistBrowserCanvas(canvasId);
        }
        assertBrowserSelection(scope, selection);
        return { archivedIds: ids, archivedAt };
    } catch (error) {
        assertBrowserSelection(scope, selection);
        // Compensate only our own archive changes, keeping concurrent content
        // edits and the revisions confirmed by any preceding folder writes.
        const errors: unknown[] = [];
        for (const [canvasId, before] of previous) {
            const current = readBrowserCanvas(canvasId);
            if (!current || current.archivedAt !== archivedAt) continue;
            useCanvasStore.getState().setProjectsArchived([canvasId], before ?? null);
            try { await persistBrowserCanvas(canvasId); } catch (rollback) { errors.push(rollback); }
            assertBrowserSelection(scope, selection);
        }
        if (errors.length) throw new AggregateError([error, ...errors], `归档状态保存失败，请检查项目文件夹后重试：${error instanceof Error ? error.message : String(error)}`);
        throw error;
    }
}
