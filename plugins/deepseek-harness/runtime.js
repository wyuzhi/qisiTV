import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { inspectLocalApp, localAppStatus } from './platform-app.js'
import { platformKey, probeRuntimeDir } from './runtime-store.js'

const root = fileURLToPath(new URL('.', import.meta.url))
export const bundledRuntimeDir = join(root, 'runtime')
export { localAppStatus }

export {
  approvalReason,
  autoBoundAsyncTaskOps,
  ecosystemApprovalOps,
  generationToolSet,
  isEstimateOnlyExempt,
  isWorkspaceScopedOp,
  mcpOperationName,
  mcpToolBase,
  nonCanvasMutatingOps,
  rememberQuote,
  requiresGenerationApproval,
  resolveCatalogEntry,
  resolveEffectiveCall,
  reviewApprovalReason,
  submittedTaskIds,
  submittedTaskSubmission,
  unknownCatalogReason,
  unsafeOperation,
} from './tool-policy.js'

// ---- 生成完接着做：设置、任务判定与唤醒文案 ----

export const currentSettingsVersion = 2
export const legacyDefaultStepLimit = 40
export const defaultPluginSettings = Object.freeze({ autoContinue: true, stepLimit: 0 })
export const minimumStepLimit = 0
export const maximumStepLimit = 1000

// 设置文件来自本机磁盘，读坏或旧字段都以默认值继续，避免插件整体不可用。
// 旧版本（无 settingsVersion 或 < 2）把当时默认的 40 步上限一并写进了磁盘，
// 更新插件后自动迁为 0（不限）；其他自定义数字以及升级后显式改回 40 的配置都保留。
export function normalizeSettings(value) {
  const autoContinue = typeof value?.autoContinue === 'boolean' ? value.autoContinue : defaultPluginSettings.autoContinue
  const version = Number.isInteger(value?.settingsVersion) ? value.settingsVersion : 1
  const rawStepLimit = Number.isInteger(value?.stepLimit) && value.stepLimit >= minimumStepLimit && value.stepLimit <= maximumStepLimit
    ? value.stepLimit
    : defaultPluginSettings.stepLimit
  const stepLimit = version < currentSettingsVersion && rawStepLimit === legacyDefaultStepLimit
    ? defaultPluginSettings.stepLimit
    : rawStepLimit
  return { autoContinue, stepLimit }
}

// 设置写入入口比读取严格：界面只能提交合法值，拼错或越界直接拒绝。
export function validatedSettingsPatch(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('没能保存这项设置，请重试。')
  const patch = {}
  if ('autoContinue' in value) {
    if (typeof value.autoContinue !== 'boolean') throw new Error('没能保存这项设置，请重试。')
    patch.autoContinue = value.autoContinue
  }
  if ('stepLimit' in value) {
    if (!Number.isInteger(value.stepLimit) || value.stepLimit < minimumStepLimit || value.stepLimit > maximumStepLimit) {
      throw new Error(`每轮工具调用上限请填 0（不限）或 1 到 ${maximumStepLimit} 之间的整数。`)
    }
    patch.stepLimit = value.stepLimit
  }
  if (!Object.keys(patch).length) throw new Error('没有需要保存的改动。')
  return patch
}

const pendingWaitStates = new Set(['downloading', 'retrying', 'waiting', 'saving', 'fetching', 'running', 'pending', 'queued'])
const succeededWaitStates = new Set(['succeeded', 'success', 'completed', 'ready'])
const incompleteWaitStates = new Set(['incomplete', 'materialization_failed'])
const failedWaitStates = new Set(['failed', 'error', 'cancelled', 'canceled'])
const incompleteBaseReason = '结果没有保存成功，只能重新保存，不能重新生成'

function normalizedLower(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

function taskDeliveryPending(task) {
  const outputs = task?.delivery?.outputs
  return Array.isArray(outputs) && outputs.some(output => ['downloading', 'retrying', 'waiting'].includes(output?.state))
}

// 后端 reason 与入库错误码是内部值，拼进对话前先换成用户能看懂的短句；认不出的内部码不展示。
const readableReasons = {
  cancelled: '已取消', canceled: '已取消',
  materialization_failed: '结果没有保存成功', persist_failed: '结果没有保存成功',
  result_unrecoverable: '结果无法取回', charged_result_unrecoverable: '已扣费，但结果无法取回',
  no_result: '没有拿到结果', input_rejected: '内容未通过审核',
  settlement_pending: '正在核对费用',
  download_failed: '结果下载失败', delivery_paused: '结果保存已暂停',
  resource_missing: '结果资源不存在', resource_not_ready: '结果还没准备好',
  delivery_unreadable: '读不到结果',
  resource_foreign: '结果不属于这个工作区', asset_foreign: '结果不属于这个工作区',
  unsupported_result_shape: '结果格式不支持',
}

function readableReason(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) return ''
  const mapped = readableReasons[text.toLowerCase()]
  if (mapped) return mapped
  // 全小写加下划线的值按内部码处理，不把 task_failed 这类词带给用户。
  if (/^[a-z][a-z0-9_]*$/.test(text)) return ''
  return text.replace(/\s+/g, ' ').slice(0, 120)
}

function failureReason(task) {
  const error = task?.error
  const candidates = [
    typeof error === 'string' ? error : undefined,
    typeof error?.message === 'string' ? error.message : undefined,
    typeof error?.msg === 'string' ? error.msg : undefined,
    task?.outcome?.reason,
    task?.reason,
    task?.note,
  ]
  for (const value of candidates) {
    const text = readableReason(value)
    if (text) return text
  }
  const materialized = Array.isArray(task?.outputs) && task.outputs.find(output => output?.materializationErrorCode)
  const materializedText = materialized ? readableReason(String(materialized.materializationErrorCode)) : ''
  if (materializedText) return materializedText
  if (normalizedLower(task?.status) === 'cancelled' || normalizedLower(task?.status) === 'canceled') return '已取消'
  return ''
}

function incompleteReason(task) {
  const original = failureReason(task)
  return original ? `${incompleteBaseReason}（${original}）` : incompleteBaseReason
}

function outputsSettledWithMaterializationError(outputs) {
  return Array.isArray(outputs) && outputs.length > 0
    && outputs.every(output => output?.resourceId || output?.materializationErrorCode)
    && outputs.some(output => output?.materializationErrorCode)
}

function outputsSaved(outputs) {
  return Array.isArray(outputs) && outputs.length > 0
    && outputs.every(output => output?.resourceId && !output?.materializationErrorCode)
}

// 统一任务终态判定：以 Go 后端权威的 task.outcome.phase 与 task.wait state/reason 为唯一事实源，
// 仅在老后端省略这两个字段时回退到 status / resultState / outputs 的兼容判定。
function classifyTaskRecord(task, taskId, { fromWait = false } = {}) {
  if (!task || typeof task !== 'object') return undefined
  const status = normalizedLower(task.status)
  const waitState = normalizedLower(task.state)
  const phase = normalizedLower(task.outcome?.phase)
  const reason = normalizedLower(task.reason || task.outcome?.reason)
  const resultState = normalizedLower(task.resultState)

  if (status === 'cancelled' || status === 'canceled' || waitState === 'cancelled' || waitState === 'canceled') {
    return { taskId, state: 'failed', reason: failureReason(task) || '已取消' }
  }
  // 投递仍在下载/重试、Go 权威 phase 为运行/取回中、或 task.wait 给出进行中状态时一律继续等。
  if (taskDeliveryPending(task) || phase === 'running' || phase === 'fetching' || phase === 'retrievable' || pendingWaitStates.has(waitState)) {
    return { taskId, state: 'pending', reason: '' }
  }

  const succeeded = status === 'succeeded' || succeededWaitStates.has(waitState)
  // 已成功的生成仍在重试入库（failed_retryable）时继续等；失败任务的可重试标记仍是终态失败。
  if (succeeded && resultState === 'failed_retryable') {
    return { taskId, state: 'pending', reason: '' }
  }
  // 生成成功但产物永久未入库：一律归为 incomplete（只能重新保存，禁止重新生成）。
  if (incompleteWaitStates.has(waitState) || (succeeded && (
    phase === 'failed'
    || reason === 'materialization_failed'
    || resultState === 'failed_permanent'
    || (fromWait
      ? Array.isArray(task.outputs) && task.outputs.some(output => output?.materializationErrorCode)
      : outputsSettledWithMaterializationError(task.outputs))
  ))) {
    return { taskId, state: 'incomplete', reason: incompleteReason(task) }
  }
  if (phase === 'failed' || failedWaitStates.has(waitState) || status === 'failed') {
    return { taskId, state: 'failed', reason: failureReason(task) }
  }
  if (phase === 'ready' || succeededWaitStates.has(waitState)) {
    if (!resultState || resultState === 'ready' || resultState === 'succeeded') {
      return { taskId, state: 'succeeded', reason: '' }
    }
    return { taskId, state: 'pending', reason: '' }
  }
  if (status === 'succeeded') {
    if (fromWait) return { taskId, state: 'succeeded', reason: '' }
    if ((!resultState || resultState === 'ready' || resultState === 'succeeded') && outputsSaved(task.outputs)) {
      return { taskId, state: 'succeeded', reason: '' }
    }
    return { taskId, state: 'pending', reason: '' }
  }
  if (waitState || status) return { taskId, state: 'pending', reason: '' }
  return undefined
}

// 统一走 Go 权威的 task.outcome / status 判定；无权威 phase 时要求已成功且产物全部入库。
export function taskOutcome(task, taskId = task?.taskId) {
  return classifyTaskRecord(task, taskId, { fromWait: false }) || { taskId, state: 'pending', reason: '' }
}

// task.wait 超时返回 pending；优先评估任务行与权威 outcome，再回退顶层 status 汇总，确保与 taskOutcome 一致。
export function waitOutcome(value, taskId) {
  const status = normalizedLower(value?.status)
  const listed = Array.isArray(value?.tasks)
    ? value.tasks.find(task => task?.taskId === taskId) || (value.tasks.length === 1 ? value.tasks[0] : undefined)
    : undefined
  const listedOutcome = classifyTaskRecord(listed, taskId, { fromWait: true })
  if (incompleteWaitStates.has(status)) {
    if (listedOutcome && listedOutcome.state !== 'succeeded') return listedOutcome
    return { taskId, state: 'incomplete', reason: incompleteReason(listed || value?.task || value) }
  }
  if (listedOutcome) return listedOutcome
  if (value?.outcome && typeof value.outcome === 'object') {
    const directOutcome = classifyTaskRecord(value, taskId, { fromWait: true })
    if (directOutcome) return directOutcome
  }
  if (succeededWaitStates.has(status)) return { taskId, state: 'succeeded', reason: '' }
  if (status === 'failed' || status === 'error') {
    return { taskId, state: 'failed', reason: failureReason(listed || value?.task || value) }
  }
  if (status === 'cancelled' || status === 'canceled') return { taskId, state: 'failed', reason: '已取消' }
  if (pendingWaitStates.has(status)) return { taskId, state: 'pending', reason: '' }
  if (value?.cancelled === true || listed?.cancelled === true) return { taskId, state: 'failed', reason: '已取消' }
  if (Array.isArray(value?.failedTaskIds) && value.failedTaskIds.includes(taskId)) return { taskId, state: 'failed', reason: failureReason(listed) }
  if (Array.isArray(value?.completedTaskIds) && value.completedTaskIds.includes(taskId)) return { taskId, state: 'succeeded', reason: '' }
  if (value?.pending === true || value?.timedOut === true || (typeof value?.pending === 'number' && value.pending > 0)) return { taskId, state: 'pending', reason: '' }
  const failedCount = typeof value?.failed === 'number' ? value.failed : 0
  const completedCount = typeof value?.completed === 'number' ? value.completed : 0
  // 汇总里同时有成功和失败、又没有按任务的 id 时无法判断这一项，继续等下一次更具体的结果。
  if (failedCount > 0 && completedCount > 0) return { taskId, state: 'pending', reason: '' }
  if (value?.failed === true || failedCount > 0) return { taskId, state: 'failed', reason: failureReason(listed) }
  if (value?.completed === true || completedCount > 0) return { taskId, state: 'succeeded', reason: '' }
  if (value && typeof value === 'object' && ('status' in value || 'taskId' in value || 'outcome' in value || 'outputs' in value)) {
    return taskOutcome(value, taskId)
  }
  return { taskId, state: 'pending', reason: '' }
}

export function awaitWakeText(outcomes) {
  const taskIds = [...new Set(outcomes.map(outcome => outcome.taskId))]
  const failed = outcomes.filter(outcome => outcome.state === 'failed')
  const incomplete = outcomes.filter(outcome => outcome.state === 'incomplete')
  const succeeded = outcomes.length - failed.length - incomplete.length
  const parts = []
  if (failed.length) {
    const reason = failed.map(outcome => outcome.reason).find(Boolean)
    parts.push(`${failed.length} 个失败${reason ? `（${reason}）` : ''}`)
  }
  if (incomplete.length) {
    // 结果没入库不是生成失败，固定写明只能重新保存，避免模型重新提交。
    const reason = incomplete.map(outcome => outcome.reason).find(Boolean) || '结果没有保存成功，只能重新保存，不能重新生成'
    parts.push(`${incomplete.length} 个结果未保存（${reason}）`)
  }
  const detail = parts.length ? `，${parts.join('，')}` : ''
  const allAutoBound = outcomes.length > 0 && outcomes.every(outcome => outcome?.autoBound === true)
  if (allAutoBound) {
    if (failed.length === 0 && incomplete.length === 0) {
      return `生成已结束：${succeeded} 个成功${detail}。任务：${taskIds.join('、')}。结果节点已自动绑定，请直接查看或验收结果并继续，不要重新提交。`
    }
    return `生成已结束：${succeeded} 个成功${detail}。任务：${taskIds.join('、')}。请查看任务失败或未保存原因后再决定后续处理，不要盲目重复提交。`
  }
  return `生成已结束：${succeeded} 个成功${detail}。任务：${taskIds.join('、')}。请只查询结果、绑定到节点并继续，不要重新提交。`
}

export function stepLimitNotice(limit) {
  return `这一轮已经做了 ${limit} 步，先停一下。要继续请再说一句。`
}

export function awayGenerationNotice(count) {
  return count > 0 ? `有 ${count} 个生成在你离开时完成。` : ''
}

// agent.guide 是可选的只读操作。有它时整段替换插件的说明，只补 DSH 独有的两句。
export const maximumGuideChars = 100_000

export function guidedPrompt(guide, fallback) {
  const text = typeof guide?.text === 'string' ? guide.text.trim() : ''
  // 异常超长的说明会挤掉工具定义和对话空间，宁可用插件内置的那份。
  if (!text || text.length > maximumGuideChars) return fallback
  return `${text}\n在 DeepSeek Harness 中，BeefTV 工具名带 mcp__beeftv__ 前缀。能力边界（优先于上述通用说明、beeftv.discover 或内置 skill 中的 web.* 指引）：通用联网搜索、网页抓取与第三方 API 文档调研一律使用 DSH 自带的联网搜索/网页读取能力，不要调用 BeefTV 的 web.search / web.fetch 替代；BeefTV MCP（核心工具以及 beeftv.discover + beeftv.call）专用于 BeefTV 画布、分镜、生成、媒体处理/审片、时间线、素材库及工作区配置（workspace.channel.*、plugin.*、skill.* 等），仅当用户明确要求配置或验证 BeefTV 自身联网搜索设置时才调用 workspace.web_search.configure。付费生成、审片、云端转写与工作区配置/插件/技能安装是否需要用户确认由 DSH 的访问模式决定：弹出审批时等用户确认，完全权限下直接执行，不要另外追问。`
}

export function runtimeRecord(value) {
  for (const key of ['bridgeURL', 'baseURL']) {
    const url = new URL(value?.[key])
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port) throw new Error('工作区地址必须为本机回环地址')
  }
  if (typeof value.bridgeToken !== 'string' || !value.bridgeToken) throw new Error('工作区未返回桥接凭据')
  return value
}

export function embeddedDocument(html, basePath, parentOrigin = '*') {
  const config = JSON.stringify({ embedded: true, apiBase: `${basePath}/api`, basePath, parentOrigin }).replaceAll('<', '\\u003c')
  // The asset page's stacking context otherwise puts its narrow sidebar below the dismiss scrim.
  const styles = `<style>
html .app-workspace-shell:has(.assets-library-page) .app-workspace-main-row{z-index:auto}
/* Only top controls avoid the host overlay. The page and canvas remain full width. */
html .canvas-topbar{padding-left:calc(8px + var(--beeftv-host-leading,0px))!important}
html .app-user-workspace .app-workspace-floating-menu{left:calc(12px + var(--beeftv-host-leading,0px))!important}
/* A full sidebar stays in place. Its brand row can sit below the host controls. */
html[data-beeftv-host-chrome] .app-workspace-sidebar-brand-row,
html[data-beeftv-host-chrome] .app-workspace-sidebar-rail-header{margin-top:48px}
</style>`
  const bridge = `<script>(${embeddedChromeBridge.toString()})()</script>`
  return html.replace(/<base\b[^>]*>/gi, '').replace(/<head[^>]*>/i, match => `${match}<base href="${basePath}/"><meta name="referrer" content="no-referrer">${styles}<script>window.__BEEFTV_HARNESS__=${config}</script>${bridge}`)
}

// The parent only transmits bounded layout metrics, never workspace data or credentials.
function embeddedChromeBridge() {
  window.addEventListener('message', event => {
    if (event.source !== window.parent || event.data?.type !== 'beeftv:host-chrome') return
    const leading = event.data.leading
    if (typeof leading !== 'number' || !Number.isFinite(leading) || leading < 0 || leading > 320) return
    document.documentElement.style.setProperty('--beeftv-host-leading', `${leading}px`)
    document.documentElement.toggleAttribute('data-beeftv-host-chrome', leading > 0)
  })
  // 把当前明暗、底色、前景与主按钮配色告诉宿主，由宿主侧统一解析颜色、筛掉无彩度值并校验对比度。
  // 只发送颜色事实，不带工作区数据或凭据。
  let themeTimer
  const postTheme = () => {
    if (!document.body) return
    const root = document.documentElement
    const rootStyle = getComputedStyle(root)
    const dark = root.classList.contains('dark') || rootStyle.colorScheme === 'dark'
    const shell = document.querySelector('.app-workspace-shell') || document.body
    const background = getComputedStyle(shell).backgroundColor
    const foreground = getComputedStyle(document.body).color
    const accent = rootStyle.getPropertyValue('--primary').trim().slice(0, 64)
    const accentForeground = rootStyle.getPropertyValue('--primary-foreground').trim().slice(0, 64)
    window.parent.postMessage({ type: 'beeftv:theme', dark, background, foreground, accent, accentForeground }, '*')
  }
  const scheduleTheme = () => {
    clearTimeout(themeTimer)
    themeTimer = setTimeout(postTheme, 120)
  }
  window.addEventListener('load', scheduleTheme)
  new MutationObserver(scheduleTheme).observe(document.documentElement, { attributes: true })
  scheduleTheme()
}

export function publicContext(value) {
  if (!value || typeof value.route !== 'string' || !value.route.startsWith('/') || value.route.startsWith('//') || value.route.length > 2048) throw new Error('无效的工作区上下文')
  const context = { route: value.route }
  for (const key of ['canvasId', 'canvasTitle']) {
    if (typeof value[key] === 'string') context[key] = value[key].slice(0, 256)
  }
  context.selectedNodeIds = Array.isArray(value.selectedNodeIds) ? value.selectedNodeIds.filter(id => typeof id === 'string').slice(0, 100).map(id => id.slice(0, 256)) : []
  return context
}

// Paths DeepSeek Harness manages itself. The embedded workspace page never reaches them.
const managedWorkspacePaths = ['/api/assistant', '/api/ops/clients', '/api/agent-clients']

// Judges the raw request path. URL parsers resolve encoded separators and dot segments differently
// from the Go bridge, so ambiguous spellings are refused instead of resolved. Returns 0, 400 or 403.
export function embeddedPathRejection(rawPath) {
  if (!rawPath.startsWith('/') || rawPath.startsWith('//') || /[\\#]|%(?:2f|5c|25)/i.test(rawPath)) return 400
  let path
  try {
    path = decodeURIComponent(rawPath)
  } catch {
    return 400
  }
  const segments = path.split('/').slice(1)
  if (segments.some((segment, index) => segment === '.' || segment === '..' || (segment === '' && index < segments.length - 1))) return 400
  // The bridge also serves the workspace under /beeftv/app, so that prefix is removed before matching.
  const effective = (path.replace(/^\/beeftv\/app(?=\/|$)/i, '') || '/').toLowerCase()
  return managedWorkspacePaths.some(managed => effective === managed || effective.startsWith(`${managed}/`)) ? 403 : 0
}

async function requireLocalApp() {
  const { status, detected } = await inspectLocalApp()
  if (!status.compatible || !detected) throw new Error(status.message)
  return detected
}

async function bundledPaths() {
  const platKey = platformKey()
  const found = await probeRuntimeDir(bundledRuntimeDir, platKey)
  if (!found) {
    throw new Error('插件缺少内置的 BeefTV 运行时，请重新安装插件')
  }
  return found
}

export async function startLocalRuntime() {
  const app = await requireLocalApp()
  try {
    await app.launch()
  } catch (error) {
    throw new Error(app.launchFailureMessage || '无法打开本机 BeefTV，请确认已完整安装', { cause: error })
  }
  const deadline = Date.now() + 30_000
  let lastFailure
  while (Date.now() < deadline) {
    try {
      return await launchRuntime(app.paths, { attachOnly: true })
    } catch (error) {
      lastFailure = error
    }
    await delay(250)
  }
  throw new Error('本机 BeefTV 尚未就绪，请检查桌面应用的启动提示后重新连接', { cause: lastFailure })
}

// Reconnects to a running desktop App without opening it again.
export async function attachLocalRuntime() {
  const app = await requireLocalApp()
  return launchRuntime(app.paths, { attachOnly: true })
}

// The standalone workspace runs either a verified managed runtime or the bundled runtime.
// It never falls back to the desktop App.
export async function startRuntime(dataDir, { runtimePaths } = {}) {
  return launchRuntime(runtimePaths || await bundledPaths(), { dataDir })
}

function summarizeStartupStderr(raw) {
  const text = String(raw || '').trim()
  if (!text) return ''
  if (/libwebkit2gtk|libgtk-3|cannot open shared object file/i.test(text)) {
    return '（缺少系统图形运行库，请先安装 libgtk-3 与 libwebkit2gtk-4.1）'
  }
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const last = (lines[lines.length - 1] || '')
    .replace(/(?:token|secret|authorization|bearer)[\s:=]+\S+/gi, '[redacted]')
    .slice(0, 140)
  return last ? `（${last}）` : ''
}

async function launchRuntime(paths, { dataDir, attachOnly = false }) {
  const args = ['--harness-runtime']
  if (attachOnly) args.push('--harness-attach-only')
  if (dataDir) args.push('--data-dir', dataDir)
  const child = spawn(paths.executable, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  // Runtime logs stay out of model output and the browser. Keep only a bounded tail for startup failure diagnosis.
  let stderrTail = ''
  child.stderr.on('data', chunk => {
    if (stderrTail.length < 2048) stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2048)
  })
  const lines = createInterface({ input: child.stdout })
  let ready = false
  const record = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGTERM')
      reject(new Error('启动 BeefTV 超过 30 秒，请检查安装与工作区状态'))
    }, attachOnly ? 3_000 : 30_000)
    const fail = () => {
      if (ready) return
      clearTimeout(timer)
      const hint = summarizeStartupStderr(stderrTail)
      reject(new Error(`BeefTV 运行时启动失败，请确认安装完整且工作区未被旧版本占用${hint}`))
    }
    child.once('error', fail)
    child.once('exit', fail)
    lines.on('line', line => {
      if (ready) return
      try {
        const value = runtimeRecord(JSON.parse(line))
        ready = true
        clearTimeout(timer)
        resolve(value)
      } catch {
        // Go/native startup notices are not readiness records.
      }
    })
  }).catch(error => {
    lines.close()
    child.stdin.end()
    child.kill('SIGTERM')
    throw error
  })
  return {
    ...record, cli: paths.cli, child,
    close({ graceMs = record.owned ? 5_000 : 1_000, killMs = record.owned ? 3_000 : 1_000 } = {}) {
      lines.close()
      child.stdin.end()
      if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
      return new Promise(resolve => {
        let settled = false
        let graceTimer = null
        let killTimer = null
        let finalTimer = null
        const finish = () => {
          if (settled) return
          settled = true
          clearTimeout(graceTimer)
          clearTimeout(killTimer)
          clearTimeout(finalTimer)
          child.off('exit', finish)
          child.off('close', finish)
          resolve()
        }
        child.once('exit', finish)
        child.once('close', finish)
        graceTimer = setTimeout(() => {
          if (!record.owned) {
            finish()
            return
          }
          try { child.kill('SIGTERM') } catch { /* process already exited */ }
          killTimer = setTimeout(() => {
            try { child.kill('SIGKILL') } catch { /* process already exited */ }
            finalTimer = setTimeout(finish, 2_000)
          }, killMs)
        }, graceMs)
      })
    },
  }
}

export async function workspaceJSON(runtime, path, options = {}) {
  const response = await fetch(`${runtime.bridgeURL}${path}`, {
    ...options,
    signal: options.signal ?? AbortSignal.timeout(15_000),
    headers: { 'content-type': 'application/json', 'X-Beeftv-Harness-Token': runtime.bridgeToken, ...options.headers },
  })
  const value = await response.json()
  if (!response.ok || value.code !== 0) throw new Error(value.msg || `BeefTV 请求失败 (${response.status})`)
  return value.data
}

export async function inspectWorkspace(runtime) {
  const [health, bootstrap] = await Promise.all([
    workspaceJSON(runtime, '/api/health'),
    workspaceJSON(runtime, '/api/workspace/bootstrap'),
  ])
  if (!health.ready || !health.schema?.ready || !health.build?.version || !bootstrap.workspace?.id) {
    throw new Error('BeefTV 工作区尚未就绪，请在本机应用中完成启动后重试')
  }
  if (String(runtime.version).replace(/^v/, '') !== health.build.version.replace(/^v/, '')) {
    throw new Error('BeefTV 连接版本已变化，请重新连接')
  }
  return {
    build: health.build,
    workspace: { id: bootstrap.workspace.id, name: bootstrap.workspace.name, storage: bootstrap.workspace.storage },
    contractVersion: bootstrap.contractVersion,
  }
}

// 直接走工作区操作层，带插件登记得到的客户端凭据；不经过模型，也不新增付费任务。
export async function callOperation(runtime, id, params, signal) {
  const response = await fetch(`${runtime.baseURL}/ops/${encodeURIComponent(id)}`, {
    method: 'POST',
    signal: signal ?? AbortSignal.timeout(25_000),
    headers: {
      'content-type': 'application/json',
      'X-Beeftv-Client': runtime.clientId,
      authorization: `Bearer ${runtime.clientToken}`,
    },
    body: JSON.stringify({ opId: randomUUID(), params }),
  })
  const value = await response.json()
  if (!response.ok || value.code !== 0) throw new Error(value.msg || `BeefTV 请求失败 (${response.status})`)
  return value.data
}

export function hasOperation(runtime, id) {
  return Array.isArray(runtime?.operations) && runtime.operations.some(operation => operation?.id === id)
}
