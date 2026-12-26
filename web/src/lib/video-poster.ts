import { readLocalMovieInfo, readMovieAudio } from "@/lib/iso-bmff";
import { videoFrameSeekSeconds, waitForPresentedVideoFrame } from "@/lib/canvas/canvas-video-frame";
import { isUndecodableVideoTrack } from "@/lib/video-player-policy";

export type CapturedVideoPoster = {
    width: number;
    height: number;
    durationMs?: number;
    hasAudio?: boolean;
    poster?: Blob;
    capturedAtMs?: number;
};

type CaptureVideoPosterOptions = {
    signal?: AbortSignal;
    maxWidth?: number;
    timeoutMs?: number;
};

const MAX_MP4_AUDIO_PROBE_BYTES = 32 * 1024 * 1024;
const MP4_AUDIO_PROBE_RANGE_BYTES = 1024 * 1024;

const videoAudioProbeCache = new Map<string, Promise<boolean | undefined>>();

let captureQueue: Promise<void> = Promise.resolve();

/** Serializes browser video decoding so batch uploads and poster hydration never fan out decoders. */
export function captureVideoPoster(source: string, options: CaptureVideoPosterOptions = {}) {
    const capture = captureQueue.then(() => captureVideoPosterNow(source, options));
    captureQueue = capture.then(() => undefined, () => undefined);
    return capture;
}

function captureVideoPosterNow(source: string, options: CaptureVideoPosterOptions) {
    return new Promise<CapturedVideoPoster>((resolve, reject) => {
        const signal = options.signal;
        if (signal?.aborted) {
            reject(abortError());
            return;
        }

        const video = document.createElement("video");
        const fallback = { width: 1280, height: 720 };
        let settled = false;
        let metadata: Omit<CapturedVideoPoster, "poster"> = fallback;

        const cleanup = () => {
            window.clearTimeout(timeoutId);
            signal?.removeEventListener("abort", handleAbort);
            video.onloadedmetadata = null;
            video.onloadeddata = null;
            video.onerror = null;
            video.pause();
            video.removeAttribute("src");
            video.load();
        };
        const finish = (result: CapturedVideoPoster) => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(result);
        };
        const fail = (error: Error) => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(error);
        };
        const readMetadata = () => {
            metadata = {
                width: video.videoWidth || fallback.width,
                height: video.videoHeight || fallback.height,
                durationMs: Number.isFinite(video.duration) ? Math.round(video.duration * 1000) : undefined,
                hasAudio: detectVideoAudioTrack(video),
            };
        };
        const handleAbort = () => fail(abortError());
        const timeoutId = window.setTimeout(() => finish(metadata), options.timeoutMs ?? 15_000);

        signal?.addEventListener("abort", handleAbort, { once: true });
        video.preload = "auto";
        video.muted = true;
        video.playsInline = true;
        if (isCrossOriginHttpUrl(source)) video.crossOrigin = "anonymous";
        video.onloadedmetadata = () => {
            readMetadata();
            if (isUndecodableVideoTrack(video)) finish(metadata);
        };
        video.onerror = () => finish(metadata);
        video.onloadeddata = () => {
            readMetadata();
            if (isUndecodableVideoTrack(video)) {
                finish(metadata);
                return;
            }
            if (signal?.aborted) {
                fail(abortError());
                return;
            }
            void prepareVideoPosterFrame(video, 0, signal)
                .then(async () => {
                    const canvas = document.createElement("canvas");
                    const first = await capturePresentedVideoPoster(video, canvas, options);
                    if (first.poster && isMostlyBlackCanvas(canvas) && Number.isFinite(video.duration) && video.duration > 0.25) {
                        const fallbackMs = Math.min(350, Math.max(120, Math.round(video.duration * 1000 * 0.15)));
                        await prepareVideoPosterFrame(video, fallbackMs, signal);
                        return capturePresentedVideoPoster(video, canvas, options);
                    }
                    return first;
                })
                .then((captured) => finish({ ...metadata, ...captured }))
                .catch((error) => {
                    if (error instanceof DOMException && error.name === "AbortError") fail(error);
                    else finish(metadata);
                });
        };
        video.src = source;
        video.load();
    });
}

async function prepareVideoPosterFrame(video: HTMLVideoElement, targetMs = 0, signal?: AbortSignal) {
    const targetSeconds = videoFrameSeekSeconds(targetMs, video.duration * 1000);
    if (Math.abs(video.currentTime - targetSeconds) <= 0.0005) return;
    await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
            video.removeEventListener("seeked", handleSeeked);
            video.removeEventListener("error", handleError);
            signal?.removeEventListener("abort", handleAbort);
        };
        const finish = (error?: Error) => {
            cleanup();
            if (error) reject(error);
            else resolve();
        };
        const handleSeeked = () => finish();
        const handleError = () => finish(new Error("Video poster seek failed"));
        const handleAbort = () => finish(abortError());
        video.addEventListener("seeked", handleSeeked, { once: true });
        video.addEventListener("error", handleError, { once: true });
        signal?.addEventListener("abort", handleAbort, { once: true });
        video.currentTime = targetSeconds;
    });
}

export function isMostlyBlackCanvas(canvas: HTMLCanvasElement): boolean {
    try {
        const context = canvas.getContext("2d");
        if (!context || typeof context.getImageData !== "function" || canvas.width <= 0 || canvas.height <= 0) return false;
        const { data, width, height } = context.getImageData(0, 0, canvas.width, canvas.height);
        if (!data || !data.length) return false;
        const cols = Math.min(8, width);
        const rows = Math.min(8, height);
        let luminanceSum = 0;
        let maxLuminance = 0;
        let samples = 0;
        for (let r = 0; r < rows; r += 1) {
            const y = Math.min(height - 1, Math.floor(((r + 0.5) * height) / rows));
            for (let c = 0; c < cols; c += 1) {
                const x = Math.min(width - 1, Math.floor(((c + 0.5) * width) / cols));
                const idx = (y * width + x) * 4;
                const lum = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
                luminanceSum += lum;
                if (lum > maxLuminance) maxLuminance = lum;
                samples += 1;
            }
        }
        return samples > 0 && luminanceSum / samples < 6 && maxLuminance < 16;
    } catch {
        return false;
    }
}

export async function capturePresentedVideoPoster(
    video: HTMLVideoElement,
    canvas: HTMLCanvasElement,
    options: Pick<CaptureVideoPosterOptions, "maxWidth" | "timeoutMs"> = {},
): Promise<CapturedVideoPoster> {
    await waitForPresentedVideoFrame(video, Math.min(options.timeoutMs ?? 1_500, 1_500));
    const width = video.videoWidth || 1280;
    const height = video.videoHeight || 720;
    const maxWidth = Math.max(1, options.maxWidth ?? 400);
    canvas.width = Math.max(1, Math.min(width, maxWidth));
    canvas.height = Math.max(1, Math.round(canvas.width * height / Math.max(1, width)));
    const context = canvas.getContext("2d");
    if (!context) return { width, height };
    context.fillStyle = "#000";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    const poster = await new Promise<Blob | undefined>((resolve) => canvas.toBlob((blob) => resolve(blob || undefined), "image/jpeg", 0.82));
    return {
        width,
        height,
        durationMs: Number.isFinite(video.duration) ? Math.round(video.duration * 1000) : undefined,
        hasAudio: detectVideoAudioTrack(video),
        poster,
        capturedAtMs: Math.round(video.currentTime * 1000),
    };
}

function isCrossOriginHttpUrl(source: string) {
    try {
        const url = new URL(source, window.location.href);
        return /^https?:$/.test(url.protocol) && url.origin !== window.location.origin;
    } catch {
        return false;
    }
}

/** Audio track inspection is not standardized across browsers. */
export function detectVideoAudioTrack(video: HTMLMediaElement, options?: { allowCaptureStream?: boolean }): boolean | undefined {
    const tracks = (video as HTMLVideoElement & { audioTracks?: { length: number } }).audioTracks;
    if (tracks && typeof tracks.length === "number") {
        // A zero-length list before media data is loaded can mean that the
        // browser has not populated its native track list yet.
        if (tracks.length > 0) return true;
        // Do not treat an empty list as proof of silence. Chromium-based
        // browsers can expose AudioTrackList while leaving it empty even for
        // a video that has an audio stream; continue with the other probes.
    }

    const mozHasAudio = (video as HTMLVideoElement & { mozHasAudio?: boolean }).mozHasAudio;
    if (typeof mozHasAudio === "boolean") return mozHasAudio;

    // Chromium and WebKit expose this legacy counter on media elements. It is
    // meaningful once media data is available; before that point zero only
    // means that decoding has not started yet.
    const webkitAudioDecodedByteCount = (video as HTMLVideoElement & { webkitAudioDecodedByteCount?: number }).webkitAudioDecodedByteCount;
    if (typeof webkitAudioDecodedByteCount === "number" && video.readyState >= 3 && webkitAudioDecodedByteCount > 0) return true;

    if (options?.allowCaptureStream === false) return undefined;

    const captureStream = (video as HTMLVideoElement & { captureStream?: () => MediaStream }).captureStream;
    if (typeof captureStream === "function") {
        try {
            const stream = captureStream.call(video);
            const hasTrack = stream.getAudioTracks().length > 0;
            stream.getTracks?.().forEach((track) => track.stop());
            if (hasTrack) return true;
        } catch {
            // Some browsers expose captureStream but reject it for remote media.
        }
    }
    return undefined;
}

/**
 * Inspects the ISO-BMFF track headers without decoding the media. This is a
 * bounded fallback for local MP4/MOV uploads where browsers expose no audio
 * track API. Remote sources are intentionally not fetched by this helper.
 */
export async function detectVideoAudioTrackFromBlob(blob: Blob): Promise<boolean | undefined> {
    if (!isIsoBmffVideoType(blob.type)) return undefined;
    return (await readLocalMovieInfo(blob))?.hasAudio;
}

/**
 * Probes a remote MP4/MOV without downloading the whole file when possible.
 * The browser media element does not expose a portable audio-track API, while
 * LibTV assets are CORS-enabled and expose ISO-BMFF headers through Range.
 */
export function detectVideoAudioTrackFromUrl(source: string, signal?: AbortSignal) {
    const normalized = source.trim();
    if (!normalized || videoAudioProbeCache.has(normalized)) return videoAudioProbeCache.get(normalized) || Promise.resolve(undefined);
    const probe = probeVideoAudioUrl(normalized, signal)
        .then((result) => {
            if (result === undefined) videoAudioProbeCache.delete(normalized);
            return result;
        })
        .catch(() => {
            videoAudioProbeCache.delete(normalized);
            return undefined;
        });
    videoAudioProbeCache.set(normalized, probe);
    return probe;
}

async function probeVideoAudioUrl(source: string, signal?: AbortSignal): Promise<boolean | undefined> {
    if (!isLikelyIsoBmffVideoUrl(source)) return undefined;
    const first = await fetchVideoRange(source, 0, MP4_AUDIO_PROBE_RANGE_BYTES - 1, signal);
    if (!first) return undefined;
    const firstResult = readMovieAudio(first.bytes);
    if (firstResult !== undefined) return firstResult;

    const totalBytes = first.totalBytes;
    if (totalBytes && totalBytes > MP4_AUDIO_PROBE_RANGE_BYTES) {
        const tailStart = Math.max(0, totalBytes - MP4_AUDIO_PROBE_RANGE_BYTES);
        const tail = await fetchVideoRange(source, tailStart, totalBytes - 1, signal);
        const tailResult = tail ? readMovieAudio(tail.bytes, true) : undefined;
        if (tailResult !== undefined) return tailResult;
    }

    return undefined;
}

async function fetchVideoRange(source: string, start: number, end: number, signal?: AbortSignal) {
    const response = await fetch(source, { headers: { Range: `bytes=${start}-${end}` }, signal, cache: "force-cache" });
    if (!response.ok) return undefined;
    const declaredLength = Number(response.headers.get("content-length"));
    const limit = response.status === 206 ? MP4_AUDIO_PROBE_RANGE_BYTES : MAX_MP4_AUDIO_PROBE_BYTES;
    if (!response.body || declaredLength > limit) {
        await response.body?.cancel();
        return undefined;
    }
    // 部分源站忽略 Range 或没有 Content-Length，仍按实际收到的字节数限制内存。
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            length += value.byteLength;
            if (length > limit) {
                await reader.cancel();
                return undefined;
            }
            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }
    const bytes = new Uint8Array(length);
    let written = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, written);
        written += chunk.length;
    }
    const contentRange = response.headers.get("content-range") || "";
    const rangeMatch = /bytes\s+\d+-\d+\/(\d+)/i.exec(contentRange);
    const totalBytes = rangeMatch ? Number(rangeMatch[1]) : Number.isFinite(declaredLength) ? declaredLength : undefined;
    return { bytes, totalBytes };
}

function isIsoBmffVideoType(mimeType: string) {
    const normalized = mimeType.toLowerCase().split(";", 1)[0].trim();
    return normalized === "video/mp4" || normalized === "video/quicktime" || normalized === "application/mp4";
}

function isLikelyIsoBmffVideoUrl(source: string) {
    try {
        const baseUrl = typeof window === "undefined" ? "http://localhost" : window.location?.href || "http://localhost";
        const url = new URL(source, baseUrl);
        return /\.(mp4|m4v|mov)(?:$|[?#])/i.test(url.pathname + url.search);
    } catch {
        return false;
    }
}

function abortError() {
    return new DOMException("Video poster capture aborted", "AbortError");
}
