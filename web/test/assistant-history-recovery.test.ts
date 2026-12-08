import { expect, test } from "bun:test";
import { ADMITTED_NOT_FOUND_GRACE_MS, findRecoveredAssistantTurn, resolveHistoryRecovery } from "../src/pages/canvas/canvas-assistant-recovery";
import type { AssistantHistory, AssistantTurn } from "../src/services/api/agent-assistant";

const turn = (id: string, requestId?: string): AssistantTurn => ({ turnId: id, ...(requestId ? { requestId } : {}), userText: "创建一次", selectedNodeIds: ["a"], reply: "完成", toolCalls: [], change: null, proposals: [], error: null, cancelled: false, createdAt: "2026-09-30" });
const pending = { sessionId: "s1", knownTurnIds: ["old"], text: "创建一次", selectedNodeIds: ["a"] };
const history = (turns: AssistantTurn[], sessionId = "s1", extra: Partial<AssistantHistory> = {}): AssistantHistory => ({ sessionId, turns, ...extra });

test("lost turn_end settles from one new durable receipt, not an old identical message", () => {
    expect(findRecoveredAssistantTurn(pending, history([turn("old")]))).toBeUndefined();
    expect(findRecoveredAssistantTurn(pending, history([turn("old"), turn("new")]))?.turnId).toBe("new");
});
test("another session, different selection, and ambiguous new turns cannot hide uncertainty", () => {
    expect(findRecoveredAssistantTurn(pending, history([turn("new")], "s2"))).toBeUndefined();
    expect(findRecoveredAssistantTurn(pending, history([{ ...turn("new"), selectedNodeIds: ["b"] }]))).toBeUndefined();
    expect(findRecoveredAssistantTurn(pending, history([turn("new"), turn("other")]))).toBeUndefined();
    expect(findRecoveredAssistantTurn({ ...pending, sessionId: null }, history([turn("new")]))).toBeUndefined();
});
test("a recovered failed receipt retains its business failure", () => {
    const failed = { ...turn("new"), error: "部分完成" };
    expect(findRecoveredAssistantTurn(pending, history([failed]))?.error).toBe("部分完成");
});
test("authoritative requestId and requestStatus resolve settled, active, and not_admitted without guesswork", () => {
    const pendingWithReq = { ...pending, requestId: "req-42", turnId: "t-42", admitted: false };
    expect(resolveHistoryRecovery(pendingWithReq, history([turn("other", "req-1"), turn("t-42", "req-42")]))).toEqual({
        kind: "settled",
        turn: turn("t-42", "req-42"),
    });
    expect(resolveHistoryRecovery(pendingWithReq, history([turn("old")], "s1", {
        active: { turnId: "t-42", requestId: "req-42", userText: "创建一次", selectedNodeIds: ["a"], status: "running" },
        requestStatus: "running",
    }))).toEqual({ kind: "active" });
    expect(resolveHistoryRecovery(pendingWithReq, history([turn("old")], "s1", {
        active: null,
        requestStatus: "not_found",
    }))).toEqual({ kind: "not_admitted" });
    expect(resolveHistoryRecovery(pendingWithReq, history([turn("old")], "s1", {
        active: null,
        requestStatus: "unknown",
    }))).toEqual({ kind: "pending" });
    expect(resolveHistoryRecovery(pendingWithReq, history([turn("old")], "s2", {
        active: null,
        requestStatus: "not_found",
    }))).toEqual({ kind: "pending" });
    expect(resolveHistoryRecovery({ ...pendingWithReq, admitted: true }, history([turn("old")], "s1", {
        active: null,
        requestStatus: "not_found",
    }))).toEqual({ kind: "pending" });
    // Legacy JSONL -> Durable handoff: requestId matches the settled turn even though sessionId transitioned to durable:*.
    expect(resolveHistoryRecovery(
        { sessionId: "legacy-jsonl-1", knownTurnIds: ["old"], text: "创建一次", selectedNodeIds: ["a"], requestId: "req-handoff", admitted: false },
        history([turn("old"), turn("t-handoff", "req-handoff")], "durable:handoff-1", { active: null, requestStatus: "settled" }),
    )).toEqual({
        kind: "settled",
        turn: turn("t-handoff", "req-handoff"),
    });
    expect(resolveHistoryRecovery(pendingWithReq, history([turn("old")], "s1", {
        active: null,
    }))).toEqual({ kind: "pending" });
});

test("admitted recovery releases as abandoned after bounded grace window for both not_found and unmatched settled", () => {
    const admittedPending = {
        ...pending,
        requestId: "req-stuck",
        turnId: "t-stuck",
        admitted: true,
        notFoundSince: 1_000,
    };
    const missingHistory = history([turn("old")], "s1", {
        active: null,
        requestStatus: "not_found",
    });
    const unmatchedSettledHistory = history([turn("old")], "s1", {
        active: null,
        requestStatus: "settled",
    });

    // Within grace window: keep pending so durable flush can catch up.
    expect(resolveHistoryRecovery(admittedPending, missingHistory, 1_000 + ADMITTED_NOT_FOUND_GRACE_MS - 1)).toEqual({
        kind: "pending",
    });
    expect(resolveHistoryRecovery(admittedPending, unmatchedSettledHistory, 1_000 + ADMITTED_NOT_FOUND_GRACE_MS - 1)).toEqual({
        kind: "pending",
    });
    // Past grace window with still no active turn and no matching turn: release as abandoned
    // (never misreporting admitted turns as not_admitted / "未改动画布").
    expect(resolveHistoryRecovery(admittedPending, missingHistory, 1_000 + ADMITTED_NOT_FOUND_GRACE_MS)).toEqual({
        kind: "abandoned",
    });
    expect(resolveHistoryRecovery(admittedPending, unmatchedSettledHistory, 1_000 + ADMITTED_NOT_FOUND_GRACE_MS)).toEqual({
        kind: "abandoned",
    });
    // If another session was returned, never mis-release based on mismatched session.
    expect(resolveHistoryRecovery(admittedPending, history([turn("old")], "s2", {
        active: null,
        requestStatus: "not_found",
    }), 1_000 + ADMITTED_NOT_FOUND_GRACE_MS + 60_000)).toEqual({
        kind: "pending",
    });
});
