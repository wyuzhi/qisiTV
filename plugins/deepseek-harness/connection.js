// 连接与代理之外的工作区生命周期：设置文件、连接/重连、MCP 客户端、业务目录和会话视图。
// 等待与唤醒不在这个文件里；它只把连接阶段的切换/断线事件交给 await-runner。

import { randomBytes, randomUUID } from 'node:crypto'
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import * as mcpClient from '@deepseek-ai/dsh-mcp-client'
import {
  attachLocalRuntime, awayGenerationNotice, bundledRuntimeDir, callOperation, currentSettingsVersion, defaultPluginSettings, generationToolSet, hasOperation, inspectWorkspace,
  isEstimateOnlyExempt, isWorkspaceScopedOp, localAppStatus, mcpOperationName, nonCanvasMutatingOps, normalizeSettings, resolveCatalogEntry, resolveEffectiveCall, startLocalRuntime, startRuntime, validatedSettingsPatch, workspaceJSON,
} from './runtime.js'
import { createRuntimeStore } from './runtime-store.js'

// BeefTV 的 MCP 服务端按操作目录写入 readOnlyHint。DSH 不会把 MCP 注解传给插件，
// 所以 Host 自己读同一份目录。beeftv.discover 与旧版 business.list 是发现工具，始终只读。
export function readOnlyToolNames(operations) {
  return new Set([
    mcpOperationName('beeftv.discover'),
    mcpOperationName('business.list'),
    ...operations.filter(operation => operation.readOnly === true).map(operation => mcpOperationName(operation.id)),
  ])
}

export function recordToolActivity(runtime, exec, result) {
  if (!runtime || result?.isError) return
  const effective = resolveEffectiveCall(exec?.name, exec?.arguments)
  if (!effective.isBeefTV || effective.isDiscover || effective.missingTarget) return
  if (runtime.readOnlyTools?.has(effective.baseName)) return

  let parsed = null
  let payload = null
  const text = Array.isArray(result?.content) ? result.content.find(item => item?.type === 'text' && typeof item.text === 'string')?.text : undefined
  if (text) {
    try {
      parsed = JSON.parse(text)
      payload = parsed?.result && typeof parsed.result === 'object' ? parsed.result : parsed
    } catch {
      parsed = null
      payload = null
    }
  }
  // 复用 tool-policy.js 的目录解析，避免审批与活动同步对同一网关调用做出不同归类。
  const entry = resolveCatalogEntry(effective, runtime.businessTools, runtime.operations)
  if (entry.kind === 'op' && entry.op?.readOnly === true) return
  if (entry.kind === 'business' && entry.business?.readOnly === true) return
  let effectiveOpId = entry.opId || effective.targetId
  if ((entry.kind === 'unknown' || effective.ambiguousWrapper) && typeof parsed?.op === 'string' && parsed.op.trim()) {
    const resolvedFromResult = runtime.operations?.find(item => item?.id === parsed.op.trim())
    if (resolvedFromResult?.readOnly === true) return
    effectiveOpId = resolvedFromResult?.id || parsed.op.trim()
  }

  // 「每次问我」只登记了原地重做意图，estimateOnly 只询价不改画布，export/render 不修改画布文档；均不能误触页面刷新或跳转。
  if (payload?.status === 'pending_approval') return
  if ((!effective.ambiguousWrapper && isEstimateOnlyExempt(effectiveOpId, effective.args)) || (payload?.estimateOnly === true && (effectiveOpId === 'canvas.media.upscale' || effectiveOpId === 'canvas.video.smart_erase'))) return
  if (nonCanvasMutatingOps.has(effectiveOpId)) return

  const workspaceScoped = isWorkspaceScopedOp(effectiveOpId) || (!effective.gateway && /^mcp__beeftv__(?:workspace|plugin|skill)_/.test(effective.baseName))
  const rawCanvasId = workspaceScoped
    ? null
    : (payload?.canvasId || payload?.project?.id || effective.args?.canvasId || effective.rawArgs?.path?.id || effective.rawArgs?.body?.canvasId || effective.rawArgs?.body?.project?.id)
  const canvasId = typeof rawCanvasId === 'string' && rawCanvasId ? rawCanvasId.slice(0, 200) : null
  const created = effectiveOpId === 'canvas.create'
    || (effective.targetId === 'business_put_canvas_projects_id' && effective.rawArgs?.body?.project?.revision === 0)
  const kind = created ? 'canvas-created' : canvasId ? 'canvas-updated' : 'workspace-updated'
  runtime.activity = { seq: (runtime.activity?.seq || 0) + 1, kind, canvasId }
}

export const defaultHealthCheckTimeoutMs = 5_000
export const defaultHealthFailureThreshold = 3

export function createConnection({
  ctx,
  pluginHome,
  runner,
  stepLimit,
  awaitingReady = Promise.resolve(),
  hasActiveToolCalls = () => false,
  runtimeStore = createRuntimeStore({ pluginHome, bundledDir: bundledRuntimeDir }),
  healthCheckTimeoutMs = defaultHealthCheckTimeoutMs,
  healthFailureThreshold = defaultHealthFailureThreshold,
}) {
  const settingsPath = join(pluginHome, 'connection.json')
  const pluginSettingsPath = join(pluginHome, 'settings.json')
  let current = null
  // 工具名在真正下发时才解析到当时注册的 MCP；切换窗口里 current 已经为空，但旧 MCP 仍可能在跑。
  let mcpOwner = null
  let error = null
  let desiredMode = null
  let switching = false
  let updatingRuntime = false
  let localPromptDismissed = false
  let localAppCheckedAt = 0
  let updateCheckedAt = 0
  let standaloneRuntimeCache = null
  let statusCheck = null
  const contexts = new Map()
  // How often a standalone workspace re-checks the installed App. A later install or upgrade
  // should still surface the one-time switch prompt.
  const localAppRecheckMs = 30_000
  const updateCheckIntervalMs = 60 * 60_000
  let pluginSettings = { ...defaultPluginSettings }
  let settingsWrite = Promise.resolve()
  let pluginSettingsWrite = Promise.resolve()
  let settingsUpdate = Promise.resolve()

  async function writePluginSettings() {
    const value = { ...pluginSettings, settingsVersion: currentSettingsVersion }
    pluginSettingsWrite = pluginSettingsWrite.catch(() => {}).then(async () => {
      await mkdir(pluginHome, { recursive: true, mode: 0o700 })
      await writeFile(pluginSettingsPath, JSON.stringify(value), { mode: 0o600 })
    })
    return pluginSettingsWrite
  }

  // 状态机不能只靠默认值启动：上次关掉「生成完自动继续」后，重启也必须保持关闭。
  // 老版本落盘的 settings.json 若触发了默认步数上限迁移，启动时顺手写回新版版本号。
  const pluginSettingsReady = readFile(pluginSettingsPath, 'utf8').then(JSON.parse).then(value => {
    pluginSettings = normalizeSettings(value)
    runner.dispatch({ type: 'autoContinueRestored', autoContinue: pluginSettings.autoContinue })
    if (value?.settingsVersion !== currentSettingsVersion || value?.stepLimit !== pluginSettings.stepLimit) {
      void writePluginSettings().catch(() => {})
    }
    return pluginSettings
  }).catch(() => {
    runner.dispatch({ type: 'autoContinueRestored', autoContinue: pluginSettings.autoContinue })
    return pluginSettings
  })

  async function writeSettings() {
    await mkdir(pluginHome, { recursive: true, mode: 0o700 })
    await writeFile(settingsPath, JSON.stringify({ mode: desiredMode, localPromptDismissed }), { mode: 0o600 })
  }

  async function refreshLocalApp(runtime) {
    if (runtime.mode !== 'standalone' || localPromptDismissed || runtime.localApp?.compatible === true) return
    if (Date.now() - localAppCheckedAt < localAppRecheckMs) return
    localAppCheckedAt = Date.now()
    runtime.localApp = await localAppStatus()
  }

  // Read before answering status or connecting, so a saved 暂不 cannot be overwritten by an
  // early connection that still sees the default.
  const settingsReady = readFile(settingsPath, 'utf8').then(JSON.parse).then(settings => {
    if (settings.localPromptDismissed === true) localPromptDismissed = true
    return settings
  }).catch(failure => {
    if (failure.code !== 'ENOENT') error = failure.message
    return null
  }).finally(() => {
    void runtimeStore.prune({ includeTemps: true }).catch(() => {})
  })

  async function refreshStandaloneRuntime() {
    standaloneRuntimeCache = await runtimeStore.status()
    return standaloneRuntimeCache
  }

  function scheduleBackgroundUpdateCheck(runtime) {
    if (!runtime || runtime.runtimeSource !== 'managed') return
    if (Date.now() - updateCheckedAt < updateCheckIntervalMs) return
    updateCheckedAt = Date.now()
    void runtimeStore.checkUpdate({ currentVersion: runtime.version }).then(() => refreshStandaloneRuntime()).catch(() => {})
  }

  function hasActiveWork() {
    return Boolean(runner.hasActiveWaits?.() || hasActiveToolCalls?.())
  }

  function status() {
    const mcpTools = ctx.tools.schemas().filter(tool => tool.name.startsWith('mcp__beeftv__')).map(tool => tool.name)
    return {
      connected: Boolean(current), mode: current?.mode || null,
      connectionId: current?.connectionId || null,
      version: current?.version || null, switching, updatingRuntime, error,
      workspace: current?.workspace || null,
      build: current?.build || null,
      activity: current?.activity || null,
      localApp: current?.localApp || null,
      standaloneRuntime: standaloneRuntimeCache,
      provision: runtimeStore.provision(),
      localPromptDismissed,
      autoContinue: pluginSettings.autoContinue,
      stepLimit: pluginSettings.stepLimit,
      awayNotice: awayGenerationNotice(runner.awayCount()) || null,
      stepNotice: stepLimit.noticeText(),
      appURL: current ? `${ctx.webServer.getOrigin()}${current.basePath}/` : null,
      mcpTools, mcpState: current?.mcp?.state ?? null,
    }
  }

  // 有 agent.guide 时整段替换内置说明；读不到就沿用内置文案。
  async function loadGuide(runtime) {
    runtime.guide = null
    if (!hasOperation(runtime, 'agent.guide')) return
    try {
      const guide = await callOperation(runtime, 'agent.guide', {}, AbortSignal.timeout(15_000))
      if (typeof guide?.text === 'string' && guide.text.trim()) runtime.guide = guide
    } catch {
      // 读不到说明时沿用插件内置的完整说明，不让连接失败。
    }
  }

  async function release(runtime) {
    if (!runtime) return
    // 连接断开、切换工作区或插件退出时都不再续跑后台等待。
    // 清理阶段的任何失败都不能让 connect 卡在 switching，也不能跳过后续清理。
    try { await runner.abandonForRuntime(runtime) } catch { /* 内存状态已经放弃等待。 */ }
    try { await runtime.mcp?.dispose() } catch { /* Complete cleanup after a failed activation. */ }
    // 旧 MCP 已经卸载：之后的调用只会落到新连接，不能再把结果算到它头上。
    if (mcpOwner === runtime) mcpOwner = null
    try {
      if (runtime.clientId) await workspaceJSON(runtime, `/api/agent-clients/${encodeURIComponent(runtime.clientId)}`, { method: 'DELETE' })
    } catch {
      // Runtime shutdown still proceeds if the desktop owner already exited.
    }
    try { await runtime.close() } catch { /* The process may already be gone. */ }
  }

  async function connect(mode, reconnect = false, { forceRestart = false, preparedOverride = null } = {}) {
    // 设置和上次留下的提示先读完，第一次工具调用就按用户的真实选择执行。
    await Promise.all([pluginSettingsReady, settingsReady, awaitingReady])
    if (!['standalone', 'local'].includes(mode)) throw new Error('请选择独立工作区或本地 BeefTV')
    if (switching) throw new Error('正在连接工作区，请稍后重试')
    // 健康检查失败时 current 会先被清空，这里先记下旧连接，切换窗口仍能认出原来的工作区。
    const source = current
    if (!forceRestart && current?.mode === mode) {
      try {
        await workspaceJSON(current, '/api/health')
        // 健康检查触发的重连也要把离开时的提示重新解析出来。
        await runner.dispatch({ type: 'workspaceConnected', workspaceId: current.workspace?.id ?? null }).settled
        await refreshStandaloneRuntime()
        return status()
      } catch {
        const stale = current
        current = null
        runner.dispatch({ type: 'workspaceLost' })
        await release(stale)
      }
    }
    switching = true
    error = null
    const previous = current
    runner.dispatch({
      type: 'workspaceConnecting',
      fromWorkspaceId: source?.workspace?.id ?? null,
      sameMode: source?.mode === mode,
    })
    current = null
    contexts.clear()
    await release(previous)
    let runtime
    let prepared = null
    let activated = false
    try {
      let runtimeSource = null
      if (mode === 'local') {
        runtime = await (reconnect ? attachLocalRuntime() : startLocalRuntime())
      } else {
        prepared = preparedOverride || await runtimeStore.ensureInstalled({ activate: false })
        runtimeSource = prepared.source
        await refreshStandaloneRuntime()
        runtime = await startRuntime(join(pluginHome, 'workspace'), { runtimePaths: prepared })
        // 核对真实启动的运行时版本与预期版本一致，避免慢退出的旧进程接管新连接。
        if (prepared.version && String(runtime.version).replace(/^v/, '') !== String(prepared.version).replace(/^v/, '')) {
          throw new Error(`BeefTV 运行环境版本不匹配（预期 ${prepared.version}，实际 ${runtime.version}），请重试`)
        }
      }
      runtime.runtimeSource = runtimeSource
      Object.assign(runtime, await inspectWorkspace(runtime))
      const registered = await workspaceJSON(runtime, '/api/agent-clients', {
        method: 'POST', body: JSON.stringify({ label: 'DeepSeek Harness', kind: 'other', mode: 'read-write', approvalMode: 'caller' }),
      })
      runtime.clientId = registered.client.id
      runtime.clientToken = registered.token
      const [business, operations] = await Promise.all(['/business/tools', '/ops'].map(async path => {
        const response = await fetch(`${runtime.baseURL}${path}`, {
          headers: { 'X-Beeftv-Client': registered.client.id, authorization: `Bearer ${registered.token}` },
          signal: AbortSignal.timeout(15_000),
        })
        const catalog = await response.json()
        if (!response.ok || catalog.code !== 0) throw new Error('无法读取工作区业务目录')
        return catalog.data
      }))
      if (!Array.isArray(business?.tools) || !Array.isArray(operations?.ops)) throw new Error('无法读取工作区业务目录')
      runtime.businessTools = business.tools
      runtime.operations = operations.ops
      runtime.readOnlyTools = readOnlyToolNames(operations.ops)
      // 付费生成工具在连接时按目录确定；目录没写 submitsGeneration 时由判断函数回退认 submit。
      runtime.generationTools = generationToolSet(operations.ops)
      await loadGuide(runtime)
      runtime.mode = mode
      runtime.localApp = mode === 'standalone' ? await localAppStatus() : null
      if (mode === 'standalone') localAppCheckedAt = Date.now()
      runtime.connectionId = randomUUID()
      runtime.basePath = `/beeftv/app/${randomBytes(24).toString('hex')}`
      mcpOwner = runtime
      runtime.mcp = ctx.plugin(mcpClient.default || mcpClient, {
        serverName: 'beeftv', transport: 'stdio', command: runtime.cli, args: ['mcp', 'serve'],
        failOnStartupError: true, toolCallTimeoutMs: 120_000,
        env: { BEEFTV_BASE_URL: runtime.baseURL, BEEFTV_CLIENT_ID: registered.client.id, BEEFTV_CLIENT_TOKEN: registered.token },
      })
      await runtime.mcp
      // 启动、版本核对、健康检查与 MCP 握手全部通过后，再原子提升托管运行环境指针。
      if (prepared?.staged) {
        await runtimeStore.activate(prepared)
        activated = true
      }
      current = runtime
      desiredMode = mode
      if (runtime.owned) runtime.child.once('exit', () => {
        if (current !== runtime) return
        current = null
        contexts.clear()
        runner.dispatch({ type: 'workspaceLost' })
        void runner.abandonForRuntime(runtime)
        error = 'BeefTV 工作区已关闭，请重新连接'
      })
      await writeSettings()
      // 换到别的工作区时丢掉旧工作区还没送进模型的完成通知，并只按当前工作区核对离开时的任务。
      await runner.dispatch({ type: 'workspaceConnected', workspaceId: runtime.workspace?.id ?? null }).settled
      await refreshStandaloneRuntime()
      if (mode === 'standalone') scheduleBackgroundUpdateCheck(runtime)
      return status()
    } catch (failure) {
      // 连接已经建立但收尾（如写设置）失败：不能留下 current 说已连接、状态机却已断开。
      if (runtime === current) {
        current = null
        contexts.clear()
      }
      if (runtime && runtime !== current) await release(runtime)
      // 未通过健康检查的新托管目录立即清理，保持 current.json 仍指向原可用版本。
      if (prepared?.staged && !activated) {
        await runtimeStore.discard(prepared).catch(() => {})
      }
      await refreshStandaloneRuntime().catch(() => {})
      error = failure?.code === 'BEEFTV_PROVISION_CANCELLED' ? null : failure.message
      runner.dispatch({ type: 'connectionFailed' })
      throw failure
    } finally {
      switching = false
    }
  }

  async function checkStandaloneUpdate() {
    await Promise.all([pluginSettingsReady, settingsReady, awaitingReady])
    await runtimeStore.checkUpdate({ currentVersion: current?.mode === 'standalone' ? current.version : null })
    updateCheckedAt = Date.now()
    await refreshStandaloneRuntime()
    return status()
  }

  async function updateStandaloneRuntime() {
    await Promise.all([pluginSettingsReady, settingsReady, awaitingReady])
    if (updatingRuntime || switching) throw new Error('正在准备或切换工作区，请稍后重试')
    if (current?.mode === 'local') {
      throw new Error('当前连接的是本机 BeefTV，请在本机应用内更新，或切换到独立工作区后再更新运行环境')
    }
    if (hasActiveWork()) {
      throw new Error('当前有生成或工具任务正在进行，请等任务完成后再更新运行环境')
    }
    const hadStandalone = current?.mode === 'standalone'
    const previousInstalled = await runtimeStore.discover()
    updatingRuntime = true
    error = null
    let staged = null
    try {
      // 下载并校验解压到版本目录，但不提前切换 current.json，确保运行中的旧工作区不受影响。
      staged = await runtimeStore.ensureInstalled({ forceUpdate: true, activate: false })
      await refreshStandaloneRuntime()
    } catch (failure) {
      if (failure?.code !== 'BEEFTV_PROVISION_CANCELLED') error = failure.message
      await refreshStandaloneRuntime().catch(() => {})
      throw failure
    } finally {
      updatingRuntime = false
    }
    // 下载期间若发起了新的付费生成或工具调用，不强行中断当前后端。
    if (hasActiveWork()) {
      if (staged?.staged) await runtimeStore.discard(staged).catch(() => {})
      throw new Error('当前有生成或工具任务正在进行，请等任务完成后再重新更新运行环境')
    }
    try {
      // 先启动并健康校验新版本，通过后再原子提升 current.json 并回收旧版本；画布和素材不变。
      const next = await connect('standalone', false, { forceRestart: true, preparedOverride: staged })
      void runtimeStore.prune({ keepDirNames: [staged.dirName], includeTemps: true }).catch(() => {})
      return next
    } catch (failure) {
      // 新版本启动或握手失败：current.json 仍指向旧版本，自动恢复原有独立工作区。
      if (hadStandalone && previousInstalled && previousInstalled.dirName !== staged?.dirName) {
        await connect('standalone', false, { forceRestart: true }).catch(() => {})
        error = failure.message
      }
      throw failure
    }
  }

  function cancelRuntimeProvision() {
    runtimeStore.cancel()
    return status()
  }

  function runtimeProcessExited(runtime) {
    return Boolean(runtime?.owned && runtime?.child && (runtime.child.exitCode != null || runtime.child.signalCode != null))
  }

  async function refreshConnection() {
    await awaitingReady
    if (switching || updatingRuntime) return status()
    if (!statusCheck) statusCheck = (async () => {
      const previous = current
      if (previous) {
        try {
          const health = await workspaceJSON(previous, '/api/health', { signal: AbortSignal.timeout(healthCheckTimeoutMs) })
          if (!health.ready || !health.schema?.ready) throw new Error('工作区尚未就绪')
          previous.consecutiveHealthFailures = 0
        } catch {
          if (current !== previous || switching) return status()
          previous.consecutiveHealthFailures = (previous.consecutiveHealthFailures || 0) + 1
          const threshold = Math.max(1, Number.isInteger(healthFailureThreshold) ? healthFailureThreshold : defaultHealthFailureThreshold)
          if (runtimeProcessExited(previous) || previous.consecutiveHealthFailures >= threshold) {
            current = null
            contexts.clear()
            error = 'BeefTV 连接已中断，等待本机应用恢复'
            runner.dispatch({ type: 'workspaceLost' })
            await release(previous)
          }
        }
      }
      if (!current && desiredMode === 'local' && !switching) {
        try { await connect('local', true) } catch { /* Retry discovery on the next status request. */ }
      }
      if (current) await refreshLocalApp(current)
      await refreshStandaloneRuntime()
      // The workspace chooser needs to know whether the installed App can be connected at all.
      return current ? status() : { ...status(), localApp: await localAppStatus() }
    })().finally(() => { statusCheck = null })
    return statusCheck
  }

  // 串行保存：前一笔失败回滚时不能覆盖后一笔已经成功写入的设置。
  function updatePluginSettings(patch) {
    const run = async () => {
      const validated = validatedSettingsPatch(patch)
      const previous = pluginSettings
      pluginSettings = { ...pluginSettings, ...validated }
      try {
        await writePluginSettings()
      } catch (failure) {
        pluginSettings = previous
        throw failure
      }
      runner.dispatch({ type: pluginSettings.autoContinue ? 'autoContinueOn' : 'autoContinueOff' })
      return pluginSettings
    }
    settingsUpdate = settingsUpdate.catch(() => {}).then(run)
    return settingsUpdate
  }

  async function dismissLocalPrompt() {
    await settingsReady
    const previous = localPromptDismissed
    localPromptDismissed = true
    try {
      await writeSettings()
    } catch (failure) {
      localPromptDismissed = previous
      throw failure
    }
  }

  function setContext(sessionId, view) {
    if (contexts.size >= 64 && !contexts.has(sessionId)) contexts.delete(contexts.keys().next().value)
    contexts.set(sessionId, view)
  }

  return {
    settingsReady,
    pluginSettingsReady,
    connect,
    refreshConnection,
    checkStandaloneUpdate,
    updateStandaloneRuntime,
    cancelRuntimeProvision,
    status,
    release,
    updatePluginSettings,
    dismissLocalPrompt,
    setContext,
    contextFor: sessionId => contexts.get(sessionId),
    hasContext: sessionId => contexts.has(sessionId),
    clearContexts: () => contexts.clear(),
    currentGuide: () => current?.guide || null,
    current: () => current,
    describe: () => current ? { connectionId: current.connectionId, workspaceId: current.workspace?.id ?? null } : null,
    // 真正下发工具时的归属：优先当前连接，切换/释放期间退回仍注册着的 MCP。
    dispatchOrigin: () => {
      const owner = current || mcpOwner
      return owner ? { connectionId: owner.connectionId, workspaceId: owner.workspace?.id ?? null } : null
    },
    pluginSettings: () => pluginSettings,
    localPromptDismissed: () => localPromptDismissed,
    noteToolResult: (exec, result) => recordToolActivity(current, exec, result),
    setError: message => { error = message },
  }
}
