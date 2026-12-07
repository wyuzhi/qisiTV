import { Popover } from "antd";
import { ArrowUpRight, ChevronDown, Layers, MessageSquare, Plus } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useNavigate } from "react-router";

import { ProjectPreview } from "@/components/canvas/canvas-project-card";
import { canvasWorkspaceProjectId, listCanvasWorkspaceProjectRoots, previewNodesForWorkspaceProject } from "@/lib/canvas/canvas-workspace-project";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import {
    buildProjectMemberCanvasMap,
    countWorkspaceLiveProjects,
    projectPhaseRank,
    summarizeWorkspaceProjectActivity,
    useWorkspaceMultiProjectStore,
} from "@/stores/use-workspace-multi-project-store";
import {
    ApprovalBatchMenu,
    ApprovalBorderlessRows,
    GLASS_POPOVER_CLASS_NAMES,
    GLASS_POPOVER_STYLES,
    summarizeApprovalsBatch,
    useApprovalFeedbackActions,
    useBatchDropdownDismiss,
    WorkspaceSidebarApprovalTrigger,
} from "./workspace-approval-triage";
import "./workspace-active-projects.css";

export { WorkspaceSidebarApprovalTrigger };

export function WorkspaceRunningPopoverContent({
    currentCanvasId,
    onClose,
}: {
    currentCanvasId?: string;
    onClose: () => void;
}) {
    const navigate = useNavigate();
    const localProjects = useCanvasStore((state) => state.projects);
    const sessionsByCanvas = useWorkspaceMultiProjectStore((state) => state.sessionsByCanvas);
    const activeTasksByCanvas = useWorkspaceMultiProjectStore((state) => state.activeTasksByCanvas);
    const pendingApprovals = useWorkspaceMultiProjectStore((state) => state.pendingApprovals);
    const unreadCompletedIds = useWorkspaceMultiProjectStore((state) => state.unreadCompletedIds);
    const decidingProposalIds = useWorkspaceMultiProjectStore((state) => state.decidingProposalIds);
    const { decideOne, decideAll } = useApprovalFeedbackActions();

    const [batchMenuOpen, setBatchMenuOpen] = useState(false);
    const menuRef = useRef<HTMLDivElement>(null);

    const batchSummary = useMemo(() => summarizeApprovalsBatch(pendingApprovals), [pendingApprovals]);
    const anyApprovalBusy = useMemo(
        () => pendingApprovals.some((item) => Boolean(decidingProposalIds[item.proposalId])),
        [decidingProposalIds, pendingApprovals],
    );

    useBatchDropdownDismiss(batchMenuOpen, pendingApprovals.length > 1, setBatchMenuOpen, menuRef);

    const currentWorkspaceProjectId = useMemo(() => {
        if (!currentCanvasId) return "";
        const match = localProjects.find((project) => project.id === currentCanvasId);
        return match ? canvasWorkspaceProjectId(match) : currentCanvasId;
    }, [currentCanvasId, localProjects]);

    const projects = useMemo(() => {
        const unreadSet = new Set(unreadCompletedIds);
        const memberMap = buildProjectMemberCanvasMap(localProjects);
        const withActivity = listCanvasWorkspaceProjectRoots(localProjects).map((project) => {
            const rootId = canvasWorkspaceProjectId(project);
            const activity = summarizeWorkspaceProjectActivity({
                projectId: project.id,
                memberCanvasIds: memberMap.get(rootId) ?? [project.id],
                sessionsByCanvas,
                activeTasksByCanvas,
                unreadSet,
            });
            return { project, activity };
        });
        const sorted = withActivity.slice().sort((a, b) => {
            const rankDiff = projectPhaseRank(a.activity.phase, a.activity.unread)
                - projectPhaseRank(b.activity.phase, b.activity.unread);
            if (rankDiff !== 0) return rankDiff;
            return new Date(b.project.updatedAt).getTime() - new Date(a.project.updatedAt).getTime();
        });
        // 后台运行/生成中/待确认项目永不截断，仅对剩余未归档静止项目截断展示条数
        const live = sorted.filter((entry) => entry.activity.isLive);
        const liveIds = new Set(live.map((entry) => entry.project.id));
        const rest = sorted.filter((entry) => !liveIds.has(entry.project.id) && !entry.project.archivedAt).slice(0, Math.max(0, 12 - live.length));
        return [...live, ...rest].map(({ project, activity }) => ({
            ...project,
            activity,
            previewNodes: previewNodesForWorkspaceProject(localProjects, project.id),
        }));
    }, [activeTasksByCanvas, localProjects, sessionsByCanvas, unreadCompletedIds]);

    const projectTitleOf = (canvasId?: string) => {
        if (!canvasId) return "工作区";
        return localProjects.find((p) => p.id === canvasId)?.title?.trim() || "未命名项目";
    };

    const handleOpenCanvas = (canvasId: string) => {
        onClose();
        void navigate(`/canvas/${encodeURIComponent(canvasId)}`);
    };

    return (
        <div className="workspace-glass-sheet workspace-running-popover">
            <div className="workspace-running-popover-header">
                <span className="workspace-running-popover-title">进行中的项目</span>
                <div className="workspace-running-popover-actions">
                    <button
                        type="button"
                        className="workspace-approval-batch-trigger"
                        onClick={() => {
                            onClose();
                            void navigate("/");
                        }}
                    >
                        <Plus size={12} strokeWidth={2.2} aria-hidden="true" />
                        <span>新建创作</span>
                    </button>
                </div>
            </div>

            <div className="workspace-running-popover-scroll">
                {pendingApprovals.length > 0 ? (
                    <div className="workspace-running-approval-section">
                        <div className="workspace-running-approval-bar">
                            <div className="workspace-approval-header-copy">
                                <span className="workspace-project-status-dot" data-phase="approval" aria-hidden="true" />
                                <span className="workspace-approval-header-title">待确认</span>
                                <span className="workspace-approval-header-meta">
                                    {batchSummary.count} 项{batchSummary.costSummary ? ` · ${batchSummary.costSummary}` : ""}
                                </span>
                            </div>
                            {pendingApprovals.length > 1 ? (
                                <div className="workspace-approval-dropdown-anchor" ref={menuRef}>
                                    <button
                                        type="button"
                                        className="workspace-approval-batch-trigger"
                                        aria-label="全部处理"
                                        aria-expanded={batchMenuOpen}
                                        disabled={anyApprovalBusy}
                                        onClick={(event) => {
                                            event.stopPropagation();
                                            setBatchMenuOpen((prev) => !prev);
                                        }}
                                    >
                                        <span>全部处理</span>
                                        <ChevronDown size={11.5} strokeWidth={2.2} aria-hidden="true" />
                                    </button>
                                    {batchMenuOpen ? (
                                        <ApprovalBatchMenu
                                            count={batchSummary.count}
                                            compactCost={batchSummary.compactCost}
                                            disabled={anyApprovalBusy}
                                            onDecideAll={(d) => {
                                                setBatchMenuOpen(false);
                                                void decideAll(d);
                                            }}
                                        />
                                    ) : null}
                                </div>
                            ) : null}
                        </div>
                        <ApprovalBorderlessRows
                            items={pendingApprovals}
                            decidingProposalIds={decidingProposalIds}
                            projectTitleOf={projectTitleOf}
                            onOpenCanvas={handleOpenCanvas}
                            onDecideOne={(id, d) => void decideOne(id, d)}
                        />
                    </div>
                ) : null}

                <div className="workspace-running-projects-section">
                    <div className="workspace-running-popover-section-label">
                        最近项目
                    </div>
                    {projects.length === 0 ? (
                        <div className="py-4 text-center text-xs text-foreground/50">还没有项目，点右上角「新建创作」立即开始</div>
                    ) : (
                        <div className="flex flex-col gap-0.5">
                            {projects.map((project) => {
                                const { activity } = project;
                                const dotPhase = activity.phase;
                                const hasLiveState = dotPhase !== "idle";
                                const subtitle = activity.subtitle;
                                const targetCanvasId = activity.targetCanvasId;
                                const isCurrent = currentWorkspaceProjectId === canvasWorkspaceProjectId(project);
                                return (
                                    <div key={project.id} className="workspace-running-project-item" data-current={isCurrent ? "true" : "false"}>
                                        <button
                                            type="button"
                                            className="workspace-running-project-item-main"
                                            title={subtitle ? `${project.title || "未命名项目"} · ${subtitle}` : (project.title || "未命名项目")}
                                            onClick={() => handleOpenCanvas(targetCanvasId)}
                                        >
                                            <span className="workspace-running-project-thumb" aria-hidden="true">
                                                <ProjectPreview project={{ id: project.id, nodes: project.previewNodes }} emptyVariant="libtv" />
                                            </span>
                                            <span className="workspace-running-project-copy">
                                                <span className="workspace-active-project-title">{project.title || "未命名项目"}</span>
                                            </span>
                                        </button>
                                        <div className="workspace-running-project-item-actions">
                                            <button
                                                type="button"
                                                className="workspace-running-project-icon-btn"
                                                aria-label={`切到 Agent 对话 ${project.title || "未命名项目"}`}
                                                title="切到 Agent 对话"
                                                onClick={() => {
                                                    onClose();
                                                    void navigate(`/?canvasId=${encodeURIComponent(targetCanvasId)}`);
                                                }}
                                            >
                                                <MessageSquare size={13} strokeWidth={1.8} aria-hidden="true" />
                                            </button>
                                            <button
                                                type="button"
                                                className="workspace-running-project-icon-btn"
                                                aria-label={`打开画布 ${project.title || "未命名项目"}`}
                                                title="打开画布"
                                                onClick={() => handleOpenCanvas(targetCanvasId)}
                                            >
                                                <ArrowUpRight size={13} strokeWidth={1.8} aria-hidden="true" />
                                            </button>
                                            <span className="workspace-active-project-dot-slot" aria-hidden="true">
                                                {hasLiveState ? (
                                                    <span className="workspace-project-status-dot" data-phase={dotPhase} title={subtitle || undefined} />
                                                ) : null}
                                            </span>
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
}

export function WorkspaceRunningCapsule({
    currentCanvasId,
    trigger,
    placement = "bottomRight",
    compact = false,
}: {
    currentCanvasId?: string;
    trigger?: ReactNode;
    placement?: "bottomRight" | "topLeft" | "rightBottom" | "rightTop" | "bottom";
    compact?: boolean;
}) {
    const [open, setOpen] = useState(false);
    const localProjects = useCanvasStore((state) => state.projects);
    const sessionsByCanvas = useWorkspaceMultiProjectStore((state) => state.sessionsByCanvas);
    const activeTasksByCanvas = useWorkspaceMultiProjectStore((state) => state.activeTasksByCanvas);
    const pendingApprovals = useWorkspaceMultiProjectStore((state) => state.pendingApprovals);
    const refreshSummary = useWorkspaceMultiProjectStore((state) => state.refreshSummary);

    useEffect(() => {
        if (!open) return;
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === "Escape") {
                setOpen(false);
            }
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [open]);

    const runningCount = useMemo(
        () => countWorkspaceLiveProjects({ canvases: localProjects, sessionsByCanvas, activeTasksByCanvas }),
        [activeTasksByCanvas, localProjects, sessionsByCanvas],
    );
    const approvalCount = pendingApprovals.length;

    const handleOpenChange = (nextOpen: boolean) => {
        setOpen(nextOpen);
        if (nextOpen) {
            void refreshSummary({ activeCanvasId: currentCanvasId });
        }
    };

    const defaultTrigger = (
        <button
            type="button"
            className="workspace-running-capsule-btn"
            data-has-approval={approvalCount > 0 ? "true" : "false"}
            aria-label="进行中的项目"
            aria-expanded={open}
        >
            {runningCount > 0 || approvalCount > 0 ? (
                <>
                    <span className="workspace-project-status-dot" data-phase={approvalCount > 0 ? "approval" : "running"} />
                    {runningCount > 0 ? <span>{compact ? runningCount : `进行中 ${runningCount}`}</span> : null}
                    {runningCount > 0 && approvalCount > 0 ? (
                        <span className="workspace-running-capsule-sep" aria-hidden="true" />
                    ) : null}
                    {approvalCount > 0 ? (
                        <span className="workspace-running-capsule-approval">{compact ? approvalCount : `待确认 ${approvalCount}`}</span>
                    ) : null}
                </>
            ) : (
                <>
                    <Layers className="size-4" strokeWidth={1.8} />
                    {compact ? <span className="sr-only">切换项目</span> : <span>切换项目</span>}
                </>
            )}
        </button>
    );

    return (
        <Popover
            open={open}
            onOpenChange={handleOpenChange}
            trigger="click"
            placement={placement}
            arrow={false}
            destroyOnHidden
            classNames={GLASS_POPOVER_CLASS_NAMES}
            styles={GLASS_POPOVER_STYLES}
            content={<WorkspaceRunningPopoverContent currentCanvasId={currentCanvasId} onClose={() => setOpen(false)} />}
        >
            {trigger ?? defaultTrigger}
        </Popover>
    );
}
