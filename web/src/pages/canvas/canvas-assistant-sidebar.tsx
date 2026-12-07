import { createClientId } from "@/lib/client-id";
import { Button } from "antd";
import { ArrowRight, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { CreativeBibleDrawer } from "@/components/project/creative-bible-drawer";
import { AppDrawer } from "@/components/ui/product/app-drawer";
import { assetLibraryQueryKey, assetPickerQueryKey } from "@/components/assets/asset-view-session";
import { appQueryClient } from "@/lib/query-client";
import { insertCanvasNodeTokensInDraft } from "@/lib/canvas/canvas-node-dnd";
import { collectAssistantSelectedNodeIds, referencedAssetIdsInPrompt, type CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import type { ProviderExternalAssetSnapshot } from "@/lib/provider-external-assets";
import type { AssistantAttachment, AssistantGenerationProposal, AssistantSkillSelection, AssistantPlan, CreateAssistantMandateInput } from "@/services/api/agent-assistant";
import type { CanvasNodeData } from "@/types/canvas";
import { listAddedSkills, type Skill } from "@/services/api/skills";
import { SkillInstallModal } from "@/pages/skills/skill-install-modal";
import { AssistantPublicationEntry } from "@/pages/skills/assistant-publication-entry";
import {
    attachmentRangeError,
    readAssistantInputDraft,
    resolveAssistantExternalChatReferences,
    resolveCanvasReferenceForAssistant,
    saveAssistantInputDraft,
    snapshotFromExternalMentionReference,
    uploadAssistantAttachment,
    type AssistantInputDraft,
} from "@/services/assistant-attachments";
import { CanvasAssistantAttachments } from "./canvas-assistant-attachments";
import { ASSISTANT_CONTINUE_PROMPT, ASSISTANT_CHECK_RESULTS_PROMPT, appendAssistantDraft, assistantSkillLabel, assistantStatusNotice, assistantVisibleReply } from "./canvas-assistant-copy";
import {
    DIRECTOR_STYLE_STARTERS,
    type AssistantComposerRequest,
    type DirectorStyleStarter,
    type ProposalLowResSampleAction,
} from "./canvas-assistant-director-actions";
import { CanvasAssistantComposer } from "./canvas-assistant-composer";
import { CanvasAssistantHeader } from "./canvas-assistant-header";
import { CanvasAssistantApprovalCard, CanvasAssistantMandateBar } from "./canvas-assistant-approval-card";
import { CanvasAssistantMcpVisuals } from "./canvas-assistant-mcp-visuals";
import { CanvasAssistantReply, CanvasAssistantTurnView, CanvasAssistantUserMessage } from "./canvas-assistant-turn";
import { buildCandidatePickPrompt, type AssistantCompareCandidate } from "./canvas-assistant-version-compare";
import { AssistantReasoning } from "@/components/ai/message-reasoning";
import { usePluginSlot } from "@/lib/plugins/slot-registry";
import { ASSISTANT_LIVE_TURN_KEY, ASSISTANT_MAX_WIDTH, ASSISTANT_MIN_WIDTH, type CanvasAssistantController } from "./use-canvas-assistant";
import { isAssistantProviderUnreadyReason } from "./canvas-assistant-recovery";
import { CanvasAssistantPageLaunchpad, CanvasAssistantSidebarEmptyState, type AssistantPageStarter } from "./canvas-assistant-page-launchpad";
import "./canvas-assistant-sidebar.css";

export type { AssistantPageStarter };

type Props = {
    assistant: CanvasAssistantController;
    canvasTitle: string;
    dockable: boolean;
    readOnly: boolean;
    selectedNodeIds: string[];
    references: CanvasResourceReference[];
    onLocateNodes: (nodeIds: string[]) => void;
    onOpenInCanvas?: () => void;
    onRunProposal: (proposal: AssistantGenerationProposal, turnId: string, createMandate?: CreateAssistantMandateInput) => void;
    onOpenModelSettings: () => void;
    proposalFeedback?: Record<string, string>;
    runningProposalIds?: ReadonlySet<string>;
    nodes?: CanvasNodeData[];
    continuation?: { pending: boolean; notice: string; stop: () => Promise<void>; refresh: () => void };
    layout?: "sidebar" | "page";
    heroEyebrow?: ReactNode;
    heroTitle?: string;
    heroSubtitle?: string;
    pageStarters?: readonly AssistantPageStarter[];
    initialPrompt?: string;
    initialSkillId?: string;
    pageHeaderActions?: ReactNode;
    onEnsureCanvas?: (input: { text: string; skills: AssistantSkillSelection[]; starterTitle?: string }) => Promise<string>;
    onSkillsLoaded?: (skills: Skill[]) => void;
    pendingComposerRequest?: AssistantComposerRequest | null;
    onConsumeComposerRequest?: (requestId: number) => void;
    nodeDropActive?: boolean;
    onSetPrimaryVersion?: (nodeId: string) => void;
    onSetBatchPrimary?: (child: CanvasNodeData) => void;
};

const CREATE_LAUNCHPAD_DRAFT_KEY = "__create_launchpad__";

function skillSelectionFromSkill(skill: Skill): AssistantSkillSelection {
    return {
        skillId: skill.skillId,
        versionId: skill.versionId,
        contentHash: skill.contentHash,
        skillName: skill.skillName,
        version: skill.version,
    };
}

const PLAN_STATUS_TEXT: Record<AssistantPlan["items"][number]["status"], string> = { todo: "待做", doing: "进行中", done: "已完成", needs_user: "等待确认", blocked: "需要处理" };

export function CanvasAssistantPlan({ plan }: { plan: AssistantPlan | null | undefined }) {
    if (!plan?.items.length) return null;
    return <details className="canvas-assistant-card canvas-assistant-plan" open aria-label="当前制作计划">
        <summary>步骤进度 · {plan.items.filter(item => item.status === "done").length}/{plan.items.length}</summary>
        {plan.goal ? <p>{plan.goal}</p> : null}
        <ol>{plan.items.map(item => <li key={item.id}>
            <span>{item.title}</span><span className="canvas-assistant-meta">{PLAN_STATUS_TEXT[item.status]}</span>
            {item.note ? <span className="canvas-assistant-meta canvas-assistant-plan-note">{item.note}</span> : null}
        </li>)}</ol>
    </details>;
}

export function CanvasAssistantSidebar(props: Props) {
    const { assistant, dockable, readOnly, selectedNodeIds, references, onLocateNodes, onRunProposal, onOpenModelSettings } = props;
    const isPage = props.layout === "page";
    const [draft, setDraft] = useState("");
    const draftRef = useRef(draft);
    draftRef.current = draft;
    const [attachments, setAttachments] = useState<AssistantAttachment[]>([]);
    const [externalReferences, setExternalReferences] = useState<Record<string, ProviderExternalAssetSnapshot>>({});
    const [selectedSkills, setSelectedSkills] = useState<AssistantSkillSelection[]>([]);
    const [pendingMandateDraft, setPendingMandateDraft] = useState<CreateAssistantMandateInput | null>(null);
    const [uploads, setUploads] = useState<{ id: string; file: File; busy: boolean; error?: string }[]>([]);
    const attachmentCount = useRef(0);
    attachmentCount.current = attachments.length + uploads.length;
    const [inputError, setInputError] = useState("");
    const [draftLoaded, setDraftLoaded] = useState(false);
    const [draftReadAttempt, setDraftReadAttempt] = useState(0);
    const [loadedDraftIdentity, setLoadedDraftIdentity] = useState<string | null>(null);
    const draftWriteVersion = useRef(0);
    const [skillsOpen, setSkillsOpen] = useState(false);
    const [bibleOpen, setBibleOpen] = useState(false);
    const [sessionsMenuOpen, setSessionsMenuOpen] = useState(false);
    const [skillInstallOpen, setSkillInstallOpen] = useState(false);
    const [skillInstallGeneration, setSkillInstallGeneration] = useState(0);
    const [referencePickerOpen, setReferencePickerOpen] = useState(false);
    const [availableSkills, setAvailableSkills] = useState<Skill[]>([]);
    const [skillsLoading, setSkillsLoading] = useState(false);
    const [skillsError, setSkillsError] = useState("");
    const [activeStarterId, setActiveStarterId] = useState<string | null>(null);
    const [requestedSkillId, setRequestedSkillId] = useState("");
    const [creatingCanvas, setCreatingCanvas] = useState(false);
    const [composerCaretRequest, setComposerCaretRequest] = useState<{ offset: number; key: number } | null>(null);
    const creatingCanvasGenRef = useRef(0);
    const mountedRef = useRef(true);
    const appliedInitialQueryRef = useRef("");
    const inputGeneration = useRef(0);
    const draftIdentity = assistant.canvasId || (isPage ? CREATE_LAUNCHPAD_DRAFT_KEY : "");
    const [selectionAttached, setSelectionAttached] = useState(true);
    const [resultSelection, setResultSelection] = useState<AssistantInputDraft["resultSelection"]>(null);
    const [activeSidePanelId, setActiveSidePanelId] = useState<string>("assistant");
    const lastConsumedComposerRequestIdRef = useRef<number | null>(null);
    const liveNodeIds = props.nodes ? new Set(props.nodes.map((node) => node.id)) : null;
    const rawResultNodeIds = assistant.sessionId && resultSelection?.sessionId === assistant.sessionId ? resultSelection.nodeIds : [];
    const resultNodeIds = liveNodeIds ? rawResultNodeIds.filter((id) => liveNodeIds.has(id)) : rawResultNodeIds;
    const logRef = useRef<HTMLDivElement | null>(null);
    const sidebarRef = useRef<HTMLDivElement | null>(null);
    const followLatestRef = useRef(true);
    const mediaReferences = references.filter(item => ["image", "video", "audio"].includes(item.kind));

    const onSkillsLoadedRef = useRef(props.onSkillsLoaded);
    onSkillsLoadedRef.current = props.onSkillsLoaded;

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            inputGeneration.current += 1;
        };
    }, []);

    useEffect(() => {
        const generation = ++inputGeneration.current;
        setDraftLoaded(false); setLoadedDraftIdentity(null); setDraft(""); setAttachments([]); setExternalReferences({}); setSelectedSkills([]); setPendingMandateDraft(null); setResultSelection(null); setUploads([]); setInputError(""); setSkillsOpen(false); setSkillInstallOpen(false); setReferencePickerOpen(false); setActiveStarterId(null); setRequestedSkillId(""); setBibleOpen(false); setCreatingCanvas(false);
        if (!isPage) setAvailableSkills([]);
        void readAssistantInputDraft(draftIdentity).then(saved => {
            if (generation !== inputGeneration.current) return;
            if (saved) {
                setDraft(saved.text || "");
                setAttachments(saved.attachments || []);
                setExternalReferences(saved.externalReferences || {});
                setSelectedSkills(saved.skills || []);
                setResultSelection(saved.resultSelection ?? null);
                setRequestedSkillId(isPage ? saved.requestedSkillId || "" : "");
            }
            setDraftLoaded(true);
            setLoadedDraftIdentity(draftIdentity);
        }).catch(() => { if (generation === inputGeneration.current) { setInputError("暂时无法读取未发送的素材，请重新添加。"); setDraftLoaded(true); } });
    }, [draftIdentity, draftReadAttempt, isPage]);

    useEffect(() => {
        if (!draftLoaded || loadedDraftIdentity !== draftIdentity) return;
        const generation = inputGeneration.current;
        const version = ++draftWriteVersion.current;
        void saveAssistantInputDraft(draftIdentity, { text: draft, attachments, skills: selectedSkills, externalReferences, requestedSkillId, resultSelection })
            .catch(() => { if (generation === inputGeneration.current && version === draftWriteVersion.current) setInputError("未发送内容暂时无法保存，请保持窗口打开。"); });
    }, [attachments, draft, draftIdentity, draftLoaded, externalReferences, loadedDraftIdentity, selectedSkills, requestedSkillId, resultSelection]);

    const upload = useCallback(async (id: string, file: File) => {
        const generation = inputGeneration.current;
        setUploads(items => items.map(item => item.id === id ? { ...item, busy: true, error: undefined } : item));
        try {
            const attachment = await uploadAssistantAttachment(file, id);
            if (generation !== inputGeneration.current) return;
            if (attachment.kind !== "file") {
                void appQueryClient.invalidateQueries({ queryKey: assetLibraryQueryKey() });
                void appQueryClient.invalidateQueries({ queryKey: assetPickerQueryKey() });
            }
            setAttachments(items => [...items, attachment]); setUploads(items => items.filter(item => item.id !== id));
        } catch (error) {
            if (generation !== inputGeneration.current) return;
            setUploads(items => items.map(item => item.id === id ? { ...item, busy: false, error: error instanceof Error ? error.message : "上传没有完成" } : item));
        }
    }, []);

    const addFiles = useCallback((files: File[]) => {
        if (readOnly || !draftLoaded || loadedDraftIdentity !== draftIdentity) return;
        if (attachmentCount.current + files.length > 16) { setInputError("一次最多添加 16 个文件或素材"); return; }
        setInputError("");
        attachmentCount.current += files.length;
        const entries = files.map(file => ({ id: createClientId(), file, busy: true }));
        setUploads(items => [...items, ...entries]);
        entries.forEach(item => void upload(item.id, item.file));
    }, [attachments.length, draftIdentity, draftLoaded, loadedDraftIdentity, readOnly, upload, uploads.length]);

    const loadSkills = useCallback(async () => {
        setSkillsLoading(true);
        setSkillsError("");
        try {
            const data = await listAddedSkills();
            if (!mountedRef.current) return;
            const added = data.skills.filter(skill => skill.status === 1 && skill.isAdded);
            setAvailableSkills(added);
            onSkillsLoadedRef.current?.(added);
        } catch {
            if (!mountedRef.current) return;
            setSkillsError("没有读到已安装技能，请重试。");
        } finally {
            if (mountedRef.current) setSkillsLoading(false);
        }
    }, []);

    useEffect(() => {
        if (!isPage) return;
        void loadSkills();
    }, [isPage, loadSkills]);

    useEffect(() => {
        if (!isPage || !draftLoaded || loadedDraftIdentity !== draftIdentity) return;
        const nextPrompt = props.initialPrompt?.trim() || "";
        const nextSkillId = props.initialSkillId?.trim() || "";
        if (!nextPrompt && !nextSkillId) {
            appliedInitialQueryRef.current = "";
            return;
        }
        const queryKey = `${draftIdentity}\0${nextPrompt}\0${nextSkillId}`;
        if (appliedInitialQueryRef.current === queryKey) return;
        appliedInitialQueryRef.current = queryKey;
        if (nextPrompt) setDraft(nextPrompt);
        if (nextSkillId) {
            const matchedStarter = props.pageStarters?.find((item) => item.skillId === nextSkillId);
            if (matchedStarter) {
                setActiveStarterId(matchedStarter.id);
                if (!nextPrompt) setDraft(matchedStarter.prompt);
            }
            setRequestedSkillId(nextSkillId);
        }
    }, [draftIdentity, draftLoaded, isPage, loadedDraftIdentity, props.initialPrompt, props.initialSkillId, props.pageStarters]);

    useEffect(() => {
        if (!isPage || !requestedSkillId || !draftLoaded || loadedDraftIdentity !== draftIdentity) return;
        const matched = availableSkills.find((skill) => skill.skillId === requestedSkillId && Boolean(skill.versionId && skill.contentHash));
        if (!matched) return;
        const starterSkillIds = new Set((props.pageStarters || []).map((item) => item.skillId));
        setSelectedSkills((items) => {
            const kept = items.filter((item) => item.skillId !== matched.skillId && !starterSkillIds.has(item.skillId));
            return [...kept, skillSelectionFromSkill(matched)];
        });
        setRequestedSkillId("");
    }, [availableSkills, draftIdentity, draftLoaded, isPage, loadedDraftIdentity, props.pageStarters, requestedSkillId]);

    const handleSelectPageStarter = useCallback((starter: AssistantPageStarter) => {
        setDraft(starter.prompt);
        setActiveStarterId(starter.id);
        setInputError("");
        const matched = availableSkills.find((skill) => skill.skillId === starter.skillId && Boolean(skill.versionId && skill.contentHash));
        const starterSkillIds = new Set((props.pageStarters || []).map((item) => item.skillId));
        if (matched) {
            setSelectedSkills((items) => [
                ...items.filter((item) => item.skillId !== matched.skillId && !starterSkillIds.has(item.skillId)),
                skillSelectionFromSkill(matched),
            ]);
            setRequestedSkillId("");
        } else {
            setSelectedSkills((items) => items.filter((item) => !starterSkillIds.has(item.skillId)));
            setRequestedSkillId(starter.skillId);
            if (!skillsLoading) void loadSkills();
        }
    }, [availableSkills, loadSkills, props.pageStarters, skillsLoading]);

    const handleSelectStyleStarter = useCallback((starter: DirectorStyleStarter) => {
        setDraft(starter.draft);
        setActiveStarterId(null);
        setRequestedSkillId("");
        setInputError("");
    }, []);

    // 新的一条选择又可以被带上：用户移除只对当前这条消息生效。
    useEffect(() => {
        setSelectionAttached(true);
    }, [selectedNodeIds.join(",")]);

    const [slowStreamingHint, setSlowStreamingHint] = useState(false);
    useEffect(() => {
        if (!assistant.streaming || Boolean(assistant.streamed)) {
            setSlowStreamingHint(false);
            return;
        }
        setSlowStreamingHint(false);
        const timer = setTimeout(() => setSlowStreamingHint(true), 12_000);
        return () => clearTimeout(timer);
    }, [assistant.streaming, assistant.streamed]);

    const turnCount = assistant.turns.length;
    useLayoutEffect(() => {
        const node = logRef.current;
        if (node && followLatestRef.current) node.scrollTop = node.scrollHeight;
    }, [turnCount, assistant.streamed, assistant.reasoning, assistant.pendingUserText, assistant.lifecycleNotice, assistant.pendingApprovals.length, assistant.liveToolPreviews.length, props.proposalFeedback]);

    const notice = assistant.status && !assistant.status.available && assistant.status.reason !== "host_starting" ? assistantStatusNotice(assistant.status.reason) : null;
    const inputReady = draftLoaded && loadedDraftIdentity === draftIdentity;
    const composerDisabled = readOnly || !inputReady;
    const composerReason = readOnly ? "这个画布是只读的，不能让助手改动。" : !draftLoaded ? "正在读取未发送内容…" : loadedDraftIdentity !== draftIdentity ? "未能读取草稿，请重新读取后继续。" : undefined;
    const attachedIds = [...new Set([...(selectionAttached ? selectedNodeIds : []), ...resultNodeIds])];
    const prepareResultCheck = useCallback((nodeIds: string[]) => {
        if (!inputReady || readOnly || assistant.streaming || assistant.sessionBusy || assistant.compacting || !assistant.sessionId) return;
        setDraft(current => appendAssistantDraft(current, ASSISTANT_CHECK_RESULTS_PROMPT));
        setResultSelection(current => ({ sessionId: assistant.sessionId!, nodeIds: [...new Set([...(current?.sessionId === assistant.sessionId ? current.nodeIds : []), ...nodeIds])] }));
    }, [assistant.compacting, assistant.sessionId, assistant.sessionBusy, assistant.streaming, inputReady, readOnly]);

    const insertDroppedNodeTokens = useCallback((nodeIds: string[]) => {
        if (readOnly || !inputReady || !nodeIds.length) return;
        setActiveSidePanelId("assistant");
        const inserted = insertCanvasNodeTokensInDraft(draftRef.current, nodeIds);
        draftRef.current = inserted.nextValue;
        setDraft(inserted.nextValue);
        setComposerCaretRequest((prev) => ({ offset: inserted.cursor, key: (prev?.key || 0) + 1 }));
    }, [inputReady, readOnly]);

    const { pendingComposerRequest, onConsumeComposerRequest } = props;
    useEffect(() => {
        if (!pendingComposerRequest || !inputReady || readOnly) return;
        if (lastConsumedComposerRequestIdRef.current === pendingComposerRequest.id) return;
        lastConsumedComposerRequestIdRef.current = pendingComposerRequest.id;
        setActiveSidePanelId("assistant");
        if (pendingComposerRequest.insertNodeTokens && pendingComposerRequest.nodeIds?.length) {
            insertDroppedNodeTokens(pendingComposerRequest.nodeIds);
            onConsumeComposerRequest?.(pendingComposerRequest.id);
            return;
        }
        setSelectionAttached(true);
        const canAutoSend = Boolean(
            pendingComposerRequest.autoSend
            && assistant.canvasId
            && !assistant.streaming
            && !assistant.sessionBusy
            && !assistant.compacting
            && !assistant.awaitingReceipt
            && !assistant.supplementBusy,
        );
        if (canAutoSend) {
            followLatestRef.current = true;
            void assistant.send(pendingComposerRequest.text, pendingComposerRequest.nodeIds || [], [], {});
            onConsumeComposerRequest?.(pendingComposerRequest.id);
            return;
        }
        setDraft((current) => current.trim() ? appendAssistantDraft(current, pendingComposerRequest.text) : pendingComposerRequest.text);
        if (pendingComposerRequest.nodeIds?.length && assistant.sessionId) {
            setResultSelection((current) => ({
                sessionId: assistant.sessionId!,
                nodeIds: [...new Set([...(current?.sessionId === assistant.sessionId ? current.nodeIds : []), ...pendingComposerRequest.nodeIds!])],
            }));
        }
        onConsumeComposerRequest?.(pendingComposerRequest.id);
    }, [assistant, inputReady, insertDroppedNodeTokens, onConsumeComposerRequest, pendingComposerRequest, readOnly]);

    const requestLowResSample = useCallback((action: ProposalLowResSampleAction) => {
        if (readOnly || assistant.streaming || assistant.sessionBusy || assistant.compacting || assistant.awaitingReceipt) return;
        followLatestRef.current = true;
        const targetNodeIds = !props.nodes || props.nodes.some((node) => node.id === action.nodeId) ? [action.nodeId] : [];
        void assistant.send(action.prompt, targetNodeIds, [], {});
    }, [assistant, props.nodes, readOnly]);

    const handlePickVersionCandidate = useCallback((candidate: AssistantCompareCandidate, action: "upscale" | "proceed") => {
        if (readOnly || assistant.streaming || assistant.sessionBusy || assistant.compacting || assistant.awaitingReceipt) return;
        if (candidate.node.metadata?.batchRootId) {
            props.onSetBatchPrimary?.(candidate.node);
        } else if (candidate.node.metadata?.versionOfNodeId || candidate.node.metadata?.versionPrimary !== undefined) {
            props.onSetPrimaryVersion?.(candidate.node.id);
        }
        followLatestRef.current = true;
        void assistant.send(buildCandidatePickPrompt(candidate, action), [candidate.node.id], [], {});
    }, [assistant, props.onSetBatchPrimary, props.onSetPrimaryVersion, readOnly]);

    const send = useCallback(async () => {
        const text = draft;
        if (
            creatingCanvasGenRef.current === inputGeneration.current ||
            (!text.trim() && !attachments.length) ||
            readOnly ||
            !draftLoaded ||
            loadedDraftIdentity !== draftIdentity ||
            uploads.length ||
            attachments.some(item => attachmentRangeError(item)) ||
            assistant.awaitingReceipt ||
            assistant.sessionBusy ||
            assistant.compacting ||
            assistant.supplementBusy ||
            Boolean(requestedSkillId) ||
            (assistant.streaming && !assistant.canSupplement)
        ) return;
        const currentAttachments = [...attachments];
        const currentSkills = [...selectedSkills];
        const currentPendingMandate = pendingMandateDraft && assistant.permissionMode !== "read-only" ? { ...pendingMandateDraft } : null;
        const currentAttachedIds = collectAssistantSelectedNodeIds(attachedIds, text, assistant.canvasId, props.nodes, assistant.streaming);
        // @ 引用到的素材库素材由界面按用户原文推导后交给后端校验归属：
        // 模型不能自己声明要读哪些素材。
        const assetReferences = [...new Set([...referencedAssetIdsInPrompt(text), ...currentAttachments.flatMap(item => item.assetId ? [item.assetId] : [])])]
            .map((id) => ({ kind: "asset" as const, id }));
        const resourceReferences = [...new Set(currentAttachments.flatMap(item => item.kind === "file" && item.resourceId ? [item.resourceId] : []))]
            .map((id) => ({ kind: "resource" as const, id }));
        const externalResolved = resolveAssistantExternalChatReferences(text, externalReferences);
        if (!externalResolved.ok) {
            setInputError(externalResolved.error);
            return;
        }
        const starterTitle = props.pageStarters?.find((item) => item.id === activeStarterId)?.title;

        const sendGeneration = inputGeneration.current;
        let targetCanvasId = assistant.canvasId;
        if (!targetCanvasId && props.onEnsureCanvas) {
            creatingCanvasGenRef.current = sendGeneration;
            setCreatingCanvas(true);
            setInputError("");
            try {
                targetCanvasId = await props.onEnsureCanvas({ text, skills: currentSkills, starterTitle });
            } catch (error) {
                if (mountedRef.current && sendGeneration === inputGeneration.current) {
                    setInputError(error instanceof Error ? error.message : "没能创建创作画布，请重试。");
                }
                return;
            } finally {
                if (creatingCanvasGenRef.current === sendGeneration) creatingCanvasGenRef.current = 0;
                if (mountedRef.current && sendGeneration === inputGeneration.current) setCreatingCanvas(false);
            }
            if (!mountedRef.current || sendGeneration !== inputGeneration.current || !targetCanvasId) return;
        }
        followLatestRef.current = true;
        setInputError("");
        setDraft("");
        setResultSelection(null);
        setAttachments([]);
        setExternalReferences({});
        setSelectedSkills([]);
        setPendingMandateDraft(null);
        setActiveStarterId(null);
        setRequestedSkillId("");
        if (!assistant.canvasId && draftIdentity) {
            void saveAssistantInputDraft(draftIdentity, { text: "", attachments: [], skills: [], externalReferences: {}, resultSelection: null }).catch(() => undefined);
        }
        void assistant.send(
            text,
            currentAttachedIds,
            [...assetReferences, ...resourceReferences, ...externalResolved.references],
            {
                attachments: currentAttachments,
                skills: currentSkills,
                ...(currentPendingMandate ? { initialMandate: currentPendingMandate } : {}),
                ...(targetCanvasId && targetCanvasId !== assistant.canvasId ? { canvasId: targetCanvasId } : {}),
            },
        );
    }, [activeStarterId, assistant, attachedIds, attachments, draft, draftIdentity, draftLoaded, externalReferences, loadedDraftIdentity, pendingMandateDraft, props.nodes, props.onEnsureCanvas, props.pageStarters, readOnly, requestedSkillId, selectedSkills, uploads.length]);

    const startResize = useCallback((event: React.PointerEvent<HTMLButtonElement>) => {
        event.preventDefault();
        const startX = event.clientX;
        const startWidth = sidebarRef.current?.getBoundingClientRect().width ?? assistant.width;
        const move = (moveEvent: PointerEvent) => assistant.setWidth(startWidth + (startX - moveEvent.clientX));
        const done = () => {
            window.removeEventListener("pointermove", move);
            window.removeEventListener("pointerup", done);
        };
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", done);
    }, [assistant]);

    const sidePanelEntries = usePluginSlot("canvas.sidePanel");
    const activePluginPanel = sidePanelEntries.find((entry) => entry.payload.id === activeSidePanelId);
    const ActivePluginPanelComp = activePluginPanel?.payload.component;

    const sessionsDisabled = assistant.streaming || assistant.sessionBusy || assistant.compacting || creatingCanvas;
    const showPageLaunchpad = isPage
        && (!assistant.canvasId || assistant.historyLoaded)
        && !assistant.historyError
        && turnCount === 0
        && !assistant.pendingUserText
        && !assistant.pendingAttachments.length
        && !assistant.streaming;

    const noticeElement = notice ? (
        <div className="canvas-assistant-notice" role="status">
            <span>{notice.text}</span>
            {notice.action === "model-settings" ? (
                <Button size="small" onClick={onOpenModelSettings}>{notice.actionLabel}</Button>
            ) : notice.action === "retry" ? (
                <Button size="small" loading={assistant.statusBusy} onClick={() => void assistant.restartHost()}>{notice.actionLabel}</Button>
            ) : null}
        </div>
    ) : null;

    const studioNoticeElement = notice ? (
        <div className="studio-composer-notice" role="status">
            <span className="studio-composer-notice-copy">
                <span className="studio-composer-notice-dot" aria-hidden="true" />
                <span>{notice.text}</span>
            </span>
            {notice.action === "model-settings" ? (
                <button type="button" className="studio-composer-notice-action" onClick={onOpenModelSettings}>
                    <span>{notice.actionLabel}</span>
                    <ArrowRight size={13} aria-hidden="true" />
                </button>
            ) : notice.action === "retry" ? (
                <button
                    type="button"
                    className="studio-composer-notice-action"
                    disabled={assistant.statusBusy}
                    onClick={() => void assistant.restartHost()}
                >
                    <span>{notice.actionLabel}</span>
                    <ArrowRight size={13} aria-hidden="true" />
                </button>
            ) : null}
        </div>
    ) : null;

    const errorElement = assistant.error ? (
        <div className="canvas-assistant-card">
            <span>{assistant.error}</span>
            <div className="canvas-assistant-card-actions">
                {assistant.canRetry ? <Button size="small" onClick={assistant.retryLast}>重试</Button> : null}
                {!assistant.canRetry && !assistant.historyError ? <Button size="small" loading={assistant.historyLoading} onClick={() => void assistant.reloadHistory()}>重新读取</Button> : null}
                <Button size="small" type="text" onClick={assistant.dismissError}>知道了</Button>
            </div>
        </div>
    ) : null;

    const composerElement = (
        <CanvasAssistantComposer
            variant={isPage ? "studio" : "compact"}
            studioNotice={isPage ? studioNoticeElement : undefined}
            value={inputReady ? draft : ""}
            onChange={setDraft}
            onSend={() => void send()}
            onStop={() => void assistant.stop()}
            streaming={assistant.streaming}
            permissionMode={assistant.permissionMode}
            permissionLocked={assistant.permissionLocked}
            onPermissionChange={assistant.setPermissionMode}
            thinkingLevel={assistant.thinkingLevel}
            onThinkingLevelChange={(level) => void assistant.setThinkingLevel(level)}
            activeMandate={assistant.activeMandate}
            pendingMandateDraft={pendingMandateDraft}
            mandateBusy={assistant.mandateBusy}
            onCreateMandate={!readOnly && Boolean(assistant.canvasId) ? (input) => void assistant.createMandate(input) : undefined}
            onSetPendingMandate={!readOnly && !assistant.canvasId && isPage ? setPendingMandateDraft : undefined}
            onRevokeMandate={!readOnly && Boolean(assistant.canvasId) ? () => void assistant.revokeActiveMandate() : undefined}
            contextUsage={assistant.contextUsage}
            canCompact={Boolean(assistant.sessionId?.startsWith("durable:")) && assistant.turns.length > 0}
            compacting={assistant.compacting}
            compactNotice={assistant.compactNotice}
            onCompact={() => void assistant.compactContext()}
            disabled={composerDisabled}
            disabledReason={composerReason}
            references={references}
            persistedExternalReferences={externalReferences}
            onSelectExternalReference={(reference) => {
                const resolved = snapshotFromExternalMentionReference(reference);
                if (!resolved) return;
                setExternalReferences((current) => ({ ...current, [resolved.key]: resolved.snapshot }));
                setInputError("");
            }}
            selectedCount={attachedIds.length}
            selectionAttached={attachedIds.length > 0}
            onDetachSelection={() => { setSelectionAttached(false); setResultSelection(null); }}
            modelBusy={assistant.modelBusy}
            canSupplement={assistant.canSupplement}
            supplementBusy={assistant.supplementBusy}
            hasAttachments={inputReady && attachments.length > 0}
            sendBlocked={Boolean(requestedSkillId)}
            inputBusy={creatingCanvas || !draftLoaded || loadedDraftIdentity !== draftIdentity || assistant.awaitingReceipt || uploads.length > 0 || attachments.some(item => Boolean(attachmentRangeError(item)))}
            onFiles={addFiles}
            onOpenReferences={assistant.canvasId ? () => { setReferencePickerOpen(value => !value); setSkillsOpen(false); } : undefined}
            onOpenSkills={() => { setSkillsOpen(value => !value); setReferencePickerOpen(false); void loadSkills(); }}
            referencesActive={referencePickerOpen}
            skillsActive={skillsOpen}
            availableSkills={availableSkills}
            selectedSkills={inputReady ? selectedSkills : []}
            skillsLoading={skillsLoading}
            skillsError={skillsError}
            onRequestSkills={loadSkills}
            onInstallSkill={readOnly ? undefined : () => { setSkillInstallGeneration(inputGeneration.current); setSkillInstallOpen(true); }}
            onSelectSlashSkill={(skill) => setSelectedSkills((items) => items.some((item) => item.skillId === skill.skillId) ? items.filter((item) => item.skillId !== skill.skillId) : [...items, skillSelectionFromSkill(skill)])}
            onDropNodes={insertDroppedNodeTokens}
            nodeDropActive={props.nodeDropActive}
            externalCaretRequest={composerCaretRequest}
            inputContent={<>
                <CanvasAssistantAttachments attachments={inputReady ? attachments : []} onChange={(index, value) => setAttachments(items => items.map((item, i) => i === index ? value : item))} onRemove={index => setAttachments(items => items.filter((_, i) => i !== index))} />
                {(inputReady ? uploads : []).map(item => <div key={item.id} className="canvas-assistant-notice" role="status"><span>{item.file.name} · {item.busy ? "正在保存素材…" : item.error}</span>
                    {!item.busy ? <><Button size="small" onClick={() => void upload(item.id, item.file)}>重试上传</Button><Button size="small" onClick={() => setUploads(items => items.filter(value => value.id !== item.id))}>移除</Button></> : null}</div>)}
                {inputError ? <p className="canvas-assistant-meta" role="status">{inputError}</p> : null}
                {isPage && inputReady && requestedSkillId ? (
                    <div className="canvas-assistant-notice" role="status">
                        <span>{skillsLoading ? "正在读取所选技能…" : skillsError || "所选技能尚未安装。可安装后重新读取，或仅发送提示词。"}</span>
                        {!skillsLoading ? (
                            <>
                                <Button size="small" onClick={() => void loadSkills()}>重新读取</Button>
                                <Button size="small" onClick={() => { setRequestedSkillId(""); setActiveStarterId(null); setSelectedSkills([]); }}>仅发送提示词</Button>
                            </>
                        ) : null}
                    </div>
                ) : null}
                {draftLoaded && loadedDraftIdentity !== draftIdentity ? <Button size="small" onClick={() => setDraftReadAttempt(value => value + 1)}>重新读取草稿</Button> : null}
                {(inputReady ? selectedSkills : []).map(skill => <span className="canvas-assistant-chip" key={skill.skillId}>技能：{skill.skillName || skill.skillId} · {skill.version || skill.versionId}<button type="button" aria-label={`移除技能 ${skill.skillName || skill.skillId}`} onClick={() => { setSelectedSkills(items => items.filter(item => item.skillId !== skill.skillId)); if (requestedSkillId === skill.skillId) setRequestedSkillId(""); if (props.pageStarters?.some(item => item.id === activeStarterId && item.skillId === skill.skillId)) setActiveStarterId(null); }}><X size={12} /></button></span>)}
                {skillsOpen && inputReady ? <div className="canvas-assistant-picker" aria-label="已安装技能">{skillsLoading ? <span>正在读取技能…</span> : skillsError ? <><span role="status">{skillsError}</span><Button size="small" onClick={() => void loadSkills()}>重新读取</Button></> : availableSkills.length ? availableSkills.map(skill => <button key={skill.skillId} type="button" aria-pressed={selectedSkills.some(item => item.skillId === skill.skillId)} onClick={() => setSelectedSkills(items => items.some(item => item.skillId === skill.skillId) ? items.filter(item => item.skillId !== skill.skillId) : [...items, skillSelectionFromSkill(skill)])}>{skill.skillName} · {skill.version}</button>) : <span>还没有已安装的技能。</span>}<Button size="small" disabled={readOnly} onClick={() => { setSkillInstallGeneration(inputGeneration.current); setSkillInstallOpen(true); }}>安装技能</Button></div> : null}
                {referencePickerOpen && inputReady ? <div className="canvas-assistant-picker" aria-label="画布参考素材">{mediaReferences.length ? mediaReferences.map(reference => <button type="button" key={reference.id} onClick={() => { try { const picked = resolveCanvasReferenceForAssistant(reference); if (picked.kind === "external") { setExternalReferences((current) => ({ ...current, [picked.key]: picked.snapshot })); setDraft((current) => appendAssistantDraft(current, picked.mentionToken)); } else { if (attachmentCount.current >= 16) throw new Error("一次最多添加 16 个文件或素材"); attachmentCount.current++; setAttachments(items => [...items, picked.attachment]); } setInputError(""); setReferencePickerOpen(false); } catch (error) { setInputError(error instanceof Error ? error.message : "无法添加素材"); } }}>{reference.title || reference.label}</button>) : <span className="canvas-assistant-meta">当前画布暂无可用素材</span>}</div> : null}
            </>}
        />
    );

    const logChildren = (
        <>
            {assistant.historyError ? <div className="canvas-assistant-notice" role="status"><span>{assistant.historyError}</span><div className="canvas-assistant-card-actions"><Button size="small" loading={assistant.historyLoading} onClick={() => void assistant.reloadHistory()}>重新读取</Button><Button size="small" loading={assistant.statusBusy} onClick={() => void assistant.restartHost()}>重启助手</Button></div></div> : !assistant.historyLoaded && !isAssistantProviderUnreadyReason(assistant.status?.reason) ? <p className="canvas-assistant-meta" role="status">正在读取对话…</p> : null}
            {!isPage && assistant.historyLoaded && turnCount === 0 && !assistant.pendingUserText && !assistant.pendingAttachments.length ? (
                <CanvasAssistantSidebarEmptyState onPickDraft={setDraft} />
            ) : null}

            {assistant.turns.map((turn) => (
                <CanvasAssistantTurnView
                    key={turn.turnId}
                    turn={turn}
                    canvasId={assistant.canvasId}
                    sessionId={assistant.sessionId}
                    status={assistant.turnStatus[turn.turnId]}
                    handledProposals={assistant.handledProposals}
                    proposalFeedback={props.proposalFeedback}
                    runningProposalIds={props.runningProposalIds}
                    generationDisabled={assistant.streaming || assistant.sessionBusy || assistant.compacting || assistant.awaitingReceipt || !assistant.historyLoaded || Boolean(assistant.historyError)}
                    hasActiveMandate={Boolean(assistant.activeMandate && assistant.activeMandate.status === "active")}
                    onLocate={onLocateNodes}
                    onOpenInCanvas={props.onOpenInCanvas}
                    onUndo={(turnId) => void assistant.undoTurn(turnId)}
                    onFork={!readOnly && Boolean(assistant.sessionId?.startsWith("durable:")) ? (turnId) => void assistant.forkSession(turnId) : undefined}
                    onRunProposal={onRunProposal}
                    onRequestLowResSample={!readOnly ? requestLowResSample : undefined}
                    onPickVersionCandidate={!readOnly ? handlePickVersionCandidate : undefined}
                    onRunScriptProposal={(proposal, turnId, alwaysAllow) => void assistant.runScriptProposal(proposal, turnId, alwaysAllow)}
                    runningScriptProposalIds={assistant.runningScriptProposalIds}
                    scriptProposalFeedback={assistant.scriptProposalFeedback}
                    onDismissProposal={assistant.markProposalDismissed}
                    nodes={props.nodes}
                    references={references}
                    onCheckResults={!readOnly && inputReady && !assistant.streaming && !assistant.sessionBusy && !assistant.compacting ? prepareResultCheck : undefined}
                    onContinue={!readOnly && inputReady && !assistant.streaming && !assistant.sessionBusy && !assistant.compacting && turn.turnId === assistant.turns.at(-1)?.turnId ? () => setDraft(current => appendAssistantDraft(current, ASSISTANT_CONTINUE_PROMPT)) : undefined}
                    reasoningOpen={assistant.reasoningOpen[turn.turnId]}
                    onReasoningOpenChange={(open) => assistant.setReasoningOpen(turn.turnId, open)}
                />
            ))}

            <CanvasAssistantPlan plan={assistant.plan} />
            <CanvasAssistantMandateBar
                mandate={assistant.activeMandate}
                busy={assistant.mandateBusy}
                readOnly={readOnly}
                onRevoke={() => void assistant.revokeActiveMandate()}
            />
            {assistant.canvasId ? <AssistantPublicationEntry canvasId={assistant.canvasId} turnCount={assistant.turns.length} running={assistant.streaming} /> : null}
            {props.continuation?.notice ? <div className="canvas-assistant-card" aria-label="自动继续状态">
                <span role="status">{props.continuation.notice}</span>
                <div className="canvas-assistant-card-actions">
                    {props.continuation.pending ? <Button size="small" onClick={() => void props.continuation?.stop()}>停止自动继续</Button> : null}
                    <Button size="small" onClick={props.continuation.refresh}>重新读取</Button>
                </div>
            </div> : assistant.plan?.items.some(item => item.status !== "done") ? <p className="canvas-assistant-meta">确认过的素材会自动制作并继续原计划；需要新增素材时，会先向你确认。</p> : null}

            {assistant.pendingUserText || assistant.pendingAttachments.length ? (
                <div className="canvas-assistant-turn">
                    <CanvasAssistantUserMessage text={assistant.pendingUserText || ""} selectedCount={assistant.pendingSelectedNodeIds.length} continuationId={assistant.pendingContinuationId} nodes={props.nodes} references={references} />
                    <CanvasAssistantAttachments attachments={assistant.pendingAttachments} />
                    {assistant.awaitingReceipt ? <p className="canvas-assistant-meta" role="status">正在读取这次处理的最终结果，已有内容仍然保留。</p> : null}
                    {assistant.pendingSkills.map(skill => <span className="canvas-assistant-chip" key={skill.skillId}>{assistantSkillLabel(skill)}</span>)}
                    {/* 正在生成的思考与下面的正文分开显示，默认折叠。 */}
                    <AssistantReasoning segments={assistant.reasoning} open={assistant.reasoningOpen[ASSISTANT_LIVE_TURN_KEY] === true} onOpenChange={(open) => assistant.setReasoningOpen(ASSISTANT_LIVE_TURN_KEY, open)} />
                    {assistantVisibleReply(assistant.streamed || "") ? <CanvasAssistantReply text={assistant.streamed} /> : null}
                    {assistant.liveToolPreviews?.length ? <CanvasAssistantMcpVisuals liveItems={assistant.liveToolPreviews} /> : null}
                    {assistant.supplements.map((item, index) => <div key={index} className="canvas-assistant-supplement">
                        <CanvasAssistantUserMessage text={item.text} selectedCount={0} nodes={props.nodes} references={references} />
                        <CanvasAssistantAttachments attachments={item.attachments || []} />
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

            {!assistant.pendingUserText && !assistant.pendingAttachments.length ? assistant.supplements.filter(item => item.status !== "accepted").map((item, index) => <div key={`unconfirmed:${index}`} className="canvas-assistant-supplement">
                <CanvasAssistantUserMessage text={item.text} selectedCount={0} nodes={props.nodes} references={references} />
                <p className="canvas-assistant-meta" role="status">{item.status === "sending" ? "正在确认补充要求是否收到…" : "未能确认收到补充要求。请查看最新回复后再决定是否发送。"}</p>
            </div>) : null}

            {errorElement}
        </>
    );

    const content = (
        <div
            className="canvas-assistant-panel"
            data-layout={isPage ? "page" : "sidebar"}
            data-launchpad={isPage && showPageLaunchpad ? "true" : "false"}
            data-canvas-no-zoom
        >
            {!(isPage && !assistant.canvasId) ? (
                <CanvasAssistantHeader
                    isPage={isPage}
                    canvasId={assistant.canvasId}
                    canvasTitle={props.canvasTitle}
                    streaming={assistant.streaming}
                    pageHeaderActions={props.pageHeaderActions}
                    sessions={assistant.sessions}
                    sessionId={assistant.sessionId}
                    sessionsDisabled={sessionsDisabled}
                    sessionsMenuOpen={sessionsMenuOpen}
                    onSessionsMenuOpenChange={setSessionsMenuOpen}
                    onOpenBible={() => setBibleOpen(true)}
                    onStartNewSession={() => void assistant.startNewSession()}
                    onActivateSession={(sessionId) => void assistant.activateSession(sessionId)}
                    onDeleteSession={(sessionId) => void assistant.deleteSession(sessionId)}
                    onCloseSidebar={() => assistant.setOpen(false)}
                />
            ) : null}

            {!isPage && sidePanelEntries.length > 0 ? (
                <div className="flex items-center gap-1 border-b border-[var(--border)] px-3 py-1.5 text-xs">
                    <button
                        type="button"
                        className={`rounded-md px-2 py-1 font-medium ${!activePluginPanel ? "bg-[var(--muted)] text-[var(--foreground)]" : "text-[var(--muted-foreground)]"}`}
                        onClick={() => setActiveSidePanelId("assistant")}
                    >
                        创作助手
                    </button>
                    {sidePanelEntries.map((entry) => (
                        <button
                            key={entry.entryId}
                            type="button"
                            className={`inline-flex items-center gap-1 rounded-md px-2 py-1 font-medium ${activePluginPanel?.entryId === entry.entryId ? "bg-[var(--muted)] text-[var(--foreground)]" : "text-[var(--muted-foreground)]"}`}
                            onClick={() => setActiveSidePanelId(entry.payload.id)}
                        >
                            {entry.payload.icon}
                            <span>{entry.payload.title}</span>
                        </button>
                    ))}
                </div>
            ) : null}

            {!isPage && ActivePluginPanelComp ? (
                <div className="min-h-0 flex-1 overflow-y-auto p-3">
                    <ActivePluginPanelComp canvasId={assistant.canvasId ?? undefined} selectedNodeIds={selectedNodeIds} />
                </div>
            ) : showPageLaunchpad ? (
                <CanvasAssistantPageLaunchpad
                    heroEyebrow={props.heroEyebrow}
                    heroTitle={props.heroTitle}
                    heroSubtitle={props.heroSubtitle}
                    composer={composerElement}
                    error={errorElement}
                    starters={props.pageStarters}
                    styleStarters={DIRECTOR_STYLE_STARTERS}
                    activeStarterId={activeStarterId}
                    selectedSkills={selectedSkills}
                    startersDisabled={composerDisabled || creatingCanvas}
                    onSelectStarter={handleSelectPageStarter}
                    onSelectStyleStarter={handleSelectStyleStarter}
                />
            ) : (
                <>
                    {!isPage ? noticeElement : null}

                    <div ref={logRef} className="canvas-assistant-log" onScroll={() => { const node = logRef.current; if (node) followLatestRef.current = node.scrollHeight - node.scrollTop - node.clientHeight < 48; }}>
                        {isPage ? <div className="canvas-assistant-page-thread">{logChildren}</div> : logChildren}
                    </div>

                    {isPage ? <div className="canvas-assistant-page-composer-dock">{composerElement}</div> : composerElement}
                </>
            )}

            <SkillInstallModal open={skillInstallOpen} onClose={() => setSkillInstallOpen(false)} onInstalled={skill => {
                if (skillInstallGeneration !== inputGeneration.current) return;
                setSkillInstallOpen(false);
                if (!skill.versionId || !/^[a-f0-9]{64}$/i.test(skill.contentHash)) {
                    setInputError("技能已安装，但没有读到可用版本，请重新读取技能。");
                    void loadSkills();
                    return;
                }
                setSelectedSkills(items => [...items.filter(item => item.skillId !== skill.skillId), skillSelectionFromSkill(skill)]);
                setSkillsOpen(true);
                void loadSkills();
            }} />
            {assistant.canvasId ? <CreativeBibleDrawer open={bibleOpen} onClose={() => setBibleOpen(false)} canvasId={assistant.canvasId} nodes={props.nodes} /> : null}
        </div>
    );

    if (isPage) {
        return (
            <section className="canvas-assistant-page-shell" aria-label="BeefTV Agent">
                {content}
            </section>
        );
    }

    if (!dockable) {
        return (
            <AppDrawer
                flush
                open={assistant.open}
                placement="right"
                title={null}
                closable={false}
                onClose={() => assistant.setOpen(false)}
                size="min(380px, 92vw)"
                aria-label="BeefTV Agent"
            >
                {content}
            </AppDrawer>
        );
    }

    return (
        <aside ref={sidebarRef} className="canvas-assistant-sidebar" aria-label="BeefTV Agent" style={{ width: assistant.width, flexBasis: assistant.width }}>
            <button
                type="button"
                className="canvas-assistant-resize"
                aria-label="调整 Agent 宽度"
                onPointerDown={startResize}
                onKeyDown={(event) => {
                    if (event.key === "ArrowLeft") assistant.setWidth(Math.min(ASSISTANT_MAX_WIDTH, assistant.width + 16));
                    if (event.key === "ArrowRight") assistant.setWidth(Math.max(ASSISTANT_MIN_WIDTH, assistant.width - 16));
                }}
            />
            {content}
        </aside>
    );
}
