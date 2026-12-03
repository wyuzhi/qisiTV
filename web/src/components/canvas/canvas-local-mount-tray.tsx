import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { message } from "antd";
import { motion } from "motion/react";
import { AlertTriangle, ChevronLeft, ChevronRight, FolderOpen, HardDrive, ImageIcon, LoaderCircle, Music2, Plus, RefreshCw, Video } from "lucide-react";

import { LocalMountThumbnail } from "@/components/assets/local-mount-thumbnail";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { aceternityMotion } from "@/lib/aceternity-motion";
import type { InsertAssetPayload } from "@/lib/canvas/asset-insert-payload";
import { canvasThemes } from "@/lib/canvas-theme";
import { cn } from "@/lib/utils";
import {
    formatLocalMountBytes,
    listLocalMountFolders,
    listLocalMountItems,
    localMountFoldersQueryKey,
    localMountItemsQueryKey,
    materializeLocalMountItem,
    materializedLocalMountToAsset,
    materializedLocalMountToInsertPayload,
    type LocalMountItem,
    type LocalMountView,
} from "@/services/api/local-mounts";
import type { Asset } from "@/stores/use-asset-store";

type CanvasTheme = (typeof canvasThemes)[keyof typeof canvasThemes];
type TrayAsset = Extract<Asset, { kind: "image" | "video" | "audio" | "text" }>;

const TRAY_MOUNT_PAGE_SIZE = 24;

export function CanvasLocalMountTray({
    open,
    mounts,
    keyword,
    theme,
    motionEnabled,
    onInsertAsset,
    onInsertExternalAsset,
}: {
    open: boolean;
    mounts: LocalMountView[];
    keyword: string;
    theme: CanvasTheme;
    motionEnabled: boolean;
    onInsertAsset: (asset: TrayAsset) => void;
    onInsertExternalAsset?: (payload: InsertAssetPayload) => void;
}) {
    const [selectedMountId, setSelectedMountId] = useState<string>("");
    const [selectedFolder, setSelectedFolder] = useState<string>("");
    const [page, setPage] = useState(1);
    const [insertingItemId, setInsertingItemId] = useState<string | null>(null);
    const debouncedKeyword = useDebouncedValue(keyword.trim(), 250);

    const activeMount = useMemo(
        () => mounts.find((entry) => entry.id === selectedMountId) || mounts[0],
        [mounts, selectedMountId],
    );

    useEffect(() => {
        if (!activeMount) return;
        setSelectedMountId((current) =>
            mounts.some((entry) => entry.id === current) ? current : activeMount.id,
        );
    }, [activeMount, mounts]);

    useEffect(() => {
        setPage(1);
    }, [activeMount?.id, selectedFolder, debouncedKeyword]);

    const mountId = activeMount?.id || "";
    const foldersQuery = useQuery({
        queryKey: localMountFoldersQueryKey(mountId),
        queryFn: ({ signal }) => listLocalMountFolders(mountId, signal),
        enabled: open && Boolean(mountId),
        staleTime: 15_000,
        retry: false,
    });

    const folders = foldersQuery.data?.folders ?? [];
    useEffect(() => {
        if (!selectedFolder) return;
        if (!folders.some((folder) => folder.path === selectedFolder)) {
            setSelectedFolder("");
        }
    }, [folders, selectedFolder]);

    const itemsParams = useMemo(
        () => ({
            page,
            pageSize: TRAY_MOUNT_PAGE_SIZE,
            folder: selectedFolder || undefined,
            query: debouncedKeyword || undefined,
            sort: "mtime_desc" as const,
        }),
        [debouncedKeyword, page, selectedFolder],
    );

    const itemsQuery = useQuery({
        queryKey: localMountItemsQueryKey(mountId, itemsParams),
        queryFn: ({ signal }) => listLocalMountItems(mountId, itemsParams, signal),
        enabled: open && Boolean(mountId),
        placeholderData: (previousData, previousQuery) =>
            previousQuery?.queryKey?.[1] === mountId ? previousData : undefined,
        retry: false,
    });

    const items = (itemsQuery.data?.items ?? []).filter((item) => item.mountId === mountId);
    const total = itemsQuery.data?.total ?? 0;
    const totalPages = Math.max(1, Math.ceil(total / TRAY_MOUNT_PAGE_SIZE));
    const mountMeta = useMemo(() => {
        if (!activeMount) return undefined;
        return {
            ...activeMount,
            online: itemsQuery.data?.online ?? foldersQuery.data?.online ?? activeMount.online,
            scanning: Boolean(activeMount.scanning || itemsQuery.data?.scanning || foldersQuery.data?.scanning),
        };
    }, [activeMount, foldersQuery.data?.online, foldersQuery.data?.scanning, itemsQuery.data?.online, itemsQuery.data?.scanning]);

    const handleInsertItem = async (item: LocalMountItem) => {
        if (!mountId || insertingItemId) return;
        if (mountMeta && !mountMeta.online) {
            message.warning("该目录当前离线，请重新连接后再插入画布");
            return;
        }
        setInsertingItemId(item.itemId);
        try {
            const materialized = await materializeLocalMountItem(mountId, item.itemId);
            if (onInsertExternalAsset) {
                onInsertExternalAsset(materializedLocalMountToInsertPayload(materialized));
            } else {
                onInsertAsset(materializedLocalMountToAsset(materialized));
            }
        } catch (error) {
            message.error(error instanceof Error ? error.message : "读取本地目录素材失败");
        } finally {
            setInsertingItemId(null);
        }
    };

    if (!activeMount) {
        return null;
    }

    return (
        <div className="flex min-h-0 flex-1 flex-col">
            <div className="mt-2 space-y-1.5">
                <div className="thin-scrollbar flex gap-1 overflow-x-auto pb-0.5">
                    {mounts.map((mount) => (
                        <button
                            key={mount.id}
                            type="button"
                            aria-pressed={activeMount.id === mount.id}
                            title={`${mount.name}（${mount.online ? "在线" : "离线"}）`}
                            className={cn(
                                "inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[var(--fs-label)] font-medium transition-colors",
                                activeMount.id === mount.id ? "" : "opacity-60 hover:opacity-90",
                            )}
                            style={{
                                background: activeMount.id === mount.id ? theme.node.panel : theme.spatial.surface,
                                color: theme.node.text,
                            }}
                            onClick={() => {
                                setSelectedMountId(mount.id);
                                setSelectedFolder("");
                            }}
                        >
                            <HardDrive className="size-3 shrink-0 opacity-75" />
                            <span>{mount.name}</span>
                            {!mount.online ? <span className="opacity-60">· 离线</span> : null}
                        </button>
                    ))}
                </div>
                {folders.length > 0 ? (
                    <div className="thin-scrollbar flex gap-1 overflow-x-auto pb-0.5">
                        <button
                            type="button"
                            aria-pressed={selectedFolder === ""}
                            className={cn(
                                "shrink-0 rounded-md px-2 py-0.5 text-[var(--fs-label)] transition-colors",
                                selectedFolder === "" ? "font-semibold" : "opacity-60 hover:opacity-90",
                            )}
                            style={{
                                background: selectedFolder === "" ? theme.accent.primarySoft : theme.spatial.surface,
                                color: theme.node.text,
                            }}
                            onClick={() => setSelectedFolder("")}
                        >
                            全部
                        </button>
                        {folders.map((folder) => (
                            <button
                                key={folder.path}
                                type="button"
                                aria-pressed={selectedFolder === folder.path}
                                title={folder.path}
                                className={cn(
                                    "shrink-0 rounded-md px-2 py-0.5 text-[var(--fs-label)] transition-colors",
                                    selectedFolder === folder.path ? "font-semibold" : "opacity-60 hover:opacity-90",
                                )}
                                style={{
                                    background: selectedFolder === folder.path ? theme.accent.primarySoft : theme.spatial.surface,
                                    color: theme.node.text,
                                }}
                                onClick={() => setSelectedFolder(folder.path)}
                            >
                                {folder.name}
                            </button>
                        ))}
                    </div>
                ) : null}
            </div>

            <div className="thin-scrollbar mt-2.5 min-h-0 flex-1 overflow-x-hidden overflow-y-auto pr-1">
                {itemsQuery.isError && !items.length ? (
                    <div
                        role="alert"
                        className="grid h-full min-h-[200px] place-items-center rounded-[var(--dock-radius)] px-3 text-center"
                        style={{ background: theme.spatial.surface, color: theme.node.muted }}
                    >
                        <div className="space-y-2">
                            <AlertTriangle className="mx-auto size-5 opacity-75" />
                            <p className="text-xs">本地目录索引读取失败</p>
                            <button
                                type="button"
                                className="inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium"
                                style={{ background: theme.node.panel, color: theme.node.text }}
                                onClick={() => void itemsQuery.refetch()}
                            >
                                <RefreshCw className="size-3" />
                                <span>重试</span>
                            </button>
                        </div>
                    </div>
                ) : itemsQuery.isPending && !items.length ? (
                    <div
                        className="grid h-full min-h-[200px] place-items-center rounded-[var(--dock-radius)] text-center"
                        style={{ background: theme.spatial.surface, color: theme.node.muted }}
                    >
                        <span>
                            <LoaderCircle className="mx-auto size-5 animate-spin opacity-60" />
                            <span className="mt-2 block text-xs opacity-65">正在读取本地目录索引…</span>
                        </span>
                    </div>
                ) : items.length ? (
                    <div className="space-y-1.5">
                        {items.map((item) => {
                            const busy = insertingItemId === item.itemId;
                            return (
                                <motion.button
                                    key={item.itemId}
                                    type="button"
                                    data-canvas-asset-row
                                    disabled={busy || Boolean(insertingItemId)}
                                    aria-label={`${item.name}，点击插入画布`}
                                    whileHover={motionEnabled ? { x: 4, scale: 1.008 } : undefined}
                                    whileTap={motionEnabled ? { scale: 0.985 } : undefined}
                                    transition={aceternityMotion.spring.dock}
                                    className="group grid h-12 w-full grid-cols-[36px_minmax(0,1fr)_24px] items-center gap-1.5 rounded-[var(--r-lg)] px-1.5 text-left outline-none focus-visible:ring-2 disabled:opacity-60"
                                    style={{ background: theme.spatial.surface, color: theme.node.text }}
                                    onClick={() => void handleInsertItem(item)}
                                >
                                    <span
                                        className="grid size-9 shrink-0 place-items-center overflow-hidden rounded-[var(--dock-item-radius)]"
                                        style={{ background: theme.node.fill }}
                                    >
                                        <LocalMountThumbnail
                                            mountId={mountId}
                                            item={item}
                                            width={256}
                                            className="size-full object-cover"
                                            fallback={
                                                item.kind === "video" ? (
                                                    <Video className="size-3.5 opacity-55" />
                                                ) : item.kind === "audio" ? (
                                                    <Music2 className="size-3.5 opacity-55" />
                                                ) : (
                                                    <ImageIcon className="size-3.5 opacity-55" />
                                                )
                                            }
                                        />
                                    </span>
                                    <span className="min-w-0">
                                        <span className="block truncate text-[var(--fs-tiny)] font-semibold">{item.name}</span>
                                        <span className="block truncate font-mono text-[var(--fs-label)] opacity-60">
                                            {formatLocalMountBytes(item.sizeBytes)}
                                            {item.relDir ? ` · ${item.relDir}` : ""}
                                        </span>
                                    </span>
                                    <span
                                        className="grid size-6 place-items-center rounded-full opacity-45 transition-opacity group-hover:opacity-90"
                                        style={{ background: theme.node.panel }}
                                    >
                                        {busy ? <LoaderCircle className="size-3.5 animate-spin" /> : <Plus className="size-3.5" />}
                                    </span>
                                </motion.button>
                            );
                        })}
                    </div>
                ) : (
                    <div
                        className="grid h-full min-h-[200px] place-items-center rounded-[var(--dock-radius)] text-center"
                        style={{ background: theme.spatial.surface, color: theme.node.muted }}
                    >
                        <span>
                            <FolderOpen className="mx-auto size-5 opacity-35" />
                            <span className="mt-2 block text-xs opacity-55">
                                {mountMeta && !mountMeta.online ? "该目录当前离线，暂无可展示缓存" : "该目录暂无匹配素材"}
                            </span>
                        </span>
                    </div>
                )}
            </div>

            {totalPages > 1 ? (
                <div
                    className="mt-2 flex items-center justify-between gap-2 rounded-[var(--r-lg)] px-2 py-1 text-[var(--fs-label)]"
                    style={{ background: theme.spatial.surface, color: theme.node.muted }}
                >
                    <span>
                        {page} / {totalPages} 页 · 共 {total} 项
                    </span>
                    <div className="flex items-center gap-1">
                        <button
                            type="button"
                            className="grid size-6 place-items-center rounded-md disabled:opacity-35"
                            disabled={page <= 1}
                            aria-label="上一页"
                            onClick={() => setPage((current) => Math.max(1, current - 1))}
                        >
                            <ChevronLeft className="size-3.5" />
                        </button>
                        <button
                            type="button"
                            className="grid size-6 place-items-center rounded-md disabled:opacity-35"
                            disabled={page >= totalPages}
                            aria-label="下一页"
                            onClick={() => setPage((current) => Math.min(totalPages, current + 1))}
                        >
                            <ChevronRight className="size-3.5" />
                        </button>
                    </div>
                </div>
            ) : null}
        </div>
    );
}
