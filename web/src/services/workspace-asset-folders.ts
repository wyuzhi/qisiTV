import { localForageStorageForScope } from "@/lib/localforage-storage";
import { getActiveUserScope } from "@/lib/user-scope";
import {
    createAssetFolder,
    deleteAssetFolder,
    listAssetFolders,
    moveAssetsToFolder,
    updateAssetFolder,
    type AssetFolder,
} from "@/services/api/workspace-data";
import { usesBrowserLocalResourceStore } from "@/services/workspace-resource-storage";
import { flushAssetStorePersistence, runAssetStoreProjection, useAssetStore } from "@/stores/use-asset-store";

export const WORKSPACE_ASSET_FOLDERS_KEY = "infinite-canvas:asset-folders";

/** Folder name/hierarchy is a SQLite AssetFolder. Browser-local has no Go library, so IDB remains the product path. */
export function usesWorkspaceAssetFolderApi() {
    return !usesBrowserLocalResourceStore();
}

function parseLocalFolders(raw: string | null): AssetFolder[] {
    if (!raw) return [];
    try {
        const parsed = JSON.parse(raw) as unknown;
        if (!Array.isArray(parsed)) return [];
        return parsed.filter((folder): folder is AssetFolder => Boolean(folder && typeof folder === "object" && typeof (folder as AssetFolder).id === "string" && typeof (folder as AssetFolder).name === "string"));
    } catch {
        return [];
    }
}

async function readLocalFolders(userScope: string) {
    return parseLocalFolders(await localForageStorageForScope(userScope).getItem(WORKSPACE_ASSET_FOLDERS_KEY));
}

async function writeLocalFolders(userScope: string, folders: AssetFolder[]) {
    await localForageStorageForScope(userScope).setItem(WORKSPACE_ASSET_FOLDERS_KEY, JSON.stringify(folders));
    return folders;
}

function newLocalFolderId() {
    return `asset-folder-${typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`}`;
}

export async function listWorkspaceAssetFolders() {
    const folders = !usesWorkspaceAssetFolderApi()
        ? await readLocalFolders(getActiveUserScope())
        : (await listAssetFolders()).folders;
    return folders;
}

export async function createWorkspaceAssetFolder(name: string, parentId = "") {
    const trimmed = name.trim();
    const normalizedParentId = parentId.trim();
    if (!trimmed) throw new Error("请输入分类名称");
    if (!usesWorkspaceAssetFolderApi()) {
        const folders = await readLocalFolders(getActiveUserScope());
        if (normalizedParentId) {
            const parent = folders.find((item) => item.id === normalizedParentId);
            if (!parent) throw new Error("父级素材分类不存在");
            if (parent.parentId) throw new Error("素材分类最多支持两级目录");
        }
        const now = new Date().toISOString();
        const folder: AssetFolder = {
            id: newLocalFolderId(),
            ...(normalizedParentId ? { parentId: normalizedParentId } : {}),
            name: trimmed,
            position: folders.length,
            createdAt: now,
            updatedAt: now,
        };
        await writeLocalFolders(getActiveUserScope(), [...folders, folder]);
        return folder;
    }
    return (await createAssetFolder(trimmed, normalizedParentId || undefined)).folder;
}

export async function renameWorkspaceAssetFolder(id: string, name: string, parentId?: string) {
    const folderId = id.trim();
    const trimmed = name.trim();
    if (!folderId) throw new Error("素材分类 ID 不能为空");
    if (!trimmed) throw new Error("请输入分类名称");
    if (!usesWorkspaceAssetFolderApi()) {
        const folders = await readLocalFolders(getActiveUserScope());
        const now = new Date().toISOString();
        const next = folders.map((folder) => (folder.id === folderId ? { ...folder, name: trimmed, ...(parentId !== undefined ? { parentId: parentId.trim() || undefined } : {}), updatedAt: now } : folder));
        await writeLocalFolders(getActiveUserScope(), next);
        return next.find((folder) => folder.id === folderId);
    }
    return (await updateAssetFolder(folderId, trimmed, parentId)).folder;
}

export async function deleteWorkspaceAssetFolder(id: string) {
    const folderId = id.trim();
    if (!folderId) throw new Error("素材分类 ID 不能为空");
    let removedIds = new Set<string>([folderId]);
    if (!usesWorkspaceAssetFolderApi()) {
        const folders = await readLocalFolders(getActiveUserScope());
        for (const folder of folders) {
            if (folder.parentId === folderId) removedIds.add(folder.id);
        }
        await writeLocalFolders(getActiveUserScope(), folders.filter((folder) => !removedIds.has(folder.id)));
    } else {
        const response = await deleteAssetFolder(folderId);
        if (Array.isArray(response?.deletedIds)) {
            for (const deletedId of response.deletedIds) {
                if (typeof deletedId === "string" && deletedId.trim()) removedIds.add(deletedId.trim());
            }
        }
    }
    runAssetStoreProjection(() => {
        const store = useAssetStore.getState();
        for (const asset of store.assets) {
            if (asset.folderId && removedIds.has(asset.folderId)) store.updateAsset(asset.id, { folderId: undefined });
        }
    });
}

export type AssetFolderTreeNode = {
    folder: AssetFolder;
    children: AssetFolder[];
};

export function buildAssetFolderTree(folders: AssetFolder[]): AssetFolderTreeNode[] {
    const byId = new Map(folders.map((folder) => [folder.id, folder]));
    const childrenByParent = new Map<string, AssetFolder[]>();
    const roots: AssetFolder[] = [];
    for (const folder of folders) {
        const parentId = folder.parentId?.trim() || "";
        if (parentId && byId.has(parentId)) {
            const list = childrenByParent.get(parentId) || [];
            list.push(folder);
            childrenByParent.set(parentId, list);
        } else {
            roots.push(folder);
        }
    }
    return roots.map((folder) => ({
        folder,
        children: childrenByParent.get(folder.id) || [],
    }));
}

export function formatIndentedFolderOptions(folders: AssetFolder[]): Array<{ label: string; value: string }> {
    const options: Array<{ label: string; value: string }> = [];
    for (const { folder, children } of buildAssetFolderTree(folders)) {
        options.push({ label: folder.name, value: folder.id });
        for (const child of children) {
            options.push({ label: `└ ${child.name}`, value: child.id });
        }
    }
    return options;
}

export function expandFolderIdsWithChildren(folders: ReadonlyArray<{ id: string; parentId?: string }>, folderId: string): Set<string> {
    const ids = new Set<string>([folderId]);
    for (const folder of folders) {
        if (folder.parentId === folderId) ids.add(folder.id);
    }
    return ids;
}

export async function assignWorkspaceAssetsFolder(assetIds: string[], folderId = "") {
    const ids = assetIds.map((id) => id.trim()).filter(Boolean);
    if (!ids.length) return;
    const nextFolderId = folderId.trim();
    if (usesWorkspaceAssetFolderApi()) {
        await moveAssetsToFolder(ids, nextFolderId);
        runAssetStoreProjection(() => {
            const store = useAssetStore.getState();
            for (const id of ids) store.updateAsset(id, { folderId: nextFolderId || undefined });
        });
        return;
    }
    const store = useAssetStore.getState();
    for (const id of ids) store.updateAsset(id, { folderId: nextFolderId || undefined });
    await flushAssetStorePersistence();
}
