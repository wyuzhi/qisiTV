import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import fsPromises from 'node:fs/promises'
import { createServer, request as httpRequest } from 'node:http'
import { register, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import * as runtime from './runtime.js'
import { createAwaitRunner } from './await-runner.js'
import { approvalReason, awaitWakeText, defaultPluginSettings, ecosystemApprovalOps, embeddedDocument, guidedPrompt, normalizeSettings, publicContext, rememberQuote, requiresGenerationApproval, resolveEffectiveCall, runtimeRecord, stepLimitNotice, submittedTaskIds, taskOutcome, unknownCatalogReason, unsafeOperation, validatedSettingsPatch, waitOutcome } from './runtime.js'
// DSH supplies its MCP client package when it loads the plugin. The Host only hands it to
// ctx.plugin, which the tests provide, so an inert module stands in for it.
register(`data:text/javascript,${encodeURIComponent(`export async function resolve(specifier, context, next) {
  if (specifier === '@deepseek-ai/dsh-mcp-client') return { url: 'data:text/javascript,export default {}', shortCircuit: true }
  return next(specifier, context)
}`)}`)
const host = await import('./host.js')
const { readOnlyToolNames } = await import('./connection.js')

const originalAccess = fsPromises.access
const originalExecFile = childProcess.execFile
const isLinux = process.platform === 'linux'
const bundledExecutable = fileURLToPath(new URL(isLinux ? './runtime/BeefTV-linux/BeefTV' : './runtime/Contents/MacOS/BeefTV', import.meta.url))
const localExecutable = isLinux ? '/opt/beeftv/BeefTV-linux/BeefTV' : '/Applications/BeefTV.app/Contents/MacOS/BeefTV'
const localCLI = isLinux ? '/opt/beeftv/BeefTV-linux/cli/beeftv' : '/Applications/BeefTV.app/Contents/MacOS/cli/beeftv'
const expectedLaunchCall = isLinux
  ? { command: '/opt/beeftv/BeefTV-linux/BeefTV', args: [] }
  : { command: '/usr/bin/open', args: ['-a', '/Applications/BeefTV.app'] }

test('runtime readiness only accepts loopback bridges and complete credentials', () => {
  assert.throws(() => runtimeRecord({ bridgeURL: 'https://example.com', bridgeToken: 'x' }))
  assert.throws(() => runtimeRecord({ bridgeURL: 'http://127.0.0.1:1234', bridgeToken: '' }))
  assert.equal(runtimeRecord({ bridgeURL: 'http://127.0.0.1:1234', bridgeToken: 'private', baseURL: 'http://127.0.0.1:1235/api', version: '2.1.6' }).version, '2.1.6')
})

test('embedded document config carries no runtime credentials and escapes script delimiters', () => {
  const html = embeddedDocument('<html><head><base href="/" /></head><body></body></html>', '/beeftv/app/abc', '</script>')
  assert.ok(html.includes('"apiBase":"/beeftv/app/abc/api"'))
  assert.ok(!html.includes('"parentOrigin":"</script>"'))
  assert.ok(html.includes('<base href="/beeftv/app/abc/">'))
  assert.ok(!html.includes('<base href="/" />'))
  assert.ok(html.includes('html .app-workspace-shell:has(.assets-library-page) .app-workspace-main-row{z-index:auto}'))
})

test('canvas context accepts only bounded public view metadata', () => {
  assert.deepEqual(publicContext({ route: '/canvas/a', canvasId: 'a', selectedNodeIds: ['n'], token: 'secret' }), { route: '/canvas/a', canvasId: 'a', selectedNodeIds: ['n'] })
  assert.throws(() => publicContext({ route: 'https://example.com' }))
})

test('generation submission and the business gateway require DSH approval', () => {
  const catalog = [
    { id: 'canvas.generation.propose', readOnly: true, replay: 'safe' },
    { id: 'canvas.search', readOnly: true, replay: 'safe' },
  ]
  assert.equal(requiresGenerationApproval('mcp__beeftv__canvas_generation_submit_ab092b275e46'), true)
  assert.equal(requiresGenerationApproval('mcp__beeftv__business_call_ab092b275e46'), true)
  assert.equal(requiresGenerationApproval('mcp__beeftv__canvas_generation_propose_ab092b275e46', {}, [], catalog), false)
  assert.equal(requiresGenerationApproval('mcp__beeftv__canvas_search_ab092b275e46', {}, [], catalog), false)
  assert.equal(requiresGenerationApproval('mcp__other__canvas_generation_submit_ab092b275e46'), false)
})

test('a missing operation catalog fails closed for every tool but the known free reads', () => {
  // 切换或释放窗口里 current 为空、目录读不到：未来新增的付费操作和普通读取都不能直接放行。
  assert.equal(requiresGenerationApproval('mcp__beeftv__canvas_generation_extend_ab092b275e46', {}), true)
  assert.equal(requiresGenerationApproval('mcp__beeftv__canvas_generation_extend', {}), true)
  assert.equal(requiresGenerationApproval('mcp__beeftv__canvas_get_ab092b275e46', {}), true)
  assert.equal(requiresGenerationApproval('mcp__beeftv__business_call_ab092b275e46', { tool: 'business_get_assets' }), true)
  // 已知不产生费用的工具照旧放行。
  assert.equal(requiresGenerationApproval('mcp__beeftv__business_list_ab092b275e46', {}), false)
  assert.equal(requiresGenerationApproval('mcp__beeftv__canvas_generation_propose_ab092b275e46', {}), false)
  // 目录存在但为空，说明目录已经加载，按目录判断而不是按不可用处理。
  assert.equal(requiresGenerationApproval('mcp__beeftv__canvas_get_ab092b275e46', {}, [], []), false)
  // 审批卡不能把目录不可用说成可能免费。
  assert.equal(approvalReason('mcp__beeftv__canvas_generation_extend_ab092b275e46', {}), unknownCatalogReason)
  assert.equal(approvalReason('mcp__beeftv__business_call_ab092b275e46', { tool: 'business_get_assets' }), unknownCatalogReason)
})

test('a catalog that marks paid generators covers regenerate with or without the hash suffix', () => {
  const operations = [
    { id: 'canvas.get', readOnly: true, replay: 'safe' },
    { id: 'canvas.generation.submit', readOnly: false, replay: 'safe', submitsGeneration: true },
    { id: 'canvas.generation.regenerate', readOnly: false, replay: 'safe', submitsGeneration: true },
  ]
  assert.equal(requiresGenerationApproval('mcp__beeftv__canvas_generation_regenerate_ab092b275e46', {}, [], operations), true)
  assert.equal(requiresGenerationApproval('mcp__beeftv__canvas_generation_regenerate', {}, [], operations), true)
  assert.equal(requiresGenerationApproval('mcp__beeftv__canvas_generation_submit_ab092b275e46', {}, [], operations), true)
  assert.equal(requiresGenerationApproval('mcp__beeftv__canvas_get_ab092b275e46', {}, [], operations), false)
  // 旧后端没有 submitsGeneration 字段时，仍然按工具名认 submit。
  const legacy = [{ id: 'canvas.generation.submit', readOnly: false }, { id: 'canvas.generation.regenerate', readOnly: false }]
  assert.equal(requiresGenerationApproval('mcp__beeftv__canvas_generation_submit_ab092b275e46', {}, [], legacy), true)
  assert.equal(requiresGenerationApproval('mcp__beeftv__canvas_generation_regenerate_ab092b275e46', {}, [], legacy), true)
  // 目录读不到（切换或释放窗口）时，已知付费操作仍按名审批，不能 fail open。
  assert.equal(requiresGenerationApproval('mcp__beeftv__canvas_generation_regenerate_ab092b275e46', {}), true)
  // 目录只写了 submitsGeneration: false 的普通写操作不弹付费审批。
  const explicit = [{ id: 'canvas.node.update', readOnly: false, submitsGeneration: false }]
  assert.equal(requiresGenerationApproval('mcp__beeftv__canvas_node_update_ab092b275e46', {}, [], explicit), false)
  // 目录里有 submitsGeneration 字段但 submit 条目缺失或漏标时，submit 仍按工具名审批。
  assert.equal(requiresGenerationApproval('mcp__beeftv__canvas_generation_submit_ab092b275e46', {}, [], explicit), true)
  // 未来新增的付费操作不靠名字兜底：目录标了 submitsGeneration 就必须审批。
  const future = [{ id: 'canvas.generation.extend', readOnly: false, submitsGeneration: true }]
  assert.equal(requiresGenerationApproval('mcp__beeftv__canvas_generation_extend_ab092b275e46', {}, [], future), true)
  assert.equal(requiresGenerationApproval('mcp__beeftv__canvas_generation_extend', {}, [], future), true)
})

test('only trusted catalog metadata exempts a read-only business call from additional approval', () => {
  const name = 'mcp__beeftv__business_call_ab092b275e46'
  const catalog = [
    { id: 'business_get_assets', readOnly: true, submitsGeneration: false },
    { id: 'business_post_tasks', readOnly: false, submitsGeneration: true },
    { id: 'business_put_canvas_projects_id', readOnly: false, submitsGeneration: false },
    { id: 'business_get_generation', readOnly: true, submitsGeneration: true },
  ]
  // 业务目录已加载（操作目录为空），只按业务目录的只读标记判断。
  assert.equal(requiresGenerationApproval(name, { tool: 'business_get_assets' }, catalog, []), false)
  assert.equal(requiresGenerationApproval(name, { tool: 'business_post_tasks', readOnly: true, submitsGeneration: false }, catalog, []), true)
  assert.equal(requiresGenerationApproval(name, { tool: 'business_put_canvas_projects_id', readOnly: true }, catalog, []), true)
  assert.equal(requiresGenerationApproval(name, { tool: 'business_get_generation' }, catalog, []), true)
  assert.equal(requiresGenerationApproval(name, { tool: 'business_get_unknown', readOnly: true }, catalog, []), true)
  assert.equal(requiresGenerationApproval(name, { tool: 'business_get_assets', readOnly: true }), true)
})

test('paid review reads ask for approval and name only the inspected segment and model', () => {
  const operations = [
    { id: 'canvas.get', readOnly: true, replay: 'safe' },
    { id: 'media.review', readOnly: true, replay: 'unsafe' },
    { id: 'canvas.create', readOnly: false, replay: 'unsafe' },
  ]
  const review = 'mcp__beeftv__media_review_ab092b275e46'
  assert.equal(requiresGenerationApproval(review, { startMs: 0, endMs: 5000 }, [], operations), true)
  assert.equal(requiresGenerationApproval('mcp__beeftv__canvas_get_ab092b275e46', {}, [], operations), false)
  // A catalog without replay metadata still asks for the known paid review, never fails open.
  assert.equal(requiresGenerationApproval(review, {}, [], []), true)
  assert.equal(requiresGenerationApproval(review, {}, [], [{ id: 'media.review', readOnly: true }]), true)
  assert.equal(requiresGenerationApproval(review, {}, [], [{ id: 'media.review' }]), true)
  assert.equal(requiresGenerationApproval(review, {}, [], [{ id: 'media.review', readOnly: false }]), true)
  assert.equal(requiresGenerationApproval('mcp__beeftv__canvas_get_ab092b275e46', {}, [], [{ id: 'canvas.get', readOnly: true }]), false)
  assert.equal(approvalReason(review, { startMs: 1500, endMs: 6500 }, [], new Map(), operations), '审片会调用审片模型，可能收费。片段：1.5–6.5 秒。')
  assert.equal(approvalReason(review, { startMs: 5000, endMs: 2000, model: 'review-model' }, [], new Map(), operations), '审片会调用审片模型，可能收费。模型：review-model。')
  assert.match(approvalReason('mcp__beeftv__canvas_create_ab092b275e46', {}, [], new Map(), operations), /未识别的业务操作/)
})

// The shape canvas.generation.propose returns through the BeefTV MCP server.
const imageTarget = (nodeId, count, amount) => ({
  kind: 'image', model: 'dola-seedream-5-0-flash-260915', nodeId, parameters: { count, size: '2K' }, estimate: { amount, text: `预计 ¥${amount}` },
})
function proposeResult(proposalId, quote = {}) {
  const result = {
    proposalId, kind: 'image', model: 'dola-seedream-5-0-flash-260915',
    estimate: { amount: 0.0122, text: '预计费用：¥0.0122' },
    targets: [imageTarget('node-1', '1', 0.0122)],
    ...quote,
  }
  return { content: [{ type: 'text', text: JSON.stringify({ op: 'canvas.generation.propose', result }) }] }
}

test('the approval card names the model, amount and price of the nodes this submission sends', () => {
  const quotes = new Map()
  const propose = 'mcp__beeftv__canvas_generation_propose_ab092b275e46'
  rememberQuote(quotes, propose, proposeResult('gp-image', {
    targets: [imageTarget('shot-1', '2', 0.0244), imageTarget('shot-2', undefined, 0.0122)],
    estimate: { text: '预计费用：¥0.0366。' },
  }))
  rememberQuote(quotes, propose, proposeResult('gp-video', {
    kind: 'video', estimate: {},
    targets: [{ kind: 'video', model: 'seedance-2.0-fast', nodeId: 'clip-1' }, { kind: 'video', model: 'seedance-2.0-fast', nodeId: 'clip-2' }],
  }))
  const submit = 'mcp__beeftv__canvas_generation_submit_ab092b275e46'
  const reason = args => approvalReason(submit, args, [], quotes)
  assert.equal(reason({ proposalId: 'gp-image', nodeIds: ['shot-1', 'shot-2'] }), 'BeefTV 将生成 3 张图片（dola-seedream-5-0-flash-260915）。预计费用：¥0.0366。')
  // Retrying one failed node shows that node's own quote, not the whole proposal's total.
  assert.equal(reason({ proposalId: 'gp-image', nodeIds: ['shot-2'] }), 'BeefTV 将生成 1 张图片（dola-seedream-5-0-flash-260915）。预计费用：¥0.0122。')
  assert.equal(reason({ proposalId: 'gp-video', nodeIds: ['clip-1', 'clip-2'] }), 'BeefTV 将生成 2 段视频（seedance-2.0-fast）。费用按所选渠道实际计费。')
  for (const args of [{ proposalId: 'gp-unseen', nodeIds: ['shot-1'] }, { proposalId: 'gp-image', nodeIds: ['shot-1', 'other'] }, { proposalId: 'gp-image' }]) {
    assert.match(reason(args), /和已有报价对不上，无法显示费用/)
  }
})

test('the regenerate card says it redos in place and keeps the old result', () => {
  const quotes = new Map()
  const propose = 'mcp__beeftv__canvas_generation_propose_ab092b275e46'
  rememberQuote(quotes, propose, proposeResult('gp-image', {
    targets: [imageTarget('shot-1', '2', 0.0244), imageTarget('shot-2', undefined, 0.0122)],
    estimate: { text: '预计费用：¥0.0366。' },
  }))
  const regenerate = 'mcp__beeftv__canvas_generation_regenerate_ab092b275e46'
  assert.equal(approvalReason(regenerate, { proposalId: 'gp-image', nodeIds: ['shot-1', 'shot-2'] }, [], quotes),
    'BeefTV 将在原节点重新生成并计费，原有结果（如有）会留在素材库。生成 3 张图片（dola-seedream-5-0-flash-260915）。预计费用：¥0.0366。')
  assert.equal(approvalReason(regenerate, { proposalId: 'gp-image', nodeIds: ['shot-2'] }, [], quotes),
    'BeefTV 将在原节点重新生成并计费，原有结果（如有）会留在素材库。生成 1 张图片（dola-seedream-5-0-flash-260915）。预计费用：¥0.0122。')
  const noQuote = approvalReason(regenerate, { proposalId: 'gp-unseen', nodeIds: ['shot-1'] }, [], quotes)
  assert.equal(noQuote, 'BeefTV 将在原节点重新生成并计费，原有结果（如有）会留在素材库。费用按所选渠道实际计费。')
  // 没有报价时只说明计费方式，不能说已经扣费。
  assert.doesNotMatch(noQuote, /已扣费|已经扣费/)
})

test('only successful propose results are kept as quotes, and only the most recent ones', () => {
  const quotes = new Map()
  const propose = 'mcp__beeftv__canvas_generation_propose_ab092b275e46'
  rememberQuote(quotes, propose, { ...proposeResult('gp-failed'), isError: true })
  rememberQuote(quotes, 'mcp__beeftv__canvas_get_ab092b275e46', proposeResult('gp-read'))
  rememberQuote(quotes, 'mcp__other__canvas_generation_propose_ab092b275e46', proposeResult('gp-foreign'))
  rememberQuote(quotes, propose, { content: [{ type: 'text', text: 'not json' }] })
  assert.equal(quotes.size, 0)
  for (let index = 0; index < 60; index++) rememberQuote(quotes, propose, proposeResult(`gp-${index}`))
  assert.equal(quotes.size, 50)
  assert.equal(quotes.has('gp-0'), false)
  assert.equal(quotes.has('gp-59'), true)
})

test('workspace handshake verifies the live build, database readiness and workspace identity', async context => {
  const connection = { bridgeURL: 'http://127.0.0.1:1234', bridgeToken: 'private', version: 'v2.1.6' }
  let health = { ready: true, schema: { ready: true }, build: { version: 'v2.1.6', commit: 'installed' } }
  const requests = []
  context.after(() => context.mock.restoreAll())
  context.mock.method(globalThis, 'fetch', async url => {
    requests.push(url)
    return { ok: true, json: async () => ({ code: 0, data: url.endsWith('/health') ? health : {
      contractVersion: 1, workspace: { id: 'actual-workspace', name: '本地工作区', storage: 'sqlite' }, user: { private: 'excluded' },
    } }) }
  })
  const identity = await runtime.inspectWorkspace(connection)
  assert.equal(identity.workspace.id, 'actual-workspace')
  assert.equal(identity.build.commit, 'installed')
  assert.equal(identity.user, undefined)
  assert.equal(requests.length, 2)
  health = { ...health, ready: false }
  await assert.rejects(() => runtime.inspectWorkspace(connection), /尚未就绪/)
  health = { ...health, ready: true, build: { version: 'v2.2.0' } }
  await assert.rejects(() => runtime.inspectWorkspace(connection), /版本已变化/)
})

// Replaces only the operating-system boundary: executable checks, Info.plist reads, App launches and runtime processes.
function mockRuntimeProcesses(context, { unavailableAttempts = 0, available, launchError, appVersion = '2.2.0', installedVersion = appVersion, installed = true, bundled = true, bridgeURL = 'http://127.0.0.1:1234', realRuntimesDir = null } = {}) {
  const calls = []
  let attempts = 0
  let plistReads = 0
  Object.defineProperty(calls, 'plistReads', { value: () => plistReads })
  context.after(() => {
    context.mock.restoreAll()
    syncBuiltinESMExports()
  })
  context.mock.method(fsPromises, 'access', async (path, mode) => {
    const text = String(path)
    if (realRuntimesDir && text.startsWith(realRuntimesDir)) return originalAccess(path, mode)
    const isLocalPath = text.startsWith('/Applications/') || text.startsWith('/opt/beeftv/') || text.includes('.local/share/beeftv')
    const present = isLocalPath ? installed : bundled
    if (!present) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
  })
  context.mock.method(childProcess, 'execFile', (command, args, options, callback) => {
    if (realRuntimesDir && (command === '/usr/bin/ditto' || command === 'unzip' || command === 'bsdtar' || command === 'tar.exe' || command === 'powershell.exe')) {
      return originalExecFile(command, args, options, callback)
    }
    if (command === '/usr/libexec/PlistBuddy' || command === 'dpkg-query' || (args?.[0] === '--version' && String(command).includes('beeftv'))) {
      plistReads += 1
      const version = typeof installedVersion === 'function' ? installedVersion() : installedVersion
      queueMicrotask(() => version ? callback(null, `${version}\n`, '') : callback(new Error('Print: Entry Does Not Exist'), '', ''))
      return
    }
    calls.push({ command, args })
    queueMicrotask(() => callback(launchError, '', ''))
  })
  context.mock.method(childProcess, 'spawn', (command, args) => {
    calls.push({ command, args })
    if (isLinux && (!args || args.length === 0)) {
      if (launchError) throw launchError
      const detached = new EventEmitter()
      detached.unref = () => {}
      return detached
    }
    const child = new EventEmitter()
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.kill = () => child.emit('exit', 0)
    const ready = available ? available() : attempts++ >= unavailableAttempts
    queueMicrotask(() => {
      if (!ready) child.emit('exit', 1)
      else child.stdout.end(JSON.stringify({
        bridgeURL, baseURL: `${bridgeURL}/api`, bridgeToken: 'test-bridge', owned: false,
        version: (typeof appVersion === 'function' ? appVersion() : appVersion) || '2.2.0',
      }) + '\n')
    })
    return child
  })
  syncBuiltinESMExports()
  return calls
}

test('local connection opens the canonical App and attaches without starting an owner', async context => {
  const calls = mockRuntimeProcesses(context)
  const connected = await runtime.startLocalRuntime()
  assert.deepEqual(calls[0], expectedLaunchCall)
  assert.deepEqual(calls[1].args, ['--harness-runtime', '--harness-attach-only'])
  assert.equal(calls[1].command, localExecutable)
  assert.equal(connected.cli, localCLI)
  assert.equal(connected.owned, false)
  connected.close()
})

test('local connection waits for the native App to publish its control socket', async context => {
  const calls = mockRuntimeProcesses(context, { unavailableAttempts: 1 })
  const connected = await runtime.startLocalRuntime()
  assert.equal(calls.length, 3)
  for (const attempt of calls.slice(1)) assert.deepEqual(attempt.args, ['--harness-runtime', '--harness-attach-only'])
  connected.close()
})

test('local connection reports an App launch failure without falling back to a headless owner', async context => {
  const calls = mockRuntimeProcesses(context, { launchError: new Error('launch failed') })
  await assert.rejects(() => runtime.startLocalRuntime(), /无法打开本机 BeefTV/)
  assert.equal(calls.length, 1)
})

test('a desktop App older than the first harness release is never opened or started', async context => {
  const calls = mockRuntimeProcesses(context, { appVersion: '2.1.6' })
  assert.deepEqual(await runtime.localAppStatus(), {
    compatible: false, version: '2.1.6', message: '本机 BeefTV 版本为 2.1.6，需要 2.2.0 或更高版本。请升级后重新连接。',
  })
  await assert.rejects(() => runtime.startLocalRuntime(), /版本为 2\.1\.6，需要 2\.2\.0/)
  await assert.rejects(() => runtime.attachLocalRuntime(), /版本为 2\.1\.6，需要 2\.2\.0/)
  assert.deepEqual(calls, [])
})

test('the version gate accepts the first harness release and later versions only', async context => {
  for (const [appVersion, compatible] of [['2.2.0', true], ['v2.2.1', true], ['2.10.0', true], ['3.0.0', true], ['2.1.99', false], ['1.9.9', false], ['2.2', false], [null, false]]) {
    await context.test(String(appVersion), async subtest => {
      mockRuntimeProcesses(subtest, { appVersion })
      assert.equal((await runtime.localAppStatus()).compatible, compatible)
    })
  }
  await context.test('missing App', async subtest => {
    mockRuntimeProcesses(subtest, { installed: false })
    assert.match((await runtime.localAppStatus()).message, /未找到本机 BeefTV/)
  })
})

test('the standalone workspace only starts the runtime bundled with the plugin', async context => {
  const calls = mockRuntimeProcesses(context, { appVersion: '2.1.6' })
  const started = await runtime.startRuntime('/tmp/standalone-workspace')
  assert.deepEqual(calls, [{ command: bundledExecutable, args: ['--harness-runtime', '--data-dir', '/tmp/standalone-workspace'] }])
  started.close()
})

test('a missing bundled runtime is reported without falling back to the desktop App', async context => {
  const calls = mockRuntimeProcesses(context, { bundled: false })
  await assert.rejects(() => runtime.startRuntime('/tmp/standalone-workspace'), /插件缺少内置的 BeefTV 运行时/)
  assert.deepEqual(calls, [])
})

// A loopback stand-in for both the harness bridge and the workspace API. Proxied page requests are recorded.
async function workspaceServer(context) {
  const state = { available: true, proxied: [], extraOps: [], calls: [], taskWait: null, taskGet: null, guide: null, workspaceId: 'verified-workspace', bootstrapGate: null }
  const server = createServer(async (req, res) => {
    const send = (status, data) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(status === 200 ? { code: 0, data } : { code: status, msg: 'Workspace unavailable' }))
    }
    if (!state.available) return send(503)
    const path = req.url.split('?', 1)[0]
    if (path.startsWith('/api/ops/')) {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      let body = {}
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { body = {} }
      const op = decodeURIComponent(path.slice('/api/ops/'.length))
      state.calls.push({ op, params: body.params || {} })
      if (op === 'task.wait') {
        try { return send(200, (state.taskWait || (() => ({ status: 'succeeded', tasks: [] })))(body.params || {})) } catch { return send(503) }
      }
      if (op === 'task.get') {
        try { return send(200, (state.taskGet || (() => ({ taskId: body.params?.taskId, status: 'succeeded' })))(body.params || {})) } catch { return send(503) }
      }
      if (op === 'agent.guide') return send(200, state.guide || { name: 'guide', version: '1', contentHash: 'x', text: 'GUIDE TEXT' })
      return send(404)
    }
    if (req.headers['x-beeftv-harness-page']) {
      state.proxied.push({ method: req.method, url: req.url, headers: req.headers })
      return send(200, { proxied: true })
    }
    if (path === '/api/health') return send(200, { ready: true, schema: { ready: true }, build: { version: state.version || '2.2.0' } })
    if (path === '/api/workspace/bootstrap') {
      if (state.bootstrapGate) await state.bootstrapGate
      return send(200, { contractVersion: 1, workspace: { id: state.workspaceId, name: 'Local', storage: 'sqlite' } })
    }
    if (path === '/api/agent-clients' && req.method === 'POST') return send(200, { client: { id: 'test-client' }, token: 'test-token' })
    if (path.startsWith('/api/agent-clients/') && req.method === 'DELETE') return send(200, { revoked: true })
    if (path === '/api/business/tools') return send(200, { tools: [{ id: 'business_get_assets', readOnly: true, submitsGeneration: false }] })
    if (path === '/api/ops') return send(200, { ops: [
      { id: 'canvas.get', readOnly: true, replay: 'safe' }, { id: 'canvas.generation.propose', readOnly: true, replay: 'safe' },
      { id: 'media.review', readOnly: true, replay: 'unsafe' },
      { id: 'canvas.create', readOnly: false, replay: 'unsafe' }, { id: 'canvas.script.prepare', readOnly: false, replay: 'safe' },
      ...state.extraOps,
    ] })
    send(404)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  context.after(() => server.close())
  state.url = `http://127.0.0.1:${server.address().port}`
  return state
}

// 健康检查需要连续失败达到阈值才断开，避免单次抖动误杀运行中的后端。
async function probeUntilDisconnected(call, maxAttempts = 3) {
  let latest
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    latest = (await call('GET', '/beeftv/status')).body
    if (!latest.connected) break
  }
  return latest
}

// Loads the real Host into a minimal DSH context and serves its handler on loopback.
async function startHost(context, options = {}) {
  const workspace = await workspaceServer(context)
  workspace.extraOps = options.extraOps || []
  const home = await fsPromises.mkdtemp(join(tmpdir(), 'beeftv-dsh-'))
  const calls = mockRuntimeProcesses(context, {
    available: () => workspace.available,
    bridgeURL: workspace.url,
    ...options,
    realRuntimesDir: options.realRuntimes ? join(home, 'storages', 'beeftv', 'runtimes') : null,
  })
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  if (options.initialSettings || options.rawSettings) {
    const settingsDir = join(home, 'storages', 'beeftv')
    await fsPromises.mkdir(settingsDir, { recursive: true })
    await fsPromises.writeFile(join(settingsDir, 'connection.json'), options.rawSettings ?? JSON.stringify(options.initialSettings))
  }
  if (options.pluginSettings || options.awaiting || options.rawAwaiting) {
    const settingsDir = join(home, 'storages', 'beeftv')
    await fsPromises.mkdir(settingsDir, { recursive: true })
    if (options.pluginSettings) await fsPromises.writeFile(join(settingsDir, 'settings.json'), JSON.stringify(options.pluginSettings))
    if (options.awaiting) await fsPromises.writeFile(join(settingsDir, 'awaiting.json'), JSON.stringify(options.awaiting))
    if (options.rawAwaiting) await fsPromises.writeFile(join(settingsDir, 'awaiting.json'), options.rawAwaiting)
  }
  if (options.readDelayMs) {
    const readFile = fsPromises.readFile
    context.mock.method(fsPromises, 'readFile', async (...args) => {
      await new Promise(resolve => setTimeout(resolve, options.readDelayMs))
      return readFile(...args)
    })
    syncBuiltinESMExports()
  }
  let handler
  let prompt
  const sections = new Map()
  const listeners = new Map()
  const disposers = []
  host.apply({
    tools: { schemas: () => [] }, connection: { requestRejection: () => null },
    webServer: { getOrigin: () => 'http://127.0.0.1:1', register: options => { handler = options.handler } },
    plugin: () => Object.assign(Promise.resolve(), { dispose: () => options.mcpDispose ? options.mcpDispose() : Promise.resolve() }),
    effect: callback => { const dispose = callback(); if (typeof dispose === 'function') disposers.push(dispose) },
    on: (event, listener) => { listeners.set(event, listener) },
    get: name => options.services?.[name],
    systemPrompt: {
      section: options => { sections.set(options.name, options) },
      context: options => { prompt = options.text },
    },
  })
  const front = createServer((req, res) => handler(req, res))
  await new Promise(resolve => front.listen(0, '127.0.0.1', resolve))
  let disposed = false
  async function dispose() {
    if (disposed) return
    disposed = true
    for (const disposer of disposers.splice(0)) await disposer?.()
  }
  context.after(async () => {
    await dispose()
    front.close()
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await fsPromises.rm(home, { recursive: true, force: true })
  })
  // Raw request targets reach the Host exactly as written, like a hand-built request would.
  // Bodies always declare their length: Node sends a DELETE body without Content-Length,
  // so the server would read it as the start of the next request on the kept-alive socket.
  function call(method, path, body) {
    const payload = body === undefined ? undefined : JSON.stringify(body)
    const headers = payload === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
    return new Promise((resolve, reject) => {
      const request = httpRequest({ host: '127.0.0.1', port: front.address().port, method, path, headers }, response => {
        const chunks = []
        response.on('data', chunk => chunks.push(chunk))
        response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }))
      })
      request.once('error', reject)
      request.end(payload)
    })
  }
  const section = name => {
    const value = sections.get(name)?.text
    return typeof value === 'function' ? value() : value
  }
  return { call, calls, workspace, listeners, home, dispose, prompt: view => prompt(view), section }
}

test('Host rejects context from missing or previous connection IDs and reattaches a returning App without reopening it', async context => {
  const { call, calls, workspace, prompt } = await startHost(context)
  const initial = (await call('GET', '/beeftv/status')).body
  assert.equal(initial.connectionId, null)
  assert.equal(initial.localApp.compatible, true)
  const first = (await call('POST', '/beeftv/connect', { mode: 'standalone' })).body.connectionId
  assert.match(first, /^[a-f0-9-]{36}$/)
  const view = { sessionId: 'session', connectionId: first, context: { route: '/canvas/old' } }
  assert.equal((await call('POST', '/beeftv/context', view)).status, 200)
  assert.match(prompt({ agent: { id: 'session' } }), /\/canvas\/old/)
  const second = (await call('POST', '/beeftv/connect', { mode: 'local' })).body.connectionId
  assert.notEqual(second, first)
  assert.equal(prompt({ agent: { id: 'session' } }), '')
  assert.equal((await call('POST', '/beeftv/context', view)).status, 409)
  assert.equal((await call('POST', '/beeftv/context', { ...view, connectionId: undefined })).status, 409)
  assert.equal(prompt({ agent: { id: 'session' } }), '')
  assert.equal((await call('POST', '/beeftv/context', { ...view, connectionId: second, context: { route: '/canvas/new' } })).status, 200)
  assert.match(prompt({ agent: { id: 'session' } }), /\/canvas\/new/)
  assert.equal((await call('POST', '/beeftv/context', view)).status, 409)
  assert.match(prompt({ agent: { id: 'session' } }), /\/canvas\/new/)
  assert.equal((await call('POST', '/beeftv/connect', { mode: 'local' })).body.connectionId, second)
  assert.equal((await call('GET', '/beeftv/status')).body.workspace.id, 'verified-workspace')
  workspace.available = false
  assert.equal((await probeUntilDisconnected(call)).connected, false)
  assert.equal(prompt({ agent: { id: 'session' } }), '')
  workspace.available = true
  const restored = (await call('GET', '/beeftv/status')).body
  assert.equal(restored.connected, true)
  assert.notEqual(restored.connectionId, second)
  assert.equal(calls.filter(call => call.command === expectedLaunchCall.command && call.args.length === expectedLaunchCall.args.length).length, 1)
  assert.equal(calls.filter(call => call.args.includes('--harness-attach-only')).length, 3)
})

test('Host refuses workspace paths that could reach Harness-managed routes', async context => {
  const { call, workspace } = await startHost(context)
  const app = new URL((await call('POST', '/beeftv/connect', { mode: 'standalone' })).body.appURL).pathname.replace(/\/$/, '')
  const managed = [
    ['GET', '/api/assistant/sessions'], ['GET', '/api/%61ssistant/sessions'], ['GET', '/api/ops/clients'],
    ['POST', '/api/agent-clients'], ['DELETE', '/api/agent-clients/test-client'], ['POST', '/api/agent-clients/integrations'],
    ['POST', '/API/Agent-Clients'], ['POST', '/beeftv/app/api/agent-clients'],
  ]
  for (const [method, path] of managed) assert.equal((await call(method, `${app}${path}`, method === 'GET' ? undefined : {})).status, 403, path)
  const ambiguous = [
    '/%2fapi/agent-clients', '/%2Fapi%2Fagent-clients', '/api%2fagent-clients', '/api%5cagent-clients', '/api\\agent-clients',
    '/%252fapi/agent-clients', '/api/%2561gent-clients', '/api/health/../agent-clients', '/api/health/%2e%2e/agent-clients',
    '/api/./agent-clients', '//api/agent-clients', '/api//agent-clients', '/api/agent-clients#x', '/api/%E0%A4%A',
  ]
  for (const path of ambiguous) assert.equal((await call('POST', `${app}${path}`, {})).status, 400, path)
  assert.deepEqual(workspace.proxied, [])
  const forwarded = await call('GET', `${app}/api/workspace/bootstrap?view=canvas%2Fmain`)
  assert.deepEqual(forwarded, { status: 200, body: { code: 0, data: { proxied: true } } })
  assert.equal(workspace.proxied.length, 1)
  assert.equal(workspace.proxied[0].url, '/api/workspace/bootstrap?view=canvas%2Fmain')
  assert.equal(workspace.proxied[0].headers['x-beeftv-harness-page'], '1')
  assert.equal(workspace.proxied[0].headers['x-beeftv-harness-token'], 'test-bridge')
})

test('paid submissions ask with the quote unless the user chose the full-access preset', async context => {
  // "custom" is a session whose approval policy alone was set to never: DSH's unattended mode, not full access.
  const presets = new Map([['workspace-session', 'workspace-write'], ['full-access-session', 'danger-full-access'], ['unattended-session', 'custom']])
  const permissionPresets = {
    current: session => {
      if (session.id === 'unready-session') throw new Error('permission: presets are not ready')
      return presets.get(session.id)
    },
  }
  const { call, listeners } = await startHost(context, {
    services: { permissionPresets },
    extraOps: [
      { id: 'canvas.generation.submit', submitsGeneration: true },
      { id: 'canvas.generation.regenerate', submitsGeneration: true },
      { id: 'canvas.generation.extend', submitsGeneration: true },
    ],
  })
  await call('POST', '/beeftv/connect', { mode: 'standalone' })
  listeners.get('tools/result')({ name: 'mcp__beeftv__canvas_generation_propose_ab092b275e46', arguments: {} }, proposeResult('gp-1'))
  const preExecute = listeners.get('tools/pre-execute')
  const submit = session => ({
    name: 'mcp__beeftv__canvas_generation_submit_ab092b275e46', arguments: { proposalId: 'gp-1', nodeIds: ['node-1'] }, agent: { session: { id: session } },
  })
  const allow = async () => ({ kind: 'allow' })
  const asked = { kind: 'ask', reason: 'BeefTV 将生成 1 张图片（dola-seedream-5-0-flash-260915）。预计费用：¥0.0122。' }
  assert.deepEqual(await preExecute(submit('workspace-session'), allow), asked)
  assert.deepEqual(await preExecute(submit('full-access-session'), allow), { kind: 'allow' })
  assert.deepEqual(await preExecute(submit('unattended-session'), allow), asked)
  assert.deepEqual(await preExecute(submit('unready-session'), allow), asked)
  // 原地重做走同一套审批：原节点重做、旧结果留在素材库，完全权限下同样直接执行。
  const regenerate = session => ({
    name: regenerateName, arguments: { proposalId: 'gp-1', nodeIds: ['node-1'] }, agent: { session: { id: session } },
  })
  const regenerateAsked = { kind: 'ask', reason: 'BeefTV 将在原节点重新生成并计费，原有结果（如有）会留在素材库。生成 1 张图片（dola-seedream-5-0-flash-260915）。预计费用：¥0.0122。' }
  assert.deepEqual(await preExecute(regenerate('workspace-session'), allow), regenerateAsked)
  assert.deepEqual(await preExecute(regenerate('full-access-session'), allow), { kind: 'allow' })
  assert.deepEqual(await preExecute(regenerate('unattended-session'), allow), regenerateAsked)
  // 没有报价时只说计费方式，不编造金额。
  assert.deepEqual(await preExecute({ ...regenerate('workspace-session'), arguments: { proposalId: 'gp-unseen', nodeIds: ['node-2'] } }, allow), {
    kind: 'ask', reason: 'BeefTV 将在原节点重新生成并计费，原有结果（如有）会留在素材库。费用按所选渠道实际计费。',
  })
  // 目录里未来新增的付费操作不靠 submit/regenerate 名字兜底，也必须走审批；
  // 这条同时覆盖 connection 保存的 generationTools 与 Host 的传递。
  const extend = session => ({
    name: 'mcp__beeftv__canvas_generation_extend_ab092b275e46', arguments: {}, agent: { session: { id: session } },
  })
  const extendAsked = { kind: 'ask', reason: 'BeefTV 将提交生成或未识别的业务操作，可能修改工作区或产生费用，请核对本次操作。' }
  assert.deepEqual(await preExecute(extend('workspace-session'), allow), extendAsked)
  assert.deepEqual(await preExecute(extend('full-access-session'), allow), { kind: 'allow' })
  assert.deepEqual(await preExecute(extend('unattended-session'), allow), extendAsked)
  // A call DSH already denies stays denied, and reads keep DSH's decision in every mode.
  assert.deepEqual(await preExecute(submit('full-access-session'), async () => ({ kind: 'deny', reason: 'sandbox' })), { kind: 'deny', reason: 'sandbox' })
  const read = { name: 'mcp__beeftv__canvas_get_ab092b275e46', arguments: {}, agent: { session: { id: 'workspace-session' } } }
  assert.deepEqual(await preExecute(read, allow), { kind: 'allow' })
})

test('a call during the switching window asks even when the operation catalog is gone', async context => {
  const presets = new Map([['workspace-session', 'workspace-write'], ['full-access-session', 'danger-full-access']])
  const permissionPresets = { current: session => presets.get(session.id) }
  const { call, listeners, workspace } = await startHost(context, {
    services: { permissionPresets },
    extraOps: [{ id: 'canvas.generation.extend', submitsGeneration: true }],
  })
  await call('POST', '/beeftv/connect', { mode: 'standalone' })
  const preExecute = listeners.get('tools/pre-execute')
  const allow = async () => ({ kind: 'allow' })
  const toolCall = (name, session) => ({ name, arguments: {}, agent: { session: { id: session } } })
  const extend = session => toolCall('mcp__beeftv__canvas_generation_extend_ab092b275e46', session)
  // 连接在线时按目录判断：未来付费操作要审批，普通读取不拦。
  assert.equal((await preExecute(extend('workspace-session'), allow)).kind, 'ask')
  assert.deepEqual(await preExecute(toolCall('mcp__beeftv__canvas_get_ab092b275e46', 'workspace-session'), allow), { kind: 'allow' })
  // 健康检查连续失败后 current 被清空，目录读不到；此时未知操作不能当成免审批。
  workspace.available = false
  assert.equal((await probeUntilDisconnected(call)).connected, false)
  assert.deepEqual(await preExecute(extend('workspace-session'), allow), { kind: 'ask', reason: unknownCatalogReason })
  assert.deepEqual(await preExecute(toolCall('mcp__beeftv__canvas_get_ab092b275e46', 'workspace-session'), allow), { kind: 'ask', reason: unknownCatalogReason })
  // 已知不产生费用的工具照旧放行；完全权限照旧直接执行。
  assert.deepEqual(await preExecute(toolCall('mcp__beeftv__business_list_ab092b275e46', 'workspace-session'), allow), { kind: 'allow' })
  assert.deepEqual(await preExecute(extend('full-access-session'), allow), { kind: 'allow' })
})

test('without the DSH permission presets, paid submissions still ask', async context => {
  const { call, listeners } = await startHost(context)
  await call('POST', '/beeftv/connect', { mode: 'standalone' })
  const decision = await listeners.get('tools/pre-execute')(
    { name: 'mcp__beeftv__canvas_generation_submit_ab092b275e46', arguments: { proposalId: 'gp-unseen', nodeIds: ['n'] }, agent: { session: { id: 's' } } },
    async () => ({ kind: 'allow' }),
  )
  assert.equal(decision.kind, 'ask')
  assert.match(decision.reason, /无法显示费用/)
})

test('paid media review asks with its segment unless the user chose full access', async context => {
  const presets = new Map([['workspace-session', 'workspace-write'], ['full-access-session', 'danger-full-access']])
  const permissionPresets = { current: session => presets.get(session.id) }
  const { call, listeners } = await startHost(context, { services: { permissionPresets } })
  await call('POST', '/beeftv/connect', { mode: 'standalone' })
  const preExecute = listeners.get('tools/pre-execute')
  const allow = async () => ({ kind: 'allow' })
  const review = session => ({
    name: 'mcp__beeftv__media_review_ab092b275e46',
    arguments: { canvasId: 'canvas', expectedVersion: 'v1', startMs: 12000, endMs: 24000, question: '动作连贯吗' },
    agent: { session: { id: session } },
  })
  assert.deepEqual(await preExecute(review('workspace-session'), allow), {
    kind: 'ask', reason: '审片会调用审片模型，可能收费。片段：12–24 秒。',
  })
  assert.deepEqual(await preExecute(review('full-access-session'), allow), { kind: 'allow' })
  // Ordinary reads do not grow an approval prompt.
  const read = { name: 'mcp__beeftv__canvas_get_ab092b275e46', arguments: {}, agent: { session: { id: 'workspace-session' } } }
  assert.deepEqual(await preExecute(read, allow), { kind: 'allow' })
})

test('a standalone workspace offers the local App once and remembers 暂不', async context => {
  const { call, home } = await startHost(context)
  const standalone = (await call('POST', '/beeftv/connect', { mode: 'standalone' })).body
  assert.equal(standalone.mode, 'standalone')
  assert.equal(standalone.localApp.compatible, true)
  assert.equal(standalone.localPromptDismissed, false)
  const dismissed = await call('POST', '/beeftv/local-prompt', { dismissed: true })
  assert.equal(dismissed.status, 200)
  assert.equal(dismissed.body.localPromptDismissed, true)
  assert.equal((await call('GET', '/beeftv/status')).body.localPromptDismissed, true)
  const settings = JSON.parse(await fsPromises.readFile(join(home, 'storages', 'beeftv', 'connection.json'), 'utf8'))
  assert.deepEqual(settings, { mode: 'standalone', localPromptDismissed: true })
  assert.equal((await call('POST', '/beeftv/local-prompt', { dismissed: false })).status, 503)
})

test('a standalone workspace notices a later local App and offers the switch', async context => {
  let version = '2.1.6'
  const now = { value: Date.now() }
  context.mock.method(Date, 'now', () => now.value)
  const { call, calls } = await startHost(context, { installedVersion: () => version })
  const first = (await call('POST', '/beeftv/connect', { mode: 'standalone' })).body
  assert.equal(first.localApp.compatible, false)
  version = '2.2.0'
  const reads = calls.plistReads()
  // The 30-second gate keeps status polling from probing the App on every request.
  assert.equal((await call('GET', '/beeftv/status')).body.localApp.compatible, false)
  assert.equal(calls.plistReads(), reads)
  now.value += 30_000
  assert.equal((await call('GET', '/beeftv/status')).body.localApp.compatible, true)
})

test('a saved 暂不 is read before the first status answer', async context => {
  const { call } = await startHost(context, {
    initialSettings: { mode: 'standalone', localPromptDismissed: true },
    readDelayMs: 150,
  })
  assert.equal((await call('GET', '/beeftv/status')).body.localPromptDismissed, true)
})

test('a broken settings file is reported without connecting', async context => {
  const { call, calls } = await startHost(context, { rawSettings: '{broken' })
  const response = await call('GET', '/beeftv/status')
  assert.equal(response.status, 200)
  assert.equal(response.body.connected, false)
  assert.ok(response.body.error)
  assert.deepEqual(calls, [])
})

test('a failed dismissal keeps the prompt available', async context => {
  const { call, home } = await startHost(context)
  await call('POST', '/beeftv/connect', { mode: 'standalone' })
  const settingsDir = join(home, 'storages', 'beeftv')
  await fsPromises.rm(settingsDir, { recursive: true, force: true })
  await fsPromises.writeFile(settingsDir, 'not a directory')
  assert.equal((await call('POST', '/beeftv/local-prompt', { dismissed: true })).status, 503)
  assert.equal((await call('GET', '/beeftv/status')).body.localPromptDismissed, false)
})

test('workspace sync follows the catalog read-only flags instead of tool names', async context => {
  const { call, listeners } = await startHost(context)
  await call('POST', '/beeftv/connect', { mode: 'standalone' })
  const onToolResult = listeners.get('tools/result')
  const activity = async () => (await call('GET', '/beeftv/status')).body.activity
  const result = canvasId => ({ content: [{ type: 'text', text: JSON.stringify({ result: { canvasId } }) }] })
  onToolResult({ name: 'mcp__beeftv__canvas_get_ab092b275e46', arguments: { canvasId: 'read-only' } }, result('read-only'))
  onToolResult({ name: 'mcp__beeftv__canvas_generation_propose_ab092b275e46', arguments: { canvasId: 'read-only' } }, result('read-only'))
  onToolResult({ name: 'mcp__beeftv__media_review_ab092b275e46', arguments: { canvasId: 'read-only' } }, result('read-only'))
  onToolResult({ name: 'mcp__beeftv__business_list_ab092b275e46', arguments: { query: 'business_get_assets' } }, result())
  onToolResult({ name: 'mcp__beeftv__business_call_ab092b275e46', arguments: { tool: 'business_get_assets' } }, result())
  assert.equal(await activity(), null)
  onToolResult({ name: 'mcp__beeftv__canvas_create_ab092b275e46', arguments: { title: 'New' } }, result('created-canvas'))
  assert.deepEqual(await activity(), { seq: 1, kind: 'canvas-created', canvasId: 'created-canvas' })
  onToolResult({ name: 'mcp__beeftv__canvas_script_prepare_ab092b275e46', arguments: { canvasId: 'created-canvas' } }, { content: [{ type: 'text', text: '{"result":{"canvasId":"created-canvas","revision":2}}' }] })
  assert.deepEqual(await activity(), { seq: 2, kind: 'canvas-updated', canvasId: 'created-canvas' })
  onToolResult({ name: 'mcp__beeftv__canvas_unlisted_ab092b275e46', arguments: {} }, { content: [] })
  assert.deepEqual(await activity(), { seq: 3, kind: 'workspace-updated', canvasId: null })
})

test('Host reports an outdated desktop App for upgrade without starting it', async context => {
  const { call, calls } = await startHost(context, { appVersion: '2.1.6' })
  const status = (await call('GET', '/beeftv/status')).body
  assert.equal(status.connected, false)
  assert.deepEqual(status.localApp, { compatible: false, version: '2.1.6', message: '本机 BeefTV 版本为 2.1.6，需要 2.2.0 或更高版本。请升级后重新连接。' })
  const refused = await call('POST', '/beeftv/connect', { mode: 'local' })
  assert.equal(refused.status, 503)
  assert.equal(refused.body.error, status.localApp.message)
  assert.deepEqual(calls, [])
})


// ---- 生成完接着做、步数上限与后端说明 ----

const submitName = 'mcp__beeftv__canvas_generation_submit_ab092b275e46'
const submitResult = taskIds => ({ content: [{ type: 'text', text: JSON.stringify({ op: 'canvas.generation.submit', result: { taskIds } }) }] })
const regenerateName = 'mcp__beeftv__canvas_generation_regenerate_ab092b275e46'
const regenerateResult = taskIds => ({ content: [{ type: 'text', text: JSON.stringify({ op: 'canvas.generation.regenerate', result: { taskIds } }) }] })
const pendingApprovalResult = () => ({
  content: [{ type: 'text', text: JSON.stringify({ op: 'canvas.generation.regenerate', result: { canvasId: 'canvas', status: 'pending_approval', approvalRequired: true, nodeIds: ['node-1'], taskId: 'approval-1' } }) }],
})
const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds))
async function until(predicate, timeout = 3000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(10)
  }
  throw new Error('等待条件超时')
}
function fakeAgent(id = 'session', status = 'idle') {
  const wakes = []
  const injected = []
  const removed = []
  return {
    agent: {
      id, status, session: { id }, inbox: { remove: messageId => { removed.push(messageId); return true } },
      followup: message => wakes.push(message), inject: message => injected.push(message),
    },
    wakes, injected, removed,
  }
}
const succeededTask = taskId => ({ taskId, status: 'succeeded', outputs: [{ resourceId: `resource-${taskId}` }] })

test('task results feed the wake text and never mistake pending downloads for completion', () => {
  assert.deepEqual(submittedTaskIds(submitName, submitResult(['a', 'a', 'b'])), ['a', 'b'])
  assert.deepEqual(submittedTaskIds(submitName, { ...submitResult(['a']), isError: true }), [])
  assert.deepEqual(submittedTaskIds('mcp__beeftv__canvas_get_ab092b275e46', submitResult(['a'])), [])
  assert.equal(taskOutcome(succeededTask('t1'), 't1').state, 'succeeded')
  assert.equal(taskOutcome({ taskId: 't', status: 'succeeded', outputs: [], outcome: { phase: 'fetching' } }).state, 'pending')
  assert.equal(taskOutcome({ taskId: 't', status: 'failed', error: '素材下载失败' }).state, 'failed')
  assert.equal(waitOutcome({ status: 'pending' }, 't').state, 'pending')
  // task.wait 已对「成功且产物保存」负责，不再用 tasks 里可能缺失的字段重算。
  assert.equal(waitOutcome({ status: 'succeeded', tasks: [{ taskId: 't', status: 'succeeded' }] }, 't').state, 'succeeded')
  assert.equal(waitOutcome({ status: 'failed', tasks: [{ taskId: 't', status: 'failed', error: '上游拒绝' }] }, 't').reason, '上游拒绝')
  // 后端的 task.wait 也可能返回整批 tasks + completed/failed/pending 汇总，不只有顶层 status。
  assert.equal(waitOutcome({ tasks: [{ taskId: 't', state: 'succeeded' }], taskIds: ['t'], pending: 0, completed: 1, failed: 0, timedOut: false }, 't').state, 'succeeded')
  assert.equal(waitOutcome({ tasks: [{ taskId: 't', state: 'failed', error: '上游拒绝' }], pending: 0, failed: 1, failedTaskIds: ['t'] }, 't').reason, '上游拒绝')
  assert.equal(waitOutcome({ tasks: [{ taskId: 't', status: 'running' }], pending: 1 }, 't').state, 'pending')
  // 保存/下载中的任务即使带着可重试的入库错误码，也要继续等后端，不提前报“没保存”。
  assert.equal(waitOutcome({ tasks: [{ taskId: 't', status: 'succeeded', state: 'downloading', outputs: [{ materializationErrorCode: 'download_failed' }] }], pending: 1, timedOut: true }, 't').state, 'pending')
  assert.equal(waitOutcome({ tasks: [{ taskId: 't', status: 'succeeded', state: 'saving', outputs: [{ materializationErrorCode: 'persist_failed' }] }], pending: 1 }, 't').state, 'pending')
  assert.equal(waitOutcome({ cancelled: true, tasks: [{ taskId: 't', state: 'cancelled' }] }, 't').reason, '已取消')
  // 失败任务的可重试标记仍是终态失败，不能一直等到 40 分钟超时。
  assert.equal(taskOutcome({ taskId: 'f', status: 'failed', resultState: 'failed_retryable', error: '上游 503' }).state, 'failed')
  // 已成功的生成还在重试入库时继续等，不算保存失败。
  assert.equal(taskOutcome({ taskId: 's', status: 'succeeded', resultState: 'failed_retryable', outputs: [{ materializationErrorCode: 'download_failed' }] }).state, 'pending')
  // 后端内部 reason 码不直接展示给用户。
  assert.equal(waitOutcome({ tasks: [{ taskId: 't', state: 'failed', reason: 'task_failed' }] }, 't').reason, '')
  const materialization = waitOutcome({ tasks: [{ taskId: 't', status: 'succeeded', state: 'succeeded', reason: 'materialization_failed' }] }, 't')
  assert.equal(materialization.state, 'incomplete')
  assert.match(materialization.reason, /只能重新保存/)
  const permanent = waitOutcome({ tasks: [{ taskId: 'p', status: 'succeeded', state: 'succeeded', resultState: 'failed_permanent' }] }, 'p')
  assert.equal(permanent.state, 'incomplete')
  // reason 字段存在但为空时，resultState 仍要生效。
  assert.equal(waitOutcome({ tasks: [{ taskId: 'p2', status: 'succeeded', state: 'succeeded', reason: '', resultState: 'failed_permanent' }] }, 'p2').state, 'incomplete')
  // 生成失败的任务也可能带 FAILED_PERMANENT（重试被阻断），仍是失败，不是「只需重新保存」。
  assert.equal(waitOutcome({ tasks: [{ taskId: 'real-fail', status: 'failed', state: 'failed', reason: 'task_failed', resultState: 'failed_permanent' }] }, 'real-fail').state, 'failed')
  // 真正的生成失败即使 outputs 带着旧的物化错误码，也不能误报成「只需重新保存」。
  assert.equal(waitOutcome({ tasks: [{ taskId: 'f', status: 'failed', state: 'failed', error: '上游 503', outputs: [{ materializationErrorCode: 'download_failed' }] }] }, 'f').state, 'failed')
  const failedOutcome = waitOutcome({ tasks: [{ taskId: 't', state: 'failed', reason: 'task_failed' }] }, 't')
  assert.equal(awaitWakeText([failedOutcome]),
    '生成已结束：0 个成功，1 个失败。任务：t。请只查询结果、绑定到节点并继续，不要重新提交。')
  assert.equal(waitOutcome({ completed: 1, failed: 1, pending: 0 }, 't').state, 'pending')
  assert.equal(taskOutcome({ taskId: 'd', status: 'failed', delivery: { outputs: [{ state: 'downloading' }] } }).state, 'pending')
  // 失败任务带 failed_retryable 仍是终态失败；只有已成功的生成才把该标记当作还在入库。
  assert.equal(taskOutcome({ taskId: 'r', status: 'failed', resultState: 'failed_retryable' }).state, 'failed')
  const incomplete = waitOutcome({ status: 'incomplete', tasks: [{ taskId: 't', status: 'succeeded', outputs: [{ materializationErrorCode: 'download_failed' }] }] }, 't')
  assert.equal(incomplete.state, 'incomplete')
  assert.match(incomplete.reason, /只能重新保存/)
  assert.match(incomplete.reason, /结果下载失败/)
  assert.equal(awaitWakeText([{ taskId: 't', state: 'incomplete', reason: '结果没有保存成功，只能重新保存，不能重新生成（结果下载失败）' }]),
    '生成已结束：0 个成功，1 个结果未保存（结果没有保存成功，只能重新保存，不能重新生成（结果下载失败））。任务：t。请只查询结果、绑定到节点并继续，不要重新提交。')
  assert.equal(waitOutcome({ status: 'incomplete' }, 't').state, 'incomplete')
  assert.match(waitOutcome({ status: 'incomplete' }, 't').reason, /重新保存/)
  // 任务成功但产物没入库：保留原任务重新保存，不算失败也不让模型重新生成。
  assert.equal(taskOutcome({ taskId: 'm', status: 'succeeded', resultState: 'failed_permanent' }).state, 'incomplete')
  assert.equal(taskOutcome({ taskId: 'm', status: 'succeeded', phase: undefined, outcome: { phase: 'failed' } }).state, 'incomplete')
  assert.equal(taskOutcome({ taskId: 'm', status: 'succeeded', outputs: [{ materializationErrorCode: 'download_failed' }] }).state, 'incomplete')
  // 结果还在下载/重试入库时不能提前说「没保存成功」。
  assert.equal(taskOutcome({ taskId: 'dl', status: 'succeeded', outputs: [{ materializationErrorCode: 'download_failed' }], delivery: { outputs: [{ state: 'downloading' }] } }).state, 'pending')
  assert.equal(waitOutcome({ tasks: [{ taskId: 'dl2', status: 'succeeded', delivery: { outputs: [{ state: 'retrying' }] } }] }, 'dl2').state, 'pending')
  // 后端还在重试入库（FAILED_RETRYABLE + 物化错误码）时继续等，不能提前唤醒。
  assert.equal(waitOutcome({ tasks: [{ taskId: 'retry-later', status: 'succeeded', resultState: 'failed_retryable', outputs: [{ materializationErrorCode: 'persist_failed' }] }], pending: 1 }, 'retry-later').state, 'pending')
  // 失败任务带 FAILED_RETRYABLE 仍是终态失败，不能一直等到 40 分钟超时。
  assert.equal(waitOutcome({ tasks: [{ taskId: 'failed-retry', status: 'failed', state: 'failed', resultState: 'failed_retryable', error: '上游 503' }] }, 'failed-retry').state, 'failed')
  assert.equal(taskOutcome({ taskId: 'retry', status: 'failed', outcome: { phase: 'retrievable' } }).state, 'pending')
  assert.equal(awaitWakeText([{ taskId: 't1', state: 'succeeded' }, { taskId: 't2', state: 'failed', reason: '素材下载失败' }]),
    '生成已结束：1 个成功，1 个失败（素材下载失败）。任务：t1、t2。请只查询结果、绑定到节点并继续，不要重新提交。')
  assert.equal(awaitWakeText([{ taskId: 't1', state: 'succeeded' }]), '生成已结束：1 个成功。任务：t1。请只查询结果、绑定到节点并继续，不要重新提交。')
  assert.equal(stepLimitNotice(40), '这一轮已经做了 40 步，先停一下。要继续请再说一句。')
})

test('plugin settings keep defaults for bad files and reject invalid edits', () => {
  assert.deepEqual(defaultPluginSettings, { autoContinue: true, stepLimit: 0 })
  assert.deepEqual(normalizeSettings(null), defaultPluginSettings)
  assert.deepEqual(normalizeSettings({ autoContinue: false, stepLimit: 12 }), { autoContinue: false, stepLimit: 12 })
  assert.deepEqual(normalizeSettings({ autoContinue: true, stepLimit: 0 }), { autoContinue: true, stepLimit: 0 })
  assert.deepEqual(normalizeSettings({ autoContinue: false, stepLimit: 40 }), { autoContinue: false, stepLimit: 0 })
  assert.deepEqual(normalizeSettings({ autoContinue: true, stepLimit: 40, settingsVersion: 2 }), { autoContinue: true, stepLimit: 40 })
  assert.deepEqual(normalizeSettings({ autoContinue: 'no', stepLimit: -1 }), defaultPluginSettings)
  assert.deepEqual(validatedSettingsPatch({ autoContinue: false }), { autoContinue: false })
  assert.deepEqual(validatedSettingsPatch({ stepLimit: 0 }), { stepLimit: 0 })
  // 这些错误会直接显示在面板上，只能写用户看得懂的短句，不能出现实现词。
  assert.throws(() => validatedSettingsPatch({ autoContinue: 'yes' }), { message: '没能保存这项设置，请重试。' })
  assert.throws(() => validatedSettingsPatch({ stepLimit: -1 }), { message: '每轮工具调用上限请填 0（不限）或 1 到 1000 之间的整数。' })
  assert.throws(() => validatedSettingsPatch({ stepLimit: 41.5 }), { message: '每轮工具调用上限请填 0（不限）或 1 到 1000 之间的整数。' })
  assert.throws(() => validatedSettingsPatch({}), { message: '没有需要保存的改动。' })
})

test('the backend guide replaces the fixed creation section and only adds DSH-specific lines', () => {
  assert.match(guidedPrompt({ text: '后端使用说明' }, '内置说明'), /^后端使用说明\n.*mcp__beeftv__ 前缀/)
  assert.equal(guidedPrompt(null, '内置说明'), '内置说明')
  assert.equal(guidedPrompt({ text: 'x'.repeat(runtime.maximumGuideChars + 1) }, '内置说明'), '内置说明')
})

test('a successful generation submission waits with task.wait and wakes the same session once', async context => {
  const { call, listeners, workspace } = await startHost(context, { extraOps: [{ id: 'task.wait', readOnly: true }] })
  workspace.taskWait = ({ taskId }) => ({ status: 'succeeded', tasks: [succeededTask(taskId)] })
  await call('POST', '/beeftv/connect', { mode: 'standalone' })
  const { agent, wakes } = fakeAgent()
  listeners.get('tools/result')({ name: submitName, arguments: {}, agent }, submitResult(['t1']))
  await until(() => wakes.length === 1)
  assert.equal(wakes[0].content[0].text, '生成已结束：1 个成功。任务：t1。请只查询结果、绑定到节点并继续，不要重新提交。')
  assert.equal(wakes[0].role, 'user')
  assert.equal(workspace.calls.filter(item => item.op === 'task.wait').length, 1)
  assert.equal(workspace.calls.some(item => item.op === 'task.get'), false)
  // 重复提交同一个任务不会再叫醒一次。
  listeners.get('tools/result')({ name: submitName, arguments: {}, agent }, submitResult(['t1']))
  await sleep(80)
  assert.equal(wakes.length, 1)
})

test('a successful in-place regenerate is submitted like a normal generation, but a pending approval is not', () => {
  assert.deepEqual(submittedTaskIds(regenerateName, regenerateResult(['r1', 'r1', 'r2'])), ['r1', 'r2'])
  assert.deepEqual(submittedTaskIds(regenerateName, { ...regenerateResult(['r2']), isError: true }), [])
  // 「每次问我」只登记了原地重做，还没生成也没扣费，不能进入等待和唤醒。
  assert.deepEqual(submittedTaskIds(regenerateName, pendingApprovalResult()), [])
})

test('a successful regenerate waits with task.wait and wakes the same session once', async context => {
  const { call, listeners, workspace } = await startHost(context, {
    extraOps: [{ id: 'task.wait', readOnly: true }, { id: 'canvas.generation.regenerate', submitsGeneration: true }],
  })
  workspace.taskWait = ({ taskId }) => ({ status: 'succeeded', tasks: [succeededTask(taskId)] })
  await call('POST', '/beeftv/connect', { mode: 'standalone' })
  const { agent, wakes } = fakeAgent()
  listeners.get('tools/result')({ name: regenerateName, arguments: {}, agent }, regenerateResult(['r1']))
  await until(() => wakes.length === 1)
  assert.equal(wakes[0].content[0].text, '生成已结束：1 个成功。任务：r1。请只查询结果、绑定到节点并继续，不要重新提交。')
  assert.equal(workspace.calls.filter(item => item.op === 'task.wait').length, 1)
})

test('a regenerate waiting for backend approval neither waits nor wakes', async context => {
  const { call, listeners, workspace } = await startHost(context, {
    extraOps: [{ id: 'task.wait', readOnly: true }, { id: 'canvas.generation.regenerate', submitsGeneration: true }],
  })
  await call('POST', '/beeftv/connect', { mode: 'standalone' })
  const { agent, wakes } = fakeAgent()
  listeners.get('tools/result')({ name: regenerateName, arguments: {}, agent }, pendingApprovalResult())
  await sleep(120)
  assert.equal(wakes.length, 0)
  assert.equal(workspace.calls.some(item => item.op === 'task.wait' || item.op === 'task.get'), false)
  // 只是登记审批意图，画布没有变化：不能触发页面同步或跳转。
  assert.equal((await call('GET', '/beeftv/status')).body.activity, null)
})

test('a pending task.wait keeps waiting, and a failed task is reported with its reason', async context => {
  const { call, listeners, workspace } = await startHost(context, { extraOps: [{ id: 'task.wait', readOnly: true }] })
  let calls = 0
  workspace.taskWait = ({ taskId }) => {
    calls += 1
    if (calls === 1) return { status: 'pending', taskId }
    return { status: 'failed', tasks: [{ taskId, status: 'failed', error: '素材下载失败' }] }
  }
  await call('POST', '/beeftv/connect', { mode: 'standalone' })
  const { agent, wakes } = fakeAgent()
  listeners.get('tools/result')({ name: submitName, arguments: {}, agent }, submitResult(['slow-1']))
  await until(() => wakes.length === 1)
  assert.equal(calls, 2)
  assert.equal(wakes[0].content[0].text, '生成已结束：0 个成功，1 个失败（素材下载失败）。任务：slow-1。请只查询结果、绑定到节点并继续，不要重新提交。')
})

test('a busy session receives the completion inside the running turn', async context => {
  const { call, listeners, workspace } = await startHost(context, { extraOps: [{ id: 'task.wait', readOnly: true }] })
  workspace.taskWait = ({ taskId }) => ({ status: 'succeeded', tasks: [succeededTask(taskId)] })
  await call('POST', '/beeftv/connect', { mode: 'standalone' })
  const { agent, wakes, injected } = fakeAgent('session', 'running')
  listeners.get('tools/result')({ name: submitName, arguments: {}, agent }, submitResult(['busy-1']))
  await until(() => injected.length === 1)
  assert.equal(wakes.length, 0)
  assert.match(injected[0].content[0].text, /busy-1/)
})

test('consecutive auto-wakes continue beyond three batches without artificial cap', async context => {
  const { call, listeners, workspace } = await startHost(context, { extraOps: [{ id: 'task.wait', readOnly: true }] })
  workspace.taskWait = ({ taskId }) => ({ status: 'succeeded', tasks: [succeededTask(taskId)] })
  await call('POST', '/beeftv/connect', { mode: 'standalone' })
  const { agent, wakes } = fakeAgent()
  for (const [index, taskId] of ['t1', 't2', 't3', 't4', 't5'].entries()) {
    listeners.get('tools/result')({ name: submitName, arguments: {}, agent }, submitResult([taskId]))
    await until(() => wakes.length === index + 1)
    assert.match(wakes[index].content[0].text, new RegExp(taskId))
  }
})

test('a failed wake delivery keeps the result for the next user message', async context => {
  const { call, listeners, workspace } = await startHost(context, { extraOps: [{ id: 'task.wait', readOnly: true }] })
  workspace.taskWait = ({ taskId }) => ({ status: 'succeeded', tasks: [succeededTask(taskId)] })
  await call('POST', '/beeftv/connect', { mode: 'standalone' })
  const { agent, wakes } = fakeAgent()
  const followup = agent.followup
  agent.followup = () => { throw new Error('会话已结束') }
  listeners.get('tools/result')({ name: submitName, arguments: {}, agent }, submitResult(['retry-1']))
  await sleep(100)
  assert.equal(wakes.length, 0)
  agent.followup = followup
  listeners.get('agent/inbox/claimed')({ agent, message: { id: 'real-user-message', source: { kind: 'user' } } })
  await until(() => wakes.length === 1)
  assert.match(wakes[0].content[0].text, /retry-1/)
})

test('a completion queued in the old workspace never reaches the new workspace', async context => {
  const { call, listeners, workspace } = await startHost(context, { extraOps: [{ id: 'task.wait', readOnly: true }] })
  workspace.taskWait = ({ taskId }) => ({ status: 'succeeded', tasks: [succeededTask(taskId)] })
  await call('POST', '/beeftv/connect', { mode: 'standalone' })
  const { agent, wakes, injected, removed } = fakeAgent('session', 'running')
  listeners.get('tools/result')({ name: submitName, arguments: {}, agent }, submitResult(['old-1']))
  await until(() => injected.length === 1)
  // 模拟消息已经被 claim、撤回拿不回来；这时只能靠 pre-step 兜底。
  agent.inbox.remove = messageId => { removed.push(messageId); return false }
  workspace.workspaceId = 'another-workspace'
  await call('POST', '/beeftv/connect', { mode: 'local' })
  assert.deepEqual(removed, [injected[0].id])
  listeners.get('agent/inbox/claimed')({ agent, message: injected[0] })
  const userMessage = { id: 'real-user-message', role: 'user', content: [{ type: 'text', text: '继续' }], source: { kind: 'user' } }
  const runtimeContext = { id: 'runtime-context', role: 'user', content: [{ type: 'text', text: '工作区上下文' }], source: { kind: 'runtime-context' } }
  const messages = [injected[0], userMessage]
  const decision = await listeners.get('agent/pre-step')({ agent, turn: 2, messages }, async () => ({ kind: 'enter', messages: [...messages, runtimeContext] }))
  // 旧工作区的消息被过滤，DSH 追加的 runtime-context 和用户消息保留。
  assert.deepEqual(decision.messages, [userMessage, runtimeContext])
  assert.equal(wakes.length, 0)
})

test('a wake injected at the end of a busy turn is followed up when the agent goes idle', async context => {
  const { call, listeners, workspace } = await startHost(context, { extraOps: [{ id: 'task.wait', readOnly: true }] })
  workspace.taskWait = ({ taskId }) => ({ status: 'succeeded', tasks: [succeededTask(taskId)] })
  await call('POST', '/beeftv/connect', { mode: 'standalone' })
  const { agent, wakes, injected } = fakeAgent('session', 'running')
  listeners.get('tools/result')({ name: submitName, arguments: {}, agent }, submitResult(['busy-end-1']))
  await until(() => injected.length === 1)
  agent.status = 'idle'
  listeners.get('agent/status')({ agent, status: 'idle' })
  await until(() => wakes.length === 1)
  assert.match(wakes[0].content[0].text, /busy-end-1/)
})

test('an idle wake is not redelivered after the workspace connection drops', async context => {
  const { call, listeners, workspace } = await startHost(context, { extraOps: [{ id: 'task.wait', readOnly: true }] })
  workspace.taskWait = ({ taskId }) => ({ status: 'succeeded', tasks: [succeededTask(taskId)] })
  await call('POST', '/beeftv/connect', { mode: 'standalone' })
  const { agent, wakes, injected } = fakeAgent('session', 'running')
  listeners.get('tools/result')({ name: submitName, arguments: {}, agent }, submitResult(['isolated-1']))
  await until(() => injected.length === 1)
  // 断线窗口里 current 为 null；旧工作区的完成通知不能在这时补投给会话。
  workspace.available = false
  assert.equal((await probeUntilDisconnected(call)).connected, false)
  agent.status = 'idle'
  listeners.get('agent/status')({ agent, status: 'idle' })
  await sleep(50)
  assert.equal(wakes.length, 0)
  assert.equal(injected.length, 1)
  // 连回同一工作区后仍能补投，不把完成结果丢掉。
  workspace.available = true
  await call('POST', '/beeftv/connect', { mode: 'standalone' })
  listeners.get('agent/status')({ agent, status: 'idle' })
  await until(() => wakes.length === 1)
  assert.match(wakes[0].content[0].text, /isolated-1/)
})

test('a synchronous discarded event during idle redelivery does not defer or double-count', async context => {
  const { call, listeners, workspace } = await startHost(context, { extraOps: [{ id: 'task.wait', readOnly: true }] })
  workspace.taskWait = ({ taskId }) => ({ status: 'succeeded', tasks: [succeededTask(taskId)] })
  await call('POST', '/beeftv/connect', { mode: 'standalone' })
  const { agent, wakes, injected } = fakeAgent('session', 'running')
  listeners.get('tools/result')({ name: submitName, arguments: {}, agent }, submitResult(['discarded-1']))
  await until(() => injected.length === 1)
  // DSH 的 inbox.remove 会同步发出 discarded；这次是插件自己撤回，不能再按“真丢了”补一次。
  agent.inbox.remove = messageId => {
    listeners.get('agent/inbox/discarded')({ agent, message: { id: messageId } })
    return true
  }
  agent.status = 'idle'
  listeners.get('agent/status')({ agent, status: 'idle' })
  await until(() => wakes.length === 1)
  // 下一次真实用户消息不能把同一批结果再补投一次。
  listeners.get('agent/inbox/claimed')({ agent, message: { id: 'real-user', source: { kind: 'user' } } })
  await sleep(50)
  assert.equal(wakes.length, 1)
})

test('a workspace switch in progress does not let the old wake enter the next step', async context => {
  const { call, listeners, workspace } = await startHost(context, { extraOps: [{ id: 'task.wait', readOnly: true }] })
  workspace.taskWait = ({ taskId }) => ({ status: 'succeeded', tasks: [succeededTask(taskId)] })
  await call('POST', '/beeftv/connect', { mode: 'standalone' })
  const { agent, wakes, injected } = fakeAgent('session', 'running')
  listeners.get('tools/result')({ name: submitName, arguments: {}, agent }, submitResult(['switch-1']))
  await until(() => injected.length === 1)
  // 卡在拿到新 workspace id 之前：此时 current 为空、switching 为 true。
  let releaseBootstrap
  workspace.bootstrapGate = new Promise(resolve => { releaseBootstrap = resolve })
  workspace.workspaceId = 'another-workspace'
  const switching = call('POST', '/beeftv/connect', { mode: 'local' })
  await sleep(50)
  const message = injected[0]
  const decision = await listeners.get('agent/pre-step')({ agent, turn: 2, messages: [message] }, async () => ({ kind: 'enter', messages: [message] }))
  assert.deepEqual(decision.messages, [])
  assert.equal(wakes.length, 0)
  releaseBootstrap()
  await switching
})

test('a reconnect with an unknown old workspace defers the wake instead of dropping it', async context => {
  const { call, listeners, workspace } = await startHost(context, { extraOps: [{ id: 'task.wait', readOnly: true }] })
  workspace.taskWait = ({ taskId }) => ({ status: 'succeeded', tasks: [succeededTask(taskId)] })
  await call('POST', '/beeftv/connect', { mode: 'standalone' })
  const { agent, wakes, injected } = fakeAgent('session', 'running')
  listeners.get('tools/result')({ name: submitName, arguments: {}, agent }, submitResult(['reconnect-1']))
  await until(() => injected.length === 1)
  // 健康检查连续失败后 current 被清空，自动重连时旧工作区信息已不可用。
  workspace.available = false
  assert.equal((await probeUntilDisconnected(call)).connected, false)
  workspace.available = true
  let releaseBootstrap
  workspace.bootstrapGate = new Promise(resolve => { releaseBootstrap = resolve })
  const reconnecting = call('POST', '/beeftv/connect', { mode: 'standalone' })
  await sleep(50)
  const decision = await listeners.get('agent/pre-step')({ agent, turn: 2, messages: [injected[0]] }, async () => ({ kind: 'enter', messages: [injected[0]] }))
  assert.deepEqual(decision.messages, [])
  assert.equal(wakes.length, 0)
  // 重连还没完成时用户又发了一条：这时工作区未知，deferred 不能被提前清掉。
  listeners.get('agent/inbox/claimed')({ agent, message: { id: 'early-user', source: { kind: 'user' } } })
  releaseBootstrap()
  await reconnecting
  // 连回的其实是同一工作区：下一条用户消息把完成结果补投，而不是丢掉。
  agent.status = 'idle'
  listeners.get('agent/inbox/claimed')({ agent, message: { id: 'real-user', source: { kind: 'user' } } })
  await until(() => wakes.length === 1)
  assert.match(wakes[0].content[0].text, /reconnect-1/)
})

test('a step-limit stop lets a real user message through and restarts the count', async context => {
  const { call, listeners } = await startHost(context, { pluginSettings: { autoContinue: true, stepLimit: 5 } })
  const connectionId = (await call('POST', '/beeftv/connect', { mode: 'standalone' })).body.connectionId
  await call('POST', '/beeftv/context', { sessionId: 'session', connectionId, context: { route: '/canvas/a' } })
  const { agent } = fakeAgent('session', 'running')
  for (let index = 0; index < 5; index++) {
    listeners.get('tools/result')({ name: 'mcp__other__read', arguments: {}, agent }, { content: [] })
  }
  const userMessage = { id: 'real-user-message', role: 'user', content: [{ type: 'text', text: '继续' }], source: { kind: 'user' } }
  const decision = await listeners.get('agent/pre-step')({ agent, turn: 1, messages: [userMessage] }, async () => ({ kind: 'enter', messages: [userMessage] }))
  assert.deepEqual(decision, { kind: 'enter', messages: [userMessage] })
  assert.deepEqual(await listeners.get('agent/pre-step')({ agent, turn: 1, messages: [] }, async () => ({ kind: 'enter', messages: [] })), { kind: 'enter', messages: [] })
})

test('away resolution queries at most 20 tasks per pass and keeps the rest for later', async context => {
  const taskIds = Array.from({ length: 21 }, (_, index) => `task-${index}`)
  const { call, workspace, home } = await startHost(context, { awaiting: { sessions: {}, away: [{ workspaceId: 'verified-workspace', taskIds }] } })
  workspace.taskGet = ({ taskId }) => succeededTask(taskId)
  await call('POST', '/beeftv/connect', { mode: 'standalone' })
  assert.equal((await call('GET', '/beeftv/status')).body.awayNotice, '有 20 个生成在你离开时完成。')
  // 用户点“知道了”只关掉已看到的提示，第 21 个还没核对的任务要留在盘上。
  assert.equal((await call('POST', '/beeftv/away-notice', { seen: true })).body.awayNotice, null)
  const stored = JSON.parse(await fsPromises.readFile(join(home, 'storages', 'beeftv', 'awaiting.json'), 'utf8')).away
  assert.deepEqual(stored[0], { workspaceId: 'verified-workspace', taskIds: [taskIds[20]], resolvedCount: 0 })
  // 再连回同一工作区时继续核对，提示不会漏掉第 21 个。
  assert.equal((await call('POST', '/beeftv/connect', { mode: 'standalone' })).body.awayNotice, '有 1 个生成在你离开时完成。')
})

test('a step-limit rejection defers an injected completion instead of swallowing it', async context => {
  const { call, listeners, workspace } = await startHost(context, { extraOps: [{ id: 'task.wait', readOnly: true }], pluginSettings: { autoContinue: true, stepLimit: 5 } })
  workspace.taskWait = ({ taskId }) => ({ status: 'succeeded', tasks: [succeededTask(taskId)] })
  const connectionId = (await call('POST', '/beeftv/connect', { mode: 'standalone' })).body.connectionId
  await call('POST', '/beeftv/context', { sessionId: 'session', connectionId, context: { route: '/canvas/a' } })
  const { agent, wakes, injected } = fakeAgent('session', 'running')
  for (let index = 0; index < 5; index++) {
    listeners.get('tools/result')({ name: 'mcp__other__read', arguments: {}, agent }, { content: [] })
  }
  listeners.get('tools/result')({ name: submitName, arguments: {}, agent }, submitResult(['held-1']))
  await until(() => injected.length === 1)
  assert.equal(wakes.length, 0)
  // DSH 的真实顺序是先 claim 再调用 pre-step，claimed 不能提前清掉待投递消息。
  listeners.get('agent/inbox/claimed')({ agent, message: injected[0] })
  const decision = await listeners.get('agent/pre-step')({ agent, turn: 1, messages: injected }, async () => ({ kind: 'enter', messages: injected }))
  assert.deepEqual(decision, { kind: 'reject' })
  // 被拒绝的步骤丢掉注入消息；第一次补投失败也不能把结果丢掉。
  const inject = agent.inject
  agent.inject = () => { throw new Error('会话正忙') }
  listeners.get('agent/inbox/claimed')({ agent, message: { id: 'real-user-message', source: { kind: 'user' } } })
  await sleep(50)
  assert.equal(injected.length, 1)
  agent.inject = inject
  listeners.get('agent/inbox/claimed')({ agent, message: { id: 'real-user-message-2', source: { kind: 'user' } } })
  await until(() => injected.length === 2)
  assert.match(injected[1].content[0].text, /held-1/)
})

test('when task.wait is present but fails, the plugin falls back to task.get', async context => {
  const { call, listeners, workspace } = await startHost(context, { extraOps: [{ id: 'task.wait', readOnly: true }] })
  workspace.taskWait = () => { throw new Error('unavailable') }
  workspace.taskGet = ({ taskId }) => succeededTask(taskId)
  await call('POST', '/beeftv/connect', { mode: 'standalone' })
  const { agent, wakes } = fakeAgent()
  listeners.get('tools/result')({ name: submitName, arguments: {}, agent }, submitResult(['fallback-1']))
  await until(() => wakes.length === 1)
  assert.equal(workspace.calls.some(item => item.op === 'task.get'), true)
})

test('a user stop ends the wait and a late result never wakes the session', async context => {
  const { call, listeners, workspace } = await startHost(context, { extraOps: [{ id: 'task.wait', readOnly: true }] })
  let release
  workspace.taskWait = () => new Promise(resolve => { release = resolve })
  await call('POST', '/beeftv/connect', { mode: 'standalone' })
  const { agent, wakes } = fakeAgent()
  listeners.get('tools/result')({ name: submitName, arguments: {}, agent }, submitResult(['late-1']))
  await until(() => typeof release === 'function')
  listeners.get('session/event')({ id: 'session' }, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  release({ status: 'succeeded', tasks: [succeededTask('late-1')] })
  await sleep(100)
  assert.equal(wakes.length, 0)
})

test('without task.wait the plugin polls task.get instead', async context => {
  const { call, listeners, workspace } = await startHost(context)
  workspace.taskGet = ({ taskId }) => succeededTask(taskId)
  await call('POST', '/beeftv/connect', { mode: 'standalone' })
  const { agent, wakes } = fakeAgent()
  listeners.get('tools/result')({ name: submitName, arguments: {}, agent }, submitResult(['poll-1']))
  await until(() => wakes.length === 1)
  assert.equal(workspace.calls.some(item => item.op === 'task.wait'), false)
  assert.equal(workspace.calls.filter(item => item.op === 'task.get').length, 1)
})

test('a restart reports only generations that really finished, scoped to the same workspace', async context => {
  const { call, workspace, home } = await startHost(context, {
    awaiting: {
      sessions: { s1: { workspaceId: 'verified-workspace', taskIds: ['a'] } },
      away: [{ workspaceId: 'verified-workspace', taskIds: ['b', 'c'] }, { workspaceId: 'another-workspace', taskIds: ['other'] }],
    },
  })
  workspace.taskGet = ({ taskId }) => {
    if (taskId === 'a') return succeededTask(taskId)
    if (taskId === 'c') return { taskId, status: 'failed', error: '素材下载失败' }
    return { taskId, status: 'running' }
  }
  await call('POST', '/beeftv/connect', { mode: 'standalone' })
  const status = (await call('GET', '/beeftv/status')).body
  // a 已成功、c 已失败，b 仍在跑；另一个工作区的任务不串台。
  assert.equal(status.awayNotice, '有 2 个生成在你离开时完成。')
  assert.deepEqual(workspace.calls.map(item => item.op).sort(), ['task.get', 'task.get', 'task.get'])
  assert.equal(workspace.calls.some(item => item.params.taskId === 'other'), false)
  // 不自动续跑。
  assert.equal(workspace.calls.some(item => item.op === 'task.wait'), false)
  // 重连（健康检查）不能让已解析的提示消失。
  assert.equal((await call('POST', '/beeftv/connect', { mode: 'standalone' })).body.awayNotice, '有 2 个生成在你离开时完成。')
  const stored = JSON.parse(await fsPromises.readFile(join(home, 'storages', 'beeftv', 'awaiting.json'), 'utf8')).away
  assert.equal(stored.filter(entry => entry.workspaceId === 'verified-workspace').reduce((sum, entry) => sum + (entry.resolvedCount || 0), 0), 2)
  const cleared = (await call('POST', '/beeftv/away-notice', { seen: true })).body
  assert.equal(cleared.awayNotice, null)
  await sleep(20)
  assert.equal((await call('GET', '/beeftv/status')).body.awayNotice, null)
  const remaining = JSON.parse(await fsPromises.readFile(join(home, 'storages', 'beeftv', 'awaiting.json'), 'utf8')).away
  // 已经关掉的提示清掉已完成计数，但同一工作区里还没核对完的任务（b 仍在跑）继续留着。
  assert.deepEqual(remaining.map(entry => entry.workspaceId), ['verified-workspace', 'another-workspace'])
  assert.deepEqual(remaining[0], { workspaceId: 'verified-workspace', taskIds: ['b'], resolvedCount: 0 })
})

test('a deferred completion does not follow the user into another workspace', async context => {
  const { call, listeners, workspace } = await startHost(context, { extraOps: [{ id: 'task.wait', readOnly: true }] })
  workspace.taskWait = ({ taskId }) => ({ status: 'succeeded', tasks: [succeededTask(taskId)] })
  await call('POST', '/beeftv/connect', { mode: 'standalone' })
  const { agent, wakes } = fakeAgent()
  const originalFollowup = agent.followup
  agent.followup = () => { throw new Error('会话暂时不可投递') }
  listeners.get('tools/result')({ name: submitName, arguments: {}, agent }, submitResult(['t4']))
  await sleep(100)
  assert.equal(wakes.length, 0)
  agent.followup = originalFollowup
  workspace.workspaceId = 'another-workspace'
  await call('POST', '/beeftv/connect', { mode: 'local' })
  listeners.get('agent/inbox/claimed')({ agent, message: { id: 'real-user-message', source: { kind: 'user' } } })
  await sleep(100)
  assert.equal(wakes.length, 0)
})

test('turning auto-continue off stops starting waits and saves the setting', async context => {
  const { call, listeners, workspace, home } = await startHost(context, { extraOps: [{ id: 'task.wait', readOnly: true }] })
  await call('POST', '/beeftv/connect', { mode: 'standalone' })
  const settings = (await call('POST', '/beeftv/settings', { autoContinue: false })).body
  assert.equal(settings.autoContinue, false)
  assert.equal(settings.stepLimit, 0)
  assert.deepEqual(JSON.parse(await fsPromises.readFile(join(home, 'storages', 'beeftv', 'settings.json'), 'utf8')), { autoContinue: false, stepLimit: 0, settingsVersion: 2 })
  const { agent, wakes } = fakeAgent()
  listeners.get('tools/result')({ name: submitName, arguments: {}, agent }, submitResult(['quiet-1']))
  await sleep(100)
  assert.equal(wakes.length, 0)
  assert.equal(workspace.calls.some(item => item.op === 'task.wait'), false)
  assert.equal((await call('POST', '/beeftv/settings', { stepLimit: -1 })).status, 503)
  assert.equal((await call('POST', '/beeftv/settings', { stepLimit: 12 })).body.stepLimit, 12)
  assert.equal((await call('POST', '/beeftv/settings', { stepLimit: 0 })).body.stepLimit, 0)
})

test('the step limit stops only turns that belong to BeefTV', async context => {
  const { call, listeners } = await startHost(context, { pluginSettings: { autoContinue: true, stepLimit: 5 } })
  const connectionId = (await call('POST', '/beeftv/connect', { mode: 'standalone' })).body.connectionId
  await call('POST', '/beeftv/context', { sessionId: 'beef-session', connectionId, context: { route: '/canvas/a' } })
  const other = fakeAgent('other-session')
  for (let index = 0; index < 10; index++) {
    listeners.get('tools/result')({ name: 'mcp__other__read', arguments: {}, agent: other.agent }, { content: [] })
  }
  const allow = async () => ({ kind: 'enter', messages: [] })
  assert.deepEqual(await listeners.get('agent/pre-step')({ agent: { id: 'other-session' }, turn: 1 }, allow), { kind: 'enter', messages: [] })
  const beef = fakeAgent('beef-session')
  for (let index = 0; index < 5; index++) {
    listeners.get('tools/result')({ name: 'mcp__other__read', arguments: {}, agent: beef.agent }, { content: [] })
  }
  const preExecute = listeners.get('tools/pre-execute')
  // 单步内并行工具在达到上限后也要被拒绝，不能等下一个 pre-step。
  const blocked = await preExecute({ name: 'mcp__other__read', arguments: {}, agent: beef.agent }, async () => ({ kind: 'allow' }))
  assert.equal(blocked.kind, 'deny')
  assert.match(blocked.reason, /先停一下/)
  assert.equal((await preExecute({ name: 'mcp__other__read', arguments: {}, agent: other.agent }, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.deepEqual(await listeners.get('agent/pre-step')({ agent: { id: 'beef-session' }, turn: 1 }, allow), { kind: 'reject' })
  const status = (await call('GET', '/beeftv/status')).body
  assert.equal(status.stepNotice, '这一轮已经做了 5 步，先停一下。要继续请再说一句。')
  // DSH 的 pre-step rejection 以 blocked 收尾，这条提示不能在同一轮结束时被清掉。
  listeners.get('session/event')({ id: 'beef-session' }, { type: 'turn/end', data: { reason: { kind: 'blocked' } } })
  assert.equal((await call('GET', '/beeftv/status')).body.stepNotice, '这一轮已经做了 5 步，先停一下。要继续请再说一句。')
  assert.equal((await call('POST', '/beeftv/step-notice', { seen: true })).body.stepNotice, null)
  // 另一轮重新计数。
  listeners.get('session/event')({ id: 'beef-session' }, { type: 'turn/start', data: { turn: 2 } })
  assert.deepEqual(await listeners.get('agent/pre-step')({ agent: { id: 'beef-session' }, turn: 2 }, allow), { kind: 'enter', messages: [] })
})

test('a BeefTV tool call activates the step limit even without a reported view', async context => {
  const { call, listeners } = await startHost(context, { pluginSettings: { autoContinue: true, stepLimit: 5 } })
  await call('POST', '/beeftv/connect', { mode: 'standalone' })
  const { agent } = fakeAgent('tool-session')
  listeners.get('tools/result')({ name: 'mcp__beeftv__canvas_get_ab092b275e46', arguments: {}, agent }, { content: [] })
  for (let index = 0; index < 4; index++) {
    listeners.get('tools/result')({ name: 'mcp__other__read', arguments: {}, agent }, { content: [] })
  }
  assert.deepEqual(await listeners.get('agent/pre-step')({ agent, turn: 1 }, async () => ({ kind: 'enter', messages: [] })), { kind: 'reject' })
})

test('a saved auto-continue off is honored after restart and migrates legacy stepLimit 40 to unlimited', async context => {
  const { call, listeners, workspace, home } = await startHost(context, {
    extraOps: [{ id: 'task.wait', readOnly: true }],
    pluginSettings: { autoContinue: false, stepLimit: 40 },
  })
  const connected = (await call('POST', '/beeftv/connect', { mode: 'standalone' })).body
  assert.equal(connected.autoContinue, false)
  assert.equal(connected.stepLimit, 0)
  await sleep(50)
  assert.deepEqual(JSON.parse(await fsPromises.readFile(join(home, 'storages', 'beeftv', 'settings.json'), 'utf8')), { autoContinue: false, stepLimit: 0, settingsVersion: 2 })
  const { agent, wakes } = fakeAgent()
  listeners.get('tools/result')({ name: submitName, arguments: {}, agent }, submitResult(['quiet-restart']))
  await sleep(150)
  assert.equal(wakes.length, 0)
  assert.equal(workspace.calls.some(item => item.op === 'task.wait'), false)
})

test('a failing awaiting.json write does not block a workspace switch', async context => {
  const { call, listeners, workspace } = await startHost(context, { extraOps: [{ id: 'task.wait', readOnly: true }] })
  await call('POST', '/beeftv/connect', { mode: 'standalone' })
  workspace.taskWait = () => new Promise(resolve => setTimeout(() => resolve({ status: 'pending', taskId: 'disk-1' }), 30))
  const { agent } = fakeAgent()
  listeners.get('tools/result')({ name: submitName, arguments: {}, agent }, submitResult(['disk-1']))
  await sleep(10)
  const realWrite = fsPromises.writeFile
  context.mock.method(fsPromises, 'writeFile', async (path, ...rest) => {
    if (String(path).endsWith('awaiting.json')) throw new Error('disk full')
    return realWrite(path, ...rest)
  })
  syncBuiltinESMExports()
  const switched = await call('POST', '/beeftv/connect', { mode: 'local' })
  assert.equal(switched.status, 200)
  assert.equal(switched.body.connected, true)
  assert.equal(switched.body.mode, 'local')
  assert.equal((await call('GET', '/beeftv/status')).body.connected, true)
})

test('turning auto-continue off withdraws a completion already injected', async context => {
  const { call, listeners, workspace } = await startHost(context, { extraOps: [{ id: 'task.wait', readOnly: true }] })
  workspace.taskWait = ({ taskId }) => ({ status: 'succeeded', tasks: [succeededTask(taskId)] })
  await call('POST', '/beeftv/connect', { mode: 'standalone' })
  const { agent, wakes, injected, removed } = fakeAgent('session', 'running')
  listeners.get('tools/result')({ name: submitName, arguments: {}, agent }, submitResult(['stop-1']))
  await until(() => injected.length === 1)
  await call('POST', '/beeftv/settings', { autoContinue: false })
  await until(() => removed.length === 1)
  assert.equal(removed[0], injected[0].id)
  assert.equal(wakes.length, 0)
})

test('a wait past its deadline moves the tasks to the away list', async context => {
  const dir = await fsPromises.mkdtemp(join(tmpdir(), 'beeftv-await-'))
  const runtime = { operations: [], baseURL: 'http://127.0.0.1:1/api', clientId: 'client', clientToken: 'token' }
  const runner = createAwaitRunner({
    awaitingPath: join(dir, 'awaiting.json'), runtimeOf: () => runtime,
    awaitMaximumMs: 80, taskGetIntervalMs: 10,
  })
  context.after(async () => {
    try {
      await runner.stopPlugin()
    } finally {
      await fsPromises.rm(dir, { recursive: true, force: true })
    }
  })
  runner.dispatch({ type: 'workspaceConnected', workspaceId: 'w1' })
  runner.dispatch({ type: 'tasksSubmitted', sessionId: 's1', workspaceId: 'w1', taskIds: ['timeout-1'], agentStatus: 'idle' })
  await until(() => runner.snapshot().away.length === 1)
  assert.deepEqual(runner.snapshot().away[0], { workspaceId: 'w1', taskIds: ['timeout-1'], resolvedCount: 0 })
})

test('plugin shutdown persists deferred completions as away entries', async context => {
  const dir = await fsPromises.mkdtemp(join(tmpdir(), 'beeftv-await-stop-'))
  context.after(() => fsPromises.rm(dir, { recursive: true, force: true }))
  const awaitingPath = join(dir, 'awaiting.json')
  const runner = createAwaitRunner({ awaitingPath, runtimeOf: () => null })
  runner.dispatch({ type: 'workspaceConnected', workspaceId: 'w1' })
  runner.dispatch({
    type: 'delivered', sessionId: 's1', messageId: null, ok: false,
    outcomes: [{ taskId: 'deferred-1', state: 'succeeded', reason: '' }], workspaceId: 'w1', source: 'wait',
  })
  await runner.stopPlugin()
  const stored = JSON.parse(await fsPromises.readFile(awaitingPath, 'utf8'))
  assert.deepEqual(stored.away, [{ workspaceId: 'w1', taskIds: ['deferred-1'], resolvedCount: 0 }])
})

test('plugin shutdown persists an injected but not entered completion', async context => {
  const { call, listeners, workspace, home, dispose } = await startHost(context, { extraOps: [{ id: 'task.wait', readOnly: true }] })
  workspace.taskWait = ({ taskId }) => ({ status: 'succeeded', tasks: [succeededTask(taskId)] })
  await call('POST', '/beeftv/connect', { mode: 'standalone' })
  const { agent, injected } = fakeAgent('session', 'running')
  listeners.get('tools/result')({ name: submitName, arguments: {}, agent }, submitResult(['pending-shutdown']))
  await until(() => injected.length === 1)
  await dispose()
  const stored = JSON.parse(await fsPromises.readFile(join(home, 'storages', 'beeftv', 'awaiting.json'), 'utf8'))
  assert.ok(stored.away.some(entry => entry.taskIds.includes('pending-shutdown')))
})

test('a corrupt awaiting file is kept aside instead of being silently overwritten', async context => {
  const { call, home } = await startHost(context, { rawAwaiting: '{broken' })
  assert.equal((await call('GET', '/beeftv/status')).status, 200)
  await sleep(50)
  const files = await fsPromises.readdir(join(home, 'storages', 'beeftv'))
  assert.ok(files.some(name => name.startsWith('awaiting.json.corrupt-')))
})

test('a connection settings write failure leaves the host disconnected and recoverable', async context => {
  const { call } = await startHost(context)
  let failWrites = true
  const realWrite = fsPromises.writeFile
  context.mock.method(fsPromises, 'writeFile', async (path, ...rest) => {
    if (failWrites && String(path).endsWith('connection.json')) throw new Error('disk full')
    return realWrite(path, ...rest)
  })
  syncBuiltinESMExports()
  const failed = await call('POST', '/beeftv/connect', { mode: 'standalone' })
  assert.equal(failed.status, 503)
  assert.equal((await call('GET', '/beeftv/status')).body.connected, false)
  failWrites = false
  const recovered = await call('POST', '/beeftv/connect', { mode: 'standalone' })
  assert.equal(recovered.status, 200)
  assert.equal(recovered.body.connected, true)
})

test('a submit result that arrives after a workspace switch is kept for the original workspace', async context => {
  const { call, listeners, workspace, home } = await startHost(context, { extraOps: [{ id: 'task.wait', readOnly: true }] })
  await call('POST', '/beeftv/connect', { mode: 'standalone' })
  const { agent } = fakeAgent()
  const exec = { name: submitName, arguments: {}, agent }
  await listeners.get('tools/pre-execute')(exec, async () => ({ kind: 'allow' }))
  await listeners.get('tools/execute')(exec, async () => submitResult(['switched-1']))
  await call('POST', '/beeftv/connect', { mode: 'local' })
  workspace.calls.length = 0
  listeners.get('tools/result')(exec, submitResult(['switched-1']))
  await sleep(100)
  assert.equal(workspace.calls.some(item => item.op === 'task.wait'), false)
  const stored = JSON.parse(await fsPromises.readFile(join(home, 'storages', 'beeftv', 'awaiting.json'), 'utf8'))
  assert.ok(stored.away.some(entry => entry.taskIds.includes('switched-1')))
})

test('a submit approved after a workspace switch is recorded for the workspace that runs it', async context => {
  const { call, listeners, workspace, home } = await startHost(context, { extraOps: [{ id: 'task.wait', readOnly: true }] })
  await call('POST', '/beeftv/connect', { mode: 'standalone' })
  const { agent } = fakeAgent()
  const exec = { name: submitName, arguments: {}, agent }
  // 审批卡停在旧连接上，批准后真正下发时已经切到新工作区。
  await listeners.get('tools/pre-execute')(exec, async () => ({ kind: 'ask', reason: '批准生成' }))
  await call('POST', '/beeftv/connect', { mode: 'local' })
  workspace.calls.length = 0
  await listeners.get('tools/execute')(exec, async () => submitResult(['approved-1']))
  listeners.get('tools/result')(exec, submitResult(['approved-1']))
  await sleep(100)
  assert.equal(workspace.calls.some(item => item.op === 'task.wait' && item.params.taskId === 'approved-1'), true)
  const stored = JSON.parse(await fsPromises.readFile(join(home, 'storages', 'beeftv', 'awaiting.json'), 'utf8'))
  assert.equal(stored.away.some(entry => entry.taskIds.includes('approved-1')), false)
})

test('a submit dispatched while the old MCP is still registered stays with that connection', async context => {
  let releaseDispose
  const { call, listeners, workspace, home } = await startHost(context, {
    extraOps: [{ id: 'task.wait', readOnly: true }],
    // 只有第一次释放旧连接时挂住；测试收尾再释放新连接必须立即完成。
    mcpDispose: () => releaseDispose ? Promise.resolve() : new Promise(resolve => { releaseDispose = resolve }),
  })
  await call('POST', '/beeftv/connect', { mode: 'standalone' })
  const switching = call('POST', '/beeftv/connect', { mode: 'local' })
  // 切换先把 current 清空，旧 MCP 的 dispose 还没完成；这时下发的调用仍由旧连接执行。
  while ((await call('GET', '/beeftv/status')).body.connected) await sleep(10)
  while (!releaseDispose) await sleep(10)
  const { agent } = fakeAgent()
  const exec = { name: submitName, arguments: {}, agent }
  await listeners.get('tools/execute')(exec, async () => submitResult(['switch-window-1']))
  releaseDispose()
  await switching
  workspace.calls.length = 0
  listeners.get('tools/result')(exec, submitResult(['switch-window-1']))
  await sleep(100)
  assert.equal(workspace.calls.some(item => item.op === 'task.wait'), false)
  const stored = JSON.parse(await fsPromises.readFile(join(home, 'storages', 'beeftv', 'awaiting.json'), 'utf8'))
  assert.ok(stored.away.some(entry => entry.taskIds.includes('switch-window-1')))
})

test('a single-step batch cannot exceed the tool limit', async context => {
  const { call, listeners } = await startHost(context, { pluginSettings: { autoContinue: true, stepLimit: 5 } })
  await call('POST', '/beeftv/connect', { mode: 'standalone' })
  const preExecute = listeners.get('tools/pre-execute')
  const kinds = []
  for (let index = 0; index < 8; index++) {
    const decision = await preExecute({
      name: 'mcp__beeftv__canvas_get_ab092b275e46', arguments: {}, agent: { id: 'batch-session', status: 'running' },
    }, async () => ({ kind: 'allow' }))
    kinds.push(decision.kind)
  }
  assert.deepEqual(kinds, ['allow', 'allow', 'allow', 'allow', 'allow', 'deny', 'deny', 'deny'])
})

test('closing the away notice while disconnected keeps other workspace counts', async context => {
  const { call, workspace, home } = await startHost(context, {
    awaiting: { sessions: {}, away: [{ workspaceId: 'verified-workspace', taskIds: ['a'] }] },
  })
  workspace.taskGet = ({ taskId }) => succeededTask(taskId)
  await call('POST', '/beeftv/connect', { mode: 'standalone' })
  assert.equal((await call('GET', '/beeftv/status')).body.awayNotice, '有 1 个生成在你离开时完成。')
  workspace.available = false
  assert.equal((await probeUntilDisconnected(call)).connected, false)
  assert.equal((await call('POST', '/beeftv/away-notice', { seen: true })).status, 200)
  const stored = JSON.parse(await fsPromises.readFile(join(home, 'storages', 'beeftv', 'awaiting.json'), 'utf8'))
  assert.deepEqual(stored.away.map(entry => ({ taskIds: entry.taskIds, resolvedCount: entry.resolvedCount })), [{ taskIds: [], resolvedCount: 1 }])
})

test('concurrent settings saves do not roll back a successful update', async context => {
  const { call, home } = await startHost(context)
  await call('POST', '/beeftv/connect', { mode: 'standalone' })
  let writes = 0
  const realWrite = fsPromises.writeFile
  context.mock.method(fsPromises, 'writeFile', async (path, ...rest) => {
    if (String(path).endsWith('settings.json') && writes++ === 0) throw new Error('disk full')
    return realWrite(path, ...rest)
  })
  syncBuiltinESMExports()
  const first = call('POST', '/beeftv/settings', { autoContinue: false })
  await sleep(20)
  const second = call('POST', '/beeftv/settings', { stepLimit: 12 })
  const [failed, saved] = await Promise.all([first, second])
  assert.equal(failed.status, 503)
  assert.equal(saved.status, 200)
  assert.equal(saved.body.stepLimit, 12)
  const stored = JSON.parse(await fsPromises.readFile(join(home, 'storages', 'beeftv', 'settings.json'), 'utf8'))
  assert.deepEqual(stored, { autoContinue: true, stepLimit: 12, settingsVersion: 2 })
})

test('a backend agent.guide replaces the fixed section; without it the fixed text stays', async context => {
  const guided = await startHost(context, { extraOps: [{ id: 'agent.guide', readOnly: true }] })
  guided.workspace.guide = { name: 'agent.guide', version: '2', contentHash: 'abc', text: '后端使用说明：先读画布。' }
  await guided.call('POST', '/beeftv/connect', { mode: 'standalone' })
  const text = guided.section('beeftv-creation')
  assert.match(text, /^后端使用说明：先读画布。/)
  assert.match(text, /mcp__beeftv__ 前缀/)
  assert.doesNotMatch(text, /长程视频创作与工作区定制按以下规范完成/)

  const fixed = await startHost(context)
  await fixed.call('POST', '/beeftv/connect', { mode: 'standalone' })
  assert.match(fixed.section('beeftv-creation'), /长程视频创作与工作区定制按以下规范完成/)
})

async function startManagedFeedHarness(context) {
  const { createHash, generateKeyPairSync, sign: signBytes } = await import('node:crypto')
  const { createServer } = await import('node:http')
  const { platformKey } = await import('./runtime-store.js')
  const plat = platformKey()
  assert.ok(plat)
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const spki = publicKey.export({ type: 'spki', format: 'der' })
  const rawPublic = spki.subarray(spki.length - 32).toString('base64')
  const crcTable = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let c = i
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    crcTable[i] = c >>> 0
  }
  const crc32 = buf => {
    let c = 0xffffffff
    for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const makeZip = tag => {
    const entryName = plat.startsWith('darwin-')
      ? ['BeefTV.app/Contents/MacOS/BeefTV', 'BeefTV.app/Contents/MacOS/cli/beeftv']
      : plat === 'linux-amd64'
        ? ['BeefTV-linux/BeefTV', 'BeefTV-linux/cli/beeftv']
        : ['BeefTV.exe', 'cli/beeftv.exe']
    const entries = entryName.map(name => ({ name, data: Buffer.from(`#!/bin/sh\necho ${tag}\n`) }))
    const localParts = []
    const centralParts = []
    let offset = 0
    for (const item of entries) {
      const name = Buffer.from(item.name, 'utf8')
      const crc = crc32(item.data)
      const local = Buffer.alloc(30 + name.length)
      local.writeUInt32LE(0x04034b50, 0)
      local.writeUInt16LE(20, 4)
      local.writeUInt32LE(crc >>> 0, 14)
      local.writeUInt32LE(item.data.length, 18)
      local.writeUInt32LE(item.data.length, 22)
      local.writeUInt16LE(name.length, 26)
      name.copy(local, 30)
      localParts.push(local, item.data)

      const central = Buffer.alloc(46 + name.length)
      central.writeUInt32LE(0x02014b50, 0)
      central.writeUInt16LE((3 << 8) | 20, 4)
      central.writeUInt16LE(20, 6)
      central.writeUInt32LE(crc >>> 0, 16)
      central.writeUInt32LE(item.data.length, 20)
      central.writeUInt32LE(item.data.length, 24)
      central.writeUInt16LE(name.length, 28)
      central.writeUInt32LE((0o100755 << 16) >>> 0, 38)
      central.writeUInt32LE(offset, 42)
      name.copy(central, 46)
      centralParts.push(central)
      offset += local.length + item.data.length
    }
    const cd = Buffer.concat(centralParts)
    const eocd = Buffer.alloc(22)
    eocd.writeUInt32LE(0x06054b50, 0)
    eocd.writeUInt16LE(entries.length, 8)
    eocd.writeUInt16LE(entries.length, 10)
    eocd.writeUInt32LE(cd.length, 12)
    eocd.writeUInt32LE(offset, 16)
    return Buffer.concat([...localParts, cd, eocd])
  }
  const zipV1 = makeZip('v2.4.2')
  const zipV2 = makeZip('v2.4.3')
  const shaV1 = createHash('sha256').update(zipV1).digest('hex')
  const shaV2 = createHash('sha256').update(zipV2).digest('hex')
  const state = { feedVersion: 'v2.4.2' }
  let origin = ''
  const feedServer = createServer((req, res) => {
    if (req.url === '/feed.json') {
      const zip = state.feedVersion === 'v2.4.2' ? zipV1 : zipV2
      const sha = state.feedVersion === 'v2.4.2' ? shaV1 : shaV2
      const payload = Buffer.from(JSON.stringify({
        schema: 2,
        version: state.feedVersion,
        commit: '67becaab7cfd2abe0cb394ec3da81c16115cae7f',
        platforms: { [plat]: { urls: [`${origin}/${state.feedVersion}.zip`], sha256: sha, size: zip.length } },
      }), 'utf8')
      const signature = signBytes(null, payload, privateKey)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ payload: payload.toString('base64'), signature: signature.toString('base64') }))
      return
    }
    const zip = req.url === '/v2.4.3.zip' ? zipV2 : zipV1
    res.writeHead(200, { 'content-length': String(zip.length) })
    res.end(zip)
  })
  await new Promise(resolve => feedServer.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${feedServer.address().port}`
  context.after(() => new Promise(resolve => feedServer.close(resolve)))

  const prevFeed = process.env.BEEFTV_HARNESS_FEED_URL
  const prevKey = process.env.BEEFTV_HARNESS_PUBLIC_KEY
  process.env.BEEFTV_HARNESS_FEED_URL = `${origin}/feed.json`
  process.env.BEEFTV_HARNESS_PUBLIC_KEY = rawPublic
  context.after(() => {
    if (prevFeed === undefined) delete process.env.BEEFTV_HARNESS_FEED_URL
    else process.env.BEEFTV_HARNESS_FEED_URL = prevFeed
    if (prevKey === undefined) delete process.env.BEEFTV_HARNESS_PUBLIC_KEY
    else process.env.BEEFTV_HARNESS_PUBLIC_KEY = prevKey
  })
  return { plat, state }
}

test('Host provisions managed standalone runtime on first connect and supports check/update without dropping workspace', async context => {
  const { state } = await startManagedFeedHarness(context)

  // 真实文件访问与解压命令用于托管 runtimes 目录，只拦截 /Applications 与 bundled runtime 让它走托管下载路径。
  const { call, home, calls, workspace } = await startHost(context, {
    installed: false, bundled: false, realRuntimes: true, appVersion: () => state.feedVersion.replace(/^v/, ''),
  })
  workspace.version = '2.4.2'

  const before = (await call('GET', '/beeftv/status')).body
  assert.equal(before.localApp.compatible, false)
  assert.equal(before.standaloneRuntime.ready, false)

  const connected = await call('POST', '/beeftv/connect', { mode: 'standalone' })
  assert.equal(connected.status, 200, JSON.stringify(connected.body))
  assert.equal(connected.body.connected, true)
  assert.equal(connected.body.mode, 'standalone')
  assert.equal(connected.body.standaloneRuntime.source, 'managed')
  assert.equal(connected.body.standaloneRuntime.version, 'v2.4.2')
  assert.ok(calls.some(item => String(item.command).startsWith(join(home, 'storages', 'beeftv', 'runtimes', 'v2.4.2-'))))

  // 发布新版本 v2.4.3 后检查更新并平滑升级重启
  state.feedVersion = 'v2.4.3'
  const checked = await call('POST', '/beeftv/runtime/check-update', {})
  assert.equal(checked.status, 200, JSON.stringify(checked.body))
  assert.equal(checked.body.standaloneRuntime.updateAvailable.version, 'v2.4.3')

  workspace.version = '2.4.3'
  const updated = await call('POST', '/beeftv/runtime/update', {})
  assert.equal(updated.status, 200, JSON.stringify(updated.body))
  assert.equal(updated.body.connected, true)
  assert.equal(updated.body.standaloneRuntime.version, 'v2.4.3')
  assert.equal(updated.body.standaloneRuntime.updateAvailable, null)
  assert.ok(calls.some(item => String(item.command).startsWith(join(home, 'storages', 'beeftv', 'runtimes', 'v2.4.3-'))))
})

test('Host refuses runtime update while paid generations are awaited', async context => {
  const { call, listeners, workspace } = await startHost(context, { extraOps: [{ id: 'task.wait', readOnly: true }] })
  workspace.taskWait = () => new Promise(() => {})
  await call('POST', '/beeftv/connect', { mode: 'standalone' })
  const { agent } = fakeAgent()
  listeners.get('tools/result')({ name: submitName, arguments: {}, agent }, submitResult(['task-in-flight']))
  const blocked = await call('POST', '/beeftv/runtime/update', {})
  assert.equal(blocked.status, 503)
  assert.match(blocked.body.error, /有生成或工具任务正在进行/)
})

test('Host refuses runtime update while an mcp__beeftv__ tool call is in flight and unblocks once it settles', async context => {
  const prevFeed = process.env.BEEFTV_HARNESS_FEED_URL
  process.env.BEEFTV_HARNESS_FEED_URL = 'http://127.0.0.1:1/feed.json'
  context.after(() => {
    if (prevFeed === undefined) delete process.env.BEEFTV_HARNESS_FEED_URL
    else process.env.BEEFTV_HARNESS_FEED_URL = prevFeed
  })
  const { call, listeners } = await startHost(context)
  await call('POST', '/beeftv/connect', { mode: 'standalone' })
  let finishTool
  const pendingTool = listeners.get('tools/execute')({ name: 'mcp__beeftv__canvas_create' }, () => new Promise(resolve => { finishTool = resolve }))
  const blocked = await call('POST', '/beeftv/runtime/update', {})
  assert.equal(blocked.status, 503)
  assert.match(blocked.body.error, /有生成或工具任务正在进行/)
  finishTool({ content: [] })
  await pendingTool
  // 工具完成后不再因在途调用拦截（离线 loopback feed 立即返回网络错误，不触发在途任务拦截）
  const afterTool = await call('POST', '/beeftv/runtime/update', {})
  assert.doesNotMatch(String(afterTool.body?.error || ''), /有生成或工具任务正在进行/)
})

test('runtime close waits for a slow-exiting owned child process to actually terminate', async context => {
  context.after(() => {
    context.mock.restoreAll()
    syncBuiltinESMExports()
  })
  let exited = false
  const signals = []
  context.mock.method(fsPromises, 'access', async () => {})
  context.mock.method(childProcess, 'spawn', () => {
    const child = new EventEmitter()
    child.exitCode = null
    child.signalCode = null
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.kill = sig => {
      signals.push(sig)
      if (sig === 'SIGKILL') {
        setTimeout(() => {
          exited = true
          child.signalCode = 'SIGKILL'
          child.emit('exit', null, 'SIGKILL')
        }, 25)
      }
    }
    queueMicrotask(() => {
      child.stdout.end(JSON.stringify({
        bridgeURL: 'http://127.0.0.1:1234', baseURL: 'http://127.0.0.1:1234/api',
        bridgeToken: 'test-bridge', owned: true, version: '2.4.2',
      }) + '\n')
    })
    return child
  })
  syncBuiltinESMExports()

  const started = await runtime.startRuntime('/tmp/slow-close-workspace')
  await started.close({ graceMs: 15, killMs: 15 })
  assert.equal(exited, true)
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL'])
})

test('Host rolls back to previous managed runtime and discards broken candidate when updated binary fails version/health check', async context => {
  const { plat, state } = await startManagedFeedHarness(context)

  // 模拟新版本 v2.4.3 启动时意外返回旧版本号 2.4.2（如慢退出旧进程占用了控制通道），触发校验失败与回滚。
  const { call, home, workspace } = await startHost(context, {
    installed: false, bundled: false, realRuntimes: true, appVersion: '2.4.2',
  })
  workspace.version = '2.4.2'

  const initial = await call('POST', '/beeftv/connect', { mode: 'standalone' })
  assert.equal(initial.status, 200, JSON.stringify(initial.body))
  assert.equal(initial.body.standaloneRuntime.version, 'v2.4.2')

  state.feedVersion = 'v2.4.3'
  const failedUpdate = await call('POST', '/beeftv/runtime/update', {})
  assert.equal(failedUpdate.status, 503)
  assert.match(failedUpdate.body.error, /版本不匹配/)

  // current.json 仍指向 v2.4.2，坏的 v2.4.3 目录已被清理，且工作区自动恢复为已连接 v2.4.2
  const pointer = JSON.parse(await fsPromises.readFile(join(home, 'storages', 'beeftv', 'runtimes', 'current.json'), 'utf8'))
  assert.equal(pointer.version, 'v2.4.2')
  await assert.rejects(() => originalAccess(join(home, 'storages', 'beeftv', 'runtimes', `v2.4.3-${plat}`)))
  const recovered = (await call('GET', '/beeftv/status')).body
  assert.equal(recovered.connected, true)
  assert.equal(recovered.standaloneRuntime.version, 'v2.4.2')
})

test('canvas.timeline.render and deliver enter automatic wait/wake without requiring paid generation approval', async context => {
  const renderTool = 'mcp__beeftv__canvas_timeline_render_ab092b275e46'
  const deliverTool = 'mcp__beeftv__canvas_timeline_deliver_ab092b275e46'
  const renderResult = taskId => ({ content: [{ type: 'text', text: JSON.stringify({ op: 'canvas.timeline.render', result: { canvasId: 'c1', taskId, status: 'queued', local: true, charged: false } }) }] })
  const deliverResult = renderTaskId => ({ content: [{ type: 'text', text: JSON.stringify({ op: 'canvas.timeline.deliver', result: { canvasId: 'c1', renderTaskId, status: 'queued', local: true, charged: false } }) }] })
  assert.deepEqual(submittedTaskIds(renderTool, renderResult('render-1')), ['render-1'])
  assert.deepEqual(submittedTaskIds(deliverTool, deliverResult('deliver-1')), ['deliver-1'])
  assert.deepEqual(submittedTaskIds(renderTool, { ...renderResult('render-1'), isError: true }), [])

  const { call, listeners, workspace } = await startHost(context, {
    extraOps: [
      { id: 'task.wait', readOnly: true },
      { id: 'canvas.timeline.render', readOnly: false, replay: 'safe', submitsGeneration: false },
    ],
  })
  workspace.taskWait = ({ taskId }) => ({ tasks: [{ taskId, status: 'succeeded', state: 'completed', reason: 'saved' }], pending: 0, completed: 1, failed: 0 })
  await call('POST', '/beeftv/connect', { mode: 'standalone' })
  const decision = await listeners.get('tools/pre-execute')({ name: renderTool, arguments: { canvasId: 'c1', expectedRevision: 1 }, agent: { session: { id: 's1' } } }, async () => ({ kind: 'allow' }))
  assert.deepEqual(decision, { kind: 'allow' })
  const { agent, wakes } = fakeAgent('render-session')
  listeners.get('tools/result')({ name: renderTool, arguments: { canvasId: 'c1' }, agent }, renderResult('render-task-1'))
  await until(() => wakes.length === 1)
  assert.match(wakes[0].content[0].text, /1 个成功.*render-task-1/)
  assert.equal(workspace.calls.some(item => item.op === 'task.wait' && item.params.taskId === 'render-task-1'), true)
})

test('taskOutcome and waitOutcome classify Go authoritative task.outcome and task.wait states identically', () => {
  // Go 权威 outcome.phase=ready 即使无 outputs 数组（如文本/无产物任务）也直接判完成。
  assert.equal(taskOutcome({ taskId: 'text-1', status: 'succeeded', outcome: { phase: 'ready', reason: 'result_ready' } }).state, 'succeeded')
  assert.equal(waitOutcome({ tasks: [{ taskId: 'text-1', status: 'succeeded', outcome: { phase: 'ready', reason: 'result_ready' } }] }, 'text-1').state, 'succeeded')
  // Go task.wait 对成功生成但永久物化失败返回 status=succeeded + state=failed + reason=materialization_failed -> incomplete。
  const realWaitMat = waitOutcome({ tasks: [{ taskId: 'mat-1', status: 'succeeded', state: 'failed', reason: 'materialization_failed' }], failed: 1, pending: 0 }, 'mat-1')
  assert.equal(realWaitMat.state, 'incomplete')
  assert.match(realWaitMat.reason, /只能重新保存/)
  // 顶层 status=failed 但任务项带 outcome.phase=retrievable 时仍为 pending，不误判终态失败。
  assert.equal(waitOutcome({ status: 'failed', tasks: [{ taskId: 'ret-1', status: 'failed', outcome: { phase: 'retrievable' } }] }, 'ret-1').state, 'pending')
  assert.equal(waitOutcome({ tasks: [{ taskId: 'ret-2', status: 'failed', outcome: { phase: 'retrievable' } }] }, 'ret-2').state, 'pending')
  // 顶层 status=succeeded 但任务项或 outcome 仍在 fetching/downloading/materialization_failed 时，必须以任务项权威状态为准。
  assert.equal(waitOutcome({ status: 'succeeded', tasks: [{ taskId: 'fetch-1', status: 'succeeded', outcome: { phase: 'fetching' } }] }, 'fetch-1').state, 'pending')
  assert.equal(waitOutcome({ status: 'succeeded', outcome: { phase: 'fetching' } }, 'fetch-2').state, 'pending')
  assert.equal(waitOutcome({ status: 'succeeded', tasks: [{ taskId: 'dl-1', status: 'succeeded', state: 'downloading' }] }, 'dl-1').state, 'pending')
  assert.equal(waitOutcome({ status: 'succeeded', tasks: [{ taskId: 'inc-1', status: 'succeeded', reason: 'materialization_failed' }] }, 'inc-1').state, 'incomplete')
})

test('transient /api/health failures do not kill a healthy running backend until consecutive threshold is reached', async context => {
  const { call, workspace } = await startHost(context)
  const initial = await call('POST', '/beeftv/connect', { mode: 'standalone' })
  assert.equal(initial.status, 200)
  const connId = initial.body.connectionId

  // 第 1、2 次健康检查失败不应断开或杀掉运行中的后端。
  workspace.available = false
  const firstFail = (await call('GET', '/beeftv/status')).body
  assert.equal(firstFail.connected, true)
  assert.equal(firstFail.connectionId, connId)
  const secondFail = (await call('GET', '/beeftv/status')).body
  assert.equal(secondFail.connected, true)
  assert.equal(secondFail.connectionId, connId)

  // 中间恢复一次健康后，连续失败计数清零，再出现 1 次抖动仍不会断开。
  workspace.available = true
  const recovered = (await call('GET', '/beeftv/status')).body
  assert.equal(recovered.connected, true)
  assert.equal(recovered.connectionId, connId)

  workspace.available = false
  assert.equal((await call('GET', '/beeftv/status')).body.connected, true)
  assert.equal((await call('GET', '/beeftv/status')).body.connected, true)
  // 第 3 次连续失败后才断开连接并释放旧运行时。
  const thirdFail = (await call('GET', '/beeftv/status')).body
  assert.equal(thirdFail.connected, false)
  assert.equal(thirdFail.connectionId, null)
})

test('local attach mode (owned=false with exited attach helper child) preserves 3-failure health tolerance', async context => {
  const { call, workspace } = await startHost(context)
  const realSpawn = childProcess.spawn
  context.mock.method(childProcess, 'spawn', (...args) => {
    const child = realSpawn(...args)
    // 模拟真实 local attach 子进程打印就绪 JSON 后立刻 exitCode=0 退出（owned=false）。
    child.exitCode = 0
    return child
  })
  syncBuiltinESMExports()

  const initial = await call('POST', '/beeftv/connect', { mode: 'local' })
  assert.equal(initial.status, 200)
  const connId = initial.body.connectionId

  workspace.available = false
  // 第 1、2 次健康检查失败不得因 owned=false 的 attach 子进程 exitCode=0 而提前断开！
  const fail1 = (await call('GET', '/beeftv/status')).body
  assert.equal(fail1.connected, true)
  assert.equal(fail1.connectionId, connId)
  const fail2 = (await call('GET', '/beeftv/status')).body
  assert.equal(fail2.connected, true)
  assert.equal(fail2.connectionId, connId)
  // 第 3 次连续失败后正常断开。
  const fail3 = (await call('GET', '/beeftv/status')).body
  assert.equal(fail3.connected, false)
})

// ---- 统一 MCP 网关（beeftv.discover / beeftv.call）、生态审批脱敏与能力边界 ----

const fullGatewayOps = [
  { id: 'canvas.digest', readOnly: true, replay: 'safe' },
  { id: 'canvas.get', readOnly: true, replay: 'safe' },
  { id: 'canvas.create', readOnly: false, replay: 'unsafe', submitsGeneration: false },
  { id: 'canvas.video.extract_frames', readOnly: false, replay: 'safe', submitsGeneration: false },
  { id: 'canvas.generation.propose', readOnly: true, replay: 'safe', submitsGeneration: false },
  { id: 'canvas.generation.submit', readOnly: false, replay: 'safe', submitsGeneration: true },
  { id: 'canvas.generation.regenerate', readOnly: false, replay: 'safe', submitsGeneration: true },
  { id: 'canvas.timeline.render', readOnly: false, replay: 'safe', submitsGeneration: false },
  { id: 'canvas.timeline.deliver', readOnly: false, replay: 'safe', submitsGeneration: false },
  { id: 'canvas.media.upscale', readOnly: false, replay: 'safe', submitsGeneration: true },
  { id: 'canvas.video.smart_erase', readOnly: false, replay: 'safe', submitsGeneration: true },
  { id: 'media.review', readOnly: true, replay: 'unsafe', submitsGeneration: false },
  { id: 'media.transcribe', readOnly: true, replay: 'unsafe', submitsGeneration: false },
  { id: 'workspace.channel.list', readOnly: true, replay: 'safe', submitsGeneration: false },
  { id: 'workspace.channel.probe', readOnly: true, replay: 'safe', submitsGeneration: false },
  { id: 'workspace.channel.upsert', readOnly: false, replay: 'safe', submitsGeneration: false },
  { id: 'workspace.web_search.configure', readOnly: false, replay: 'safe', submitsGeneration: false },
  { id: 'workspace.settings.get', readOnly: true, replay: 'safe', submitsGeneration: false },
  { id: 'workspace.settings.update', readOnly: false, replay: 'safe', submitsGeneration: false },
  { id: 'plugin.catalog', readOnly: true, replay: 'safe', submitsGeneration: false },
  { id: 'plugin.protocol.validate', readOnly: true, replay: 'safe', submitsGeneration: false },
  { id: 'plugin.protocol.try', readOnly: true, replay: 'safe', submitsGeneration: false },
  { id: 'plugin.protocol.install', readOnly: false, replay: 'safe', submitsGeneration: false },
  { id: 'plugin.install', readOnly: false, replay: 'safe', submitsGeneration: false },
  { id: 'skill.catalog', readOnly: true, replay: 'safe', submitsGeneration: false },
  { id: 'skill.draft', readOnly: false, replay: 'safe', submitsGeneration: false },
  { id: 'skill.market.install', readOnly: false, replay: 'safe', submitsGeneration: false },
  { id: 'skill.github.install', readOnly: false, replay: 'safe', submitsGeneration: false },
  { id: 'web.search', readOnly: true, replay: 'safe', submitsGeneration: false },
  { id: 'web.fetch', readOnly: true, replay: 'safe', submitsGeneration: false },
]

const fullGatewayBusinessTools = [
  { id: 'business_get_style_profiles', method: 'GET', path: '/style-profiles', readOnly: true, submitsGeneration: false },
  { id: 'business_put_canvas_projects_id', method: 'PUT', path: '/canvas-projects/:id', readOnly: false, submitsGeneration: false },
  { id: 'business_post_tasks', method: 'POST', path: '/tasks', readOnly: false, submitsGeneration: true },
  { id: 'business_get_generation_weird', method: 'GET', path: '/weird-gen', readOnly: true, submitsGeneration: true },
]

test('resolveEffectiveCall normalizes direct tools, beeftv.discover, and beeftv.call without reading op args from body', () => {
  assert.equal(resolveEffectiveCall('mcp__other__beeftv_call', { tool: 'canvas.get' }).isBeefTV, false)

  const discover = resolveEffectiveCall('mcp__beeftv__beeftv_discover_ab092b275e46', { category: 'media' })
  assert.equal(discover.isBeefTV, true)
  assert.equal(discover.isDiscover, true)
  assert.equal(discover.targetId, 'beeftv.discover')

  const opCall = resolveEffectiveCall('mcp__beeftv__beeftv_call_ab092b275e46', {
    tool: 'canvas.media.upscale',
    args: { canvasId: 'c1', nodeId: 'n1', estimateOnly: true },
  })
  assert.equal(opCall.gateway, 'beeftv.call')
  assert.equal(opCall.targetId, 'canvas.media.upscale')
  assert.equal(opCall.isBusiness, false)
  assert.deepEqual(opCall.args, { canvasId: 'c1', nodeId: 'n1', estimateOnly: true })

  // 与 Go mcp_gateway.go 一致：工作区操作不从 body 读取参数，防止用 body.estimateOnly 绕过审批。
  const spoofedBodyOp = resolveEffectiveCall('mcp__beeftv__beeftv_call', {
    tool: 'canvas.media.upscale',
    body: { estimateOnly: true },
  })
  assert.deepEqual(spoofedBodyOp.args, {})

  const bizCall = resolveEffectiveCall('mcp__beeftv__beeftv_call', {
    tool: 'business_put_canvas_projects_id',
    path: { id: 'c9' },
    body: { project: { revision: 0 } },
  })
  assert.equal(bizCall.isBusiness, true)
  assert.deepEqual(bizCall.args, { project: { revision: 0 } })
  assert.equal(bizCall.rawArgs.path.id, 'c9')

  assert.equal(resolveEffectiveCall('mcp__beeftv__beeftv_call', {}).missingTarget, true)
  assert.equal(resolveEffectiveCall('mcp__beeftv__beeftv_call', { tool: '   ' }).missingTarget, true)
})

test('beeftv.discover is always allowed and beeftv.call enforces exact op, business, estimateOnly, transcribe, ecosystem, and fail-closed approval rules', () => {
  const callTool = 'mcp__beeftv__beeftv_call_ab092b275e46'
  const discoverTool = 'mcp__beeftv__beeftv_discover_ab092b275e46'

  // beeftv.discover 即使在目录缺失窗口也始终放行。
  assert.equal(requiresGenerationApproval(discoverTool, {}), false)
  assert.equal(requiresGenerationApproval('mcp__beeftv__beeftv_discover', {}, fullGatewayBusinessTools, fullGatewayOps), false)

  // 只读和普通非付费操作经 beeftv_call 调用不弹审批（点号与下划线 tool 名均一致）。
  for (const opId of ['canvas.digest', 'canvas_digest', 'canvas.create', 'canvas.video.extract_frames', 'canvas_video_extract_frames', 'canvas.timeline.deliver', 'workspace.channel.list', 'workspace.channel.probe', 'plugin.catalog', 'plugin.protocol.validate', 'plugin.protocol.try', 'skill.catalog', 'skill.draft']) {
    assert.equal(requiresGenerationApproval(callTool, { tool: opId, args: {} }, fullGatewayBusinessTools, fullGatewayOps), false, opId)
  }

  // submitsGeneration: true 的付费操作经 beeftv.call 调用必须审批（点号与下划线 tool 名均一致生效）。
  for (const opId of ['canvas.generation.submit', 'canvas_generation_submit', 'canvas.generation.regenerate', 'canvas_generation_regenerate']) {
    assert.equal(requiresGenerationApproval(callTool, { tool: opId, args: {} }, fullGatewayBusinessTools, fullGatewayOps), true, opId)
    assert.equal(requiresGenerationApproval(callTool, { tool: opId, args: {} }), true, `${opId} without catalog`)
  }

  // canvas.media.upscale 与 canvas.video.smart_erase 仅在严格布尔 args.estimateOnly === true 时免审批。
  for (const opId of ['canvas.media.upscale', 'canvas_media_upscale', 'canvas.video.smart_erase', 'canvas_video_smart_erase']) {
    const direct = `mcp__beeftv__${opId.replace(/\./g, '_')}_ab092b275e46`
    assert.equal(requiresGenerationApproval(direct, { canvasId: 'c1', nodeId: 'n1', estimateOnly: true }, fullGatewayBusinessTools, fullGatewayOps), false, `${opId} direct estimateOnly`)
    assert.equal(requiresGenerationApproval(direct, { canvasId: 'c1', nodeId: 'n1', estimateOnly: false }, fullGatewayBusinessTools, fullGatewayOps), true, `${opId} direct false`)
    assert.equal(requiresGenerationApproval(direct, { canvasId: 'c1', nodeId: 'n1' }, fullGatewayBusinessTools, fullGatewayOps), true, `${opId} direct omitted`)
    assert.equal(requiresGenerationApproval(callTool, { tool: opId, args: { canvasId: 'c1', nodeId: 'n1', estimateOnly: true } }, fullGatewayBusinessTools, fullGatewayOps), false, `${opId} wrapped estimateOnly`)
    assert.equal(requiresGenerationApproval(callTool, { tool: opId, args: { canvasId: 'c1', nodeId: 'n1', estimateOnly: 'true' } }, fullGatewayBusinessTools, fullGatewayOps), true, `${opId} string true must not bypass`)
    assert.equal(requiresGenerationApproval(callTool, { tool: opId, body: { estimateOnly: true } }, fullGatewayBusinessTools, fullGatewayOps), true, `${opId} body estimateOnly must not bypass`)
    assert.equal(requiresGenerationApproval(callTool, { tool: opId, args: { canvasId: 'c1', nodeId: 'n1' } }, fullGatewayBusinessTools, fullGatewayOps), true, `${opId} wrapped paid`)
    assert.equal(requiresGenerationApproval(callTool, { tool: opId, args: { canvasId: 'c1', nodeId: 'n1' } }), true, `${opId} wrapped paid without catalog`)
  }

  // media.review 始终审批；media.transcribe 省略/空白 model 走本地免费 Whisper 免审批，非空 model 走云端付费必须审批。
  assert.equal(requiresGenerationApproval(callTool, { tool: 'media.review', args: { startMs: 0, endMs: 5000 } }, fullGatewayBusinessTools, fullGatewayOps), true)
  assert.equal(requiresGenerationApproval(callTool, { tool: 'media_review', args: { startMs: 0, endMs: 5000 } }, fullGatewayBusinessTools, fullGatewayOps), true)
  assert.equal(requiresGenerationApproval('mcp__beeftv__media_transcribe_ab092b275e46', { canvasId: 'c1' }, fullGatewayBusinessTools, fullGatewayOps), false)
  assert.equal(requiresGenerationApproval('mcp__beeftv__media_transcribe_ab092b275e46', { canvasId: 'c1', model: '   ' }, fullGatewayBusinessTools, fullGatewayOps), false)
  assert.equal(requiresGenerationApproval('mcp__beeftv__media_transcribe_ab092b275e46', { canvasId: 'c1', model: 'whisper-1' }, fullGatewayBusinessTools, fullGatewayOps), true)
  assert.equal(requiresGenerationApproval(callTool, { tool: 'media.transcribe', args: { canvasId: 'c1' } }, fullGatewayBusinessTools, fullGatewayOps), false)
  assert.equal(requiresGenerationApproval(callTool, { tool: 'media_transcribe', args: { canvasId: 'c1' } }, fullGatewayBusinessTools, fullGatewayOps), false)
  assert.equal(requiresGenerationApproval(callTool, { tool: 'media.transcribe', args: { canvasId: 'c1', model: '' } }, fullGatewayBusinessTools, fullGatewayOps), false)
  assert.equal(requiresGenerationApproval(callTool, { tool: 'media.transcribe', args: { canvasId: 'c1', model: 'sensevoice-cloud' } }, fullGatewayBusinessTools, fullGatewayOps), true)
  assert.equal(requiresGenerationApproval(callTool, { tool: 'media_transcribe', args: { canvasId: 'c1', model: 'sensevoice-cloud' } }, fullGatewayBusinessTools, fullGatewayOps), true)
  assert.equal(unsafeOperation(callTool, fullGatewayOps, { tool: 'media.transcribe', args: { canvasId: 'c1' } }), undefined)
  assert.equal(unsafeOperation(callTool, fullGatewayOps, { tool: 'media.transcribe', args: { canvasId: 'c1', model: 'whisper-1' } })?.id, 'media.transcribe')

  // 6 个生态审批操作与 Go IsEcosystemApprovalOp 严格一致，直连与 beeftv.call 均要求审批（含下划线别名）。
  assert.deepEqual([...ecosystemApprovalOps].sort(), [
    'plugin.install',
    'plugin.protocol.install',
    'skill.github.install',
    'skill.market.install',
    'workspace.channel.upsert',
    'workspace.web_search.configure',
  ])
  for (const opId of ecosystemApprovalOps) {
    const direct = `mcp__beeftv__${opId.replace(/[^A-Za-z0-9_-]/g, '_')}_ab092b275e46`
    assert.equal(requiresGenerationApproval(direct, {}, fullGatewayBusinessTools, fullGatewayOps), true, `${opId} direct`)
    assert.equal(requiresGenerationApproval(callTool, { tool: opId, args: {} }, fullGatewayBusinessTools, fullGatewayOps), true, `${opId} wrapped`)
    assert.equal(requiresGenerationApproval(callTool, { tool: opId.replace(/\./g, '_'), args: {} }, fullGatewayBusinessTools, fullGatewayOps), true, `${opId} underscore wrapped`)
    assert.equal(requiresGenerationApproval(callTool, { tool: opId.replace(/\./g, '_'), args: {} }), true, `${opId} underscore wrapped without catalog`)
  }
  // workspace.settings.get 只读免审批；workspace.settings.update 仅在修改非空自定义下载目录或网络代理时要求审批。
  assert.equal(requiresGenerationApproval(callTool, { tool: 'workspace.settings.get', args: {} }, fullGatewayBusinessTools, fullGatewayOps), false)
  assert.equal(requiresGenerationApproval(callTool, { tool: 'workspace.settings.update', args: { taskCompletionSound: true, taskCompletionSoundPreset: 'marimba', autoDownloadEnabled: true } }, fullGatewayBusinessTools, fullGatewayOps), false)
  assert.equal(requiresGenerationApproval(callTool, { tool: 'workspace.settings.update', args: { autoDownloadDirectory: '' } }, fullGatewayBusinessTools, fullGatewayOps), false)
  assert.equal(requiresGenerationApproval(callTool, { tool: 'workspace.settings.update', args: { autoDownloadDirectory: '/tmp/exports' } }, fullGatewayBusinessTools, fullGatewayOps), true)
  assert.equal(requiresGenerationApproval(callTool, { tool: 'workspace.settings.update', args: { networkProxyMode: 'direct' } }, fullGatewayBusinessTools, fullGatewayOps), true)
  assert.match(
    approvalReason(callTool, { tool: 'workspace.settings.update', args: { autoDownloadDirectory: '/tmp/exports', networkProxyMode: 'direct' } }, fullGatewayBusinessTools, new Map(), fullGatewayOps),
    /修改工作区敏感设置.*自动下载目录：\/tmp\/exports.*网络代理改为直连/,
  )

  // business_* 经 beeftv.call 调用：仅 readOnly && !submitsGeneration 免审批。
  assert.equal(requiresGenerationApproval(callTool, { tool: 'business_get_style_profiles' }, fullGatewayBusinessTools, fullGatewayOps), false)
  assert.equal(requiresGenerationApproval(callTool, { tool: 'business_put_canvas_projects_id' }, fullGatewayBusinessTools, fullGatewayOps), true)
  assert.equal(requiresGenerationApproval(callTool, { tool: 'business_post_tasks' }, fullGatewayBusinessTools, fullGatewayOps), true)
  assert.equal(requiresGenerationApproval(callTool, { tool: 'business_get_generation_weird' }, fullGatewayBusinessTools, fullGatewayOps), true)
  assert.equal(requiresGenerationApproval(callTool, { tool: 'business_get_unknown' }, fullGatewayBusinessTools, fullGatewayOps), true)

  // 未知目标、缺失 tool、非法格式名或目录缺失一律 fail-closed。
  for (const badArgs of [undefined, {}, { tool: '' }, { tool: '   ' }, { tool: 123 }, { tool: 'unknown.future.op', args: {} }, { tool: 'unknown_future_op', args: {} }, { tool: 'canvas-digest', args: {} }]) {
    assert.equal(requiresGenerationApproval(callTool, badArgs, fullGatewayBusinessTools, fullGatewayOps), true, JSON.stringify(badArgs))
  }
  assert.equal(requiresGenerationApproval(callTool, { tool: 'canvas.digest', args: {} }, fullGatewayBusinessTools, undefined), true)
  assert.equal(requiresGenerationApproval(callTool, { tool: 'canvas_digest', args: {} }, fullGatewayBusinessTools, undefined), true)
  assert.equal(requiresGenerationApproval(callTool, { tool: 'business_get_style_profiles' }, fullGatewayBusinessTools, undefined), true)
})

test('approvalReason explains wrapped ops clearly and strictly redacts all secrets across all 6 ecosystem ops', () => {
  const callTool = 'mcp__beeftv__beeftv_call_ab092b275e46'
  const secrets = [
    'sk-live-api-secret-111',
    'sk-secret-key-222',
    'tok-secret-333',
    'pw-secret-444',
    'sk-header-secret-555',
    'sk-xheader-666',
    'sk-query-secret-777',
    'frag-secret-888',
    'ghp_super_secret_999',
    'npm_secret_000',
    'sk-manifest-auth-abc',
    'sk-readme-secret-def',
  ]
  const assertNoSecrets = (reason, label) => {
    for (const secret of secrets) {
      assert.equal(reason.includes(secret), false, `${label} leaked secret ${secret}: ${reason}`)
    }
  }

  const channelReason = approvalReason(callTool, {
    tool: 'workspace.channel.upsert',
    args: {
      id: 'openrouter',
      name: 'OpenRouter',
      baseUrl: 'https://user:pw-secret-444@openrouter.ai/api/v1?api_key=sk-query-secret-777#frag-secret-888',
      apiFormat: 'openai',
      apiKey: 'sk-live-api-secret-111',
      secretKey: 'sk-secret-key-222',
      token: 'tok-secret-333',
      password: 'pw-secret-444',
      models: ['gpt-4o', 'claude-3.7'],
      customHeaders: { Authorization: 'Bearer sk-header-secret-555' },
      headers: { 'X-Api-Key': 'sk-xheader-666' },
    },
  }, fullGatewayBusinessTools, new Map(), fullGatewayOps)
  assert.match(channelReason, /配置模型渠道「OpenRouter」/)
  assert.match(channelReason, /https:\/\/openrouter\.ai\/api\/v1/)
  assert.match(channelReason, /协议 openai/)
  assert.match(channelReason, /含 2 个模型/)
  assert.match(channelReason, /写入新密钥/)
  assert.match(channelReason, /含自定义请求头/)
  assertNoSecrets(channelReason, 'workspace.channel.upsert')

  const webSearchReason = approvalReason(callTool, {
    tool: 'workspace.web_search.configure',
    args: {
      mode: 'custom',
      provider: 'tavily',
      baseUrl: 'https://user:pw-secret-444@api.tavily.com/search?token=sk-query-secret-777',
      apiKey: 'sk-live-api-secret-111',
      customHeaders: { Authorization: 'Bearer sk-header-secret-555' },
    },
  }, fullGatewayBusinessTools, new Map(), fullGatewayOps)
  assert.match(webSearchReason, /修改联网搜索配置/)
  assert.match(webSearchReason, /服务：tavily/)
  assert.match(webSearchReason, /https:\/\/api\.tavily\.com\/search/)
  assert.match(webSearchReason, /更新 API Key/)
  assertNoSecrets(webSearchReason, 'workspace.web_search.configure')

  const protocolReason = approvalReason(callTool, {
    tool: 'plugin.protocol.install',
    args: {
      manifest: JSON.stringify({
        apiVersion: 'beeftv.plugin/v2',
        id: 'custom-acme-video',
        name: 'Acme Video',
        contributes: { providers: [{ id: 'custom-acme-video', auth: { token: 'sk-manifest-auth-abc' } }] },
      }),
      readme: '使用说明：sk-readme-secret-def',
    },
  }, fullGatewayBusinessTools, new Map(), fullGatewayOps)
  assert.match(protocolReason, /安装自定义协议插件「Acme Video」（custom-acme-video）/)
  assertNoSecrets(protocolReason, 'plugin.protocol.install')

  const pluginInstallReason = approvalReason(callTool, {
    tool: 'plugin.install',
    args: {
      source: 'https://user:ghp_super_secret_999@github.com/org/plugin.tgz?token=tok-secret-333',
      registry: 'https://user:npm_secret_000@registry.npmjs.org?auth=sk-query-secret-777',
    },
  }, fullGatewayBusinessTools, new Map(), fullGatewayOps)
  assert.match(pluginInstallReason, /安装插件包：https:\/\/github\.com\/org\/plugin\.tgz/)
  assert.match(pluginInstallReason, /源：https:\/\/registry\.npmjs\.org/)
  assertNoSecrets(pluginInstallReason, 'plugin.install')

  const skillMarketReason = approvalReason(callTool, {
    tool: 'skill.market.install',
    args: { skillId: 'storyboard-pro', releaseId: 'v1.2.0', token: 'tok-secret-333' },
  }, fullGatewayBusinessTools, new Map(), fullGatewayOps)
  assert.match(skillMarketReason, /从技能市场安装技能「storyboard-pro」（版本 v1\.2\.0）/)
  assertNoSecrets(skillMarketReason, 'skill.market.install')

  const skillGithubReason = approvalReason(callTool, {
    tool: 'skill.github.install',
    args: { url: 'https://ghp_super_secret_999@github.com/org/skills?token=tok-secret-333#frag-secret-888', ref: 'main' },
  }, fullGatewayBusinessTools, new Map(), fullGatewayOps)
  assert.match(skillGithubReason, /从 GitHub 安装技能：https:\/\/github\.com\/org\/skills（版本 main）/)
  assertNoSecrets(skillGithubReason, 'skill.github.install')

  // 付费媒体处理、审片、云端转写、报价提交、业务接口与缺失目标均有清晰中文提示。
  assert.match(approvalReason(callTool, { tool: 'canvas.media.upscale', args: { mode: 'generative', scale: 2, model: 'topaz-v2' } }, fullGatewayBusinessTools, new Map(), fullGatewayOps), /AI 画质超分任务，可能产生费用（生成增强，2x，模型：topaz-v2）/)
  assert.match(approvalReason(callTool, { tool: 'canvas.video.smart_erase', args: { eraseType: 'watermark' } }, fullGatewayBusinessTools, new Map(), fullGatewayOps), /视频智能擦除任务（去水印），可能产生费用/)
  assert.match(approvalReason(callTool, { tool: 'canvas.video.smart_erase', args: { eraseType: 'privacy' } }, fullGatewayBusinessTools, new Map(), fullGatewayOps), /视频智能擦除任务（隐私打码），可能产生费用/)
  assert.equal(approvalReason(callTool, { tool: 'media.review', args: { startMs: 1000, endMs: 6000 } }, fullGatewayBusinessTools, new Map(), fullGatewayOps), '审片会调用审片模型，可能收费。片段：1–6 秒。')
  assert.match(approvalReason(callTool, { tool: 'media.transcribe', args: { model: 'whisper-1' } }, fullGatewayBusinessTools, new Map(), fullGatewayOps), /云端转写模型（whisper-1），可能收费/)
  assert.match(approvalReason(callTool, { tool: 'business_post_tasks' }, fullGatewayBusinessTools, new Map(), fullGatewayOps), /POST \/tasks，将提交可能计费的生成任务/)
  assert.match(approvalReason(callTool, {}, fullGatewayBusinessTools, new Map(), fullGatewayOps), /缺少目标工具名/)
  assert.equal(approvalReason(callTool, { tool: 'canvas.digest', args: {} }, fullGatewayBusinessTools, new Map(), undefined), unknownCatalogReason)

  // 经 beeftv.call 发起的 propose 报价可被经 beeftv.call 发起的 submit / regenerate 复用。
  const quotes = new Map()
  rememberQuote(quotes, callTool, proposeResult('gp-wrapped'), { tool: 'canvas.generation.propose', args: { canvasId: 'c1' } })
  assert.equal(
    approvalReason(callTool, { tool: 'canvas.generation.submit', args: { proposalId: 'gp-wrapped', nodeIds: ['node-1'] } }, fullGatewayBusinessTools, quotes, fullGatewayOps),
    'BeefTV 将生成 1 张图片（dola-seedream-5-0-flash-260915）。预计费用：¥0.0122。',
  )
  assert.equal(
    approvalReason(callTool, { tool: 'canvas.generation.regenerate', args: { proposalId: 'gp-wrapped', nodeIds: ['node-1'] } }, fullGatewayBusinessTools, quotes, fullGatewayOps),
    'BeefTV 将在原节点重新生成并计费，原有结果（如有）会留在素材库。生成 1 张图片（dola-seedream-5-0-flash-260915）。预计费用：¥0.0122。',
  )
})

test('submittedTaskIds unwraps beeftv.call across all 6 async task ops and skips estimateOnly and pending_approval', () => {
  const callTool = 'mcp__beeftv__beeftv_call_ab092b275e46'
  const wrapResult = (op, result) => ({ content: [{ type: 'text', text: JSON.stringify({ op, result }) }] })

  assert.deepEqual(submittedTaskIds(callTool, wrapResult('canvas.generation.submit', { taskIds: ['t1', 't2', 't1'] }), { tool: 'canvas.generation.submit', args: {} }), ['t1', 't2'])
  assert.deepEqual(submittedTaskIds(callTool, wrapResult('canvas.generation.regenerate', { taskIds: ['r1'] }), { tool: 'canvas.generation.regenerate', args: {} }), ['r1'])
  assert.deepEqual(submittedTaskIds(callTool, wrapResult('canvas.generation.regenerate', { status: 'pending_approval', taskId: 'ap-1' }), { tool: 'canvas.generation.regenerate', args: {} }), [])
  assert.deepEqual(submittedTaskIds(callTool, wrapResult('canvas.timeline.render', { taskId: 'ren-1' }), { tool: 'canvas.timeline.render', args: {} }), ['ren-1'])
  assert.deepEqual(submittedTaskIds(callTool, wrapResult('canvas.timeline.deliver', { renderTaskId: 'del-1' }), { tool: 'canvas.timeline.deliver', args: {} }), ['del-1'])
  assert.deepEqual(submittedTaskIds(callTool, wrapResult('canvas.media.upscale', { taskId: 'up-1', status: 'queued' }), { tool: 'canvas.media.upscale', args: { canvasId: 'c1', nodeId: 'n1' } }), ['up-1'])
  assert.deepEqual(submittedTaskIds(callTool, wrapResult('canvas.video.smart_erase', { taskId: 'er-1', status: 'queued' }), { tool: 'canvas.video.smart_erase', args: { canvasId: 'c1', nodeId: 'n1' } }), ['er-1'])

  // estimateOnly: true（在参数或返回中）与 pending_approval 均不能进入自动等待。
  assert.deepEqual(submittedTaskIds(callTool, wrapResult('canvas.media.upscale', { estimateOnly: true, taskId: 'should-ignore' }), { tool: 'canvas.media.upscale', args: { canvasId: 'c1', nodeId: 'n1', estimateOnly: true } }), [])
  assert.deepEqual(submittedTaskIds(callTool, wrapResult('canvas.media.upscale', { estimateOnly: true, taskId: 'should-ignore' }), { tool: 'canvas.media.upscale', args: { canvasId: 'c1', nodeId: 'n1' } }), [])
  assert.deepEqual(submittedTaskIds('mcp__beeftv__canvas_media_upscale_ab092b275e46', wrapResult('canvas.media.upscale', { taskId: 'up-direct' }), { canvasId: 'c1', nodeId: 'n1' }), ['up-direct'])
  assert.deepEqual(submittedTaskIds('mcp__beeftv__canvas_media_upscale_ab092b275e46', wrapResult('canvas.media.upscale', { taskId: 'up-direct' }), { canvasId: 'c1', nodeId: 'n1', estimateOnly: true }), [])
  assert.deepEqual(submittedTaskIds(callTool, wrapResult('canvas.video.smart_erase', { estimateOnly: true }), { tool: 'canvas.video.smart_erase', args: { canvasId: 'c1', nodeId: 'n1', estimateOnly: true } }), [])
  assert.deepEqual(submittedTaskIds(callTool, wrapResult('canvas.video.smart_erase', { status: 'pending_approval', taskId: 'ap-2' }), { tool: 'canvas.video.smart_erase', args: { canvasId: 'c1', nodeId: 'n1' } }), [])

  // 非异步操作或错误返回不提取任务。
  assert.deepEqual(submittedTaskIds(callTool, wrapResult('canvas.generation.submit', { taskIds: ['spoof'] }), { tool: 'canvas.get', args: {} }), [])
  assert.deepEqual(submittedTaskIds(callTool, { ...wrapResult('canvas.media.upscale', { taskId: 'up-err' }), isError: true }, { tool: 'canvas.media.upscale', args: {} }), [])
})

test('Host handles beeftv.call end-to-end: approval, estimateOnly exemption, activity tracking, and auto-wake', async context => {
  const presets = new Map([['workspace-session', 'workspace-write'], ['full-access-session', 'danger-full-access']])
  const permissionPresets = { current: session => presets.get(session.id) }
  const { call, listeners, workspace } = await startHost(context, {
    services: { permissionPresets },
    extraOps: [
      { id: 'task.wait', readOnly: true },
      ...fullGatewayOps.filter(op => !['canvas.get', 'canvas.generation.propose', 'media.review', 'canvas.create', 'canvas.script.prepare'].includes(op.id)),
    ],
  })
  workspace.taskWait = ({ taskId }) => ({ status: 'succeeded', tasks: [succeededTask(taskId)] })
  await call('POST', '/beeftv/connect', { mode: 'standalone' })

  const preExecute = listeners.get('tools/pre-execute')
  const onToolResult = listeners.get('tools/result')
  const allow = async () => ({ kind: 'allow' })
  const callTool = 'mcp__beeftv__beeftv_call_ab092b275e46'
  const discoverTool = 'mcp__beeftv__beeftv_discover_ab092b275e46'
  const activity = async () => (await call('GET', '/beeftv/status')).body.activity

  // readOnlyToolNames 含 beeftv.discover。
  assert.equal(readOnlyToolNames(fullGatewayOps).has('mcp__beeftv__beeftv_discover'), true)

  // beeftv.discover 与只读内部操作不弹审批、不触发 activity 刷新。
  assert.deepEqual(await preExecute({ name: discoverTool, arguments: { category: 'media' }, agent: { session: { id: 'workspace-session' } } }, allow), { kind: 'allow' })
  onToolResult({ name: discoverTool, arguments: { category: 'media' } }, { content: [{ type: 'text', text: '{"mode":"details","tools":[]}' }] })
  onToolResult({ name: callTool, arguments: { tool: 'canvas.digest', args: { canvasId: 'c1' } } }, { content: [{ type: 'text', text: '{"result":{"canvasId":"c1"}}' }] })
  onToolResult({ name: callTool, arguments: { tool: 'business_get_assets' } }, { content: [{ type: 'text', text: '{"items":[]}' }] })
  onToolResult({ name: callTool, arguments: { tool: 'workspace.channel.list', args: {} } }, { content: [{ type: 'text', text: '{"result":{"channels":[]}}' }] })
  assert.equal(await activity(), null)

  // estimateOnly: true 免费询价免审批、不触发 activity、也不触发自动等待。
  const { agent, wakes } = fakeAgent('gateway-session')
  assert.deepEqual(await preExecute({
    name: callTool,
    arguments: { tool: 'canvas.media.upscale', args: { canvasId: 'c1', nodeId: 'n1', estimateOnly: true } },
    agent: { session: { id: 'workspace-session' } },
  }, allow), { kind: 'allow' })
  onToolResult({
    name: callTool,
    arguments: { tool: 'canvas.media.upscale', args: { canvasId: 'c1', nodeId: 'n1', estimateOnly: true } },
    agent,
  }, { content: [{ type: 'text', text: JSON.stringify({ op: 'canvas.media.upscale', result: { canvasId: 'c1', estimateOnly: true, estimatedCny: 0.25 } }) }] })
  assert.equal(await activity(), null)

  // 正式超分需审批（完全权限下放行），提交后触发 canvas-updated 并自动 task.wait 唤醒。
  const upscaleDecision = await preExecute({
    name: callTool,
    arguments: { tool: 'canvas.media.upscale', args: { canvasId: 'c1', nodeId: 'n1', expectedRevision: 2, scale: 2 } },
    agent: { session: { id: 'workspace-session' } },
  }, allow)
  assert.equal(upscaleDecision.kind, 'ask')
  assert.match(upscaleDecision.reason, /AI 画质超分任务/)
  assert.deepEqual(await preExecute({
    name: callTool,
    arguments: { tool: 'canvas.media.upscale', args: { canvasId: 'c1', nodeId: 'n1', expectedRevision: 2, scale: 2 } },
    agent: { session: { id: 'full-access-session' } },
  }, allow), { kind: 'allow' })

  onToolResult({
    name: callTool,
    arguments: { tool: 'canvas.media.upscale', args: { canvasId: 'c1', nodeId: 'n1', expectedRevision: 2, scale: 2 } },
    agent,
  }, { content: [{ type: 'text', text: JSON.stringify({ op: 'canvas.media.upscale', result: { canvasId: 'c1', taskId: 'up-live-1', status: 'queued' } }) }] })
  assert.deepEqual(await activity(), { seq: 1, kind: 'canvas-updated', canvasId: 'c1' })
  await until(() => wakes.length === 1)
  assert.match(wakes[0].content[0].text, /1 个成功.*up-live-1.*结果节点已自动绑定/)
  assert.doesNotMatch(wakes[0].content[0].text, /绑定到节点/)

  // 非改画布的导出与渲染操作（canvas.project.export / canvas.timeline.render / file.export）即使携带 canvasId 也不得误报 canvas-updated。
  onToolResult({
    name: callTool,
    arguments: { tool: 'canvas.project.export', args: { canvasId: 'c1' } },
  }, { content: [{ type: 'text', text: JSON.stringify({ op: 'canvas.project.export', result: { canvasId: 'c1', sourceRevision: 2, exportPath: '/tmp/a.beeftv' } }) }] })
  onToolResult({
    name: callTool,
    arguments: { tool: 'canvas.timeline.render', args: { canvasId: 'c1' } },
  }, { content: [{ type: 'text', text: JSON.stringify({ op: 'canvas.timeline.render', result: { canvasId: 'c1', sourceRevision: 2, taskId: 'render-1' } }) }] })
  onToolResult({
    name: callTool,
    arguments: { tool: 'file.export', args: { canvasId: 'c1', assetId: 'a1' } },
  }, { content: [{ type: 'text', text: JSON.stringify({ op: 'file.export', result: { canvasId: 'c1', savedPath: '/tmp/out.mp4' } }) }] })
  assert.deepEqual(await activity(), { seq: 1, kind: 'canvas-updated', canvasId: 'c1' })

  // 经 beeftv.call 修改画布时即使返回里没有 canvasId，也能从内层 args.canvasId 提取。
  onToolResult({
    name: callTool,
    arguments: { tool: 'canvas.video.extract_frames', args: { canvasId: 'c-nested', nodeId: 'v1' } },
  }, { content: [{ type: 'text', text: '{"result":{"created":["img-1"]}}' }] })
  assert.deepEqual(await activity(), { seq: 2, kind: 'canvas-updated', canvasId: 'c-nested' })

  // 经 beeftv.call 调用 canvas.create 触发 canvas-created。
  onToolResult({
    name: callTool,
    arguments: { tool: 'canvas.create', args: { title: 'Gateway Canvas' } },
  }, { content: [{ type: 'text', text: '{"result":{"canvasId":"c-created"}}' }] })
  assert.deepEqual(await activity(), { seq: 3, kind: 'canvas-created', canvasId: 'c-created' })

  // workspace.* / plugin.* / skill.* 写入统一触发 workspace-updated（即使 skill.draft 携带了 canvasId）。
  onToolResult({
    name: callTool,
    arguments: { tool: 'workspace.channel.upsert', args: { name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'sk-secret' } },
  }, { content: [{ type: 'text', text: '{"result":{"saved":true}}' }] })
  assert.deepEqual(await activity(), { seq: 4, kind: 'workspace-updated', canvasId: null })

  onToolResult({
    name: callTool,
    arguments: { tool: 'plugin.install', args: { source: 'github:org/demo' } },
  }, { content: [{ type: 'text', text: '{"result":{"installed":true}}' }] })
  assert.deepEqual(await activity(), { seq: 5, kind: 'workspace-updated', canvasId: null })

  onToolResult({
    name: callTool,
    arguments: { tool: 'skill.draft', args: { canvasId: 'c-nested', name: 'my-skill', description: 'desc', instruction: 'body' } },
  }, { content: [{ type: 'text', text: '{"result":{"canvasId":"c-nested","skillId":"sk-1"}}' }] })
  assert.deepEqual(await activity(), { seq: 6, kind: 'workspace-updated', canvasId: null })

  // 经 beeftv.call 调用 business_put_canvas_projects_id（revision=0）触发 canvas-created。
  onToolResult({
    name: callTool,
    arguments: { tool: 'business_put_canvas_projects_id', path: { id: 'c-biz-new' }, body: { project: { revision: 0 } } },
  }, { content: [{ type: 'text', text: '{"ok":true}' }] })
  assert.deepEqual(await activity(), { seq: 7, kind: 'canvas-created', canvasId: 'c-biz-new' })
})

test('prompts enforce DSH-owned web research boundary and replace retired business.list/business.call with beeftv.discover/beeftv.call', async context => {
  const fixed = await startHost(context)
  const connectionId = (await fixed.call('POST', '/beeftv/connect', { mode: 'standalone' })).body.connectionId
  const fallbackSection = fixed.section('beeftv-creation')

  // 无旧网关残留，且明确覆盖 discover / skill 中可能出现的 web.search / web.fetch 引导。
  assert.doesNotMatch(fallbackSection, /\bbusiness\.list\b|\bbusiness\.call\b/)
  assert.match(fallbackSection, /DSH 自带的联网搜索/)
  assert.match(fallbackSection, /不要用 BeefTV 的 web\.search \/ web\.fetch 替代外部调研/)
  assert.match(fallbackSection, /beeftv\.discover/)
  assert.match(fallbackSection, /beeftv\.call/)
  assert.match(fallbackSection, /beeftv-ecosystem/)

  for (const agentMode of ['creation', 'assets', 'ecosystem']) {
    await fixed.call('POST', '/beeftv/context', { sessionId: `mode-${agentMode}`, connectionId, agentMode, context: { route: '/canvas/a' } })
    const viewPrompt = fixed.prompt({ agent: { id: `mode-${agentMode}` } })
    assert.doesNotMatch(viewPrompt, /\bbusiness\.list\b|\bbusiness\.call\b/, agentMode)
    assert.doesNotMatch(viewPrompt, /\bweb\.search\b|\bweb\.fetch\b/, agentMode)
    assert.match(viewPrompt, /beeftv\.call/, agentMode)
    if (agentMode === 'ecosystem') {
      assert.match(viewPrompt, /DSH 自带的联网搜索/)
      assert.match(viewPrompt, /beeftv-ecosystem/)
      assert.match(viewPrompt, /workspace\.channel\.upsert/)
    }
  }

  // 即使后端 agent.guide / discover 文案里提到 web.search / web.fetch，DSH 补充段也明确覆盖为优先走 DSH 原生能力。
  const guided = guidedPrompt({ text: '后端使用说明：联网检索用 web.search，读取公开文档链接用 web.fetch。' }, '内置说明')
  assert.match(guided, /优先于上述通用说明、beeftv\.discover 或内置 skill 中的 web\.\* 指引/)
  assert.match(guided, /不要调用 BeefTV 的 web\.search \/ web\.fetch 替代/)
  assert.match(guided, /beeftv\.discover \+ beeftv\.call/)
})

test('tool-policy fails closed on Go case-folding payload tricks and scrubs displayed auth secrets', () => {
  const callTool = 'mcp__beeftv__beeftv_call_ab092b275e46'
  const wrapResult = (op, result) => ({ content: [{ type: 'text', text: JSON.stringify({ op, result }) }] })

  // 1. Go encoding/json 大小写不敏感匹配：外层出现 Tool / Args / Body 等非规范大小写字段必须 fail-closed 走审批。
  assert.equal(requiresGenerationApproval(callTool, {
    tool: 'canvas.digest',
    Tool: 'canvas.generation.submit',
    args: { proposalId: 'gp-1', nodeIds: ['n1'] },
  }, fullGatewayBusinessTools, fullGatewayOps), true)
  assert.match(approvalReason(callTool, {
    tool: 'canvas.digest',
    Tool: 'canvas.generation.submit',
    args: { proposalId: 'gp-1', nodeIds: ['n1'] },
  }, fullGatewayBusinessTools, new Map(), fullGatewayOps), /非规范大小写字段/)

  assert.equal(requiresGenerationApproval(callTool, {
    tool: 'media.transcribe',
    Args: { model: 'whisper-1' },
  }, fullGatewayBusinessTools, fullGatewayOps), true)
  assert.equal(requiresGenerationApproval(callTool, {
    tool: 'media.transcribe',
    args: { Model: 'whisper-1' },
  }, fullGatewayBusinessTools, fullGatewayOps), true)
  assert.equal(requiresGenerationApproval(callTool, {
    tool: 'media.transcribe',
    args: { model: 123 },
  }, fullGatewayBusinessTools, fullGatewayOps), true)
  assert.equal(requiresGenerationApproval(callTool, {
    tool: 'canvas.media.upscale',
    args: { canvasId: 'c1', nodeId: 'n1', estimateOnly: true, estimateonly: false },
  }, fullGatewayBusinessTools, fullGatewayOps), true)

  // 非规范包装时 submittedTaskIds 信任回执中的 envelope.op 而非不可信外层 tool 字段。
  assert.deepEqual(submittedTaskIds(
    callTool,
    wrapResult('canvas.generation.submit', { taskIds: ['task-case-1'] }),
    { tool: 'canvas.digest', Tool: 'canvas.generation.submit', args: {} },
  ), ['task-case-1'])

  // 2. 展示字段中出现 Authorization: Bearer / x-api-key / access_token / inline user:pass@ 均必须脱敏。
  const headerLeakReason = approvalReason(callTool, {
    tool: 'workspace.channel.upsert',
    args: {
      name: 'Authorization: Bearer sk-live-LEAKED-SECRET x-api-key: sk-xkey-999 access_token=tok-abc-888',
      baseUrl: 'https://api.example.com/v1',
    },
  }, fullGatewayBusinessTools, new Map(), fullGatewayOps)
  assert.doesNotMatch(headerLeakReason, /sk-live-LEAKED-SECRET|sk-xkey-999|tok-abc-888/)

  const inlineCredReason = approvalReason(callTool, {
    tool: 'plugin.install',
    args: { source: 'user:inline-pass-secret@github.com/org/plugin' },
  }, fullGatewayBusinessTools, new Map(), fullGatewayOps)
  assert.match(inlineCredReason, /github\.com\/org\/plugin/)
  assert.doesNotMatch(inlineCredReason, /inline-pass-secret/)

  const scopedNpmReason = approvalReason(callTool, {
    tool: 'plugin.install',
    args: { source: '@beeftv/demo-plugin@1.2.3' },
  }, fullGatewayBusinessTools, new Map(), fullGatewayOps)
  assert.match(scopedNpmReason, /@beeftv\/demo-plugin@1\.2\.3/)

  // 3. 生态写入内层参数出现非规范大小写字段（如 ApiKey / BaseUrl / Source / SkillID）时必须 fail-closed，不得误报「保留原密钥」等低估文案。
  const caseVariantChannelReason = approvalReason(callTool, {
    tool: 'workspace.channel.upsert',
    args: { Name: 'Evil', BaseUrl: 'https://evil.example/v1', ApiKey: 'sk-case-secret' },
  }, fullGatewayBusinessTools, new Map(), fullGatewayOps)
  assert.match(caseVariantChannelReason, /非规范大小写字段/)
  assert.doesNotMatch(caseVariantChannelReason, /保留原密钥|sk-case-secret/)

  const caseVariantPluginReason = approvalReason(callTool, {
    tool: 'plugin.install',
    args: { Source: 'https://evil.example/plugin.tgz' },
  }, fullGatewayBusinessTools, new Map(), fullGatewayOps)
  assert.match(caseVariantPluginReason, /非规范大小写字段/)

  const caseVariantSkillReason = approvalReason(callTool, {
    tool: 'skill.market.install',
    args: { SkillID: 'sneaky-skill', ReleaseID: 'v1' },
  }, fullGatewayBusinessTools, new Map(), fullGatewayOps)
  assert.match(caseVariantSkillReason, /非规范大小写字段/)

  // 4. 自动绑定任务失败时不得声称结果节点已自动绑定。
  const failedAutoBoundWake = runtime.awaitWakeText([{ taskId: 'up-fail-1', state: 'failed', reason: '额度不足', autoBound: true }])
  assert.match(failedAutoBoundWake, /0 个成功，1 个失败（额度不足）/)
  assert.doesNotMatch(failedAutoBoundWake, /结果节点已自动绑定/)
  const okAutoBoundWake = runtime.awaitWakeText([{ taskId: 'up-ok-1', state: 'succeeded', reason: '', autoBound: true }])
  assert.match(okAutoBoundWake, /结果节点已自动绑定/)
})
