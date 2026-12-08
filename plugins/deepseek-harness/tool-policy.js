// BeefTV MCP 工具网关展开、审批判定、脱敏确认文案、报价缓存与异步任务提取（单一真相来源）。
// 规则与 Go backend/cmd/beeftv/mcp_gateway.go 及 backend/internal/operations/ecosystem_approval.go 保持严格一致。

const mcpToolPrefix = 'mcp__beeftv__'
const isPlainObject = value => Boolean(value && typeof value === 'object' && !Array.isArray(value))

export const mcpOperationName = id => `${mcpToolPrefix}${id.replace(/[^A-Za-z0-9_-]/g, '_')}`
export const mcpToolBase = name => typeof name === 'string' ? name.replace(/_[a-f0-9]{12}$/, '') : ''

const beeftvDiscoverTool = mcpOperationName('beeftv.discover')
const legacyBusinessListTool = mcpOperationName('business.list')
const beeftvCallTool = mcpOperationName('beeftv.call')
const legacyBusinessCallTool = mcpOperationName('business.call')
const discoverTools = new Set([beeftvDiscoverTool, legacyBusinessListTool])

// 与 Go backend/internal/operations/ecosystem_approval.go 的 IsEcosystemApprovalOp 保持一一对应。
export const ecosystemApprovalOps = new Set([
  'workspace.channel.upsert',
  'workspace.web_search.configure',
  'plugin.protocol.install',
  'plugin.install',
  'skill.market.install',
  'skill.github.install',
])

const estimateOnlyExemptOps = new Set(['canvas.media.upscale', 'canvas.video.smart_erase'])
const knownPaidGenerationOps = new Set([
  'canvas.generation.submit',
  'canvas.generation.regenerate',
  'canvas.media.upscale',
  'canvas.video.smart_erase',
])
// submit / regenerate / upscale / smart_erase 会创建付费异步任务，canvas.timeline.render / deliver 会创建异步渲染任务；
// 提交成功后都要等结果并唤醒。
const asyncTaskSubmissionOps = new Set([
  'canvas.generation.submit',
  'canvas.generation.regenerate',
  'canvas.timeline.render',
  'canvas.timeline.deliver',
  'canvas.media.upscale',
  'canvas.video.smart_erase',
])
// 以下异步操作由后端自动创建并绑定结果节点，唤醒后无需模型再次调用 canvas.task.bind。
export const autoBoundAsyncTaskOps = new Set([
  'canvas.media.upscale',
  'canvas.video.smart_erase',
  'canvas.timeline.deliver',
])
// 仅导出本地文件或提交外部渲染、不修改画布文档的操作，不应触发画布刷新事件。
export const nonCanvasMutatingOps = new Set([
  'canvas.project.export',
  'canvas.timeline.render',
  'file.export',
  'workspace.settings.update',
])
const gatewayWrapperKeys = new Map(
  ['tool', 'args', 'body', 'path', 'query', 'filePath', 'file', 'operationId'].map(key => [key.toLowerCase(), key]),
)
const ecosystemArgKeys = new Map(
  [
    'id', 'name', 'baseUrl', 'apiFormat', 'models', 'apiKey', 'secretKey', 'customHeaders', 'headers',
    'mode', 'provider', 'clearApiKey', 'manifest', 'source', 'registry', 'skillId', 'releaseId', 'url', 'ref', 'tag',
    'autoDownloadDirectory', 'autoDownloadEnabled', 'networkProxyMode',
  ].map(key => [key.toLowerCase(), key]),
)
function workspaceSettingsRequiresApproval(args) {
  if (!isPlainObject(args)) return false
  for (const [key, value] of Object.entries(args)) {
    const lower = key.toLowerCase()
    if ((lower === 'autodownloaddirectory' || lower === 'networkproxymode') && typeof value === 'string' && value.trim()) {
      return true
    }
  }
  return false
}
function hasNonCanonicalKey(obj, canonicalLowerMap) {
  if (!isPlainObject(obj)) return false
  for (const key of Object.keys(obj)) {
    const canonical = canonicalLowerMap.get(key.toLowerCase())
    if (canonical && key !== canonical) return true
  }
  return false
}
const knownOpIds = [
  'canvas.create',
  'canvas.generation.propose',
  'canvas.generation.submit',
  'canvas.generation.regenerate',
  'canvas.timeline.render',
  'canvas.timeline.deliver',
  'canvas.media.upscale',
  'canvas.video.smart_erase',
  'media.review',
  'media.transcribe',
  'workspace.settings.update',
  ...ecosystemApprovalOps,
]
const knownOpIdByToolName = new Map(knownOpIds.map(id => [mcpOperationName(id), id]))

// 拿不到操作目录时仍能确定不产生费用、不修改画布的工具：发现工具与只返回报价的 propose。
const freeWithoutCatalogTool = /^mcp__beeftv__(?:beeftv_discover|business_list|canvas_generation_propose)(?:_[a-f0-9]{12})?$/

// 目录不可用时无法判断一个工具是否收费，审批卡只能如实说明，不能承诺免费。
export const unknownCatalogReason = '暂时无法确认这次操作是否产生费用或修改画布，请核对后再允许。'

// 统一展开直接暴露的 MCP 工具与 beeftv.call / business.call 网关调用，避免多处各自解析参数。
// 按 backend/cmd/beeftv/mcp_gateway.go 约定：beeftv.call 调工作区操作时只读 args，调 business_* 接口时读 path/query/body。
export function resolveEffectiveCall(name, args) {
  const baseName = mcpToolBase(name)
  const rawArgs = isPlainObject(args) ? args : {}
  if (!baseName.startsWith(mcpToolPrefix)) {
    return { isBeefTV: false, gateway: null, baseName, targetId: '', effectiveTool: baseName, isDiscover: false, isBusiness: false, missingTarget: false, ambiguousWrapper: false, args: rawArgs, rawArgs }
  }
  if (discoverTools.has(baseName)) {
    const targetId = baseName === beeftvDiscoverTool ? 'beeftv.discover' : 'business.list'
    return { isBeefTV: true, gateway: targetId, baseName, targetId, effectiveTool: baseName, isDiscover: true, isBusiness: false, missingTarget: false, ambiguousWrapper: false, args: rawArgs, rawArgs }
  }
  if (baseName === beeftvCallTool || baseName === legacyBusinessCallTool) {
    const gateway = baseName === beeftvCallTool ? 'beeftv.call' : 'business.call'
    const ambiguousWrapper = hasNonCanonicalKey(rawArgs, gatewayWrapperKeys)
    const rawTargetId = typeof rawArgs.tool === 'string' ? rawArgs.tool.trim() : ''
    if (!rawTargetId) {
      return { isBeefTV: true, gateway, baseName, targetId: '', effectiveTool: '', isDiscover: false, isBusiness: gateway === 'business.call', missingTarget: true, ambiguousWrapper, args: {}, rawArgs }
    }
    const isBusiness = gateway === 'business.call' || rawTargetId.startsWith('business_')
    const effectiveTool = mcpOperationName(rawTargetId)
    const targetId = isBusiness ? rawTargetId : (knownOpIdByToolName.get(effectiveTool) || rawTargetId)
    // 与 Go mcp_gateway.go 一致：kind=op 只从 args 取参（不从 body 读 estimateOnly 等开关），kind=business 从 body 取 JSON 载荷。
    const effectiveArgs = isBusiness
      ? (isPlainObject(rawArgs.body) ? rawArgs.body : {})
      : (isPlainObject(rawArgs.args) ? rawArgs.args : {})
    return {
      isBeefTV: true, gateway, baseName, targetId, effectiveTool,
      isDiscover: false, isBusiness, missingTarget: false, ambiguousWrapper, args: effectiveArgs, rawArgs,
    }
  }
  const targetId = knownOpIdByToolName.get(baseName) || ''
  return { isBeefTV: true, gateway: null, baseName, targetId, effectiveTool: baseName, isDiscover: false, isBusiness: false, missingTarget: false, ambiguousWrapper: false, args: rawArgs, rawArgs }
}

function hasNonEmptyModel(args) {
  if (!isPlainObject(args)) return false
  for (const [key, value] of Object.entries(args)) {
    if (key.toLowerCase() !== 'model') continue
    if (key !== 'model') return true
    if (typeof value === 'string') {
      if (value.trim().length > 0) return true
    } else if (value !== null && value !== undefined) {
      return true
    }
  }
  return false
}

export function isEstimateOnlyExempt(opId, args) {
  if (!estimateOnlyExemptOps.has(opId) || !isPlainObject(args) || args.estimateOnly !== true) return false
  for (const key of Object.keys(args)) {
    if (key !== 'estimateOnly' && key.toLowerCase() === 'estimateonly') return false
  }
  return true
}

export function isWorkspaceScopedOp(opId) {
  return typeof opId === 'string' && (
    opId.startsWith('workspace.')
    || opId.startsWith('plugin.')
    || opId.startsWith('skill.')
  )
}

export function resolveCatalogEntry(effective, businessTools = [], operations) {
  const catalog = Array.isArray(operations) ? operations : []
  const businesses = Array.isArray(businessTools) ? businessTools : []
  const matchesTarget = (item) => {
    if (typeof item?.id !== 'string' || !item.id) return false
    return item.id === effective.targetId || item.id.replace(/\./g, '_') === effective.targetId
  }
  if (effective.gateway === 'beeftv.call') {
    if (effective.missingTarget) return { kind: 'missing', opId: '', op: undefined, business: undefined }
    const op = catalog.find(matchesTarget)
    if (op) return { kind: 'op', opId: op.id, op, business: undefined }
    const business = businesses.find(matchesTarget)
    if (business) return { kind: 'business', opId: business.id, op: undefined, business }
    return { kind: 'unknown', opId: effective.targetId, op: undefined, business: undefined }
  }
  if (effective.gateway === 'business.call') {
    if (effective.missingTarget) return { kind: 'missing', opId: '', op: undefined, business: undefined }
    const business = businesses.find(matchesTarget)
    if (business) return { kind: 'business', opId: business.id, op: undefined, business }
    return { kind: 'unknown', opId: effective.targetId, op: undefined, business: undefined }
  }
  const op = catalog.find(item => mcpOperationName(String(item?.id || '')) === effective.baseName)
  if (op) return { kind: 'op', opId: op.id, op, business: undefined }
  return { kind: 'direct', opId: effective.targetId, op: undefined, business: undefined }
}

// 连接时从操作目录收集「执行即创建付费生成任务」的工具名。
// 已知的 submit / regenerate / upscale / smart_erase 另有按名兜底，目录缺失或漏标时也不会漏审批。
// 目录读不到时返回 null：调用方据此区分「目录为空」和「根本没有目录」。
export function generationToolSet(operations) {
  if (!Array.isArray(operations)) return null
  const names = new Set()
  for (const operation of operations) {
    if (operation?.submitsGeneration === true && typeof operation?.id === 'string' && operation.id) {
      names.add(mcpOperationName(operation.id))
    }
  }
  return { names }
}

// The catalog describes reads that still cost money (replay: unsafe). A catalog entry for the
// known paid review or cloud transcribe, or a missing entry, must never silently skip approval.
// Free local Whisper (media.transcribe without non-empty model) stays exempt.
export function unsafeOperation(name, operations = [], args) {
  const effective = resolveEffectiveCall(name, args)
  if (!effective.isBeefTV || effective.isDiscover || effective.missingTarget || effective.gateway === 'business.call') return undefined
  const entry = resolveCatalogEntry(effective, [], operations)
  const opId = entry.op?.id || effective.targetId
  if (opId === 'media.review') return entry.op || { id: 'media.review', readOnly: true, replay: 'unsafe' }
  if (opId === 'media.transcribe') {
    return hasNonEmptyModel(effective.args)
      ? (entry.op || { id: 'media.transcribe', readOnly: true, replay: 'unsafe' })
      : undefined
  }
  return entry.op?.readOnly === true && entry.op.replay === 'unsafe' ? entry.op : undefined
}

function secondsLabel(milliseconds) {
  const value = Number(milliseconds)
  if (!Number.isFinite(value) || value < 0) return null
  return String(Math.round(value / 100) / 10)
}

function sanitizeDisplayText(value, maxLength = 80) {
  if (typeof value !== 'string') return ''
  return value
    .replace(/(?:authorization|x[-_]?api[-_]?key|api[-_]?key|secret[-_]?key|access[-_]?token|refresh[-_]?token|bearer|token|secret|password)\s*[:=]\s*(?:(?:Bearer|Basic|Token)\s+)?\S+/gi, '[redacted]')
    .replace(/\b(?:Bearer|Basic)\s+\S+/gi, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength)
}

function sanitizeUrlForDisplay(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
    parsed.username = ''
    parsed.password = ''
    parsed.search = ''
    parsed.hash = ''
    return parsed.toString().replace(/\/+$/, '').slice(0, 120)
  } catch {
    return ''
  }
}

function sanitizeSourceForDisplay(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  if (!trimmed) return ''
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) return sanitizeUrlForDisplay(trimmed)
  const stripped = trimmed.split(/[?#]/, 1)[0].replace(/(^|\/)[^/\s@:]+:[^/\s@]+@/g, '$1')
  return sanitizeDisplayText(stripped, 120)
}

function parseManifestIdentity(manifestInput) {
  let obj = null
  if (isPlainObject(manifestInput)) {
    obj = manifestInput
  } else if (typeof manifestInput === 'string' && manifestInput.trim()) {
    try {
      const parsed = JSON.parse(manifestInput)
      if (isPlainObject(parsed)) obj = parsed
    } catch {
      obj = null
    }
  }
  if (!obj) return { id: '', name: '' }
  return {
    id: sanitizeDisplayText(obj.id || obj.metadata?.id || '', 80),
    name: sanitizeDisplayText(obj.name || obj.metadata?.name || '', 80),
  }
}

function ecosystemApprovalReason(opId, args = {}) {
  if (hasNonCanonicalKey(args, ecosystemArgKeys)) {
    return `BeefTV 将执行工作区敏感配置或安装操作（${opId}），但参数包含非规范大小写字段，无法完整展示变更摘要，请核对原始参数后再允许。`
  }
  switch (opId) {
    case 'workspace.channel.upsert': {
      const safeBase = sanitizeUrlForDisplay(args?.baseUrl)
      const label = sanitizeDisplayText(args?.name) || sanitizeDisplayText(args?.id) || safeBase || '自定义渠道'
      const format = sanitizeDisplayText(args?.apiFormat, 40) || 'openai'
      const details = []
      if (safeBase && safeBase !== label) details.push(safeBase)
      details.push(`协议 ${format}`)
      if (Array.isArray(args?.models) && args.models.length > 0) details.push(`含 ${args.models.length} 个模型`)
      const hasNewSecret = Boolean(
        (typeof args?.apiKey === 'string' && args.apiKey.trim())
        || (typeof args?.secretKey === 'string' && args.secretKey.trim()),
      )
      details.push(hasNewSecret ? '写入新密钥' : '保留原密钥')
      const hasCustomHeaders = Boolean(
        (isPlainObject(args?.customHeaders) && Object.keys(args.customHeaders).length > 0)
        || (isPlainObject(args?.headers) && Object.keys(args.headers).length > 0),
      )
      if (hasCustomHeaders) details.push('含自定义请求头')
      return `BeefTV 将配置模型渠道「${label}」（${details.join('，')}）。请核对本次工作区配置变更。`
    }
    case 'workspace.web_search.configure': {
      const parts = []
      const mode = sanitizeDisplayText(args?.mode, 40)
      const provider = sanitizeDisplayText(args?.provider, 40)
      const safeBase = sanitizeUrlForDisplay(args?.baseUrl)
      if (mode) parts.push(`模式：${mode}`)
      if (provider) parts.push(`服务：${provider}`)
      if (safeBase) parts.push(`地址：${safeBase}`)
      if (typeof args?.apiKey === 'string' && args.apiKey.trim()) parts.push('更新 API Key')
      else if (args?.clearApiKey === true) parts.push('清除 API Key')
      return `BeefTV 将修改联网搜索配置${parts.length ? `（${parts.join('，')}）` : ''}。请核对本次工作区配置变更。`
    }
    case 'workspace.settings.update': {
      const parts = []
      const dir = sanitizeDisplayText(args?.autoDownloadDirectory, 80)
      const proxy = sanitizeDisplayText(args?.networkProxyMode, 20)
      const proxyLower = proxy.toLowerCase()
      if (dir) parts.push(`自动下载目录：${dir}`)
      if (proxy) parts.push(proxyLower === 'direct' ? '网络代理改为直连' : proxyLower === 'system' ? '网络代理改为跟随系统' : `网络代理：${proxy}`)
      return `BeefTV 将修改工作区敏感设置${parts.length ? `（${parts.join('，')}）` : ''}。请核对本次工作区配置变更。`
    }
    case 'plugin.protocol.install': {
      const { id, name } = parseManifestIdentity(args?.manifest)
      const label = name || id || '未命名协议插件'
      const suffix = id && id !== label ? `（${id}）` : ''
      return `BeefTV 将安装自定义协议插件「${label}」${suffix}。请核对后再允许。`
    }
    case 'plugin.install': {
      const safeSource = sanitizeSourceForDisplay(args?.source)
      const safeRegistry = sanitizeUrlForDisplay(args?.registry)
      const sourceText = safeSource ? `：${safeSource}` : ''
      const registryText = safeRegistry ? `（源：${safeRegistry}）` : ''
      return `BeefTV 将安装插件包${sourceText}${registryText}。请核对后再允许。`
    }
    case 'skill.market.install': {
      const skillId = sanitizeDisplayText(args?.skillId, 80)
      const releaseId = sanitizeDisplayText(args?.releaseId, 80)
      const namePart = skillId ? `「${skillId}」` : ''
      const versionPart = releaseId ? `（版本 ${releaseId}）` : ''
      return `BeefTV 将从技能市场安装技能${namePart}${versionPart}。请核对后再允许。`
    }
    case 'skill.github.install': {
      const safeUrl = sanitizeUrlForDisplay(args?.url)
      const ref = sanitizeDisplayText(args?.ref || args?.tag || '', 80)
      const urlPart = safeUrl ? `：${safeUrl}` : ''
      const refPart = ref ? `（版本 ${ref}）` : ''
      return `BeefTV 将从 GitHub 安装技能${urlPart}${refPart}。请核对后再允许。`
    }
    default:
      return null
  }
}

function upscaleApprovalReason(args = {}) {
  const hints = []
  const mode = typeof args?.mode === 'string' ? args.mode.trim().toLowerCase() : ''
  if (mode === 'generative') hints.push('生成增强')
  else if (mode === 'precision') hints.push('精准保真')
  const scale = Number(args?.scale)
  if (Number.isFinite(scale) && scale >= 1 && scale <= 4) hints.push(`${scale}x`)
  const model = sanitizeDisplayText(args?.model, 80)
  if (model) hints.push(`模型：${model}`)
  return `BeefTV 将提交 AI 画质超分任务，可能产生费用${hints.length ? `（${hints.join('，')}）` : ''}。请核对本次操作。`
}

function smartEraseApprovalReason(args = {}) {
  const rawType = typeof args?.eraseType === 'string' ? args.eraseType.trim().toLowerCase() : ''
  const label = rawType === 'watermark' ? '去水印' : rawType === 'privacy' ? '隐私打码' : '去字幕'
  return `BeefTV 将提交视频智能擦除任务（${label}），可能产生费用。请核对本次操作。`
}

function transcribeApprovalReason(args = {}) {
  const model = sanitizeDisplayText(args?.model, 80)
  return `语音转写将调用云端转写模型${model ? `（${model}）` : ''}，可能收费。请核对本次操作。`
}

// Names what the review will inspect. The review has no quote, so no amount appears.
export function reviewApprovalReason(args = {}) {
  const start = secondsLabel(args?.startMs)
  const end = secondsLabel(args?.endMs)
  const segment = start === null || end === null || Number(end) <= Number(start) ? '' : `片段：${start}–${end} 秒。`
  const model = sanitizeDisplayText(args?.model, 80)
  return `审片会调用审片模型，可能收费。${segment}${model ? `模型：${model}。` : ''}`
}

export function requiresGenerationApproval(name, args, businessTools = [], operations, generationTools = generationToolSet(operations)) {
  const effective = resolveEffectiveCall(name, args)
  if (!effective.isBeefTV) return false
  // 发现工具（beeftv.discover / business.list）始终只读，目录缺失时也放行。
  if (effective.isDiscover) return false
  // Go encoding/json 对结构体字段名大小写不敏感：网关外层出现非规范大小写字段（如 Tool / Args / Body）一律 fail-closed。
  if (effective.ambiguousWrapper) return true

  // 拿不到操作目录（切换或释放窗口）时，未知工具不能当免审批：除了确定不收费的读取，一律先请求审批。
  // 完全权限由 Host 在审批判断之后放行，这里不做例外。
  if (generationTools === null) return !freeWithoutCatalogTool.test(effective.baseName)

  const entry = resolveCatalogEntry(effective, businessTools, operations)

  if (effective.gateway === 'beeftv.call') {
    if (entry.kind === 'missing' || entry.kind === 'unknown') return true
    if (entry.kind === 'business') {
      return !(entry.business?.readOnly === true && entry.business?.submitsGeneration === false)
    }
    const op = entry.op
    if (isEstimateOnlyExempt(op.id, effective.args)) return false
    if (op.id === 'media.transcribe') return hasNonEmptyModel(effective.args)
    if (op.id === 'workspace.settings.update') return workspaceSettingsRequiresApproval(effective.args)
    if (knownPaidGenerationOps.has(op.id) || ecosystemApprovalOps.has(op.id)) return true
    if (op.submitsGeneration === true || generationTools?.names?.has(mcpOperationName(op.id))) return true
    if (op.id === 'media.review' || (op.readOnly === true && op.replay === 'unsafe')) return true
    return false
  }

  if (effective.gateway === 'business.call') {
    return !(entry.business?.readOnly === true && entry.business?.submitsGeneration === false)
  }

  const opId = entry.opId
  if (isEstimateOnlyExempt(opId, effective.args)) return false
  if (opId === 'media.transcribe') return hasNonEmptyModel(effective.args)
  if (opId === 'workspace.settings.update') return workspaceSettingsRequiresApproval(effective.args)
  // 已知付费生成、审片与生态写入操作按名兜底：目录漏标或旧后端缺少 submitsGeneration 字段时也不能放行。
  if (knownPaidGenerationOps.has(opId) || ecosystemApprovalOps.has(opId)) return true
  if (unsafeOperation(name, operations, args)) return true
  // 命中目录里 submitsGeneration 的操作（含带哈希后缀的工具名）一律审批，未来新增的付费操作也覆盖。
  if (entry.op?.submitsGeneration === true || generationTools?.names?.has(effective.baseName)) return true
  return false
}

const generationUnits = { image: ['张', '图片'], video: ['段', '视频'], audio: ['段', '音频'] }

function parsedResultEnvelope(result) {
  const text = Array.isArray(result?.content) ? result.content.find(item => item?.type === 'text' && typeof item.text === 'string')?.text : undefined
  if (!text) return null
  try {
    const parsed = JSON.parse(text)
    return isPlainObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

// Keeps BeefTV's own quote for each proposal, so the approval card can say what the user pays for.
export function rememberQuote(quotes, name, result, args) {
  if (result?.isError) return
  const effective = resolveEffectiveCall(name, args)
  if (!effective.isBeefTV) return
  const parsed = parsedResultEnvelope(result)
  if (!parsed) return
  const opId = effective.gateway === 'beeftv.call'
    ? (effective.targetId || (typeof parsed?.op === 'string' ? parsed.op.trim() : ''))
    : effective.gateway === null
      ? effective.targetId
      : ''
  if (opId !== 'canvas.generation.propose') return
  const quote = parsed?.result
  if (typeof quote?.proposalId !== 'string' || !quote.proposalId) return
  quotes.delete(quote.proposalId)
  quotes.set(quote.proposalId, quote)
  // Bounded so a long session does not keep every quote it ever saw.
  while (quotes.size > 50) quotes.delete(quotes.keys().next().value)
}

// 报价里只认这次提交的节点：一张生成单可以只重提其中一部分（例如只重试失败节点）。
function quotedSubmission(args, quotes) {
  const quote = quotes.get(args?.proposalId)
  const submitted = Array.isArray(args?.nodeIds) ? args.nodeIds : []
  const quoted = Array.isArray(quote?.targets) ? quote.targets : []
  const targets = quoted.filter(target => submitted.includes(target?.nodeId))
  if (!quote || !submitted.length || targets.length !== new Set(submitted).size) return null
  return { quote, targets }
}

function generationDetail(targets) {
  const kinds = [...new Set(targets.map(target => target.kind))]
  const [unit, label] = kinds.length === 1 ? generationUnits[kinds[0]] || ['项', '生成'] : ['项', '生成']
  const amount = targets.reduce((sum, target) => sum + (target.kind === 'image' ? Number(target.parameters?.count) || 1 : 1), 0)
  const models = [...new Set(targets.map(target => target.model).filter(model => typeof model === 'string' && model))]
  return `生成 ${amount} ${unit}${label}${models.length ? `（${models.join('、')}）` : ''}`
}

// 有整单报价时用 BeefTV 的金额文案；只有部分节点有报价时说明其余按渠道计费。
function generationCost(quote, targets) {
  const quoted = Array.isArray(quote?.targets) ? quote.targets : []
  const priced = targets.filter(target => Number.isFinite(target.estimate?.amount))
  if (targets.length === quoted.length && typeof quote.estimate?.text === 'string' && quote.estimate.text) {
    return quote.estimate.text.replace(/[。.]+$/, '')
  }
  if (priced.length === targets.length) {
    return `预计费用：¥${Number(priced.reduce((sum, target) => sum + target.estimate.amount, 0).toFixed(4))}`
  }
  return priced.length ? '部分费用按所选渠道实际计费' : '费用按所选渠道实际计费'
}

// 原地重做替换节点上的当前显示，旧结果仍留在素材库；没有报价时不写金额，也不说已经扣费。
function regenerateApprovalReason(args, quotes) {
  const matched = quotedSubmission(args, quotes)
  const detail = matched ? `${generationDetail(matched.targets)}。` : ''
  const cost = matched ? generationCost(matched.quote, matched.targets) : '费用按所选渠道实际计费'
  return `BeefTV 将在原节点重新生成并计费，原有结果（如有）会留在素材库。${detail}${cost}。`
}

// Text for the DSH approval card. It names only the nodes this submission sends: a proposal can be
// submitted again for a subset, such as retrying failed nodes. Prices are BeefTV's per-node quotes.
export function approvalReason(name, args, businessTools = [], quotes = new Map(), operations) {
  const effective = resolveEffectiveCall(name, args)
  if (effective.ambiguousWrapper) {
    return 'BeefTV 统一调用包含非规范大小写字段，无法确认实际执行目标或参数，请核对后再允许。'
  }
  const entry = resolveCatalogEntry(effective, businessTools, operations)
  const opId = effective.gateway === 'business.call' ? '' : (entry.op?.id || effective.targetId)

  if (ecosystemApprovalOps.has(opId) || (opId === 'workspace.settings.update' && workspaceSettingsRequiresApproval(effective.args))) {
    return ecosystemApprovalReason(opId, effective.args)
  }
  if (opId === 'canvas.media.upscale' && !isEstimateOnlyExempt(opId, effective.args)) return upscaleApprovalReason(effective.args)
  if (opId === 'canvas.video.smart_erase' && !isEstimateOnlyExempt(opId, effective.args)) return smartEraseApprovalReason(effective.args)

  const unsafe = unsafeOperation(name, operations, args)
  if (unsafe) {
    if (unsafe.id === 'media.review') return reviewApprovalReason(effective.args)
    if (unsafe.id === 'media.transcribe') return transcribeApprovalReason(effective.args)
    return `BeefTV 将执行只读操作 ${unsafe.id}，可能调用外部模型并产生费用。请核对本次操作。`
  }

  if (opId === 'canvas.generation.regenerate') return regenerateApprovalReason(effective.args, quotes)
  if (opId === 'canvas.generation.submit') {
    const matched = quotedSubmission(effective.args, quotes)
    if (!matched) {
      return 'BeefTV 将提交付费生成，但这次提交和已有报价对不上，无法显示费用。可以先拒绝，让 Agent 重新报价后再提交。'
    }
    return `BeefTV 将${generationDetail(matched.targets)}。${generationCost(matched.quote, matched.targets)}。`
  }

  // 目录不可用时没有依据判断费用和影响，不能沿用「未识别」文案暗示可能免费。
  if (generationToolSet(operations) === null) return unknownCatalogReason

  if (effective.gateway === 'beeftv.call' && effective.missingTarget) {
    return 'BeefTV 统一调用缺少目标工具名，无法确认是否修改工作区或产生费用，请核对后再允许。'
  }
  if (entry.kind === 'business' && entry.business) {
    return `BeefTV 请求执行 ${entry.business.method} ${entry.business.path}${entry.business.submitsGeneration ? '，将提交可能计费的生成任务' : '，将修改工作区'}。请核对本次操作。`
  }
  return 'BeefTV 将提交生成或未识别的业务操作，可能修改工作区或产生费用，请核对本次操作。'
}

// 成功提交的返回里可能有 taskIds（整批）、taskId（单个，含 render / upscale / smart_erase）或 renderTaskId（deliver）。
// 重复提交复用同一任务时也只认一次；pending_approval 或 estimateOnly 时没有创建异步任务，不能进入等待或唤醒。
export function submittedTaskSubmission(name, result, args) {
  if (result?.isError) return { opId: '', taskIds: [], autoBound: false }
  const effective = resolveEffectiveCall(name, args)
  if (!effective.isBeefTV || effective.isDiscover || effective.gateway === 'business.call') return { opId: '', taskIds: [], autoBound: false }
  const envelope = parsedResultEnvelope(result)
  const envelopeOp = typeof envelope?.op === 'string' ? envelope.op.trim() : ''
  const opId = effective.gateway === 'beeftv.call'
    ? (effective.ambiguousWrapper ? envelopeOp : (effective.targetId || envelopeOp))
    : effective.targetId
  if (!asyncTaskSubmissionOps.has(opId)) return { opId, taskIds: [], autoBound: false }
  const payload = isPlainObject(envelope?.result) ? envelope.result : envelope
  if (payload?.status === 'pending_approval') return { opId, taskIds: [], autoBound: false }
  if ((!effective.ambiguousWrapper && isEstimateOnlyExempt(opId, effective.args)) || (estimateOnlyExemptOps.has(opId) && payload?.estimateOnly === true)) {
    return { opId, taskIds: [], autoBound: false }
  }
  const values = Array.isArray(payload?.taskIds)
    ? payload.taskIds
    : payload?.taskId
      ? [payload.taskId]
      : payload?.renderTaskId
        ? [payload.renderTaskId]
        : []
  const taskIds = [...new Set(values.filter(id => typeof id === 'string' && id))]
  return { opId, taskIds, autoBound: autoBoundAsyncTaskOps.has(opId) }
}

export function submittedTaskIds(name, result, args) {
  return submittedTaskSubmission(name, result, args).taskIds
}
