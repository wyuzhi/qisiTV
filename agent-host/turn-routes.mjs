// Durable 回合命令、只读观测流与权威历史查询路由：
// 提交（POST /turns）与观测（GET /turns/stream）彻底分离，POST /chat 复用同一实现以兼容旧调用方。
import { SessionManager } from '@earendil-works/pi-coding-agent';
import {
  isCorruptSessionArtifactError,
  isDurableSessionId,
  publicDurableTurn,
  TRANSIENT_UNRESUMABLE_REASONS,
} from './durable-session-owner.mjs';
import { attachParkedStreamHeartbeat } from './durable-signals.mjs';
import {
  toolCallCapabilityContext,
  turnContextPrefix,
  unflushedSessionHistory,
} from './canvas-turn.mjs';
import { attachmentContent, mediaCapabilityContext } from './media-content.mjs';
import { prepareUserMessageBody } from './personalization.mjs';
import { MAX_TURN_BODY_BYTES, readJsonBody, respond, sendLine } from './http-utils.mjs';

export function createTurnRouteHandlers({
  durable,
  legacy,
  ops,
  currentId,
  liveEntry,
  followDurable,
  waitForDurableProjection,
  ensureDescriptorsLoaded,
  syncExtensionsIfChanged,
  getProviderReason,
  modelApi,
  modelId,
  inputModalities = [],
  parkedHeartbeatMs,
  personalizationDataDir = '',
}) {
  async function admitTurnRequest(req) {
    req._turnAdmissionPending = true;
    req._turnActiveCommitted = false;
    const body = await readJsonBody(req, MAX_TURN_BODY_BYTES);
    const canvasId = String(body.canvasId || '').trim();
    const userText = String(body.message || '').trim();
    const turnId = String(body.turnId || '').trim();
    const revisionBefore = Number(body.revisionBefore || 0);
    const requestedSessionId = String(body.sessionId || '').trim();
    const chosen = requestedSessionId || currentId(canvasId);
    if (body.continuationId && (!requestedSessionId || chosen !== currentId(canvasId))) {
      throw Object.assign(new Error('session_not_current'), { reason: 'session_not_current', status: 409 });
    }
    if (!canvasId || (!userText && !body.attachments?.length) || !turnId) {
      throw Object.assign(new Error('invalid_request'), { reason: 'invalid_request', status: 400 });
    }
    const providerReason = getProviderReason();
    if (providerReason) {
      throw Object.assign(new Error(providerReason), { reason: providerReason, status: 503 });
    }
    const requestId = body.requestId || turnId;
    // 权限只由 Go 回合记录决定：宿主和模型都不能自报。
    const authority = await ops.opsRequest('GET', `/assistant/runtime/turns/${encodeURIComponent(turnId)}`);
    if (authority.canvasId !== canvasId || authority.open === false) {
      throw Object.assign(new Error('turn_not_open'), { reason: 'turn_not_open' });
    }
    body.permissionMode = authority.permissionMode || 'canvas';
    await ensureDescriptorsLoaded().catch((error) => {
      console.error(`agent-host: 回合前能力发现重试失败：${error?.message || error}`);
    });
    if (!body.continuationId) {
      await syncExtensionsIfChanged();
    }
    const entry = body.continuationId
      ? await durable.ensureCurrentSession(canvasId, chosen)
      : await durable.ensureSession(canvasId, requestedSessionId, { handoffLegacy: true });
    const contentBody = prepareUserMessageBody(body, personalizationDataDir);
    const content = await attachmentContent(contentBody, turnId, ops.opsRequest);
    content[0].text = `${turnContextPrefix(body)}\n${mediaCapabilityContext({ api: modelApi, modelId, inputModalities })}\n${toolCallCapabilityContext({ api: modelApi, modelId })}\n${content[0].text}`;
    let result = null;
    const submission = await durable.submit(
      entry,
      { ...body, content, userText, revisionBefore, requestId },
      {
        onActiveCommitted: () => { req._turnActiveCommitted = true; },
        onSubmitted: (sub) => {
          req._turnActiveCommitted = true;
          result = followDurable(entry, sub);
        },
      },
    );
    req._turnActiveCommitted = true;
    if (submission && !result) result = followDurable(entry, submission);
    return { canvasId, entry, turnId, requestId, submission, result };
  }

  async function streamTurnObservation(res, entry, turnId, resultPromise) {
    res.durableTurn = true;
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    sendLine(res, { type: 'session', sessionId: entry.sessionId, turnId });
    const listener = (payload) => { if (!res.destroyed && !res.writableEnded) sendLine(res, payload); };
    entry.listeners.add(listener);
    if (entry.turnProjection?.initialized) listener({ type: 'text_snapshot', text: entry.turnProjection.text });
    if (entry.turnProjection?.reasoning?.length) listener({ type: 'reasoning_snapshot', segments: entry.turnProjection.reasoning });
    listener({ type: 'plan', plan: entry.livePlan });
    if (entry.liveToolPreviews?.length) listener({ type: 'tool_previews', items: entry.liveToolPreviews });
    if (entry.lifecycle) listener(entry.lifecycle);
    for (const parked of entry.parkedTools || []) {
      listener({ type: 'tool_parked', ...parked });
    }
    const detach = attachParkedStreamHeartbeat(res, entry, { turnId, intervalMs: parkedHeartbeatMs, listener });
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      detach();
      entry.listeners.delete(listener);
    };
    res.once('close', cleanup);
    try {
      const resolved = await resultPromise;
      const record = resolved || (await durable.historyOf(entry, { includeContext: false }).catch(() => null))?.turns?.find((turn) => turn.turnId === turnId) || null;
      if (!res.destroyed && !res.writableEnded) {
        if (record) {
          sendLine(res, { ...publicDurableTurn(record), type: 'turn_end', persistence: entry.persistence, sessionId: entry.sessionId });
        } else {
          sendLine(res, { type: 'observer_error', reason: 'turn_not_found' });
        }
        res.end();
      }
    } catch {
      if (!res.destroyed && !res.writableEnded) {
        sendLine(res, { type: 'observer_error', reason: 'interrupted' });
        res.end();
      }
    } finally {
      cleanup();
    }
  }

  async function handleHistoryRoute(url, res) {
    const canvasId = String(url.searchParams.get('canvasId') || '').trim();
    const requested = String(url.searchParams.get('sessionId') || '').trim();
    const requestedRequestId = String(url.searchParams.get('requestId') || '').trim();
    if (!canvasId) { respond(res, 400, { code: 400, reason: 'invalid_request' }); return; }
    const cwd = legacy.canvasWorkspace(canvasId);
    const sessionDir = legacy.canvasSessionDir(canvasId);
    const attachRequestStatus = async (entry, value) => {
      if (!requestedRequestId) return value;
      if (value.active?.requestId === requestedRequestId) {
        value.requestStatus = 'running';
        return value;
      }
      if ((value.turns || []).some((turn) => turn?.requestId === requestedRequestId)) {
        value.requestStatus = 'settled';
        return value;
      }
      value.requestStatus = entry ? await durable.lookupRequestStatus(entry, requestedRequestId) : 'unknown';
      return value;
    };
    const readDurableHistoryEntry = async (entry, { isMounted = true } = {}) => {
      const recovery = isMounted
        ? await durable.recoverForRead(entry)
        : await durable.inspectReadOnlyEntry(entry);
      if (isMounted && recovery.submission) {
        followDurable(entry, recovery.submission);
        await waitForDurableProjection(entry);
      } else if (isMounted && entry.waiters > 0) {
        await waitForDurableProjection(entry);
      }
      const value = await durable.historyOf(entry);
      if (recovery.unresumableTurn && value.active?.requestId === recovery.unresumableTurn.requestId) {
        value.turns = [...value.turns, recovery.unresumableTurn];
        value.active = null;
        if (recovery.unresumableReason && TRANSIENT_UNRESUMABLE_REASONS.has(recovery.unresumableReason)) {
          value.pausedTurnReason = recovery.unresumableReason;
        }
      }
      const ownsProjection = Boolean(isMounted && value.active && entry.turnProjectionTurnId && value.active.turnId === entry.turnProjectionTurnId);
      if (ownsProjection && entry.lifecycle) value.active.lifecycle = entry.lifecycle;
      if (ownsProjection && entry.parkedTools?.length > 0 && !value.active.parkedTools?.length) {
        value.active.parked = true;
        value.active.parkedTools = [...entry.parkedTools];
      }
      if (ownsProjection && entry.turnProjection?.initialized) value.active.streamed = entry.turnProjection.text;
      if (ownsProjection && entry.turnProjection?.initialized) value.active.reasoning = entry.turnProjection.reasoning;
      if (ownsProjection && entry.liveToolPreviews?.length > 0 && !value.active.toolPreviews?.length) {
        value.active.toolPreviews = entry.liveToolPreviews;
      }
      return attachRequestStatus(entry, value);
    };
    const readMountedDurableHistory = async (targetSessionId, preloadedEntry = null) => {
      const live = preloadedEntry || liveEntry(canvasId);
      const entry = live?.sessionId === targetSessionId
        ? live
        : await durable.activateSession(canvasId, targetSessionId, { publishPointer: false });
      return readDurableHistoryEntry(entry, { isMounted: true });
    };
    let sessionId = requested;
    if (requested) {
      if (isDurableSessionId(requested)) {
        if (requested !== currentId(canvasId) && liveEntry(canvasId)?.sessionId !== requested) {
          respond(res, 200, await durable.withSession(canvasId, requested, (entry, isMounted) => readDurableHistoryEntry(entry, { isMounted })));
          return;
        }
        respond(res, 200, await readMountedDurableHistory(requested)); return;
      }
      // 旧 JSONL 会话首次发送会交接到确定性的 handoff Durable 会话：
      // 若交接已创建且客户端带着 requestId 来查，直接查对应的 handoff Durable 会话，避免误判 not_found。
      const handoffId = durable.handoffSessionId?.(canvasId, requested) || '';
      if (requestedRequestId && handoffId && durable.hasSession(canvasId, handoffId)) {
        if (handoffId !== currentId(canvasId) && liveEntry(canvasId)?.sessionId !== handoffId) {
          respond(res, 200, await durable.withSession(canvasId, handoffId, (entry, isMounted) => readDurableHistoryEntry(entry, { isMounted })));
          return;
        }
        respond(res, 200, await readMountedDurableHistory(handoffId));
        return;
      }
    } else {
      const pointerAtRead = currentId(canvasId);
      let skipSessionId = '';
      if (pointerAtRead && isDurableSessionId(pointerAtRead)) {
        try {
          respond(res, 200, await readMountedDurableHistory(pointerAtRead)); return;
        } catch (error) {
          if (!isCorruptSessionArtifactError(error) && error?.reason !== 'session_not_found') throw error;
          skipSessionId = pointerAtRead;
        }
      }
      const resolved = await durable.resolveCurrentSession(canvasId, { persist: false, activateDurable: false, skipSessionId });
      if (!resolved.sessionId) {
        respond(res, 200, { sessionId: null, turns: [], ...(requestedRequestId ? { requestStatus: 'not_found' } : {}) });
        return;
      }
      if (resolved.kind === 'durable') {
        respond(res, 200, await readMountedDurableHistory(resolved.sessionId, resolved.entry));
        return;
      }
      sessionId = resolved.sessionId;
    }
    const file = SessionManager.findById(cwd, sessionId, sessionDir);
    if (!file) {
      const active = durable.sessions.get(canvasId)?.sessionId || currentId(canvasId) || '';
      const empty = unflushedSessionHistory(sessionId, active);
      if (empty) {
        respond(res, 200, { ...empty, ...(requestedRequestId ? { requestStatus: 'unknown' } : {}) });
        return;
      }
      respond(res, 404, { code: 404, reason: 'session_not_found' }); return;
    }
    respond(res, 200, {
      sessionId,
      turns: legacy.turnEntries(SessionManager.open(file, sessionDir, cwd)),
      ...(requestedRequestId ? { requestStatus: 'unknown' } : {}),
    });
  }

  async function handleTurnsRoute(req, res) {
    const { canvasId, entry, turnId, requestId, submission } = await admitTurnRequest(req);
    const settledRecord = (await durable.historyOf(entry, { includeContext: false }).catch(() => null))?.turns?.find((turn) => turn.requestId === requestId) || null;
    if (!submission || settledRecord) {
      const record = settledRecord || (await durable.history(canvasId, entry.sessionId)).turns.find((turn) => turn.requestId === requestId) || null;
      respond(res, 200, {
        admitted: true,
        sessionId: entry.sessionId,
        turnId: record?.turnId || turnId,
        requestId,
        status: 'settled',
        record: record ? { ...publicDurableTurn(record), persistence: entry.persistence, sessionId: entry.sessionId } : null,
      });
      return;
    }
    respond(res, 200, {
      admitted: true,
      sessionId: entry.sessionId,
      turnId,
      requestId,
      submissionId: submission.id ?? null,
      status: 'running',
    });
  }

  async function handleTurnStreamRoute(url, res) {
    const canvasId = String(url.searchParams.get('canvasId') || '').trim();
    const requestedSessionId = String(url.searchParams.get('sessionId') || '').trim();
    const turnId = String(url.searchParams.get('turnId') || '').trim();
    const requestId = String(url.searchParams.get('requestId') || '').trim();
    if (!canvasId || (!turnId && !requestId)) {
      respond(res, 400, { code: 400, reason: 'invalid_request' });
      return;
    }
    const targetSessionId = requestedSessionId || currentId(canvasId) || '';
    if (!targetSessionId || !isDurableSessionId(targetSessionId) || !durable.hasSession(canvasId, targetSessionId)) {
      respond(res, 404, { code: 404, reason: 'turn_not_found' });
      return;
    }
    const live = liveEntry(canvasId);
    const entry = live?.sessionId === targetSessionId
      ? live
      : await durable.activateSession(canvasId, targetSessionId, { publishPointer: false });
    const recovery = await durable.recoverForRead(entry);
    if (recovery.submission) followDurable(entry, recovery.submission);
    const snapshot = await durable.historyOf(entry, { includeContext: false });
    const settled = (snapshot.turns || []).find((turn) => (turnId && turn.turnId === turnId) || (requestId && turn.requestId === requestId))
      || (recovery.unresumableTurn && ((turnId && recovery.unresumableTurn.turnId === turnId) || (requestId && recovery.unresumableTurn.requestId === requestId)) ? recovery.unresumableTurn : null);
    if (settled) {
      res.durableTurn = true;
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      sendLine(res, { type: 'session', sessionId: entry.sessionId, turnId: settled.turnId || turnId });
      sendLine(res, { ...publicDurableTurn(settled), type: 'turn_end', persistence: entry.persistence, sessionId: entry.sessionId });
      res.end();
      return;
    }
    const active = snapshot.active;
    const matchesActive = Boolean(active && ((turnId && active.turnId === turnId) || (requestId && active.requestId === requestId)));
    if (!matchesActive || !entry.running) {
      respond(res, 404, { code: 404, reason: 'turn_not_found' });
      return;
    }
    await streamTurnObservation(res, entry, active.turnId || turnId, entry.running);
  }

  async function handleChatRoute(req, res) {
    const { canvasId, entry, turnId, requestId, submission, result } = await admitTurnRequest(req);
    if (!submission) {
      res.durableTurn = true;
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      sendLine(res, { type: 'session', sessionId: entry.sessionId, turnId });
      const record = (await durable.history(canvasId, entry.sessionId)).turns.find((turn) => turn.requestId === requestId) || null;
      if (record) {
        sendLine(res, { ...publicDurableTurn(record), type: 'turn_end', persistence: entry.persistence, sessionId: entry.sessionId });
      } else {
        sendLine(res, { type: 'observer_error', reason: 'turn_not_found' });
      }
      res.end();
      return;
    }
    await streamTurnObservation(res, entry, turnId, result);
  }

  return {
    handleHistoryRoute,
    handleTurnsRoute,
    handleTurnStreamRoute,
    handleChatRoute,
  };
}
