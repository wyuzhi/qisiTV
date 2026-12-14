import { useCallback, useRef, useState } from "react";

import { confirmAssistantProduction, confirmAssistantProposalRunnable, createAssistantMandate, type AssistantGenerationProposal, type AssistantProductionMandate, type CreateAssistantMandateInput } from "@/services/api/agent-assistant";
import { ApiError } from "@/services/api/request";
import { armAssistantContinuation, registerAssistantSubmission } from "@/services/api/assistant-continuation";
import { hasUnconfirmedCanvasEdits, refreshLocalCanvasProjectIfChanged } from "@/services/local-workspace-repository";
import { hydrateLocalModelConfig } from "@/services/local-model-config-hydrator";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import type { Skill } from "@/services/api/skills";
import type { CanvasConnection, CanvasNodeData } from "@/types/canvas";

import { executeAssistantProposal } from "./canvas-assistant-proposal-execution";
import { AssistantProposalBlockedError, prepareAssistantProposalSnapshot, type ConfirmedGenerationInputs, type ProposalSourceState } from "./canvas-assistant-proposal-snapshot";
import { recordAssistantProposalCanvasRejection, readAssistantProposalSourceState, readPersistedAssistantProposalSource } from "./canvas-assistant-proposal-source";
import { useCanvasOwnerLifetime } from "./canvas-owner-epoch";
import type { CanvasNodeGenerationOptions } from "./use-canvas-generation-executor";

type GenerateNode = (nodeId: string, mode: "image" | "video", prompt: string, options?: CanvasNodeGenerationOptions) => Promise<unknown>;

type UseCanvasAssistantProposalOptions = {
    projectId: string;
    addedSkills: Skill[];
    nodesRef: { current: CanvasNodeData[] };
    connectionsRef: { current: CanvasConnection[] };
    handledProposals: ReadonlySet<string>;
    markProposalHandled: (proposalId: string) => void;
    handleGenerateNode?: GenerateNode;
    continuationSessionId?: string | null;
    continuePlan?: boolean;
    onContinuationArmed?: () => void;
    onMandateUpdated?: (mandate?: AssistantProductionMandate | null) => void;
};

export function productionConfirmationErrorMessage(error: unknown): string {
    if (error instanceof AssistantProposalBlockedError) {
        return error.message;
    }
    if (error instanceof ApiError) {
        if (error.reason === "continuation_intent_changed") {
            return "要求已更新，请让助手重新提出生成方案。";
        }
        const statusOrCode = error.status !== undefined && error.status >= 400 ? error.status : error.code;
        if (!error.retryable && statusOrCode !== undefined && statusOrCode >= 400 && statusOrCode < 500 && error.message) {
            return error.message;
        }
    }
    return "暂未确认制作是否开始，请重试查询同一方案，不会重复提交已接受的素材。";
}

type PrepareProposalCatchupDeps = {
    hasUnconfirmedEdits?: (canvasId: string) => boolean;
    refreshCanvas?: (canvasId: string) => Promise<unknown>;
    refreshModelConfig?: () => Promise<unknown>;
    readStoreProject?: (canvasId: string) => { revision?: number; summaryOnly?: boolean; nodes: CanvasNodeData[]; connections: CanvasConnection[] } | undefined;
};

/**
 * When the local canvas or model config store merely lags behind the backend revision
 * (with zero unconfirmed edits), refresh once before snapshot verification so Confirm
 * does not falsely reject with `canvas_changed` or `settings_changed`.
 */
export async function prepareProposalSnapshotWithCanvasCatchup(
    proposal: AssistantGenerationProposal,
    canvasId: string,
    readCurrent: () => ProposalSourceState,
    readPersisted: Parameters<typeof prepareAssistantProposalSnapshot>[2],
    deps: PrepareProposalCatchupDeps = {},
): Promise<ConfirmedGenerationInputs> {
    const hasUnconfirmed = deps.hasUnconfirmedEdits ?? hasUnconfirmedCanvasEdits;
    const refreshCanvas = deps.refreshCanvas ?? refreshLocalCanvasProjectIfChanged;
    const refreshModelConfig = deps.refreshModelConfig ?? hydrateLocalModelConfig;
    const readStoreProject = deps.readStoreProject ?? ((id: string) => useCanvasStore.getState().projects.find((item) => item.id === id));
    const initial = readCurrent();
    const expectedRevision = proposal.source?.canvasRevision;
    const expectedModelConfigRevision = proposal.source?.modelConfigRevision;
    let caughtUp: { revision: number; nodes: CanvasNodeData[]; connections: CanvasConnection[] } | null = null;
    if (
        typeof expectedRevision === "number"
        && Number.isSafeInteger(expectedRevision)
        && !initial.canvasHasUnconfirmedEdits
        && !hasUnconfirmed(canvasId)
        && initial.canvasRevision < expectedRevision
    ) {
        await refreshCanvas(canvasId);
        const refreshed = readStoreProject(canvasId);
        if (
            refreshed
            && !refreshed.summaryOnly
            && typeof refreshed.revision === "number"
            && refreshed.revision > initial.canvasRevision
        ) {
            caughtUp = { revision: refreshed.revision, nodes: refreshed.nodes, connections: refreshed.connections };
        }
    }
    const currentModelState = readCurrent();
    if (
        typeof expectedModelConfigRevision === "number"
        && Number.isSafeInteger(expectedModelConfigRevision)
        && !currentModelState.modelConfigHasUnconfirmedEdits
        && currentModelState.modelConfigRevision < expectedModelConfigRevision
    ) {
        await refreshModelConfig();
    }
    return prepareAssistantProposalSnapshot(
        proposal,
        () => {
            const current = readCurrent();
            if (
                caughtUp
                && !current.canvasHasUnconfirmedEdits
                && current.canvasRevision === caughtUp.revision
                && current.nodes === initial.nodes
                && current.connections === initial.connections
            ) {
                return { ...current, nodes: caughtUp.nodes, connections: caughtUp.connections };
            }
            return current;
        },
        readPersisted,
    );
}

type ConfirmProposalOrderDeps = {
    createMandate?: typeof createAssistantMandate;
    armContinuation?: typeof armAssistantContinuation;
    confirmProduction?: typeof confirmAssistantProduction;
    refreshCanvas?: typeof refreshLocalCanvasProjectIfChanged;
};

export async function confirmAssistantProposalOrder(
    params: {
        canvasId: string;
        turnId: string;
        proposal: AssistantGenerationProposal;
        confirmedInputs: ConfirmedGenerationInputs;
        hasNodeGenerator: boolean;
        continuePlan?: boolean;
        sessionId?: string | null;
        mandateInput?: CreateAssistantMandateInput;
        onMandateUpdated?: (mandate?: AssistantProductionMandate | null) => void;
        onContinuationArmed?: () => void;
        onContinuationId?: (id: string) => void;
    },
    deps: ConfirmProposalOrderDeps = {},
) {
    const {
        canvasId,
        turnId,
        proposal,
        confirmedInputs,
        hasNodeGenerator,
        continuePlan,
        sessionId,
        mandateInput,
        onMandateUpdated,
        onContinuationArmed,
        onContinuationId,
    } = params;
    const createMandateFn = deps.createMandate ?? createAssistantMandate;
    const armContinuationFn = deps.armContinuation ?? armAssistantContinuation;
    const confirmProductionFn = deps.confirmProduction ?? confirmAssistantProduction;
    const refreshCanvasFn = deps.refreshCanvas ?? refreshLocalCanvasProjectIfChanged;

    const requiresOrderPath = proposal.kind === "mixed" || proposal.kind === "audio" || !proposal.modelKey?.trim();
    const canConfirmViaOrder = requiresOrderPath || confirmedInputs.nodes
        .filter((node) => proposal.nodeIds.includes(node.id))
        .every((node) => {
            const count = Number(node.metadata?.count ?? 1);
            return (!Number.isFinite(count) || count <= 1)
                && node.metadata?.seedreamMode !== "layers"
                && Number(node.metadata?.seedreamMaxImages ?? 1) <= 1;
        });
    if (!canConfirmViaOrder) {
        if (!hasNodeGenerator) {
            throw new AssistantProposalBlockedError("editor_required");
        }
        if (mandateInput) {
            const created = await createMandateFn(mandateInput);
            if (created.mandate) onMandateUpdated?.(created.mandate);
        }
        if (continuePlan && sessionId) {
            const armed = await armContinuationFn(canvasId, sessionId, turnId, proposal);
            onContinuationId?.(armed.id);
            onContinuationArmed?.();
        }
        return null;
    }
    const result = await confirmProductionFn(canvasId, turnId, proposal, Boolean(continuePlan && sessionId), mandateInput);
    await refreshCanvasFn(canvasId);
    if (result.mandate) onMandateUpdated?.(result.mandate);
    if (result.continuationId) {
        onContinuationId?.(result.continuationId);
        onContinuationArmed?.();
    }
    return result;
}

export function useCanvasAssistantProposal({
    projectId,
    addedSkills,
    nodesRef,
    connectionsRef,
    handledProposals,
    markProposalHandled,
    handleGenerateNode,
    continuationSessionId,
    continuePlan,
    onContinuationArmed,
    onMandateUpdated,
}: UseCanvasAssistantProposalOptions) {
    const claimsRef = useRef(new Set<string>());
    const attemptedProductionsRef = useRef(new Set<string>());
    const [assistantProposalFeedback, setAssistantProposalFeedback] = useState<Record<string, string>>({});
    const [runningProposalIds, setRunningProposalIds] = useState<ReadonlySet<string>>(() => new Set());
    const handledRef = useRef(handledProposals);
    handledRef.current = handledProposals;
    const markHandledRef = useRef(markProposalHandled);
    markHandledRef.current = markProposalHandled;
    const handleGenerateNodeRef = useRef(handleGenerateNode);
    handleGenerateNodeRef.current = handleGenerateNode;
    const addedSkillsRef = useRef(addedSkills);
    addedSkillsRef.current = addedSkills;
    const projectIdRef = useRef(projectId);
    projectIdRef.current = projectId;
    const { lifetime } = useCanvasOwnerLifetime(projectId);

    const runAssistantProposal = useCallback(
        (proposal: AssistantGenerationProposal, turnId: string, createMandate?: CreateAssistantMandateInput) => {
            const owner = lifetime.capture(projectId);
            const generateForThisRun = handleGenerateNodeRef.current;
            const proposalId = proposal.proposalId;
            const sessionId = continuationSessionId;
            let continuationId: string | undefined;
            const mandateInput = createMandate
                ? {
                    ...createMandate,
                    canvasId: createMandate.canvasId || owner.canvasId,
                    ...(createMandate.sessionId || sessionId ? { sessionId: createMandate.sessionId || sessionId || undefined } : {}),
                }
                : undefined;
            setAssistantProposalFeedback((current) => ({ ...current, [proposalId]: "" }));
            setRunningProposalIds((current) => new Set(current).add(proposalId));
            if (proposal.production) {
                if (claimsRef.current.has(proposalId) || handledRef.current.has(proposalId)) {
                    setRunningProposalIds(current => { const next = new Set(current); next.delete(proposalId); return next; });
                    return;
                }
                claimsRef.current.add(proposalId);
                const confirmationKey = `${owner.canvasId}:${turnId}:${proposalId}`;
                void (async () => {
                    if (!attemptedProductionsRef.current.has(confirmationKey)) {
                        await prepareProposalSnapshotWithCanvasCatchup(
                            proposal,
                            owner.canvasId,
                            () => readAssistantProposalSourceState(owner.canvasId, nodesRef.current, connectionsRef.current, addedSkillsRef.current),
                            () => readPersistedAssistantProposalSource(owner.canvasId),
                        );
                    }
                    if (!lifetime.matches(owner, projectIdRef.current)) return;
                    // An unknown HTTP result is recovered using the same immutable
                    // plan. The backend rechecks it and reuses accepted task IDs.
                    attemptedProductionsRef.current.add(confirmationKey);
                    const confirmed = await confirmAssistantProduction(owner.canvasId, turnId, proposal, true, mandateInput);
                    await refreshLocalCanvasProjectIfChanged(owner.canvasId);
                    if (!lifetime.matches(owner, projectIdRef.current)) return;
                    markHandledRef.current(proposalId);
                    onContinuationArmed?.();
                    if (confirmed.mandate) onMandateUpdated?.(confirmed.mandate);
                    setAssistantProposalFeedback(current => ({
                        ...current,
                        [proposalId]: confirmed.mandate
                            ? `已启用本片预算包（上限 ¥${confirmed.mandate.maxAmountCny}），正在按方案制作，后续镜头将在额度内自动推进。`
                            : "正在按已确认方案制作，素材保存后会自动继续。",
                    }));
                })().catch(error => {
                    if (!lifetime.matches(owner, projectIdRef.current)) return;
                    if (error instanceof AssistantProposalBlockedError && error.reason === "canvas_saving") recordAssistantProposalCanvasRejection(owner.canvasId);
                    setAssistantProposalFeedback(current => ({ ...current, [proposalId]: productionConfirmationErrorMessage(error) }));
                }).finally(() => {
                    claimsRef.current.delete(proposalId);
                    setRunningProposalIds(current => { const next = new Set(current); next.delete(proposalId); return next; });
                });
                return;
            }
            void executeAssistantProposal({
                proposal,
                nodes: nodesRef.current,
                claims: claimsRef.current,
                isHandled: handledRef.current.has(proposal.proposalId),
                confirmRunnable: () => confirmAssistantProposalRunnable(turnId, proposal.proposalId, owner.canvasId),
                prepare: async () => {
                    const snapshot = await prepareProposalSnapshotWithCanvasCatchup(
                        proposal,
                        owner.canvasId,
                        () => readAssistantProposalSourceState(owner.canvasId, nodesRef.current, connectionsRef.current, addedSkillsRef.current),
                        () => readPersistedAssistantProposalSource(owner.canvasId),
                    ).catch(error => {
                        if (error instanceof AssistantProposalBlockedError && error.reason === "canvas_saving" && lifetime.matches(owner, projectIdRef.current)) recordAssistantProposalCanvasRejection(owner.canvasId);
                        throw error;
                    });
                    return snapshot;
                },
                confirmOrder: (confirmedInputs) => confirmAssistantProposalOrder({
                    canvasId: owner.canvasId,
                    turnId,
                    proposal,
                    confirmedInputs,
                    hasNodeGenerator: Boolean(generateForThisRun),
                    continuePlan,
                    sessionId,
                    mandateInput,
                    onMandateUpdated,
                    onContinuationArmed,
                    onContinuationId: (id) => { continuationId = id; },
                }),
                generate: generateForThisRun
                    ? (id, kind, prompt, options) => generateForThisRun(id, kind, prompt, { ...options, ...(continuationId ? { onSubmissionPlan: manifest => registerAssistantSubmission(continuationId!, manifest).then(() => undefined) } : {}) })
                    : undefined,
                stillOwns: () => lifetime.matches(owner, projectIdRef.current),
                markHandled: (proposalId) => markHandledRef.current(proposalId),
                notify: (content) => {
                    setAssistantProposalFeedback((current) => ({ ...current, [proposalId]: content }));
                },
            }).finally(() => {
                setRunningProposalIds((current) => {
                    const next = new Set(current);
                    next.delete(proposalId);
                    return next;
                });
            });
        },
        [connectionsRef, lifetime, nodesRef, projectId, continuationSessionId, continuePlan, onContinuationArmed, onMandateUpdated],
    );

    return { runAssistantProposal, assistantProposalFeedback, runningProposalIds };
}
