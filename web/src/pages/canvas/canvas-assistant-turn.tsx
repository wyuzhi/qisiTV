import { App, Button, Tooltip } from "antd";
import copy from "copy-to-clipboard";
import { ArrowUpRight, Check, Copy, Crosshair, GitBranch, Undo2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { splitMentionText } from "@/components/canvas/canvas-mention-editable-dom";
import { assistantAttachmentMentionReferences, isAssistantVisualAttachment } from "@/services/assistant-attachments";
import { ASSISTANT_PROPOSAL_INVALIDATED_TEXT, ASSISTANT_PROPOSAL_UNDONE_TEXT, agentAssistantFailureText, type AgentToolCall, type AssistantAttachment, type AssistantGenerationProposal, type AssistantPlan, type AssistantScriptProposal, type AssistantTurn, type CreateAssistantMandateInput } from "@/services/api/agent-assistant";
import { CanvasAssistantReply } from "./canvas-assistant-reply";
import { formatMandateCny } from "./canvas-assistant-approval-card";
import { ASSISTANT_UNDONE_INCOMPLETE_TEXT, assistantChangeSummary, assistantChangedNodeIds, assistantOrderTargetLines, assistantProductionProposalParts, assistantProposalConfirmLabel, assistantProposalText, assistantProposalProgress, assistantScriptProposalLines, assistantScriptResultStatusText, assistantTurnCanContinue, assistantUnresolvedFailures, assistantUndoFailureText, assistantVisibleReply, formatAssistantMentionText } from "./canvas-assistant-copy";
import { resolveProposalLowResSampleAction, resolveProposalReproposeAction, type ProposalLowResSampleAction, type ProposalReproposeAction } from "./canvas-assistant-director-actions";
import { ASSISTANT_PROPOSAL_BLOCKED_TEXT } from "./canvas-assistant-proposal-snapshot";
import type { CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import type { CanvasNodeData } from "@/types/canvas";
import { useAssetStore, type Asset } from "@/stores/use-asset-store";
import { dismissedProposalKey, type AssistantTurnStatus } from "./use-canvas-assistant";
import { MANAGED_BEEFTV_CREDENTIAL_REF, modelOptionName, resolveModelChannel, useEffectiveConfig } from "@/stores/use-config-store";
import { isBeefTVAuthenticated } from "@/services/api/beeftv-connection";
import { videoPricingDisplayLines } from "@/lib/video-pricing";
import { CanvasAssistantAttachments, CanvasAssistantAttachmentThumbnails } from "./canvas-assistant-attachments";
import { AssistantFileDeliverableCard, CanvasAssistantFileOutputs, CanvasAssistantVideoOutputs, downloadAssistantProject } from "./canvas-assistant-outputs";
import { CanvasAssistantPlan } from "./canvas-assistant-plan";
import { CanvasAssistantTurnMenu, type AssistantTurnMenuItems } from "./canvas-assistant-turn-menu";
import { CanvasAssistantMediaFacts } from "./canvas-assistant-media-facts";
import { CanvasAssistantMcpVisuals } from "./canvas-assistant-mcp-visuals";
import { resolveTurnComparisonGroup, type AssistantCompareCandidate } from "./canvas-assistant-version-compare";
import { CanvasAssistantVersionCompareCard } from "./canvas-assistant-version-compare-card";
import { AssistantReasoning } from "@/components/ai/message-reasoning";
import { useOptionalBeefTVConnection } from "@/components/layout/beeftv-connection-provider";
import { usePluginSlot } from "@/lib/plugins/slot-registry";
import { formatAssistantDiagnostics } from "@/services/diagnostics/assistant-diagnostics";

type Props = {
    canvasId?: string;
    sessionId?: string | null;
    turn: AssistantTurn;
    status?: AssistantTurnStatus;
    handledProposals: Set<string>;
    proposalFeedback?: Record<string, string>;
    /** Proposals whose 生成 click is still being checked or submitted. */
    runningProposalIds?: ReadonlySet<string>;
    generationDisabled?: boolean;
    hasActiveMandate?: boolean;
    onLocate: (nodeIds: string[]) => void;
    onUndo: (turnId: string) => void;
    onFork?: (turnId: string) => void;
    onRunProposal: (proposal: AssistantGenerationProposal, turnId: string, createMandate?: CreateAssistantMandateInput) => void;
    onReproposeProposal?: (action: ProposalReproposeAction) => void;
    onRequestLowResSample?: (action: ProposalLowResSampleAction) => void;
    onRunScriptProposal?: (proposal: AssistantScriptProposal, turnId: string, alwaysAllowSession: boolean) => void;
    runningScriptProposalIds?: ReadonlySet<string>;
    scriptProposalFeedback?: Record<string, string>;
    onDismissProposal: (proposalId: string) => void;
    onOpenInCanvas?: () => void;
    onContinue?: () => void;
    plan?: AssistantPlan | null;
    beforeFilm?: ReactNode;
    nodes?: CanvasNodeData[];
    references?: readonly CanvasResourceReference[];
    onCheckResults?: (nodeIds: string[]) => void;
    onPickVersionCandidate?: (candidate: AssistantCompareCandidate, action: "upscale" | "proceed") => void;
    /** 思考区域是否展开；展开状态由调用方按回合持有，这里只负责显示。 */
    reasoningOpen?: boolean;
    onReasoningOpenChange?: (open: boolean) => void;
};

export function CanvasAssistantUserMessage({ text, selectedCount, continuationId, attachments = [], nodes, references, assets }: { text: string; selectedCount: number; continuationId?: string | null; attachments?: AssistantAttachment[]; nodes?: readonly CanvasNodeData[]; references?: readonly CanvasResourceReference[]; assets?: readonly Asset[] }) {
    const storeAssets = useAssetStore((state) => state.assets);
    const resolvedAssets = assets ?? (storeAssets.length ? storeAssets : useAssetStore.getState().assets);
    const hasBody = Boolean(text || selectedCount);
    const hasMedia = attachments.some(isAssistantVisualAttachment);
    if (!hasBody && !attachments.length) return null;
    const automatic = Boolean(continuationId);
    return <>
        {hasBody || hasMedia ? <div className="canvas-assistant-user-message">
            {hasMedia ? <CanvasAssistantAttachmentThumbnails attachments={attachments} /> : null}
            {hasBody ? <div className="canvas-assistant-user">
                {automatic ? <span className="canvas-assistant-chip">自动继续</span> : null}
                <span style={{ whiteSpace: "pre-wrap" }}>{automatic ? "生成已结束，继续检查结果和制作。" : splitMentionText(text, assistantAttachmentMentionReferences(attachments)).map((part, index) =>
                    part.type === "text"
                        ? formatAssistantMentionText(part.text, { nodes, references, assets: resolvedAssets })
                        : <span key={index} className="canvas-resource-inline-mention" title={part.reference.text}>@{part.reference.label}</span>
                )}</span>
                {selectedCount > 0 ? <span className="canvas-assistant-meta">{automatic ? `关联了本次生成的 ${selectedCount} 个节点` : `带上了已选的 ${selectedCount} 个节点`}</span> : null}
            </div> : null}
        </div> : null}
        {attachments.length ? <CanvasAssistantAttachments attachments={attachments} /> : null}
    </>;
}

export function CanvasAssistantTurnView({ turn, canvasId, sessionId, status, handledProposals, proposalFeedback, runningProposalIds, generationDisabled, hasActiveMandate, onLocate, onUndo, onFork, onRunProposal, onReproposeProposal, onRequestLowResSample, onRunScriptProposal, runningScriptProposalIds, scriptProposalFeedback, onDismissProposal, onOpenInCanvas, onContinue, nodes, references, onCheckResults, onPickVersionCandidate, plan, beforeFilm, reasoningOpen, onReasoningOpenChange }: Props) {
    const { message } = App.useApp();
    const beefConnection = useOptionalBeefTVConnection()?.connection;
    const activeTeamBillingName = isBeefTVAuthenticated(beefConnection) && beefConnection?.activeTeamId
        ? (beefConnection.activeTeamName || beefConnection.activeTeamId)
        : "";
    const [copiedReply, setCopiedReply] = useState(false);
    const [detailsOpen, setDetailsOpen] = useState(false);
    const detailsRef = useRef<HTMLElement>(null);
    const deliveryMenuTriggerRef = useRef<HTMLButtonElement>(null);
    const downloadingProjects = useRef(new Set<string>());
    const [pickedCandidateId, setPickedCandidateId] = useState<string | null>(null);
    const copyTimerRef = useRef<number | null>(null);
    useEffect(() => () => {
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    }, []);
    useEffect(() => {
        const panel = detailsRef.current;
        if (!detailsOpen || !panel) return;
        const frame = window.requestAnimationFrame(() => {
            panel.focus({ preventScroll: true });
            panel.scrollIntoView({ block: "start", inline: "nearest", behavior: "instant" });
        });
        return () => window.cancelAnimationFrame(frame);
    }, [detailsOpen]);
    const config = useEffectiveConfig();
    const toolCardEntries = usePluginSlot("assistant.toolCard");
    const summary = assistantChangeSummary(turn.change);
    const changedNodeIds = assistantChangedNodeIds(turn.change);
    const comparisonGroup = nodes?.length ? resolveTurnComparisonGroup(turn, nodes) : null;
    const changedCanvasCount = new Set(turn.change?.canvasChanges?.map(item => item.canvasId) || []).size;
    const failedActions = assistantUnresolvedFailures(turn.toolCalls, { nodes, attachments: turn.attachments });
    const undone = Boolean(status?.undone);
    const canContinue = Boolean(turn.error && assistantTurnCanContinue(turn.errorReason));
    // 停下前已经改了画布：保留改动，可在输入框确认后接着做；不自动重发。
    const stoppedWithChanges = Boolean(turn.cancelled && !turn.error && summary && !undone);
    const visibleReplyText = useMemo(() => assistantVisibleReply(turn.reply || ""), [turn.reply]);
    const copyReply = async () => {
        if (!visibleReplyText) return;
        try {
            if (await copy(visibleReplyText)) {
                setCopiedReply(true);
                if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
                copyTimerRef.current = window.setTimeout(() => {
                    copyTimerRef.current = null;
                    setCopiedReply(false);
                }, 1600);
            } else {
                message.error("复制失败");
            }
        } catch {
            message.error("复制失败");
        }
    };
    const copyDiagnostics = async () => {
        try {
            const text = formatAssistantDiagnostics(turn, { canvasId, assistantSessionId: sessionId || undefined, traceId: turn.traceId });
            if (await copy(text)) message.success("排查信息已复制"); else message.error("复制失败，请导出诊断包");
        } catch { message.error("复制失败，请导出诊断包"); }
    };

    const hasFilm = Boolean(turn.outputs?.some(output => output.kind === "video"));
    const compactDelivery = Boolean(turn.outputs?.length);
    const hasMediaChecks = turn.toolCalls?.some(call => call.isError === false && (call.mediaFacts || call.mediaEvidence?.length));
    const proposalEntries = (turn.proposals || []).map((proposal) => {
        const prefix = `proposal:${proposal.proposalId}:`;
        const admittedOnCanvas = Boolean(nodes?.some((node) => (node.metadata?.taskClientOperationId || "").startsWith(prefix)));
        const started = handledProposals.has(proposal.proposalId) || admittedOnCanvas;
        const skipped = handledProposals.has(dismissedProposalKey(proposal.proposalId));
        const progress = started && nodes ? assistantProposalProgress(proposal, nodes) : null;
        const awaitingConfirmation = !started && !skipped && !undone && !turn.proposalsInvalidated;
        const inactiveProposal = !started && !awaitingConfirmation;
        const progressPhase = started ? (progress?.phase ?? "pending") : null;
        const collapsedInCompact = compactDelivery && (inactiveProposal || progressPhase === "done");
        return { proposal, started, skipped, progress, awaitingConfirmation, inactiveProposal, progressPhase, collapsedInCompact };
    });
    const visibleProposals = proposalEntries.filter((entry) => !entry.collapsedInCompact);
    const collapsedProposals = proposalEntries.filter((entry) => entry.collapsedInCompact);
    const hasDetailContent = Boolean(summary || hasMediaChecks || plan?.items.length);
    const hasDetails = hasDetailContent || collapsedProposals.length > 0;
    const deliveryActions: AssistantTurnMenuItems = [];
    if (compactDelivery) {
        if (hasFilm) {
            const projects = turn.outputs?.filter(output => output.kind === "project") ?? [];
            for (const output of projects) deliveryActions.push({
                key: `project:${output.resourceId}`,
                label: projects.length === 1 ? "下载工程" : `下载工程 · ${output.fileName}`,
                onClick: async () => {
                    if (downloadingProjects.current.has(output.resourceId)) return;
                    downloadingProjects.current.add(output.resourceId);
                    try {
                        if (await downloadAssistantProject(output) === "saved") message.success("工程已保存");
                    } catch {
                        message.error("工程下载未完成，请重试");
                    } finally {
                        downloadingProjects.current.delete(output.resourceId);
                    }
                },
            });
        }
        if (summary && !undone) {
            if (changedNodeIds.length) deliveryActions.push({ key: "locate", label: "在画布上查看", onClick: () => onLocate(changedNodeIds) });
            deliveryActions.push({
                key: "undo",
                label: changedCanvasCount > 1 ? `撤销这一轮（${changedCanvasCount} 个画布）` : "撤销这一轮",
                disabled: status?.undoing,
                onClick: () => onUndo(turn.turnId),
            });
        }
        if (visibleReplyText) deliveryActions.push({ key: "copy", label: copiedReply ? "已复制回复" : "复制回复", onClick: () => void copyReply() });
        if (onFork) deliveryActions.push({ key: "fork", label: "分叉试稿", disabled: generationDisabled, onClick: () => onFork(turn.turnId) });
        if (turn.error || turn.cancelled || failedActions.length) deliveryActions.push({ key: "diagnostics", label: "复制排查信息", onClick: () => void copyDiagnostics() });
        if (hasDetails) deliveryActions.push({ key: "details", label: detailsOpen ? "收起本轮详情" : "本轮详情", onClick: () => setDetailsOpen(open => !open) });
    }

    const renderProposalCard = ({
        proposal,
        started,
        skipped,
        progress,
        awaitingConfirmation,
        inactiveProposal,
        progressPhase,
    }: (typeof proposalEntries)[number]) => {
        const selectedModel = proposal.modelKey || proposal.model;
        const resolvedChannel = resolveModelChannel(config, selectedModel);
        const channelProfile = resolvedChannel.modelProfiles?.find((item) => item.model === modelOptionName(selectedModel));
        const isOfficialProposalChannel = resolvedChannel.id === "beeftv" || resolvedChannel.credentialRef === MANAGED_BEEFTV_CREDENTIAL_REF;
        const profile = proposal.kind === "video" ? channelProfile : undefined;
        const configuredModelLabel = channelProfile?.displayName?.trim();
        const running = Boolean(runningProposalIds?.has(proposal.proposalId));
        const productionParts = assistantProductionProposalParts(proposal, awaitingConfirmation, config, nodes, references);
        const orderTargetLines = assistantOrderTargetLines(proposal, awaitingConfirmation, config, nodes, references);
        const legacyProposalNote = !visibleReplyText && proposal.note?.trim() ? proposal.note.trim() : "";
        const statusTone = progressPhase === "failed"
            ? "error"
            : progressPhase === "partial_failed" || progressPhase === "unverified"
                ? "pending"
                : progressPhase === "done"
                    ? "done"
                    : started
                        ? "active"
                        : awaitingConfirmation
                            ? "pending"
                            : "inactive";
        const statusHeading = progressPhase === "failed"
            ? (proposal.regenerate ? "原地重做失败" : "生成失败")
            : progressPhase === "partial_failed"
                ? "部分失败"
                : progressPhase === "unverified"
                    ? (proposal.regenerate ? "原地重做待确认" : "待确认")
                    : progressPhase === "done"
                        ? (proposal.regenerate ? "原地重做完成" : "已完成")
                        : started
                            ? (proposal.regenerate ? "原地重做中" : "生成进行中")
                            : awaitingConfirmation
                                ? (proposal.regenerate ? "待确认 · 原地重做" : proposal.kind === "mixed" ? "待确认 · 多模型方案" : "待确认 · 生成方案")
                                : undone
                                    ? "已撤销"
                                    : skipped
                                        ? "已跳过"
                                        : "已失效";
        const estimateSummary = proposal.production?.estimate ?? proposal.estimate;
        const estimateAmount = estimateSummary?.amount;
        const estimateUnknown = estimateSummary?.unknown ?? 0;
        const estimateBadge = awaitingConfirmation && estimateUnknown === 0 && typeof estimateAmount === "number" && Number.isFinite(estimateAmount) && estimateAmount > 0
            ? `约 ¥${estimateAmount < 0.1 ? Number(estimateAmount.toFixed(4)).toString() : estimateAmount.toFixed(2)}`
            : null;
        const lowResSampleAction = awaitingConfirmation && onRequestLowResSample
            ? resolveProposalLowResSampleAction(proposal, config, nodes)
            : null;
        const reproposeAction = awaitingConfirmation && !running && onReproposeProposal
            ? resolveProposalReproposeAction(proposal, proposalFeedback?.[proposal.proposalId], nodes)
            : null;
        const demoteConfirmButton = Boolean(
            (proposalFeedback?.[proposal.proposalId] === ASSISTANT_PROPOSAL_BLOCKED_TEXT.editor_required && onOpenInCanvas)
            || reproposeAction,
        );
        return (
            <div key={proposal.proposalId} className={`canvas-assistant-card${inactiveProposal ? " canvas-assistant-card-inactive" : ""}`}>
                <div className="canvas-assistant-proposal-head">
                    <span className="canvas-assistant-proposal-status-row">
                        <span className="canvas-assistant-status-dot" data-tone={statusTone} aria-hidden="true" />
                        <span>{statusHeading}</span>
                    </span>
                    <span className="flex items-center gap-1.5">
                        {awaitingConfirmation && activeTeamBillingName && isOfficialProposalChannel ? (
                            <span
                                className="canvas-assistant-status-pill"
                                title={`当前工作于「${activeTeamBillingName}」，本次将从团队共享余额池扣费`}
                            >
                                团队池扣费
                            </span>
                        ) : null}
                        {estimateBadge ? <span className="canvas-assistant-status-pill">{estimateBadge}</span> : null}
                    </span>
                </div>
                {legacyProposalNote ? (
                    <div className="canvas-assistant-proposal-note">
                        {legacyProposalNote.split("\n").map((part, partIndex) => <div key={partIndex} className={part.length > 80 ? "canvas-assistant-pretty-line" : undefined}>{part}</div>)}
                    </div>
                ) : null}
                {productionParts ? (
                    <>
                        <div className="canvas-assistant-proposal-lines">
                            {productionParts.header.split("\n").map((part, partIndex) => <div key={partIndex} className={part.length > 80 ? "canvas-assistant-pretty-line" : undefined}>{part}</div>)}
                        </div>
                        {productionParts.targetLines.length > 0 ? (
                            <details className="canvas-assistant-proposal-details">
                                <summary>{productionParts.summaryLabel}</summary>
                                <div className="canvas-assistant-proposal-targets">
                                    {productionParts.targetLines.map((line, index) => (
                                        <div key={proposal.production?.targets?.[index]?.nodeId || index} className="canvas-assistant-proposal-target">
                                            {line.split("\n").map((part, partIndex) => <div key={partIndex} className={part.length > 80 ? "canvas-assistant-pretty-line" : undefined}>{part}</div>)}
                                        </div>
                                    ))}
                                </div>
                            </details>
                        ) : null}
                        {productionParts.footer ? (
                            <div className="canvas-assistant-meta canvas-assistant-proposal-lines">
                                {productionParts.footer.split("\n").map((part, partIndex) => <div key={partIndex} className={part.length > 80 ? "canvas-assistant-pretty-line" : undefined}>{part}</div>)}
                            </div>
                        ) : null}
                    </>
                ) : (
                    <>
                        <div className="canvas-assistant-proposal-lines">
                            {assistantProposalText(proposal, videoPricingDisplayLines(profile?.videoPricing), awaitingConfirmation, configuredModelLabel, config, nodes, references).split("\n").map((part, partIndex) => <div key={partIndex} className={part.length > 80 ? "canvas-assistant-pretty-line" : undefined}>{part}</div>)}
                        </div>
                        {orderTargetLines.length > 0 ? (
                            <details className="canvas-assistant-proposal-details">
                                <summary>查看 {orderTargetLines.length} 项生成单明细</summary>
                                <div className="canvas-assistant-proposal-targets">
                                    {orderTargetLines.map((line, index) => (
                                        <div key={proposal.targets?.[index]?.nodeId || index} className="canvas-assistant-proposal-target">
                                            {line.split("\n").map((part, partIndex) => <div key={partIndex} className={part.length > 80 ? "canvas-assistant-pretty-line" : undefined}>{part}</div>)}
                                        </div>
                                    ))}
                                </div>
                            </details>
                        ) : null}
                    </>
                )}
                {!skipped && !running && ((!undone && !turn.proposalsInvalidated) || started) && proposalFeedback?.[proposal.proposalId] ? (
                    <>
                        <span className="canvas-assistant-meta" role="status" style={{ overflowWrap: "anywhere" }}>{proposalFeedback[proposal.proposalId]}</span>
                        {proposalFeedback[proposal.proposalId] === ASSISTANT_PROPOSAL_BLOCKED_TEXT.editor_required && onOpenInCanvas ? (
                            <div className="canvas-assistant-card-actions">
                                <Button size="small" type="primary" autoInsertSpace={false} icon={<ArrowUpRight className="size-3.5" />} onClick={onOpenInCanvas}>
                                    前往画布打开
                                </Button>
                            </div>
                        ) : null}
                    </>
                ) : null}
                {started ? (
                    <>
                        <span className="canvas-assistant-meta" role="status">{progress?.text || "已开始生成"}</span>
                        {progress && onCheckResults && !undone && !proposal.production ? <div className="canvas-assistant-card-actions">
                            <Button size="small" disabled={running || !progress.ready} onClick={() => onCheckResults(progress.nodeIds)}>检查结果</Button>
                            <span className="canvas-assistant-meta">填入检查要求后，由你发送。</span>
                        </div> : null}
                    </>
                ) : undone ? (
                    <span className="canvas-assistant-meta">{ASSISTANT_PROPOSAL_UNDONE_TEXT}</span>
                ) : skipped ? (
                    <span className="canvas-assistant-meta">这次没有生成</span>
                ) : turn.proposalsInvalidated ? (
                    <span className="canvas-assistant-meta" role="status">{ASSISTANT_PROPOSAL_INVALIDATED_TEXT}</span>
                ) : (
                    <div className="canvas-assistant-card-actions">
                        {reproposeAction && onReproposeProposal ? (
                            <Button
                                size="small"
                                type="primary"
                                autoInsertSpace={false}
                                disabled={generationDisabled || running}
                                onClick={() => onReproposeProposal(reproposeAction)}
                            >
                                {reproposeAction.label}
                            </Button>
                        ) : null}
                        <Button
                            size="small"
                            type={demoteConfirmButton ? "default" : "primary"}
                            autoInsertSpace={false}
                            loading={running}
                            disabled={generationDisabled}
                            onClick={() => onRunProposal(proposal, turn.turnId)}
                        >
                            {assistantProposalConfirmLabel(proposal)}
                        </Button>
                        {lowResSampleAction && onRequestLowResSample ? (
                            <Button
                                size="small"
                                autoInsertSpace={false}
                                disabled={generationDisabled || running}
                                onClick={() => onRequestLowResSample(lowResSampleAction)}
                            >
                                {lowResSampleAction.label}
                            </Button>
                        ) : null}
                        {!proposal.regenerate && !hasActiveMandate && estimateUnknown === 0 ? (() => {
                            const suggestedCap = typeof proposal.suggestedCapCny === "number" && Number.isFinite(proposal.suggestedCapCny) && proposal.suggestedCapCny > 0
                                ? Math.ceil(proposal.suggestedCapCny)
                                : 20;
                            return (
                                <Button
                                    size="small"
                                    autoInsertSpace={false}
                                    loading={running}
                                    disabled={generationDisabled}
                                    onClick={() => onRunProposal(proposal, turn.turnId, {
                                        maxAmountCny: suggestedCap,
                                        maxUnquotedCount: 0,
                                    })}
                                >
                                    {`批准本片预算包（上限 ${formatMandateCny(suggestedCap)}）`}
                                </Button>
                            );
                        })() : null}
                        <Button size="small" disabled={running} onClick={() => onDismissProposal(proposal.proposalId)}>
                            先不用
                        </Button>
                    </div>
                )}
            </div>
        );
    };

    return (
        <div className="canvas-assistant-turn">
            <CanvasAssistantUserMessage text={turn.userText} selectedCount={turn.selectedNodeIds?.length ?? 0} continuationId={turn.continuationId} attachments={turn.attachments} nodes={nodes} references={references} />
            {/* 思考过程默认折叠，与下面的正文分开；工具活动和改动卡片仍在正文之后。 */}
            <AssistantReasoning segments={turn.reasoning || []} open={Boolean(reasoningOpen)} onOpenChange={(open) => onReasoningOpenChange?.(open)} />
            <CanvasAssistantReply text={visibleReplyText} />
            {turn.supplementInputs?.length ? turn.supplementInputs.map((input, index) => <div key={`supplement:${index}`} className="canvas-assistant-supplement">
                <CanvasAssistantUserMessage text={input.message} selectedCount={0} attachments={input.attachments} nodes={nodes} references={references} />
            </div>) : (turn.supplements || []).map((text, index) => <div key={`supplement:${index}`} className="canvas-assistant-supplement"><CanvasAssistantUserMessage text={text} selectedCount={0} nodes={nodes} references={references} /></div>)}
            {!compactDelivery ? <CanvasAssistantMediaFacts calls={turn.toolCalls || []} nodes={nodes} /> : null}
            <CanvasAssistantMcpVisuals calls={turn.toolCalls || []} />
            {(turn.toolCalls || []).map((call: AgentToolCall, idx: number) => {
                const match = toolCardEntries.find((entry) => entry.payload.toolName === call.tool);
                if (!match) return null;
                const CardComp = match.payload.component as React.ComponentType<Record<string, unknown>>;
                return (
                    <div key={`${call.toolCallId || call.tool}:${idx}`} className="canvas-assistant-card">
                        <CardComp
                            toolName={call.tool}
                            status={call.isError ? "error" : "completed"}
                            isError={Boolean(call.isError)}
                            input={call.args}
                            args={call.args}
                            output={call.mediaFacts ?? call.mediaEvidence}
                            result={call.mediaFacts ?? call.mediaEvidence ?? (call.isError ? { error: call.error } : undefined)}
                            error={call.error}
                        />
                    </div>
                );
            })}
            {turn.outputs?.length ? <CanvasAssistantFileOutputs outputs={turn.outputs} includeProjects={!hasFilm} /> : null}
            {comparisonGroup && !undone ? (
                <CanvasAssistantVersionCompareCard
                    group={comparisonGroup}
                    disabled={generationDisabled}
                    selectedCandidateId={pickedCandidateId}
                    onLocate={onLocate}
                    onPickCandidate={onPickVersionCandidate ? (candidate, action) => {
                        setPickedCandidateId(candidate.node.id);
                        onPickVersionCandidate(candidate, action);
                    } : undefined}
                />
            ) : null}
            {turn.cancelled && stoppedWithChanges ? (
                <div className="canvas-assistant-incomplete" role="status">
                    <strong>这一条已经停下了</strong>
                    <span>停下前的改动保留在画布上。</span>
                    {onContinue ? <>
                        <Button size="small" onClick={onContinue}>继续处理</Button>
                        <span className="canvas-assistant-meta">在输入框里确认或补充要求后发送。</span>
                    </> : null}
                </div>
            ) : turn.cancelled ? <p className="canvas-assistant-meta">这一条已经停下了。</p> : null}
            {turn.error ? (
                <div className={canContinue ? "canvas-assistant-incomplete" : "canvas-assistant-feedback"} role="status">
                    <strong>{canContinue ? "尚未完成" : "这一步没有完成"}</strong>
                    <span className={canContinue ? undefined : "canvas-assistant-failed"}>{undone ? ASSISTANT_UNDONE_INCOMPLETE_TEXT : agentAssistantFailureText(turn.errorReason ?? undefined, "这一轮没有全部完成，请核对已经落地的改动。")}</span>
                    {canContinue && onContinue && !undone ? <>
                        <Button size="small" onClick={onContinue}>继续处理</Button>
                        <span className="canvas-assistant-meta">在输入框里确认或补充要求后发送。</span>
                    </> : null}
                </div>
            ) : null}
            {!compactDelivery && (turn.error || turn.cancelled || failedActions.length > 0) ? <Button size="small" onClick={() => void copyDiagnostics()}>复制排查信息</Button> : null}

            {failedActions.length > 0 ? (
                <div className="canvas-assistant-feedback" role="status">
                    {failedActions.map((text) => (
                        <span key={text} className="canvas-assistant-failed">
                            {text}
                        </span>
                    ))}
                </div>
            ) : null}
            {compactDelivery && status?.undoFailure ? (
                <p className="canvas-assistant-meta" role="status">{changedCanvasCount > 1 && status.undoFailure === "canvas_changed"
                    ? "其中一个画布后来又改过，这一轮未撤销。" : assistantUndoFailureText(status.undoFailure)}</p>
            ) : null}

            {summary && !compactDelivery ? (
                <div className="canvas-assistant-change">
                    <strong>{summary}</strong>
                    {undone ? (
                        <span className="canvas-assistant-meta">{changedCanvasCount > 1 ? "已撤销这一轮全部画布改动" : "已撤销"}</span>
                    ) : (
                        <>
                            {changedCanvasCount > 1 ? <span className="canvas-assistant-meta">撤销会恢复这 {changedCanvasCount} 个画布本轮的全部改动。</span> : null}
                            <div className="canvas-assistant-card-actions">
                                {changedNodeIds.length > 0 ? (
                                    <Button type="text" size="small" icon={<Crosshair className="size-3.5" />} onClick={() => onLocate(changedNodeIds)}>
                                        在画布上查看
                                    </Button>
                                ) : null}
                                <Button type="text" size="small" icon={<Undo2 className="size-3.5" />} loading={status?.undoing} onClick={() => onUndo(turn.turnId)}>
                                    撤销这一轮
                                </Button>
                            </div>
                            {status?.undoFailure ? <span className="canvas-assistant-meta">{changedCanvasCount > 1 && status.undoFailure === "canvas_changed" ? "其中一个画布后来又改过，这一轮未撤销。" : assistantUndoFailureText(status.undoFailure)}</span> : null}
                        </>
                    )}
                </div>
            ) : null}

            {visibleProposals.map(renderProposalCard)}

            {(turn.scriptProposals || []).map((proposal) => {
                const running = Boolean(runningScriptProposalIds?.has(proposal.proposalId)) || proposal.status === "running";
                const finished = proposal.status === "completed" || proposal.status === "failed" || proposal.status === "cancelled" || Boolean(proposal.result);
                const skipped = handledProposals.has(dismissedProposalKey(proposal.proposalId)) || proposal.status === "skipped";
                const awaitingConfirmation = !finished && !running && !skipped && !undone && !turn.proposalsInvalidated;
                const lines = assistantScriptProposalLines(proposal, awaitingConfirmation);
                const feedback = scriptProposalFeedback?.[proposal.proposalId] || proposalFeedback?.[proposal.proposalId];
                const hasOutput = Boolean(proposal.result && (proposal.result.stdout || proposal.result.stderr));
                return (
                    <div key={proposal.proposalId} className="canvas-assistant-card">
                        <div className="canvas-assistant-proposal-lines">
                            {lines.map((line, index) => (
                                <div key={index} className={line.length > 80 ? "canvas-assistant-pretty-line" : undefined}>{line}</div>
                            ))}
                        </div>
                        {feedback ? <span className="canvas-assistant-meta" role="status" style={{ overflowWrap: "anywhere" }}>{feedback}</span> : null}
                        {finished ? (
                            <>
                                <span className="canvas-assistant-meta" role="status">{assistantScriptResultStatusText(proposal)}</span>
                                {proposal.result?.outputFiles?.length ? (
                                    <div className="space-y-1.5">
                                        {proposal.result.outputFiles.map((file, idx) => (
                                            <AssistantFileDeliverableCard
                                                key={file.resourceId || `${file.path}:${idx}`}
                                                title="脚本产出文件"
                                                resourceId={file.resourceId}
                                                fileName={file.path.split("/").pop() || file.path}
                                                mimeType={file.mimeType}
                                                bytes={file.size}
                                            />
                                        ))}
                                    </div>
                                ) : null}
                                {hasOutput ? (
                                    <details className="canvas-assistant-proposal-details">
                                        <summary>查看脚本输出</summary>
                                        <div className="canvas-assistant-proposal-targets">
                                            {proposal.result?.stdout ? (
                                                <div className="canvas-assistant-proposal-target">
                                                    <div className="canvas-assistant-meta">标准输出：</div>
                                                    <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", margin: 0 }}>{proposal.result.stdout}</pre>
                                                </div>
                                            ) : null}
                                            {proposal.result?.stderr ? (
                                                <div className="canvas-assistant-proposal-target">
                                                    <div className="canvas-assistant-meta">错误输出：</div>
                                                    <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", margin: 0 }}>{proposal.result.stderr}</pre>
                                                </div>
                                            ) : null}
                                        </div>
                                    </details>
                                ) : null}
                            </>
                        ) : running ? (
                            <span className="canvas-assistant-meta" role="status">正在运行脚本…</span>
                        ) : undone ? (
                            <span className="canvas-assistant-meta">这一轮已撤销，不会运行脚本。</span>
                        ) : skipped ? (
                            <span className="canvas-assistant-meta">这次没有运行脚本</span>
                        ) : turn.proposalsInvalidated ? (
                            <span className="canvas-assistant-meta" role="status">已失效，请让助手重新提出脚本运行请求。</span>
                        ) : (
                            <div className="canvas-assistant-card-actions">
                                <Button size="small" type="primary" autoInsertSpace={false} loading={running} disabled={generationDisabled} onClick={() => onRunScriptProposal?.(proposal, turn.turnId, false)}>
                                    运行脚本
                                </Button>
                                <Button size="small" disabled={generationDisabled || running} onClick={() => onRunScriptProposal?.(proposal, turn.turnId, true)}>
                                    本对话始终允许
                                </Button>
                                <Button size="small" disabled={running} onClick={() => onDismissProposal(proposal.proposalId)}>
                                    先不用
                                </Button>
                            </div>
                        )}
                    </div>
                );
            })}

            {!compactDelivery && (visibleReplyText || onFork) ? (
                <div className="canvas-assistant-turn-actions">
                    {visibleReplyText ? (
                        <Tooltip title={copiedReply ? "已复制回复" : "复制回复"}>
                            <button
                                type="button"
                                className="canvas-assistant-micro-btn"
                                aria-label="复制回复"
                                onClick={() => void copyReply()}
                            >
                                {copiedReply ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                                <span>{copiedReply ? "已复制" : "复制"}</span>
                            </button>
                        </Tooltip>
                    ) : null}
                    {onFork ? (
                        <Tooltip title="从这一轮分出新分支试稿，保留当前对话不变">
                            <button
                                type="button"
                                className="canvas-assistant-micro-btn"
                                aria-label="从此处分叉试稿"
                                disabled={generationDisabled}
                                onClick={() => onFork(turn.turnId)}
                            >
                                <GitBranch size={13} aria-hidden="true" />
                                <span>分叉试稿</span>
                            </button>
                        </Tooltip>
                    ) : null}
                </div>
            ) : null}
            {beforeFilm}
            {compactDelivery && !hasFilm && deliveryActions.length > 0 ? <div className="canvas-assistant-film-actions"><CanvasAssistantTurnMenu items={deliveryActions} triggerRef={deliveryMenuTriggerRef} /></div> : null}
            {compactDelivery && detailsOpen && hasDetails ? (
                <section ref={detailsRef} tabIndex={-1} className="canvas-assistant-card canvas-assistant-delivery-details" aria-label="本轮详情">
                    <div className="canvas-assistant-film-heading">
                        <strong>本轮详情</strong>
                        <Button type="text" size="small" onClick={() => {
                            deliveryMenuTriggerRef.current?.focus();
                            setDetailsOpen(false);
                        }}>收起</Button>
                    </div>
                    {summary ? <p className="canvas-assistant-meta">{summary}{undone ? " · 已撤销" : ""}</p> : null}
                    {summary && !undone && changedCanvasCount > 1 ? <p className="canvas-assistant-meta">撤销会恢复这 {changedCanvasCount} 个画布本轮的全部改动。</p> : null}
                    <CanvasAssistantPlan plan={plan} />
                    <CanvasAssistantMediaFacts calls={turn.toolCalls || []} nodes={nodes} />
                    {collapsedProposals.map(renderProposalCard)}
                </section>
            ) : null}
            {hasFilm && turn.outputs ? <CanvasAssistantVideoOutputs outputs={turn.outputs} items={deliveryActions} menuTriggerRef={deliveryMenuTriggerRef} /> : null}
        </div>
    );
}
