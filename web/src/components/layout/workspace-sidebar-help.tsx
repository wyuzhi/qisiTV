import { Popover } from "antd";
import { BookOpen, CircleHelp, Compass, Globe, Stethoscope, Star } from "lucide-react";
import { useEffect, useState } from "react";
import Github from "@lobehub/icons/es/Github";

import { useOnboardingStore } from "@/stores/use-onboarding-store";
import { navigateToSettings } from "@/lib/settings-navigation";
import { cn } from "@/lib/utils";

import { WorkspaceSidebarTooltip } from "./workspace-sidebar-tooltip";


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
                <Github aria-hidden="true" />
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
