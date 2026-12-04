import { beforeEach, describe, expect, test } from "bun:test";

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

    test("refreshSummary tracks unread completion, preserves sessions when hostReachable=false, and surfaces signaled=false", async () => {
        let summaryMode: "busy" | "degraded" | "idle" = "busy";
        let signaledResponse = false;

        const server = Bun.serve({
            port: 0,
            async fetch(req) {
                const { pathname } = new URL(req.url);
                if (pathname === "/api/assistant/ui-session") {
                    return Response.json({
                        code: 0,
                        data: { token: "test-ui-token", expiresAt: new Date(Date.now() + 600_000).toISOString() },
                    });
                }
                if (pathname === "/api/assistant/active-summary") {
                    if (summaryMode === "busy") {
                        return Response.json({
                            code: 0,
                            data: {
                                hostReachable: true,
                                sessions: [
                                    { canvasId: "c-bg", busy: true, phase: "running" },
                                    { canvasId: "c-active", busy: true, phase: "running" },
                                ],
                                pendingApprovals: [
                                    { proposalId: "ap-1", canvasId: "c-bg", toolName: "canvas_generation_submit", summary: "生成镜头" },
                                ],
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
                if (pathname === "/api/assistant/approvals/ap-1/decide" && req.method === "POST") {
                    return Response.json({
                        code: 0,
                        data: { approval: { proposalId: "ap-1" }, signaled: signaledResponse },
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

            // 4. Busy -> idle transition marks background project unread, NOT active visible project
            useWorkspaceMultiProjectStore.setState({
                sessionsByCanvas: {
                    "c-bg": { canvasId: "c-bg", busy: true, phase: "running" },
                    "c-active": { canvasId: "c-active", busy: true, phase: "running" },
                },
                unreadCompletedIds: [],
                lastSignature: "reset",
            });
            summaryMode = "idle";
            await store.refreshSummary({ activeCanvasId: "c-active" });
            expect(useWorkspaceMultiProjectStore.getState().unreadCompletedIds).toEqual(["c-bg"]);
        } finally {
            configureApiRuntime("/api", "");
            server.stop(true);
        }
    });
});
