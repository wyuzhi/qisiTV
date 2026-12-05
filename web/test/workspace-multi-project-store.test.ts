import { beforeEach, describe, expect, test } from "bun:test";

import {
    hasTaskCompletionSoundPlayed,
    resetTaskCompletionSoundStateForTests,
    setTaskCompletionSoundEnabled,
    type MinimalAudioContext,
} from "../src/lib/task-completion-sound";
import {
    projectPhaseRank,
    resolveActiveCanvasId,
    sessionPhaseLabel,
    useWorkspaceMultiProjectStore,
} from "../src/stores/use-workspace-multi-project-store";
import { configureApiRuntime } from "../src/services/api/request";

describe("workspace multi-project store & helpers", () => {
    beforeEach(() => {
        useWorkspaceMultiProjectStore.setState({
            sessionsByCanvas: {},
            pendingApprovals: [],
            unreadCompletedIds: [],
            decidingProposalIds: {},
            hostDegraded: false,
            lastActiveCanvasId: "",
            lastSignature: "",
        });
    });

    test("resolveActiveCanvasId handles canvas routes, studio query (including hash router search), and malformed encoding", () => {
        expect(resolveActiveCanvasId("/canvas/proj%201", "")).toBe("proj 1");
        expect(resolveActiveCanvasId("/canvas/%E0%A4%A", "")).toBe("%E0%A4%A");
        expect(resolveActiveCanvasId("/", "?canvasId=canvas-42")).toBe("canvas-42");
        expect(resolveActiveCanvasId("/create", "?canvasId=canvas-99")).toBe("canvas-99");
        expect(resolveActiveCanvasId("/project", "?canvasId=ignored")).toBe("");
    });

    test("projectPhaseRank prioritizes approval > active > unread > idle", () => {
        expect(projectPhaseRank("approval", false)).toBe(0);
        expect(projectPhaseRank("running", false)).toBe(1);
        expect(projectPhaseRank("gpu_parked", false)).toBe(1);
        expect(projectPhaseRank("retrying", false)).toBe(1);
        expect(projectPhaseRank("idle", true)).toBe(2);
        expect(projectPhaseRank("idle", false)).toBe(3);
    });

    test("sessionPhaseLabel distinguishes rate-limit retry from generic retry", () => {
        expect(sessionPhaseLabel({
            canvasId: "c1",
            busy: true,
            phase: "retrying",
            lifecycle: { phase: "retry", attempt: 2, reason: "rate_limit_429" },
        })).toBe("限流重试 #2");
        expect(sessionPhaseLabel({
            canvasId: "c1",
            busy: true,
            phase: "retrying",
            lifecycle: { phase: "retry", attempt: 1, reason: "timeout" },
        })).toBe("自动重试 #1");
        expect(sessionPhaseLabel({
            canvasId: "c1",
            busy: true,
            phase: "gpu_parked",
            parkedCount: 3,
        })).toBe("等待生成 · 3 个任务");
    });

    test("refreshSummary tracks unread completion, preserves sessions when hostReachable=false, confirms settled turns before chiming, and surfaces signaled=false", async () => {
        let summaryMode: "busy" | "busy-followup" | "degraded" | "idle" = "busy";
        let signaledResponse = false;
        const historyTurnsByCanvas: Record<string, Array<{ turnId: string; cancelled?: boolean; error?: string | null }>> = {
            "c-bg": [{ turnId: "turn-bg-1", cancelled: false, error: null }],
            "c-bg-fail": [{ turnId: "turn-bg-fail", cancelled: false, error: "model_failed" }],
            "c-bg-cancel": [{ turnId: "turn-bg-cancel", cancelled: true, error: null }],
            "c-bg-crash": [],
            "c-bg-reject": [{ turnId: "turn-bg-reject", cancelled: false, error: null }],
        };

        const server = Bun.serve({
            port: 0,
            async fetch(req) {
                const url = new URL(req.url);
                const { pathname } = url;
                if (pathname === "/api/assistant/ui-session") {
                    return Response.json({
                        code: 0,
                        data: { token: "test-ui-token", expiresAt: new Date(Date.now() + 600_000).toISOString() },
                    });
                }
                if (pathname === "/api/assistant/history") {
                    const canvasId = url.searchParams.get("canvasId") || "";
                    return Response.json({
                        code: 0,
                        data: {
                            sessionId: `durable:${canvasId}`,
                            turns: (historyTurnsByCanvas[canvasId] || []).map((t) => ({
                                turnId: t.turnId,
                                message: "test",
                                reply: t.error ? "" : "done",
                                toolCalls: [],
                                change: null,
                                proposals: [],
                                error: t.error ?? null,
                                cancelled: Boolean(t.cancelled),
                                createdAt: new Date().toISOString(),
                            })),
                        },
                    });
                }
                if (pathname === "/api/assistant/active-summary") {
                    if (summaryMode === "busy") {
                        return Response.json({
                            code: 0,
                            data: {
                                hostReachable: true,
                                sessions: [
                                    { canvasId: "c-bg", turnId: "turn-bg-1", busy: true, phase: "running" },
                                    { canvasId: "c-active", turnId: "turn-active-1", busy: true, phase: "running" },
                                ],
                                pendingApprovals: [
                                    { proposalId: "ap-1", canvasId: "c-bg", turnId: "turn-bg-1", toolName: "canvas_generation_submit", summary: "生成镜头" },
                                ],
                            },
                        });
                    }
                    if (summaryMode === "busy-followup") {
                        return Response.json({
                            code: 0,
                            data: {
                                hostReachable: true,
                                sessions: [
                                    { canvasId: "c-bg", turnId: "turn-bg-2", busy: true, phase: "running" },
                                ],
                                pendingApprovals: [],
                            },
                        });
                    }
                    if (summaryMode === "degraded") {
                        return Response.json({
                            code: 0,
                            data: {
                                hostReachable: false,
                                sessions: [],
                                pendingApprovals: [],
                            },
                        });
                    }
                    return Response.json({
                        code: 0,
                        data: {
                            hostReachable: true,
                            sessions: [],
                            pendingApprovals: [],
                        },
                    });
                }
                if (pathname.startsWith("/api/assistant/approvals/") && pathname.endsWith("/decide") && req.method === "POST") {
                    const proposalId = pathname.split("/")[4] || "ap-1";
                    return Response.json({
                        code: 0,
                        data: { approval: { proposalId }, signaled: signaledResponse },
                    });
                }
                return Response.json({ code: 0, data: {} });
            },
        });

        try {
            configureApiRuntime(`${server.url}api`, "test-owner-token");
            const store = useWorkspaceMultiProjectStore.getState();

            // 1. Initial busy poll
            await store.refreshSummary({ activeCanvasId: "c-active" });
            expect(Object.keys(useWorkspaceMultiProjectStore.getState().sessionsByCanvas).sort()).toEqual(["c-active", "c-bg"]);
            expect(useWorkspaceMultiProjectStore.getState().hostDegraded).toBe(false);

            // 2. Host transiently unreachable -> MUST NOT wipe existing running sessions
            summaryMode = "degraded";
            await store.refreshSummary({ activeCanvasId: "c-active" });
            expect(useWorkspaceMultiProjectStore.getState().hostDegraded).toBe(true);
            expect(Object.keys(useWorkspaceMultiProjectStore.getState().sessionsByCanvas).sort()).toEqual(["c-active", "c-bg"]);

            // 3. Decide approval when host failed to wake -> returns ok=true, signaled=false
            signaledResponse = false;
            summaryMode = "idle";
            const outcome = await store.decideApprovalInPlace("ap-1", "approve");
            expect(outcome).toEqual({ ok: true, signaled: false });

            // 4. Busy -> idle transition marks background project unread, NOT active visible project,
            // and plays the assistant completion sound once (deduplicated by turnId) when enabled.
            const originalWindow = (globalThis as Record<string, unknown>).window;
            let playedOscillators = 0;
            const memoryStore = new Map<string, string>();
            class StubAudioContext implements MinimalAudioContext {
                currentTime = 0;
                state = "running";
                destination = {};
                createOscillator() {
                    playedOscillators += 1;
                    return { type: "sine" as OscillatorType, frequency: { value: 440 }, connect() {}, start() {}, stop() {} };
                }
                createGain() {
                    return { gain: { value: 0 }, connect() {} };
                }
            }
            Object.assign(globalThis, {
                window: {
                    localStorage: {
                        getItem: (k: string) => memoryStore.get(k) ?? null,
                        setItem: (k: string, v: string) => { memoryStore.set(k, String(v)); },
                        removeItem: (k: string) => { memoryStore.delete(k); },
                    },
                    sessionStorage: {
                        getItem: () => null,
                        setItem: () => {},
                        removeItem: () => {},
                    },
                    AudioContext: StubAudioContext,
                },
            });
            try {
                resetTaskCompletionSoundStateForTests();
                setTaskCompletionSoundEnabled(true);
                useWorkspaceMultiProjectStore.setState({
                    sessionsByCanvas: {
                        "c-bg": { canvasId: "c-bg", turnId: "turn-bg-1", busy: true, phase: "running" },
                        "c-bg-fail": { canvasId: "c-bg-fail", turnId: "turn-bg-fail", busy: true, phase: "running" },
                        "c-bg-cancel": { canvasId: "c-bg-cancel", turnId: "turn-bg-cancel", busy: true, phase: "running" },
                        "c-bg-crash": { canvasId: "c-bg-crash", turnId: "turn-bg-crash", busy: true, phase: "running" },
                        "c-active": { canvasId: "c-active", turnId: "turn-active-1", busy: true, phase: "running" },
                    },
                    unreadCompletedIds: [],
                    lastActiveCanvasId: "c-active",
                    lastSignature: "reset",
                });
                summaryMode = "idle";
                await store.refreshSummary({ activeCanvasId: "c-active" });
                expect(useWorkspaceMultiProjectStore.getState().unreadCompletedIds.sort()).toEqual(["c-bg", "c-bg-cancel", "c-bg-crash", "c-bg-fail"]);
                // Only genuinely settled non-error non-cancelled background turn chimes.
                expect(playedOscillators).toBeGreaterThan(0);
                expect(hasTaskCompletionSoundPlayed("assistant-turn:turn-bg-1")).toBe(true);
                expect(hasTaskCompletionSoundPlayed("assistant-turn:turn-bg-fail")).toBe(false);
                expect(hasTaskCompletionSoundPlayed("assistant-turn:turn-bg-cancel")).toBe(false);
                expect(hasTaskCompletionSoundPlayed("assistant-turn:turn-bg-crash")).toBe(false);
                expect(hasTaskCompletionSoundPlayed("assistant-turn:turn-active-1")).toBe(false);

                // 5. Rejecting an approval in place must NOT chime for that turn and must preserve lastActiveCanvasId.
                playedOscillators = 0;
                resetTaskCompletionSoundStateForTests();
                useWorkspaceMultiProjectStore.setState({
                    sessionsByCanvas: {
                        "c-bg-reject": { canvasId: "c-bg-reject", turnId: "turn-bg-reject", busy: true, phase: "approval" },
                        "c-active": { canvasId: "c-active", turnId: "turn-active-2", busy: true, phase: "running" },
                    },
                    pendingApprovals: [
                        { proposalId: "ap-reject", canvasId: "c-bg-reject", turnId: "turn-bg-reject", toolName: "canvas_generation_submit", summary: "生成" },
                    ],
                    unreadCompletedIds: [],
                    lastActiveCanvasId: "c-active",
                    lastSignature: "reset-reject",
                });
                summaryMode = "idle";
                await store.decideApprovalInPlace("ap-reject", "reject");
                expect(playedOscillators).toBe(0);
                expect(hasTaskCompletionSoundPlayed("assistant-turn:turn-bg-reject")).toBe(false);
                expect(useWorkspaceMultiProjectStore.getState().unreadCompletedIds).not.toContain("c-active");

                // 6. Follow-up turn on same canvas with same phase updates stored turnId via signature so turn-bg-2 chimes.
                playedOscillators = 0;
                resetTaskCompletionSoundStateForTests();
                historyTurnsByCanvas["c-bg"] = [
                    { turnId: "turn-bg-1", cancelled: false, error: null },
                    { turnId: "turn-bg-2", cancelled: false, error: null },
                ];
                summaryMode = "busy";
                await store.refreshSummary({ activeCanvasId: "c-active" });
                expect(useWorkspaceMultiProjectStore.getState().sessionsByCanvas["c-bg"]?.turnId).toBe("turn-bg-1");
                summaryMode = "busy-followup";
                await store.refreshSummary({ activeCanvasId: "c-active" });
                expect(useWorkspaceMultiProjectStore.getState().sessionsByCanvas["c-bg"]?.turnId).toBe("turn-bg-2");
                summaryMode = "idle";
                await store.refreshSummary({ activeCanvasId: "c-active" });
                expect(playedOscillators).toBeGreaterThan(0);
                expect(hasTaskCompletionSoundPlayed("assistant-turn:turn-bg-2")).toBe(true);
            } finally {
                resetTaskCompletionSoundStateForTests();
                if (originalWindow === undefined) {
                    delete (globalThis as Record<string, unknown>).window;
                } else {
                    (globalThis as Record<string, unknown>).window = originalWindow;
                }
            }
        } finally {
            configureApiRuntime("/api", "");
            server.stop(true);
        }
    });
});
