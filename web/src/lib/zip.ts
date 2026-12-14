import { unzip, zip } from "fflate";

type ZipFile = {
    name: string;
    data: BlobPart;
    /** Native archives may pass only a resource ID instead of the bytes. */
    resourceBytes?: number;
};

/** Zip-bomb bounds already used by desktop update extraction. JS << is 32-bit. */
export const ARCHIVE_MAX_FILES = 50_000;
export const ARCHIVE_MAX_ENTRY_BYTES = 1024 * 1024 * 1024;
export const ARCHIVE_MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;

export function confinedArchivePath(name: string): string {
    if (!name || name.includes("\0") || name.includes("\\")) {
        throw new Error("压缩包包含非法路径");
    }
    if (name.startsWith("/") || name.startsWith("//") || /^[A-Za-z]:/.test(name)) {
        throw new Error("压缩包包含越界路径");
    }
    const parts = name.split("/").filter((part) => part.length > 0 && part !== ".");
    if (!parts.length || parts.some((part) => part === "..")) {
        throw new Error("压缩包包含越界路径");
    }
    return parts.join("/");
}

function checkArchiveSize(count: number, size: number, total: number) {
    if (count > ARCHIVE_MAX_FILES) throw new Error("压缩包文件数量超出限制（最多 50,000 个文件）");
    if (size > ARCHIVE_MAX_ENTRY_BYTES) throw new Error("压缩包文件过大（单个文件上限 1 GiB），请使用项目文件夹备份");
    if (total > ARCHIVE_MAX_TOTAL_BYTES) throw new Error("压缩包体积超出限制（合计 2 GiB），请分批导出或使用项目文件夹备份");
}

export function validateArchiveFiles(files: ZipFile[]) {
    checkArchiveSize(files.length, 0, 0);
    const names = new Set<string>();
    let total = 0;
    for (const file of files) {
        const path = confinedArchivePath(file.name);
        if (names.has(path)) throw new Error(`导出包存在重名文件，未保存：${path}`);
        names.add(path);
        const actual = typeof file.data === "string" ? new Blob([file.data]).size
            : file.data instanceof Blob ? file.data.size : file.data.byteLength;
        const size = Math.max(actual, file.resourceBytes || 0);
        total += size;
        checkArchiveSize(names.size, size, total);
    }
}

export async function createZip(files: ZipFile[], signal?: AbortSignal) {
    signal?.throwIfAborted();
    validateArchiveFiles(files);
    const entries: Record<string, Uint8Array> = Object.create(null);
    for (const file of files) {
        const blob = file.data instanceof Blob ? file.data : new Blob([file.data]);
        entries[confinedArchivePath(file.name)] = new Uint8Array(await blob.arrayBuffer());
        signal?.throwIfAborted();
    }
    const bytes = await new Promise<Uint8Array>((resolve, reject) => {
        const cancel = () => {
            stop();
            reject(signal?.reason);
        };
        const stop = zip(entries, { level: 0 }, (error, result) => {
            signal?.removeEventListener("abort", cancel);
            if (error) reject(error);
            else resolve(result);
        });
        signal?.addEventListener("abort", cancel, { once: true });
    });
    signal?.throwIfAborted();
    return new Blob([new Uint8Array(bytes)], { type: "application/zip" });
}

export async function readZip(file: Blob) {
    let total = 0;
    let count = 0;
    const seen = new Set<string>();
    let entries: Record<string, Uint8Array>;
    try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        entries = await new Promise<Record<string, Uint8Array>>((resolve, reject) => unzip(bytes, {
            filter(info) {
                const path = confinedArchivePath(info.name);
                if (seen.has(path)) throw new Error(`压缩包存在重名文件：${path}`);
                seen.add(path);
                count += 1;
                const size = info.originalSize || 0;
                total += size;
                checkArchiveSize(count, size, total);
                return true;
            },
        }, (error, result) => error ? reject(error) : resolve(result)));
    } catch (error) {
        if (error instanceof Error && /非法路径|越界路径|超出限制|文件过大|重名文件/.test(error.message)) throw error;
        throw new Error("画布备份已损坏，无法导入");
    }
    const files = new Map<string, Blob>();
    total = 0;
    for (const [name, data] of Object.entries(entries)) {
        const path = confinedArchivePath(name);
        if (files.has(path)) throw new Error(`压缩包存在重名文件：${path}`);
        total += data.byteLength;
        checkArchiveSize(files.size + 1, data.byteLength, total);
        files.set(path, new Blob([new Uint8Array(data)]));
    }
    return files;
}
