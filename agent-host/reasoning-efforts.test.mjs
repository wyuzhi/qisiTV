import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { createModels, getSupportedThinkingLevels, clampThinkingLevel } from '@earendil-works/pi-ai/models';
import { streamSimple as streamOpenAICompletions } from '@earendil-works/pi-ai/api/openai-completions';
import { streamSimple as streamAnthropicMessages } from '@earendil-works/pi-ai/api/anthropic-messages';
import { streamSimple as streamGoogleGenerativeAI } from '@earendil-works/pi-ai/api/google-generative-ai';
import {
  buildThinkingLevelMapFromEfforts,
  normalizeReasoningEfforts,
  providerRegistration,
} from './canvas-turn.mjs';
import { createDurableSessionStore } from './durable-session-owner.mjs';

describe('server-declared reasoning efforts drive Pi thinkingLevelMap', () => {
  test('normalizeReasoningEfforts handles strings, arrays, object options, and aliases', () => {
    expect(normalizeReasoningEfforts('high, off, low, unknown, minimal, medium')).toEqual([
      'none', 'minimal', 'low', 'medium', 'high',
    ]);
    expect(normalizeReasoningEfforts([
      { id: 'disabled', value: 'none' },
      { id: 'low', value: 'low' },
      { value: 'high' },
    ])).toEqual(['none', 'low', 'high']);
    expect(normalizeReasoningEfforts('')).toEqual([]);
  });

  test('buildThinkingLevelMapFromEfforts mirrors Magpie/Pi contract and respects protocol limits', () => {
    expect(buildThinkingLevelMapFromEfforts(['none', 'minimal', 'low', 'medium', 'high'])).toEqual({
      off: 'none',
      minimal: 'minimal',
      low: 'low',
      medium: 'medium',
      high: 'high',
    });
    expect(buildThinkingLevelMapFromEfforts(['minimal', 'low', 'medium', 'high'])).toEqual({
      off: null,
      minimal: 'minimal',
      low: 'low',
      medium: 'medium',
      high: 'high',
    });
    expect(buildThinkingLevelMapFromEfforts(['low', 'high', 'max'])).toEqual({
      off: null,
      minimal: null,
      low: 'low',
      medium: null,
      high: 'high',
      max: 'max',
    });
    expect(buildThinkingLevelMapFromEfforts(['none', 'minimal', 'low', 'medium', 'high'], {
      api: 'anthropic-messages',
      compat: { forceAdaptiveThinking: true },
    })).toEqual({
      off: 'none',
      minimal: null,
      low: 'low',
      medium: 'medium',
      high: 'high',
    });
    expect(buildThinkingLevelMapFromEfforts(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], {
      api: 'google-generative-ai',
    })).toEqual({
      off: 'none',
      minimal: 'minimal',
      low: 'low',
      medium: 'medium',
      high: 'high',
      xhigh: null,
      max: null,
    });
  });

  test('server-declared efforts override stale Pi catalog thinkingLevelMap for DeepSeek/GLM/Qwen', () => {
    const pro = providerRegistration({
      api: 'openai-completions',
      baseUrl: 'https://beeftv.cn/v1',
      modelId: 'deepseek-v4-pro',
      reasoningEfforts: ['none', 'minimal', 'low', 'medium', 'high'],
    }).models[0];
    expect(pro.reasoning).toBe(true);
    expect(pro.compat).toMatchObject({ thinkingFormat: 'deepseek', supportsReasoningEffort: true });
    expect(getSupportedThinkingLevels(pro)).toEqual(['off', 'minimal', 'low', 'medium', 'high']);
    expect(clampThinkingLevel(pro, 'low')).toBe('low');
    expect(clampThinkingLevel(pro, 'off')).toBe('off');

    const flash = providerRegistration({
      api: 'openai-completions',
      baseUrl: 'https://beeftv.cn/v1',
      modelId: 'deepseek-v4.1-flash',
      reasoningEfforts: 'none,minimal,low,medium,high',
    }).models[0];
    expect(getSupportedThinkingLevels(flash)).toEqual(['off', 'minimal', 'low', 'medium', 'high']);
    expect(clampThinkingLevel(flash, 'off')).toBe('off');
    expect(clampThinkingLevel(flash, 'medium')).toBe('medium');

    const glm = providerRegistration({
      api: 'openai-completions',
      baseUrl: 'https://beeftv.cn/v1',
      modelId: 'glm-5.3-flash',
      reasoningEfforts: ['minimal', 'low', 'medium', 'high'],
    }).models[0];
    expect(getSupportedThinkingLevels(glm)).toEqual(['minimal', 'low', 'medium', 'high']);
    expect(clampThinkingLevel(glm, 'off')).toBe('minimal');

    const qwen = providerRegistration({
      api: 'openai-completions',
      baseUrl: 'https://beeftv.cn/v1',
      modelId: 'qwen3.8-omni-flash',
      reasoningEfforts: ['none', 'minimal', 'low', 'medium', 'high'],
    }).models[0];
    expect(qwen.compat).toMatchObject({ thinkingFormat: 'qwen', supportsReasoningEffort: true });
    expect(getSupportedThinkingLevels(qwen)).toEqual(['off', 'minimal', 'low', 'medium', 'high']);

    const nonReasoning = providerRegistration({
      api: 'openai-completions',
      baseUrl: 'https://beeftv.cn/v1',
      modelId: 'custom-non-reasoning',
      reasoningEfforts: ['none'],
    }).models[0];
    expect(nonReasoning.reasoning).toBe(false);
    expect(getSupportedThinkingLevels(nonReasoning)).toEqual(['off']);
  });

  test('wire payloads for deepseek-v4-pro and qwen3.8-omni-flash obey server-declared efforts without escalating low to high', async () => {
    const seen = [];
    const server = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      seen.push(JSON.parse(body));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: ' + JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }] }) + '\n\n');
      res.write('data: ' + JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n');
      res.end('data: [DONE]\n\n');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}/v1`;
    try {
      const dsPro = providerRegistration({
        api: 'openai-completions',
        baseUrl,
        modelId: 'deepseek-v4-pro',
        reasoningEfforts: ['none', 'minimal', 'low', 'medium', 'high'],
      }).models[0];
      const modelBase = { ...dsPro, api: 'openai-completions', provider: 'beeftv', baseUrl };
      const ctx = { messages: [{ role: 'user', content: 'hi', timestamp: Date.now() }] };

      for (const reasoning of ['off', 'low', 'medium']) {
        const s = streamOpenAICompletions(modelBase, ctx, { apiKey: 'sk-test', reasoning });
        for await (const _ of s) { /* consume */ }
      }

      expect(seen[0].thinking).toEqual({ type: 'disabled' });
      expect(seen[0].reasoning_effort).toBeUndefined();
      expect(seen[1].thinking).toEqual({ type: 'enabled' });
      expect(seen[1].reasoning_effort).toBe('low');
      expect(seen[2].thinking).toEqual({ type: 'enabled' });
      expect(seen[2].reasoning_effort).toBe('medium');

      const qwen = providerRegistration({
        api: 'openai-completions',
        baseUrl,
        modelId: 'qwen3.8-omni-flash',
        reasoningEfforts: ['none', 'minimal', 'low', 'medium', 'high'],
      }).models[0];
      const qwenBase = { ...qwen, api: 'openai-completions', provider: 'beeftv', baseUrl };
      for (const reasoning of ['off', 'low']) {
        const s = streamOpenAICompletions(qwenBase, ctx, { apiKey: 'sk-test', reasoning });
        for await (const _ of s) { /* consume */ }
      }
      expect(seen[3].enable_thinking).toBe(false);
      expect(seen[3].reasoning_effort).toBeUndefined();
      expect(seen[4].enable_thinking).toBe(true);
      expect(seen[4].reasoning_effort).toBe('low');
    } finally {
      server.close();
    }
  });

  test('anthropic adaptive and google-generative-ai honor protocol thinking constraints with server-declared efforts', async () => {
    const captured = [];
    const ctx = { messages: [{ role: 'user', content: 'hi', timestamp: Date.now() }] };

    // 1. Anthropic adaptive model with 5-level server declaration must not emit effort="minimal"
    const claudeReg = providerRegistration({
      api: 'anthropic-messages',
      baseUrl: 'https://relay.example.com',
      modelId: 'claude-sonnet-4-6',
      reasoningEfforts: ['none', 'minimal', 'low', 'medium', 'high'],
    }).models[0];
    expect(getSupportedThinkingLevels(claudeReg)).toEqual(['off', 'low', 'medium', 'high']);
    expect(clampThinkingLevel(claudeReg, 'minimal')).toBe('low');

    const claudeModel = { ...claudeReg, api: 'anthropic-messages', provider: 'beeftv', baseUrl: 'http://127.0.0.1:1' };
    const ac1 = new AbortController();
    const s1 = streamAnthropicMessages(claudeModel, ctx, {
      apiKey: 'sk-test',
      reasoning: clampThinkingLevel(claudeReg, 'minimal'),
      signal: ac1.signal,
      onPayload: (payload) => {
        captured.push(payload);
        ac1.abort();
      },
    });
    for await (const _ of s1) { /* aborted after payload capture */ }
    expect(captured[0]?.output_config?.effort).toBe('low');

    // 2. Google generative AI with xhigh/max in server declaration must not expose or throw on xhigh/max
    const geminiReg = providerRegistration({
      api: 'google-generative-ai',
      baseUrl: 'https://relay.example.com/v1beta',
      modelId: 'gemini-3-flash-preview',
      reasoningEfforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    }).models[0];
    expect(getSupportedThinkingLevels(geminiReg)).toEqual(['off', 'minimal', 'low', 'medium', 'high']);
    expect(clampThinkingLevel(geminiReg, 'max')).toBe('high');

    const geminiModel = { ...geminiReg, api: 'google-generative-ai', provider: 'beeftv', baseUrl: 'http://127.0.0.1:1/v1beta' };
    const ac2 = new AbortController();
    const s2 = streamGoogleGenerativeAI(geminiModel, ctx, {
      apiKey: 'sk-test',
      reasoning: clampThinkingLevel(geminiReg, 'max'),
      signal: ac2.signal,
      onPayload: (payload) => {
        captured.push(payload);
        ac2.abort();
      },
    });
    for await (const _ of s2) { /* aborted after payload capture */ }
    expect(captured[1]?.config?.thinkingConfig?.thinkingLevel).toBe('HIGH');
  });

  test('durable-session-owner clamps persisted thinkingLevel="off" before Pi Durable omits reasoning on always-on models', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beeftv-clamp-durable-'));
    const payloads = [];
    const server = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      payloads.push(JSON.parse(body));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: ' + JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }] }) + '\n\n');
      res.write('data: ' + JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n');
      res.end('data: [DONE]\n\n');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const prevKey = process.env.BEEFTV_AGENT_API_KEY;
    process.env.BEEFTV_AGENT_API_KEY = 'sk-test-durable-clamp';
    try {
      const runtime = await ModelRuntime.create({
        authPath: path.join(dir, 'auth.json'),
        modelsPath: null,
        refreshOnCreate: false,
      });
      runtime.registerProvider('beeftv', providerRegistration({
        api: 'openai-completions',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        modelId: 'glm-5.3-flash',
        reasoningEfforts: ['minimal', 'low', 'medium', 'high'],
      }));
      const models = createModels();
      models.setProvider(runtime.getProvider('beeftv'));

      const store = createDurableSessionStore({
        sessionRoot: path.join(dir, 'sessions'),
        workspaceRoot: path.join(dir, 'workspace'),
        getModels: () => models,
        getModelRef: () => ({ provider: 'beeftv', modelId: 'glm-5.3-flash' }),
        buildTools: () => [],
        authorizeTurn: async () => ({ open: true, canvasId: 'canvas-clamp', permissionMode: 'canvas' }),
        settings: { retry: { maxRetries: 0 } },
        thinkingLevel: 'off',
      });
      try {
        const entry = await store.ensureSession('canvas-clamp');
        await store.configureSession('canvas-clamp', { sessionId: entry.sessionId, thinkingLevel: 'off' });
        const sub = await store.submit(entry, {
          turnId: 'turn-1',
          requestId: 'req-1',
          userText: 'hello',
          content: 'hello',
          revisionBefore: 1,
        });
        await store.wait(entry, sub);
        // GLM 5.3 Flash disallows "off"; durable-session-owner must clamp "off" -> "minimal"
        // before Pi Durable omits reasoning, so the wire payload explicitly sends reasoning_effort="minimal".
        expect(payloads.length).toBe(1);
        expect(payloads[0].reasoning_effort).toBe('minimal');
        // Persisted user preference remains "off" so switching back to a model that supports off keeps it.
        const hist = await store.history('canvas-clamp', entry.sessionId);
        expect(hist.thinkingLevel).toBe('off');
      } finally {
        await store.disposeAll();
      }
    } finally {
      server.close();
      if (prevKey === undefined) delete process.env.BEEFTV_AGENT_API_KEY;
      else process.env.BEEFTV_AGENT_API_KEY = prevKey;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
