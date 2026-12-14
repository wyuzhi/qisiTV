import { createClientId } from "@/lib/client-id";
import { Button } from "antd";
import { ArrowDown, ArrowRight, Sparkles, X } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type Ref } from "react";

import { CreativeBibleDrawer } from "@/components/project/creative-bible-drawer";
import type { InsertAssetPayload } from "@/lib/canvas/asset-insert-payload";
import { AppDrawer } from "@/components/ui/product/app-drawer";
import { EngineFeatureNotice } from "@/components/workspace/engine-feature-notice";
import { isBrowserWorkspace } from "@/services/browser-workspace";
import { AppModal } from "@/components/ui/product/app-modal";
import { assetLibraryQueryKey, assetPickerQueryKey } from "@/components/assets/asset-view-session";
import { appQueryClient } from "@/lib/query-client";
import { insertCanvasNodeTokensInDraft } from "@/lib/canvas/canvas-node-dnd";
import { canvasResourceMentionToken, collectAssistantSelectedNodeIds, referencedAssetIdsInPrompt, type CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import type { ProviderExternalAssetSnapshot } from "@/lib/provider-external-assets";
import { getActiveUserScope, onStorageNamespaceChange } from "@/lib/user-scope";
import { hasAssistantStreamingOutput, type AssistantAttachment, type AssistantGenerationProposal, type AssistantSkillSelection, type CreateAssistantMandateInput } from "@/services/api/agent-assistant";
import { getAssistantPersonalization, type AssistantPromptTemplate } from "@/services/api/assistant-personalization";
import type { CanvasNodeData } from "@/types/canvas";
import { listAddedSkills, type Skill } from "@/services/api/skills";
import { SkillInstallModal } from "@/pages/skills/skill-install-modal";
import {
    assistantAttachmentMentionReferences,
    assistantAttachmentMentionToken,
    attachmentRangeError,
    CREATE_LAUNCHPAD_DRAFT_KEY,
    readAssistantInputDraft,
    restoreAssistantDraftAttachments,
    resolveAssistantExternalChatReferences,
    resolveAssistantAssetSelection,
    resolveCanvasReferenceForAssistant,
    saveAssistantInputDraft,
    snapshotFromExternalMentionReference,
    uploadAssistantAttachment,
    type AssistantInputDraft,
    type PreparedAssistantInputDraft,
} from "@/services/assistant-attachments";
import { CanvasAssistantAttachments } from "./canvas-assistant-attachments";
import { ASSISTANT_ATTACHMENT_LIMIT, ASSISTANT_CONTINUE_PROMPT, ASSISTANT_CHECK_RESULTS_PROMPT, appendAssistantDraft, assistantStatusNotice, formatAssistantMentionText } from "./canvas-assistant-copy";
import { useAssetStore } from "@/stores/use-asset-store";
import {
    DIRECTOR_STYLE_STARTERS,
    type AssistantComposerRequest,
    type ProposalLowResSampleAction,
    type ProposalReproposeAction,
} from "./canvas-assistant-director-actions";
import { CanvasAssistantComposer } from "./canvas-assistant-composer";
import { CanvasAssistantHeader } from "./canvas-assistant-header";
import { CanvasAssistantTranscriptLog } from "./canvas-assistant-transcript";
import { buildCandidatePickPrompt, type AssistantCompareCandidate } from "./canvas-assistant-version-compare";
import { usePluginSlot } from "@/lib/plugins/slot-registry";
import { ASSISTANT_MAX_WIDTH, ASSISTANT_MIN_WIDTH, type CanvasAssistantController } from "./use-canvas-assistant";
import { useAssistantTranscriptScroll } from "./use-assistant-transcript-scroll";
import { useAssistantDraftTemplates } from "./use-assistant-draft-templates";
import { CanvasAssistantLaunchpadWave } from "./canvas-assistant-launchpad-wave";
import { CanvasAssistantPageLaunchpad, type AssistantPageStarter } from "./canvas-assistant-page-launchpad";
import "./canvas-assistant-sidebar.css";

export { CanvasAssistantPlan } from "./canvas-assistant-plan";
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
    heroTitle?: ReactNode;
    heroSubtitle?: string;
    pageStarters?: readonly AssistantPageStarter[];
    initialPrompt?: string;
    initialSkillId?: string;
    pageHeaderActions?: ReactNode;
    onRenameProject?: (title: string) => Promise<void>;
    switchingProject?: boolean;
    pagePanelRef?: Ref<HTMLDivElement>;
    preparedInputDraft?: PreparedAssistantInputDraft;
    onEnsureCanvas?: (input: { text: string; skills: AssistantSkillSelection[]; starterTitle?: string; mentionLabels?: string[] }) => Promise<string>;
    onSkillsLoaded?: (skills: Skill[]) => void;
    pendingComposerRequest?: AssistantComposerRequest | null;
    onConsumeComposerRequest?: (requestId: number) => void;
    nodeDropActive?: boolean;
    onSetPrimaryVersion?: (nodeId: string) => void;
    onSetBatchPrimary?: (child: CanvasNodeData) => void;
};

const AssetPickerModal = lazy(() => import("@/components/canvas/asset-picker-modal").then(({ AssetPickerModal }) => ({ default: AssetPickerModal })));
const AssistantSkillEditor = lazy(() => import("@/pages/skills/skill-editor-drawer").then(({ SkillEditorDrawer }) => ({ default: SkillEditorDrawer })));

export function CanvasAssistantSidebar(props: Props) {
    if (isBrowserWorkspace()) {
        const close = () => props.assistant.setOpen(false);
        const content = <div className="p-4"><EngineFeatureNotice feature="内置创作助手" onClose={close} /></div>;
        return props.dockable
            ? <aside className="canvas-assistant-sidebar" style={{ width: props.assistant.width, flexBasis: props.assistant.width }} aria-label="创作助手">{content}</aside>
            : <AppDrawer flush open placement="right" title="创作助手" size="min(380px, 92vw)" onClose={close}>{content}</AppDrawer>;
    }
    return <ConnectedCanvasAssistantSidebar {...props} />;
}

function ConnectedCanvasAssistantSidebar(props: Props) {
    const { assistant, dockable, readOnly, selectedNodeIds, references, onLocateNodes, onRunProposal, onOpenModelSettings } = props;
    const isPage = props.layout === "page";
    const [draft, setDraft] = useState("");
    const draftRef = useRef(draft);
    draftRef.current = draft;
    const [attachments, setAttachments] = useState<AssistantAttachment[]>([]);
    const [pickedAssetReferences, setPickedAssetReferences] = useState<CanvasResourceReference[]>([]);
    const attachmentReferences = useMemo(() => assistantAttachmentMentionReferences(attachments), [attachments]);
    const mergedReferences = useMemo(() => {
        if (!pickedAssetReferences.length) return references;
        const existingAssetIds = new Set(references.map((item) => item.assetId).filter(Boolean));
        return [...references, ...pickedAssetReferences.filter((item) => item.assetId && !existingAssetIds.has(item.assetId))];
    }, [pickedAssetReferences, references]);
    const composerReferences = useMemo(() => [...attachmentReferences, ...references], [attachmentReferences, references]);
    const [attachmentReferenceRequest, setAttachmentReferenceRequest] = useState<{ reference: CanvasResourceReference } | null>(null);
    const [externalReferences, setExternalReferences] = useState<Record<string, ProviderExternalAssetSnapshot>>({});
    const [pendingMandateDraft, setPendingMandateDraft] = useState<CreateAssistantMandateInput | null>(null);
    const [uploads, setUploads] = useState<{ id: string; file: File; busy: boolean; error?: string }[]>([]);
    const attachmentCount = useRef(0);
    attachmentCount.current = attachments.length + uploads.length;
    const [inputError, setInputError] = useState("");
    const [draftRead, setDraftRead] = useState<{ identity: string; scope: string; status: "ready" | "error" } | null>(null);
    const [draftRetry, setDraftRetry] = useState<{ prepared?: PreparedAssistantInputDraft }>();
    const [restoredPreparedDraft, setRestoredPreparedDraft] = useState<PreparedAssistantInputDraft>();
    const draftWriteVersion = useRef(0);
    const [bibleOpen, setBibleOpen] = useState(false);
    const [sessionsMenuOpen, setSessionsMenuOpen] = useState(false);
    const [skillInstallOpen, setSkillInstallOpen] = useState(false);
    const [skillCreateOpen, setSkillCreateOpen] = useState(false);
    const [skillInstallGeneration, setSkillInstallGeneration] = useState(0);
    const [referencePickerOpen, setReferencePickerOpen] = useState(false);
    const [assetPickerGeneration, setAssetPickerGeneration] = useState<number | null>(null);
    const [availableSkills, setAvailableSkills] = useState<Skill[]>([]);
    const [availablePrompts, setAvailablePrompts] = useState<AssistantPromptTemplate[]>([]);
    const [skillsLoading, setSkillsLoading] = useState(false);
    const [skillsError, setSkillsError] = useState("");
    const [creatingCanvas, setCreatingCanvas] = useState(false);
    const [composerCaretRequest, setComposerCaretRequest] = useState<{ offset: number; key: number } | null>(null);
    const creatingCanvasGenRef = useRef(0);
    const mountedRef = useRef(true);
    const inputGeneration = useRef(0);
    const draftIdentity = assistant.canvasId || (isPage ? CREATE_LAUNCHPAD_DRAFT_KEY : "");
    const draftScope = useSyncExternalStore(onStorageNamespaceChange, getActiveUserScope, getActiveUserScope);
    const preparedDraft = props.preparedInputDraft;
    const incomingDraft = preparedDraft?.identity === draftIdentity && preparedDraft.scope === draftScope && draftRetry?.prepared !== preparedDraft
        ? preparedDraft
        : undefined;
    const [selectionAttached, setSelectionAttached] = useState(true);
    const [resultSelection, setResultSelection] = useState<AssistantInputDraft["resultSelection"]>(null);
    const [activeSidePanelId, setActiveSidePanelId] = useState<string>("assistant");
    const lastConsumedComposerRequestIdRef = useRef<number | null>(null);
    const liveNodeIds = props.nodes ? new Set(props.nodes.map((node) => node.id)) : null;
    const rawResultNodeIds = assistant.sessionId && resultSelection?.sessionId === assistant.sessionId ? resultSelection.nodeIds : [];
    const resultNodeIds = liveNodeIds ? rawResultNodeIds.filter((id) => liveNodeIds.has(id)) : rawResultNodeIds;
    const sidebarRef = useRef<HTMLDivElement | null>(null);
    const mediaReferences = references.filter(item => ["image", "video", "audio"].includes(item.kind));

    const onSkillsLoadedRef = useRef(props.onSkillsLoaded);
    onSkillsLoadedRef.current = props.onSkillsLoaded;

    const draftStatus = draftRead?.identity === draftIdentity && draftRead.scope === draftScope ? draftRead.status : "loading";
    const inputReady = draftStatus === "ready";
    const clearInputError = useCallback(() => setInputError(""), []);
    const templates = useAssistantDraftTemplates({
        draft,
        setDraft,
        identity: draftIdentity,
        ready: inputReady,
        starters: props.pageStarters,
        initialPrompt: isPage ? props.initialPrompt : undefined,
        initialSkillId: isPage ? props.initialSkillId : undefined,
        availableSkills,
        onApply: clearInputError,
    });
    const { skills: selectedSkills, requestedSkillId, automaticSkillId, template, restore: restoreTemplates } = templates;
    const activeStarterId = template?.starterId ?? null;
    const restoreDraft = useCallback((saved: AssistantInputDraft | null | undefined) => {
        setDraft(saved?.text || "");
        setAttachments(saved ? restoreAssistantDraftAttachments(saved.attachments || []) : []);
        setExternalReferences(saved?.externalReferences || {});
        restoreTemplates(saved && !isPage ? { ...saved, requestedSkillId: undefined } : saved);
        setResultSelection(saved?.resultSelection ?? null);
    }, [isPage, restoreTemplates]);

    if (incomingDraft && restoredPreparedDraft !== incomingDraft) {
        // Render the target draft without committing a disabled editor in between.
        setRestoredPreparedDraft(incomingDraft);
        restoreDraft(incomingDraft.draft);
        setDraftRead({ identity: draftIdentity, scope: draftScope, status: incomingDraft.draft === undefined ? "error" : "ready" });
    }

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            inputGeneration.current += 1;
        };
    }, []);

    useLayoutEffect(() => {
        const generation = ++inputGeneration.current;
        setAssetPickerGeneration(null);
        setAttachmentReferenceRequest(null);
        setPickedAssetReferences([]);
        setPendingMandateDraft(null);
        setUploads([]);
        setInputError("");
        setSkillInstallOpen(false);
        setSkillCreateOpen(false);
        setReferencePickerOpen(false);
        setBibleOpen(false);
        setCreatingCanvas(false);
        if (!isPage) setAvailableSkills([]);

        if (incomingDraft) return;
        setDraftRead(null);
        restoreDraft(null);
        const finish = (saved: AssistantInputDraft | null | undefined) => {
            if (generation !== inputGeneration.current) return;
            restoreDraft(saved);
            setDraftRead({ identity: draftIdentity, scope: draftScope, status: saved === undefined ? "error" : "ready" });
        };
        void readAssistantInputDraft(draftIdentity).then(finish, () => finish(undefined));
    }, [draftIdentity, draftRetry, draftScope, incomingDraft, isPage, restoreDraft]);

    useEffect(() => {
        if (!inputReady) return;
        const generation = inputGeneration.current;
        const version = ++draftWriteVersion.current;
        void saveAssistantInputDraft(draftIdentity, { text: draft, attachments, skills: selectedSkills, externalReferences, requestedSkillId, resultSelection, template, automaticSkillId })
            .catch(() => { if (generation === inputGeneration.current && version === draftWriteVersion.current) setInputError("未发送内容暂时无法保存，请保持窗口打开。"); });
    }, [attachments, draft, draftIdentity, draftScope, inputReady, externalReferences, selectedSkills, requestedSkillId, resultSelection, template, automaticSkillId]);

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
        if (readOnly || !inputReady) return;
        if (attachmentCount.current + files.length > ASSISTANT_ATTACHMENT_LIMIT) { setInputError(`一次最多添加 ${ASSISTANT_ATTACHMENT_LIMIT} 个文件或素材`); return; }
        setInputError("");
        attachmentCount.current += files.length;
        const entries = files.map(file => ({ id: createClientId(), file, busy: true }));
        setUploads(items => [...items, ...entries]);
        entries.forEach(item => void upload(item.id, item.file));
    }, [inputReady, readOnly, upload]);

    const loadPrompts = useCallback(async () => {
        try {
            const data = await getAssistantPersonalization();
            if (!mountedRef.current) return;
            setAvailablePrompts(data.prompts);
        } catch {
            // Optional personalization list; keep slash menu usable for skills even if unavailable.
        }
    }, []);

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

    const requestedSkillMissing = Boolean(requestedSkillId && !availableSkills.some(
        skill => skill.skillId === requestedSkillId && skill.versionId && skill.contentHash,
    ));
    useEffect(() => {
        if (requestedSkillMissing) {
            void loadSkills();
        }
    }, [requestedSkillId, requestedSkillMissing, loadSkills]);

    // 新的一条选择又可以被带上：用户移除只对当前这条消息生效。
    useEffect(() => {
        setSelectionAttached(true);
    }, [selectedNodeIds.join(",")]);

    const hasReceivedOutput = hasAssistantStreamingOutput(assistant.streamed, assistant.reasoning);
    const [slowStreamingHint, setSlowStreamingHint] = useState(false);
    useEffect(() => {
        setSlowStreamingHint(false);
        if (!assistant.streaming || hasReceivedOutput) return;
        const timer = setTimeout(() => setSlowStreamingHint(true), 12_000);
        return () => clearTimeout(timer);
    }, [assistant.streaming, hasReceivedOutput]);

    const turnCount = assistant.turns.length;
    const latestTurnId = assistant.turns.at(-1)?.turnId;
    const sidePanelEntries = usePluginSlot("canvas.sidePanel");
    const activePluginPanel = sidePanelEntries.find((entry) => entry.payload.id === activeSidePanelId);
    const ActivePluginPanelComp = activePluginPanel?.payload.component;
    const showPageLaunchpad = isPage
        && (!assistant.canvasId || assistant.historyLoaded)
        && !assistant.historyError
        && turnCount === 0
        && !assistant.pendingUserText
        && !assistant.pendingAttachments.length
        && !assistant.streaming;
    const { logRef, threadRef, scrolledBack, followLatest, followAfterSend, onScroll } = useAssistantTranscriptScroll(
        `${draftIdentity}:${assistant.sessionId || ""}`,
        !showPageLaunchpad && (isPage || !ActivePluginPanelComp),
        latestTurnId,
    );

    const notice = assistant.status && !assistant.status.available && assistant.status.reason !== "host_starting" ? assistantStatusNotice(assistant.status.reason) : null;
    const composerDisabled = readOnly || !inputReady;
    const composerReason = readOnly ? "这个画布是只读的，不能让助手改动。" : draftStatus === "error" ? "未能读取草稿，请重新读取后继续。" : !inputReady ? "正在读取未发送内容…" : undefined;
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
            followAfterSend();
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
    }, [assistant, followAfterSend, inputReady, insertDroppedNodeTokens, onConsumeComposerRequest, pendingComposerRequest, readOnly]);

    const requestLowResSample = useCallback((action: ProposalLowResSampleAction) => {
        if (readOnly || assistant.streaming || assistant.sessionBusy || assistant.compacting || assistant.awaitingReceipt) return;
        followAfterSend();
        const targetNodeIds = !props.nodes || props.nodes.some((node) => node.id === action.nodeId) ? [action.nodeId] : [];
        void assistant.send(action.prompt, targetNodeIds, [], {});
    }, [assistant, followAfterSend, props.nodes, readOnly]);

    const requestReproposeProposal = useCallback((action: ProposalReproposeAction) => {
        if (readOnly || assistant.streaming || assistant.sessionBusy || assistant.compacting || assistant.awaitingReceipt) return;
        followAfterSend();
        const targetNodeIds = !props.nodes
            ? action.nodeIds
            : action.nodeIds.filter((id) => props.nodes!.some((node) => node.id === id));
        void assistant.send(action.prompt, targetNodeIds, [], {});
    }, [assistant, followAfterSend, props.nodes, readOnly]);

    const handlePickVersionCandidate = useCallback((candidate: AssistantCompareCandidate, action: "upscale" | "proceed") => {
        if (readOnly || assistant.streaming || assistant.sessionBusy || assistant.compacting || assistant.awaitingReceipt) return;
        if (candidate.node.metadata?.batchRootId) {
            props.onSetBatchPrimary?.(candidate.node);
        } else if (candidate.node.metadata?.versionOfNodeId || candidate.node.metadata?.versionPrimary !== undefined) {
            props.onSetPrimaryVersion?.(candidate.node.id);
        }
        followAfterSend();
        void assistant.send(buildCandidatePickPrompt(candidate, action), [candidate.node.id], [], {});
    }, [assistant, followAfterSend, props.onSetBatchPrimary, props.onSetPrimaryVersion, readOnly]);

    const send = useCallback(async () => {
        const text = draft;
        if (
            creatingCanvasGenRef.current === inputGeneration.current ||
            (!text.trim() && !attachments.length) ||
            readOnly ||
            !inputReady ||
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
                const titleText = formatAssistantMentionText(
                    attachmentReferences.reduce((title, reference) => (
                        title.replaceAll(canvasResourceMentionToken(reference), `@${reference.label}`)
                    ), text),
                    { nodes: props.nodes, references: mergedReferences, assets: useAssetStore.getState().assets },
                );
                const mentionLabels = [
                    ...attachmentReferences.map((reference) => reference.label),
                    ...mergedReferences.map((reference) => reference.label),
                ].filter(Boolean);
                targetCanvasId = await props.onEnsureCanvas({ text: titleText, skills: currentSkills, starterTitle, mentionLabels });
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
        followAfterSend();
        setInputError("");
        setDraft("");
        setResultSelection(null);
        setAttachments([]);
        setExternalReferences({});
        restoreTemplates();
        setPendingMandateDraft(null);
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
    }, [activeStarterId, assistant, attachedIds, attachmentReferences, attachments, draft, draftIdentity, inputReady, externalReferences, followAfterSend, mergedReferences, pendingMandateDraft, props.nodes, props.onEnsureCanvas, props.pageStarters, readOnly, requestedSkillId, restoreTemplates, selectedSkills, uploads.length]);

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

    const sessionsDisabled = assistant.streaming || assistant.sessionBusy || assistant.compacting || creatingCanvas;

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
                {assistant.canRetry ? <Button size="small" onClick={() => { followAfterSend(); assistant.retryLast(); }}>重试</Button> : null}
                {!assistant.canRetry && !assistant.historyError ? <Button size="small" loading={assistant.historyLoading} onClick={() => void assistant.reloadHistory()}>重新读取</Button> : null}
                <Button size="small" type="text" onClick={assistant.dismissError}>知道了</Button>
            </div>
        </div>
    ) : null;

    const confirmAssetReferences = (payloads: InsertAssetPayload[]) => {
        if (!mountedRef.current || inputGeneration.current !== assetPickerGeneration || !inputReady) return;
        const selected = payloads.map(resolveAssistantAssetSelection);
        const snapshots = Object.fromEntries(selected.flatMap((item) => item.external ? [[item.external.key, item.external.snapshot]] : []));
        setExternalReferences((current) => ({ ...current, ...snapshots }));
        const localRefs = selected.flatMap((item) => item.external ? [] : [item.reference]);
        if (localRefs.length) {
            setPickedAssetReferences((current) => {
                const next = new Map(current.map((item) => [item.assetId || item.id, item]));
                for (const ref of localRefs) next.set(ref.assetId || ref.id, ref);
                return [...next.values()];
            });
        }
        setDraft((current) => {
            const additions = [...new Set(selected.map(({ token }) => token))].filter(token => !current.includes(token));
            return additions.length ? appendAssistantDraft(current, additions.join(" ")) : current;
        });
        setInputError("");
    };
    const installSkill = readOnly ? undefined : () => {
        setSkillInstallGeneration(inputGeneration.current);
        setSkillInstallOpen(true);
    };
    const skillChips = inputReady && selectedSkills.length > 0 ? (
        <div className="canvas-assistant-chips">
            {selectedSkills.map(skill => (
                <span className="canvas-assistant-chip" key={skill.skillId}>
                    {isPage ? <Sparkles size={12} aria-hidden="true" /> : "技能："}
                    <span>{skill.skillName || skill.skillId}</span>
                    {!isPage ? ` · ${skill.version || skill.versionId}` : null}
                    <button type="button" aria-label={`移除技能 ${skill.skillName || skill.skillId}`} onClick={() => templates.removeSkill(skill.skillId)}>
                        <X size={12} />
                    </button>
                </span>
            ))}
        </div>
    ) : null;

    const composerElement = (
        <CanvasAssistantComposer
            variant="studio"
            studioLaunchpad={showPageLaunchpad}
            studioSidebar={!isPage}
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
            hostModel={assistant.status?.model}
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
            references={inputReady ? composerReferences : references}
            selectedAssetReferences={inputReady ? pickedAssetReferences : undefined}
            attachmentReferenceRequest={attachmentReferenceRequest}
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
            inputBusy={creatingCanvas || !inputReady || assistant.awaitingReceipt || uploads.length > 0 || attachments.some(item => Boolean(attachmentRangeError(item)))}
            onFiles={addFiles}
            onOpenAssetLibrary={inputReady ? () => {
                setReferencePickerOpen(false);
                setAssetPickerGeneration(inputGeneration.current);
            } : undefined}
            onOpenReferences={assistant.canvasId ? () => setReferencePickerOpen(value => !value) : undefined}
            onOpenSkills={() => { setReferencePickerOpen(false); void loadSkills(); }}
            onCreateSkill={isPage && !readOnly ? () => setSkillCreateOpen(true) : undefined}
            availableSkills={availableSkills}
            availablePrompts={availablePrompts}
            selectedSkills={inputReady ? selectedSkills : []}
            skillsLoading={skillsLoading}
            skillsError={skillsError}
            onRequestSkills={loadSkills}
            onRequestPrompts={loadPrompts}
            onInstallSkill={installSkill}
            onSelectSlashSkill={templates.toggleSkill}
            onDropNodes={insertDroppedNodeTokens}
            nodeDropActive={props.nodeDropActive}
            externalCaretRequest={composerCaretRequest}
            skillChips={skillChips}
            inputContent={<>
                <CanvasAssistantAttachments
                    attachments={inputReady ? attachments : []}
                    onChange={(index, value) => setAttachments(items => items.map((item, i) => i === index ? value : item))}
                    onReference={composerDisabled ? undefined : (attachment) => {
                        const reference = attachmentReferences.find(item => item.mentionToken === assistantAttachmentMentionToken(attachment));
                        if (reference) setAttachmentReferenceRequest({ reference });
                    }}
                    onRemove={index => {
                        const token = assistantAttachmentMentionToken(attachments[index]);
                        const remaining = attachments.filter((_, i) => i !== index);
                        if (!remaining.some(item => assistantAttachmentMentionToken(item) === token)) {
                            setDraft(current => current.replaceAll(token, ""));
                        }
                        setAttachments(remaining);
                    }}
                />
                {(inputReady ? uploads : []).map(item => <div key={item.id} className="canvas-assistant-notice" role="status"><span>{item.file.name} · {item.busy ? "正在保存素材…" : item.error}</span>
                    {!item.busy ? <><Button size="small" onClick={() => void upload(item.id, item.file)}>重试上传</Button><Button size="small" onClick={() => setUploads(items => items.filter(value => value.id !== item.id))}>移除</Button></> : null}</div>)}
                {inputError ? <p className="canvas-assistant-meta" role="status">{inputError}</p> : null}
                {isPage && inputReady && requestedSkillId ? (
                    <div className="canvas-assistant-notice" role="status">
                        <span>{skillsLoading ? "正在读取所选技能…" : skillsError || "所选技能尚未安装。可安装后重新读取，或跳过这个技能。"}</span>
                        {!skillsLoading ? (
                            <>
                                <Button size="small" onClick={() => void loadSkills()}>重新读取</Button>
                                <Button size="small" onClick={() => templates.removeSkill(requestedSkillId)}>{selectedSkills.length ? "跳过模板技能" : "仅发送提示词"}</Button>
                            </>
                        ) : null}
                    </div>
                ) : null}
                {draftStatus === "error" ? <Button size="small" onClick={() => setDraftRetry({ prepared: preparedDraft })}>重新读取草稿</Button> : null}
                {referencePickerOpen && inputReady ? <div className="canvas-assistant-picker" aria-label="画布参考素材">{mediaReferences.length ? mediaReferences.map(reference => <button type="button" key={reference.id} onClick={() => { try { const picked = resolveCanvasReferenceForAssistant(reference); if (picked.kind === "external") { setExternalReferences((current) => ({ ...current, [picked.key]: picked.snapshot })); setDraft((current) => appendAssistantDraft(current, picked.mentionToken)); } else { if (attachmentCount.current >= ASSISTANT_ATTACHMENT_LIMIT) throw new Error(`一次最多添加 ${ASSISTANT_ATTACHMENT_LIMIT} 个文件或素材`); attachmentCount.current++; setAttachments(items => [...items, picked.attachment]); } setInputError(""); setReferencePickerOpen(false); } catch (error) { setInputError(error instanceof Error ? error.message : "无法添加素材"); } }}>{reference.title || reference.label}</button>) : <span className="canvas-assistant-meta">当前画布暂无可用素材</span>}</div> : null}
            </>}
        />
    );

    const logChildren = (
        <CanvasAssistantTranscriptLog
            assistant={assistant}
            isPage={isPage}
            readOnly={readOnly}
            inputReady={inputReady}
            composerDisabled={composerDisabled}
            slowStreamingHint={slowStreamingHint}
            nodes={props.nodes}
            references={mergedReferences}
            proposalFeedback={props.proposalFeedback}
            runningProposalIds={props.runningProposalIds}
            continuation={props.continuation}
            errorElement={errorElement}
            onLocateNodes={onLocateNodes}
            onOpenInCanvas={props.onOpenInCanvas}
            onRunProposal={onRunProposal}
            onReproposeProposal={requestReproposeProposal}
            onPickEmptyDraft={prompt => templates.chooseTemplate({ prompt })}
            onRequestLowResSample={requestLowResSample}
            onPickVersionCandidate={handlePickVersionCandidate}
            onCheckResults={prepareResultCheck}
            onContinueTurn={() => {
                if (!assistant.streaming && (assistant.error || assistant.awaitingReceipt)) {
                    assistant.dismissError();
                }
                setDraft(current => appendAssistantDraft(current, ASSISTANT_CONTINUE_PROMPT));
            }}
        />
    );

    const content = (
        <div
            ref={props.pagePanelRef}
            className="canvas-assistant-panel"
            data-layout={isPage ? "page" : "sidebar"}
            data-launchpad={isPage && showPageLaunchpad ? "true" : "false"}
            data-canvas-no-zoom
            inert={isPage && props.switchingProject}
        >
            {isPage && showPageLaunchpad ? <CanvasAssistantLaunchpadWave /> : null}
            {!(isPage && !assistant.canvasId) ? (
                <CanvasAssistantHeader
                    isPage={isPage}
                    canvasId={assistant.canvasId}
                    canvasTitle={props.canvasTitle}
                    pageHeaderActions={props.pageHeaderActions}
                    onRenameProject={props.onRenameProject}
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
                    startersDisabled={composerDisabled || creatingCanvas}
                    onSelectStarter={starter => templates.chooseTemplate({ prompt: starter.prompt, starterId: starter.id, skillId: starter.skillId })}
                    onSelectStyleStarter={starter => templates.chooseTemplate({ prompt: starter.draft })}
                />
            ) : (
                <>
                    {!isPage ? noticeElement : null}

                    <div className="canvas-assistant-transcript">
                        <div ref={logRef} className="canvas-assistant-log" role="region" aria-label="对话消息" tabIndex={0} onScroll={onScroll}>
                            <div ref={threadRef} className={isPage ? "canvas-assistant-thread canvas-assistant-page-thread" : "canvas-assistant-thread"}>
                                {logChildren}
                            </div>
                        </div>
                        {scrolledBack ? <button type="button" className="canvas-assistant-jump-latest" aria-label="回到最新消息"
                            onClick={() => { followLatest(); logRef.current?.focus({ preventScroll: true }); }}>
                            <ArrowDown size={16} aria-hidden="true" />
                        </button> : null}
                    </div>

                    {isPage ? <div className="canvas-assistant-page-composer-dock">{composerElement}</div> : composerElement}
                </>
            )}

            {templates.pendingTemplate ? (
                <AppModal
                    open={Boolean(templates.pendingTemplate)}
                    title="应用创作模板"
                    width={420}
                    onCancel={templates.cancelTemplate}
                    footer={[
                        <Button key="cancel" onClick={templates.cancelTemplate}>取消</Button>,
                        <Button key="replace" onClick={() => templates.confirmTemplate("replace")}>替换草稿</Button>,
                        <Button key="append" type="primary" onClick={() => templates.confirmTemplate("append")}>保留原文并追加</Button>,
                    ]}
                >
                    输入框已有内容。请选择追加模板，或替换当前草稿。
                </AppModal>
            ) : null}
            {assetPickerGeneration !== null ? <Suspense fallback={null}>
                <AssetPickerModal open purpose="reference" onClose={() => setAssetPickerGeneration(null)} onInsert={confirmAssetReferences} />
            </Suspense> : null}
            {skillCreateOpen ? <Suspense fallback={null}>
                <AssistantSkillEditor open skill={null} onClose={() => setSkillCreateOpen(false)} onSaved={() => { setSkillCreateOpen(false); void loadSkills(); }} />
            </Suspense> : null}
            <SkillInstallModal open={skillInstallOpen} onClose={() => setSkillInstallOpen(false)} onInstalled={skill => {
                if (skillInstallGeneration !== inputGeneration.current) return;
                setSkillInstallOpen(false);
                if (!skill.versionId || !/^[a-f0-9]{64}$/i.test(skill.contentHash)) {
                    setInputError("技能已安装，但没有读到可用版本，请重新读取技能。");
                    void loadSkills();
                    return;
                }
                templates.addSkill(skill);
                void loadSkills();
            }} />
            {assistant.canvasId ? <CreativeBibleDrawer open={bibleOpen} onClose={() => setBibleOpen(false)} canvasId={assistant.canvasId} nodes={props.nodes} /> : null}
        </div>
    );

    if (isPage) {
        return (
            <section className="canvas-assistant-page-shell" aria-label="qisiTV Agent" aria-busy={props.switchingProject || undefined}>
                {content}
                {props.switchingProject ? <span className="canvas-assistant-project-switch-status" role="status">正在打开项目…</span> : null}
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
                aria-label="qisiTV 创作助手"
            >
                {content}
            </AppDrawer>
        );
    }

    return (
        <aside ref={sidebarRef} className="canvas-assistant-sidebar" aria-label="qisiTV 创作助手" style={{ width: assistant.width, flexBasis: assistant.width }}>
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
