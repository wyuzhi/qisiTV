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
    listGenerationOrders,
    type AssistantActiveSessionPhase,
    type AssistantActiveSessionSummary,
    type AssistantPendingApproval,
    type CanvasActiveTaskSummary,
} from "@/services/api/agent-assistant";
import { getCanvasHydrationHealth } from "@/services/canvas-hydration-health";
import { hydrateLocalCanvasProjectsFromBackend } from "@/services/local-workspace-hydration";
import { refreshLocalCanvasProjectIfChanged } from "@/services/local-workspace-repository";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";

let latestRefreshSeq = 0;
let projectLibrarySyncInFlight = false;
let pendingProjectSyncFingerprint: string | null = null;

function scheduleProjectLibrarySync(targetFingerprint: string, onSynced: (fp: string) => void) {
    pendingProjectSyncFingerprint = targetFingerprint;
    if (projectLibrarySyncInFlight) return;
    projectLibrarySyncInFlight = true;
    void (async () => {
        try {
            while (pendingProjectSyncFingerprint !== null) {
                const fp = pendingProjectSyncFingerprint;
                pendingProjectSyncFingerprint = null;
                try {
                    await hydrateLocalCanvasProjectsFromBackend({ verifyEmpty: true });
                    if (!getCanvasHydrationHealth().error) {
                        onSynced(fp);
                    }
                } catch {
                    // Leave lastProjectsFingerprint unadvanced so the next poll retries automatically.
                }
            }
        } finally {
            projectLibrarySyncInFlight = false;
        }
    })();
}

function isGenerationOrderApproval(item: AssistantPendingApproval | undefined, proposalId: string): boolean {
    return item?.opName === "canvas.generation.order" || proposalId.startsWith("gp-");
}

export type WorkspaceProjectActivityPhase = AssistantActiveSessionPhase | "generating" | "unread";

export type WorkspaceProjectActivity = {
    phase: WorkspaceProjectActivityPhase;
    isLive: boolean;
    hasApproval: boolean;
    unread: boolean;
    subtitle: string;
    targetCanvasId: string;
    activeTaskCount: number;
    approvalCount: number;
};

export function projectPhaseRank(phase: string | undefined, unread: boolean): number {
    if (phase === "approval") return 0;
    if (phase === "running" || phase === "gpu_parked" || phase === "retrying" || phase === "generating") return 1;
    if (unread || phase === "unread") return 2;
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

export function summarizeWorkspaceProjectActivity(options: {
    projectId: string;
    memberCanvasIds?: readonly string[];
    sessionsByCanvas: Record<string, AssistantActiveSessionSummary>;
    activeTasksByCanvas: Record<string, CanvasActiveTaskSummary>;
    unreadSet: ReadonlySet<string>;
}): WorkspaceProjectActivity {
    const { projectId, sessionsByCanvas, activeTasksByCanvas, unreadSet } = options;
    const members = options.memberCanvasIds && options.memberCanvasIds.length > 0 ? options.memberCanvasIds : [projectId];

    let bestSession: AssistantActiveSessionSummary | undefined;
    let bestSessionCanvasId = "";
    let approvalCanvasId = "";
    let totalApprovals = 0;
    let runningTasks = 0;
    let queuedTasks = 0;
    let totalTasks = 0;
    let taskCanvasId = "";
    let unreadCanvasId = "";

    for (const cid of members) {
        const session = sessionsByCanvas[cid];
        if (session && (session.busy || session.phase === "approval")) {
            if (session.phase === "approval") {
                totalApprovals += Math.max(1, session.pendingApprovalCount ?? 1);
                if (!approvalCanvasId) approvalCanvasId = cid;
            }
            if (!bestSession || projectPhaseRank(session.phase, false) < projectPhaseRank(bestSession.phase, false)) {
                bestSession = session;
                bestSessionCanvasId = cid;
            }
        }
        const tasks = activeTasksByCanvas[cid];
        if (tasks && tasks.totalCount > 0) {
            runningTasks += Math.max(0, tasks.runningCount);
            queuedTasks += Math.max(0, tasks.queuedCount);
            totalTasks += Math.max(0, tasks.totalCount);
            if (!taskCanvasId) taskCanvasId = cid;
        }
        if (!unreadCanvasId && unreadSet.has(cid)) {
            unreadCanvasId = cid;
        }
    }

    const hasApproval = totalApprovals > 0 || bestSession?.phase === "approval";
    const unread = Boolean(unreadCanvasId);
    let phase: WorkspaceProjectActivityPhase = "idle";
    if (hasApproval) {
        phase = "approval";
    } else if (bestSession && bestSession.phase !== "idle") {
        phase = bestSession.phase;
    } else if (totalTasks > 0) {
        phase = "generating";
    } else if (unread) {
        phase = "unread";
    }

    let subtitle = "";
    if (phase === "approval") {
        subtitle = totalApprovals > 1 ? `${totalApprovals} 项待确认` : "等待确认";
    } else if (bestSession && bestSession.phase !== "idle") {
        if (bestSession.phase === "gpu_parked") {
            const count = Math.max(bestSession.parkedCount ?? 0, totalTasks);
            subtitle = count > 1 ? `等待生成 · ${count} 个任务` : "等待生成结果";
        } else {
            const base = sessionPhaseLabel(bestSession);
            subtitle = totalTasks > 0 ? `${base} · ${totalTasks} 个生成中` : base;
        }
    } else if (phase === "generating") {
        if (runningTasks > 0) {
            subtitle = totalTasks > 1 ? `生成中 · ${totalTasks} 个任务` : "生成中";
        } else {
            subtitle = totalTasks > 1 ? `排队生成 · ${totalTasks} 个任务` : "排队生成中";
        }
    } else if (phase === "unread") {
        subtitle = "刚完成";
    }

    const targetCanvasId = approvalCanvasId || bestSessionCanvasId || taskCanvasId || unreadCanvasId || projectId;
    const isLive = phase === "approval" || phase === "running" || phase === "gpu_parked" || phase === "retrying" || phase === "generating";

    return {
        phase,
        isLive,
        hasApproval,
        unread,
        subtitle,
        targetCanvasId,
        activeTaskCount: totalTasks,
        approvalCount: totalApprovals,
    };
}

export function countWorkspaceLiveProjects(options: {
    sessionsByCanvas: Record<string, AssistantActiveSessionSummary>;
    activeTasksByCanvas: Record<string, CanvasActiveTaskSummary>;
}): number {
    const { sessionsByCanvas, activeTasksByCanvas } = options;
    const liveIds = new Set<string>();
    for (const [cid, session] of Object.entries(sessionsByCanvas)) {
        if (session.busy || session.phase === "approval") {
            liveIds.add(cid);
        }
    }
    for (const [cid, tasks] of Object.entries(activeTasksByCanvas)) {
        if (tasks.totalCount > 0) {
            liveIds.add(cid);
        }
    }
    return liveIds.size;
}

function buildSummarySignature(
    sessionsByCanvas: Record<string, AssistantActiveSessionSummary>,
    activeTasksByCanvas: Record<string, CanvasActiveTaskSummary>,
    pendingApprovals: AssistantPendingApproval[],
    unreadCompletedIds: string[],
    conversationCanvasIds: string[],
): string {
    const sessionPart = Object.keys(sessionsByCanvas)
        .sort()
        .map((id) => {
            const s = sessionsByCanvas[id];
            return `${id}:${s.turnId ?? ""}:${s.phase}:${s.busy ? 1 : 0}:${s.parkedCount ?? 0}:${s.pendingApprovalCount ?? 0}:${s.lifecycle?.phase ?? ""}:${s.lifecycle?.attempt ?? 0}`;
        })
        .join("|");
    const taskPart = Object.keys(activeTasksByCanvas)
        .sort()
        .map((id) => {
            const t = activeTasksByCanvas[id];
            return `${id}:${t.runningCount}:${t.queuedCount}:${t.totalCount}`;
        })
        .join("|");
    const approvalPart = pendingApprovals
        .map((a) => `${a.proposalId}:${a.canvasId ?? ""}:${a.estimatedCny ?? 0}:${a.unquotedCount ?? 0}`)
        .join("|");
    const unreadPart = unreadCompletedIds.slice().sort().join(",");
    const convPart = conversationCanvasIds.slice().sort().join(",");
    return `${sessionPart}#${taskPart}#${approvalPart}#${unreadPart}#${convPart}`;
}

export type ApprovalDecisionOutcome = {
    ok: boolean;
    signaled: boolean;
};

export type BatchApprovalDecisionOutcome = {
    total: number;
    succeeded: number;
    failed: number;
    unsignaled: number;
};

type MultiProjectState = {
    sessionsByCanvas: Record<string, AssistantActiveSessionSummary>;
    activeTasksByCanvas: Record<string, CanvasActiveTaskSummary>;
    pendingApprovals: AssistantPendingApproval[];
    unreadCompletedIds: string[];
    conversationCanvasIds: string[];
    decidingProposalIds: Record<string, boolean>;
    decidedProposals: Record<string, "approve" | "reject">;
    hostDegraded: boolean;
    lastActiveCanvasId: string;
    lastProjectsFingerprint: string;
    lastSignature: string;
    markCanvasVisited: (canvasId: string) => void;
    markCanvasHasConversation: (canvasId: string) => void;
    refreshSummary: (options?: {
        activeCanvasId?: string;
        signal?: AbortSignal;
        suppressSoundTurnIds?: ReadonlySet<string>;
    }) => Promise<void>;
    hydrateDecidedProposals: (entries: Record<string, "approve" | "reject">) => void;
    syncCanvasOrderDecisions: (canvasId: string) => Promise<void>;
    decideApprovalInPlace: (proposalId: string, decision: "approve" | "reject", options?: { canvasId?: string }) => Promise<ApprovalDecisionOutcome>;
    decideAllApprovalsInPlace: (decision: "approve" | "reject") => Promise<BatchApprovalDecisionOutcome>;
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
    activeTasksByCanvas: {},
    pendingApprovals: [],
    unreadCompletedIds: [],
    conversationCanvasIds: [],
    decidingProposalIds: {},
    decidedProposals: {},
    hostDegraded: false,
    lastActiveCanvasId: "",
    lastProjectsFingerprint: "",
    lastSignature: "",

    hydrateDecidedProposals: (entries) => {
        const keys = Object.keys(entries);
        if (keys.length === 0) return;
        set((state) => {
            let changed = false;
            const next = { ...state.decidedProposals };
            for (const key of keys) {
                if (next[key] !== entries[key]) {
                    next[key] = entries[key];
                    changed = true;
                }
            }
            return changed ? { decidedProposals: next } : state;
        });
    },

    syncCanvasOrderDecisions: async (canvasId) => {
        const clean = canvasId.trim();
        if (!clean) return;
        try {
            const res = await listGenerationOrders(clean);
            const decided: Record<string, "approve" | "reject"> = {};
            for (const order of res.orders ?? []) {
                const pid = order.proposalId?.trim();
                if (!pid) continue;
                if (order.status === "submitted" || order.status === "approved") {
                    decided[pid] = "approve";
                } else if (order.status === "dismissed" || order.status === "rejected") {
                    decided[pid] = "reject";
                }
            }
            if (Object.keys(decided).length > 0) {
                get().hydrateDecidedProposals(decided);
            }
        } catch {
            // Keep existing local state when generation-orders lookup is temporarily unavailable.
        }
    },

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
                lastSignature: buildSummarySignature(
                    state.sessionsByCanvas,
                    state.activeTasksByCanvas,
                    state.pendingApprovals,
                    nextUnread,
                    state.conversationCanvasIds,
                ),
            };
        });
    },

    markCanvasHasConversation: (canvasId) => {
        const clean = canvasId.trim();
        if (!clean) return;
        set((state) => {
            if (state.conversationCanvasIds.includes(clean)) return state;
            latestRefreshSeq += 1;
            const nextConversationCanvasIds = [...state.conversationCanvasIds, clean];
            return {
                conversationCanvasIds: nextConversationCanvasIds,
                lastSignature: buildSummarySignature(
                    state.sessionsByCanvas,
                    state.activeTasksByCanvas,
                    state.pendingApprovals,
                    state.unreadCompletedIds,
                    nextConversationCanvasIds,
                ),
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
            const vanishedOrderCanvasIds = new Set<string>();
            const nextPendingIds = new Set(summary.pendingApprovals.map((item) => item.proposalId.trim()));
            for (const prev of get().pendingApprovals) {
                const pid = prev.proposalId.trim();
                const cid = prev.canvasId?.trim() || "";
                if (cid && isGenerationOrderApproval(prev, pid) && !nextPendingIds.has(pid) && !get().decidedProposals[pid]) {
                    vanishedOrderCanvasIds.add(cid);
                }
            }
            set((state) => {
                // 单次宿主探测短暂超时时不清空已知运行中会话，仅叠加最新待审批项与 SQLite 生成任务并标记降级态
                const nextByCanvas: Record<string, AssistantActiveSessionSummary> = hostReachable
                    ? {}
                    : { ...state.sessionsByCanvas };
                for (const item of summary.sessions) {
                    if (item.canvasId) nextByCanvas[item.canvasId] = item;
                }
                const nextTasksByCanvas: Record<string, CanvasActiveTaskSummary> = {};
                for (const item of summary.activeTasks ?? []) {
                    if (item.canvasId && item.totalCount > 0) {
                        nextTasksByCanvas[item.canvasId] = item;
                    }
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
                for (const [prevId, prevTask] of Object.entries(state.activeTasksByCanvas)) {
                    if (prevTask.totalCount > 0 && !nextTasksByCanvas[prevId] && !nextByCanvas[prevId]?.busy && prevId !== activeCanvas) {
                        unread.add(prevId);
                    }
                }
                if (activeCanvas) unread.delete(activeCanvas);
                const nextUnread = Array.from(unread);
                const nextConversationCanvasIds = Array.isArray(summary.conversationCanvasIds)
                    ? Array.from(new Set(summary.conversationCanvasIds.map((id) => id.trim()).filter(Boolean)))
                    : state.conversationCanvasIds;
                const nextSignature = buildSummarySignature(
                    nextByCanvas,
                    nextTasksByCanvas,
                    summary.pendingApprovals,
                    nextUnread,
                    nextConversationCanvasIds,
                );
                const nextDegraded = !hostReachable;
                if (nextSignature === state.lastSignature && nextDegraded === state.hostDegraded) {
                    return state;
                }
                return {
                    sessionsByCanvas: nextByCanvas,
                    activeTasksByCanvas: nextTasksByCanvas,
                    pendingApprovals: summary.pendingApprovals,
                    unreadCompletedIds: nextUnread,
                    conversationCanvasIds: nextConversationCanvasIds,
                    hostDegraded: nextDegraded,
                    lastSignature: nextSignature,
                };
            });
            if (backgroundCompletionCandidates.length > 0 && getTaskCompletionSoundEnabled()) {
                await Promise.all(backgroundCompletionCandidates.map((candidate) => confirmAndChimeBackgroundTurn(candidate)));
            }
            if (vanishedOrderCanvasIds.size > 0) {
                for (const cid of vanishedOrderCanvasIds) {
                    void get().syncCanvasOrderDecisions(cid);
                }
            }
            const nextFingerprint = summary.projectsFingerprint?.trim() || "";
            if (nextFingerprint) {
                const prevFingerprint = get().lastProjectsFingerprint;
                const knownIds = new Set(useCanvasStore.getState().projects.map((p) => p.id));
                const referencesUnknownCanvas =
                    summary.sessions.some((s) => Boolean(s.canvasId) && !knownIds.has(s.canvasId)) ||
                    (summary.activeTasks ?? []).some((t) => Boolean(t.canvasId) && !knownIds.has(t.canvasId)) ||
                    summary.pendingApprovals.some((a) => Boolean(a.canvasId) && !knownIds.has(a.canvasId!));
                if (prevFingerprint !== nextFingerprint || referencesUnknownCanvas) {
                    scheduleProjectLibrarySync(nextFingerprint, (syncedFp) => {
                        if (get().lastProjectsFingerprint !== syncedFp) {
                            set({ lastProjectsFingerprint: syncedFp });
                        }
                    });
                }
            }
        } catch {
            // 后端暂不可达、中止或未登录时静默保持现状，不抹掉已有运行态
        }
    },

    decideApprovalInPlace: async (proposalId, decision, options) => {
        const clean = proposalId.trim();
        if (!clean) return { ok: false, signaled: false };
        if (get().decidingProposalIds[clean]) return { ok: false, signaled: false };
        const matchedApproval = get().pendingApprovals.find((item) => item.proposalId === clean);
        const canvasId = matchedApproval?.canvasId?.trim() || options?.canvasId?.trim() || "";
        const rejectedTurnId = decision === "reject"
            ? matchedApproval?.turnId?.trim() || ""
            : "";
        set((state) => ({
            decidingProposalIds: { ...state.decidingProposalIds, [clean]: true },
        }));
        try {
            const response = await decideAssistantApproval(clean, {
                decision,
                ...(canvasId ? { canvasId } : {}),
            });
            const signaled = response?.signaled !== false;
            latestRefreshSeq += 1;
            set((state) => {
                const nextApprovals = state.pendingApprovals.filter((item) => item.proposalId !== clean);
                return {
                    pendingApprovals: nextApprovals,
                    decidedProposals: { ...state.decidedProposals, [clean]: decision },
                    lastSignature: buildSummarySignature(
                        state.sessionsByCanvas,
                        state.activeTasksByCanvas,
                        nextApprovals,
                        state.unreadCompletedIds,
                        state.conversationCanvasIds,
                    ),
                };
            });
            if (decision === "approve" && canvasId && isGenerationOrderApproval(matchedApproval, clean)) {
                void refreshLocalCanvasProjectIfChanged(canvasId).catch(() => undefined);
            }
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

    decideAllApprovalsInPlace: async (decision) => {
        const snapshot = get().pendingApprovals.filter((item) => {
            const clean = item.proposalId?.trim();
            return Boolean(clean) && !get().decidingProposalIds[clean];
        });
        if (snapshot.length === 0) {
            return { total: 0, succeeded: 0, failed: 0, unsignaled: 0 };
        }
        const ids = snapshot.map((item) => item.proposalId.trim());
        const itemByProposal = new Map<string, AssistantPendingApproval>();
        const turnIdByProposal = new Map<string, string>();
        for (const item of snapshot) {
            const pid = item.proposalId.trim();
            itemByProposal.set(pid, item);
            const turnId = item.turnId?.trim();
            if (turnId) turnIdByProposal.set(pid, turnId);
        }
        set((state) => {
            const next = { ...state.decidingProposalIds };
            for (const id of ids) next[id] = true;
            return { decidingProposalIds: next };
        });
        const succeededIds = new Set<string>();
        const rejectedTurnIds = new Set<string>();
        const approvedOrderCanvasIds = new Set<string>();
        let unsignaled = 0;
        let failed = 0;
        try {
            const settled = await Promise.allSettled(
                ids.map(async (id) => {
                    const item = itemByProposal.get(id);
                    return {
                        id,
                        response: await decideAssistantApproval(id, {
                            decision,
                            ...(item?.canvasId ? { canvasId: item.canvasId } : {}),
                        }),
                    };
                }),
            );
            for (const entry of settled) {
                if (entry.status === "fulfilled") {
                    succeededIds.add(entry.value.id);
                    const item = itemByProposal.get(entry.value.id);
                    if (decision === "reject") {
                        const turnId = turnIdByProposal.get(entry.value.id);
                        if (turnId) rejectedTurnIds.add(turnId);
                    } else if (item?.canvasId && isGenerationOrderApproval(item, entry.value.id)) {
                        approvedOrderCanvasIds.add(item.canvasId);
                    }
                    if (entry.value.response?.signaled === false) {
                        unsignaled += 1;
                    }
                } else {
                    failed += 1;
                }
            }
            if (succeededIds.size > 0) {
                latestRefreshSeq += 1;
                set((state) => {
                    const nextApprovals = state.pendingApprovals.filter((item) => !succeededIds.has(item.proposalId.trim()));
                    const nextDecided = { ...state.decidedProposals };
                    for (const id of succeededIds) nextDecided[id] = decision;
                    return {
                        pendingApprovals: nextApprovals,
                        decidedProposals: nextDecided,
                        lastSignature: buildSummarySignature(
                            state.sessionsByCanvas,
                            state.activeTasksByCanvas,
                            nextApprovals,
                            state.unreadCompletedIds,
                            state.conversationCanvasIds,
                        ),
                    };
                });
                for (const cid of approvedOrderCanvasIds) {
                    void refreshLocalCanvasProjectIfChanged(cid).catch(() => undefined);
                }
                await get().refreshSummary({
                    activeCanvasId: get().lastActiveCanvasId,
                    ...(rejectedTurnIds.size > 0 ? { suppressSoundTurnIds: rejectedTurnIds } : {}),
                });
            }
            return {
                total: ids.length,
                succeeded: succeededIds.size,
                failed,
                unsignaled,
            };
        } finally {
            set((state) => {
                const next = { ...state.decidingProposalIds };
                for (const id of ids) delete next[id];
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
