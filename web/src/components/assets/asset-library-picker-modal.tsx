import { Button, Dropdown } from "antd";
import type { MenuProps } from "antd";
import { AppModal } from "@/components/ui/product/app-modal";
import { Check, ChevronDown, FolderOpen, HardDrive, LoaderCircle, Puzzle, Search, Upload } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { useUserStore } from "@/stores/use-user-store";

import { entityAssetSearchText, entityCardCover, entityCardHasVoice, entityCardRepresentations, entityCategoryLabel, normalizeEntityCategory } from "@/lib/entity-card";

import { parseExternalAssetFolderId } from "@/hooks/use-external-asset-sources";
import {
    localMountSourceKey,
    materializeLocalMountPickerItems,
    parseLocalMountSourceId,
    useLocalMountPicker,
} from "@/hooks/use-local-mount-picker";
import { PickerCard, renderPickerFolders } from "@/components/assets/asset-library-picker-parts";
import { assetFolderQueryKey, assetPickerQueryKey } from "@/components/assets/asset-view-session";
import { PaginationBar } from "@/components/layout/workspace-page";
import { cn } from "@/lib/utils";
import type { ExternalAssetPickerReference } from "@/lib/plugins/plugin-types";
import type { LocalMountItem } from "@/services/api/local-mounts";
import type { Asset } from "@/stores/use-asset-store";
import { loadAssetLibraryPage } from "@/services/local-workspace-sync";
import { expandFolderIdsWithChildren, listWorkspaceAssetFolders, usesWorkspaceAssetFolderApi } from "@/services/workspace-asset-folders";
import { isUnsavedWorkspaceAsset, usesWorkspaceAssetLibraryApi, workspaceAssetCountSum, workspaceAssetTraversalTotal } from "@/services/workspace-asset-read";

export type AssetPickerMediaKind = "entity" | "image" | "video" | "audio" | "text";

export const ASSET_PICKER_MEDIA_KIND_LABELS: Record<AssetPickerMediaKind, string> = { entity: "主体卡", image: "图片", video: "视频", audio: "音频", text: "文本" };

const DEFAULT_MEDIA_KINDS: AssetPickerMediaKind[] = ["image", "video", "audio"];

export type AssetLibraryPickerItem = {
    id: string;
    title: string;
    category: string;
    archived?: boolean;
    kindLabel: string;
    /** 媒体类型筛选依据；缺省时按本地素材或插件素材的 kind 推断。 */
    mediaKind?: AssetPickerMediaKind;
    asset?: Asset;
    imageUrl?: string;
    imageStorageKey?: string;
    imageFit?: "cover" | "contain";
    description?: string;
    searchText?: string;
    disabledReason?: string;
    folderId?: string;
    external?: ExternalAssetPickerReference;
    localMount?: {
        mountId: string;
        mountName: string;
        item: LocalMountItem;
    };
};

export type AssetLibraryPickerFolder = {
    id: string;
    parentId?: string;
    name: string;
};

type Props = {
    remoteLibrary?: boolean;
    remoteKind?: string;
    /** 左侧「媒体类型」筛选项；只有一种类型或已由 remoteKind 固定时不展示该分组。 */
    mediaKinds?: AssetPickerMediaKind[];
    initialMediaKind?: AssetPickerMediaKind | "all";
    open: boolean;
    items: AssetLibraryPickerItem[];
    categoryLabels: Record<string, string>;
    initialCategory?: string;
    initialFolderId?: string;
    folders?: AssetLibraryPickerFolder[];
    initialSelectedIds?: Iterable<string>;
    multiple?: boolean;
    title?: string;
    eyebrow?: string;
    confirmLabel?: (count: number) => string;
    emptyTitle?: string;
    emptyDescription?: string;
    footerNote?: string;
    extraFooterActions?: ReactNode;
    loading?: boolean;
    externalLoading?: boolean;
    pagination?: { current: number; pageSize: number; total: number; onChange: (page: number, pageSize: number) => void };
    folderActionLabel?: string;
    folderActionSource?: "local" | "all";
    upload?: {
        accept: string;
        description: string;
        onUpload: (files: FileList) => Promise<string[]>;
    };
    externalUpload?: {
        accept: string;
        description: string;
        canUploadSourceIds: string[];
        onUpload: (files: FileList, folderId: string | undefined, sourceId: string) => Promise<AssetLibraryPickerItem[]>;
    };
    onClose: () => void;
    onConfirm: (ids: string[], selectedItems: AssetLibraryPickerItem[]) => Promise<void> | void;
    onFolderAction?: (folderId: string) => Promise<void> | void;
};

export function AssetLibraryPickerModal(props: Props) {
    const [working, setWorking] = useState(false);

    useEffect(() => {
        if (!props.open) setWorking(false);
    }, [props.open]);

    return (
        <AppModal
            centered
            open={props.open}
            footer={null}
            title={null}
            destroyOnHidden
            closable={!working}
            mask={{ closable: !working }}
            keyboard={!working}
            onCancel={() => {
                if (!working) props.onClose();
            }}
            className="workspace-modal workspace-modal-wide asset-library-picker-modal"
            flush
        >
            <AssetLibraryPickerContent {...props} working={working} setWorking={setWorking} />
        </AppModal>
    );
}

export function AssetLibraryPickerContent({
    remoteLibrary = false,
    remoteKind,
    mediaKinds = DEFAULT_MEDIA_KINDS,
    initialMediaKind = "all",
    open,
    items,
    categoryLabels,
    initialCategory = "all",
    initialFolderId = "all",
    folders = [],
    initialSelectedIds,
    multiple = true,
    title = "素材库",
    eyebrow = "参考内容",
    confirmLabel = (count) => `使用已选素材${count ? `（${count}）` : ""}`,
    emptyTitle = "这个分类还没有素材",
    emptyDescription = "换个分类后再试。",
    footerNote,
    extraFooterActions,
    loading = false,
    externalLoading = false,
    pagination,
    folderActionLabel = "将文件夹放到画布",
    folderActionSource = "all",
    upload,
    externalUpload,
    onClose,
    onConfirm,
    onFolderAction,
    working: controlledWorking,
    setWorking: controlledSetWorking,
}: Props & { working?: boolean; setWorking?: (working: boolean) => void }) {
    const [category, setCategory] = useState(initialCategory);
    const [mediaKind, setMediaKind] = useState<AssetPickerMediaKind | "all">(initialMediaKind);
    const [folderId, setFolderId] = useState(initialFolderId);
    const [source, setSource] = useState<string>("local");
    const [sourceMenuOpen, setSourceMenuOpen] = useState(false);
    const [keyword, setKeyword] = useState("");
    const [selected, setSelected] = useState<Set<string>>(new Set());
    const [uploadedItems, setUploadedItems] = useState<AssetLibraryPickerItem[]>([]);
    const [uploadedLocalIds, setUploadedLocalIds] = useState<Set<string>>(new Set());
    const [uncontrolledWorking, setUncontrolledWorking] = useState(false);
    const working = controlledWorking ?? uncontrolledWorking;
    const setWorking = controlledSetWorking ?? setUncontrolledWorking;
    const [uploadingCount, setUploadingCount] = useState(0);
    const [error, setError] = useState("");
    const userId = useUserStore((state) => state.user?.id);
    const sessionHydrated = useUserStore((state) => state.hydrated);
    const [remotePage, setRemotePage] = useState(1);
    const [remotePageSize, setRemotePageSize] = useState(40);
    const [remoteKeyword, setRemoteKeyword] = useState("");
    const remoteEnabled = remoteLibrary && usesWorkspaceAssetLibraryApi() && Boolean(userId) && source === "local";
    useEffect(() => {
        const timer = window.setTimeout(() => setRemoteKeyword(keyword.trim()), 250);
        return () => window.clearTimeout(timer);
    }, [keyword]);
    useEffect(() => setRemotePage(1), [category, folderId, mediaKind, remoteKeyword, open]);
    // remoteKind 是调用方写死的能力约束；媒体类型筛选只在没有该约束时参与服务端查询。
    const remoteQueryKind = remoteKind || (mediaKind === "all" ? undefined : mediaKind);
    const remoteQueryFolderId = source === "local" && folderId !== "all" ? folderId : undefined;
    const remoteQuery = useQuery({
        queryKey: assetPickerQueryKey(remotePage, remotePageSize, category, remoteKeyword, remoteQueryKind, remoteQueryFolderId),
        queryFn: ({ signal }) => loadAssetLibraryPage({
            page: remotePage,
            pageSize: remotePageSize,
            kind: remoteQueryKind,
            category: category === "all" || category === remoteQueryKind ? undefined : category,
            folderId: remoteQueryFolderId,
            status: "active",
            personal: true,
            query: remoteKeyword,
            signal,
        }),
        enabled: remoteEnabled && open && sessionHydrated,
        placeholderData: (previousData, previousQuery) => {
            const key = previousQuery?.queryKey;
            if (!key || key[3] !== category || key[4] !== remoteKeyword || key[5] !== remoteQueryKind || key[6] !== remoteQueryFolderId) {
                return undefined;
            }
            return previousData;
        },
    });
    const remoteItems = useMemo<AssetLibraryPickerItem[]>(() => (remoteQuery.data?.assets || []).filter((asset) => asset.kind !== "model").map((asset) => {
        const parent = items.find((item) => item.id === asset.id);
        if (asset.kind === "entity") {
            const category = normalizeEntityCategory(asset.category);
            const cover = entityCardCover(asset);
            const repCount = entityCardRepresentations(asset).length;
            const hasVoice = entityCardHasVoice(asset);
            return {
                ...parent,
                id: asset.id,
                title: asset.title,
                category,
                archived: asset.status === "archived",
                folderId: asset.folderId,
                asset,
                kindLabel: entityCategoryLabel(category),
                mediaKind: "entity",
                imageUrl: cover?.url,
                imageStorageKey: cover?.storageKey,
                imageFit: "contain",
                description: [
                    repCount > 0 ? `参考图 ${repCount} 张` : "形象待完善",
                    category === "character" ? (hasVoice ? "声音已绑定" : "声音未绑定") : undefined,
                ].filter(Boolean).join(" · "),
                searchText: entityAssetSearchText(asset),
                disabledReason: workspaceAssetPickerDisabledReason(asset, items, mediaKinds, remoteKind),
            };
        }
        return {
            ...parent,
            id: asset.id,
            title: asset.title,
            category: asset.category || "other",
            archived: asset.status === "archived",
            folderId: asset.folderId,
            asset,
            kindLabel: asset.kind === "image" ? "图片" : asset.kind === "video" ? "视频" : asset.kind === "audio" ? "音频" : "文本",
            mediaKind: pickerAssetMediaKind(asset),
            searchText: (asset.tags ?? []).join(" "),
            disabledReason: workspaceAssetPickerDisabledReason(asset, items, mediaKinds, remoteKind),
        };
    }), [items, mediaKinds, remoteKind, remoteQuery.data]);
    const uploadInputRef = useRef<HTMLInputElement>(null);
    const gridScrollRef = useRef<HTMLDivElement>(null);
    const initialSelectedIdsRef = useRef(initialSelectedIds);
    const itemsRef = useRef(items);
    const knownItemsRef = useRef<Map<string, AssetLibraryPickerItem>>(new Map());
    initialSelectedIdsRef.current = initialSelectedIds;
    const allItems = useMemo(() => {
        const known = new Set(items.map((item) => item.id));
        return [...items, ...uploadedItems.filter((item) => !known.has(item.id))];
    }, [items, uploadedItems]);
    itemsRef.current = allItems;
    const localItems = useMemo(() => allItems.filter((item) => !item.external), [allItems]);
    const mergedRemoteItems = useMemo(() => {
        const remoteIdSet = new Set(remoteItems.map((item) => item.id));
        const pendingLocal = localItems.filter(
            (item) =>
                !remoteIdSet.has(item.id) &&
                (!remoteKind || pickerItemMediaKind(item) === remoteKind) &&
                (uploadedLocalIds.has(item.id) || selected.has(item.id) || Boolean(item.asset && isUnsavedWorkspaceAsset(item.asset))),
        );
        return pendingLocal.length ? [...pendingLocal, ...remoteItems] : remoteItems;
    }, [localItems, remoteItems, remoteKind, selected, uploadedLocalIds]);
    const localMountPicker = useLocalMountPicker({
        open,
        source,
        folderId,
        mediaKind,
        mediaKinds,
        remoteKind,
        keyword: remoteKeyword,
    });
    const isLocalMountSource = localMountPicker.isLocalMountSource;
    useEffect(() => {
        if (!open) {
            knownItemsRef.current.clear();
            return;
        }
        allItems.forEach((item) => knownItemsRef.current.set(item.id, item));
        mergedRemoteItems.forEach((item) => knownItemsRef.current.set(item.id, item));
        localMountPicker.items.forEach((item) => knownItemsRef.current.set(item.id, item));
    }, [allItems, localMountPicker.items, mergedRemoteItems, open]);
    const remoteTotal = remoteQuery.data?.total ?? 0;
    const remoteReady = remoteEnabled && remoteQuery.isSuccess;
    const useRemoteItems = Boolean(remoteReady);
    const traversalTotal = remoteReady && remoteQuery.data ? workspaceAssetTraversalTotal(remoteQuery.data) : (pagination?.total ?? 0);
    const effectivePagination = isLocalMountSource
        ? localMountPicker.pagination
        : useRemoteItems
            ? {
                  current: remotePage,
                  pageSize: remotePageSize,
                  total: traversalTotal,
                  onChange: (page: number, pageSize: number) => {
                      setRemotePage(pageSize !== remotePageSize ? 1 : page);
                      setRemotePageSize(pageSize);
                  },
              }
            : pagination;
    const activePage = effectivePagination?.current ?? 1;
    const activePageSize = effectivePagination?.pageSize ?? 0;
    useEffect(() => {
        if (gridScrollRef.current) gridScrollRef.current.scrollTop = 0;
    }, [activePage, activePageSize, category, folderId, mediaKind, open, remoteKeyword, source]);
    useEffect(() => {
        if (!remoteEnabled || !remoteQuery.isSuccess || remoteQuery.isPlaceholderData) return;
        const maxPage = Math.max(1, Math.ceil(traversalTotal / remotePageSize));
        setRemotePage((value) => Math.min(value, maxPage));
    }, [remoteEnabled, remotePageSize, remoteQuery.isPlaceholderData, remoteQuery.isSuccess, traversalTotal]);
    const pluginItems = useMemo(() => allItems.filter((item) => Boolean(item.external)), [allItems]);
    const pluginSources = useMemo(() => {
        const byKey = new Map<string, { key: string; sourceId: string; name: string; count: number }>();
        for (const [key, label] of Object.entries(categoryLabels)) {
            if (!key.startsWith("external:")) continue;
            const sourceId = key.slice("external:".length);
            byKey.set(key, { key, sourceId, name: label, count: 0 });
        }
        for (const item of pluginItems) {
            if (item.archived) continue;
            const sourceId = item.external?.sourceId || (item.category.startsWith("external:") ? item.category.slice("external:".length) : "plugin");
            const key = `external:${sourceId}`;
            const existing = byKey.get(key);
            if (existing) existing.count += 1;
            else byKey.set(key, { key, sourceId, name: item.external?.sourceName || categoryLabels[key] || "插件来源", count: 1 });
        }
        return [...byKey.values()];
    }, [categoryLabels, pluginItems]);
    const hasPluginSource = pluginSources.length > 0;
    const isPluginSource = source !== "local" && !isLocalMountSource;
    const activePluginSource = useMemo(
        () => (isPluginSource ? pluginSources.find((entry) => entry.key === source) || pluginSources[0] : undefined),
        [isPluginSource, pluginSources, source],
    );
    // 媒体类型在分类之前收窄数据源，让左侧分类计数、网格和分页始终描述同一批素材。
    const sourceItems = useMemo(() => {
        if (isLocalMountSource) return localMountPicker.items;
        const base = isPluginSource
            ? pluginItems.filter((item) => !activePluginSource || item.category === activePluginSource.key || item.external?.sourceId === activePluginSource.sourceId)
            : useRemoteItems
                ? mergedRemoteItems
                : localItems;
        if (mediaKind === "all") return base;
        return base.filter((item) => pickerItemMediaKind(item) === mediaKind);
    }, [activePluginSource, isLocalMountSource, isPluginSource, localItems, localMountPicker.items, mediaKind, mergedRemoteItems, pluginItems, useRemoteItems]);
    const activeSourceItems = useMemo(() => sourceItems.filter((item) => !item.archived), [sourceItems]);
    const mediaKindOptions = useMemo(() => (remoteKind ? [] : Array.from(new Set(mediaKinds))), [mediaKinds, remoteKind]);
    const hasCallerLocalFolders = useMemo(
        () => folders.some((folder) => !folder.id.startsWith("external:") && !folder.id.startsWith("external-folder:")),
        [folders],
    );
    const shouldLoadPersonalFolders = remoteLibrary && open && !hasCallerLocalFolders && (!usesWorkspaceAssetFolderApi() || (Boolean(userId) && sessionHydrated));
    const personalFoldersQuery = useQuery({
        queryKey: assetFolderQueryKey(),
        queryFn: () => listWorkspaceAssetFolders(),
        enabled: shouldLoadPersonalFolders,
    });
    const effectiveFolders = useMemo<AssetLibraryPickerFolder[]>(() => {
        if (!remoteLibrary || hasCallerLocalFolders || !personalFoldersQuery.data?.length) return folders;
        return [...personalFoldersQuery.data.map((folder) => ({ id: folder.id, parentId: folder.parentId, name: folder.name })), ...folders];
    }, [folders, hasCallerLocalFolders, personalFoldersQuery.data, remoteLibrary]);
    const sourceFolders = useMemo(
        () => {
            if (isLocalMountSource) return localMountPicker.folders;
            return effectiveFolders.filter((folder) => {
                const isExternal = folder.id.startsWith("external:") || folder.id.startsWith("external-folder:");
                if (!isPluginSource) return !isExternal;
                if (!isExternal) return false;
                if (!activePluginSource) return true;
                const parsed = parseExternalAssetFolderId(folder.id);
                return (
                    parsed?.sourceId === activePluginSource.sourceId ||
                    folder.id.startsWith(`external:${activePluginSource.sourceId}:`) ||
                    pluginSources.length === 1
                );
            });
        },
        [activePluginSource, effectiveFolders, isLocalMountSource, isPluginSource, localMountPicker.folders, pluginSources.length],
    );
    const showCategories = !isLocalMountSource && (source === "local" || !sourceFolders.length);
    const normalCategories = useMemo(
        () =>
            remoteEnabled
                ? Object.keys(categoryLabels).filter((value) => value !== "archived" && !value.startsWith("external:"))
                : ["all", ...Array.from(new Set(activeSourceItems.map((item) => item.category || "other"))).filter((value) => value !== "all")],
        [activeSourceItems, categoryLabels, remoteEnabled],
    );

    const visibleItems = useMemo(() => {
        if (isLocalMountSource) return localMountPicker.items;
        const query = keyword.trim().toLowerCase();
        const matchingFolders = !useRemoteItems && folderId !== "all" ? expandFolderIdsWithChildren(sourceFolders, folderId) : null;
        return sourceItems.filter((item) => {
            if (item.archived || (category !== "all" && item.category !== category)) return false;
            if (matchingFolders && !matchingFolders.has(item.folderId || "")) return false;
            return useRemoteItems || !query || [item.title, item.searchText || "", item.description || ""].join(" ").toLowerCase().includes(query);
        });
    }, [category, folderId, isLocalMountSource, keyword, localMountPicker.items, sourceFolders, sourceItems, useRemoteItems]);
    const selectedItems = useMemo(
        () =>
            Array.from(selected).flatMap((id) => {
                const item = resolvePickerCatalogItem(
                    id,
                    allItems,
                    isLocalMountSource ? localMountPicker.items : useRemoteItems ? mergedRemoteItems : [],
                    knownItemsRef.current,
                );
                return item && !item.disabledReason ? [item] : [];
            }),
        [allItems, isLocalMountSource, localMountPicker.items, mergedRemoteItems, selected, useRemoteItems],
    );
    const selectedIds = useMemo(() => selectedItems.map((item) => item.id), [selectedItems]);

    useEffect(() => {
        if (!open) return;

        setFolderId(initialFolderId);
        setCategory(initialCategory);
        setMediaKind(initialMediaKind);
        setSource("local");
        setKeyword("");
        setUploadedItems([]);
        setUploadedLocalIds(new Set());
        const selectableIds = new Set(itemsRef.current.filter((item) => !item.disabledReason).map((item) => item.id));
        setSelected(new Set(Array.from(initialSelectedIdsRef.current || []).filter((id) => selectableIds.has(id))));
        setWorking(false);
        setUploadingCount(0);
        setError("");
    }, [initialCategory, initialFolderId, initialMediaKind, open]);

    useEffect(() => {
        if (category === "all" || normalCategories.includes(category)) return;
        setCategory("all");
    }, [normalCategories, category]);

    useEffect(() => {
        if (source === "local") return;
        const mountId = parseLocalMountSourceId(source);
        if (mountId) {
            if (localMountPicker.mounts.length > 0 && !localMountPicker.mounts.some((entry) => entry.id === mountId)) {
                setSource("local");
            }
            return;
        }
        if (!hasPluginSource || !pluginSources.some((entry) => entry.key === source)) {
            setSource("local");
        }
    }, [hasPluginSource, localMountPicker.mounts, pluginSources, source]);

    useEffect(() => {
        if (mediaKind === "all" || mediaKindOptions.includes(mediaKind)) return;
        setMediaKind("all");
    }, [mediaKind, mediaKindOptions]);

    const selectSource = (nextSource: string) => {
        const isMount = Boolean(parseLocalMountSourceId(nextSource));
        if (nextSource !== "local" && !isMount && !hasPluginSource) return;
        setSource(nextSource);
        setCategory("all");
        setFolderId("all");
        setError("");
    };

    const toggle = (item: AssetLibraryPickerItem) => {
        if (item.disabledReason || working) return;
        setError("");
        setSelected((current) => {
            if (!multiple) return current.has(item.id) ? new Set() : new Set([item.id]);
            const next = new Set(current);
            if (next.has(item.id)) next.delete(item.id);
            else next.add(item.id);
            return next;
        });
    };

    const confirm = async () => {
        if (!selectedIds.length || working) return;
        setWorking(true);
        setError("");
        try {
            const resolvedItems = await materializeLocalMountPickerItems(selectedItems);
            await onConfirm(selectedIds, resolvedItems);
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : "素材操作失败，请重试");
        } finally {
            setWorking(false);
        }
    };

    const activeExternalUpload = isPluginSource && activePluginSource
        && externalUpload?.canUploadSourceIds.includes(activePluginSource.sourceId) ? externalUpload : undefined;
    const activeUpload = isLocalMountSource ? undefined : isPluginSource ? activeExternalUpload : upload;
    const handleUpload = async (files: FileList | null) => {
        if (!files?.length || working || !activeUpload) return;
        setWorking(true);
        setError("");
        setUploadingCount(files.length);
        try {
            if (activeExternalUpload && activePluginSource) {
                const items = await activeExternalUpload.onUpload(files, folderId === "all" ? undefined : folderId, activePluginSource.sourceId);
                setUploadedItems((current) => [...current, ...items]);
                const ids = items.map((item) => item.id);
                if (ids.length) setSelected((current) => new Set(multiple ? [...current, ...ids] : ids.slice(-1)));
            } else if (upload) {
                const ids = await upload.onUpload(files);
                if (ids.length) {
                    setUploadedLocalIds((current) => new Set([...current, ...ids]));
                    setSelected((current) => new Set(multiple ? [...current, ...ids] : ids.slice(-1)));
                    if (remoteEnabled) void remoteQuery.refetch();
                }
            }
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : "素材上传失败，请重试");
        } finally {
            if (uploadInputRef.current) uploadInputRef.current.value = "";
            setWorking(false);
            setUploadingCount(0);
        }
    };

    const runFolderAction = async () => {
        if (!onFolderAction || folderId === "all" || working) return;
        setWorking(true);
        setError("");
        try {
            await onFolderAction(folderId);
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : "文件夹操作失败，请重试");
        } finally {
            setWorking(false);
        }
    };

    useEffect(() => {
        if (folderId === "all") return;
        if (shouldLoadPersonalFolders && personalFoldersQuery.isPending) return;
        if (sourceFolders.some((folder) => folder.id === folderId)) return;
        setFolderId("all");
    }, [folderId, personalFoldersQuery.isPending, shouldLoadPersonalFolders, sourceFolders]);

    const remoteCategoryCounts = useRemoteItems && source === "local" ? remoteQuery.data?.categoryCounts : undefined;
    const countFor = (value: string) => {
        if (remoteCategoryCounts) {
            return value === "all" ? workspaceAssetCountSum(remoteCategoryCounts) : (remoteCategoryCounts[value] ?? 0);
        }
        return value === "all" ? activeSourceItems.length : activeSourceItems.filter((item) => item.category === value).length;
    };
    const localFolderScopedItems = useMemo(() => {
        const query = keyword.trim().toLowerCase();
        return activeSourceItems.filter((item) => {
            if (category !== "all" && item.category !== category) return false;
            return !query || [item.title, item.searchText || "", item.description || ""].join(" ").toLowerCase().includes(query);
        });
    }, [activeSourceItems, category, keyword]);
    const remoteFolderCounts = isLocalMountSource
        ? localMountPicker.folderCounts
        : useRemoteItems && source === "local"
            ? remoteQuery.data?.folderCounts
            : undefined;
    const allFoldersCount = isLocalMountSource
        ? localMountPicker.allFoldersCount
        : useRemoteItems && source === "local"
            ? workspaceAssetCountSum(remoteFolderCounts)
            : localFolderScopedItems.length;
    const sourceLabel = isLocalMountSource
        ? (localMountPicker.activeMount?.name || "本地目录")
        : activePluginSource
            ? activePluginSource.name
            : "本地素材";
    const sourceMenuItems: MenuProps["items"] = [
        {
            key: "local",
            icon: <HardDrive aria-hidden="true" />,
            label: (
                <span className="asset-picker-source-menu-label">
                    <span>本地素材</span>
                    <em>{useRemoteItems ? remoteTotal : localItems.filter((item) => !item.archived).length}</em>
                </span>
            ),
        },
        ...localMountPicker.mounts.map((mount) => ({
            key: localMountSourceKey(mount.id),
            icon: <FolderOpen aria-hidden="true" />,
            label: (
                <span className="asset-picker-source-menu-label">
                    <span>{mount.online ? mount.name : `${mount.name}（离线）`}</span>
                    <em>{mount.itemCount}</em>
                </span>
            ),
        })),
        ...pluginSources.map((pluginSource) => ({
            key: pluginSource.key,
            icon: <Puzzle aria-hidden="true" />,
            label: (
                <span className="asset-picker-source-menu-label">
                    <span>{pluginSource.name}</span>
                    <em>{pluginSource.count}</em>
                </span>
            ),
        })),
    ];
    const uploading = uploadingCount > 0;
    useEffect(() => () => {
        controlledSetWorking?.(false);
    }, [controlledSetWorking]);

    return (
        <div className="asset-picker-shell">
                <header className="asset-picker-toolbar">
                    <div className="asset-picker-heading">
                        <div className="asset-picker-heading-copy">
                            <span>{eyebrow}</span>
                            <Dropdown
                                trigger={["click"]}
                                placement="bottomLeft"
                                rootClassName="asset-picker-source-dropdown"
                                onOpenChange={setSourceMenuOpen}
                                menu={{
                                    selectedKeys: [source],
                                    items: sourceMenuItems,
                                    onClick: ({ key }) => selectSource(String(key)),
                                }}
                            >
                                <button type="button" className="asset-picker-title-trigger" aria-haspopup="menu" aria-expanded={sourceMenuOpen} aria-label={"素材库来源：" + sourceLabel}>
                                    <strong>{isLocalMountSource ? (localMountPicker.activeMount?.name || "本地目录") : activePluginSource ? activePluginSource.name : title}</strong>
                                    <ChevronDown aria-hidden="true" />
                                </button>
                            </Dropdown>
                        </div>
                    </div>
                    <label className="asset-picker-search">
                        <Search aria-hidden />
                        <input value={keyword} onChange={(event) => setKeyword(event.target.value)} placeholder="搜索素材名称或标签" aria-label="搜索素材" />
                    </label>
                    <span className="asset-picker-count">
                        已选 {selectedIds.length} · {effectivePagination ? effectivePagination.total : visibleItems.length} 个素材
                    </span>
                </header>
                <div className="asset-picker-body">
                    <nav className="asset-picker-categories" aria-label="素材分类">
                        {mediaKindOptions.length > 1 ? (
                            <>
                                <span className="asset-picker-nav-label">媒体类型</span>
                                {(["all", ...mediaKindOptions] as const).map((value) => (
                                    <button key={value} type="button" className={cn("assets-filter-item", mediaKind === value && "is-active")} aria-pressed={mediaKind === value} onClick={() => setMediaKind(value)}>
                                        <span className="assets-filter-item-label">{value === "all" ? "全部类型" : ASSET_PICKER_MEDIA_KIND_LABELS[value]}</span>
                                    </button>
                                ))}
                            </>
                        ) : null}
                        {sourceFolders.length ? (
                            <>
                                <span className="asset-picker-nav-label">文件夹</span>
                                <button type="button" className={cn("assets-filter-item", folderId === "all" && "is-active")} aria-pressed={folderId === "all"} onClick={() => setFolderId("all")}>
                                    <span className="assets-filter-item-label">全部文件夹</span>
                                    <span className="assets-filter-count">{allFoldersCount}</span>
                                </button>
                                {renderPickerFolders(sourceFolders, localFolderScopedItems, folderId, setFolderId, "", 0, new Set(), remoteFolderCounts)}
                            </>
                        ) : null}
                        {showCategories ? (
                            <>
                                <span className="asset-picker-nav-label">分类</span>
                                {normalCategories.map((value) => (
                                    <button key={value} type="button" className={cn("assets-filter-item", category === value && "is-active")} aria-pressed={category === value} onClick={() => setCategory(value)}>
                                        <span className="assets-filter-item-label">{categoryLabels[value] || (value === "all" ? "全部素材" : "其他")}</span>
                                        <span className="assets-filter-count">{countFor(value)}</span>
                                    </button>
                                ))}
                            </>
                        ) : null}
                    </nav>
                    <div className="asset-picker-content">
                        <div ref={gridScrollRef} className="asset-picker-grid-wrap">
                            <div className="asset-picker-grid">
                                {isLocalMountSource && localMountPicker.isError ? (
                                    <div className="asset-picker-empty" role="alert">
                                        <strong>本地目录读取失败</strong>
                                        <span>请检查挂载目录状态后重试。</span>
                                        <Button onClick={() => void localMountPicker.refetch()}>重试</Button>
                                    </div>
                                ) : remoteEnabled && remoteQuery.isError ? (
                                    <div className="asset-picker-empty" role="alert">
                                        <strong>素材读取失败</strong>
                                        <span>请稍后重试。</span>
                                        <Button onClick={() => void remoteQuery.refetch()}>重试</Button>
                                    </div>
                                ) : (isLocalMountSource ? localMountPicker.isPending : isPluginSource ? externalLoading && !visibleItems.length : loading || (remoteEnabled && !remoteQuery.isSuccess)) ? (
                                    <div className="asset-picker-empty">
                                        <LoaderCircle className="animate-spin" />
                                        <strong>正在读取素材</strong>
                                        <span>{isLocalMountSource ? "正在读取已索引本地目录。" : isPluginSource ? "正在加载外部素材源。" : "正在加载已保存的素材。"}</span>
                                    </div>
                                ) : visibleItems.length ? (
                                    visibleItems.map((item) => <PickerCard key={item.id} item={item} selected={selected.has(item.id)} onToggle={() => toggle(item)} />)
                                ) : (
                                    <div className="asset-picker-empty">
                                        <FolderOpen />
                                        <strong>{emptyTitle}</strong>
                                        <span>{activeUpload ? "换个分类，或从底部上传一份新素材。" : emptyDescription}</span>
                                    </div>
                                )}
                            </div>
                        </div>
                        {effectivePagination ? (
                            <div className="asset-picker-pagination">
                                <PaginationBar alwaysShow current={effectivePagination.current} pageSize={effectivePagination.pageSize} total={effectivePagination.total} itemLabel="项" pageSizeOptions={[20, 40, 80]} onChange={effectivePagination.onChange} />
                            </div>
                        ) : null}
                    </div>
                </div>
                <footer className={cn("asset-picker-footer", !activeUpload && "is-compact")}>
                    {activeUpload ? (
                        <>
                            <input ref={uploadInputRef} type="file" hidden accept={activeUpload.accept} multiple={multiple} onChange={(event) => void handleUpload(event.target.files)} />
                            <button type="button" className="asset-picker-upload" onClick={() => uploadInputRef.current?.click()} disabled={working} aria-busy={uploading}>
                                {uploading ? <LoaderCircle className="animate-spin" /> : <Upload />}
                                <span>
                                    <strong>{uploading ? `正在上传 ${uploadingCount} 个素材` : "上传新素材"}</strong>
                                    <small>{uploading ? "保存完成后会自动选中" : activeUpload.description}</small>
                                </span>
                            </button>
                        </>
                    ) : footerNote ? (
                        <span className="asset-picker-footer-note">{footerNote}</span>
                    ) : (
                        <span />
                    )}
                    {error ? (
                        <span className="asset-picker-footer-error" role="alert">
                            {error}
                        </span>
                    ) : null}
                    <div className="asset-picker-actions">
                        <>
                            {extraFooterActions}
                            {onFolderAction && folderId !== "all" && (folderActionSource !== "local" || source === "local") ? (
                                <Button type="text" icon={<FolderOpen />} disabled={working} onClick={() => void runFolderAction()}>
                                    {folderActionLabel}
                                </Button>
                            ) : null}
                            <Button type="text" onClick={onClose} disabled={working}>
                                取消
                            </Button>
                            <Button type="primary" icon={<Check />} disabled={working || !selectedIds.length} loading={working && !uploading} onClick={() => void confirm()}>
                                {confirmLabel(selectedIds.length)}
                            </Button>
                        </>
                    </div>
                </footer>
            </div>
    );
}

// 3D 模型等非标准条目没有媒体类型，媒体筛选生效时不参与匹配。
export function pickerItemMediaKind(item: AssetLibraryPickerItem): AssetPickerMediaKind | undefined {
    if (item.mediaKind) return item.mediaKind;
    const kind = item.external?.item.kind || item.asset?.kind;
    return kind === "entity" || kind === "image" || kind === "video" || kind === "audio" || kind === "text" ? kind : undefined;
}

function pickerAssetMediaKind(asset: Asset): AssetPickerMediaKind | undefined {
    return asset.kind === "entity" || asset.kind === "image" || asset.kind === "video" || asset.kind === "audio" || asset.kind === "text" ? asset.kind : undefined;
}

/** Empty parent items must not disable a SQLite asset that matches the picker media constraint. */
export function workspaceAssetPickerDisabledReason(
    asset: Asset,
    items: AssetLibraryPickerItem[],
    mediaKinds: AssetPickerMediaKind[] = DEFAULT_MEDIA_KINDS,
    remoteKind?: string,
) {
    const parent = items.find((item) => item.id === asset.id);
    if (parent) return parent.disabledReason;
    const mediaKind = pickerAssetMediaKind(asset);
    if (remoteKind && mediaKind !== remoteKind) return "此素材不适用于当前操作";
    if (mediaKind && mediaKinds.length > 0 && !mediaKinds.includes(mediaKind)) return "此素材不适用于当前操作";
    if (!mediaKind && (Boolean(remoteKind) || mediaKinds.length > 0)) return "此素材不适用于当前操作";
    return undefined;
}

function resolvePickerCatalogItem(id: string, localItems: AssetLibraryPickerItem[], remoteItems: AssetLibraryPickerItem[], knownItems?: ReadonlyMap<string, AssetLibraryPickerItem>) {
    return remoteItems.find((item) => item.id === id) || localItems.find((item) => item.id === id) || knownItems?.get(id);
}
