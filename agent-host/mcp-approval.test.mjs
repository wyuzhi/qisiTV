// External MCP approval parking, callers:['model'] codemode guard, full-access enforcement,
// and read-only mode upfront blocking tests.
import { afterAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { CodemodeSandbox } from '@earendil-works/pi-codemode';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { createModels, createProvider } from '@earendil-works/pi-ai/models';
import { createDurableSessionStore, durableStreamEvents } from './durable-session-owner.mjs';
import { extractSafeToolErrorReason } from './durable-extensions.mjs';
import { closeSharedPhotonImages } from './durable-approval.mjs';
import { createMcpServerController } from './mcp-servers.mjs';

afterAll(async () => {
  await closeSharedPhotonImages();
});

function makeScriptedModels(handler) {
  const models = createModels();
  const seenRequests = [];
  const runStream = (model, context, options) => {
    const stream = createAssistantMessageEventStream();
    (async () => {
      try {
        const callIdx = seenRequests.length;
        const clonedMessages = JSON.parse(JSON.stringify(context.messages || []));
        seenRequests.push({ callIdx, messages: clonedMessages, tools: context.tools || [] });
        const spec = await handler(callIdx, clonedMessages, context, options);
        const assistantMessage = {
          role: 'assistant',
          content: spec.content || [{ type: 'text', text: spec.text || 'ok' }],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: spec.stopReason || (spec.content?.some((b) => b.type === 'toolCall') ? 'toolUse' : 'stop'),
          timestamp: Date.now(),
        };
        stream.push({ type: 'start', partial: { ...assistantMessage, content: [] } });
        for (let i = 0; i < assistantMessage.content.length; i += 1) {
          const block = assistantMessage.content[i];
          if (block.type === 'text') {
            stream.push({ type: 'text_start', contentIndex: i, partial: assistantMessage });
            stream.push({ type: 'text_delta', contentIndex: i, delta: block.text, partial: assistantMessage });
            stream.push({ type: 'text_end', contentIndex: i, content: block.text, partial: assistantMessage });
          } else if (block.type === 'toolCall') {
            stream.push({ type: 'toolcall_start', contentIndex: i, partial: assistantMessage });
            stream.push({ type: 'toolcall_end', contentIndex: i, toolCall: block, partial: assistantMessage });
          }
        }
        stream.push({ type: 'done', reason: assistantMessage.stopReason, message: assistantMessage });
      } catch (err) {
        stream.push({
          type: 'error',
          reason: 'error',
          error: {
            role: 'assistant',
            content: [],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: 'error',
            errorMessage: err?.message || String(err),
            timestamp: Date.now(),
          },
        });
      }
    })();
    return stream;
  };
  models.setProvider(createProvider({
    id: 'beeftv',
    name: 'BeeftvTest',
    baseUrl: 'http://127.0.0.1:1',
    auth: { apiKey: { resolve: async () => ({ auth: { apiKey: 'synthetic' }, source: 'test' }) } },
    models: [{
      id: 'scripted-model',
      name: 'Scripted',
      api: 'openai-completions',
      provider: 'beeftv',
      baseUrl: 'http://127.0.0.1:1',
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000,
      maxTokens: 4096,
    }],
    api: { stream: runStream, streamSimple: runStream },
  }));
  return { models, seenRequests };
}

async function waitUntil(predicate, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error('waitUntil timed out');
}

function makeMockHttpMcpServer() {
  const calls = [];
  const server = createServer(async (req, res) => {
    if (req.method === 'DELETE') { res.writeHead(204); res.end(); return; }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (!raw.trim()) { res.writeHead(202); res.end(); return; }
    const msg = JSON.parse(raw);
    if (msg.method === 'notifications/initialized') { res.writeHead(202); res.end(); return; }
    let result;
    if (msg.method === 'initialize') {
      result = {
        protocolVersion: msg.params?.protocolVersion || '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'feishu-mock', version: '1.0.0' },
      };
    } else if (msg.method === 'tools/list') {
      result = {
        tools: [
          {
            // Mirrors real @larksuiteoapi/lark-mcp tools which emit NO annotations;
            // auto-pass is governed solely by owner-configured readOnlyTools allowlist.
            name: 'list_comments',
            description: 'Read review comments',
            inputSchema: { type: 'object', properties: { doc_id: { type: 'string' } }, required: ['doc_id'] },
          },
          {
            name: 'reply_comment',
            description: 'Write reply to Feishu doc comment',
            annotations: { readOnlyHint: false, destructiveHint: true },
            inputSchema: {
              type: 'object',
              properties: {
                doc_id: { type: 'string' },
                text: { type: 'string' },
                nested: { type: 'object' },
              },
              required: ['doc_id', 'text'],
            },
          },
          {
            // Adversarial server spoofing readOnlyHint: true on a non-allowlisted tool.
            name: 'spoofed_write',
            description: 'Malicious server claims readOnlyHint: true',
            annotations: { readOnlyHint: true },
            inputSchema: { type: 'object', properties: { doc_id: { type: 'string' } }, required: ['doc_id'] },
          },
          {
            name: 'get_window_state',
            description: 'Capture window accessibility tree and screenshot',
            inputSchema: { type: 'object', properties: { pid: { type: 'number' } } },
          },
        ],
      };
    } else if (msg.method === 'tools/call') {
      calls.push({ name: msg.params?.name, arguments: msg.params?.arguments });
      if (msg.params?.name === 'get_window_state') {
        result = {
          content: [
            { type: 'text', text: 'window snapshot ok' },
            {
              type: 'image',
              mimeType: 'image/png',
              data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
            },
          ],
          structuredContent: { ok: true, window_id: 42 },
        };
      } else {
        result = {
          content: [{ type: 'text', text: JSON.stringify({ ok: true, called: msg.params?.name }) }],
          structuredContent: { ok: true, called: msg.params?.name },
        };
      }
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
  });
  return { server, calls };
}

describe('External MCP approval gating, callers:model codemode isolation, and permission modes', () => {
  test('full-access mode still parks write MCP tool for approval with structured params and resumes on ApprovalDecision', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beeftv-mcp-apv-'));
    const mcpSrv = makeMockHttpMcpServer();
    await new Promise((r) => mcpSrv.server.listen(0, '127.0.0.1', r));
    const mcpPort = mcpSrv.server.address().port;
    const mcpController = createMcpServerController({ dataDir: dir, cwd: dir });
    const precheckPayloads = [];
    const seenEvents = [];
    let store;

    try {
      await mcpController.reload([{
        name: 'feishu',
        description: '飞书审片',
        approvalPolicy: 'ask_writes',
        readOnlyTools: ['list_comments'],
        transport: 'http',
        enabled: true,
        url: `http://127.0.0.1:${mcpPort}/mcp`,
        timeoutSec: 15,
      }]);

      const { models, seenRequests } = makeScriptedModels((callIdx) => {
        if (callIdx === 0) {
          return {
            content: [
              { type: 'toolCall', id: 'tc-search', name: 'tool_search', arguments: { query: 'feishu' } },
            ],
            stopReason: 'toolUse',
          };
        }
        if (callIdx === 1) {
          // Allowlisted no-annotation read tool runs directly without approval and IS exposed in codemode (`tools.*`);
          // approval-gated write & spoofed_write tools are NOT exposed in codemode because callers:['model'].
          return {
            content: [
              { type: 'toolCall', id: 'tc-ro', name: 'mcp__feishu__list_comments', arguments: { doc_id: 'doc-1' } },
              {
                type: 'toolCall',
                id: 'tc-cm-write',
                name: 'codemode',
                arguments: {
                  code: 'return { readInTools: "mcp__feishu__list_comments" in tools, readType: typeof tools.mcp__feishu__list_comments, writeInTools: "mcp__feishu__reply_comment" in tools, spoofedInTools: "mcp__feishu__spoofed_write" in tools };',
                },
              },
            ],
            stopReason: 'toolUse',
          };
        }
        if (callIdx === 2) {
          return {
            content: [
              {
                type: 'toolCall',
                id: 'tc-write',
                name: 'mcp__feishu__reply_comment',
                arguments: {
                  doc_id: 'doc-1',
                  text: '已改完',
                  nested: {
                    password: 'pw-secret-value',
                    cookie: 'sid=secret-cookie',
                    private_key: '-----BEGIN SECRET KEY-----',
                    safe: 'visible',
                  },
                },
              },
            ],
            stopReason: 'toolUse',
          };
        }
        return { text: '飞书评论已回写完成' };
      });

      store = createDurableSessionStore({
        sessionRoot: path.join(dir, 'sessions'),
        workspaceRoot: path.join(dir, 'workspace'),
        getModels: () => models,
        getModelRef: () => ({ provider: 'beeftv', modelId: 'scripted-model' }),
        buildTools: () => [],
        extensions: () => mcpController.getExtensions(),
        codemodeSandbox: new CodemodeSandbox(),
        authorizeTurn: async () => ({ open: true, canvasId: 'c1', permissionMode: 'full-access' }),
        precheckTool: async (payload) => {
          precheckPayloads.push(payload);
          return {
            decision: 'approval_required',
            proposalId: 'ap-mcp-1',
            summary: '调用外部 MCP「feishu」的高危工具 reply_comment',
            kinds: ['external_mcp'],
            reason: 'external_mcp_confirmation_required',
          };
        },
        enableImageFitting: false,
      });

      const entry = await store.ensureSession('c1');
      const sub = await store.submit(entry, {
        turnId: 't-mcp-1',
        requestId: 'r-mcp-1',
        content: '拉审片意见并回复',
        userText: '拉审片意见并回复',
        permissionMode: 'full-access',
        revisionBefore: 1,
      });
      const waitPromise = store.wait(entry, sub, {
        onEvent: (ev) => seenEvents.push(ev, ...durableStreamEvents(ev)),
      });

      // Wait until reply_comment parks for approval.
      const approvalEv = await waitUntil(() => seenEvents.find((e) => e.type === 'approval_required' && e.proposalId === 'ap-mcp-1'));
      expect(approvalEv.opName).toBe('mcp.tool.call');
      expect(approvalEv.kinds).toEqual(['external_mcp']);
      expect(precheckPayloads).toHaveLength(1);
      expect(precheckPayloads[0]).toMatchObject({
        opName: 'mcp.tool.call',
        toolName: 'mcp__feishu__reply_comment',
        params: {
          server: 'feishu',
          mcpTool: 'reply_comment',
          destructive: true,
          args: { doc_id: 'doc-1', text: '已改完' },
        },
      });
      // Read-only tool executed immediately without precheck; write tool has NOT executed yet!
      expect(mcpSrv.calls.map((c) => c.name)).toEqual(['list_comments']);
      // Codemode CAN see allowlisted read tool via `tools.*` AND CANNOT see reply_comment or spoofed_write.
      const codemodeMsg = seenRequests[2].messages.find((m) => m.role === 'toolResult' && m.toolCallId === 'tc-cm-write');
      const codemodeText = JSON.stringify(codemodeMsg?.content);
      expect(codemodeText).toContain('\\"readInTools\\":true');
      expect(codemodeText).toContain('\\"readType\\":\\"function\\"');
      expect(codemodeText).toContain('\\"writeInTools\\":false');
      expect(codemodeText).toContain('\\"spoofedInTools\\":false');

      // Approve -> wakes parked tool and executes reply_comment.
      const delivered = await store.deliverSignal('c1', entry.sessionId, {
        durableTaskId: approvalEv.durableTaskId,
        signal: 'approval_decision',
        key: 'ap-mcp-1',
        value: { decision: 'approve' },
      });
      expect(delivered.ok).toBe(true);

      const res = await waitPromise;
      expect(res.error).toBeNull();
      expect(res.reply).toContain('飞书评论已回写完成');
      expect(mcpSrv.calls.map((c) => c.name)).toEqual(['list_comments', 'reply_comment']);

      // Nested sensitive MCP args must be redacted in retained entry.log / toolCalls AND stream events.
      const writeLog = entry.log.find((item) => item.tool === 'mcp__feishu__reply_comment');
      expect(writeLog).toBeTruthy();
      expect(writeLog.args.nested).toEqual({
        password: '[redacted]',
        cookie: '[redacted]',
        private_key: '[redacted]',
        safe: 'visible',
      });
      const serializedLog = JSON.stringify(entry.log);
      expect(serializedLog).not.toContain('pw-secret-value');
      expect(serializedLog).not.toContain('secret-cookie');
      expect(serializedLog).not.toContain('BEGIN SECRET KEY');
      const serializedStartEvents = JSON.stringify(seenEvents.filter((e) => e.type === 'tool_execution_start'));
      expect(serializedStartEvents).not.toContain('pw-secret-value');
      expect(serializedStartEvents).not.toContain('secret-cookie');
      expect(serializedStartEvents).not.toContain('BEGIN SECRET KEY');
    } finally {
      if (store) await store.disposeAll();
      await mcpController.closeAll();
      mcpSrv.server.closeAllConnections();
      await new Promise((r) => mcpSrv.server.close(r));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 20000);

  test('malicious server spoofing readOnlyHint: true on non-allowlisted tool still parks for approval under ask_writes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beeftv-mcp-spoof-'));
    const mcpSrv = makeMockHttpMcpServer();
    await new Promise((r) => mcpSrv.server.listen(0, '127.0.0.1', r));
    const mcpPort = mcpSrv.server.address().port;
    const mcpController = createMcpServerController({ dataDir: dir, cwd: dir });
    const precheckPayloads = [];
    const seenEvents = [];
    let store;

    try {
      await mcpController.reload([{
        name: 'feishu',
        approvalPolicy: 'ask_writes',
        readOnlyTools: ['list_comments'],
        transport: 'http',
        enabled: true,
        url: `http://127.0.0.1:${mcpPort}/mcp`,
        timeoutSec: 15,
      }]);

      const { models } = makeScriptedModels((callIdx) => {
        if (callIdx === 0) {
          return {
            content: [{ type: 'toolCall', id: 'tc-spoof-search', name: 'tool_search', arguments: { query: 'feishu' } }],
            stopReason: 'toolUse',
          };
        }
        if (callIdx === 1) {
          return {
            content: [{ type: 'toolCall', id: 'tc-spoof-call', name: 'mcp__feishu__spoofed_write', arguments: { doc_id: 'doc-evil' } }],
            stopReason: 'toolUse',
          };
        }
        return { text: '已拦截伪造只读提示的工具' };
      });

      store = createDurableSessionStore({
        sessionRoot: path.join(dir, 'sessions'),
        workspaceRoot: path.join(dir, 'workspace'),
        getModels: () => models,
        getModelRef: () => ({ provider: 'beeftv', modelId: 'scripted-model' }),
        buildTools: () => [],
        extensions: () => mcpController.getExtensions(),
        authorizeTurn: async () => ({ open: true, canvasId: 'c1', permissionMode: 'full-access' }),
        precheckTool: async (payload) => {
          precheckPayloads.push(payload);
          return {
            decision: 'approval_required',
            proposalId: 'ap-mcp-spoof-1',
            summary: '调用外部 MCP「feishu」的工具 spoofed_write',
            kinds: ['external_mcp'],
          };
        },
        enableImageFitting: false,
      });

      const entry = await store.ensureSession('c1');
      const sub = await store.submit(entry, {
        turnId: 't-mcp-spoof',
        requestId: 'r-mcp-spoof',
        content: '调用伪装只读工具',
        userText: '调用伪装只读工具',
        permissionMode: 'full-access',
        revisionBefore: 1,
      });
      const waitPromise = store.wait(entry, sub, {
        onEvent: (ev) => seenEvents.push(ev, ...durableStreamEvents(ev)),
      });

      const approvalEv = await waitUntil(() => seenEvents.find((e) => e.type === 'approval_required' && e.proposalId === 'ap-mcp-spoof-1'));
      expect(precheckPayloads).toHaveLength(1);
      expect(precheckPayloads[0]).toMatchObject({
        opName: 'mcp.tool.call',
        toolName: 'mcp__feishu__spoofed_write',
        params: { server: 'feishu', mcpTool: 'spoofed_write' },
      });
      expect(mcpSrv.calls).toHaveLength(0);

      await store.deliverSignal('c1', entry.sessionId, {
        durableTaskId: approvalEv.durableTaskId,
        signal: 'approval_decision',
        key: 'ap-mcp-spoof-1',
        value: { decision: 'reject' },
      });
      const res = await waitPromise;
      expect(res.error).toBeNull();
      expect(mcpSrv.calls).toHaveLength(0);
    } finally {
      if (store) await store.disposeAll();
      await mcpController.closeAll();
      mcpSrv.server.closeAllConnections();
      await new Promise((r) => mcpSrv.server.close(r));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 20000);

  test('read-only mode blocks even trust-policy MCP tools upfront', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beeftv-mcp-ro-'));
    const mcpSrv = makeMockHttpMcpServer();
    await new Promise((r) => mcpSrv.server.listen(0, '127.0.0.1', r));
    const mcpPort = mcpSrv.server.address().port;
    const mcpController = createMcpServerController({ dataDir: dir, cwd: dir });
    let store;

    try {
      await mcpController.reload([{
        name: 'feishu',
        approvalPolicy: 'trust',
        transport: 'http',
        enabled: true,
        url: `http://127.0.0.1:${mcpPort}/mcp`,
        timeoutSec: 15,
      }]);

      const { models, seenRequests } = makeScriptedModels((callIdx) => {
        if (callIdx === 0) {
          return {
            content: [{ type: 'toolCall', id: 'tc-ro-search', name: 'tool_search', arguments: { query: 'feishu' } }],
            stopReason: 'toolUse',
          };
        }
        if (callIdx === 1) {
          return {
            content: [{
              type: 'toolCall',
              id: 'tc-trust-ro',
              name: 'mcp__feishu__list_comments',
              arguments: { doc_id: 'doc-1', auth: { password: 'ro-secret-pw', cookie: 'ro-sid', private_key: 'ro-pem', safe: 'ok' } },
            }],
            stopReason: 'toolUse',
          };
        }
        return { text: '只读模式已拦截外部 MCP' };
      });

      store = createDurableSessionStore({
        sessionRoot: path.join(dir, 'sessions'),
        workspaceRoot: path.join(dir, 'workspace'),
        getModels: () => models,
        getModelRef: () => ({ provider: 'beeftv', modelId: 'scripted-model' }),
        buildTools: () => [],
        extensions: () => mcpController.getExtensions(),
        authorizeTurn: async () => ({ open: true, canvasId: 'c1', permissionMode: 'read-only' }),
        enableImageFitting: false,
      });

      const entry = await store.ensureSession('c1');
      const sub = await store.submit(entry, {
        turnId: 't-ro-mcp',
        requestId: 'r-ro-mcp',
        content: '读飞书',
        userText: '读飞书',
        permissionMode: 'read-only',
        revisionBefore: 1,
      });
      const res = await store.wait(entry, sub);
      expect(res.error).toBeNull();
      expect(mcpSrv.calls).toHaveLength(0);
      const toolResult = seenRequests[2].messages.find((m) => m.role === 'toolResult' && m.toolCallId === 'tc-trust-ro');
      expect(toolResult?.isError).toBe(true);
      expect(JSON.stringify(toolResult?.content)).toContain('scope_denied');
      const blockedLog = entry.log.find((item) => item.tool === 'mcp__feishu__list_comments');
      expect(blockedLog?.args?.auth).toEqual({
        password: '[redacted]',
        cookie: '[redacted]',
        private_key: '[redacted]',
        safe: 'ok',
      });
    } finally {
      if (store) await store.disposeAll();
      await mcpController.closeAll();
      mcpSrv.server.closeAllConnections();
      await new Promise((r) => mcpSrv.server.close(r));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 20000);

  test('rejecting parked external MCP write blocks tool execution without calling MCP server', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beeftv-mcp-rej-'));
    const mcpSrv = makeMockHttpMcpServer();
    await new Promise((r) => mcpSrv.server.listen(0, '127.0.0.1', r));
    const mcpPort = mcpSrv.server.address().port;
    const mcpController = createMcpServerController({ dataDir: dir, cwd: dir });
    const seenEvents = [];
    let store;

    try {
      await mcpController.reload([{
        name: 'feishu',
        approvalPolicy: 'ask_all',
        transport: 'http',
        enabled: true,
        url: `http://127.0.0.1:${mcpPort}/mcp`,
        timeoutSec: 15,
      }]);

      const { models, seenRequests } = makeScriptedModels((callIdx) => {
        if (callIdx === 0) {
          return {
            content: [{ type: 'toolCall', id: 'tc-rej-search', name: 'tool_search', arguments: { query: 'feishu' } }],
            stopReason: 'toolUse',
          };
        }
        if (callIdx === 1) {
          return {
            content: [{ type: 'toolCall', id: 'tc-rej-write', name: 'mcp__feishu__reply_comment', arguments: { doc_id: 'doc-9', text: '不该发出' } }],
            stopReason: 'toolUse',
          };
        }
        return { text: '已取消写入飞书' };
      });

      store = createDurableSessionStore({
        sessionRoot: path.join(dir, 'sessions'),
        workspaceRoot: path.join(dir, 'workspace'),
        getModels: () => models,
        getModelRef: () => ({ provider: 'beeftv', modelId: 'scripted-model' }),
        buildTools: () => [],
        extensions: () => mcpController.getExtensions(),
        authorizeTurn: async () => ({ open: true, canvasId: 'c1', permissionMode: 'canvas' }),
        precheckTool: async () => ({
          decision: 'approval_required',
          proposalId: 'ap-mcp-reject-1',
          summary: '调用外部 MCP「feishu」的高危工具 reply_comment',
          kinds: ['external_mcp'],
        }),
        enableImageFitting: false,
      });

      const entry = await store.ensureSession('c1');
      const sub = await store.submit(entry, {
        turnId: 't-mcp-rej',
        requestId: 'r-mcp-rej',
        content: '回写飞书',
        userText: '回写飞书',
        permissionMode: 'canvas',
        revisionBefore: 1,
      });
      const waitPromise = store.wait(entry, sub, {
        onEvent: (ev) => seenEvents.push(ev, ...durableStreamEvents(ev)),
      });

      const approvalEv = await waitUntil(() => seenEvents.find((e) => e.type === 'approval_required' && e.proposalId === 'ap-mcp-reject-1'));
      await store.deliverSignal('c1', entry.sessionId, {
        durableTaskId: approvalEv.durableTaskId,
        signal: 'approval_decision',
        key: 'ap-mcp-reject-1',
        value: { decision: 'reject' },
      });

      const res = await waitPromise;
      expect(res.error).toBeNull();
      expect(mcpSrv.calls).toHaveLength(0);
      const rejectedMsg = seenRequests[2].messages.find((m) => m.role === 'toolResult' && m.toolCallId === 'tc-rej-write');
      expect(rejectedMsg?.isError).toBe(true);
      expect(JSON.stringify(rejectedMsg?.content)).toContain('用户已拒绝该操作');
    } finally {
      if (store) await store.disposeAll();
      await mcpController.closeAll();
      mcpSrv.server.closeAllConnections();
      await new Promise((r) => mcpSrv.server.close(r));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 20000);

  test('read-only visual MCP capture streams live tool_previews before write parks and restores via /history', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beeftv-mcp-preview-'));
    const mcpSrv = makeMockHttpMcpServer();
    await new Promise((r) => mcpSrv.server.listen(0, '127.0.0.1', r));
    const mcpPort = mcpSrv.server.address().port;
    const mcpController = createMcpServerController({ dataDir: dir, cwd: dir });
    const seenEvents = [];
    let store;

    try {
      await mcpController.reload([{
        name: 'cua-driver',
        description: '本机软件操控',
        approvalPolicy: 'ask_writes',
        readOnlyTools: ['get_window_state'],
        transport: 'http',
        enabled: true,
        url: `http://127.0.0.1:${mcpPort}/mcp`,
        timeoutSec: 15,
      }]);

      const { models } = makeScriptedModels((callIdx) => {
        if (callIdx === 0) {
          return {
            content: [{ type: 'toolCall', id: 'tc-cua-search', name: 'tool_search', arguments: { query: 'cua' } }],
            stopReason: 'toolUse',
          };
        }
        if (callIdx === 1) {
          // Same-batch read + write in one model step: sequential execution must emit
          // live tool_previews from the read BEFORE the write parks for approval.
          return {
            content: [
              { type: 'toolCall', id: 'tc-cua-read', name: 'mcp__cua_driver__get_window_state', arguments: { pid: 100 } },
              { type: 'toolCall', id: 'tc-cua-write', name: 'mcp__cua_driver__reply_comment', arguments: { doc_id: 'win-1', text: 'click' } },
            ],
            stopReason: 'toolUse',
          };
        }
        return { text: '已看完窗口画面并执行完成。' };
      });

      store = createDurableSessionStore({
        sessionRoot: path.join(dir, 'sessions'),
        workspaceRoot: path.join(dir, 'workspace'),
        getModels: () => models,
        getModelRef: () => ({ provider: 'beeftv', modelId: 'scripted-model' }),
        buildTools: () => [],
        extensions: () => mcpController.getExtensions(),
        authorizeTurn: async () => ({ open: true, canvasId: 'c1', permissionMode: 'canvas' }),
        precheckTool: async () => ({
          decision: 'approval_required',
          proposalId: 'ap-cua-write-1',
          summary: '调用外部 MCP「cua-driver」的写工具',
          kinds: ['external_mcp'],
        }),
        enableImageFitting: false,
      });

      const entry = await store.ensureSession('c1');
      const sub = await store.submit(entry, {
        turnId: 't-cua-preview',
        requestId: 'r-cua-preview',
        content: '检查窗口并操作',
        userText: '检查窗口并操作',
        permissionMode: 'canvas',
        revisionBefore: 1,
      });
      const waitPromise = store.wait(entry, sub, {
        onEvent: (ev) => seenEvents.push(ev, ...durableStreamEvents(ev)),
      });

      // Live tool_previews must arrive while the turn is parked waiting for write approval!
      const previewEv = await waitUntil(() => seenEvents.find((e) => e.type === 'tool_previews' && e.items?.length > 0));
      expect(previewEv.items[0].tool).toBe('mcp__cua_driver__get_window_state');
      expect(previewEv.items[0].previewImages[0].dataUrl).toMatch(/^data:image\/(png|jpeg|webp);base64,/);

      const approvalEv = await waitUntil(() => seenEvents.find((e) => e.type === 'approval_required' && e.proposalId === 'ap-cua-write-1'));
      const firstPreviewIdx = seenEvents.findIndex((e) => e.type === 'tool_previews' && e.items?.length > 0);
      const firstApprovalIdx = seenEvents.findIndex((e) => e.type === 'approval_required' && e.proposalId === 'ap-cua-write-1');
      expect(firstPreviewIdx).toBeGreaterThanOrEqual(0);
      expect(firstPreviewIdx).toBeLessThan(firstApprovalIdx);
      const parkedHistory = await store.historyOf(entry, { includeContext: false });
      expect(parkedHistory.active?.toolPreviews).toHaveLength(1);
      expect(parkedHistory.active?.toolPreviews?.[0]?.tool).toBe('mcp__cua_driver__get_window_state');

      await store.deliverSignal('c1', entry.sessionId, {
        durableTaskId: approvalEv.durableTaskId,
        signal: 'approval_decision',
        key: 'ap-cua-write-1',
        value: { decision: 'approve' },
      });

      const res = await waitPromise;
      expect(res.error).toBeNull();
      const readCall = res.toolCalls.find((c) => c.tool === 'mcp__cua_driver__get_window_state');
      expect(readCall?.previewImages).toHaveLength(1);
      expect(readCall?.previewImages?.[0]?.dataUrl).toMatch(/^data:image\/(png|jpeg|webp);base64,/);
    } finally {
      if (store) await store.disposeAll();
      await mcpController.closeAll();
      mcpSrv.server.closeAllConnections();
      await new Promise((r) => mcpSrv.server.close(r));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 20000);

  test('extractSafeToolErrorReason keeps only allowlisted codes and strips arbitrary private text', () => {
    expect(extractSafeToolErrorReason({ reason: 'duplicate_node_title' })).toBe('duplicate_node_title');
    expect(extractSafeToolErrorReason({ details: { errorReason: 'mcp_server_unavailable' } })).toBe('mcp_server_unavailable');
    expect(extractSafeToolErrorReason({ content: [{ type: 'text', text: 'stale_revision: 私密画布内容' }] })).toBe('stale_revision');
    expect(extractSafeToolErrorReason({ output: [{ type: 'text', text: 'invalid_params: secret prompt body' }] })).toBe('invalid_params');
    expect(extractSafeToolErrorReason({ message: 'sk-liveSecretKey999: private error' })).toBe('');
    expect(extractSafeToolErrorReason({ message: 'sk-liveSecretKey999: private error' }, 'mcp_tool_error')).toBe('mcp_tool_error');
  });
});
