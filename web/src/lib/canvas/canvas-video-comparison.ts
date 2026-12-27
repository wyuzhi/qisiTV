import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

export function comparisonSources(nodes: readonly CanvasNodeData[]): CanvasNodeData[] {
    const seen = new Set<string>();
    return nodes.filter((node) => {
        if (node.type !== CanvasNodeType.Video || !node.id || seen.has(node.id)) return false;
        if (!node.metadata?.storageKey?.trim() && !node.metadata?.content?.trim()) return false;
        seen.add(node.id);
        return true;
    });
}

export function comparisonPair(sources: readonly CanvasNodeData[], selection?: readonly string[]) {
    if (sources.length < 2) return null;
    const first = sources.find((node) => node.id === selection?.[0]) ?? sources.find((node) => node.metadata?.versionPrimary) ?? sources[0];
    const second = sources.find((node) => node.id === selection?.[1] && node.id !== first.id) ?? sources.find((node) => node.id !== first.id);
    return second ? ([first, second] as const) : null;
}

export type PlaybackTrack = Pick<HTMLVideoElement, "duration" | "currentTime" | "paused" | "ended" | "seeking" | "playbackRate" | "play" | "pause"> & Partial<Pick<HTMLVideoElement, "readyState" | "networkState" | "currentSrc" | "buffered">>;

function clamp(seconds: number, duration: number) {
    return Math.min(duration, Math.max(0, seconds));
}

function align(track: PlaybackTrack, seconds: number) {
    const target = clamp(seconds, track.duration);
    if (track.currentTime !== target) track.currentTime = target;
}

// 本机视频已有后续数据，播放器却在第一帧停止解码。网络资源和正常等待数据的情况不适用。
function bufferedButWaiting(track: PlaybackTrack) {
    if (track.readyState !== 2 || track.networkState !== 1) return false; // HAVE_CURRENT_DATA + NETWORK_IDLE
    const ranges = track.buffered;
    if (!ranges) return false;
    for (let i = 0; i < ranges.length; i++) {
        if (ranges.start(i) <= track.currentTime && ranges.end(i) > track.currentTime + 0.25) return true;
    }
    return false;
}

// 以长片实际播放进度为准。短片只到自己的末帧，不循环、不拉伸。
export class VideoPairClock {
    private readonly leader: PlaybackTrack;
    private readonly other: PlaybackTrack;
    private epoch = 0;
    private canRestartReplay = false;
    private phase: "paused" | "rewinding" | "starting" | "playing" = "paused";
    time = 0;
    notice = "";

    constructor(a: PlaybackTrack, b: PlaybackTrack) {
        [this.leader, this.other] = a.duration >= b.duration ? [a, b] : [b, a];
    }

    get playing() {
        return this.phase !== "paused";
    }

    get duration() {
        const { duration: long } = this.leader;
        const { duration: short } = this.other;
        return Number.isFinite(long) && Number.isFinite(short) && long >= short && short > 0 ? long : 0;
    }

    setRate(rate: number) {
        if (![0.5, 1, 2].includes(rate)) return;
        this.leader.playbackRate = rate;
        this.other.playbackRate = rate;
    }

    seek(seconds: number) {
        if (!Number.isFinite(seconds) || !this.duration) return;
        this.stop();
        this.notice = "";
        this.time = clamp(seconds, this.duration);
        align(this.leader, this.time);
        align(this.other, this.time);
    }

    private stop() {
        this.epoch++;
        this.canRestartReplay = false;
        this.phase = "paused";
        this.leader.pause();
        this.other.pause();
    }

    pause(message = "") {
        const now = this.phase === "rewinding" ? 0 : this.leader.currentTime;
        if (this.duration && Number.isFinite(now)) this.seek(now);
        else this.stop();
        this.notice = message;
    }

    async play() {
        if (this.playing || !this.duration) return;
        if (this.time >= this.duration) {
            this.seek(0);
            this.canRestartReplay = true;
        }
        this.notice = "";
        // Firefox 在回到片头的寻址过程中调用 play() 可能一直停在第一帧。
        // 用已有的同步时钟等待两边完成。暂停、拖动或关闭时 stop() 会直接取消等待。
        if (this.time === 0 && (this.leader.seeking || this.other.seeking)) {
            this.phase = "rewinding";
            return;
        }
        return this.start();
    }

    private async start() {
        this.phase = "starting";
        const epoch = ++this.epoch;
        try {
            await Promise.all([this.leader.play(), this.time < this.other.duration ? this.other.play() : undefined]);
            if (epoch === this.epoch) this.phase = "playing";
        } catch {
            if (epoch === this.epoch) this.pause("播放中断，已同步暂停。请重试或切换为静音播放。");
        }
    }

    private get localPair() {
        return this.leader.currentSrc?.startsWith("blob:") && this.other.currentSrc?.startsWith("blob:");
    }

    private restartStalledReplay() {
        const tracks = [this.leader, this.other];
        if (this.phase !== "playing" || !this.localPair || tracks.some((v) => v.paused || v.ended || v.seeking)) return false;
        if (!tracks.some(bufferedButWaiting)) return false;

        // seek 会清除 canRestartReplay，重复卡住时仍走正常的缓冲超时提示。
        this.seek(0);
        this.phase = "rewinding";
        return true;
    }

    tick(stalledMs?: number) {
        if (!this.playing) return;
        const { leader, other, duration } = this;
        if (!duration || !Number.isFinite(leader.currentTime)) {
            this.pause("视频时长不可用，请重新读取。");
            return;
        }
        if (this.phase === "rewinding") {
            // 本机视频回到片头时，seeked 可能先于解码器可继续播放到达。
            // 在原有帧循环内给这次重播留出 150 毫秒，暂停和拖动仍能立即取消。
            if (this.canRestartReplay && this.localPair && stalledMs != null && stalledMs < 150) return;
            if (!leader.seeking && !other.seeking) void this.start();
            return;
        }
        if (leader.currentTime >= 0.25) this.canRestartReplay = false;
        if (this.canRestartReplay && (stalledMs ?? 0) > 320 && leader.currentTime === this.time && this.restartStalledReplay()) return;
        // 一侧的 play 可能一直等待网络或系统授权。停在两边都到达过的位置，避免丢掉一段动作。
        const sharedUntil = Math.min(leader.currentTime, other.currentTime);
        const waiting = this.phase === "starting" || [leader, other].some((video) => (video.readyState ?? 4) < 3);
        if (waiting && this.time < other.duration && !other.ended && Math.abs(leader.currentTime - other.currentTime) > 0.2) {
            this.seek(sharedUntil);
            this.notice = "一侧视频仍在缓冲，已同步暂停。请稍后继续。";
            return;
        }
        if (this.phase === "starting") return;
        this.time = clamp(leader.currentTime, duration);
        if (leader.ended || this.time >= duration) {
            this.seek(duration);
            return;
        }
        if (leader.paused || (other.paused && !other.ended && this.time < other.duration)) {
            this.pause("一侧视频已暂停。点击播放可同步继续。");
            return;
        }
        if (this.time >= other.duration) {
            if (!other.paused) other.pause();
            if (!other.seeking && !other.ended) align(other, other.duration);
        } else if (!other.seeking && !other.ended && Math.abs(other.currentTime - this.time) > 0.08) {
            align(other, this.time);
        }
    }
}
