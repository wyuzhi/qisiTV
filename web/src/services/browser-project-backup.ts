import type { CanvasFolder } from "@/stores/canvas/use-canvas-store";
import { localCanvasProjectGroup } from "@/lib/canvas/canvas-workspace-project";
import { digestMedia, openProjectMedia } from "./browser-folder-media";
import { parseProjectDocument, readBrowserProjectManifest, type ProjectDirectoryHandle as Directory, type ProjectFolderManifest as Manifest } from "./browser-project-folder";
import {
    BACKUP_MARKER, MANIFEST, PROJECT_DIRS, commitProjectGroup, isMissingFile, listProjectDirectories,
    localDocumentJSON, localProjectDirectoryName, safeMediaPath, safeSegment, withoutSecrets, writeProjectFile, type LocalProjectGroup,
} from "./browser-project-layout";
import { readFolderTaskReceipts, writeFolderTaskReceipt } from "./browser-task-folder-receipts";

type Binding = { directory: Directory; revision: number; relative: string };
type BackupInput = {
    source: Directory;
    target: Directory;
    bindings: ReadonlyMap<string, Binding>;
    groups: ReadonlyMap<string, LocalProjectGroup>;
    findGroup?: (id: string) => Promise<CanvasFolder | undefined>;
    lock: <T>(name: string, action: () => Promise<T>) => Promise<T>;
    check: () => void;
    progress?: (done: number, total: number) => void;
};
type Stats = { canvases: number; media: number; receipts: number; exports: number; revisions: number };
const changed = () => new Error("源项目发生变化，请重新打开项目根目录后再备份。");
function taskSnapshot(tasks: Awaited<ReturnType<typeof readFolderTaskReceipts>>) {
    return JSON.stringify([...tasks].sort((a, b) => a.task.id < b.task.id ? -1 : a.task.id > b.task.id ? 1 : 0));
}

async function newChild(parent: Directory, name: string) {
    safeSegment(name);
    try { await parent.getDirectoryHandle(name); }
    catch (error) { if (isMissingFile(error)) return parent.getDirectoryHandle(name, { create: true }); throw error; }
    throw new Error("备份目录出现同名文件夹，已停止写入。");
}

async function* files(root: Directory, name: string) {
    let sub: Directory;
    try { sub = await root.getDirectoryHandle(name); }
    catch (error) { if (isMissingFile(error)) return; throw error; }
    for await (const entry of sub.values()) if (entry.kind === "file") yield entry;
}

async function copyHashed(parent: Directory, name: string, file: File, expected: string) {
    await writeProjectFile(parent, name, file);
    const copy = await (await parent.getFileHandle(name)).getFile();
    if (copy.size !== file.size || await digestMedia(copy) !== expected) throw new Error(`备份文件校验失败，原文件未改动。请检查 ${name}`);
}

// Only copy files owned by the application. Never mirror arbitrary sibling
// files or state belonging to a paired engine or another user.
async function copyCanvas(source: Directory, dest: Directory, doc: Manifest, stats: Stats) {
    const id = doc.project.id;
    const copied = new Map<string, string>();
    for (const dir of PROJECT_DIRS) await dest.getDirectoryHandle(dir, { create: true });
    const copyReferenced = async (data: Manifest) => {
        for (const item of Object.values(data.media)) {
            const [folder, name] = safeMediaPath(item.path);
            if (folder === ".qisitv" || folder === "exports") throw new Error("媒体记录指向了保留目录，备份已停止。");
            if (copied.has(item.path)) {
                if (copied.get(item.path) !== item.sha256) throw new Error("历史版本与当前素材有冲突，未完成备份。");
                continue;
            }
            const file = await openProjectMedia(source, folder, name);
            if (file.size !== item.bytes) throw new Error(`素材大小改变，请检查 ${item.path}`);
            await copyHashed(await dest.getDirectoryHandle(folder), name, file, item.sha256);
            copied.set(item.path, item.sha256);
            stats.media++;
        }
    };
    await copyReferenced(doc);
    const meta = await dest.getDirectoryHandle(".qisitv");
    for await (const entry of files(source, ".qisitv")) {
        const match = /^revision-([1-9]\d*)\.json$/.exec(entry.name);
        if (!match || Number(match[1]) >= doc.revision) continue;
        const history = await parseProjectDocument(await entry.getFile());
        if (history.project.id !== id || history.revision !== Number(match[1])) throw new Error("历史画布身份或版本不一致。");
        await copyReferenced(history);
        await writeProjectFile(meta, entry.name, localDocumentJSON(withoutSecrets(history)));
        stats.revisions++;
    }
    for await (const entry of files(source, "exports")) {
        if (!/^\d{13}-[a-f0-9]{8}-.+$/i.test(entry.name)) continue;
        const file = await entry.getFile();
        await copyHashed(await dest.getDirectoryHandle("exports"), entry.name, file, await digestMedia(file));
        stats.exports++;
    }
    const tasks = await readFolderTaskReceipts(source, id);
    for (const record of tasks) await writeFolderTaskReceipt(dest, record);
    if ((await readFolderTaskReceipts(dest, id)).length !== tasks.length) throw new Error("任务回执备份不完整。");
    stats.receipts += tasks.length;
    await writeProjectFile(dest, MANIFEST, localDocumentJSON(withoutSecrets(doc)));
    const saved = await readBrowserProjectManifest(dest);
    if (saved?.project.id !== id || saved.revision !== doc.revision) throw new Error("画布备份校验失败。");
    stats.canvases++;
    return taskSnapshot(tasks);
}

async function verifySource(input: BackupInput, taskStates: Map<string, string>) {
    const pending = new Set(input.bindings.keys());
    const groups = new Set(input.groups.keys());
    for await (const { entry, relative, group } of listProjectDirectories(input.source, (_, error) => { throw error; })) {
        input.check();
        if (group) {
            const stored = input.groups.get(group.folder.id);
            if (!groups.delete(group.folder.id) || group.revision !== stored?.revision || stored.directory.name !== relative) throw changed();
        }
        const latest = await readBrowserProjectManifest(entry);
        if (!latest) continue;
        const id = latest.project.id;
        const binding = input.bindings.get(id);
        if (!pending.delete(id) || binding?.relative !== relative || binding.revision !== latest.revision) throw changed();
        if (taskSnapshot(await readFolderTaskReceipts(entry, id)) !== taskStates.get(id)) throw changed();
    }
    if (pending.size || groups.size) throw changed();
}

export async function backupBrowserProjects(input: BackupInput) {
    const { source, target, check, bindings, groups, progress } = input;
    check();
    if (source === target || await source.resolve?.(target) != null) throw new Error("请在原项目目录外选择一个空文件夹。");
    if (await target.queryPermission({ mode: "readwrite" }) !== "granted") throw new Error("未获得备份文件夹读写权限。");
    for await (const entry of target.values()) {
        if (entry.kind !== "file" || entry.name !== ".DS_Store") throw new Error("请选择空文件夹，避免覆盖已有文件。");
    }
    const stats: Stats = { canvases: 0, media: 0, receipts: 0, exports: 0, revisions: 0 };
    const mark = (complete: boolean) => writeProjectFile(target, BACKUP_MARKER, localDocumentJSON({
        format: "qisitv-browser-backup", formatVersion: 1, complete, ...stats,
    }));
    const destinations = new Map<string, Directory>();
    const taskStates = new Map<string, string>();
    const addFolder = async (folder: CanvasFolder) => {
        const directory = await newChild(target, localProjectDirectoryName(folder.name, folder.id));
        await commitProjectGroup(directory, folder, 0);
        destinations.set("folder:" + folder.id, directory);
    };
    check();
    await mark(false);
    progress?.(0, bindings.size);
    for (const group of groups.values()) if (!group.deleted) await addFolder(group.folder);
    // An original legacy root, if present, keeps the top-level manifest.
    const entries = [...bindings].sort((a, b) => a[1].relative.split("/").length - b[1].relative.split("/").length || a[0].localeCompare(b[0]));
    for (const [id, binding] of entries) {
        await input.lock(`qisitv:project-folder:${id}`, async () => {
            check();
            const manifest = await readBrowserProjectManifest(binding.directory);
            if (!manifest || manifest.project.id !== id || manifest.revision !== binding.revision) throw changed();
            const project = manifest.project;
            if (project.folderId && groups.get(project.folderId)?.deleted) delete project.folderId;
            const owner = localCanvasProjectGroup(project);
            if (project.folderId && !destinations.has(owner)) {
                await addFolder(await input.findGroup?.(project.folderId) ?? {
                    id: project.folderId, name: project.title || "项目", createdAt: project.createdAt, updatedAt: project.updatedAt,
                });
            }
            const parent = destinations.get(owner);
            const leaf = localProjectDirectoryName(project.title, project.id);
            const destination = await newChild(parent ? await parent.getDirectoryHandle("canvases", { create: true }) : target, leaf);
            if (!parent) destinations.set(owner, destination);
            taskStates.set(id, await copyCanvas(binding.directory, destination, manifest, stats));
        });
        progress?.(stats.canvases, bindings.size);
    }
    await verifySource(input, taskStates);
    check();
    await mark(true);
    return { ...stats, name: target.name };
}
