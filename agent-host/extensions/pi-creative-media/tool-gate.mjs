// Generic fail-closed durable tool approval, parking, and after-tools termination gate for Pi 1.6.0.
// BeefTV-agnostic: callers supply policy predicates, precheck adapters, and signal definitions.
import {
  GenerationTask,
  LiveDoc,
  ToolTask,
  defineExtension,
  defineTask,
  hook,
  hookTask,
} from '@earendil-works/pi-durable';

export const DEFAULT_APPROVAL_SLEEP_MS = 24 * 60 * 60 * 1000;

const DEFAULT_SENSITIVE_KEY_MATCHER = (lowerKey) => (
  lowerKey.includes('apikey')
  || lowerKey.includes('api_key')
  || lowerKey.includes('secret')
  || lowerKey.includes('password')
  || lowerKey.includes('passwd')
  || lowerKey.includes('credential')
  || lowerKey.includes('private_key')
  || lowerKey.includes('cookie')
  || lowerKey.includes('authorization')
  || lowerKey.includes('token')
  || lowerKey === 'customheaders'
  || lowerKey === 'headers'
  || lowerKey === 'key'
  || lowerKey.endsWith('key')
);

export function redactSensitiveToolArgs(args, depth = 0, {
  sensitiveKeyMatcher = DEFAULT_SENSITIVE_KEY_MATCHER,
} = {}) {
  if (!args || typeof args !== 'object' || depth > 4) return args;
  if (Array.isArray(args)) {
    return args.map((item) => redactSensitiveToolArgs(item, depth + 1, { sensitiveKeyMatcher }));
  }
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    const lower = k.trim().toLowerCase();
    if (sensitiveKeyMatcher(lower)) {
      out[k] = '[redacted]';
    } else if (v && typeof v === 'object') {
      out[k] = redactSensitiveToolArgs(v, depth + 1, { sensitiveKeyMatcher });
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function createTerminateTask(name = 'pi-creative-media.tool_gate_terminate') {
  return defineTask({
    name,
    version: 1,
    initial: (input) => ({ phase: 'decide', terminate: Boolean(input?.terminate) }),
    phases: {
      decide: async (task, runtime, context) => {
        const result = task.state.checkpoint.terminate ? { terminate: true } : {};
        await runtime.commit(() => ({
          status: 'terminal',
          outcome: { status: 'completed', result },
        }), context);
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(() => ({
        status: 'terminal',
        outcome: { status: 'aborted' },
      }), context);
    },
  });
}

async function publishSlotDetails(runtime, slotKey, approvalMeta, context) {
  if (!slotKey || typeof runtime?.commit !== 'function') return;
  try {
    await runtime.commit(async (tx) => {
      const live = await tx.doc(LiveDoc, runtime.conversationId);
      const allSlots = [...(live?.tools || []), ...(live?.nestedTools || [])];
      const slot = allSlots.find((item) => item?.taskId === runtime.taskId);
      if (slot) {
        slot.details = {
          ...(slot.details && typeof slot.details === 'object' ? slot.details : {}),
          [slotKey]: approvalMeta,
        };
      }
      return undefined;
    }, context);
  } catch {
    // Non-fatal: external authority state remains authoritative for recovery.
  }
}

async function clearSlotDetails(runtime, slotKey, context) {
  if (!slotKey || typeof runtime?.commit !== 'function') return;
  try {
    await runtime.commit(async (tx) => {
      const live = await tx.doc(LiveDoc, runtime.conversationId);
      const allSlots = [...(live?.tools || []), ...(live?.nestedTools || [])];
      const slot = allSlots.find((item) => item?.taskId === runtime.taskId);
      if (slot?.details?.[slotKey]) {
        const nextDetails = { ...slot.details };
        delete nextDetails[slotKey];
        slot.details = nextDetails;
      }
      return undefined;
    }, context);
  } catch {
    // Non-fatal: slot state is overwritten as tool execution progresses.
  }
}

export function createDurableToolGateExtension({
  name = 'pi-creative-media.tool_gate.v1',
  terminateTask = null,
  approvalSignal = null,
  approvalSlotKey = 'pendingApproval',
  approvalSleepMs = DEFAULT_APPROVAL_SLEEP_MS,
  getMemoKey = ({ call }) => `pi-creative-media.approval:${call.id}`,
  onBlock = null,
  checkPreconditions = null,
  shouldGateTool = null,
  runPrecheck = null,
  buildApprovalMeta = ({ precheck, call, runtime }) => ({
    proposalId: String(precheck.proposalId),
    durableTaskId: Number(runtime?.taskId || 0),
    toolCallId: call.id,
    toolName: call.name,
    summary: String(precheck.summary || ''),
    reason: String(precheck.reason || 'approval_required'),
    message: String(precheck.message || ''),
  }),
  shouldTerminateAfterTools = null,
  messages = {},
} = {}) {
  const effectiveTerminateTask = terminateTask || (typeof shouldTerminateAfterTools === 'function' ? createTerminateTask() : null);
  const msg = {
    approvalTimeout: messages.approvalTimeout || 'Approval wait timed out; please confirm again.',
    approvalRejected: messages.approvalRejected || 'Operation was rejected.',
    invalidDecision: messages.invalidDecision || 'Invalid approval decision.',
    precheckUnavailable: messages.precheckUnavailable || 'tool_precheck_unavailable',
    precheckFailed: messages.precheckFailed || 'tool_precheck_failed',
    denied: messages.denied || 'tool_denied',
    gateError: messages.gateError || 'tool_gate_error',
  };

  const hooks = [
    hook(ToolTask, {
      beforeTool: async (call, runtime, context) => {
        // Fail-closed rule: Pi scheduler swallows uncaught hook throws.
        // Wrap all checks and precheck calls in try/catch and explicitly return { block }.
        const blockCall = (reason) => {
          if (typeof onBlock === 'function') {
            try { onBlock(call, reason); } catch { /* ignore observer error */ }
          }
          return { block: reason };
        };
        try {
          if (context?.abortSignal?.aborted) {
            return blockCall('aborted');
          }
          const memoKey = getMemoKey({ call, runtime, context });
          const existingMemo = typeof runtime?.memo === 'function'
            ? await runtime.memo(memoKey, context)
            : undefined;

          if (typeof checkPreconditions === 'function') {
            const pre = await checkPreconditions({ call, runtime, context, existingMemo });
            if (pre?.block) {
              return blockCall(pre.block);
            }
          }

          const gateTarget = typeof shouldGateTool === 'function' ? shouldGateTool(call) : null;
          if (!gateTarget) {
            return undefined;
          }
          if (typeof runPrecheck !== 'function') {
            return blockCall(msg.precheckUnavailable);
          }

          // Re-entered after parking (signal wakeup or crash/restart replay):
          // check the durable approval signal first and never create a duplicate proposal.
          if (existingMemo?.proposalId) {
            const signalState = approvalSignal && typeof runtime?.readSignal === 'function'
              ? await runtime.readSignal(approvalSignal, existingMemo.proposalId, context)
              : undefined;
            if (signalState) {
              if (signalState.expired === true) {
                await clearSlotDetails(runtime, approvalSlotKey, context);
                return { block: msg.approvalTimeout };
              }
              const payload = signalState.value && typeof signalState.value === 'object' ? signalState.value : null;
              if (payload?.decision === 'reject') {
                await clearSlotDetails(runtime, approvalSlotKey, context);
                return { block: payload.reason || msg.approvalRejected };
              }
              if (payload?.decision === 'approve') {
                await clearSlotDetails(runtime, approvalSlotKey, context);
                return undefined;
              }
              await clearSlotDetails(runtime, approvalSlotKey, context);
              return { block: msg.invalidDecision };
            }

            const refreshed = await runPrecheck({ call, gateTarget, runtime, context, existingMemo, isRefresh: true });
            if (refreshed?.decision === 'allow') {
              await clearSlotDetails(runtime, approvalSlotKey, context);
              return undefined;
            }
            if (refreshed?.decision === 'deny') {
              await clearSlotDetails(runtime, approvalSlotKey, context);
              return { block: refreshed.message || refreshed.reason || msg.approvalRejected };
            }
            if (refreshed?.decision === 'approval_required') {
              if (!approvalSignal) return { block: msg.precheckFailed };
              const updatedMeta = {
                ...existingMemo,
                durableTaskId: Number(runtime?.taskId || existingMemo.durableTaskId || 0),
              };
              await publishSlotDetails(runtime, approvalSlotKey, updatedMeta, context);
              return {
                sleep: {
                  signals: [approvalSignal.key(existingMemo.proposalId)],
                  until: runtime.now() + approvalSleepMs,
                },
              };
            }
            return { block: refreshed?.message || refreshed?.reason || msg.precheckFailed };
          }

          const precheck = await runPrecheck({ call, gateTarget, runtime, context, existingMemo: undefined, isRefresh: false });
          if (precheck?.decision === 'allow') {
            return undefined;
          }
          if (precheck?.decision === 'deny') {
            return { block: precheck.message || precheck.reason || msg.denied };
          }
          if (precheck?.decision === 'approval_required' && precheck.proposalId) {
            if (!approvalSignal) return { block: msg.precheckFailed };
            const approvalMeta = buildApprovalMeta({ precheck, call, gateTarget, runtime, context });
            const memoized = typeof runtime?.memo === 'function'
              ? await runtime.memo(memoKey, approvalMeta, context)
              : approvalMeta;
            await publishSlotDetails(runtime, approvalSlotKey, memoized, context);
            return {
              sleep: {
                signals: [approvalSignal.key(memoized.proposalId)],
                until: runtime.now() + approvalSleepMs,
              },
            };
          }
          return { block: precheck?.message || precheck?.reason || msg.precheckFailed };
        } catch (error) {
          return { block: error?.message || error?.reason || msg.gateError };
        }
      },
    }),
  ];

  if (typeof shouldTerminateAfterTools === 'function' && effectiveTerminateTask) {
    hooks.push(hook(GenerationTask, {
      afterTools: async (assistant, results, api, context) => {
        if (await shouldTerminateAfterTools(results, api, context, assistant)) {
          return { tasks: [hookTask(effectiveTerminateTask, { terminate: true })] };
        }
        return undefined;
      },
    }));
  }

  return defineExtension({
    name,
    ...(effectiveTerminateTask ? { tasks: [effectiveTerminateTask] } : {}),
    hooks,
  });
}
