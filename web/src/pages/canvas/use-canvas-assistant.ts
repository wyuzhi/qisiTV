import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { createClientId } from "@/lib/client-id";
import { isEmbeddedRuntime } from "@/lib/embedded-runtime";
import { emitPluginEvent } from "@/lib/plugins/plugin-events";
import { triggerSoundForCompletedAssistantTurn } from "@/lib/task-completion-sound";
import { ApiError } from "@/services/api/request";
import { getActiveUserScope, onStorageNamespaceChange, scopedLocalStorage } from "@/lib/user-scope";
import { flushModelConfig, getModelConfigPersistenceState } from "@/services/model-config-repository";
import { hydrateLocalModelConfig } from "@/services/local-model-config-hydrator";
import { workspaceCapabilities } from "@/services/workspace-mode";
import { isDesktopStreamingAvailable } from "@/services/workspace-startup-state";
import { saveCanvasForAssistant } from "@/services/assistant-canvas-save";
import { useWorkspaceMultiProjectStore } from "@/stores/use-workspace-multi-project-store";
import {
    agentAssistantFailureText,
    assistantPermissionMode,
    assistantThinkingLevel,
    AgentTurnFailedError,
    AgentChatNotAdmittedError,
    AgentStreamDetachedError,
    cancelAgentChat,
    compactAssistantSession,
    configureAssistantSession,
    createAssistantMandate,
    createAssistantSession,
    getAssistantHistory,
    listAssistantMandates,
    listAssistantSessions,
    observeAssistantTurnStream,
    steerAgentChat,
    submitAssistantTurn,
    type AgentChatReference,
    type AgentTurnEnd,
    type AssistantAttachment,
    type AssistantSkillSelection,
    type AssistantPermissionMode,
    type AssistantThinkingLevel,
    type AssistantTurn,
    type CreateAssistantMandateInput,
} from "@/services/api/agent-assistant";
import { assistantChangedNodeIds, assistantLifecycleText } from "./canvas-assistant-copy";
import { waitForAssistant } from "./assistant-readiness";
import {
    ASSISTANT_DEFAULT_WIDTH,
    ASSISTANT_LIVE_TURN_KEY,
    ASSISTANT_MAX_WIDTH,
    ASSISTANT_MIN_WIDTH,
    ASSISTANT_STOPPED_UNPROCESSED_TEXT,
    PROPOSAL_STORAGE_KEY,
    applyHistoryActiveTurn,
    assistantHistoryLoadErrorMessage,
    assistantStatusResumeKey,
    clampAssistantWidth,
    clearRunPendingDraft,
    createCanvasRun,
    dismissedProposalKey,
    isAssistantProviderUnreadyReason,
    isAssistantTransientReason,
    markStoppedBeforeSend,
    readStoredProposals,
    resolveCanvasRightPanel,
    resolveHistoryRecovery,
    shouldAutoLoadHistory,
    shouldSuppressAssistantHistoryError,
    turnMutatedModelConfig,
    upsertPendingApproval,
    type AssistantTurnStatus,
    type CanvasRightPanel,
    type CanvasRun,
} from "./canvas-assistant-recovery";
import { ASSISTANT_DOCK_MIN_SHELL_WIDTH, useAssistantHostStatus, useCanvasAssistantDockable } from "./use-assistant-host-status";
import { useAssistantMandateActions } from "./use-assistant-mandates";
import { useAssistantSessionActions } from "./use-assistant-sessions";
import { mergeAssistantHistoryTurns, recordAssistantInterruption } from "@/services/diagnostics/assistant-diagnostics";
import { recordDiagnosticEvent } from "@/services/diagnostics/client-diagnostics";

export {
    ASSISTANT_DEFAULT_WIDTH,
    ASSISTANT_DOCK_MIN_SHELL_WIDTH,
    ASSISTANT_LIVE_TURN_KEY,
    ASSISTANT_MAX_WIDTH,
    ASSISTANT_MIN_WIDTH,
    clampAssistantWidth,
    dismissedProposalKey,
    resolveCanvasRightPanel,
    useCanvasAssistantDockable,
    type AssistantTurnStatus,
    type CanvasRightPanel,
};

const OPEN_STORAGE_KEY = "canvas:assistant-open";
const WIDTH_STORAGE_KEY = "canvas:assistant-width";
const PERMISSION_STORAGE_KEY = "canvas:assistant-permission";
const THINKING_STORAGE_KEY = "canvas:assistant-thinking";
const PROPOSAL_MEMORY = 200;
const ASSISTANT_UNCONFIRMED_OUTCOME_TEXT = "这一轮未能确认完成，可能已有改动。请先查看画布并重新读取对话，再决定下一步。";
const ASSISTANT_NOT_ADMITTED_CONFIRMED_TEXT = "这条消息没有被助手受理，未改动画布。请直接重新发送或点击重试。";

function readStoredThinkingLevel(): AssistantThinkingLevel | null {
    const raw = scopedLocalStorage.getItem(THINKING_STORAGE_KEY);
    return raw ? assistantThinkingLevel(raw) : null;
}

type Options = {
    canvasId: string;
    /** 页面模式（如 /create）常驻打开，不读写画布侧栏的展开偏好。 */
    alwaysOpen?: boolean;
    /** 回合落地后画布要立刻拉取最新内容，并把改动过的节点高亮出来。 */
    onCanvasChanged?: (canvasId: string, changedNodeIds: string[]) => Promise<void> | void;
};

/**
 * 画布内助手的全部状态。
 *
 * 每个画布各持一条运行记录：发送时冻结画布归属，异步结果只写回当时那条记录，
 * 切画布不会把回复落到别的画布上。已结束的回合来自服务端历史，刷新页面不丢。
 */
const readStoredOpen = (embedded: boolean) => !embedded && scopedLocalStorage.getItem(OPEN_STORAGE_KEY) !== "0";
const readStoredWidth = () => clampAssistantWidth(Number(scopedLocalStorage.getItem(WIDTH_STORAGE_KEY)) || ASSISTANT_DEFAULT_WIDTH);

export function useCanvasAssistant({ canvasId, alwaysOpen = false, onCanvasChanged }: Options) {
    const embedded = isEmbeddedRuntime();
    const [open, setOpenState] = useState(() => readStoredOpen(embedded));
    const effectiveOpen = alwaysOpen ? !embedded : open;
    const [width, setWidthState] = useState(readStoredWidth);
    const { status, setStatus, statusRef, statusBusy, refreshStatus, restartHost: restartHostStatus } = useAssistantHostStatus(effectiveOpen);
    const [handledProposals, setHandledProposals] = useState<Set<string>>(readStoredProposals);
    const [, forceRender] = useState(0);

    const namespace = useSyncExternalStore(onStorageNamespaceChange, getActiveUserScope, () => "guest");
    const namespaceRef = useRef(namespace);
    namespaceRef.current = namespace;
    const [preferredPermissionMode, setPreferredPermissionMode] = useState(() => assistantPermissionMode(scopedLocalStorage.getItem(PERMISSION_STORAGE_KEY)));
    const [preferredThinkingLevel, setPreferredThinkingLevel] = useState<AssistantThinkingLevel | null>(readStoredThinkingLevel);
    const preferredThinkingLevelRef = useRef<AssistantThinkingLevel | null>(preferredThinkingLevel);
    preferredThinkingLevelRef.current = preferredThinkingLevel;
    const thinkingRequestRef = useRef(0);
    const runsRef = useRef<Map<string, CanvasRun>>(new Map());
    const unmountedRef = useRef(false);
    const observedInterruptions = useRef(new Set<string>());
    const openRef = useRef(effectiveOpen);
    openRef.current = effectiveOpen;
    const activeCanvasRef = useRef(canvasId);
    activeCanvasRef.current = canvasId;
    const onCanvasChangedRef = useRef(onCanvasChanged);
    onCanvasChangedRef.current = onCanvasChanged;
    const notifyCanvasChanged = useCallback(async (targetCanvas: string, change: AssistantTurn["change"]) => {
        const callback = onCanvasChangedRef.current;
        if (!callback) return;
        const targets = change?.canvasChanges?.length
            ? change.canvasChanges.map((changed) => [changed.canvasId, assistantChangedNodeIds(changed)] as const)
            : [[targetCanvas, assistantChangedNodeIds(change)] as const];
        await Promise.allSettled(targets.map(([id, ids]) => Promise.resolve(callback(id, ids))));
    }, []);

    useEffect(() => {
        const prefix = `${namespace}:`;
        for (const [key, run] of runsRef.current) {
            if (key.startsWith(prefix)) continue;
            ++run.historyRequest;
            run.historyInFlight = 0;
            run.controller?.abort();
            runsRef.current.delete(key);
        }
        setOpenState(readStoredOpen(embedded));
        setWidthState(readStoredWidth());
        setHandledProposals(readStoredProposals());
        setPreferredPermissionMode(assistantPermissionMode(scopedLocalStorage.getItem(PERMISSION_STORAGE_KEY)));
        setPreferredThinkingLevel(readStoredThinkingLevel());
    }, [embedded, namespace]);

    const runFor = useCallback((id: string): CanvasRun => {
        const key = `${namespace}:${id}`;
        const existing = runsRef.current.get(key);
        if (existing) return existing;
        const created = createCanvasRun();
        runsRef.current.set(key, created);
        return created;
    }, [namespace]);

    const isLiveRun = useCallback((expectedNs: string, id: string, candidate: CanvasRun) =>
        !unmountedRef.current && namespaceRef.current === expectedNs && runsRef.current.get(`${expectedNs}:${id}`) === candidate, []);

    const rerenderIfActive = useCallback((id: string) => {
        if (!unmountedRef.current && activeCanvasRef.current === id) forceRender((value) => value + 1);
    }, []);

    const setPermissionMode = useCallback((mode: AssistantPermissionMode) => {
        const run = runFor(activeCanvasRef.current);
        if (run.streaming || run.recovery || run.sessionBusy || run.compacting) return;
        const selected = assistantPermissionMode(mode);
        scopedLocalStorage.setItem(PERMISSION_STORAGE_KEY, selected);
        setPreferredPermissionMode(selected);
    }, [runFor]);

    const setThinkingLevel = useCallback(async (level: AssistantThinkingLevel) => {
        const originNamespace = namespaceRef.current;
        const targetCanvas = activeCanvasRef.current;
        const selected = assistantThinkingLevel(level);
        if (!targetCanvas) {
            scopedLocalStorage.setItem(THINKING_STORAGE_KEY, selected);
            setPreferredThinkingLevel(selected);
            return;
        }
        const run = runFor(targetCanvas);
        if (run.streaming || run.recovery || run.sessionBusy || run.compacting) return;
        const previous = run.thinkingLevel;
        const requestSeq = ++thinkingRequestRef.current;
        if (!run.sessionId || !run.sessionId.startsWith("durable:")) {
            scopedLocalStorage.setItem(THINKING_STORAGE_KEY, selected);
            setPreferredThinkingLevel(selected);
            run.thinkingLevel = selected;
            rerenderIfActive(targetCanvas);
            return;
        }
        run.thinkingLevel = selected;
        rerenderIfActive(targetCanvas);
        const targetSessionId = run.sessionId;
        try {
            const configured = await configureAssistantSession(targetCanvas, selected, targetSessionId);
            if (!isLiveRun(originNamespace, targetCanvas, run) || run.sessionId !== targetSessionId || requestSeq !== thinkingRequestRef.current) return;
            const confirmed = configured.thinkingLevel ? assistantThinkingLevel(configured.thinkingLevel) : selected;
            scopedLocalStorage.setItem(THINKING_STORAGE_KEY, confirmed);
            setPreferredThinkingLevel(confirmed);
            run.thinkingLevel = confirmed;
            if (configured.contextUsage !== undefined) run.contextUsage = configured.contextUsage ?? null;
            rerenderIfActive(targetCanvas);
        } catch (error) {
            if (!isLiveRun(originNamespace, targetCanvas, run) || run.sessionId !== targetSessionId || requestSeq !== thinkingRequestRef.current) return;
            run.thinkingLevel = previous;
            const reason = error instanceof ApiError ? error.reason : undefined;
            run.error = agentAssistantFailureText(reason, "暂时没能更新思考深度，请稍后再试。");
            rerenderIfActive(targetCanvas);
        }
    }, [isLiveRun, rerenderIfActive, runFor]);

    useEffect(() => {
        unmountedRef.current = false;
        return () => {
            unmountedRef.current = true;
            for (const [key, run] of runsRef.current) {
                ++run.historyRequest;
                run.historyInFlight = 0;
                // Detach the old browser observer; durable work is stopped only by explicit Stop.
                run.controller?.abort();
                runsRef.current.delete(key);
            }
        };
    }, []);

    const setOpen = useCallback((next: boolean) => {
        if (embedded) return;
        setOpenState(next);
        scopedLocalStorage.setItem(OPEN_STORAGE_KEY, next ? "1" : "0");
    }, [embedded]);

    const setWidth = useCallback((next: number) => {
        const clamped = clampAssistantWidth(next);
        setWidthState(clamped);
        scopedLocalStorage.setItem(WIDTH_STORAGE_KEY, String(clamped));
    }, []);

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
            const recoveryResolution = resolveHistoryRecovery(run.recovery, history);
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
                if (run.error === ASSISTANT_UNCONFIRMED_OUTCOME_TEXT) {
                    run.error = ASSISTANT_NOT_ADMITTED_CONFIRMED_TEXT;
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
    }, [isLiveRun, notifyCanvasChanged, rerenderIfActive, runFor]);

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
    }, [canvasId, effectiveOpen, loadHistory, runFor, statusResumeKey]);

    const send = useCallback(async (text: string, selectedNodeIds: string[], references: AgentChatReference[] = [], input: { attachments?: AssistantAttachment[]; skills?: AssistantSkillSelection[]; permissionMode?: AssistantPermissionMode; canvasId?: string; initialMandate?: CreateAssistantMandateInput } = {}) => {
        if (unmountedRef.current) return;
        const message = text.trim();
        if (!message && !input.attachments?.length) return;
        // 发送时冻结归属：此后即使用户切到别的画布，结果也只写回这条记录。
        const originNamespace = namespaceRef.current;
        const targetCanvas = input.canvasId?.trim() || activeCanvasRef.current;
        if (!targetCanvas) return;
        if (input.canvasId?.trim()) activeCanvasRef.current = targetCanvas;
        const selectedSnapshot = [...selectedNodeIds];
        const referenceSnapshot = references.map((reference) => ({ ...reference }));
        const attachments = (input.attachments || []).map(item => ({ ...item }));
        const skills = (input.skills || []).map(item => ({ ...item }));
        const run = runFor(targetCanvas);
        if (run.streaming) {
            if (!run.dispatched || !run.sessionId || run.supplementBusy) return;
            const supplement = { text: message, attachments, skills, status: "sending" as "sending" | "accepted" | "unconfirmed" };
            run.supplements.push(supplement);
            run.supplementBusy = true;
            rerenderIfActive(targetCanvas);
            try {
                await steerAgentChat(targetCanvas, run.sessionId, message, { attachments, skills, references: referenceSnapshot });
                if (!isLiveRun(originNamespace, targetCanvas, run)) return;
                supplement.status = "accepted";
            } catch {
                if (!isLiveRun(originNamespace, targetCanvas, run)) return;
                supplement.status = "unconfirmed";
            } finally {
                run.supplementBusy = false;
                if (isLiveRun(originNamespace, targetCanvas, run)) rerenderIfActive(targetCanvas);
            }
            return;
        }
        if (run.recovery) return;
        if (run.sessionBusy || run.supplementBusy || run.compacting) return;
        run.compactNotice = null;
        const permissionMode = assistantPermissionMode(input.permissionMode ?? preferredPermissionMode);
        const controller = new AbortController();
        run.pendingUserText = message;
        run.pendingContinuationId = null;
        run.pendingSelectedNodeIds = selectedSnapshot;
        run.pendingAttachments = attachments;
        run.pendingSkills = skills;
        run.pendingPermissionMode = permissionMode;
        run.streamed = "";
        run.reasoning = [];
        delete run.reasoningOpen[ASSISTANT_LIVE_TURN_KEY];
        run.streaming = true;
        run.lifecycleNotice = null;
        run.toolPreviews = [];
        run.supplements = [];
        run.controller = controller;
        run.error = null;
        run.dispatched = false;
        run.backgroundActive = false;
        run.pausedTurnReason = null;
        run.pausedStatusKey = null;
        run.recovery = null;
        run.lastSent = { text: message, selectedNodeIds: selectedSnapshot, references: referenceSnapshot, attachments, skills, permissionMode, ...(input.initialMandate ? { initialMandate: { ...input.initialMandate } } : {}) };
        // A new identity per send: Stop names exactly this one, and a retry is a new request.
        const requestId = createClientId();
        run.requestId = requestId;
        rerenderIfActive(targetCanvas);
        let turnEndPromise: Promise<void> | undefined;
        try {
            if (workspaceCapabilities().local) {
                await saveCanvasForAssistant(targetCanvas);
                await flushModelConfig();
                if (!isLiveRun(originNamespace, targetCanvas, run)) return;
                const persistence = getModelConfigPersistenceState();
                if (persistence.dirty || persistence.status === "error") throw new Error("助手模型还没保存成功，请稍后重试");
            }
            controller.signal.throwIfAborted();
            const ready = await waitForAssistant(controller.signal);
            if (!isLiveRun(originNamespace, targetCanvas, run)) return;
            setStatus(ready);
            if (!run.historyLoaded && !await loadHistory(targetCanvas)) throw new Error("对话还没读回来，请重新读取后再发送");
            if (!isLiveRun(originNamespace, targetCanvas, run)) return;
            if (!run.sessionId) {
                run.sessionId = await createAssistantSession(targetCanvas);
                const preferredThinking = preferredThinkingLevelRef.current;
                if (run.sessionId && preferredThinking) {
                    try {
                        const configured = await configureAssistantSession(targetCanvas, preferredThinking, run.sessionId);
                        if (isLiveRun(originNamespace, targetCanvas, run)) {
                            run.thinkingLevel = configured.thinkingLevel ? assistantThinkingLevel(configured.thinkingLevel) : preferredThinking;
                        }
                    } catch {
                        // 首轮对话继续发送，思考深度使用宿主默认值。
                    }
                }
            }
            if (!isLiveRun(originNamespace, targetCanvas, run)) return;
            if (input.initialMandate && permissionMode !== "read-only" && !run.activeMandate) {
                try {
                    const created = await createAssistantMandate({ ...input.initialMandate, canvasId: targetCanvas, ...(run.sessionId ? { sessionId: run.sessionId } : {}) });
                    if (isLiveRun(originNamespace, targetCanvas, run) && created.mandate) { run.activeMandate = created.mandate; rerenderIfActive(targetCanvas); }
                } catch {
                    if (isLiveRun(originNamespace, targetCanvas, run)) { run.compactNotice = "预算包暂未生效，本轮已按「生成前询问」继续，可在下方执行模式重新开启。"; rerenderIfActive(targetCanvas); }
                }
            }
            if (!isLiveRun(originNamespace, targetCanvas, run)) return;
            controller.signal.throwIfAborted();
            run.recovery = { sessionId: run.sessionId, requestId, admitted: false, knownTurnIds: run.turns.map((turn) => turn.turnId), text: message, selectedNodeIds: selectedSnapshot };
            run.dispatched = true;
            if (run.turns.at(-1)?.errorReason === "turn_interrupted") recordDiagnosticEvent({ category: "task", level: "info", code: "assistant_continue_requested", reason: "manual_followup", message: "用户在助手中断后发送了新的处理请求", requestId, canvasId: targetCanvas, assistantSessionId: run.sessionId || undefined, assistantTurnId: run.turns.at(-1)?.turnId });
            const handleTurnEnd = async (end: AgentTurnEnd) => {
                if (!isLiveRun(originNamespace, targetCanvas, run)) return;
                const turnId = end.turnId || `${targetCanvas}:${Date.now()}`;
                const turn: AssistantTurn = {
                    turnId,
                    requestId: end.requestId || requestId,
                    traceId: end.traceId,
                    continuationId: end.continuationId,
                    permissionMode: assistantPermissionMode(end.permissionMode),
                    userText: message,
                    selectedNodeIds: selectedSnapshot,
                    reply: typeof end.reply === "string" ? end.reply : "",
                    toolCalls: end.toolCalls || [],
                    // 宿主终态是权威值（含空数组）：照它替换，清掉流里可能已经过期的旧内容。
                    // 只有字段确实缺失（旧记录、旧宿主）才退回流里已收到的片段，且这一轮已结束，不再有「正在思考」。
                    reasoning: end.reasoning === undefined ? run.reasoning.map(segment => ({ ...segment, status: "done" as const })) : end.reasoning,
                    change: end.change ?? null,
                    proposals: end.proposals || [],
                    scriptProposals: end.scriptProposals || [],
                    proposalsInvalidated: end.proposalsInvalidated,
                    outputs: end.outputs || [],
                    plan: end.plan ?? null,
                    error: end.error ? agentAssistantFailureText(end.errorReason ?? undefined, "这一轮没有全部完成，请核对已经落地的改动。") : null,
                    errorReason: end.errorReason,
                    rawStopReason: end.rawStopReason,
                    cancelled: Boolean(end.cancelled),
                    supplements: end.supplements || run.supplements.filter(item => item.status === "accepted").map(item => item.text),
                    attachments: end.attachments || attachments,
                    skills: end.skills || skills,
                    supplementInputs: end.supplementInputs || run.supplements.filter(item => item.status === "accepted").map(item => ({ message: item.text, attachments: item.attachments, skills: item.skills })),
                    createdAt: new Date().toISOString(),
                };
                run.turns = [...run.turns, turn];
                // 进行中就被用户展开过：结算后把展开状态转到这条回合上，不折回。
                if (run.reasoningOpen[ASSISTANT_LIVE_TURN_KEY]) run.reasoningOpen[turnId] = true;
                delete run.reasoningOpen[ASSISTANT_LIVE_TURN_KEY];
                recordDiagnosticEvent({ category: "task", level: turn.error ? "warning" : "info", code: "assistant_turn_settled", reason: turn.errorReason || undefined, message: "助手执行回执已记录", requestId, traceId: turn.traceId, canvasId: targetCanvas, assistantSessionId: end.sessionId || run.sessionId || undefined, assistantTurnId: turn.turnId });
                emitPluginEvent("assistant.turnCompleted", { canvasId: targetCanvas ?? undefined, sessionId: end.sessionId || run.sessionId || undefined, turnId: turn.turnId, status: turn.cancelled ? "cancelled" : turn.error ? "failed" : "completed" });
                if (!turn.cancelled && !turn.error) {
                    triggerSoundForCompletedAssistantTurn(turn.turnId);
                }
                run.plan = end.plan ?? null;
                run.recovery = null;
                // 旧 JSONL 会话首次发消息会交接给新的 Durable 会话：后续回合都走它。
                if (end.sessionId && end.sessionId !== run.sessionId) run.sessionId = end.sessionId;
                run.backgroundActive = false;
                run.historyError = null;
                clearRunPendingDraft(run);
                if (turnMutatedModelConfig(turn.toolCalls)) void hydrateLocalModelConfig().catch(() => undefined);
                // 回合结束后立即刷新预算包台账余额，避免用户看到过期的剩余/预留额度。
                void listAssistantMandates(targetCanvas, run.sessionId ?? undefined).then((mandateRes) => {
                    if (!isLiveRun(originNamespace, targetCanvas, run)) return;
                    run.activeMandate = mandateRes.activeMandate ?? null;
                    rerenderIfActive(targetCanvas);
                }).catch(() => {});
                rerenderIfActive(targetCanvas);
                await notifyCanvasChanged(targetCanvas, turn.change);
            };
            const submitted = await submitAssistantTurn(targetCanvas, message, {
                signal: controller.signal,
                selectedNodeIds: selectedSnapshot,
                references: referenceSnapshot,
                sessionId: run.sessionId ?? undefined,
                requestId,
                attachments,
                skills,
                permissionMode,
            });
            if (!isLiveRun(originNamespace, targetCanvas, run)) return;
            const admittedSessionId = submitted.sessionId || run.sessionId;
            run.sessionId = admittedSessionId;
            run.recovery = {
                sessionId: admittedSessionId,
                turnId: submitted.turnId,
                requestId: submitted.requestId || requestId,
                admitted: true,
                knownTurnIds: run.turns.map((turn) => turn.turnId),
                text: message,
                selectedNodeIds: selectedSnapshot,
            };
            rerenderIfActive(targetCanvas);
            if (submitted.status === "settled") {
                if (submitted.record) await handleTurnEnd(submitted.record);
                return;
            }
            if (!isDesktopStreamingAvailable()) {
                run.backgroundActive = true;
                run.lifecycleNotice = "已提交，正在读取最新进度…";
                rerenderIfActive(targetCanvas);
                return;
            }
            await observeAssistantTurnStream(targetCanvas, {
                sessionId: admittedSessionId ?? undefined,
                turnId: submitted.turnId,
                requestId: submitted.requestId || requestId,
            }, {
                onSession: (sessionId) => {
                    if (!isLiveRun(originNamespace, targetCanvas, run)) return;
                    run.sessionId = sessionId;
                    if (run.recovery) run.recovery.sessionId = sessionId;
                    rerenderIfActive(targetCanvas);
                },
                onDelta: (delta) => {
                    if (!isLiveRun(originNamespace, targetCanvas, run)) return;
                    run.streamed += delta;
                    rerenderIfActive(targetCanvas);
                },
                onText: (text) => {
                    if (!isLiveRun(originNamespace, targetCanvas, run)) return;
                    run.streamed = text;
                    rerenderIfActive(targetCanvas);
                },
                onReasoning: (segments) => {
                    if (!isLiveRun(originNamespace, targetCanvas, run)) return;
                    run.reasoning = segments;
                    rerenderIfActive(targetCanvas);
                },
                onPlan: (plan) => {
                    if (!isLiveRun(originNamespace, targetCanvas, run)) return;
                    run.plan = plan;
                    rerenderIfActive(targetCanvas);
                },
                onToolPreviews: (items) => {
                    if (!isLiveRun(originNamespace, targetCanvas, run)) return;
                    run.toolPreviews = items;
                    rerenderIfActive(targetCanvas);
                },
                onLifecycle: (event) => {
                    if (!isLiveRun(originNamespace, targetCanvas, run)) return;
                    run.lifecycleNotice = assistantLifecycleText(event);
                    rerenderIfActive(targetCanvas);
                },
                onApprovalRequired: (approval) => {
                    if (!isLiveRun(originNamespace, targetCanvas, run)) return;
                    run.pendingApprovals = upsertPendingApproval(run.pendingApprovals, approval);
                    run.lifecycleNotice = "等待你确认继续执行。";
                    rerenderIfActive(targetCanvas);
                },
                onHeartbeat: ({ pendingApprovals }) => {
                    if (!isLiveRun(originNamespace, targetCanvas, run) || !Array.isArray(pendingApprovals)) return;
                    run.pendingApprovals = pendingApprovals;
                    if (pendingApprovals.length > 0) run.lifecycleNotice = "等待你确认继续执行。";
                    rerenderIfActive(targetCanvas);
                },
                onTurnEnd: (end) => { turnEndPromise = handleTurnEnd(end); },
            }, controller.signal);
            if (turnEndPromise) await turnEndPromise;
        } catch (streamError) {
            if (turnEndPromise) await turnEndPromise;
            if (!isLiveRun(originNamespace, targetCanvas, run)) return;
            if (controller.signal.aborted && !run.dispatched) {
                // 发出前点了停止：不论停在哪一步（就绪检查、读取对话），都按「没有发出」收尾。
                markStoppedBeforeSend(run);
                rerenderIfActive(targetCanvas);
                return;
            }
            if (streamError instanceof AgentTurnFailedError) {
                // onTurnEnd 已保存真实失败及画布变化，不再额外显示「结果未知」或触发重放。
                run.error = null;
                rerenderIfActive(targetCanvas);
                return;
            }
            // 用户点「停止」会以 AbortError 结束这次请求：这是预期结果，不当成失败。
            const aborted = streamError instanceof DOMException && streamError.name === "AbortError";
            if (streamError instanceof AgentStreamDetachedError) {
                // 只是观察断开，这一轮仍在宿主上：保留已显示内容，在 finally 中读回进度与最终回执。
                run.error = null;
                onCanvasChangedRef.current?.(targetCanvas, []);
                rerenderIfActive(targetCanvas);
                return;
            }
            if (streamError instanceof AgentChatNotAdmittedError) {
                run.dispatched = false;
                run.recovery = null;
            }
            // 停止和断线都先保留已显示的内容；只在读取到本轮回执后替换。
            run.lifecycleNotice = null;
            run.error = aborted ? null : run.dispatched
                ? ASSISTANT_UNCONFIRMED_OUTCOME_TEXT
                : streamError instanceof Error ? streamError.message : String(streamError);
            if (run.dispatched) {
                onCanvasChangedRef.current?.(targetCanvas, []);
            }
            rerenderIfActive(targetCanvas);
        } finally {
            // A new message invalidates older source turns on the server, even
            // if admission later fails. Reset stream transport first so
            // awaitingReceipt updates immediately while generation stays disabled
            // until authoritative readback finishes (without wiping active lifecycle).
            run.streaming = run.backgroundActive;
            run.lifecycleNotice = run.backgroundActive ? run.lifecycleNotice : null;
            run.controller = null;
            run.historyLoaded = false;
            if (isLiveRun(originNamespace, targetCanvas, run)) {
                rerenderIfActive(targetCanvas);
                await loadHistory(targetCanvas, run.sessionId ?? undefined);
            }
        }
    }, [isLiveRun, loadHistory, notifyCanvasChanged, rerenderIfActive, runFor, preferredPermissionMode]);

    // 停止只作用于当前正在查看的画布，不会取消别的画布。
    const stop = useCallback(async () => {
        const originNamespace = namespaceRef.current;
        const targetCanvas = activeCanvasRef.current;
        const run = runFor(targetCanvas);
        const sending = Boolean(run.controller);
        run.controller?.abort();
        if (!run.dispatched) {
            // 还没发出：没有要取消的回合，立刻清掉待发送内容，不等发送流程退出。
            if (sending) { markStoppedBeforeSend(run); rerenderIfActive(targetCanvas); }
            return;
        }
        try {
            const target = run.sessionId && run.requestId ? { sessionId: run.sessionId, requestId: run.requestId } : undefined;
            const hadRecovery = Boolean(run.recovery);
            const turnsBefore = run.turns.length;
            const state = await cancelAgentChat(targetCanvas, target);
            if (!isLiveRun(originNamespace, targetCanvas, run)) return;
            await loadHistory(targetCanvas);
            if (!isLiveRun(originNamespace, targetCanvas, run)) return;
            const settledMatching = Boolean(target?.requestId && run.turns.some((turn) => turn.requestId === target.requestId));
            // The assistant had not started on it and history holds no receipt for it:
            // it will not run, so end the wait here instead of polling for a receipt.
            if (state === "pending" && hadRecovery && !settledMatching && run.turns.length === turnsBefore && !run.backgroundActive && run.requestId === target?.requestId) {
                markStoppedBeforeSend(run, ASSISTANT_STOPPED_UNPROCESSED_TEXT);
                run.dispatched = false;
                rerenderIfActive(targetCanvas);
            }
        } catch (cancelError) {
            if (!isLiveRun(originNamespace, targetCanvas, run)) return;
            run.error = cancelError instanceof Error ? cancelError.message : String(cancelError);
            rerenderIfActive(targetCanvas);
        }
    }, [isLiveRun, loadHistory, rerenderIfActive, runFor]);

    const retryLast = useCallback(() => {
        const run = runFor(activeCanvasRef.current);
        if (!run.lastSent || run.dispatched) return;
        void send(run.lastSent.text, run.lastSent.selectedNodeIds, run.lastSent.references, { attachments: run.lastSent.attachments, skills: run.lastSent.skills, permissionMode: run.lastSent.permissionMode, ...(run.lastSent.initialMandate ? { initialMandate: run.lastSent.initialMandate } : {}) });
    }, [runFor, send]);

    const dismissError = useCallback(() => {
        const run = runFor(activeCanvasRef.current);
        run.error = null;
        if (!run.streaming && !run.backgroundActive) {
            clearRunPendingDraft(run);
            run.recovery = null;
            run.dispatched = false;
        }
        rerenderIfActive(activeCanvasRef.current);
    }, [rerenderIfActive, runFor]);

    /**
     * 展开或收起某个回合的思考区域。
     *
     * 状态按回合记在运行记录里而不是组件里：回合列表重排或流式重渲染都不会丢，
     * 用户展开后也不会被自动折回。`key` 用回合 id，进行中的那一轮用 ASSISTANT_LIVE_TURN_KEY。
     */
    const setReasoningOpen = useCallback((key: string, nextOpen: boolean) => {
        const run = runFor(activeCanvasRef.current);
        if (run.reasoningOpen[key] === nextOpen) return;
        run.reasoningOpen = { ...run.reasoningOpen, [key]: nextOpen };
        rerenderIfActive(activeCanvasRef.current);
    }, [rerenderIfActive, runFor]);

    const rememberProposal = useCallback((key: string) => {
        setHandledProposals((current) => {
            if (current.has(key)) return current;
            const next = new Set(current);
            next.add(key);
            const kept = [...next].slice(-PROPOSAL_MEMORY);
            scopedLocalStorage.setItem(PROPOSAL_STORAGE_KEY, JSON.stringify(kept));
            return new Set(kept);
        });
    }, []);
    const externallyDecidedProposals = useWorkspaceMultiProjectStore((state) => state.decidedProposals);
    const effectiveHandledProposals = useMemo(() => {
        const entries = Object.entries(externallyDecidedProposals);
        if (entries.length === 0) return handledProposals;
        const merged = new Set(handledProposals);
        for (const [id, decision] of entries) {
            merged.add(decision === "reject" ? dismissedProposalKey(id) : id);
        }
        return merged;
    }, [externallyDecidedProposals, handledProposals]);
    const markProposalHandled = useCallback((proposalId: string) => {
        rememberProposal(proposalId);
        void useWorkspaceMultiProjectStore.getState().refreshSummary({ activeCanvasId: activeCanvasRef.current });
    }, [rememberProposal]);
    const markProposalDismissed = useCallback((proposalId: string) => {
        const clean = proposalId.trim();
        if (!clean) return;
        const isBackendOrder = clean.startsWith("gp-") || clean.startsWith("ap-");
        if (!isBackendOrder) {
            rememberProposal(dismissedProposalKey(clean));
            return;
        }
        const targetCanvas = activeCanvasRef.current;
        void useWorkspaceMultiProjectStore
            .getState()
            .decideApprovalInPlace(clean, "reject", targetCanvas ? { canvasId: targetCanvas } : undefined)
            .then((outcome) => {
                if (outcome.ok) {
                    rememberProposal(dismissedProposalKey(clean));
                } else {
                    const run = runFor(targetCanvas);
                    run.error = "未能取消该生成方案，请重试";
                    rerenderIfActive(targetCanvas);
                }
            });
    }, [rememberProposal, rerenderIfActive, runFor]);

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
    }, [isLiveRun, loadHistory, rerenderIfActive, runFor]);

    const {
        startNewSession,
        activateSession,
        forkSession,
        deleteSession,
        undoTurn,
        runScriptProposal,
        runningScriptProposalIds,
        scriptProposalFeedback,
    } = useAssistantSessionActions({
        namespace,
        namespaceRef,
        activeCanvasRef,
        onCanvasChangedRef,
        preferredThinkingLevelRef,
        runFor,
        isLiveRun,
        rerenderIfActive,
        loadHistory,
        rememberProposal,
        onSessionFailure: () => { void refreshStatus(); },
    });

    const {
        decidingApprovalIds,
        approvalFeedback,
        mandateBusy,
        applyActiveMandate,
        refreshMandate,
        createMandate,
        revokeActiveMandate,
        approvePendingTool,
        rejectPendingTool,
    } = useAssistantMandateActions({
        namespaceRef,
        activeCanvasRef,
        runFor,
        isLiveRun,
        rerenderIfActive,
    });

    const restartHost = useCallback(async () => {
        await restartHostStatus();
        const targetCanvas = activeCanvasRef.current;
        if (!unmountedRef.current && targetCanvas && statusRef.current?.available) {
            runFor(targetCanvas).error = null;
            void loadHistory(targetCanvas);
        }
    }, [loadHistory, restartHostStatus, runFor, statusRef]);

    const run = runFor(canvasId);
    const nsPrefix = `${namespace}:`;

    return {
        canvasId,
        open: effectiveOpen,
        setOpen,
        width,
        setWidth,
        status,
        statusBusy,
        modelBusy: statusBusy || [...runsRef.current.entries()].some(([key, item]) => key.startsWith(nsPrefix) && (item.streaming || item.sessionBusy || item.compacting)),
        sessions: run.sessions,
        sessionId: run.sessionId,
        turns: run.turns,
        plan: run.plan,
        activeMandate: run.activeMandate,
        pendingApprovals: run.pendingApprovals,
        liveToolPreviews: run.toolPreviews,
        decidingApprovalIds,
        approvalFeedback,
        mandateBusy,
        applyActiveMandate,
        refreshMandate,
        createMandate,
        revokeActiveMandate,
        approvePendingTool,
        rejectPendingTool,
        historyLoaded: canvasId ? run.historyLoaded : true,
        historyLoading: canvasId ? run.historyInFlight > 0 : false,
        historyError: canvasId ? (shouldSuppressAssistantHistoryError(status, run) ? null : run.historyError) : null,
        sessionBusy: run.sessionBusy,
        reloadHistory: () => { run.error = null; void refreshStatus(); return loadHistory(canvasId); },
        pendingUserText: run.pendingUserText,
        pendingContinuationId: run.pendingContinuationId,
        pendingSelectedNodeIds: run.pendingSelectedNodeIds,
        pendingAttachments: run.pendingAttachments,
        pendingSkills: run.pendingSkills,
        permissionMode: run.streaming || run.recovery ? run.pendingPermissionMode ?? "canvas" : preferredPermissionMode,
        permissionLocked: run.streaming || Boolean(run.recovery) || run.sessionBusy || run.compacting,
        setPermissionMode,
        thinkingLevel: run.thinkingLevel ?? preferredThinkingLevel ?? "low",
        setThinkingLevel,
        contextUsage: run.contextUsage,
        compacting: run.compacting,
        compactNotice: run.compactNotice,
        compactContext,
        streamed: run.streamed,
        reasoning: run.reasoning,
        reasoningOpen: run.reasoningOpen,
        setReasoningOpen,
        streaming: run.streaming,
        lifecycleNotice: run.lifecycleNotice,
        supplements: run.supplements,
        supplementBusy: run.supplementBusy,
        canSupplement: run.streaming && run.dispatched && Boolean(run.sessionId),
        awaitingReceipt: Boolean(run.recovery) && !run.streaming && !run.controller,
        error: run.error,
        canRetry: Boolean(run.lastSent) && !run.dispatched,
        turnStatus: run.turnStatus,
        handledProposals: effectiveHandledProposals,
        markProposalHandled,
        markProposalDismissed,
        runScriptProposal,
        runningScriptProposalIds,
        scriptProposalFeedback,
        send,
        stop,
        retryLast,
        dismissError,
        startNewSession,
        activateSession,
        forkSession,
        deleteSession,
        handleDeleteSession: deleteSession,
        undoTurn,
        restartHost,
    };
}

export type CanvasAssistantController = ReturnType<typeof useCanvasAssistant>;
