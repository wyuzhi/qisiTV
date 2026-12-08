import { nanoid } from "nanoid";

import { NODE_DEFAULT_SIZE } from "@/constant/canvas";
import { audioMetadata } from "@/lib/canvas/canvas-generation-task-sync";
import { mediaResultMetadata } from "@/lib/canvas/canvas-node-semantics";
import { createCanvasNode } from "@/lib/canvas/canvas-project-domain";
import { videoFrameFetchCredentials } from "@/lib/canvas/canvas-video-frame";
import { getActiveUserScope } from "@/lib/user-scope";
import { http } from "@/services/api/request";
import {
    getResourceBlob,
    getResourcePlaybackBlob,
    isResourceUrl,
    ownedResourceStorageKey,
    resourceFileUrl,
    resourceIdFromStorageKey,
    resourceStorageKey,
    uploadResourceFile,
    type RemoteResource,
    type ResourceUploadMeta,
} from "@/services/api/resources";
import { getMediaBlob, resolveMediaUrl, uploadMediaFile, type UploadedFile } from "@/services/file-storage";
import { saveLocalMedia } from "@/services/local-media-repository";
import { primeResourceBlobCache } from "@/services/resource-blob-cache";
import { canDeriveNodeViaBackend, canUseNativeVideoEditTools, deriveNodeSeparatedAudioViaBackend } from "@/services/video-resource-derive";
import { usesBrowserLocalResourceStore } from "@/services/workspace-resource-storage";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData } from "@/types/canvas";
import type { ReferenceAudio, ReferenceVideo } from "@/types/media";

export const NO_VIDEO_AUDIO_TRACK_MESSAGE = "当前视频不包含可提取的音轨";

const DEFAULT_MAX_WAV_SAMPLE_RATE = 24000;
const FALLBACK_LONG_WAV_SAMPLE_RATE = 16000;
const DEFAULT_MAX_WAV_BYTES = 24 * 1024 * 1024;
const SILENT_RMS_FLOOR = 1e-6;

export type DecodedAudioLike = {
    numberOfChannels: number;
    length: number;
    sampleRate: number;
    getChannelData: (channel: number) => Float32Array;
};

export type AudioDecoderContextLike = {
    decodeAudioData: (audioData: ArrayBuffer) => Promise<DecodedAudioLike>;
    close?: () => Promise<void> | void;
};

export type ExtractVideoAudioDeps = {
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
    resolveVideoBlob?: (node: CanvasNodeData, signal?: AbortSignal) => Promise<Blob>;
    createAudioContext?: () => AudioDecoderContextLike;
    uploadAudioResource?: (file: File, kind: "audio", meta?: ResourceUploadMeta) => Promise<RemoteResource>;
    useLocalStore?: () => boolean;
};

export function assertExtractableAudioBuffer(buffer: DecodedAudioLike | null | undefined): asserts buffer is DecodedAudioLike {
    if (
        !buffer
        || !Number.isFinite(buffer.numberOfChannels)
        || buffer.numberOfChannels <= 0
        || !Number.isFinite(buffer.length)
        || buffer.length <= 0
        || !Number.isFinite(buffer.sampleRate)
        || buffer.sampleRate <= 0
    ) {
        throw new Error(NO_VIDEO_AUDIO_TRACK_MESSAGE);
    }

    const channelCount = Math.min(2, buffer.numberOfChannels);
    const stride = Math.max(1, Math.floor(buffer.length / 65536));
    let sumSquares = 0;
    let sampledCount = 0;
    for (let ch = 0; ch < channelCount; ch += 1) {
        const data = buffer.getChannelData(ch);
        for (let index = 0; index < data.length; index += stride) {
            const sample = data[index] || 0;
            sumSquares += sample * sample;
            sampledCount += 1;
        }
    }
    const rms = sampledCount > 0 ? Math.sqrt(sumSquares / sampledCount) : 0;
    if (!Number.isFinite(rms) || rms <= SILENT_RMS_FLOOR) {
        throw new Error(NO_VIDEO_AUDIO_TRACK_MESSAGE);
    }
}

export function encodeAudioBufferToWav(
    buffer: DecodedAudioLike,
    options?: { maxSampleRate?: number; maxBytes?: number },
): Blob {
    assertExtractableAudioBuffer(buffer);
    const maxSampleRate = Math.max(8000, Math.round(options?.maxSampleRate ?? DEFAULT_MAX_WAV_SAMPLE_RATE));
    const maxBytes = Math.max(64 * 1024, Math.round(options?.maxBytes ?? DEFAULT_MAX_WAV_BYTES));
    const durationSeconds = buffer.length / buffer.sampleRate;

    let numChannels = Math.min(2, buffer.numberOfChannels);
    let targetSampleRate = Math.min(Math.round(buffer.sampleRate), maxSampleRate);
    if (Math.ceil(durationSeconds * targetSampleRate) * numChannels * 2 > maxBytes) {
        targetSampleRate = Math.min(targetSampleRate, FALLBACK_LONG_WAV_SAMPLE_RATE);
    }
    if (Math.ceil(durationSeconds * targetSampleRate) * numChannels * 2 > maxBytes) {
        numChannels = 1;
    }

    const channels: Float32Array[] = [];
    for (let ch = 0; ch < numChannels; ch += 1) {
        const sourceChannel = buffer.getChannelData(ch);
        channels.push(
            targetSampleRate === Math.round(buffer.sampleRate)
                ? sourceChannel
                : downsampleChannel(sourceChannel, buffer.sampleRate, targetSampleRate),
        );
    }

    const frameCount = channels[0]?.length ?? 0;
    if (frameCount <= 0) {
        throw new Error(NO_VIDEO_AUDIO_TRACK_MESSAGE);
    }

    const bytesPerSample = 2;
    const blockAlign = numChannels * bytesPerSample;
    const byteRate = targetSampleRate * blockAlign;
    const dataByteLength = frameCount * blockAlign;
    const wavBuffer = new ArrayBuffer(44 + dataByteLength);
    const view = new DataView(wavBuffer);

    writeAscii(view, 0, "RIFF");
    view.setUint32(4, 36 + dataByteLength, true);
    writeAscii(view, 8, "WAVE");
    writeAscii(view, 12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, numChannels, true);
    view.setUint32(24, targetSampleRate, true);
    view.setUint32(28, byteRate, true);
    view.setUint16(32, blockAlign, true);
    view.setUint16(34, 16, true);
    writeAscii(view, 36, "data");
    view.setUint32(40, dataByteLength, true);

    let offset = 44;
    for (let frame = 0; frame < frameCount; frame += 1) {
        for (let ch = 0; ch < numChannels; ch += 1) {
            const raw = channels[ch][frame] || 0;
            const clamped = Math.max(-1, Math.min(1, raw));
            const pcm16 = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
            view.setInt16(offset, pcm16, true);
            offset += 2;
        }
    }

    return new Blob([wavBuffer], { type: "audio/wav" });
}

export function buildExtractedAudioFileName(videoTitle?: string): string {
    const stripped = (videoTitle || "")
        .trim()
        .replace(/\.(mp4|mov|m4v|webm|mkv|avi)$/i, "")
        .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "_")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 64);
    return `${stripped || "video"}-audio.wav`;
}

export async function resolveVideoNodeBinaryBlob(
    node: CanvasNodeData,
    options?: { signal?: AbortSignal; fetchImpl?: typeof fetch },
): Promise<Blob> {
    if (node.type !== CanvasNodeType.Video) {
        throw new Error("仅视频节点支持提取音频");
    }
    const signal = options?.signal;
    signal?.throwIfAborted();

    const content = node.metadata?.content?.trim() || "";
    const storageKey = ownedResourceStorageKey(node.metadata?.storageKey, content);
    if (!content && !storageKey) {
        throw new Error("视频节点为空，无法提取音频");
    }

    if (storageKey) {
        const cached = await getMediaBlob(storageKey).catch(() => null);
        if (cached && cached.size > 0) return cached;

        if (resourceIdFromStorageKey(storageKey)) {
            const directBlob = await getResourceBlob(storageKey, { signal });
            if (directBlob && directBlob.size > 0) return directBlob;
            const playbackBlob = await getResourcePlaybackBlob(storageKey, { signal }).catch(() => null);
            if (playbackBlob && playbackBlob.size > 0) return playbackBlob;
        }
    }

    const resolvedUrl = await resolveMediaUrl(storageKey, content);
    signal?.throwIfAborted();
    if (!resolvedUrl) {
        throw new Error("无法读取视频资源地址");
    }

    if (isResourceUrl(resolvedUrl) || /^\/(?:api\/)?resources\/[^/]+\/file(?:[?#]|$)/.test(resolvedUrl)) {
        const apiPath = resolvedUrl.replace(/^\/api(?=\/resources\/)/, "");
        const response = await http.raw<Blob>({
            method: "get",
            url: apiPath,
            responseType: "blob",
            timeout: 0,
            signal,
        });
        const blob = response.data instanceof Blob ? response.data : new Blob([response.data]);
        if (blob.size > 0) return blob;
        throw new Error("读取到的视频资源为空");
    }

    const fetchImpl = options?.fetchImpl ?? globalThis.fetch;
    const response = await fetchImpl(resolvedUrl, {
        credentials: videoFrameFetchCredentials(resolvedUrl),
        signal,
    });
    if (!response.ok) {
        throw new Error(`视频资源请求失败（${response.status}）`);
    }
    const blob = await response.blob();
    if (!blob.size) {
        throw new Error("读取到的视频资源为空");
    }
    return blob;
}

export async function decodeAudioBufferFromVideoBlob(
    blob: Blob,
    options?: { signal?: AbortSignal; createAudioContext?: () => AudioDecoderContextLike },
): Promise<DecodedAudioLike> {
    options?.signal?.throwIfAborted();
    const rawBuffer = await blob.arrayBuffer();
    options?.signal?.throwIfAborted();
    if (!rawBuffer.byteLength) {
        throw new Error(NO_VIDEO_AUDIO_TRACK_MESSAGE);
    }

    const context = options?.createAudioContext ? options.createAudioContext() : createBrowserAudioContext();
    try {
        let decoded: DecodedAudioLike;
        try {
            decoded = await context.decodeAudioData(rawBuffer.slice(0));
        } catch (error) {
            if (error instanceof DOMException && error.name === "AbortError") throw error;
            throw new Error(NO_VIDEO_AUDIO_TRACK_MESSAGE);
        }
        options?.signal?.throwIfAborted();
        assertExtractableAudioBuffer(decoded);
        return decoded;
    } finally {
        try {
            await context.close?.();
        } catch {
            // Ignore close errors on already-closed AudioContext instances.
        }
    }
}

export async function extractVideoAudioToCanvasNode(
    node: CanvasNodeData,
    existingNodes: CanvasNodeData[],
    deps?: ExtractVideoAudioDeps,
): Promise<{ audioNode: CanvasNodeData; connection: CanvasConnection; durationMs: number }> {
    const signal = deps?.signal;
    signal?.throwIfAborted();

    const videoBlob = deps?.resolveVideoBlob
        ? await deps.resolveVideoBlob(node, signal)
        : await resolveVideoNodeBinaryBlob(node, { signal, fetchImpl: deps?.fetchImpl });
    const decoded = await decodeAudioBufferFromVideoBlob(videoBlob, {
        signal,
        createAudioContext: deps?.createAudioContext,
    });
    const durationMs = Math.max(1, Math.round((decoded.length / decoded.sampleRate) * 1000));
    const wavBlob = encodeAudioBufferToWav(decoded);
    const fileName = buildExtractedAudioFileName(node.title);
    const wavFile = new File([wavBlob], fileName, { type: "audio/wav" });
    signal?.throwIfAborted();

    const uploaded = await persistExtractedWavFile(wavFile, durationMs, node.id, deps);
    signal?.throwIfAborted();

    const audioSpec = NODE_DEFAULT_SIZE[CanvasNodeType.Audio];
    const existingCount = existingNodes.filter((item) => item.metadata?.audioExtractSourceNodeId === node.id).length;
    const outputLeft = node.position.x + node.width + 96;
    const outputTop = node.position.y + existingCount * (audioSpec.height + 32);

    const audioNode = createCanvasNode(
        CanvasNodeType.Audio,
        {
            x: outputLeft + audioSpec.width / 2,
            y: outputTop + audioSpec.height / 2,
        },
        mediaResultMetadata("derived", {
            ...audioMetadata(uploaded),
            prompt: `从「${node.title || "视频"}」提取的纯音频`,
            status: "success",
            audioExtractSourceNodeId: node.id,
            audioExtractStartMs: 0,
            audioExtractEndMs: durationMs,
        }),
    );
    audioNode.title = `${node.title || "视频"} · 音频`;

    const connection: CanvasConnection = {
        id: nanoid(),
        fromNodeId: node.id,
        toNodeId: audioNode.id,
    };

    return { audioNode, connection, durationMs };
}

async function persistExtractedWavFile(
    wavFile: File,
    durationMs: number,
    sourceNodeId: string,
    deps?: ExtractVideoAudioDeps,
): Promise<UploadedFile> {
    const useLocal = deps?.useLocalStore ? deps.useLocalStore() : usesBrowserLocalResourceStore();
    if (useLocal && !deps?.uploadAudioResource) {
        const localKey = `audio:${getActiveUserScope()}:${nanoid()}`;
        const objectUrl = URL.createObjectURL(wavFile);
        try {
            await saveLocalMedia(localKey, wavFile, objectUrl);
        } catch (error) {
            URL.revokeObjectURL(objectUrl);
            throw error;
        }
        return {
            url: objectUrl,
            storageKey: localKey,
            bytes: wavFile.size,
            mimeType: "audio/wav",
            durationMs,
        };
    }

    const uploader = deps?.uploadAudioResource ?? ((file: File, kind: "audio", meta?: ResourceUploadMeta) => uploadResourceFile(file, kind, meta));
    const idempotencyKey = `video-audio-wav:${getActiveUserScope()}:${sourceNodeId}:${nanoid()}`;
    const resource = await uploader(wavFile, "audio", {
        fileName: wavFile.name,
        durationMs,
        idempotencyKey,
    });
    const storageKey = resourceStorageKey(resource.id);
    await primeResourceBlobCache(storageKey, wavFile).catch(() => undefined);
    return {
        url: resource.publicUrl || resourceFileUrl(resource.id),
        storageKey,
        bytes: resource.size || wavFile.size,
        mimeType: resource.mimeType || "audio/wav",
        durationMs: resource.durationMs || durationMs,
    };
}

function createBrowserAudioContext(): AudioDecoderContextLike {
    const AudioContextCtor =
        globalThis.AudioContext
        || (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioContextCtor) {
        throw new Error("当前运行环境不支持音频解码");
    }
    return new AudioContextCtor();
}

function downsampleChannel(source: Float32Array, sourceRate: number, targetRate: number): Float32Array {
    if (targetRate >= sourceRate) return source;
    const ratio = sourceRate / targetRate;
    const targetLength = Math.max(1, Math.floor(source.length / ratio));
    const output = new Float32Array(targetLength);
    for (let i = 0; i < targetLength; i += 1) {
        const start = Math.floor(i * ratio);
        const end = Math.min(source.length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
        let sum = 0;
        for (let j = start; j < end; j += 1) {
            sum += source[j] || 0;
        }
        output[i] = sum / (end - start);
    }
    return output;
}

function writeAscii(view: DataView, offset: number, text: string) {
    for (let index = 0; index < text.length; index += 1) {
        view.setUint8(offset + index, text.charCodeAt(index));
    }
}

export type ExtractVideoToolAudioDeps = {
    canDeriveViaBackend?: typeof canDeriveNodeViaBackend;
    deriveViaBackend?: typeof deriveNodeSeparatedAudioViaBackend;
    extractViaFFmpeg?: (source: { url?: string; storageKey?: string }, range?: undefined, durationMs?: number) => Promise<Blob>;
    uploadAudio?: typeof uploadMediaFile;
};

/**
 * Extract an upstream-compatible MP3/WAV audio track from a video node (or ReferenceVideo)
 * for audio-only media tools such as stem separation using the local Go FFmpeg backend.
 */
export async function extractReferenceAudioFromVideoForTool(
    params: {
        sourceNode?: CanvasNodeData;
        videoRef?: ReferenceVideo;
        projectId: string;
        clientOperationId: string;
        signal?: AbortSignal;
    },
    deps?: ExtractVideoToolAudioDeps,
): Promise<ReferenceAudio> {
    const { sourceNode, videoRef, projectId, clientOperationId, signal } = params;
    signal?.throwIfAborted();
    const videoNode = sourceNode?.type === CanvasNodeType.Video ? sourceNode : undefined;
    const backendVideoNode: CanvasNodeData | undefined =
        videoNode ??
        (videoRef && (videoRef.storageKey || videoRef.url)
            ? {
                  id: videoRef.id || clientOperationId,
                  type: CanvasNodeType.Video,
                  title: videoRef.name || "视频",
                  position: { x: 0, y: 0 },
                  width: 360,
                  height: 220,
                  metadata: {
                      storageKey: videoRef.storageKey,
                      content: videoRef.url,
                      durationMs: videoRef.durationMs,
                  },
              }
            : undefined);
    const canDerive = deps?.canDeriveViaBackend ?? ((n: CanvasNodeData) => canUseNativeVideoEditTools() && Boolean(n.metadata?.content || n.metadata?.storageKey));
    if (backendVideoNode && canDerive(backendVideoNode)) {
        const derive = deps?.deriveViaBackend ?? deriveNodeSeparatedAudioViaBackend;
        const derived = await derive(backendVideoNode, {
            idempotencyKey: `stem-video-audio:${projectId}:${backendVideoNode.id}:${clientOperationId}`,
            signal,
            canvasId: projectId,
        });
        if (derived?.audio) {
            signal?.throwIfAborted();
            return {
                id: backendVideoNode.id,
                sourceNodeId: videoNode?.id,
                name: `${backendVideoNode.title || "视频"} · 音轨`,
                type: derived.audio.mimeType || "audio/mpeg",
                url: derived.audio.url,
                storageKey: derived.audio.storageKey,
                durationMs: derived.durationMs || derived.audio.durationMs || backendVideoNode.metadata?.durationMs,
            };
        }
    }

    const url = videoRef?.url || videoNode?.metadata?.content?.trim() || "";
    const storageKey = videoRef?.storageKey || videoNode?.metadata?.storageKey?.trim() || "";
    if (!url && !storageKey) {
        throw new Error("视频节点为空，无法提取音频进行声音分离");
    }
    if (!deps?.extractViaFFmpeg) {
        throw new Error("提取视频参考音轨需要后端本地 FFmpeg 引擎支持，请确认视频已保存到本地资源库");
    }
    const durationMs = videoRef?.durationMs ?? videoNode?.metadata?.durationMs;
    const blob = await deps.extractViaFFmpeg({ url, storageKey }, undefined, durationMs);
    signal?.throwIfAborted();
    const upload = deps?.uploadAudio ?? uploadMediaFile;
    const uploaded = await upload(blob, "audio");
    signal?.throwIfAborted();
    return {
        id: videoNode?.id || videoRef?.id || clientOperationId,
        sourceNodeId: videoNode?.id,
        name: `${videoNode?.title || videoRef?.name || "视频"} · 音轨`,
        type: uploaded.mimeType || blob.type || "audio/mpeg",
        url: uploaded.url,
        storageKey: uploaded.storageKey,
        durationMs: uploaded.durationMs || durationMs,
    };
}
