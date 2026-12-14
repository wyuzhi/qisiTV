import { ArrowUpRight } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";

import { WorkspaceRunningCapsule } from "@/components/layout/workspace-running-capsule";
import { showWorkspaceArchiveToast } from "@/components/layout/workspace-archive-toast";
import { buildCanvasAgentMentionReferences } from "@/lib/canvas/canvas-resource-references";
import { isEmbeddedRuntime } from "@/lib/embedded-runtime";
import { navigateToSettings } from "@/lib/settings-navigation";
import { getActiveUserScope, onStorageNamespaceChange } from "@/lib/user-scope";
import { CanvasAssistantSidebar, type AssistantPageStarter } from "@/pages/canvas/canvas-assistant-sidebar";
import { useCanvasAssistant } from "@/pages/canvas/use-canvas-assistant";
import { useCanvasAssistantContinuation } from "@/pages/canvas/use-canvas-assistant-continuation";
import { useCanvasAssistantProposal } from "@/pages/canvas/use-canvas-assistant-proposal";
import type { Skill } from "@/services/api/skills";
import { CREATE_LAUNCHPAD_DRAFT_KEY, readAssistantInputDraft, type PreparedAssistantInputDraft } from "@/services/assistant-attachments";
import {
    createLocalCanvasProject,
    hydrateLocalCanvasProjectsFromBackend,
    openLocalCanvasProjectFromBackend,
    refreshLocalCanvasProjectIfChanged,
} from "@/services/local-workspace-repository";
import { renameWorkspaceCanvasProject } from "@/services/workspace-project-repository";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { resolveCanvasProjectDisplayTitle } from "@/lib/canvas/canvas-workspace-project";
import { deriveCanvasTitle as derivePromptCanvasTitle } from "@/lib/canvas/derive-canvas-title";
import { useAppearanceStore } from "@/stores/use-appearance-store";
import { useWorkspaceMultiProjectStore } from "@/stores/use-workspace-multi-project-store";
import type { CanvasConnection, CanvasNodeData } from "@/types/canvas";
import { CreateAgentTitle } from "./create-agent-title-reel";
import "./create-agent-home.css";

const EMPTY_NODES: CanvasNodeData[] = [];
const EMPTY_CONNECTIONS: CanvasConnection[] = [];

export const COMMERCIAL_WORKFLOW_STARTERS: readonly AssistantPageStarter[] = [
    {
        id: "viral-video-clone",
        skillId: "viral-video-clone",
        title: "爆款视频复刻",
        shortTitle: "爆款复刻",
        description: "看画面听原声拆镜建分镜表，选主力模型先试样再出全片",
        prompt: "请使用爆款视频复刻工作流：先完整拆解我提供的参考爆款视频（自动识别切点、动态画面动作、原声台词与配乐节奏），列出保留/替换清单和素材分工，默认对齐原片时长与节奏生成分镜表，确认路线与主力模型后先试样验收，再精出全片。",
    },
    {
        id: "product-multilingual-ugc",
        skillId: "product-multilingual-ugc",
        title: "产品图多语种 UGC 带货",
        shortTitle: "多语种带货",
        description: "1–3 张商品图出 3 个 5s 钩子 AB 测与多语原生口播",
        prompt: "请使用产品图多语种 UGC 带货工作流：基于我提供的商品图，设计 3 个不同角度的 5 秒黄金钩子 AB 测方案，并生成适配目标市场的多语种原生口播带货成片。",
    },
    {
        id: "talking-head-auto-edit",
        skillId: "talking-head-auto-edit",
        title: "口播视频自动精剪包装",
        shortTitle: "口播精剪",
        description: "免费去气口加字幕，智能标出枯燥段一键补 B-Roll",
        prompt: "请使用口播视频自动精剪包装工作流：帮我去除口播素材里的静音气口与卡顿、自动生成高亮字幕，并标记出画面单调的枯燥段给出可一键补充的 B-Roll 方案。",
    },
    {
        id: "beeftv-drama-precheck",
        skillId: "beeftv-drama-precheck",
        title: "微短剧过审与精品预检",
        shortTitle: "短剧预检",
        description: "查红线、同质化与画面穿帮，免费补加「AI生成」角标",
        prompt: "请使用微短剧过审与精品预检工作流：先免费体检我上传的视频黑场静音并本地转写台词，排查违规红线、低质同质化套路、字幕错别字、画面穿帮与缺失 AI 标识，按需免费补加本地「AI生成」合规角标并导出分级整改报告。",
    },
];

const COMMERCIAL_WORKFLOW_PROMPTS = COMMERCIAL_WORKFLOW_STARTERS.map((item) => item.prompt);

function deriveCanvasTitle(text: string, starterTitle?: string, mentionLabels?: ReadonlyArray<string>): string {
    return derivePromptCanvasTitle(text, starterTitle, COMMERCIAL_WORKFLOW_PROMPTS, mentionLabels);
}

export default function CreatePage() {
    const navigate = useNavigate();
    const [searchParams, setSearchParams] = useSearchParams();
    const brandName = useAppearanceStore((state) => state.appearance.brandName);
    const localProjects = useCanvasStore((state) => state.projects);
    const sessionsByCanvas = useWorkspaceMultiProjectStore((state) => state.sessionsByCanvas);
    const pendingApprovals = useWorkspaceMultiProjectStore((state) => state.pendingApprovals);
    const [addedSkills, setAddedSkills] = useState<Skill[]>([]);
    const mountedRef = useRef(true);
    const projectPanelRef = useRef<HTMLDivElement>(null);
    const projectFadeRef = useRef<Animation | null>(null);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            projectFadeRef.current?.cancel();
            projectFadeRef.current = null;
        };
    }, []);

    const requestedCanvasId = (searchParams.get("canvasId") || "").trim();
    const requestedCanvasRef = useRef(requestedCanvasId);
    requestedCanvasRef.current = requestedCanvasId;
    const [displayedProject, setDisplayedProject] = useState<{ id: string; inputDraft?: PreparedAssistantInputDraft }>({ id: requestedCanvasId });
    const draftScope = useSyncExternalStore(onStorageNamespaceChange, getActiveUserScope, getActiveUserScope);
    const initialSkillId = (searchParams.get("skill") || "").trim();
    const initialPrompt = searchParams.get("prompt") || "";
    const embedded = isEmbeddedRuntime();
    const canvasId = embedded ? requestedCanvasId : displayedProject.id;
    const switchingProject = requestedCanvasId !== canvasId;

    const activeProject = useMemo(
        () => (canvasId ? localProjects.find((project) => project.id === canvasId) ?? null : null),
        [canvasId, localProjects],
    );
    const requestedProject = switchingProject
        ? localProjects.find((project) => project.id === requestedCanvasId)
        : activeProject;
    const nodes = activeProject?.nodes ?? EMPTY_NODES;
    const connections = activeProject?.connections ?? EMPTY_CONNECTIONS;
    const nodesRef = useRef(nodes);
    nodesRef.current = nodes;
    const connectionsRef = useRef(connections);
    connectionsRef.current = connections;

    const references = useMemo(() => buildCanvasAgentMentionReferences(nodes), [nodes]);

    const runningSessions = useMemo(
        () => Object.values(sessionsByCanvas).filter((item) => item.busy),
        [sessionsByCanvas],
    );

    useEffect(() => {
        if (!embedded) {
            void hydrateLocalCanvasProjectsFromBackend().catch(() => undefined);
        }
    }, [embedded]);

    useEffect(() => {
        if (!requestedCanvasId || embedded) return;
        if (!requestedProject || requestedProject.summaryOnly) {
            void openLocalCanvasProjectFromBackend(requestedCanvasId).catch(() => undefined);
        }
    }, [requestedCanvasId, requestedProject, embedded]);

    const assistant = useCanvasAssistant({
        canvasId,
        alwaysOpen: true,
        onCanvasChanged: async (changedCanvasId) => {
            if (changedCanvasId) {
                await refreshLocalCanvasProjectIfChanged(changedCanvasId).catch(() => undefined);
            }
        },
    });

    const { prepareHistory } = assistant;
    const historyStarting = !assistant.status || assistant.status.reason === "host_starting";
    useLayoutEffect(() => {
        function fadePanelTo(opacity: number, duration: number) {
            const panel = projectPanelRef.current;
            const previous = projectFadeRef.current;
            const from = previous && panel ? Number(getComputedStyle(panel).opacity) : 1;
            previous?.cancel();
            projectFadeRef.current = null;
            if (!panel || typeof panel.animate !== "function" || from === opacity || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
            const animation = panel.animate([{ opacity: from }, { opacity }], { duration, easing: "ease-out", fill: "both" });
            projectFadeRef.current = animation;
            return animation;
        }

        // After switching or changing targets mid-fade, recover from the current opacity.
        const fadeIn = fadePanelTo(1, 150);
        if (fadeIn) void fadeIn.finished.then(() => {
            if (projectFadeRef.current !== fadeIn) return;
            fadeIn.cancel();
            projectFadeRef.current = null;
        }, () => undefined);

        if (!switchingProject) return;
        let current = true;
        const isCurrent = () => current && requestedCanvasRef.current === requestedCanvasId && getActiveUserScope() === draftScope;
        const identity = requestedCanvasId || CREATE_LAUNCHPAD_DRAFT_KEY;
        void Promise.all([
            requestedCanvasId && !historyStarting ? prepareHistory(requestedCanvasId) : undefined,
            readAssistantInputDraft(identity).catch(() => undefined),
        ]).then(async ([, draft]) => {
            if (!isCurrent()) return;
            const fadeOut = fadePanelTo(0.68, 95);
            await fadeOut?.finished.catch(() => undefined);
            if (!isCurrent()) return;
            setDisplayedProject({ id: requestedCanvasId, inputDraft: { identity, scope: draftScope, draft } });
        });
        return () => { current = false; };
    }, [draftScope, historyStarting, prepareHistory, requestedCanvasId, switchingProject]);

    useEffect(() => {
        if (requestedCanvasId) {
            useWorkspaceMultiProjectStore.getState().markCanvasVisited(requestedCanvasId);
        }
        if (!embedded) {
            void useWorkspaceMultiProjectStore.getState().refreshSummary({ activeCanvasId: requestedCanvasId });
        }
    }, [assistant.streaming, requestedCanvasId, embedded]);

    const continuation = useCanvasAssistantContinuation(assistant, Boolean(canvasId) && !embedded);

    const { runAssistantProposal, assistantProposalFeedback, runningProposalIds } = useCanvasAssistantProposal({
        projectId: canvasId,
        addedSkills,
        nodesRef,
        connectionsRef,
        handledProposals: assistant.handledProposals,
        markProposalHandled: assistant.markProposalHandled,
        continuationSessionId: assistant.sessionId,
        continuePlan: Boolean(assistant.plan?.items.some((item) => item.status !== "done")),
        onContinuationArmed: continuation.refresh,
        onMandateUpdated: (mandate) => {
            if (mandate !== undefined) assistant.applyActiveMandate(mandate);
            else void assistant.refreshMandate();
        },
    });

    const handleEnsureCanvas = useCallback(
        async (input: { text: string; starterTitle?: string; mentionLabels?: string[] }) => {
            const startCanvasId = requestedCanvasRef.current;
            const title = deriveCanvasTitle(input.text, input.starterTitle, input.mentionLabels);
            const { id } = await createLocalCanvasProject(title);
            if (!mountedRef.current || requestedCanvasRef.current !== startCanvasId) return "";
            setDisplayedProject({ id, inputDraft: { identity: id, scope: getActiveUserScope(), draft: null } });
            setSearchParams({ canvasId: id }, { replace: true });
            return id;
        },
        [setSearchParams],
    );

    const handleLocateNodes = useCallback(() => {
        if (!canvasId) return;
        void navigate(`/canvas/${encodeURIComponent(canvasId)}`);
    }, [canvasId, navigate]);

    const canvasTitle = resolveCanvasProjectDisplayTitle(activeProject, localProjects, "创作");
    const handleRenameProject = async (title: string) => {
        if (!activeProject || switchingProject || embedded) return;
        try {
            await renameWorkspaceCanvasProject(activeProject.id, title);
        } catch (error) {
            showWorkspaceArchiveToast({
                kind: "error",
                title: error instanceof Error ? error.message : "重命名失败",
            });
        }
    };
    const liveSummaryText = runningSessions.length > 0 && pendingApprovals.length > 0
        ? `${runningSessions.length} 个项目进行中 · ${pendingApprovals.length} 项待确认`
        : pendingApprovals.length > 0
            ? `${pendingApprovals.length} 项待确认`
            : `${runningSessions.length} 个项目进行中`;

    const heroEyebrow = runningSessions.length > 0 || pendingApprovals.length > 0 ? (
        <WorkspaceRunningCapsule
            currentCanvasId={canvasId || undefined}
            placement="bottom"
            trigger={
                <button type="button" className="studio-live-pill">
                    <span
                        className="workspace-project-status-dot"
                        data-phase={pendingApprovals.length > 0 ? "approval" : "running"}
                    />
                    <span>{liveSummaryText}</span>
                </button>
            }
        />
    ) : undefined;

    const pageHeaderActions = canvasId ? (
        <Link
            to={`/canvas/${encodeURIComponent(canvasId)}`}
            className="canvas-assistant-page-primary-btn"
        >
            <ArrowUpRight size={14} aria-hidden="true" />
            <span className="canvas-assistant-open-canvas-label">在画布中打开</span>
        </Link>
    ) : null;

    return (
        <CanvasAssistantSidebar
            layout="page"
            assistant={assistant}
            switchingProject={switchingProject}
            pagePanelRef={projectPanelRef}
            preparedInputDraft={embedded ? undefined : displayedProject.inputDraft}
            canvasTitle={canvasTitle}
            heroEyebrow={heroEyebrow}
            heroTitle={canvasId ? canvasTitle : <CreateAgentTitle brandName={brandName} />}
            pageStarters={COMMERCIAL_WORKFLOW_STARTERS}
            initialPrompt={switchingProject ? undefined : initialPrompt}
            initialSkillId={switchingProject ? undefined : initialSkillId}
            pageHeaderActions={pageHeaderActions}
            onRenameProject={activeProject && !embedded ? handleRenameProject : undefined}
            onEnsureCanvas={handleEnsureCanvas}
            onSkillsLoaded={setAddedSkills}
            dockable={false}
            readOnly={embedded}
            selectedNodeIds={[]}
            references={references}
            nodes={nodes}
            continuation={canvasId ? continuation : undefined}
            proposalFeedback={assistantProposalFeedback}
            runningProposalIds={runningProposalIds}
            onLocateNodes={handleLocateNodes}
            onRunProposal={runAssistantProposal}
            onOpenModelSettings={() => navigateToSettings({ section: "models" })}
        />
    );
}
