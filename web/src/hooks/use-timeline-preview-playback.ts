import { useEffect, useRef, type RefObject } from "react";
import type { CanvasNodeData } from "@/types/canvas";
import type { TimelineClip, TimelineTrack } from "@/types/timeline";
import { resolvePreviewCrossfade } from "@/lib/timeline/timeline-canonical-plan";
import { getTimelineClipTitle, getTimelinePreviewMediaSource, resolveActiveVisualClip } from "@/lib/timeline/timeline-view";
import { resolveMediaUrl } from "@/services/file-storage";
import { cacheResourceObjectUrl } from "@/services/resource-blob-cache";
import { resourceIdFromStorageKey } from "@/services/api/resources";

export type TimelinePreviewPlaybackOptions = {
    clips: TimelineClip[];
    tracks: TimelineTrack[];
    nodes: CanvasNodeData[];
    playheadMs: number;
    seekSeq?: number;
    playing: boolean;
    durationMs?: number;
    videoRef: RefObject<HTMLVideoElement | null>;
    activeVideoClipId: string | null;
    outgoingVideoRef?: RefObject<HTMLVideoElement | null>;
    outgoingVideoClipId?: string | null;
    fps?: number;
    onPlayheadChange: (ms: number) => void;
    onRequestPause: () => void;
    onPlaybackError: (message: string) => void;
};

type AudioRecord = { clip: TimelineClip; element: HTMLAudioElement; identity: string; disposed: boolean; error: boolean; loaded: () => void; failed: () => void };
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

type VideoTiming = { durationMs: number; gain: number };
type PreviewVideo = { clip: TimelineClip; element: HTMLVideoElement | null; timing: VideoTiming };

async function sourceUrl(source: ReturnType<typeof getTimelinePreviewMediaSource>) {
    if (resourceIdFromStorageKey(source.storageKey)) {
        const cached = await cacheResourceObjectUrl(source.storageKey).catch(() => "");
        if (cached) return cached;
    }
    return resolveMediaUrl(source.storageKey, source.fallback);
}

/** Same linear, sequential fade envelopes used by the two timeline exporters. */
export function timelinePreviewGain(clip: TimelineClip, timeMs: number, durationMs = clip.durationMs): number {
    const local = clamp(timeMs - clip.startMs, 0, durationMs);
    const fadeIn = Math.min(durationMs, Math.max(0, clip.fadeInMs || 0));
    const fadeOut = Math.min(durationMs, Math.max(0, clip.fadeOutMs || 0));
    return (clip.volume ?? 1) * (fadeIn ? Math.min(1, local / fadeIn) : 1) * (fadeOut ? Math.min(1, (durationMs - local) / fadeOut) : 1);
}

class TimelinePreviewPlayback {
    private options: TimelinePreviewPlaybackOptions;
    private audios = new Map<string, AudioRecord>();
    private position = 0;
    private running = false;
    private requestedPlaying = false;
    private disposed = false;
    private frame: number | null = null;
    private lastTick: number | null = null;
    private lastPublishAt = 0;
    private lastReceivedPlayheadMs: number | null = null;
    private lastSeekSeq: number | undefined = undefined;
    private pendingElements = new WeakSet<HTMLMediaElement>();
    // 素材加载失败只降级该片段：失败片段退出就绪门槛，避免时钟永久卡在缓冲，
    // 同时不再像以前那样暂停全部媒体（用户看到的是「整条时间线一个素材都不能播放」）。
    private failedVideoClips = new Set<string>();
    private reportedClips = new Set<string>();

    constructor(options: TimelinePreviewPlaybackOptions) { this.options = options; }

    private duration() { return Math.max(0, this.options.durationMs ?? this.options.clips.reduce((end, clip) => Math.max(end, clip.startMs + clip.durationMs), 0)); }
    private track(clip: TimelineClip) { return this.options.tracks.find(track => track.id === clip.trackId); }
    private active(clip: TimelineClip, durationMs = clip.durationMs) { return this.position >= clip.startMs && this.position < clip.startMs + durationMs && this.track(clip)?.visible !== false; }

    update(options: TimelinePreviewPlaybackOptions) {
        const videoChanged = this.options.activeVideoClipId !== options.activeVideoClipId ||
            Boolean(options.outgoingVideoClipId && this.options.outgoingVideoClipId !== options.outgoingVideoClipId);
        this.options = options;
        const requested = clamp(options.playheadMs, 0, this.duration());
        const explicitSeek = options.seekSeq !== undefined && options.seekSeq !== this.lastSeekSeq;
        const firstMount = this.lastReceivedPlayheadMs === null;
        const pausedDrift = !this.running && !options.playing && Math.abs(requested - this.position) > 1;
        // 播放期间由时钟单一持有进度，父组件回流的旧 playheadMs 一律忽略，
        // 仅接受显式 seekSeq 变更或暂停态拖拽；未传 seekSeq 的旧调用方退回 prop 变更检测。
        const legacyUnsequencedSeek =
            options.seekSeq === undefined &&
            !firstMount &&
            Math.abs(requested - this.lastReceivedPlayheadMs!) > 1 &&
            Math.abs(requested - this.position) > 1;
        let externalSeek = firstMount || explicitSeek || pausedDrift || legacyUnsequencedSeek;
        this.lastReceivedPlayheadMs = requested;
        this.lastSeekSeq = options.seekSeq;
        if (externalSeek && Math.abs(requested - this.position) > 1) {
            this.position = requested;
            this.lastTick = null;
        }
        this.reconcileAudio();
        if (options.playing !== this.requestedPlaying) {
            this.requestedPlaying = options.playing;
            if (options.playing) {
                if (this.position >= this.duration()) { this.position = 0; externalSeek = true; this.publish(); }
                this.running = this.duration() > 0;
                this.lastTick = null;
                // 每次（重新）起播都重新报告仍然失败的片段：预览按钮会先清空提示，
                // 不重置这里，第二次播放就会在没有提示的情况下继续静默跳过失败片段。
                this.reportedClips.clear();
                if (this.running && this.frame === null) this.frame = requestAnimationFrame(this.tick);
            } else this.pause();
        }
        this.sync(externalSeek, videoChanged);
    }

    private publish() {
        // Keep the view on the same side of an integer clip boundary as the media clock.
        this.options.onPlayheadChange(Math.floor(this.position));
    }

    private tick = (now: number) => {
        this.frame = null;
        if (!this.running || this.disposed) return;
        // Advance a running clock before correcting drift. A throttled frame
        // must not seek playing media back to the previous frame's position.
        if (!this.ready()) {
            this.sync(false);
            this.lastTick = now;
            if (this.running) this.frame = requestAnimationFrame(this.tick);
            return;
        }
        let next = this.lastTick === null ? this.position : Math.min(this.duration(), this.position + Math.max(0, now - this.lastTick));
        const boundary = this.options.clips.filter(clip => clip.kind === "audio" || clip.kind === "video" || clip.kind === "image").flatMap(clip => [clip.startMs, clip.startMs + clip.durationMs]).filter(time => time > this.position && time <= next).sort((a, b) => a - b)[0];
        if (boundary !== undefined) next = boundary;
        this.position = next;
        this.lastTick = now;
        this.sync(false);
        if (!this.running) return;
        if (this.position >= this.duration()) { this.publish(); this.pause(); this.options.onRequestPause(); return; }
        // Publish a boundary once so the parent mounts the next video. While it
        // buffers, subsequent ticks hold this exact position and publish nothing.
        if (boundary !== undefined || now - this.lastPublishAt >= 33) { this.lastPublishAt = now; this.publish(); }
        this.frame = requestAnimationFrame(this.tick);
    };

    private failed(clip: TimelineClip, record?: AudioRecord) {
        return record?.error === true || this.failedVideoClips.has(clip.id);
    }

    private previewVideos(): PreviewVideo[] {
        const { clips, tracks, fps, videoRef, activeVideoClipId, outgoingVideoRef, outgoingVideoClipId } = this.options;
        const incoming = resolveActiveVisualClip(clips, tracks, this.position);
        const crossfade = outgoingVideoRef ? resolvePreviewCrossfade(incoming, clips, tracks, this.position, fps) : null;
        const videos: PreviewVideo[] = [];
        if (incoming?.kind === "video") {
            videos.push({
                clip: incoming,
                element: activeVideoClipId === incoming.id ? videoRef.current : null,
                timing: { durationMs: incoming.durationMs, gain: crossfade?.progress ?? 1 },
            });
        }
        if (crossfade?.outgoing.kind === "video" && incoming) {
            const outgoing = crossfade.outgoing;
            videos.push({
                clip: outgoing,
                element: outgoingVideoClipId === outgoing.id ? outgoingVideoRef?.current ?? null : null,
                timing: { durationMs: incoming.startMs + crossfade.durationMs - outgoing.startMs, gain: 1 - crossfade.progress },
            });
        }
        return videos;
    }

    private videosReady(predicate: (element: HTMLVideoElement | null) => boolean) {
        return this.previewVideos().every(({ clip, element }) => this.failedVideoClips.has(clip.id) || predicate(element));
    }

    private ready() {
        const ready = (element: HTMLMediaElement | null) => Boolean(
            element?.src &&
            (element.ended ||
                (!element.paused &&
                    !this.pendingElements.has(element) &&
                    (element.readyState >= 2 || (!element.seeking && element.readyState >= 1)))),
        );
        for (const record of this.audios.values()) if (!this.failed(record.clip, record) && this.active(record.clip) && !this.track(record.clip)?.muted && !ready(record.element)) return false;
        return this.videosReady(ready);
    }

    private prepared() {
        const loaded = (element: HTMLMediaElement | null) => Boolean(element?.src && element.readyState >= 2);
        for (const record of this.audios.values()) if (!this.failed(record.clip, record) && this.active(record.clip) && !this.track(record.clip)?.muted && !loaded(record.element)) return false;
        return this.videosReady(loaded);
    }

    private pause() {
        this.running = false;
        if (this.frame !== null) cancelAnimationFrame(this.frame);
        this.frame = null;
        this.lastTick = null;
        for (const record of this.audios.values()) record.element.pause();
        this.options.videoRef.current?.pause();
        this.options.outgoingVideoRef?.current?.pause();
    }

    private fail(message: string) {
        if (!this.running || this.disposed) return;
        this.pause();
        this.publish();
        this.options.onPlaybackError(message);
        this.options.onRequestPause();
    }

    /**
     * 片段级降级提示：只说明哪个素材没载入，不暂停其它媒体。
     * 与 fail() 的区别是不改播放状态——素材缺失时把整条预览停掉，用户连正常素材也看不到，
     * 而「重新打开剪辑」并不能修复素材本身。
     */
    private reportClipFailure(clip: TimelineClip, durationMs = clip.durationMs) {
        if (this.reportedClips.has(clip.id)) return;
        if (!this.running || this.disposed || !this.active(clip, durationMs)) return;
        // 静音抑制只针对音频：视频轨静音只是关掉声音，画面被跳过时仍必须明确告知。
        if (clip.kind === "audio" && this.track(clip)?.muted) return;
        this.reportedClips.add(clip.id);
        const title = getTimelineClipTitle(clip, this.options.nodes) || "未命名片段";
        this.options.onPlaybackError(clip.kind === "audio"
            ? `音轨「${title}」未能载入，已跳过该片段，其他轨道继续播放。`
            : `视频「${title}」未能载入，已跳过画面，音轨继续播放。`);
    }

    private reconcileAudio() {
        const keep = new Set<string>();
        for (const clip of this.options.clips) {
            if (clip.kind !== "audio") continue;
            keep.add(clip.id);
            const source = getTimelinePreviewMediaSource(clip, this.options.nodes);
            const identity = JSON.stringify(source);
            const previous = this.audios.get(clip.id);
            if (previous?.identity === identity) { previous.clip = clip; continue; }
            if (previous) this.release(previous);
            // 换了素材地址就允许重新报告：新地址可能同样载入失败。
            this.reportedClips.delete(clip.id);
            const element = new Audio();
            element.preload = "auto";
            const record: AudioRecord = { clip, element, identity, disposed: false, error: false, loaded: () => this.syncAudio(record, true), failed: () => { record.error = true; } };
            element.addEventListener("loadedmetadata", record.loaded);
            element.addEventListener("error", record.failed);
            this.audios.set(clip.id, record);
            void sourceUrl(source).then(url => {
                if (record.disposed || this.disposed) return;
                if (!url) { record.failed(); return; }
                element.src = url;
                element.load();
            }).catch(record.failed);
        }
        for (const [id, record] of this.audios) if (!keep.has(id)) { this.release(record); this.audios.delete(id); }
    }

    private apply(element: HTMLMediaElement, clip: TimelineClip, forceSeek: boolean, record?: AudioRecord, timing?: VideoTiming) {
        const durationMs = timing?.durationMs ?? clip.durationMs;
        const active = this.active(clip, durationMs);
        const muted = this.track(clip)?.muted === true;
        // 素材没载入：只跳过这个片段本身，让视频与其它音轨继续走同一个时钟。
        if (this.failed(clip, record)) {
            element.pause();
            this.reportClipFailure(clip, durationMs);
            return;
        }
        const speed = typeof clip.speed === "number" && Number.isFinite(clip.speed) && clip.speed >= 0.25 && clip.speed <= 4 ? clip.speed : 1;
        const shouldPlay = active && (clip.kind === "video" || !muted) && this.running && this.prepared();
        element.muted = muted;
        if (Math.abs(element.playbackRate - speed) > 0.001) element.playbackRate = speed;
        const gain = timelinePreviewGain(clip, this.position, durationMs) * (timing?.gain ?? 1);
        element.volume = clamp(gain, 0, 1);
        // A source can finish between throttled animation frames. Let the
        // clock reach its clip boundary without seeking and replaying the tail.
        if (element.ended && !forceSeek) return;
        if (element.readyState >= 1 && (active || forceSeek)) {
            const sourceMs = (clip.sourceStartMs || 0) + clamp(this.position - clip.startMs, 0, durationMs) * speed;
            const maxTime = Number.isFinite(element.duration) ? Math.max(0, element.duration - 0.001) : sourceMs / 1000;
            const target = Math.min(sourceMs / 1000, maxTime);
            if (forceSeek || Math.abs(element.currentTime - target) > 0.12) element.currentTime = target;
        }
        if (!shouldPlay) { element.pause(); return; }
        if (!element.src || element.readyState < 2 || !element.paused || this.pendingElements.has(element)) return;
        this.pendingElements.add(element);
        void element.play().then(() => {
            if (this.disposed || record?.disposed || !this.running || !this.active(clip, durationMs) || (clip.kind !== "video" && this.track(clip)?.muted)) element.pause();
        }).catch(() => {
            if (!this.disposed && !record?.disposed && this.running && this.active(clip, durationMs) && (clip.kind === "video" || !this.track(clip)?.muted)) this.fail("预览未能播放，请再次点击播放重试。");
        }).finally(() => { this.pendingElements.delete(element); });
    }

    private syncAudio(record: AudioRecord, forceSeek: boolean) { if (!record.disposed && !this.disposed) this.apply(record.element, record.clip, forceSeek, record); }
    private sync(forceSeek: boolean, videoChanged = false) {
        for (const record of this.audios.values()) this.syncAudio(record, forceSeek);
        this.syncVideoMetadata(forceSeek || videoChanged);
    }

    markVideoSourceFailed(clipId: string) {
        this.failedVideoClips.add(clipId);
        this.syncVideoMetadata(false);
    }

    syncVideoMetadata = (forceSeek = true) => {
        const videos = this.previewVideos();
        for (const element of [this.options.videoRef.current, this.options.outgoingVideoRef?.current]) {
            if (element && !videos.some((video) => video.element === element)) element.pause();
        }
        for (const { clip, element } of videos) {
            if (element?.error) this.failedVideoClips.add(clip.id);
            else if (element && element.readyState >= 1 && this.failedVideoClips.delete(clip.id)) this.reportedClips.delete(clip.id);
        }
        for (const { clip, element, timing } of videos) {
            if (element) this.apply(element, clip, forceSeek, undefined, timing);
            else if (this.failedVideoClips.has(clip.id)) this.reportClipFailure(clip, timing.durationMs);
        }
    };

    private release(record: AudioRecord) {
        record.disposed = true;
        record.element.removeEventListener("loadedmetadata", record.loaded);
        record.element.removeEventListener("error", record.failed);
        record.element.pause();
        record.element.removeAttribute("src");
        record.element.load();
    }

    dispose() { this.disposed = true; this.pause(); for (const record of this.audios.values()) this.release(record); this.audios.clear(); }
}

/** Local to one preview: each clip owns an audio element; one clock drives every media element. */
export function useTimelinePreviewPlayback(options: TimelinePreviewPlaybackOptions) {
    const current = useRef(options);
    current.current = options;
    const playback = useRef<TimelinePreviewPlayback | null>(null);
    useEffect(() => {
        const instance = new TimelinePreviewPlayback(current.current);
        playback.current = instance;
        instance.update(current.current);
        return () => { instance.dispose(); if (playback.current === instance) playback.current = null; };
    }, []);
    useEffect(() => playback.current?.update(options), [options.clips, options.tracks, options.nodes, options.playheadMs, options.seekSeq, options.playing, options.durationMs, options.activeVideoClipId, options.outgoingVideoClipId, options.outgoingVideoRef, options.fps]);
    return {
        syncVideoMetadata: (forceSeek = true) => playback.current?.syncVideoMetadata(forceSeek),
        markVideoSourceFailed: (clipId: string) => playback.current?.markVideoSourceFailed(clipId),
    };
}
