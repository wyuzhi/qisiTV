import { lazy, Suspense, useEffect, useState, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router";
import { PanelLeftOpen } from "lucide-react";

import { WorkspaceSidebarNav } from "@/components/layout/workspace-sidebar-nav";
import { readWorkspaceSidebarCollapsed, writeWorkspaceSidebarCollapsed } from "@/components/layout/workspace-sidebar-state";
import { useDesktopUpdateBootstrap } from "@/hooks/use-desktop-update";
import type { AccountSettingsModalSection } from "@/lib/settings-navigation";
import { cn } from "@/lib/utils";
import { isSpatialWorkbenchPath } from "@/lib/workspace-routes";

const WorkspaceCommandPalette = lazy(() => import("@/components/layout/workspace-command-palette").then((module) => ({ default: module.WorkspaceCommandPalette })));
const AccountSettingsModal = lazy(() => import("@/components/account-settings/account-settings-modal").then((module) => ({ default: module.AccountSettingsModal })));

export function AppWorkspaceShell({ children }: { children: ReactNode }) {
    const { pathname } = useLocation();
    const navigate = useNavigate();
    const [mobileSidebarExpanded, setMobileSidebarExpanded] = useState(false);
    const [desktopSidebarCollapsed, setDesktopSidebarCollapsed] = useState(readWorkspaceSidebarCollapsed);
    const [paletteOpen, setPaletteOpen] = useState(false);
    const [accountSettingsSection, setAccountSettingsSection] = useState<AccountSettingsModalSection | null>(null);
    useDesktopUpdateBootstrap();

    const hideChrome = /^\/canvas\/[^/]+/.test(pathname);
    const spatialWorkbench = isSpatialWorkbenchPath(pathname);

    const isMobileViewport = () => window.innerWidth < 1024;

    const toggleSidebar = () => {
        if (isMobileViewport()) {
            setMobileSidebarExpanded((current) => !current);
            return;
        }
        setDesktopSidebarCollapsed((current) => {
            const next = !current;
            writeWorkspaceSidebarCollapsed(next);
            return next;
        });
    };

    const expandDesktopSidebar = () => {
        setDesktopSidebarCollapsed(false);
        writeWorkspaceSidebarCollapsed(false);
    };

    const collapseDesktopSidebar = () => {
        setDesktopSidebarCollapsed(true);
        writeWorkspaceSidebarCollapsed(true);
    };

    const handleNavClick = () => {
        if (isMobileViewport()) setMobileSidebarExpanded(false);
    };

    // ⌘K / Ctrl+K 全局呼出搜索面板。
    useEffect(() => {
        const handler = (event: KeyboardEvent) => {
            if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
                event.preventDefault();
                setPaletteOpen((open) => !open);
            }
        };
        window.addEventListener("keydown", handler);
        return () => window.removeEventListener("keydown", handler);
    }, []);

    useEffect(() => {
        const handleWorkspaceNavigation = (rawEvent: Event) => {
            const event = rawEvent as CustomEvent<{ to?: string }>;
            if (!event.detail?.to) return;
            event.preventDefault();
            navigate(event.detail.to);
        };
        const handleOpenAccountSettings = (rawEvent: Event) => {
            const event = rawEvent as CustomEvent<{ section?: AccountSettingsModalSection }>;
            event.preventDefault();
            setAccountSettingsSection(event.detail?.section || "general");
        };
        window.addEventListener("workspace:navigate", handleWorkspaceNavigation);
        window.addEventListener("workspace:open-account-settings", handleOpenAccountSettings);
        return () => {
            window.removeEventListener("workspace:navigate", handleWorkspaceNavigation);
            window.removeEventListener("workspace:open-account-settings", handleOpenAccountSettings);
        };
    }, [navigate]);

    return (
        <>
            <div className={cn("app-workspace-shell flex h-dvh min-h-0 w-full flex-col overflow-hidden", spatialWorkbench && "is-spatial")}>
                {!hideChrome && mobileSidebarExpanded ? <button type="button" className="app-workspace-sidebar-scrim lg:hidden" aria-label="收起侧栏" onClick={() => setMobileSidebarExpanded(false)} /> : null}

                <div className="app-workspace-main-row flex min-h-0 min-w-0 flex-1 overflow-hidden">
                    {!hideChrome ? (
                        <aside
                            className={cn(
                                "app-workspace-sidebar flex h-full shrink-0 flex-col overflow-hidden",
                                mobileSidebarExpanded && "is-mobile-expanded",
                                desktopSidebarCollapsed && "is-collapsed",
                            )}
                        >
                            <WorkspaceSidebarNav
                                collapsed={desktopSidebarCollapsed}
                                onNavigate={handleNavClick}
                                onOpenSearch={() => setPaletteOpen(true)}
                                onExpand={expandDesktopSidebar}
                                onCollapse={collapseDesktopSidebar}
                            />
                        </aside>
                    ) : null}

                    <div className="app-workspace-stage relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                        {!hideChrome ? (
                            <button type="button" className="app-workspace-mobile-menu app-workspace-topbar-icon-button app-workspace-floating-menu" aria-label="展开侧栏" onClick={toggleSidebar}>
                                <PanelLeftOpen className="size-4" strokeWidth={1.7} />
                            </button>
                        ) : null}
                        <div className="relative min-h-0 min-w-0 flex-1 overflow-hidden">{children}</div>
                    </div>
                </div>

                {paletteOpen ? <Suspense fallback={null}><WorkspaceCommandPalette open onClose={() => setPaletteOpen(false)} /></Suspense> : null}
                {accountSettingsSection ? (
                    <Suspense fallback={null}>
                        <AccountSettingsModal
                            open
                            initialSection={accountSettingsSection}
                            onClose={() => setAccountSettingsSection(null)}
                        />
                    </Suspense>
                ) : null}
            </div>
        </>
    );
}
