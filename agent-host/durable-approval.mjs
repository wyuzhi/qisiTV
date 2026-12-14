// BeefTV 中央工具审批与权限门控策略适配器：
// 通用 fail-closed 审批休眠、memo 复用与 afterTools 终止原语位于 ./extensions/pi-creative-media/tool-gate.mjs，
// 本文件仅定义 BeefTV 的只读白名单、付费工具映射、提案收口判定与审批消息文案。
import { LiveDoc } from '@earendil-works/pi-durable';
import {
  DEFAULT_APPROVAL_SLEEP_MS,
  createDurableToolGateExtension,
  createTerminateTask,
  redactSensitiveToolArgs,
} from './extensions/pi-creative-media/tool-gate.mjs';
import { ApprovalDecision } from './durable-signals.mjs';
import { toolOperationId } from './session-identity.mjs';

export {
  DEFAULT_APPROVAL_SLEEP_MS,
  redactSensitiveToolArgs,
};
export {
  closeSharedPhotonImages,
  createSharedFitImagesExtension,
  getSharedPhotonImages,
} from './shared-photon-images.mjs';

const READ_ONLY_BUILTIN_TOOLS = new Set([
  'tool_search',
  'codemode',
  'read_mcp_resource',
  'plan_update',
]);

const CANVAS_MULTI_READ_TOOLS = new Set([
  'canvas_get',
  'canvas_nodes_get',
  'canvas_search',
  'canvas_create',
]);

export const ProposalTerminateTask = createTerminateTask('beeftv.proposal_terminate');

function isPendingScriptProposalResult(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.details && typeof msg.details === 'object') {
    if (msg.details.status === 'pending' || msg.details.proposal?.status === 'pending') return true;
  }
  const text = Array.isArray(msg.content)
    ? msg.content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('\n').trim()
    : '';
  if (!text) return false;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object') {
      if (parsed.status === 'pending' || parsed.proposal?.status === 'pending') return true;
    }
  } catch {
    // 非 JSON 文本忽略
  }
  return false;
}

const PROPOSAL_COMPANION_TOOLS = new Set([
  'plan_update',
  'canvas_generation_propose',
  'skill_script_run',
]);

async function roundProducedProposal(results, api, entry, context) {
  const resultIds = Array.isArray(results) ? results : [];
  if (resultIds.length === 0) return false;
  let hasSuccessfulProposal = false;
  let hasCodemode = false;
  let hasDisallowedSibling = false;

  for (const entryId of resultIds) {
    const record = typeof api?.entry === 'function'
      ? await api.entry(entryId, context).catch(() => null)
      : null;
    const messages = Array.isArray(record?.model) ? record.model : [];
    for (const msg of messages) {
      if (!msg || msg.role !== 'toolResult') continue;
      if (msg.toolName === 'canvas_generation_propose') {
        if (msg.isError !== true) hasSuccessfulProposal = true;
        else hasDisallowedSibling = true;
        continue;
      }
      if (msg.toolName === 'skill_script_run') {
        if (msg.isError !== true && isPendingScriptProposalResult(msg)) hasSuccessfulProposal = true;
        else hasDisallowedSibling = true;
        continue;
      }
      if (msg.toolName === 'plan_update') {
        if (msg.isError === true) hasDisallowedSibling = true;
        continue;
      }
      if (msg.toolName === 'codemode') {
        if (msg.isError === true) hasDisallowedSibling = true;
        else hasCodemode = true;
        continue;
      }
      hasDisallowedSibling = true;
    }
  }
  if (hasDisallowedSibling) return false;

  if (hasCodemode) {
    const live = typeof api?.snapshot === 'function'
      ? await api.snapshot(LiveDoc, api.conversationId, context).catch(() => null)
      : null;
    const nestedSlots = Array.isArray(live?.nestedTools) ? live.nestedTools : [];
    let nestedProposal = false;
    for (const slot of nestedSlots) {
      if (slot?.status !== 'done' || slot?.summary?.isError === true) continue;
      if (slot.name === 'canvas_generation_propose') {
        nestedProposal = true;
      } else if (slot.name === 'skill_script_run') {
        const pending = slot.details?.status === 'pending'
          || slot.details?.proposal?.status === 'pending'
          || (Array.isArray(entry?.turn?.scriptProposals) && entry.turn.scriptProposals.some((p) => p?.status === 'pending'));
        if (pending) nestedProposal = true;
      } else if (!PROPOSAL_COMPANION_TOOLS.has(slot.name)) {
        return false;
      }
    }
    if (nestedProposal) hasSuccessfulProposal = true;
  }

  return hasSuccessfulProposal;
}

function readCaseInsensitiveString(obj, key) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return '';
  const target = key.toLowerCase();
  for (const [k, v] of Object.entries(obj)) {
    if (k.toLowerCase() === target && typeof v === 'string' && v.trim() !== '') {
      return v.trim();
    }
  }
  return '';
}

export const ECOSYSTEM_APPROVAL_OPS = {
  workspace_channel_upsert: 'workspace.channel.upsert',
  workspace_web_search_configure: 'workspace.web_search.configure',
  workspace_storage_cleanup: 'workspace.storage.cleanup',
  workspace_cloud_sync_restore: 'workspace.cloud_sync.restore',
  workspace_cloud_sync_remove: 'workspace.cloud_sync.remove',
  workspace_cloud_sync_purge_trash: 'workspace.cloud_sync.purge_trash',
  workspace_cloud_sync_set_space: 'workspace.cloud_sync.set_space',
  plugin_protocol_install: 'plugin.protocol.install',
  plugin_install: 'plugin.install',
  skill_market_install: 'skill.market.install',
  skill_github_install: 'skill.github.install',
};

function findPluginTool(entry, toolName) {
  if (!toolName) return null;
  if (entry?.pluginToolByName instanceof Map) {
    return entry.pluginToolByName.get(toolName) || null;
  }
  if (Array.isArray(entry?.pluginTools)) {
    return entry.pluginTools.find((tool) => tool?.name === toolName) || null;
  }
  return null;
}

export function resolvePaidOpForTool(call, entry = null) {
  const name = String(call?.name || '').trim();
  if (ECOSYSTEM_APPROVAL_OPS[name]) return ECOSYSTEM_APPROVAL_OPS[name];
  if (name === 'workspace_settings_update') {
    const customDir = readCaseInsensitiveString(call?.arguments, 'autoDownloadDirectory');
    const proxyMode = readCaseInsensitiveString(call?.arguments, 'networkProxyMode');
    return customDir !== '' || proxyMode !== '' ? 'workspace.settings.update' : '';
  }
  if (name === 'workspace_cloud_sync_push') {
    return readCaseInsensitiveString(call?.arguments, 'teamId').toLowerCase() === 'personal' ? '' : 'workspace.cloud_sync.push';
  }
  if (name === 'workspace_cloud_sync_pull') {
    const args = call?.arguments && typeof call.arguments === 'object' ? call.arguments : {};
    const force = Object.entries(args).some(([k, v]) => k.toLowerCase() === 'forceoverwrite' && v === true);
    return force ? 'workspace.cloud_sync.pull' : '';
  }
  if (name === 'workspace_cloud_sync_preferences') {
    return readCaseInsensitiveString(call?.arguments, 'action').toLowerCase() === 'pull' ? 'workspace.cloud_sync.preferences' : '';
  }
  if (name === 'canvas_generation_submit') return 'canvas.generation.submit';
  if (name === 'canvas_generation_regenerate') return 'canvas.generation.regenerate';
  if (name === 'canvas_media_upscale') {
    return call?.arguments?.estimateOnly === true ? '' : 'canvas.media.upscale';
  }
  if (name === 'canvas_video_smart_erase') {
    return call?.arguments?.estimateOnly === true ? '' : 'canvas.video.smart_erase';
  }
  if (name === 'media_transcribe') {
    return readCaseInsensitiveString(call?.arguments, 'model') !== '' ? 'media.transcribe' : '';
  }
  if (name === 'business_call') {
    const args = call?.arguments && typeof call.arguments === 'object' ? call.arguments : {};
    const targetTool = String(args.tool || '').trim();
    const model = readCaseInsensitiveString(args.body, 'model');
    if (targetTool === 'business_post_timeline_transcriptions' && model !== '') {
      return 'business.call';
    }
  }
  const pluginTool = findPluginTool(entry, name);
  if (pluginTool?.mcpServer && pluginTool.requiresApproval === true) {
    return 'mcp.tool.call';
  }
  return '';
}

function isAllowedInReadOnlyMode(entry, toolName) {
  if (READ_ONLY_BUILTIN_TOOLS.has(toolName)) return true;
  if (entry?.readOnlyToolNames?.has(toolName)) return true;
  return false;
}

export function createDurableApprovalExtension({
  entry,
  opsRequest = null,
  precheckTool = null,
  authorization = null,
  approvalSleepMs = DEFAULT_APPROVAL_SLEEP_MS,
} = {}) {
  const runPrecheckRpc = typeof precheckTool === 'function'
    ? precheckTool
    : typeof opsRequest === 'function'
      ? async (payload, signal, turnId) => opsRequest('POST', '/assistant/runtime/tool-precheck', payload, signal, turnId)
      : null;

  return createDurableToolGateExtension({
    name: 'beeftv.approval.v1',
    terminateTask: ProposalTerminateTask,
    approvalSignal: ApprovalDecision,
    approvalSlotKey: 'beeftvApproval',
    approvalSleepMs,
    getMemoKey: ({ call }) => {
      const turnId = String(entry?.turn?.turnId || '').trim();
      return `beeftv.approval:${turnId}:${call.id}`;
    },
    onBlock: (call, reason) => {
      if (Array.isArray(entry?.log)) {
        entry.log.push({ tool: call.name, args: redactSensitiveToolArgs(call.arguments), isError: true, error: reason });
      }
    },
    checkPreconditions: async ({ call, existingMemo }) => {
      if (entry?.generation?.aborted) {
        return { block: 'aborted' };
      }
      if (entry?.generation?.pendingInputError) {
        return { block: entry.generation.pendingInputError.reason || 'turn_intent_changed' };
      }
      const turnId = String(entry?.turn?.turnId || '').trim();
      if (entry?.generation?.pendingInput?.state === 'pending' && !existingMemo?.proposalId) {
        return { block: 'supplement_preparation_pending' };
      }
      if (turnId && typeof authorization === 'function') {
        await authorization(entry, turnId);
      }
      const currentMode = entry?.permissionMode || entry?.generation?.permissionMode || 'canvas';
      if (currentMode === 'read-only' && (!isAllowedInReadOnlyMode(entry, call.name) || (call.name === 'media_transcribe' && readCaseInsensitiveString(call?.arguments, 'model') !== ''))) {
        return { block: `scope_denied: 本轮助手只能读取（禁止调用 ${call.name}）` };
      }
      if (
        currentMode === 'canvas' &&
        (call.name.startsWith('canvas_') || call.name.startsWith('workspace_cloud_sync_')) &&
        !CANVAS_MULTI_READ_TOOLS.has(call.name) &&
        call.arguments &&
        typeof call.arguments === 'object' &&
        call.arguments.canvasId !== undefined &&
        entry?.canvasId &&
        call.arguments.canvasId !== entry.canvasId
      ) {
        return { block: `scope_denied: 画布参数与当前会话不一致（${call.arguments.canvasId} ≠ ${entry.canvasId}）` };
      }
      return undefined;
    },
    shouldGateTool: (call) => resolvePaidOpForTool(call, entry),
    runPrecheck: runPrecheckRpc
      ? async ({ call, gateTarget: paidOp, runtime, context }) => {
          const turnId = String(entry?.turn?.turnId || '').trim();
          const effectiveCallId = entry?.sessionId && runtime?.taskId
            ? toolOperationId(entry.sessionId, String(runtime.taskId))
            : call.id;
          const rawArgs = call.arguments && typeof call.arguments === 'object' ? call.arguments : {};
          let params = rawArgs;
          if (paidOp === 'mcp.tool.call') {
            const mcpTool = findPluginTool(entry, call.name);
            params = {
              server: String(mcpTool?.mcpServer || ''),
              mcpTool: String(mcpTool?.mcpToolName || ''),
              destructive: Boolean(mcpTool?.annotations?.destructiveHint),
              args: rawArgs,
            };
          }
          const payload = {
            canvasId: String(entry?.canvasId || ''),
            sessionId: String(entry?.sessionId || ''),
            turnId,
            durableTaskId: Number(runtime?.taskId || 0),
            toolName: call.name,
            opName: paidOp,
            callId: effectiveCallId,
            params,
          };
          return runPrecheckRpc(payload, context?.abortSignal, turnId);
        }
      : null,
    buildApprovalMeta: ({ precheck, call, gateTarget: paidOp, runtime }) => ({
      proposalId: String(precheck.proposalId),
      canvasId: String(entry?.canvasId || ''),
      sessionId: String(entry?.sessionId || ''),
      turnId: String(entry?.turn?.turnId || '').trim(),
      durableTaskId: Number(runtime?.taskId || 0),
      toolCallId: call.id,
      toolName: call.name,
      opName: paidOp,
      summary: String(precheck.summary || ''),
      reason: String(precheck.reason || 'approval_required'),
      message: String(precheck.message || ''),
      ...(precheck.estimatedCny !== undefined ? { estimatedCny: precheck.estimatedCny } : {}),
      ...(precheck.unquotedCount !== undefined ? { unquotedCount: precheck.unquotedCount } : {}),
      ...(Array.isArray(precheck.kinds) ? { kinds: precheck.kinds } : {}),
      ...(precheck.suggestedCapCny !== undefined ? { suggestedCapCny: precheck.suggestedCapCny } : {}),
      ...(Array.isArray(precheck.approval?.nodeIds) ? { nodeIds: precheck.approval.nodeIds } : {}),
    }),
    shouldTerminateAfterTools: (results, api, context) => roundProducedProposal(results, api, entry, context),
    messages: {
      approvalTimeout: '审批等待已超时，请重新确认后继续',
      approvalRejected: '用户已拒绝该操作',
      invalidDecision: '无效的审批结果',
      precheckUnavailable: 'tool_precheck_unavailable',
      precheckFailed: 'tool_precheck_failed',
      denied: 'tool_denied',
      gateError: 'tool_gate_error',
    },
  });
}
