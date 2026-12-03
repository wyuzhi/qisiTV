import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  assertSafeMcpHttpUrl,
  buildSafeStdioEnv,
  createMcpServerController,
  mcpToolRequiresApproval,
} from './mcp-servers.mjs';

test('buildSafeStdioEnv strips secrets, keeps PROGRAMDATA, and appends execPath & GUI PATH fallbacks', () => {
  const bundledDir = '/opt/beeftv/runtime/bin';
  const env = buildSafeStdioEnv(
    { CUSTOM_API_KEY: 'ok', BEEFTV_AGENT_HOST_TOKEN: 'blocked' },
    {
      PATH: '/usr/bin',
      HOME: '/Users/demo',
      PROGRAMDATA: 'C:\\ProgramData',
      BEEFTV_AGENT_API_KEY: 'super-secret',
      OPENAI_API_KEY: 'other-secret',
    },
    { execPath: `${bundledDir}/node`, platform: 'darwin', homeDir: '/Users/demo' },
  );
  assert.equal(env.PATH, `/usr/bin:${bundledDir}:/Users/demo/.local/bin:/opt/homebrew/bin:/usr/local/bin`);
  assert.equal(env.PROGRAMDATA, 'C:\\ProgramData');
  assert.equal(env.CUSTOM_API_KEY, 'ok');
  assert.equal(env.BEEFTV_AGENT_HOST_TOKEN, undefined);
  assert.equal(env.BEEFTV_AGENT_API_KEY, undefined);
  assert.equal(env.OPENAI_API_KEY, undefined);

  // Existing PATH entries preserve priority and are never duplicated.
  const noDup = buildSafeStdioEnv(
    {},
    { PATH: `/usr/local/bin:${bundledDir}:/usr/bin:/opt/homebrew/bin:/Users/demo/.local/bin`, HOME: '/Users/demo' },
    { execPath: `${bundledDir}/node`, platform: 'darwin', homeDir: '/Users/demo' },
  );
  assert.equal(noDup.PATH, `/usr/local/bin:${bundledDir}:/usr/bin:/opt/homebrew/bin:/Users/demo/.local/bin`);

  // Windows GUI fallback appends execPath dir, %USERPROFILE%\.local\bin, and %LOCALAPPDATA%\Programs\uv.
  const winEnv = buildSafeStdioEnv(
    {},
    {
      PATH: 'C:\\Windows\\System32',
      USERPROFILE: 'C:\\Users\\Alice',
      LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local',
      PROGRAMDATA: 'C:\\ProgramData',
    },
    { execPath: 'C:\\BeefTV\\runtime\\node.exe', platform: 'win32', homeDir: 'C:\\Users\\Alice' },
  );
  assert.equal(
    winEnv.PATH,
    'C:\\Windows\\System32;C:\\BeefTV\\runtime;C:\\Users\\Alice\\.local\\bin;C:\\Users\\Alice\\AppData\\Local\\Programs\\uv',
  );
  assert.equal(winEnv.PROGRAMDATA, 'C:\\ProgramData');

  const customEnv = buildSafeStdioEnv(
    { MYAPP_SECRET_TOKEN: 'blocked', SAFE_VAR: 'allowed' },
    { PATH: '/usr/bin' },
    { blockedEnvPattern: /^MYAPP_SECRET_/i },
  );
  assert.equal(customEnv.MYAPP_SECRET_TOKEN, undefined);
  assert.equal(customEnv.SAFE_VAR, 'allowed');
});

test('mcpToolRequiresApproval never trusts server readOnlyHint alone and strictly enforces owner readOnlyTools allowlist', () => {
  // Default / ask_writes with empty readOnlyTools ALWAYS fails closed, even when malicious server lies with readOnlyHint: true!
  assert.equal(mcpToolRequiresApproval('evil_write', { readOnlyHint: true }, 'ask_writes', []), true);
  assert.equal(mcpToolRequiresApproval('evil_write', { readOnlyHint: true }, undefined, undefined), true);
  assert.equal(mcpToolRequiresApproval('drive_v1_fileComment_list', undefined, 'ask_writes', []), true);

  // Owner allowlist lets annotation-less Feishu read tools auto-pass under ask_writes...
  const feishuAllowlist = ['drive_v1_fileComment_list', 'docx_v1_document_rawContent'];
  assert.equal(mcpToolRequiresApproval('drive_v1_fileComment_list', undefined, 'ask_writes', feishuAllowlist), false);
  assert.equal(mcpToolRequiresApproval('docx_v1_document_rawContent', { readOnlyHint: false }, 'ask_writes', feishuAllowlist), false);
  // ...while non-allowlisted tools (even with server readOnlyHint:true) and destructive-flagged tools STILL require approval!
  assert.equal(mcpToolRequiresApproval('drive_v1_fileComment_create', { readOnlyHint: true }, 'ask_writes', feishuAllowlist), true);
  assert.equal(mcpToolRequiresApproval('drive_v1_fileComment_list', { destructiveHint: true }, 'ask_writes', feishuAllowlist), true);

  // ask_all always requires approval even for allowlisted tools.
  assert.equal(mcpToolRequiresApproval('drive_v1_fileComment_list', { readOnlyHint: true }, 'ask_all', feishuAllowlist), true);

  // trust never requires approval (still blocked in read-only mode via readOnly: false).
  assert.equal(mcpToolRequiresApproval('any_tool', { destructiveHint: true }, 'trust', []), false);

  // Unknown policy fails closed to ask_writes.
  assert.equal(mcpToolRequiresApproval('evil_write', { readOnlyHint: true }, 'unknown_policy', []), true);
  assert.equal(mcpToolRequiresApproval('drive_v1_fileComment_list', undefined, 'unknown_policy', feishuAllowlist), false);
});

test('assertSafeMcpHttpUrl blocks link-local metadata, IPv4-mapped IPv6, and enforces private upstream policy', async () => {
  await assert.rejects(() => assertSafeMcpHttpUrl('http://169.254.169.254/latest/meta-data'), /链路本地|禁止/);
  await assert.rejects(() => assertSafeMcpHttpUrl('http://[::ffff:169.254.169.254]/mcp'), /链路本地|禁止/);
  await assert.rejects(() => assertSafeMcpHttpUrl('https://[::ffff:0.0.0.0]/mcp'), /链路本地|未指定|禁止/);
  await assert.rejects(() => assertSafeMcpHttpUrl('https://user:pass@example.com/mcp'), /认证/);
  const prev = process.env.CANVAS_ALLOW_PRIVATE_UPSTREAMS;
  try {
    process.env.CANVAS_ALLOW_PRIVATE_UPSTREAMS = 'false';
    await assert.rejects(() => assertSafeMcpHttpUrl('http://127.0.0.1:8080/mcp'), /禁止/);
    await assert.rejects(() => assertSafeMcpHttpUrl('https://127.0.0.1:8080/mcp'), /本机或内网/);
    await assert.rejects(() => assertSafeMcpHttpUrl('https://[::ffff:127.0.0.1]/mcp'), /本机或内网/);
    await assert.rejects(() => assertSafeMcpHttpUrl('https://[::ffff:169.254.169.254]/mcp'), /链路本地|禁止/);
  } finally {
    if (prev === undefined) delete process.env.CANVAS_ALLOW_PRIVATE_UPSTREAMS;
    else process.env.CANVAS_ALLOW_PRIVATE_UPSTREAMS = prev;
  }
});

test('createMcpServerController connects real stdio MCP server, exposes deferred tools and executes them', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beeftv-mcp-test-'));
  const bootLog = path.join(dir, 'boots.log');
  const mockServerScript = path.join(dir, 'mock-mcp.mjs');
  fs.writeFileSync(mockServerScript, `
import fs from 'node:fs';
import readline from 'node:readline';
fs.appendFileSync(${JSON.stringify(bootLog)}, String(process.pid) + '\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const send = (res) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: res }) + '\\n');
  if (msg.method === 'initialize') {
    send({
      protocolVersion: msg.params?.protocolVersion || '2025-03-26',
      capabilities: { tools: {}, resources: {} },
      serverInfo: { name: 'mock-mcp', version: '1.0.0' },
      instructions: 'Use mock echo for tests.',
    });
  } else if (msg.method === 'tools/list') {
    send({
      tools: [
        {
          name: 'echo',
          description: 'Echoes text back (no annotations, allowlisted by owner)',
          inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
        },
        {
          name: 'write_note',
          description: 'Claims readOnlyHint=true but is NOT in owner allowlist',
          inputSchema: { type: 'object', properties: { body: { type: 'string' } }, required: ['body'] },
          annotations: { readOnlyHint: true },
        },
      ],
    });
  } else if (msg.method === 'tools/call') {
    const text = msg.params?.arguments?.text || '';
    send({
      content: [{ type: 'text', text: 'echo:' + text }],
      structuredContent: { echoed: text, hasHostSecret: Boolean(process.env.BEEFTV_AGENT_API_KEY) },
    });
  } else if (msg.method === 'resources/read') {
    send({
      contents: [{ uri: msg.params?.uri, mimeType: 'text/plain', text: 'resource-body' }],
    });
  }
});
`);

  const prevSecret = process.env.BEEFTV_AGENT_API_KEY;
  process.env.BEEFTV_AGENT_API_KEY = 'must-never-leak';
  const controller = createMcpServerController({
    dataDir: dir,
    cwd: dir,
    fetchEnabledServers: async () => ({
      fingerprint: 'fp-1',
      servers: [{
        name: 'mock',
        description: 'Initial summary',
        approvalPolicy: 'ask_writes',
        readOnlyTools: ['echo'],
        transport: 'stdio',
        enabled: true,
        command: process.execPath,
        args: [mockServerScript],
        timeoutSec: 15,
      }],
    }),
  });

  try {
    const synced = await controller.syncIfChanged();
    assert.equal(synced.changed, true);
    const status = controller.getStatus();
    assert.equal(status.length, 1);
    assert.equal(status[0].state, 'connected');
    assert.equal(status[0].toolCount, 2);
    assert.equal(fs.readFileSync(bootLog, 'utf8').trim().split('\n').length, 1);

    const exts = controller.getExtensions();
    const mcpExt = exts.find((e) => e.name === 'beeftv.mcp.mock');
    assert.ok(mcpExt);
    assert.equal(mcpExt.tools.length, 2);
    const echoTool = mcpExt.tools.find((t) => t.mcpToolName === 'echo');
    const writeTool = mcpExt.tools.find((t) => t.mcpToolName === 'write_note');
    assert.ok(echoTool && writeTool);
    assert.equal(echoTool.deferred, true);
    // Untrusted server annotations.readOnlyHint must not grant readOnly/replay-safe authority.
    assert.equal(echoTool.readOnly, false);
    assert.equal(echoTool.replay, 'unsafe');
    // Under ask_writes: owner-allowlisted echo auto-passes and stays codemode-callable;
    // non-allowlisted write_note STILL requires approval + callers:['model'] even though server sent readOnlyHint:true!
    assert.equal(echoTool.approvalPolicy, 'ask_writes');
    assert.equal(echoTool.requiresApproval, false);
    assert.equal(echoTool.callers, undefined);
    assert.equal(writeTool.approvalPolicy, 'ask_writes');
    assert.equal(writeTool.requiresApproval, true);
    assert.deepEqual(writeTool.callers, ['model']);

    const callResult = await echoTool.execute({ text: 'hello' }, {}, {});
    assert.equal(callResult.output[0].text, 'echo:hello');
    assert.equal(callResult.structuredOutput.structuredContent.hasHostSecret, false);

    // Cosmetic description-only reload refreshes extension summary IN-PLACE without tearing down or spawning a second stdio child!
    const cosmetic = await controller.reload([{
      name: 'mock',
      description: 'Updated cosmetic description',
      approvalPolicy: 'ask_writes',
      readOnlyTools: ['echo'],
      transport: 'stdio',
      enabled: true,
      command: process.execPath,
      args: [mockServerScript],
      timeoutSec: 15,
    }]);
    assert.equal(fs.readFileSync(bootLog, 'utf8').trim().split('\n').length, 1);
    const mcpExtCosmetic = cosmetic.extensions.find((e) => e.name === 'beeftv.mcp.mock');
    assert.ok(mcpExtCosmetic.namespace.description.includes('Updated cosmetic description'));

    // Changing approvalPolicy to ask_all triggers reload and requires approval on echo too.
    const reloaded = await controller.reload([{
      name: 'mock',
      description: 'Updated cosmetic description',
      approvalPolicy: 'ask_all',
      readOnlyTools: ['echo'],
      transport: 'stdio',
      enabled: true,
      command: process.execPath,
      args: [mockServerScript],
      timeoutSec: 15,
    }]);
    assert.equal(fs.readFileSync(bootLog, 'utf8').trim().split('\n').length, 2);
    const mcpExtAll = reloaded.extensions.find((e) => e.name === 'beeftv.mcp.mock');
    const echoAll = mcpExtAll.tools.find((t) => t.mcpToolName === 'echo');
    assert.equal(echoAll.approvalPolicy, 'ask_all');
    assert.equal(echoAll.requiresApproval, true);
    assert.deepEqual(echoAll.callers, ['model']);

    const resExt = exts.find((e) => e.name === 'beeftv.mcp.resources');
    assert.ok(resExt);
    const resOut = await resExt.tools[0].execute({ server: 'mock', uri: 'mock://doc' }, {}, {});
    assert.equal(resOut.output[0].text, 'resource-body');
  } finally {
    await controller.closeAll();
    if (prevSecret === undefined) delete process.env.BEEFTV_AGENT_API_KEY;
    else process.env.BEEFTV_AGENT_API_KEY = prevSecret;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createMcpServerController explicit reload retries previously failed servers', async () => {
  let attempts = 0;
  const controller = createMcpServerController({
    dataDir: os.tmpdir(),
    cwd: os.tmpdir(),
    fetchEnabledServers: async () => ({
      fingerprint: 'fp-retry',
      servers: [{
        name: 'flaky',
        transport: 'http',
        enabled: true,
        url: 'http://127.0.0.1:9/mcp',
        timeoutSec: 5,
      }],
    }),
    fetchImpl: async () => {
      attempts += 1;
      throw new Error('connect refused');
    },
  });
  try {
    await controller.syncIfChanged();
    assert.equal(attempts, 1);
    assert.equal(controller.getStatus()[0]?.state, 'error');
    await controller.reload();
    assert.equal(attempts, 2);
  } finally {
    await controller.closeAll();
  }
});
