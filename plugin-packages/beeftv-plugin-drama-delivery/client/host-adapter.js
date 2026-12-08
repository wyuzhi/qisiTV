// 宿主 Go 操作契约与 BeefTVPluginHost SDK 适配层（严格对齐 plugin-types.ts 与 backend/internal/operations）。

import {
  buildProofVideoTimeline,
  collectCanvasVideos,
  extractResourceIdFromStorageKey,
  extractResourceIdFromUrl,
  formatDurationClock,
} from "./compliance-engine.js";

const MAX_MEDIA_CHECK_WINDOW_MS = 300_000;
const TASK_POLL_INTERVAL_MS = 1_000;
const TASK_WAIT_STEP_MS = 2_500;

export function notifyHost(host, msg, level = "info") {
  if (typeof host?.ui?.notify === "function") {
    host.ui.notify(msg, level);
    return;
  }
  const toastFn = host?.toast?.[level] || host?.toast?.info;
  if (typeof toastFn === "function") toastFn(msg);
}

export async function saveBlobWithHost(host, filename, blob) {
  // BeefTVPluginHost 真实契约（plugin-types.ts:849）：host.media.saveBlobToDisk(fileName, blob)
  if (typeof host?.media?.saveBlobToDisk === "function") {
    return host.media.saveBlobToDisk(filename, blob);
  }
  if (typeof host?.file?.saveBlobToDisk === "function") {
    return host.file.saveBlobToDisk(blob, filename);
  }
  throw new Error("当前宿主环境不支持本地文件导出");
}

export async function uploadProofSlideBlob(host, blob, index) {
  // 优先走真实服务端持久化资源通道（Desktop/Hosted/Browser 均产出 Go FFmpeg 可读的 resource:<id>）
  if (typeof host?.assets?.uploadResourceBlob === "function") {
    const uploaded = await host.assets.uploadResourceBlob(blob, "image", {
      fileName: `wechat-proof-slide-${index + 1}.png`,
      width: 1080,
      height: 1920,
    });
    const rid =
      String(uploaded?.resourceId || "").trim() ||
      extractResourceIdFromStorageKey(uploaded?.storageKey) ||
      extractResourceIdFromUrl(uploaded?.url);
    if (!rid) {
      throw new Error(`第 ${index + 1} 张证明画面上传未返回有效资源 ID`);
    }
    return rid;
  }
  if (typeof host?.assets?.uploadImageBlob === "function") {
    const uploaded = await host.assets.uploadImageBlob(blob);
    const rid =
      String(uploaded?.resourceId || "").trim() ||
      extractResourceIdFromStorageKey(uploaded?.storageKey) ||
      extractResourceIdFromUrl(uploaded?.url);
    if (!rid) {
      throw new Error(`第 ${index + 1} 张证明画面上传未返回有效资源 ID`);
    }
    return rid;
  }
  throw new Error("当前宿主环境缺少图片上传能力（assets.uploadResourceBlob）");
}

export function unwrapCanvasGetResponse(canvasRes) {
  const canvasDoc = canvasRes?.canvas || canvasRes?.document || canvasRes?.project || canvasRes || null;
  const revision = Number(canvasDoc?.revision ?? canvasRes?.revision ?? 0);
  return { canvasDoc, revision: Number.isFinite(revision) ? revision : 0 };
}

export async function fetchSiblingCanvases(host, canvasId) {
  const episodes = [];
  const seen = new Set();
  let warning = "";
  try {
    let page = 1;
    for (let i = 0; i < 5; i += 1) {
      const res = await host.ops.call("project.canvas.search", { canvasId, page, pageSize: 20 });
      const items = Array.isArray(res?.items) ? res.items : Array.isArray(res?.canvases) ? res.canvases : [];
      for (const ep of items) {
        const epId = String(ep?.canvasId || ep?.id || "").trim();
        if (!epId || seen.has(epId)) continue;
        seen.add(epId);
        episodes.push({ ...ep, id: epId, canvasId: epId });
      }
      if (!res?.hasMore || items.length === 0) break;
      page += 1;
    }
  } catch (err) {
    warning = err instanceof Error ? err.message : String(err);
  }
  return { episodes, warning };
}

export async function fetchAuthoritativeEntities(host) {
  // 优先调用权威后端 asset.list({ kind: "entity" })，避免单源 SQLite 模式下前端 useAssetStore 为空。
  try {
    const res = await host.ops.call("asset.list", { kind: "entity" });
    const list = Array.isArray(res?.assets) ? res.assets : Array.isArray(res?.items) ? res.items : null;
    if (list) return list;
  } catch {
    // 兼容旧版或受限环境，回退读取宿主内存资产列表
  }
  if (typeof host?.assets?.list === "function") {
    try {
      const local = await host.assets.list();
      return Array.isArray(local) ? local : [];
    } catch {
      return [];
    }
  }
  return [];
}

export async function probeTargetVideoMedia(host, canvasId, nodeId) {
  if (!canvasId || !nodeId) {
    return { mediaOverview: null, mediaCheck: null, probeError: "" };
  }
  try {
    const ov = await host.ops.call("media.overview", { canvasId, nodeId });
    if (!ov || typeof ov !== "object") {
      return { mediaOverview: null, mediaCheck: null, probeError: "media.overview 未返回有效数据" };
    }
    const version = String(ov?.source?.version || "").trim();
    const durationMs = Number(ov.durationMs || 0);
    if (!version) {
      return { mediaOverview: ov, mediaCheck: null, probeError: "缺少媒体版本标识，跳过黑场静音检测" };
    }
    const checkParams = {
      canvasId,
      nodeId,
      expectedVersion: version,
    };
    if (durationMs > MAX_MEDIA_CHECK_WINDOW_MS) {
      checkParams.startMs = 0;
      checkParams.endMs = MAX_MEDIA_CHECK_WINDOW_MS;
    }
    try {
      const mediaCheck = await host.ops.call("media.check", checkParams);
      return { mediaOverview: ov, mediaCheck, probeError: "" };
    } catch (checkErr) {
      return {
        mediaOverview: ov,
        mediaCheck: null,
        probeError: checkErr instanceof Error ? checkErr.message : String(checkErr),
      };
    }
  } catch (ovErr) {
    return {
      mediaOverview: null,
      mediaCheck: null,
      probeError: ovErr instanceof Error ? ovErr.message : String(ovErr),
    };
  }
}

export async function loadDeliveryContext(host, canvasId, preferredVideoId = "") {
  const [canvasRes, bibleRes, siblingRes, entities] = await Promise.all([
    host.ops.call("canvas.get", { canvasId }),
    host.ops.call("project.bible.get", { canvasId }).catch(() => null),
    fetchSiblingCanvases(host, canvasId),
    fetchAuthoritativeEntities(host),
  ]);

  const { canvasDoc, revision } = unwrapCanvasGetResponse(canvasRes);
  const bible = bibleRes?.bible || null;
  const videos = collectCanvasVideos(canvasDoc);
  const chosenVideo =
    (preferredVideoId && videos.find((v) => v.id === preferredVideoId)) ||
    videos.find((v) => v.hasDerivedAiLabel || Boolean(v.aiLabelText)) ||
    videos[videos.length - 1] ||
    null;

  const { mediaOverview, mediaCheck, probeError } = chosenVideo
    ? await probeTargetVideoMedia(host, canvasId, chosenVideo.id)
    : { mediaOverview: null, mediaCheck: null, probeError: "" };

  return {
    canvasDoc,
    revision,
    bible,
    siblingCanvases: siblingRes.episodes,
    siblingWarning: siblingRes.warning,
    entities,
    videos,
    chosenVideo,
    mediaOverview,
    mediaCheck,
    mediaProbeError: probeError,
  };
}

export function extractTaskOutputResourceId(taskItem) {
  if (!taskItem || typeof taskItem !== "object") return "";
  const outputs = Array.isArray(taskItem.outputs) ? taskItem.outputs : [];
  for (const out of outputs) {
    if (!out || typeof out !== "object") continue;
    const rid =
      String(out.resourceId || "").trim() ||
      extractResourceIdFromStorageKey(out.storageKey) ||
      extractResourceIdFromUrl(out.url || out.content);
    if (rid) return rid;
  }
  return (
    String(taskItem.outputResourceId || taskItem.resourceId || "").trim() ||
    extractResourceIdFromStorageKey(taskItem.storageKey)
  );
}

export async function waitForRenderTask(
  host,
  taskId,
  { maxWaitMs = 180_000, pollIntervalMs = TASK_POLL_INTERVAL_MS, onProgress } = {},
) {
  const deadline = Date.now() + Math.max(5_000, maxWaitMs);
  let lastTask = null;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  while (Date.now() < deadline) {
    let item = null;
    try {
      // 优先使用即时返回的 task.get 轮询，避开前端 HTTP 4000ms 单次超时，同时可实时展示渲染进度。
      const res = await host.ops.call("task.get", { taskId });
      if (res && typeof res === "object" && (res.status || res.state || res.taskId || res.outputs)) {
        item = res;
      }
    } catch {
      // fall through to task.wait below
    }
    if (!item) {
      const remaining = Math.max(1_000, deadline - Date.now());
      const waited = await host.ops.call("task.wait", {
        taskId,
        timeoutMs: Math.min(TASK_WAIT_STEP_MS, remaining),
      });
      item = Array.isArray(waited?.tasks) ? waited.tasks[0] : null;
    }

    if (item) {
      lastTask = item;
      const pct = Number(item.progress);
      if (Number.isFinite(pct) && pct > 0 && pct < 100) {
        onProgress?.(`正在本地免费 FFmpeg 合成 MP4（${Math.round(pct)}%）...`);
      }
      const status = String(item.status || "").toLowerCase();
      const state = String(item.state || "").toLowerCase();

      if (state === "completed" || status === "succeeded" || status === "completed") {
        return {
          status: "succeeded",
          task: item,
          resourceId: extractTaskOutputResourceId(item),
        };
      }
      if (state === "failed" || state === "cancelled" || status === "failed" || status === "cancelled") {
        throw new Error(`本地证明视频渲染失败：${item.error || status || state}`);
      }
    }

    await sleep(Math.min(pollIntervalMs, Math.max(100, deadline - Date.now())));
  }
  throw new Error(`本地证明视频渲染超时（状态：${lastTask?.status || lastTask?.state || "pending"}）`);
}

export async function focusCanvasNode(host, canvasId, nodeId) {
  if (!canvasId || !nodeId) return { ok: false, error: "缺少画布或节点 ID" };
  try {
    await host.ops.call("canvas.ui.control", {
      canvasId,
      action: "focus_node",
      nodeId,
    });
    return { ok: true, error: "" };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function resolveExportIgnoredRedIds(evaluation) {
  if (!evaluation?.summary?.redCount) return [];
  return Array.isArray(evaluation.summary.unresolvedRedIds)
    ? evaluation.summary.unresolvedRedIds
    : (evaluation.admissionChecks || []).filter((item) => item.severity === "red").map((item) => item.id);
}

export async function synthesizeAndSaveWeChatProofVideo({
  host,
  canvasId,
  ctxData,
  evaluation,
  renderSlides,
  onProgress,
}) {
  onProgress?.("正在绘制 4 张 AI 制作证明画面（1080×1920）...");
  const slideBlobs = await renderSlides({
    host,
    canvasDoc: ctxData.canvasDoc,
    siblingCanvases: ctxData.siblingCanvases,
    bible: ctxData.bible,
    evaluation,
    width: 1080,
    height: 1920,
  });

  onProgress?.("正在上传 4 张证明画面至本地素材库...");
  const slideResourceIds = [];
  for (let i = 0; i < slideBlobs.length; i += 1) {
    slideResourceIds.push(await uploadProofSlideBlob(host, slideBlobs[i], i));
  }

  onProgress?.("正在本地免费 FFmpeg 合成 30–40 秒 MP4（不修改画布时间线）...");
  const effectiveVideoClip = ctxData.chosenVideo
    ? {
        ...ctxData.chosenVideo,
        durationMs: Number(ctxData.mediaOverview?.durationMs || ctxData.chosenVideo.durationMs || 0),
      }
    : null;
  const timeline = buildProofVideoTimeline({
    slideResourceIds,
    videoClip: effectiveVideoClip,
    width: 1080,
    height: 1920,
  });
  const renderRes = await host.ops.call("canvas.timeline.render_adhoc", {
    canvasId,
    timeline,
    options: { width: 1080, height: 1920, fps: 30, sampleRate: 44100, burnSubtitles: false },
  });
  const taskId = String(renderRes?.taskId || "").trim();
  if (!taskId) throw new Error("未收到本地渲染任务 ID");

  const done = await waitForRenderTask(host, taskId, { onProgress });
  if (!done.resourceId) throw new Error("证明视频已渲染完成但未找到输出文件 ID");

  onProgress?.("正在读取 MP4 并弹出保存...");
  let mp4Blob = null;
  if (typeof host.api?.getBlob === "function") {
    mp4Blob = await host.api.getBlob(`/resources/${encodeURIComponent(done.resourceId)}/file`);
  }
  if (!mp4Blob && typeof host.media?.getMediaBlob === "function") {
    mp4Blob = await host.media.getMediaBlob(`resource:${done.resourceId}`);
  }
  if (!mp4Blob) {
    throw new Error("无法读取渲染完成的证明视频文件");
  }
  const workName = (ctxData.bible?.title || ctxData.canvasDoc?.title || "微短剧").replace(/[/\\:*?"<>|]/g, "_");
  const filename = `${workName}-微信12-01-AI制作证明视频.mp4`;
  const saveStatus = await saveBlobWithHost(host, filename, mp4Blob);
  if (saveStatus === "cancelled") {
    return { status: "cancelled", filename, durationMs: timeline.durationMs, resourceId: done.resourceId };
  }
  const summary = `已本地合成并保存 ${filename}（时长 ${formatDurationClock(timeline.durationMs)}，1080×1920 MP4，0 元本地渲染）`;
  return { status: "saved", filename, summary, durationMs: timeline.durationMs, resourceId: done.resourceId };
}

const OMNI_SEGMENT_WINDOW_MS = 12_000;
const OMNI_SEGMENT_OVERLAP_MS = 1_000;
const OMNI_MAX_SEGMENTS = 6;

const OMNI_DIRECTOR_REVIEW_PROMPT = [
  "请你作为严格的竖屏微短剧导演与平台审片剪辑师，同时看画面并听音轨，只挑真实可返工的问题（不要客气，不要泛泛夸奖）：",
  "1. 画面穿帮与连续性：人物面部/服装/眼镜/道具/场景是否突变、变形、静帧不动、卡顿或强反光过曝？旁白说的内容和画面是否对得上？",
  "2. 字幕与角标：烧录字幕有没有错漏字、亮区看不清、断行别扭、和配音不同步？",
  "3. 音轨体验：配音语气/口型配合、BGM 平衡、环境音/动作音效（如雨声/脚步/开关声）是否缺失、有没有突兀静音空档？",
  "4. 节奏与完播率：按竖屏短剧标准，前 3 秒钩子、中段推进和结尾落点有哪些必须返工的地方？",
  "请按时间点（相对本片段起点的秒数）简洁分条列出具体问题和改法。",
].join("\n");

export function buildOmniReviewSegments(durationMs, { maxSegments = OMNI_MAX_SEGMENTS } = {}) {
  const totalMs = Math.max(0, Math.round(Number(durationMs || 0)));
  if (totalMs <= 0) return { segments: [], reviewedUntilMs: 0, truncated: false };
  if (totalMs <= OMNI_SEGMENT_WINDOW_MS) {
    return {
      segments: [{ startMs: 0, endMs: totalMs, rangeLabel: `${formatDurationClock(0)}–${formatDurationClock(totalMs)}` }],
      reviewedUntilMs: totalMs,
      truncated: false,
    };
  }
  const stepMs = OMNI_SEGMENT_WINDOW_MS - OMNI_SEGMENT_OVERLAP_MS;
  const segments = [];
  let cursor = 0;
  while (cursor < totalMs && segments.length < maxSegments) {
    let endMs = Math.min(totalMs, cursor + OMNI_SEGMENT_WINDOW_MS);
    // Avoid a tiny <=2s tail segment by stretching the window up to media.review's 15s limit.
    if (totalMs - endMs > 0 && totalMs - endMs <= 3_000 && endMs - cursor + (totalMs - endMs) <= 15_000) {
      endMs = totalMs;
    }
    segments.push({
      startMs: cursor,
      endMs,
      rangeLabel: `${formatDurationClock(cursor)}–${formatDurationClock(endMs)}`,
    });
    if (endMs >= totalMs) break;
    cursor += stepMs;
  }
  const reviewedUntilMs = segments.length ? segments[segments.length - 1].endMs : 0;
  return {
    segments,
    reviewedUntilMs,
    truncated: reviewedUntilMs < totalMs,
  };
}

export async function runOmniDirectorReview({
  host,
  canvasId,
  nodeId,
  mediaOverview,
  onProgress,
  isCancelled,
  maxSegments = OMNI_MAX_SEGMENTS,
}) {
  if (!canvasId || !nodeId) {
    throw new Error("请先选择需要审片的目标成片视频");
  }
  const cancelled = () => Boolean(typeof isCancelled === "function" && isCancelled());
  if (cancelled()) {
    return {
      cancelled: true,
      model: "",
      totalDurationMs: 0,
      reviewedUntilMs: 0,
      truncated: false,
      segments: [],
      reviewedAt: new Date().toISOString(),
    };
  }
  let overview = mediaOverview;
  if (!overview?.source?.version || !overview?.durationMs) {
    overview = await host.ops.call("media.overview", { canvasId, nodeId });
  }
  if (cancelled()) {
    return {
      cancelled: true,
      model: "",
      totalDurationMs: Number(overview?.durationMs || 0),
      reviewedUntilMs: 0,
      truncated: false,
      segments: [],
      reviewedAt: new Date().toISOString(),
    };
  }
  const version = String(overview?.source?.version || "").trim();
  const totalDurationMs = Number(overview?.durationMs || 0);
  if (!version || totalDurationMs <= 0) {
    throw new Error("无法读取目标视频的版本或时长，请确认成片已渲染完成");
  }
  const plan = buildOmniReviewSegments(totalDurationMs, { maxSegments });
  const results = [];
  let resolvedModel = "";
  for (let i = 0; i < plan.segments.length; i += 1) {
    if (cancelled()) {
      return {
        cancelled: true,
        model: resolvedModel || "多模态审片模型",
        totalDurationMs,
        reviewedUntilMs: results.length ? results[results.length - 1].endMs : 0,
        truncated: true,
        segments: results,
        reviewedAt: new Date().toISOString(),
      };
    }
    const seg = plan.segments[i];
    onProgress?.(`正在用 AI 导演审片（${i + 1}/${plan.segments.length}：${seg.rangeLabel}）...`);
    const res = await host.ops.call("media.review", {
      canvasId,
      nodeId,
      expectedVersion: version,
      startMs: seg.startMs,
      endMs: seg.endMs,
      mode: "video",
      question: OMNI_DIRECTOR_REVIEW_PROMPT,
    });
    if (cancelled()) {
      return {
        cancelled: true,
        model: resolvedModel || "多模态审片模型",
        totalDurationMs,
        reviewedUntilMs: results.length ? results[results.length - 1].endMs : 0,
        truncated: true,
        segments: results,
        reviewedAt: new Date().toISOString(),
      };
    }
    const review = res?.review || res || {};
    if (review.model && !resolvedModel) resolvedModel = String(review.model);
    results.push({
      startMs: seg.startMs,
      endMs: seg.endMs,
      rangeLabel: seg.rangeLabel,
      model: String(review.model || resolvedModel || ""),
      requestId: String(review.requestId || ""),
      observations: String(review.observations || "").trim(),
    });
  }
  return {
    cancelled: false,
    model: resolvedModel || "多模态审片模型",
    totalDurationMs,
    reviewedUntilMs: plan.reviewedUntilMs,
    truncated: plan.truncated,
    segments: results,
    reviewedAt: new Date().toISOString(),
  };
}
