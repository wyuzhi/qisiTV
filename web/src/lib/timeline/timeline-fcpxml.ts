import { saveAs } from "file-saver";

import { createZip } from "@/lib/zip";
import { ownedResourceIdFromMediaRef, resourceIdFromStorageKey } from "@/services/api/resources";
import { saveOwnedNativeArchiveFiles, type OwnedMediaSaveResult } from "@/services/desktop-media-save";
import { getMediaBlob } from "@/services/file-storage";
import { resolveEffectiveOutputOptions } from "@/lib/timeline/timeline-output-presets";
import { formatSrtTimestamp, getExportClips, type TimelineRenderSource } from "@/lib/timeline/timeline-to-ffmpeg";
import { normalizeTimelineProject } from "@/lib/timeline/timeline-tracks";
import { effectiveClipSpeed } from "@/lib/timeline/timeline-canonical-plan";
import type { CanvasNodeData } from "@/types/canvas";
import type { TimelineClip, TimelineProject } from "@/types/timeline";

export type FcpxmlAssetDescriptor = {
    assetId: string;
    sourceKey: string;
    fileName: string;
    relPath: string;
    title: string;
    kind: "video" | "audio" | "image";
    durationMs: number;
    hasVideo: boolean;
    hasAudio: boolean;
};

export function escapeXmlAttr(value: string): string {
    return value
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&apos;");
}

function normalizeFps(fps: number): number {
    return Number.isFinite(fps) && fps >= 1 && fps <= 120 ? Math.round(fps) : 30;
}

export function msToFcpxmlFrames(ms: number, fps: number): number {
    const safeFps = normalizeFps(fps);
    return Math.max(0, Math.round((Math.max(0, ms) / 1_000) * safeFps));
}

export function framesToFcpxmlTime(frames: number, fps: number): string {
    const safeFps = normalizeFps(fps);
    const safeFrames = Math.max(0, Math.round(frames));
    if (safeFrames === 0) return "0s";
    return `${safeFrames * 100}/${safeFps * 100}s`;
}

/** 转为帧对齐的 FCPXML 有理数时间（避免 DaVinci / FCP 导入时报帧边界警告）。 */
export function toFcpxmlTime(ms: number, fps: number): string {
    return framesToFcpxmlTime(msToFcpxmlFrames(ms, fps), fps);
}

export function sanitizeArchiveSegment(raw: string, fallback: string): string {
    const cleaned = raw
        .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "_")
        .replace(/\s+/g, "_")
        .replace(/^_+|_+$/g, "")
        .slice(0, 48);
    return cleaned || fallback;
}

export function getVisibleSubtitleClips(draft: TimelineProject): TimelineClip[] {
    const visibleTracks = new Map(draft.tracks.map((track) => [track.id, track.visible !== false]));
    return draft.clips
        .filter((clip) => clip.kind === "subtitle" && visibleTracks.get(clip.trackId) !== false && Boolean(clip.text?.trim()) && clip.durationMs > 0)
        .sort((a, b) => a.startMs - b.startMs || a.id.localeCompare(b.id));
}

export function buildTimelineSrtContent(draft: TimelineProject): string {
    const subtitles = getVisibleSubtitleClips(draft);
    if (!subtitles.length) return "";
    return subtitles
        .map((clip, index) => {
            const start = formatSrtTimestamp(clip.startMs);
            const end = formatSrtTimestamp(clip.startMs + clip.durationMs);
            return `${index + 1}\n${start} --> ${end}\n${(clip.text || "").trim()}`;
        })
        .join("\n\n") + "\n";
}

function volumeToDb(volume?: number): string | null {
    if (volume === undefined || !Number.isFinite(volume) || Math.abs(volume - 1) < 0.01) return null;
    if (volume <= 0.001) return "-96dB";
    const db = 20 * Math.log10(volume);
    return `${db.toFixed(1)}dB`;
}

function timingMap(clip: TimelineClip, start: number, length: number, fps: number, indent: string) {
    const speed = effectiveClipSpeed(clip.speed);
    if (clip.kind === "image" || speed === 1) return [];
    const sourceIn = framesToFcpxmlTime(start, fps);
    const end = framesToFcpxmlTime(start + length, fps);
    const sourceOut = framesToFcpxmlTime(start + Math.max(1, Math.round(length * speed)), fps);
    return [
        `${indent}<timeMap>`,
        `${indent}    <timept time="${sourceIn}" value="${sourceIn}" interp="linear"/>`,
        `${indent}    <timept time="${end}" value="${sourceOut}" interp="linear"/>`,
        `${indent}</timeMap>`,
    ];
}

export function fcpxmlExportNotes(draft: TimelineProject) {
    const clips = getExportClips(draft).filter(clip => clip.durationMs > 0);
    const notes: string[] = [];
    const transitions = clips.filter(clip => (clip.transitionIn?.durationMs ?? 0) > 0);
    if (transitions.length) notes.push(`${transitions.length} 处转场将变为硬切`);
    const fades = clips.filter(clip => (clip.fadeInMs || 0) > 0 || (clip.fadeOutMs || 0) > 0);
    if (fades.length) notes.push(`${fades.length} 段音频的淡入淡出需要重设`);
    if (draft.output?.normalizeLoudness) notes.push("响度均衡需要在剪辑软件中重设");
    if (draft.output?.subtitleStyle && getVisibleSubtitleClips(draft).length) notes.push("SRT 仅保留字幕文字与时间");
    if (clips.some(clip => clip.kind === "text")) notes.push("文字图层不会写入剪辑工程");
    return notes;
}

type SpineEntry = {
    kind: "gap" | "clip";
    offsetFrames: number;
    startFrames: number;
    durationFrames: number;
    clip?: TimelineClip;
    asset?: FcpxmlAssetDescriptor;
    attachedAudio: Array<{ clip: TimelineClip; asset: FcpxmlAssetDescriptor; startFrames: number; durationFrames: number; timelineOffsetFrames: number }>;
};

export function buildTimelineFcpxml(input: {
    draft: TimelineProject;
    assets: ReadonlyArray<FcpxmlAssetDescriptor>;
    title: string;
    width: number;
    height: number;
    fps: number;
}): string {
    const { draft, assets, title, width, height } = input;
    const fps = normalizeFps(input.fps);
    const frameDuration = `100/${fps * 100}s`;
    const formatId = "r1";
    const safeTitle = escapeXmlAttr(title || "qisiTV 时间线");

    const assetBySourceKey = new Map(assets.map((item) => [item.sourceKey, item]));
    const visibleTracks = new Map(draft.tracks.map((track) => [track.id, track.visible !== false]));
    const mutedTracks = new Map(draft.tracks.map((track) => [track.id, Boolean(track.muted)]));

    const visualClips = draft.clips
        .filter((clip) => (clip.kind === "video" || clip.kind === "image") && visibleTracks.get(clip.trackId) !== false && clip.durationMs > 0)
        .sort((a, b) => a.startMs - b.startMs || a.id.localeCompare(b.id));
    const audioClips = draft.clips
        .filter((clip) => clip.kind === "audio" && visibleTracks.get(clip.trackId) !== false && !mutedTracks.get(clip.trackId) && clip.durationMs > 0)
        .sort((a, b) => a.startMs - b.startMs || a.id.localeCompare(b.id));

    // 用整数帧推进 spine，确保每个节点 offset + duration 严格衔接，不出现 0 帧 gap 或 ±1 帧重叠。
    const spineEntries: SpineEntry[] = [];
    let cursorFrames = 0;
    for (const clip of visualClips) {
        const asset = assetBySourceKey.get(clip.nodeId);
        if (!asset) continue;
        const targetStartFrames = Math.max(cursorFrames, msToFcpxmlFrames(clip.startMs, fps));
        if (targetStartFrames > cursorFrames) {
            spineEntries.push({
                kind: "gap",
                offsetFrames: cursorFrames,
                startFrames: 0,
                durationFrames: targetStartFrames - cursorFrames,
                attachedAudio: [],
            });
            cursorFrames = targetStartFrames;
        }
        const durationFrames = Math.max(1, msToFcpxmlFrames(clip.durationMs, fps));
        const startFrames = clip.kind === "image" ? 0 : msToFcpxmlFrames(clip.sourceStartMs || 0, fps);
        spineEntries.push({
            kind: "clip",
            offsetFrames: cursorFrames,
            startFrames,
            durationFrames,
            clip,
            asset,
            attachedAudio: [],
        });
        cursorFrames += durationFrames;
    }

    const audioTargets = audioClips
        .map((clip) => {
            const asset = assetBySourceKey.get(clip.nodeId);
            if (!asset) return null;
            return {
                clip,
                asset,
                timelineOffsetFrames: msToFcpxmlFrames(clip.startMs, fps),
                startFrames: msToFcpxmlFrames(clip.sourceStartMs || 0, fps),
                durationFrames: Math.max(1, msToFcpxmlFrames(clip.durationMs, fps)),
            };
        })
        .filter((item): item is NonNullable<typeof item> => Boolean(item));

    const audioEndFrames = audioTargets.reduce((max, item) => Math.max(max, item.timelineOffsetFrames + item.durationFrames), 0);
    const totalFrames = Math.max(fps, msToFcpxmlFrames(draft.durationMs, fps), cursorFrames, audioEndFrames);
    if (spineEntries.length === 0 || totalFrames > cursorFrames) {
        const trailingFrames = Math.max(1, totalFrames - cursorFrames);
        spineEntries.push({
            kind: "gap",
            offsetFrames: cursorFrames,
            startFrames: 0,
            durationFrames: trailingFrames,
            attachedAudio: [],
        });
        cursorFrames += trailingFrames;
    }

    // 把每段独立音频挂到覆盖其起点的对应 spine 父节点上，并用父节点局部坐标系计算 offset。
    for (const audioItem of audioTargets) {
        const parent = spineEntries.find(
            (entry) => audioItem.timelineOffsetFrames >= entry.offsetFrames && audioItem.timelineOffsetFrames < entry.offsetFrames + entry.durationFrames,
        ) ?? spineEntries[spineEntries.length - 1];
        parent.attachedAudio.push(audioItem);
    }

    const resourceLines = [
        `        <format id="${formatId}" name="FFVideoFormat${width}x${height}p${fps}" frameDuration="${frameDuration}" width="${width}" height="${height}" colorSpace="1-1-1 (Rec. 709)"/>`,
        ...assets.map((asset) => {
            // 同目录相对路径直接写 media/...，不带非法 file://./ 主机前缀。
            const mediaSrc = asset.relPath.split("/").map(encodeURIComponent).join("/");
            const durAttr = asset.kind === "image" ? `duration="0s"` : `duration="${toFcpxmlTime(Math.max(100, asset.durationMs), fps)}"`;
            const attrs = [
                `id="${escapeXmlAttr(asset.assetId)}"`,
                `name="${escapeXmlAttr(asset.title)}"`,
                `start="0s"`,
                durAttr,
                `hasVideo="${asset.hasVideo ? "1" : "0"}"`,
                `hasAudio="${asset.hasAudio ? "1" : "0"}"`,
                ...(asset.hasVideo ? [`format="${formatId}"`] : []),
            ].join(" ");
            return [
                `        <asset ${attrs}>`,
                `            <media-rep kind="original-media" src="${escapeXmlAttr(mediaSrc)}"/>`,
                `        </asset>`,
            ].join("\n");
        }),
    ];

    const audioTrackOrder = Array.from(new Set(audioClips.map((clip) => clip.trackId)));
    const renderAttachedAudio = (entry: SpineEntry): string[] =>
        entry.attachedAudio.flatMap((audioItem) => {
            const lane = -(audioTrackOrder.indexOf(audioItem.clip.trackId) + 1);
            // FCPXML 附着片段 offset 位于父元素局部坐标系：parent.start + (audioTimelineOffset - parent.offset)
            const localOffsetFrames = entry.startFrames + (audioItem.timelineOffsetFrames - entry.offsetFrames);
            const db = volumeToDb(audioItem.clip.volume);
            const name = escapeXmlAttr(audioItem.clip.title || audioItem.asset.title);
            const startAttr = framesToFcpxmlTime(audioItem.startFrames, fps);
            const durAttr = framesToFcpxmlTime(audioItem.durationFrames, fps);
            const offsetAttr = framesToFcpxmlTime(localOffsetFrames, fps);
            const timing = timingMap(audioItem.clip, audioItem.startFrames, audioItem.durationFrames, fps, "                                ");
            if (db || timing.length) {
                return [
                    `                            <asset-clip ref="${escapeXmlAttr(audioItem.asset.assetId)}" lane="${lane}" offset="${offsetAttr}" name="${name}" start="${startAttr}" duration="${durAttr}" role="dialogue">`,
                    ...timing,
                    ...(db ? [`                                <adjust-volume amount="${db}"/>`] : []),
                    `                            </asset-clip>`,
                ];
            }
            return [
                `                            <asset-clip ref="${escapeXmlAttr(audioItem.asset.assetId)}" lane="${lane}" offset="${offsetAttr}" name="${name}" start="${startAttr}" duration="${durAttr}" role="dialogue"/>`,
            ];
        });

    const spineLines: string[] = [];
    for (const entry of spineEntries) {
        const offsetAttr = framesToFcpxmlTime(entry.offsetFrames, fps);
        const durAttr = framesToFcpxmlTime(entry.durationFrames, fps);
        const attached = renderAttachedAudio(entry);
        if (entry.kind === "gap") {
            if (attached.length) {
                spineLines.push(
                    `                        <gap name="空隙" offset="${offsetAttr}" start="0s" duration="${durAttr}">`,
                    ...attached,
                    `                        </gap>`,
                );
            } else {
                spineLines.push(`                        <gap name="空隙" offset="${offsetAttr}" start="0s" duration="${durAttr}"/>`);
            }
            continue;
        }
        const clip = entry.clip!;
        const asset = entry.asset!;
        const muted = mutedTracks.get(clip.trackId) || (clip.volume !== undefined && clip.volume <= 0.001);
        const db = clip.kind === "video" ? volumeToDb(muted ? 0 : clip.volume) : null;
        const name = escapeXmlAttr(clip.title || asset.title);
        const startAttr = framesToFcpxmlTime(entry.startFrames, fps);
        const innerLines = [
            ...timingMap(clip, entry.startFrames, entry.durationFrames, fps, "                            "),
            ...(db ? [`                            <adjust-volume amount="${db}"/>`] : []),
            ...attached,
        ];
        if (innerLines.length) {
            spineLines.push(
                `                        <asset-clip ref="${escapeXmlAttr(asset.assetId)}" offset="${offsetAttr}" name="${name}" start="${startAttr}" duration="${durAttr}" format="${formatId}">`,
                ...innerLines,
                `                        </asset-clip>`,
            );
        } else {
            spineLines.push(
                `                        <asset-clip ref="${escapeXmlAttr(asset.assetId)}" offset="${offsetAttr}" name="${name}" start="${startAttr}" duration="${durAttr}" format="${formatId}"/>`,
            );
        }
    }

    return [
        `<?xml version="1.0" encoding="UTF-8"?>`,
        `<!DOCTYPE fcpxml>`,
        `<fcpxml version="1.10">`,
        `    <resources>`,
        ...resourceLines,
        `    </resources>`,
        `    <library>`,
        `        <event name="${safeTitle}">`,
        `            <project name="${safeTitle}">`,
        `                <sequence format="${formatId}" duration="${framesToFcpxmlTime(cursorFrames, fps)}" tcStart="0s" tcFormat="NDF" audioLayout="stereo" audioRate="48k">`,
        `                    <spine>`,
        ...spineLines,
        `                    </spine>`,
        `                </sequence>`,
        `            </project>`,
        `        </event>`,
        `    </library>`,
        `</fcpxml>`,
        ``,
    ].join("\n");
}

async function fetchMediaSourceBlob(source: TimelineRenderSource, signal?: AbortSignal): Promise<Blob> {
    if (source.storageKey) {
        const stored = await getMediaBlob(source.storageKey);
        if (stored) return stored;
    }
    if (source.url) {
        const response = await fetch(source.url, { signal });
        if (!response.ok) throw new Error(`素材下载失败（${response.status}）`);
        return response.blob();
    }
    throw new Error(`找不到素材文件：${source.fileName}`);
}

function extensionForMimeOrKind(clip: TimelineClip, sourceNode?: CanvasNodeData): string {
    const mime = (clip.directMedia?.mimeType || sourceNode?.metadata?.mimeType || "").toLowerCase().split(";")[0].trim();
    const map: Record<string, string> = {
        "image/png": ".png",
        "image/jpeg": ".jpg",
        "image/jpg": ".jpg",
        "image/webp": ".webp",
        "image/gif": ".gif",
        "video/mp4": ".mp4",
        "video/quicktime": ".mov",
        "video/x-m4v": ".m4v",
        "video/webm": ".webm",
        "video/x-matroska": ".mkv",
        "video/x-msvideo": ".avi",
        "video/avi": ".avi",
        "audio/mpeg": ".mp3",
        "audio/mp3": ".mp3",
        "audio/wav": ".wav",
        "audio/x-wav": ".wav",
        "audio/mp4": ".m4a",
        "audio/x-m4a": ".m4a",
        "audio/aac": ".aac",
        "audio/flac": ".flac",
        "audio/ogg": ".ogg",
        "application/ogg": ".ogg",
        "audio/opus": ".opus",
    };
    if (map[mime]) return map[mime];
    if (clip.kind === "image") return ".png";
    if (clip.kind === "audio") return ".mp3";
    return ".mp4";
}

export async function exportTimelineFcpxmlPackage(params: {
    draft: TimelineProject;
    nodes: CanvasNodeData[];
    title: string;
    signal?: AbortSignal;
    onProgress?: (percent: number, detail: string) => void;
    onSaving?: () => void;
    confirmOmissions?: (notes: readonly string[]) => Promise<boolean>;
}): Promise<{ status: OwnedMediaSaveResult; fileName: string; mediaCount: number; subtitleCount: number }> {
    const { nodes, signal, onProgress, onSaving } = params;
    signal?.throwIfAborted();
    const normalized = normalizeTimelineProject(params.draft);
    // 与 buildTimelineFcpxml 保持一致：跳过不可见轨与静音音频轨
    const mediaClips = getExportClips(normalized)
        .filter((clip) => (clip.kind === "video" || clip.kind === "image" || clip.kind === "audio") && clip.durationMs > 0)
        .sort((a, b) => a.startMs - b.startMs);
    if (!mediaClips.length) throw new Error("时间线没有可导出的媒体片段");
    const notes = fcpxmlExportNotes(normalized);
    if (notes.length) {
        if (!params.confirmOmissions) throw new Error(notes.join("。"));
        const accepted = await params.confirmOmissions(notes);
        signal?.throwIfAborted();
        if (!accepted) throw new DOMException("已取消工程导出", "AbortError");
    }

    const effective = resolveEffectiveOutputOptions(normalized, nodes);
    const width = effective.width || 1920;
    const height = effective.height || 1080;
    const fps = normalizeFps(effective.fps || 30);
    const cleanTitle = params.title.trim() || "qisiTV 时间线";
    const archiveFileName = `${sanitizeArchiveSegment(cleanTitle, "timeline")}-剪辑工程.zip`;

    onProgress?.(10, "整理素材清单…");
    const maxDurationByNodeId = new Map<string, number>();
    for (const clip of mediaClips) {
        const needed = Math.max(clip.sourceDurationMs || 0, (clip.sourceStartMs || 0) + clip.durationMs * effectiveClipSpeed(clip.speed), 100);
        maxDurationByNodeId.set(clip.nodeId, Math.max(maxDurationByNodeId.get(clip.nodeId) || 0, needed));
    }

    const uniqueSources: Array<{ descriptor: FcpxmlAssetDescriptor; source: TimelineRenderSource; resourceId?: string }> = [];
    const seen = new Set<string>();
    for (const clip of mediaClips) {
        if (seen.has(clip.nodeId)) continue;
        seen.add(clip.nodeId);
        const sourceNode = nodes.find((item) => item.id === clip.nodeId);
        const media = clip.directMedia;
        if (!sourceNode && !media) throw new Error(`找不到素材：${clip.title || clip.nodeId}`);
        const idx = uniqueSources.length + 1;
        const ext = extensionForMimeOrKind(clip, sourceNode);
        const label = clip.title || media?.title || sourceNode?.title || `clip_${idx}`;
        const fileName = `${String(idx).padStart(2, "0")}_${sanitizeArchiveSegment(label, `clip_${idx}`)}${ext}`;
        const relPath = `media/${fileName}`;
        const kind = clip.kind === "audio" ? "audio" : clip.kind === "image" ? "image" : "video";
        const durationMs = maxDurationByNodeId.get(clip.nodeId) ?? Math.max(clip.durationMs, 100);
        const storageKey = media ? media.storageKey : sourceNode?.metadata?.storageKey;
        const url = media ? media.url || media.dataUrl || media.content : sourceNode?.metadata?.content || undefined;
        const resourceId = resourceIdFromStorageKey(storageKey) || ownedResourceIdFromMediaRef(storageKey, url) || undefined;
        uniqueSources.push({
            descriptor: {
                assetId: `r${idx + 1}`,
                sourceKey: clip.nodeId,
                fileName,
                relPath,
                title: label,
                kind,
                durationMs,
                hasVideo: kind !== "audio",
                hasAudio: kind !== "image",
            },
            source: {
                nodeId: clip.nodeId,
                fileName,
                durationMs,
                storageKey,
                url,
            },
            resourceId,
        });
    }

    onProgress?.(20, "生成 FCPXML 工程与字幕…");
    const fcpxml = buildTimelineFcpxml({
        draft: normalized,
        assets: uniqueSources.map((item) => item.descriptor),
        title: cleanTitle,
        width,
        height,
        fps,
    });
    const visibleSubtitles = getVisibleSubtitleClips(normalized);
    const srt = buildTimelineSrtContent(normalized);
    const subtitleCount = visibleSubtitles.length;
    const readme = [
        `qisiTV 剪辑工程包 — ${cleanTitle}`,
        "",
        "包含文件：",
        "- timeline.fcpxml 采用 FCPXML v1.10，保留裁剪入点、镜头顺序、变速、空隙与独立音轨音量",
        "- media/：按时间线顺序编号的原始视频、图片与音频素材",
        ...(srt ? ["- subtitles.srt：独立 SRT 字幕文件"] : []),
        "",
        "导入方式：",
        "1. 先解压整个 ZIP 文件夹，保持 timeline.fcpxml 与 media/ 在同一目录。",
        "2. 在支持 FCPXML 1.10 的剪辑软件中导入 timeline.fcpxml。若提示媒体离线，请重新链接 media 目录。",
        ...(srt ? ["3. 如需字幕，将 subtitles.srt 直接拖入剪辑软件的字幕轨即可。"] : []),
        ...(notes.length ? ["", "请在剪辑软件中核对以下效果", ...notes.map(note => `- ${note}`),
            ...mediaClips.flatMap(clip => {
                const effects = [
                    clip.transitionIn && `${clip.transitionIn.type === "crossfade" ? "交叉淡化" : "淡黑"} ${clip.transitionIn.durationMs} ms`,
                    clip.fadeInMs && `音频淡入 ${clip.fadeInMs} ms`,
                    clip.fadeOutMs && `音频淡出 ${clip.fadeOutMs} ms`,
                ].filter(Boolean);
                return effects.length ? [`${formatSrtTimestamp(clip.startMs)}  ${clip.title || "片段"}  ${effects.join("、")}`] : [];
            })] : []),
        "",
    ].join("\n");

    const nativeEntries: Array<{ name: string; data: BlobPart; resourceId?: string }> = [
        { name: "timeline.fcpxml", data: fcpxml },
        ...(srt ? [{ name: "subtitles.srt", data: srt }] : []),
        { name: "README.txt", data: readme },
    ];

    const canTryNative = typeof window !== "undefined" && typeof window.go?.main?.DesktopApp?.SaveOwnedArchive === "function";
    if (canTryNative) {
        for (let i = 0; i < uniqueSources.length; i += 1) {
            signal?.throwIfAborted();
            const entry = uniqueSources[i];
            if (entry.resourceId) {
                nativeEntries.push({ name: entry.descriptor.relPath, data: "", resourceId: entry.resourceId });
            } else {
                const percent = Math.round(25 + ((i + 1) / uniqueSources.length) * 55);
                onProgress?.(percent, `读取素材 (${i + 1}/${uniqueSources.length})：${entry.descriptor.fileName}`);
                const blob = await fetchMediaSourceBlob(entry.source, signal);
                nativeEntries.push({ name: entry.descriptor.relPath, data: blob });
            }
        }
        onProgress?.(90, "正在打包保存剪辑工程…");
        signal?.throwIfAborted();
        const nativeResult = await saveOwnedNativeArchiveFiles(archiveFileName, nativeEntries, { signal, onSaving });
        if (nativeResult) {
            onProgress?.(100, "剪辑工程包导出完成");
            return {
                status: nativeResult,
                fileName: archiveFileName,
                mediaCount: uniqueSources.length,
                subtitleCount,
            };
        }
    }

    const zipFiles: Array<{ name: string; data: BlobPart }> = [
        { name: "timeline.fcpxml", data: fcpxml },
        ...(srt ? [{ name: "subtitles.srt", data: srt }] : []),
        { name: "README.txt", data: readme },
    ];
    for (let i = 0; i < uniqueSources.length; i += 1) {
        signal?.throwIfAborted();
        const entry = uniqueSources[i];
        const percent = Math.round(25 + ((i + 1) / uniqueSources.length) * 60);
        onProgress?.(percent, `打包素材 (${i + 1}/${uniqueSources.length})：${entry.descriptor.fileName}`);
        const blob = await fetchMediaSourceBlob(entry.source, signal);
        zipFiles.push({ name: entry.descriptor.relPath, data: blob });
    }
    signal?.throwIfAborted();
    onProgress?.(94, "压缩工程包…");
    const blob = await createZip(zipFiles, signal);
    signal?.throwIfAborted();
    onSaving?.();
    signal?.throwIfAborted();
    saveAs(blob, archiveFileName);
    onProgress?.(100, "剪辑工程包导出完成");
    return {
        status: "download-started",
        fileName: archiveFileName,
        mediaCount: uniqueSources.length,
        subtitleCount,
    };
}
