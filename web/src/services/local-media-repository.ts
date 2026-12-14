import { folderMediaUrl, forgetFolderMedia, readFolderMedia } from "./browser-folder-media";
import { MEDIA_FILES_STORE_NAME, localForageInstance } from "@/lib/localforage-storage";
import { bumpMediaReferenceEpoch, withMediaKeyLock } from "@/lib/media-gc-epoch";
import { getActiveUserScope } from "@/lib/user-scope";

const store = localForageInstance(MEDIA_FILES_STORE_NAME);
const objectUrls = new Map<string, string>();

/** Local-only media persistence. This module never calls a network or resource API. */
export async function saveLocalMedia(storageKey: string, blob: Blob, previewUrl?: string) {
    bumpMediaReferenceEpoch();
    await withMediaKeyLock(storageKey, () => store.setItem(storageKey, blob));
    forgetFolderMedia(storageKey);
    const url = previewUrl || URL.createObjectURL(blob);
    objectUrls.set(storageKey, url);
    return url;
}

export async function resolveLocalMediaUrl(storageKey: string, fallback = "") {
    const cached = folderMediaUrl(storageKey) || objectUrls.get(storageKey);
    if (cached) return cached;
    const blob = await store.getItem<Blob>(storageKey);
    if (!blob) return fallback;
    const url = URL.createObjectURL(blob);
    objectUrls.set(storageKey, url);
    return url;
}

export function getLocalMediaBlob(storageKey: string) {
    return readFolderMedia(storageKey) ?? store.getItem<Blob>(storageKey);
}

export async function setLocalMediaBlob(storageKey: string, blob: Blob) {
    return saveLocalMedia(storageKey, blob);
}

export async function deleteLocalMedia(keys: Iterable<string>) {
    await Promise.all(
        Array.from(new Set(keys)).map(async (key) => {
            forgetFolderMedia(key);
            const url = objectUrls.get(key);
            if (url) URL.revokeObjectURL(url);
            objectUrls.delete(key);
            await store.removeItem(key);
        }),
    );
}

export async function cleanupLocalMedia(
    usedKeys: Set<string>,
    scope = getActiveUserScope(),
    options?: { shouldAbort?: () => boolean },
): Promise<boolean> {
    const unused: string[] = [];
    await store.iterate((_value, key) => {
        const parts = key.split(":");
        if (parts.length >= 3 && parts[1] === scope && !usedKeys.has(key)) unused.push(key);
    });
    for (const key of unused) {
        if (options?.shouldAbort?.()) return false;
        const deleted = await withMediaKeyLock(key, async () => {
            if (options?.shouldAbort?.()) return false;
            if (folderMediaUrl(key)) return true;
            const url = objectUrls.get(key);
            if (url) URL.revokeObjectURL(url);
            objectUrls.delete(key);
            await store.removeItem(key);
            return true;
        });
        if (!deleted) return false;
    }
    return true;
}
