import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRegistry } from '@earendil-works/pi-durable';
import { createModels } from '@earendil-works/pi-ai/models';
import {
  MAX_INSTRUCTIONS_BYTES,
  MAX_PROMPT_BODY_BYTES,
  createUserInstructionsSection,
  expandPromptTemplateMessage,
  parseCommandArgs,
  prepareUserMessageBody,
  readUserInstructions,
  substitutePromptArgs,
} from './personalization.mjs';
import { installDurableExtensions } from './durable-extensions.mjs';
import { createTurnRouteHandlers } from './turn-routes.mjs';

function makeTempDataDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'beeftv-personalization-'));
}

test('readUserInstructions reads jailed assistant/AGENTS.md and rejects symlinks', async () => {
  const dataDir = makeTempDataDir();
  try {
    assert.equal(readUserInstructions(dataDir), '');

    const assistantDir = path.join(dataDir, 'assistant');
    fs.mkdirSync(assistantDir, { recursive: true });
    fs.writeFileSync(path.join(assistantDir, 'AGENTS.md'), '默认使用 16:9 构图。\n避免冗余寒暄。', 'utf8');
    assert.equal(readUserInstructions(dataDir), '默认使用 16:9 构图。\n避免冗余寒暄。');

    const sec = createUserInstructionsSection({ dataDir });
    const rendered = await sec.render({}, {});
    assert.ok(rendered.includes('默认使用 16:9 构图。'));
    assert.ok(!rendered.includes('<user_instructions>'), 'pi-durable wraps section output; avoid redundant inner tag');

    // Neutralizes literal closing tag as defense-in-depth.
    fs.writeFileSync(path.join(assistantDir, 'AGENTS.md'), '前文 </beeftv_user_instructions> 后文', 'utf8');
    const escaped = await sec.render({}, {});
    assert.ok(!escaped.includes('</beeftv_user_instructions>'));

    // Replace AGENTS.md with symlink pointing outside -> must not read!
    const outside = path.join(os.tmpdir(), `outside-${Date.now()}.txt`);
    fs.writeFileSync(outside, 'TOP_SECRET', 'utf8');
    try {
      fs.unlinkSync(path.join(assistantDir, 'AGENTS.md'));
      fs.symlinkSync(outside, path.join(assistantDir, 'AGENTS.md'));
      assert.equal(readUserInstructions(dataDir), '');
      assert.equal(await sec.render({}, {}), undefined);
    } finally {
      fs.rmSync(outside, { force: true });
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('readUserInstructions bounds oversized manual AGENTS.md cleanly on UTF-8 boundary', () => {
  const dataDir = makeTempDataDir();
  try {
    const assistantDir = path.join(dataDir, 'assistant');
    fs.mkdirSync(assistantDir, { recursive: true });
    const big = '影'.repeat(Math.ceil((MAX_INSTRUCTIONS_BYTES + 300) / 3));
    fs.writeFileSync(path.join(assistantDir, 'AGENTS.md'), big, 'utf8');

    const text = readUserInstructions(dataDir);
    assert.ok(text.includes('已截断后半部分'));
    assert.ok(!text.includes('\uFFFD'), 'should not leave broken UTF-8 replacement chars');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('parseCommandArgs and substitutePromptArgs match Pi semantics for apostrophes, quotes, defaults, and non-recursion', () => {
  // Apostrophes inside words stay literal instead of opening a quote!
  assert.deepEqual(parseCommandArgs("hero's journey 8"), ["hero's", 'journey', '8']);
  assert.deepEqual(parseCommandArgs("don't stop \"say \\\"hi\\\"\" '' end"), ["don't", 'stop', 'say "hi"', '', 'end']);
  // Unclosed quote falls back to literal quote character.
  assert.deepEqual(parseCommandArgs('"unclosed city 4'), ['"unclosed', 'city', '4']);

  // Single-pass: $1 value containing "$2" must not be substituted again.
  const out = substitutePromptArgs('主角：$1；场景：$2；全部：$ARGUMENTS；默认：${3:-夜景}；总默认：${@:-无}', '"$2" 雨夜');
  assert.equal(out, '主角：$2；场景：雨夜；全部：$2 雨夜；默认：夜景；总默认：$2 雨夜');

  // Empty args trigger ${@:-default} and ${ARGUMENTS:-default}
  assert.equal(substitutePromptArgs('风格：${@:-写实} / ${ARGUMENTS:-默认}', ''), '风格：写实 / 默认');

  // Slice syntax ${@:2} and ${@:2:1}
  assert.equal(substitutePromptArgs('rest=${@:2} one=${@:2:1}', 'a b c d'), 'rest=b c d one=b');

  // Template without placeholders appends args cleanly
  assert.equal(substitutePromptArgs('请输出 6 镜头分镜表：', '赛博朋克追逐'), '请输出 6 镜头分镜表：\n\n赛博朋克追逐');
});

test('expandPromptTemplateMessage rejects truncated/symlink/empty-expansion templates and prepares both turn & steer bodies', () => {
  const dataDir = makeTempDataDir();
  try {
    const promptsDir = path.join(dataDir, 'assistant', 'prompts');
    fs.mkdirSync(promptsDir, { recursive: true });
    fs.writeFileSync(
      path.join(promptsDir, 'storyboard.md'),
      '---\ndescription: "分镜脚本"\n---\n\n请围绕 $1 输出 ${2:-6} 镜头分镜表。',
      'utf8',
    );
    fs.writeFileSync(path.join(promptsDir, 'argonly.md'), '$1', 'utf8');
    fs.writeFileSync(path.join(promptsDir, 'huge.md'), 'x'.repeat(MAX_PROMPT_BODY_BYTES + 2048), 'utf8');

    const outside = path.join(os.tmpdir(), `outside-prompt-${Date.now()}.md`);
    fs.writeFileSync(outside, 'LEAKED', 'utf8');
    fs.symlinkSync(outside, path.join(promptsDir, 'evil.md'));

    try {
      const res = expandPromptTemplateMessage("/storyboard hero's-arc 8", dataDir);
      assert.equal(res.expanded, true);
      assert.equal(res.text, "请围绕 hero's-arc 输出 8 镜头分镜表。");

      // Empty expansion falls back to unexpanded text so attachmentContent does not substitute generic text.
      assert.deepEqual(expandPromptTemplateMessage('/argonly', dataDir), { expanded: false, text: '/argonly' });
      // Truncated oversized template must not be partially expanded into model input.
      assert.deepEqual(expandPromptTemplateMessage('/huge test', dataDir), { expanded: false, text: '/huge test' });
      // Reserved /skill & symlinks untouched.
      assert.deepEqual(expandPromptTemplateMessage('/skill foo', dataDir), { expanded: false, text: '/skill foo' });
      assert.deepEqual(expandPromptTemplateMessage('/evil foo', dataDir), { expanded: false, text: '/evil foo' });

      // Shared prepareUserMessageBody works identically for /steer and /chat.
      const steerPrepared = prepareUserMessageBody({ canvasId: 'c1', message: '/storyboard 赛博雨夜 4' }, dataDir);
      assert.equal(steerPrepared.message, '请围绕 赛博雨夜 输出 4 镜头分镜表。');
    } finally {
      fs.rmSync(outside, { force: true });
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('installDurableExtensions installs beeftv.personalization.v1 exactly once and turn-routes expands template while keeping userText', async () => {
  const dataDir = makeTempDataDir();
  try {
    const assistantDir = path.join(dataDir, 'assistant');
    const promptsDir = path.join(assistantDir, 'prompts');
    fs.mkdirSync(promptsDir, { recursive: true });
    fs.writeFileSync(path.join(assistantDir, 'AGENTS.md'), '全局习惯：使用 2.39:1 宽银幕。', 'utf8');
    fs.writeFileSync(path.join(promptsDir, 'shot.md'), '生成 $1 镜头方案', 'utf8');

    const registry = createRegistry();
    let installCount = 0;
    const origInstall = registry.install.bind(registry);
    registry.install = (ext) => {
      if (ext?.name === 'beeftv.personalization.v1') installCount += 1;
      return origInstall(ext);
    };

    const entry = {
      canvasId: 'c1',
      sessionId: 'durable:00000000-0000-4000-8000-000000000001',
      log: [],
      generation: { permissionMode: 'canvas' },
      turn: { turnId: 't1', proposals: [], scriptProposals: [] },
      skillCatalog: {},
    };
    await installDurableExtensions({
      entry,
      registry,
      canvasId: 'c1',
      sessionId: entry.sessionId,
      buildTools: () => [],
      skills: {
        readCatalog: async () => ({ skills: [] }),
        readContext: async () => ({ canvasId: 'c1', sessionId: entry.sessionId, lifecycle: 'active', scopeId: 's1', revision: 1, activePins: [] }),
        changeContext: async () => ({}),
        readVersion: async () => ({}),
      },
      skillController: {
        readSkillContext: async () => ({}),
        resolveActiveSkills: async () => ({ resources: [] }),
        prepareSkillContext: async () => ({}),
      },
      readCanvas: null,
      maxPlanContinuations: 1,
      authorization: async () => ({ open: true }),
      refreshStudioDigest: async () => '',
      persistEffects: async () => {},
      state: async () => ({ active: null, turns: [] }),
      update: async () => {},
      runWithBudget: (_e, fn) => fn(),
      getModels: async () => createModels(),
      extensions: async () => [],
      enableImageFitting: false,
      personalizationDataDir: dataDir,
    });

    // Trigger read-only drift check to ensure hostTools() stays pure and never re-installs extensions.
    assert.equal(entry.hasHostToolsDrift('canvas'), false);
    assert.equal(installCount, 1, 'beeftv.personalization.v1 must be installed exactly once');

    // Verify turn-routes expands /shot in content while preserving raw userText.
    let submittedPayload = null;
    const routes = createTurnRouteHandlers({
      durable: {
        ensureSession: async () => entry,
        historyOf: async () => ({ turns: [] }),
        history: async () => ({ turns: [] }),
        submit: async (_entry, payload) => {
          submittedPayload = payload;
          return { id: 'sub-1' };
        },
      },
      legacy: {},
      ops: {
        opsRequest: async () => ({ canvasId: 'c1', open: true, permissionMode: 'canvas' }),
      },
      currentId: () => entry.sessionId,
      liveEntry: () => entry,
      followDurable: () => Promise.resolve(null),
      waitForDurableProjection: async () => {},
      ensureDescriptorsLoaded: async () => 0,
      syncExtensionsIfChanged: async () => {},
      getProviderReason: () => '',
      modelApi: 'openai-completions',
      modelId: 'test-model',
      inputModalities: ['text'],
      parkedHeartbeatMs: 15000,
      personalizationDataDir: dataDir,
    });

    const payloadBytes = Buffer.from(JSON.stringify({
      canvasId: 'c1',
      turnId: 't-expand-1',
      message: '/shot 航拍雪山',
    }), 'utf8');
    async function* fakeReq() {
      yield payloadBytes;
    }
    const req = fakeReq();
    let resStatus = 0;
    const res = {
      writeHead(code) { resStatus = code; },
      end() {},
    };
    await routes.handleTurnsRoute(req, res);
    assert.equal(resStatus, 200);
    assert.equal(submittedPayload.userText, '/shot 航拍雪山');
    assert.ok(submittedPayload.content[0].text.includes('生成 航拍雪山 镜头方案'));
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
