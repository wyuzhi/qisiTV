import { useCallback, useEffect, useMemo, useState } from "react";

import type { AssetLibraryPickerFolder, AssetLibraryPickerItem } from "@/components/assets/asset-library-picker-modal";
import type {
    AssetSourceProvider,
    ExternalAssetFolder,
    ExternalAssetItem,
    ExternalAssetPickerReference,
    PluginAssetSourceContribution,
} from "@/lib/plugins/plugin-types";
import { usePluginSlot, type SlotContributionEntry } from "@/lib/plugins/slot-registry";
import {
    externalAssetCanonicalId,
    externalAssetRefKey,
    normalizeProviderExternalAssetRef,
    stripExternalAssetPrefix,
    type ProviderExternalAssetSnapshot,
} from "@/lib/provider-external-assets";
import type { Asset } from "@/stores/use-asset-store";

export { externalAssetCanonicalId, externalAssetRefKey, stripExternalAssetPrefix };

export type ExternalAssetSourceSummary = {
    id: string;
    pluginId: string;
    name: string;
    description?: string;
    count: number;
    error?: string;
    canUpload: boolean;
};

export type ExternalAssetSourceState = {
    sources: ExternalAssetSourceSummary[];
    items: AssetLibraryPickerItem[];
    folders: AssetLibraryPickerFolder[];
    categoryLabels: Record<string, string>;
    loading: boolean;
    error: string;
    refresh: () => void;
    importExternalAsset: (reference: ExternalAssetPickerReference, signal?: AbortSignal) => Promise<Asset>;
    uploadExternalFiles: (files: FileList | File[], folderId?: string, sourceId?: string, signal?: AbortSignal) => Promise<AssetLibraryPickerItem[]>;
};

type LoadedPluginAssetSource = {
    sourceId: string;
    entry: SlotContributionEntry<"assets.source">;
    folders: ExternalAssetFolder[];
    items: ExternalAssetItem[];
    error?: string;
};

const SOURCE_FETCH_TIMEOUT_MS = 10_000;
const EMPTY_SOURCES: ExternalAssetSourceSummary[] = [];
const EMPTY_ITEMS: AssetLibraryPickerItem[] = [];
const EMPTY_FOLDERS: AssetLibraryPickerFolder[] = [];
const EMPTY_LABELS: Record<string, string> = {};
const NOOP = () => {};

const externalAssetSnapshots = new Map<string, ProviderExternalAssetSnapshot>();

export function scopedExternalAssetSourceId(pluginId: string, rawSourceId: string): string {
    const cleanPlugin = pluginId.trim();
    const cleanId = rawSourceId.trim() || "default";
    if (!cleanPlugin || cleanId === cleanPlugin || cleanId.startsWith(`${cleanPlugin}:`)) return cleanId;
    return `${cleanPlugin}:${cleanId}`;
}

export function externalAssetFolderId(sourceId: string, folderId: string): string {
    return `external-folder:${encodeURIComponent(sourceId)}:${folderId}`;
}

export function parseExternalAssetFolderId(prefixedId: string): { sourceId: string; folderId: string } | null {
    if (!prefixedId.startsWith("external-folder:")) return null;
    const rest = prefixedId.slice("external-folder:".length);
    const sep = rest.indexOf(":");
    if (sep <= 0 || sep >= rest.length - 1) return null;
    try {
        return { sourceId: decodeURIComponent(rest.slice(0, sep)), folderId: rest.slice(sep + 1) };
    } catch {
        return { sourceId: rest.slice(0, sep), folderId: rest.slice(sep + 1) };
    }
}

export function rememberExternalAssetSnapshot(snapshot: ProviderExternalAssetSnapshot): void {
    const key = stripExternalAssetPrefix(snapshot.id);
    externalAssetSnapshots.set(key, { ...snapshot, id: key });
}

export function getExternalAssetSnapshot(id: string): ProviderExternalAssetSnapshot | undefined {
    return externalAssetSnapshots.get(stripExternalAssetPrefix(id));
}

export function clearExternalAssetSnapshots(): void {
    externalAssetSnapshots.clear();
}

function isPickerMediaKind(kind: ExternalAssetItem["kind"]): kind is "image" | "video" | "audio" {
    return kind === "image" || kind === "video" || kind === "audio";
}

function resolveSourceName(contribution: PluginAssetSourceContribution): string {
    return (contribution.name || contribution.label || contribution.id || "外部素材库").trim();
}

function resolveSourceProvider(contribution: PluginAssetSourceContribution): AssetSourceProvider | undefined {
    if (contribution.provider) return contribution.provider;
    if (typeof contribution.list === "function" || typeof contribution.listFolders === "function") {
        return {
            listFolders: contribution.listFolders,
            list: contribution.list || (async () => []),
            importAsset: contribution.importAsset,
            uploadFile: contribution.uploadFile,
        };
    }
    return undefined;
}

function normalizeSourceItem(contribution: PluginAssetSourceContribution, sourceId: string, item: ExternalAssetItem): ExternalAssetItem {
    const providerAsset = normalizeProviderExternalAssetRef(item.providerAsset, {
        sourceId,
        sourceName: resolveSourceName(contribution),
        protocols: contribution.protocols,
    });
    return providerAsset ? { ...item, providerAsset } : item;
}

export function toExternalPickerItem(
    contribution: PluginAssetSourceContribution,
    rawItem: ExternalAssetItem,
    sourceId = contribution.id,
): AssetLibraryPickerItem {
    const sourceName = resolveSourceName(contribution);
    const item = normalizeSourceItem(contribution, sourceId, rawItem);
    const id = externalAssetCanonicalId(sourceId, item.id);
    const mediaKind = isPickerMediaKind(item.kind) ? item.kind : "image";
    const previewUrl = item.thumbnailUrl || item.fileUrl || undefined;
    return {
        id,
        title: item.title,
        category: `external:${sourceId}`,
        kindLabel: item.kind === "video" ? "视频" : item.kind === "audio" ? "音频" : "图片",
        mediaKind,
        imageUrl: previewUrl,
        description: item.providerAsset?.uri || item.description,
        searchText: [sourceName, ...(item.tags || []), item.providerAsset?.uri || "", item.description || ""].filter(Boolean).join(" "),
        folderId: item.folderId ? externalAssetFolderId(sourceId, item.folderId) : undefined,
        external: {
            sourceId,
            sourceName,
            item,
        },
    };
}

async function rejectExternalAssetImport(_reference: ExternalAssetPickerReference, _signal?: AbortSignal): Promise<Asset> {
    throw new Error("本地工作区仅支持本地素材");
}

async function rejectExternalAssetUpload(_files: FileList | File[], _folderId?: string, _sourceId?: string, _signal?: AbortSignal): Promise<AssetLibraryPickerItem[]> {
    throw new Error("本地工作区仅支持本地素材");
}

export function createLocalExternalAssetSourceState(): ExternalAssetSourceState {
    return {
        sources: EMPTY_SOURCES,
        items: EMPTY_ITEMS,
        folders: EMPTY_FOLDERS,
        categoryLabels: EMPTY_LABELS,
        loading: false,
        error: "",
        refresh: NOOP,
        importExternalAsset: rejectExternalAssetImport,
        uploadExternalFiles: rejectExternalAssetUpload,
    };
}

/**
 * 读取已启用插件通过 `host.contribute("assets.source", ...)` 注册的通用外部素材源。
 * 没有任何插件注册时零请求、零界面负担；有插件注册时按需并行拉取目录与素材并做单源错误隔离。
 */
export function useExternalAssetSources(open: boolean): ExternalAssetSourceState {
    const entries = usePluginSlot("assets.source");
    const [loadedSources, setLoadedSources] = useState<LoadedPluginAssetSource[]>([]);
    const [loading, setLoading] = useState(false);
    const [refreshNonce, setRefreshNonce] = useState(0);

    const refresh = useCallback(() => {
        setRefreshNonce((value) => value + 1);
    }, []);

    useEffect(() => {
        const controller = new AbortController();
        if (!open || !entries.length) {
            if (!entries.length) setLoadedSources([]);
            setLoading(false);
            return () => controller.abort();
        }

        setLoading(true);
        void Promise.all(
            entries.map(async (entry): Promise<LoadedPluginAssetSource> => {
                const sourceId = scopedExternalAssetSourceId(entry.pluginId, entry.payload.id);
                const name = resolveSourceName(entry.payload);
                const provider = resolveSourceProvider(entry.payload);
                if (!provider) {
                    return { sourceId, entry, folders: [], items: [] };
                }
                const sourceController = new AbortController();
                let timedOut = false;
                const onParentAbort = () => sourceController.abort();
                controller.signal.addEventListener("abort", onParentAbort, { once: true });
                const timer = setTimeout(() => {
                    timedOut = true;
                    sourceController.abort();
                }, SOURCE_FETCH_TIMEOUT_MS);
                try {
                    const [folders, items] = await Promise.all([
                        provider.listFolders ? provider.listFolders(sourceController.signal) : Promise.resolve([]),
                        provider.list ? provider.list({ limit: 200, offset: 0, signal: sourceController.signal }) : Promise.resolve([]),
                    ]);
                    return {
                        sourceId,
                        entry,
                        folders: Array.isArray(folders) ? folders : [],
                        items: Array.isArray(items) ? items : [],
                    };
                } catch (reason) {
                    const detail = timedOut
                        ? "读取超时"
                        : reason instanceof Error
                          ? reason.message
                          : "读取失败";
                    return {
                        sourceId,
                        entry,
                        folders: [],
                        items: [],
                        error: `${name}：${detail}`,
                    };
                } finally {
                    clearTimeout(timer);
                    controller.signal.removeEventListener("abort", onParentAbort);
                }
            }),
        ).then((results) => {
            if (controller.signal.aborted) return;
            setLoadedSources(results);
        }).finally(() => {
            if (!controller.signal.aborted) setLoading(false);
        });

        return () => controller.abort();
    }, [entries, open, refreshNonce]);

    const loadedBySourceId = useMemo(
        () => new Map(loadedSources.map((loaded) => [loaded.sourceId, loaded])),
        [loadedSources],
    );

    const sources = useMemo<ExternalAssetSourceSummary[]>(() => {
        if (!entries.length) return EMPTY_SOURCES;
        return entries.map((entry) => {
            const sourceId = scopedExternalAssetSourceId(entry.pluginId, entry.payload.id);
            const loaded = loadedBySourceId.get(sourceId);
            const mediaCount = (loaded?.items || []).filter((item) => isPickerMediaKind(item.kind)).length;
            const provider = resolveSourceProvider(entry.payload);
            return {
                id: sourceId,
                pluginId: entry.pluginId,
                name: resolveSourceName(entry.payload),
                description: entry.payload.description,
                count: mediaCount,
                error: loaded?.error,
                canUpload: Boolean(provider?.uploadFile),
            };
        });
    }, [entries, loadedBySourceId]);

    const items = useMemo<AssetLibraryPickerItem[]>(() => {
        if (!loadedSources.length) return EMPTY_ITEMS;
        return loadedSources.flatMap(({ sourceId, entry, items: sourceItems }) =>
            sourceItems
                .filter((item) => isPickerMediaKind(item.kind))
                .map((item) => toExternalPickerItem(entry.payload, item, sourceId)),
        );
    }, [loadedSources]);

    useEffect(() => {
        for (const item of items) {
            if (!item.external) continue;
            const kind = item.external.item.kind;
            if (!isPickerMediaKind(kind)) continue;
            rememberExternalAssetSnapshot({
                id: externalAssetRefKey(item.external.sourceId, item.external.item.id),
                title: item.title,
                kind,
                previewUrl: item.imageUrl,
                fileUrl: item.external.item.fileUrl,
                mimeType: item.external.item.mimeType,
                width: item.external.item.width,
                height: item.external.item.height,
                bytes: item.external.item.bytes,
                providerAsset: item.external.item.providerAsset,
            });
        }
    }, [items]);

    const folders = useMemo<AssetLibraryPickerFolder[]>(() => {
        if (!loadedSources.length) return EMPTY_FOLDERS;
        return loadedSources.flatMap(({ sourceId, folders: sourceFolders }) =>
            sourceFolders.map((folder) => ({
                id: externalAssetFolderId(sourceId, folder.id),
                parentId: folder.parentId ? externalAssetFolderId(sourceId, folder.parentId) : undefined,
                name: folder.name,
            })),
        );
    }, [loadedSources]);

    const categoryLabels = useMemo<Record<string, string>>(() => {
        if (!entries.length) return EMPTY_LABELS;
        return Object.fromEntries(entries.map((entry) => [
            `external:${scopedExternalAssetSourceId(entry.pluginId, entry.payload.id)}`,
            resolveSourceName(entry.payload),
        ]));
    }, [entries]);

    const error = useMemo(
        () => loadedSources.map((item) => item.error).filter(Boolean).join("；"),
        [loadedSources],
    );

    const importExternalAsset = useCallback(
        async (reference: ExternalAssetPickerReference, signal?: AbortSignal): Promise<Asset> => {
            const entry = entries.find((item) => scopedExternalAssetSourceId(item.pluginId, item.payload.id) === reference.sourceId || item.payload.id === reference.sourceId);
            const provider = entry ? resolveSourceProvider(entry.payload) : undefined;
            if (!provider?.importAsset) {
                throw new Error(`${reference.sourceName || "该外部素材源"}暂不支持导入到本地资产库`);
            }
            return provider.importAsset(reference.item, signal);
        },
        [entries],
    );

    const uploadExternalFiles = useCallback(
        async (files: FileList | File[], folderId?: string, sourceId?: string, signal?: AbortSignal): Promise<AssetLibraryPickerItem[]> => {
            const parsedFolder = folderId ? parseExternalAssetFolderId(folderId) : null;
            const targetSourceId = parsedFolder?.sourceId || sourceId;
            const entry = targetSourceId
                ? entries.find((item) => scopedExternalAssetSourceId(item.pluginId, item.payload.id) === targetSourceId || item.payload.id === targetSourceId)
                : entries.find((item) => Boolean(resolveSourceProvider(item.payload)?.uploadFile));
            const provider = entry ? resolveSourceProvider(entry.payload) : undefined;
            if (!entry || !provider?.uploadFile) {
                throw new Error("当前外部素材源仅支持浏览和选用，不支持写入上传");
            }
            const resolvedSourceId = scopedExternalAssetSourceId(entry.pluginId, entry.payload.id);
            const uploaded: ExternalAssetItem[] = [];
            for (const file of Array.from(files)) {
                uploaded.push(await provider.uploadFile(file, parsedFolder?.folderId, signal));
            }
            const nextItems = uploaded
                .filter((item) => isPickerMediaKind(item.kind))
                .map((item) => toExternalPickerItem(entry.payload, item, resolvedSourceId));
            setLoadedSources((current) =>
                current.map((loaded) =>
                    loaded.sourceId === resolvedSourceId
                        ? { ...loaded, items: [...uploaded, ...loaded.items] }
                        : loaded,
                ),
            );
            return nextItems;
        },
        [entries],
    );

    return useMemo(
        () => ({
            sources,
            items,
            folders,
            categoryLabels,
            loading,
            error,
            refresh,
            importExternalAsset,
            uploadExternalFiles,
        }),
        [categoryLabels, error, folders, importExternalAsset, items, loading, refresh, sources, uploadExternalFiles],
    );
}
