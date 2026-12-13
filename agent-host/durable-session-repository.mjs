// Durable 会话存储库：负责清单校验、SQLite Harness 打开/只读借用、指针写入、历史与列表读取、会话删除与事件追加。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { clampThinkingLevel } from '@earendil-works/pi-ai/models';
import { estimateContextTokens } from '@earendil-works/pi-ai/utils/estimate';
import { Harness, LiveDoc, ProviderDoc, createRegistry } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { canvasKey } from './session-owner.mjs';
import { newTurnAccumulator, sessionTitle } from './canvas-turn.mjs';
import { SYSTEM_PROMPT } from './system-prompt.mjs';
import { emptyPlan, publicPlan } from './plan.mjs';
import { collectTurnToolPreviews, pruneSessionTurnPreviews } from './mcp-preview.mjs';
import { durableLifecycleState, extractParkedToolsFromLive, publicDurableTurn } from './durable-turn-projection.mjs';
import { isCorruptSessionArtifactError, isSkippableSessionError } from './durable-pointer-resolver.mjs';
import { installDurableExtensions } from './durable-extensions.mjs';
import { createRunTurnHandoff } from './durable-followup.mjs';
import { resolveHostCacheRetention } from './prompt-cache.mjs';

const CTX = BACKGROUND_CONTEXT;
const idPattern = /^durable:([a-f0-9-]{36})$/;

export function createDurableSessionRepository({
  durableVersion,
  sessionRoot,
  workspaceRoot,
  sessions,
  detachedEntries = new Map(),
  lock,
  state,
  update,
  hydrate,
  persistEffects,
  authorization,
  getRunHandoffDeps = () => ({}),
  refreshStudioDigest,
  getModels,
  getModelRef,
  buildTools,
  skills,
  skillController,
  readCanvas,
  maxPlanContinuations,
  runWithBudget,
  extensions,
  codemodeSandbox = null,
  settings,
  telemetry = undefined,
  dispatchDiagnostics = null,
  thinkingLevel,
  isDurableSessionId,
  fail,
  opsRequest = null,
  precheckTool = null,
  enableImageFitting = true,
  maxInlineImageChars = undefined,
  nativePartStore = null,
  instructions = SYSTEM_PROMPT,
  personalizationDataDir = '',
}) {
  const directory = (canvasId) => path.join(sessionRoot, canvasKey(canvasId));
  const durableDirectory = (canvasId) => path.join(directory(canvasId), 'durable');
  const currentPath = (canvasId) => path.join(directory(canvasId), 'current.json');
  const borrowed = new Map();
  const closingHarnesses = new Map();
  let openCount = 0;

  function attachHarnessLifecycle(entry) {
    const harness = entry?.harness;
    if (!harness) return;
    const sessionKey = `${entry.canvasId}\0${entry.sessionId}`;
    const evict = () => {
      entry.disposed = true;
      entry.generation?.pendingInput?.cancel?.();
      if (sessions.get(entry.canvasId) === entry) sessions.delete(entry.canvasId);
      if (detachedEntries.get(sessionKey) === entry) detachedEntries.delete(sessionKey);
      if (borrowed.get(sessionKey)?.entry === entry) borrowed.delete(sessionKey);
    };
    const closedPromise = harness.closed && typeof harness.closed.then === 'function'
      ? harness.closed.then(evict, evict)
      : null;
    let tracked = false;
    const onCloseBegin = () => {
      evict();
      if (!closedPromise || tracked) return;
      tracked = true;
      const previous = closingHarnesses.get(sessionKey);
      const chain = previous ? previous.then(() => closedPromise, () => closedPromise) : closedPromise;
      closingHarnesses.set(sessionKey, chain);
      chain.finally(() => {
        if (closingHarnesses.get(sessionKey) === chain) closingHarnesses.delete(sessionKey);
      });
    };
    if (typeof harness.subscribeClose === 'function') {
      try { harness.subscribeClose(onCloseBegin); } catch { onCloseBegin(); }
    }
  }

  async function waitForClosingHarness(canvasId, sessionId) {
    const sessionKey = `${canvasId}\0${sessionId}`;
    while (closingHarnesses.has(sessionKey)) {
      await closingHarnesses.get(sessionKey).catch(() => {});
    }
  }

  function hasBorrowedSession(canvasId, sessionId) {
    const lease = borrowed.get(`${canvasId}\0${sessionId}`);
    return Boolean(lease && lease.refs > 0);
  }
  // Single-layer bounded transient retry + native Pi stream metadata.user_id affinity:
  // - Keep Layer 1 stream.maxRetries=0 (pi-ai provider-retry retries all 429s blindly without inspecting quota/billing).
  // - Enable Layer 2 Durable retry (isRetryableAssistantError excludes quota/billing, while Path A + Path B guards
  //   prevent double-billing after any partial output or crash-restart convertPartial).
  const defaultHarnessSettings = (sessionId = '') => ({
    retry: { enabled: true, maxRetries: 2, baseDelayMs: 1500, maxAgentDelayMs: 15000 },
    afterFailedRun: 'continue',
    toolExecution: 'parallel',
    steeringMode: 'all',
    ...settings,
    stream: {
      timeoutMs: 180000,
      maxRetries: 0,
      cacheRetention: resolveHostCacheRetention(),
      ...(sessionId ? { metadata: { user_id: sessionId } } : {}),
      ...(settings?.stream && typeof settings.stream === 'object' ? settings.stream : {}),
    },
  });

  function publish(entry) {
    const temporary = `${currentPath(entry.canvasId)}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify({ sessionId: entry.sessionId, kind: 'durable', version: durableVersion }), { mode: 0o600 });
      fs.renameSync(temporary, currentPath(entry.canvasId));
    } catch (cause) {
      try { fs.rmSync(temporary, { force: true }); } catch (cleanup) { cause = new AggregateError([cause, cleanup], 'session_pointer_cleanup_failed'); }
      throw Object.assign(fail('session_pointer_failed'), { cause });
    }
  }

  async function install(entry, { publishPointer = true } = {}) {
    if (entry.disposed) throw fail('session_closed');
    if (publishPointer) {
      try { publish(entry); }
      catch (error) {
        entry.disposed = true;
        try { await entry.harness.close(CTX); }
        catch (cleanup) { error.cause = new AggregateError([error.cause, cleanup], 'session_candidate_cleanup_failed'); }
        throw error;
      }
    }
    const previous = sessions.get(entry.canvasId);
    sessions.set(entry.canvasId, entry);
    if (previous && previous !== entry) {
      previous.disposed = true;
      await previous.harness.close(CTX).catch(() => {});
    }
    return entry;
  }

  async function open(canvasId, sessionId, { readOnly = false } = {}) {
    if (!isDurableSessionId(sessionId)) throw fail('session_not_found');
    const uuid = idPattern.exec(sessionId)[1];
    const dir = durableDirectory(canvasId);
    const manifestPath = path.join(dir, `${uuid}.json`);
    let rawManifest;
    try {
      rawManifest = fs.readFileSync(manifestPath, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') throw fail('session_not_found');
      if (error?.code === 'EISDIR') throw fail('corrupt_session_manifest');
      throw error;
    }
    let manifest;
    try {
      manifest = JSON.parse(rawManifest);
    } catch (error) {
      throw Object.assign(fail('corrupt_session_manifest'), { cause: error });
    }
    if (!manifest || typeof manifest !== 'object') throw fail('corrupt_session_manifest');
    if (manifest.canvasId !== canvasId || manifest.sessionId !== sessionId || manifest.version !== durableVersion) throw fail('durable_version_mismatch');
    const cwd = path.join(workspaceRoot, canvasKey(canvasId));
    if (!readOnly) fs.mkdirSync(cwd, { recursive: true });
    const entry = {
      kind: 'durable',
      canvasId,
      sessionId,
      readOnlyHandle: readOnly,
      identity: { prefix: sessionId, source: 'durable-session-id' },
      log: [],
      generation: { durable: true, aborted: false, intentEpoch: 0, modelEpoch: 0 },
      turn: newTurnAccumulator(),
      busy: false,
      compacting: false,
      persistence: 'restored',
      budgetDirectory: path.join(dir, `${uuid}.budget`),
      skillCatalog: {},
      waiters: 0,
      recovering: null,
      submittedRequest: null,
      submittingRequest: null,
    };
    if (!readOnly) fs.mkdirSync(entry.budgetDirectory, { recursive: true, mode: 0o700 });
    const registry = createRegistry();
    entry.generation.persistEffects = () => persistEffects(entry);
    entry.generation.permissionMode = 'full-access';
    const ensureRunTurnHandoff = readOnly
      ? null
      : createRunTurnHandoff({
          entry,
          lock,
          state,
          update,
          hydrate,
          openTurn: (...args) => getRunHandoffDeps().openTurn?.(...args),
          settleTurnWithConfirmation: (...args) => getRunHandoffDeps().settleTurnWithConfirmation?.(...args),
          onFollowUpStarted: (...args) => getRunHandoffDeps().onFollowUpStarted?.(...args),
        });
    const { tools, models } = await installDurableExtensions({
      entry,
      registry,
      canvasId,
      sessionId,
      buildTools,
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
      codemodeSandbox,
      dispatchDiagnostics,
      ensureRunTurnHandoff,
      opsRequest,
      precheckTool,
      enableImageFitting,
      maxInlineImageChars,
      nativePartStore,
      instructions,
      personalizationDataDir,
    });
    await waitForClosingHarness(canvasId, sessionId);
    openCount += 1;
    try {
      entry.harness = await Harness.open(await openNodeSqliteStorage(path.join(dir, `${uuid}.sqlite`)), {
        models,
        registry,
        readOnly,
        ...(telemetry ? { telemetry } : {}),
        settings: defaultHarnessSettings(sessionId),
      }, CTX);
      attachHarnessLifecycle(entry);
    } catch (error) {
      if (isCorruptSessionArtifactError(error)) {
        throw Object.assign(fail('corrupt_session_manifest'), { cause: error });
      }
      throw error;
    }
    try {
      const targetConvId = Number.isInteger(manifest.conversationId) && manifest.conversationId > 1 ? manifest.conversationId : 0;
      if (readOnly) {
        entry.root = await entry.harness.conversation(targetConvId || 1, CTX);
        const hostState = await state(entry);
        if (hostState && hostState.canvasId && (hostState.canvasId !== canvasId || hostState.sessionId !== sessionId || hostState.version !== durableVersion)) {
          throw fail('durable_version_mismatch');
        }
        if (hostState?.active) {
          hydrate(entry, hostState.active);
          entry.busy = false;
          entry.log.push(...(hostState.active.log || []));
        }
        return entry;
      }
      const configuredModel = await getModelRef(entry);
      const initialModel = configuredModel?.provider && configuredModel?.modelId
        ? configuredModel
        : { provider: configuredModel?.provider || 'beeftv', modelId: 'unconfigured' };
      const initialResolvedModel = configuredModel?.provider && configuredModel?.modelId
        ? (await getModels(entry)).getModel(configuredModel.provider, configuredModel.modelId)
        : null;
      const initialThinking = initialResolvedModel ? clampThinkingLevel(initialResolvedModel, thinkingLevel) : thinkingLevel;
      if (targetConvId > 1) {
        entry.root = await entry.harness.conversation(targetConvId, CTX);
        if (!entry.root) throw fail('corrupt_session_manifest');
      } else {
        entry.root = await entry.harness.root(CTX, {
          agent: { model: initialModel, tools, instructions, thinkingLevel: initialThinking, cwd },
          // 固定官方 provider 身份为 Durable 会话 ID，使缓存亲和性跨重启保持稳定。
          init: async (tx, id) => { (await tx.doc(ProviderDoc, id)).sessionId = sessionId; },
        });
      }
      let hostState = await state(entry);
      if (!hostState) {
        await update(entry, (doc) => { doc.canvasId = canvasId; doc.sessionId = sessionId; doc.affinityMinEntryId = 1; });
        hostState = await state(entry);
      } else if (typeof hostState.affinityMinEntryId !== 'number') {
        const latest = await entry.root.entries({ order: 'descending' }, 1, undefined, CTX);
        const affinityMinEntryId = (latest.items[0]?.id ?? 0) + 1;
        await update(entry, (doc) => { doc.affinityMinEntryId = affinityMinEntryId; });
        hostState = await state(entry);
      }
      if (hostState.canvasId !== canvasId || hostState.sessionId !== sessionId || hostState.version !== durableVersion) throw fail('durable_version_mismatch');
      hydrate(entry, hostState.active);
      entry.log.push(...(hostState.active?.log || []));
      return entry;
    } catch (error) {
      entry.disposed = true;
      await entry.harness.close(CTX).catch(() => {});
      throw error;
    }
  }

  async function withSession(canvasId, sessionId, fn, { readOnly = true } = {}) {
    const cached = sessions.get(canvasId);
    if (cached?.sessionId === sessionId && !cached.disposed) return fn(cached, true);
    const borrowKey = `${canvasId}\0${sessionId}`;
    const detached = detachedEntries.get(borrowKey);
    if (detached && !detached.disposed) {
      detached.borrowedCount = (detached.borrowedCount || 0) + 1;
      try {
        return await fn(detached, false);
      } finally {
        detached.borrowedCount = Math.max(0, (detached.borrowedCount || 1) - 1);
        if (
          detached.borrowedCount === 0 &&
          detached.pendingDetachedClose &&
          detachedEntries.get(borrowKey) === detached &&
          sessions.get(canvasId) !== detached &&
          !detached.detachedSignalDrain &&
          !detached.running &&
          !(detached.waiters > 0) &&
          !(detached.submissionWaiters?.size > 0)
        ) {
          detachedEntries.delete(borrowKey);
          detached.disposed = true;
          await detached.harness.close(CTX).catch(() => {});
        }
      }
    }
    if (!readOnly) {
      const entry = await open(canvasId, sessionId, { readOnly: false });
      try {
        return await fn(entry, false);
      } finally {
        entry.disposed = true;
        await entry.harness.close(CTX).catch(() => {});
      }
    }
    let lease = borrowed.get(borrowKey);
    if (!lease) {
      lease = {
        refs: 0,
        entryPromise: open(canvasId, sessionId, { readOnly: true }),
      };
      borrowed.set(borrowKey, lease);
    }
    lease.refs += 1;
    let entry;
    try {
      entry = await lease.entryPromise;
      lease.entry = entry;
      if (entry.disposed && borrowed.get(borrowKey) === lease) {
        borrowed.delete(borrowKey);
      }
    } catch (error) {
      lease.refs -= 1;
      if (lease.refs <= 0 && borrowed.get(borrowKey) === lease) borrowed.delete(borrowKey);
      throw error;
    }
    try {
      return await fn(entry, false);
    } finally {
      lease.refs -= 1;
      if (lease.refs <= 0) {
        if (borrowed.get(borrowKey) === lease) borrowed.delete(borrowKey);
        entry.disposed = true;
        await entry.harness.close(CTX).catch(() => {});
      }
    }
  }

  function handoffSessionId(canvasId, handoffSourceId) {
    const digest = crypto.createHash('sha256').update(JSON.stringify([canvasId, handoffSourceId])).digest('hex');
    return `durable:${digest.slice(0, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}-${digest.slice(16, 20)}-${digest.slice(20, 32)}`;
  }

  function hasSession(canvasId, sessionId) {
    if (!isDurableSessionId(sessionId)) return false;
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(durableDirectory(canvasId), `${idPattern.exec(sessionId)[1]}.json`), 'utf8'));
      return manifest.canvasId === canvasId && manifest.sessionId === sessionId && manifest.version === durableVersion;
    } catch { return false; }
  }

  async function prepareSession(canvasId, handoffSourceId = '') {
    const sessionId = handoffSourceId ? handoffSessionId(canvasId, handoffSourceId) : `durable:${crypto.randomUUID()}`;
    fs.mkdirSync(durableDirectory(canvasId), { recursive: true, mode: 0o700 });
    const file = path.join(durableDirectory(canvasId), `${idPattern.exec(sessionId)[1]}.json`);
    const created = !handoffSourceId || !fs.existsSync(file);
    if (created) {
      const temporary = `${file}.${crypto.randomUUID()}.tmp`;
      try {
        fs.writeFileSync(temporary, JSON.stringify({ sessionId, canvasId, handoffSourceId, version: durableVersion, createdAt: new Date().toISOString() }), { flag: 'wx', mode: 0o600 });
        fs.renameSync(temporary, file);
      } finally { fs.rmSync(temporary, { force: true }); }
    } else if (JSON.parse(fs.readFileSync(file, 'utf8')).handoffSourceId !== handoffSourceId) {
      throw fail('handoff_source_conflict');
    }
    const current = sessions.get(canvasId);
    if (current?.sessionId === sessionId) return current;
    const entry = await open(canvasId, sessionId);
    entry.persistence = created ? 'created' : 'restored';
    return entry;
  }

  async function sessionContextSnapshot(entry) {
    if (!entry?.root || !entry?.harness) return null;
    try {
      const [agent, view, usageState] = await Promise.all([
        entry.root.agent(CTX),
        entry.root.context(CTX),
        entry.harness.usage(CTX),
      ]);
      const estimated = estimateContextTokens(view?.messages || []);
      let contextWindow = 0;
      if (agent?.model && typeof getModels === 'function') {
        const models = await getModels(entry);
        const resolved = models?.getModel?.(agent.model.provider, agent.model.modelId);
        contextWindow = Number(resolved?.contextWindow) || 0;
      }
      let totalInput = 0;
      let totalOutput = 0;
      let cacheRead = 0;
      let cacheWrite = 0;
      for (const usage of Object.values(usageState?.models || {})) {
        totalInput += Number(usage?.input) || 0;
        totalOutput += Number(usage?.output) || 0;
        cacheRead += Number(usage?.cacheRead) || 0;
        cacheWrite += Number(usage?.cacheWrite) || 0;
      }
      const estimatedTokens = Math.max(0, Math.round(Number(estimated?.tokens) || 0));
      const percent = contextWindow > 0 ? Math.min(100, Math.round((estimatedTokens / contextWindow) * 100)) : null;
      return {
        thinkingLevel: agent?.thinkingLevel || thinkingLevel,
        contextUsage: {
          estimatedTokens,
          contextWindow,
          percent,
          totalInput,
          totalOutput,
          cacheRead,
          cacheWrite,
        },
      };
    } catch {
      return null;
    }
  }

  async function historyOf(entry, { includeContext = true } = {}) {
    const value = await state(entry);
    if (!value) return { sessionId: entry.sessionId, turns: [], active: null };
    const plan = publicPlan(value.plan);
    const meta = includeContext ? await sessionContextSnapshot(entry) : null;
    const active = publicDurableTurn(value.active, true);
    if (active) {
      const toolPreviews = collectTurnToolPreviews(value.active?.log);
      if (toolPreviews.length > 0) active.toolPreviews = toolPreviews;
    }
    if (active && entry?.root && entry?.harness) {
      const live = await entry.harness.snapshot(LiveDoc, entry.root.id, CTX).catch(() => null);
      const parkedTools = extractParkedToolsFromLive(live);
      if (parkedTools.length > 0) {
        active.parked = true;
        active.parkedTools = parkedTools;
        const pendingApprovals = parkedTools.filter((item) => item?.approval).map((item) => item.approval);
        if (pendingApprovals.length > 0) active.pendingApprovals = pendingApprovals;
        const projectedLifecycle = durableLifecycleState(null, { type: 'snapshot', docs: { 'pi.live': live } });
        if (projectedLifecycle) active.lifecycle = projectedLifecycle;
      }
    }
    return {
      sessionId: entry.sessionId,
      turns: pruneSessionTurnPreviews((value.turns || []).map((turn) => publicDurableTurn(turn))),
      active,
      ...(value.forkedFrom ? { forkedFrom: value.forkedFrom } : {}),
      ...(plan ? { plan } : {}),
      ...(meta ? {
        thinkingLevel: value.thinkingLevel || meta.thinkingLevel,
        contextUsage: meta.contextUsage,
      } : value.thinkingLevel ? { thinkingLevel: value.thinkingLevel } : {}),
    };
  }

  async function history(canvasId, sessionId, options) {
    return withSession(canvasId, sessionId, (entry) => historyOf(entry, options), { readOnly: true });
  }

  async function status(entry) {
    const value = await state(entry);
    const inspection = await entry.harness.inspect(CTX);
    return {
      sessionId: entry.sessionId,
      kind: 'durable',
      active: publicDurableTurn(value.active, true),
      plan: publicPlan(value.plan),
      inspection: {
        scheduling: inspection.scheduling,
        tasks: inspection.tasks.map((task) => ({ id: task.record.id, state: task.state.kind })),
        submissions: inspection.submissions.map((submission) => ({ id: submission.id, status: submission.status })),
      },
    };
  }

  async function listCanvasSessions(canvasId) {
    const dir = durableDirectory(canvasId);
    if (!fs.existsSync(dir)) return [];
    const out = [];
    for (const name of fs.readdirSync(dir).filter((file) => /^[a-f0-9-]{36}\.json$/.test(file))) {
      try {
        const expectedSessionId = `durable:${name.slice(0, -5)}`;
        const info = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
        if (!info || typeof info !== 'object' || info.sessionId !== expectedSessionId || info.canvasId !== canvasId || info.version !== durableVersion) {
          throw fail('corrupt_session_manifest');
        }
        const value = await history(canvasId, expectedSessionId, { includeContext: false });
        out.push({
          sessionId: info.sessionId,
          kind: 'durable',
          title: sessionTitle(value.turns),
          updatedAt: value.turns.at(-1)?.createdAt || info.createdAt || '',
          turnCount: value.turns.length,
          ...(info.forkedFrom ? { forkedFrom: info.forkedFrom } : {}),
        });
      } catch (error) {
        if (!isSkippableSessionError(error)) throw error;
        console.error(`agent-host: 跳过损坏的历史会话 ${name}: ${error?.reason || error?.message || error}`);
      }
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async function resolveForkEntryId(entry, turns, turnIndex) {
    const target = turns[turnIndex];
    const items = [];
    let cursor;
    do {
      const page = await entry.root.entries({ order: 'ascending' }, 256, cursor, CTX);
      items.push(...(page?.items || []));
      cursor = page?.next;
    } while (cursor !== undefined);
    if (items.length === 0) return null;
    const extendPastToolResults = (baseId) => {
      const idx = items.findIndex((item) => item.id === baseId);
      if (idx < 0) return baseId;
      let endId = baseId;
      for (let i = idx + 1; i < items.length; i += 1) {
        const next = items[i];
        const isToolResult = Array.isArray(next?.model) && next.model.length > 0 && next.model.every((m) => m?.role === 'toolResult');
        if (!isToolResult) break;
        endId = next.id;
      }
      return endId;
    };
    if (Number.isInteger(target?.lastEntryId) && target.lastEntryId > 0) {
      return extendPastToolResults(target.lastEntryId);
    }
    if (turnIndex === turns.length - 1) return items.at(-1).id;
    // Fallback for historical turns created before lastEntryId was recorded:
    // locate the (turnIndex + 1)-th user message boundary and take the entry right before it.
    let userStarts = 0;
    for (let i = 0; i < items.length; i++) {
      const isUser = items[i]?.kind === 'pi.user' || items[i]?.model?.some?.((m) => m.role === 'user');
      if (isUser) {
        userStarts += 1;
        if (userStarts === turnIndex + 2) {
          return extendPastToolResults(i > 0 ? items[i - 1].id : items[0].id);
        }
      }
    }
    return items.at(-1).id;
  }

  async function forkSession(canvasId, { sessionId, turnId }, { refreshCanvasBusy, isEntryBusy }) {
    if (await refreshCanvasBusy(canvasId)) throw fail('session_busy');
    return lock(canvasId, async () => {
      if (!isDurableSessionId(sessionId) || !hasSession(canvasId, sessionId)) throw fail('session_not_found');
      const current = sessions.get(canvasId);
      if (isEntryBusy(current)) throw fail('session_busy');

      const dir = durableDirectory(canvasId);
      const srcUuid = idPattern.exec(sessionId)[1];
      const srcManifestPath = path.join(dir, `${srcUuid}.json`);
      const srcManifest = JSON.parse(fs.readFileSync(srcManifestPath, 'utf8'));
      const srcConvId = Number.isInteger(srcManifest.conversationId) && srcManifest.conversationId > 1 ? srcManifest.conversationId : 1;

      const srcEntry = current?.sessionId === sessionId ? current : await open(canvasId, sessionId, { readOnly: true });
      let sourceDocCopy;
      let sourceAgent;
      let turnIndex = -1;
      let atEntryId = null;
      try {
        const doc = await state(srcEntry);
        if (!doc || !Array.isArray(doc.turns)) throw fail('turn_not_found');
        turnIndex = doc.turns.findIndex((t) => t.turnId === turnId);
        if (turnIndex < 0) throw fail('turn_not_found');
        atEntryId = await resolveForkEntryId(srcEntry, doc.turns, turnIndex);
        if (!Number.isInteger(atEntryId) || atEntryId <= 0) throw fail('fork_entry_not_found');
        sourceAgent = await srcEntry.root.agent(CTX);
        sourceDocCopy = JSON.parse(JSON.stringify(doc));
      } finally {
        if (srcEntry === current) {
          sessions.delete(canvasId);
          srcEntry.disposed = true;
          await srcEntry.harness.close(CTX).catch(() => {});
        } else {
          srcEntry.disposed = true;
          await srcEntry.harness.close(CTX).catch(() => {});
        }
      }

      const newUuid = crypto.randomUUID();
      const newSessionId = `durable:${newUuid}`;
      const createdAt = new Date().toISOString();
      const forkedFrom = {
        sessionId,
        turnId,
        turnIndex,
        sourceTitle: sessionTitle(sourceDocCopy.turns),
        createdAt,
      };
      const newManifestPath = path.join(dir, `${newUuid}.json`);
      const writeManifest = (payload) => {
        const tmp = `${newManifestPath}.${crypto.randomUUID()}.tmp`;
        try {
          fs.writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
          fs.renameSync(tmp, newManifestPath);
        } finally {
          fs.rmSync(tmp, { force: true });
        }
      };

      let dstEntry = null;
      try {
        fs.copyFileSync(path.join(dir, `${srcUuid}.sqlite`), path.join(dir, `${newUuid}.sqlite`));
        const srcWal = path.join(dir, `${srcUuid}.sqlite-wal`);
        if (fs.existsSync(srcWal)) fs.copyFileSync(srcWal, path.join(dir, `${newUuid}.sqlite-wal`));

        const cwd = path.join(workspaceRoot, canvasKey(canvasId));
        fs.mkdirSync(cwd, { recursive: true });
        const registry = createRegistry();
        dstEntry = {
          kind: 'durable',
          canvasId,
          sessionId: newSessionId,
          readOnlyHandle: false,
          identity: { prefix: newSessionId, source: 'durable-session-id' },
          log: [],
          generation: { durable: true, aborted: false, intentEpoch: 0, modelEpoch: 0, permissionMode: 'full-access' },
          turn: newTurnAccumulator(),
          busy: false,
          compacting: false,
          persistence: 'created',
          budgetDirectory: path.join(dir, `${newUuid}.budget`),
          skillCatalog: {},
          waiters: 0,
          recovering: null,
          submittedRequest: null,
          submittingRequest: null,
        };
        fs.mkdirSync(dstEntry.budgetDirectory, { recursive: true, mode: 0o700 });
        dstEntry.generation.persistEffects = () => persistEffects(dstEntry);
        const ensureRunTurnHandoff = createRunTurnHandoff({
          entry: dstEntry,
          lock,
          state,
          update,
          hydrate,
          openTurn: (...args) => getRunHandoffDeps().openTurn?.(...args),
          settleTurnWithConfirmation: (...args) => getRunHandoffDeps().settleTurnWithConfirmation?.(...args),
          onFollowUpStarted: (...args) => getRunHandoffDeps().onFollowUpStarted?.(...args),
        });
        const { tools, models } = await installDurableExtensions({
          entry: dstEntry,
          registry,
          canvasId,
          sessionId: newSessionId,
          buildTools,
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
          codemodeSandbox,
          dispatchDiagnostics,
          ensureRunTurnHandoff,
          opsRequest,
          precheckTool,
          enableImageFitting,
          maxInlineImageChars,
          nativePartStore,
          instructions,
          personalizationDataDir,
        });
        openCount += 1;
        dstEntry.harness = await Harness.open(await openNodeSqliteStorage(path.join(dir, `${newUuid}.sqlite`)), {
          models,
          registry,
          readOnly: false,
          ...(telemetry ? { telemetry } : {}),
          settings: defaultHarnessSettings(newSessionId),
        }, CTX);
        attachHarnessLifecycle(dstEntry);
        const parentConv = await dstEntry.harness.conversation(srcConvId, CTX);
        if (!parentConv) throw fail('corrupt_session_manifest');
        const configuredModel = await getModelRef(dstEntry);
        const modelRef = sourceAgent?.model?.provider && sourceAgent?.model?.modelId
          ? sourceAgent.model
          : configuredModel?.provider && configuredModel?.modelId
            ? configuredModel
            : { provider: configuredModel?.provider || 'beeftv', modelId: 'unconfigured' };
        const forkedConv = await parentConv.fork(atEntryId, {
          ownership: { kind: 'ownerless' },
          agent: {
            model: modelRef,
            tools,
            instructions,
            thinkingLevel: sourceDocCopy.thinkingLevel || sourceAgent?.thinkingLevel || thinkingLevel,
            cwd,
          },
          init: async (tx, id) => { (await tx.doc(ProviderDoc, id)).sessionId = newSessionId; },
        }, CTX);
        dstEntry.root = forkedConv;
        const keptTurns = (sourceDocCopy.turns || []).slice(0, turnIndex + 1).map((turn) => ({
          ...turn,
          sessionId: newSessionId,
          // 继承自父会话的旧提议仍绑定父会话的后端 AssistantTurn，分叉后统一标记为失效，避免跨分支误记费用或延续任务。
          ...(Array.isArray(turn.proposals) && turn.proposals.length ? { proposalsInvalidated: true } : {}),
        }));
        const keptTurnIds = new Set(keptTurns.map((turn) => turn.turnId));
        const restoredPlan = keptTurns.at(-1)?.plan ? JSON.parse(JSON.stringify(keptTurns.at(-1).plan)) : emptyPlan();
        const latestForked = await forkedConv.entries({ order: 'descending' }, 1, undefined, CTX);
        const affinityMinEntryId = (latestForked.items[0]?.id ?? atEntryId) + 1;
        await update(dstEntry, (doc) => {
          doc.canvasId = canvasId;
          doc.sessionId = newSessionId;
          doc.conversationId = forkedConv.id;
          doc.active = null;
          doc.stopRequests = [];
          doc.turns = keptTurns;
          doc.plan = restoredPlan;
          doc.loadedSkills = (doc.loadedSkills || []).filter((item) => keptTurnIds.has(item?.turnId));
          doc.pendingSkillRollback = null;
          doc.lastStudioSnapshot = null;
          doc.lastStudioSnapshotRevision = null;
          doc.studioDigestText = '';
          doc.forkedFrom = forkedFrom;
          doc.affinityMinEntryId = affinityMinEntryId;
        });
        writeManifest({
          sessionId: newSessionId,
          canvasId,
          version: durableVersion,
          createdAt,
          conversationId: forkedConv.id,
          forkedFrom,
        });
        await install(dstEntry);
        try { nativePartStore?.copySessionRefs?.(canvasId, sessionId, newSessionId); } catch { /* non-fatal ref copy */ }
        return {
          sessionId: newSessionId,
          conversationId: forkedConv.id,
          forkedFrom,
          turnCount: keptTurns.length,
        };
      } catch (error) {
        if (dstEntry?.harness) {
          dstEntry.disposed = true;
          await dstEntry.harness.close(CTX).catch(() => {});
        }
        for (const suffix of ['.json', '.sqlite', '.sqlite-wal', '.sqlite-shm', '.budget']) {
          fs.rmSync(path.join(dir, `${newUuid}${suffix}`), { recursive: true, force: true });
        }
        throw error;
      }
    });
  }

  async function deleteSession(canvasId, sessionId, { refreshCanvasBusy, isEntryBusy, readSafeCurrentPointer }) {
    if (await refreshCanvasBusy(canvasId)) throw fail('session_busy');
    return lock(canvasId, async () => {
      if (!isDurableSessionId(sessionId) || !hasSession(canvasId, sessionId)) throw fail('session_not_found');
      const current = sessions.get(canvasId);
      if (isEntryBusy(current)) throw fail('session_busy');
      const detachedKey = `${canvasId}\0${sessionId}`;
      const detached = detachedEntries.get(detachedKey);
      if (detached) {
        if (isEntryBusy(detached) || detached.detachedSignalDrain || (detached.borrowedCount || 0) > 0) {
          throw fail('session_busy');
        }
        detachedEntries.delete(detachedKey);
        detached.disposed = true;
        await detached.harness.close(CTX).catch(() => {});
      }
      const uuid = idPattern.exec(sessionId)[1];
      const dir = durableDirectory(canvasId);
      if (current?.sessionId === sessionId) {
        sessions.delete(canvasId);
        current.disposed = true;
        await current.harness.close(CTX).catch(() => {});
      }
      await waitForClosingHarness(canvasId, sessionId);
      for (const suffix of ['.json', '.sqlite', '.sqlite-wal', '.sqlite-shm', '.budget']) {
        fs.rmSync(path.join(dir, `${uuid}${suffix}`), { recursive: true, force: true });
      }
      try {
        nativePartStore?.releaseSession?.(canvasId, sessionId);
        nativePartStore?.pruneUnreferenced?.({ isSessionAlive: (cId, sId) => hasSession(cId, sId) });
      } catch { /* non-fatal part cleanup */ }
      const wasCurrent = current?.sessionId === sessionId || readSafeCurrentPointer(canvasId) === sessionId;
      if (wasCurrent) {
        const remaining = await listCanvasSessions(canvasId);
        if (remaining.length > 0) {
          const next = await open(canvasId, remaining[0].sessionId);
          await install(next);
        } else {
          fs.rmSync(currentPath(canvasId), { force: true });
        }
      }
      return { deleted: true, sessionId };
    });
  }

  async function recordEvent(canvasId, { sessionId = '', requestId = crypto.randomUUID(), kind = 'event', message = '', data = {} } = {}, { ensureSession, readSafeCurrentPointer }) {
    const cleanCanvasId = String(canvasId || '').trim();
    const cleanKind = String(kind || 'event').trim();
    const cleanMessage = String(message || '').trim();
    const requestedSessionId = String(sessionId || '').trim();
    if (!cleanCanvasId || !cleanKind || !cleanMessage) throw fail('invalid_request');
    const currentSessionId = sessions.get(cleanCanvasId)?.sessionId || readSafeCurrentPointer(cleanCanvasId) || '';
    const writeEventEntry = (entry) => entry.root.submit({
      type: 'write',
      requestId: `event:${requestId}`,
      entry: {
        kind: `beeftv.${cleanKind}`,
        data,
        model: [{
          role: 'user',
          content: [{ type: 'text', text: `<canvas_event kind="${cleanKind}">\n${cleanMessage}\n</canvas_event>` }],
          timestamp: Date.now(),
        }],
      },
    }, CTX);
    if (requestedSessionId && isDurableSessionId(requestedSessionId) && requestedSessionId !== currentSessionId) {
      return lock(cleanCanvasId, async () => withSession(cleanCanvasId, requestedSessionId, async (entry) => {
        const submission = await writeEventEntry(entry);
        return { accepted: true, sessionId: entry.sessionId, submissionId: submission.id, requestId: `event:${requestId}` };
      }, { readOnly: false }));
    }
    const entry = await ensureSession(cleanCanvasId, requestedSessionId, { handoffLegacy: !requestedSessionId });
    return lock(cleanCanvasId, async () => {
      const submission = await writeEventEntry(entry);
      return { accepted: true, sessionId: entry.sessionId, submissionId: submission.id, requestId: `event:${requestId}` };
    });
  }

  return {
    currentPath,
    publish,
    install,
    open,
    withSession,
    waitForClosingHarness,
    hasBorrowedSession,
    getOpenCount: () => openCount,
    handoffSessionId,
    hasSession,
    prepareSession,
    sessionContextSnapshot,
    historyOf,
    history,
    status,
    listCanvasSessions,
    forkSession,
    deleteSession,
    recordEvent,
  };
}
