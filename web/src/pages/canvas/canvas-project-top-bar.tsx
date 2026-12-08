import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { Check, ChevronDown, ChevronUp, Clapperboard, Columns2, CopyPlus, Focus, FolderKanban, Gauge, GitPullRequestArrow, History, MoreHorizontal, PanelLeft, Plus, Search, Sparkles, Workflow, X } from "lucide-react";
import { App, Button, Dropdown, Tooltip } from "antd";

import { publishCanvasSidebarOpen, readCanvasSidebarOpen, subscribeCanvasSidebarOpen } from "@/components/layout/workspace-sidebar-state";
import { canvasDockStyle } from "@/lib/canvas/canvas-aceternity-style";
import type { CanvasContextSummary } from "@/lib/canvas/canvas-context-summary";
import type { CanvasShortDramaProgress } from "@/lib/canvas/canvas-short-drama";
import { canvasThemes } from "@/lib/canvas-theme";
import { isEmbeddedRuntime } from "@/lib/embedded-runtime";
import { downloadWorkspaceCanvasMedia, exportWorkspaceCanvasBackup } from "@/services/workspace-project-transfer";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { useCanvasThemeStore } from "@/stores/canvas/use-canvas-theme-store";
import { countWorkspaceLiveProjects, useWorkspaceMultiProjectStore } from "@/stores/use-workspace-multi-project-store";
import type { CanvasMediaPerformanceMode } from "@/types/canvas";

type CanvasTopBarProps = {
    workspaceView: "workflow" | "storyboard";
    onWorkspaceViewChange: (view: "workflow" | "storyboard") => void;
    syncStatus?: ReactNode;
    versionsOpen: boolean;
    onToggleVersions: () => void;
    onOpenWorkflows?: () => void;
    workflowsOpen?: boolean;
    onOpenTimeline?: () => void;
    timelineOpen?: boolean;
    assistantOpen?: boolean;
    onToggleAssistant?: () => void;
    title: string;
    titleDraft: string;
    isTitleEditing: boolean;
    onTitleDraftChange: (value: string) => void;
    onStartTitleEditing: () => void;
    onFinishTitleEditing: () => void;
    onCancelTitleEditing: () => void;
    canUndo: boolean;
    canRedo: boolean;
    onCreateCanvas: () => void;
    projectCanvases?: Array<{ id: string; title: string }>;
    currentCanvasId?: string;
    onSwitchCanvas?: (id: string) => void;
    onOpenCanvasInNewWindow?: (id: string) => void;
    onRenameCanvas?: (id: string, title: string) => void | Promise<void>;
    onDuplicateCanvas?: (id: string) => void | Promise<void>;
    onDeleteCanvas?: (id: string) => void | Promise<void>;
    onDeleteProject: () => void;
    onSave: () => void | Promise<void>;
    onForceSave: () => void;
    onImportImage: () => void;
    onImportLibTV: () => void;
    onImportTapNow: () => void;
    onUndo: () => void;
    onRedo: () => void;
    mediaPerformanceMode: CanvasMediaPerformanceMode;
    onMediaPerformanceModeChange: (mode: CanvasMediaPerformanceMode) => void;
    onOpenSearch: () => void;
    projectContext?: CanvasContextSummary & { projectId: string; projectName: string };
    onEnterFocusMode: () => void;
    shortDramaGuide?: { progress: CanvasShortDramaProgress; collapsed: boolean; onToggle: () => void };
    localOnly?: boolean;
    libtvChrome?: boolean;
    readOnly?: boolean;
    onDuplicateProject?: () => void | Promise<void>;
    libtvReadonlyChrome?: boolean;
};

export function CanvasTopBar({
    syncStatus,
    versionsOpen,
    onToggleVersions,
    onOpenWorkflows,
    workflowsOpen = false,
    onOpenTimeline,
    timelineOpen = false,
    assistantOpen = false,
    onToggleAssistant,
    title,
    titleDraft,
    isTitleEditing,
    onTitleDraftChange,
    onStartTitleEditing,
    onFinishTitleEditing,
    onCancelTitleEditing,
    onCreateCanvas,
    projectCanvases = [],
    currentCanvasId,
    onSwitchCanvas,
    onOpenCanvasInNewWindow,
    onRenameCanvas,
    onDuplicateCanvas,
    onDeleteCanvas,
    onDeleteProject,
    mediaPerformanceMode,
    onMediaPerformanceModeChange,
    onOpenSearch,
    projectContext,
    onEnterFocusMode,
    shortDramaGuide,
    libtvChrome = false,
    readOnly = false,
    onDuplicateProject,
    libtvReadonlyChrome = false,
}: CanvasTopBarProps) {
    const { message } = App.useApp();
    const theme = canvasThemes[useCanvasThemeStore((state) => state.theme)];
    const dockStyle = canvasDockStyle(theme, theme.node.text);
    const currentCanvasIndex = Math.max(0, projectCanvases.findIndex((canvas) => canvas.id === currentCanvasId));
    const currentCanvasLabel = projectCanvases[currentCanvasIndex]?.title || `画布 ${currentCanvasIndex + 1}`;
    const hasMultipleCanvases = projectCanvases.length > 1;
    const titleRef = useRef<HTMLDivElement>(null);
    const renameCanvasInputRef = useRef<HTMLInputElement>(null);
    const [renameCanvas, setRenameCanvas] = useState<{ id: string; title: string } | null>(null);
    const [projectMenuOpen, setProjectMenuOpen] = useState(false);
    const [canvasActionMenuId, setCanvasActionMenuId] = useState<string | null>(null);
    const [canvasSidebarOpen, setCanvasSidebarOpen] = useState(readCanvasSidebarOpen);
    const localProjects = useCanvasStore((state) => state.projects);
    const sessionsByCanvas = useWorkspaceMultiProjectStore((state) => state.sessionsByCanvas);
    const activeTasksByCanvas = useWorkspaceMultiProjectStore((state) => state.activeTasksByCanvas);
    const pendingApprovals = useWorkspaceMultiProjectStore((state) => state.pendingApprovals);

    useEffect(() => subscribeCanvasSidebarOpen(setCanvasSidebarOpen), []);

    const liveProjectCount = useMemo(
        () => countWorkspaceLiveProjects({
            canvases: localProjects,
            sessionsByCanvas,
            activeTasksByCanvas,
        }),
        [activeTasksByCanvas, localProjects, sessionsByCanvas],
    );
    const pendingApprovalCount = pendingApprovals.length;
    const multiProjectChromeVisible = !readOnly && !libtvChrome && !libtvReadonlyChrome && !isEmbeddedRuntime();
    const sidebarToggleTooltip = pendingApprovalCount > 0
        ? `展开项目侧栏 · ${pendingApprovalCount} 项待确认（Ctrl/Cmd + \\）`
        : liveProjectCount > 0
            ? `展开项目侧栏 · ${liveProjectCount} 个项目进行中（Ctrl/Cmd + \\）`
            : "展开项目侧栏（Ctrl/Cmd + \\）";

    const handleShortDramaGuideToggle = () => {
        shortDramaGuide?.onToggle();
    };

    const closeProjectMenu = () => {
        setCanvasActionMenuId(null);
        setRenameCanvas(null);
        setProjectMenuOpen(false);
    };

    const commitCanvasRename = async () => {
        if (!renameCanvas) return;
        const nextTitle = renameCanvas.title.trim();
        const canvasId = renameCanvas.id;
        setRenameCanvas(null);
        if (nextTitle) await onRenameCanvas?.(canvasId, nextTitle);
    };

    const cancelCanvasRename = () => setRenameCanvas(null);

    const runExport = async (canvasId: string | undefined) => {
        try {
            await exportWorkspaceCanvasBackup({ canvasId, singleCanvasOnly: true, message });
        } catch (error) {
            message?.error?.(error instanceof Error ? error.message : "导出失败，请重试");
        }
    };

    const runDownloadMedia = async (canvasId: string | undefined) => {
        await downloadWorkspaceCanvasMedia({ canvasId, singleCanvasOnly: true, message });
    };

    useEffect(() => {
        if (!renameCanvas) return;
        const frame = window.requestAnimationFrame(() => {
            renameCanvasInputRef.current?.focus();
            renameCanvasInputRef.current?.select();
        });
        return () => window.cancelAnimationFrame(frame);
    }, [renameCanvas?.id]);

    useEffect(() => {
        if (!isTitleEditing) return;
        const close = (event: PointerEvent) => {
            if (!titleRef.current?.contains(event.target as Node)) onFinishTitleEditing();
        };
        document.addEventListener("pointerdown", close, true);
        return () => document.removeEventListener("pointerdown", close, true);
    }, [isTitleEditing, onFinishTitleEditing]);

    if (libtvReadonlyChrome) {
        return (
            <div className="canvas-libtv-readonly-bar" data-canvas-no-zoom>
                <div className="canvas-libtv-readonly-title" title={title}>{title === "未命名工作区" ? "BLUE NIGHT蓝色奇妙夜" : title}</div>
                <div className="canvas-libtv-readonly-center" aria-hidden="true">
                    <span className="canvas-libtv-readonly-center-button is-active"><Workflow className="size-4" /></span>
                    <span className="canvas-libtv-readonly-center-button"><Columns2 className="size-4" /></span>
                </div>
                <div className="canvas-libtv-readonly-actions">
                    <span className="canvas-libtv-readonly-hint">只读模式，如需创建请点击</span>
                    <button type="button" className="canvas-libtv-readonly-copy" onClick={() => void onDuplicateProject?.()}>
                        <CopyPlus className="size-4" />复制项目
                    </button>
                    <Link to="/canvas" className="canvas-libtv-readonly-close" aria-label="关闭只读画布"><X className="size-5" /></Link>
                </div>
            </div>
        );
    }

    const timelineAndWorkflowActions = (
        <>
            {onOpenTimeline ? (
                <CanvasTopBarRevealButton
                    className="canvas-topbar-timeline-button"
                    label="时间线"
                    icon={<Clapperboard className="size-4" aria-hidden="true" />}
                    pressed={timelineOpen}
                    onClick={onOpenTimeline}
                />
            ) : null}
            {onOpenWorkflows ? (
                <CanvasTopBarRevealButton
                    className="canvas-topbar-workflow-button"
                    label="工作流"
                    icon={<GitPullRequestArrow className="size-4" aria-hidden="true" />}
                    pressed={workflowsOpen}
                    onClick={onOpenWorkflows}
                />
            ) : null}
        </>
    );
    const assistantAction = onToggleAssistant ? (
        <CanvasTopBarRevealButton
            className="canvas-topbar-agent-button"
            label="Agent"
            icon={<Sparkles className="size-4" aria-hidden="true" />}
            pressed={assistantOpen}
            onClick={onToggleAssistant}
            keyShortcuts="Control+J Meta+J"
        />
    ) : null;

    const projectTriggerTitle = hasMultipleCanvases ? `${title} · ${currentCanvasLabel}` : title;

    return (
        <div
            className="canvas-topbar pointer-events-none absolute inset-x-0 top-0 z-[var(--z-toolbar)] flex h-[var(--canvas-topbar-h)] items-center justify-between px-2 sm:px-2"
            data-sidebar-open={multiProjectChromeVisible && canvasSidebarOpen ? "true" : "false"}
        >
            <div className="pointer-events-none flex items-center gap-2">
                <div className="canvas-topbar-cluster canvas-topbar-project-cluster pointer-events-auto flex min-w-0 items-center gap-1" style={dockStyle}>
                    {multiProjectChromeVisible && !canvasSidebarOpen ? (
                        <CanvasTopBarTooltip label={sidebarToggleTooltip}>
                            <button
                                type="button"
                                className="canvas-topbar-sidebar-toggle canvas-topbar-action"
                                style={{ color: theme.node.text }}
                                aria-label="展开项目侧栏"
                                aria-pressed={false}
                                onClick={() => publishCanvasSidebarOpen(true)}
                            >
                                <PanelLeft className="size-4" strokeWidth={1.8} />
                                {pendingApprovalCount > 0 ? (
                                    <span
                                        className="canvas-topbar-sidebar-toggle-badge"
                                        data-phase="approval"
                                        aria-hidden="true"
                                    >
                                        {pendingApprovalCount > 99 ? "99+" : pendingApprovalCount}
                                    </span>
                                ) : liveProjectCount > 0 ? (
                                    <span
                                        className="canvas-topbar-sidebar-toggle-dot workspace-project-status-dot"
                                        data-phase="running"
                                        aria-hidden="true"
                                    />
                                ) : null}
                            </button>
                        </CanvasTopBarTooltip>
                    ) : null}

                    <div ref={titleRef} className="canvas-topbar-title-block flex min-w-0 flex-auto flex-col items-start overflow-hidden">
                        {isTitleEditing ? (
                            <input
                                autoFocus
                                size={canvasTitleInputSize(titleDraft)}
                                value={titleDraft}
                                onChange={(event) => onTitleDraftChange(event.target.value)}
                                onBlur={onFinishTitleEditing}
                                onKeyDown={(event) => {
                                    if (event.key === "Enter") onFinishTitleEditing();
                                    if (event.key === "Escape") onCancelTitleEditing();
                                }}
                                className="h-8 w-auto min-w-12 max-w-[min(280px,42vw)] appearance-none border-0 bg-transparent px-1.5 text-left text-sm font-semibold tracking-normal outline-none ring-0 focus:outline-none focus:ring-0 focus-visible:outline-none focus-visible:ring-0"
                                style={{ color: theme.node.text, caretColor: theme.accent.primary, border: 0, boxShadow: "none", outline: "none" }}
                                aria-label="画布名称"
                            />
                        ) : (
                            <Dropdown
                                trigger={["click"]}
                                placement="bottomLeft"
                                open={projectMenuOpen}
                                onOpenChange={(open) => {
                                    if (!open && canvasActionMenuId) return;
                                    setProjectMenuOpen(open);
                                    if (!open) setRenameCanvas(null);
                                }}
                                popupRender={() => (
                                    <div
                                        className="canvas-topbar-project-menu-panel"
                                        style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.node.text }}
                                        onPointerDown={(event) => event.stopPropagation()}
                                    >
                                        {!readOnly ? (
                                            <>
                                                <button
                                                    type="button"
                                                    className="canvas-topbar-project-menu-item"
                                                    onClick={() => {
                                                        closeProjectMenu();
                                                        onStartTitleEditing();
                                                    }}
                                                >
                                                    <span>重命名</span>
                                                </button>
                                                {hasMultipleCanvases ? (
                                                    <>
                                                        <div className="canvas-topbar-project-menu-divider" />
                                                        <div className="canvas-topbar-canvas-menu-header">
                                                            <span className="canvas-topbar-canvas-menu-heading">画布</span>
                                                            <button
                                                                type="button"
                                                                className="canvas-topbar-canvas-menu-add"
                                                                onClick={() => {
                                                                    closeProjectMenu();
                                                                    onCreateCanvas();
                                                                }}
                                                                aria-label="新建画布"
                                                            >
                                                                <Plus className="size-4" />
                                                            </button>
                                                        </div>
                                                        <div className="canvas-topbar-canvas-menu-list">
                                                            {projectCanvases.map((canvas, index) => {
                                                                const selected = canvas.id === currentCanvasId;
                                                                const actionsOpen = canvasActionMenuId === canvas.id;
                                                                const canvasLabel = canvas.title || `画布 ${index + 1}`;
                                                                return (
                                                                    <div key={canvas.id} className={`canvas-topbar-canvas-menu-row${selected ? " is-current" : ""}${actionsOpen ? " is-actions-open" : ""}${renameCanvas?.id === canvas.id ? " is-renaming" : ""}`}>
                                                                        {renameCanvas?.id === canvas.id ? (
                                                                            <input
                                                                                ref={renameCanvasInputRef}
                                                                                className="canvas-topbar-canvas-menu-rename-input"
                                                                                value={renameCanvas.title}
                                                                                maxLength={60}
                                                                                aria-label={`重命名画布：${canvasLabel}`}
                                                                                onPointerDown={(event) => event.stopPropagation()}
                                                                                onClick={(event) => event.stopPropagation()}
                                                                                onChange={(event) => setRenameCanvas((current) => current ? { ...current, title: event.target.value } : current)}
                                                                                onBlur={() => void commitCanvasRename()}
                                                                                onKeyDown={(event) => {
                                                                                    if (event.key === "Enter") {
                                                                                        event.preventDefault();
                                                                                        void commitCanvasRename();
                                                                                    }
                                                                                    if (event.key === "Escape") cancelCanvasRename();
                                                                                }}
                                                                            />
                                                                        ) : (
                                                                            <button
                                                                                type="button"
                                                                                className="canvas-topbar-canvas-menu-select"
                                                                                onClick={() => {
                                                                                    closeProjectMenu();
                                                                                    onSwitchCanvas?.(canvas.id);
                                                                                }}
                                                                                aria-current={selected ? "page" : undefined}
                                                                            >
                                                                                <span>{canvasLabel}</span>
                                                                            </button>
                                                                        )}
                                                                        <span className="canvas-topbar-canvas-menu-end">
                                                                            {selected ? <Check className="canvas-topbar-canvas-menu-check size-4" aria-label="当前画布" /> : null}
                                                                            <Dropdown
                                                                                trigger={["hover", "click"]}
                                                                                placement="bottomLeft"
                                                                                onOpenChange={(open) => {
                                                                                    setCanvasActionMenuId((current) => (open ? canvas.id : current === canvas.id ? null : current));
                                                                                    if (open) setProjectMenuOpen(true);
                                                                                }}
                                                                                menu={{
                                                                                    items: [
                                                                                        { key: "new-window", label: "在新窗口打开", onClick: () => { closeProjectMenu(); onOpenCanvasInNewWindow?.(canvas.id); } },
                                                                                        { key: "rename", label: "重命名画布", onClick: () => { setProjectMenuOpen(true); setRenameCanvas({ id: canvas.id, title: canvasLabel }); } },
                                                                                        { key: "duplicate", label: "复制画布", onClick: () => { closeProjectMenu(); void onDuplicateCanvas?.(canvas.id); } },
                                                                                        { key: "download-media", label: "下载画布素材", onClick: () => { closeProjectMenu(); void runDownloadMedia(canvas.id); } },
                                                                                        { key: "export", label: "导出画布", onClick: () => { closeProjectMenu(); void runExport(canvas.id); } },
                                                                                        { key: "delete", danger: true, label: "删除画布", onClick: () => { closeProjectMenu(); void onDeleteCanvas?.(canvas.id); } },
                                                                                    ],
                                                                                }}
                                                                            >
                                                                                <button type="button" className="canvas-topbar-canvas-menu-more" aria-label={`画布操作：${canvasLabel}`} onClick={(event) => event.stopPropagation()}>
                                                                                    <MoreHorizontal className="size-4" />
                                                                                </button>
                                                                            </Dropdown>
                                                                        </span>
                                                                    </div>
                                                                );
                                                            })}
                                                        </div>
                                                    </>
                                                ) : (
                                                    <button
                                                        type="button"
                                                        className="canvas-topbar-project-menu-item"
                                                        onClick={() => {
                                                            closeProjectMenu();
                                                            onCreateCanvas();
                                                        }}
                                                    >
                                                        <span>新建画布</span>
                                                    </button>
                                                )}
                                                {currentCanvasId ? (
                                                    <>
                                                        <div className="canvas-topbar-project-menu-divider" />
                                                        <button
                                                            type="button"
                                                            className="canvas-topbar-project-menu-item"
                                                            onClick={() => {
                                                                closeProjectMenu();
                                                                void runDownloadMedia(currentCanvasId);
                                                            }}
                                                        >
                                                            <span>下载当前画布素材</span>
                                                        </button>
                                                        <button
                                                            type="button"
                                                            className="canvas-topbar-project-menu-item"
                                                            onClick={() => {
                                                                closeProjectMenu();
                                                                void runExport(currentCanvasId);
                                                            }}
                                                        >
                                                            <span>导出当前画布</span>
                                                        </button>
                                                    </>
                                                ) : null}
                                                <div className="canvas-topbar-project-menu-divider" />
                                                <button
                                                    type="button"
                                                    className="canvas-topbar-project-menu-item is-danger"
                                                    onClick={() => {
                                                        closeProjectMenu();
                                                        onDeleteProject();
                                                    }}
                                                >
                                                    <span>删除当前画布</span>
                                                </button>
                                            </>
                                        ) : (
                                            <>
                                                <Link to="/" className="canvas-topbar-project-menu-item" onClick={closeProjectMenu}>
                                                    <span>回到主页</span>
                                                </Link>
                                                <Link to="/canvas" className="canvas-topbar-project-menu-item" onClick={closeProjectMenu}>
                                                    <span>全部项目</span>
                                                </Link>
                                            </>
                                        )}
                                    </div>
                                )}
                            >
                                <button
                                    type="button"
                                    className="canvas-topbar-title-trigger canvas-topbar-action inline-flex min-w-0 max-w-[220px] items-center gap-1 rounded-md px-1.5 text-left text-sm font-semibold tracking-normal"
                                    style={{ color: theme.node.text }}
                                    aria-label="打开项目菜单"
                                    aria-expanded={projectMenuOpen}
                                    title={projectTriggerTitle}
                                >
                                    <span className="min-w-0 truncate">{title}</span>
                                    {projectMenuOpen ? <ChevronUp className="size-3.5 shrink-0 opacity-60" aria-hidden="true" /> : <ChevronDown className="size-3.5 shrink-0 opacity-60" aria-hidden="true" />}
                                </button>
                            </Dropdown>
                        )}
                        {projectContext && !isTitleEditing ? (
                            <div className="canvas-topbar-project-context mt-0.5 flex w-full min-w-0 items-center gap-1.5 overflow-hidden text-[var(--fs-tiny)]" style={{ color: theme.node.muted }}>
                                <Link to="/canvas" className="inline-flex min-w-0 items-center gap-1 hover:underline" title={`全部项目：${projectContext.projectName}`}>
                                    <FolderKanban className="size-3 shrink-0" />
                                    <span className="max-w-[120px] truncate">{projectContext.projectName}</span>
                                </Link>
                                <span aria-hidden>·</span>
                                <button type="button" className="min-w-0 truncate hover:underline" onClick={onOpenSearch} title="搜索并定位章节或镜头">
                                    {projectContext.chapterLabel || `${projectContext.nodeCount} 个节点`}
                                    {projectContext.shotLabel ? ` · ${projectContext.shotLabel}` : ""}
                                    {projectContext.selectedCount ? ` · 已选 ${projectContext.selectedCount}` : ""}
                                </button>
                            </div>
                        ) : null}
                    </div>
                    <span className="canvas-topbar-sync-status">{syncStatus}</span>
                </div>
            </div>

            {readOnly ? (
                <div className="canvas-topbar-readonly-banner pointer-events-auto absolute right-6 flex items-center gap-3 rounded-lg px-2 text-xs" role="status">
                    <span>只读模式，如需创建请点击</span>
                    {onDuplicateProject ? (
                        <Button type="primary" size="small" icon={<CopyPlus className="size-3.5" />} onClick={() => void onDuplicateProject()} aria-label="复制项目">
                            复制项目
                        </Button>
                    ) : null}
                </div>
            ) : null}

            <div className="canvas-topbar-drag-region" aria-hidden="true" />

            <div className="canvas-topbar-cluster canvas-topbar-local-cluster pointer-events-auto hidden items-center gap-1 lg:flex" style={dockStyle}>
                {timelineAndWorkflowActions}
                {assistantAction}
                {!libtvChrome ? <CanvasTopBarTooltip label="版本记录"><Button type="text" className="canvas-topbar-action !h-9 !w-9 !min-w-9 !rounded-xl !p-0" style={{ color: theme.node.text, background: versionsOpen ? theme.toolbar.activeBg : undefined }} icon={<History className="size-4" />} onClick={onToggleVersions} aria-label="版本记录" aria-pressed={versionsOpen} /></CanvasTopBarTooltip> : null}
            </div>

            <div className="canvas-topbar-cluster canvas-topbar-tools-cluster pointer-events-auto flex items-center gap-1.5 lg:hidden" style={dockStyle}>
                {timelineAndWorkflowActions}
                <CanvasTopBarTooltip label="搜索画布节点">
                    <Button
                        type="text"
                        className="canvas-topbar-action !hidden !h-10 !w-10 !min-w-10 !rounded-xl !p-0 lg:!inline-flex"
                        style={{ color: theme.node.text }}
                        icon={<Search className="size-4" />}
                        onClick={onOpenSearch}
                        aria-label="搜索画布节点"
                    />
                </CanvasTopBarTooltip>
                <CanvasTopBarTooltip label="媒体性能模式">
                    <Dropdown
                        trigger={["click"]}
                        menu={{
                            selectable: true,
                            selectedKeys: [mediaPerformanceMode],
                            onClick: ({ key }) => onMediaPerformanceModeChange(key as CanvasMediaPerformanceMode),
                            items: [
                                { key: "auto", label: "自动性能" },
                                { key: "quality", label: "画质优先" },
                                { key: "performance", label: "性能优先" },
                            ],
                        }}
                    >
                        <Button type="text" className="canvas-topbar-action !hidden !h-10 !w-10 !min-w-10 !rounded-xl !p-0 lg:!inline-flex" style={{ color: theme.node.text }} icon={<Gauge className="size-4" />} aria-label="媒体性能模式" />
                    </Dropdown>
                </CanvasTopBarTooltip>
                <CanvasTopBarTooltip label="进入专注模式（Shift + Ctrl/Cmd + F）">
                    <Button type="text" className="canvas-topbar-action !h-10 !w-10 !min-w-10 !rounded-xl !p-0" style={{ color: theme.node.text }} icon={<Focus className="size-4" />} onClick={onEnterFocusMode} aria-label="进入专注模式" />
                </CanvasTopBarTooltip>
                {shortDramaGuide ? (
                    <CanvasTopBarTooltip label={shortDramaGuide.collapsed ? "展开短剧流程" : "收起短剧流程"}>
                        <Button
                            type="text"
                            className="canvas-topbar-action !h-10 !rounded-xl !px-2.5 !font-medium"
                            style={{ color: theme.node.text, background: shortDramaGuide.collapsed ? undefined : theme.toolbar.activeBg }}
                            icon={<Clapperboard className="size-4" />}
                            onClick={handleShortDramaGuideToggle}
                            aria-label="短剧流程"
                            aria-pressed={!shortDramaGuide.collapsed}
                        >
                            <span className="tabular-nums">{shortDramaGuide.progress.completedCount}/5</span>
                        </Button>
                    </CanvasTopBarTooltip>
                ) : null}
                {assistantAction}
                <CanvasTopBarTooltip label="版本记录">
                    <Button
                        type="text"
                        className="canvas-topbar-action canvas-topbar-version-button !h-10 !rounded-xl !px-2.5 !font-medium"
                        style={{ color: theme.node.text, background: versionsOpen ? theme.toolbar.activeBg : undefined }}
                        icon={<History className="size-4" />}
                        aria-label="版本记录"
                        aria-pressed={versionsOpen}
                        onClick={onToggleVersions}
                    >
                        <span className="sr-only">版本</span>
                    </Button>
                </CanvasTopBarTooltip>
            </div>
        </div>
    );
}

function CanvasTopBarRevealButton({
    className,
    label,
    icon,
    pressed,
    onClick,
    keyShortcuts,
}: {
    className: string;
    label: string;
    icon: ReactNode;
    pressed: boolean;
    onClick: () => void;
    keyShortcuts?: string;
}) {
    return (
        <button
            type="button"
            className={`canvas-topbar-action canvas-topbar-reveal-action ${className}`}
            aria-label={label}
            aria-pressed={pressed}
            aria-keyshortcuts={keyShortcuts}
            onClick={onClick}
        >
            {icon}
            <span className="canvas-topbar-reveal-label" aria-hidden="true">
                <span>{label}</span>
            </span>
        </button>
    );
}

// 顶栏是 --z-toolbar 上的绝对定位浮层，会为子元素建立层叠上下文。行内绝对定位的提示
// 无论 z-index 多高都无法越过它，会被顶栏下方 --z-panel-floating 的生成任务面板盖住，
// 因此提示必须走 portal 的浮层层级。
function CanvasTopBarTooltip({ label, children }: { label: string; children: ReactNode }) {
    return (
        <Tooltip title={label} placement="bottom">
            <span className="relative inline-flex shrink-0">{children}</span>
        </Tooltip>
    );
}

function canvasTitleInputSize(value: string) {
    const visualLength = Array.from(value || "画布名称").reduce((length, character) => length + (character.codePointAt(0)! > 0xff ? 2 : 1), 0);
    return Math.min(30, Math.max(5, visualLength));
}
