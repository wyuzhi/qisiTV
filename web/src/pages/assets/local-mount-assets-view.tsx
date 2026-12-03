import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { App, Button, Drawer, Select } from "antd";
import { AlertTriangle, Check, FolderPlus, HardDrive, LoaderCircle, Music2, RefreshCw, ShieldCheck, SlidersHorizontal } from "lucide-react";

import { AssetLibraryCard, AssetLibraryCardMedia } from "@/components/assets/asset-library-card";
import { LocalMountThumbnail } from "@/components/assets/local-mount-thumbnail";
import { CollectionHeader } from "@/components/layout/collection-header";
import { CollectionGrid, PaginationBar, WorkspacePage } from "@/components/layout/workspace-page";
import { WorkspaceErrorState, WorkspaceLoadingState, WorkspaceState } from "@/components/layout/workspace-state";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { cn } from "@/lib/utils";
import {
    formatLocalMountBytes,
    listLocalMountFolders,
    listLocalMountItems,
    listLocalMounts,
    LOCAL_MOUNTS_QUERY_KEY,
    localMountFoldersQueryKey,
    localMountItemsQueryKey,
    localMountKindLabel,
    materializeLocalMountItem,
    rescanLocalMount,
    resolveLocalMountMediaStream,
    type LocalMountFolder,
    type LocalMountItem,
    type LocalMountKind,
    type LocalMountSort,
} from "@/services/api/local-mounts";
import { AssetsSourceRail } from "./assets-source-rail";
import { formatAssetTime } from "./assets-shared";
import "@/styles/assets-reference-baseline.css";
import "@/styles/local-mounts.css";

type LocalMountAssetsViewProps = {
    mountId: string;
    generationHistoryCount: number;
    libraryTotal: number;
    onSelectHistory: () => void;
    onSelectPersonal: () => void;
    onSelectMount: (mountId: string) => void;
    onSelectExternalSource?: (sourceId: string) => void;
};

const MOUNT_KIND_OPTIONS: Array<{ value: LocalMountKind | "all"; label: string }> = [
    { value: "all", label: "全部" },
    { value: "video", label: "视频" },
    { value: "image", label: "图片" },
    { value: "audio", label: "音频" },
];

export function LocalMountAssetsView({
    mountId,
    generationHistoryCount,
    libraryTotal,
    onSelectHistory,
    onSelectPersonal,
    onSelectMount,
    onSelectExternalSource,
}: LocalMountAssetsViewProps) {
    const { message } = App.useApp();
    const queryClient = useQueryClient();

    const [keyword, setKeyword] = useState("");
    const [kindFilter, setKindFilter] = useState<LocalMountKind | "all">("all");
    const [folderFilter, setFolderFilter] = useState("");
    const [sortOrder, setSortOrder] = useState<LocalMountSort>("mtime_desc");
    const [page, setPage] = useState(1);
    const [pageSize, setPageSize] = useState(40);
    const [filtersOpen, setFiltersOpen] = useState(true);
    const [rescanning, setRescanning] = useState(false);
    const [importingIds, setImportingIds] = useState<Set<string>>(new Set());
    const [importedIds, setImportedIds] = useState<Set<string>>(new Set());
    const [previewItem, setPreviewItem] = useState<LocalMountItem | null>(null);
    const [previewStreamUrl, setPreviewStreamUrl] = useState("");
    const [previewStreamLoading, setPreviewStreamLoading] = useState(false);
    const [previewStreamError, setPreviewStreamError] = useState("");

    const debouncedKeyword = useDebouncedValue(keyword.trim(), 250);
    const activeMountIdRef = useRef(mountId);
    activeMountIdRef.current = mountId;

    useEffect(() => {
        setKeyword("");
        setKindFilter("all");
        setFolderFilter("");
        setPage(1);
        setPreviewItem(null);
        setImportingIds(new Set());
        setImportedIds(new Set());
    }, [mountId]);

    const mountsQuery = useQuery({
        queryKey: LOCAL_MOUNTS_QUERY_KEY,
        queryFn: ({ signal }) => listLocalMounts(signal),
        refetchInterval: (query) => {
            const current = query.state.data?.mounts.find((entry) => entry.id === mountId);
            return current?.scanning ? 2_000 : false;
        },
    });
    const activeMount = useMemo(
        () => mountsQuery.data?.mounts.find((entry) => entry.id === mountId) ?? null,
        [mountId, mountsQuery.data],
    );

    const foldersQuery = useQuery({
        queryKey: localMountFoldersQueryKey(mountId),
        queryFn: ({ signal }) => listLocalMountFolders(mountId, signal),
        enabled: Boolean(mountId),
        refetchInterval: (query) => (query.state.data?.scanning ? 2_000 : false),
    });

    const itemsParams = useMemo(
        () => ({
            page,
            pageSize,
            folder: folderFilter || undefined,
            kind: kindFilter === "all" ? undefined : kindFilter,
            query: debouncedKeyword || undefined,
            sort: sortOrder,
        }),
        [debouncedKeyword, folderFilter, kindFilter, page, pageSize, sortOrder],
    );

    const itemsQuery = useQuery({
        queryKey: localMountItemsQueryKey(mountId, itemsParams),
        queryFn: ({ signal }) => listLocalMountItems(mountId, itemsParams, signal),
        enabled: Boolean(mountId),
        placeholderData: (previousData, previousQuery) =>
            previousQuery?.queryKey?.[1] === mountId ? previousData : undefined,
        refetchInterval: (query) => (query.state.data?.scanning ? 2_000 : false),
    });

    const mountMeta = useMemo(() => {
        if (!activeMount) return null;
        return {
            ...activeMount,
            online: itemsQuery.data?.online ?? foldersQuery.data?.online ?? activeMount.online,
            scanning: Boolean(activeMount.scanning || itemsQuery.data?.scanning || foldersQuery.data?.scanning),
        };
    }, [activeMount, foldersQuery.data?.online, foldersQuery.data?.scanning, itemsQuery.data?.online, itemsQuery.data?.scanning]);

    const prevScanningRef = useRef(false);
    useEffect(() => {
        const scanning = Boolean(mountMeta?.scanning);
        if (prevScanningRef.current && !scanning) {
            void queryClient.invalidateQueries({ queryKey: LOCAL_MOUNTS_QUERY_KEY });
            void queryClient.invalidateQueries({ queryKey: localMountFoldersQueryKey(mountId) });
            void queryClient.invalidateQueries({ queryKey: ["local-mounts", "items", mountId] });
        }
        prevScanningRef.current = scanning;
    }, [mountId, mountMeta?.scanning, queryClient]);

    useEffect(() => {
        if (!previewItem || (previewItem.kind !== "video" && previewItem.kind !== "audio")) {
            setPreviewStreamUrl("");
            setPreviewStreamLoading(false);
            setPreviewStreamError("");
            return;
        }
        const controller = new AbortController();
        setPreviewStreamUrl("");
        setPreviewStreamError("");
        setPreviewStreamLoading(true);
        void resolveLocalMountMediaStream(mountId, previewItem, controller.signal)
            .then((stream) => {
                if (!controller.signal.aborted) {
                    setPreviewStreamUrl(stream.url);
                }
            })
            .catch((error) => {
                if (!controller.signal.aborted) {
                    setPreviewStreamError(error instanceof Error ? error.message : "暂时无法播放该媒体文件");
                }
            })
            .finally(() => {
                if (!controller.signal.aborted) {
                    setPreviewStreamLoading(false);
                }
            });
        return () => controller.abort();
    }, [mountId, previewItem]);

    const folders = foldersQuery.data?.folders ?? [];
    const items = (itemsQuery.data?.items ?? []).filter((item) => item.mountId === mountId);
    const total = itemsQuery.data?.total ?? 0;
    const kindCounts = itemsQuery.data?.kindCounts ?? {};
    const allKindsCount = (kindCounts.image ?? 0) + (kindCounts.video ?? 0) + (kindCounts.audio ?? 0);

    const handleRescan = async () => {
        if (rescanning || !mountId) return;
        setRescanning(true);
        try {
            await rescanLocalMount(mountId);
            await queryClient.invalidateQueries({ queryKey: LOCAL_MOUNTS_QUERY_KEY });
            await queryClient.invalidateQueries({ queryKey: localMountFoldersQueryKey(mountId) });
            await queryClient.invalidateQueries({ queryKey: ["local-mounts", "items", mountId] });
            message.success("已触发重新扫描");
        } catch (error) {
            message.error(error instanceof Error ? error.message : "重新扫描失败");
        } finally {
            setRescanning(false);
        }
    };

    const handleImportToLibrary = async (item: LocalMountItem) => {
        const targetMountId = mountId;
        const targetItemId = item.itemId;
        if (importingIds.has(targetItemId)) return;
        setImportingIds((current) => new Set(current).add(targetItemId));
        try {
            const result = await materializeLocalMountItem(targetMountId, targetItemId, { addToLibrary: true });
            await queryClient.invalidateQueries({ queryKey: ["asset-library"] });
            await queryClient.invalidateQueries({ queryKey: ["asset-picker"] });
            if (activeMountIdRef.current !== targetMountId) return;
            setImportedIds((current) => new Set(current).add(targetItemId));
            message.success(result.deduplicated ? `「${item.name}」已在个人资产库中（已去重复用）` : `已将「${item.name}」导入个人资产库`);
        } catch (error) {
            if (activeMountIdRef.current !== targetMountId) return;
            message.error(error instanceof Error ? error.message : "导入个人资产库失败");
        } finally {
            if (activeMountIdRef.current === targetMountId) {
                setImportingIds((current) => {
                    const next = new Set(current);
                    next.delete(targetItemId);
                    return next;
                });
            }
        }
    };

    const renderFolderTree = (parentPath = "", depth = 0): React.ReactNode => {
        if (depth >= 8) return null;
        return folders
            .filter((folder: LocalMountFolder) => (folder.parentPath || "") === parentPath)
            .map((folder: LocalMountFolder) => (
                <span key={folder.path} className="contents">
                    <button
                        type="button"
                        aria-pressed={folderFilter === folder.path}
                        className={cn("assets-filter-item", folderFilter === folder.path && "is-active")}
                        style={{ paddingLeft: `calc(var(--space-3) + ${depth} * var(--space-3))` }}
                        onClick={() => {
                            setFolderFilter(folder.path);
                            setPage(1);
                        }}
                    >
                        <span className="assets-filter-item-label truncate" title={folder.path}>
                            {folder.name}
                        </span>
                        <span className="assets-filter-count">{folder.itemCount}</span>
                    </button>
                    {renderFolderTree(folder.path, depth + 1)}
                </span>
            ));
    };

    const mountNotFound = !mountsQuery.isPending && !activeMount && itemsQuery.isError;

    return (
        <>
            <WorkspacePage grid className="library-page assets-library-page canvas-library-page collection-page">
                <CollectionHeader
                    className="assets-library-hero"
                    title={mountMeta?.name || "本地目录"}
                    search={{
                        value: keyword,
                        placeholder: "搜索文件名",
                        onChange: (value) => {
                            setPage(1);
                            setKeyword(value);
                        },
                    }}
                    actions={
                        <button
                            type="button"
                            className={cn("assets-header-compact-button assets-filter-toggle-button", filtersOpen && "is-active")}
                            aria-label="切换目录树"
                            title="切换目录树"
                            aria-pressed={filtersOpen}
                            onClick={() => setFiltersOpen((open) => !open)}
                        >
                            <SlidersHorizontal className="size-4" />
                        </button>
                    }
                    primaryAction={
                        <button
                            type="button"
                            className="collection-header-create"
                            disabled={rescanning || Boolean(mountMeta?.scanning)}
                            onClick={() => void handleRescan()}
                        >
                            <RefreshCw className={cn("size-4", (rescanning || mountMeta?.scanning) && "animate-spin")} />
                            {mountMeta?.scanning ? "扫描中" : "重新扫描"}
                        </button>
                    }
                    navigationLabel="挂载媒体类型"
                    tabs={MOUNT_KIND_OPTIONS.map((option) => ({
                        ...option,
                        count: option.value === "all" ? allKindsCount : (kindCounts[option.value] ?? 0),
                    }))}
                    value={kindFilter}
                    onChange={(value) => {
                        setKindFilter(value);
                        setPage(1);
                    }}
                    trailing={
                        <label className="assets-sort-control">
                            <Select
                                value={sortOrder}
                                className="w-full sm:w-32"
                                aria-label="排序"
                                options={[
                                    { label: "最近修改", value: "mtime_desc" },
                                    { label: "名称排序", value: "name_asc" },
                                    { label: "文件大小", value: "size_desc" },
                                ]}
                                onChange={(value) => {
                                    setSortOrder(value as LocalMountSort);
                                    setPage(1);
                                }}
                            />
                        </label>
                    }
                />

                <div className="collection-content assets-collection-content">
                    <div className={cn("assets-collection-layout", filtersOpen && "is-filters-open")}>
                        <aside className="assets-collection-filters" aria-label="子目录导航" aria-hidden={!filtersOpen} inert={!filtersOpen}>
                            <div className="assets-collection-filter-scroll">
                                <section className="collection-filter-group assets-folder-filter">
                                    <div className="collection-folder-heading">
                                        <span className="collection-filter-label">目录</span>
                                    </div>
                                    <div className="collection-folder-list">
                                        <button
                                            type="button"
                                            aria-pressed={folderFilter === ""}
                                            className={cn("assets-filter-item", folderFilter === "" && "is-active")}
                                            onClick={() => {
                                                setFolderFilter("");
                                                setPage(1);
                                            }}
                                        >
                                            <span className="assets-filter-item-label">全部目录</span>
                                            <span className="assets-filter-count">{mountMeta?.itemCount ?? allKindsCount}</span>
                                        </button>
                                        {renderFolderTree("", 0)}
                                    </div>
                                </section>
                            </div>
                        </aside>

                        <section className="min-w-0">
                            {mountMeta && !mountMeta.online ? (
                                <div className="local-mount-banner is-offline" role="status">
                                    <div className="local-mount-banner-copy">
                                        <AlertTriangle className="size-4 shrink-0" />
                                        <span>
                                            目录当前离线或未连接（{mountMeta.rootPath}）。当前展示上次扫描缓存，重新连接磁盘或 NAS 后点击「重新扫描」即可恢复预览与入库。
                                        </span>
                                    </div>
                                    <Button size="small" onClick={() => void handleRescan()} loading={rescanning}>
                                        重新检测
                                    </Button>
                                </div>
                            ) : mountMeta?.lastScanError ? (
                                <div className="local-mount-banner is-offline" role="status">
                                    <div className="local-mount-banner-copy">
                                        <AlertTriangle className="size-4 shrink-0" />
                                        <span>上次扫描存在异常：{mountMeta.lastScanError}</span>
                                    </div>
                                </div>
                            ) : null}

                            {mountNotFound ? (
                                <WorkspaceErrorState
                                    compact
                                    title="挂载目录不存在或已移除"
                                    description="请返回个人资产库或重新挂载目录。"
                                    actionLabel="返回个人资产库"
                                    onRetry={onSelectPersonal}
                                />
                            ) : itemsQuery.isError && !items.length ? (
                                <WorkspaceErrorState
                                    compact
                                    title="目录索引读取失败"
                                    description="请检查挂载目录状态后重试。"
                                    actionLabel="重试"
                                    onRetry={() => void itemsQuery.refetch()}
                                />
                            ) : itemsQuery.isPending && !items.length ? (
                                <WorkspaceLoadingState label="正在读取本地目录索引" detail="仅以只读方式读取已索引媒体。" />
                            ) : items.length === 0 ? (
                                <WorkspaceState
                                    icon="assets"
                                    compact
                                    title={mountMeta?.scanning ? "正在扫描目录中的媒体文件…" : keyword || folderFilter || kindFilter !== "all" ? "没有匹配的本地素材" : "该目录暂无可索引的媒体文件"}
                                    description={mountMeta?.scanning ? "完成后将自动刷新列表。" : keyword || folderFilter || kindFilter !== "all" ? "调整搜索词、子目录或类型筛选后再试。" : "支持常见图片、视频与音频格式，已自动跳过隐藏文件与回收站目录。"}
                                />
                            ) : (
                                <>
                                    <CollectionGrid className="library-grid assets-library-grid">
                                        {items.map((item) => {
                                            const importing = importingIds.has(item.itemId);
                                            const imported = importedIds.has(item.itemId);
                                            return (
                                                <AssetLibraryCard key={item.itemId}>
                                                    <div
                                                        role="button"
                                                        tabIndex={0}
                                                        className="cursor-pointer outline-none"
                                                        onClick={() => setPreviewItem(item)}
                                                        onKeyDown={(event) => {
                                                            if (event.key === "Enter" || event.key === " ") {
                                                                event.preventDefault();
                                                                setPreviewItem(item);
                                                            }
                                                        }}
                                                    >
                                                        <AssetLibraryCardMedia>
                                                            <div className="assets-cover local-mount-cover">
                                                                <LocalMountThumbnail mountId={mountId} item={item} width={512} />
                                                                <span className="assets-cover-vignette" aria-hidden="true" />
                                                                <span className="assets-cover-badges" aria-hidden="true">
                                                                    <span className="assets-cover-badge is-kind">{localMountKindLabel(item.kind)}</span>
                                                                </span>
                                                            </div>
                                                        </AssetLibraryCardMedia>
                                                    </div>
                                                    <div className="local-mount-card-body">
                                                        <div className="local-mount-card-meta">
                                                            <strong className="local-mount-card-title" title={item.relPath}>
                                                                {item.name}
                                                            </strong>
                                                            <span className="local-mount-card-sub">
                                                                {formatLocalMountBytes(item.sizeBytes)}
                                                                {item.relDir ? ` · ${item.relDir}` : ""}
                                                            </span>
                                                        </div>
                                                        <button
                                                            type="button"
                                                            className="local-mount-card-import"
                                                            disabled={importing || (mountMeta ? !mountMeta.online : false)}
                                                            aria-label={`导入 ${item.name} 到个人资产库`}
                                                            title={imported ? "已导入个人资产库（点击可去重校验）" : "导入到个人资产库"}
                                                            onClick={() => void handleImportToLibrary(item)}
                                                        >
                                                            {importing ? (
                                                                <LoaderCircle className="size-3.5 animate-spin" />
                                                            ) : imported ? (
                                                                <Check className="size-3.5" />
                                                            ) : (
                                                                <FolderPlus className="size-3.5" />
                                                            )}
                                                        </button>
                                                    </div>
                                                </AssetLibraryCard>
                                            );
                                        })}
                                    </CollectionGrid>
                                    <PaginationBar
                                        current={page}
                                        pageSize={pageSize}
                                        total={total}
                                        pageSizeOptions={[40, 80, 120]}
                                        onChange={(nextPage, nextPageSize) => {
                                            setPage(nextPageSize !== pageSize ? 1 : nextPage);
                                            setPageSize(nextPageSize);
                                        }}
                                    />
                                </>
                            )}
                        </section>
                    </div>
                </div>

                <AssetsSourceRail
                    activeTab="mount"
                    activeMountId={mountId}
                    generationHistoryCount={generationHistoryCount}
                    libraryTotal={libraryTotal}
                    onSelectHistory={onSelectHistory}
                    onSelectPersonal={onSelectPersonal}
                    onSelectMount={onSelectMount}
                    onSelectExternalSource={onSelectExternalSource}
                />
            </WorkspacePage>

            <Drawer
                className="assets-generation-preview-drawer"
                open={Boolean(previewItem)}
                title={previewItem?.name || "素材预览"}
                onClose={() => setPreviewItem(null)}
                size="default"
            >
                {previewItem ? (
                    <div className="generation-history-preview space-y-4">
                        {previewItem.kind === "image" ? (
                            <LocalMountThumbnail
                                mountId={mountId}
                                item={previewItem}
                                width={1024}
                                eager
                                className="generation-history-preview-media"
                            />
                        ) : previewItem.kind === "video" ? (
                            previewStreamLoading ? (
                                <div className="local-mount-preview-audio items-center justify-center py-10 text-xs opacity-70">
                                    <LoaderCircle className="size-5 animate-spin" />
                                    <span>正在建立本地只读视频流…</span>
                                </div>
                            ) : previewStreamError ? (
                                <div className="local-mount-banner is-offline">{previewStreamError}</div>
                            ) : previewStreamUrl ? (
                                <video
                                    key={previewStreamUrl}
                                    controls
                                    preload="metadata"
                                    src={previewStreamUrl}
                                    className="generation-history-preview-media"
                                />
                            ) : null
                        ) : (
                            <div className="local-mount-preview-audio">
                                <div className="flex items-center gap-2 text-sm font-medium">
                                    <Music2 className="size-4" />
                                    <span className="truncate">{previewItem.name}</span>
                                </div>
                                {previewStreamLoading ? (
                                    <span className="text-xs opacity-70">正在加载音频流…</span>
                                ) : previewStreamError ? (
                                    <span className="text-xs opacity-75">{previewStreamError}</span>
                                ) : previewStreamUrl ? (
                                    <audio key={previewStreamUrl} controls preload="metadata" src={previewStreamUrl} className="w-full" />
                                ) : null}
                            </div>
                        )}

                        <span className="local-mount-readonly-pill">
                            <ShieldCheck className="size-3.5" />
                            <span>只读直连 · 源目录零写入</span>
                        </span>

                        <div className="generation-history-preview-meta">
                            <strong>{previewItem.name}</strong>
                            <span>
                                {localMountKindLabel(previewItem.kind)} · {formatLocalMountBytes(previewItem.sizeBytes)} · {previewItem.mimeType}
                            </span>
                            <span className="local-mount-wrap-path">相对路径：{previewItem.relPath}</span>
                            {previewItem.mtimeNs > 0 ? (
                                <span>修改时间：{formatAssetTime(new Date(Math.floor(previewItem.mtimeNs / 1_000_000)).toISOString())}</span>
                            ) : null}
                            {mountMeta ? (
                                <span className="local-mount-wrap-path flex items-center gap-1">
                                    <HardDrive className="size-3 shrink-0" />
                                    <span>{mountMeta.name}</span>
                                </span>
                            ) : null}
                        </div>

                        <div className="local-mount-preview-actions">
                            <Button
                                type="primary"
                                icon={importedIds.has(previewItem.itemId) ? <Check className="size-4" /> : <FolderPlus className="size-4" />}
                                loading={importingIds.has(previewItem.itemId)}
                                disabled={mountMeta ? !mountMeta.online : false}
                                onClick={() => void handleImportToLibrary(previewItem)}
                            >
                                {importedIds.has(previewItem.itemId) ? "已导入个人资产库" : "导入到个人资产库"}
                            </Button>
                        </div>
                    </div>
                ) : null}
            </Drawer>
        </>
    );
}
