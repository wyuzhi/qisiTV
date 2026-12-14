import { getMediaBlob } from "@/services/file-storage";
import {
    ownedResourceIdFromMediaRef,
    resourceStorageKey,
    uploadResourceFile,
} from "@/services/api/resources";
import { primeResourceBlobCache } from "@/services/resource-blob-cache";

export type LocalMediaRef = {
    storageKey?: string;
    content?: string;
    uploading?: boolean;
};

/**
 * Returns true when a node or clip already has a backend resource ID OR a local
 * persisted media blob / data URL ready to be promoted to the backend resource
 * store on demand (excluding actively uploading placeholders).
 */
export function hasTranscribableMediaSource(ref: LocalMediaRef): boolean {
    if (ref.uploading) return false;
    if (ownedResourceIdFromMediaRef(ref.storageKey, ref.content)) return true;
    const storageKey = ref.storageKey?.trim() || "";
    if (storageKey) return true;
    const content = ref.content?.trim() || "";
    return content.startsWith("blob:") || content.startsWith("data:");
}

export function isNoAudioStreamError(error: unknown): boolean {
    if (!error) return false;
    if (typeof error === "object" && error) {
        const record = error as {
            code?: unknown;
            failureDiagnostics?: { providerCode?: unknown; summary?: unknown };
            message?: unknown;
        };
        if (record.code === "no_audio_stream" || record.failureDiagnostics?.providerCode === "no_audio_stream") {
            return true;
        }
        const summary = typeof record.failureDiagnostics?.summary === "string" ? record.failureDiagnostics.summary : "";
        if (/不含音轨|没有音轨|does not contain any stream|matches no streams/i.test(summary)) {
            return true;
        }
    }
    const text = error instanceof Error ? error.message : String(error);
    return /不含音轨|没有音轨|does not contain any stream|matches no streams/i.test(text);
}

/**
 * Resolves a backend resourceId for a media node/clip. If the media currently
 * lives only in the browser-local IndexedDB store or an object URL, uploads it
 * on demand to `/api/resources` and primes the local blob cache.
 */
export async function ensureBackendMediaResourceId(input: {
    storageKey?: string;
    content?: string;
    kind: "video" | "audio" | "image";
    fileName?: string;
    width?: number;
    height?: number;
    durationMs?: number;
    signal?: AbortSignal;
}): Promise<{ resourceId: string; storageKey: string; uploaded: boolean }> {
    const existing = ownedResourceIdFromMediaRef(input.storageKey, input.content);
    if (existing) {
        return { resourceId: existing, storageKey: resourceStorageKey(existing), uploaded: false };
    }
    const storageKey = input.storageKey?.trim() || "";
    const content = input.content?.trim() || "";
    let blob: Blob | null = storageKey ? await getMediaBlob(storageKey).catch(() => null) : null;
    if (!blob && (content.startsWith("blob:") || content.startsWith("data:"))) {
        const response = await fetch(content, { signal: input.signal });
        if (!response.ok) {
            throw new Error(`本地媒体无法读取（HTTP ${response.status}），请重新上传后再试`);
        }
        blob = await response.blob();
    }
    input.signal?.throwIfAborted();
    if (!blob || blob.size <= 0) {
        throw new Error("媒体尚未保存到本地资源库，请等待上传完成或重新上传后再试");
    }
    const resource = await uploadResourceFile(blob, input.kind, {
        fileName: input.fileName,
        width: input.width,
        height: input.height,
        durationMs: input.durationMs,
        idempotencyKey: storageKey || undefined,
    });
    const nextStorageKey = resourceStorageKey(resource.id);
    await primeResourceBlobCache(nextStorageKey, blob).catch(() => undefined);
    return { resourceId: resource.id, storageKey: nextStorageKey, uploaded: true };
}
