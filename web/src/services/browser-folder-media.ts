import type { ProjectDirectoryHandle } from "./browser-project-folder";

type FolderSource = {
    blob: Blob;
    hash: string;
    url: string;
    stamp: string;
    verified?: Promise<Blob>;
};

const sources = new Map<string, FolderSource>();

export async function digestMedia(blob: Blob) {
    const block = 8 * 1024 * 1024;
    let digest: Uint8Array;
    if (blob.size <= block) {
        digest = new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()));
    } else {
        const { sha256 } = await import("@noble/hashes/sha256");
        const hash = sha256.create();
        for (let start = 0; start < blob.size; start += block) {
            hash.update(new Uint8Array(await blob.slice(start, start + block).arrayBuffer()));
        }
        digest = hash.digest();
    }
    return Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
}

/** File-backed URLs allow the browser to request ranges without buffering
 * whole movies in JS or duplicating each video in IndexedDB during startup. */
export function rememberFolderMedia(key: string, blob: Blob, hash: string, stamp: string) {
    const previous = sources.get(key);
    if (previous && previous.hash === hash && previous.stamp === stamp && previous.blob.size === blob.size && previous.blob.type === blob.type) return previous.url;
    const url = URL.createObjectURL(blob);
    sources.set(key, { blob, hash, url, stamp });
    if (previous) URL.revokeObjectURL(previous.url);
    return url;
}

// The media repository resolves one storage key across all visible canvases.
// Reject ambiguous owners before any of them can replace another's bytes.
export function conflictingMediaOwners(documents: Iterable<{ project: { id: string }; media: Record<string, { sha256: string; bytes: number; kind: string }> }>) {
    const keys = new Map<string, { signature: string; owners: string[] }>();
    const conflicts = new Set<string>();
    for (const { project, media } of documents) {
        for (const [key, item] of Object.entries(media)) {
            const signature = [item.kind, item.sha256, item.bytes].join(":");
            const row = keys.get(key);
            if (!row) keys.set(key, { signature, owners: [project.id] });
            else {
                row.owners.push(project.id);
                if (row.signature !== signature) conflicts.add(key);
            }
        }
    }
    return new Set([...conflicts].flatMap(key => keys.get(key)!.owners));
}

export function forgetFolderMedia(key: string) {
    const previous = sources.get(key);
    if (previous) URL.revokeObjectURL(previous.url);
    sources.delete(key);
}

export function resetFolderMedia() {
    for (const key of sources.keys()) forgetFolderMedia(key);
}

export function folderMediaUrl(key: string) {
    return sources.get(key)?.url;
}

/** Verify materialized bytes once per immutable File snapshot. A stale
 * snapshot cannot satisfy an operation in the next workspace. */
export function readFolderMedia(key: string) {
    const source = sources.get(key);
    if (!source) return;
    return source.verified ??= digestMedia(source.blob).then(hash => {
        if (sources.get(key) !== source) throw new DOMException("项目素材已切换", "AbortError");
        if (hash !== source.hash) throw new Error("项目素材内容已改变，请重新导入或从备份恢复。");
        return source.blob;
    });
}

export async function openProjectMedia(directory: ProjectDirectoryHandle, folder: string, name: string) {
    return (await (await directory.getDirectoryHandle(folder)).getFileHandle(name)).getFile();
}
