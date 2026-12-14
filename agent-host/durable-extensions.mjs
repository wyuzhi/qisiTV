// 产品扩展、技能上下文与工具装配：与会话拥有者分离，只负责把业务工具、计划/现场/技能 section
// 与模型请求前后的钩子装配进官方 Durable Registry。
import crypto from 'node:crypto';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { defineExtension, defineTool, GenerationTask, hook } from '@earendil-works/pi-durable';
import { createToolSearchExtension } from '@earendil-works/pi-durable/tool-search';
import { createCodemodeExtension } from '@earendil-works/pi-durable/codemode';
import { officialNativeHistory } from './native-history.mjs';
import { downgradeUnpinnedAssistantMessages } from './media-content.mjs';
import { adaptProviderPromptCache } from './prompt-cache.mjs';
import { SYSTEM_PROMPT } from './system-prompt.mjs';
import { SKILL_LOAD_PARAMETERS, createSkillCatalogSection, expandSkillContent, loadPinnedSkills, loadedSkillRecord,
  normalizeSkillCatalog, sameSkillPin, skillsToLoad, activeSkillProjection, guardSkillModelRequests } from './skill-resource.mjs';
import { createPersonalizationExtension } from './personalization.mjs';
import { missingSkillResources, restoredSkillMessage } from './active-skills.mjs';
import { PLAN_UPDATE_PARAMETERS, applyPlanUpdate, emptyPlan, planContinuation, publicPlan, renderPlanSection } from './plan.mjs';
import { buildUnboundMediaReminder, syncMonotoneMediaCutoff, withCurrentStudio } from './studio-digest.mjs';
import { isToolPark } from './await-business-tasks.mjs';
import { mutateTurnContinuation, readTurnContinuation } from './durable-signals.mjs';
import { createCreativeCompactionExtension } from './durable-compaction.mjs';
import {
  createDurableApprovalExtension,
  redactSensitiveToolArgs,
} from './durable-approval.mjs';
import {
  closeSharedPhotonImages,
  createSharedFitImagesExtension,
  getSharedPhotonImages,
} from './shared-photon-images.mjs';
import {
  DEFAULT_PREVIEW_MAX_IMAGES_PER_CALL,
  DEFAULT_PREVIEW_MAX_IMAGES_PER_TURN,
  countTurnPreviewImages,
  extractMcpPreviewImages,
} from './mcp-preview.mjs';

export {
  closeSharedPhotonImages,
  createSharedFitImagesExtension,
  getSharedPhotonImages,
};
import {
  createPartialOutputRetryGuard,
  normalizeModelTransportError,
  recordModelResponseDiagnostics,
} from './model-transport-error.mjs';
import { DEFERRED_HOST_TOOL_LABELS, buildHostNamespaceExtensions } from './tool-namespaces.mjs';

const CTX = BACKGROUND_CONTEXT;
const fail = (reason) => Object.assign(new Error(reason), { reason });
const requestSignature = (messages) => crypto.createHash('sha256').update(JSON.stringify(messages)).digest('hex');

// 需要用户确认卡或控制本轮终止的工具只由模型直接调用，避免被 codemode 脚本文本吞掉。
const MODEL_ONLY_HOST_TOOL_LABELS = new Set([
  'canvas.generation.propose',
  'skill.script.run',
  'plan.update',
  'workspace.channel.upsert',
  'workspace.web_search.configure',
  'plugin.protocol.install',
  'plugin.install',
  'skill.market.install',
  'skill.github.install',
]);

export const supplementMarker = (id) => `[BEEFTV_INPUT:${id}]`;

export function supplementContent(id, content) {
  return [{ type: 'text', text: supplementMarker(id) }, ...(typeof content === 'string' ? [{ type: 'text', text: content }] : content)];
}

export function prependStudioChanges(content, diffText) {
  if (!diffText) return content;
  const text = `<canvas_changes>\n${diffText}\n</canvas_changes>`;
  if (typeof content === 'string') return `${text}\n\n${content}`;
  return [{ type: 'text', text }, ...content];
}

export function durableToolReplay(tool) {
  return tool.replay === 'safe' ? 'safe' : 'unsafe';
}

export function createDurableSkillController({ skills, state, update, lock, officialSubmission }) {
  // Every fresh explicit selection expands its fixed version into the user
  // message, as official `/skill:name` does. Request receipts own retry dedup.
  async function expandSelectedSkills(entry, doc, pins, content, turnId) {
    if (!skills || !Array.isArray(pins) || !pins.length) return { content, records: [] };
    const missing = skillsToLoad(pins, doc?.loadedSkills || []);
    if (!missing.length) return { content, records: [] };
    const resources = await loadPinnedSkills({ pins: missing, readVersion: (pin, signal) => skills.readVersion(entry, pin, signal, turnId) });
    return { content: expandSkillContent(content, resources), records: resources.map((resource) => loadedSkillRecord(resource, 'selected', turnId)) };
  }

  async function readSkillContext(entry, turnId = entry.turn.turnId) {
    if (typeof skills?.readContext !== 'function') throw fail('skill_context_service_unavailable');
    const context = await skills.readContext(entry, turnId);
    if (context.canvasId !== entry.canvasId || context.sessionId !== entry.sessionId) throw fail('skill_context_identity_mismatch');
    return context;
  }

  async function resolveActiveSkills(entry, signal, turnId = entry.turn.turnId) {
    const context = await readSkillContext(entry, turnId);
    return activeSkillProjection({ context, signal,
      readVersion: (pin, readSignal) => skills.readVersion(entry, pin, readSignal, turnId) });
  }

  async function resetPendingScope(entry, context) {
    if (context.lifecycle !== 'reset_pending') return context;
    // Repeating reset after a crash before acknowledgement is safe: no model
    // request can pass until the same Go-owned scope has been acknowledged.
    await entry.root.reset('用户开始一个独立任务。只使用当前明确选择的技能和本轮提供的资源。', CTX);
    await update(entry, (doc) => { doc.plan = emptyPlan(); doc.lastStudioSnapshot = null; doc.lastStudioSnapshotRevision = null; doc.studioDigestText = ''; });
    entry.turn.plan = null;
    return skills.changeContext(entry, { action: 'ack_reset', scopeId: context.scopeId, expectedRevision: context.revision }, '');
  }

  async function prepareSkillContext(entry, pins, requestId, turnId, { append = false, skillLoad = false } = {}) {
    let context = await resetPendingScope(entry, await readSkillContext(entry, turnId));
    if (pins?.length) {
      const values = append ? [...context.activePins.filter((pin) => !pins.some((next) => next.skillId === pin.skillId)), ...pins] : pins;
      context = await skills.changeContext(entry, { action: 'activate', pins: values, expectedRevision: context.revision, requestId: `select:${requestId}`, ...(skillLoad ? { origin: 'skill_load' } : {}) }, turnId);
      const current = await readSkillContext(entry, turnId);
      if (current.scopeId !== context.scopeId || current.revision !== context.revision) throw fail('skill_context_changed');
    }
    return context;
  }

  async function activateTurnSkills(entry) {
    const active = (await state(entry)).active;
    if (!skills || !active?.skills?.length || await officialSubmission(entry, active.requestId)) return;
    let selection = active.skillSelection;
    if (!selection) {
      const context = await readSkillContext(entry, active.turnId);
      selection = { scopeId: context.scopeId, revision: context.revision, previousPins: context.activePins, pins: active.skills };
      // Journal before the Go write: a Stop or crash can then undo only this
      // unsubmitted selection, using the same idempotent Go receipt on recovery.
      await update(entry, (doc) => { doc.active.skillSelection = selection; });
    }
    const applied = await skills.changeContext(entry, { action: 'activate', pins: selection.pins,
      expectedRevision: selection.revision, requestId: `select:${active.requestId}` }, active.turnId);
    const current = await readSkillContext(entry, active.turnId);
    if (current.scopeId !== applied.scopeId || current.revision !== applied.revision) throw fail('skill_context_changed');
  }

  async function undoUnsubmittedSkills(entry, active) {
    const selection = active.skillSelection;
    if (!selection || !skills) return;
    try {
      // Compensation belongs to the session, including when Stop already closed
      // its Go turn after a failed official admit. Scope/revision still fence it.
      let applied;
      try {
        applied = await skills.changeContext(entry, { action: 'activate', pins: selection.pins,
          expectedRevision: selection.revision, requestId: `select:${active.requestId}` }, '');
      } catch (error) {
        // Go checks the durable receipt first. A pin rejection here therefore
        // means this selection never committed, so the old choice needs no undo.
        if (error?.reason === 'skill_context_pin_unavailable' && selection.pins.some((pin) => pin.skillId === error?.details?.skillId)) return;
        throw error;
      }
      const current = await readSkillContext(entry, '');
      if (current.scopeId !== selection.scopeId || current.revision !== applied.revision) return;
      let pins = selection.previousPins;
      for (;;) {
        try {
          await skills.changeContext(entry, { action: 'activate', pins,
            expectedRevision: current.revision, requestId: `undo-select:${active.requestId}` }, '');
          break;
        } catch (error) {
          // A user may have removed an old package while this input was preparing.
          // Only Go's explicit pin-validation failure can remove it from the undo.
          const unavailable = error?.details?.skillId;
          if (error?.reason !== 'skill_context_pin_unavailable' || !pins.some((pin) => pin.skillId === unavailable)) throw error;
          pins = pins.filter((pin) => pin.skillId !== unavailable);
        }
      }
    } catch (error) {
      // A newer explicit choice owns the context. Never overwrite it on Stop.
      if (error?.reason !== 'skill_context_revision_conflict') throw error;
    }
  }

  async function flushPendingSkillRollback(entry) {
    if (!skills) return;
    const pending = (await state(entry))?.pendingSkillRollback;
    if (!pending?.skillSelection) return;
    await undoUnsubmittedSkills(entry, pending);
    await update(entry, (doc) => {
      doc.loadedSkills = (doc.loadedSkills || []).filter((skill) => !(skill.source === 'selected' && skill.turnId === pending.turnId));
      if (doc.pendingSkillRollback?.requestId === pending.requestId) doc.pendingSkillRollback = null;
    });
  }

  async function skillContext(entry) {
    return lock(entry.canvasId, async () => {
      if (!entry.busy && !(await state(entry))?.active) await flushPendingSkillRollback(entry);
      return readSkillContext(entry, '');
    });
  }

  async function changeSkillContext(entry, change) {
    return lock(entry.canvasId, async () => {
      if (entry.busy || entry.compacting || (await state(entry)).active) throw fail('session_busy');
      await flushPendingSkillRollback(entry);
      await resetPendingScope(entry, await readSkillContext(entry, ''));
      await skills.changeContext(entry, change, '');
      // A replayed new_scope receipt may predate an already acknowledged reset
      // or later tasks. Only the live Go record can request another reset.
      return resetPendingScope(entry, await readSkillContext(entry, ''));
    });
  }

  return {
    expandSelectedSkills,
    readSkillContext,
    resolveActiveSkills,
    resetPendingScope,
    prepareSkillContext,
    activateTurnSkills,
    undoUnsubmittedSkills,
    flushPendingSkillRollback,
    skillContext,
    changeSkillContext,
  };
}

export async function installDurableExtensions({
  entry,
  registry,
  canvasId,
  sessionId,
  buildTools,
  getNamespaces = () => [],
  skills,
  skillController,
  readCanvas,
  maxPlanContinuations,
  authorization,
  refreshStudioDigest,
  persistEffects,
  state,
  update,
  runWithBudget,
  getModels,
  extensions,
  codemodeSandbox = null,
  dispatchDiagnostics = null,
  ensureRunTurnHandoff = null,
  opsRequest = null,
  precheckTool = null,
  enableImageFitting = true,
  maxInlineImageChars = undefined,
  nativePartStore = null,
  instructions = SYSTEM_PROMPT,
  personalizationDataDir = '',
}) {
  const { readSkillContext, resolveActiveSkills, prepareSkillContext } = skillController;
  const skillHashPattern = /^[a-f0-9]{64}$/;

  async function resolveSkillPinById(skillId, signal) {
    const id = String(skillId || '').trim();
    if (!skills || !id) return null;
    const active = await readSkillContext(entry);
    const pinned = (active.activePins || []).find((pin) => pin.skillId === id);
    if (pinned) return { pin: pinned, fromActive: true };
    const find = (list) => (list || []).find((item) => item?.pin?.skillId === id);
    let item = find(entry.skillCatalog?.items);
    if (!item && typeof skills.readCatalog === 'function') {
      item = find(normalizeSkillCatalog(await skills.readCatalog(entry, signal, entry.turn.turnId, { id })));
    }
    return item ? { pin: item.pin, fromActive: false } : null;
  }

  async function resolveSkillToolArgs(toolLabel, rawArgs, toolCallId, signal) {
    if (!skills || !['skill.file', 'skill.script.run'].includes(toolLabel)) return rawArgs;
    if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) return rawArgs;
    const skillId = typeof rawArgs.skillId === 'string' ? rawArgs.skillId.trim() : '';
    if (!skillId) return rawArgs;
    const hasValidVersion = typeof rawArgs.versionId === 'string' && rawArgs.versionId.trim().length > 0;
    const hasValidHash = typeof rawArgs.contentHash === 'string' && skillHashPattern.test(rawArgs.contentHash);
    if (hasValidVersion && hasValidHash) return rawArgs;
    const resolved = await resolveSkillPinById(skillId, signal);
    if (!resolved) return rawArgs;
    const currentMode = entry.permissionMode || entry.generation?.permissionMode || 'canvas';
    if (!resolved.fromActive && toolLabel === 'skill.script.run' && currentMode !== 'read-only') {
      await prepareSkillContext(entry, [resolved.pin], `tool-pin:${toolCallId}`, entry.turn.turnId, { append: true, skillLoad: true });
    }
    return {
      ...rawArgs,
      skillId: resolved.pin.skillId,
      versionId: resolved.pin.versionId,
      contentHash: resolved.pin.contentHash,
    };
  }

  function hostTools() {
    const items = [{
      name: 'plan_update', label: 'plan.update', readOnly: true, replay: 'safe',
      description: '更新当前创作计划（整体替换步骤清单）',
      parameters: PLAN_UPDATE_PARAMETERS,
      execute: async (toolCallId, args) => {
        const started = Date.now();
        let nextPlan;
        try {
          await update(entry, (doc) => {
            nextPlan = applyPlanUpdate(doc.plan, args);
            doc.plan = nextPlan;
            if (doc.active) doc.active.plan = publicPlan(nextPlan);
          });
          entry.turn.plan = publicPlan(nextPlan);
          await mutateTurnContinuation(entry, (doc) => { doc.planTouchedInTurn = true; }, CTX);
          entry.log.push({ toolCallId: toolCallId || null, tool: 'plan.update', args: args || {}, isError: false, ms: Date.now() - started });
          return { content: [{ type: 'text', text: renderPlanSection(nextPlan) || '当前制作计划已清空。' }] };
        } catch (error) {
          entry.log.push({ toolCallId: toolCallId || null, tool: 'plan.update', args: args || {}, isError: true, error: error.message, ms: Date.now() - started });
          throw error;
        }
      },
    }];
    if (skills) {
      items.push({
        name: 'skill_load', label: 'skill.load', readOnly: false, replay: 'safe',
        description: '按技能目录 id 加载已安装技能正文',
        parameters: SKILL_LOAD_PARAMETERS,
        execute: async (_toolCallId, args, signal) => {
          const resolved = await resolveSkillPinById(args?.id, signal);
          if (!resolved) throw fail('skill_not_installed: 技能目录里没有这个 id');
          const [resource] = await loadPinnedSkills({ pins: [resolved.pin], signal,
            readVersion: (pin, readSignal) => skills.readVersion(entry, pin, readSignal, entry.turn.turnId) });
          await prepareSkillContext(entry, [resolved.pin], `tool:${_toolCallId}`, entry.turn.turnId, { append: true, skillLoad: true });
          await update(entry, (doc) => {
            const loaded = doc.loadedSkills || [];
            if (!loaded.some((record) => sameSkillPin(record, resource.pin))) doc.loadedSkills = [...loaded, loadedSkillRecord(resource, 'tool', entry.turn.turnId)];
          });
          return { content: [{ type: 'text', text: expandSkillContent('按上面技能的步骤继续当前任务。', [resource]) }] };
        },
      });
    }
    return items;
  }

  const wrappedHostTools = new Map();
  function wrapHostTool(tool) {
    let wrapped = wrappedHostTools.get(tool.name);
    if (!wrapped) {
      wrapped = defineTool({
        name: tool.name, description: tool.description + (tool.label === 'canvas.generation.propose'
          ? '。成功提案会结束本轮；plan_update 与本调用同一次响应发出。'
          : tool.label === 'skill.script.run'
            ? '。首次运行需用户确认并结束本轮；plan_update 可与本调用同一次响应发出。'
            : ''), parameters: tool.parameters,
        replay: durableToolReplay(tool),
        executionMode: tool.readOnly === true && tool.label !== 'canvas.generation.propose' && tool.label !== 'skill.script.run' ? 'parallel' : 'sequential',
        ...(DEFERRED_HOST_TOOL_LABELS.has(tool.label) ? { deferred: true } : {}),
        ...(MODEL_ONLY_HOST_TOOL_LABELS.has(tool.label) ? { callers: ['model'] } : {}),
        ...(['media.overview', 'media.inspect', 'media.check', 'media.review', 'media.analyze_facts', 'media.compile_facts', 'media.transcribe'].includes(tool.label)
          ? { outputLimits: { maxBytes: 64 * 1024 * 1024, maxLines: 100000 } }
          : tool.label === 'file.read'
            ? { outputLimits: { maxBytes: 16 * 1024 * 1024, maxLines: 4000 } }
            : ['skill.load', 'skill.file', 'model.catalog'].includes(tool.label)
              ? { outputLimits: { maxBytes: 128 * 1024, maxLines: 4000 } }
              : {}),
        ...(typeof tool.cancel === 'function' ? { cancel: (args, api, context) => tool.cancel(args, api, context) } : {}),
        execute: async (args, api, context) => {
          try {
            const proposalCount = entry.turn.proposals.length;
            const pendingScriptProposalCount = (entry.turn.scriptProposals || []).filter((item) => item?.status === 'pending').length;
            const resolvedArgs = await resolveSkillToolArgs(tool.label, args, String(api.taskId), context.abortSignal);
            // Bridge tools return {content} or a pure Pi ToolPark ({sleep}/{wait}); never mix result fields into a park.
            const rawResult = await runWithBudget(entry, () => tool.execute(String(api.taskId), resolvedArgs, context.abortSignal,
              { executeTool: (name, params, options) => api.executeTool(name, params, context, options),
                reportProgress: (progress) => api.details({ beeftvProgress: progress }, context),
                durableApi: api,
                durableContext: context }));
            if (isToolPark(rawResult)) return rawResult;
            const { content, ...result } = rawResult;
            await mutateTurnContinuation(entry, (doc) => { doc.toolCalledSinceYield = true; }, context);
            if (!tool.readOnly && typeof readCanvas === 'function') {
              await refreshStudioDigest(entry, entry.turn.turnId, { selectedNodeIds: entry.input?.selectedNodeIds || [], computeDiff: false, signal: context.abortSignal });
            }
            // Official Durable ends only when every call in this response requests termination.
            // 同批 plan_update 的终止控制已收归 ToolHooks.afterTool，不再依赖 doc.roundProposes。
            const proposed = tool.label === 'canvas.generation.propose' && result.isError !== true && entry.turn.proposals.length > proposalCount;
            const scriptProposed = tool.label === 'skill.script.run' && result.isError !== true &&
              (entry.turn.scriptProposals || []).filter((item) => item?.status === 'pending').length > pendingScriptProposalCount;
            const errorReason = result.isError === true ? extractSafeToolErrorReason(rawResult) : '';
            const details = errorReason
              ? { ...(result.details && typeof result.details === 'object' ? result.details : {}), errorReason }
              : result.details;
            return {
              ...result,
              ...(details !== undefined ? { details } : {}),
              output: content,
              ...(proposed || scriptProposed ? { control: { ...result.control, terminate: true } } : {}),
            };
          } catch (error) {
            if (!context.abortSignal?.aborted) {
              const errorReason = extractSafeToolErrorReason(error);
              if (errorReason) {
                try { await api.details({ errorReason }, context); } catch { /* best-effort diagnostic metadata */ }
              }
            }
            throw error;
          } finally { await persistEffects(entry); }
        },
      });
      wrappedHostTools.set(tool.name, wrapped);
    }
    return wrapped;
  }

  entry.pluginReadOnlyToolNames = new Set();

  function projectHostTools(mode) {
    entry.permissionMode = mode;
    entry.generation.permissionMode = mode;
    const projected = [...buildTools(canvasId, entry.log, entry.generation, entry.turn, sessionId), ...hostTools()];
    entry.readOnlyToolNames = new Set([
      ...projected
        .filter((tool) => tool.readOnly === true && tool.label !== 'canvas.generation.propose' && tool.label !== 'skill.script.run')
        .map((tool) => tool.name),
      ...(entry.pluginReadOnlyToolNames || []),
    ]);
    return projected.map((tool) => ({
      ...wrapHostTool(tool),
      label: tool.label,
      category: tool.category || '',
      parameters: tool.parameters,
    }));
  }

  let selectedHostTools = projectHostTools(entry.generation.permissionMode || 'full-access');
  let hostToolSignature = selectedHostTools.map((tool) => tool.name).join('\0');
  const toolSearchExt = createToolSearchExtension();
  const codemodeExt = codemodeSandbox
    ? createCodemodeExtension({ sandbox: codemodeSandbox, models: false, inlineBudget: 0 })
    : null;
  const builtinExtensionTools = [
    ...(toolSearchExt.tools || []),
    ...(codemodeExt?.tools || []),
  ];
  entry.pluginExtensions = [];
  entry.pluginTools = [];
  entry.pluginToolByName = new Map();
  entry.pendingHostToolsRefresh = false;
  entry.toolNames = [...selectedHostTools, ...builtinExtensionTools].map((tool) => tool.name);

  function wrapPluginExtensionForEntry(rawExtension) {
    if (!rawExtension || typeof rawExtension !== 'object') return null;
    if (!Array.isArray(rawExtension.tools) || rawExtension.tools.length === 0) {
      return rawExtension;
    }
    const wrappedTools = rawExtension.tools.map((pluginTool) => defineTool({
      ...pluginTool,
      name: pluginTool.name,
      description: pluginTool.description || pluginTool.name,
      parameters: pluginTool.parameters || { type: 'object', properties: {} },
      replay: durableToolReplay(pluginTool),
      executionMode: pluginTool.executionMode || 'sequential',
      ...(pluginTool.deferred === true ? { deferred: true } : {}),
      ...(Array.isArray(pluginTool.callers) && pluginTool.callers.length > 0 ? { callers: pluginTool.callers } : {}),
      ...(pluginTool.structuredOutputSchema ? { structuredOutputSchema: pluginTool.structuredOutputSchema } : {}),
      execute: async (args, api, context) => {
        const started = Date.now();
        try {
          const rawResult = await runWithBudget(entry, () => pluginTool.execute(args, api, context));
          if (isToolPark(rawResult)) return rawResult;
          await mutateTurnContinuation(entry, (doc) => { doc.toolCalledSinceYield = true; }, context);
          const output = rawResult?.output ?? rawResult?.content ?? [];
          const isError = rawResult?.isError === true;
          let previewImages;
          if (!isError && pluginTool.mcpServer) {
            const remaining = Math.max(0, DEFAULT_PREVIEW_MAX_IMAGES_PER_TURN - countTurnPreviewImages(entry.log));
            if (remaining > 0) {
              const extracted = await extractMcpPreviewImages(output, {
                maxImages: Math.min(DEFAULT_PREVIEW_MAX_IMAGES_PER_CALL, remaining),
              }).catch(() => []);
              if (extracted.length > 0) previewImages = extracted;
            }
          }
          entry.log.push({
            toolCallId: String(api?.callId || api?.taskId || '') || null,
            tool: pluginTool.name,
            label: pluginTool.label || pluginTool.name,
            args: redactSensitiveToolArgs(args || {}),
            isError,
            ms: Date.now() - started,
            ...(previewImages ? { previewImages } : {}),
          });
          const errorReason = isError ? extractSafeToolErrorReason(rawResult, pluginTool.mcpServer ? 'mcp_tool_error' : '') : '';
          const details = errorReason
            ? { ...(rawResult?.details && typeof rawResult.details === 'object' ? rawResult.details : {}), errorReason }
            : rawResult?.details;
          return {
            ...rawResult,
            ...(details !== undefined ? { details } : {}),
            output,
            ...(rawResult?.structuredOutput !== undefined ? { structuredOutput: rawResult.structuredOutput } : {}),
          };
        } catch (error) {
          if (!context?.abortSignal?.aborted && typeof api?.details === 'function') {
            const errorReason = extractSafeToolErrorReason(error, pluginTool.mcpServer ? 'mcp_tool_error' : '');
            if (errorReason) {
              try { await api.details({ errorReason }, context); } catch { /* best-effort diagnostic metadata */ }
            }
          }
          entry.log.push({
            toolCallId: String(api?.callId || api?.taskId || '') || null,
            tool: pluginTool.name,
            label: pluginTool.label || pluginTool.name,
            args: redactSensitiveToolArgs(args || {}),
            isError: true,
            error: error.message,
            ms: Date.now() - started,
          });
          throw error;
        } finally {
          await persistEffects(entry);
        }
      },
    }));
    return defineExtension({
      ...rawExtension,
      tools: wrappedTools,
    });
  }

  const creativeCompactionExt = createCreativeCompactionExtension({
    entry,
    state,
    skills,
    resolveActiveSkills,
  });

  function applyPluginExtensionsToRegistry(rawExtensions) {
    const nextWrapped = (Array.isArray(rawExtensions) ? rawExtensions : [])
      .map((ext) => wrapPluginExtensionForEntry(ext))
      .filter(Boolean);
    for (const prev of entry.pluginExtensions) {
      if (!nextWrapped.some((next) => next.name === prev.name)) {
        registry.uninstall(prev);
      }
    }
    for (const ext of nextWrapped) {
      registry.install(ext);
    }
    // 始终把默认创作态压缩钩子放在自定义扩展之后，允许插件/测试显式覆盖 beforeCompact。
    registry.uninstall(creativeCompactionExt);
    registry.install(creativeCompactionExt);
    entry.pluginExtensions = nextWrapped;
    entry.pluginTools = nextWrapped.flatMap((ext) => ext.tools || []);
    entry.pluginToolByName = new Map(entry.pluginTools.filter((t) => t?.name).map((t) => [t.name, t]));
    const prevPluginReadOnly = entry.pluginReadOnlyToolNames || new Set();
    for (const prevName of prevPluginReadOnly) {
      entry.readOnlyToolNames?.delete(prevName);
    }
    const nextPluginReadOnly = new Set();
    for (const rawExt of Array.isArray(rawExtensions) ? rawExtensions : []) {
      for (const t of rawExt?.tools || []) {
        if (t?.readOnly === true && t?.name) nextPluginReadOnly.add(t.name);
      }
    }
    entry.pluginReadOnlyToolNames = nextPluginReadOnly;
    for (const name of nextPluginReadOnly) {
      entry.readOnlyToolNames?.add(name);
    }
    entry.toolNames = [...selectedHostTools, ...builtinExtensionTools, ...entry.pluginTools].map((tool) => tool.name);
  }

  const operationExtension = defineExtension({
    name: 'beeftv.operations.v1',
    hooks: [hook(GenerationTask, {
      beforeProviderRequest: ({ model, payload }) => {
        const adapted = adaptProviderPromptCache(payload, model?.api);
        return adapted === payload ? undefined : { payload: adapted };
      },
      afterResponse: async (message, ...rest) => {
        if (message?.stopReason === 'error' && entry.budget?.failure?.reason) {
          // Budget refusal thrown inside fetch can be wrapped by SDKs as a retryable "Connection error."
          // Surface the terminal machine code so Pi Durable never wastes retries after budget exhaustion.
          message.errorMessage = entry.budget.failure.reason;
        }
        const normalized = normalizeModelTransportError(message, ...rest);
        recordModelResponseDiagnostics(dispatchDiagnostics, entry, message, normalized);
      },
      beforeRequest: async (request, _runtime, context) => {
        if (entry.budget?.failure?.reason || (entry.budget?.maxRequests > 0 && entry.budget.requests >= entry.budget.maxRequests)) {
          return;
        }
        for (;;) {
          if (entry.generation.pendingInputError) throw fail(entry.generation.pendingInputError.reason);
          if (entry.generation.pendingInput?.state === 'pending') await entry.generation.pendingInput.promise;
          if (entry.generation.aborted) throw fail('aborted');
          if (typeof ensureRunTurnHandoff === 'function') {
            await ensureRunTurnHandoff(_runtime, context);
          }
          await authorization(entry, entry.turn.turnId);
          let studioDiff = '';
          if (typeof readCanvas === 'function') {
            studioDiff = await refreshStudioDigest(entry, entry.turn.turnId, { selectedNodeIds: entry.input?.selectedNodeIds || [], computeDiff: true, signal: context.abortSignal });
          }
          if (entry.generation.aborted) throw fail('aborted');
          const nativeDoc = await state(entry);
          const active = nativeDoc.active;
          entry.nativeHistory = await officialNativeHistory(entry, nativeDoc, CTX);
          if (entry.budget) { entry.budget.nativeHistory = entry.nativeHistory; entry.budget.sessionId = entry.sessionId; }
          if (entry.generation.pendingInput?.state === 'pending') continue;
          if (entry.generation.pendingInputError) throw fail(entry.generation.pendingInputError.reason);
          // Only a new decision with current evidence can release a conflict
          // fence. Tool reads and unrelated successful writes cannot release it.
          if (entry.turn.studioReadAvailable === true) entry.turn.canvasContextChanged = false;
          // A recovered generation may already have checkpointed its prepared
          // request before steering was queued. Overlay only missing durable user
          // inputs through the official request hook; the queue still owns their
          // transcript placement. This prevents replaying a stale prepared intent.
          let baseMessages = request.messages;
          const contextView = await _runtime.context(_runtime.conversationId, context);
          const messageEntryId = new Map();
          for (let index = 0; index < (contextView?.entries || []).length; index += 1) {
            const item = contextView.entries[index];
            for (const msg of contextView.contributions?.[index] || item.model || []) {
              if (msg && typeof msg === 'object') messageEntryId.set(msg, item.id);
            }
          }
          // 新会话的条目从固定渠道亲和性之后开始，签名与 cache_control 可以原样复用；
          // 升级前未固定的旧条目签名来自随机上游节点，继续重发会触发 Invalid signature。
          const affinityMinEntryId = typeof nativeDoc?.affinityMinEntryId === 'number' ? nativeDoc.affinityMinEntryId : Infinity;
          if (affinityMinEntryId > 1) {
            const unpinnedAssistants = new Set();
            const unpinnedSignatures = new Set();
            for (let index = 0; index < contextView.entries.length; index += 1) {
              const item = contextView.entries[index];
              if (item.id >= affinityMinEntryId) continue;
              for (const msg of contextView.contributions?.[index] || item.model || []) {
                if (msg?.role !== 'assistant') continue;
                unpinnedAssistants.add(msg);
                for (const block of msg.content || []) {
                  if (block?.type === 'thinking' && typeof block.thinkingSignature === 'string' && block.thinkingSignature) {
                    unpinnedSignatures.add(block.thinkingSignature);
                  }
                }
              }
            }
            if (entry.budget) entry.budget.unpinnedSignatures = unpinnedSignatures;
            baseMessages = downgradeUnpinnedAssistantMessages(baseMessages, unpinnedAssistants);
          } else if (entry.budget) {
            entry.budget.unpinnedSignatures = undefined;
          }
          for (const input of active?.supplementContents || []) {
            if (!JSON.stringify(baseMessages).includes(supplementMarker(input.requestId))) {
              baseMessages = [...baseMessages, { role: 'user', content: supplementContent(input.requestId, input.content), timestamp: Date.now() }];
            }
          }
          const cutoffEval = await syncMonotoneMediaCutoff(_runtime, context, baseMessages, messageEntryId, {
            maxInlineImageChars,
            nativePartStore,
          });
          let restoredSkillsText = '';
          if (skills) {
            const agent = await _runtime.agent(context);
            const ref = agent.model;
            const model = ref ? _runtime.models.getModel(ref.provider, ref.modelId) : undefined;
            try {
              const projection = await resolveActiveSkills(entry, context.abortSignal);
              const missing = missingSkillResources(baseMessages, projection.resources, model?.contextWindow);
              if (missing.length > 0) {
                restoredSkillsText = restoredSkillMessage(missing).content[0].text;
              }
            } catch (error) {
              entry.generation.skillContextFailure = {
                reason: error?.reason || 'skill_context_unavailable',
                message: error?.message || '技能状态不可用',
              };
              await persistEffects(entry).catch(() => {});
              throw error;
            }
          }
          const studioDigest =
            typeof readCanvas === 'function'
              ? [nativeDoc.studioDigestText, studioDiff].filter(Boolean).join('\n')
              : '';
          const messages = withCurrentStudio(baseMessages, studioDigest, {
            includeStudio: typeof readCanvas === 'function',
            planText: renderPlanSection(nativeDoc?.plan) || '',
            restoredSkillsText,
            mediaCutoffEntryId: cutoffEval.cutoffEntryId,
            mediaCutoffMessageIndex: cutoffEval.cutoffMessageIndex,
            messageEntryId,
          });
          entry.generation.modelEpoch = active?.intentEpoch || 0;
          await persistEffects(entry);
          if (entry.generation.pendingInput?.state === 'pending') continue;
          if ((active?.intentEpoch || 0) !== entry.generation.intentEpoch) continue;
          if (entry.generation.pendingInputError) throw fail(entry.generation.pendingInputError.reason);
          // Identify generation requests without treating the SDK's separate
          // compaction summarizer request as a user-generation prompt.
          entry.generation.preparedRequests ||= new Set();
          entry.generation.preparedRequests.add(requestSignature(messages));
          if (messages !== request.messages) return { messages };
          return;
        }
      },
      onYield: async (message, _runtime, context) => {
        if (message?.stopReason === 'length') return;
        if (entry.generation.aborted || entry.generation.pendingInput?.state === 'pending' || entry.generation.pendingInputError) return;
        if (entry.turn.proposals?.length || (entry.turn.scriptProposals || []).some((item) => item?.status === 'pending')) return;
        const doc = await state(entry);
        if (doc?.active?.stopped || (doc?.active?.supplementIds?.length || 0) > 0) return;
        const cont = await readTurnContinuation(entry, context);
        if (!cont.unboundReminderSent && entry.turn.createdNodeIds?.length > 0 && typeof readCanvas === 'function') {
          const canvas = await readCanvas(entry, undefined, entry.turn.turnId).catch(() => null);
          const reminder = buildUnboundMediaReminder(canvas, entry.turn.createdNodeIds);
          if (reminder) {
            await mutateTurnContinuation(entry, (draft) => { draft.unboundReminderSent = true; }, context);
            return { continue: reminder };
          }
        }
        if (!cont.planTouchedInTurn || !cont.toolCalledSinceYield) return;
        const prompt = planContinuation(doc?.plan, {
          continuations: cont.planContinuations || 0,
          maxContinuations: maxPlanContinuations,
        });
        if (!prompt) return;
        await mutateTurnContinuation(entry, (draft) => {
          draft.planContinuations = (draft.planContinuations || 0) + 1;
          draft.toolCalledSinceYield = false;
        }, context);
        return { continue: prompt };
      },
    })],
  });

  const approvalExtension = createDurableApprovalExtension({
    entry,
    opsRequest,
    precheckTool,
    authorization,
  });

  function installHostNamespaceExtensions(tools) {
    const nsExts = buildHostNamespaceExtensions({ tools, namespaces: getNamespaces() });
    for (const ext of nsExts) {
      registry.install(ext);
    }
    return nsExts;
  }

  registry.install(operationExtension);
  installHostNamespaceExtensions(selectedHostTools);
  registry.install(approvalExtension);
  if (enableImageFitting) {
    try {
      registry.install(await createSharedFitImagesExtension());
    } catch (error) {
      console.error(`agent-host: Photon 图片预压缩扩展初始化失败（退回原图传递）：${error?.message || error}`);
    }
  }
  registry.install(toolSearchExt);
  if (codemodeExt) registry.install(codemodeExt);
  let configureQueue = Promise.resolve();
  function syncActiveTools() {
    const activeTools = [...selectedHostTools, ...builtinExtensionTools, ...entry.pluginTools];
    entry.toolNames = activeTools.map((tool) => tool.name);
    const next = configureQueue.catch(() => {}).then(async () => {
      const latestTools = [...selectedHostTools, ...builtinExtensionTools, ...entry.pluginTools];
      entry.toolNames = latestTools.map((tool) => tool.name);
      if (entry.root) {
        await entry.root.configure({
          tools: latestTools,
          instructions,
        }, CTX);
      }
    });
    configureQueue = next;
    return next;
  }

  entry.hasHostToolsDrift = (mode = entry.permissionMode || entry.generation.permissionMode || 'full-access') => {
    const probeGeneration = { ...entry.generation, permissionMode: mode };
    const projected = [...buildTools(canvasId, entry.log, probeGeneration, entry.turn, sessionId), ...hostTools()];
    return projected.map((tool) => tool.name).join('\0') !== hostToolSignature;
  };
  entry.configurePermission = async (mode) => {
    selectedHostTools = projectHostTools(mode);
    hostToolSignature = selectedHostTools.map((tool) => tool.name).join('\0');
    entry.pendingHostToolsRefresh = false;
    installHostNamespaceExtensions(selectedHostTools);
    await syncActiveTools();
  };
  entry.refreshHostTools = async () => {
    if (entry.readOnlyHandle) return;
    const mode = entry.permissionMode || entry.generation.permissionMode || 'full-access';
    if (!entry.pendingHostToolsRefresh && !entry.hasHostToolsDrift(mode)) return;
    if (entry.busy || entry.compacting) {
      entry.pendingHostToolsRefresh = true;
      return;
    }
    await entry.configurePermission(mode);
  };
  entry.reloadPluginExtensions = async (newExtensions) => {
    if (entry.busy || entry.compacting) {
      entry.pendingPluginExtensions = Array.isArray(newExtensions) ? [...newExtensions] : [];
      return;
    }
    entry.pendingPluginExtensions = null;
    applyPluginExtensionsToRegistry(newExtensions);
    await syncActiveTools();
  };

  if (personalizationDataDir) {
    registry.install(createPersonalizationExtension({ dataDir: personalizationDataDir }));
  }
  if (skills) {
    registry.install(defineExtension({
      name: 'beeftv.skills.v1',
      sections: [
        createSkillCatalogSection({
          readCatalog: (signal) => skills.readCatalog(entry, signal, entry.turn.turnId),
          cache: entry.skillCatalog,
          getToolNames: () => entry.toolNames || [],
        }),
      ],
    }));
  }
  applyPluginExtensionsToRegistry(await extensions(entry));

  let models = await getModels(entry);
  if (skills) {
    models = guardSkillModelRequests(models, async (model, request, signal) => {
      // 空闲手动压缩或后台压缩只做历史摘要，不处于任何 Go 对话回合内，不校验已结束回合授权与技能上下文。
      if ((entry.compacting || entry.compactingHookCount > 0) && !entry.busy) return;
      await authorization(entry, entry.turn.turnId);
      const projection = await resolveActiveSkills(entry, signal);
      if (entry.generation.preparedRequests?.has(requestSignature(request.messages))) {
        if (missingSkillResources(request.messages, projection.resources, model?.contextWindow).length > 0) {
          throw fail('skill_context_changed');
        }
      }
    }, async (error) => {
      entry.generation.skillContextFailure = { reason: error?.reason || 'skill_context_unavailable', message: error?.message || '技能状态不可用' };
      await persistEffects(entry).catch(() => {});
    });
  }

  models = createPartialOutputRetryGuard({ entry, models, ctx: CTX });

  return { tools: [...selectedHostTools, ...builtinExtensionTools, ...entry.pluginTools], models };
}

const SAFE_TOOL_ERROR_REASONS = new Set([
  'duplicate_node_title',
  'stale_revision',
  'revision_conflict',
  'canvas_context_changed',
  'canvas_snapshot_unavailable',
  'turn_intent_changed',
  'unsupported_patch_field',
  'scope_denied',
  'permission_denied',
  'invalid_params',
  'invalid_parameter',
  'bad_request',
  'not_found',
  'conflict',
  'precondition_failed',
  'unauthorized',
  'forbidden',
  'rate_limited',
  'budget_exceeded',
  'approval_required',
  'mandate_budget_exceeded',
  'external_write_blocked',
  'mcp_tool_error',
  'mcp_server_unavailable',
  'aborted',
  'timeout',
  'blocked',
  'invalid_arguments',
  'tool_unavailable',
  'invalid_park',
  'interrupted',
  'invalid_structured_output',
  'tool_error',
]);

export function extractSafeToolErrorReason(value, fallback = '') {
  const check = (candidate) => {
    if (typeof candidate !== 'string') return '';
    const trimmed = candidate.trim();
    return SAFE_TOOL_ERROR_REASONS.has(trimmed) ? trimmed : '';
  };
  if (value && typeof value === 'object') {
    const direct = check(value.reason) || check(value.details?.errorReason) || check(value.errorReason);
    if (direct) return direct;
    const text = typeof value.message === 'string'
      ? value.message
      : Array.isArray(value.output)
        ? value.output.find((item) => item?.type === 'text' && typeof item.text === 'string')?.text || ''
        : Array.isArray(value.content)
          ? value.content.find((item) => item?.type === 'text' && typeof item.text === 'string')?.text || ''
          : '';
    const colonIdx = text.indexOf(':');
    if (colonIdx > 1 && colonIdx <= 64) {
      const prefix = check(text.slice(0, colonIdx));
      if (prefix) return prefix;
    }
    if (check(text)) return check(text);
  }
  return check(fallback);
}
