import { create } from "zustand";

import {
    getTaskCompletionSoundEnabled,
    hasTaskCompletionSoundPlayed,
    triggerSoundForCompletedAssistantTurn,
} from "@/lib/task-completion-sound";
import {
    decideAssistantApproval,
    getAssistantActiveSummary,
    getAssistantHistory,
    type AssistantActiveSessionSummary,
    type AssistantPendingApproval,
} from "@/services/api/agent-assistant";

let latestRefreshSeq = 0;

export function projectPhaseRank(phase: string | undefined, unread: boolean): number {
    if (phase === "approval") return 0;
    if (phase === "running" || phase === "gpu_parked" || phase === "retrying") return 1;
    if (unread) return 2;
    return 3;
}

export function resolveActiveCanvasId(pathname: string, search: string): string {
    if (pathname.startsWith("/canvas/")) {
        const raw = pathname.slice("/canvas/".length).split("/")[0] || "";
        if (!raw) return "";
        try {
            return decodeURIComponent(raw);
        } catch {
            return raw;
        }
    }
    if (pathname === "/" || pathname === "/create" || pathname === "/launch") {
        return new URLSearchParams(search).get("canvasId")?.trim() || "";
    }
    return "";
}

function buildSummarySignature(
    sessionsByCanvas: Record<string, AssistantActiveSessionSummary>,
    pendingApprovals: AssistantPendingApproval[],
    unreadCompletedIds: string[],
): string {
    const sessionPart = Object.keys(sessionsByCanvas)
        .sort()
        .map((id) => {
            const s = sessionsByCanvas[id];
            return `${id}:${s.turnId ?? ""}:${s.phase}:${s.busy ? 1 : 0}:${s.parkedCount ?? 0}:${s.pendingApprovalCount ?? 0}:${s.lifecycle?.phase ?? ""}:${s.lifecycle?.attempt ?? 0}`;
        })
        .join("|");
    const approvalPart = pendingApprovals
        .map((a) => `${a.proposalId}:${a.canvasId ?? ""}:${a.estimatedCny ?? 0}:${a.unquotedCount ?? 0}`)
        .join("|");
    const unreadPart = unreadCompletedIds.slice().sort().join(",");
    return `${sessionPart}#${approvalPart}#${unreadPart}`;
}

export type ApprovalDecisionOutcome = {
    ok: boolean;
    signaled: boolean;
};

type MultiProjectState = {
    sessionsByCanvas: Record<string, AssistantActiveSessionSummary>;
    pendingApprovals: AssistantPendingApproval[];
    unreadCompletedIds: string[];
    decidingProposalIds: Record<string, boolean>;
    hostDegraded: boolean;
    lastActiveCanvasId: string;
    lastSignature: string;
    markCanvasVisited: (canvasId: string) => void;
    refreshSummary: (options?: {
        activeCanvasId?: string;
        signal?: AbortSignal;
        suppressSoundTurnIds?: ReadonlySet<string>;
    }) => Promise<void>;
    decideApprovalInPlace: (proposalId: string, decision: "approve" | "reject") => Promise<ApprovalDecisionOutcome>;
};

async function confirmAndChimeBackgroundTurn(
    candidate: { canvasId: string; sessionId?: string; turnId: string },
): Promise<void> {
    if (!getTaskCompletionSoundEnabled()) return;
    if (hasTaskCompletionSoundPlayed(`assistant-turn:${candidate.turnId}`)) return;
    try {
        const history = await getAssistantHistory(candidate.canvasId, candidate.sessionId);
        const settled = history.turns.find((turn) => turn.turnId === candidate.turnId);
        if (!settled || settled.cancelled || settled.error) return;
        triggerSoundForCompletedAssistantTurn(settled.turnId);
    } catch {
        // 历史读回失败时宁可不响，避免把断联、宿主异常或失败回合误报成已完成。
    }
}

export const useWorkspaceMultiProjectStore = create<MultiProjectState>((set, get) => ({
    sessionsByCanvas: {},
    pendingApprovals: [],
    unreadCompletedIds: [],
    decidingProposalIds: {},
    hostDegraded: false,
    lastActiveCanvasId: "",
    lastSignature: "",

    markCanvasVisited: (canvasId) => {
        const clean = canvasId.trim();
        if (!clean) return;
        set((state) => {
            if (!state.unreadCompletedIds.includes(clean)) {
                return state.lastActiveCanvasId === clean ? state : { lastActiveCanvasId: clean };
            }
            const nextUnread = state.unreadCompletedIds.filter((id) => id !== clean);
            return {
                lastActiveCanvasId: clean,
                unreadCompletedIds: nextUnread,
                lastSignature: buildSummarySignature(state.sessionsByCanvas, state.pendingApprovals, nextUnread),
            };
        });
    },

    refreshSummary: async (options) => {
        const seq = ++latestRefreshSeq;
        if (options?.activeCanvasId !== undefined) {
            const explicitActive = options.activeCanvasId.trim();
            if (get().lastActiveCanvasId !== explicitActive) {
                set({ lastActiveCanvasId: explicitActive });
            }
        }
        try {
            const summary = await getAssistantActiveSummary({ signal: options?.signal });
            if (options?.signal?.aborted || seq !== latestRefreshSeq) return;
            const hostReachable = summary.hostReachable !== false;
            const activeCanvas = options?.activeCanvasId !== undefined
                ? options.activeCanvasId.trim()
                : get().lastActiveCanvasId;
            const suppressSoundTurnIds = options?.suppressSoundTurnIds;
            const backgroundCompletionCandidates: Array<{ canvasId: string; sessionId?: string; turnId: string }> = [];
            set((state) => {
                // 单次宿主探测短暂超时时不清空已知运行中会话，仅叠加最新待审批项并标记降级态
                const nextByCanvas: Record<string, AssistantActiveSessionSummary> = hostReachable
                    ? {}
                    : { ...state.sessionsByCanvas };
                for (const item of summary.sessions) {
                    if (item.canvasId) nextByCanvas[item.canvasId] = item;
                }
                const unread = new Set(state.unreadCompletedIds);
                if (hostReachable) {
                    for (const [prevId, prevSession] of Object.entries(state.sessionsByCanvas)) {
                        if (prevSession.busy && !nextByCanvas[prevId]?.busy && prevId !== activeCanvas) {
                            unread.add(prevId);
                            const prevTurnId = prevSession.turnId?.trim() || "";
                            if (prevTurnId && !suppressSoundTurnIds?.has(prevTurnId)) {
                                backgroundCompletionCandidates.push({
                                    canvasId: prevId,
                                    sessionId: prevSession.sessionId || undefined,
                                    turnId: prevTurnId,
                                });
                            }
                        }
                    }
                }
                if (activeCanvas) unread.delete(activeCanvas);
                const nextUnread = Array.from(unread);
                const nextSignature = buildSummarySignature(nextByCanvas, summary.pendingApprovals, nextUnread);
                const nextDegraded = !hostReachable;
                if (nextSignature === state.lastSignature && nextDegraded === state.hostDegraded) {
                    return state;
                }
                return {
                    sessionsByCanvas: nextByCanvas,
                    pendingApprovals: summary.pendingApprovals,
                    unreadCompletedIds: nextUnread,
                    hostDegraded: nextDegraded,
                    lastSignature: nextSignature,
                };
            });
            if (backgroundCompletionCandidates.length > 0 && getTaskCompletionSoundEnabled()) {
                await Promise.all(backgroundCompletionCandidates.map((candidate) => confirmAndChimeBackgroundTurn(candidate)));
            }
        } catch {
            // 后端暂不可达、中止或未登录时静默保持现状，不抹掉已有运行态
        }
    },

    decideApprovalInPlace: async (proposalId, decision) => {
        const clean = proposalId.trim();
        if (!clean) return { ok: false, signaled: false };
        if (get().decidingProposalIds[clean]) return { ok: false, signaled: false };
        const rejectedTurnId = decision === "reject"
            ? get().pendingApprovals.find((item) => item.proposalId === clean)?.turnId?.trim() || ""
            : "";
        set((state) => ({
            decidingProposalIds: { ...state.decidingProposalIds, [clean]: true },
        }));
        try {
            const response = await decideAssistantApproval(clean, { decision });
            const signaled = response?.signaled !== false;
            latestRefreshSeq += 1;
            set((state) => {
                const nextApprovals = state.pendingApprovals.filter((item) => item.proposalId !== clean);
                return {
                    pendingApprovals: nextApprovals,
                    lastSignature: buildSummarySignature(state.sessionsByCanvas, nextApprovals, state.unreadCompletedIds),
                };
            });
            await get().refreshSummary({
                activeCanvasId: get().lastActiveCanvasId,
                ...(rejectedTurnId ? { suppressSoundTurnIds: new Set([rejectedTurnId]) } : {}),
            });
            return { ok: true, signaled };
        } catch {
            return { ok: false, signaled: false };
        } finally {
            set((state) => {
                const next = { ...state.decidingProposalIds };
                delete next[clean];
                return { decidingProposalIds: next };
            });
        }
    },
}));

export function sessionPhaseLabel(session: AssistantActiveSessionSummary | undefined): string {
    if (!session || session.phase === "idle") return "";
    if (session.phase === "approval") {
        return session.pendingApprovalCount && session.pendingApprovalCount > 1
            ? `${session.pendingApprovalCount} 项待确认`
            : "等待确认";
    }
    if (session.phase === "retrying") {
        const attempt = typeof session.lifecycle?.attempt === "number" ? session.lifecycle.attempt : 0;
        const reason = String(session.lifecycle?.reason || "").toLowerCase();
        const prefix = reason.includes("rate") || reason.includes("429") || reason.includes("limit") ? "限流重试" : "自动重试";
        return attempt > 0 ? `${prefix} #${attempt}` : prefix;
    }
    if (session.phase === "gpu_parked") {
        return session.parkedCount && session.parkedCount > 1
            ? `等待生成 · ${session.parkedCount} 个任务`
            : "等待生成结果";
    }
    if (session.lifecycle?.phase === "tool" && session.lifecycle.toolName) {
        return "执行工具中";
    }
    return "思考中";
}
