import { useCallback, useEffect, useRef, type MutableRefObject } from "react";

import { triggerSoundForCompletedAssistantTurn } from "@/lib/task-completion-sound";
import { ApiError } from "@/services/api/request";
import {
    agentAssistantFailureText,
    compactAssistantSession,
    getAssistantHistory,
    listAssistantSessions,
    type AgentHostStatus,
    type AssistantTurn,
} from "@/services/api/agent-assistant";
import { mergeAssistantHistoryTurns, recordAssistantInterruption } from "@/services/diagnostics/assistant-diagnostics";
import { hydrateLocalModelConfig } from "@/services/local-model-config-hydrator";
import { useWorkspaceMultiProjectStore } from "@/stores/use-workspace-multi-project-store";
import { assistantLifecycleText } from "./canvas-assistant-copy";
import {
    ASSISTANT_LIVE_TURN_KEY,
    applyHistoryActiveTurn,
    assistantHistoryLoadErrorMessage,
    assistantStatusResumeKey,
    clearRunPendingDraft,
    isAssistantProviderUnreadyReason,
    isAssistantTransientReason,
    resolveHistoryRecovery,
    shouldAutoLoadHistory,
    turnMutatedModelConfig,
    type CanvasRun,
} from "./canvas-assistant-recovery";

type Options = {
    canvasId: string;
    effectiveOpen: boolean;
    status: AgentHostStatus | null;
    statusRef: MutableRefObject<AgentHostStatus | null>;
    openRef: MutableRefObject<boolean>;
    namespaceRef: MutableRefObject<string>;
    activeCanvasRef: MutableRefObject<string>;
    notifyCanvasChanged: (targetCanvas: string, change: AssistantTurn["change"]) => Promise<void>;
    runFor: (id: string) => CanvasRun;
    isLiveRun: (expectedNs: string, id: string, candidate: CanvasRun) => boolean;
    rerenderIfActive: (id: string) => void;
    unconfirmedOutcomeText: string;
    notAdmittedConfirmedText: string;
};

export function useAssistantHistory({
    canvasId,
    effectiveOpen,
    status,
    statusRef,
    openRef,
    namespaceRef,
    activeCanvasRef,
    notifyCanvasChanged,
    runFor,
    isLiveRun,
    rerenderIfActive,
    unconfirmedOutcomeText,
    notAdmittedConfirmedText,
}: Options) {
    const observedInterruptions = useRef(new Set<string>());
    const preparedHistory = useRef(new WeakMap<CanvasRun, Promise<boolean>>());

    const loadHistory = useCallback(async (targetCanvas: string, sessionId?: string) => {
        if (!targetCanvas) return false;
        const originNamespace = namespaceRef.current;
        const run = runFor(targetCanvas);
        const request = ++run.historyRequest;
        ++run.historyInFlight;
        run.historyNeedsReload = false;
        rerenderIfActive(targetCanvas);
        const statusKeyAtRequest = assistantStatusResumeKey(statusRef.current);
        const planAtRequest = run.plan;
        const recoveryRequestId = !run.controller ? run.recovery?.requestId : undefined;
        try {
            // 先读 /history 立即渲染当前对话；/sessions 独立异步拉取，避免会话列表扫描阻塞首屏或吞掉已读回的历史。
            const history = await getAssistantHistory(targetCanvas, sessionId, recoveryRequestId);
            if (!isLiveRun(originNamespace, targetCanvas, run) || request !== run.historyRequest) return false;
            const nextSession = history.sessionId || sessionId || null;
            const known = new Set(history.turns.map((turn) => turn.turnId));
            const sameSession = nextSession === run.sessionId;
            const recent = sameSession ? run.turns.filter((turn) => !known.has(turn.turnId)) : [];
            const mergedTurns = mergeAssistantHistoryTurns(history.turns, run.turns, sameSession);
            const now = Date.now();
            const sameRecoverySession = !run.recovery?.sessionId || nextSession === run.recovery.sessionId;
            if (run.recovery?.admitted === true && sameRecoverySession && !history.active && (history.requestStatus === "not_found" || history.requestStatus === "settled")) {
                if (run.recovery.notFoundSince === undefined) {
                    run.recovery = { ...run.recovery, notFoundSince: now };
                }
            } else if (run.recovery?.notFoundSince !== undefined && (Boolean(history.active) || history.requestStatus === "running")) {
                run.recovery = { ...run.recovery, notFoundSince: undefined };
            }
            const recoveryResolution = resolveHistoryRecovery(run.recovery, history, now);
            if (recoveryResolution.kind === "settled") {
                const settledTurn = recoveryResolution.turn;
                if (run.reasoningOpen[ASSISTANT_LIVE_TURN_KEY]) {
                    run.reasoningOpen[settledTurn.turnId] = true;
                    delete run.reasoningOpen[ASSISTANT_LIVE_TURN_KEY];
                }
                clearRunPendingDraft(run);
                run.error = null;
                run.recovery = null;
                run.backgroundActive = false;
                run.supplements = [];
                if (!run.controller) run.streaming = false;
                if (!settledTurn.cancelled && !settledTurn.error) {
                    triggerSoundForCompletedAssistantTurn(settledTurn.turnId);
                }
                await notifyCanvasChanged(targetCanvas, settledTurn.change);
                if (!isLiveRun(originNamespace, targetCanvas, run) || request !== run.historyRequest) return false;
                if (turnMutatedModelConfig(settledTurn.toolCalls)) void hydrateLocalModelConfig().catch(() => undefined);
            } else if (recoveryResolution.kind === "not_admitted" && !run.controller && (!recoveryRequestId || run.recovery?.requestId === recoveryRequestId)) {
                clearRunPendingDraft(run);
                run.recovery = null;
                run.backgroundActive = false;
                run.dispatched = false;
                run.supplements = [];
                run.streaming = false;
                if (run.error === unconfirmedOutcomeText) {
                    run.error = notAdmittedConfirmedText;
                }
            } else if (recoveryResolution.kind === "abandoned" && !run.controller && (!recoveryRequestId || run.recovery?.requestId === recoveryRequestId)) {
                // Admitted turn vanished or settled without a matching turn record after grace:
                // unlock the composer without claiming "未改动画布" or re-enabling blind retry.
                clearRunPendingDraft(run);
                run.recovery = null;
                run.backgroundActive = false;
                run.supplements = [];
                run.streaming = false;
                if (!run.error) {
                    run.error = unconfirmedOutcomeText;
                }
            } else if (history.active) {
                applyHistoryActiveTurn(run, history, nextSession);
                run.lifecycleNotice = assistantLifecycleText(history.active.lifecycle) || "这次创作仍在继续，正在读取最新结果。";
            } else if (!run.controller && run.backgroundActive && history.requestStatus !== "running") {
                run.backgroundActive = false;
                run.streaming = false;
            }
            const canUpdateSession = !run.recovery?.sessionId
                || Boolean(history.active)
                || recoveryResolution.kind === "settled"
                || (Boolean(nextSession) && nextSession === run.recovery.sessionId);
            if (canUpdateSession) {
                run.sessionId = nextSession;
            }
            run.pausedTurnReason = history.pausedTurnReason ?? null;
            run.pausedStatusKey = run.pausedTurnReason ? statusKeyAtRequest : null;
            run.thinkingLevel = history.thinkingLevel ?? null;
            run.contextUsage = history.contextUsage ?? null;
            run.activeMandate = history.activeMandate ?? null;
            if (!history.active) {
                run.pendingApprovals = Array.isArray(history.pendingApprovals) ? history.pendingApprovals : [];
                if (!run.controller) run.toolPreviews = [];
            }
            run.turns = mergedTurns;
            // A history read started before turn_end may omit that newer turn and its plan.
            if (run.plan === planAtRequest) run.plan = recent.length ? recent.at(-1)!.plan ?? null : history.plan ?? null;
            for (const turn of history.turns) {
                if (turn.undone) run.turnStatus[turn.turnId] = { undone: true };
                const key = `${originNamespace}:${targetCanvas}:${nextSession}:${turn.turnId}`;
                if (turn.errorReason === "turn_interrupted" && !observedInterruptions.current.has(key)) {
                    observedInterruptions.current.add(key);
                    if (observedInterruptions.current.size > 500) observedInterruptions.current.delete(observedInterruptions.current.values().next().value!);
                    recordAssistantInterruption(turn, { canvasId: targetCanvas, assistantSessionId: nextSession || undefined });
                }
            }
            run.historyLoaded = true;
            run.historyError = null;
            run.historyHostUnavailable = false;
            void listAssistantSessions(targetCanvas).then((sessionList) => {
                if (!isLiveRun(originNamespace, targetCanvas, run) || request !== run.historyRequest) return;
                run.sessions = sessionList.sessions;
                if (!run.sessionId && canUpdateSession && sessionList.currentSessionId) run.sessionId = sessionList.currentSessionId;
                rerenderIfActive(targetCanvas);
            }).catch(() => undefined);
            void useWorkspaceMultiProjectStore.getState().syncCanvasOrderDecisions(targetCanvas);
            return true;
        } catch (error) {
            if (isLiveRun(originNamespace, targetCanvas, run) && request === run.historyRequest) {
                const hostStillStarting = statusRef.current === null || isAssistantTransientReason(statusRef.current.reason);
                run.historyHostUnavailable = hostStillStarting
                    || (error instanceof ApiError && (error.reason === "host_unreachable" || isAssistantProviderUnreadyReason(error.reason)));
                const hasExistingContent = Boolean(run.turns.length || run.pendingUserText || run.pendingAttachments.length || run.streamed || run.reasoning.length);
                run.historyError = assistantHistoryLoadErrorMessage(error, hasExistingContent);
            }
            return false;
        } finally {
            run.historyInFlight = Math.max(0, run.historyInFlight - 1);
            if (isLiveRun(originNamespace, targetCanvas, run)) {
                if (assistantStatusResumeKey(statusRef.current) !== statusKeyAtRequest) {
                    run.historyNeedsReload = true;
                }
                const shouldFollowUp = run.historyInFlight === 0
                    && openRef.current
                    && activeCanvasRef.current === targetCanvas
                    && (run.historyNeedsReload || request !== run.historyRequest)
                    && shouldAutoLoadHistory(run, statusRef.current);
                run.historyNeedsReload = false;
                rerenderIfActive(targetCanvas);
                if (shouldFollowUp) {
                    queueMicrotask(() => {
                        if (isLiveRun(originNamespace, targetCanvas, run) && openRef.current && activeCanvasRef.current === targetCanvas && run.historyInFlight === 0 && shouldAutoLoadHistory(run, statusRef.current)) {
                            void loadHistory(targetCanvas);
                        }
                    });
                }
            }
        }
    }, [activeCanvasRef, isLiveRun, namespaceRef, notAdmittedConfirmedText, notifyCanvasChanged, openRef, rerenderIfActive, runFor, statusRef, unconfirmedOutcomeText]);

    const prepareHistory = useCallback((targetCanvas: string) => {
        const run = runFor(targetCanvas);
        if (run.historyLoaded || run.streaming || run.sessionBusy) return;
        const pending = preparedHistory.current.get(run);
        if (pending) return pending;
        const request = loadHistory(targetCanvas).finally(() => preparedHistory.current.delete(run));
        preparedHistory.current.set(run, request);
        return request;
    }, [loadHistory, runFor]);

    // 打开面板或切画布时补齐这条画布的历史；已经载入过就不重复拉。
    useEffect(() => {
        if (!effectiveOpen || !canvasId) return;
        let reading = false;
        const timer = setInterval(() => {
            const run = runFor(canvasId);
            if (reading || run.historyInFlight > 0 || run.controller || (!run.backgroundActive && !run.recovery)) return;
            reading = true;
            void loadHistory(canvasId, run.recovery?.sessionId ?? run.sessionId ?? undefined).finally(() => { reading = false; });
        }, 2000);
        return () => clearInterval(timer);
    }, [canvasId, effectiveOpen, loadHistory, runFor]);

    const statusResumeKey = assistantStatusResumeKey(status);
    useEffect(() => {
        if (!effectiveOpen || !canvasId) return;
        const run = runFor(canvasId);
        if (!shouldAutoLoadHistory(run, statusRef.current)) return;
        if (run.historyInFlight > 0) {
            run.historyNeedsReload = true;
            return;
        }
        void loadHistory(canvasId);
    }, [canvasId, effectiveOpen, loadHistory, runFor, statusRef, statusResumeKey]);

    const compactContext = useCallback(async () => {
        const originNamespace = namespaceRef.current;
        const targetCanvas = activeCanvasRef.current;
        const run = runFor(targetCanvas);
        if (run.streaming || run.recovery || run.sessionBusy || run.compacting || !run.sessionId || run.turns.length === 0) return;
        const targetSessionId = run.sessionId;
        run.compacting = true;
        run.compactNotice = null;
        run.error = null;
        rerenderIfActive(targetCanvas);
        try {
            const result = await compactAssistantSession(targetCanvas, targetSessionId);
            if (!isLiveRun(originNamespace, targetCanvas, run) || run.sessionId !== targetSessionId) return;
            if (result.contextUsage !== undefined) run.contextUsage = result.contextUsage ?? null;
            run.compactNotice = result.compacted ? "已压缩较早对话上下文，后续对话会保留关键信息。" : "当前对话较短，暂无需压缩。";
            await loadHistory(targetCanvas, targetSessionId);
        } catch (error) {
            if (!isLiveRun(originNamespace, targetCanvas, run) || run.sessionId !== targetSessionId) return;
            const reason = error instanceof ApiError ? error.reason : undefined;
            run.error = agentAssistantFailureText(reason, "压缩上下文失败，当前对话内容已保留，请稍后再试。");
        } finally {
            run.compacting = false;
            if (isLiveRun(originNamespace, targetCanvas, run)) rerenderIfActive(targetCanvas);
        }
    }, [activeCanvasRef, isLiveRun, loadHistory, namespaceRef, rerenderIfActive, runFor]);

    return { loadHistory, prepareHistory, compactContext };
}
