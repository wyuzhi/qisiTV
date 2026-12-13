import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { AssistantEntry, ToolResultEntry, UserEntry } from '@earendil-works/pi-durable';
import { createDurableSessionStore } from './durable-session-owner.mjs';
import { PORTABLE_SESSION_SCHEMA_VERSION } from './durable-session-sync.mjs';
import { MEDIA_REFERENCE_MARKER as CONTENT_REF_MARKER } from './media-content.mjs';

const CTX = BACKGROUND_CONTEXT;

function makeStore(rootDir, { buildTools = () => [] } = {}) {
  const sessionRoot = path.join(rootDir, 'sessions');
  const workspaceRoot = path.join(rootDir, 'workspace');
  fs.mkdirSync(sessionRoot, { recursive: true });
  fs.mkdirSync(workspaceRoot, { recursive: true });
  return createDurableSessionStore({
    sessionRoot,
    workspaceRoot,
    getModels: () => createModels(),
    getModelRef: () => ({ provider: 'beeftv', modelId: 'unconfigured' }),
    buildTools,
    authorizeTurn: async () => ({ open: true, permissionMode: 'full-access' }),
  });
}

test('durable session sync exports compact snapshot stripping base64/media refs/secrets and restores natively with tools intact', async () => {
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'beeftv-sync-a-'));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'beeftv-sync-b-'));
  const sampleTools = () => [{
    name: 'canvas_get',
    description: 'Read current canvas',
    parameters: { type: 'object', properties: {} },
    execute: async () => ({ content: [{ type: 'text', text: '{}' }] }),
  }];
  const storeA = makeStore(dirA, { buildTools: sampleTools });
  const storeB = makeStore(dirB, { buildTools: sampleTools });
  const canvasId = 'canvas_sync_demo_01';

  try {
    // 1. Seed a real Pi Durable session on Device A with multi-turn context,
    //    an inline base64 image part, a local media ref marker, secret toolCall args,
    //    MCP previewImages base64, and scriptProposals that must invalidate cross-device.
    const entry = await storeA.createSession(canvasId);
    const fakeBase64 = 'A'.repeat(64 * 1024);
    const fakeSecretKey = 'sk-super-secret-do-not-sync-987654321';
    const fakeMediaRef = CONTENT_REF_MARKER + JSON.stringify({
      mimeType: 'video/mp4',
      source: { resourceId: 'res_123', nodeId: 'node_7', startMs: 0, endMs: 4000 },
    });

    await entry.harness.commit(async (tx) => {
      await tx.appendEntry(UserEntry, entry.root.id, {
        model: [{
          role: 'user',
          content: [
            { type: 'text', text: '帮我把分镜 1 的画面调暖一些 <canvas_changes> & ready' },
            { type: 'image', mimeType: 'image/png', data: fakeBase64 },
          ],
          timestamp: 1_700_000_001_000,
        }],
      });
      await tx.appendEntry(AssistantEntry, entry.root.id, {
        model: [{
          role: 'assistant',
          content: [
            {
              type: 'toolCall',
              id: 'call_media_1',
              name: 'workspace_channel_upsert',
              arguments: {
                nodeId: 'node_7',
                apiKey: fakeSecretKey,
                headers: { Authorization: `Bearer ${fakeSecretKey}` },
              },
            },
          ],
          api: 'openai-completions',
          provider: 'beeftv',
          model: 'test-model',
          usage: { input: 50, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 70, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: 'toolUse',
          timestamp: 1_700_000_001_500,
        }],
      });
      await tx.appendEntry(ToolResultEntry, entry.root.id, {
        model: [{
          role: 'toolResult',
          toolCallId: 'call_media_1',
          toolName: 'workspace_channel_upsert',
          content: [
            { type: 'text', text: fakeMediaRef },
            { type: 'image', mimeType: 'image/jpeg', data: fakeBase64 },
          ],
          isError: false,
          timestamp: 1_700_000_002_000,
        }],
      });
      await tx.appendEntry(AssistantEntry, entry.root.id, {
        model: [{
          role: 'assistant',
          content: [{ type: 'text', text: '已分析分镜 1，建议调整为日落暖金光调。' }],
          api: 'openai-completions',
          provider: 'beeftv',
          model: 'test-model',
          usage: { input: 100, output: 40, cacheRead: 0, cacheWrite: 0, totalTokens: 140, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: 'stop',
          timestamp: 1_700_000_003_000,
        }],
      });
    }, CTX);

    // Populate beeftv.host UI turns projection (including scriptProposals and previewImages base64).
    await storeA.configureSession(canvasId, { sessionId: entry.sessionId, thinkingLevel: 'medium' });
    await entry.harness.commit(async (tx) => {
      const doc = await tx.doc((await import('@earendil-works/pi-durable')).defineDoc({
        kind: 'beeftv.host',
        version: 1,
        scope: 'session',
        initial: () => ({}),
        checkpointWhen: () => true,
      }));
      doc.turns = [{
        turnId: 'turn_001',
        sessionId: entry.sessionId,
        userText: '帮我把分镜 1 的画面调暖一些',
        reply: '已分析分镜 1，建议调整为日落暖金光调。',
        toolCalls: [{
          tool: 'workspace_channel_upsert',
          args: { apiKey: fakeSecretKey, nodeId: 'node_7' },
          previewImages: [{ mimeType: 'image/png', dataUrl: `data:image/png;base64,${fakeBase64}` }],
        }],
        proposals: [],
        scriptProposals: [{ proposalId: 'script_prop_local', code: 'console.log(1)' }],
        createdAt: '2026-12-13T10:00:00Z',
      }];
    }, CTX);

    // 2. Export portable sessions from Device A.
    const exported = await storeA.exportSyncSessions(canvasId, { limit: 10 });
    assert.equal(exported.sessions.length, 1);
    const snap = exported.sessions[0];
    assert.equal(snap.sessionId, entry.sessionId);
    assert.equal(snap.isCurrent, true);
    assert.equal(snap.turnCount, 1);
    assert.equal(snap.payload.schemaVersion, PORTABLE_SESSION_SCHEMA_VERSION);
    assert.equal(snap.payload.thinkingLevel, 'medium');

    const serialized = JSON.stringify(snap.payload);
    // Base64 payload, previewImages, local refs, and secret toolCall args must all be stripped/redacted!
    assert.ok(serialized.length < 8192, `expected compact portable payload < 8 KiB, got ${serialized.length}`);
    assert.ok(!serialized.includes(fakeBase64), 'inline base64 image / previewImages must never be exported');
    assert.ok(!serialized.includes(fakeSecretKey), 'sensitive toolCall arguments must be redacted');
    assert.ok(!serialized.includes(CONTENT_REF_MARKER), 'local native-part ref marker must be degraded');
    assert.ok(serialized.includes('历史媒体已降级为文本占位'), 'degraded media placeholder should be present');
    assert.equal(snap.payload.turns[0].proposalsInvalidated, true, 'scriptProposals must be marked invalidated cross-device');
    assert.equal(snap.payload.turns[0].toolCalls[0].previewImages, undefined, 'previewImages must be stripped');

    // 3. Import into a brand-new Device B store.
    const importRes = await storeB.importSyncSessions(canvasId, exported.sessions);
    assert.equal(importRes.imported, 1);
    assert.equal(importRes.skippedUnchanged, 0);
    assert.equal(importRes.currentSessionId, entry.sessionId);

    // 4. Re-importing identical snapshot is a no-op (idempotent even with empty plan roundtrip).
    const importAgain = await storeB.importSyncSessions(canvasId, exported.sessions);
    assert.equal(importAgain.imported, 0);
    assert.equal(importAgain.skippedUnchanged, 1);

    const exportedFromB = await storeB.exportSyncSessions(canvasId, { limit: 10 });
    assert.equal(exportedFromB.sessions.length, 1);
    assert.equal(exportedFromB.sessions[0].contentHash, snap.contentHash, 'roundtrip hash must be identical');

    // 5. Verify Device B reads UI history, Pi Durable LLM context, AND keeps all registered tools in full-access!
    const listedB = await storeB.listCanvasSessions(canvasId);
    assert.equal(listedB.length, 1);
    assert.equal(listedB[0].sessionId, entry.sessionId);

    const histB = await storeB.history(canvasId, entry.sessionId);
    assert.equal(histB.turns.length, 1);
    assert.equal(histB.turns[0].reply, '已分析分镜 1，建议调整为日落暖金光调。');
    assert.equal(histB.turns[0].proposalsInvalidated, true);

    await storeB.withSession(canvasId, entry.sessionId, async (restoredEntry) => {
      const ctxView = await restoredEntry.root.context(CTX);
      assert.equal(ctxView.messages.length, 4);
      assert.equal(ctxView.messages[0].role, 'user');
      assert.equal(ctxView.messages[1].role, 'assistant');
      assert.equal(ctxView.messages[2].role, 'toolResult');
      assert.equal(ctxView.messages[3].role, 'assistant');

      const agentDoc = await restoredEntry.root.agent(CTX);
      assert.ok(Array.isArray(agentDoc.tools) && agentDoc.tools.length > 0, 'restored session must retain registered host tools for full-access mode');
      assert.equal(agentDoc.tools[0].name, 'canvas_get');
    }, { readOnly: true });
  } finally {
    await storeA.disposeAll();
    await storeB.disposeAll();
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test('durable session sync trims oversized single-turn multi-tool context while preserving user-first validity', async () => {
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'beeftv-sync-trim-'));
  const storeA = makeStore(dirA);
  const canvasId = 'canvas_sync_trim_01';

  try {
    const entry = await storeA.createSession(canvasId);
    const chunk = '分镜细节描述'.repeat(3000); // ~18 KB per tool result

    await entry.harness.commit(async (tx) => {
      await tx.appendEntry(UserEntry, entry.root.id, {
        model: [{
          role: 'user',
          content: [{ type: 'text', text: '把整套 40 个镜头全部批量分析并生成分镜表' }],
          timestamp: 1_700_000_010_000,
        }],
      });
      for (let i = 0; i < 45; i++) {
        const callId = `call_batch_${i}`;
        await tx.appendEntry(AssistantEntry, entry.root.id, {
          model: [{
            role: 'assistant',
            content: [{ type: 'toolCall', id: callId, name: 'canvas_nodes_get', arguments: { idx: i, note: chunk } }],
            api: 'openai-completions',
            provider: 'beeftv',
            model: 'test-model',
            usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: 'toolUse',
            timestamp: 1_700_000_010_000 + i * 2 + 1,
          }],
        });
        await tx.appendEntry(ToolResultEntry, entry.root.id, {
          model: [{
            role: 'toolResult',
            toolCallId: callId,
            toolName: 'canvas_nodes_get',
            content: [{ type: 'text', text: `result-${i}:${chunk}` }],
            isError: false,
            timestamp: 1_700_000_010_000 + i * 2 + 2,
          }],
        });
      }
    }, CTX);

    await entry.harness.commit(async (tx) => {
      const doc = await tx.doc((await import('@earendil-works/pi-durable')).defineDoc({
        kind: 'beeftv.host',
        version: 1,
        scope: 'session',
        initial: () => ({}),
        checkpointWhen: () => true,
      }));
      doc.turns = [{
        turnId: 'turn_big',
        sessionId: entry.sessionId,
        userText: '把整套 40 个镜头全部批量分析并生成分镜表',
        reply: '已完成全部分析。',
        toolCalls: [],
        proposals: [],
        createdAt: '2026-12-13T10:05:00Z',
      }];
    }, CTX);

    const exported = await storeA.exportSyncSessions(canvasId, { limit: 10 });
    assert.equal(exported.sessions.length, 1);
    const payload = exported.sessions[0].payload;
    assert.ok(Buffer.byteLength(JSON.stringify(payload), 'utf8') <= 920 * 1024, 'trimmed payload must fit under 920 KiB');
    if (payload.contextMessages.length > 0) {
      assert.equal(payload.contextMessages[0].role, 'user', 'non-empty contextMessages must always start with role=user');
    }
  } finally {
    await storeA.disposeAll();
    fs.rmSync(dirA, { recursive: true, force: true });
  }
});

test('durable session sync strips unknown image_url/file parts and tolerates null turns without aborting batch', async () => {
  const { sanitizeSyncedMessage, sanitizeSyncedTurns } = await import('./durable-session-sync.mjs');
  const cleanedMsg = sanitizeSyncedMessage({
    role: 'user',
    content: [
      { type: 'text', text: 'hello' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==' } },
      { type: 'file', mimeType: 'application/pdf', data: 'small-binary-payload' },
    ],
    timestamp: 1_700_000_000_000,
  });
  const encoded = JSON.stringify(cleanedMsg);
  assert.ok(!encoded.includes('iVBORw0KGgo'), 'image_url data URL must never leak');
  assert.ok(!encoded.includes('small-binary-payload'), 'unknown file part must never leak');
  assert.equal(cleanedMsg.content.length, 3);
  assert.equal(cleanedMsg.content[1].type, 'text');
  assert.equal(cleanedMsg.content[2].type, 'text');

  const cleanedTurns = sanitizeSyncedTurns([
    null,
    undefined,
    {
      turnId: 'turn_ok',
      userText: 'hi',
      reply: 'ok',
      toolCalls: [{ tool: 'foo', args: 'raw-string-not-object' }],
      proposals: [],
      createdAt: '2026-12-13T10:00:00Z',
    },
  ], 'durable:11111111-1111-1111-1111-111111111111');
  assert.equal(cleanedTurns.length, 1);
  assert.deepEqual(cleanedTurns[0].toolCalls[0].args, {});
});

test('swapStagedSessionFiles preserves original SQLite and manifest byte-identically on backup or placement failure', async () => {
  const { swapStagedSessionFiles } = await import('./durable-session-sync.mjs');
  for (const failOnCall of [1, 2, 3]) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beeftv-swap-fault-'));
    try {
      const finalSqlitePath = path.join(tmp, 's1.sqlite');
      const manifestPath = path.join(tmp, 's1.json');
      const tempSqlitePath = path.join(tmp, 's1.tmp.sqlite');
      const tempManifestPath = path.join(tmp, 's1.tmp.json');
      fs.writeFileSync(finalSqlitePath, 'ORIG_SQLITE_BYTES');
      fs.writeFileSync(manifestPath, '{"orig":true}');
      fs.writeFileSync(tempSqlitePath, 'NEW_SQLITE_BYTES');
      fs.writeFileSync(tempManifestPath, '{"new":true}');

      let renameCalls = 0;
      const faultyFs = {
        existsSync: (p) => fs.existsSync(p),
        rmSync: (p, opts) => fs.rmSync(p, opts),
        renameSync: (from, to) => {
          renameCalls += 1;
          if (renameCalls === failOnCall) {
            throw Object.assign(new Error('EBUSY simulated lock'), { code: 'EBUSY' });
          }
          return fs.renameSync(from, to);
        },
      };

      assert.throws(() => swapStagedSessionFiles({
        tempSqlitePath,
        finalSqlitePath,
        tempManifestPath,
        manifestPath,
        fsOps: faultyFs,
      }), /EBUSY/);

      assert.equal(fs.readFileSync(finalSqlitePath, 'utf8'), 'ORIG_SQLITE_BYTES', `orig sqlite lost on failOnCall=${failOnCall}`);
      assert.equal(fs.readFileSync(manifestPath, 'utf8'), '{"orig":true}', `orig manifest lost on failOnCall=${failOnCall}`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});
