import { useCallback, useEffect, useRef, useState } from "react";

import { isProtectedResourceFileUrl, resourceIdFromStorageKey } from "@/services/api/resources";
import { resolveMediaUrl } from "@/services/file-storage";
import { invalidateResourceMediaTicket } from "@/services/media-asset-url";

export type RenderableAudioUrlState = {
    url: string;
    loading: boolean;
    failed: boolean;
    needsLoad: boolean;
    load: () => void;
    retry: () => void;
    handleMediaError: () => void;
};

/**
 * Resolves a protected local resource or storageKey audio reference into a
 * browser-playable URL (loopback media ticket or blob URL) without ever
 * exposing a raw `/api/resources/:id/file` URL that fails under desktop
 * `X-Desktop-Token` enforcement.
 *
 * Set `eager: false` for list/grid cards (such as folder browsers) so audio
 * files are only ticketed/hydrated on demand when the user chooses to play.
 */
export function useRenderableAudioUrl(
    storageKey?: string,
    rawUrl?: string,
    options?: { enabled?: boolean; eager?: boolean },
): RenderableAudioUrlState {
    const enabled = options?.enabled ?? true;
    const eager = options?.eager ?? true;
    const cleanKey = storageKey?.trim() || "";
    const cleanUrl = rawUrl?.trim() || "";
    const hasSource = Boolean(cleanKey || cleanUrl);
    const directUrl = !cleanKey && cleanUrl && !isProtectedResourceFileUrl(cleanUrl) ? cleanUrl : "";
    const identity = `${cleanKey}|${cleanUrl}`;

    const [requestedKey, setRequestedKey] = useState("");
    const [retryNonce, setRetryNonce] = useState(0);
    const [resolved, setResolved] = useState<{ key: string; url: string; loading: boolean; failed: boolean }>({
        key: "",
        url: "",
        loading: false,
        failed: false,
    });
    const autoRetriedKeyRef = useRef("");

    const shouldResolve = enabled && hasSource && !directUrl && (eager || requestedKey === identity);

    useEffect(() => {
        if (!shouldResolve) {
            if (!hasSource || !enabled) {
                setResolved({ key: "", url: "", loading: false, failed: false });
            }
            return;
        }
        let cancelled = false;
        setResolved({ key: identity, url: "", loading: true, failed: false });
        void resolveMediaUrl(cleanKey || undefined, cleanUrl, { renderable: true })
            .then((nextUrl) => {
                if (cancelled) return;
                const safeUrl = nextUrl && !isProtectedResourceFileUrl(nextUrl) ? nextUrl : "";
                setResolved({ key: identity, url: safeUrl, loading: false, failed: !safeUrl });
            })
            .catch(() => {
                if (!cancelled) {
                    setResolved({ key: identity, url: "", loading: false, failed: true });
                }
            });
        return () => {
            cancelled = true;
        };
    }, [shouldResolve, enabled, hasSource, cleanKey, cleanUrl, identity, retryNonce]);

    const load = useCallback(() => {
        if (!hasSource || directUrl) return;
        autoRetriedKeyRef.current = "";
        setRequestedKey(identity);
        setRetryNonce((n) => n + 1);
    }, [directUrl, hasSource, identity]);

    const retry = useCallback(() => {
        if (!hasSource) return;
        const resourceId = resourceIdFromStorageKey(cleanKey);
        if (resourceId) invalidateResourceMediaTicket(resourceId, "original");
        autoRetriedKeyRef.current = identity;
        setRequestedKey(identity);
        setRetryNonce((n) => n + 1);
    }, [cleanKey, hasSource, identity]);

    const handleMediaError = useCallback(() => {
        if (!hasSource) return;
        if (directUrl) {
            setResolved({ key: identity, url: "", loading: false, failed: true });
            return;
        }
        const resourceId = resourceIdFromStorageKey(cleanKey);
        if (resourceId) invalidateResourceMediaTicket(resourceId, "original");
        if (autoRetriedKeyRef.current !== identity) {
            autoRetriedKeyRef.current = identity;
            setRequestedKey(identity);
            setRetryNonce((n) => n + 1);
            return;
        }
        setResolved({ key: identity, url: "", loading: false, failed: true });
    }, [cleanKey, directUrl, hasSource, identity]);

    if (!enabled || !hasSource) {
        return { url: "", loading: false, failed: false, needsLoad: false, load, retry, handleMediaError };
    }
    if (directUrl) {
        const directFailed = resolved.key === identity && resolved.failed;
        return {
            url: directFailed ? "" : directUrl,
            loading: false,
            failed: directFailed,
            needsLoad: false,
            load,
            retry: () => setResolved({ key: "", url: "", loading: false, failed: false }),
            handleMediaError,
        };
    }

    const isCurrent = resolved.key === identity;
    const url = isCurrent ? resolved.url : "";
    const failed = isCurrent && resolved.failed;
    const loading = shouldResolve && (!isCurrent || resolved.loading);
    const needsLoad = !eager && !shouldResolve && !url && !failed;
    return { url, loading, failed, needsLoad, load, retry, handleMediaError };
}
