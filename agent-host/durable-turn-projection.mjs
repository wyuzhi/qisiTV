// 这一回合唯一的展示投影：可见正文与可读思考都从同一份官方事件里出。
// 实时、终态与重开历史共用这里的形状，界面不另建只会拼字符串的 reasoning reducer。
import { businessLifecycle } from './business-progress.mjs';
import {
  PARTIAL_OUTPUT_STREAM_INTERRUPTED,
  classifyModelFailureReason,
  sanitizeRawStopReason,
} from './model-transport-error.mjs';

const COMPACTION_ENTRY_KIND = 'pi.compaction';
const isUserInputEntry = (entry) => Boolean(
  entry && entry.kind !== COMPACTION_ENTRY_KIND
  && (entry.role === 'user' || (entry.model || []).some((message) => message?.role === 'user')),
);

const isPreservedPartialError = (message) =>
  message?.role === 'assistant'
  && message.stopReason === 'error'
  && message.errorMessage === PARTIAL_OUTPUT_STREAM_INTERRUPTED;

const visibleTextOf = (message) => message?.role === 'assistant' && (message.stopReason !== 'error' || isPreservedPartialError(message))
  ? (message.content || []).filter((block) => block?.type === 'text').map((block) => block.text || '').join('') : '';

// 只留展示需要的字段：签名、redacted 载荷、工具参数与上游错误都不进投影。
function projectBlock(block) {
  if (block?.type === 'thinking') return { type: 'thinking', thinking: typeof block.thinking === 'string' ? block.thinking : '', redacted: block.redacted === true };
  if (block?.type === 'text') return { type: 'text', text: typeof block.text === 'string' ? block.text : '' };
  return { type: 'text', text: '' };
}

function projectMessage(message) {
  return message?.role === 'assistant'
    ? {
      role: 'assistant',
      ...(message.stopReason !== undefined ? { stopReason: message.stopReason } : {}),
      ...(message.errorMessage === PARTIAL_OUTPUT_STREAM_INTERRUPTED ? { errorMessage: PARTIAL_OUTPUT_STREAM_INTERRUPTED } : {}),
      content: (message.content || []).map(projectBlock),
    }
    : null;
}

/**
 * 实时流、turn_end 与重开历史共用的唯一正文纯投影：
 * 按本次提交的官方条目顺序与身份去重拼接，后续仅调用工具（如 control.terminate）
 * 且无新正文的步骤不会清空前面已提交给用户的说明。
 */
export function durableTurnReplyText(entries, liveMessage = null) {
  const byId = new Map();
  for (const entry of entries || []) {
    if (!entry || entry.id === undefined || entry.kind === COMPACTION_ENTRY_KIND) continue;
    if (isUserInputEntry(entry)) {
      byId.clear();
      continue;
    }
    const assistant = entry.role === 'assistant' ? entry : (entry.model || []).find((message) => message?.role === 'assistant');
    if (assistant) byId.set(entry.id, projectMessage(assistant));
  }
  const parts = [];
  for (const message of byId.values()) {
    const part = visibleTextOf(message);
    if (part.trim()) parts.push(part);
  }
  const live = visibleTextOf(projectMessage(liveMessage));
  if (live) parts.push(live);
  return parts.join('\n\n');
}

/**
 * 官方已经给到用户的可读思考：redacted 与空文本都不算。
 * 这里只读 thinking 正文，不读签名，也不解码任何不透明载荷。
 */
export function readableThinking(message) {
  if (message?.role !== 'assistant') return [];
  return (message.content || []).flatMap((block, contentIndex) => block?.type === 'thinking' && block.redacted !== true
    && typeof block.thinking === 'string' && block.thinking.trim() ? [{ contentIndex, text: block.thinking }] : []);
}

/** 终态与历史回合的思考片段：与实时流同形，已结束的块一律是 done。 */
export function durableReasoningSegments(entries) {
  return (entries || []).flatMap((entry) => {
    const assistant = entry?.model?.[0];
    if (assistant?.role !== 'assistant') return [];
    return readableThinking(assistant).map(({ contentIndex, text }) => ({ id: `${entry.id}:${contentIndex}`, text, status: 'done' }));
  });
}

// Durable publishes whole messages/blocks as well as append deltas. Keep one
// current-turn projection so replacement and overflow snapshots cannot duplicate text.
export function createDurableTurnProjection() {
  let afterEntry = Infinity;
  let completed = new Map();
  let message = null;
  // 进行中消息的临时身份：message_end 后由对应 entry 取代这一槽，不拿它当会话唯一 ID。
  let messageSerial = 0;
  let text = '';
  let reasoning = [];
  // 已经推送过可读思考：之后变空要发空数组让界面清掉旧内容，从来没有过则不发空事件。
  let published = false;
  let initialized = false;

  // 一个正在生成的消息里只有最后一块还在长，其余思考块已经写完。
  const segmentsOf = (owner, thinking, streamingIndex) => thinking.map(({ contentIndex, text: body }) => ({
    id: `${owner}:${contentIndex}`, text: body, status: contentIndex === streamingIndex ? 'streaming' : 'done' }));

  const compose = () => {
    const entries = [...completed.entries()];
    return {
      text: durableTurnReplyText(entries.map(([id, entry]) => ({ id, ...entry })), message),
      reasoning: [
        ...entries.flatMap(([entryId, entry]) => segmentsOf(entryId, readableThinking(entry), -1)),
        ...(message ? segmentsOf(`live-${messageSerial}`, readableThinking(message), message.content.length - 1) : []),
      ],
    };
  };

  return {
    get text() { return text; },
    get reasoning() { return reasoning; },
    get initialized() { return initialized; },
    accept(event) {
      switch (event?.type) {
        case 'snapshot': {
          const live = event.docs?.['pi.live'] || event;
          if (event.afterEntry !== undefined) afterEntry = event.afterEntry;
          completed = new Map();
          for (const entry of (event.entries || []).filter((item) => item.id > afterEntry)) {
            if (entry.kind === COMPACTION_ENTRY_KIND) continue;
            if (isUserInputEntry(entry)) {
              completed.clear();
              continue;
            }
            const projected = projectMessage(entry.model?.[0]);
            if (projected) completed.set(entry.id, projected);
          }
          message = projectMessage(live.generation?.message);
          if (message) messageSerial += 1;
          break;
        }
        case 'message_start':
          if (event.message?.role !== 'assistant') return [];
          message = projectMessage(event.message);
          messageSerial += 1;
          break;
        case 'message_update':
          for (const change of event.changes || []) {
            if (change.type === 'message') {
              message = projectMessage(change.message);
              if (message) messageSerial += 1;
              continue;
            }
            if (!message) message = { role: 'assistant', content: [] };
            // 正文与思考各自成块；工具参数、签名和上游错误留在官方记录里。
            if (change.type === 'text_start' || change.type === 'thinking_start' || change.type === 'block') {
              message.content[change.contentIndex] = projectBlock(change.block);
            } else if (change.type === 'text_delta') {
              const previous = message.content[change.contentIndex];
              message.content[change.contentIndex] = { type: 'text', text: (previous?.type === 'text' ? previous.text : '') + change.delta };
            } else if (change.type === 'thinking_delta') {
              const previous = message.content[change.contentIndex];
              const open = previous?.type === 'thinking' ? previous : null;
              // redacted 是块的属性：追加增量不能把它变成可读内容。
              message.content[change.contentIndex] = { type: 'thinking', thinking: (open?.thinking || '') + change.delta, redacted: open?.redacted === true };
            }
          }
          break;
        case 'message_end':
          if (!event.entry || event.entry.id <= afterEntry || event.entry.kind === COMPACTION_ENTRY_KIND) return [];
          if (isUserInputEntry(event.entry)) {
            completed.clear();
            message = null;
            break;
          }
          if (event.entry?.model?.[0]?.role !== 'assistant') return [];
          completed.set(event.entry.id, projectMessage(event.entry.model[0]));
          message = null;
          break;
        default: return [];
      }
      const next = compose();
      const payloads = [];
      if (!initialized || next.text !== text) payloads.push({ type: 'text_snapshot', text: next.text });
      // 没有可读思考就不发空快照：界面据此不生成空的思考抽屉。
      // 已经推送过可读思考后变空（块被替换成空或 redacted）则必须发完整空数组，否则界面留着旧内容。
      if (JSON.stringify(next.reasoning) !== JSON.stringify(reasoning) && (next.reasoning.length > 0 || published)) {
        payloads.push({ type: 'reasoning_snapshot', segments: next.reasoning });
      }
      if (next.reasoning.length) published = true;
      initialized = true;
      text = next.text;
      reasoning = next.reasoning;
      return payloads;
    },
  };
}

const PUBLIC_TURN_ERROR_TEXT = {
  model_error: '模型没有完成回复。已经完成的操作会保留，请检查结果后再继续。',
  provider_error: '模型没有完成回复。已经完成的操作会保留，请检查结果后再继续。',
  model_network_error: '无法连接模型服务。可在「通用设置 → 网络代理」检查代理设置（若代理软件开了 TUN 模式，请放行对应模型地址）后重试；已完成的改动会保留。',
  turn_interrupted: '上一轮执行中断，请核对已落地的改动。',
  partial_output_stream_interrupted: '模型输出中途中断，已保留已生成内容，可点击继续处理。',
  model_output_truncated: '回复达到长度上限被截断，已保留现有内容，可点击继续处理。',
  model_content_filtered: '上游模型触发了安全审核拦截，请调整措辞后重试。',
  stream_ended_without_finish_reason: '模型回复中途异常结束，未返回完成标记。已完成的改动会保留，可点击继续处理。',
  upstream_eof_before_first_byte: '模型服务连接在返回首字节前中断。已完成的改动会保留，可点击继续处理。',
  stream_idle_timeout: '模型输出长时间无响应，连接已超时中断。已完成的改动会保留，可点击继续处理。',
  provider_rate_limited: '模型服务当前请求较多（触发限流），请稍后点击继续处理。',
  provider_unavailable: '模型服务暂时繁忙或不可用，已完成的改动会保留，请稍后点击继续处理。',
  provider_quota_exhausted: '模型服务额度或余额不足，请检查账户余额后再试。',
};

export function publicDurableTurn(active, running = false) {
  if (!active) return null;
  // Go canonicalizes continuationId from a claimed receipt before forwarding.
  // `reasoning` is the curated thinking projection (id/text/status only), not a raw
  // provider block; history and turn_end must both carry it or the panel would show
  // thinking while streaming and lose it on reload.
  const keys = ['permissionMode', 'turnId', 'requestId', 'submissionId', 'continuationId', 'userText', 'selectedNodeIds', 'attachments', 'skills',
    'references', 'supplements', 'supplementInputs', 'createdAt', 'reply', 'toolCalls', 'change', 'proposals', 'proposalsInvalidated', 'scriptProposals', 'plan',
    'reasoning', 'cancelled', 'error', 'errorReason', 'rawStopReason', 'sessionId', 'status'];
  const result = Object.fromEntries(keys.filter((key) => active[key] !== undefined).map((key) => [key, active[key]]));
  if ('rawStopReason' in result) {
    const safeStop = sanitizeRawStopReason(result.rawStopReason);
    if (safeStop) result.rawStopReason = safeStop;
    else delete result.rawStopReason;
  }
  // Keep provider detail in the internal record; streams and old history share
  // the same public projection so an upstream body cannot become UI copy.
  if (result.error && PUBLIC_TURN_ERROR_TEXT[result.errorReason]) {
    result.error = PUBLIC_TURN_ERROR_TEXT[result.errorReason];
  }
  if (running) { delete result.toolCalls; result.status = 'running'; }
  return result;
}

const extractAssistantText = (assistant) =>
  (assistant?.content || []).filter((block) => block?.type === 'text').map((block) => block.text || '').join('');

export function durableCompletion(settled, assistant, budgetFailure, stopped = false, replyText = undefined) {
  const cancelled = Boolean(stopped || settled.reason === 'aborted');
  const rawStopReason = sanitizeRawStopReason(assistant?.rawStopReason, assistant?.stopReason);
  const withRawStop = (value, effectiveStop = rawStopReason) => (effectiveStop ? { ...value, rawStopReason: effectiveStop } : value);
  const fallbackText = assistant?.stopReason === 'error' && assistant?.errorMessage !== PARTIAL_OUTPUT_STREAM_INTERRUPTED
    ? ''
    : extractAssistantText(assistant);
  const text = replyText !== undefined ? replyText : fallbackText;
  if (cancelled) return withRawStop({ reply: text, cancelled, error: null, errorReason: null });
  if (settled.status !== 'done') {
    const interrupted = !budgetFailure && ['interrupted', 'restart_limit'].includes(settled.reason);
    const interruptedReply = replyText !== undefined ? replyText : (assistant?.stopReason === 'aborted' ? fallbackText : '');
    const baseReason = budgetFailure?.reason || (interrupted ? 'turn_interrupted' : settled.reason) || 'agent_run_failed';
    const detail = String(budgetFailure?.message || settled.detail || (interrupted ? '上一轮执行中断，请核对已落地的改动。' : settled.reason) || 'agent_run_failed');
    const classified = !budgetFailure && !interrupted && (baseReason === 'model_error' || baseReason === 'provider_error')
      ? classifyModelFailureReason(detail, assistant)
      : null;
    const errorReason = classified || baseReason;
    const preservePartial = interrupted || errorReason === PARTIAL_OUTPUT_STREAM_INTERRUPTED;
    const partialReply = interrupted
      ? interruptedReply
      : (replyText !== undefined ? replyText : extractAssistantText(assistant));
    return withRawStop({
      reply: preservePartial ? partialReply : '',
      cancelled: false,
      error: detail,
      errorReason,
    });
  }
  if (assistant?.stopReason === 'length') {
    return withRawStop({
      reply: text,
      cancelled: false,
      error: 'model_output_truncated',
      errorReason: 'model_output_truncated',
    }, rawStopReason || 'length');
  }
  if (!assistant || ['error', 'aborted'].includes(assistant.stopReason)) {
    const detail = assistant?.errorMessage || 'agent_answer_missing';
    const errorReason = classifyModelFailureReason(detail, assistant) || 'provider_error';
    const preservePartial = errorReason === PARTIAL_OUTPUT_STREAM_INTERRUPTED;
    return withRawStop({
      reply: preservePartial ? (replyText !== undefined ? replyText : extractAssistantText(assistant)) : '',
      cancelled: false,
      error: detail,
      errorReason,
    });
  }
  return withRawStop({
    reply: text,
    cancelled: false,
    error: null,
    errorReason: null,
  });
}

// Official retry text can carry upstream bodies. The panel only receives one of these reasons.
const RETRY_REASONS = [
  ['rate_limited', /rate.?limit|too many requests|\b429\b|resource.?exhausted/i],
  ['timeout', /timed? out|timeout/i],
  ['provider_unavailable', /overloaded|server.?busy|currently busy|\bbusy:\s*you can retry your request|high demand|at capacity|\b5\d\d\b|service(?:.?|\s+temporarily\s+)unavailable|server.?error|internal.?error|provider.?returned/i],
  ['network', /network|connection|other side closed|fetch failed|getaddrinfo|ENOTFOUND|EAI_AGAIN|upstream.?connect|reset before headers|socket|terminated|websocket|ended without|ended before|did not get a response|canceled/i],
];

export function durableRetryReason(message) {
  const text = String(message || '');
  return RETRY_REASONS.find(([, pattern]) => pattern.test(text))?.[0] || 'model_error';
}

const retryLifecycle = (attempt, error) => ({ type: 'lifecycle', phase: 'retry', attempt, reason: durableRetryReason(error) });

export function extractParkedToolMeta(slot) {
  if (!slot || typeof slot !== 'object') return null;
  const progress = slot.details?.beeftvProgress;
  const approval = slot.details?.beeftvApproval && typeof slot.details.beeftvApproval === 'object'
    ? slot.details.beeftvApproval
    : null;
  const taskIds = Array.isArray(progress?.taskIds)
    ? progress.taskIds.filter((id) => typeof id === 'string' && id.trim().length > 0)
    : [];
  const meta = {
    toolCallId: slot.callId,
    toolName: slot.name,
    ...(Number.isSafeInteger(slot.taskId) ? { durableTaskId: slot.taskId } : {}),
    taskIds,
  };
  if (typeof progress?.stage === 'string' && progress.stage) meta.stage = progress.stage;
  if (Number.isSafeInteger(progress?.saved) && progress.saved >= 0) meta.saved = progress.saved;
  if (Number.isSafeInteger(progress?.total) && progress.total > 0) meta.total = progress.total;
  if (approval) meta.approval = approval;
  return meta;
}

export function extractParkedToolsFromLive(live) {
  if (!live || typeof live !== 'object') return [];
  const slots = [...(live.nestedTools || []), ...(live.tools || [])];
  const out = [];
  for (const slot of slots) {
    if (slot?.status !== 'sleeping') continue;
    const meta = extractParkedToolMeta(slot);
    if (meta) out.push(meta);
  }
  return out;
}

function parkedToolEvent(meta) {
  return {
    type: 'tool_parked',
    toolCallId: meta.toolCallId,
    toolName: meta.toolName,
    ...(meta.durableTaskId !== undefined ? { durableTaskId: meta.durableTaskId } : {}),
    taskIds: Array.isArray(meta.taskIds) ? meta.taskIds : [],
    ...(meta.stage ? { stage: meta.stage } : {}),
    ...(meta.saved !== undefined ? { saved: meta.saved } : {}),
    ...(meta.total !== undefined ? { total: meta.total } : {}),
    ...(meta.approval ? { approval: meta.approval } : {}),
  };
}

function approvalRequiredEvent(meta) {
  if (!meta?.approval || typeof meta.approval !== 'object') return null;
  return {
    type: 'approval_required',
    ...meta.approval,
    toolCallId: meta.toolCallId,
    toolName: meta.toolName,
    ...(meta.durableTaskId !== undefined ? { durableTaskId: meta.durableTaskId } : {}),
  };
}

function parkedLifecycleFromEvent(event) {
  if (event?.approval) {
    return {
      type: 'lifecycle',
      phase: 'approval',
      toolName: event.toolName,
      proposalId: event.approval.proposalId,
      parked: true,
    };
  }
  const details = event?.stage ? { beeftvProgress: { stage: event.stage, saved: event.saved, total: event.total } } : null;
  const business = details ? businessLifecycle(event.toolName, details) : null;
  if (business) return { ...business, parked: true };
  return { type: 'lifecycle', phase: 'tool', toolName: event.toolName, parked: true };
}

function snapshotLifecycle(event) {
  const live = event.docs?.['pi.live'] || event;
  const compaction = (live.compactions || []).find((item) => item.blocking);
  if (compaction) return { type: 'lifecycle', phase: 'compaction', taskId: compaction.taskId };
  if (live.generation?.retry) return retryLifecycle(live.generation.attempt, live.generation.retry.error);
  for (const slot of [...(live.nestedTools || []), ...(live.tools || [])]) {
    if (slot.status !== 'running' && slot.status !== 'sleeping') continue;
    if (slot.status === 'sleeping' && slot.details?.beeftvApproval) {
      return {
        type: 'lifecycle',
        phase: 'approval',
        toolName: slot.name,
        proposalId: slot.details.beeftvApproval.proposalId,
        parked: true,
      };
    }
    const progress = businessLifecycle(slot.name, slot.details);
    if (progress) return slot.status === 'sleeping' ? { ...progress, parked: true } : progress;
  }
  const nestedTool = (live.nestedTools || []).find((slot) => slot.status === 'running' || slot.status === 'sleeping');
  if (nestedTool) {
    return nestedTool.status === 'sleeping'
      ? { type: 'lifecycle', phase: 'tool', toolName: nestedTool.name, parked: true }
      : { type: 'lifecycle', phase: 'tool', toolName: nestedTool.name };
  }
  const tool = (live.tools || []).find((slot) => slot.status === 'running' || slot.status === 'sleeping');
  if (!tool) return null;
  return tool.status === 'sleeping'
    ? { type: 'lifecycle', phase: 'tool', toolName: tool.name, parked: true }
    : { type: 'lifecycle', phase: 'tool', toolName: tool.name };
}

function streamingToolCallName(event) {
  if (event?.type !== 'message_update' || !Array.isArray(event.changes)) return '';
  for (let i = event.changes.length - 1; i >= 0; i -= 1) {
    const change = event.changes[i];
    if (change?.type === 'block' && change.block?.type === 'toolCall' && typeof change.block.name === 'string' && change.block.name.trim()) {
      return change.block.name.trim();
    }
    if (change?.type === 'message' && Array.isArray(change.message?.content)) {
      for (let j = change.message.content.length - 1; j >= 0; j -= 1) {
        const block = change.message.content[j];
        if (block?.type === 'toolCall' && typeof block.name === 'string' && block.name.trim()) {
          return block.name.trim();
        }
      }
    }
  }
  return '';
}

// Official Durable events -> host lifecycle/plan lines. Visible text is projected separately.
export function durableStreamEvents(event, current = null) {
  switch (event?.type) {
    case 'message_update': {
      const toolName = streamingToolCallName(event);
      if (!toolName) return [];
      if (['business', 'approval', 'compaction', 'retry'].includes(current?.phase)) return [];
      if (current?.phase === 'tool' && current.toolName === toolName) return [];
      return [{ type: 'lifecycle', phase: 'tool', toolName }];
    }
    case 'plan': return [{ type: 'plan', plan: event.plan }];
    case 'tool_previews': return [{ type: 'tool_previews', items: Array.isArray(event.items) ? event.items : [] }];
    case 'tool_execution_start': return [{ type: 'lifecycle', phase: 'tool', toolName: event.toolName }];
    case 'tool_parked': {
      const approvalEv = approvalRequiredEvent(event);
      return approvalEv ? [parkedToolEvent(event), approvalEv] : [parkedToolEvent(event)];
    }
    case 'tool_execution_update': {
      const progress = businessLifecycle(event.toolName, event.details);
      return progress ? [progress] : [];
    }
    case 'tool_execution_end': {
      const result = event.entry?.model?.find((message) => message.role === 'toolResult' && message.toolCallId === event.toolCallId && message.toolName === event.toolName);
      const isError = typeof result?.isError === 'boolean' ? result.isError : typeof event.isError === 'boolean' ? event.isError : undefined;
      return [{ type: 'lifecycle', phase: 'tool_end', toolName: event.toolName,
        ...(typeof isError === 'boolean' ? { success: !isError } : {}) }];
    }
    case 'compaction_start': return event.blocking ? [{ type: 'lifecycle', phase: 'compaction', taskId: event.taskId }] : [];
    case 'compaction_end': return current?.phase === 'compaction' && current.taskId === event.taskId
      ? [{ type: 'lifecycle', phase: 'compaction_end', success: !event.error }] : [];
    case 'auto_retry_start': return [retryLifecycle(event.attempt, event.errorMessage)];
    case 'auto_retry_end': return [{ type: 'lifecycle', phase: 'retry_end', attempt: event.attempt }];
    case 'snapshot': {
      const live = event.docs?.['pi.live'] || event;
      const progress = snapshotLifecycle(event);
      const parkedMetas = extractParkedToolsFromLive(live);
      const parked = parkedMetas.flatMap((meta) => {
        const approvalEv = approvalRequiredEvent(meta);
        return approvalEv ? [parkedToolEvent(meta), approvalEv] : [parkedToolEvent(meta)];
      });
      return [...(progress ? [progress] : []), ...parked];
    }
    default: return [];
  }
}

// Latest transient progress of a live turn, kept in memory for history reads; never persisted.
export function durableLifecycleState(current, event) {
  switch (event?.type) {
    case 'snapshot': return snapshotLifecycle(event);
    case 'message_update': return durableStreamEvents(event, current)[0] || current;
    case 'auto_retry_start': case 'tool_execution_start': return durableStreamEvents(event)[0];
    case 'tool_parked': return parkedLifecycleFromEvent(event);
    case 'tool_execution_update': return durableStreamEvents(event)[0] || current;
    case 'compaction_start': return durableStreamEvents(event, current)[0] || current;
    case 'compaction_end': return durableStreamEvents(event, current).length ? null : current;
    case 'auto_retry_end': return current?.phase === 'retry' ? null : current;
    case 'tool_execution_end': {
      if (!['tool', 'business'].includes(current?.phase)) return current;
      if (current.toolName === event.toolName) return durableStreamEvents(event)[0];
      return current;
    }
    default: return current;
  }
}
