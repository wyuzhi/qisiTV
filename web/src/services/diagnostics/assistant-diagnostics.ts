import type { AssistantTurn } from "@/services/api/agent-assistant";
import { supportDiagnosticIdentity, type SupportDiagnosticContext } from "@/lib/support-diagnostics";
import { recordDiagnosticEvent } from "./client-diagnostics";

const SAFE_RAW_STOP_REASONS = new Set(["stop", "length", "toolUse", "error", "aborted", "content_filter"]);
const SAFE_REASON_CODE = /^[a-z][a-z0-9_-]{0,95}$/;
const SAFE_TOOL_NAME = /^[A-Za-z0-9._:-]{1,96}$/;
const SENSITIVE_DIAGNOSTIC_MARKER = /(?:^(?:sk-|sk_|eyJ)|bearer|password|secret|token)/i;

function isSafeDiagnosticToken(value: unknown, pattern: RegExp): value is string {
    return typeof value === "string" && pattern.test(value) && !SENSITIVE_DIAGNOSTIC_MARKER.test(value);
}

/**
 * 合并后端历史回合与本会话内存回合时，保留流式结束时记录的客户端 Trace ID，
 * 避免 `loadHistory()` 紧跟 `onTurnEnd` 刷新后把刚记录的 Trace ID 覆盖丢失。
 */
export function mergeAssistantHistoryTurns(
    historyTurns: AssistantTurn[],
    existingTurns: AssistantTurn[],
    sameSession: boolean,
): AssistantTurn[] {
    const known = new Set(historyTurns.map(turn => turn.turnId));
    const existingTraceIds = new Map<string, string>();
    for (const turn of existingTurns) {
        if (turn.traceId) existingTraceIds.set(turn.turnId, turn.traceId);
    }
    const mergedHistory = historyTurns.map(turn =>
        !turn.traceId && existingTraceIds.has(turn.turnId)
            ? { ...turn, traceId: existingTraceIds.get(turn.turnId) }
            : turn,
    );
    const recent = sameSession ? existingTurns.filter(turn => !known.has(turn.turnId)) : [];
    return [...mergedHistory, ...recent];
}

export function recordAssistantInterruption(turn: AssistantTurn, context: SupportDiagnosticContext) {
    if (turn.errorReason !== "turn_interrupted") return;
    recordDiagnosticEvent({ ...context, assistantTurnId: turn.turnId, category: "task", level: "warning", code: "turn_interrupted", reason: "turn_interrupted", message: "助手历史确认这轮执行已中断，等待用户继续处理" });
}

function summarizeFailedTools(turn: AssistantTurn): string {
    const counts = new Map<string, number>();
    for (const call of turn.toolCalls || []) {
        if (!call.isError || !isSafeDiagnosticToken(call.tool, SAFE_TOOL_NAME)) continue;
        counts.set(call.tool, (counts.get(call.tool) || 0) + 1);
    }
    if (counts.size === 0) return "";
    return Array.from(counts.entries())
        .slice(0, 5)
        .map(([name, count]) => (count > 1 ? `${name}(×${count})` : name))
        .join("、");
}

/** Model text, tool arguments and raw errors never become copied support evidence. */
export function formatAssistantDiagnostics(turn: AssistantTurn, context: SupportDiagnosticContext) {
    const rawStopReason = typeof turn.rawStopReason === "string" && SAFE_RAW_STOP_REASONS.has(turn.rawStopReason) ? turn.rawStopReason : "未记录";
    const failedToolCount = turn.toolCalls?.filter(call => call.isError).length || 0;
    const failedTools = summarizeFailedTools(turn);
    const statusText = turn.cancelled ? "已停止" : !turn.error && failedToolCount > 0 ? "已完成（含工具失败）" : "未完成";
    const reasonCode = isSafeDiagnosticToken(turn.errorReason, SAFE_REASON_CODE)
        ? turn.errorReason
        : turn.cancelled && !turn.error
            ? "user_cancelled"
            : "未记录";
    return [
        "排查信息版本：3",
        ...supportDiagnosticIdentity({ ...context, traceId: context.traceId || turn.traceId, assistantTurnId: turn.turnId }, { kind: "assistant", appVersion: import.meta.env.VITE_APP_VERSION, buildCommit: import.meta.env.VITE_BUILD_COMMIT }),
        `助手状态：${statusText}`,
        `原因代码：${reasonCode}`,
        `终止原因：${rawStopReason}`,
        `轮次创建时间：${Number.isFinite(Date.parse(turn.createdAt)) ? new Date(turn.createdAt).toISOString() : "未记录"}`,
        `工具调用数：${turn.toolCalls?.length || 0}；失败数：${failedToolCount}`,
        ...(failedTools ? [`失败工具：${failedTools}`] : []),
        "请先核对已有改动和生成结果，再继续处理，避免重复生成。",
    ].join("\n");
}
