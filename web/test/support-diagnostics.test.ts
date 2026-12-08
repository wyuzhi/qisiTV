import { expect, test } from "bun:test";
import { explainGenerationError, formatGenerationDiagnostics } from "@/lib/generation-error";
import { formatAssistantDiagnostics, mergeAssistantHistoryTurns, recordAssistantInterruption } from "@/services/diagnostics/assistant-diagnostics";
import type { AssistantTurn } from "@/services/api/agent-assistant";
import { getClientDiagnosticEvents, setDiagnosticUserScope } from "@/services/diagnostics/client-diagnostics";

test("generation copy adds real support identities without weakening original-task recovery rules", () => {
    for (const category of ["download_failed", "result_apply_failed", "local_disk_full", "submission_uncertain"] as const) {
        const explanation = explainGenerationError({ code: category, message: category });
        const context = { taskId: "8feebaa8", canvasId: "canvas-1", nodeId: "node-1", clientOperationId: "canvas:operation-1", traceId: "a".repeat(32), createdAt: "2026-10-21T06:00:00Z" };
        const text = formatGenerationDiagnostics(explanation, context);
        expect(text).toContain("排查信息版本：3"); expect(text).toContain("构建提交："); expect(text).toContain("画布 ID：canvas-1");
        expect(text).toContain("Trace ID：" + "a".repeat(32)); expect(text).toContain("任务 ID：8feebaa8");
        expect(explanation.blockManualRetry).toBe(true); expect(explanation.blockAutomaticRetry).toBe(true);
    }
});

test("assistant failure copy has actual session and turn ids, safely identifies missing evidence and omits all model payloads", () => {
    const turn = { turnId: "turn-1", cancelled: true, error: "api_key=canary", errorReason: "assistant_interrupted", rawStopReason: "https://secret.example/private", createdAt: "2026-10-21T06:00:00Z", toolCalls: [{ tool: "canvas_read", args: { prompt: "private prompt" }, isError: true, error: "https://secret.example/private" }], reply: "private reply", userText: "private user prompt" } as AssistantTurn;
    const text = formatAssistantDiagnostics(turn, { canvasId: "canvas-1", assistantSessionId: "durable:session-1" });
    expect(text).toContain("助手会话 ID：durable:session-1"); expect(text).toContain("助手轮次 ID：turn-1");
    expect(text).toContain("终止原因：未记录");
    expect(text).toContain("关联证据未记录：Trace ID"); expect(text).toContain("失败数：1");
    expect(text).not.toMatch(/canary|secret\.example|private prompt|private reply|private user/);

    const validStop = { ...turn, cancelled: false, errorReason: "partial_output_stream_interrupted", rawStopReason: "aborted" } as AssistantTurn;
    const validText = formatAssistantDiagnostics(validStop, { canvasId: "canvas-1", assistantSessionId: "durable:session-1" });
    expect(validText).toContain("原因代码：partial_output_stream_interrupted");
    expect(validText).toContain("终止原因：aborted");
    expect(validText).toContain("失败工具：canvas_read");

    const manualStop = {
        turnId: "turn-2",
        traceId: "b".repeat(32),
        cancelled: true,
        error: null,
        errorReason: null,
        createdAt: "2026-10-21T06:00:00Z",
        toolCalls: [
            { tool: "canvas_nodes_create", isError: true },
            { tool: "canvas_nodes_create", isError: true },
            { tool: "https://unsafe.example/tool", isError: true },
        ],
    } as AssistantTurn;
    const stopText = formatAssistantDiagnostics(manualStop, { canvasId: "canvas-1", assistantSessionId: "durable:session-1" });
    expect(stopText).toContain(`Trace ID：${"b".repeat(32)}`);
    expect(stopText).not.toContain("关联证据未记录");
    expect(stopText).toContain("原因代码：user_cancelled");
    expect(stopText).toContain("失败工具：canvas_nodes_create(×2)");
    expect(stopText).not.toContain("unsafe.example");

    const sensitiveLeak = {
        ...manualStop,
        cancelled: false,
        errorReason: "sk-secret-key",
        toolCalls: [{ tool: "secret_token_tool", isError: true }],
    } as AssistantTurn;
    const safeText = formatAssistantDiagnostics(sensitiveLeak, { canvasId: "canvas-1", assistantSessionId: "durable:session-1" });
    expect(safeText).toContain("原因代码：未记录");
    expect(safeText).not.toMatch(/sk-secret-key|secret_token_tool/);

    const merged = mergeAssistantHistoryTurns(
        [{ ...manualStop, traceId: undefined }],
        [{ ...manualStop, traceId: "d".repeat(32) }],
        true,
    );
    expect(merged[0]?.traceId).toBe("d".repeat(32));
});

test("history records an interruption only when the server positively supplies turn_interrupted", () => {
    setDiagnosticUserScope("history-interrupted-evidence");
    const context = { canvasId: "canvas-history", assistantSessionId: "durable:session-history" };
    recordAssistantInterruption({ turnId: "ordinary", errorReason: null } as AssistantTurn, context);
    expect(getClientDiagnosticEvents()).toEqual([]);
    recordAssistantInterruption({ turnId: "interrupted", errorReason: "turn_interrupted", error: "api_key=never-export", reply: "private response" } as AssistantTurn, context);
    expect(getClientDiagnosticEvents()[0]).toMatchObject({ ...context, assistantTurnId: "interrupted", code: "turn_interrupted", reason: "turn_interrupted" });
    expect(JSON.stringify(getClientDiagnosticEvents())).not.toMatch(/never-export|private response/);
});
