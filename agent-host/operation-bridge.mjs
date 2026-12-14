// 操作桥：把已鉴权的共享 ops 能力变成官方 customTools。
// 画布 scope、operationId 与回合身份只在这里注入；业务规则仍在 Go 操作层。
// 内置助手对 canvas.node.update 做字段投影：模型只看到 title/content。
// 遗留 patch.prompt 仍留给 CLI/MCP；模型若编造该字段，在本桥拒绝，避免清空可见草稿。

import http from 'node:http';
import { collectTurnEffects, extendWriteChain, rebaseOntoWriteChain } from './canvas-turn.mjs';
import { toolOperationId } from './session-identity.mjs';
import { budgetError, spendToolStep } from './request-budget.mjs';
import { mediaToolResult, mediaFacts, mediaEvidence } from './media-content.mjs';
import { canvasReadView, canvasNodesGetView, CANVAS_READ_VIEW_SCHEMA } from './canvas-read-view.mjs';
import { canvasWriteView, canvasWriteViewDescription } from './canvas-write-view.mjs';
import { awaitBusinessTasks, cancelBusinessTaskWait, isToolPark } from './await-business-tasks.mjs';
import { timelineDeliveryTool } from './timeline-delivery.mjs';
import { SKILL_PAGE_MAX_LINES, renderSkillPage } from './skill-resource.mjs';
import { redactSensitiveToolArgs } from './durable-approval.mjs';

const CANVAS_NODE_UPDATE = 'canvas.node.update';

// 局部写入：模型从同一份旧版本并行发出的几次写入，可以接到本轮自己的最新版本上。
// canvas.document.commit 提交的是整份文档，旧版本的整份文档会覆盖本轮刚写的内容，所以不改写。
const REBASABLE_WRITES = new Set([
  'canvas.nodes.create',
  'canvas.edge.create',
  CANVAS_NODE_UPDATE,
  'canvas.node.configure',
  'canvas.nodes.configure',
  'canvas.node.move',
  'canvas.video.extract_frames',
  'canvas.video.separate_audio',
  'canvas.video.add_label',
  'canvas.video.split_shots',
  'canvas.image.split_grid',
  'canvas.media.upscale',
  'canvas.video.smart_erase',
  'canvas.script.rows.append',
  'canvas.script.row.update',
  'canvas.script.row.remove',
  'asset.entity.upsert',
]);

// 服务端技能脚本上限是 1800 秒；请求超时另留启动、排队和回传结果的余量。
const SKILL_SCRIPT_MAX_TIMEOUT_SEC = 1800;
const SKILL_SCRIPT_REQUEST_TIMEOUT_MS = (SKILL_SCRIPT_MAX_TIMEOUT_SEC + 15) * 1000;

const canvasMutation = descriptor => descriptor.id.startsWith('canvas.') &&
  (!descriptor.readOnly || descriptor.id === 'canvas.generation.propose');

function readCaseInsensitiveArgString(obj, key) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return '';
  const target = key.toLowerCase();
  for (const [k, v] of Object.entries(obj)) {
    if (k.toLowerCase() === target && typeof v === 'string' && v.trim() !== '') {
      return v.trim();
    }
  }
  return '';
}

function assertToolGeneration(generation, descriptor, signal, turn, { resumingParked = false, args = null } = {}) {
  if (generation.aborted || signal?.aborted) throw new Error('aborted');
  const paidCloudTranscribe = descriptor.id === 'media.transcribe' && readCaseInsensitiveArgString(args, 'model') !== '';
  if (generation.permissionMode === 'read-only' && (!descriptor.readOnly || descriptor.id === 'canvas.generation.propose' || descriptor.id === 'skill.script.run' || paidCloudTranscribe)) throw new Error('scope_denied: 本轮助手只能读取');
  if (resumingParked) {
    if (generation.pendingInputError) {
      throw new Error('turn_intent_changed: 已收到新的要求，先读取新要求再修改');
    }
    return;
  }
  if (canvasMutation(descriptor)) {
    if (turn.studioReadAvailable === false) throw new Error('canvas_snapshot_unavailable: 无法读取当前画布，已暂停写入，请先恢复现场读取');
    if (turn.canvasContextChanged) throw new Error('canvas_context_changed: 画布已变化，同批剩余写入已暂停；先依据最新现场重新决策，不要重放旧操作');
  }
  if ((!descriptor.readOnly || descriptor.id === 'canvas.generation.propose' || descriptor.id === 'skill.script.run') &&
      (generation.pendingInput?.state === 'pending' || generation.pendingInputError || generation.modelEpoch !== generation.intentEpoch)) {
    throw new Error('turn_intent_changed: 已收到新的要求，先读取新要求再修改');
  }
}

export const ASSISTANT_CANVAS_NODE_UPDATE_PATCH = {
  title: {
    type: 'string',
  },
  content: {
    type: 'string',
    description: '文本节点的正文或下次生成提示词草稿（省略的字段保持原样）',
  },
};

function requestOverSocketPath({ socketPath, url, method, headers, body, signal }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || Object.assign(new Error('aborted'), { name: 'AbortError' }));
      return;
    }
    let target;
    try {
      target = new URL(url);
    } catch (error) {
      reject(error);
      return;
    }
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      fn(value);
    };
    const req = http.request({
      socketPath,
      path: `${target.pathname}${target.search}`,
      method,
      headers: { ...headers, Host: target.host },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      res.on('end', () => {
        const status = res.statusCode || 0;
        const textBody = Buffer.concat(chunks).toString('utf8');
        finish(resolve, {
          ok: status >= 200 && status < 300,
          status,
          text: async () => textBody,
        });
      });
      res.on('error', (err) => finish(reject, err));
    });
    function onAbort() {
      req.destroy();
      finish(reject, signal.reason || Object.assign(new Error('aborted'), { name: 'AbortError' }));
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('error', (err) => finish(reject, err));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

export function createOperationBridge({
  opsUrl,
  opsPipe = '',
  hostToken,
  desktopToken = '',
  readOnly = false,
  turnBudgetContext,
  mediaModel = { api: '', modelId: '' },
  nativePartStore,
  reconcileIntervalMs = Number(process.env.BEEFTV_AGENT_TASK_RECONCILE_MS || 0) || undefined,
  bindingRetryMs = Number(process.env.BEEFTV_AGENT_BINDING_RETRY_MS || 0) || undefined,
}) {
  const descriptors = new Map();
  const resolvedOpsPipe = String(opsPipe || '').trim();

  async function opsRequest(method, apiPath, body, signal, turnId) {
    const timeoutMs = apiPath === '/ops/skill.script.run'
      ? SKILL_SCRIPT_REQUEST_TIMEOUT_MS
      : apiPath === '/ops/media.transcribe'
        || apiPath === '/ops/workspace.cloud_sync.push'
        || apiPath === '/ops/workspace.cloud_sync.pull'
        || apiPath === '/ops/workspace.cloud_sync.restore'
        ? 600000
        : apiPath.startsWith('/ops/canvas.video.') || apiPath.startsWith('/ops/canvas.media.') || apiPath.startsWith('/ops/canvas.image.')
          ? 185000
          : apiPath === '/ops/workspace.storage.cleanup'
            ? 120000
            : apiPath.startsWith('/ops/media.')
              ? 95000
              : apiPath.startsWith('/ops/workspace.cloud_sync.') || apiPath === '/ops/workspace.storage.inspect'
                ? 60000
                : apiPath === '/assistant/runtime/tool-precheck'
                  ? 45000
                  : 30000;
    const combinedSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
    const headers = {
      'Content-Type': 'application/json',
      'X-Beeftv-Agent-Token': hostToken,
      ...(turnId ? { 'X-Beeftv-Agent-Turn': turnId } : {}),
      ...(desktopToken ? { 'X-Desktop-Token': desktopToken } : {}),
    };
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const url = `${opsUrl}${apiPath}`;
    const response = resolvedOpsPipe
      ? await requestOverSocketPath({ socketPath: resolvedOpsPipe, url, method, headers, body: payload, signal: combinedSignal })
      : await fetch(url, { method, headers, body: payload, signal: combinedSignal });
    const text = await response.text();
    let envelope = null;
    try { envelope = JSON.parse(text); } catch { /* 非 JSON */ }
    if (!response.ok || !envelope || envelope.code !== 0) {
      const reason = envelope?.reason || `http_${response.status}`;
      const baseMsg = envelope?.msg || text.slice(0, 200);
      const currentVersion = reason === 'stale_media_version' && typeof envelope?.details?.currentVersion === 'string'
        ? envelope.details.currentVersion.trim()
        : '';
      const msg = currentVersion && !baseMsg.includes(currentVersion)
        ? `${baseMsg}（currentVersion=${currentVersion}）`
        : baseMsg;
      const error = new Error(`${reason}: ${msg}`);
      error.reason = reason;
      error.serverMessage = msg;
      error.details = envelope?.details || null;
      throw error;
    }
    return envelope.data;
  }

  let descriptorLoadPromise = null;
  let loadedNamespaces = [];

  async function loadDescriptors() {
    const data = await opsRequest('GET', '/ops');
    const ops = (data.ops || []).filter((descriptor) => !readOnly || descriptor.readOnly);
    loadedNamespaces = Array.isArray(data.namespaces) ? data.namespaces : [];
    descriptors.clear();
    for (const descriptor of ops) descriptors.set(descriptor.id.replace(/\./g, '_'), descriptor);
    return descriptors.size;
  }

  async function ensureDescriptorsLoaded() {
    if (descriptors.size > 0) return descriptors.size;
    if (!descriptorLoadPromise) {
      descriptorLoadPromise = loadDescriptors().finally(() => {
        descriptorLoadPromise = null;
      });
    }
    return descriptorLoadPromise;
  }

  function buildTools(canvasId, log, generation, turn, identityPrefix) {
    const mode = generation.permissionMode || 'canvas';
    const PARKABLE_TASK_OPS = new Set([
      'canvas.generation.submit',
      'canvas.generation.regenerate',
      'canvas.timeline.render',
      'canvas.media.upscale',
      'canvas.video.smart_erase',
    ]);
    const tools = [...descriptors.entries()].filter(([,d]) =>
      d.id !== 'skill.get' &&
      d.id !== 'task.wait' &&
      Array.isArray(d.assistantModes) &&
      d.assistantModes.includes(mode)
    ).map(([toolName, descriptor]) => ({
      name: toolName,
      label: descriptor.id,
      category: descriptor.category || '',
      readOnly: descriptor.readOnly === true,
      noTurnCanvas: descriptor.noTurnCanvas === true,
      replay: descriptor.replay === 'safe' ? 'safe' : 'unsafe',
      description: descriptor.summary + canvasWriteViewDescription(descriptor.id),
      parameters: scopedSchema(descriptor.params, mode !== 'canvas' || descriptor.id === 'canvas.get' || descriptor.id === 'canvas.nodes.get' || descriptor.id === 'canvas.digest', descriptor.id),
      ...(descriptor.readOnly ? {} : { executionMode: 'sequential' }),
      ...(PARKABLE_TASK_OPS.has(descriptor.id)
        ? {
            cancel: async (_args, cancelApi, cancelContext) => {
              await cancelBusinessTaskWait(cancelApi?.checkpoint, {
                opsRequest,
                turnId: turn.turnId,
                canvasId,
                sessionId: identityPrefix,
                signal: cancelContext?.abortSignal,
              });
            },
          }
        : {}),
      execute: async (toolCallId, args, signal, api = {}) => {
        const parkedWait = PARKABLE_TASK_OPS.has(descriptor.id) ? api.durableApi?.checkpoint?.businessTaskWait : null;
        const resumingParked = Boolean(parkedWait);
        try { assertToolGeneration(generation, descriptor, signal, turn, { resumingParked, args }); }
        catch (error) {
          log.push({ toolCallId: toolCallId || null, tool: descriptor.id, args: redactSensitiveToolArgs(args || {}), isError: true, error: error.message });
          throw error;
        }
        if (!parkedWait) {
          const budget = turnBudgetContext.getStore();
          const step = spendToolStep(budget);
          if (!step.allowed) {
            if (budget) budget.failure = step;
            log.push({ toolCallId: toolCallId || null, tool: descriptor.id, args: redactSensitiveToolArgs(args || {}), isError: true, error: step.message });
            throw budgetError(step);
          }
        }
        const params = { ...(args || {}) };
        const readView = descriptor.id === 'canvas.get' ? params.readView : undefined;
        if (descriptor.id === 'canvas.get') delete params.readView;
        let skillFileOffset;
        let skillFileLimit;
        if (descriptor.id === 'skill.file') {
          delete params.byteOffset;
          if (params.offset !== undefined) {
            const parsedOffset = Number(params.offset);
            skillFileOffset = Number.isFinite(parsedOffset) ? Math.max(1, Math.trunc(parsedOffset)) : 1;
            params.offset = skillFileOffset;
          }
          if (params.limit !== undefined) {
            const parsedLimit = Number(params.limit);
            skillFileLimit = Number.isFinite(parsedLimit) ? Math.max(1, Math.min(SKILL_PAGE_MAX_LINES, Math.trunc(parsedLimit))) : SKILL_PAGE_MAX_LINES;
            params.limit = skillFileLimit;
          }
        }
        delete params.operationId;
        delete params.opId;
        if (descriptor.id === 'canvas.search') {
          // The public operation's legacy canvasId is a PROJECT filter, not a
          // canvas scope. Keep explicit old callers compatible; never inject it.
          if (params.projectId !== undefined) {
            if (typeof params.projectId !== 'string' || (params.canvasId !== undefined && params.canvasId !== params.projectId)) throw new Error('invalid_project_filter');
            params.canvasId = params.projectId;
            delete params.projectId;
          }
        } else if (descriptor.id === 'canvas.create') {
          // canvas.create accepts an optional custom canvasId for the newly created
          // canvas; never inject the current session canvasId here.
        } else if (Object.hasOwn(descriptor.params?.properties || {}, 'canvasId')) {
          if ((generation.permissionMode || 'canvas') === 'canvas' && descriptor.id !== 'canvas.get' && descriptor.id !== 'canvas.nodes.get' && descriptor.id !== 'canvas.digest' && params.canvasId !== undefined && params.canvasId !== canvasId) {
            throw new Error(`scope_denied: 画布参数与当前会话不一致（${params.canvasId} ≠ ${canvasId}）`);
          }
          if (params.canvasId === undefined) params.canvasId = canvasId;
        }
        let opId = '';
        if (!descriptor.readOnly) {
          if (!toolCallId) {
            throw new Error(`missing_tool_call_id: ${descriptor.id} 写入缺少工具调用标识，已拒绝以免重复写入`);
          }
          opId = toolOperationId(identityPrefix, toolCallId);
          if (descriptor.id === 'canvas.task.bind') {
            // Binding has one durable identity shared with automatic task delivery.
            // Normalize the default too, so a replay uses the same payload hash.
            params.taskId = typeof params.taskId === 'string' ? params.taskId.trim() : '';
            params.nodeId = typeof params.nodeId === 'string' ? params.nodeId.trim() : '';
            params.outputIndex = params.outputIndex ?? 0;
            if (!params.taskId || !params.nodeId || !Number.isSafeInteger(params.outputIndex) || params.outputIndex < 0) {
              throw new Error('invalid_params: 绑定产物需要有效任务、节点和输出序号');
            }
            opId = `attach-node:${params.taskId}:${params.nodeId}:${params.outputIndex}`;
          }
        }
        let rebasedFrom;
        const chainWrite = REBASABLE_WRITES.has(descriptor.id) && typeof params.canvasId === 'string' && Number.isSafeInteger(params.expectedRevision);
        if (chainWrite) {
          turn.writeRequests ||= [];
          const prior = turn.writeRequests.find(item => item.opId === opId);
          if (prior && (prior.opID !== descriptor.id || prior.canvasId !== params.canvasId || prior.expectedRevision !== params.expectedRevision)) {
            throw new Error('operation_id_reused_with_different_payload: 工具调用标识对应的操作已经改变');
          }
          const rebased = prior ? prior.sentRevision : rebaseOntoWriteChain(turn, params.canvasId, params.expectedRevision);
          if (!prior) turn.writeRequests.push({ opId, opID: descriptor.id, canvasId: params.canvasId, expectedRevision: params.expectedRevision, sentRevision: rebased });
          if (rebased !== params.expectedRevision) {
            rebasedFrom = params.expectedRevision;
            params.expectedRevision = rebased;
          }
        }
        const rebaseNote = rebasedFrom === undefined ? {} : { rebasedFrom };
        const started = Date.now();
        try {
          assertAssistantNodeUpdateArgs(descriptor, params);
          // Persist the first wire revision before Go can commit. A resumed
          // tool must reuse that revision, even after this turn's chain advances.
          if (chainWrite && generation.persistEffects) await generation.persistEffects();
          assertToolGeneration(generation, descriptor, signal, turn, { resumingParked, args: params });
          let data = parkedWait?.submittedData
            ? parkedWait.submittedData
            : await opsRequest('POST', `/ops/${descriptor.id}`, { opId, params }, signal, turn.turnId);
          if (descriptor.id === 'skill.file' && typeof data?.result?.content === 'string') {
            const paged = renderSkillPage(data.result.content, {
              pagination: data.result.pagination,
              offset: skillFileOffset,
              limit: skillFileLimit,
              skillId: params.skillId,
              path: params.path,
            });
            data = {
              ...data,
              result: {
                ...data.result,
                content: paged.content,
                ...(paged.truncated || data.result.pagination || skillFileOffset !== undefined || skillFileLimit !== undefined
                  ? {
                      pagination: {
                        startLine: paged.startLine,
                        endLine: paged.endLine,
                        totalLines: paged.totalLines,
                        truncated: paged.truncated,
                        ...(paged.firstLineExceedsLimit ? { firstLineExceedsLimit: true, firstLineBytes: paged.firstLineBytes } : {}),
                      },
                    }
                  : {}),
              },
            };
          }
          if (descriptor.id === 'file.read' && data?.result?.pagination && typeof data.result.content === 'string') {
            const p = data.result.pagination;
            if (p.truncated) {
              const nextLine = p.firstLineExceedsLimit ? (p.startLine + 1) : (p.endLine + 1);
              let footer;
              if (p.nextByteOffset > 0) {
                const nextLineHint = p.startLine < p.totalLines ? `；或跳过本行传 offset=${nextLine} 读后续行` : '';
                footer = `\n\n[第 ${p.startLine} 行共 ${p.firstLineBytes} 字节，已按单页上限截断；文件共 ${p.totalLines} 行。如需继续阅读本行剩余内容，请传 offset=${p.startLine}, byteOffset=${p.nextByteOffset} 调用 file_read（resourceId="${params.resourceId}"）${nextLineHint}。]`;
              } else if (p.firstLineExceedsLimit) {
                footer = `\n\n[第 ${p.startLine} 行共 ${p.firstLineBytes} 字节，已按单页上限截断；文件共 ${p.totalLines} 行。${p.startLine < p.totalLines ? `如需继续阅读，请传 offset=${nextLine} 调用 file_read（resourceId="${params.resourceId}"）。` : ''}]`;
              } else {
                footer = `\n\n[当前显示第 ${p.startLine}-${p.endLine} 行（共 ${p.totalLines} 行）。如需继续阅读后续内容，请传 offset=${nextLine} 调用 file_read（resourceId="${params.resourceId}"）。]`;
              }
              data = { ...data, result: { ...data.result, content: data.result.content + footer } };
            }
          }
          if (PARKABLE_TASK_OPS.has(descriptor.id)) {
            data = await awaitBusinessTasks(data, {
              opsRequest,
              turnId: turn.turnId,
              signal,
              canvasId: params.canvasId,
              sessionId: identityPrefix,
              rendering: descriptor.id === 'canvas.timeline.render',
              onProgress: api.reportProgress,
              useTaskWait: descriptors.has('task_wait'),
              ...(reconcileIntervalMs ? { reconcileIntervalMs } : {}),
              ...(bindingRetryMs ? { bindingRetryMs } : {}),
              durableApi: api.durableApi || null,
              durableContext: api.durableContext || null,
            });
            if (isToolPark(data)) return data;
          }
          // A replay can recover the receipt lost between business commit and
          // the durable checkpoint. Only our persisted request may advance
          // its own canvas chain by exactly one; older replays never reset it.
          if (!descriptor.readOnly && !data?.replayed) {
            extendWriteChain(turn, params.canvasId, params.expectedRevision, data?.result?.revision);
          } else if (chainWrite && data?.replayed) {
            const request = turn.writeRequests?.find(item => item.opId === opId);
            const chain = turn.writeChains?.find(item => item.canvasId === params.canvasId);
            if (request?.opID === descriptor.id && request.canvasId === params.canvasId &&
                request.sentRevision === params.expectedRevision &&
                data?.result?.canvasId === params.canvasId &&
                data?.result?.revision === request.sentRevision + 1 &&
                (!chain || chain.head === request.sentRevision)) {
              extendWriteChain(turn, params.canvasId, request.sentRevision, data.result.revision);
            }
          }
          // A binding replay projects the current canvas, not a write by this turn.
          if (descriptor.id !== 'canvas.task.bind' || !data?.replayed) {
            collectTurnEffects(turn, descriptor.id, data?.result, opId, { noTurnCanvas: descriptor.noTurnCanvas === true });
          }
          let scannedPdfImageParts = [];
          if (descriptor.id === 'file.read' && Array.isArray(data?.result?.images) && data.result.images.length > 0) {
            scannedPdfImageParts = data.result.images
              .filter((img) => img && typeof img.data === 'string' && img.data.length > 0 && typeof img.mimeType === 'string')
              .map((img) => ({ type: 'image', data: img.data, mimeType: img.mimeType }));
            const { images: rawImages, ...restResult } = data.result;
            data = {
              ...data,
              result: {
                ...restResult,
                imagePages: rawImages.map((img) => ({ page: img.page, width: img.width, height: img.height })),
              },
            };
          }
          const projected = descriptor.id === 'canvas.get'
            ? canvasReadView(data, readView)
            : descriptor.id === 'canvas.nodes.get'
              ? canvasNodesGetView(data)
              : canvasWriteView(data, descriptor.id, params);
          const converted = mediaToolResult(projected, descriptor.id, {
            ...mediaModel,
            originTurnId: turn.turnId,
            canvasId,
            sessionId: identityPrefix,
            ...(generation.durable ? { nativePartStore } : {}),
          });
          if (scannedPdfImageParts.length > 0 && Array.isArray(converted?.content)) {
            converted.content = [...converted.content, ...scannedPdfImageParts];
          }
          const evidence = mediaEvidence(data?.result, descriptor.id);
          const facts = evidence ? undefined : mediaFacts(data?.result, descriptor.id);
          log.push({ toolCallId: toolCallId || null, tool: descriptor.id, args: redactSensitiveToolArgs(params), isError: false, ms: Date.now() - started, replayed: !!data?.replayed, ...rebaseNote,
            ...(facts ? { mediaFacts: facts } : {}), ...(evidence ? { mediaEvidence: evidence } : {}) });
          return converted;
        } catch (error) {
          log.push({ toolCallId: toolCallId || null, tool: descriptor.id, args: redactSensitiveToolArgs(params), isError: true, error: error.message, ms: Date.now() - started, ...rebaseNote });
          if (canvasMutation(descriptor) && typeof params.canvasId === 'string' && ['stale_revision', 'revision_conflict'].includes(error.reason)) {
            turn.canvasContextChanged = true;
            const serverMessage = typeof error.serverMessage === 'string' ? error.serverMessage.trim() : '';
            const detailPrefix = serverMessage ? `${serverMessage}。` : '';
            const content = [{ type: 'text', text: `${error.reason}: ${detailPrefix}本次写入明确被拒绝，没有提交成功。画布已变化，同批剩余写入已暂停。请核对最新内容与已有结果，再决定下一步；不要只替换版本号重放旧操作。` }];
            try {
              const current = await opsRequest('POST', '/ops/canvas.get', { params: { canvasId: params.canvasId } }, signal, turn.turnId);
              if (current?.result?.canvasId !== params.canvasId) throw new Error('invalid_canvas_read_result');
              content.push({ type: 'text', text: JSON.stringify(canvasReadView(current)) });
            } catch {
              turn.studioReadAvailable = false;
              content.push({ type: 'text', text: '最新画布读取失败，状态未知。不要把历史画布当成当前状态；等待读取恢复后再继续。' });
            }
            error.message = content.map(part => part.text).join('\n\n');
          }
          throw error;
        }
      },
    }));
    const delivery = timelineDeliveryTool(tools);
    return delivery ? [...tools, delivery] : tools;
  }

  return { descriptors, getNamespaces: () => loadedNamespaces, opsRequest, loadDescriptors, ensureDescriptorsLoaded, buildTools };
}

export function scopedSchema(params, allowReferencedCanvasRead = false, descriptorId = '') {
  if (allowReferencedCanvasRead && typeof allowReferencedCanvasRead === 'object' && !Array.isArray(allowReferencedCanvasRead)) {
    const options = allowReferencedCanvasRead;
    descriptorId = options.descriptorId || descriptorId;
    allowReferencedCanvasRead = options.allowReferencedCanvasRead === true;
  }
  if (!params || typeof params !== 'object') return params;
  const clone = JSON.parse(JSON.stringify(params));
  if (clone.properties) {
    if (!allowReferencedCanvasRead) delete clone.properties.canvasId;
    delete clone.properties.operationId;
  }
  if (Array.isArray(clone.required)) clone.required = clone.required.filter((name) => name !== 'canvasId' && name !== 'operationId');
  if (descriptorId === CANVAS_NODE_UPDATE) projectCanvasNodeUpdateSchema(clone);
  if (descriptorId === 'canvas.search') {
    clone.properties ||= {};
    clone.properties.projectId = { type: 'string', description: '可选项目 ID；省略搜索本账号全部画布。不是画布 ID。' };
    delete clone.properties.canvasId;
  }
  if (descriptorId === 'canvas.get') {
    clone.properties ||= {};
    clone.properties.readView = JSON.parse(JSON.stringify(CANVAS_READ_VIEW_SCHEMA));
  }
  if (descriptorId === 'skill.file') {
    clone.properties ||= {};
    delete clone.properties.versionId;
    delete clone.properties.contentHash;
    delete clone.properties.byteOffset;
    clone.properties.offset = { type: 'integer', minimum: 1, description: '起始行号（从 1 开始）', ...(clone.properties.offset || {}) };
    clone.properties.limit = { type: 'integer', minimum: 1, maximum: SKILL_PAGE_MAX_LINES, description: '读取行数（单次最多 2000 行、50KB）', ...(clone.properties.limit || {}) };
    clone.required = ['skillId', 'path'];
  }
  if (descriptorId === 'skill.script.run') {
    if (clone.properties) {
      delete clone.properties.versionId;
      delete clone.properties.contentHash;
    }
    delete clone.additionalProperties;
    clone.required = ['skillId', 'scriptPath'];
  }
  return clone;
}

function projectCanvasNodeUpdateSchema(schema) {
  if (!schema?.properties || typeof schema.properties !== 'object') return;
  const patch = schema.properties.patch;
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return;
  patch.properties = {
    title: { ...ASSISTANT_CANVAS_NODE_UPDATE_PATCH.title },
    content: { ...ASSISTANT_CANVAS_NODE_UPDATE_PATCH.content },
  };
  patch.additionalProperties = false;
  if (Array.isArray(patch.required)) {
    patch.required = patch.required.filter((name) => name === 'title' || name === 'content');
  }
}

function assertAssistantNodeUpdateArgs(descriptor, params) {
  if (descriptor.id !== CANVAS_NODE_UPDATE) return;
  const patch = params?.patch;
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return;
  if (!Object.hasOwn(patch, 'prompt')) return;
  throw new Error('unsupported_patch_field: canvas.node.update 不能提交 patch.prompt。改可编辑提示词请用 content，未改的字段不要提交');
}
