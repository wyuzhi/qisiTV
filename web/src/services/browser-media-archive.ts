import { deduplicateBatchDownloadFilename, sanitizeDownloadFileName } from "@/lib/canvas/canvas-media-download";
import type { BatchDownloadFailure, BatchDownloadResult } from "@/lib/canvas/canvas-batch-download";
import { openBrowserOutput } from "@/services/browser-file-output";
import { readBrowserMediaBlob } from "@/services/desktop-media-save";

const CHUNK_BYTES = 1024 * 1024;
const BUFFER_LIMIT = 512 * CHUNK_BYTES;
// Leave room for headers and the central directory. fflate writes ZIP32.
const ZIP_LIMIT = 4000 * CHUNK_BYTES;
const MAX_FILES = 10_000;

type ArchiveItem = {
    fileName: string;
    browserUrl?: string;
    resourceId?: string;
    storageKey?: string;
    valid: boolean;
};

export async function downloadMediaArchive(
    items: ArchiveItem[],
    openOutput = openBrowserOutput,
    loadBlob = readBrowserMediaBlob,
): Promise<BatchDownloadResult> {
    if (items.length > MAX_FILES) throw new Error("所选素材过多，请分批下载");
    const output = await openOutput("qisiTV-素材.zip", "application/zip", "素材压缩包");
    if (!output) return { downloaded: 0, failed: 0, cancelled: true };
    const failures: BatchDownloadFailure[] = [];
    const usedNames = new Set<string>();
    let downloaded = 0;
    let total = 0;
    let complete = false;
    try {
        const { Zip, ZipPassThrough } = await import("fflate");
        const queued: Blob[] = [];
        const zip = new Zip((error, bytes, final) => {
            if (error) throw error;
            if (bytes.byteLength > 0) queued.push(new Blob([bytes as Uint8Array<ArrayBuffer>]));
            complete = final;
        });
        const drain = async () => {
            for (const part of queued) await output.write(part);
            queued.length = 0;
        };
        for (const item of items) {
            const leaf = sanitizeDownloadFileName(item.fileName.replace(/[\u202a-\u202e\u2066-\u2069]/g, "").normalize("NFC")).replace(/^\.+/, "_");
            const fileName = deduplicateBatchDownloadFilename(leaf, usedNames);
            if (!item.valid) {
                failures.push({ fileName, reason: "缺少可下载的媒体内容" });
                continue;
            }
            const blob = await loadBlob(item).catch(() => null);
            if (!blob?.size) {
                failures.push({ fileName, reason: "文件不可读取，请重新加载素材" });
                continue;
            }
            total += blob.size;
            if (total > (output.streaming ? ZIP_LIMIT : BUFFER_LIMIT)) {
                throw new Error(output.streaming
                    ? "所选素材超过 ZIP 容量，请分批下载"
                    : "所选素材超过 512 MB，请分批下载，或使用支持直接写入磁盘的浏览器");
            }
            // Already compressed media: store verbatim. Drain after each chunk
            // so slow disks apply backpressure instead of buffering a whole movie.
            const file = new ZipPassThrough(fileName);
            zip.add(file);
            for (let offset = 0; offset < blob.size; offset += CHUNK_BYTES) {
                const end = Math.min(offset + CHUNK_BYTES, blob.size);
                const bytes = await blob.slice(offset, end).arrayBuffer();
                if (bytes.byteLength !== end - offset) throw new Error("素材读取中断，请重新下载");
                file.push(new Uint8Array(bytes), end === blob.size);
                await drain();
            }
            downloaded++;
        }
        if (!downloaded) {
            await output.abort();
            return { downloaded: 0, failed: failures.length, failures };
        }
        zip.end();
        await drain();
        if (!complete) throw new Error("压缩包尚未写入完成，请重试");
        const archive = await output.finish();
        return { downloaded, failed: failures.length, archive, ...(failures.length ? { failures } : {}) };
    } catch (error) {
        await output.abort();
        if (error instanceof Error && /^(所选素材|素材读取|压缩包尚未)/.test(error.message)) throw error;
        throw new Error("压缩包保存失败，请检查本机剩余空间和文件权限后重试");
    }
}
