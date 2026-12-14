import { useQuery } from "@tanstack/react-query";
import { App } from "antd";
import { Columns2, Eye, RotateCcw, SplitSquareHorizontal, Star, Trash2, ZoomIn, ZoomOut } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { CachedResourceImage } from "@/components/cached-resource-image";
import { canvasThemes } from "@/lib/canvas-theme";
import { resolveCanvasImageBatchPreview } from "@/lib/canvas/canvas-batch-preview";
import { activeImageHistoryIndex, getPrimarySwitchBlockReason, isActiveImageHistoryItem, resolveCanvasNodeImageHistory } from "@/lib/canvas/canvas-image-history";
import { discoverNodeImageHistoryFromTasks, filterPersistableDiscoveredHistoryItems } from "@/lib/canvas/canvas-image-history-tasks";
import { buildCanvasMediaDownloadFileName, firstKnownMediaMimeType } from "@/lib/canvas/canvas-media-download";
import { extractOwnedResourceId } from "@/lib/canvas/canvas-resource-id";
import { imageHistoryItemSupportsTransparency } from "@/lib/media-transparency";
import { getResource, isProtectedResourceFileUrl, ownedResourceStorageKey } from "@/services/api/resources";
import { listGenerationTasks } from "@/services/api/task-center";
import { downloadOwnedOrBrowserMedia, isWailsNativeShell, saveOwnedOrBrowserBlob } from "@/services/desktop-media-save";
import { writeImageToClipboard } from "@/services/image-clipboard";
import { resolveImageUrl } from "@/services/image-storage";
import { canUseSameOriginResourceAsset, resourcePreviewAssetUrl } from "@/services/media-asset-url";
import { cacheResourceObjectUrl, peekCachedResourceObjectUrl } from "@/services/resource-blob-cache";
import { useActiveTheme } from "@/stores/canvas/use-canvas-theme-store";
import { useEffectiveConfig } from "@/stores/use-config-store";
import { CanvasNodeType, type CanvasImageHistoryItem, type CanvasNodeData, type CanvasNodeMetadata } from "@/types/canvas";

import { CanvasImageCompareStage, type CanvasImageBackdropMode, type CanvasImageViewerMode, type ResolvedViewerImage } from "./canvas-image-compare-stage";
import { CanvasImageInfoSidebar, type SupplementedMediaMetrics } from "./canvas-image-info-sidebar";

import { MediaExportMenu } from "./media-export-menu";
import { CanvasMediaViewer } from "./canvas-media-viewer";

export type CanvasImageViewerModalProps = {
    open: boolean;
    src: string;
    alt?: string;
    node?: CanvasNodeData | null;
    batchNodes?: CanvasNodeData[];
    projectId?: string;
    readOnly?: boolean;
    onClose: () => void;
    onSelectPrimary?: (nodeId: string, item: CanvasImageHistoryItem) => Promise<boolean> | boolean | void;
    onSetBatchPrimary?: (childNode: CanvasNodeData) => void;
    onRemoveHistoryItem?: (nodeId: string, itemId: string, discoveredItems?: CanvasImageHistoryItem[]) => void;
    onSyncDiscoveredHistory?: (nodeId: string, discoveredItems: CanvasImageHistoryItem[]) => void;
    onApplyParameters?: (nodeId: string, patch: Partial<CanvasNodeMetadata>) => void;
    onOpenNodeInfo?: (nodeId: string) => void;
};

export function CanvasImageViewerModal({
    open,
    src,
    alt = "图片",
    node,
    batchNodes,
    projectId = "",
    readOnly = false,
    onClose,
    onSelectPrimary,
    onSetBatchPrimary,
    onRemoveHistoryItem,
    onSyncDiscoveredHistory,
    onApplyParameters,
    onOpenNodeInfo,
}: CanvasImageViewerModalProps) {
    const { message } = App.useApp();
    const themeName = useActiveTheme();
    const theme = canvasThemes[themeName];
    const config = useEffectiveConfig();
    const filmstripRef = useRef<HTMLDivElement | null>(null);
    const spacePeekingRef = useRef(false);
    const batchPreview = useMemo(() => resolveCanvasImageBatchPreview(node, batchNodes), [batchNodes, node]);
    const isBatchMode = Boolean(batchPreview);
    const batchNodeByItemId = useMemo(
        () => new Map((batchPreview?.items || []).map((entry) => [entry.id, entry.node])),
        [batchPreview],
    );

    const tasksQuery = useQuery({
        queryKey: ["canvas-generation-history", projectId],
        queryFn: ({ signal }) => listGenerationTasks(100, { projectId, activeOnly: false }, undefined, signal),
        enabled: open && Boolean(node && !isBatchMode && projectId.trim()),
        staleTime: 20_000,
    });

    const [readyResourceIds, setReadyResourceIds] = useState<Set<string>>(() => new Set());
    const [missingResourceIds, setMissingResourceIds] = useState<Set<string>>(() => new Set());
    const probedDiscoveredResourceIdsRef = useRef<Set<string>>(new Set());
    const resolvedUrlEntryIdsRef = useRef<Set<string>>(new Set());
    const probedMetricEntryIdsRef = useRef<Set<string>>(new Set());
    const urlRetryCountRef = useRef<Map<string, number>>(new Map());
    const metricRetryCountRef = useRef<Map<string, number>>(new Map());
    const imageErrorTimersRef = useRef<Set<number>>(new Set());
    const viewerSessionRef = useRef(0);

    useEffect(() => () => {
        for (const timer of imageErrorTimersRef.current) window.clearTimeout(timer);
        imageErrorTimersRef.current.clear();
    }, []);

    const rawDiscoveredItems = useMemo<CanvasImageHistoryItem[]>(
        () => (node && !isBatchMode ? discoverNodeImageHistoryFromTasks(node, tasksQuery.data) : []),
        [isBatchMode, node, tasksQuery.data],
    );

    const discoveredItems = useMemo<CanvasImageHistoryItem[]>(
        () =>
            rawDiscoveredItems.filter((entry) => {
                const resourceId = extractOwnedResourceId(entry.storageKey, entry.content);
                return !resourceId || !missingResourceIds.has(resourceId);
            }),
        [missingResourceIds, rawDiscoveredItems],
    );

    useEffect(() => {
        if (!open || !rawDiscoveredItems.length) return;
        let cancelled = false;
        const inFlightIds = new Set<string>();
        for (const entry of rawDiscoveredItems) {
            const resourceId = extractOwnedResourceId(entry.storageKey, entry.content);
            if (!resourceId || probedDiscoveredResourceIdsRef.current.has(resourceId)) continue;
            probedDiscoveredResourceIdsRef.current.add(resourceId);
            inFlightIds.add(resourceId);
            void getResource(resourceId)
                .then((res) => {
                    inFlightIds.delete(resourceId);
                    if (cancelled) return;
                    if (res && (!res.status || res.status === "ready")) {
                        setReadyResourceIds((prev) => (prev.has(resourceId) ? prev : new Set(prev).add(resourceId)));
                        setMetricsById((prev) => ({
                            ...prev,
                            [entry.id]: {
                                width: res.width || prev[entry.id]?.width,
                                height: res.height || prev[entry.id]?.height,
                                bytes: res.size || prev[entry.id]?.bytes,
                                mimeType: res.mimeType || prev[entry.id]?.mimeType,
                                authoritative: Boolean((res.width && res.height) || prev[entry.id]?.authoritative),
                            },
                        }));
                    } else {
                        setMissingResourceIds((prev) => (prev.has(resourceId) ? prev : new Set(prev).add(resourceId)));
                    }
                })
                .catch(() => {
                    inFlightIds.delete(resourceId);
                    if (cancelled) return;
                    setMissingResourceIds((prev) => (prev.has(resourceId) ? prev : new Set(prev).add(resourceId)));
                });
        }
        return () => {
            cancelled = true;
            for (const resourceId of inFlightIds) {
                probedDiscoveredResourceIdsRef.current.delete(resourceId);
            }
        };
    }, [open, rawDiscoveredItems]);

    const persistableDiscoveredItems = useMemo(
        () => filterPersistableDiscoveredHistoryItems(discoveredItems, readyResourceIds),
        [discoveredItems, readyResourceIds],
    );

    useEffect(() => {
        if (!open || readOnly || !node || !persistableDiscoveredItems.length || !onSyncDiscoveredHistory) return;
        onSyncDiscoveredHistory(node.id, persistableDiscoveredItems);
    }, [node?.id, onSyncDiscoveredHistory, open, persistableDiscoveredItems, readOnly]);

    const items = useMemo<CanvasImageHistoryItem[]>(() => {
        if (batchPreview?.items.length) return batchPreview.items;
        if (node) {
            const resolved = resolveCanvasNodeImageHistory(node, discoveredItems);
            if (resolved.length) return resolved;
        }
        if (!src) return [];
        const standaloneStorageKey = ownedResourceStorageKey(node?.metadata?.storageKey, src) || node?.metadata?.storageKey;
        return [{
            id: standaloneStorageKey ? `standalone:${standaloneStorageKey}` : `standalone:${src.slice(0, 64)}`,
            content: src,
            storageKey: standaloneStorageKey,
            naturalWidth: node?.metadata?.naturalWidth,
            naturalHeight: node?.metadata?.naturalHeight,
            bytes: node?.metadata?.bytes,
            mimeType: node?.metadata?.mimeType,
            model: node?.metadata?.model,
            size: node?.metadata?.size,
            quality: node?.metadata?.quality,
            prompt: node?.metadata?.prompt,
            createdAt: node?.metadata?.taskCompletedAt || node?.metadata?.taskCreatedAt,
        }];
    }, [batchPreview, discoveredItems, node, src]);

    const primaryIndex = useMemo(() => {
        if (batchPreview) return batchPreview.items.findIndex((entry) => entry.nodeId === batchPreview.primaryNodeId);
        return node ? activeImageHistoryIndex(node, items) : items.length ? 0 : -1;
    }, [batchPreview, items, node]);
    const [selectedId, setSelectedId] = useState<string>("");
    const [compareId, setCompareId] = useState<string>("");
    const [mode, setMode] = useState<CanvasImageViewerMode>("single");
    const [inspectTarget, setInspectTarget] = useState<"A" | "B">("A");
    const [sidebarOpen, setSidebarOpen] = useState<boolean>(Boolean(node));
    const [peekingPrimary, setPeekingPrimary] = useState(false);
    const [switchingPrimary, setSwitchingPrimary] = useState(false);
    const [zoom, setZoom] = useState(1);
    const [pan, setPan] = useState({ x: 0, y: 0 });
    const [backdropOverride, setBackdropOverride] = useState<CanvasImageBackdropMode | null>(null);
    const [resolvedUrls, setResolvedUrls] = useState<Record<string, string>>({});
    const [failedUrlsById, setFailedUrlsById] = useState<Record<string, boolean>>({});
    const [retryNonce, setRetryNonce] = useState(0);
    const [metricsById, setMetricsById] = useState<Record<string, SupplementedMediaMetrics>>({});

    useEffect(() => {
        viewerSessionRef.current += 1;
        for (const timer of imageErrorTimersRef.current) window.clearTimeout(timer);
        imageErrorTimersRef.current.clear();
        if (!open) {
            probedDiscoveredResourceIdsRef.current.clear();
            resolvedUrlEntryIdsRef.current.clear();
            probedMetricEntryIdsRef.current.clear();
            urlRetryCountRef.current.clear();
            metricRetryCountRef.current.clear();
            setSelectedId("");
            setResolvedUrls({});
            setFailedUrlsById({});
            return;
        }
        resolvedUrlEntryIdsRef.current.clear();
        probedMetricEntryIdsRef.current.clear();
        urlRetryCountRef.current.clear();
        metricRetryCountRef.current.clear();
        setResolvedUrls({});
        setFailedUrlsById({});
        setMetricsById({});
        const defaultItem = batchPreview
            ? (batchPreview.items.find((entry) => entry.id === batchPreview.initialItemId) || batchPreview.items[0])
            : ((primaryIndex >= 0 ? items[primaryIndex] : items[items.length - 1]) || items[0]);
        setSelectedId(defaultItem?.id || "");
        const anchorIndex = primaryIndex >= 0 ? primaryIndex : 0;
        const fallbackCompare = items.find((_, idx) => idx !== anchorIndex) || defaultItem;
        setCompareId(fallbackCompare?.id || "");
        setMode("single");
        setInspectTarget("A");
        setSidebarOpen(Boolean(node));
        spacePeekingRef.current = false;
        setPeekingPrimary(false);
        setSwitchingPrimary(false);
        setZoom(1);
        setPan({ x: 0, y: 0 });
        setBackdropOverride(null);
    }, [open, node?.id]);

    const selectedIndex = useMemo(() => {
        const idx = items.findIndex((entry) => entry.id === selectedId);
        if (idx >= 0) return idx;
        if (batchPreview) {
            const initialIdx = items.findIndex((entry) => entry.id === batchPreview.initialItemId);
            if (initialIdx >= 0) return initialIdx;
        }
        return primaryIndex >= 0 ? primaryIndex : Math.max(0, items.length - 1);
    }, [batchPreview, items, primaryIndex, selectedId]);

    const activeItem = items[selectedIndex] || items[0];
    const primaryItem = primaryIndex >= 0 ? items[primaryIndex] || null : null;
    const compareAnchorIndex = primaryIndex >= 0 ? primaryIndex : 0;
    const compareAnchorItem = primaryItem || items[0] || activeItem;
    const compareIndex = useMemo(() => {
        const idx = items.findIndex((entry) => entry.id === compareId && entry.id !== compareAnchorItem?.id);
        if (idx >= 0) return idx;
        return items.findIndex((entry) => entry.id !== compareAnchorItem?.id);
    }, [compareAnchorItem?.id, compareId, items]);
    const compareItem = compareIndex >= 0 ? items[compareIndex] || null : null;

    useEffect(() => {
        if (!open) return;
        const session = viewerSessionRef.current;
        const rawNeeded = mode === "single"
            ? [activeItem, primaryItem]
            : [compareAnchorItem, compareItem];
        const seenIds = new Set<string>();
        const needed = rawNeeded.filter((entry): entry is CanvasImageHistoryItem => {
            if (!entry || seenIds.has(entry.id)) return false;
            seenIds.add(entry.id);
            return true;
        });
        const retryTimers: number[] = [];
        const scheduleUrlRetryOrFail = (entryId: string) => {
            if (viewerSessionRef.current !== session) return;
            resolvedUrlEntryIdsRef.current.delete(entryId);
            const attempts = urlRetryCountRef.current.get(entryId) || 0;
            if (attempts < 1) {
                urlRetryCountRef.current.set(entryId, attempts + 1);
                const timer = window.setTimeout(() => {
                    if (viewerSessionRef.current === session) setRetryNonce((n) => n + 1);
                }, 250);
                retryTimers.push(timer);
            } else {
                resolvedUrlEntryIdsRef.current.add(entryId);
                setFailedUrlsById((prev) => (prev[entryId] ? prev : { ...prev, [entryId]: true }));
            }
        };
        for (const entry of needed) {
            if (!resolvedUrlEntryIdsRef.current.has(entry.id)) {
                const matchesViewerSrc = isBatchMode
                    ? batchNodeByItemId.get(entry.id)?.id === node?.id
                    : Boolean(node && isActiveImageHistoryItem(node, entry));
                const rawFallback = (matchesViewerSrc && src) ? src : entry.content || "";
                const fallback = rawFallback && !isProtectedResourceFileUrl(rawFallback) ? rawFallback : "";
                if (!entry.storageKey) {
                    if (fallback) {
                        resolvedUrlEntryIdsRef.current.add(entry.id);
                        setFailedUrlsById((prev) => (!prev[entry.id] ? prev : { ...prev, [entry.id]: false }));
                        setResolvedUrls((prev) => (prev[entry.id] === fallback ? prev : { ...prev, [entry.id]: fallback }));
                    } else {
                        resolvedUrlEntryIdsRef.current.add(entry.id);
                        setFailedUrlsById((prev) => (prev[entry.id] ? prev : { ...prev, [entry.id]: true }));
                    }
                } else {
                    const reload = (urlRetryCountRef.current.get(entry.id) || 0) > 0;
                    const ownedId = extractOwnedResourceId(entry.storageKey, entry.content);
                    if (ownedId && canUseSameOriginResourceAsset()) {
                        const directUrl = resourcePreviewAssetUrl(ownedId, 2048, "preserve", reload ? Date.now() : undefined);
                        resolvedUrlEntryIdsRef.current.add(entry.id);
                        setFailedUrlsById((prev) => (!prev[entry.id] ? prev : { ...prev, [entry.id]: false }));
                        setResolvedUrls((prev) => (prev[entry.id] === directUrl ? prev : { ...prev, [entry.id]: directUrl }));
                    } else {
                        resolvedUrlEntryIdsRef.current.add(entry.id);
                        const resolver = reload && ownedId
                            ? cacheResourceObjectUrl(entry.storageKey, true, true)
                            : resolveImageUrl(entry.storageKey, fallback, { cacheMiss: true });
                        void resolver
                            .then((url) => {
                                if (viewerSessionRef.current !== session) return;
                                const resolved = url && !isProtectedResourceFileUrl(url) ? url : fallback;
                                if (resolved) {
                                    setFailedUrlsById((prev) => (!prev[entry.id] ? prev : { ...prev, [entry.id]: false }));
                                    setResolvedUrls((prev) => (prev[entry.id] === resolved ? prev : { ...prev, [entry.id]: resolved }));
                                } else {
                                    scheduleUrlRetryOrFail(entry.id);
                                }
                            })
                            .catch(() => {
                                if (viewerSessionRef.current !== session) return;
                                if (fallback) {
                                    setFailedUrlsById((prev) => (!prev[entry.id] ? prev : { ...prev, [entry.id]: false }));
                                    setResolvedUrls((prev) => (prev[entry.id] === fallback ? prev : { ...prev, [entry.id]: fallback }));
                                } else {
                                    scheduleUrlRetryOrFail(entry.id);
                                }
                            });
                    }
                }
            }
            const resourceId = extractOwnedResourceId(entry.storageKey, entry.content);
            // 旧版本在桌面端预览加载时可能把 4K 原图尺寸误写成 2048 预览上限；
            // 命中缺失指标或 2048 边界时向后端资源表校对一次真实原图尺寸。
            const mayBeStalePreviewDimension = !entry.naturalWidth
                || !entry.naturalHeight
                || Math.max(entry.naturalWidth, entry.naturalHeight) === 2048;
            if (resourceId && (!entry.bytes || mayBeStalePreviewDimension) && !probedMetricEntryIdsRef.current.has(entry.id)) {
                probedMetricEntryIdsRef.current.add(entry.id);
                void getResource(resourceId)
                    .then((res) => {
                        if (viewerSessionRef.current !== session || !res) return;
                        setMetricsById((prev) => {
                            const cur = prev[entry.id];
                            const nextWidth = res.width || cur?.width;
                            const nextHeight = res.height || cur?.height;
                            const nextBytes = res.size || cur?.bytes;
                            const nextMime = res.mimeType || cur?.mimeType;
                            const nextAuthoritative = Boolean((res.width && res.height) || cur?.authoritative);
                            if (
                                cur
                                && cur.width === nextWidth
                                && cur.height === nextHeight
                                && cur.bytes === nextBytes
                                && cur.mimeType === nextMime
                                && Boolean(cur.authoritative) === nextAuthoritative
                            ) {
                                return prev;
                            }
                            return {
                                ...prev,
                                [entry.id]: {
                                    width: nextWidth,
                                    height: nextHeight,
                                    bytes: nextBytes,
                                    mimeType: nextMime,
                                    authoritative: nextAuthoritative,
                                },
                            };
                        });
                    })
                    .catch(() => {
                        if (viewerSessionRef.current !== session) return;
                        const attempts = metricRetryCountRef.current.get(entry.id) || 0;
                        if (attempts < 1) {
                            metricRetryCountRef.current.set(entry.id, attempts + 1);
                            probedMetricEntryIdsRef.current.delete(entry.id);
                            const timer = window.setTimeout(() => {
                                if (viewerSessionRef.current === session) setRetryNonce((n) => n + 1);
                            }, 250);
                            retryTimers.push(timer);
                        }
                    });
            }
        }
        return () => {
            retryTimers.forEach((timer) => window.clearTimeout(timer));
        };
    }, [activeItem, batchNodeByItemId, compareAnchorItem, compareItem, isBatchMode, mode, node, open, primaryItem, retryNonce, src]);

    useEffect(() => {
        if (!open) return;
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.defaultPrevented) return;
            const target = event.target as HTMLElement | null;
            const inEditableControl = Boolean(
                target?.closest("input, textarea, select, [contenteditable='true']"),
            );
            if (inEditableControl) return;

            const inNonPeekControl = Boolean(
                target?.closest("button:not([data-allow-space-peek='true']), a, [role='slider'], [role='button']:not([data-allow-space-peek='true'])"),
            );

            if ((event.key === "ArrowLeft" || event.key === "ArrowRight") && items.length > 1) {
                event.preventDefault();
                const delta = event.key === "ArrowLeft" ? -1 : 1;
                if (mode === "single") {
                    const nextIdx = (selectedIndex + delta + items.length) % items.length;
                    setSelectedId(items[nextIdx]!.id);
                } else {
                    const candidates = items.filter((entry) => entry.id !== compareAnchorItem?.id);
                    if (candidates.length > 0) {
                        const currentComparePos = Math.max(0, candidates.findIndex((entry) => entry.id === compareItem?.id));
                        const nextCompare = candidates[(currentComparePos + delta + candidates.length) % candidates.length]!;
                        setCompareId(nextCompare.id);
                    }
                }
            } else if (!inNonPeekControl && event.code === "Space" && mode === "single" && activeItem && primaryItem && activeItem.id !== primaryItem.id) {
                event.preventDefault();
                spacePeekingRef.current = true;
                if (!event.repeat) {
                    setPeekingPrimary(true);
                }
            }
        };
        const handleKeyUp = (event: KeyboardEvent) => {
            if (event.code === "Space") {
                if (spacePeekingRef.current) {
                    event.preventDefault();
                    spacePeekingRef.current = false;
                }
                setPeekingPrimary(false);
            }
        };
        const handleWindowBlur = () => {
            spacePeekingRef.current = false;
            setPeekingPrimary(false);
        };
        window.addEventListener("keydown", handleKeyDown, false);
        window.addEventListener("keyup", handleKeyUp, false);
        window.addEventListener("blur", handleWindowBlur);
        return () => {
            window.removeEventListener("keydown", handleKeyDown, false);
            window.removeEventListener("keyup", handleKeyUp, false);
            window.removeEventListener("blur", handleWindowBlur);
        };
    }, [activeItem, compareAnchorItem?.id, compareItem?.id, items, mode, open, primaryItem, selectedIndex]);

    if (!open || !activeItem) return null;

    const safeDirectUrl = (candidate?: string) => (candidate && !isProtectedResourceFileUrl(candidate) ? candidate : "");
    const desktopPreviewUrlFor = (entry: CanvasImageHistoryItem) => {
        if (failedUrlsById[entry.id] || !canUseSameOriginResourceAsset()) return "";
        const ownedId = extractOwnedResourceId(entry.storageKey, entry.content);
        return ownedId ? resourcePreviewAssetUrl(ownedId, 2048) : "";
    };
    const fullUrlFor = (entry: CanvasImageHistoryItem) => {
        const matchesViewerSrc = isBatchMode
            ? batchNodeByItemId.get(entry.id)?.id === node?.id
            : Boolean(node && isActiveImageHistoryItem(node, entry));
        return resolvedUrls[entry.id]
            || desktopPreviewUrlFor(entry)
            || (entry.storageKey ? peekCachedResourceObjectUrl(entry.storageKey) : "")
            || ((matchesViewerSrc && safeDirectUrl(src)) ? src : safeDirectUrl(entry.content));
    };
    const buildResolvedStageImage = (entry: CanvasImageHistoryItem, label: string): ResolvedViewerImage => {
        const fullUrl = fullUrlFor(entry);
        const usingDesktopPreview = Boolean(
            !failedUrlsById[entry.id]
            && canUseSameOriginResourceAsset()
            && extractOwnedResourceId(entry.storageKey, entry.content),
        );
        const previewUrl = !fullUrl && entry.storageKey ? peekCachedResourceObjectUrl(entry.storageKey, 128) : "";
        return {
            id: entry.id,
            url: fullUrl || previewUrl || "",
            label,
            isPrimary: Boolean(primaryItem && primaryItem.id === entry.id),
            isPreview: usingDesktopPreview || (!fullUrl && Boolean(previewUrl)),
            failed: Boolean(failedUrlsById[entry.id]) && !fullUrl,
        };
    };

    const handleStageImageError = (id: string) => {
        const entry = items.find((item) => item.id === id);
        if (!entry || failedUrlsById[id]) return;
        const ownedId = extractOwnedResourceId(entry.storageKey, entry.content);
        if (!ownedId || !canUseSameOriginResourceAsset()) return;
        const attempts = urlRetryCountRef.current.get(id) || 0;
        if (attempts < 1) {
            urlRetryCountRef.current.set(id, attempts + 1);
            resolvedUrlEntryIdsRef.current.delete(id);
            const timer = window.setTimeout(() => {
                imageErrorTimersRef.current.delete(timer);
                setRetryNonce((n) => n + 1);
            }, 250);
            imageErrorTimersRef.current.add(timer);
            return;
        }
        resolvedUrlEntryIdsRef.current.add(id);
        setResolvedUrls((prev) => {
            if (!prev[id]) return prev;
            const next = { ...prev };
            delete next[id];
            return next;
        });
        setFailedUrlsById((prev) => (prev[id] ? prev : { ...prev, [id]: true }));
    };

    const itemUnit = isBatchMode ? "张" : "版";
    const activeResolved = buildResolvedStageImage(activeItem, items.length > 1 ? `第 ${selectedIndex + 1} ${itemUnit}` : alt);
    const anchorItem = compareAnchorItem || activeItem;
    const primaryResolved = buildResolvedStageImage(anchorItem, items.length > 1 ? `第 ${compareAnchorIndex + 1} ${itemUnit}` : alt);
    const compareResolved: ResolvedViewerImage | null = compareItem
        ? buildResolvedStageImage(compareItem, `第 ${compareIndex + 1} ${itemUnit}`)
        : null;

    const inCompareMode = mode !== "single" && Boolean(compareResolved);
    const sidebarItem = inCompareMode && inspectTarget === "B" && compareItem ? compareItem : inCompareMode ? anchorItem : activeItem;
    const activeBatchNode = isBatchMode ? batchNodeByItemId.get(activeItem.id) || null : null;
    const activeBatchSwitchable = Boolean(activeBatchNode && (activeBatchNode.metadata?.content || activeBatchNode.metadata?.storageKey));
    const sidebarNode = (isBatchMode ? batchNodeByItemId.get(sidebarItem.id) : node) || node;
    const isViewingPrimary = Boolean(primaryItem && primaryItem.id === activeItem.id);
    const canPeekPrimary = Boolean(primaryItem && primaryItem.id !== activeItem.id);
    const canSwitchPrimary = isBatchMode ? Boolean(onSetBatchPrimary && activeBatchNode) : Boolean(onSelectPrimary);
    const primarySwitchBlockReason = isBatchMode
        ? (batchPreview?.rootNode.metadata?.status === "loading" || activeBatchNode?.metadata?.status === "loading"
            ? "loading"
            : activeBatchSwitchable
              ? null
              : "invalid")
        : (node ? getPrimarySwitchBlockReason(node) : "invalid");
    const primarySwitchDisabled = Boolean(primarySwitchBlockReason || switchingPrimary);
    const primarySwitchTitle =
        primarySwitchBlockReason === "loading"
            ? "当前节点正在生成中，暂不能切换主图"
            : primarySwitchBlockReason === "retrievable"
              ? "最新生成结果仍可继续取回，请先取回后再切换主图"
              : "设为主图";

    const headerBg = theme.node.panel;
    const stageBg = theme.canvas.background;
    const controlBg = theme.toolbar.itemHover;
    const itemSupportsTransparency = (entry: CanvasImageHistoryItem | null | undefined) => {
        if (!entry) return false;
        const entryNode = (isBatchMode ? batchNodeByItemId.get(entry.id) : node) || node;
        return imageHistoryItemSupportsTransparency(
            entry,
            entryNode,
            metricsById[entry.id]?.mimeType,
            isBatchMode ? true : Boolean(node && isActiveImageHistoryItem(node, entry)),
        );
    };
    const viewedTransparentCapable = inCompareMode
        ? (itemSupportsTransparency(anchorItem) || itemSupportsTransparency(compareItem))
        : itemSupportsTransparency(activeItem);
    const effectiveBackdrop: CanvasImageBackdropMode = backdropOverride
        ?? (viewedTransparentCapable ? "checkerboard" : themeName === "light" ? "light" : "dark");

    const loadOriginal = async () => {
        const session = viewerSessionRef.current;
        const target = sidebarItem;
        const targetOwnedId = extractOwnedResourceId(target.storageKey, target.content);
        // Desktop stage renders disk-cached 2048px previews; download/copy must always fetch the lossless original.
        const preferOriginalBlob = Boolean(targetOwnedId && target.storageKey && canUseSameOriginResourceAsset());
        let href = preferOriginalBlob ? "" : fullUrlFor(target);
        if (!href && target.storageKey) {
            const reload = Boolean(failedUrlsById[target.id]) && Boolean(targetOwnedId);
            const resolved = reload
                ? await cacheResourceObjectUrl(target.storageKey, true, true)
                : await resolveImageUrl(target.storageKey, "", { cacheMiss: true });
            if (resolved && !isProtectedResourceFileUrl(resolved)) {
                href = resolved;
                if (viewerSessionRef.current === session) {
                    if (!preferOriginalBlob) {
                        resolvedUrlEntryIdsRef.current.add(target.id);
                        setFailedUrlsById((prev) => (!prev[target.id] ? prev : { ...prev, [target.id]: false }));
                        setResolvedUrls((prev) => ({ ...prev, [target.id]: resolved }));
                    } else if (failedUrlsById[target.id]) {
                        resolvedUrlEntryIdsRef.current.delete(target.id);
                        setFailedUrlsById((prev) => ({ ...prev, [target.id]: false }));
                        setRetryNonce((n) => n + 1);
                    }
                }
            }
        }
        if (!href || isProtectedResourceFileUrl(href)) throw new Error("原图读取失败，请重试");
        const response = await fetch(href);
        if (!response.ok) throw new Error("原图读取失败，请重试");
        return response.blob();
    };
    const downloadOriginal = async () => {
        const target = sidebarItem;
        const resourceId = extractOwnedResourceId(target.storageKey, target.content);
        const nativeResource = resourceId && isWailsNativeShell();
        const blob = nativeResource ? undefined : await loadOriginal();
        const fileName = buildCanvasMediaDownloadFileName({
            type: CanvasNodeType.Image,
            title: sidebarNode?.title || node?.title || alt,
            metadata: { mimeType: firstKnownMediaMimeType(blob?.type, target.mimeType, metricsById[target.id]?.mimeType), content: target.content },
        });
        const status = blob ? await saveOwnedOrBrowserBlob(fileName, blob) : await downloadOwnedOrBrowserMedia({ fileName, resourceId });
        if (status === "saved") {
            if (isWailsNativeShell()) {
                message.success("已保存原图");
                return "已保存原图";
            }
            return "已开始下载";
        }
    };

    return (
        <CanvasMediaViewer
            kind="图片"
            testIdPrefix="canvas-image"
            title={sidebarNode?.title || node?.title || alt}
            theme={theme}
            sidebarOpen={sidebarOpen}
            onToggleSidebar={() => setSidebarOpen((value) => !value)}
            onClose={onClose}
            titleDetails={
                <>
                    {items.length > 1 ? (
                        <span className="shrink-0 rounded-[var(--r-sm)] px-2 py-0.5" style={{ background: controlBg }}>
                            第 {selectedIndex + 1} / {items.length} {itemUnit}
                        </span>
                    ) : null}
                    {!inCompareMode && isViewingPrimary && items.length > 1 ? (
                        <span className="inline-flex shrink-0 items-center gap-1 rounded-[var(--r-sm)] px-2 py-0.5" style={{ background: theme.accent.primarySoft, color: theme.accent.primary }}>
                            <Star className="size-3 fill-current" />
                            当前主图
                        </span>
                    ) : null}
                </>
            }
            controls={
                <div className="flex items-center gap-2">
                    {items.length > 1 ? (
                        <div
                            role="group"
                            aria-label="对比视图切换"
                            className="inline-flex h-8 items-center rounded-[var(--r-md)] p-0.5"
                            style={{ background: controlBg }}
                        >
                            {([
                                { id: "single", label: "单图", icon: Eye },
                                { id: "slider", label: "滑杆对比", icon: SplitSquareHorizontal },
                                { id: "side-by-side", label: "并排对比", icon: Columns2 },
                            ] as const).map((entry) => {
                                const Icon = entry.icon;
                                const active = mode === entry.id;
                                return (
                                    <button
                                        key={entry.id}
                                        type="button"
                                        data-testid={`canvas-image-mode-${entry.id}`}
                                        aria-pressed={active}
                                        aria-label={entry.label}
                                        className="inline-flex h-7 items-center gap-1.5 rounded-[var(--r-sm)] px-2.5 transition-colors"
                                        style={{
                                            background: active ? headerBg : "transparent",
                                            color: active ? theme.node.text : theme.node.muted,
                                            boxShadow: active ? "0 1px 2px rgba(0,0,0,0.12)" : undefined,
                                        }}
                                        onClick={() => {
                                            setMode(entry.id);
                                            if (entry.id !== "single" && activeItem.id !== anchorItem.id) {
                                                setCompareId(activeItem.id);
                                                setInspectTarget("B");
                                            }
                                            setZoom(1);
                                            setPan({ x: 0, y: 0 });
                                        }}
                                    >
                                        <Icon className="size-3.5" />
                                        <span className="hidden sm:inline">{entry.label}</span>
                                    </button>
                                );
                            })}
                        </div>
                    ) : null}

                    <div
                        role="group"
                        aria-label="图片背景衬底"
                        className="inline-flex h-8 items-center rounded-[var(--r-md)] p-0.5"
                        style={{ background: controlBg }}
                    >
                        {([
                            { id: "checkerboard", label: "棋盘格", title: "透明棋盘格衬底", swatchClass: "media-alpha-checker media-alpha-checker-sm" },
                            { id: "dark", label: "深底", title: "深色纯色衬底", swatchClass: "media-alpha-stage-dark" },
                            { id: "light", label: "浅底", title: "浅色纯色衬底", swatchClass: "media-alpha-stage-light" },
                        ] as const).map((entry) => {
                            const active = effectiveBackdrop === entry.id;
                            return (
                                <button
                                    key={entry.id}
                                    type="button"
                                    data-testid={`canvas-image-backdrop-${entry.id}`}
                                    aria-pressed={active}
                                    aria-label={entry.title}
                                    title={entry.title}
                                    className="inline-flex h-7 items-center gap-1.5 rounded-[var(--r-sm)] px-2 transition-colors"
                                    style={{
                                        background: active ? headerBg : "transparent",
                                        color: active ? theme.node.text : theme.node.muted,
                                        boxShadow: active ? "0 1px 2px rgba(0,0,0,0.12)" : undefined,
                                    }}
                                    onClick={() => setBackdropOverride(entry.id)}
                                >
                                    <span
                                        aria-hidden="true"
                                        className={`size-3 shrink-0 rounded-[var(--r-xs)] border border-black/15 dark:border-white/20 ${entry.swatchClass}`}
                                    />
                                    <span className="hidden xl:inline">{entry.label}</span>
                                </button>
                            );
                        })}
                    </div>

                    <div
                        className="hidden h-8 items-center gap-0.5 rounded-[var(--r-md)] px-1 md:inline-flex"
                        style={{ background: controlBg, fontVariantNumeric: "tabular-nums" }}
                    >
                        <button
                            type="button"
                            className="grid size-7 place-items-center rounded-[var(--r-sm)] hover:bg-black/6 dark:hover:bg-white/8"
                            aria-label="缩小画面"
                            onClick={() => setZoom((z) => Math.max(0.25, Number((z / 1.25).toFixed(2))))}
                        >
                            <ZoomOut className="size-3.5" />
                        </button>
                        <span className="min-w-12 text-center">{Math.round(zoom * 100)}%</span>
                        <button
                            type="button"
                            className="grid size-7 place-items-center rounded-[var(--r-sm)] hover:bg-black/6 dark:hover:bg-white/8"
                            aria-label="放大画面"
                            onClick={() => setZoom((z) => Math.min(12, Number((z * 1.25).toFixed(2))))}
                        >
                            <ZoomIn className="size-3.5" />
                        </button>
                        <button
                            type="button"
                            className="grid size-7 place-items-center rounded-[var(--r-sm)] hover:bg-black/6 dark:hover:bg-white/8"
                            aria-label="复位缩放"
                            title="适应窗口"
                            onClick={() => { setZoom(1); setPan({ x: 0, y: 0 }); }}
                        >
                            <RotateCcw className="size-3.5" />
                        </button>
                    </div>
                </div>
            }
            actions={
                <>
                    {!readOnly && node && canSwitchPrimary && !inCompareMode && !isViewingPrimary ? (
                        <button
                            type="button"
                            data-testid="canvas-image-set-primary"
                            disabled={primarySwitchDisabled}
                            title={primarySwitchTitle}
                            className="inline-flex h-8 items-center gap-1.5 rounded-[var(--r-md)] px-3 transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
                            style={{ background: theme.accent.primary, color: theme.accent.onPrimary }}
                            onClick={() => {
                                if (primarySwitchDisabled) return;
                                if (isBatchMode && activeBatchNode && activeBatchSwitchable && onSetBatchPrimary) {
                                    onSetBatchPrimary(activeBatchNode);
                                    message.success("已设为当前节点主图");
                                    return;
                                }
                                if (!onSelectPrimary) return;
                                setSwitchingPrimary(true);
                                void Promise.resolve(onSelectPrimary(node.id, activeItem))
                                    .then((result) => {
                                        if (result === undefined) {
                                            message.success("已设为当前节点主图");
                                        }
                                    })
                                    .finally(() => {
                                        setSwitchingPrimary(false);
                                    });
                            }}
                        >
                            <Star className="size-3.5" />
                            设为主图
                        </button>
                    ) : null}
                    {!inCompareMode && canPeekPrimary ? (
                        <button
                            type="button"
                            data-testid="canvas-image-peek-primary"
                            className="hidden h-8 items-center rounded-[var(--r-md)] border px-2.5 sm:inline-flex"
                            style={{ borderColor: theme.toolbar.border, background: controlBg }}
                            onPointerDown={() => setPeekingPrimary(true)}
                            onPointerUp={() => setPeekingPrimary(false)}
                            onPointerCancel={() => setPeekingPrimary(false)}
                            onLostPointerCapture={() => setPeekingPrimary(false)}
                            onPointerLeave={() => setPeekingPrimary(false)}
                            onBlur={() => setPeekingPrimary(false)}
                        >
                            按住对比主图
                        </button>
                    ) : null}
                    <MediaExportMenu
                        theme={theme}
                        onDownload={downloadOriginal}
                        onCopy={async () => {
                            await writeImageToClipboard(loadOriginal);
                            message.success("图片已复制");
                            return "已复制图片";
                        }}
                    />
                </>
            }
            sidebar={
                <CanvasImageInfoSidebar
                    node={sidebarNode}
                    item={sidebarItem}
                    comparePartner={inCompareMode ? (inspectTarget === "A" ? compareItem : anchorItem) : null}
                    inspectTarget={inspectTarget}
                    onInspectTargetChange={setInspectTarget}
                    inCompareMode={inCompareMode}
                    supplemented={metricsById[sidebarItem.id]}
                    config={config}
                    theme={theme}
                    readOnly={readOnly}
                    onApplyParameters={onApplyParameters ? (nodeId, patch) => {
                        onApplyParameters(batchPreview?.rootNode.id || nodeId, patch);
                        message.success("已回填到该节点生成面板");
                        onClose();
                    } : undefined}
                    onOpenNodeInfo={onOpenNodeInfo ? (nodeId) => {
                        onClose();
                        onOpenNodeInfo(nodeId);
                    } : undefined}
                />
            }
        >
            <CanvasImageCompareStage
                mode={mode}
                activeImage={activeResolved}
                primaryImage={primaryResolved}
                compareImage={compareResolved}
                peekingPrimary={peekingPrimary}
                zoom={zoom}
                pan={pan}
                onZoomPanChange={(nextZoom, nextPan) => { setZoom(nextZoom); setPan(nextPan); }}
                onMeasuredSize={(id, width, height) => {
                    if (!width || !height) return;
                    setMetricsById((prev) => {
                        const cur = prev[id];
                        if (cur?.authoritative || (cur?.width === width && cur?.height === height)) return prev;
                        return { ...prev, [id]: { ...cur, width, height } };
                    });
                }}
                onImageError={handleStageImageError}
                onRetryImage={(id) => {
                    resolvedUrlEntryIdsRef.current.delete(id);
                    probedMetricEntryIdsRef.current.delete(id);
                    urlRetryCountRef.current.set(id, 1);
                    metricRetryCountRef.current.set(id, 0);
                    const retryEntry = items.find((item) => item.id === id);
                    const retryOwnedId = retryEntry ? extractOwnedResourceId(retryEntry.storageKey, retryEntry.content) : "";
                    if (retryOwnedId && canUseSameOriginResourceAsset()) {
                        const freshUrl = resourcePreviewAssetUrl(retryOwnedId, 2048, "preserve", Date.now());
                        resolvedUrlEntryIdsRef.current.add(id);
                        setResolvedUrls((prev) => ({ ...prev, [id]: freshUrl }));
                    } else {
                        setResolvedUrls((prev) => {
                            if (!prev[id]) return prev;
                            const next = { ...prev };
                            delete next[id];
                            return next;
                        });
                    }
                    setFailedUrlsById((prev) => ({ ...prev, [id]: false }));
                    setRetryNonce((n) => n + 1);
                }}
                theme={theme}
                stageBackground={stageBg}
                backdropMode={effectiveBackdrop}
            />

            {items.length > 1 ? (
                <div
                    ref={filmstripRef}
                    data-testid="canvas-image-history-filmstrip"
                    className="shrink-0 overflow-x-auto border-t px-4 py-2.5"
                    style={{ background: headerBg, borderColor: theme.toolbar.border }}
                >
                    <div className="mx-auto flex w-max items-center gap-2">
                    {items.map((entry, idx) => {
                        const isPrimary = Boolean(primaryItem && entry.id === primaryItem.id);
                        const isSelectedSingle = !inCompareMode && entry.id === activeItem.id;
                        const isCompareA = inCompareMode && entry.id === anchorItem.id;
                        const isCompareB = inCompareMode && entry.id === compareItem?.id;
                        const highlighted = isSelectedSingle || isCompareA || isCompareB;
                        return (
                            <div key={entry.id} className="group/thumb relative shrink-0">
                                <button
                                    type="button"
                                    data-allow-space-peek="true"
                                    data-testid={`canvas-image-filmstrip-item-${idx}`}
                                    aria-label={`第 ${idx + 1} ${itemUnit}${isPrimary ? "（当前主图）" : ""}`}
                                    aria-pressed={highlighted}
                                    className="relative block size-14 overflow-hidden rounded-[var(--r-md)] border-2 transition-transform focus-visible:outline focus-visible:outline-2"
                                    style={{
                                        borderColor: highlighted ? theme.accent.primary : "transparent",
                                        background: controlBg,
                                        opacity: highlighted ? 1 : 0.72,
                                    }}
                                    onClick={() => {
                                        if (!inCompareMode) {
                                            setSelectedId(entry.id);
                                        } else if (entry.id !== anchorItem.id) {
                                            setCompareId(entry.id);
                                            setInspectTarget("B");
                                        } else {
                                            setInspectTarget("A");
                                        }
                                    }}
                                >
                                    <CachedResourceImage
                                        storageKey={entry.storageKey}
                                        src={entry.content || ""}
                                        previewSize={128}
                                        observerRootRef={filmstripRef}
                                        alt={`第 ${idx + 1} ${itemUnit}缩略图`}
                                        className={`size-full object-cover ${itemSupportsTransparency(entry) ? "media-alpha-checker media-alpha-checker-sm" : ""}`}
                                    />
                                    <span
                                        className="absolute bottom-0.5 left-0.5 rounded bg-black/68 px-1 text-white"
                                        style={{ fontVariantNumeric: "tabular-nums" }}
                                    >
                                        {isCompareA ? "A" : isCompareB ? "B" : idx + 1}
                                    </span>
                                    {isPrimary ? (
                                        <span className="absolute right-0.5 top-0.5 grid size-4 place-items-center rounded-full bg-black/68 text-amber-300" title="当前主图">
                                            <Star className="size-2.5 fill-current" />
                                        </span>
                                    ) : null}
                                </button>
                                {!isBatchMode && !readOnly && node && onRemoveHistoryItem && !isPrimary && items.length > 1 ? (
                                    <button
                                        type="button"
                                        data-testid={`canvas-image-remove-history-${idx}`}
                                        aria-label={`移除第 ${idx + 1} 版历史记录`}
                                        title="从节点历史移除"
                                        className="absolute -right-1 -top-1 hidden size-5 place-items-center rounded-full border shadow-sm group-hover/thumb:grid"
                                        style={{ background: headerBg, borderColor: theme.toolbar.border, color: theme.node.text }}
                                        onClick={(event) => {
                                            event.stopPropagation();
                                            onRemoveHistoryItem(node.id, entry.id, discoveredItems);
                                        }}
                                    >
                                        <Trash2 className="size-3" />
                                    </button>
                                ) : null}
                            </div>
                        );
                    })}
                    </div>
                </div>
            ) : null}
        </CanvasMediaViewer>
    );
}
