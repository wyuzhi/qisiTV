import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { Clapperboard, Cloud, CopyPlus, Focus, FolderKanban, GitPullRequestArrow, History, Sparkles } from "lucide-react";
import { Button, Tooltip } from "antd";

import { WorkspaceBrandLink } from "@/components/layout/workspace-brand-link";
import { publishCanvasSidebarOpen, readCanvasSidebarOpen, subscribeCanvasSidebarOpen } from "@/components/layout/workspace-sidebar-state";
import { WorkspaceSidebarToggle } from "@/components/layout/workspace-sidebar-toggle";
import type { CanvasCloudSyncIndicator } from "@/components/cloud-sync/use-cloud-sync-indicator";
import { canvasDockStyle } from "@/lib/canvas/canvas-aceternity-style";
import type { CanvasContextSummary } from "@/lib/canvas/canvas-context-summary";
import { canvasThemes } from "@/lib/canvas-theme";
import { isEmbeddedRuntime } from "@/lib/embedded-runtime";
import { useCanvasThemeStore } from "@/stores/canvas/use-canvas-theme-store";
import { CanvasProjectSwitcher, type CanvasTopBarProjectGroup } from "./canvas-project-switcher";

type CanvasTopBarProps = {
    syncStatus?: ReactNode;
    versionsOpen: boolean;
    onToggleVersions: () => void;
    onOpenCloudSync?: () => void;
    cloudSyncOpen?: boolean;
    cloudSyncIndicator?: CanvasCloudSyncIndicator;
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
    onOpenSearch?: () => void;
    projectGroup?: CanvasTopBarProjectGroup;
    projectContext?: CanvasContextSummary & { projectId: string; projectName: string };
    onEnterFocusMode: () => void;
    readOnly?: boolean;
    onDuplicateProject?: () => void | Promise<void>;
};

/** 画布顶栏展示标题：将默认占位名「未命名项目 / 未命名画布」映射为「未命名工作区」。 */
export function formatCanvasTopBarTitle(title: string | null | undefined): string {
    const trimmed = title?.trim() || "";
    return !trimmed || trimmed === "未命名项目" || trimmed === "未命名画布" ? "未命名工作区" : trimmed;
}

export function CanvasTopBar({
    syncStatus,
    versionsOpen,
    onToggleVersions,
    onOpenCloudSync,
    cloudSyncOpen = false,
    cloudSyncIndicator,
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
    onOpenSearch,
    projectGroup,
    projectContext,
    onEnterFocusMode,
    readOnly = false,
    onDuplicateProject,
}: CanvasTopBarProps) {
    const theme = canvasThemes[useCanvasThemeStore((state) => state.theme)];
    const dockStyle = canvasDockStyle(theme, theme.node.text);
    const titleRef = useRef<HTMLDivElement>(null);
    const titleEditSettledRef = useRef(false);
    const [canvasSidebarOpen, setCanvasSidebarOpen] = useState(readCanvasSidebarOpen);
    useEffect(() => subscribeCanvasSidebarOpen(setCanvasSidebarOpen), []);

    useEffect(() => {
        if (isTitleEditing) titleEditSettledRef.current = false;
    }, [isTitleEditing]);

    const commitTitleEdit = () => {
        if (titleEditSettledRef.current) return;
        titleEditSettledRef.current = true;
        onFinishTitleEditing();
    };

    const cancelTitleEdit = () => {
        if (titleEditSettledRef.current) return;
        titleEditSettledRef.current = true;
        onCancelTitleEditing();
    };

    const multiProjectChromeVisible = !readOnly && !isEmbeddedRuntime();

    useEffect(() => {
        if (!isTitleEditing) return;
        const close = (event: PointerEvent) => {
            if (!titleRef.current?.contains(event.target as Node)) {
                if (titleEditSettledRef.current) return;
                titleEditSettledRef.current = true;
                onFinishTitleEditing();
            }
        };
        document.addEventListener("pointerdown", close, true);
        return () => document.removeEventListener("pointerdown", close, true);
    }, [isTitleEditing, onFinishTitleEditing]);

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

    return (
        <div
            className="canvas-topbar pointer-events-none absolute inset-x-0 top-0 z-[var(--z-toolbar)] flex h-[var(--canvas-topbar-h)] items-center justify-between px-2 sm:px-2"
            data-sidebar-open={multiProjectChromeVisible && canvasSidebarOpen ? "true" : "false"}
        >
            <div className="pointer-events-none flex min-w-0 items-center gap-2">
                <div
                    className="canvas-topbar-cluster canvas-topbar-project-cluster pointer-events-auto flex min-w-0 items-center gap-1"
                    data-has-project-group={projectGroup && !readOnly ? "true" : undefined}
                    style={dockStyle}
                >
                    {multiProjectChromeVisible && !canvasSidebarOpen ? (
                        <>
                            <WorkspaceSidebarToggle
                                className="canvas-topbar-sidebar-toggle canvas-topbar-action"
                                style={{ color: theme.node.text }}
                                label="展开项目侧栏"
                                expanded={false}
                                project
                                onToggle={() => publishCanvasSidebarOpen(true)}
                            />
                            <WorkspaceBrandLink className="canvas-topbar-action inline-flex w-8 shrink-0 items-center justify-center rounded-[var(--r-sm)]" />
                        </>
                    ) : null}

                    {projectGroup && !readOnly ? (
                        <CanvasProjectSwitcher group={projectGroup} textColor={theme.node.text} />
                    ) : null}

                    <div ref={titleRef} className="canvas-topbar-title-block flex min-w-0 flex-auto flex-col items-start overflow-hidden">
                        {isTitleEditing && !readOnly ? (
                            <input
                                autoFocus
                                size={canvasTitleInputSize(titleDraft)}
                                value={titleDraft}
                                onFocus={(event) => event.currentTarget.select()}
                                onChange={(event) => onTitleDraftChange(event.target.value)}
                                onBlur={commitTitleEdit}
                                onKeyDown={(event) => {
                                    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                                    if (event.key === "Enter") {
                                        event.preventDefault();
                                        commitTitleEdit();
                                    }
                                    if (event.key === "Escape") {
                                        event.preventDefault();
                                        cancelTitleEdit();
                                    }
                                }}
                                className="h-8 w-auto min-w-12 max-w-[min(280px,42vw)] appearance-none border-0 bg-transparent px-1.5 text-left text-sm font-semibold tracking-normal outline-none ring-0 focus:outline-none focus:ring-0 focus-visible:outline-none focus-visible:ring-0"
                                style={{ color: theme.node.text, caretColor: theme.accent.primary, border: 0, boxShadow: "none", outline: "none" }}
                                aria-label="画布名称"
                            />
                        ) : readOnly ? (
                            <span
                                className="canvas-topbar-title-readonly inline-flex h-7 min-w-0 max-w-[220px] items-center rounded-md px-1.5 text-left text-sm font-semibold tracking-normal"
                                style={{ color: theme.node.text }}
                                title={title}
                            >
                                <span className="min-w-0 truncate">{title}</span>
                            </span>
                        ) : (
                            <button
                                type="button"
                                className="canvas-topbar-title-trigger canvas-topbar-action inline-flex min-w-0 max-w-[220px] items-center rounded-md px-1.5 text-left text-sm font-semibold tracking-normal"
                                style={{ color: theme.node.text }}
                                aria-label={`重命名：${title}`}
                                title={`${title}（点击修改标题）`}
                                onClick={onStartTitleEditing}
                            >
                                <span className="min-w-0 truncate">{title}</span>
                            </button>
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
                    <Link to="/canvas" className="underline-offset-2 hover:underline">
                        全部项目
                    </Link>
                </div>
            ) : null}

            <div className="canvas-topbar-drag-region" aria-hidden="true" />

            <div className="canvas-topbar-cluster canvas-topbar-local-cluster pointer-events-auto hidden items-center gap-1 lg:flex" style={dockStyle}>
                {timelineAndWorkflowActions}
                {assistantAction}
                {onOpenCloudSync ? (
                    <CanvasTopBarCloudSyncButton
                        size="sm"
                        open={cloudSyncOpen}
                        indicator={cloudSyncIndicator}
                        textColor={theme.node.text}
                        activeBg={theme.toolbar.activeBg}
                        ringColor={theme.toolbar.panel}
                        onClick={onOpenCloudSync}
                    />
                ) : null}
                <CanvasTopBarTooltip label="版本记录"><Button type="text" className="canvas-topbar-action !h-9 !w-9 !min-w-9 !rounded-xl !p-0" style={{ color: theme.node.text, background: versionsOpen ? theme.toolbar.activeBg : undefined }} icon={<History className="size-4" />} onClick={onToggleVersions} aria-label="版本记录" aria-pressed={versionsOpen} /></CanvasTopBarTooltip>
            </div>

            <div className="canvas-topbar-cluster canvas-topbar-tools-cluster pointer-events-auto flex items-center gap-1.5 lg:hidden" style={dockStyle}>
                {timelineAndWorkflowActions}
                <CanvasTopBarTooltip label="进入专注模式（Shift + Ctrl/Cmd + F）">
                    <Button type="text" className="canvas-topbar-action !h-10 !w-10 !min-w-10 !rounded-xl !p-0" style={{ color: theme.node.text }} icon={<Focus className="size-4" />} onClick={onEnterFocusMode} aria-label="进入专注模式" />
                </CanvasTopBarTooltip>
                {assistantAction}
                {onOpenCloudSync ? (
                    <CanvasTopBarCloudSyncButton
                        size="md"
                        open={cloudSyncOpen}
                        indicator={cloudSyncIndicator}
                        textColor={theme.node.text}
                        activeBg={theme.toolbar.activeBg}
                        ringColor={theme.toolbar.panel}
                        onClick={onOpenCloudSync}
                    />
                ) : null}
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

function CanvasTopBarCloudSyncButton({
    size,
    open,
    indicator,
    textColor,
    activeBg,
    ringColor,
    onClick,
}: {
    size: "sm" | "md";
    open: boolean;
    indicator?: CanvasCloudSyncIndicator;
    textColor: string;
    activeBg: string;
    ringColor: string;
    onClick: () => void;
}) {
    const label = indicator?.label || "云同步";
    const sizeClass = size === "sm" ? "h-9 w-9 min-w-9" : "h-10 w-10 min-w-10";
    return (
        <CanvasTopBarTooltip label={label}>
            <button
                type="button"
                className={`canvas-topbar-action relative inline-flex ${sizeClass} items-center justify-center rounded-xl p-0`}
                style={{ color: textColor, background: open ? activeBg : undefined }}
                onClick={onClick}
                aria-label={label}
                aria-pressed={open}
                data-cloud-sync-state={indicator?.state || "idle"}
            >
                <Cloud className="size-4" aria-hidden="true" />
                {indicator?.hasDot ? (
                    <span
                        data-testid="canvas-topbar-cloud-sync-dot"
                        aria-hidden="true"
                        className="pointer-events-none absolute right-1.5 top-1.5 size-[7px] rounded-full"
                        style={{
                            background: indicator.tone === "warning" ? "var(--status-warning)" : "var(--status-loading)",
                            boxShadow: `0 0 0 1.5px ${ringColor}`,
                        }}
                    />
                ) : null}
            </button>
        </CanvasTopBarTooltip>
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
