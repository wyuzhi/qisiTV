import { folderHandleStore } from "./browser-workspace-stores";
import { localCanvasProjectGroup as localGroup } from "@/lib/canvas/canvas-workspace-project";
import { assertBrowserManifestWritable } from "@/services/browser-engine-migration";
import {
    PROJECT_DIRS, safeMediaPath, withoutSecrets, MANIFEST, assertReadableRoot, MAX_MANIFEST_BYTES, localDocumentJSON, safeSegment, isMissingFile as notFound, writeProjectFile as writeFile,
    localProjectDirectoryName, listProjectDirectories, openCanvasDirectory, readProjectGroup, commitProjectGroup, type LocalProjectGroup,
} from "./browser-project-layout";
import { conflictingMediaOwners, digestMedia as digest, openProjectMedia, rememberFolderMedia, resetFolderMedia } from "./browser-folder-media";
import type { CanvasFolder, CanvasProject } from "@/stores/canvas/use-canvas-store";
import type { CanvasDrawingSnapshot, CanvasDrawingRender } from "@/lib/canvas/canvas-drawing-storage";

export type ProjectDirectoryHandle = {
    kind: "directory";
    name: string;
    resolve?(entry: ProjectDirectoryHandle): Promise<string[] | null>;
    getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<ProjectDirectoryHandle>;
    getFileHandle(name: string, options?: { create?: boolean }): Promise<ProjectFileHandle>;
    values(): AsyncIterable<ProjectDirectoryHandle | ProjectFileHandle>;
    queryPermission(options: { mode: "readwrite" }): Promise<PermissionState>;
    requestPermission(options: { mode: "readwrite" }): Promise<PermissionState>;
};
type ProjectFileHandle = {
    kind: "file";
    name: string;
    getFile(): Promise<File>;
    createWritable(): Promise<{ write(data: Blob | string): Promise<void>; close(): Promise<void>; abort(): Promise<void> }>;
};
export type ProjectFolderState = {
    supported: boolean;
    ready: boolean;
    status: "unsupported" | "unselected" | "permission-required" | "scanning" | "ready" | "error";
    rootName: string;
    error?: string;
    selectionVersion?: number;
    skippedDirectories?: { directory: string; reason: string }[];
    projectDirectories: Record<string, string>;
    deletedProjectIds: string[];
    projectGroups?: CanvasFolder[];
    deletedGroupIds?: string[];
};
type MediaEntry = { path: string; mimeType: string; bytes: number; sha256: string; kind: "image" | "video" | "audio" | "file" };
type ProjectBinding = {
    directory: ProjectDirectoryHandle;
    relative: string;
    group: string;
    revision: number;
    deleted?: boolean;
    previews?: Map<string, { url: string; hash: string; modified?: number }>;
};
type DrawingBundle = { document: CanvasDrawingSnapshot; preview?: Blob | null; render?: CanvasDrawingRender | null };
type SavedDrawing = { document: CanvasDrawingSnapshot; previewKey?: string; render?: Omit<CanvasDrawingRender, "blob"> & { blobKey: string } };
export type ProjectFolderManifest = {
    format: "qisitv-project";
    formatVersion: 1;
    revision: number;
    project: CanvasProject;
    media: Record<string, MediaEntry>;
    drawings?: Record<string, SavedDrawing>;
    deletedAt?: string;
};
type FolderDependencies = {
    supported: () => boolean;
    pick: () => Promise<ProjectDirectoryHandle>;
    pickBackup?: () => Promise<ProjectDirectoryHandle>;
    readHandle: () => Promise<ProjectDirectoryHandle | null>;
    rememberHandle: (handle: ProjectDirectoryHandle) => Promise<unknown>;
    findGroup?: (id: string) => Promise<CanvasFolder | undefined>;
    deferMedia?: typeof rememberFolderMedia;
    resetMedia?: typeof resetFolderMedia;
    readBlob: (key: string) => Promise<Blob | null>;
    cacheBlob: (key: string, blob: Blob, kind: MediaEntry["kind"]) => Promise<string>;
    readLocalUrl: (url: string) => Promise<Blob>;
    readDrawing?: (projectId: string, drawingId: string) => Promise<DrawingBundle | null>;
    cacheDrawing?: (projectId: string, drawingId: string, drawing: DrawingBundle) => Promise<void>;
    restoreReceipts?: (project: CanvasProject, directory: ProjectDirectoryHandle) => Promise<void>;
    copyDraftReceipts?: (projectId: string, directory: ProjectDirectoryHandle) => Promise<void>;
    lock: <T>(name: string, action: () => Promise<T>) => Promise<T>;
};
const LOCAL_URL = /^(?:blob:|data:(?:image|video|audio|application)\/)/i;

function conflict(message: string): never { throw Object.assign(new Error(message), { status: 409 }); }
function replaceStrings(value: unknown, replacements: Map<string, string>): unknown {
    if (typeof value === "string") return replacements.get(value) ?? value;
    if (Array.isArray(value)) return value.map((item) => replaceStrings(item, replacements));
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, replaceStrings(item, replacements)]));
}
function mediaKind(blob: Blob): MediaEntry["kind"] {
    if (blob.type.startsWith("image/")) return "image";
    if (blob.type.startsWith("video/")) return "video";
    if (blob.type.startsWith("audio/")) return "audio";
    return "file";
}
function extension(mime: string) {
    return ({ "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif", "image/svg+xml": "svg", "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov", "audio/mpeg": "mp3", "audio/wav": "wav", "audio/mp4": "m4a", "audio/ogg": "ogg", "audio/webm": "webm" } as Record<string, string>)[mime] || "bin";
}
async function readManifest(directory: ProjectDirectoryHandle): Promise<ProjectFolderManifest | null> {
    // The engine reserves the original directory before committing its import.
    // Even an interrupted import can therefore never reopen a second writer.
    try {
        const metadata = await directory.getDirectoryHandle(".qisitv");
        await metadata.getFileHandle("migration-pending.json");
        conflict("此项目已开始迁移到本机引擎，请在引擎中完成或重试迁移；浏览器不能覆盖原项目。");
    } catch (error) { if (!notFound(error)) throw error; }
    let file: File;
    try { file = await (await directory.getFileHandle(MANIFEST)).getFile(); }
    catch (error) { if (notFound(error)) return null; throw error; }
    // Creating a new handle can leave an empty file when the first atomic
    // writer aborts. It has never contained a committed project revision.
    if (file.size === 0) return null;
    return parseProjectDocument(file);
}

export async function parseProjectDocument(file: File) {
    if (file.size > MAX_MANIFEST_BYTES) throw new Error("项目文档过大，已停止读取");
    const text = await file.text();
    let data: ProjectFolderManifest;
    try { data = JSON.parse(text) as ProjectFolderManifest; }
    catch { throw new Error("项目文档格式有误，请检查 project.qisitv.json 或从备份恢复。"); }
    assertBrowserManifestWritable(data);
    if (!data || data.format !== "qisitv-project" || data.formatVersion !== 1 || !Number.isSafeInteger(data.revision) || data.revision < 1 || !data.project || typeof data.project.id !== "string" || !data.project.id || (data.project.folderId != null && typeof data.project.folderId !== "string") || !Array.isArray(data.project.nodes) || !Array.isArray(data.project.connections) || !data.media || typeof data.media !== "object") throw new Error(`无法识别项目文档 ${file.name}`);
    for (const media of Object.values(data.media)) {
        safeMediaPath(media.path);
        if (!/^[a-f0-9]{64}$/.test(media.sha256) || !Number.isSafeInteger(media.bytes) || media.bytes < 0 || typeof media.mimeType !== "string" || !["image", "video", "audio", "file"].includes(media.kind)) throw new Error("项目媒体记录损坏");
    }
    return data;
}

/** The file system is authoritative; IndexedDB is only a handle/media cache. */
export function createProjectFolderStorage(deps: FolderDependencies) {
    let root: ProjectDirectoryHandle | null = null;
    let initializing: Promise<void> | undefined;
    let initialProjects: CanvasProject[] | undefined;
    let scan: { root: ProjectDirectoryHandle; result: Promise<CanvasProject[]> } | undefined;
    const bindings = new Map<string, ProjectBinding>();
    const groups = new Map<string, LocalProjectGroup>();
    const ambiguousGroups = new Set<string>();
    const listeners = new Set<() => void>();
    let state: ProjectFolderState = { supported: deps.supported(), ready: false, status: deps.supported() ? "unselected" : "unsupported", rootName: "", projectDirectories: {}, deletedProjectIds: [] };
    const update = (patch: Partial<ProjectFolderState>) => {
        state = {
            ...state, ...patch,
            projectDirectories: Object.fromEntries(Array.from(bindings, ([id, value]) => [id, value.relative])),
            deletedProjectIds: [...bindings].filter(([, value]) => value.deleted).map(([id]) => id),
            projectGroups: [...groups.values()].filter(group => !group.deleted).map(group => group.folder),
            deletedGroupIds: [...groups.values()].filter(group => group.deleted).map(group => group.folder.id),
        };
        listeners.forEach((listener) => listener());
    };
    const assertRoot = (selected: ProjectDirectoryHandle) => {
        if (root !== selected) throw new DOMException("项目根目录已切换，请重新打开项目", "AbortError");
    };
    const requireAccess = async () => {
        if (!deps.supported()) throw new Error("请使用桌面 Chrome 或 Edge 打开起司 TV，以保存到本机文件夹");
        if (!root) throw new Error("请先选择项目保存文件夹");
        const selected = root;
        const permission = await selected.queryPermission({ mode: "readwrite" });
        assertRoot(selected);
        if (permission !== "granted") {
            update({ ready: false, status: "permission-required" });
            throw new Error("项目文件夹权限已失效，请点击重新授权后再保存");
        }
        return selected;
    };
    const restoreProject = async (entry: ProjectDirectoryHandle, manifest: ProjectFolderManifest, shared = new Map<string, string>()) => {
        // Keep large playable media file-backed. File.size and File.lastModified
        // don't read the body. Explicit materialization verifies the digest.
        const blobs: Array<{ key: string; media: MediaEntry; blob: Blob; modified: number }> = [];
        for (const [key, media] of Object.entries(manifest.media)) {
            const [parent, name] = safeMediaPath(media.path);
            const file = await openProjectMedia(entry, parent, name);
            const lazy = deps.deferMedia && (media.kind === "video" || media.kind === "audio");
            if (file.size !== media.bytes || (!lazy && await digest(file) !== media.sha256)) {
                throw new Error(`项目素材缺失或被修改：${entry.name}/${media.path}`);
            }
            blobs.push({ key, media, blob: file.slice(0, file.size, media.mimeType), modified: file.lastModified });
        }
        const urls = new Map<string, string>();
        for (const { key, media, blob, modified } of blobs) {
            const url = shared.get(key) ?? (deps.deferMedia && (media.kind === "video" || media.kind === "audio")
                ? deps.deferMedia(key, blob, media.sha256, JSON.stringify([manifest.project.id, media.path, modified]))
                : await deps.cacheBlob(key, blob, media.kind));
            shared.set(key, url);
            urls.set(media.path, url);
        }
        for (const [drawingId, drawing] of Object.entries(manifest.drawings || {})) {
            const hydrated = replaceStrings(drawing, urls) as SavedDrawing;
            const preview = hydrated.previewKey ? blobs.find((blob) => blob.key === hydrated.previewKey)?.blob : undefined;
            const rendered = hydrated.render ? blobs.find((blob) => blob.key === hydrated.render!.blobKey)?.blob : undefined;
            if ((hydrated.previewKey && !preview) || (hydrated.render && !rendered)) throw new Error("绘图媒体记录缺失");
            if (deps.cacheDrawing) await deps.cacheDrawing(manifest.project.id, drawingId, { document: hydrated.document, preview, render: hydrated.render && rendered ? { ...hydrated.render, blob: rendered } : undefined });
        }
        const project = { ...replaceStrings(withoutSecrets(manifest.project), urls) as CanvasProject, revision: manifest.revision };
        const previews: NonNullable<ProjectBinding["previews"]> = new Map();
        for (const { key, media, modified } of blobs) {
            const url = urls.get(media.path);
            if (url?.startsWith("blob:")) previews.set(key, { url, hash: media.sha256, modified });
        }
        return { project, previews };
    };
    const readRoot = async (selected: ProjectDirectoryHandle): Promise<CanvasProject[]> => {
        update({ status: "scanning", ready: false, error: undefined, skippedDirectories: [] });
        const projects: CanvasProject[] = [];
        const nextBindings = new Map<string, ProjectBinding>();
        const skippedDirectories: NonNullable<ProjectFolderState["skippedDirectories"]> = [];
        const nextGroups = new Map<string, LocalProjectGroup>();
        const candidates = new Map<string, { entry: ProjectDirectoryHandle; relative: string; manifest: ProjectFolderManifest }[]>();
        const unavailableIds = new Set<string>();
        const skip = (directory: string, error: unknown) => {
            skippedDirectories.push({ directory, reason: error instanceof Error ? error.message : "无法读取项目，请检查文件和权限。" });
        };
        const duplicateGroups = new Set<string>();
        for await (const { entry, relative, group } of listProjectDirectories(selected, skip)) {
            assertRoot(selected);
            if (group) {
                const id = group.folder.id;
                if (nextGroups.has(id) || duplicateGroups.has(id)) {
                    nextGroups.delete(id);
                    duplicateGroups.add(id);
                    skip(relative, new Error("多个文件夹包含同一项目分组，请移出重复副本。"));
                } else nextGroups.set(id, group);
            }
            try {
                const manifest = await readManifest(entry);
                if (!manifest) continue;
                const matches = candidates.get(manifest.project.id) || [];
                matches.push({ entry, relative, manifest });
                candidates.set(manifest.project.id, matches);
            } catch (error) {
                skip(relative, error);
                // A second v1 copy sharing an engine-owned ID is also ambiguous.
                // Read identity only; the failed directory is never a write binding.
                try {
                    const file = await (await entry.getFileHandle(MANIFEST)).getFile();
                    if (file.size <= MAX_MANIFEST_BYTES) {
                        const id: unknown = JSON.parse(await file.text())?.project?.id;
                        if (typeof id === "string") unavailableIds.add(id);
                    }
                } catch { /* Unreadable manifests have no usable identity. */ }
            }
        }
        const shared = new Map<string, string>();
        const conflicts = conflictingMediaOwners([...candidates.values()].flatMap(matches =>
            matches.length === 1 && !matches[0].manifest.deletedAt && !unavailableIds.has(matches[0].manifest.project.id) ? [matches[0].manifest] : []));
        for (const [id, matches] of candidates) {
            assertRoot(selected);
            if (matches.length > 1 || unavailableIds.has(id)) {
                for (const { relative } of matches) skip(relative, new Error("有两个或更多文件夹包含相同的项目 ID，请移走重复副本后重新打开目录。"));
                continue;
            }
            const { entry, relative, manifest } = matches[0];
            try {
                if (conflicts.has(id)) throw new Error("多个画布的同一素材编号对应不同文件。请移出冲突副本，再打开目录。");
                const groupId = manifest.project.folderId;
                if (groupId && duplicateGroups.has(groupId)) throw new Error("项目分组有重复副本，已暂停读取。");
                if (groupId && nextGroups.get(groupId)?.deleted) manifest.project.folderId = undefined;
                const binding: ProjectBinding = { directory: entry, relative, group: localGroup(manifest.project), revision: manifest.revision, deleted: Boolean(manifest.deletedAt) };
                if (!manifest.deletedAt) {
                    const { project, previews } = await restoreProject(entry, manifest, shared);
                    binding.previews = previews;
                    projects.push(project);
                    try { await deps.restoreReceipts?.(project, entry); }
                    catch (error) { skip(relative, new Error(`画布已打开，生成任务记录未完整恢复。${error instanceof Error ? error.message : ""}`)); }
                }
                nextBindings.set(id, binding);
            } catch (error) { skip(relative, error); }
        }
        assertRoot(selected);
        bindings.clear();
        groups.clear();
        ambiguousGroups.clear();
        nextGroups.forEach((value, id) => groups.set(id, value));
        duplicateGroups.forEach(id => ambiguousGroups.add(id));
        nextBindings.forEach((value, key) => bindings.set(key, value));
        update({ status: "ready", ready: true, error: undefined, skippedDirectories });
        return projects;
    };
    const restore = async () => {
        const selected = await requireAccess();
        if (scan?.root === selected) return scan.result;
        const result = readRoot(selected).catch((error) => {
            if (root === selected) update({ ready: false, status: "error", error: error instanceof Error ? error.message : "无法读取项目目录" });
            throw error;
        });
        scan = { root: selected, result };
        try { return await result; }
        finally { if (scan?.result === result) scan = undefined; }
    };
    const initialize = async () => {
        if (!deps.supported()) return state;
        if (!root && !initializing) {
            initializing = (async () => {
                const remembered = await deps.readHandle();
                if (!remembered || root) return;
                root = remembered;
                update({ rootName: root.name, ready: false, status: "scanning" });
                if (await remembered.queryPermission({ mode: "readwrite" }) !== "granted") {
                    if (root === remembered) update({ status: "permission-required" });
                    return;
                }
                assertRoot(remembered);
                const projects = await restore();
                if (root === remembered) initialProjects = projects;
            })().finally(() => { initializing = undefined; });
        }
        await initializing;
        return state;
    };
    const ensureReady = async () => {
        const selected = await requireAccess();
        if (scan?.root === selected) await scan.result;
        assertRoot(selected);
        if (!state.ready) throw new Error(state.error || "请重新打开项目文件夹并等待扫描完成");
        return selected;
    };
    const pick = async () => {
        if (!deps.supported()) await ensureReady();
        const selected = await deps.pick();
        if (await selected.queryPermission({ mode: "readwrite" }) !== "granted" && await selected.requestPermission({ mode: "readwrite" }) !== "granted") throw new Error("未获得文件夹读写权限");
        await assertReadableRoot(selected);
        // Finish hydration of the previous directory before replacing its media cache.
        await initializing?.catch(() => undefined);
        await scan?.result.catch(() => undefined);
        // A failed IndexedDB cache write must not make a chosen root appear ready.
        await deps.rememberHandle(selected);
        initialProjects = undefined;
        root = selected;
        bindings.clear();
        groups.clear();
        ambiguousGroups.clear();
        deps.resetMedia?.();
        update({ rootName: root.name, selectionVersion: (state.selectionVersion ?? 0) + 1, ready: false, status: "scanning", error: undefined, skippedDirectories: [] });
        return restore();
    };
    const reauthorize = async () => {
        await initialize();
        if (!root) return pick();
        if (await root.requestPermission({ mode: "readwrite" }) !== "granted") throw new Error("未获得文件夹读写权限");
        return restore();
    };
    const saveGroup = async (folder: CanvasFolder, deleted = false) => {
        const selected = await ensureReady();
        return deps.lock(`qisitv:project-group:${folder.id}`, async () => {
            assertRoot(selected);
            if (ambiguousGroups.has(folder.id)) conflict("项目分组存在重复副本，不能保存。");
            const existing = groups.get(folder.id);
            const directory = existing?.directory ?? await selected.getDirectoryHandle(localProjectDirectoryName(folder.name, folder.id), { create: true });
            if (!existing && await readManifest(directory)) conflict("目标已包含其他画布，请重新选择文件夹。");
            const group = await commitProjectGroup(directory, folder, existing?.revision ?? 0, deleted);
            assertRoot(selected);
            groups.set(folder.id, group);
            update({});
            return group;
        });
    };
    const ensureGroup = async (project: CanvasProject) => {
        if (!project.folderId) return;
        const id = project.folderId;
        const existing = groups.get(id);
        if (existing) {
            const current = await readProjectGroup(existing.directory);
            if (existing.deleted || current?.folder.id !== id || current.deleted) conflict("目标项目已删除或已被移动。");
            return existing;
        }
        const folder = await deps.findGroup?.(id);
        return saveGroup(folder ?? { id, name: project.title || "项目", createdAt: project.createdAt, updatedAt: project.updatedAt });
    };
    const persist = async (project: CanvasProject, options: { deleted?: boolean; bindDraft?: boolean } = {}) => {
        const snapshot = withoutSecrets(structuredClone(project)) as CanvasProject;
        const selected = await ensureReady();
        const group = options.deleted ? undefined : await ensureGroup(snapshot);
        return deps.lock(`qisitv:project-folder:${project.id}`, async () => {
            assertRoot(selected);
            initialProjects = undefined;
            let binding = bindings.get(project.id);
            if (!binding) {
                if ((project.revision ?? 0) > 0) conflict("此项目不在当前目录中，请重新打开其原项目目录。");
                const leaf = localProjectDirectoryName(project.title, project.id);
                const owner = localGroup(snapshot);
                const sibling = [...bindings.values()].find(item => item.group === owner);
                const parent = group?.directory.name || sibling?.relative.split("/")[0];
                const relative = parent ? `${parent}/canvases/${leaf}` : leaf;
                const directory = await openCanvasDirectory(selected, relative, true);
                const existing = await readManifest(directory);
                if (existing) conflict("目标项目文件夹已存在，请重新打开文件夹后再编辑");
                binding = { directory, relative, group: owner, revision: 0 };
            }
            const previous = await readManifest(binding.directory);
            if (previous && previous.project.id !== project.id) conflict("目标文件夹属于另一个项目");
            if (previous?.deletedAt) conflict("项目已删除，请通过回收站恢复");
            const expected = binding.revision === 0 ? 0 : project.revision ?? 0;
            if ((previous?.revision ?? 0) !== expected) conflict("项目已在其他标签页更新，请保留当前内容后重新打开文件夹");
            const media: Record<string, MediaEntry> = Object.create(null);
            const urls = new Map<string, string>();
            const references = new Map<string, Set<string>>();
            const localUrls = new Set<string>();
            const drawings: Record<string, SavedDrawing> = Object.create(null);
            const drawingBlobs = new Map<string, Blob>();
            for (const node of snapshot.nodes) {
                const drawingId = node.type === "drawing" ? node.metadata?.drawingId : undefined;
                if (!drawingId) continue;
                const drawing = await deps.readDrawing?.(project.id, drawingId);
                if (!drawing) {
                    if (node.metadata?.drawingRevision) throw new Error("绘图原稿缺失，请先恢复原项目文件夹");
                    continue;
                }
                const saved: SavedDrawing = { document: withoutSecrets(drawing.document) as CanvasDrawingSnapshot };
                if (drawing.preview) { saved.previewKey = `drawing-preview:${project.id}:${drawingId}`; drawingBlobs.set(saved.previewKey, drawing.preview); }
                if (drawing.render) {
                    const { blob, ...metadata } = drawing.render;
                    const blobKey = `drawing-render:${project.id}:${drawingId}`;
                    saved.render = { ...metadata, blobKey };
                    drawingBlobs.set(blobKey, blob);
                    if (metadata.storageKey) drawingBlobs.set(metadata.storageKey, blob);
                }
                drawings[drawingId] = saved;
            }
            const scan = (value: unknown) => {
                if (typeof value === "string") { if (LOCAL_URL.test(value)) localUrls.add(value); return; }
                if (!value || typeof value !== "object") return;
                const record = value as Record<string, unknown>;
                if (typeof record.storageKey === "string" && record.storageKey) {
                    const found = references.get(record.storageKey) || new Set<string>();
                    for (const name of ["content", "url", "dataUrl", "previewUrl", "src"]) if (typeof record[name] === "string" && /^(?:blob:|data:|https?:|references\/|images\/|videos\/|audio\/|\.qisitv\/)/.test(record[name] as string)) found.add(record[name] as string);
                    references.set(record.storageKey, found);
                }
                Object.values(record).forEach(scan);
            };
            scan(snapshot);
            for (const node of snapshot.nodes) {
                if (["image", "video", "audio"].includes(node.type) && !node.metadata?.storageKey && /^https?:\/\//i.test(node.metadata?.content || "")) throw new Error("素材尚未下载至本机，请先下载或重新导入后保存项目");
            }
            scan(drawings);
            for (const dir of PROJECT_DIRS) await binding.directory.getDirectoryHandle(dir, { create: true });
            const previews: NonNullable<ProjectBinding["previews"]> = new Map();
            const recordMedia = (key: string, item: MediaEntry, sourceUrls: Iterable<string>, modified?: number) => {
                media[key] = item;
                for (const url of sourceUrls) {
                    urls.set(url, item.path);
                    localUrls.delete(url);
                    if (url.startsWith("blob:")) previews.set(key, { url, hash: item.sha256, modified });
                }
            };
            const materialize = async (key: string, blob: Blob, sourceUrls: Iterable<string>, hash = "") => {
                hash ||= await digest(blob);
                const kind = mediaKind(blob);
                const generated = /generation|generated|external|:likeai:/.test(key);
                const folder = generated ? ({ image: "images", video: "videos", audio: "audio", file: "references" } as const)[kind] : "references";
                const path = `${folder}/${hash}.${extension(blob.type)}`;
                const item: MediaEntry = { path, mimeType: blob.type || "application/octet-stream", bytes: blob.size, sha256: hash, kind };
                const parent = await binding!.directory.getDirectoryHandle(folder);
                let present = false;
                try {
                    const saved = await (await parent.getFileHandle(path.split("/")[1])).getFile();
                    present = saved.size === blob.size && await digest(saved) === hash;
                } catch (error) { if (!notFound(error)) throw error; }
                if (!present) await writeFile(parent, path.split("/")[1], blob);
                const committed = await (await parent.getFileHandle(path.split("/")[1])).getFile();
                recordMedia(key, item, sourceUrls, committed.lastModified);
            };
            for (const [key, sourceUrls] of references) {
                const old = previous?.media[key];
                const preview = binding.previews?.get(key);
                // A single unchanged object URL identifies the immutable bytes displayed on the canvas.
                // Verify the durable file once; a replaced preview must read its new source.
                const samePreview = old && preview?.hash === old.sha256 && sourceUrls.size === 1 && sourceUrls.has(preview.url) && !drawingBlobs.has(key);
                if (samePreview) {
                    try {
                        const [folder, file] = safeMediaPath(old.path);
                        const saved = await (await (await binding.directory.getDirectoryHandle(folder)).getFileHandle(file)).getFile();
                        if (saved.size === old.bytes && (preview.modified === saved.lastModified || await digest(saved) === old.sha256)) {
                            recordMedia(key, old, sourceUrls, saved.lastModified);
                            continue;
                        }
                        conflict("项目素材已被外部修改，请保留原文件，重新导入后再保存。");
                    } catch (error) { if (!notFound(error)) throw error; }
                }
                const blob = drawingBlobs.get(key) || await deps.readBlob(key);
                if (!blob && old) {
                    const [folder, file] = safeMediaPath(old.path);
                    const stored = await (await (await binding.directory.getDirectoryHandle(folder)).getFileHandle(file)).getFile();
                    if (stored.size !== old.bytes || await digest(stored) !== old.sha256) throw new Error(`项目媒体损坏：${old.path}`);
                    recordMedia(key, old, sourceUrls);
                    continue;
                }
                if (!blob) throw new Error(`素材尚未完整保存，请先恢复或重新导入：${key}`);
                await materialize(key, blob, sourceUrls);
            }
            for (const [key, blob] of drawingBlobs) if (!media[key]) await materialize(key, blob, []);
            for (const url of localUrls) {
                const blob = await deps.readLocalUrl(url);
                const hash = await digest(blob);
                await materialize(`folder-media:${hash}`, blob, [url], hash);
            }
            const savedProject = replaceStrings(snapshot, urls) as CanvasProject;
            const revision = (previous?.revision ?? 0) + 1;
            const manifest: ProjectFolderManifest = { format: "qisitv-project", formatVersion: 1, revision, project: { ...savedProject, revision }, media, drawings: replaceStrings(drawings, urls) as Record<string, SavedDrawing>, ...(options.deleted ? { deletedAt: new Date().toISOString() } : {}) };
            const body = localDocumentJSON(manifest);
            assertRoot(selected);
            // Immutable assets first, history second, atomic-close manifest last.
            if (previous) await writeFile(await binding.directory.getDirectoryHandle(".qisitv"), `revision-${previous.revision}.json`, localDocumentJSON(previous));
            if (!previous && options.bindDraft) await deps.copyDraftReceipts?.(project.id, binding.directory);
            await writeFile(binding.directory, MANIFEST, body);
            assertRoot(selected);
            bindings.set(project.id, { ...binding, group: localGroup(snapshot), revision, deleted: options.deleted, previews });
            update({ ready: true, status: "ready", error: undefined });
            return { revision, directoryName: binding.relative };
        }).catch((error) => { if (root === selected) update({ error: error instanceof Error ? error.message : "文件夹保存失败" }); throw error; });
    };
    const restoreDeleted = async (id: string, deletionRevision: number) => {
        const selected = await ensureReady();
        return deps.lock(`qisitv:project-folder:${id}`, async () => {
            assertRoot(selected);
            const binding = bindings.get(id);
            if (!binding) conflict("请重新选择删除该项目时的原项目目录");
            const previous = await readManifest(binding.directory);
            if (previous?.project.id !== id || !previous.deletedAt || previous.revision !== deletionRevision) {
                conflict("回收记录与当前项目文件不一致，请重新打开原项目目录");
            }
            const { deletedAt: _deletedAt, ...content } = previous;
            const { archivedAt: _archivedAt, ...project } = previous.project;
            if (project.folderId && groups.get(project.folderId)?.deleted) delete project.folderId;
            const revision = previous.revision + 1;
            const restored = { ...content, revision, project: { ...project, revision } };
            const body = localDocumentJSON(restored);
            const shared = new Map<string, string>();
            for (const open of bindings.values()) {
                if (open.deleted) continue;
                for (const [key, preview] of open.previews ?? []) {
                    if (!Object.hasOwn(restored.media, key)) continue;
                    if (restored.media[key].sha256 !== preview.hash) conflict("回收记录与现有素材冲突，已取消恢复。");
                    shared.set(key, preview.url);
                }
            }
            const snapshot = await restoreProject(binding.directory, restored, shared);
            assertRoot(selected);
            await writeFile(await binding.directory.getDirectoryHandle(".qisitv"), `revision-${previous.revision}.json`, localDocumentJSON(previous));
            await writeFile(binding.directory, MANIFEST, body);
            assertRoot(selected);
            initialProjects = undefined;
            bindings.set(id, { ...binding, group: localGroup(project), deleted: false, revision, previews: snapshot.previews });
            update({});
            return snapshot.project;
        });
    };
    const exportFile = async (id: string, fileName: string, blob: Blob) => {
        const selected = await ensureReady();
        assertRoot(selected);
        const binding = bindings.get(id);
        if (!binding) throw new Error("项目尚未保存到所选文件夹");
        await readManifest(binding.directory);
        safeSegment(fileName);
        const name = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}-${fileName}`;
        await writeFile(await binding.directory.getDirectoryHandle("exports", { create: true }), name, blob);
        return `${selected.name}/${binding.relative}/exports/${name}`;
    };
    const assertWritable = async (id: string) => {
        await ensureReady();
        const binding = bindings.get(id);
        if (!binding) throw new Error("当前项目尚未保存到所选文件夹，请先迁移项目");
        const latest = await readManifest(binding.directory);
        if (!latest || latest.deletedAt) throw new Error("当前项目已删除或原文件丢失，请先恢复项目");
    };
    const backup = async (progress?: (done: number, total: number) => void) => {
        if (!deps.pickBackup || !root || !state.ready) throw new Error("请先选择项目文件夹。");
        if (state.skippedDirectories?.length) throw new Error("有未能读取的项目，请先处理提示，避免备份不完整。");
        if (!bindings.size && !groups.size) throw new Error("当前目录没有已保存的项目。");
        const source = root;
        // Open the native picker synchronously in the user's click handler.
        const target = await deps.pickBackup();
        assertRoot(source);
        await ensureReady();
        const { backupBrowserProjects } = await import("./browser-project-backup");
        const current = state;
        return backupBrowserProjects({
            source, target, bindings: new Map(bindings), groups: new Map(groups),
            findGroup: deps.findGroup, lock: deps.lock, progress,
            check: () => {
                assertRoot(source);
                if (state !== current) throw new Error("备份时项目有变动，请等待保存完成后另选空文件夹重试。");
            },
        });
    };
    const restoreForHydration = async () => {
        const projects = initialProjects;
        initialProjects = undefined;
        return projects ?? restore();
    };
    const boundDirectory = (id: string) => state.ready && !bindings.get(id)?.deleted ? bindings.get(id)?.directory : undefined;
    return { getState: () => state, subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; }, initialize, pick, backup, reauthorize, restore, restoreForHydration, ensureReady, saveGroup, persist, restoreDeleted, exportFile, assertWritable, boundDirectory, location: (id: string) => bindings.has(id) ? `${root?.name}/${bindings.get(id)!.relative}` : undefined };
}

const picker = () => (window as unknown as { showDirectoryPicker?: (options: { mode: "readwrite"; id: string }) => Promise<ProjectDirectoryHandle> }).showDirectoryPicker;
const folderStorage = createProjectFolderStorage({
    supported: () => typeof window !== "undefined" && Boolean(picker()) && typeof navigator !== "undefined" && Boolean(navigator.locks),
    pickBackup: () => picker()!({ mode: "readwrite", id: "qisitv-backup" }),
    pick: () => picker()!({ mode: "readwrite", id: "qisitv-projects" }),
    deferMedia: rememberFolderMedia,
    resetMedia: resetFolderMedia,
    findGroup: async id => (await import("@/stores/canvas/use-canvas-store")).useCanvasStore.getState().folders.find(folder => folder.id === id),
    readHandle: () => folderHandleStore().getItem<ProjectDirectoryHandle>("project-root"),
    rememberHandle: (handle) => folderHandleStore().setItem("project-root", handle),
    readBlob: async (key) => {
        const [{ getImageBlob }, { getLocalMediaBlob }] = await Promise.all([import("@/services/image-storage"), import("@/services/local-media-repository")]);
        return await getImageBlob(key) || await getLocalMediaBlob(key);
    },
    cacheBlob: async (key, blob, kind) => kind === "image" ? (await import("@/services/image-storage")).setImageBlob(key, blob) : (await import("@/services/local-media-repository")).setLocalMediaBlob(key, blob),
    readLocalUrl: async (url) => { if (!LOCAL_URL.test(url)) throw new Error("仅允许读取浏览器本地素材"); const response = await fetch(url); if (!response.ok) throw new Error("本地素材已失效，请重新导入"); return response.blob(); },
    readDrawing: async (projectId, drawingId) => {
        const storage = await import("@/lib/canvas/canvas-drawing-storage");
        const document = await storage.loadCanvasDrawing(projectId, drawingId);
        return document ? { document, preview: await storage.loadCanvasDrawingPreview(projectId, drawingId), render: await storage.loadCanvasDrawingRender(projectId, drawingId) } : null;
    },
    cacheDrawing: async (projectId, drawingId, drawing) => (await import("@/lib/canvas/canvas-drawing-storage")).restoreCanvasDrawing(projectId, drawingId, drawing.document, drawing.preview, drawing.render),
    copyDraftReceipts: async (id, directory) => (await import("@/services/browser-likeai-tasks")).syncBrowserTaskReceiptsToFolder(id, directory),
    restoreReceipts: async (project, directory) => (await import("@/services/browser-likeai-tasks")).restoreBrowserTaskReceiptsFromFolder(project, directory),
    lock: (name, action) => { if (!navigator.locks) throw new Error("当前浏览器不支持跨标签页保存锁，请使用 Chrome 或 Edge"); return navigator.locks.request(name, action); },
});
export const getProjectFolderState = folderStorage.getState;
export const subscribeProjectFolderState = folderStorage.subscribe;
export const initializeProjectFolder = folderStorage.initialize;
export const backupProjectRoot = folderStorage.backup;
export const pickProjectRoot = folderStorage.pick;
export const reauthorizeProjectRoot = folderStorage.reauthorize;
export const restoreFolderProjects = folderStorage.restoreForHydration;
export const getBoundProjectDirectory = folderStorage.boundDirectory;
export { readManifest as readBrowserProjectManifest };
export const ensureFolderReady = folderStorage.ensureReady;
export const persistProjectToFolder = folderStorage.persist;
export const saveBrowserProjectGroup = folderStorage.saveGroup;
export const restoreDeletedProjectFromFolder = folderStorage.restoreDeleted;
export const getProjectFolderLocation = folderStorage.location;
export const saveProjectExport = folderStorage.exportFile;
export async function assertBrowserProjectWritable(id: string, options: { allowBrowserDraft?: boolean } = {}) {
    const { useCanvasStore, flushCanvasStorePersistence } = await import("@/stores/canvas/use-canvas-store");
    const project = useCanvasStore.getState().openProject(id);
    if (!project) throw new Error("网页画布不存在");
    assertBrowserManifestWritable(project);
    await folderStorage.initialize();
    if (!folderStorage.getState().rootName || (options.allowBrowserDraft && project.browserDraftOnly && !folderStorage.getState().projectDirectories[id])) {
        // Browser-only drafts are usable before directory selection. A bound
        // directory must still pass the original permission/migration fence.
        await flushCanvasStorePersistence();
        return;
    }
    await folderStorage.assertWritable(id);
}
