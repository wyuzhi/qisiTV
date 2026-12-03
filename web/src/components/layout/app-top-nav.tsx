import { lazy, Suspense, useEffect, useState, type ReactNode } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { PanelLeftOpen, Plus } from "lucide-react";

import { BrandLogoFrame } from "@/components/brand/brand-logo";
import { WorkspaceSettingsModalHost } from "@/components/account-settings/account-settings-modal";
import { WorkspaceSidebarNav } from "@/components/layout/workspace-sidebar-nav";
import { readWorkspaceSidebarCollapsed, writeWorkspaceSidebarCollapsed } from "@/components/layout/workspace-sidebar-state";
import { useDesktopUpdateBootstrap } from "@/hooks/use-desktop-update";
import { cn } from "@/lib/utils";
import { isSpatialWorkbenchPath } from "@/lib/workspace-routes";
import { useAppearanceStore } from "@/stores/use-appearance-store";
import { useSettingsModalStore } from "@/stores/use-settings-modal-store";

const WorkspaceCommandPalette = lazy(() => import("@/components/layout/workspace-command-palette").then((module) => ({ default: module.WorkspaceCommandPalette })));

export function AppWorkspaceShell({ children }: { children: ReactNode }) {
    const { pathname } = useLocation();
    const navigate = useNavigate();
    const [mobileSidebarExpanded, setMobileSidebarExpanded] = useState(false);
    const [desktopSidebarCollapsed, setDesktopSidebarCollapsed] = useState(readWorkspaceSidebarCollapsed);
    const [paletteOpen, setPaletteOpen] = useState(false);
    const appearance = useAppearanceStore((state) => state.appearance);
    const settingsOpen = useSettingsModalStore((state) => state.open);
    useDesktopUpdateBootstrap();

    useEffect(() => {
        if (settingsOpen) setPaletteOpen(false);
    }, [settingsOpen]);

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
        if (isMobileViewport()) {
            setMobileSidebarExpanded(false);
            return;
        }
        setDesktopSidebarCollapsed(true);
        writeWorkspaceSidebarCollapsed(true);
    };

    const handleNavClick = () => {
        if (isMobileViewport()) setMobileSidebarExpanded(false);
    };

    // ⌘K / Ctrl+K 全局呼出搜索面板，⌘, / Ctrl+, 全局打开设置中心（画布内也生效，两者互斥）。
    useEffect(() => {
        const handler = (event: KeyboardEvent) => {
            if (event.isComposing) return;
            if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
            const key = event.key.toLowerCase();
            if ((key === "k" || event.code === "KeyK") && !event.shiftKey) {
                event.preventDefault();
                if (document.querySelector("[data-model-service-editor]")) return;
                if (useSettingsModalStore.getState().open) {
                    useSettingsModalStore.getState().closeSettings();
                    setPaletteOpen(true);
                } else {
                    setPaletteOpen((open) => !open);
                }
                return;
            }
            if ((key === "," || event.code === "Comma") && !event.shiftKey) {
                event.preventDefault();
                setPaletteOpen(false);
                useSettingsModalStore.getState().openSettings();
            }
        };
        window.addEventListener("keydown", handler);
        return () => window.removeEventListener("keydown", handler);
    }, []);

    useEffect(() => {
        const unsubscribe = window.runtime?.EventsOn?.("desktop:open-settings", () => {
            setPaletteOpen(false);
            useSettingsModalStore.getState().openSettings();
        });
        return () => unsubscribe?.();
    }, []);

    useEffect(() => {
        const handleWorkspaceNavigation = (rawEvent: Event) => {
            const event = rawEvent as CustomEvent<{ to?: string }>;
            if (!event.detail?.to) return;
            event.preventDefault();
            navigate(event.detail.to);
        };
        window.addEventListener("workspace:navigate", handleWorkspaceNavigation);
        return () => window.removeEventListener("workspace:navigate", handleWorkspaceNavigation);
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
                                collapsed={desktopSidebarCollapsed && !mobileSidebarExpanded}
                                onNavigate={handleNavClick}
                                onOpenSearch={() => {
                                    useSettingsModalStore.getState().closeSettings();
                                    setPaletteOpen(true);
                                }}
                                onExpand={expandDesktopSidebar}
                                onCollapse={collapseDesktopSidebar}
                            />
                        </aside>
                    ) : null}

                    <div className="app-workspace-stage relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                        {!hideChrome ? (
                            <div className="app-workspace-mobile-bar">
                                <button
                                    type="button"
                                    className="app-workspace-mobile-menu app-workspace-mobile-bar-btn"
                                    aria-label="展开侧栏"
                                    onClick={toggleSidebar}
                                >
                                    <PanelLeftOpen className="size-4" strokeWidth={1.7} />
                                </button>
                                <Link
                                    to="/"
                                    onClick={handleNavClick}
                                    className="app-workspace-mobile-brand"
                                    aria-label={`${appearance.brandName} 创作台`}
                                >
                                    <BrandLogoFrame
                                        className="app-workspace-brand-mark grid size-6 shrink-0 place-items-center rounded-[var(--r-sm)]"
                                        logoClassName="size-4 object-contain"
                                        alt=""
                                        fallback={<span className="app-workspace-brand-placeholder" aria-hidden>B</span>}
                                    />
                                    <span className="app-workspace-mobile-brand-name truncate">{appearance.brandName}</span>
                                </Link>
                                <Link
                                    to="/"
                                    onClick={handleNavClick}
                                    className="app-workspace-mobile-bar-btn"
                                    aria-label="新建创作"
                                    title="新建创作"
                                >
                                    <Plus className="size-4" strokeWidth={1.9} />
                                </Link>
                            </div>
                        ) : null}
                        <div className="relative min-h-0 min-w-0 flex-1 overflow-hidden">{children}</div>
                    </div>
                </div>

                {paletteOpen ? <Suspense fallback={null}><WorkspaceCommandPalette open onClose={() => setPaletteOpen(false)} /></Suspense> : null}
                <WorkspaceSettingsModalHost />
            </div>
        </>
    );
}
