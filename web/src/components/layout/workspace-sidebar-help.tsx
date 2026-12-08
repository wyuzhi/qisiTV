import { Popover } from "antd";
import { BookOpen, CircleHelp, Compass, Globe, Stethoscope, Star } from "lucide-react";
import { useEffect, useState } from "react";

import { useOnboardingStore } from "@/stores/use-onboarding-store";
import { navigateToSettings } from "@/lib/settings-navigation";
import { cn } from "@/lib/utils";

import { WorkspaceSidebarTooltip } from "./workspace-sidebar-tooltip";

const GITHUB_ICON_PATH = "M12 0c6.63 0 12 5.276 12 11.79-.001 5.067-3.29 9.567-8.175 11.187-.6.118-.825-.25-.825-.56 0-.398.015-1.665.015-3.242 0-1.105-.375-1.813-.81-2.181 2.67-.295 5.475-1.297 5.475-5.822 0-1.297-.465-2.344-1.23-3.169.12-.295.54-1.503-.12-3.125 0 0-1.005-.324-3.3 1.209a11.32 11.32 0 00-3-.398c-1.02 0-2.04.133-3 .398-2.295-1.518-3.3-1.209-3.3-1.209-.66 1.622-.24 2.83-.12 3.125-.765.825-1.23 1.887-1.23 3.169 0 4.51 2.79 5.527 5.46 5.822-.345.294-.66.81-.765 1.577-.69.31-2.415.81-3.495-.973-.225-.354-.9-1.223-1.845-1.209-1.005.015-.405.56.015.781.51.28 1.095 1.327 1.23 1.666.24.663 1.02 1.93 4.035 1.385 0 .988.015 1.916.015 2.196 0 .31-.225.664-.825.56C3.303 21.374-.003 16.867 0 11.791 0 5.276 5.37 0 12 0z";

export function WorkspaceSidebarHelp({ collapsed }: { collapsed: boolean }) {
    const [open, setOpen] = useState(false);

    useEffect(() => {
    }, [open]);

    useEffect(() => {
        if (collapsed) {
            setOpen(false);
        }
    }, [collapsed]);

    const openExternal = (event: React.MouseEvent<HTMLAnchorElement>) => {
        setOpen(false);
        if (window.runtime?.BrowserOpenURL) {
            event.preventDefault();
            window.runtime.BrowserOpenURL(event.currentTarget.href);
        }
    };

    const content = (
        <div className="app-workspace-help-menu" role="menu" aria-label="帮助与反馈">
            <button type="button" role="menuitem" className="app-workspace-help-item" onClick={() => {
                setOpen(false);
                useOnboardingStore.getState().begin();
            }}>
                <Compass className="size-4" strokeWidth={1.8} aria-hidden="true" />
                <span>新手教程</span>
            </button>
            <a
                role="menuitem"
                className="app-workspace-help-item"
                href="https://github.com/wyuzhi/qisiTV#readme"
                target="_blank"
                rel="noopener noreferrer"
                onClick={openExternal}
            >
                <BookOpen className="size-4" strokeWidth={1.8} aria-hidden="true" />
                <span>使用文档</span>
            </a>
            <button
                type="button"
                role="menuitem"
                className="app-workspace-help-item"
                onClick={() => {
                    setOpen(false);
                    navigateToSettings({ section: "diagnostics" });
                }}
            >
                <Stethoscope className="size-4" strokeWidth={1.8} aria-hidden="true" />
                <span>问题诊断与导出日志</span>
            </button>

            <div className="app-workspace-help-divider" role="separator" />

            <a
                role="menuitem"
                className="app-workspace-help-item"
                href="https://cheeser.link/"
                target="_blank"
                rel="noopener noreferrer"
                onClick={openExternal}
            >
                <Globe className="size-4" strokeWidth={1.8} aria-hidden="true" />
                <span>起司主页</span>
            </a>
            <a
                role="menuitem"
                className="app-workspace-help-item"
                href="https://github.com/wyuzhi/qisiTV"
                target="_blank"
                rel="noopener noreferrer"
                onClick={openExternal}
            >
                <svg viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" className="size-4" aria-hidden="true">
                    <path d={GITHUB_ICON_PATH} />
                </svg>
                <span>GitHub 仓库</span>
                <span className="app-workspace-help-badge">
                    <Star className="size-3" aria-hidden="true" />
                    Star
                </span>
            </a>
            <a role="menuitem" className="app-workspace-help-item" href="https://github.com/wyuzhi/qisiTV/issues"
                target="_blank" rel="noopener noreferrer" onClick={openExternal}>
                <CircleHelp className="size-4" strokeWidth={1.8} aria-hidden="true" />
                <span>反馈问题</span>
            </a>
        </div>
    );

    return (
        <Popover
            trigger={["click"]}
            open={open}
            onOpenChange={setOpen}
            placement={collapsed ? "rightBottom" : "topRight"}
            arrow={false}
            rootClassName="app-workspace-help-popover"
            content={content}
        >
            <span className="app-workspace-help-trigger">
                <WorkspaceSidebarTooltip title={open ? undefined : "帮助与反馈"}>
                    <button
                        type="button"
                        className={cn("app-workspace-help-action", open && "is-open")}
                        aria-label="帮助与反馈"
                        aria-haspopup="menu"
                        aria-expanded={open}
                    >
                        <CircleHelp className="size-4" strokeWidth={1.8} aria-hidden="true" />
                    </button>
                </WorkspaceSidebarTooltip>
            </span>
        </Popover>
    );
}
