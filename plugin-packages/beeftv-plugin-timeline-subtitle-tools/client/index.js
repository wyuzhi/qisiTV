// 官方开源示例插件：完全使用公开 @beeftv/plugin-sdk 的 timeline.toolbar 与 timeline.export 挂点，
// 不依赖宿主内部私有路由或硬编码组件，可作为社区重剪辑/导出插件（如剪映草稿、双语字幕、花字批处理）的参考模板。

const MAX_SUBTITLE_LINE_CHARS = 18;
const MIN_SPLIT_DURATION_MS = 600;

function formatVttTimestamp(ms) {
  const safe = Math.max(0, Math.round(Number(ms) || 0));
  const hours = Math.floor(safe / 3_600_000);
  const minutes = Math.floor((safe % 3_600_000) / 60_000);
  const seconds = Math.floor((safe % 60_000) / 1000);
  const millis = safe % 1000;
  return (
    String(hours).padStart(2, "0") + ":" +
    String(minutes).padStart(2, "0") + ":" +
    String(seconds).padStart(2, "0") + "." +
    String(millis).padStart(3, "0")
  );
}

function cleanSubtitleText(raw) {
  return String(raw || "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[。，、；,.;]+$/u, "");
}

function splitSubtitleText(text, maxChars = MAX_SUBTITLE_LINE_CHARS) {
  if (text.length <= maxChars) return [text];
  const segments = text
    .split(/(?<=[，,。！？!?;；])/u)
    .map((part) => part.trim())
    .filter(Boolean);
  if (segments.length > 1) {
    const grouped = [];
    for (const seg of segments) {
      const prev = grouped[grouped.length - 1];
      if (prev && prev.length + seg.length <= maxChars) {
        grouped[grouped.length - 1] = prev + seg;
      } else {
        grouped.push(seg);
      }
    }
    if (grouped.every((item) => item.length <= maxChars * 1.4)) {
      return grouped.map(cleanSubtitleText).filter(Boolean);
    }
  }
  const chunks = [];
  for (let i = 0; i < text.length; i += maxChars) {
    const piece = cleanSubtitleText(text.slice(i, i + maxChars));
    if (piece) chunks.push(piece);
  }
  return chunks.length ? chunks : [text];
}

export function tidySubtitleClips(timeline) {
  const clips = Array.isArray(timeline?.clips) ? timeline.clips : [];
  let changed = false;
  const nextClips = [];

  for (const clip of clips) {
    if (clip?.kind !== "subtitle" || typeof clip.text !== "string") {
      nextClips.push(clip);
      continue;
    }
    const cleaned = cleanSubtitleText(clip.text);
    const parts = splitSubtitleText(cleaned);
    const totalDuration = Math.round(Number(clip.durationMs) || 0);
    const maxParts = Math.floor(totalDuration / MIN_SPLIT_DURATION_MS);
    if (parts.length <= 1 || maxParts < 2) {
      if (cleaned !== clip.text) changed = true;
      nextClips.push({ ...clip, text: cleaned || clip.text });
      continue;
    }
    const boundedParts = parts.length <= maxParts
      ? parts
      : Array.from({ length: maxParts }, (_, idx) => {
          const start = Math.floor((idx * parts.length) / maxParts);
          const end = Math.floor(((idx + 1) * parts.length) / maxParts);
          return parts.slice(start, end).join(" ");
        });
    changed = true;
    const totalChars = boundedParts.reduce((sum, item) => sum + Math.max(1, item.length), 0);
    let cursor = Math.round(Number(clip.startMs) || 0);
    const clipEnd = cursor + totalDuration;
    boundedParts.forEach((part, idx) => {
      const remaining = clipEnd - cursor;
      const remainingParts = boundedParts.length - idx;
      const maxForCurrent = remaining - MIN_SPLIT_DURATION_MS * (remainingParts - 1);
      const ideal = Math.round((totalDuration * Math.max(1, part.length)) / totalChars);
      const durationMs = idx === boundedParts.length - 1
        ? remaining
        : Math.max(MIN_SPLIT_DURATION_MS, Math.min(maxForCurrent, ideal));
      nextClips.push({
        ...clip,
        id: idx === 0 ? clip.id : `${clip.id}-tidy-${idx}`,
        startMs: cursor,
        durationMs,
        text: part,
      });
      cursor += durationMs;
    });
  }

  return { changed, timeline: { ...timeline, clips: nextClips } };
}

export function buildWebVttFromTimeline(timeline) {
  const subtitles = (Array.isArray(timeline?.clips) ? timeline.clips : [])
    .filter((clip) => clip?.kind === "subtitle" && String(clip.text || "").trim())
    .sort((a, b) => Number(a.startMs || 0) - Number(b.startMs || 0));
  const lines = ["WEBVTT", ""];
  subtitles.forEach((clip, idx) => {
    const start = Number(clip.startMs || 0);
    const end = start + Math.max(200, Number(clip.durationMs || 0));
    lines.push(String(idx + 1));
    lines.push(`${formatVttTimestamp(start)} --> ${formatVttTimestamp(end)}`);
    lines.push(String(clip.text).trim());
    lines.push("");
  });
  return lines.join("\n");
}

export function buildPlainTranscriptFromTimeline(timeline) {
  return (Array.isArray(timeline?.clips) ? timeline.clips : [])
    .filter((clip) => clip?.kind === "subtitle" && String(clip.text || "").trim())
    .sort((a, b) => Number(a.startMs || 0) - Number(b.startMs || 0))
    .map((clip) => String(clip.text).trim())
    .join("\n");
}

async function saveTextFile(host, filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  if (host?.media?.saveBlobToDisk) {
    return host.media.saveBlobToDisk(filename, blob);
  }
  if (typeof document !== "undefined" && typeof URL !== "undefined") {
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return "saved";
  }
  return "saved";
}

/** @param {import("@beeftv/plugin-sdk").BeefTVPluginHost} host */
export function activate(host) {
  host.contribute("timeline.toolbar", {
    id: "tidy-subtitles",
    label: "字幕一键排版",
    title: "去除行尾多余标点，并按每行 18 字自动拆条对齐（支持 Ctrl/Cmd+Z 撤销）",
    order: 40,
    disabled: (ctx) => !(ctx.timeline?.clips || []).some((clip) => clip?.kind === "subtitle" && String(clip.text || "").trim()),
    onClick: (ctx) => {
      const { changed, timeline } = tidySubtitleClips(ctx.timeline);
      if (!changed) {
        host.ui.notify("当前字幕排版已经很整齐，无需调整", "info");
        return;
      }
      ctx.commitTimeline(timeline, { label: "字幕一键排版" });
      host.ui.notify("已整理字幕标点并拆分过长字幕，按 Ctrl/Cmd+Z 可撤销", "success");
    },
  });

  host.contribute("timeline.export", {
    id: "export-webvtt",
    label: "导出 WebVTT 字幕 (.vtt)",
    description: "适合网页播放器、YouTube 与多平台字幕导入",
    order: 40,
    disabled: (ctx) => !(ctx.timeline?.clips || []).some((clip) => clip?.kind === "subtitle" && String(clip.text || "").trim()),
    onExport: async (ctx) => {
      const vtt = buildWebVttFromTimeline(ctx.timeline);
      const base = (ctx.projectTitle || "timeline").replace(/[\\/:*?"<>|]+/g, "_");
      const status = await saveTextFile(host, `${base}.vtt`, vtt, "text/vtt;charset=utf-8");
      if (status !== "cancelled") {
        host.ui.notify("已导出 WebVTT 字幕文件", "success");
      }
    },
  });

  host.contribute("timeline.export", {
    id: "export-transcript-txt",
    label: "导出纯文本口播稿 (.txt)",
    description: "按时间线顺序提取全部字幕文案，方便审稿与二创",
    order: 45,
    disabled: (ctx) => !(ctx.timeline?.clips || []).some((clip) => clip?.kind === "subtitle" && String(clip.text || "").trim()),
    onExport: async (ctx) => {
      const text = buildPlainTranscriptFromTimeline(ctx.timeline);
      const base = (ctx.projectTitle || "timeline").replace(/[\\/:*?"<>|]+/g, "_");
      const status = await saveTextFile(host, `${base}-transcript.txt`, text, "text/plain;charset=utf-8");
      if (status !== "cancelled") {
        host.ui.notify("已导出纯文本口播稿", "success");
      }
    },
  });
}
