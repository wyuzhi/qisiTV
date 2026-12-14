// 一轮对话的画布影响与付费生成提议：从成功的工具结果里当场累计，
// 而不是把工具结果正文留在日志里（画布读取结果很大，也没必要外发）。
//
// 供应商定义同样放在这里：协议决定用哪个 pi-ai 适配器，宿主不再假设一切都是
// OpenAI 兼容接口，地址形状由后端按协议整理好后下发。

import { getBuiltinModels } from '@earendil-works/pi-ai/providers/all';
import { normalizeInputModalities } from './extensions/pi-creative-media/media-payload.mjs';

export const SUPPORTED_APIS = ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'];
const CANONICAL_REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

export function normalizeReasoningEfforts(value) {
  const rawItems = typeof value === 'string'
    ? value.split(',')
    : Array.isArray(value)
      ? value
      : [];
  const present = new Set();
  for (const raw of rawItems) {
    const token = typeof raw === 'string'
      ? raw
      : raw && typeof raw === 'object'
        ? (raw.value ?? raw.id ?? '')
        : '';
    const norm = String(token || '').trim().toLowerCase();
    if (norm === 'off' || norm === 'disabled' || norm === 'none') {
      present.add('none');
    } else if (CANONICAL_REASONING_EFFORTS.includes(norm)) {
      present.add(norm);
    }
  }
  return CANONICAL_REASONING_EFFORTS.filter((effort) => present.has(effort));
}

export function buildThinkingLevelMapFromEfforts(efforts, { api = '', compat = undefined } = {}) {
  const normalized = normalizeReasoningEfforts(efforts);
  if (normalized.length === 0) return undefined;
  const allowed = new Set(normalized);
  const isAnthropicAdaptive = api === 'anthropic-messages' && compat?.forceAdaptiveThinking === true;
  const isGoogle = api === 'google-generative-ai';
  const map = {
    off: allowed.has('none') ? 'none' : null,
    minimal: !isAnthropicAdaptive && allowed.has('minimal') ? 'minimal' : null,
    low: allowed.has('low') ? 'low' : null,
    medium: allowed.has('medium') ? 'medium' : null,
    high: allowed.has('high') ? 'high' : null,
  };
  if (isGoogle) {
    map.xhigh = null;
    map.max = null;
  } else {
    if (allowed.has('xhigh')) map.xhigh = 'xhigh';
    if (allowed.has('max')) map.max = 'max';
  }
  return map;
}
const QWEN_CATALOG_PROVIDERS = ['qwen-token-plan', 'qwen-token-plan-cn'];
const CATALOG_PROVIDERS = ['opencode-go', 'opencode', 'deepseek', 'anthropic', 'openai', 'zai', 'google', ...QWEN_CATALOG_PROVIDERS];
const QWEN_HYBRID_MODEL_RE = /^(?:qwen-?[34]|qwen-(?:plus|max|turbo|flash))(?:$|[-.])/;
const NON_HYBRID_QWEN_VARIANT_RE = /(?:^|[-.])(instruct|coder|thinking|image|ocr|tts|asr|mt|embedding|rerank)(?:$|[-.])/;

function normalizeModelSlug(modelId) {
  const raw = String(modelId || '').trim().toLowerCase();
  const slash = raw.lastIndexOf('/');
  return slash >= 0 ? raw.slice(slash + 1) : raw;
}

function isDashScopeBaseUrl(baseUrl) {
  try {
    const host = new URL(String(baseUrl || '').trim()).hostname.toLowerCase();
    return (
      host === 'dashscope.aliyuncs.com' ||
      host.endsWith('.dashscope.aliyuncs.com') ||
      (host.startsWith('dashscope-') && host.endsWith('.aliyuncs.com')) ||
      host === 'maas.aliyuncs.com' ||
      host.endsWith('.maas.aliyuncs.com') ||
      host === 'qianwenaiapi.com' ||
      host.endsWith('.qianwenaiapi.com') ||
      host === 'qwencloudapi.com' ||
      host.endsWith('.qwencloudapi.com')
    );
  } catch {
    return false;
  }
}

function isNonHybridDashScopeModel(modelId) {
  const slug = normalizeModelSlug(modelId);
  if (!slug) return true;
  if (slug.startsWith('qwq') || /^qwen-?[12](?:$|[-.])/.test(slug)) return true;
  return NON_HYBRID_QWEN_VARIANT_RE.test(slug);
}

function isQwenHybridThinkingModel(modelId) {
  const slug = normalizeModelSlug(modelId);
  return QWEN_HYBRID_MODEL_RE.test(slug) && !NON_HYBRID_QWEN_VARIANT_RE.test(slug);
}

function isOpenRouterBaseUrl(baseUrl) {
  try {
    const host = new URL(String(baseUrl || '').trim()).hostname.toLowerCase();
    return host === 'openrouter.ai' || host.endsWith('.openrouter.ai');
  } catch {
    return false;
  }
}

function isOfficialAnthropicBaseUrl(baseUrl) {
  try {
    return new URL(String(baseUrl || '').trim()).hostname.toLowerCase() === 'api.anthropic.com';
  } catch {
    return false;
  }
}

function isOfficialOpenAIBaseUrl(baseUrl) {
  try {
    return new URL(String(baseUrl || '').trim()).hostname.toLowerCase() === 'api.openai.com';
  } catch {
    return false;
  }
}

function stripDateSuffix(slug) {
  return String(slug || '').replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/, '');
}

function inferAnthropicReasoning(modelId) {
  const slug = normalizeModelSlug(modelId);
  if (!slug) return false;
  if (/-thinking(?:$|-)/.test(slug)) return true;
  if (!/^claude-/.test(slug)) return false;
  // Claude 3 / 3.5 系列不支持 extended thinking（3.7 及 4/5 系列支持）。
  if (/^claude-3(?:(?:\.5|-5)(?:$|-)|-(?:opus|sonnet|haiku)(?:$|-))/.test(slug)) {
    return false;
  }
  return true;
}

function inferGoogleReasoning(modelId) {
  const slug = normalizeModelSlug(modelId);
  if (!slug) return false;
  return (
    /^gemini-(?:2\.5|3(?:\.\d+)?|[4-9]|[1-9]\d)(?:$|-)/.test(slug) ||
    /^gemini-(?:flash|pro)(?:-lite)?-latest$/.test(slug) ||
    /^gemma-?4(?:$|-)/.test(slug) ||
    /-thinking(?:$|-)/.test(slug)
  );
}

function inferGoogleThinkingLevelMap(modelId, catalogModel) {
  if (catalogModel?.thinkingLevelMap) {
    return structuredClone(catalogModel.thinkingLevelMap);
  }
  const slug = normalizeModelSlug(modelId);
  // Gemini 2.5 Pro 不支持 thinkingBudget=0；除此处声明 off:null 外，
  // 实际出网兜底由 media-content.mjs 的 adaptGoogleMediaRequest 把 thinkingBudget=0 抬到 128。
  if (/^gemini-2\.5-pro(?:$|-)/.test(slug)) {
    return { off: null };
  }
  if (/^gemma-?4(?:$|-)/.test(slug)) {
    return { off: null, minimal: 'MINIMAL', low: null, medium: null, high: 'HIGH' };
  }
  if (
    /^gemini-(?:3(?:\.\d+)?|[4-9]|[1-9]\d)(?:$|-)/.test(slug) ||
    /^gemini-(?:flash|pro)(?:-lite)?-latest$/.test(slug)
  ) {
    const isPro = /(?:^|-)pro(?:$|-)/.test(slug);
    return {
      off: null,
      minimal: isPro ? null : 'minimal',
      low: 'low',
      medium: 'medium',
      high: 'high',
      xhigh: null,
      max: null,
    };
  }
  return undefined;
}

function inferOpenAIResponsesReasoning(modelId) {
  const slug = normalizeModelSlug(modelId);
  if (!slug || /-chat(?:$|-)/.test(slug)) return false;
  return /^(?:o[134](?:$|-)|gpt-(?:[5-9]|[1-9]\d)(?:$|[.-])|codex(?:$|-))/.test(slug);
}

function inferOpenAIResponsesThinkingLevelMap(modelId, catalogModel) {
  if (catalogModel?.thinkingLevelMap) {
    return structuredClone(catalogModel.thinkingLevelMap);
  }
  const slug = normalizeModelSlug(modelId);
  if (!inferOpenAIResponsesReasoning(slug)) return undefined;
  // o1/o3/o4 与初代 gpt-5（非 5.1+）拒绝 effort="none"，关闭思考时避免发非法 effort。
  if (/^o[134](?:$|-)/.test(slug)) {
    return { off: null, minimal: null };
  }
  if (/^gpt-5(?:$|-(?!\d)|\.0(?:$|-))/.test(slug)) {
    return { off: null };
  }
  return undefined;
}

function inferLegacyDefaultMaxTokens(api, modelId) {
  const slug = normalizeModelSlug(modelId);
  if (api === 'anthropic-messages') {
    if (/^claude-3-(?:opus|sonnet|haiku)(?:$|-)/.test(slug)) return 4096;
    if (/^claude-3(?:\.5|-5)(?:$|-)/.test(slug)) return 8192;
  }
  if (api === 'google-generative-ai' && /^gemini-(?:1\.5|2\.0)(?:$|-)/.test(slug)) {
    return 8192;
  }
  return 16384;
}

function preferredCatalogProviders(api, modelId, baseUrl) {
  const canonicalByApi = {
    'anthropic-messages': 'anthropic',
    'openai-responses': 'openai',
    'google-generative-ai': 'google',
  };
  const ordered = [];
  const push = (provider) => {
    if (provider && !ordered.includes(provider)) ordered.push(provider);
  };
  if (api === 'openai-completions' && (isDashScopeBaseUrl(baseUrl) || isQwenHybridThinkingModel(modelId))) {
    for (const p of QWEN_CATALOG_PROVIDERS) push(p);
  }
  if (canonicalByApi[api]) push(canonicalByApi[api]);
  for (const p of CATALOG_PROVIDERS) push(p);
  return ordered;
}

function findCatalogModel(modelId, api, baseUrl = '') {
  if (!modelId) return null;
  const providers = preferredCatalogProviders(api, modelId, baseUrl);
  const slug = normalizeModelSlug(modelId);
  const undatedSlug = stripDateSuffix(slug);
  let sameApiSlug = null;
  let sameApiUndated = null;
  let crossApiExact = null;
  let crossApiSlug = null;
  let crossApiUndated = null;
  for (const provider of providers) {
    for (const candidate of getBuiltinModels(provider)) {
      const candidateSlug = normalizeModelSlug(candidate.id);
      const isSameApi = candidate.api === api;
      if (candidate.id === modelId) {
        if (isSameApi) return { model: candidate, sameApi: true };
        if (!crossApiExact) crossApiExact = candidate;
      } else if (slug && candidateSlug === slug) {
        if (isSameApi && !sameApiSlug) sameApiSlug = candidate;
        else if (!isSameApi && !crossApiSlug) crossApiSlug = candidate;
      } else if (undatedSlug && undatedSlug !== slug && candidateSlug === undatedSlug) {
        if (isSameApi && !sameApiUndated) sameApiUndated = candidate;
        else if (!isSameApi && !crossApiUndated) crossApiUndated = candidate;
      }
    }
  }
  if (sameApiSlug) return { model: sameApiSlug, sameApi: true };
  if (sameApiUndated) return { model: sameApiUndated, sameApi: true };
  if (crossApiExact) return { model: crossApiExact, sameApi: false };
  if (crossApiSlug) return { model: crossApiSlug, sameApi: false };
  if (crossApiUndated) return { model: crossApiUndated, sameApi: false };
  return null;
}

// This compatibility route has returned concatenated arguments for distinct
// calls, including when parallel_tool_calls=false. Never guess missing names
// or IDs from that payload. Business tools retain their own batch parameters.
export function toolCallCapabilityContext({ api, modelId }) {
  return api === 'openai-completions' && modelId === 'gemini-3.8-flash'
    ? '[本轮工具通路限制，优先于多工具合并建议和「计划更新与提方案同一次响应发出」的要求：每条模型响应只调用一个工具，等结果再决定下一步；不能同一响应发出多个不同工具调用。优先用单个业务工具的批量或组合参数：model_catalog capabilities、canvas_script_prepare script、混合 canvas_generation_submit。需要成片和可编辑工程时使用 canvas_timeline_deliver，一次完成时间线保存、合成、画布绑定和工程导出；不要拆成逐步调用，只有组合回执明确失败时才恢复对应原步骤。计划更新与其他工具也分开。这是兼容通路限制，不需要用户逐步确认或人工续做。]'
    : '';
}

export function newTurnAccumulator() {
  return { turnId: '', seq: 0, toolSeq: 0, revisionBefore: 0, revisionAfter: 0,
    createdNodeIds: [], updatedNodeIds: [], createdEdgeIds: [], operationIds: [], proposals: [], scriptProposals: [],
    timelineUpdated: false, writeChains: [], writeRequests: [] };
}

export function resetTurnAccumulator(turn, revisionBefore, turnId = '') {
  turn.seq += 1;
  turn.toolSeq = 0;
  turn.turnId = String(turnId || '');
  turn.revisionBefore = Number(revisionBefore || 0);
  turn.revisionAfter = 0;
  turn.createdNodeIds.length = 0;
  turn.updatedNodeIds.length = 0;
  turn.createdEdgeIds.length = 0;
  turn.operationIds.length = 0;
  turn.proposals.length = 0;
  turn.scriptProposals = [];
  turn.timelineUpdated = false;
  turn.deletedNodeIds=[];
  turn.deletedEdgeIds=[];
  turn.documentUpdated=false;
  turn.canvasChanges = {};
  turn.writeChains = [];
  turn.writeRequests = [];
  delete turn.studioReadAvailable;
  delete turn.canvasContextChanged;
  return turn;
}

// 每张画布只接续本轮自己的写入回执，不能借用另一张画布的版本。
// 每一步都是本轮带 expectedRevision 的写入，从上一步的结果版本接着写。
// 链内的每个版本都有本轮回执，所以模型拿链内旧版本发来的写入可以安全地接到链头上；
// 链外的版本（中间可能夹着别人的写入）照常交给后端 CAS 拒绝。
export function extendWriteChain(turn, canvasId, expectedRevision, revision) {
  if (!turn || !canvasId || !Number.isSafeInteger(expectedRevision) || !Number.isSafeInteger(revision)) return turn;
  if (revision <= expectedRevision) return turn;
  turn.writeChains ||= [];
  const chain = turn.writeChains.find(item => item.canvasId === canvasId);
  if (chain && expectedRevision === chain.head) {
    chain.head = revision;
  } else if (chain) {
    chain.start = expectedRevision;
    chain.head = revision;
  } else {
    turn.writeChains.push({ canvasId, start: expectedRevision, head: revision });
  }
  return turn;
}

// 返回应发送的 expectedRevision：落在本轮链内且落后于链头时换成链头，否则原样返回。
export function rebaseOntoWriteChain(turn, canvasId, expectedRevision) {
  if (!turn || !Number.isSafeInteger(expectedRevision)) return expectedRevision;
  const chain = turn.writeChains?.find(item => item.canvasId === canvasId);
  if (!chain) return expectedRevision;
  const { start, head } = chain;
  if (start <= expectedRevision && expectedRevision < head) return head;
  return expectedRevision;
}

function asStringList(value) {
  return Array.isArray(value) ? value.map((item) => String(item)).filter(Boolean) : [];
}

// 统一回执里的连带节点：操作显式改了别的节点时，模型和撤销都必须知道。
function alsoChangedNodeIds(result) {
  return Array.isArray(result?.alsoChanged)
    ? result.alsoChanged.map((item) => String(item?.nodeId || '')).filter(Boolean)
    : [];
}

function pushUpdatedNodeIds(turn, ids) {
  for (const id of ids) {
    if (!turn.updatedNodeIds.includes(id)) turn.updatedNodeIds.push(id);
  }
}

export function collectTurnEffects(turn, opID, result, operationId, { noTurnCanvas = false } = {}) {
  if (!turn || !result || typeof result !== 'object') return turn;
  if (noTurnCanvas || opID === 'canvas.timeline.render') return turn;
  if (turn.canvasId && result.canvasId && typeof result.revision==='number') {
    turn.canvasChanges ||= {};
    const target=turn.canvasChanges[result.canvasId] ||= {...newTurnAccumulator(),revisionBefore:result.canvasId===turn.canvasId ? turn.revisionBefore : result.revision-1};
    collectTurnEffects(target,opID,result,operationId);
    if(result.canvasId!==turn.canvasId) return turn;
  }
  if (typeof result.revision === 'number' && result.revision > turn.revisionAfter) {
    turn.revisionAfter = result.revision;
    if (operationId) turn.operationIds.push(String(operationId));
  }
  switch (opID) {
    case 'canvas.timeline.update':
      if (result.timelineUpdated === true) turn.timelineUpdated = true;
      break;
    case 'canvas.nodes.create':
    case 'canvas.script.prepare':
      for (const node of Array.isArray(result.created) ? result.created : []) {
        if (node && node.id) turn.createdNodeIds.push(String(node.id));
      }
      if (opID === 'canvas.script.prepare') {
        if (result.nodeId) turn.updatedNodeIds.push(String(result.nodeId));
        turn.createdEdgeIds.push(...asStringList(result.createdEdgeIds));
      }
      break;
    case 'canvas.video.extract_frames':
      for (const frame of Array.isArray(result.frames) ? result.frames : []) {
        if (frame && frame.nodeId) turn.createdNodeIds.push(String(frame.nodeId));
      }
      break;
    case 'canvas.image.split_grid':
      for (const cell of Array.isArray(result.cells) ? result.cells : []) {
        if (cell && cell.nodeId) turn.createdNodeIds.push(String(cell.nodeId));
      }
      break;
    case 'canvas.video.separate_audio':
      if (result.audioNodeId) turn.createdNodeIds.push(String(result.audioNodeId));
      if (result.mutedVideoNodeId) turn.createdNodeIds.push(String(result.mutedVideoNodeId));
      break;
    case 'canvas.video.add_label':
      if (result.nodeId) turn.createdNodeIds.push(String(result.nodeId));
      break;
    case 'canvas.video.split_shots':
      if (Array.isArray(result.createdNodeIds)) {
        for (const id of result.createdNodeIds) {
          if (id) turn.createdNodeIds.push(String(id));
        }
      } else {
        for (const shot of Array.isArray(result.shots) ? result.shots : []) {
          if (shot?.videoNodeId) turn.createdNodeIds.push(String(shot.videoNodeId));
          if (shot?.keyframeNodeId) turn.createdNodeIds.push(String(shot.keyframeNodeId));
        }
        if (result.storyboardNodeId) turn.createdNodeIds.push(String(result.storyboardNodeId));
      }
      break;
    case 'canvas.media.upscale':
    case 'canvas.video.smart_erase':
      if (result.nodeId) turn.createdNodeIds.push(String(result.nodeId));
      if (result.edgeId) turn.createdEdgeIds.push(String(result.edgeId));
      break;
    case 'canvas.nodes.configure':
      for (const item of Array.isArray(result.nodes) ? result.nodes : []) {
        if (item && item.nodeId) turn.updatedNodeIds.push(String(item.nodeId));
      }
      pushUpdatedNodeIds(turn, alsoChangedNodeIds(result));
      break;
    case 'canvas.node.update':
    case 'canvas.node.bind_asset':
    case 'canvas.node.configure':
    case 'canvas.node.move':
    case 'canvas.task.bind':
      if (result.nodeId) turn.updatedNodeIds.push(String(result.nodeId));
      pushUpdatedNodeIds(turn, alsoChangedNodeIds(result));
      break;
    case 'canvas.node.delete':
    case 'canvas.edge.delete':
      turn.deletedNodeIds=[...new Set([...(turn.deletedNodeIds || []),...asStringList(result.deletedNodeIds)])];
      turn.deletedEdgeIds=[...new Set([...(turn.deletedEdgeIds || []),...asStringList(result.deletedEdgeIds)])];
      break;
    case 'canvas.script.rows.append':
    case 'canvas.script.row.update':
    case 'canvas.script.row.remove':
      // 行绑定会改写产出连线；回执里的连线增删与 Go 撤销用的变更摘要保持一致。
      if (result.nodeId) turn.updatedNodeIds.push(String(result.nodeId));
      pushUpdatedNodeIds(turn, alsoChangedNodeIds(result));
      // 旧回执兼容：syncedNodeIds 只给 ID；新回执 alsoChanged 带字段。
      pushUpdatedNodeIds(turn, asStringList(result.syncedNodeIds));
      turn.createdEdgeIds.push(...asStringList(result.createdEdgeIds));
      turn.deletedEdgeIds=[...new Set([...(turn.deletedEdgeIds || []),...asStringList(result.deletedEdgeIds)])];
      break;
    case 'canvas.document.commit': turn.documentUpdated=true; break;
    case 'canvas.edge.create':
      // 重复连线会幂等返回（没有新增），这时不能算作本轮新建了连线。
      if (result.created && result.edgeId) turn.createdEdgeIds.push(String(result.edgeId));
      break;
    case 'canvas.generation.propose':
      if (result.proposalId) {
        turn.proposals.push({ proposalId: String(result.proposalId), kind: String(result.kind || ''),
          nodeIds: asStringList(result.nodeIds), model: String(result.model || ''),
          modelKey: String(result.modelKey || ''), note: String(result.note || ''),
          ...(Array.isArray(result.targets) ? { targets: result.targets } : {}),
          ...(result.estimate ? { estimate: result.estimate } : {}),
          ...(result.production ? { production: result.production } : {}),
          ...(typeof result.suggestedCapCny === 'number' && result.suggestedCapCny > 0 ? { suggestedCapCny: result.suggestedCapCny } : {}),
          ...(result.regenerate ? { regenerate: true } : {}),
          ...(result.source ? { source: { canvasId: result.source.canvasId,
            canvasRevision: result.source.canvasRevision, modelConfigRevision: result.source.modelConfigRevision } } : {}) });
      }
      break;
    case 'skill.script.run':
      if (result.proposal?.proposalId) {
        turn.scriptProposals ||= [];
        const index = turn.scriptProposals.findIndex((item) => item?.proposalId === result.proposal.proposalId);
        if (index >= 0) turn.scriptProposals[index] = result.proposal;
        else turn.scriptProposals.push(result.proposal);
      }
      break;
    default:
      break;
  }
  return turn;
}

// 刚创建、官方会话文件还没落盘的当前会话，历史应是空对话，而不是 404。
// 不是当前会话又找不到文件时返回 null，调用方必须保持 session_not_found。
export function unflushedSessionHistory(sessionId, activeSessionId) {
  if (!sessionId) return { sessionId: null, turns: [] };
  if (activeSessionId && sessionId === activeSessionId) return { sessionId, turns: [] };
  return null;
}

// turnChange 只在这一轮真的推进了画布版本时给出变更摘要；没写过画布时是 null。
export function turnChange(turn) {
  if (!turn) return null;
  const canvasChanges=Object.entries(turn.canvasChanges || {}).map(([canvasId,effect])=>({canvasId,...turnChange(effect)})).filter(c=>c.revisionAfter>c.revisionBefore);
  if (turn.revisionAfter <= turn.revisionBefore && !canvasChanges.length) return null;
  const change = { revisionBefore: turn.revisionBefore, revisionAfter: turn.revisionAfter,
    createdNodeIds: [...new Set(turn.createdNodeIds)], updatedNodeIds: [...new Set(turn.updatedNodeIds)],
    createdEdgeIds: [...new Set(turn.createdEdgeIds)] };
  if (turn.operationIds.length) change.operationIds = [...turn.operationIds];
  if (turn.timelineUpdated) change.timelineUpdated = true;
  if(turn.deletedNodeIds?.length) change.deletedNodeIds=[...turn.deletedNodeIds];
  if(turn.deletedEdgeIds?.length) change.deletedEdgeIds=[...turn.deletedEdgeIds];
  if(turn.documentUpdated) change.documentUpdated=true;
  if(canvasChanges.length) change.canvasChanges=canvasChanges;
  return change;
}

// sessionTitle 用第一条用户原文当标题（截到 40 字），而不是加过画布前缀的那份。
export function sessionTitle(turns) {
  const first = (turns || []).find((turn) => String(turn?.userText || '').trim());
  const text = String(first?.userText || '').trim();
  return text.length > 40 ? text.slice(0, 40) : text;
}

export function formatExternalReferencesSummary(references = []) {
  const externals = (Array.isArray(references) ? references : [])
    .filter((item) => item?.kind === 'external' && item.id && item?.externalAsset?.providerAsset?.uri)
    .map((item) => {
      const ext = item.externalAsset;
      const pa = ext.providerAsset;
      const fields = [
        `id=${String(item.id)}`,
        ext.title ? `title=${JSON.stringify(String(ext.title))}` : '',
        ext.kind ? `kind=${String(ext.kind)}` : '',
        `uri=${String(pa.uri)}`,
        pa.sourceName ? `source=${JSON.stringify(String(pa.sourceName))}` : '',
        Array.isArray(pa.protocols) && pa.protocols.length ? `protocols=${pa.protocols.map(String).join(',')}` : '',
        Array.isArray(pa.models) && pa.models.length ? `models=${pa.models.map(String).join(',')}` : '',
      ].filter(Boolean);
      return `{${fields.join(' ')}}`;
    });
  return externals.length > 0 ? `已引用外部素材: ${externals.join('; ')}` : '';
}

export function appendExternalReferencesToContent(content, references = []) {
  const summary = formatExternalReferencesSummary(references);
  if (!summary) return content;
  const line = `[${summary}]`;
  if (Array.isArray(content) && content.length > 0 && content[0]?.type === 'text' && typeof content[0].text === 'string') {
    const baseText = content[0].text;
    const text = baseText ? `${baseText}\n${line}` : line;
    return [{ ...content[0], text }, ...content.slice(1)];
  }
  return [{ type: 'text', text: line }, ...(Array.isArray(content) ? content : [])];
}

// turnContextPrefix 把后端验证过、随 Chat 信封下发的范围交给模型当固定上下文。
// 这里只是「告诉模型可以引用什么」，真正的授权仍在后端按回合记录裁决：
// 模型即使编造别的 assetId/canvasId，工具调用也会在共享操作层被 scope_denied 拒绝。
export function turnContextPrefix({ canvasId, selectedNodeIds = [], references = [], permissionMode = 'canvas' }) {
  const parts = [`当前画布 ${canvasId}`];
  parts.push(permissionMode==='read-only' ? '只能读取工作区内容，不能修改或生成' : permissionMode==='full-access' ? '可以读取和修改本工作区的画布；付费生成仍需用户确认' : '可修改当前画布，其他画布只读');
  const selected = selectedNodeIds.map((id) => String(id)).filter(Boolean);
  if (selected.length > 0) parts.push(`选中对象: ${selected.join(', ')}`);
  const assets = references.filter((item) => item?.kind === 'asset' && item.id).map((item) => String(item.id));
  const canvases = references.filter((item) => item?.kind === 'canvas' && item.id).map((item) => String(item.id));
  const externalSummary = formatExternalReferencesSummary(references);
  if (assets.length > 0) parts.push(`已引用素材: ${assets.join(', ')}`);
  if (canvases.length > 0) parts.push(`已引用画布${permissionMode==='full-access'?'':'（只读）'}: ${canvases.join(', ')}`);
  if (externalSummary) parts.push(externalSummary);
  return `[${parts.join('｜')}]`;
}

// providerRegistration 构造要登记给 pi 的供应商：
// 密钥以环境变量引用形式传入，宿主进程内解析，不写进 auth.json。
// 从官方 pi-ai 模型目录继承 reasoning、thinkingLevelMap、compat 与 input，再用宿主环境变量覆盖。
// OpenAI 兼容网关启用 prompt_cache_key 亲和性，由宿主在请求钩子里写入会话 ID。
export function providerRegistration({ api, baseUrl, modelId, maxTokens, contextWindow, inputModalities, reasoningEfforts }) {
  const catalog = findCatalogModel(modelId, api, baseUrl);
  const catalogModel = catalog?.model;
  const catalogCompat = catalog?.sameApi && catalogModel?.compat ? catalogModel.compat : undefined;
  const declaredEfforts = normalizeReasoningEfforts(reasoningEfforts);
  const hasDeclaredEfforts = declaredEfforts.length > 0;
  const declaredHasReasoning = declaredEfforts.some((effort) => effort !== 'none');
  const needsQwenThinkingFallback = api === 'openai-completions' &&
    !catalogCompat?.thinkingFormat &&
    (isQwenHybridThinkingModel(modelId) || (isDashScopeBaseUrl(baseUrl) && !isNonHybridDashScopeModel(modelId)));
  const needsOpenRouterClaudeCache = api === 'openai-completions' &&
    !catalogCompat?.cacheControlFormat &&
    isOpenRouterBaseUrl(baseUrl) &&
    /claude/i.test(modelId);
  let compat;
  if (api === 'openai-completions') {
    compat = {
      ...catalogCompat,
      ...(needsQwenThinkingFallback ? { thinkingFormat: 'qwen', supportsReasoningEffort: false } : {}),
      ...(hasDeclaredEfforts && declaredHasReasoning ? { supportsReasoningEffort: true } : {}),
      ...(needsOpenRouterClaudeCache ? { cacheControlFormat: 'anthropic' } : {}),
      promptCacheKeyMode: 'enabled',
    };
  } else if (api === 'anthropic-messages') {
    // 非官方 Anthropic 域名（第三方中转 / 代理网关）默认关闭 1h 缓存 TTL 与私有 2026 beta 字段，
    // 保留标准 5m ephemeral 缓存与常规思考协议，避免中转站返回 400。
    compat = isOfficialAnthropicBaseUrl(baseUrl)
      ? (catalogCompat ? { ...catalogCompat } : undefined)
      : {
          ...catalogCompat,
          allowedFallbackModels: undefined,
          supportsLongCacheRetention: false,
          supportsMessageThreads: false,
          supportsMidConvoEffort: false,
          supportsMidConvoSystemMessages: false,
          supportsMidConvoToolChanges: false,
          supportsStrictTools: false,
        };
  } else if (api === 'openai-responses') {
    // 非官方 OpenAI 域名关闭 OpenAI/Codex 私有扩展字段，保留标准 Responses + prompt_cache_key 避免网关 400。
    compat = isOfficialOpenAIBaseUrl(baseUrl)
      ? (catalogCompat ? { ...catalogCompat } : undefined)
      : {
          ...catalogCompat,
          supportsLongCacheRetention: false,
          supportsMidConvoEffort: false,
          supportsMidConvoSystemMessages: false,
          supportsAdditionalTools: false,
          supportsToolSearch: false,
          supportsExplicitPromptCacheMode: false,
          supportsStrictMode: false,
          supportsOpenAIGrammarTools: false,
        };
  } else {
    compat = catalogCompat ? { ...catalogCompat } : undefined;
  }
  const reasoning = hasDeclaredEfforts
    ? declaredHasReasoning
    : catalogModel
      ? Boolean(catalogModel.reasoning)
      : api === 'anthropic-messages'
        ? inferAnthropicReasoning(modelId)
        : api === 'google-generative-ai'
          ? inferGoogleReasoning(modelId)
          : api === 'openai-responses'
            ? inferOpenAIResponsesReasoning(modelId)
            : needsQwenThinkingFallback;
  const thinkingLevelMap = hasDeclaredEfforts
    ? buildThinkingLevelMapFromEfforts(declaredEfforts, { api, compat })
    : api === 'google-generative-ai'
      ? inferGoogleThinkingLevelMap(modelId, catalogModel)
      : api === 'openai-responses'
        ? inferOpenAIResponsesThinkingLevelMap(modelId, catalogModel)
        : catalogModel?.thinkingLevelMap
          ? structuredClone(catalogModel.thinkingLevelMap)
          : undefined;
  const resolvedContextWindow = Number(contextWindow) > 0
    ? Number(contextWindow)
    : (catalogModel?.contextWindow || 200000);
  const resolvedMaxTokens = Number(maxTokens) > 0
    ? Number(maxTokens)
    : Math.min(catalogModel?.maxTokens || inferLegacyDefaultMaxTokens(api, modelId), 32768);
  const declaredModalities = normalizeInputModalities(inputModalities);
  const resolvedInput = declaredModalities.length > 0
    ? (declaredModalities.includes('image') ? ['text', 'image'] : ['text'])
    : (Array.isArray(catalogModel?.input) ? [...catalogModel.input] : ['text', 'image']);
  // 费用核算以服务端定价接口为唯一来源，不在宿主登记表继承第三方内置目录价。
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  return {
    name: 'qisiTV', baseUrl, apiKey: '$BEEFTV_AGENT_API_KEY', api,
    models: [{
      id: modelId,
      name: modelId,
      reasoning,
      ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
      ...(compat ? { compat } : {}),
      input: resolvedInput,
      cost,
      contextWindow: resolvedContextWindow,
      maxTokens: resolvedMaxTokens,
    }],
  };
}

// 与 Go 侧 outbound.blockedOutboundHeader 保持一致，保留 CF-AIG-Authorization 等合法网关头。
const BLOCKED_CUSTOM_HEADERS = new Set([
  'accept',
  'authorization',
  'x-api-key',
  'x-goog-api-key',
  'x-beeftv-agent-token',
  'host',
  'content-length',
  'content-type',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'upgrade',
  'forwarded',
  'cookie',
  'set-cookie',
  'proxy-authorization',
]);

// 解析 Go 后端通过 BEEFTV_AGENT_HEADERS 下发的渠道自定义请求头；
// 仅保留合法 RFC 9110 可见 ASCII 字面键值（避免 Fetch Headers.set 抛 ByteString TypeError），
// 且不走 pi-ai 的 $ENV / !cmd 解析器。
export function parseHostHeadersEnv(rawValue = '') {
  const trimmed = String(rawValue || '').trim();
  if (!trimmed) return [];
  let decoded;
  try {
    decoded = JSON.parse(trimmed);
  } catch {
    return [];
  }
  const pairs = Array.isArray(decoded)
    ? decoded.map((item) => [item?.name, item?.value])
    : decoded && typeof decoded === 'object'
      ? Object.entries(decoded)
      : [];
  const result = [];
  const seen = new Set();
  for (const [rawName, rawVal] of pairs) {
    const name = String(rawName || '').trim();
    const value = String(rawVal || '').trim();
    if (!name || !value) continue;
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/.test(name)) continue;
    if (!/^[\t\x20-\x7e]+$/.test(value) || value.length > 4096) continue;
    const lower = name.toLowerCase();
    if (
      BLOCKED_CUSTOM_HEADERS.has(lower) ||
      lower.startsWith('x-forwarded-') ||
      lower.startsWith('x-canvas-') ||
      seen.has(lower)
    ) {
      continue;
    }
    seen.add(lower);
    result.push([name, value]);
    if (result.length >= 32) break;
  }
  return result;
}

// providerUnavailableReason 给出机器可读原因，交给后端的状态投影使用。
export function providerUnavailableReason({ modelId, baseUrl, apiKey, api }) {
  if (!modelId || !baseUrl || !apiKey) return 'model_not_configured';
  if (!SUPPORTED_APIS.includes(api)) return 'model_protocol_unsupported';
  return '';
}

// parseHostBaseUrlEnv 拆分 BEEFTV_AGENT_BASE_URL 的末尾 `#`（无默认版本前缀标记）：
// Anthropic SDK 固定拼 `/v1/messages`，末尾带 `#` 的渠道在发送前由 resolveHostModelRequestUrl 剥掉这层自动补上的 `/v1`。
export function parseHostBaseUrlEnv(rawValue = '') {
  const trimmed = String(rawValue).trim();
  const isRaw = trimmed.endsWith('#') && !trimmed.slice(0, -1).includes('#');
  const candidate = isRaw ? trimmed.slice(0, -1) : trimmed;
  const baseUrl = /[?#]/.test(candidate) ? candidate : candidate.replace(/\/+$/, '');
  return { baseUrl, isRaw };
}

export function resolveHostModelRequestUrl(rawUrl, { baseUrl, isRaw, api }) {
  if (!isRaw || api !== 'anthropic-messages' || !baseUrl) return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    const base = new URL(baseUrl);
    if (parsed.origin !== base.origin) return rawUrl;
    const basePath = base.pathname.replace(/\/+$/, '');
    const sdkPrefix = `${basePath}/v1/`;
    if (parsed.pathname.startsWith(sdkPrefix)) {
      parsed.pathname = `${basePath}/${parsed.pathname.slice(sdkPrefix.length)}`;
      return parsed.toString();
    }
    return rawUrl;
  } catch {
    return rawUrl;
  }
}

// SDK 终态消息而不是 Promise 是否 reject 决定模型调用是否成功。
export function modelTurnCompletion(lastAssistantMessage, promptError = null, budgetFailure = null, { cancelled = false, timedOut = false } = {}) {
  const reply = (lastAssistantMessage?.content || [])
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text).join('');
  if (budgetFailure) return { reply, error: budgetFailure.message, errorReason: budgetFailure.reason };
  if (timedOut) return { reply, error: '这一轮处理超时，已停止继续执行。', errorReason: 'turn_timeout' };
  if (cancelled) return { reply, error: null, errorReason: null };
  if (promptError) return { reply, error: String(promptError), errorReason: 'model_request_failed' };
  if (lastAssistantMessage?.stopReason === 'error') {
    return { reply, error: lastAssistantMessage.errorMessage || '模型调用没有完成', errorReason: 'model_request_failed' };
  }
  return { reply, error: null, errorReason: null };
}

// Starts and completions share the official SessionManager journal; no second chat database.
// A missing completion after restart is an interrupted turn, not an empty history.
export function projectTurnHistory(entries, turnType, activeTurnId = '') {
  const turns = new Map();
  const supplements = new Map();
  for (const entry of entries) {
    if (entry.type !== 'custom' || !entry.data?.turnId) continue;
    const data = entry.data;
    if (entry.customType === `${turnType}.supplement`) {
      const list = supplements.get(data.turnId) || [];
      list.push(data.message);
      supplements.set(data.turnId, list);
      continue;
    }
    if (entry.customType === turnType) {
      turns.set(data.turnId, { finished: true, data });
    } else if (entry.customType === `${turnType}.started` && !turns.has(data.turnId)) {
      turns.set(data.turnId, { finished: false, data: {
        ...data, reply: '', toolCalls: [], change: null, proposals: [], cancelled: false,
        error: '上一轮执行中断，请核对已落地的改动。', errorReason: 'turn_interrupted',
      } });
    }
  }
  return [...turns.values()]
    .filter((entry) => entry.finished || entry.data.turnId !== activeTurnId)
    .map((entry) => {
      const accepted = supplements.get(entry.data.turnId) || entry.data.supplements;
      return accepted ? { ...entry.data, supplements: accepted } : entry.data;
    });
}
