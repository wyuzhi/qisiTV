import { expect, test } from 'bun:test';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { serveEmptyHostState } from './test-support/skill-context-fixture.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function withHost(run, options = {}) {
  const directory = mkdtempSync(path.join(tmpdir(), 'beeftv-cmd-observe-'));
  const hostToken = 'synthetic-cmd-observe-token';
  let child;
  let base;
  let log = '';
  let releaseModel = null;
  let modelStarted = null;
  const modelStartedPromise = new Promise((resolve) => { modelStarted = resolve; });
  const listen = (server) => new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
  const ops = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.headers['x-beeftv-agent-token'] !== hostToken) { res.writeHead(403).end('{}'); return; }
    if (serveEmptyHostState(req, res)) return;
    if (req.url === '/api/ops') {
      res.end(JSON.stringify({ code: 0, data: { ops: [{ id: 'canvas.get', summary: 'Read', readOnly: true, scope: 'canvas', assistantModes: ['full-access', 'read-only', 'canvas'], params: { type: 'object', properties: { canvasId: { type: 'string' } }, required: ['canvasId'] } }] } }));
      return;
    }
    if (req.url.startsWith('/api/assistant/runtime/turns/')) {
      const turnId = decodeURIComponent(req.url.split('/')[5] || '');
      if (turnId === 'closed-turn') {
        res.end(JSON.stringify({ code: 0, data: { turnId, canvasId: 'canvas', permissionMode: 'canvas', open: false } }));
        return;
      }
      res.end(JSON.stringify({ code: 0, data: { turnId, canvasId: 'canvas', permissionMode: 'canvas', open: true } }));
      return;
    }
    res.end(JSON.stringify({ code: 0, data: { result: { canvas: { revision: 1 } } } }));
  });
  const model = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    modelStarted?.();
    if (options.holdModel) {
      await new Promise((resolve) => { releaseModel = resolve; });
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({ id: 'm1', object: 'chat.completion.chunk', created: 1, model: 'synthetic', choices: [{ index: 0, delta: { role: 'assistant', content: '命令与观测分离已生效。' }, finish_reason: null }] }) + '\n\n');
    res.write('data: ' + JSON.stringify({ id: 'm1', object: 'chat.completion.chunk', created: 1, model: 'synthetic', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n');
    res.end('data: [DONE]\n\n');
  });
  const rawReq = async (route, { method = 'GET', body } = {}) => {
    const response = await fetch(base + route, {
      method,
      headers: { 'content-type': 'application/json', 'X-Beeftv-Agent-Token': hostToken },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
    const text = await response.text();
    let payload = null;
    try { payload = JSON.parse(text); } catch { payload = text; }
    return { status: response.status, headers: response.headers, payload, text };
  };
  try {
    const opsPort = await listen(ops);
    const modelPort = await listen(model);
    const reservation = createServer();
    const port = await listen(reservation);
    await new Promise((resolve) => reservation.close(resolve));
    base = `http://127.0.0.1:${port}`;
    child = spawn('node', [path.join(root, 'agent-host/server.mjs')], {
      cwd: root,
      env: {
        ...process.env,
        BEEFTV_AGENT_DATA_DIR: directory,
        BEEFTV_AGENT_HOST_TOKEN: hostToken,
        BEEFTV_AGENT_PORT: String(port),
        BEEFTV_OPS_URL: `http://127.0.0.1:${opsPort}/api`,
        BEEFTV_AGENT_API: 'openai-completions',
        BEEFTV_AGENT_MODEL: 'synthetic',
        BEEFTV_AGENT_API_KEY: 'synthetic-only',
        BEEFTV_AGENT_BASE_URL: `http://127.0.0.1:${modelPort}/v1`,
        BEEFTV_AGENT_TURN_TIMEOUT_MS: '20000',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (chunk) => { log += chunk; });
    child.stderr.on('data', (chunk) => { log += chunk; });
    const until = Date.now() + 10000;
    while (Date.now() < until) {
      if (child.exitCode !== null) throw new Error('host exited: ' + log);
      try {
        if ((await fetch(base + '/health', { signal: AbortSignal.timeout(500) })).ok) break;
      } catch { /* waiting */ }
      await delay(50);
    }
    await run({ rawReq, base, hostToken, modelStartedPromise, releaseModel: () => releaseModel?.() });
  } finally {
    releaseModel?.();
    if (child && child.exitCode === null) {
      const exited = new Promise((resolve) => child.once('close', resolve));
      child.kill('SIGTERM');
      await Promise.race([exited, delay(3000)]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    for (const s of [ops, model]) {
      if (s.listening) {
        s.closeAllConnections();
        await new Promise((resolve) => s.close(resolve));
      }
    }
    rmSync(directory, { recursive: true, force: true });
  }
}

test('POST /turns 提交与 GET /turns/stream 只读观测分离，GET /history?requestId 给出权威状态且提交前拒单显式标记 rejected', async () => {
  await withHost(async ({ rawReq, base, hostToken, modelStartedPromise, releaseModel }) => {
    const created = await rawReq('/sessions', { method: 'POST', body: { canvasId: 'canvas' } });
    expect(created.status).toBe(200);
    const sessionId = created.payload.sessionId;

    // 1. 提交前拒单（回合未打开 / 缺参）必须显式带 X-Beeftv-Turn-Admission: rejected，且 /history?requestId 返回 not_found
    const badReq = await rawReq('/turns', {
      method: 'POST',
      body: { canvasId: 'canvas', sessionId, turnId: 'closed-turn', requestId: 'req-rejected', message: 'hi' },
    });
    expect(badReq.status).toBeGreaterThanOrEqual(400);
    expect(badReq.headers.get('x-beeftv-turn-admission')).toBe('rejected');

    const histRejected = await rawReq(`/history?canvasId=canvas&sessionId=${encodeURIComponent(sessionId)}&requestId=req-rejected`);
    expect(histRejected.status).toBe(200);
    expect(histRejected.payload.requestStatus).toBe('not_found');

    // 2. 正常 POST /turns 迅速返回 JSON 受理回执（不阻塞在模型回复上）
    const startedAt = Date.now();
    const admitted = await rawReq('/turns', {
      method: 'POST',
      body: { canvasId: 'canvas', sessionId, turnId: 'turn-cmd-1', requestId: 'req-cmd-1', message: '测试命令观测分离' },
    });
    expect(admitted.status).toBe(200);
    expect(Date.now() - startedAt).toBeLessThan(3000);
    expect(admitted.payload).toMatchObject({
      admitted: true,
      sessionId,
      turnId: 'turn-cmd-1',
      requestId: 'req-cmd-1',
      status: 'running',
    });

    await modelStartedPromise;

    // 3. 运行中并发再发不同请求被拒绝并显式标记 rejected；查 /history?requestId 分别给出 running / not_found
    const busy = await rawReq('/turns', {
      method: 'POST',
      body: { canvasId: 'canvas', sessionId, turnId: 'turn-cmd-2', requestId: 'req-busy-2', message: '抢占' },
    });
    expect(busy.status).toBe(409);
    expect(busy.headers.get('x-beeftv-turn-admission')).toBe('rejected');

    const histRunning = await rawReq(`/history?canvasId=canvas&sessionId=${encodeURIComponent(sessionId)}&requestId=req-cmd-1`);
    expect(histRunning.status).toBe(200);
    expect(histRunning.payload.requestStatus).toBe('running');
    expect(histRunning.payload.active?.turnId).toBe('turn-cmd-1');

    const histBusy = await rawReq(`/history?canvasId=canvas&sessionId=${encodeURIComponent(sessionId)}&requestId=req-busy-2`);
    expect(histBusy.payload.requestStatus).toBe('not_found');

    // 4. 挂接 GET /turns/stream 后主动断开重连（验证 listener 清理不泄漏），再次挂接并放行模型 -> 收到 session + turn_end
    const firstAbort = new AbortController();
    const firstStream = fetch(base + `/turns/stream?canvasId=canvas&sessionId=${encodeURIComponent(sessionId)}&turnId=turn-cmd-1&requestId=req-cmd-1`, {
      headers: { 'X-Beeftv-Agent-Token': hostToken },
      signal: firstAbort.signal,
    }).catch(() => null);
    await delay(100);
    firstAbort.abort();
    await firstStream;

    const streamPromise = rawReq(`/turns/stream?canvasId=canvas&sessionId=${encodeURIComponent(sessionId)}&turnId=turn-cmd-1&requestId=req-cmd-1`);
    await delay(100);
    releaseModel();
    const streamed = await streamPromise;
    expect(streamed.status).toBe(200);
    const events = streamed.text.trim().split('\n').map((line) => JSON.parse(line));
    expect(events[0]).toMatchObject({ type: 'session', sessionId, turnId: 'turn-cmd-1' });
    const turnEnd = events.find((e) => e.type === 'turn_end');
    expect(turnEnd).toMatchObject({ turnId: 'turn-cmd-1', requestId: 'req-cmd-1', reply: '命令与观测分离已生效。' });

    // 5. 结算后再次查 /history?requestId 返回 settled；迟到的 GET /turns/stream 直接重放 turn_end；
    //    幂等重放同一 requestId 的 POST /turns 直接返回 status: 'settled' + record。
    const histSettled = await rawReq(`/history?canvasId=canvas&sessionId=${encodeURIComponent(sessionId)}&requestId=req-cmd-1`);
    expect(histSettled.status).toBe(200);
    expect(histSettled.payload.requestStatus).toBe('settled');
    expect(histSettled.payload.active).toBeNull();

    const lateStream = await rawReq(`/turns/stream?canvasId=canvas&sessionId=${encodeURIComponent(sessionId)}&turnId=turn-cmd-1&requestId=req-cmd-1`);
    expect(lateStream.status).toBe(200);
    const lateEvents = lateStream.text.trim().split('\n').map((line) => JSON.parse(line));
    expect(lateEvents.at(-1)).toMatchObject({ type: 'turn_end', turnId: 'turn-cmd-1', reply: '命令与观测分离已生效。' });

    const replayed = await rawReq('/turns', {
      method: 'POST',
      body: { canvasId: 'canvas', sessionId, turnId: 'turn-cmd-replay', requestId: 'req-cmd-1', message: '测试命令观测分离' },
    });
    expect(replayed.status).toBe(200);
    expect(replayed.payload).toMatchObject({
      admitted: true,
      sessionId,
      turnId: 'turn-cmd-1',
      requestId: 'req-cmd-1',
      status: 'settled',
    });
    expect(replayed.payload.record?.reply).toBe('命令与观测分离已生效。');
  }, { holdModel: true });
}, 30000);
