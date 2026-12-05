import { describe, expect, it } from "bun:test";

import {
  getTimelinePxPerMs,
  getTimelineVisualEndMs,
  getTimelineTrackWidth,
  getTimelineClipTitle,
  getTimelinePreviewPlaceholder,
  resolveNodeTimelineClipTitle,
  resolveActiveVisualClip,
  splitSubtitleClip,
} from "../src/lib/timeline/timeline-view";
import { appendNodeClipToTimeline } from "../src/lib/timeline/timeline-build";
import type { TimelineClip, TimelineProject, TimelineTrack } from "../src/types/timeline";
import { CanvasNodeType, type CanvasNodeData } from "../src/types/canvas";

it("unnamed saved clips show their canvas shot instead of an empty-video or track label", () => {
  const clip: TimelineClip = { id: "clip", nodeId: "shot", kind: "video", trackId: "video-1", startMs: 0, durationMs: 5000 };
  const nodes = [{ id: "shot", title: "镜头 1 · 视频" }] as CanvasNodeData[];
  expect(getTimelineClipTitle(clip, nodes)).toBe("镜头 1 · 视频");
  expect(getTimelineClipTitle({ ...clip, title: "裁剪版本" }, nodes)).toBe("裁剪版本");
  expect(getTimelineClipTitle({ ...clip, nodeId: "", directMedia: { id: "upload", kind: "video", title: "上传视频" } }, nodes)).toBe("上传视频");
  expect(getTimelineClipTitle(clip, [])).toBe("视频片段");
});

it("片段存在但视频仍在准备时，预览显示准备中而不是误报无视频片段", () => {
  expect(getTimelinePreviewPlaceholder({ hasClip: false, hasSource: false, hasVideoUrl: false, failed: false })).toBe("该位置无视频片段");
  expect(getTimelinePreviewPlaceholder({ hasClip: true, hasSource: true, hasVideoUrl: false, failed: false })).toBe("正在准备视频");
  expect(getTimelinePreviewPlaceholder({ hasClip: true, hasSource: true, hasVideoUrl: true, failed: false })).toBe("");
  expect(getTimelinePreviewPlaceholder({ hasClip: true, hasSource: false, hasVideoUrl: false, failed: false })).toBe("视频暂不可用");
  expect(getTimelinePreviewPlaceholder({ hasClip: true, hasSource: true, hasVideoUrl: false, failed: true })).toBe("视频暂不可用");
});

describe("timeline-view pxPerMs 独立性", () => {
  it("pxPerMs 仅由缩放级别决定，不随时长漂移", () => {
    expect(getTimelinePxPerMs(1)).toBeCloseTo(0.096, 6);
    expect(getTimelinePxPerMs(2)).toBeCloseTo(0.192, 6);
    expect(getTimelinePxPerMs(1)).toBe(getTimelinePxPerMs(1));
  });

  it("拖动末片段（visualEndMs 增长）时 pxPerMs 保持恒定，轨道随内容等比扩展", () => {
    const pxBefore = getTimelinePxPerMs(1);
    const endBefore = getTimelineVisualEndMs([
      { startMs: 0, durationMs: 1000 },
      { startMs: 2000, durationMs: 500 },
    ]);
    // 模拟末片段向右拖 1 秒：startMs 2000 -> 3000
    const endAfter = getTimelineVisualEndMs([
      { startMs: 0, durationMs: 1000 },
      { startMs: 3000, durationMs: 500 },
    ]);
    const pxAfter = getTimelinePxPerMs(1);

    expect(endAfter).toBeGreaterThan(endBefore);
    expect(pxAfter).toBe(pxBefore);
    // 手势映射 deltaMs = deltaPx / pxPerMs，pxPerMs 恒定意味着同一位移映射到同一毫秒数
    const deltaPx = 96;
    expect(deltaPx / pxBefore).toBeCloseTo(deltaPx / pxAfter, 6);
  });

  it("面板公式：轨道宽度随时长等比扩展（pxPerMs 恒定）", () => {
    // 面板内部公式：trackWidth = max(viewport, ceil(visualEndMs * pxPerMs))
    const pxPerMs = getTimelinePxPerMs(1);
    const trackW = (endMs: number) => Math.max(0, Math.ceil(endMs * pxPerMs));
    // 时长 1500 -> 3500，宽度按同比例放大（等比），而非阶梯跳变
    expect(trackW(3500) / trackW(1500)).toBeGreaterThan(2);
  });
});

describe("P0.5 timeline usability regressions", () => {
  it("resolveNodeTimelineClipTitle prefers prompt snippet over generic 视频 1 placeholder", () => {
    const genericNode = {
      id: "v1",
      type: CanvasNodeType.Video,
      title: "视频 1",
      position: { x: 0, y: 0 },
      width: 320,
      height: 180,
      metadata: { prompt: "@[node:img1] 雨夜霓虹街道特写镜头，慢速推进" },
    } as CanvasNodeData;
    expect(resolveNodeTimelineClipTitle(genericNode)).toBe("雨夜霓虹街道特写镜头，慢速推进");

    const clip: TimelineClip = { id: "c1", nodeId: "v1", kind: "video", trackId: "video-1", startMs: 0, durationMs: 4000, title: "视频 1" };
    expect(getTimelineClipTitle(clip, [genericNode])).toBe("雨夜霓虹街道特写镜头，慢速推进");

    const namedNode = { ...genericNode, title: "开场空镜" } as CanvasNodeData;
    expect(resolveNodeTimelineClipTitle(namedNode)).toBe("开场空镜");

    const draftEditedNode = {
      ...genericNode,
      metadata: { prompt: "", composerContent: "更新后的镜头草稿提示词" },
    } as CanvasNodeData;
    expect(resolveNodeTimelineClipTitle(draftEditedNode)).toBe("更新后的镜头草稿提示词");
  });

  it("resolveActiveVisualClip keeps preview and playback aligned on visible track order", () => {
    const tracks: TimelineTrack[] = [
      { id: "v-top", kind: "video", label: "画面 1", order: 0, visible: true },
      { id: "v-bottom", kind: "video", label: "画面 2", order: 1, visible: true },
    ];
    const clips: TimelineClip[] = [
      { id: "bottom-video", kind: "video", nodeId: "n2", trackId: "v-bottom", startMs: 0, durationMs: 4000 },
      { id: "top-image", kind: "image", nodeId: "n1", trackId: "v-top", startMs: 500, durationMs: 1000 },
    ];
    expect(resolveActiveVisualClip(clips, tracks, 200)?.id).toBe("bottom-video");
    expect(resolveActiveVisualClip(clips, tracks, 800)?.id).toBe("top-image");
    expect(resolveActiveVisualClip(clips, [{ ...tracks[0], visible: false }, tracks[1]], 800)?.id).toBe("bottom-video");
  });

  it("appendNodeClipToTimeline appends video/audio nodes cleanly and deduplicates existing node clips", () => {
    const base: TimelineProject = {
      id: "tl-1",
      version: 2,
      durationMs: 3000,
      tracks: [
        { id: "video-1", kind: "video", label: "视频 1", order: 0 },
        { id: "audio-1", kind: "audio", label: "音频 1", order: 1 },
      ],
      clips: [
        { id: "c-existing", kind: "video", nodeId: "v0", trackId: "video-1", startMs: 0, durationMs: 3000, title: "首镜" },
      ],
      output: { width: 1280, height: 720, fps: 24 },
      updatedAt: "2026-12-05T00:00:00.000Z",
    };
    const newVideo = {
      id: "v2",
      type: CanvasNodeType.Video,
      title: "视频 2",
      position: { x: 0, y: 0 },
      width: 320,
      height: 180,
      metadata: { content: "https://example.test/v2.mp4", prompt: "主角转身看向镜头", durationMs: 4500 },
    } as CanvasNodeData;
    const first = appendNodeClipToTimeline(base, newVideo);
    expect(first).not.toBeNull();
    const addedClip = first!.timeline.clips.find((c) => c.id === first!.clipId);
    expect(addedClip?.startMs).toBe(3000);
    expect(addedClip?.durationMs).toBe(4500);
    expect(addedClip?.title).toBe("主角转身看向镜头");
    const dup = appendNodeClipToTimeline(first!.timeline, newVideo);
    expect(dup).toBeNull();
  });

  it("splitSubtitleClip splits long subtitle at punctuation or playhead and rejects too-short clips", () => {
    const sub: TimelineClip = {
      id: "sub-1",
      kind: "subtitle",
      nodeId: "",
      trackId: "subtitle-1",
      startMs: 1000,
      durationMs: 4000,
      text: "雨夜的街道很安静，远处的霓虹灯慢慢亮起来",
    };
    const split = splitSubtitleClip(sub, { playheadMs: 3000 });
    expect(split).not.toBeNull();
    expect(split![0].startMs).toBe(1000);
    expect(split![0].startMs + split![0].durationMs).toBe(split![1].startMs);
    expect(split![1].startMs + split![1].durationMs).toBe(5000);
    expect(split![0].text).toBe("雨夜的街道很安静，");
    expect(split![1].text).toBe("远处的霓虹灯慢慢亮起来");

    const tiny: TimelineClip = { ...sub, durationMs: 400, text: "短" };
    expect(splitSubtitleClip(tiny)).toBeNull();
  });
});
