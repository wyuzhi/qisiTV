import { useEffect, useRef, useState, type ReactNode } from "react";
import { Image as ImageIcon, Music2, Video } from "lucide-react";

import { http } from "@/services/api/request";
import {
    localMountItemAssetPath,
    localMountItemDirectAssetUrl,
    type LocalMountItem,
} from "@/services/api/local-mounts";
import { canUseSameOriginResourceAsset } from "@/services/media-asset-url";

const MAX_BLOB_CACHE_ENTRIES = 120;
const previewBlobCache = new Map<string, string>();
const previewBlobInFlight = new Map<string, Promise<string>>();

function getCachedBlobUrl(key: string): string | undefined {
    const existing = previewBlobCache.get(key);
    if (!existing) return undefined;
    // Refresh LRU order.
    previewBlobCache.delete(key);
    previewBlobCache.set(key, existing);
    return existing;
}

function setCachedBlobUrl(key: string, url: string) {
    if (previewBlobCache.has(key)) {
        previewBlobCache.delete(key);
    }
    previewBlobCache.set(key, url);
    while (previewBlobCache.size > MAX_BLOB_CACHE_ENTRIES) {
        const oldestKey = previewBlobCache.keys().next().value;
        if (!oldestKey) break;
        const oldestUrl = previewBlobCache.get(oldestKey);
        previewBlobCache.delete(oldestKey);
        if (oldestUrl) {
            try {
                URL.revokeObjectURL(oldestUrl);
            } catch {
                // Ignore revoke failure in headless environments.
            }
        }
    }
}

export function clearLocalMountPreviewBlobCache() {
    for (const url of previewBlobCache.values()) {
        try {
            URL.revokeObjectURL(url);
        } catch {
            // Ignore revoke failure.
        }
    }
    previewBlobCache.clear();
    previewBlobInFlight.clear();
}

async function fetchPreviewBlobUrl(key: string, assetPath: string): Promise<string> {
    const cached = getCachedBlobUrl(key);
    if (cached) return cached;
    const existing = previewBlobInFlight.get(key);
    if (existing) return existing;

    const task = (async () => {
        const response = await http.raw<Blob>({
            url: assetPath,
            method: "GET",
            responseType: "blob",
            timeout: 15_000,
        });
        const blob = response.data;
        if (!blob || blob.size === 0) return "";
        const objectUrl = URL.createObjectURL(blob);
        setCachedBlobUrl(key, objectUrl);
        return objectUrl;
    })().finally(() => {
        if (previewBlobInFlight.get(key) === task) {
            previewBlobInFlight.delete(key);
        }
    });

    previewBlobInFlight.set(key, task);
    return task;
}

type LocalMountThumbnailProps = {
    mountId: string;
    item: Pick<LocalMountItem, "itemId" | "name" | "kind" | "mtimeNs">;
    width?: 256 | 512 | 1024;
    eager?: boolean;
    className?: string;
    fallback?: ReactNode;
    alt?: string;
};

export function LocalMountThumbnail({
    mountId,
    item,
    width = 512,
    eager = false,
    className,
    fallback,
    alt,
}: LocalMountThumbnailProps) {
    const isAudio = item.kind === "audio";
    const variant: "preview" | "poster" = item.kind === "video" ? "poster" : "preview";
    const cacheKey = `${mountId}:${item.itemId}:${item.mtimeNs}:${variant}:${variant === "preview" ? width : 0}`;
    const directMode = canUseSameOriginResourceAsset();
    const directUrl = !isAudio && directMode ? localMountItemDirectAssetUrl(mountId, item, variant, width) : "";
    const assetPath = !isAudio ? localMountItemAssetPath(mountId, item, variant, width) : "";
    const syncBlobHit = !isAudio && !directMode ? getCachedBlobUrl(cacheKey) || "" : "";

    const shellRef = useRef<HTMLSpanElement>(null);
    const [nearViewport, setNearViewport] = useState(eager || isAudio || Boolean(syncBlobHit));
    const [src, setSrc] = useState<string>(eager && directUrl ? directUrl : syncBlobHit);
    const [failed, setFailed] = useState(false);

    useEffect(() => {
        if (isAudio || eager || nearViewport) {
            if (!nearViewport) setNearViewport(true);
            return;
        }
        const el = shellRef.current;
        if (!el || typeof IntersectionObserver === "undefined") {
            setNearViewport(true);
            return;
        }
        const observer = new IntersectionObserver(
            (entries) => {
                if (!entries.some((entry) => entry.isIntersecting)) return;
                setNearViewport(true);
                observer.disconnect();
            },
            { rootMargin: "200px" },
        );
        observer.observe(el);
        return () => observer.disconnect();
    }, [eager, isAudio, nearViewport]);

    useEffect(() => {
        let cancelled = false;
        setFailed(false);
        if (isAudio) {
            setSrc("");
            return;
        }
        if (!nearViewport) {
            setSrc("");
            return;
        }
        if (directMode) {
            setSrc(directUrl);
            return;
        }
        const hit = getCachedBlobUrl(cacheKey);
        if (hit) {
            setSrc(hit);
            return;
        }
        setSrc("");
        void fetchPreviewBlobUrl(cacheKey, assetPath)
            .then((url) => {
                if (cancelled) return;
                if (url) setSrc(url);
                else setFailed(true);
            })
            .catch(() => {
                if (!cancelled) setFailed(true);
            });
        return () => {
            cancelled = true;
        };
    }, [assetPath, cacheKey, directMode, directUrl, isAudio, nearViewport]);

    const resolvedFallback = fallback ?? (
        <div className="assets-cover-fallback">
            {item.kind === "video" ? <Video /> : item.kind === "audio" ? <Music2 /> : <ImageIcon />}
        </div>
    );

    if (isAudio) {
        return <>{resolvedFallback}</>;
    }

    return (
        <span ref={shellRef} className="cached-resource-image-shell">
            {failed ? (
                resolvedFallback
            ) : src ? (
                <img
                    src={src}
                    alt={alt ?? item.name}
                    loading="lazy"
                    decoding="async"
                    draggable={false}
                    className={className}
                    onError={() => setFailed(true)}
                />
            ) : (
                resolvedFallback
            )}
        </span>
    );
}
