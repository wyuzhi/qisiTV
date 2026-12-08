import { isBrowserWorkspace } from "@/services/browser-workspace";
import { ApiError } from "@/services/api/request";
import {
    cropResourceVideo,
    extractResourceVideoFrames,
    mergeResourceVideos,
    ownedResourceIdFromMediaRef,
    resourceFileUrl,
    resourceStorageKey,
    separateResourceVideoAudio,
    trimResourceVideo,
    type CropResourceVideoRequest,
    type ExtractedVideoFrameFailure,
    type ExtractResourceVideoFramesRequest,
    type RemoteResource,
    type TrimResourceVideoRange,
} from "@/services/api/resources";
import { canvasNodeDiagnosticContext } from "@/services/diagnostics/canvas-media-diagnostics";
import { recordDiagnosticEvent } from "@/services/diagnostics/client-diagnostics";
import { getMediaBlob, uploadMediaFile, type UploadedFile } from "@/services/file-storage";
import type { UploadedImage } from "@/services/image-storage";
import { usesBrowserLocalResourceStore } from "@/services/workspace-resource-storage";
import type { CanvasNodeData } from "@/types/canvas";

export type MergeVideoProgress = {
    phase: "loading" | "reading" | "encoding" | "saving" | "binding" | "done";
    progress: number;
};

export const NATIVE_FFMPEG_REQUIRED_MESSAGE = "本地视频处理需要运行桌面端或服务端本地 FFmpeg 媒体引擎";

export type BackendDerivedVideoFrames = {
    frames: Array<{ timeMs: number; image: UploadedImage }>;
    failures?: ExtractedVideoFrameFailure[];
    durationMs?: number;
};

export type BackendDerivedSeparatedAudio = {
    audio: UploadedFile;
    mutedVideo: UploadedFile;
    durationMs?: number;
};

export type VideoDeriveCallOptions = {
    idempotencyKey?: string;
    signal?: AbortSignal;
    canvasId?: string;
};

export function canUseNativeVideoEditTools(): boolean {
    return !isBrowserWorkspace() && !usesBrowserLocalResourceStore();
}

export function canDeriveNodeViaBackend(node: CanvasNodeData): boolean {
    if (!canUseNativeVideoEditTools()) return false;
    return Boolean(ownedResourceIdFromMediaRef(node.metadata?.storageKey, node.metadata?.content));
}

export function shouldFallbackToBrowserMediaTools(error: unknown): boolean {
    if (error instanceof DOMException && error.name === "AbortError") return false;
    if (error instanceof ApiError) {
        if (
            error.reason === "unavailable"
            || error.status === 503
            || error.status === 404
            || error.status === 405
            || error.status === 501
        ) {
            return true;
        }
        return error.status === undefined;
    }
    return false;
}

function recordBackendFallbackDiagnostic(node: CanvasNodeData, operation: "frames", error: unknown, canvasId?: string) {
    const reason = error instanceof ApiError
        ? `${error.status ?? "network"}:${error.reason || error.message}`
        : error instanceof Error
            ? error.message
            : "unavailable";
    recordDiagnosticEvent({
        ...canvasNodeDiagnosticContext(node),
        canvasId,
        category: "action",
        level: "warning",
        code: "canvas_video_derive_backend_fallback",
        message: `后端原生媒体处理不可用（${operation}: ${reason}），已切换至浏览器端回退`,
    });
}

function remoteResourceToUploadedImage(resource: RemoteResource): UploadedImage {
    return {
        url: resource.publicUrl || resourceFileUrl(resource.id),
        storageKey: resourceStorageKey(resource.id),
        width: resource.width || 1024,
        height: resource.height || 1024,
        bytes: resource.size || 0,
        mimeType: resource.mimeType || "image/png",
    };
}

function remoteResourceToUploadedFile(resource: RemoteResource, fallbackDurationMs?: number, hasAudio?: boolean): UploadedFile {
    return {
        url: resource.publicUrl || resourceFileUrl(resource.id),
        storageKey: resourceStorageKey(resource.id),
        bytes: resource.size || 0,
        mimeType: resource.mimeType || "application/octet-stream",
        width: resource.width,
        height: resource.height,
        durationMs: resource.durationMs || fallbackDurationMs,
        hasAudio,
    };
}

function fetchCredentialsForMediaUrl(url: string): RequestCredentials {
    if (url.startsWith("/") || url.startsWith("blob:") || url.startsWith("data:")) {
        return "same-origin";
    }
    try {
        if (typeof window !== "undefined" && new URL(url, window.location.href).origin === window.location.origin) {
            return "same-origin";
        }
    } catch {
        // Malformed URL falls through to omit credentials.
    }
    return "omit";
}

async function ensureOwnedVideoResourceId(node: CanvasNodeData, signal?: AbortSignal): Promise<string> {
    if (!canUseNativeVideoEditTools()) {
        throw new Error(NATIVE_FFMPEG_REQUIRED_MESSAGE);
    }
    const existing = ownedResourceIdFromMediaRef(node.metadata?.storageKey, node.metadata?.content);
    if (existing) return existing;

    const storageKey = node.metadata?.storageKey?.trim() || "";
    const url = node.metadata?.content?.trim() || "";
    let blob: Blob | null = storageKey ? await getMediaBlob(storageKey).catch(() => null) : null;
    if (!blob && url) {
        const response = await fetch(url, { signal, credentials: fetchCredentialsForMediaUrl(url) });
        if (!response.ok) throw new Error(`视频资源请求失败（${response.status}）`);
        blob = await response.blob();
    }
    signal?.throwIfAborted();
    if (!blob || blob.size <= 0) throw new Error("找不到视频素材，请等待视频保存到本地资源库后再试");
    const uploaded = await uploadMediaFile(blob, "video");
    signal?.throwIfAborted();
    const uploadedId = ownedResourceIdFromMediaRef(uploaded.storageKey, uploaded.url);
    if (!uploadedId) throw new Error("视频尚未保存到本地资源库，请稍后重试");
    return uploadedId;
}

export async function deriveNodeVideoFramesViaBackend(
    node: CanvasNodeData,
    request: ExtractResourceVideoFramesRequest,
    options?: VideoDeriveCallOptions,
): Promise<BackendDerivedVideoFrames | null> {
    if (!canDeriveNodeViaBackend(node)) return null;
    const resourceId = ownedResourceIdFromMediaRef(node.metadata?.storageKey, node.metadata?.content);
    if (!resourceId) return null;
    try {
        const response = await extractResourceVideoFrames(resourceId, request, options);
        if (!response.frames?.length) return null;
        return {
            frames: response.frames.map((item) => ({
                timeMs: item.timeMs,
                image: remoteResourceToUploadedImage(item.resource),
            })),
            failures: response.failures,
            durationMs: response.durationMs,
        };
    } catch (error) {
        if (shouldFallbackToBrowserMediaTools(error)) {
            recordBackendFallbackDiagnostic(node, "frames", error, options?.canvasId);
            return null;
        }
        throw error;
    }
}

export async function deriveNodeSeparatedAudioViaBackend(
    node: CanvasNodeData,
    options?: VideoDeriveCallOptions,
): Promise<BackendDerivedSeparatedAudio> {
    const resourceId = await ensureOwnedVideoResourceId(node, options?.signal);
    const response = await separateResourceVideoAudio(resourceId, options);
    const durationMs = response.durationMs || response.mutedVideo.durationMs || response.audio.durationMs || node.metadata?.durationMs;
    return {
        audio: remoteResourceToUploadedFile(response.audio, durationMs, true),
        mutedVideo: remoteResourceToUploadedFile(response.mutedVideo, durationMs, false),
        durationMs,
    };
}

export async function deriveNodeCroppedVideoViaBackend(
    node: CanvasNodeData,
    crop: CropResourceVideoRequest,
    options?: VideoDeriveCallOptions,
): Promise<UploadedFile> {
    const resourceId = await ensureOwnedVideoResourceId(node, options?.signal);
    const response = await cropResourceVideo(resourceId, crop, options);
    return remoteResourceToUploadedFile(response.video, response.durationMs || node.metadata?.durationMs);
}

export async function deriveNodeTrimmedVideosViaBackend(
    node: CanvasNodeData,
    ranges: readonly TrimResourceVideoRange[],
    options?: VideoDeriveCallOptions,
): Promise<{ videos: UploadedFile[]; durationMs?: number }> {
    const resourceId = await ensureOwnedVideoResourceId(node, options?.signal);
    const response = await trimResourceVideo(resourceId, { ranges: [...ranges] }, options);
    return {
        videos: (response.videos || []).map((video, index) => {
            const range = ranges[index];
            const fallbackDuration = range ? Math.max(0, range.endMs - range.startMs) : undefined;
            return remoteResourceToUploadedFile(video, fallbackDuration);
        }),
        durationMs: response.durationMs,
    };
}

export async function deriveMergedVideosViaBackend(
    nodes: readonly CanvasNodeData[],
    options?: VideoDeriveCallOptions,
): Promise<UploadedFile> {
    if (nodes.length < 2) throw new Error("至少选择 2 个视频才能合并");
    const resourceIds: string[] = [];
    for (const node of nodes) {
        options?.signal?.throwIfAborted();
        resourceIds.push(await ensureOwnedVideoResourceId(node, options?.signal));
    }
    const response = await mergeResourceVideos({ resourceIds }, options);
    return remoteResourceToUploadedFile(response.video, response.durationMs);
}
