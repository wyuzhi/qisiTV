import { useEffect, useMemo, useRef, useState } from "react";

import type { CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import { loadCanvasDrawingPreview } from "@/lib/canvas/canvas-drawing-storage";
import { isProtectedResourceFileUrl, ownedResourceStorageKey, resourceIdFromStorageKey } from "@/services/api/resources";
import { resolveImageUrl } from "@/services/image-storage";
import { acquireCanvasVideoPreview, canvasDerivedPreviewSourceKey, resolveServerVideoPosterUrl } from "@/services/canvas-video-preview";
import { canUseSameOriginResourceAsset, resourcePreviewAssetUrl } from "@/services/media-asset-url";
import { peekCachedResourceObjectUrl } from "@/services/resource-blob-cache";

type ResolvedPreview = {
    identity: string;
    url: string;
    owner: PreviewRequest;
};

type PreviewRequest = { cancelled: boolean; release?: () => void; cacheIdentity?: string; cachePromise?: Promise<string> };

function releaseRequest(request: PreviewRequest) {
    request.cancelled = true;
    request.release?.();
    if (request.cacheIdentity && previewPromiseCache.get(request.cacheIdentity) === request.cachePromise) {
        previewPromiseCache.delete(request.cacheIdentity);
    }
}

const previewPromiseCache = new Map<string, Promise<string>>();
const leasedReferenceOwners = new WeakMap<CanvasResourceReference, PreviewRequest>();

function isActivelyLeasedReference(reference: CanvasResourceReference) {
    const owner = leasedReferenceOwners.get(reference);
    return Boolean(owner && !owner.cancelled);
}

function withLeasedOwner(reference: CanvasResourceReference, url: string, owner: PreviewRequest) {
    const next = { ...reference, previewUrl: url };
    leasedReferenceOwners.set(next, owner);
    return next;
}

function directReferencePreviewUrl(reference: CanvasResourceReference): string {
    if (!canUseSameOriginResourceAsset()) return "";
    if (reference.kind === "video") {
        const posterKey = reference.previewStorageKey;
        const posterResourceId = posterKey ? resourceIdFromStorageKey(posterKey) : "";
        if (posterResourceId) return resourcePreviewAssetUrl(posterResourceId, 256);
        if (reference.videoPreviewSource) {
            const serverPoster = resolveServerVideoPosterUrl(reference.videoPreviewSource);
            if (serverPoster) return serverPoster;
        }
        return "";
    }
    if (reference.drawingId) return "";
    const storageKey = referenceStorageKey(reference);
    const resourceId = storageKey ? resourceIdFromStorageKey(storageKey) : "";
    if (!resourceId) return "";
    return resourcePreviewAssetUrl(resourceId, 256);
}

export function useResolvedCanvasResourceReferences(references: CanvasResourceReference[], options?: { projectId?: string; videoPreviewEnabled?: boolean }) {
    const projectId = options?.projectId;
    const videoPreviewEnabled = options?.videoPreviewEnabled;
    const requests = useMemo(
        () => references.flatMap((reference) => {
            if (isActivelyLeasedReference(reference)) return [];
            if (directReferencePreviewUrl(reference)) return [];
            const decodeVideo = videoPreviewEnabled ?? reference.active;
            const identity = previewIdentity(reference, projectId, decodeVideo);
            return identity ? [{ reference, decodeVideo, identity: JSON.stringify([reference.id, identity, reference.kind === "video" && decodeVideo]) }] : [];
        }),
        [projectId, references, videoPreviewEnabled],
    );
    const [resolvedById, setResolvedById] = useState<Record<string, ResolvedPreview>>({});
    const inFlight = useRef(new Map<string, PreviewRequest>());

    useEffect(() => () => {
        for (const request of inFlight.current.values()) releaseRequest(request);
        inFlight.current.clear();
    }, []);

    useEffect(() => {
        const activeKeys = new Set(requests.map(({ identity }) => identity));
        for (const [key, request] of inFlight.current) {
            if (activeKeys.has(key)) continue;
            releaseRequest(request);
            inFlight.current.delete(key);
        }
        requests.forEach(({ reference, identity, decodeVideo }) => {
            if (inFlight.current.has(identity)) return;
            const request: PreviewRequest = { cancelled: false };
            inFlight.current.set(identity, request);
            const isCurrent = () => !request.cancelled;
            void (async () => {
                const pending = resolveReferencePreview(reference, identity, projectId);
                if (previewPromiseCache.get(identity) === pending) {
                    request.cacheIdentity = identity;
                    request.cachePromise = pending;
                }
                let url = await pending;
                if (!isCurrent()) return;
                // A blob supplied by another preview consumer is lease-owned,
                // not a durable poster. Visible consumers need their own lease.
                if (reference.videoPreviewSource && !reference.previewStorageKey && url.startsWith("blob:")) url = "";
                // Lists include unused nodes and assets; decode only used videos
                // or thumbnails currently visible in the mention menu.
                if (!url && reference.videoPreviewSource && decodeVideo) {
                    const lease = acquireCanvasVideoPreview(reference.videoPreviewSource);
                    request.release = lease.release;
                    url = (await lease.promise)?.content || "";
                }
                if (!isCurrent()) return;
                if (!url) { inFlight.current.delete(identity); request.release?.(); return; }
                setResolvedById((current) => {
                    if (current[reference.id]?.owner === request && current[reference.id]?.url === url) return current;
                    return { ...current, [reference.id]: { identity, url, owner: request } };
                });
            })();
        });
    }, [projectId, requests]);

    return useMemo(
        () => references.map((reference) => {
            if (isActivelyLeasedReference(reference)) return reference;
            const directUrl = directReferencePreviewUrl(reference);
            if (directUrl) return { ...reference, previewUrl: directUrl };
            const decodeVideo = videoPreviewEnabled ?? reference.active;
            const key = previewIdentity(reference, projectId, decodeVideo);
            const identity = key ? JSON.stringify([reference.id, key, reference.kind === "video" && decodeVideo]) : "";
            const resolved = identity ? resolvedById[reference.id] : undefined;
            const owned = resolved?.identity === identity && inFlight.current.get(identity) === resolved.owner && !resolved.owner.cancelled;
            if (owned) return withLeasedOwner(reference, resolved.url, resolved.owner);
            const storageKey = referenceStorageKey(reference);
            // Never render a derived URL without an active owner, including the
            // first render after scrolling back, and never hand a desktop-token
            // protected resource URL directly to a native <img>.
            if (reference.videoPreviewSource && !storageKey && reference.previewUrl?.startsWith("blob:")) {
                return { ...reference, previewUrl: undefined };
            }
            if (isProtectedResourceFileUrl(reference.previewUrl)) {
                const cachedSync = storageKey ? peekCachedResourceObjectUrl(storageKey) : "";
                return { ...reference, previewUrl: cachedSync || undefined };
            }
            return reference;
        }),
        [projectId, references, resolvedById, videoPreviewEnabled],
    );
}

function referenceStorageKey(reference: CanvasResourceReference) {
    const rawKey = reference.kind === "video" ? reference.previewStorageKey : reference.storageKey;
    return ownedResourceStorageKey(rawKey, reference.previewUrl);
}

function renderablePreviewUrl(url?: string, storageKey?: string) {
    if (!url) return "";
    if (!isProtectedResourceFileUrl(url)) return url;
    return storageKey ? peekCachedResourceObjectUrl(storageKey) : "";
}

export function resetReferencePreviewCacheForTests() {
    previewPromiseCache.clear();
}

function previewIdentity(reference: CanvasResourceReference, projectId?: string, decodeVideo = false) {
    // 只有当 drawingId 和 projectId 同时存在时才返回绘图身份,避免不完整的缓存键导致运行时错误
    if (reference.drawingId) {
        if (!projectId) return "";
        return `drawing:${projectId}:${reference.drawingId}:${reference.drawingRevision || 0}`;
    }
    const storageKey = referenceStorageKey(reference);
    if (reference.kind === "video" && reference.videoPreviewSource) {
        if (!storageKey && !decodeVideo) return "";
        return `video:${storageKey || ""}:${canvasDerivedPreviewSourceKey(reference.videoPreviewSource)}`;
    }
    if (!storageKey || !["image", "video", "character"].includes(reference.kind)) return "";
    // A project switch must release pending image reads, and a replacement
    // fallback can change while its storage key remains the same.
    return JSON.stringify([reference.kind, projectId || "", storageKey, reference.previewUrl || ""]);
}

function resolveReferencePreview(reference: CanvasResourceReference, identity: string, projectId?: string) {
    const storageKey = referenceStorageKey(reference);
    if (reference.kind === "video" && !storageKey) return Promise.resolve(renderablePreviewUrl(reference.previewUrl));
    const cached = previewPromiseCache.get(identity);
    if (cached) return cached;
    if (reference.drawingId && projectId) {
        const fallbackUrl = renderablePreviewUrl(reference.previewUrl, storageKey);
        const pending = loadCanvasDrawingPreview(projectId, reference.drawingId)
            .then((preview) => preview ? blobToDataUrl(preview) : fallbackUrl)
            .catch(() => fallbackUrl)
            .then((url) => {
                if (!url && previewPromiseCache.get(identity) === pending) previewPromiseCache.delete(identity);
                return url;
            });
        previewPromiseCache.set(identity, pending);
        return pending;
    }
    const pending = resolveImageUrl(storageKey, reference.previewUrl || "", { cacheMiss: true, renderable: true })
        .catch(() => "")
        .then((url) => {
            const safeUrl = renderablePreviewUrl(url, storageKey);
            if (!safeUrl && previewPromiseCache.get(identity) === pending) previewPromiseCache.delete(identity);
            return safeUrl;
        });
    previewPromiseCache.set(identity, pending);
    return pending;
}

function blobToDataUrl(blob: Blob) {
    return new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(reader.error || new Error("读取绘图预览失败"));
        reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
        reader.readAsDataURL(blob);
    });
}
