import { sameCanvasContent } from "@/lib/canvas/canvas-content";
import { flushCanvasStorePersistence, useCanvasStore, type CanvasFolder, type CanvasProject } from "@/stores/canvas/use-canvas-store";
import { getProjectFolderState, pickProjectRoot } from "@/services/browser-project-folder";
import { assertBrowserManifestWritable, hasEngineAuthority } from "@/services/browser-engine-migration";
import { getActiveUserScope } from "@/lib/user-scope";
import { useSyncProgressStore } from "@/stores/use-sync-progress-store";
import { isBrowserWorkspace } from "@/services/browser-workspace";

// Deleted groups release archived members. Legacy flat canvases may still
// have their original folder label in this browser, but no group manifest.
function restoreGroups(projects: CanvasProject[]) {
    const state = getProjectFolderState();
    const deleted = new Set(state.deletedGroupIds);
    const groups = new Map((state.projectGroups ?? []).map(folder => [folder.id, folder]));
    const previous = new Map(useCanvasStore.getState().folders.map(folder => [folder.id, folder]));
    for (const project of projects) {
        const id = project.folderId;
        if (!id || groups.has(id) || deleted.has(id)) continue;
        const fallback: CanvasFolder = { id, name: project.title || "项目", createdAt: project.createdAt, updatedAt: project.updatedAt };
        groups.set(id, previous.get(id) ?? fallback);
    }
    useCanvasStore.getState().replaceFolders([...groups.values()].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)));
}

/** Compatibility for the old browser-only workspace. Never writes engine data
 * or changes authority when a local engine is disconnected. */
export async function mergeBrowserFolderProjects(projects: CanvasProject[], previousBindings: ReadonlySet<string> = new Set(), baseline?: readonly CanvasProject[]) {
    if (!isBrowserWorkspace()) throw new Error("项目已使用本机引擎，请在引擎中管理项目文件夹。");
    const scope = getActiveUserScope();
    projects.forEach(assertBrowserManifestWritable);
    const cached = baseline ?? useCanvasStore.getState().projects;
    const version = getProjectFolderState().selectionVersion;
    const assertCurrent = () => {
        if (!isBrowserWorkspace() || getActiveUserScope() !== scope || version !== getProjectFolderState().selectionVersion) throw new DOMException("网页工作区已改变，请重新操作", "AbortError");
    };
    const comparable = (project: CanvasProject) => JSON.parse(JSON.stringify(project, (_key, value) => typeof value === "string" && value.startsWith("blob:") ? "local-media-preview" : value)) as CanvasProject;
    const fromDisk = new Map(projects.map((project) => [project.id, project]));
    const deleted = new Set(getProjectFolderState().deletedProjectIds);
    const draftOnly = (project: CanvasProject) => (project.revision ?? 0) === 0 && !previousBindings.has(project.id);
    for (const current of cached) {
        const restored = fromDisk.get(current.id);
        if (hasEngineAuthority(current) || deleted.has(current.id)) continue;
        if (restored ? !sameCanvasContent(comparable(current), comparable(restored)) : !draftOnly(current)) {
            const { preserveCanvasSyncDraft } = await import("@/services/canvas-sync-drafts");
            await preserveCanvasSyncDraft(current, scope);
        }
    }
    assertCurrent();
    // Preserving conflicting drafts can wait for IndexedDB. Do not resurrect
    // a deletion or overwrite a save/edit completed during that wait.
    const before = new Map(cached.map(item => [item.id, item]));
    const live = new Map(useCanvasStore.getState().projects.map(item => [item.id, item]));
    const next: CanvasProject[] = [];
    for (const restored of projects) {
        const current = live.get(restored.id);
        if (!current && before.has(restored.id)) continue;
        if (current && before.get(restored.id) !== current && !hasEngineAuthority(current)) {
            next.push(current);
            continue;
        }
        next.push(restored);
    }
    for (const current of live.values()) {
        if (before.get(current.id) !== current && !fromDisk.has(current.id) && !deleted.has(current.id) && !hasEngineAuthority(current)) {
            next.push(current);
            continue;
        }
        if (draftOnly(current) && !fromDisk.has(current.id) && !deleted.has(current.id) && !hasEngineAuthority(current)) {
            next.push({ ...current, browserDraftOnly: true });
        }
    }
    useCanvasStore.setState({ projects: next });
    restoreGroups(next);
    await flushCanvasStorePersistence();
    assertCurrent();
    // Report only the exact snapshot restored from the selected directory.
    for (const project of projects) {
        if (useCanvasStore.getState().projects.find((current) => current.id === project.id) === project) {
            useSyncProgressStore.getState().setProjectProgress(project.id, { phase: "done", storageTarget: "project-folder", message: "已写入项目文件夹" }, scope);
        }
    }
    for (const project of next) if (project.browserDraftOnly && useCanvasStore.getState().openProject(project.id) === project) useSyncProgressStore.getState().setProjectProgress(project.id, { phase: "done", storageTarget: "browser-cache", message: "仅保存在此浏览器" }, scope);
    return projects;
}

export async function selectBrowserProjectRoot() {
    if (!isBrowserWorkspace()) throw new Error("请在本机引擎中选择项目根目录。");
    const previousBindings = new Set(Object.keys(getProjectFolderState().projectDirectories));
    return mergeBrowserFolderProjects(await pickProjectRoot(), previousBindings);
}
