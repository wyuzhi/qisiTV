import { Video } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";

import { CachedResourceImage } from "@/components/cached-resource-image";
import { canvasNodeVideoPreviewStorageKey, canvasNodeVideoPreviewUrl } from "@/lib/canvas/canvas-media-preview";
import {
    captureCanvasVideoPosterBlobUrl,
    getCachedCanvasVideoPreviewBlob,
    resolveServerVideoPosterUrl,
    subscribeCanvasVideoPosterReady,
} from "@/services/canvas-video-preview";
import type { CanvasNodeData } from "@/types/canvas";

export function CanvasVideoPoster({
    node,
    observerRootRef,
    captureMissing = false,
    alt = "",
    placeholder,
}: {
    node: CanvasNodeData;
    observerRootRef?: RefObject<HTMLDivElement | null>;
    /** 仅打开单片查看器时允许为可见的胶片条排队解码。版本列表只读现有封面。 */
    captureMissing?: boolean;
    alt?: string;
    placeholder?: ReactNode;
}) {
    const holderRef = useRef<HTMLDivElement>(null);
    const mediaSource = canvasNodeVideoPreviewUrl(node);
    const previewStorageKey = canvasNodeVideoPreviewStorageKey(node);
    const serverPoster = resolveServerVideoPosterUrl(node);
    const sourceKey = node.metadata?.storageKey || "";
    const sourceContent = node.metadata?.content || "";
    const importSource = node.metadata?.importSource;
    const importProvider = importSource?.provider || "";
    const identity = JSON.stringify([node.id, sourceKey, sourceContent, importProvider, previewStorageKey, mediaSource, serverPoster]);

    const [failedState, setFailedState] = useState<{ identity: string; serverFailed: boolean; previewFailed: boolean }>({
        identity: "",
        serverFailed: false,
        previewFailed: false,
    });
    const serverFailed = failedState.identity === identity && failedState.serverFailed;
    const previewFailed = failedState.identity === identity && failedState.previewFailed;
    const activeServerPoster = !serverFailed ? serverPoster : "";
    const hasDirectPreview = !previewFailed && Boolean(mediaSource || previewStorageKey);
    const needsCapture = !activeServerPoster && !hasDirectPreview && Boolean(sourceKey || sourceContent);

    const [captured, setCaptured] = useState<{ identity: string; url: string }>({ identity: "", url: "" });
    const capturedUrl = captured.identity === identity ? captured.url : "";

    useEffect(() => {
        if (!needsCapture || !holderRef.current) return;
        const previewNode = {
            metadata: {
                storageKey: sourceKey,
                content: sourceContent,
                ...(importSource ? { importSource } : {}),
            },
        };
        let active = true;
        let ownedUrl = "";
        let controller: AbortController | undefined;

        const applyUrl = (url: string) => {
            if (!url || !active || ownedUrl) {
                if (url) URL.revokeObjectURL(url);
                return;
            }
            ownedUrl = url;
            setCaptured({ identity, url });
        };

        const cached = getCachedCanvasVideoPreviewBlob(previewNode);
        if (cached) {
            applyUrl(URL.createObjectURL(cached));
            return () => {
                active = false;
                if (ownedUrl) URL.revokeObjectURL(ownedUrl);
            };
        }

        const unsubscribeReady = subscribeCanvasVideoPosterReady(previewNode, () => {
            if (!active || ownedUrl) return;
            const blob = getCachedCanvasVideoPreviewBlob(previewNode);
            if (blob) applyUrl(URL.createObjectURL(blob));
        });

        const load = () => {
            if (ownedUrl || (controller && !controller.signal.aborted)) return;
            const current = new AbortController();
            controller = current;
            void captureCanvasVideoPosterBlobUrl(previewNode, { signal: current.signal })
                .then((url) => {
                    if (current.signal.aborted || !active) {
                        if (url) URL.revokeObjectURL(url);
                        return;
                    }
                    applyUrl(url);
                })
                .catch(() => undefined);
        };

        const observer = !captureMissing || typeof IntersectionObserver === "undefined"
            ? undefined
            : new IntersectionObserver(
                (entries) => {
                    if (entries.some((entry) => entry.isIntersecting)) load();
                },
                { root: observerRootRef?.current ?? null, rootMargin: "120px" },
            );
        if (observer) observer.observe(holderRef.current);
        else if (captureMissing) load();

        return () => {
            active = false;
            unsubscribeReady();
            observer?.disconnect();
            controller?.abort();
            if (ownedUrl) {
                const toRevoke = ownedUrl;
                URL.revokeObjectURL(toRevoke);
                setCaptured((prev) => (prev.url === toRevoke ? { identity: "", url: "" } : prev));
            }
        };
    }, [captureMissing, identity, importSource, needsCapture, observerRootRef, sourceContent, sourceKey]);

    const imageClass = captureMissing ? "size-full object-cover" : "size-full object-contain";
    const fallback = placeholder ?? (
        <div className="grid size-full place-items-center bg-black/40 text-white/55">
            <Video className="size-4" />
        </div>
    );

    const markServerFailed = () => {
        setFailedState((prev) => ({
            identity,
            serverFailed: true,
            previewFailed: prev.identity === identity ? prev.previewFailed : false,
        }));
    };

    const markPreviewFailed = () => {
        setFailedState((prev) => ({
            identity,
            serverFailed: prev.identity === identity ? prev.serverFailed : false,
            previewFailed: true,
        }));
    };

    return (
        <div ref={holderRef} className="size-full">
            {activeServerPoster ? (
                <CachedResourceImage
                    key={activeServerPoster}
                    src={activeServerPoster}
                    observerRootRef={observerRootRef}
                    alt={alt}
                    className={imageClass}
                    draggable={false}
                    fallback={fallback}
                    loadingFallback={placeholder}
                    onLoadError={markServerFailed}
                />
            ) : hasDirectPreview ? (
                <CachedResourceImage
                    storageKey={previewStorageKey || undefined}
                    src={mediaSource}
                    previewSize={captureMissing ? 256 : 512}
                    observerRootRef={observerRootRef}
                    alt={alt}
                    className={imageClass}
                    draggable={false}
                    fallback={fallback}
                    loadingFallback={placeholder}
                    onLoadError={markPreviewFailed}
                />
            ) : capturedUrl ? (
                <img
                    src={capturedUrl}
                    alt={alt}
                    className={imageClass}
                    draggable={false}
                />
            ) : fallback}
        </div>
    );
}
