import type { CanvasFolder } from "@/stores/canvas/use-canvas-store";
import type { ProjectDirectoryHandle } from "./browser-project-folder";

export const MANIFEST = "project.qisitv.json";
export const BACKUP_MARKER = "backup.qisitv.json";
export const GROUP_MANIFEST = "project-group.qisitv.json";
export const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;
const MAX_GROUP_BYTES = 8 * 1024 * 1024;

const SECRET = /^(?:api[-_]?key|x[-_]?api[-_]?key|authorization|credentials?|credentialRef|headers|token|access[-_]?token|refresh[-_]?token|pairingToken|connectionToken|client[-_]?secret|secret|password)$/i;
export function withoutSecrets(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(withoutSecrets);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).filter(([key]) => !SECRET.test(key)).map(([key, item]) => {
        // Browser task JSON strings otherwise bypass recursive redaction.
        if ((key === "inputJson" || key === "resultJson") && typeof item === "string" && item) return [key, JSON.stringify(withoutSecrets(JSON.parse(item)))];
        return [key, withoutSecrets(item)];
    }));
}

export const PROJECT_DIRS = ["references", "images", "videos", "audio", "exports", ".qisitv"];
export function safeMediaPath(path: string) {
    const parts = path.split("/");
    if (parts.length !== 2 || !PROJECT_DIRS.includes(parts[0])) throw new Error("项目媒体路径必须位于项目文件夹内");
    parts.forEach(safeSegment);
    return parts;
}

export function localDocumentJSON(value: unknown, limit = MAX_MANIFEST_BYTES) {
    const json = JSON.stringify(value);
    if (new Blob([json]).size > limit) {
        throw new Error(`项目文档超过 ${limit / (1024 * 1024)} MiB，未覆盖原文件。请拆分画布或移除过大的内嵌内容后再保存。`);
    }
    return json;
}

export function isMissingFile(error: unknown) {
    return (error as { name?: unknown })?.name === "NotFoundError";
}

export function safeSegment(value: string) {
    if (!value || value === "." || value === ".." || /[/\\:\u0000-\u001f]/.test(value)) throw new Error("项目文件路径不安全");
    return value;
}

export function localProjectDirectoryName(title: string, id: string) {
    const name = Array.from(title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-").trim().replace(/^\.+|\.+$/g, "").trim()).slice(0, 44).join("") || "项目";
    if (typeof id !== "string" || !/^[\w-]{1,160}$/.test(id)) throw new Error("项目 ID 无效");
    return safeSegment(`${name}-${id.slice(0, 48)}`);
}

/** A directory name from the UI may designate a legacy project or a member
 * canvas. No other relative path can be passed to the engine. */
export function canvasDirectoryParts(relative: string) {
    if (typeof relative !== "string") throw new Error("项目文件路径无效");
    const parts = relative.split("/");
    if (parts.length !== 1 && !(parts.length === 3 && parts[1] === "canvases")) throw new Error("项目文件路径无效");
    return parts.map(safeSegment);
}

export async function openCanvasDirectory(root: ProjectDirectoryHandle, relative: string, create = false) {
    let current = root;
    for (const part of canvasDirectoryParts(relative)) current = await current.getDirectoryHandle(part, { create });
    return current;
}

export async function writeProjectFile(directory: ProjectDirectoryHandle, name: string, data: Blob | string) {
    const file = await directory.getFileHandle(safeSegment(name), { create: true });
    const writable = await file.createWritable();
    try {
        await writable.write(data);
        await writable.close();
    } catch (error) {
        await writable.abort().catch(() => undefined);
        throw error;
    }
}

export async function assertReadableRoot(root: ProjectDirectoryHandle) {
    for (const name of [GROUP_MANIFEST, MANIFEST]) {
        try { await root.getFileHandle(name); }
        catch (error) { if (isMissingFile(error)) continue; throw error; }
        throw new Error("这里是单个项目或画布，请选择包含所有项目的上级文件夹。");
    }
    let marker: File;
    try { marker = await (await root.getFileHandle(BACKUP_MARKER)).getFile(); }
    catch (error) { if (isMissingFile(error)) return; throw error; }
    const data = marker.size > 0 && marker.size < 4096 && JSON.parse(await marker.text());
    if (data?.format !== "qisitv-browser-backup" || data.formatVersion !== 1 || data.complete !== true) {
        throw new Error("这份备份尚未完成。请使用原项目文件夹，另选空文件夹重新备份。");
    }
}

function groupFields(folder: CanvasFolder): CanvasFolder {
    if (!folder || typeof folder.id !== "string" || !/^[\w-]{1,160}$/.test(folder.id) || typeof folder.name !== "string" || !folder.name.trim()
        || typeof folder.createdAt !== "string" || typeof folder.updatedAt !== "string"
        || !Number.isFinite(Date.parse(folder.createdAt)) || !Number.isFinite(Date.parse(folder.updatedAt))) {
        throw new Error("项目分组信息不完整，请检查项目文件夹");
    }
    const cover = folder.coverDataUrl;
    return {
        id: folder.id, name: folder.name.trim(), createdAt: folder.createdAt, updatedAt: folder.updatedAt,
        ...(typeof cover === "string" && /^data:image\/(?:jpeg|webp|png);base64,[A-Za-z0-9+/=\s]+$/i.test(cover) ? { coverDataUrl: cover } : {}),
    };
}

export type LocalProjectGroup = { folder: CanvasFolder; directory: ProjectDirectoryHandle; revision: number; deleted?: boolean };

export async function readProjectGroup(directory: ProjectDirectoryHandle): Promise<LocalProjectGroup | undefined> {
    let file: File;
    try { file = await (await directory.getFileHandle(GROUP_MANIFEST)).getFile(); }
    catch (error) { if (isMissingFile(error)) return; throw error; }
    if (!file.size) return;
    if (file.size > MAX_GROUP_BYTES) throw new Error("项目分组文档过大");
    const data = JSON.parse(await file.text());
    if (data?.format !== "qisitv-project-group" || data.formatVersion !== 1 || !Number.isSafeInteger(data.revision) || data.revision < 1) {
        throw new Error("无法识别项目分组文档");
    }
    return { folder: groupFields(data.folder), directory, revision: data.revision, deleted: data.deleted === true };
}

export async function commitProjectGroup(directory: ProjectDirectoryHandle, folder: CanvasFolder, expected: number, deleted = false) {
    const previous = await readProjectGroup(directory);
    if ((previous?.revision ?? 0) !== expected || (previous && previous.folder.id !== folder.id) || previous?.deleted) {
        throw Object.assign(new Error("项目分组已在其他窗口修改或删除，请重新打开文件夹。"), { status: 409 });
    }
    const clean = groupFields(folder);
    const data = { format: "qisitv-project-group", formatVersion: 1, folder: clean, revision: expected + 1, deleted };
    await writeProjectFile(directory, GROUP_MANIFEST, localDocumentJSON(data, MAX_GROUP_BYTES));
    return { directory, folder: clean, revision: data.revision, deleted };
}

/** Scan the two explicit layouts. Never recursively walk arbitrary user files. */
export async function* listProjectDirectories(root: ProjectDirectoryHandle, onError: (relative: string, error: unknown) => void) {
    await assertReadableRoot(root);
    for await (const directory of root.values()) {
        if (directory.kind !== "directory") continue;
        try {
            const relative = safeSegment(directory.name);
            const group = await readProjectGroup(directory);
            yield { entry: directory, relative, group };
            if (!group) {
                try { await directory.getFileHandle(MANIFEST); }
                catch (error) { if (isMissingFile(error)) continue; throw error; }
            }
            let children: ProjectDirectoryHandle;
            try { children = await directory.getDirectoryHandle("canvases"); }
            catch (error) { if (isMissingFile(error)) continue; throw error; }
            for await (const entry of children.values()) {
                if (entry.kind !== "directory") continue;
                yield { entry, relative: `${relative}/canvases/${safeSegment(entry.name)}`, group: undefined };
            }
        } catch (error) { onError(directory.name, error); }
    }
}
