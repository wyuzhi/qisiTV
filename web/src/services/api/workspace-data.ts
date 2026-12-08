import type { Asset } from "@/stores/use-asset-store";
import type { CanvasProject } from "@/stores/canvas/use-canvas-store";
import { http, type HttpRequestConfig } from "@/services/api/request";

export type AssetFolder = {
    id: string;
    parentId?: string;
    name: string;
    position: number;
    createdAt: string;
    updatedAt: string;
};

export type CanvasLibrarySummary = Pick<CanvasProject, "id" | "workspaceProjectId" | "projectId" | "folderId" | "title" | "canvasTitle" | "revision" | "archivedAt" | "createdAt" | "updatedAt"> & {
    nodeCount: number;
    previewNodes: CanvasProject["nodes"];
    localMediaKeys?: string[];
};

export type CanvasArchiveResponse = {
    project: Pick<CanvasProject, "id" | "title" | "createdAt" | "updatedAt" | "archivedAt"> & { revision?: number };
    archivedIds: string[];
    archivedAt?: string | null;
};

export function setCanvasProjectArchived(id: string, archived: boolean, config?: HttpRequestConfig) {
    return http.patch<CanvasArchiveResponse>(`/canvas-projects/${encodeURIComponent(id)}/archive`, { archived }, config);
}

export function listAssetFolders(config?: HttpRequestConfig) {
    return http.get<{ folders: AssetFolder[] }>("/asset-folders", config);
}

export function createAssetFolder(name: string, parentId?: string, config?: HttpRequestConfig) {
    return http.post<{ folder: AssetFolder }>("/asset-folders", parentId ? { name, parentId } : { name }, config);
}

export function updateAssetFolder(id: string, name: string, parentId?: string, config?: HttpRequestConfig) {
    const body = parentId !== undefined ? { name, parentId } : { name };
    return http.patch<{ folder: AssetFolder }>(`/asset-folders/${encodeURIComponent(id)}`, body, config);
}

export function deleteAssetFolder(id: string, config?: HttpRequestConfig) {
    return http.delete<{ id: string; deletedIds?: string[] }>(`/asset-folders/${encodeURIComponent(id)}`, config);
}

export type CanvasLibraryFolderRecord = {
    id: string;
    name: string;
    coverResourceId?: string;
    createdAt: string;
    updatedAt: string;
};

export type CanvasDrawingRenderRecord = {
    resourceId?: string;
    pageId?: string;
    width?: number;
    height?: number;
    mimeType?: string;
    background?: "white";
    storageKey?: string;
};

export type CanvasDrawingRecord = {
    drawingId: string;
    engine: "sketch" | "excalidraw";
    revision: number;
    snapshot?: unknown;
    shapeCount: number;
    pageCount: number;
    previewResourceId?: string;
    render?: CanvasDrawingRenderRecord;
    createdAt: string;
    updatedAt: string;
};

export function listCanvasLibraryFolders(config?: HttpRequestConfig) {
    return http.get<{ folders: CanvasLibraryFolderRecord[] }>("/canvas-folders", config);
}

export function putCanvasLibraryFolder(id: string, folder: { id: string; name: string; coverResourceId?: string; createdAt?: string; updatedAt?: string }, config?: HttpRequestConfig) {
    return http.put<{ folder: CanvasLibraryFolderRecord }>(`/canvas-folders/${encodeURIComponent(id)}`, { folder }, config);
}

export function deleteCanvasLibraryFolder(id: string, config?: HttpRequestConfig) {
    return http.delete<{ id: string }>(`/canvas-folders/${encodeURIComponent(id)}`, config);
}

export function getCanvasDrawing(canvasId: string, drawingId: string, config?: HttpRequestConfig) {
    return http.get<{ drawing: CanvasDrawingRecord }>(`/canvas-projects/${encodeURIComponent(canvasId)}/drawings/${encodeURIComponent(drawingId)}`, config);
}

export function putCanvasDrawing(canvasId: string, drawingId: string, drawing: {
    drawingId: string;
    engine: "sketch" | "excalidraw";
    revision: number;
    snapshot: unknown;
    shapeCount: number;
    pageCount: number;
    previewResourceId?: string;
    render?: CanvasDrawingRenderRecord;
}, config?: HttpRequestConfig) {
    return http.put<{ drawing: CanvasDrawingRecord }>(`/canvas-projects/${encodeURIComponent(canvasId)}/drawings/${encodeURIComponent(drawingId)}`, { drawing }, config);
}

export function deleteCanvasDrawing(canvasId: string, drawingId: string, config?: HttpRequestConfig) {
    return http.delete<{ id: string }>(`/canvas-projects/${encodeURIComponent(canvasId)}/drawings/${encodeURIComponent(drawingId)}`, config);
}

export function moveAssetsToFolder(assetIds: string[], folderId = "", config?: HttpRequestConfig) {
    return http.patch<{ assetIds: string[]; folderId: string }>("/assets/folder", { assetIds, folderId }, config);
}

export function getWorkspaceAsset(id: string, signal?: AbortSignal, config?: HttpRequestConfig) {
    return http.get<{ asset: Asset }>(`/assets/${encodeURIComponent(id)}`, { signal, ...config });
}

export type WorkspaceAssetSummary = {
    id: string;
    folderId?: string;
    kind?: string;
    category?: string;
    status?: string;
    title: string;
    createdAt: string;
    updatedAt: string;
};

export function putWorkspaceAsset(id: string, asset: Asset, config?: HttpRequestConfig) {
    return http.put<{ asset: WorkspaceAssetSummary }>(`/assets/${encodeURIComponent(id)}`, { asset }, config);
}

export function deleteWorkspaceAssetRecord(id: string, config?: HttpRequestConfig) {
    return http.delete<{ id: string }>(`/assets/${encodeURIComponent(id)}`, config);
}

export type CanvasHistoryEntry = {
    id: string;
    canvasId: string;
    revision: number;
    title: string;
    nodeCount: number;
    connectionCount: number;
    payloadBytes: number;
    reason: "automatic" | "before_restore";
    createdAt: string;
    contentUpdatedAt: string;
};

export function listCanvasHistory(id: string, signal?: AbortSignal) {
    return http.get<{ snapshots: CanvasHistoryEntry[]; currentRevision: number }>(`/canvas-projects/${encodeURIComponent(id)}/history`, { signal });
}

export function getCanvasHistoryEntry(id: string, snapshotId: string, signal?: AbortSignal) {
    return http.get<{ snapshot: CanvasHistoryEntry; project: CanvasProject }>(`/canvas-projects/${encodeURIComponent(id)}/history/${encodeURIComponent(snapshotId)}`, { signal });
}

export type CanvasHistoryRestoreSummary = Pick<CanvasProject, "id" | "title" | "createdAt" | "updatedAt"> & {
    revision: number;
};

export function restoreCanvasHistory(id: string, snapshotId: string, revision: number, config?: HttpRequestConfig) {
    return http.post<{ project: CanvasHistoryRestoreSummary }>(
        `/canvas-projects/${encodeURIComponent(id)}/history/${encodeURIComponent(snapshotId)}/restore`,
        { revision },
        config,
    );
}
