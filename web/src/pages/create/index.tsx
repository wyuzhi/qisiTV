import { Dropdown } from "antd";
import { ArrowUpRight, FolderClock, Images, SquarePen } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";

import { buildCanvasAgentMentionReferences } from "@/lib/canvas/canvas-resource-references";
import { listCanvasWorkspaceProjectRoots } from "@/lib/canvas/canvas-workspace-project";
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
import { useAppearanceStore } from "@/stores/use-appearance-store";
import type { CanvasConnection, CanvasNodeData } from "@/types/canvas";
import { CreationConversationArchiveDrawer } from "./creation-conversation-archive-drawer";
import "./create-agent-home.css";

const EMPTY_NODES: CanvasNodeData[] = [];
const EMPTY_CONNECTIONS: CanvasConnection[] = [];

export const COMMERCIAL_WORKFLOW_STARTERS: readonly AssistantPageStarter[] = [
    {
        id: "viral-video-clone",
        skillId: "viral-video-clone",
        title: "爆款视频复刻",
        description: "拆爆款结构与台词，480p 试样验收后批量出片",
        prompt: "请使用爆款视频复刻工作流：先帮我拆解我上传的参考爆款视频的节奏结构、画面镜头与钩子台词，再结合我的品牌/产品信息出 480p 试样供验收，确认后再批量出片。",
    },
    {
        id: "product-multilingual-ugc",
        skillId: "product-multilingual-ugc",
        title: "产品图多语种 UGC 带货",
        description: "1–3 张商品图出 3 个 5s 钩子 AB 测与多语原生口播",
        prompt: "请使用产品图多语种 UGC 带货工作流：基于我提供的商品图，设计 3 个不同角度的 5 秒黄金钩子 AB 测方案，并生成适配目标市场的多语种原生口播带货成片。",
    },
    {
        id: "talking-head-auto-edit",
        skillId: "talking-head-auto-edit",
        title: "口播视频自动精剪包装",
        description: "免费去气口加字幕，智能标出枯燥段一键补 B-Roll",
        prompt: "请使用口播视频自动精剪包装工作流：帮我去除口播素材里的静音气口与卡顿、自动生成高亮字幕，并标记出画面单调的枯燥段给出可一键补充的 B-Roll 方案。",
    },
    {
        id: "beeftv-drama-precheck",
        skillId: "beeftv-drama-precheck",
        title: "微短剧过审与精品预检",
        description: "查红线、同质化与画面穿帮，免费补加「AI生成」角标",
        prompt: "请使用微短剧过审与精品预检工作流：先免费体检我上传的视频黑场静音并本地转写台词，排查违规红线、低质同质化套路、字幕错别字、画面穿帮与缺失 AI 标识，按需免费补加本地「AI生成」合规角标并导出分级整改报告。",
    },
];

function deriveCanvasTitle(text: string, starterTitle?: string): string {
    const firstLine = text
        .split(/\r?\n/)
        .map((line) => line.replace(/^#+\s*/, "").trim())
        .find(Boolean);
    if (starterTitle && (!firstLine || COMMERCIAL_WORKFLOW_STARTERS.some((item) => item.prompt === text.trim()))) {
        return starterTitle;
    }
    if (!firstLine) return starterTitle || "新创作";
    return firstLine.length > 28 ? `${firstLine.slice(0, 28)}…` : firstLine;
}

export default function CreatePage() {
    const navigate = useNavigate();
    const [searchParams, setSearchParams] = useSearchParams();
    const brandName = useAppearanceStore((state) => state.appearance.brandName);
    const localProjects = useCanvasStore((state) => state.projects);
    const [addedSkills, setAddedSkills] = useState<Skill[]>([]);
    const [ensuringCanvas, setEnsuringCanvas] = useState(false);
    const [archiveOpen, setArchiveOpen] = useState(false);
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
    const recentProjects = useMemo(
        () => listCanvasWorkspaceProjectRoots(localProjects)
            .slice()
            .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
            .slice(0, 12),
        [localProjects],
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
        onCanvasChanged: (changedCanvasId) => {
            if (changedCanvasId) {
                void refreshLocalCanvasProjectIfChanged(changedCanvasId).catch(() => undefined);
            }
        },
    });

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
            setEnsuringCanvas(true);
            try {
                const title = deriveCanvasTitle(input.text, input.starterTitle);
                const { id } = await createLocalCanvasProject(title);
                if (!mountedRef.current || canvasIdRef.current !== startCanvasId) return "";
                setSearchParams({ canvasId: id }, { replace: true });
                return id;
            } finally {
                if (mountedRef.current) setEnsuringCanvas(false);
            }
        },
        [setSearchParams],
    );

    const handleLocateNodes = useCallback(() => {
        if (!canvasId) return;
        void navigate(`/canvas/${encodeURIComponent(canvasId)}`);
    }, [canvasId, navigate]);

    const handleStartFreshConversation = useCallback(() => {
        setSearchParams({}, { replace: false });
    }, [setSearchParams]);

    const recentCanvasMenuItems = useMemo(() => {
        const canvasItems = recentProjects.map((project) => ({
            key: project.id,
            label: (
                <div className="canvas-assistant-history-canvas-row">
                    <span className="canvas-assistant-history-canvas-title">{project.title || "未命名画布"}</span>
                </div>
            ),
            onClick: () => setSearchParams({ canvasId: project.id }, { replace: false }),
        }));
        return [
            ...(canvasItems.length ? canvasItems : [{ key: "empty", label: "还没有历史画布", disabled: true }]),
            { key: "creation-archive", label: "旧创作对话", onClick: () => setArchiveOpen(true) },
        ];
    }, [recentProjects, setSearchParams]);

    const actionsDisabled = ensuringCanvas || assistant.streaming || assistant.sessionBusy || assistant.compacting;
    const canvasTitle = activeProject?.title?.trim() || "创作工作区";

    const pageHeaderActions = (
        <>
            {canvasId ? (
                <button
                    type="button"
                    className="canvas-assistant-page-action-btn"
                    disabled={actionsDisabled}
                    onClick={handleStartFreshConversation}
                >
                    <SquarePen size={14} aria-hidden="true" />
                    <span>新建对话</span>
                </button>
            ) : null}
            <Dropdown
                disabled={actionsDisabled}
                trigger={["click"]}
                placement="bottomRight"
                menu={{ items: recentCanvasMenuItems, selectedKeys: canvasId ? [canvasId] : [] }}
            >
                <button
                    type="button"
                    className="canvas-assistant-page-action-btn"
                    disabled={actionsDisabled}
                    aria-label="历史画布"
                >
                    <FolderClock size={14} aria-hidden="true" />
                    <span>历史画布</span>
                </button>
            </Dropdown>
            {!embedded ? (
                <Link
                    to={canvasId ? `/canvas/${encodeURIComponent(canvasId)}?assetPicker=1` : "/canvas?mode=new&assetPicker=1"}
                    className="canvas-assistant-page-action-btn"
                >
                    <Images size={14} aria-hidden="true" />
                    <span>外部素材</span>
                </Link>
            ) : null}
            {canvasId ? (
                <Link
                    to={`/canvas/${encodeURIComponent(canvasId)}`}
                    className="canvas-assistant-page-primary-btn"
                >
                    <span>在画布中打开</span>
                    <ArrowUpRight size={14} aria-hidden="true" />
                </Link>
            ) : null}
        </>
    );

    return (
        <>
            <CanvasAssistantSidebar
                layout="page"
                assistant={assistant}
                canvasTitle={canvasTitle}
                heroTitle={`和 ${brandName} 一起创作`}
                heroSubtitle="直接描述你的视频想法、拖入参考素材，或选一个工作流交给 BeefTV Agent 完成"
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
                onOpenInCanvas={canvasId ? () => void navigate(`/canvas/${encodeURIComponent(canvasId)}?start=agent`) : undefined}
                onRunProposal={runAssistantProposal}
                onOpenModelSettings={() => navigateToSettings({ section: "models" })}
            />
            {archiveOpen ? <CreationConversationArchiveDrawer onClose={() => setArchiveOpen(false)} /> : null}
        </>
    );
}
