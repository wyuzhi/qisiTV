import { Tooltip } from "antd";
import { PanelLeft } from "lucide-react";
import { useMemo, type CSSProperties } from "react";

import { countWorkspaceLiveProjects, useWorkspaceMultiProjectStore } from "@/stores/use-workspace-multi-project-store";

export function WorkspaceSidebarToggle({
    expanded,
    label,
    className,
    onToggle,
    project = false,
    style,
}: {
    expanded: boolean;
    label: string;
    className: string;
    onToggle: () => void;
    project?: boolean;
    style?: CSSProperties;
}) {
    const sessionsByCanvas = useWorkspaceMultiProjectStore((state) => project ? state.sessionsByCanvas : undefined);
    const activeTasksByCanvas = useWorkspaceMultiProjectStore((state) => project ? state.activeTasksByCanvas : undefined);
    const pendingCount = useWorkspaceMultiProjectStore((state) => project ? state.pendingApprovals.length : 0);
    const runningCount = useMemo(
        () => sessionsByCanvas && activeTasksByCanvas
            ? countWorkspaceLiveProjects({ sessionsByCanvas, activeTasksByCanvas })
            : 0,
        [sessionsByCanvas, activeTasksByCanvas],
    );
    const status = pendingCount > 0 ? `${pendingCount} 项待确认` : runningCount > 0 ? `${runningCount} 个项目进行中` : undefined;
    const tooltip = [label, !expanded ? status : undefined].filter(Boolean).join(" · ");

    return (
        <Tooltip
            title={`${tooltip}（Ctrl/Cmd + \\）`}
            placement={expanded ? "right" : "bottom"}
            styles={{ root: { pointerEvents: "none" }, container: { pointerEvents: "none" } }}
        >
            <button
                type="button"
                className={className}
                style={style}
                aria-label={label}
                aria-expanded={expanded}
                aria-controls="app-workspace-sidebar"
                onClick={onToggle}
            >
                <PanelLeft size={16} strokeWidth={1.7} aria-hidden />
                {!expanded && pendingCount > 0 ? (
                    <span className="canvas-topbar-sidebar-toggle-badge" data-phase="approval" aria-hidden="true">
                        {pendingCount > 99 ? "99+" : pendingCount}
                    </span>
                ) : !expanded && runningCount > 0 ? (
                    <span className="canvas-topbar-sidebar-toggle-dot workspace-project-status-dot" data-phase="running" aria-hidden="true" />
                ) : null}
            </button>
        </Tooltip>
    );
}
