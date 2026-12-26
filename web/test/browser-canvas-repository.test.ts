import { beforeEach, expect, mock, test } from "bun:test";
import type { CanvasFolder, CanvasProject } from "../src/stores/canvas/use-canvas-store";
import type { ProjectFolderState } from "../src/services/browser-project-folder";

let scope = "browser-test";
let browser = true;
let projects: CanvasProject[] = [];
let folders: CanvasFolder[] = [];
let preserve = async (_project: CanvasProject) => {};
let flushes = 0;
let flush = async () => {};
let history: CanvasProject[] = [];
let deletionRevision: number | undefined;
let restoredFromFolder: { id: string; revision: number } | undefined;
let folder: ProjectFolderState;
let initialize = async () => folder;
let ready = async () => {};
let restoreProjects = async (): Promise<CanvasProject[]> => [];
let write = async (_project: CanvasProject, _options?: { deleted?: boolean }) => ({ revision: 7, directoryName: "qisitv-test" });
const writes: Array<{ project: CanvasProject; deleted?: boolean }> = [];
const progress = new Map<string, Record<string, unknown>>();
const state = () => ({
    projects, folders, replaceFolders: (next: CanvasFolder[]) => { folders = next; },
    restoreProject: (project: CanvasProject) => { projects = [project, ...projects]; },
    setProjectsArchived: (ids: string[], archivedAt: string | null) => { projects = projects.map(p => ids.includes(p.id) ? { ...p, archivedAt: archivedAt ?? undefined } : p); },
    openProject: (id: string) => projects.find(project => project.id === id),
    deleteProjects: (ids: string[]) => { projects = projects.filter(project => !ids.includes(project.id)); },
});
mock.module("@/lib/user-scope", () => ({ getActiveUserScope: () => scope }));
mock.module("@/services/canvas-sync-drafts", () => ({ preserveCanvasSyncDraft: (project: CanvasProject) => preserve(project) }));
mock.module("@/services/browser-workspace", () => ({ isBrowserWorkspace: () => browser }));
mock.module("@/services/browser-project-folder", () => ({
    getProjectFolderState: () => folder,
    initializeProjectFolder: () => initialize(),
    persistProjectToFolder: async (project: CanvasProject, options?: { deleted?: boolean }) => { writes.push({ project, deleted: options?.deleted }); return write(project, options); },
    restoreDeletedProjectFromFolder: async (id: string, revision: number) => {
        restoredFromFolder = {id, revision};
        if (!folder.ready || !folder.projectDirectories[id]) throw new Error("请重新选择原项目目录");
        return { ...project(id), revision: revision + 1 };
    },
    restoreFolderProjects: () => restoreProjects(),
    ensureFolderReady: () => ready(),
    pickProjectRoot: async () => [],
}));
mock.module("@/stores/canvas/use-canvas-store", () => ({
    useCanvasStore: { getState: state, setState: (updater: { projects: CanvasProject[] } | ((current: ReturnType<typeof state>) => { projects: CanvasProject[] })) => { projects = (typeof updater === "function" ? updater(state()) : updater).projects; } },
    flushCanvasStorePersistence: async () => { flushes++; await flush(); },
}));
mock.module("@/stores/canvas/use-canvas-history-store", () => ({ useCanvasHistoryStore: { getState: () => ({ recordDeletedProjects: (items: CanvasProject[], revision?: number) => { history.push(...items); deletionRevision = revision; } }) } }));
mock.module("@/stores/use-sync-progress-store", () => ({
    projectSyncProgress: (id: string) => progress.get(`${scope}\0${id}`),
    useSyncProgressStore: { getState: () => ({ setProjectProgress: (id: string, value: Record<string, unknown> | null, owner: string) => { const key = `${owner}\0${id}`; if (value) progress.set(key, { ...progress.get(key), ...value }); else progress.delete(key); } }) },
}));
const { captureBrowserArchiveDestination, persistBrowserCanvas, deleteBrowserCanvases, hydrateBrowserCanvases, readBrowserCanvas, restoreDeletedBrowserCanvas, setBrowserProjectArchived } = await import("../src/services/browser-canvas-repository");
const project = (id: string) => ({ id, title: "网页草稿", nodes: [], connections: [], revision: 0, createdAt: 1, updatedAt: 1 }) as unknown as CanvasProject;

beforeEach(() => {
    scope = "browser-test"; browser = true; projects = []; flushes = 0; history = []; writes.length = 0; progress.clear();
    folders = []; preserve = async () => {}; ready = async () => {}; restoreProjects = async () => [];
    deletionRevision = undefined; restoredFromFolder = undefined;
    flush = async () => {};
    folder = { supported: false, ready: false, status: "unsupported", rootName: "", projectDirectories: {}, deletedProjectIds: [] };
    initialize = async () => folder;
    write = async () => ({ revision: 7, directoryName: "qisitv-test" });
});


test("imported ZIP copies confirm the actual browser or directory target before any edit", async () => {
    projects = [project("local"), project("disk")];
    expect(await captureBrowserArchiveDestination()(["local"])).toBe("browser-cache");
    expect(progress.get("browser-test\0local")).toMatchObject({ phase: "done", storageTarget: "browser-cache" });
    folder = { ...folder, ready: true, rootName: "A", status: "ready", selectionVersion: 1 };
    expect(await captureBrowserArchiveDestination()(["disk"])).toBe("project-folder");
    expect(writes.map((item) => item.project.id)).toEqual(["disk"]);
    expect(progress.get("browser-test\0disk")).toMatchObject({ phase: "done", storageTarget: "project-folder" });
});

test("a ZIP stops at the first failed directory write and retains the remaining copies as browser drafts", async () => {
    projects = ["a", "b", "c"].map(project);
    folder = { ...folder, ready: true, rootName: "A", status: "ready", selectionVersion: 1 };
    write = async (copy) => {
        if (copy.id === "b") throw new Error("disk full");
        return { revision: 3, directoryName: copy.id };
    };
    await expect(captureBrowserArchiveDestination()(["a", "b", "c"])).rejects.toThrow("已确认保存 1 个画布，另有 2 个未确认");
    expect(writes.map((item) => item.project.id)).toEqual(["a", "b"]);
    expect(readBrowserCanvas("a")?.revision).toBe(3);
    expect(progress.get("browser-test\0a")).toMatchObject({ storageTarget: "project-folder" });
    for (const id of ["b", "c"]) {
        expect(readBrowserCanvas(id)?.browserDraftOnly).toBe(true);
        expect(progress.get("browser-test\0" + id)).toMatchObject({ phase: "done", storageTarget: "browser-cache" });
    }
    await persistBrowserCanvas("c");
    expect(writes.length).toBe(2);
    await persistBrowserCanvas("c", { bindDraft: true });
    expect(writes.length).toBe(3);
});

test("ZIP completion cannot target a different directory or a new workspace", async () => {
    projects = [project("a"), project("b")];
    folder = { ...folder, ready: true, rootName: "A", status: "ready", selectionVersion: 1 };
    const finish = captureBrowserArchiveDestination();
    folder = { ...folder, rootName: "B", selectionVersion: 2 };
    await expect(finish(["a"])).rejects.toThrow("项目根目录已切换");
    expect(readBrowserCanvas("a")?.browserDraftOnly).toBe(true);
    const next = captureBrowserArchiveDestination();
    scope = "other";
    await expect(next(["b"])).rejects.toThrow("网页工作区已改变");
    expect(readBrowserCanvas("b")?.browserDraftOnly).toBeUndefined();
    expect(writes).toEqual([]);
});

test("failed ZIP cache recovery never reports the missing copy as saved", async () => {
    projects = [project("lost")];
    flush = async () => { throw new DOMException("full", "QuotaExceededError"); };
    await expect(captureBrowserArchiveDestination()(["lost"])).rejects.toThrow("请保留原 ZIP");
    expect(progress.get("browser-test\0lost")).toMatchObject({ phase: "error" });
    expect(writes).toEqual([]);
});

test("opening a directory leaves browser drafts local until one is explicitly selected", async () => {
    const { mergeBrowserFolderProjects } = await import("../src/services/browser-folder-workspace");
    projects = [project("cached")];
    await persistBrowserCanvas("cached");
    expect(progress.get("browser-test\0cached")).toMatchObject({ storageTarget: "browser-cache" });
    folder = { supported: true, ready: true, status: "ready", rootName: "projects", projectDirectories: { disk: "existing" }, deletedProjectIds: [] };
    await mergeBrowserFolderProjects([project("disk")]);
    expect(writes).toEqual([]);
    expect(readBrowserCanvas("cached")?.browserDraftOnly).toBe(true);
    await persistBrowserCanvas("cached");
    expect(writes).toEqual([]);
    await persistBrowserCanvas("cached", { bindDraft: true });
    expect(writes.map((item) => item.project.id)).toEqual(["cached"]);
    expect(writes[0].project.browserDraftOnly).toBeUndefined();
    expect(progress.get("browser-test\0cached")).toMatchObject({ phase: "done", storageTarget: "project-folder" });
    expect(progress.get("browser-test\0disk")).toMatchObject({ phase: "done", storageTarget: "project-folder" });
});

test("a queued save cannot cross a directory switch during cache persistence", async () => {
    projects = [project("cached")];
    folder = { ...folder, ready: true, rootName: "A", status: "ready", selectionVersion: 1 };
    flush = async () => { folder = { ...folder, rootName: "B", selectionVersion: 2 }; };
    await expect(persistBrowserCanvas("cached")).rejects.toThrow("项目根目录已切换");
    expect(writes).toEqual([]);
});

test("a canvas is usable without directory support and reports only browser persistence", async () => {
    projects = [project("draft")];
    await persistBrowserCanvas("draft");
    expect(flushes).toBe(1);
    expect(writes).toHaveLength(0);
    expect(readBrowserCanvas("draft")?.title).toBe("网页草稿");
    expect(progress.get("browser-test\0draft")).toMatchObject({ phase: "done", storageTarget: "browser-cache" });
    expect(await hydrateBrowserCanvases()).toBe(false);
});

test("an Agent commit and editor autosave share one directory acknowledgement for the same document", async () => {
    projects = [project("script")];
    folder = { ...folder, supported: true, ready: true, status: "ready", rootName: "Shots" };
    let duringAcknowledgement: Promise<void> | undefined;
    flush = async () => {
        if (projects[0].revision === 7 && !duringAcknowledgement) duringAcknowledgement = persistBrowserCanvas("script");
    };
    const first = persistBrowserCanvas("script");
    expect(persistBrowserCanvas("script")).toBe(first);
    await first;
    expect(duringAcknowledgement).toBe(first);
    expect(writes).toHaveLength(1);
    expect(projects[0].revision).toBe(7);
});

test("coalescing never hides an edit, a draft binding or a failed directory write", async () => {
    projects = [{ ...project("draft"), browserDraftOnly: true }];
    folder = { ...folder, supported: true, ready: true, status: "ready", rootName: "Shots" };
    const cache = persistBrowserCanvas("draft");
    const bind = persistBrowserCanvas("draft", { bindDraft: true });
    expect(bind).not.toBe(cache);
    await Promise.all([cache, bind]);
    expect(writes).toHaveLength(1);
    expect(projects[0].browserDraftOnly).toBeUndefined();
    let edited: Promise<void> | undefined;
    write = async (saved) => {
        if (!edited) {
            projects = [{ ...projects[0], title: "手动改名" }];
            edited = persistBrowserCanvas("draft");
        }
        return { revision: (saved.revision ?? 0) + 1, directoryName: "draft" };
    };
    await persistBrowserCanvas("draft");
    await edited;
    expect(writes.map(({ project }) => project.title)).toEqual(["网页草稿", "网页草稿", "手动改名"]);
    expect(projects[0].revision).toBe(9);
    write = async () => { throw new Error("disk full"); };
    const failures = await Promise.allSettled([persistBrowserCanvas("draft"), persistBrowserCanvas("draft")]);
    expect(failures.map(result => result.status)).toEqual(["rejected", "rejected"]);
    expect(writes).toHaveLength(4);
    expect(projects[0].revision).toBe(9);
    expect(progress.get("browser-test\0draft")?.phase).toBe("error");
});

test("a real directory acknowledgement advances revision without overwriting newer live edits", async () => {
    projects = [project("folder")];
    folder = { ...folder, supported: true, ready: true, status: "ready", rootName: "Projects" };
    write = async (snapshot) => {
        if (writes.length === 1) projects = [{ ...projects[0], title: "保存时继续编辑" }];
        else expect(progress.get("browser-test\0folder")?.phase).toBe("saving");
        return { revision: (snapshot.revision ?? 0) + 1, directoryName: "qisitv-folder" };
    };
    await persistBrowserCanvas("folder");
    expect(projects[0]).toMatchObject({ title: "保存时继续编辑", revision: 2 });
    expect(writes).toHaveLength(2);
    expect(writes[1].project.title).toBe("保存时继续编辑");
    expect(flushes).toBe(4);
    expect(progress.get("browser-test\0folder")).toMatchObject({ phase: "done", storageTarget: "project-folder" });
});

test("reload confirms restored browser drafts and restores their browser-only save status", async () => {
    projects = [project("restored")];
    expect(progress.size).toBe(0);
    expect(await hydrateBrowserCanvases()).toBe(false);
    expect(flushes).toBe(1);
    expect(writes).toHaveLength(0);
    expect(progress.get("browser-test\0restored")).toMatchObject({ phase: "done", storageTarget: "browser-cache" });
});

test("reload never reports cache success when a selected directory needs reauthorization", async () => {
    projects = [project("restored-revoked")];
    folder = { ...folder, supported: true, status: "permission-required", rootName: "Projects" };
    await expect(hydrateBrowserCanvases()).rejects.toThrow("权限已失效");
    expect(flushes).toBe(1);
    expect(writes).toHaveLength(0);
    expect(progress.get("browser-test\0restored-revoked")).toMatchObject({ phase: "error", storageTarget: undefined });
});

test("revoked directory permission preserves the browser draft but does not report a successful save", async () => {
    projects = [project("revoked")];
    folder = { ...folder, supported: true, status: "permission-required", rootName: "Projects" };
    await expect(persistBrowserCanvas("revoked")).rejects.toThrow("权限已失效");
    expect(flushes).toBe(1);
    expect(writes).toHaveLength(0);
    expect(progress.get("browser-test\0revoked")).toMatchObject({ phase: "error", storageTarget: undefined });
});

test("directory write errors never become cache-only success", async () => {
    projects = [project("failed")];
    folder = { ...folder, supported: true, ready: true, status: "ready", rootName: "Projects" };
    write = async () => { throw new Error("disk full"); };
    await expect(persistBrowserCanvas("failed")).rejects.toThrow("disk full");
    expect(projects).toHaveLength(1);
    expect(progress.get("browser-test\0failed")).toMatchObject({ phase: "error", storageTarget: undefined });
});

test("engine-owned documents cannot enter browser writes or deletion", async () => {
    projects = [{ ...project("owned"), engineAuthority: { kind: "local-engine", workspaceId: "native" } } as CanvasProject];
    await expect(persistBrowserCanvas("owned")).rejects.toThrow("本机引擎接管");
    await expect(deleteBrowserCanvases(["owned"])).rejects.toThrow("本机引擎接管");
    expect(flushes).toBe(0);
    expect(writes).toHaveLength(0);
    expect(projects).toHaveLength(1);
});

test("changing the workspace during folder initialization prevents writes to the new owner", async () => {
    projects = [project("switched")];
    initialize = async () => { scope = "different"; return folder; };
    await expect(persistBrowserCanvas("switched")).rejects.toThrow("工作区已改变");
    expect(flushes).toBe(0);
    expect(writes).toHaveLength(0);
    expect(progress.has("different\0switched")).toBe(false);
});

test("browser draft deletion records local history without contacting a native repository", async () => {
    projects = [project("delete")];
    expect(await deleteBrowserCanvases(["delete"])).toHaveLength(1);
    expect(projects).toHaveLength(0);
    expect(history).toHaveLength(1);
    expect(writes).toHaveLength(0);
    expect(flushes).toBe(1);
});

test("rolling back a failed project copy removes its draft without a recycle bin entry", async () => {
    projects = [project("duplicate")];
    await deleteBrowserCanvases(["duplicate"], false);
    expect(projects).toHaveLength(0);
    expect(history).toHaveLength(0);
    expect(flushes).toBe(1);
});

test("failed directory tombstones leave the live canvas intact", async () => {
    projects = [project("delete-failed")];
    folder = { ...folder, supported: true, ready: true, status: "ready", rootName: "Projects" };
    write = async () => { throw new Error("cannot delete"); };
    await expect(deleteBrowserCanvases(["delete-failed"])).rejects.toThrow("cannot delete");
    expect(writes[0].deleted).toBe(true);
    expect(projects).toHaveLength(1);
    expect(history).toHaveLength(0);
});

test("failed browser-cache deletion keeps the editable document and no false recovery receipt", async () => {
    projects = [project("quota")];
    flush = async () => { throw new Error("IndexedDB unavailable"); };
    await expect(deleteBrowserCanvases(["quota"])).rejects.toThrow("IndexedDB unavailable");
    expect(projects.map(item => item.id)).toEqual(["quota"]);
    expect(history).toHaveLength(0);
});

test("switching owner during a deletion flush cannot record or restore data in the next workspace", async () => {
    projects = [project("previous-owner")];
    flush = async () => { scope = "next-owner"; projects = [project("new-owner")]; throw new Error("old write failed"); };
    await expect(deleteBrowserCanvases(["previous-owner"])).rejects.toThrow("old write failed");
    expect(projects.map(item => item.id)).toEqual(["new-owner"]);
    expect(history).toHaveLength(0);
});

test("archives and reopens a project group in the same browser and disk folders", async () => {
    const a = { ...project("a"), workspaceProjectId: "a", revision: 2 };
    const b = { ...project("b"), workspaceProjectId: "a", browserDraftOnly: true };
    projects = [a, b, project("other")];
    folder = { ...folder, ready: true, status: "ready", rootName: "Projects", projectDirectories: {a: "bound-a"} };
    const { archivedIds, archivedAt } = await setBrowserProjectArchived("b", true);
    expect(archivedIds).toEqual(["a", "b"]);
    expect(archivedAt).toBeTruthy();
    expect(projects.map(p => p.archivedAt)).toEqual([archivedAt, archivedAt, undefined]);
    expect(writes.map(w => [w.project.id, w.project.archivedAt])).toEqual([["a", archivedAt]]);
    await setBrowserProjectArchived("a", false);
    expect(projects.map(p => [p.id, p.archivedAt])).toEqual([["a", undefined], ["b", undefined], ["other", undefined]]);
    expect(writes.at(-1)?.project.archivedAt).toBeUndefined();
});

test("partial folder failure rolls back the group's archive markers", async () => {
    projects = [project("a"), { ...project("b"), workspaceProjectId: "a" }];
    folder = { ...folder, ready: true, status: "ready", rootName: "Projects", projectDirectories: {a: "a", b: "b"} };
    write = async p => { if (p.id === "b" && p.archivedAt) throw Error("disk full"); return {revision: 3, directoryName: p.id}; };
    await expect(setBrowserProjectArchived("a", true)).rejects.toThrow("disk full");
    expect(projects.some(p => Boolean(p.archivedAt))).toBe(false);
    expect([...writes].reverse().find(w => w.project.id === "a")?.project.archivedAt).toBeUndefined();
});

test("disk recovery uses the confirmed tombstone and understands older receipts", async () => {
    const p = { ...project("recover"), revision: 6 };
    projects = [p];
    folder = { ...folder, ready: true, status: "ready", rootName: "Projects", projectDirectories: {recover: "original"} };
    await deleteBrowserCanvases(["recover"]);
    expect(deletionRevision).toBe(7);
    const receipt = {id: p.id, title: p.title, createdAt: p.createdAt, updatedAt: p.updatedAt, deletedAt: "today", nodeCount: 0, project: p};
    await restoreDeletedBrowserCanvas({ ...receipt, folderDeletionRevision: deletionRevision });
    expect(restoredFromFolder).toEqual({id: p.id, revision: 7});
    expect(projects[0]).toMatchObject({id: p.id, revision: 8});
    projects = [];
    await restoreDeletedBrowserCanvas(receipt);
    expect(restoredFromFolder).toEqual({id: p.id, revision: 7});
    projects = [];
    folder = { ...folder, projectDirectories: {} };
    await expect(restoreDeletedBrowserCanvas(receipt)).rejects.toThrow("原项目目录");
    expect(projects).toHaveLength(0);
});

test("one revoked file never prevents reporting persistence for remaining drafts", async () => {
    projects = [project("bound"), { ...project("draft"), browserDraftOnly: true }, project("other")];
    folder = { ...folder, supported: true, rootName: "A", status: "permission-required" };
    await expect(hydrateBrowserCanvases()).rejects.toThrow("权限");
    expect(progress.get("browser-test\0draft")).toMatchObject({ phase: "done", storageTarget: "browser-cache" });
    for (const id of ["bound", "other"]) expect(progress.get("browser-test\0" + id)?.phase).toBe("error");
});

test("directory merge keeps newer changes while waiting for local draft preservation", async () => {
    const { mergeBrowserFolderProjects } = await import("../src/services/browser-folder-workspace");
    projects = [project("a"), project("removed")];
    const at = new Date().toISOString();
    const group = { id: "film", name: "副本上的片名", createdAt: at, updatedAt: at };
    folder = { ...folder, ready: true, rootName: "A", projectGroups: [group] };
    folders = [{ ...group, id: "unrelated" }];
    preserve = async () => {
        projects = [{ ...project("a"), revision: 8, title: "继续编辑", folderId: group.id }, { ...project("new"), revision: 1 }];
    };
    await mergeBrowserFolderProjects([{ ...project("a"), title: "磁盘", revision: 7 }, project("removed")]);
    expect(projects.map(item => item.id)).toEqual(["a", "new"]);
    expect(projects[0]).toMatchObject({ revision: 8, title: "继续编辑" });
    expect(folders).toEqual([group]);
    expect(progress.has("browser-test\0a")).toBe(false);
});

test("new canvas waits for the active directory scan without reporting revoked access", async () => {
    folder = { ...folder, supported: true, status: "scanning", rootName: "A" };
    projects = [project("new")];
    ready = async () => {
        expect(writes).toHaveLength(0);
        folder = { ...folder, status: "ready", ready: true };
    };
    await persistBrowserCanvas("new");
    expect(writes).toHaveLength(1);
    expect(progress.get("browser-test\0new")).toMatchObject({ phase: "done", storageTarget: "project-folder" });
});

test("scanning an older library cannot discard a new disk-bound canvas during navigation", async () => {
    folder = { ...folder, supported: true, status: "ready", ready: true, rootName: "A" };
    restoreProjects = async () => {
        projects = [project("new")];
        await persistBrowserCanvas("new");
        return [project("old")];
    };
    await hydrateBrowserCanvases();
    expect(projects.map(p => p.id)).toEqual(["old", "new"]);
    expect(readBrowserCanvas("new")?.revision).toBe(7);
    expect(readBrowserCanvas("new")?.browserDraftOnly).toBeUndefined();
});
