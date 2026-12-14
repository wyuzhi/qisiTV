import { Button } from "antd";
import type { ReactNode } from "react";

import { AssistantReasoning } from "@/components/ai/message-reasoning";
import { AssistantPublicationEntry } from "@/pages/skills/assistant-publication-entry";
import type { CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import type { AssistantGenerationProposal, CreateAssistantMandateInput } from "@/services/api/agent-assistant";
import type { CanvasNodeData } from "@/types/canvas";
import { CanvasAssistantApprovalCard } from "./canvas-assistant-approval-card";
import { assistantVisibleReply } from "./canvas-assistant-copy";
import type { ProposalLowResSampleAction, ProposalReproposeAction } from "./canvas-assistant-director-actions";
import { CanvasAssistantMcpVisuals } from "./canvas-assistant-mcp-visuals";
import { CanvasAssistantSidebarEmptyState } from "./canvas-assistant-page-launchpad";
import { isAssistantProviderUnreadyReason, isAssistantTransientReason } from "./canvas-assistant-recovery";
import { CanvasAssistantReply } from "./canvas-assistant-reply";
import { CanvasAssistantTurnView, CanvasAssistantUserMessage } from "./canvas-assistant-turn";
import type { AssistantCompareCandidate } from "./canvas-assistant-version-compare";
import { ASSISTANT_LIVE_TURN_KEY, type CanvasAssistantController } from "./use-canvas-assistant";

type Props = {
    assistant: CanvasAssistantController;
    isPage: boolean;
    readOnly: boolean;
    inputReady: boolean;
    composerDisabled: boolean;
    slowStreamingHint: boolean;
    nodes?: CanvasNodeData[];
    references?: readonly CanvasResourceReference[];
    proposalFeedback?: Record<string, string>;
    runningProposalIds?: ReadonlySet<string>;
    continuation?: { pending: boolean; notice: string; stop: () => Promise<void>; refresh: () => void };
    errorElement: ReactNode;
    onLocateNodes: (nodeIds: string[]) => void;
    onOpenInCanvas?: () => void;
    onRunProposal: (proposal: AssistantGenerationProposal, turnId: string, createMandate?: CreateAssistantMandateInput) => void;
    onReproposeProposal?: (action: ProposalReproposeAction) => void;
    onPickEmptyDraft: (prompt: string) => void;
    onRequestLowResSample?: (action: ProposalLowResSampleAction) => void;
    onPickVersionCandidate?: (candidate: AssistantCompareCandidate, action: "upscale" | "proceed") => void;
    onCheckResults?: (nodeIds: string[], prompt?: string) => void;
    onContinueTurn?: () => void;
};

export function CanvasAssistantTranscriptLog({
    assistant,
    isPage,
    readOnly,
    inputReady,
    composerDisabled,
    slowStreamingHint,
    nodes,
    references,
    proposalFeedback,
    runningProposalIds,
    continuation,
    errorElement,
    onLocateNodes,
    onOpenInCanvas,
    onRunProposal,
    onReproposeProposal,
    onPickEmptyDraft,
    onRequestLowResSample,
    onPickVersionCandidate,
    onCheckResults,
    onContinueTurn,
}: Props) {
    const turnCount = assistant.turns.length;
    const generationDisabled = assistant.streaming || assistant.sessionBusy || assistant.compacting || assistant.awaitingReceipt || !assistant.historyLoaded || Boolean(assistant.historyError);
    const interactiveActionsEnabled = !readOnly && inputReady && !assistant.streaming && !assistant.sessionBusy && !assistant.compacting;
    const latestTurn = assistant.turns.at(-1);
    const hasPendingTurn = Boolean(assistant.pendingUserText || assistant.pendingAttachments.length);
    const detailsBeforeFilm = !hasPendingTurn && latestTurn?.outputs?.some(output => output.kind === "video");
    const currentStep = assistant.plan?.items.find(item => item.status === "needs_user" || item.status === "blocked")
        ?? assistant.plan?.items.find(item => item.status === "doing")
        ?? assistant.plan?.items.find(item => item.status === "todo");
    const runDetails = (
        <>
            {assistant.canvasId ? <AssistantPublicationEntry canvasId={assistant.canvasId} turnCount={turnCount} running={assistant.streaming} /> : null}
            {continuation?.notice ? (
                <div className="canvas-assistant-card" aria-label="自动继续状态">
                    <span role="status">{continuation.notice}</span>
                    <div className="canvas-assistant-card-actions">
                        {continuation.pending ? <Button size="small" onClick={() => void continuation.stop()}>停止自动继续</Button> : null}
                        <Button size="small" onClick={continuation.refresh}>重新读取</Button>
                    </div>
                </div>
            ) : currentStep ? (
                <p className="canvas-assistant-meta" role="status">
                    {currentStep.status === "blocked" ? "需要处理" : currentStep.status === "needs_user" ? "待确认" : "当前步骤"} · {currentStep.title}
                    {currentStep.note ? <span> · {currentStep.note}</span> : null}
                </p>
            ) : null}
        </>
    );

    return (
        <>
            {assistant.historyError ? (
                <div className="canvas-assistant-notice" role="status">
                    <span>{assistant.historyError}</span>
                    <div className="canvas-assistant-card-actions">
                        <Button size="small" loading={assistant.historyLoading} onClick={() => void assistant.reloadHistory()}>重新读取</Button>
                        <Button size="small" loading={assistant.statusBusy} onClick={() => void assistant.restartHost()}>重启助手</Button>
                    </div>
                </div>
            ) : !assistant.historyLoaded && !isAssistantProviderUnreadyReason(assistant.status?.reason) ? (
                assistant.status?.reason === "host_starting" ? (
                    <p className="canvas-assistant-meta" role="status">正在启动助手，稍候读取对话…</p>
                ) : !assistant.status || assistant.status.available || isAssistantTransientReason(assistant.status.reason) || assistant.historyLoading ? (
                    <p className="canvas-assistant-meta" role="status">正在读取对话…</p>
                ) : null
            ) : null}

            {!isPage && assistant.historyLoaded && turnCount === 0 && !assistant.pendingUserText && !assistant.pendingAttachments.length ? (
                <CanvasAssistantSidebarEmptyState
                    disabled={composerDisabled || !inputReady}
                    onPickDraft={onPickEmptyDraft}
                />
            ) : null}

            {assistant.turns.map((turn) => (
                <CanvasAssistantTurnView
                    key={turn.turnId}
                    turn={turn}
                    canvasId={assistant.canvasId}
                    sessionId={assistant.sessionId}
                    status={assistant.turnStatus[turn.turnId]}
                    handledProposals={assistant.handledProposals}
                    proposalFeedback={proposalFeedback}
                    runningProposalIds={runningProposalIds}
                    generationDisabled={generationDisabled}
                    hasActiveMandate={Boolean(assistant.activeMandate && assistant.activeMandate.status === "active")}
                    onLocate={onLocateNodes}
                    onOpenInCanvas={onOpenInCanvas}
                    onUndo={(turnId) => void assistant.undoTurn(turnId)}
                    onFork={!readOnly && Boolean(assistant.sessionId?.startsWith("durable:")) ? (turnId) => void assistant.forkSession(turnId) : undefined}
                    onRunProposal={onRunProposal}
                    onReproposeProposal={!readOnly ? onReproposeProposal : undefined}
                    onRequestLowResSample={!readOnly ? onRequestLowResSample : undefined}
                    onPickVersionCandidate={!readOnly ? onPickVersionCandidate : undefined}
                    onRunScriptProposal={(proposal, turnId, alwaysAllow) => void assistant.runScriptProposal(proposal, turnId, alwaysAllow)}
                    runningScriptProposalIds={assistant.runningScriptProposalIds}
                    scriptProposalFeedback={assistant.scriptProposalFeedback}
                    onDismissProposal={assistant.markProposalDismissed}
                    nodes={nodes}
                    references={references}
                    onCheckResults={interactiveActionsEnabled ? onCheckResults : undefined}
                    onContinue={interactiveActionsEnabled && turn === latestTurn ? onContinueTurn : undefined}
                    plan={turn.plan ?? (turn === latestTurn && !hasPendingTurn ? assistant.plan : undefined)}
                    beforeFilm={detailsBeforeFilm && turn === latestTurn ? runDetails : undefined}
                    reasoningOpen={assistant.reasoningOpen[turn.turnId]}
                    onReasoningOpenChange={(open) => assistant.setReasoningOpen(turn.turnId, open)}
                />
            ))}

            {!detailsBeforeFilm ? runDetails : null}

            {hasPendingTurn ? (
                <div className="canvas-assistant-turn">
                    <CanvasAssistantUserMessage text={assistant.pendingUserText || ""} selectedCount={assistant.pendingSelectedNodeIds.length} continuationId={assistant.pendingContinuationId} nodes={nodes} references={references} attachments={assistant.pendingAttachments} />
                    {assistant.awaitingReceipt ? <p className="canvas-assistant-meta" role="status">正在读取这次处理的最终结果，已有内容仍然保留。</p> : null}
                    {/* 正在生成的思考与下面的正文分开显示，默认折叠。 */}
                    <AssistantReasoning segments={assistant.reasoning} open={assistant.reasoningOpen[ASSISTANT_LIVE_TURN_KEY] === true} onOpenChange={(open) => assistant.setReasoningOpen(ASSISTANT_LIVE_TURN_KEY, open)} />
                    {assistantVisibleReply(assistant.streamed || "") ? <CanvasAssistantReply text={assistant.streamed} /> : null}
                    {assistant.liveToolPreviews?.length ? <CanvasAssistantMcpVisuals liveItems={assistant.liveToolPreviews} /> : null}
                    {assistant.supplements.map((item, index) => <div key={index} className="canvas-assistant-supplement">
                        <CanvasAssistantUserMessage text={item.text} selectedCount={0} nodes={nodes} references={references} attachments={item.attachments} />
                        <p className="canvas-assistant-meta" role="status">{item.status === "accepted" ? "助手已收到补充要求。" : item.status === "sending" ? "正在发送补充要求…" : "未能确认收到补充要求。请查看最新回复后再决定是否发送。"}</p>
                    </div>)}
                    {assistant.streaming ? (
                        <>
                            <div className="canvas-assistant-working" role="status" aria-live="polite">
                                <span className="canvas-assistant-working-dots" aria-hidden="true">
                                    <span />
                                    <span />
                                    <span />
                                </span>
                                <span className="canvas-assistant-working-text">{assistant.lifecycleNotice || "助手正在处理…"}</span>
                            </div>
                            {slowStreamingHint && assistant.pendingApprovals.length === 0 ? <p className="canvas-assistant-meta" role="status">思考耗时较长，可在「通用设置 → 网络代理」检查代理设置，也可点击下方停止后重试。</p> : null}
                        </>
                    ) : null}
                </div>
            ) : null}

            {assistant.pendingApprovals.map((approval) => (
                <CanvasAssistantApprovalCard
                    key={approval.proposalId}
                    approval={approval}
                    busy={assistant.decidingApprovalIds.has(approval.proposalId)}
                    disabled={readOnly}
                    feedback={assistant.approvalFeedback[approval.proposalId]}
                    onApproveOnce={(proposalId) => void assistant.approvePendingTool(proposalId)}
                    onApproveMandate={(proposalId, createMandate) => void assistant.approvePendingTool(proposalId, { createMandate })}
                    onReject={(proposalId) => void assistant.rejectPendingTool(proposalId)}
                />
            ))}

            {!assistant.pendingUserText && !assistant.pendingAttachments.length ? assistant.supplements.filter(item => item.status !== "accepted").map((item, index) => (
                <div key={`unconfirmed:${index}`} className="canvas-assistant-supplement">
                    <CanvasAssistantUserMessage text={item.text} selectedCount={0} nodes={nodes} references={references} attachments={item.attachments} />
                    <p className="canvas-assistant-meta" role="status">{item.status === "sending" ? "正在确认补充要求是否收到…" : "未能确认收到补充要求。请查看最新回复后再决定是否发送。"}</p>
                </div>
            )) : null}

            {errorElement}
        </>
    );
}
