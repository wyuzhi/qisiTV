import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";

import type {
    AssetLibraryPickerFolder,
    AssetLibraryPickerItem,
    AssetPickerMediaKind,
} from "@/components/assets/asset-library-picker-modal";
import {
    formatLocalMountBytes,
    keepSameLocalMountPlaceholderData,
    listLocalMountFolders,
    listLocalMountItems,
    listLocalMounts,
    LOCAL_MOUNTS_QUERY_KEY,
    localMountFoldersQueryKey,
    localMountItemsQueryKey,
    localMountKindLabel,
    materializeLocalMountItem,
    materializedLocalMountToAsset,
    type LocalMountItem,
    type LocalMountView,
} from "@/services/api/local-mounts";

export const LOCAL_MOUNT_SOURCE_PREFIX = "localmount:";
export const LOCAL_MOUNT_FOLDER_PREFIX = "localmount-dir:";

export function localMountSourceKey(mountId: string): string {
    return `${LOCAL_MOUNT_SOURCE_PREFIX}${mountId}`;
}

export function parseLocalMountSourceId(source: string): string {
    return source.startsWith(LOCAL_MOUNT_SOURCE_PREFIX) ? source.slice(LOCAL_MOUNT_SOURCE_PREFIX.length) : "";
}

export function localMountPickerItemId(mountId: string, itemId: string): string {
    return `localmount:${mountId}:${itemId}`;
}

function localMountFolderKey(relPath: string): string {
    return `${LOCAL_MOUNT_FOLDER_PREFIX}${relPath}`;
}

function parseLocalMountFolderPath(folderId: string): string {
    if (!folderId || folderId === "all") return "";
    return folderId.startsWith(LOCAL_MOUNT_FOLDER_PREFIX)
        ? folderId.slice(LOCAL_MOUNT_FOLDER_PREFIX.length)
        : "";
}

function localMountDisabledReason(
    item: LocalMountItem,
    mount: LocalMountView | undefined,
    mediaKinds: AssetPickerMediaKind[],
    remoteKind?: string,
): string | undefined {
    if (mount && !mount.online) return "目录当前离线，请重新连接后再使用";
    if (remoteKind && item.kind !== remoteKind) return "此素材不适用于当前操作";
    if (mediaKinds.length > 0 && !mediaKinds.includes(item.kind)) return "此素材不适用于当前操作";
    return undefined;
}

export function useLocalMountPicker({
    open,
    source,
    folderId,
    mediaKind,
    mediaKinds,
    remoteKind,
    keyword,
}: {
    open: boolean;
    source: string;
    folderId: string;
    mediaKind: AssetPickerMediaKind | "all";
    mediaKinds: AssetPickerMediaKind[];
    remoteKind?: string;
    keyword: string;
}) {
    const [page, setPage] = useState(1);
    const [pageSize, setPageSize] = useState(40);
    const activeMountId = parseLocalMountSourceId(source);
    const isLocalMountSource = Boolean(activeMountId);

    useEffect(() => {
        setPage(1);
    }, [activeMountId, folderId, mediaKind, keyword, open]);

    const mountsQuery = useQuery({
        queryKey: LOCAL_MOUNTS_QUERY_KEY,
        queryFn: ({ signal }) => listLocalMounts(signal),
        enabled: open,
        staleTime: 15_000,
        retry: false,
    });

    const mounts = mountsQuery.data?.mounts ?? [];
    const activeMount = useMemo(
        () => (activeMountId ? mounts.find((entry) => entry.id === activeMountId) : undefined),
        [activeMountId, mounts],
    );

    const foldersQuery = useQuery({
        queryKey: localMountFoldersQueryKey(activeMountId),
        queryFn: ({ signal }) => listLocalMountFolders(activeMountId, signal),
        enabled: open && isLocalMountSource,
        staleTime: 15_000,
        retry: false,
    });

    const queryKind = remoteKind || (mediaKind === "all" ? undefined : mediaKind);
    const isUnsupportedKind = Boolean(queryKind && queryKind !== "image" && queryKind !== "video" && queryKind !== "audio");
    const queryFolder = parseLocalMountFolderPath(folderId);
    const queryParams = useMemo(
        () => ({
            page,
            pageSize,
            folder: queryFolder || undefined,
            kind: queryKind,
            query: keyword.trim() || undefined,
            sort: "mtime_desc" as const,
        }),
        [keyword, page, pageSize, queryFolder, queryKind],
    );

    const itemsQuery = useQuery({
        queryKey: localMountItemsQueryKey(activeMountId, queryParams),
        queryFn: ({ signal }) => listLocalMountItems(activeMountId, queryParams, signal),
        enabled: open && isLocalMountSource && !isUnsupportedKind,
        placeholderData: keepSameLocalMountPlaceholderData(activeMountId),
        retry: false,
    });

    const total = isUnsupportedKind ? 0 : (itemsQuery.data?.total ?? 0);
    useEffect(() => {
        if (!isLocalMountSource) return;
        if (!isUnsupportedKind && (!itemsQuery.isSuccess || itemsQuery.isPlaceholderData)) return;
        const maxPage = Math.max(1, Math.ceil(total / pageSize));
        setPage((current) => Math.min(current, maxPage));
    }, [isLocalMountSource, isUnsupportedKind, itemsQuery.isPlaceholderData, itemsQuery.isSuccess, pageSize, total]);

    const folders = useMemo<AssetLibraryPickerFolder[]>(() => {
        if (!isLocalMountSource) return [];
        return (foldersQuery.data?.folders ?? []).map((folder) => ({
            id: localMountFolderKey(folder.path),
            parentId: folder.parentPath ? localMountFolderKey(folder.parentPath) : "",
            name: folder.name,
        }));
    }, [foldersQuery.data, isLocalMountSource]);

    const folderCounts = useMemo<Record<string, number> | undefined>(() => {
        if (!isLocalMountSource) return undefined;
        const counts: Record<string, number> = {};
        for (const folder of foldersQuery.data?.folders ?? []) {
            counts[localMountFolderKey(folder.path)] = folder.itemCount;
        }
        return counts;
    }, [foldersQuery.data, isLocalMountSource]);

    const effectiveMount = useMemo<LocalMountView | undefined>(() => {
        if (!activeMount) return undefined;
        return {
            ...activeMount,
            online: itemsQuery.data?.online ?? foldersQuery.data?.online ?? activeMount.online,
            scanning: itemsQuery.data?.scanning ?? foldersQuery.data?.scanning ?? activeMount.scanning,
        };
    }, [activeMount, foldersQuery.data?.online, foldersQuery.data?.scanning, itemsQuery.data?.online, itemsQuery.data?.scanning]);

    const items = useMemo<AssetLibraryPickerItem[]>(() => {
        if (!isLocalMountSource || !activeMountId || isUnsupportedKind) return [];
        const mountName = effectiveMount?.name || "本地目录";
        return (itemsQuery.data?.items ?? []).filter((item) => item.mountId === activeMountId).map((item) => ({
            id: localMountPickerItemId(activeMountId, item.itemId),
            title: item.name,
            category: localMountSourceKey(activeMountId),
            kindLabel: localMountKindLabel(item.kind),
            mediaKind: item.kind,
            folderId: item.relDir ? localMountFolderKey(item.relDir) : undefined,
            description: `${formatLocalMountBytes(item.sizeBytes)}${item.relDir ? ` · ${item.relDir}` : ""}`,
            searchText: `${item.name} ${item.relPath}`,
            disabledReason: localMountDisabledReason(item, effectiveMount, mediaKinds, remoteKind),
            localMount: {
                mountId: activeMountId,
                mountName,
                item,
            },
        }));
    }, [activeMountId, effectiveMount, isLocalMountSource, isUnsupportedKind, itemsQuery.data, mediaKinds, remoteKind]);

    const pagination = isLocalMountSource
        ? {
              current: page,
              pageSize,
              total,
              onChange: (nextPage: number, nextPageSize: number) => {
                  setPage(nextPageSize !== pageSize ? 1 : nextPage);
                  setPageSize(nextPageSize);
              },
          }
        : undefined;

    return {
        mounts,
        activeMountId,
        activeMount: effectiveMount,
        isLocalMountSource,
        items,
        folders,
        folderCounts,
        allFoldersCount: effectiveMount?.itemCount ?? total,
        pagination,
        isPending: isLocalMountSource && !isUnsupportedKind && itemsQuery.isPending && !items.length,
        isError: isLocalMountSource && !isUnsupportedKind && itemsQuery.isError,
        refetch: () => itemsQuery.refetch(),
    };
}

/**
 * Lazily materializes any selected local-mount items into canonical local Resources
 * (`resource:<id>`) before handing them off to downstream canvas/project callers.
 */
export async function materializeLocalMountPickerItems(
    selectedItems: AssetLibraryPickerItem[],
): Promise<AssetLibraryPickerItem[]> {
    const resolved: AssetLibraryPickerItem[] = [];
    for (const item of selectedItems) {
        if (!item.localMount || item.asset) {
            resolved.push(item);
            continue;
        }
        const materialized = await materializeLocalMountItem(item.localMount.mountId, item.localMount.item.itemId);
        resolved.push({
            ...item,
            asset: materializedLocalMountToAsset(materialized),
        });
    }
    return resolved;
}
