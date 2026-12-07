import { beforeEach, describe, expect, test } from "bun:test";

import {
    hasTaskCompletionSoundPlayed,
    resetTaskCompletionSoundStateForTests,
    setTaskCompletionSoundEnabled,
    type MinimalAudioContext,
} from "../src/lib/task-completion-sound";
import {
    summarizeApprovalsBatch,
} from "../src/components/layout/workspace-approval-triage";
import {
    canShowCanvasSidebar,
    publishCanvasSidebarOpen,
    readCanvasSidebarOpen,
    WORKSPACE_CANVAS_SIDEBAR_STORAGE_KEY,
    writeCanvasSidebarOpen,
} from "../src/components/layout/workspace-sidebar-state";
import {
    buildProjectMemberCanvasMap,
    countWorkspaceLiveProjects,
    projectPhaseRank,
    resolveActiveCanvasId,
    sessionPhaseLabel,
    summarizeWorkspaceProjectActivity,
    useWorkspaceMultiProjectStore,
} from "../src/stores/use-workspace-multi-project-store";
import { configureApiRuntime } from "../src/services/api/request";

describe("workspace multi-project store & helpers", () => {
    beforeEach(() => {
        useWorkspaceMultiProjectStore.setState({
            sessionsByCanvas: {},
            activeTasksByCanvas: {},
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

    test("projectPhaseRank prioritizes approval > active/generating > unread > idle", () => {
        expect(projectPhaseRank("approval", false)).toBe(0);
        expect(projectPhaseRank("running", false)).toBe(1);
        expect(projectPhaseRank("gpu_parked", false)).toBe(1);
        expect(projectPhaseRank("retrying", false)).toBe(1);
        expect(projectPhaseRank("generating", false)).toBe(1);
        expect(projectPhaseRank("unread", false)).toBe(2);
        expect(projectPhaseRank("idle", true)).toBe(2);
        expect(projectPhaseRank("idle", false)).toBe(3);
    });

    test("summarizeWorkspaceProjectActivity & countWorkspaceLiveProjects aggregate assistant sessions, GPU tasks, and child canvases", () => {
        const canvases = [
            { id: "proj-a", workspaceProjectId: "proj-a" },
            { id: "proj-a-child", workspaceProjectId: "proj-a" },
            { id: "proj-b", workspaceProjectId: "proj-b" },
            { id: "proj-c", workspaceProjectId: "proj-c" },
            { id: "proj-d", workspaceProjectId: "proj-d" },
        ];
        const memberMap = buildProjectMemberCanvasMap(canvases);
        const sessionsByCanvas = {
            "proj-a": { canvasId: "proj-a", busy: true, phase: "running" as const },
            "proj-c": { canvasId: "proj-c", busy: true, phase: "approval" as const, pendingApprovalCount: 2 },
        };
        const activeTasksByCanvas = {
            "proj-a-child": { canvasId: "proj-a-child", runningCount: 2, queuedCount: 0, totalCount: 2 },
            "proj-b": { canvasId: "proj-b", runningCount: 1, queuedCount: 2, totalCount: 3 },
        };
        const unreadSet = new Set(["proj-d"]);

        const actA = summarizeWorkspaceProjectActivity({
            projectId: "proj-a",
            memberCanvasIds: memberMap.get("proj-a"),
            sessionsByCanvas,
            activeTasksByCanvas,
            unreadSet,
        });
        expect(actA.phase).toBe("running");
        expect(actA.isLive).toBe(true);
        expect(actA.subtitle).toBe("思考中 · 2 个生成中");
        expect(actA.activeTaskCount).toBe(2);

        const actB = summarizeWorkspaceProjectActivity({
            projectId: "proj-b",
            memberCanvasIds: memberMap.get("proj-b"),
            sessionsByCanvas,
            activeTasksByCanvas,
            unreadSet,
        });
        expect(actB.phase).toBe("generating");
        expect(actB.isLive).toBe(true);
        expect(actB.subtitle).toBe("生成中 · 3 个任务");

        const actC = summarizeWorkspaceProjectActivity({
            projectId: "proj-c",
            memberCanvasIds: memberMap.get("proj-c"),
            sessionsByCanvas,
            activeTasksByCanvas,
            unreadSet,
        });
        expect(actC.phase).toBe("approval");
        expect(actC.hasApproval).toBe(true);
        expect(actC.subtitle).toBe("2 项待确认");

        const actD = summarizeWorkspaceProjectActivity({
            projectId: "proj-d",
            memberCanvasIds: memberMap.get("proj-d"),
            sessionsByCanvas,
            activeTasksByCanvas,
            unreadSet,
        });
        expect(actD.phase).toBe("unread");
        expect(actD.isLive).toBe(false);
        expect(actD.subtitle).toBe("刚完成");

        expect(countWorkspaceLiveProjects({ canvases, sessionsByCanvas, activeTasksByCanvas })).toBe(3);

        const queuedOnly = summarizeWorkspaceProjectActivity({
            projectId: "proj-a",
            memberCanvasIds: memberMap.get("proj-a"),
            sessionsByCanvas: {},
            activeTasksByCanvas: {
                "proj-a-child": { canvasId: "proj-a-child", runningCount: 0, queuedCount: 2, totalCount: 2 },
            },
            unreadSet: new Set(),
        });
        expect(queuedOnly.phase).toBe("generating");
        expect(queuedOnly.subtitle).toBe("排队生成 · 2 个任务");
        expect(queuedOnly.targetCanvasId).toBe("proj-a-child");
    });

    test("canvas sidebar open preference defaults to false, persists cleanly, and guards readonly/libtv/embedded routes", () => {
        const mem = new Map<string, string>();
        const storage = {
            getItem: (k: string) => mem.get(k) ?? null,
            setItem: (k: string, v: string) => { mem.set(k, v); },
        };
        expect(readCanvasSidebarOpen(storage)).toBe(false);
        writeCanvasSidebarOpen(true, storage);
        expect(mem.get(WORKSPACE_CANVAS_SIDEBAR_STORAGE_KEY)).toBe("1");
        expect(readCanvasSidebarOpen(storage)).toBe(true);
        writeCanvasSidebarOpen(false, storage);
        expect(readCanvasSidebarOpen(storage)).toBe(false);

        // Memory fallback works when window/localStorage is unavailable.
        publishCanvasSidebarOpen(true);
        expect(readCanvasSidebarOpen()).toBe(true);
        publishCanvasSidebarOpen(false);
        expect(readCanvasSidebarOpen()).toBe(false);

        // Route eligibility rules
        expect(canShowCanvasSidebar("/canvas/proj-1", "", { embedded: false })).toBe(true);
        expect(canShowCanvasSidebar("/canvas/proj-1", "?readonly=1", { embedded: false })).toBe(false);
        expect(canShowCanvasSidebar("/canvas/proj-1", "?mode=readonly", { embedded: false })).toBe(false);
        expect(canShowCanvasSidebar("/canvas/proj-1", "?libtvChrome=1", { embedded: false })).toBe(false);
        expect(canShowCanvasSidebar("/canvas/proj-1", "?fixture=libtv-readonly-dense", { embedded: false })).toBe(false);
        expect(canShowCanvasSidebar("/canvas/proj-1", "", { embedded: true })).toBe(false);
        expect(canShowCanvasSidebar("/project", "", { embedded: false })).toBe(false);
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

    test("summarizeApprovalsBatch preserves unquoted counts in both compactCost and costSummary", () => {
        expect(summarizeApprovalsBatch([
            { proposalId: "a1", toolName: "t", estimatedCny: 6.4 },
            { proposalId: "a2", toolName: "t", unquotedCount: 2 },
        ])).toEqual({
            count: 2,
            totalQuotedCny: 6.4,
            totalUnquotedCount: 2,
            compactCost: "¥6.40+",
            costSummary: "约 ¥6.40 + 2 项无报价",
        });
        expect(summarizeApprovalsBatch([
            { proposalId: "a3", toolName: "t", unquotedCount: 3 },
        ])).toEqual({
            count: 1,
            totalQuotedCny: 0,
            totalUnquotedCount: 3,
            compactCost: "3 项无报价",
            costSummary: "3 项无报价",
        });
    });

    test("refreshSummary tracks unread completion, preserves sessions when hostReachable=false, confirms settled turns before chiming, and surfaces signaled=false", async () => {
        let summaryMode: "busy" | "busy-followup" | "degraded" | "idle" = "busy";
        let signaledResponse = false;
        const failDecideProposalIds = new Set<string>();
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
                                activeTasks: [
                                    { canvasId: "c-gen", runningCount: 2, queuedCount: 1, totalCount: 3 },
                                ],
                            },
                        });
                    }
                    return Response.json({
                        code: 0,
                        data: {
                            hostReachable: true,
                            sessions: [],
                            pendingApprovals: [],
                            activeTasks: [],
                        },
                    });
                }
                if (pathname.startsWith("/api/assistant/approvals/") && pathname.endsWith("/decide") && req.method === "POST") {
                    const proposalId = pathname.split("/")[4] || "ap-1";
                    if (failDecideProposalIds.has(proposalId)) {
                        return Response.json({ code: 500, msg: "boom" }, { status: 500 });
                    }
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

            // 2. Host transiently unreachable -> MUST NOT wipe existing running sessions, while still reading SQLite activeTasks
            summaryMode = "degraded";
            await store.refreshSummary({ activeCanvasId: "c-active" });
            expect(useWorkspaceMultiProjectStore.getState().hostDegraded).toBe(true);
            expect(Object.keys(useWorkspaceMultiProjectStore.getState().sessionsByCanvas).sort()).toEqual(["c-active", "c-bg"]);
            expect(useWorkspaceMultiProjectStore.getState().activeTasksByCanvas["c-gen"]).toEqual({
                canvasId: "c-gen",
                runningCount: 2,
                queuedCount: 1,
                totalCount: 3,
            });

            // 3. Decide approval when host failed to wake -> returns ok=true, signaled=false (also transitions c-gen tasks -> unread)
            signaledResponse = false;
            summaryMode = "idle";
            const outcome = await store.decideApprovalInPlace("ap-1", "approve");
            expect(outcome).toEqual({ ok: true, signaled: false });
            expect(useWorkspaceMultiProjectStore.getState().activeTasksByCanvas).toEqual({});
            expect(useWorkspaceMultiProjectStore.getState().unreadCompletedIds).toContain("c-gen");

            // 3b. Batch decideAllApprovalsInPlace settles all pending approvals at once.
            signaledResponse = true;
            useWorkspaceMultiProjectStore.setState({
                pendingApprovals: [
                    { proposalId: "ap-batch-1", canvasId: "c-bg", turnId: "turn-bg-1", toolName: "canvas_generation_submit", summary: "镜头 1", estimatedCny: 6.4 },
                    { proposalId: "ap-batch-2", canvasId: "c-active", turnId: "turn-active-1", toolName: "canvas_generation_submit", summary: "镜头 2", estimatedCny: 2.4 },
                ],
                lastSignature: "reset-batch",
            });
            const batchOutcome = await store.decideAllApprovalsInPlace("approve");
            expect(batchOutcome).toEqual({ total: 2, succeeded: 2, failed: 0, unsignaled: 0 });
            expect(useWorkspaceMultiProjectStore.getState().pendingApprovals).toEqual([]);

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

                // 5b. Batch reject with partial failure suppresses sound ONLY for succeeded items, not failed items.
                playedOscillators = 0;
                resetTaskCompletionSoundStateForTests();
                historyTurnsByCanvas["c-bg-partial-fail"] = [{ turnId: "turn-bg-partial-fail", cancelled: false, error: null }];
                failDecideProposalIds.add("ap-batch-fail");
                useWorkspaceMultiProjectStore.setState({
                    sessionsByCanvas: {
                        "c-bg-reject": { canvasId: "c-bg-reject", turnId: "turn-bg-reject", busy: true, phase: "approval" },
                        "c-bg-partial-fail": { canvasId: "c-bg-partial-fail", turnId: "turn-bg-partial-fail", busy: true, phase: "approval" },
                    },
                    pendingApprovals: [
                        { proposalId: "ap-batch-ok", canvasId: "c-bg-reject", turnId: "turn-bg-reject", toolName: "canvas_generation_submit", summary: "生成 1" },
                        { proposalId: "ap-batch-fail", canvasId: "c-bg-partial-fail", turnId: "turn-bg-partial-fail", toolName: "canvas_generation_submit", summary: "生成 2" },
                    ],
                    unreadCompletedIds: [],
                    lastActiveCanvasId: "c-active",
                    lastSignature: "reset-batch-partial",
                });
                summaryMode = "idle";
                const partialOutcome = await store.decideAllApprovalsInPlace("reject");
                failDecideProposalIds.clear();
                expect(partialOutcome).toEqual({ total: 2, succeeded: 1, failed: 1, unsignaled: 0 });
                expect(hasTaskCompletionSoundPlayed("assistant-turn:turn-bg-reject")).toBe(false);
                expect(hasTaskCompletionSoundPlayed("assistant-turn:turn-bg-partial-fail")).toBe(true);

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

    test("tracks projectsFingerprint changes and records decidedProposals on approval triage", async () => {
        const { useCanvasStore } = await import("@/stores/canvas/use-canvas-store");
        let fingerprint = "fp-initial";
        let canvasListCalls = 0;
        let backendProjects: Array<{ id: string; title: string; revision: number; updatedAt: string }> = [
            { id: "c-1", title: "初始项目", revision: 1, updatedAt: "2026-12-06T00:00:00Z" },
        ];
        const server = Bun.serve({
            port: 0,
            async fetch(req) {
                const url = new URL(req.url);
                if (url.pathname === "/api/assistant/ui-session") {
                    return Response.json({ code: 0, data: { token: "ui-test-token" } });
                }
                if (url.pathname === "/api/assistant/active-summary") {
                    return Response.json({
                        code: 0,
                        data: {
                            sessions: [],
                            pendingApprovals: [
                                {
                                    proposalId: "gp-order-1",
                                    canvasId: "c-1",
                                    opName: "canvas.generation.order",
                                    kind: "image",
                                    estimatedCny: 0.2,
                                    summary: "生成 1 张图片",
                                },
                            ],
                            activeTasks: [],
                            hostReachable: true,
                            projectsFingerprint: fingerprint,
                        },
                    });
                }
                if (url.pathname === "/api/assistant/approvals/gp-order-1/decide" && req.method === "POST") {
                    return Response.json({
                        code: 0,
                        data: { approval: { proposalId: "gp-order-1", status: "rejected" }, signaled: true },
                    });
                }
                if (url.pathname === "/api/assistant/generation-orders") {
                    return Response.json({
                        code: 0,
                        data: {
                            orders: [
                                { proposalId: "gp-order-submitted", status: "submitted" },
                                { proposalId: "gp-order-dismissed", status: "dismissed" },
                                { proposalId: "gp-order-still-pending", status: "pending" },
                            ],
                        },
                    });
                }
                if (url.pathname === "/api/canvas-projects") {
                    canvasListCalls += 1;
                    return Response.json({ code: 0, data: { projects: backendProjects, hasMore: false } });
                }
                if (url.pathname.startsWith("/api/canvas-projects/")) {
                    const id = decodeURIComponent(url.pathname.slice("/api/canvas-projects/".length));
                    const found = backendProjects.find((p) => p.id === id);
                    if (!found) {
                        return Response.json({ code: 404, msg: "not found" }, { status: 404 });
                    }
                    return Response.json({ code: 0, data: { project: { ...found, nodes: [], connections: [] } } });
                }
                return new Response("not found", { status: 404 });
            },
        });
        configureApiRuntime(`http://127.0.0.1:${server.port}/api`, "");
        try {
            useCanvasStore.setState({ projects: [] });
            useWorkspaceMultiProjectStore.setState({
                sessionsByCanvas: {},
                activeTasksByCanvas: {},
                pendingApprovals: [],
                unreadCompletedIds: [],
                decidingProposalIds: {},
                decidedProposals: {},
                hostDegraded: false,
                lastActiveCanvasId: "",
                lastProjectsFingerprint: "",
                lastSignature: "",
            });
            const store = useWorkspaceMultiProjectStore.getState();
            await store.refreshSummary({ activeCanvasId: "c-1" });
            await new Promise((resolve) => setTimeout(resolve, 60));
            expect(useWorkspaceMultiProjectStore.getState().lastProjectsFingerprint).toBe("fp-initial");
            expect(useWorkspaceMultiProjectStore.getState().pendingApprovals[0]?.proposalId).toBe("gp-order-1");
            expect(useCanvasStore.getState().projects.map((p) => p.id)).toEqual(["c-1"]);

            const outcome = await store.decideApprovalInPlace("gp-order-1", "reject");
            expect(outcome).toEqual({ ok: true, signaled: true });
            expect(useWorkspaceMultiProjectStore.getState().decidedProposals["gp-order-1"]).toBe("reject");

            await store.syncCanvasOrderDecisions("c-1");
            expect(useWorkspaceMultiProjectStore.getState().decidedProposals["gp-order-submitted"]).toBe("approve");
            expect(useWorkspaceMultiProjectStore.getState().decidedProposals["gp-order-dismissed"]).toBe("reject");
            expect(useWorkspaceMultiProjectStore.getState().decidedProposals["gp-order-still-pending"]).toBeUndefined();

            // Simulate create + rename arriving back-to-back while sync is running.
            backendProjects = [
                { id: "c-1", title: "初始项目", revision: 1, updatedAt: "2026-12-06T00:00:00Z" },
                { id: "c-2", title: "新窗口项目", revision: 1, updatedAt: "2026-12-06T00:01:00Z" },
            ];
            fingerprint = "fp-after-new-project";
            const beforeCalls = canvasListCalls;
            await store.refreshSummary({ activeCanvasId: "c-1" });
            backendProjects = [
                { id: "c-1", title: "改名后项目", revision: 2, updatedAt: "2026-12-06T00:02:00Z" },
                { id: "c-2", title: "新窗口项目", revision: 1, updatedAt: "2026-12-06T00:01:00Z" },
            ];
            fingerprint = "fp-after-rename";
            await store.refreshSummary({ activeCanvasId: "c-1" });
            await new Promise((resolve) => setTimeout(resolve, 80));
            expect(useWorkspaceMultiProjectStore.getState().lastProjectsFingerprint).toBe("fp-after-rename");
            expect(canvasListCalls).toBeGreaterThanOrEqual(beforeCalls + 1);
            expect(useCanvasStore.getState().projects.map((p) => p.id).sort()).toEqual(["c-1", "c-2"]);

            // Authoritative delete of all projects evicts the last project via verifyEmpty + per-ID 404.
            backendProjects = [];
            fingerprint = "fp-empty";
            await store.refreshSummary({ activeCanvasId: "" });
            await new Promise((resolve) => setTimeout(resolve, 80));
            expect(useWorkspaceMultiProjectStore.getState().lastProjectsFingerprint).toBe("fp-empty");
            expect(useCanvasStore.getState().projects).toEqual([]);
        } finally {
            configureApiRuntime("/api", "");
            server.stop(true);
        }
    });

    test("hydrates on first non-empty fingerprint even with no active references and refreshes vanished sibling orders", async () => {
        const { useCanvasStore } = await import("@/stores/canvas/use-canvas-store");
        let pendingApprovals: Array<{ proposalId: string; canvasId: string; opName: string }> = [];
        let orderStatus: "pending" | "dismissed" = "pending";
        const server = Bun.serve({
            port: 0,
            async fetch(req) {
                const url = new URL(req.url);
                if (url.pathname === "/api/assistant/ui-session") {
                    return Response.json({ code: 0, data: { token: "ui-test-token" } });
                }
                if (url.pathname === "/api/assistant/active-summary") {
                    return Response.json({
                        code: 0,
                        data: {
                            sessions: [],
                            pendingApprovals,
                            activeTasks: [],
                            hostReachable: true,
                            projectsFingerprint: "fp-fresh-window",
                        },
                    });
                }
                if (url.pathname === "/api/canvas-projects") {
                    return Response.json({
                        code: 0,
                        data: {
                            projects: [{ id: "c-new", title: "启动期新建项目", revision: 1, updatedAt: "2026-12-06T00:00:00Z" }],
                            hasMore: false,
                        },
                    });
                }
                if (url.pathname === "/api/assistant/generation-orders") {
                    return Response.json({
                        code: 0,
                        data: { orders: [{ proposalId: "gp-sibling-1", status: orderStatus }] },
                    });
                }
                return new Response("not found", { status: 404 });
            },
        });
        configureApiRuntime(`http://127.0.0.1:${server.port}/api`, "");
        try {
            useCanvasStore.setState({ projects: [] });
            useWorkspaceMultiProjectStore.setState({
                sessionsByCanvas: {},
                activeTasksByCanvas: {},
                pendingApprovals: [],
                unreadCompletedIds: [],
                decidingProposalIds: {},
                decidedProposals: {},
                hostDegraded: false,
                lastActiveCanvasId: "",
                lastProjectsFingerprint: "",
                lastSignature: "",
            });
            const store = useWorkspaceMultiProjectStore.getState();
            // First poll with zero active sessions/tasks/approvals still hydrates c-new.
            await store.refreshSummary({ activeCanvasId: "" });
            await new Promise((resolve) => setTimeout(resolve, 60));
            expect(useWorkspaceMultiProjectStore.getState().lastProjectsFingerprint).toBe("fp-fresh-window");
            expect(useCanvasStore.getState().projects.map((p) => p.id)).toEqual(["c-new"]);

            // Sibling window sees gp-sibling-1 pending, then it vanishes (dismissed in another window) -> auto-syncs order status.
            pendingApprovals = [{ proposalId: "gp-sibling-1", canvasId: "c-new", opName: "canvas.generation.order" }];
            await store.refreshSummary({ activeCanvasId: "c-new" });
            expect(useWorkspaceMultiProjectStore.getState().decidedProposals["gp-sibling-1"]).toBeUndefined();

            orderStatus = "dismissed";
            pendingApprovals = [];
            await store.refreshSummary({ activeCanvasId: "c-new" });
            await new Promise((resolve) => setTimeout(resolve, 60));
            expect(useWorkspaceMultiProjectStore.getState().decidedProposals["gp-sibling-1"]).toBe("reject");
        } finally {
            configureApiRuntime("/api", "");
            server.stop(true);
        }
    });
});
