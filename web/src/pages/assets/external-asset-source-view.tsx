import { useEffect, useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { App, Button, Drawer } from "antd";
import { Check, Film, FolderPlus, LibraryBig, LoaderCircle, Music2, RefreshCw, SlidersHorizontal } from "lucide-react";

import { AssetLibraryCard, AssetLibraryCardMedia } from "@/components/assets/asset-library-card";
import type { AssetLibraryPickerItem } from "@/components/assets/asset-library-picker-modal";
import { assetLibraryQueryKey, assetPickerQueryKey } from "@/components/assets/asset-view-session";
import { CollectionHeader } from "@/components/layout/collection-header";
import { CollectionGrid, WorkspacePage } from "@/components/layout/workspace-page";
import { WorkspaceErrorState, WorkspaceLoadingState, WorkspaceState } from "@/components/layout/workspace-state";
import {
    parseExternalAssetFolderId,
    useExternalAssetSources,
} from "@/hooks/use-external-asset-sources";
import { cn } from "@/lib/utils";
import { AssetsSourceRail } from "./assets-source-rail";
import "@/styles/assets-reference-baseline.css";
import "@/styles/local-mounts.css";

type ExternalAssetSourceViewProps = {
    sourceId: string;
    generationHistoryCount: number;
    libraryTotal: number;
    onSelectHistory: () => void;
    onSelectPersonal: () => void;
    onSelectMount: (mountId: string) => void;
    onSelectExternalSource: (sourceId: string) => void;
};

type ExternalKindFilter = "all" | "image" | "video" | "audio";

const EXTERNAL_KIND_OPTIONS: Array<{ value: ExternalKindFilter; label: string }> = [
    { value: "all", label: "全部" },
    { value: "image", label: "图片" },
    { value: "video", label: "视频" },
    { value: "audio", label: "音频" },
];

export function ExternalAssetSourceView({
    sourceId,
    generationHistoryCount,
    libraryTotal,
    onSelectHistory,
    onSelectPersonal,
    onSelectMount,
    onSelectExternalSource,
}: ExternalAssetSourceViewProps) {
    const { message } = App.useApp();
    const queryClient = useQueryClient();
    const external = useExternalAssetSources(true);

    const [keyword, setKeyword] = useState("");
    const [kindFilter, setKindFilter] = useState<ExternalKindFilter>("all");
    const [folderFilter, setFolderFilter] = useState("");
    const [filtersOpen, setFiltersOpen] = useState(true);
    const [previewItem, setPreviewItem] = useState<AssetLibraryPickerItem | null>(null);
    const [importingIds, setImportingIds] = useState<Set<string>>(new Set());
    const [importedIds, setImportedIds] = useState<Set<string>>(new Set());

    useEffect(() => {
        setKeyword("");
        setKindFilter("all");
        setFolderFilter("");
        setPreviewItem(null);
        setImportingIds(new Set());
        setImportedIds(new Set());
    }, [sourceId]);

    const activeSource = useMemo(
        () => external.sources.find((entry) => entry.id === sourceId) ?? null,
        [external.sources, sourceId],
    );

    const sourceItems = useMemo(
        () => external.items.filter((item) => item.external?.sourceId === sourceId),
        [external.items, sourceId],
    );

    const sourceFolders = useMemo(
        () => external.folders.filter((folder) => parseExternalAssetFolderId(folder.id)?.sourceId === sourceId),
        [external.folders, sourceId],
    );

    const kindCounts = useMemo(() => {
        const counts: Record<ExternalKindFilter, number> = { all: sourceItems.length, image: 0, video: 0, audio: 0 };
        for (const item of sourceItems) {
            if (item.mediaKind === "image" || item.mediaKind === "video" || item.mediaKind === "audio") {
                counts[item.mediaKind] += 1;
            }
        }
        return counts;
    }, [sourceItems]);

    const filteredItems = useMemo(() => {
        const query = keyword.trim().toLowerCase();
        return sourceItems.filter((item) => {
            if (kindFilter !== "all" && item.mediaKind !== kindFilter) return false;
            if (folderFilter && item.folderId !== folderFilter) return false;
            if (!query) return true;
            return `${item.title} ${item.description || ""} ${item.searchText || ""}`.toLowerCase().includes(query);
        });
    }, [folderFilter, keyword, kindFilter, sourceItems]);

    const handleImport = async (item: AssetLibraryPickerItem) => {
        if (!item.external || importingIds.has(item.id)) return;
        setImportingIds((current) => new Set(current).add(item.id));
        try {
            await external.importExternalAsset(item.external);
            setImportedIds((current) => new Set(current).add(item.id));
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: assetLibraryQueryKey() }),
                queryClient.invalidateQueries({ queryKey: assetPickerQueryKey() }),
            ]);
            message.success(`已导入「${item.title}」到个人资产库`);
        } catch (reason) {
            message.error(reason instanceof Error ? reason.message : "导入失败，请稍后重试");
        } finally {
            setImportingIds((current) => {
                const next = new Set(current);
                next.delete(item.id);
                return next;
            });
        }
    };

    return (
        <>
            <WorkspacePage grid className="library-page assets-library-page canvas-library-page collection-page">
                <CollectionHeader
                    className="assets-library-hero"
                    title={activeSource?.name || "外部素材库"}
                    search={{ value: keyword, placeholder: "搜索外部素材", onChange: setKeyword }}
                    actions={
                        <>
                            {sourceFolders.length > 0 ? (
                                <button
                                    type="button"
                                    className={cn("assets-header-compact-button assets-filter-toggle-button", filtersOpen && "is-active")}
                                    aria-label="筛选目录"
                                    title="筛选目录"
                                    aria-pressed={filtersOpen}
                                    onClick={() => setFiltersOpen((open) => !open)}
                                >
                                    <SlidersHorizontal className="size-4" />
                                </button>
                            ) : null}
                            <button
                                type="button"
                                className="assets-header-compact-button"
                                aria-label="刷新素材源"
                                title="刷新素材源"
                                disabled={external.loading}
                                onClick={external.refresh}
                            >
                                <RefreshCw className={cn("size-4", external.loading && "animate-spin")} />
                            </button>
                        </>
                    }
                    navigationLabel="外部素材类型"
                    tabs={EXTERNAL_KIND_OPTIONS.map((option) => ({ ...option, count: kindCounts[option.value] }))}
                    value={kindFilter}
                    onChange={setKindFilter}
                />

                <div className="collection-content assets-collection-content">
                    <div className={cn("assets-collection-layout", sourceFolders.length > 0 && filtersOpen && "is-filters-open")}>
                        {sourceFolders.length > 0 ? (
                            <aside className="assets-collection-filters" aria-label="外部素材目录" aria-hidden={!filtersOpen} inert={!filtersOpen}>
                                <div className="assets-collection-filter-scroll">
                                    <section className="collection-filter-group assets-folder-filter">
                                        <div className="collection-folder-heading">
                                            <span className="collection-filter-label">目录</span>
                                        </div>
                                        <div className="collection-folder-list">
                                            <button
                                                type="button"
                                                aria-pressed={!folderFilter}
                                                className={cn("assets-filter-item", !folderFilter && "is-active")}
                                                onClick={() => setFolderFilter("")}
                                            >
                                                <span className="assets-filter-item-label">全部</span>
                                                <span className="assets-filter-count">{sourceItems.length}</span>
                                            </button>
                                            {sourceFolders.map((folder) => {
                                                const count = sourceItems.filter((item) => item.folderId === folder.id).length;
                                                return (
                                                    <button
                                                        key={folder.id}
                                                        type="button"
                                                        aria-pressed={folderFilter === folder.id}
                                                        className={cn("assets-filter-item", folderFilter === folder.id && "is-active")}
                                                        onClick={() => setFolderFilter(folder.id)}
                                                    >
                                                        <span className="assets-filter-item-label truncate">{folder.name}</span>
                                                        <span className="assets-filter-count">{count}</span>
                                                    </button>
                                                );
                                            })}
                                        </div>
                                    </section>
                                </div>
                            </aside>
                        ) : null}

                        <section className="min-w-0">
                            {!activeSource ? (
                                <WorkspaceState
                                    icon="assets"
                                    compact
                                    title="该外部素材源当前不可用"
                                    description="请确认对应插件已启用，或前往插件中心重新连接。"
                                />
                            ) : activeSource.error ? (
                                <WorkspaceErrorState
                                    compact
                                    title="外部素材读取失败"
                                    description={activeSource.error}
                                    actionLabel="重新读取"
                                    onRetry={external.refresh}
                                />
                            ) : external.loading && sourceItems.length === 0 ? (
                                <WorkspaceLoadingState label={`正在读取「${activeSource.name}」`} detail="从已启用的外部素材插件拉取列表。" />
                            ) : filteredItems.length === 0 ? (
                                <WorkspaceState
                                    icon="assets"
                                    compact
                                    title={sourceItems.length ? "没有匹配的素材" : "当前素材源暂无条目"}
                                    description={sourceItems.length ? "调整关键词、类型或目录后再试。" : "请确认插件配置与外部素材库连接状态。"}
                                />
                            ) : (
                                <CollectionGrid className="library-grid assets-library-grid">
                                    {filteredItems.map((item) => {
                                        const importing = importingIds.has(item.id);
                                        const imported = importedIds.has(item.id);
                                        return (
                                            <AssetLibraryCard key={item.id}>
                                                <div
                                                    role="button"
                                                    tabIndex={0}
                                                    className="local-mount-cover cursor-pointer"
                                                    onClick={() => setPreviewItem(item)}
                                                    onKeyDown={(event) => {
                                                        if (event.key === "Enter" || event.key === " ") {
                                                            event.preventDefault();
                                                            setPreviewItem(item);
                                                        }
                                                    }}
                                                >
                                                    <AssetLibraryCardMedia>
                                                        {item.mediaKind === "audio" || (item.mediaKind === "video" && !item.external?.item.thumbnailUrl) || !item.imageUrl ? (
                                                            <div className="assets-cover-fallback">
                                                                {item.mediaKind === "audio" ? (
                                                                    <Music2 className="size-6" />
                                                                ) : item.mediaKind === "video" ? (
                                                                    <Film className="size-6" />
                                                                ) : (
                                                                    <LibraryBig className="size-6" />
                                                                )}
                                                            </div>
                                                        ) : (
                                                            <img src={item.mediaKind === "video" ? item.external?.item.thumbnailUrl : item.imageUrl} alt={item.title} loading="lazy" className="h-full w-full object-cover" />
                                                        )}
                                                    </AssetLibraryCardMedia>
                                                </div>
                                                <div className="local-mount-card-body">
                                                    <div className="local-mount-card-meta">
                                                        <strong className="local-mount-card-title" title={item.title}>
                                                            {item.title}
                                                        </strong>
                                                        <span className="local-mount-card-sub">{item.kindLabel}</span>
                                                    </div>
                                                    <button
                                                        type="button"
                                                        className="local-mount-card-import"
                                                        disabled={importing}
                                                        aria-label={`导入 ${item.title} 到个人资产库`}
                                                        title={imported ? "已导入个人资产库" : "导入到个人资产库"}
                                                        onClick={() => void handleImport(item)}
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
                            )}
                        </section>
                    </div>
                </div>

                <AssetsSourceRail
                    activeTab="external"
                    activeExternalSourceId={sourceId}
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
                title={previewItem?.title || "外部素材预览"}
                onClose={() => setPreviewItem(null)}
                size="default"
            >
                {previewItem ? (
                    <div className="generation-history-preview space-y-4">
                        {previewItem.mediaKind === "video" && (previewItem.external?.item.fileUrl || previewItem.imageUrl) ? (
                            <video
                                controls
                                preload="metadata"
                                src={previewItem.external?.item.fileUrl || previewItem.imageUrl}
                                className="generation-history-preview-media"
                            />
                        ) : previewItem.mediaKind === "audio" && (previewItem.external?.item.fileUrl || previewItem.imageUrl) ? (
                            <audio controls preload="metadata" src={previewItem.external?.item.fileUrl || previewItem.imageUrl} className="w-full" />
                        ) : previewItem.imageUrl ? (
                            <img src={previewItem.imageUrl} alt={previewItem.title} className="generation-history-preview-media" />
                        ) : null}

                        <div className="generation-history-preview-meta">
                            <strong>{previewItem.title}</strong>
                            <span>{previewItem.kindLabel} · {activeSource?.name || "外部素材库"}</span>
                            {previewItem.description ? <span>{previewItem.description}</span> : null}
                        </div>

                        <div className="local-mount-preview-actions">
                            <Button
                                type="primary"
                                icon={importedIds.has(previewItem.id) ? <Check className="size-4" /> : <FolderPlus className="size-4" />}
                                loading={importingIds.has(previewItem.id)}
                                onClick={() => void handleImport(previewItem)}
                            >
                                {importedIds.has(previewItem.id) ? "已导入个人资产库" : "导入到个人资产库"}
                            </Button>
                        </div>
                    </div>
                ) : null}
            </Drawer>
        </>
    );
}
