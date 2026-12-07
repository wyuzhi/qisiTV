import { ArrowUpRight } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";

import { WorkspaceRunningCapsule } from "@/components/layout/workspace-running-capsule";
import { buildCanvasAgentMentionReferences } from "@/lib/canvas/canvas-resource-references";
import { isEmbeddedRuntime } from "@/lib/embedded-runtime";
import { navigateToSettings } from "@/lib/settings-navigation";
import { CanvasAssistantSidebar, type AssistantPageStarter } from "@/pages/canvas/canvas-assistant-sidebar";
import { useCanvasAssistant } from "@/pages/canvas/use-canvas-assistant";
import { useCanvasAssistantContinuation } from "@/pages/canvas/use-canvas-assistant-continuation";
import { useCanvasAssistantProposal } from "@/pages/canvas/use-canvas-assistant-proposal";
import type { Skill } from "@/services/api/skills";
import {
    createLocalCanvasProject,
    hydrateLocalCanvasProjectsFromBackend,
    openLocalCanvasProjectFromBackend,
    refreshLocalCanvasProjectIfChanged,
} from "@/services/local-workspace-repository";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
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
        description: "拆爆款结构与台词，480p 试样验收后批量出片",
        prompt: "请使用爆款视频复刻工作流：先帮我拆解我上传的参考爆款视频的节奏结构、画面镜头与钩子台词，再结合我的品牌/产品信息出 480p 试样供验收，确认后再批量出片。",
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

function deriveCanvasTitle(text: string, starterTitle?: string): string {
    return derivePromptCanvasTitle(text, starterTitle, COMMERCIAL_WORKFLOW_PROMPTS);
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

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    const canvasId = (searchParams.get("canvasId") || "").trim();
    const canvasIdRef = useRef(canvasId);
    canvasIdRef.current = canvasId;
    const initialSkillId = (searchParams.get("skill") || "").trim();
    const initialPrompt = searchParams.get("prompt") || "";
    const embedded = isEmbeddedRuntime();

    const activeProject = useMemo(
        () => (canvasId ? localProjects.find((project) => project.id === canvasId) ?? null : null),
        [canvasId, localProjects],
    );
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
        if (!canvasId || embedded) return;
        if (!activeProject || activeProject.summaryOnly) {
            void openLocalCanvasProjectFromBackend(canvasId).catch(() => undefined);
        }
    }, [activeProject, canvasId, embedded]);

    const assistant = useCanvasAssistant({
        canvasId,
        alwaysOpen: true,
        onCanvasChanged: async (changedCanvasId) => {
            if (changedCanvasId) {
                await refreshLocalCanvasProjectIfChanged(changedCanvasId).catch(() => undefined);
            }
        },
    });

    useEffect(() => {
        if (canvasId) {
            useWorkspaceMultiProjectStore.getState().markCanvasVisited(canvasId);
        }
        if (!embedded) {
            void useWorkspaceMultiProjectStore.getState().refreshSummary({ activeCanvasId: canvasId });
        }
    }, [assistant.streaming, canvasId, embedded]);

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
        async (input: { text: string; starterTitle?: string }) => {
            const startCanvasId = canvasIdRef.current;
            const title = deriveCanvasTitle(input.text, input.starterTitle);
            const { id } = await createLocalCanvasProject(title);
            if (!mountedRef.current || canvasIdRef.current !== startCanvasId) return "";
            setSearchParams({ canvasId: id }, { replace: true });
            return id;
        },
        [setSearchParams],
    );

    const handleLocateNodes = useCallback(() => {
        if (!canvasId) return;
        void navigate(`/canvas/${encodeURIComponent(canvasId)}`);
    }, [canvasId, navigate]);

    const canvasTitle = activeProject?.title?.trim() || "创作";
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
            aria-label="在画布中打开"
        >
            <ArrowUpRight size={14} aria-hidden="true" />
            <span className="canvas-assistant-open-canvas-label" aria-hidden="true">
                <span>在画布中打开</span>
            </span>
        </Link>
    ) : null;

    return (
        <CanvasAssistantSidebar
            layout="page"
            assistant={assistant}
            canvasTitle={canvasTitle}
            heroEyebrow={heroEyebrow}
            heroTitle={canvasId ? canvasTitle : <CreateAgentTitle brandName={brandName} />}
            pageStarters={COMMERCIAL_WORKFLOW_STARTERS}
            initialPrompt={initialPrompt}
            initialSkillId={initialSkillId}
            pageHeaderActions={pageHeaderActions}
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
