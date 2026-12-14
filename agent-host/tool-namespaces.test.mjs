import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { createModels } from '@earendil-works/pi-ai/models';
import { createDurableSessionStore } from './durable-session-owner.mjs';
import { redactSensitiveToolArgs, resolvePaidOpForTool } from './durable-approval.mjs';
import { collectTurnEffects, newTurnAccumulator } from './canvas-turn.mjs';
import {
  DEFAULT_BEEFTV_NAMESPACES,
  DEFERRED_HOST_TOOL_LABELS,
  buildHostNamespaceExtensions,
  resolveHostToolCategory,
} from './tool-namespaces.mjs';

const descriptors = JSON.parse(
  fs.readFileSync(new URL('./operation-descriptors.fixture.json', import.meta.url), 'utf8'),
);

describe('Pi native 7-namespace host tool organization', () => {
  test('every fixture descriptor resolves to one of the 7 canonical namespaces', () => {
    const valid = new Set(DEFAULT_BEEFTV_NAMESPACES.map((ns) => ns.name));
    expect(valid.size).toBe(7);
    for (const d of descriptors) {
      const cat = resolveHostToolCategory({ label: d.id, category: d.category });
      expect(valid.has(cat)).toBe(true);
    }
  });

  test('buildHostNamespaceExtensions groups tools into 7 named Pi extensions with descriptions', () => {
    const tools = descriptors.map((d) => ({
      name: d.id.replace(/\./g, '_'),
      label: d.id,
      category: d.category,
      description: d.summary,
      parameters: d.params,
      deferred: DEFERRED_HOST_TOOL_LABELS.has(d.id),
      execute: async () => ({ output: [] }),
    }));
    const exts = buildHostNamespaceExtensions({ tools });
    expect(exts).toHaveLength(7);
    const byNs = new Map(exts.map((ext) => [ext.namespace?.name, ext]));
    for (const ns of DEFAULT_BEEFTV_NAMESPACES) {
      const ext = byNs.get(ns.name);
      expect(ext).toBeDefined();
      expect(ext.namespace.description.length).toBeGreaterThan(5);
      expect(ext.tools.length).toBeGreaterThan(0);
    }
    const mediaToolNames = byNs.get('media').tools.map((t) => t.name);
    expect(mediaToolNames).toContain('canvas_video_extract_frames');
    expect(mediaToolNames).toContain('canvas_video_separate_audio');
    expect(mediaToolNames).toContain('canvas_video_add_label');
    expect(mediaToolNames).toContain('canvas_video_split_shots');
    expect(mediaToolNames).toContain('canvas_media_upscale');
    expect(mediaToolNames).toContain('canvas_video_smart_erase');
    expect(mediaToolNames).toContain('media_inspect');

    const canvasToolNames = byNs.get('canvas').tools.map((t) => t.name);
    expect(canvasToolNames).toContain('canvas_digest');
    expect(canvasToolNames).toContain('canvas_ui_control');
  });

  test('paid media processing tools gate only non-estimate calls and track created nodes/edges', () => {
    expect(resolvePaidOpForTool({ name: 'canvas_media_upscale', arguments: { estimateOnly: true } })).toBe('');
    expect(resolvePaidOpForTool({ name: 'canvas_media_upscale', arguments: { scale: 2 } })).toBe('canvas.media.upscale');
    expect(resolvePaidOpForTool({ name: 'canvas_video_smart_erase', arguments: { estimateOnly: true } })).toBe('');
    expect(resolvePaidOpForTool({ name: 'canvas_video_smart_erase', arguments: { eraseType: 'subtitle' } })).toBe('canvas.video.smart_erase');
    expect(resolvePaidOpForTool({ name: 'canvas_ui_control', arguments: { action: 'fit_view' } })).toBe('');
    expect(resolvePaidOpForTool({ name: 'canvas_video_add_label', arguments: { text: 'AI生成' } })).toBe('');

    const turn = newTurnAccumulator();
    turn.canvasId = 'c1';
    collectTurnEffects(turn, 'canvas.media.upscale', { canvasId: 'c1', revision: 4, nodeId: 'n-up', edgeId: 'e-up' }, 'op-1');
    collectTurnEffects(turn, 'canvas.video.smart_erase', { canvasId: 'c1', revision: 5, nodeId: 'n-er', edgeId: 'e-er' }, 'op-2');
    collectTurnEffects(turn, 'canvas.video.add_label', { canvasId: 'c1', revision: 6, nodeId: 'n-lbl' }, 'op-3');
    expect(turn.createdNodeIds).toEqual(['n-up', 'n-er', 'n-lbl']);
    expect(turn.createdEdgeIds).toEqual(['e-up', 'e-er']);
  });

  test('open ecosystem write tools require approval, keep web search/fetch direct, and redact secrets in logs', () => {
    for (const [toolName, expectedOp] of [
      ['workspace_channel_upsert', 'workspace.channel.upsert'],
      ['workspace_web_search_configure', 'workspace.web_search.configure'],
      ['plugin_protocol_install', 'plugin.protocol.install'],
      ['plugin_install', 'plugin.install'],
      ['skill_market_install', 'skill.market.install'],
      ['skill_github_install', 'skill.github.install'],
    ]) {
      expect(resolvePaidOpForTool({ name: toolName, arguments: {} })).toBe(expectedOp);
      expect(DEFERRED_HOST_TOOL_LABELS.has(expectedOp)).toBe(true);
      expect(resolveHostToolCategory({ label: expectedOp })).toBe('workspace');
    }

    for (const directWeb of ['web.search', 'web.fetch']) {
      expect(DEFERRED_HOST_TOOL_LABELS.has(directWeb)).toBe(false);
      expect(resolveHostToolCategory({ label: directWeb })).toBe('workspace');
      expect(resolvePaidOpForTool({ name: directWeb.replace(/\./g, '_'), arguments: {} })).toBe('');
    }

    for (const readOnlyEco of [
      'workspace.channel.list',
      'workspace.channel.probe',
      'workspace.settings.get',
      'plugin.catalog',
      'plugin.market.search',
      'plugin.protocol.inspect',
      'plugin.protocol.validate',
      'plugin.protocol.try',
    ]) {
      expect(DEFERRED_HOST_TOOL_LABELS.has(readOnlyEco)).toBe(true);
      expect(resolveHostToolCategory({ label: readOnlyEco })).toBe('workspace');
      expect(resolvePaidOpForTool({ name: readOnlyEco.replace(/\./g, '_'), arguments: {} })).toBe('');
    }

    expect(DEFERRED_HOST_TOOL_LABELS.has('workspace.settings.update')).toBe(true);
    expect(resolveHostToolCategory({ label: 'workspace.settings.update' })).toBe('workspace');
    expect(resolvePaidOpForTool({ name: 'workspace_settings_update', arguments: { autoDownloadEnabled: true, videoDefaultAudio: 'on', theme: 'light' } })).toBe('');
    expect(resolvePaidOpForTool({ name: 'workspace_settings_update', arguments: { autoDownloadDirectory: '' } })).toBe('');
    expect(resolvePaidOpForTool({ name: 'workspace_settings_update', arguments: { autoDownloadDirectory: '/Users/demo/Exports' } })).toBe('workspace.settings.update');
    expect(resolvePaidOpForTool({ name: 'workspace_settings_update', arguments: { networkProxyMode: 'direct' } })).toBe('workspace.settings.update');

    expect(DEFERRED_HOST_TOOL_LABELS.has('workspace.storage.inspect')).toBe(true);
    expect(resolveHostToolCategory({ label: 'workspace.storage.inspect' })).toBe('workspace');
    expect(resolvePaidOpForTool({ name: 'workspace_storage_inspect', arguments: {} })).toBe('');
    expect(DEFERRED_HOST_TOOL_LABELS.has('workspace.storage.cleanup')).toBe(true);
    expect(resolveHostToolCategory({ label: 'workspace.storage.cleanup' })).toBe('workspace');
    expect(resolvePaidOpForTool({ name: 'workspace_storage_cleanup', arguments: { categories: ['temp_files'] } })).toBe('workspace.storage.cleanup');

    for (const cloudReadOp of [
      'workspace.cloud_sync.status',
      'workspace.cloud_sync.list',
      'workspace.cloud_sync.revisions',
    ]) {
      expect(DEFERRED_HOST_TOOL_LABELS.has(cloudReadOp)).toBe(true);
      expect(resolveHostToolCategory({ label: cloudReadOp })).toBe('workspace');
      expect(resolvePaidOpForTool({ name: cloudReadOp.replace(/\./g, '_'), arguments: {} })).toBe('');
    }
    for (const [toolName, expectedOp] of [
      ['workspace_cloud_sync_restore', 'workspace.cloud_sync.restore'],
      ['workspace_cloud_sync_remove', 'workspace.cloud_sync.remove'],
      ['workspace_cloud_sync_purge_trash', 'workspace.cloud_sync.purge_trash'],
      ['workspace_cloud_sync_set_space', 'workspace.cloud_sync.set_space'],
    ]) {
      expect(DEFERRED_HOST_TOOL_LABELS.has(expectedOp)).toBe(true);
      expect(resolveHostToolCategory({ label: expectedOp })).toBe('workspace');
      expect(resolvePaidOpForTool({ name: toolName, arguments: {} })).toBe(expectedOp);
    }
    expect(DEFERRED_HOST_TOOL_LABELS.has('workspace.cloud_sync.push')).toBe(true);
    expect(resolvePaidOpForTool({ name: 'workspace_cloud_sync_push', arguments: { canvasId: 'c1', teamId: 'personal' } })).toBe('');
    expect(resolvePaidOpForTool({ name: 'workspace_cloud_sync_push', arguments: { canvasId: 'c1' } })).toBe('workspace.cloud_sync.push');
    expect(resolvePaidOpForTool({ name: 'workspace_cloud_sync_push', arguments: { canvasId: 'c1', teamId: 'team_abc' } })).toBe('workspace.cloud_sync.push');
    expect(DEFERRED_HOST_TOOL_LABELS.has('workspace.cloud_sync.pull')).toBe(true);
    expect(resolvePaidOpForTool({ name: 'workspace_cloud_sync_pull', arguments: { canvasId: 'c1' } })).toBe('');
    expect(resolvePaidOpForTool({ name: 'workspace_cloud_sync_pull', arguments: { canvasId: 'c1', forceOverwrite: true } })).toBe('workspace.cloud_sync.pull');
    expect(DEFERRED_HOST_TOOL_LABELS.has('workspace.cloud_sync.preferences')).toBe(true);
    expect(resolvePaidOpForTool({ name: 'workspace_cloud_sync_preferences', arguments: { action: 'push' } })).toBe('');
    expect(resolvePaidOpForTool({ name: 'workspace_cloud_sync_preferences', arguments: { action: 'pull' } })).toBe('workspace.cloud_sync.preferences');

    const redacted = redactSensitiveToolArgs({
      name: 'DeepSeek',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-live-secret',
      secretKey: 'sk-secret-2',
      customHeaders: { 'X-Api-Key': 'raw-header' },
      nested: { authorization: 'Bearer abc', safe: 'ok' },
    });
    expect(redacted).toEqual({
      name: 'DeepSeek',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: '[redacted]',
      secretKey: '[redacted]',
      customHeaders: '[redacted]',
      nested: { authorization: '[redacted]', safe: 'ok' },
    });
  });

  test('deferred set keeps core high-frequency tools direct and defers long-tail ops', () => {
    for (const directCore of [
      'canvas.get',
      'canvas.nodes.create',
      'canvas.node.configure',
      'canvas.nodes.configure',
      'canvas.edge.create',
      'canvas.script.prepare',
      'model.catalog',
      'canvas.generation.propose',
      'canvas.generation.submit',
      'media.overview',
      'media.inspect',
      'asset.list',
      'file.read',
    ]) {
      expect(DEFERRED_HOST_TOOL_LABELS.has(directCore)).toBe(false);
    }
    for (const deferredOp of [
      'canvas.video.extract_frames',
      'canvas.video.separate_audio',
      'canvas.video.add_label',
      'canvas.media.upscale',
      'canvas.video.smart_erase',
      'canvas.digest',
      'canvas.ui.control',
      'media.check',
      'media.review',
      'canvas.timeline.update',
      'canvas.timeline.render',
      'business.list',
      'business.call',
    ]) {
      expect(DEFERRED_HOST_TOOL_LABELS.has(deferredOp)).toBe(true);
    }
  });

  test('Pi Durable E2E: exposes 7 BeefTV namespaces in codemode and discovers deferred media tools via tool_search', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beeftv-ns-e2e-'));
    const seen = [];
    let callIdx = 0;
    const server = createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      seen.push(body);
      callIdx += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const frame = (delta, finish_reason = null) =>
        res.write('data: ' + JSON.stringify({ id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }] }) + '\n\n');
      if (callIdx === 1) {
        frame({
          role: 'assistant',
          tool_calls: [{ index: 0, id: 'tc_search', type: 'function', function: { name: 'tool_search', arguments: JSON.stringify({ query: 'extract_frames 视频抽帧' }) } }],
        });
        frame({}, 'tool_calls');
      } else if (callIdx === 2) {
        frame({
          role: 'assistant',
          tool_calls: [{ index: 0, id: 'tc_ext', type: 'function', function: { name: 'canvas_video_extract_frames', arguments: JSON.stringify({ preset: 'first_last' }) } }],
        });
        frame({}, 'tool_calls');
      } else {
        frame({ role: 'assistant', content: 'frames extracted cleanly' });
        frame({}, 'stop');
      }
      res.end('data: [DONE]\n\n');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    let store;
    try {
      const runtime = await ModelRuntime.create({ authPath: path.join(dir, 'auth.json'), modelsPath: null, refreshOnCreate: false });
      runtime.registerProvider('beeftv', {
        api: 'openai-completions',
        apiKey: 'synthetic',
        baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
        models: [{ id: 'm', name: 'm', reasoning: false, input: ['text'], contextWindow: 200000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      });
      const models = createModels();
      models.setProvider(runtime.getProvider('beeftv'));
      let extractedArgs = null;
      store = createDurableSessionStore({
        sessionRoot: path.join(dir, 'sessions'),
        workspaceRoot: path.join(dir, 'workspace'),
        getModels: () => models,
        getModelRef: () => ({ provider: 'beeftv', modelId: 'm' }),
        buildTools: () => [
          {
            name: 'canvas_get',
            label: 'canvas.get',
            category: 'canvas',
            readOnly: true,
            replay: 'safe',
            description: '读取画布内容',
            parameters: { type: 'object', properties: {} },
            execute: async () => ({ content: [{ type: 'text', text: '{}' }] }),
          },
          {
            name: 'canvas_video_extract_frames',
            label: 'canvas.video.extract_frames',
            category: 'media',
            readOnly: false,
            replay: 'safe',
            description: '从画布视频节点免费提取首帧或尾帧画面并建图片节点',
            parameters: { type: 'object', properties: { preset: { type: 'string' } } },
            execute: async (_id, args) => {
              extractedArgs = args;
              return { content: [{ type: 'text', text: '{"frames":[{"label":"first"},{"label":"last"}]}' }] };
            },
          },
        ],
        authorizeTurn: async () => ({ open: true, canvasId: 'c1', permissionMode: 'canvas' }),
        settings: { retry: { maxRetries: 0 } },
        thinkingLevel: 'off',
      });
      const entry = await store.ensureSession('c1');
      const sub = await store.submit(entry, { turnId: 't1', requestId: 'r1', content: '提取高潮镜头首尾帧', userText: '提取高潮镜头首尾帧', revisionBefore: 1 });
      const settled = await store.wait(entry, sub);
      expect(settled.error).toBeNull();
      expect(settled.reply).toBe('frames extracted cleanly');

      // Req 1: canvas_video_extract_frames stays deferred; codemode system prompt advertises the 7 namespaces.
      const req1Names = (seen[0].body?.tools || seen[0].tools || []).map((t) => t.function?.name);
      expect(req1Names).toContain('canvas_get');
      expect(req1Names).toContain('tool_search');
      expect(req1Names).not.toContain('canvas_video_extract_frames');

      const sysMsg = (seen[0].messages || []).filter((m) => m.role === 'system' || m.role === 'developer')
        .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
      expect(sysMsg).toContain('## media');
      expect(sysMsg).toContain('## generate');
      expect(sysMsg).toContain('## timeline');

      // Req 2: after tool_search, canvas_video_extract_frames is dynamically attached and executed.
      const req2Names = (seen[1].tools || []).map((t) => t.function?.name);
      expect(req2Names).toContain('canvas_video_extract_frames');
      expect(extractedArgs).toEqual({ preset: 'first_last' });
    } finally {
      if (store) await store.disposeAll();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 20000);
});
