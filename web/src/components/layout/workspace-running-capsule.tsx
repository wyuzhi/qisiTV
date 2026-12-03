import { App, Popover } from "antd";
import { ArrowUpRight, Bell, Layers, MessageSquare, Plus } from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useNavigate } from "react-router";

import { ProjectPreview } from "@/components/canvas/canvas-project-card";
import { listCanvasWorkspaceProjectRoots, previewNodesForWorkspaceProject } from "@/lib/canvas/canvas-workspace-project";
import { describeAssistantApproval } from "@/pages/canvas/canvas-assistant-approval-card";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import {
    projectPhaseRank,
    sessionPhaseLabel,
    useWorkspaceMultiProjectStore,
} from "@/stores/use-workspace-multi-project-store";
import "./workspace-active-projects.css";

export function WorkspaceRunningPopoverContent({
    currentCanvasId,
    onClose,
}: {
    currentCanvasId?: string;
    onClose: () => void;
}) {
    const navigate = useNavigate();
    const { message } = App.useApp();
    const localProjects = useCanvasStore((state) => state.projects);
    const sessionsByCanvas = useWorkspaceMultiProjectStore((state) => state.sessionsByCanvas);
    const pendingApprovals = useWorkspaceMultiProjectStore((state) => state.pendingApprovals);
    const unreadCompletedIds = useWorkspaceMultiProjectStore((state) => state.unreadCompletedIds);
    const decidingProposalIds = useWorkspaceMultiProjectStore((state) => state.decidingProposalIds);
    const decideApprovalInPlace = useWorkspaceMultiProjectStore((state) => state.decideApprovalInPlace);

    const projects = useMemo(() => {
        const unreadSet = new Set(unreadCompletedIds);
        const sorted = listCanvasWorkspaceProjectRoots(localProjects)
            .slice()
            .sort((a, b) => {
                const rankDiff = projectPhaseRank(sessionsByCanvas[a.id]?.phase, unreadSet.has(a.id))
                    - projectPhaseRank(sessionsByCanvas[b.id]?.phase, unreadSet.has(b.id));
                if (rankDiff !== 0) return rankDiff;
                return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
            });
        // 后台运行/待确认项目永不截断，仅对剩余静止项目截断展示条数
        const live = sorted.filter((project) => {
            const session = sessionsByCanvas[project.id];
            return Boolean(session?.busy || session?.phase === "approval");
        });
        const liveIds = new Set(live.map((project) => project.id));
        const rest = sorted.filter((project) => !liveIds.has(project.id)).slice(0, Math.max(0, 12 - live.length));
        return [...live, ...rest].map((project) => ({
            ...project,
            previewNodes: previewNodesForWorkspaceProject(localProjects, project.id),
        }));
    }, [localProjects, sessionsByCanvas, unreadCompletedIds]);

    const projectTitleOf = (canvasId?: string) => {
        if (!canvasId) return "工作区";
        return localProjects.find((p) => p.id === canvasId)?.title?.trim() || "未命名项目";
    };

    const handleDecide = async (proposalId: string, decision: "approve" | "reject") => {
        const result = await decideApprovalInPlace(proposalId, decision);
        if (!result.ok) {
            message.error("处理待确认项失败，请进入对应项目查看");
            return;
        }
        if (!result.signaled) {
            message.warning(decision === "approve"
                ? "已记录确认，但后台助手未能自动唤醒，请打开对应项目查看"
                : "已记录拒绝，但后台助手未能自动唤醒，请打开对应项目查看");
            return;
        }
        message.success(decision === "approve" ? "已确认，后台继续执行" : "已拒绝本次请求");
    };

    return (
        <div className="workspace-running-popover">
            <div className="workspace-running-popover-header">
                <span className="workspace-running-popover-title">进行中的项目</span>
                <div className="workspace-running-popover-actions">
                    <button
                        type="button"
                        className="workspace-running-popover-btn"
                        onClick={() => {
                            onClose();
                            void navigate("/");
                        }}
                    >
                        <Plus size={13} aria-hidden="true" />
                        <span>新建创作</span>
                    </button>
                </div>
            </div>

            <div className="workspace-running-popover-scroll">
                {pendingApprovals.length > 0 ? (
                    <div>
                        <div className="workspace-running-popover-section-label" data-tone="warning">
                            待确认（逐条核对确认，不打断当前画布）
                        </div>
                        <div className="flex flex-col gap-2">
                            {pendingApprovals.map((item) => {
                                const busy = Boolean(decidingProposalIds[item.proposalId]);
                                const info = describeAssistantApproval(item);
                                const kindLabel = info.kindLabels.join(" / ") || info.statusHeading;
                                return (
                                    <div key={item.proposalId} className="workspace-running-approval-card">
                                        <div className="workspace-running-approval-top">
                                            <span className="min-w-0 truncate">
                                                {projectTitleOf(item.canvasId)} · {kindLabel}
                                            </span>
                                            {info.badgeText ? (
                                                <span className="shrink-0 tabular-nums">{info.badgeText}</span>
                                            ) : null}
                                        </div>
                                        <div className="workspace-running-approval-summary">
                                            {info.summaryLine}
                                        </div>
                                        <div className="workspace-running-approval-footer">
                                            {item.canvasId ? (
                                                <button
                                                    type="button"
                                                    className="workspace-running-popover-btn"
                                                    onClick={() => {
                                                        onClose();
                                                        void navigate(`/?canvasId=${encodeURIComponent(item.canvasId!)}`);
                                                    }}
                                                >
                                                    查看对话
                                                </button>
                                            ) : <span />}
                                            <div className="flex items-center gap-1.5">
                                                <button
                                                    type="button"
                                                    className="workspace-running-popover-btn"
                                                    disabled={busy}
                                                    onClick={() => void handleDecide(item.proposalId, "reject")}
                                                >
                                                    拒绝
                                                </button>
                                                <button
                                                    type="button"
                                                    className="workspace-running-popover-btn"
                                                    data-primary="true"
                                                    disabled={busy}
                                                    onClick={() => void handleDecide(item.proposalId, "approve")}
                                                >
                                                    {busy ? "处理中…" : "确认放行"}
                                                </button>
                                            </div>
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    </div>
                ) : null}

                <div>
                    <div className="workspace-running-popover-section-label">
                        最近项目（切走后后台照常运行）
                    </div>
                    {projects.length === 0 ? (
                        <div className="py-4 text-center text-xs text-foreground/50">还没有项目，点右上角「新建创作」立即开始</div>
                    ) : (
                        <div className="flex flex-col gap-0.5">
                            {projects.map((project) => {
                                const session = sessionsByCanvas[project.id];
                                const unread = unreadCompletedIds.includes(project.id);
                                const dotPhase = session?.phase && session.phase !== "idle" ? session.phase : unread ? "unread" : "idle";
                                const hasLiveState = dotPhase !== "idle";
                                const subtitle = sessionPhaseLabel(session) || (unread ? "刚完成" : "");
                                const isCurrent = currentCanvasId === project.id;
                                return (
                                    <div key={project.id} className="workspace-running-project-item" data-current={isCurrent ? "true" : "false"}>
                                        <button
                                            type="button"
                                            className="workspace-running-project-item-main"
                                            onClick={() => {
                                                onClose();
                                                void navigate(`/canvas/${encodeURIComponent(project.id)}`);
                                            }}
                                        >
                                            <span className="workspace-running-project-thumb" aria-hidden="true">
                                                <ProjectPreview project={{ id: project.id, nodes: project.previewNodes }} emptyVariant="libtv" />
                                            </span>
                                            <span className="workspace-running-project-copy">
                                                <span className="workspace-active-project-title-line">
                                                    {hasLiveState ? (
                                                        <span className="workspace-project-status-dot" data-phase={dotPhase} />
                                                    ) : null}
                                                    <span className="workspace-active-project-title">{project.title || "未命名项目"}</span>
                                                </span>
                                                {subtitle ? (
                                                    <span className="workspace-active-project-sub" data-with-dot={hasLiveState ? "true" : "false"}>
                                                        {subtitle}
                                                    </span>
                                                ) : null}
                                            </span>
                                        </button>
                                        <div className="workspace-running-project-item-actions">
                                            <button
                                                type="button"
                                                className="workspace-running-popover-btn"
                                                title="切到 Agent 对话"
                                                onClick={() => {
                                                    onClose();
                                                    void navigate(`/?canvasId=${encodeURIComponent(project.id)}`);
                                                }}
                                            >
                                                <MessageSquare size={12} aria-hidden="true" />
                                                <span>对话</span>
                                            </button>
                                            <button
                                                type="button"
                                                className="workspace-running-popover-btn"
                                                title="打开画布"
                                                onClick={() => {
                                                    onClose();
                                                    void navigate(`/canvas/${encodeURIComponent(project.id)}`);
                                                }}
                                            >
                                                <ArrowUpRight size={12} aria-hidden="true" />
                                            </button>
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
    placement?: "bottomRight" | "topLeft" | "rightBottom" | "bottom";
    compact?: boolean;
}) {
    const [open, setOpen] = useState(false);
    const sessionsByCanvas = useWorkspaceMultiProjectStore((state) => state.sessionsByCanvas);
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
        () => Object.values(sessionsByCanvas).filter((item) => item.busy).length,
        [sessionsByCanvas],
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
            content={<WorkspaceRunningPopoverContent currentCanvasId={currentCanvasId} onClose={() => setOpen(false)} />}
        >
            {trigger ?? defaultTrigger}
        </Popover>
    );
}

export function WorkspaceSidebarApprovalTrigger({ count }: { count: number }) {
    if (count <= 0) return null;
    return (
        <WorkspaceRunningCapsule
            placement="rightBottom"
            trigger={
                <button type="button" className="workspace-active-projects-approval-banner">
                    <span className="flex items-center gap-1.5">
                        <Bell size={13} aria-hidden="true" />
                        <span>全局待确认</span>
                    </span>
                    <span>{count} 项</span>
                </button>
            }
        />
    );
}
