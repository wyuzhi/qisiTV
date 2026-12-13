// Pi Durable 便携会话导出与导入：
// 严格基于 @earendil-works/pi-durable 原生 API（Conversation.context / Harness.open /
// Tx.appendEntry / beeftv.host），剥离内联 base64 图片与本机临时媒体引用，
// 输出轻量 JSON 快照供跨设备云同步，并在目标设备原生还原为独立 Durable SQLite 会话。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import {
  AssistantEntry,
  Harness,
  ProviderDoc,
  ToolResultEntry,
  UserEntry,
  createRegistry,
} from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { canvasKey } from './session-owner.mjs';
import { sessionTitle } from './canvas-turn.mjs';
import { emptyPlan, publicPlan } from './plan.mjs';
import { SYSTEM_PROMPT } from './system-prompt.mjs';
import { publicDurableTurn } from './durable-turn-projection.mjs';
import { redactSensitiveToolArgs } from './durable-approval.mjs';
import {
  MEDIA_PART_MARKER,
  MEDIA_REFERENCE_MARKER,
  formatDegradedMediaPlaceholder,
} from './media-content.mjs';

const CTX = BACKGROUND_CONTEXT;
const ID_PATTERN = /^durable:([a-f0-9-]{36})$/;
export const PORTABLE_SESSION_SCHEMA_VERSION = 1;
export const MAX_EXPORTED_SESSIONS_PER_CANVAS = 10;
export const MAX_SESSION_PAYLOAD_BYTES = 920 * 1024; // comfortably under server's 1 MiB ceiling
const MAX_SINGLE_TEXT_PART_CHARS = 24_000;
const MAX_TOOL_ARG_STRING_CHARS = 16_000;
const MAX_TOOL_ARG_DEPTH = 6;
const MAX_TOOL_ARG_ARRAY_ITEMS = 64;

function canonicalizeValue(value) {
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      const next = value[key];
      if (next !== undefined) out[key] = canonicalizeValue(next);
    }
    return out;
  }
  return value;
}

export function computePortableSessionHash(payload) {
  const canonical = JSON.stringify(canonicalizeValue(payload));
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

function truncatePartText(text, maxChars = MAX_SINGLE_TEXT_PART_CHARS) {
  const str = String(text ?? '');
  if (str.length <= maxChars) return str;
  const omitted = str.length - maxChars;
  return `${str.slice(0, maxChars)}\n...[跨设备同步已截断过长片段，省略 ${omitted} 字符]`;
}

function degradeMarkedMediaText(text) {
  for (const marker of [MEDIA_REFERENCE_MARKER, MEDIA_PART_MARKER]) {
    if (!text.startsWith(marker)) continue;
    let parsed = null;
    try {
      parsed = JSON.parse(text.slice(marker.length));
    } catch {
      parsed = null;
    }
    return formatDegradedMediaPlaceholder(
      parsed || { mimeType: 'application/octet-stream' },
      'missing',
      '跨设备同步已省略本机临时媒体片段；如需复查请重新调用 media_inspect。',
    );
  }
  return null;
}

const EMBEDDED_DATA_URL_PATTERN = /data:[^;,\s]+;base64,[A-Za-z0-9+/=]{16,}/gi;
const BEARER_TOKEN_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;

function scrubSensitiveStringValue(value, maxChars = MAX_TOOL_ARG_STRING_CHARS) {
  const str = String(value ?? '');
  const scrubbed = str
    .replace(EMBEDDED_DATA_URL_PATTERN, '[跨设备同步已省略内联 base64 数据]')
    .replace(BEARER_TOKEN_PATTERN, 'Bearer [REDACTED]');
  return truncatePartText(scrubbed, maxChars);
}

function truncateToolArgValue(value, depth = 0) {
  if (depth > MAX_TOOL_ARG_DEPTH) return '[truncated]';
  if (typeof value === 'string') {
    const degraded = degradeMarkedMediaText(value);
    if (degraded !== null) return degraded;
    return scrubSensitiveStringValue(value);
  }
  if (Array.isArray(value)) {
    return value.slice(0, MAX_TOOL_ARG_ARRAY_ITEMS).map((item) => truncateToolArgValue(item, depth + 1));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) out[k] = truncateToolArgValue(v, depth + 1);
    }
    return out;
  }
  return value;
}

function sanitizeToolArguments(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return {};
  return truncateToolArgValue(redactSensitiveToolArgs(args));
}

function normalizeSyncedPlan(rawPlan) {
  if (!rawPlan || typeof rawPlan !== 'object') return null;
  return publicPlan(rawPlan);
}

function sanitizeContentPart(part) {
  if (!part || typeof part !== 'object') return null;
  if (part.type === 'image') {
    return {
      type: 'text',
      text: formatDegradedMediaPlaceholder(
        { mimeType: typeof part.mimeType === 'string' && part.mimeType ? part.mimeType : 'image/png' },
        'missing',
        '跨设备同步已省略历史图片像素；如需查看请重新调用 media_inspect。',
      ),
    };
  }
  if (part.type === 'text') {
    const raw = typeof part.text === 'string' ? part.text : '';
    const degraded = degradeMarkedMediaText(raw);
    if (degraded !== null) return { type: 'text', text: degraded };
    return { type: 'text', text: scrubSensitiveStringValue(raw, MAX_SINGLE_TEXT_PART_CHARS) };
  }
  if (part.type === 'thinking') {
    const thinking = typeof part.thinking === 'string' ? truncatePartText(part.thinking, 12_000) : '';
    return thinking ? { type: 'thinking', thinking } : null;
  }
  if (part.type === 'toolCall') {
    return {
      type: 'toolCall',
      id: String(part.id || ''),
      name: String(part.name || ''),
      arguments: sanitizeToolArguments(part.arguments),
    };
  }
  // Strict allowlist: degrade ALL unknown/native parts (e.g. image_url, audio, file, document)
  // to a lightweight text placeholder so inline data URLs, base64, or native refs never leak.
  const guessedMime = typeof part.mimeType === 'string' && part.mimeType
    ? part.mimeType
    : part.type === 'image_url'
      ? 'image/png'
      : 'application/octet-stream';
  return {
    type: 'text',
    text: formatDegradedMediaPlaceholder(
      { mimeType: guessedMime },
      'missing',
      '跨设备同步已省略历史非文本媒体片段；如需复查请重新读取画布或素材。',
    ),
  };
}

export function sanitizeSyncedMessage(msg) {
  if (!msg || typeof msg !== 'object') return null;
  const role = String(msg.role || '').trim();
  if (role !== 'user' && role !== 'assistant' && role !== 'toolResult') return null;
  const timestamp = Number.isFinite(msg.timestamp) ? msg.timestamp : Date.now();
  const sanitizeContent = (content) => {
    if (typeof content === 'string') {
      const degraded = degradeMarkedMediaText(content);
      return degraded !== null ? degraded : scrubSensitiveStringValue(content, MAX_SINGLE_TEXT_PART_CHARS);
    }
    if (!Array.isArray(content)) return [];
    const parts = [];
    for (const part of content) {
      const cleaned = sanitizeContentPart(part);
      if (cleaned) parts.push(cleaned);
    }
    return parts;
  };

  if (role === 'user') {
    return {
      role: 'user',
      content: sanitizeContent(msg.content),
      timestamp,
    };
  }
  if (role === 'assistant') {
    const content = Array.isArray(msg.content) ? sanitizeContent(msg.content) : [];
    return {
      role: 'assistant',
      content,
      api: typeof msg.api === 'string' ? msg.api : 'openai-completions',
      provider: typeof msg.provider === 'string' ? msg.provider : 'beeftv',
      model: typeof msg.model === 'string' ? msg.model : 'synced',
      usage: msg.usage && typeof msg.usage === 'object'
        ? msg.usage
        : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: typeof msg.stopReason === 'string' ? msg.stopReason : 'stop',
      timestamp,
    };
  }
  // toolResult
  return {
    role: 'toolResult',
    toolCallId: String(msg.toolCallId || ''),
    toolName: String(msg.toolName || ''),
    content: Array.isArray(msg.content) ? sanitizeContent(msg.content) : [],
    isError: Boolean(msg.isError),
    timestamp,
  };
}

export function sanitizeSyncedTurns(turns, sessionId) {
  if (!Array.isArray(turns)) return [];
  const out = [];
  for (const raw of turns) {
    if (!raw || typeof raw !== 'object') continue;
    const projected = publicDurableTurn(raw);
    if (!projected || typeof projected !== 'object') continue;
    const sanitizedToolCalls = Array.isArray(projected.toolCalls)
      ? projected.toolCalls
          .filter((tc) => tc && typeof tc === 'object')
          .map((tc) => {
            const rest = { ...tc };
            delete rest.previewImages;
            if ('args' in rest) {
              rest.args = sanitizeToolArguments(rest.args);
            }
            return rest;
          })
      : [];
    const hasProposals =
      (Array.isArray(projected.proposals) && projected.proposals.length > 0) ||
      (Array.isArray(projected.scriptProposals) && projected.scriptProposals.length > 0);
    out.push({
      ...projected,
      toolCalls: sanitizedToolCalls,
      sessionId,
      // 跨设备同步后旧机器上的本地 AssistantTurn 撤销凭证与脚本确认单不存在，统一标为失效防误操作。
      ...(hasProposals ? { proposalsInvalidated: true } : {}),
    });
  }
  return out;
}

function dropOldestContextMessagesSafely(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return [];
  if (messages.length <= 1) return [];
  const drop = Math.max(1, Math.floor(messages.length / 4));
  const tail = messages.slice(drop);
  const nextUserIdx = tail.findIndex((m) => m?.role === 'user');
  if (nextUserIdx >= 0) {
    return tail.slice(nextUserIdx);
  }
  // Single long user turn followed by many assistant(toolCall)/toolResult pairs:
  // preserve the anchor user message and drop oldest assistant/toolResult pairs after it.
  if (messages[0]?.role === 'user' && messages.length > 2) {
    const afterUser = messages.slice(1);
    const pairDrop = Math.max(1, Math.floor(afterUser.length / 4));
    const trimmedAfter = afterUser.slice(pairDrop);
    const nextAssistantIdx = trimmedAfter.findIndex((m) => m?.role === 'assistant');
    if (nextAssistantIdx >= 0) {
      return [messages[0], ...trimmedAfter.slice(nextAssistantIdx)];
    }
    return [messages[0]];
  }
  return [];
}

function fitPayloadWithinLimit(payload, maxBytes = MAX_SESSION_PAYLOAD_BYTES) {
  let current = {
    ...payload,
    turns: [...(payload.turns || [])],
    contextMessages: [...(payload.contextMessages || [])],
  };
  if (current.contextMessages.length > 0 && current.contextMessages[0]?.role !== 'user') {
    const firstUser = current.contextMessages.findIndex((m) => m?.role === 'user');
    current.contextMessages = firstUser >= 0 ? current.contextMessages.slice(firstUser) : [];
  }
  let encoded = JSON.stringify(current);
  while (Buffer.byteLength(encoded, 'utf8') > maxBytes) {
    if (current.contextMessages.length > 0) {
      current.contextMessages = dropOldestContextMessagesSafely(current.contextMessages);
    } else if (current.turns.length > 1) {
      const drop = Math.max(1, Math.floor(current.turns.length / 4));
      current.turns = current.turns.slice(drop);
    } else {
      break;
    }
    encoded = JSON.stringify(current);
  }
  if (current.contextMessages.length > 0 && current.contextMessages[0]?.role !== 'user') {
    current.contextMessages = [];
    encoded = JSON.stringify(current);
  }
  if (Buffer.byteLength(encoded, 'utf8') > maxBytes) {
    return null;
  }
  return current;
}

function normalizePortableSessionPayload({ canvasId, sessionId, source, contextMessages, defaultThinkingLevel }) {
  const sanitizedTurns = sanitizeSyncedTurns(source?.turns || [], sessionId);
  const sanitizedMessages = (Array.isArray(contextMessages) ? contextMessages : [])
    .map(sanitizeSyncedMessage)
    .filter(Boolean);
  const plan = normalizeSyncedPlan(source?.plan);
  const loadedSkills = Array.isArray(source?.loadedSkills)
    ? source.loadedSkills.filter((item) => item && typeof item === 'object').slice(-32)
    : [];
  const rawPayload = {
    schemaVersion: PORTABLE_SESSION_SCHEMA_VERSION,
    sessionId,
    canvasId,
    title: sessionTitle(sanitizedTurns),
    thinkingLevel: typeof source?.thinkingLevel === 'string' && source.thinkingLevel
      ? source.thinkingLevel
      : defaultThinkingLevel,
    turns: sanitizedTurns,
    plan,
    loadedSkills,
    ...(source?.forkedFrom ? { forkedFrom: source.forkedFrom } : {}),
    contextMessages: sanitizedMessages,
  };
  const fitted = fitPayloadWithinLimit(rawPayload);
  if (!fitted) return null;
  // Recompute title from the final retained turns so trimmed sessions yield identical
  // canonical hashes across export and import roundtrips.
  fitted.title = sessionTitle(fitted.turns);
  return {
    title: fitted.title,
    turnCount: fitted.turns.length,
    contentHash: computePortableSessionHash(fitted),
    payload: fitted,
  };
}

function buildPortablePayloadFromEntry({ canvasId, sessionId, hostDoc, contextMessages, defaultThinkingLevel }) {
  return normalizePortableSessionPayload({
    canvasId,
    sessionId,
    source: hostDoc,
    contextMessages,
    defaultThinkingLevel,
  });
}

function entryTokenForMessage(msg) {
  if (msg?.role === 'user') return UserEntry;
  if (msg?.role === 'assistant') return AssistantEntry;
  if (msg?.role === 'toolResult') return ToolResultEntry;
  return null;
}

export function swapStagedSessionFiles({
  tempSqlitePath,
  finalSqlitePath,
  tempManifestPath,
  manifestPath,
  fsOps = fs,
}) {
  const backupSuffix = `.bak-${crypto.randomUUID().slice(0, 8)}`;
  const movedBackups = [];
  const liveTargets = [
    finalSqlitePath,
    `${finalSqlitePath}-wal`,
    `${finalSqlitePath}-shm`,
    manifestPath,
  ];
  let placedSqlite = false;
  let placedManifest = false;
  try {
    for (const livePath of liveTargets) {
      if (fsOps.existsSync(livePath)) {
        const bakPath = `${livePath}${backupSuffix}`;
        fsOps.renameSync(livePath, bakPath);
        movedBackups.push([bakPath, livePath]);
      }
    }
    fsOps.renameSync(tempSqlitePath, finalSqlitePath);
    placedSqlite = true;
    fsOps.renameSync(tempManifestPath, manifestPath);
    placedManifest = true;
  } catch (swapErr) {
    // Only remove newly placed staged files; never touch originals that were never moved.
    if (placedManifest) fsOps.rmSync(manifestPath, { force: true });
    if (placedSqlite) fsOps.rmSync(finalSqlitePath, { force: true });
    for (let i = movedBackups.length - 1; i >= 0; i--) {
      const [bakPath, livePath] = movedBackups[i];
      try {
        if (fsOps.existsSync(bakPath)) fsOps.renameSync(bakPath, livePath);
      } catch { /* preserve remaining backups */ }
    }
    throw swapErr;
  }
  for (const [bakPath] of movedBackups) {
    fsOps.rmSync(bakPath, { force: true });
  }
}

export function createDurableSessionSync({
  durableVersion,
  sessionRoot,
  workspaceRoot,
  STATE,
  sessions,
  detachedEntries,
  lock,
  isEntryBusy,
  listCanvasSessions,
  resolveCurrentSession,
  hasSession,
  withSession,
  waitForClosingHarness = async () => {},
  hasBorrowedSession = () => false,
  state,
  thinkingLevel,
  instructions = SYSTEM_PROMPT,
  isDurableSessionId,
  readSafeCurrentPointer,
}) {
  const directory = (canvasId) => path.join(sessionRoot, canvasKey(canvasId));
  const durableDirectory = (canvasId) => path.join(directory(canvasId), 'durable');
  const currentPath = (canvasId) => path.join(directory(canvasId), 'current.json');

  function writeCurrentPointer(canvasId, sessionId) {
    fs.mkdirSync(directory(canvasId), { recursive: true, mode: 0o700 });
    const temporary = `${currentPath(canvasId)}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(
        temporary,
        JSON.stringify({ sessionId, kind: 'durable', version: durableVersion }),
        { mode: 0o600 },
      );
      fs.renameSync(temporary, currentPath(canvasId));
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }

  function isSessionCurrentlyBusy(canvasId, sessionId) {
    const mounted = sessions.get(canvasId);
    if (mounted?.sessionId === sessionId && isEntryBusy(mounted)) return true;
    const detached = detachedEntries.get(`${canvasId}\0${sessionId}`);
    if (detached && (isEntryBusy(detached) || detached.detachedSignalDrain || (detached.borrowedCount || 0) > 0)) return true;
    if (hasBorrowedSession(canvasId, sessionId)) return true;
    return false;
  }

  async function closeIdleLocalHandles(canvasId, sessionId) {
    if (hasBorrowedSession(canvasId, sessionId)) return false;
    const mounted = sessions.get(canvasId);
    if (mounted?.sessionId === sessionId) {
      if (isEntryBusy(mounted)) return false;
      try {
        await mounted.harness.close(CTX);
      } catch {
        return false;
      }
      mounted.disposed = true;
      if (sessions.get(canvasId) === mounted) sessions.delete(canvasId);
    }
    const key = `${canvasId}\0${sessionId}`;
    const detached = detachedEntries.get(key);
    if (detached) {
      if (isEntryBusy(detached) || detached.detachedSignalDrain || (detached.borrowedCount || 0) > 0) return false;
      try {
        await detached.harness.close(CTX);
      } catch {
        return false;
      }
      detached.disposed = true;
      if (detachedEntries.get(key) === detached) detachedEntries.delete(key);
    }
    await waitForClosingHarness(canvasId, sessionId);
    if (hasBorrowedSession(canvasId, sessionId)) return false;
    return true;
  }

  async function inspectLocalSessionForSync(canvasId, sessionId) {
    return withSession(canvasId, sessionId, async (entry) => {
      const hostDoc = await state(entry);
      if (hostDoc?.active) return { busy: true };
      const ctxView = entry.root ? await entry.root.context(CTX) : { messages: [] };
      const built = buildPortablePayloadFromEntry({
        canvasId,
        sessionId,
        hostDoc,
        contextMessages: ctxView?.messages || [],
        defaultThinkingLevel: thinkingLevel,
      });
      if (!built) return { skippedOversize: true };
      return { busy: false, ...built };
    }, { readOnly: true });
  }

  async function exportCanvasSessions(canvasId, { limit = MAX_EXPORTED_SESSIONS_PER_CANVAS } = {}) {
    const cleanCanvasId = String(canvasId || '').trim();
    if (!cleanCanvasId) throw Object.assign(new Error('invalid_request'), { status: 400, reason: 'invalid_request' });
    const safeLimit = Math.max(1, Math.min(MAX_EXPORTED_SESSIONS_PER_CANVAS, Math.floor(Number(limit) || MAX_EXPORTED_SESSIONS_PER_CANVAS)));
    const allDurable = (await listCanvasSessions(cleanCanvasId))
      .filter((item) => isDurableSessionId(item.sessionId));
    const resolvedCurrent = await resolveCurrentSession(cleanCanvasId, {
      persist: false,
      activateDurable: false,
      preloadedList: allDurable,
    });
    const currentSessionId = isDurableSessionId(resolvedCurrent?.sessionId) ? resolvedCurrent.sessionId : '';
    let listed = allDurable.slice(0, safeLimit);
    if (currentSessionId && !listed.some((item) => item.sessionId === currentSessionId)) {
      const currentItem = allDurable.find((item) => item.sessionId === currentSessionId);
      if (currentItem) {
        listed = [currentItem, ...listed.slice(0, Math.max(0, safeLimit - 1))];
      }
    }

    const exported = [];
    let skippedBusy = 0;
    for (const item of listed) {
      if (isSessionCurrentlyBusy(cleanCanvasId, item.sessionId)) {
        skippedBusy += 1;
        continue;
      }
      try {
        const snap = await inspectLocalSessionForSync(cleanCanvasId, item.sessionId);
        if (snap.busy) {
          skippedBusy += 1;
          continue;
        }
        if (snap.skippedOversize || !snap.payload) continue;
        // Skip completely empty sessions with 0 turns and 0 context messages.
        if (snap.turnCount === 0 && (snap.payload.contextMessages?.length || 0) === 0) continue;
        exported.push({
          sessionId: item.sessionId,
          isCurrent: item.sessionId === currentSessionId,
          title: snap.title || item.title || '',
          turnCount: snap.turnCount,
          contentHash: snap.contentHash,
          updatedAt: item.updatedAt || new Date().toISOString(),
          payload: snap.payload,
        });
      } catch {
        // Skip corrupt/unreadable session artifacts without failing canvas push.
      }
    }
    return {
      canvasId: cleanCanvasId,
      currentSessionId,
      sessions: exported,
      skippedBusy,
    };
  }

  async function writePortableSessionToDisk(canvasId, sessionId, payload) {
    const match = ID_PATTERN.exec(sessionId);
    if (!match) throw new Error('invalid_session_id');
    const uuid = match[1];
    const dir = durableDirectory(canvasId);
    const cwd = path.join(workspaceRoot, canvasKey(canvasId));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(path.join(dir, `${uuid}.budget`), { recursive: true, mode: 0o700 });

    const tempPrefix = `${uuid}.import-${crypto.randomUUID().slice(0, 8)}`;
    const tempSqlitePath = path.join(dir, `${tempPrefix}.sqlite`);
    const finalSqlitePath = path.join(dir, `${uuid}.sqlite`);
    const manifestPath = path.join(dir, `${uuid}.json`);
    const tempManifestPath = `${manifestPath}.${crypto.randomUUID()}.tmp`;

    const sanitizedTurns = sanitizeSyncedTurns(payload.turns || [], sessionId);
    const sanitizedMessages = (Array.isArray(payload.contextMessages) ? payload.contextMessages : [])
      .map(sanitizeSyncedMessage)
      .filter(Boolean);
    const restoredPlan = normalizeSyncedPlan(payload.plan) || emptyPlan();
    const restoredSkills = Array.isArray(payload.loadedSkills)
      ? payload.loadedSkills.filter((item) => item && typeof item === 'object').slice(-32)
      : [];
    const restoredThinking = typeof payload.thinkingLevel === 'string' && payload.thinkingLevel
      ? payload.thinkingLevel
      : thinkingLevel;

    let harness = null;
    try {
      const registry = createRegistry();
      harness = await Harness.open(await openNodeSqliteStorage(tempSqlitePath), {
        models: createModels(),
        registry,
        readOnly: false,
      }, CTX);
      const rootConv = await harness.root(CTX, {
        agent: {
          model: { provider: 'beeftv', modelId: 'unconfigured' },
          // Leave `tools` omitted (undefined) so Pi Durable enables all registered host tools on reopen.
          instructions,
          thinkingLevel: restoredThinking,
          cwd,
        },
        init: async (tx, convId) => {
          (await tx.doc(ProviderDoc, convId)).sessionId = sessionId;
          for (const msg of sanitizedMessages) {
            const token = entryTokenForMessage(msg);
            if (token) {
              await tx.appendEntry(token, convId, { model: [msg] });
            }
          }
        },
      });
      const latest = await rootConv.entries({ order: 'descending' }, 1, undefined, CTX);
      const affinityMinEntryId = (latest.items[0]?.id ?? 0) + 1;
      await harness.commit(async (tx) => {
        const doc = await tx.doc(STATE);
        doc.version = durableVersion;
        doc.canvasId = canvasId;
        doc.sessionId = sessionId;
        doc.conversationId = rootConv.id;
        doc.active = null;
        doc.stopRequests = [];
        doc.turns = sanitizedTurns;
        doc.plan = restoredPlan;
        doc.loadedSkills = restoredSkills;
        doc.thinkingLevel = restoredThinking;
        doc.pendingSkillRollback = null;
        doc.lastStudioSnapshot = null;
        doc.lastStudioSnapshotRevision = null;
        doc.studioDigestText = '';
        if (payload.forkedFrom) doc.forkedFrom = payload.forkedFrom;
        doc.affinityMinEntryId = affinityMinEntryId;
      }, CTX);
      await harness.close(CTX);
      harness = null;

      // Stage manifest temp file BEFORE touching any live session files.
      fs.writeFileSync(
        tempManifestPath,
        JSON.stringify({
          sessionId,
          canvasId,
          version: durableVersion,
          createdAt: new Date().toISOString(),
          conversationId: rootConv.id,
          ...(payload.forkedFrom ? { forkedFrom: payload.forkedFrom } : {}),
        }),
        { mode: 0o600 },
      );
      for (const suffix of ['-wal', '-shm']) {
        fs.rmSync(`${tempSqlitePath}${suffix}`, { force: true });
      }

      await waitForClosingHarness(canvasId, sessionId);
      swapStagedSessionFiles({
        tempSqlitePath,
        finalSqlitePath,
        tempManifestPath,
        manifestPath,
      });
    } catch (error) {
      if (harness) await harness.close(CTX).catch(() => {});
      for (const target of [tempSqlitePath, `${tempSqlitePath}-wal`, `${tempSqlitePath}-shm`, tempManifestPath]) {
        fs.rmSync(target, { force: true });
      }
      throw error;
    }
  }

  async function importCanvasSessions(canvasId, remoteSessions) {
    const cleanCanvasId = String(canvasId || '').trim();
    if (!cleanCanvasId) throw Object.assign(new Error('invalid_request'), { status: 400, reason: 'invalid_request' });
    const list = Array.isArray(remoteSessions) ? remoteSessions.slice(0, MAX_EXPORTED_SESSIONS_PER_CANVAS) : [];

    return lock(cleanCanvasId, async () => {
      let imported = 0;
      let skippedUnchanged = 0;
      let skippedBusy = 0;
      let skippedLocalNewer = 0;
      let skippedFailed = 0;
      let preferredCurrentId = '';

      for (const item of list) {
        try {
          const sessionId = String(item?.sessionId || item?.session_id || '').trim();
          const payload = item?.payload;
          if (!isDurableSessionId(sessionId) || !payload || typeof payload !== 'object') continue;
          if (Number(payload.schemaVersion) !== PORTABLE_SESSION_SCHEMA_VERSION) continue;

          if (isSessionCurrentlyBusy(cleanCanvasId, sessionId)) {
            skippedBusy += 1;
            continue;
          }

          const normalized = normalizePortableSessionPayload({
            canvasId: cleanCanvasId,
            sessionId,
            source: payload,
            contextMessages: payload.contextMessages,
            defaultThinkingLevel: thinkingLevel,
          });
          if (!normalized) {
            skippedFailed += 1;
            continue;
          }
          const remoteHash = normalized.contentHash;
          const remoteTurns = normalized.turnCount;

          if (hasSession(cleanCanvasId, sessionId)) {
            try {
              const localSnap = await inspectLocalSessionForSync(cleanCanvasId, sessionId);
              if (localSnap.busy) {
                skippedBusy += 1;
                continue;
              }
              if (localSnap.skippedOversize) {
                skippedLocalNewer += 1;
                continue;
              }
              if (localSnap.contentHash === remoteHash) {
                skippedUnchanged += 1;
                if (item?.isCurrent || item?.is_current) preferredCurrentId = sessionId;
                continue;
              }
              if ((localSnap.turnCount || 0) > remoteTurns) {
                skippedLocalNewer += 1;
                continue;
              }
            } catch {
              // Local file corrupt; overwrite with clean remote portable snapshot.
            }
            const closedOk = await closeIdleLocalHandles(cleanCanvasId, sessionId);
            if (!closedOk) {
              skippedBusy += 1;
              continue;
            }
          }

          await writePortableSessionToDisk(cleanCanvasId, sessionId, normalized.payload);
          imported += 1;
          if (item?.isCurrent || item?.is_current) preferredCurrentId = sessionId;
        } catch {
          skippedFailed += 1;
        }
      }

      const existingCurrent = readSafeCurrentPointer(cleanCanvasId);
      const mountedCurrent = sessions.get(cleanCanvasId);
      if (
        preferredCurrentId &&
        hasSession(cleanCanvasId, preferredCurrentId) &&
        (!existingCurrent || !hasSession(cleanCanvasId, existingCurrent)) &&
        !isEntryBusy(mountedCurrent)
      ) {
        writeCurrentPointer(cleanCanvasId, preferredCurrentId);
      }

      return {
        canvasId: cleanCanvasId,
        imported,
        skippedUnchanged,
        skippedBusy,
        skippedLocalNewer,
        skippedFailed,
        currentSessionId: readSafeCurrentPointer(cleanCanvasId) || preferredCurrentId || '',
      };
    });
  }

  return {
    exportCanvasSessions,
    importCanvasSessions,
  };
}
