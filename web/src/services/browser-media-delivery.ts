import { combineAbortSignals } from "@/lib/abort-signal";
import { isQisiVideoOrder, qisiVideoEndpoint } from "@/lib/qisi-video";
import { isQisiAPI, likeAIService, OFFICIAL_LIKEAI_BASE_URL } from "@/lib/likeai-service";

const MIB = 1024 * 1024;
const MEDIA_BYTES = 128 * MIB;
const ORDER_VIDEO_BYTES = 512 * MIB;
const PART_BYTES = 4 * MIB;
type MediaKind = "image" | "video" | "audio";
type TransferOptions = {
    signal?: AbortSignal;
    orderVideo?: boolean;
    onProgress?: (received: number, total?: number) => void;
};
export class MediaDeliveryError extends Error {}

function detectMediaType(bytes: Uint8Array, kind: MediaKind) {
    const ascii = new TextDecoder("latin1").decode(bytes);
    let type = "";
    if (kind === "image") {
        if (bytes.length >= 24 && bytes[0] === 0x89 && ascii.slice(1, 4) === "PNG" && bytes[4] === 13 && bytes[5] === 10 && bytes[6] === 26 && bytes[7] === 10) type = "image/png";
        else if (bytes.length >= 12 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) type = "image/jpeg";
        else if (bytes.length >= 20 && ascii.startsWith("RIFF") && ascii.slice(8, 12) === "WEBP") type = "image/webp";
        else if (bytes.length >= 13 && /^GIF8[79]a/.test(ascii)) type = "image/gif";
        else if (bytes.length >= 24 && ascii.slice(4, 8) === "ftyp" && /avi[fs]/.test(ascii.slice(8))) type = "image/avif";
    } else {
        if (bytes.length >= 24 && ascii.slice(4, 8) === "ftyp") type = `${kind}/mp4`;
        else if (bytes.length >= 16 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) type = `${kind}/webm`;
        else if (bytes.length >= 28 && ascii.startsWith("OggS")) type = `${kind}/ogg`;
        else if (kind === "audio" && bytes.length >= 12 && (ascii.startsWith("ID3") || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0))) type = "audio/mpeg";
        else if (kind === "audio" && bytes.length >= 16 && ascii.startsWith("RIFF") && ascii.slice(8, 12) === "WAVE") type = "audio/wav";
        else if (kind === "audio" && bytes.length >= 12 && ascii.startsWith("fLaC")) type = "audio/flac";
    }
    if (!type) throw new MediaDeliveryError("生成结果没有返回有效媒体文件");
    return type;
}

export async function receiveVerifiedMedia(
    response: Response, kind: MediaKind, write: (part: Blob) => Promise<void>, options: TransferOptions = {},
) {
    const maximum = options.orderVideo ? ORDER_VIDEO_BYTES : MEDIA_BYTES;
    const tooLarge = () => new MediaDeliveryError(options.orderVideo
        ? "视频超过 512 MB，请保留订单号并联系管理员。"
        : "生成结果超出本地自动保存上限，可从原结果链接下载。");
    const incomplete = () => new MediaDeliveryError("生成结果下载不完整");
    if (!response.body) throw new MediaDeliveryError("生成结果为空");
    const reader = response.body.getReader();
    const encoding = response.headers.get("Content-Encoding")?.toLowerCase();
    const compressed = Boolean(encoding && encoding !== "identity");
    const contentLength = response.headers.get("Content-Length");
    const sourceLength = options.orderVideo ? response.headers.get("X-Qisi-Video-Bytes") : null;
    const lengthText = sourceLength ?? (compressed ? null : contentLength);
    const length = lengthText === null ? undefined : Number(lengthText);
    let size = 0;
    let type = "";
    let buffered = 0;
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    const flush = async () => {
        const part = new Blob(chunks);
        chunks.length = 0;
        buffered = 0;
        if (!type) {
            type = detectMediaType(new Uint8Array(await part.slice(0, 32).arrayBuffer()), kind);
            if (options.orderVideo && type !== "video/mp4") throw new MediaDeliveryError("成片格式异常，请保留订单号并联系管理员。");
        }
        options.signal?.throwIfAborted();
        await write(part);
    };
    try {
        if (response.status !== 200 || response.headers.has("Content-Range")) throw incomplete();
        if (length !== undefined && (!Number.isSafeInteger(length) || length <= 0)) throw incomplete();
        if (length !== undefined && length > maximum) throw tooLarge();
        if (options.orderVideo && (compressed || (sourceLength && contentLength && sourceLength !== contentLength))) throw incomplete();
        while (true) {
            options.signal?.throwIfAborted();
            const item = await reader.read();
            if (item.done) break;
            size += item.value.byteLength;
            if (size > maximum) throw tooLarge();
            if (length !== undefined && size > length) throw incomplete();
            chunks.push(item.value as Uint8Array<ArrayBuffer>);
            buffered += item.value.byteLength;
            if (buffered >= PART_BYTES) await flush();
            options.onProgress?.(size, length);
        }
        if (!size || (length !== undefined && length !== size)) throw incomplete();
        if (buffered > 0) await flush();
        options.signal?.throwIfAborted();
        return { type, size };
    } catch (error) {
        await reader.cancel().catch(() => undefined);
        throw error;
    } finally {
        reader.releaseLock();
    }
}

async function checkedMediaBlob(response: Response, kind: MediaKind, options: TransferOptions) {
    const parts: Blob[] = [];
    const { type } = await receiveVerifiedMedia(response, kind, async part => { parts.push(part); }, options);
    return new Blob(parts, { type });
}

export async function openQisiVideoFile(providerId: string, apiKey: string, signal?: AbortSignal, fetchImpl = globalThis.fetch) {
    if (!isQisiVideoOrder(providerId) || !apiKey.trim()) throw new MediaDeliveryError("请核对订单号和原始 API Key");
    signal?.throwIfAborted();
    const response = await fetchImpl(`${qisiVideoEndpoint}/orders/${providerId}/video`, {
        headers: { Authorization: `Bearer ${apiKey.trim()}` }, credentials: "omit", cache: "no-store", redirect: "error",
        referrerPolicy: "no-referrer", signal: combineAbortSignals([signal, AbortSignal.timeout(600_000)]),
    });
    if (response.ok) return response;
    await response.body?.cancel();
    if ([401, 403, 404].includes(response.status)) throw new MediaDeliveryError("无法读取此订单，请核对下单时使用的 qisi API 密钥。");
    if (response.status === 410) throw new MediaDeliveryError("成片已过期，请保留订单号并联系管理员。");
    throw new MediaDeliveryError("暂时无法取回成片，请稍后按原订单重试。");
}

export async function fetchBrowserLikeAIArtifact({ url, providerId, kind, index, apiKey, signal, fetchImpl = globalThis.fetch, baseUrl = OFFICIAL_LIKEAI_BASE_URL }: {
    url: string;
    providerId: string;
    kind: "image" | "video" | "audio";
    index: number;
    apiKey: string;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
    baseUrl?: string;
}): Promise<Blob> {
    if ((url && !/^https:\/\//i.test(url)) || !/^[A-Za-z0-9_-]+$/.test(providerId) || !Number.isSafeInteger(index) || index < 0) throw new Error("生成结果标识无效");
    const boundedSignal = () => signal ? combineAbortSignals([signal, AbortSignal.timeout(120_000)]) : AbortSignal.timeout(120_000);
    const qisiVideo = isQisiAPI(baseUrl) && isQisiVideoOrder(providerId);
    if (qisiVideo && (kind !== "video" || index !== 0)) throw new Error("视频订单的结果类型不匹配");
    if (qisiVideo) {
        const response = await openQisiVideoFile(providerId, apiKey, signal, fetchImpl);
        return checkedMediaBlob(response, kind, { orderVideo: true, signal });
    }
    if (url) try {
        // CORS-enabled CDNs can stream directly without routing large media through the website.
        const direct = await fetchImpl(url, { credentials: "omit", referrerPolicy: "no-referrer", signal: boundedSignal() });
        if (direct.ok) return await checkedMediaBlob(direct, kind, { signal });
        await direct.body?.cancel();
    } catch (error) { if (signal?.aborted) throw error; }
    signal?.throwIfAborted();
    const service = likeAIService(baseUrl);
    const artifactKind = isQisiAPI(baseUrl) ? `${kind}s` : kind;
    const path = `${service.prefix}/task/artifact/${encodeURIComponent(providerId)}/${artifactKind}/${index}`;
    const response = await fetchImpl(path, { headers: { [service.header]: service.bearer ? `Bearer ${apiKey}` : apiKey }, credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer", redirect: "error", signal: boundedSignal() });
    if (!response.ok) {
        await response.body?.cancel();
        throw new Error(response.status === 413 ? "生成结果超出网站转发大小限制，可从原结果链接下载。" : "生成结果下载失败");
    }
    return checkedMediaBlob(response, kind, { signal });
}
