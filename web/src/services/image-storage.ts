import { nanoid } from "nanoid";
import { LocalImageUnavailableError } from "@/lib/local-image-unavailable";
import { readImageMeta } from "@/lib/image-utils";
import { IMAGE_FILES_STORE_NAME, localForageInstance } from "@/lib/localforage-storage";
import { bumpMediaReferenceEpoch, withMediaKeyLock } from "@/lib/media-gc-epoch";
import { isLocalRuntimeMode } from "@/lib/runtime-mode";
import { getActiveUserScope } from "@/lib/user-scope";
import { importResourceFromUrl, isResourceUrl, ownedResourceStorageKey, renderableMediaUrl, resourceFileUrl, resourceIdFromStorageKey, resourceStorageKey, resolveResourceUrl, ResourceUploadError, uploadResourceFile } from "@/services/api/resources";
import { resolveEmbeddedAssetUrl } from "@/lib/embedded-runtime";
import { cacheResourceObjectUrl, getCachedResourceBlob, getCachedResourceObjectUrl, primeResourceBlobCache } from "@/services/resource-blob-cache";
import { usesBrowserLocalResourceStore } from "@/services/workspace-resource-storage";
import { startOperation } from "@/stores/use-operation-progress";
import { isEngineWebsite } from "@/services/browser-workspace";

export type UploadedImage = {
    url: string;
    storageKey: string;
    width: number;
    height: number;
    bytes: number;
    mimeType: string;
    /**
     * true 表示直传失败、文件当前只存在于本机 IndexedDB。
     * 本地 Go 资源服务不可用时，文件会暂存于本机 IndexedDB；此时 `url`
     * 是页面级 objectURL，刷新后需要从本地缓存恢复。UI 不得把它说成已写入资源库。
     */
    pendingRemoteUpload?: boolean;
    /** 直传失败原因，仅在 pendingRemoteUpload 为 true 时有值，供 UI 如实告知用户。 */
    remoteUploadError?: string;
};

const store = localForageInstance(IMAGE_FILES_STORE_NAME);
const objectUrls = new Map<string, string>();

export async function uploadImage(input: string | Blob, onProgress?: (uploadedBytes: number, totalBytes: number) => void): Promise<UploadedImage> {
    // 同一个逻辑上传在本地资源服务不可用后会退回 IndexedDB。
    // 提前生成稳定 key，确保恢复路径仍能定位同一份本地媒体。
    const storageKey = `image:${getActiveUserScope()}:${nanoid()}`;
    const localRuntime = isLocalRuntimeMode();
    if (!localRuntime && typeof input === "string" && shouldImportRemoteImage(input)) {
        try {
            const resource = await importResourceFromUrl(input, "image", { idempotencyKey: storageKey });
            return {
                url: resource.publicUrl || resourceFileUrl(resource.id),
                storageKey: resourceStorageKey(resource.id),
                width: resource.width || 1024,
                height: resource.height || 1024,
                bytes: resource.size || 0,
                mimeType: resource.mimeType || "image/png",
            };
        } catch (error) {
            // Keep the browser-side path as a fallback for CORS-enabled HTTPS images.
        }
    }
    const blob = typeof input === "string"
        ? await (async () => {
              const inputResourceKey = ownedResourceStorageKey(undefined, input);
              if (resourceIdFromStorageKey(inputResourceKey)) {
                  const resourceBlob = await getCachedResourceBlob(inputResourceKey);
                  if (resourceBlob) return resourceBlob;
              }
              const response = await fetch(input, { credentials: isResourceUrl(input) ? "include" : "same-origin" });
              if (!response.ok) throw new Error("图片读取失败");
              return response.blob();
          })()
        : input;
    const previewUrl = URL.createObjectURL(blob);
    try {
        const meta = await readImageMeta(previewUrl);
        if (usesBrowserLocalResourceStore()) {
            const progress = startOperation(input instanceof File ? input.name : "保存图片", { totalBytes: blob.size, detail: "正在保存图片到本机" });
            bumpMediaReferenceEpoch();
            try { await withMediaKeyLock(storageKey, async () => { await store.setItem(storageKey, blob); }); progress.done("图片已保存到本机"); }
            catch (error) { progress.fail("图片保存未完成，请检查本机存储空间"); throw error; }
            objectUrls.set(storageKey, previewUrl);
            return { url: previewUrl, storageKey, width: meta.width, height: meta.height, bytes: blob.size, mimeType: blob.type || meta.mimeType };
        }
        let remoteUploadError = "";
        // The desktop Go resource service is local storage, not cloud sync. Use it
        // as the canonical durable store in local mode; IndexedDB remains a safe
        // browser fallback when the backend is temporarily unavailable.
        try {
            const resource = await uploadResourceFile(blob, "image", { width: meta.width, height: meta.height, fileName: input instanceof File ? input.name : undefined, idempotencyKey: storageKey }, onProgress);
            try {
                await primeResourceBlobCache(resourceStorageKey(resource.id), blob);
            } catch (error) {
            }
            URL.revokeObjectURL(previewUrl);
            return {
                url: resource.publicUrl || resourceFileUrl(resource.id),
                storageKey: resourceStorageKey(resource.id),
                width: resource.width || meta.width,
                height: resource.height || meta.height,
                bytes: resource.size || blob.size,
                mimeType: resource.mimeType || blob.type || meta.mimeType,
            };
        } catch (error) {
            if (isEngineWebsite()) throw error;
            // 鉴权失效、越权、体积超限这类失败重传也是同样结果，不能退化成"稍后自动同步"。
            if (error instanceof ResourceUploadError && error.permanent) throw error;
            remoteUploadError = error instanceof Error ? error.message : "图片直传失败";
        }
        // 本地服务暂时不可用时退回浏览器本地缓存，确保当前创作不中断。
        bumpMediaReferenceEpoch();
        await withMediaKeyLock(storageKey, async () => { await store.setItem(storageKey, blob); });
        const url = previewUrl;
        objectUrls.set(storageKey, url);
        return { url, storageKey, width: meta.width, height: meta.height, bytes: blob.size, mimeType: blob.type || meta.mimeType, pendingRemoteUpload: true, remoteUploadError };
    } catch (error) {
        URL.revokeObjectURL(previewUrl);
        throw error;
    }
}

function shouldImportRemoteImage(input: string) {
    return /^https?:\/\//i.test(input) && !isResourceUrl(input);
}

export async function resolveImageUrl(storageKey?: string, fallback = "", options?: { cacheMiss?: boolean; renderable?: boolean }) {
    const fallbackUrl = resolveEmbeddedAssetUrl(resolveResourceUrl(undefined, fallback));
    const safeFallbackUrl = options?.renderable ? renderableMediaUrl(fallbackUrl) : fallbackUrl;
    const effectiveStorageKey = ownedResourceStorageKey(storageKey, fallbackUrl || fallback);
    if (!effectiveStorageKey) return safeFallbackUrl;
    const resourceId = resourceIdFromStorageKey(effectiveStorageKey);
    if (resourceId) {
        const cached = await getCachedResourceObjectUrl(effectiveStorageKey).catch(() => "");
        if (cached) return cached;
        if (options?.cacheMiss || options?.renderable) {
            const populated = await cacheResourceObjectUrl(effectiveStorageKey).catch(() => "");
            if (populated) return populated;
        }
        return options?.renderable ? safeFallbackUrl : resourceFileUrl(resourceId);
    }
    const cached = objectUrls.get(effectiveStorageKey);
    if (cached) return cached;
    const blob = await store.getItem<Blob>(effectiveStorageKey);
    if (!blob) {
        if (!safeFallbackUrl || safeFallbackUrl.startsWith("blob:")) throw new LocalImageUnavailableError(fallbackUrl);
        return safeFallbackUrl;
    }
    const url = URL.createObjectURL(blob);
    objectUrls.set(effectiveStorageKey, url);
    return url;
}

/**
 * 缩略图、全景背景这类「能显示就显示」的预览读取。
 * 本地图片已被清理时回退到调用方给出的地址，而不是把错误抛给预览。
 */
export async function resolvePreviewImageUrl(storageKey?: string, fallback = "", options?: { cacheMiss?: boolean; renderable?: boolean }) {
    const renderable = options?.renderable ?? true;
    try {
        return await resolveImageUrl(storageKey, fallback, { ...options, renderable });
    } catch {
        const resolved = resolveEmbeddedAssetUrl(resolveResourceUrl(undefined, fallback));
        return renderable ? renderableMediaUrl(resolved) : resolved;
    }
}

export async function getImageBlob(storageKey: string) {
    if (resourceIdFromStorageKey(storageKey)) return getCachedResourceBlob(storageKey);
    return store.getItem<Blob>(storageKey);
}

export async function setImageBlob(storageKey: string, blob: Blob) {
    if (resourceIdFromStorageKey(storageKey)) return primeResourceBlobCache(storageKey, blob);
    bumpMediaReferenceEpoch();
    await withMediaKeyLock(storageKey, async () => { await store.setItem(storageKey, blob); });
    const url = URL.createObjectURL(blob);
    objectUrls.set(storageKey, url);
    return url;
}

export async function imageToDataUrl(image: { url?: string; dataUrl?: string; storageKey?: string; name?: string; type?: string; mimeType?: string }) {
    const effectiveStorageKey = ownedResourceStorageKey(image.storageKey, image.dataUrl || image.url);
    if (effectiveStorageKey) {
        const blob = await getImageBlob(effectiveStorageKey);
        if (blob) return blobToDataUrl(await normalizeImageBlob(blob, image.name || image.url));
    }
    const url = image.dataUrl || (await resolveImageUrl(effectiveStorageKey, image.url || ""));
    if (!url) return url;
    if (url.startsWith("data:image/")) return url;
    if (url.startsWith("data:")) return blobToDataUrl(await normalizeImageBlob(await (await fetch(url)).blob(), image.name));
    const urlResourceKey = ownedResourceStorageKey(undefined, url);
    if (resourceIdFromStorageKey(urlResourceKey)) {
        const resourceBlob = await getCachedResourceBlob(urlResourceKey);
        if (resourceBlob) return blobToDataUrl(await normalizeImageBlob(resourceBlob, image.name || url));
    }
    let response: Response;
    try {
        response = await fetch(url, { credentials: isResourceUrl(url) ? "include" : "same-origin" });
    } catch (error) {
        if (url.startsWith("blob:")) throw new LocalImageUnavailableError(url);
        throw error;
    }
    if (!response.ok) throw new Error(`图片读取失败（HTTP ${response.status}）`);
    const blob = await response.blob();
    return blobToDataUrl(await normalizeImageBlob(blob, image.name || url));
}

export async function deleteStoredImages(keys: Iterable<string>) {
    await Promise.all(
        Array.from(new Set(keys)).map(async (key) => {
            if (resourceIdFromStorageKey(key)) return;
            const url = objectUrls.get(key);
            if (url) URL.revokeObjectURL(url);
            objectUrls.delete(key);
            await store.removeItem(key);
        }),
    );
}

export async function cleanupUnusedImages(
    usedData: unknown,
    scope = getActiveUserScope(),
    options?: { shouldAbort?: () => boolean },
): Promise<boolean> {
    const usedKeys = collectImageStorageKeys(usedData);
    const currentPrefixes = [`image:${scope}:`, `generation-image:${scope}:`];
    const unused: string[] = [];
    await store.iterate((_value, key) => {
        if (currentPrefixes.some((prefix) => key.startsWith(prefix)) && !usedKeys.has(key)) unused.push(key);
    });
    for (const key of unused) {
        if (options?.shouldAbort?.()) return false;
        const deleted = await withMediaKeyLock(key, async () => {
            if (options?.shouldAbort?.()) return false;
            await deleteStoredImages([key]);
            return true;
        });
        if (!deleted) return false;
    }
    return true;
}

export function collectImageStorageKeys(value: unknown, keys = new Set<string>()) {
    if (!value || typeof value !== "object") return keys;
    if ("storageKey" in value && typeof value.storageKey === "string" && (value.storageKey.startsWith("image:") || value.storageKey.startsWith("generation-image:") || resourceIdFromStorageKey(value.storageKey))) keys.add(value.storageKey);
    Object.values(value).forEach((item) => (Array.isArray(item) ? item.forEach((child) => collectImageStorageKeys(child, keys)) : collectImageStorageKeys(item, keys)));
    return keys;
}

async function blobToDataUrl(blob: Blob) {
    if (typeof FileReader === "undefined") {
        const bytes = new Uint8Array(await blob.arrayBuffer());
        let binary = "";
        for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!);
        return `data:${blob.type || "application/octet-stream"};base64,${btoa(binary)}`;
    }
    return new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(new Error("读取图片失败"));
        reader.readAsDataURL(blob);
    });
}

async function normalizeImageBlob(blob: Blob, sourceName = "") {
    if (blob.type.startsWith("image/")) return blob;
    const bytes = new Uint8Array(await blob.slice(0, 32).arrayBuffer());
    const mimeType = detectImageMimeType(bytes) || imageMimeTypeFromName(sourceName);
    if (!mimeType) throw new Error("无法识别参考图片格式，请重新上传 PNG、JPEG、WebP 或 GIF 图片");
    return blob.slice(0, blob.size, mimeType);
}

function detectImageMimeType(bytes: Uint8Array) {
    if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
    if (bytes.length >= 6 && String.fromCharCode(...bytes.slice(0, 6)).startsWith("GIF8")) return "image/gif";
    if (bytes.length >= 12 && String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" && String.fromCharCode(...bytes.slice(8, 12)) === "WEBP") return "image/webp";
    if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return "image/bmp";
    return "";
}

function imageMimeTypeFromName(value: string) {
    const path = value.toLowerCase().split(/[?#]/)[0];
    if (path.endsWith(".png")) return "image/png";
    if (path.endsWith(".jpg") || path.endsWith(".jpeg")) return "image/jpeg";
    if (path.endsWith(".webp")) return "image/webp";
    if (path.endsWith(".gif")) return "image/gif";
    if (path.endsWith(".bmp")) return "image/bmp";
    return "";
}
