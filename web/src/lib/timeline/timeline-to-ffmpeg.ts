import type { TimelineClip, TimelineProject } from "@/types/timeline";

export type TimelineRenderSource = {
    nodeId: string;
    fileName: string;
    durationMs: number;
    hasAudio?: boolean;
    storageKey?: string;
    url?: string;
};

export const SUBTITLE_FILE = "timeline.srt";

export function getExportClips(timeline: TimelineProject): TimelineClip[] {
    return timeline.clips.filter((clip) => {
        const track = timeline.tracks.find((item) => item.id === clip.trackId);
        return track?.visible !== false && !(clip.kind === "audio" && track?.muted);
    });
}

/** Visible video/image/audio clips, including muted audio that the plan still mixes at volume 0. */
export function getVisibleMediaClips(timeline: TimelineProject): TimelineClip[] {
    return timeline.clips.filter((clip) => {
        const track = timeline.tracks.find((item) => item.id === clip.trackId);
        return track?.visible !== false && (clip.kind === "video" || clip.kind === "image" || clip.kind === "audio");
    });
}

export function getOrderedVideoClips(timeline: TimelineProject): TimelineClip[] {
    return getExportClips(timeline)
        .filter((clip) => clip.kind === "video")
        .slice()
        .sort((a, b) => a.startMs - b.startMs || a.trackId.localeCompare(b.trackId));
}

export function getOrderedSubtitleClips(timeline: TimelineProject): TimelineClip[] {
    return getExportClips(timeline)
        .filter((clip) => clip.kind === "subtitle")
        .slice()
        .sort((a, b) => a.startMs - b.startMs || a.trackId.localeCompare(b.trackId));
}

/** 毫秒 → SRT 时间码 hh:mm:ss,mmm */
export function formatSrtTimestamp(ms: number): string {
    const safe = Math.max(0, Math.round(ms));
    const pad = (value: number, length = 2) => String(value).padStart(length, "0");
    const hours = Math.floor(safe / 3_600_000);
    const minutes = Math.floor((safe % 3_600_000) / 60_000);
    const seconds = Math.floor((safe % 60_000) / 1_000);
    const millis = safe % 1_000;
    return `${pad(hours)}:${pad(minutes)}:${pad(seconds)},${pad(millis, 3)}`;
}

/** 字幕轨片段 → SRT 文件内容（时间线全局时间） */
export function buildSubtitleSrt(clips: TimelineClip[]): string {
    return getOrderedSubtitleClips({ version: 2, tracks: [], clips, durationMs: 0 })
        .filter((clip) => clip.text && clip.durationMs > 0)
        .map((clip, index) => {
            const text = (clip.text || "").replace(/\r?\n/g, " ").trim();
            return [String(index + 1), `${formatSrtTimestamp(clip.startMs)} --> ${formatSrtTimestamp(clip.startMs + clip.durationMs)}`, text].join("\n");
        })
        .join("\n\n");
}
