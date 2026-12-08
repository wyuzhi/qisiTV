// 制作现场：把整张画布压成助手每轮都能一眼看懂的几百字，
// 以及“上一次对话结束后别人（用户、生成任务）又改了什么”的差异说明。
// 纯函数、无 IO、结果确定（同一画布状态永远得到同一段文字），便于提示词缓存与测试。
// 通用单调媒体裁剪与系统头归一化原语位于 ./extensions/pi-creative-media/media-retention.mjs，
// 本文件仅绑定 BeefTV 的 <beeftv_studio>/<beeftv_plan> 摘要、持久化文档 kind 与中文占位文案。
import {
  DEFAULT_MAX_REQUEST_BYTES,
  formatDegradedMediaPlaceholder,
} from './extensions/pi-creative-media/media-payload.mjs';
import {
  DEFAULT_MIN_PRUNE_IMAGE_CHARS,
  applyMonotoneMediaCutoff as applyGenericMonotoneMediaCutoff,
  createMediaRetentionDoc,
  evaluateMonotoneMediaCutoff as evaluateGenericMonotoneMediaCutoff,
  normalizeSystemHeaderMessages as normalizeGenericSystemHeaderMessages,
  stripHistoricalToolImages as stripGenericHistoricalToolImages,
  syncMonotoneMediaCutoff as syncGenericMonotoneMediaCutoff,
  withStableSystemHeader as withGenericStableSystemHeader,
} from './extensions/pi-creative-media/media-retention.mjs';
import { MEDIA_PART_MARKER, MEDIA_REFERENCE_MARKER } from './media-content.mjs';

export const MediaRetentionDoc = createMediaRetentionDoc('beeftv.media_retention');

// 单调媒体裁剪总内联图字符阈值（默认 ~4MB base64 ≈ 3MB 原始图片字节）：
// 仅在压缩或累计内联图体积超出阈值时单调推进 cutoff，正常相邻视觉轮次绝不改写历史前缀，保护 KV Prompt Cache。
export const DEFAULT_MAX_INLINE_IMAGE_CHARS = (() => {
  const raw = Number(process.env.BEEFTV_AGENT_MAX_INLINE_IMAGE_CHARS || 0);
  return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 4 * 1024 * 1024;
})();

const TYPE_LABEL = {
  image: '图片', video: '视频', audio: '音频', text: '文本', markdown: '文档', script: '分镜板',
  frame: '分组', svg: 'SVG', html: '网页', panorama: '全景', compare: '对比', chart: '图表',
};
const MEDIA = new Set(['image', 'video', 'audio']);

const HEADER_SECTION_ORDER = ['instructions', 'beeftv_skill_catalog', 'codemode'];

function extractMessageText(message) {
  if (!message) return '';
  if (typeof message.content === 'string') return message.content;
  if (!Array.isArray(message.content)) return '';
  return message.content
    .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
    .join('\n');
}

const SERIALIZED_STUDIO_TAIL_RE =
  /^(?:\[系统恢复：以下技能之前已加载，因对话被压缩，原文补回。[\s\S]*<\/skill>(?:\n\n|$))?(?:<beeftv_plan>\n[\s\S]*\n<\/beeftv_plan>(?:\n\n|$))?(?:<beeftv_studio>\n[\s\S]*\n<\/beeftv_studio>)?$/;

export function isTransientStudioTailText(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return false;
  return (
    (text.startsWith('<beeftv_studio>\n') ||
      text.startsWith('<beeftv_plan>\n') ||
      text.startsWith('[系统恢复：以下技能之前已加载，因对话被压缩，原文补回。')) &&
    SERIALIZED_STUDIO_TAIL_RE.test(text)
  );
}

export function isTransientStudioTailMessage(message) {
  if (!message || message.role !== 'user') return false;
  if (message.transientStudioTail === true) return true;
  return isTransientStudioTailText(extractMessageText(message));
}

const HISTORICAL_TOOL_IMAGE_OMITTED_TEXT =
  '[此前已展示过的历史媒体预览图已在后续步骤折叠以节省上下文；如需复查概览请调 media_overview，查看原图或局部细节请调 media_inspect]';
const HISTORICAL_FILE_IMAGE_OMITTED_TEXT =
  '[此前已展示过的文档扫描页画面已在后续步骤折叠以节省上下文；你此前据此读取并记录的内容仍然有效，如需再次查看请重新调用 file_read]';

function isFileReadToolResult(message) {
  const name = typeof message?.toolName === 'string' ? message.toolName : typeof message?.name === 'string' ? message.name : '';
  if (name === 'file_read' || name === 'file.read') return true;
  if (!Array.isArray(message?.content)) return false;
  const firstText = message.content.find((part) => part?.type === 'text' && typeof part.text === 'string')?.text || '';
  return firstText.includes('"op":"file.read"') || firstText.includes('"format":"pdf-images"');
}

function formatBeefTVOmittedImageText(message) {
  return isFileReadToolResult(message)
    ? HISTORICAL_FILE_IMAGE_OMITTED_TEXT
    : HISTORICAL_TOOL_IMAGE_OMITTED_TEXT;
}

const BEEFTV_RETENTION_DEFAULTS = {
  mediaPartMarker: MEDIA_PART_MARKER,
  mediaReferenceMarker: MEDIA_REFERENCE_MARKER,
  formatOmittedImageText: formatBeefTVOmittedImageText,
  formatDegradedNativePlaceholder: (refOrPart) => formatDegradedMediaPlaceholder(refOrPart, 'budget_exceeded'),
};

export function evaluateMonotoneMediaCutoff(messages = [], options = {}) {
  return evaluateGenericMonotoneMediaCutoff(messages, {
    maxInlineImageChars: DEFAULT_MAX_INLINE_IMAGE_CHARS,
    maxNativeMediaBytes: DEFAULT_MAX_REQUEST_BYTES,
    minImageChars: DEFAULT_MIN_PRUNE_IMAGE_CHARS,
    mediaPartMarker: MEDIA_PART_MARKER,
    mediaReferenceMarker: MEDIA_REFERENCE_MARKER,
    ...options,
  });
}

export function applyMonotoneMediaCutoff(messages = [], options = {}) {
  return applyGenericMonotoneMediaCutoff(messages, {
    minImageChars: DEFAULT_MIN_PRUNE_IMAGE_CHARS,
    ...BEEFTV_RETENTION_DEFAULTS,
    ...options,
  });
}

export function stripHistoricalToolImages(messages = [], options = {}) {
  return stripGenericHistoricalToolImages(messages, {
    minImageChars: DEFAULT_MIN_PRUNE_IMAGE_CHARS,
    ...BEEFTV_RETENTION_DEFAULTS,
    ...options,
  });
}

export async function syncMonotoneMediaCutoff(runtime, context, messages, messageEntryId, options = {}) {
  return syncGenericMonotoneMediaCutoff(runtime, context, messages, messageEntryId, {
    doc: MediaRetentionDoc,
    maxInlineImageChars: DEFAULT_MAX_INLINE_IMAGE_CHARS,
    maxNativeMediaBytes: DEFAULT_MAX_REQUEST_BYTES,
    minImageChars: DEFAULT_MIN_PRUNE_IMAGE_CHARS,
    mediaPartMarker: MEDIA_PART_MARKER,
    mediaReferenceMarker: MEDIA_REFERENCE_MARKER,
    ...options,
  });
}

export function normalizeSystemHeaderMessages(messages = [], options = {}) {
  return normalizeGenericSystemHeaderMessages(messages, {
    headerSectionOrder: HEADER_SECTION_ORDER,
    ...options,
  });
}

export function withStableSystemHeader(messages = [], options = {}) {
  return withGenericStableSystemHeader(messages, {
    headerSectionOrder: HEADER_SECTION_ORDER,
    minImageChars: DEFAULT_MIN_PRUNE_IMAGE_CHARS,
    ...BEEFTV_RETENTION_DEFAULTS,
    ...options,
  });
}

// The SDK can resume an already prepared request. Normalize system header sections
// (instructions first, skill catalog second; no transient studio/plan/active_skills)
// and append transient studio/plan/restored-skills context at the end as a non-system message.
export function withCurrentStudio(messages, digest, options = {}) {
  const {
    includeStudio = true,
    planText = '',
    restoredSkillsText = '',
    mediaCutoffEntryId = 0,
    mediaCutoffMessageIndex = 0,
    messageEntryId = null,
    minImageChars = DEFAULT_MIN_PRUNE_IMAGE_CHARS,
  } = options || {};
  const tailBlocks = [];
  if (typeof restoredSkillsText === 'string' && restoredSkillsText.trim()) {
    tailBlocks.push(restoredSkillsText.trim());
  }
  if (typeof planText === 'string' && planText.trim()) {
    const trimmedPlan = planText.trim();
    tailBlocks.push(
      trimmedPlan.startsWith('<beeftv_plan>')
        ? trimmedPlan
        : `<beeftv_plan>\n${trimmedPlan}\n</beeftv_plan>`,
    );
  }
  if (includeStudio) {
    const studioText =
      digest ||
      '当前画布无法读取，现场状态未知。不要使用历史快照推断当前内容；本次相关写入已暂停，请说明读取失败后再继续。';
    tailBlocks.push(`<beeftv_studio>\n${studioText}\n</beeftv_studio>`);
  }
  return withStableSystemHeader(messages, {
    isTransientTailMessage: (message) => message?.transientStudioTail === true,
    transientTailProperties: { transientStudioTail: true },
    tailBlocks,
    mediaCutoffEntryId,
    mediaCutoffMessageIndex,
    messageEntryId,
    minImageChars,
  });
}

const clip = (value, limit) => {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
};

// 节点当前状态：done 已有结果 / running 生成中 / failed 失败 / empty 还没有结果
export function nodeState(node) {
  const meta = node?.metadata || {};
  if (meta.status === 'loading' || meta.taskStatus === 'queued' || meta.taskStatus === 'running') return 'running';
  if (meta.status === 'error' || meta.taskStatus === 'failed') return 'failed';
  if (meta.status === 'success' || meta.assetId || meta.storageKey || meta.providerAsset?.uri) return 'done';
  return 'empty';
}
const STATE_LABEL = { done: '完成', running: '生成中', failed: '失败', empty: '空' };

function formatMediaStatus(node) {
  if (!node) return '不存在';
  const state = nodeState(node);
  const label = STATE_LABEL[state] || '不存在';
  const durationMs = Number(node?.metadata?.durationMs);
  if (state === 'done' && Number.isFinite(durationMs) && durationMs > 0) {
    return `${label}(${Math.round(durationMs)}ms)`;
  }
  return label;
}

function fnv(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { hash ^= text.charCodeAt(i); hash = Math.imul(hash, 0x01000193) >>> 0; }
  return hash.toString(36);
}

// 内容指纹：只含用户会在意的字段；位置、尺寸、预览缓存不算改动。
function contentFingerprint(node) {
  const meta = node?.metadata || {};
  return fnv(JSON.stringify([node?.title, meta.content, meta.composerContent, meta.prompt, meta.model, meta.seconds, meta.size, meta.quality,
    meta.vquality, meta.generateAudio, meta.videoH3Options, meta.videoMiddleFrameTime, meta.seedreamOptimize,
    meta.count, meta.assetId, meta.providerAsset?.uri, meta.externalAssetReferences, meta.storyboard?.rows]));
}

function storyboardRows(node) {
  const rows = node?.metadata?.storyboard?.rows;
  return Array.isArray(rows) ? rows : [];
}

export function buildStudioDigest(canvas, { maxBytes = 3600, selectedNodeIds = [] } = {}) {
  const nodes = Array.isArray(canvas?.nodes) ? canvas.nodes : [];
  const connections = Array.isArray(canvas?.connections) ? canvas.connections : [];
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const counts = {};
  for (const node of nodes) {
    const kind = TYPE_LABEL[node.type] ? node.type : 'other';
    const bucket = counts[kind] ||= { total: 0, done: 0, running: 0, failed: 0, empty: 0 };
    bucket.total++;
    if (MEDIA.has(node.type)) bucket[nodeState(node)]++;
  }
  const lines = [];
  const summary = Object.entries(counts).map(([kind, c]) => {
    const label = TYPE_LABEL[kind] || '其他';
    if (!MEDIA.has(kind)) return `${label} ${c.total}`;
    const parts = [c.done && `完成 ${c.done}`, c.running && `生成中 ${c.running}`, c.failed && `失败 ${c.failed}`, c.empty && `待生成 ${c.empty}`].filter(Boolean);
    return `${label} ${c.total}${parts.length ? `（${parts.join('、')}）` : ''}`;
  });
  lines.push(`[制作现场｜画布版本 ${canvas?.revision ?? '?'}｜本轮请求前的实际状态]`);
  lines.push(nodes.length ? `概况：${summary.join('｜')}｜连线 ${connections.length}` : '概况：画布是空的。');
  const documents = nodes.filter(node => !MEDIA.has(node.type) && node.type !== 'script');
  if (documents.length) {
    lines.push(`内容节点（正文仅为预览，长原文用 canvas_get 配合 readView 按当前版本分段读取）：${documents.slice(0, 8).map((node) => {
      const raw = String(node.metadata?.content || node.metadata?.composerContent || '');
      const lenTag = raw.length > 100 ? `(${raw.length}字)` : '';
      return `${node.id}「${clip(node.title, 24)}」${TYPE_LABEL[node.type] || node.type}${lenTag} ${clip(raw, 100)}`;
    }).join('；')}${documents.length > 8 ? `…共 ${documents.length} 个` : ''}`);
  }

  const rowBound = new Set();
  for (const board of nodes.filter((node) => node.type === 'script')) {
    const rows = storyboardRows(board);
    lines.push(`分镜板「${clip(board.title, 24)}」id=${board.id}，共 ${rows.length} 镜：`);
    rows.forEach((row, index) => {
      if (row.imageNodeId) rowBound.add(row.imageNodeId);
      if (row.videoNodeId) rowBound.add(row.videoNodeId);
      const image = row.imageNodeId ? formatMediaStatus(byId.get(row.imageNodeId)) : '未建';
      const video = row.videoNodeId ? formatMediaStatus(byId.get(row.videoNodeId)) : '未建';
      const prompts = `${row.imageGenerationPrompt ? '图词✓' : '图词✗'} ${row.videoMotionPrompt ? '视词✓' : '视词✗'}`;
      lines.push(`  镜${row.shotNumber ?? index + 1} ${row.durationSeconds ?? '?'}s｜行id=${row.id}｜首帧 ${row.imageNodeId || '—'} ${image}｜视频 ${row.videoNodeId || '—'} ${video}｜${prompts}｜${clip(row.plotDescription, 18)}`);
    });
  }

  const running = nodes.filter((node) => MEDIA.has(node.type) && nodeState(node) === 'running');
  if (running.length) lines.push(`生成中：${running.slice(0, 8).map((node) => `${node.id}「${clip(node.title, 16)}」`).join('、')}${running.length > 8 ? `…共 ${running.length}` : ''}`);
  const failed = nodes.filter((node) => MEDIA.has(node.type) && nodeState(node) === 'failed');
  if (failed.length) lines.push(`失败：${failed.slice(0, 6).map((node) => `${node.id}「${clip(node.title, 14)}」${clip(node.metadata?.generationErrorSummary || node.metadata?.errorDetails || node.metadata?.taskErrorCode, 40)}`).join('；')}${failed.length > 6 ? `…共 ${failed.length}` : ''}`);
  const loose = nodes.filter((node) => MEDIA.has(node.type) && !rowBound.has(node.id));
  const delivered = loose.filter((node) => node.metadata?.taskType === 'timeline_render');
  const otherLoose = loose.filter((node) => node.metadata?.taskType !== 'timeline_render');
  if (delivered.length) {
    lines.push(`已交付成片 ${delivered.length} 个：${delivered.slice(0, 6).map((node) => `${node.id}「${clip(node.title, 18)}」${TYPE_LABEL[node.type]}${formatMediaStatus(node)}`).join('、')}${delivered.length > 6 ? `…共 ${delivered.length}` : ''}`);
  }
  if (otherLoose.length && !nodes.some((node) => node.type === 'script')) {
    lines.push(`媒体节点：${otherLoose.slice(0, 16).map((node) => `${node.id}「${clip(node.title, 14)}」${TYPE_LABEL[node.type]}${formatMediaStatus(node)}`).join('、')}${otherLoose.length > 16 ? `…共 ${otherLoose.length}` : ''}`);
  } else if (otherLoose.length) {
    const nonShotAssets = otherLoose.filter((node) => isNonStoryboardMediaNode(node));
    const unboundShotMedia = otherLoose.filter((node) => !isNonStoryboardMediaNode(node));
    if (nonShotAssets.length) {
      lines.push(`参考/派生媒体资产 ${nonShotAssets.length} 个：${nonShotAssets.slice(0, 8).map((node) => `${node.id}「${clip(node.title, 14)}」${TYPE_LABEL[node.type]}${formatMediaStatus(node)}`).join('、')}${nonShotAssets.length > 8 ? `…共 ${nonShotAssets.length}` : ''}`);
    }
    if (unboundShotMedia.length) {
      lines.push(`不在分镜行里的媒体节点 ${unboundShotMedia.length} 个：${unboundShotMedia.slice(0, 8).map((node) => `${node.id}「${clip(node.title, 14)}」${TYPE_LABEL[node.type]}${formatMediaStatus(node)}`).join('、')}${unboundShotMedia.length > 8 ? `…共 ${unboundShotMedia.length}` : ''}（如需关联分镜行请用 canvas_script_row_update 绑定 imageNodeId/videoNodeId）`);
    }
  }
  const selected = selectedNodeIds.map((id) => byId.get(id)).filter(Boolean);
  if (selected.length) lines.push(`用户选中：${selected.slice(0, 8).map((node) => `${node.id}「${clip(node.title, 14)}」`).join('、')}`);
  const bibleDigest = typeof canvas?.creativeBibleDigest === 'string' ? canvas.creativeBibleDigest.trim() : '';
  const mandateDigest = typeof canvas?.activeMandateDigest === 'string' ? canvas.activeMandateDigest.trim() : '';

  const clipUtf8 = (str, byteLimit) => {
    if (Buffer.byteLength(str, 'utf8') <= byteLimit) return str;
    let out = '';
    for (const ch of str) {
      if (Buffer.byteLength(out + ch + '…', 'utf8') > byteLimit) break;
      out += ch;
    }
    return `${out}…`;
  };

  let boundedBible = '';
  let boundedMandate = '';
  let bodyBudget = maxBytes;
  if (mandateDigest) {
    boundedMandate = clipUtf8(mandateDigest, 420);
    bodyBudget = Math.max(800, bodyBudget - Buffer.byteLength(boundedMandate, 'utf8') - 1);
  }
  if (bibleDigest) {
    const bibleBudget = Math.max(400, Math.floor(maxBytes * 0.45));
    boundedBible = clipUtf8(bibleDigest, bibleBudget);
    bodyBudget = Math.max(800, bodyBudget - Buffer.byteLength(boundedBible, 'utf8') - 1);
  }

  let text = lines.join('\n');
  // 超预算时从分镜明细开始收缩，保证概况、进行中、失败、预算包状态与创作设定集留下。
  while (Buffer.byteLength(text, 'utf8') > bodyBudget) {
    const index = lines.findLastIndex((line) => line.startsWith('  镜'));
    if (index < 0) { text = clipUtf8(text, bodyBudget); break; }
    lines.splice(index, 1);
    const hidden = lines.filter((line) => line.startsWith('…')).length;
    if (!hidden) lines.push('…分镜明细已收缩，需要时用 canvas_get 读取分镜板');
    text = lines.join('\n');
  }
  if (boundedBible) {
    text = `${text}\n${boundedBible}`;
  }
  if (boundedMandate) {
    text = `${text}\n${boundedMandate}`;
  }
  return { text, snapshot: snapshotOf(nodes), stats: { revision: canvas?.revision ?? null, nodes: nodes.length, connections: connections.length } };
}

// 快照：节点 id → 内容指纹/状态/标题。只存很小的几个字段，进会话文档。
export function snapshotOf(nodes) {
  const out = {};
  for (const node of nodes || []) {
    if (!node?.id) continue;
    out[node.id] = { t: clip(node.title, 30), h: contentFingerprint(node), s: nodeState(node), y: node.type };
  }
  return out;
}

// 对比“上次对话结束时”和“现在”：返回给助手看的一行说明；没有变化返回空串。
export function describeChangesSince(previous, current, { limit = 420 } = {}) {
  if (!previous || typeof previous !== 'object') return '';
  const parts = [];
  const name = (entry) => `「${clip(entry?.t, 14) || '未命名'}」`;
  const list = (items) => items.slice(0, 5).join('') + (items.length > 5 ? `等 ${items.length} 个` : '');
  const edited = [], added = [], removed = [], done = [], failed = [];
  for (const [id, now] of Object.entries(current)) {
    const before = previous[id];
    if (!before) { added.push(name(now)); continue; }
    if (before.s !== now.s) {
      if (now.s === 'done' && before.s !== 'done') { done.push(name(now)); continue; }
      if (now.s === 'failed') { failed.push(name(now)); continue; }
    }
    if (before.h !== now.h && before.s === now.s) edited.push(name(now));
  }
  for (const [id, before] of Object.entries(previous)) if (!current[id]) removed.push(name(before));
  if (edited.length) parts.push(`用户修改了${list(edited)}`);
  if (added.length) parts.push(`新增 ${added.length} 个节点（${list(added)}）`);
  if (removed.length) parts.push(`删除了${list(removed)}`);
  if (done.length) parts.push(`${list(done)}生成完成`);
  if (failed.length) parts.push(`${list(failed)}生成失败`);
  if (!parts.length) return '';
  return clip(`自上次对话结束后：${parts.join('；')}。以此为准，不要覆盖这些变化。`, limit);
}

// 统一判断媒体节点是否属于“非分镜镜头”资产（同时用于制作现场摘要与回合末写回检查）：
// - 时间线成片交付（taskType === 'timeline_render'）
// - 角色卡/风格板/动作演示板等非镜头资产（workflowKind && workflowKind !== 'shot'）
// - 拆图/抽帧/超分/智能消除等派生结果或占位节点（derivedKind / derivedFromNodeId）
// - 非生成来源的结果节点（nodeRole === 'result' 且 resultOrigin 存在且不是 'generated'）
// 注意：同轮 canvas_nodes_create + canvas_generation_submit 生成的普通镜头节点虽会被回写
// nodeRole='result', resultOrigin='generated' 且不带 workflowKind，这里仍返回 false，
// 确保漏绑分镜行的生成镜头会被正常拦住。
function isNonStoryboardMediaNode(node) {
  const meta = node?.metadata;
  if (!meta || typeof meta !== 'object') return false;
  if (meta.taskType === 'timeline_render') return true;
  if (meta.workflowKind && meta.workflowKind !== 'shot') return true;
  if (meta.derivedKind || meta.derivedFromNodeId) return true;
  if (meta.nodeRole === 'result' && meta.resultOrigin && meta.resultOrigin !== 'generated') return true;
  return false;
}

// 检查本轮新建的媒体节点是否已回写分镜行且视频节点已连线首帧图；未补齐时返回单行提醒。
export function buildUnboundMediaReminder(canvas, createdNodeIds) {
  if (!canvas || !Array.isArray(createdNodeIds) || createdNodeIds.length === 0) return '';
  const nodes = Array.isArray(canvas.nodes) ? canvas.nodes : [];
  const connections = Array.isArray(canvas.connections) ? canvas.connections : [];
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const scriptNodes = nodes.filter((n) => n.type === 'script' && (n.metadata?.storyboard?.rows?.length || 0) > 0);
  if (scriptNodes.length === 0) return '';
  const boundIds = new Set();
  for (const s of scriptNodes) {
    for (const r of s.metadata?.storyboard?.rows || []) {
      if (r.imageNodeId) boundIds.add(r.imageNodeId);
      if (r.videoNodeId) boundIds.add(r.videoNodeId);
    }
  }
  const createdSet = new Set(createdNodeIds);
  const candidateMedia = nodes.filter(
    (n) => createdSet.has(n.id) && (n.type === 'image' || n.type === 'video') && !isNonStoryboardMediaNode(n),
  );
  const unboundMedia = candidateMedia.filter((n) => !boundIds.has(n.id));
  const createdImages = candidateMedia.filter((n) => n.type === 'image');
  const unlinkedVideos = createdImages.length > 0
    ? candidateMedia.filter(
        (n) =>
          n.type === 'video' &&
          !connections.some((e) => e.toNodeId === n.id && byId.get(e.fromNodeId)?.type === 'image'),
      )
    : [];
  if (unboundMedia.length === 0 && unlinkedVideos.length === 0) return '';
  const hints = [];
  if (unboundMedia.length > 0) {
    const list = unboundMedia.map((n) => `${n.id}「${n.title || n.type}」`).join('、');
    hints.push(`本轮新建的媒体节点（${list}）尚未通过 canvas_script_row_update 的 imageNodeId/videoNodeId 写回对应分镜行`);
  }
  if (unlinkedVideos.length > 0) {
    const vList = unlinkedVideos.map((n) => `${n.id}「${n.title || n.type}」`).join('、');
    hints.push(`本轮新建的视频节点（${vList}）尚未通过 canvas_edge_create 连接对应的首帧图节点`);
  }
  return `[制作现场检查] ${hints.join('；')}（当前画布 expectedRevision=${canvas.revision}）。请先补齐上述绑定/连线后再回复用户。`;
}
