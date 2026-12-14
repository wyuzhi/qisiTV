import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { App } from "antd";
import { Link, useLocation, useNavigate } from "react-router";
import { PanelLeftOpen, Plus } from "lucide-react";

import { BrandLogoFrame } from "@/components/brand/brand-logo";
import { WorkspaceSettingsModalHost } from "@/components/account-settings/account-settings-modal";
import { AppChangelogHost } from "@/components/layout/app-changelog-modal";
import { DesktopUpdateReadyToastHost, requestDesktopUpdateRestart } from "@/components/layout/desktop-update-ready-toast";
import { WorkspaceArchiveToastHost } from "@/components/layout/workspace-archive-toast";
import { WorkspaceSidebarNav } from "@/components/layout/workspace-sidebar-nav";
import { WorkspaceSidebarToggle } from "@/components/layout/workspace-sidebar-toggle";
import {
    canShowCanvasSidebar,
    getCanvasFocusMode,
    publishCanvasSidebarOpen,
    readCanvasSidebarOpen,
    readWorkspaceSidebarCollapsed,
    subscribeCanvasFocusMode,
    subscribeCanvasSidebarOpen,
    writeWorkspaceSidebarCollapsed,
} from "@/components/layout/workspace-sidebar-state";
import { useDesktopUpdateBootstrap } from "@/hooks/use-desktop-update";
import { hasCanvasKeyboardHost } from "@/lib/canvas/canvas-keyboard-scope";
import { isMacDesktopInsetTitlebarActive, subscribeDesktopTitlebar } from "@/lib/desktop-shell";
import { cn } from "@/lib/utils";
import { isCanvasEditorPath, isSpatialWorkbenchPath } from "@/lib/workspace-routes";
import { openWorkspaceWindowWithFeedback } from "@/services/desktop-window";
import { useAppearanceStore } from "@/stores/use-appearance-store";
import { useSettingsModalStore } from "@/stores/use-settings-modal-store";
import { resolveActiveCanvasId, useWorkspaceMultiProjectStore } from "@/stores/use-workspace-multi-project-store";

const WorkspaceCommandPalette = lazy(() => import("@/components/layout/workspace-command-palette").then((module) => ({ default: module.WorkspaceCommandPalette })));
const mobileSidebarQuery = "(width < 1024px)";

export function AppWorkspaceShell({ children }: { children: ReactNode }) {
    const { message } = App.useApp();
    const { pathname, search } = useLocation();
    const navigate = useNavigate();
    const [mobileViewport, setMobileViewport] = useState(() => window.matchMedia(mobileSidebarQuery).matches);
    const [mobileSidebarExpanded, setMobileSidebarExpanded] = useState(false);
    const [desktopSidebarCollapsed, setDesktopSidebarCollapsed] = useState(readWorkspaceSidebarCollapsed);
    const [visibleDesktopSidebarCollapsed, setVisibleDesktopSidebarCollapsed] = useState(desktopSidebarCollapsed);
    const [canvasSidebarOpen, setCanvasSidebarOpen] = useState(readCanvasSidebarOpen);
    const [canvasFocusMode, setCanvasFocusMode] = useState(getCanvasFocusMode);
    const [paletteOpen, setPaletteOpen] = useState(false);
    const canvasSidebarOpenRef = useRef(canvasSidebarOpen);
    const paletteOpenRef = useRef(paletteOpen);
    const sidebarRef = useRef<HTMLElement>(null);
    canvasSidebarOpenRef.current = canvasSidebarOpen;
    paletteOpenRef.current = paletteOpen;
    const appearance = useAppearanceStore((state) => state.appearance);
    const settingsOpen = useSettingsModalStore((state) => state.open);
    useDesktopUpdateBootstrap();

    useEffect(() => subscribeCanvasSidebarOpen(setCanvasSidebarOpen), []);
    useEffect(() => subscribeCanvasFocusMode(setCanvasFocusMode), []);
    useEffect(() => {
        const query = window.matchMedia(mobileSidebarQuery);
        const update = () => setMobileViewport(query.matches);
        query.addEventListener("change", update);
        update();
        return () => query.removeEventListener("change", update);
    }, []);

    useEffect(() => {
        if (settingsOpen) setPaletteOpen(false);
    }, [settingsOpen]);

    const isCanvasRoute = isCanvasEditorPath(pathname);
    const hideChrome = isCanvasRoute;
    const spatialWorkbench = isSpatialWorkbenchPath(pathname);
    const canvasSidebarAllowed = canShowCanvasSidebar(pathname, search) && !canvasFocusMode;
    const showCanvasSidebar = canvasSidebarAllowed && canvasSidebarOpen;
    const desktopSidebarCompact = !isCanvasRoute && !mobileViewport && desktopSidebarCollapsed;
    const macTitlebar = useSyncExternalStore(subscribeDesktopTitlebar, isMacDesktopInsetTitlebarActive, () => false);
    const animateSidebarContent = !isCanvasRoute && !mobileViewport && macTitlebar;
    const sidebarContentCollapsed = animateSidebarContent ? visibleDesktopSidebarCollapsed : desktopSidebarCompact;
    const sidebarContentFading = animateSidebarContent && sidebarContentCollapsed !== desktopSidebarCompact;

    useLayoutEffect(() => {
        if (visibleDesktopSidebarCollapsed === desktopSidebarCollapsed) return;
        const content = sidebarRef.current?.firstElementChild;
        if (sidebarContentFading && content?.getAnimations && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
            // Resolve the opacity transition for this frame, including a mid-flight reversal.
            void getComputedStyle(content).opacity;
            const fade = content.getAnimations().find((animation) =>
                "transitionProperty" in animation && animation.transitionProperty === "opacity",
            );
            if (fade) {
                let current = true;
                const updateContent = () => {
                    if (current) setVisibleDesktopSidebarCollapsed(desktopSidebarCollapsed);
                };
                void fade.finished.then(updateContent, updateContent);
                return () => { current = false; };
            }
        }
        setVisibleDesktopSidebarCollapsed(desktopSidebarCollapsed);
    }, [desktopSidebarCollapsed, sidebarContentFading, visibleDesktopSidebarCollapsed]);

    useEffect(() => {
        if (!showCanvasSidebar) return;
        const activeCanvasId = resolveActiveCanvasId(pathname, search);
        void useWorkspaceMultiProjectStore.getState().refreshSummary({ activeCanvasId });
    }, [pathname, search, showCanvasSidebar]);

    const toggleSidebar = () => {
        if (mobileViewport) {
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
        if (mobileViewport) {
            setMobileSidebarExpanded(false);
            return;
        }
        setDesktopSidebarCollapsed(true);
        writeWorkspaceSidebarCollapsed(true);
    };

    const handleNavClick = () => {
        if (mobileViewport) {
            setMobileSidebarExpanded(false);
            if (isCanvasRoute) publishCanvasSidebarOpen(false);
        }
    };

    // ⌘K / Ctrl+K 全局呼出搜索面板，⌘, / Ctrl+, 全局打开设置中心，⌘\ / Ctrl+\ 开关项目侧栏（画布内也生效）。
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
                return;
            }
            if ((key === "n" || event.code === "KeyN") && event.shiftKey) {
                if (event.repeat) return;
                event.preventDefault();
                void openWorkspaceWindowWithFeedback({ path: "/" }, message);
                return;
            }
            if ((key === "\\" || event.code === "Backslash") && !event.shiftKey) {
                if (event.repeat) return;
                if (
                    useSettingsModalStore.getState().open
                    || paletteOpenRef.current
                    || hasCanvasKeyboardHost()
                    || Array.from(document.querySelectorAll<HTMLElement>("[data-canvas-keyboard-scope]")).some(
                        (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility === "visible",
                    )
                ) {
                    return;
                }
                if (isCanvasRoute) {
                    if (!canvasSidebarAllowed) return;
                    event.preventDefault();
                    publishCanvasSidebarOpen(!canvasSidebarOpenRef.current);
                    return;
                }
                event.preventDefault();
                if (mobileViewport) {
                    setMobileSidebarExpanded((current) => !current);
                } else {
                    setDesktopSidebarCollapsed((current) => {
                        const next = !current;
                        writeWorkspaceSidebarCollapsed(next);
                        return next;
                    });
                }
            }
        };
        window.addEventListener("keydown", handler);
        return () => window.removeEventListener("keydown", handler);
    }, [canvasSidebarAllowed, isCanvasRoute, message, mobileViewport]);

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

    const showSidebar = !hideChrome || canvasSidebarAllowed;
    const showWindowToggle = macTitlebar && showSidebar;
    const sidebarOverlayOpen = isCanvasRoute ? showCanvasSidebar : mobileSidebarExpanded;
    const sidebarExpanded = isCanvasRoute ? showCanvasSidebar : mobileViewport ? mobileSidebarExpanded : !desktopSidebarCollapsed;
    const sidebarLabel = sidebarExpanded ? "收起侧栏" : "展开侧栏";

    return (
        <>
            <div
                className={cn("app-workspace-shell flex h-dvh min-h-0 w-full flex-col overflow-hidden", spatialWorkbench && "is-spatial")}
                data-workspace-titlebar={showWindowToggle || undefined}
            >
                {showWindowToggle ? (
                    <div className="app-workspace-window-bar">
                        <WorkspaceSidebarToggle
                            className="app-workspace-window-sidebar-button icon-button"
                            label={sidebarLabel}
                            expanded={sidebarExpanded}
                            project={isCanvasRoute}
                            onToggle={isCanvasRoute
                                ? () => publishCanvasSidebarOpen(!canvasSidebarOpenRef.current)
                                : toggleSidebar}
                        />
                    </div>
                ) : null}

                <div className="app-workspace-main-row flex min-h-0 min-w-0 flex-1 overflow-hidden">
                    <button
                        type="button"
                        className="app-workspace-sidebar-scrim"
                        data-open={sidebarOverlayOpen}
                        inert={!sidebarOverlayOpen}
                        tabIndex={-1}
                        aria-label="关闭侧栏遮罩"
                        onClick={() => {
                            setMobileSidebarExpanded(false);
                            if (isCanvasRoute) publishCanvasSidebarOpen(false);
                        }}
                    />
                    {showSidebar ? (
                        <aside
                            ref={sidebarRef}
                            id="app-workspace-sidebar"
                            data-canvas-sidebar={showCanvasSidebar ? "open" : undefined}
                            data-sidebar-hidden={isCanvasRoute && !showCanvasSidebar ? "true" : undefined}
                            data-sidebar-compact={desktopSidebarCompact || undefined}
                            data-sidebar-fading={sidebarContentFading || undefined}
                            inert={isCanvasRoute ? !showCanvasSidebar : mobileViewport && !mobileSidebarExpanded}
                            className={cn(
                                "app-workspace-sidebar flex h-full shrink-0 flex-col overflow-hidden",
                                isCanvasRoute && "app-workspace-sidebar--canvas",
                                sidebarOverlayOpen && "is-mobile-expanded",
                                sidebarContentCollapsed && "is-collapsed",
                            )}
                        >
                            <WorkspaceSidebarNav
                                collapsed={sidebarContentCollapsed}
                                onNavigate={handleNavClick}
                                onOpenSearch={() => {
                                    useSettingsModalStore.getState().closeSettings();
                                    setPaletteOpen(true);
                                }}
                                onExpand={expandDesktopSidebar}
                                onCollapse={isCanvasRoute ? () => publishCanvasSidebarOpen(false) : collapseDesktopSidebar}
                            />
                        </aside>
                    ) : null}

                    <div className="app-workspace-stage relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                        {!hideChrome ? (
                            <div className="app-workspace-mobile-bar">
                                <button
                                    type="button"
                                    className="app-workspace-mobile-menu app-workspace-mobile-bar-btn"
                                    aria-label={sidebarLabel}
                                    aria-expanded={sidebarExpanded}
                                    aria-controls="app-workspace-sidebar"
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
                <AppChangelogHost onRestartUpdate={() => requestDesktopUpdateRestart()} />
                <DesktopUpdateReadyToastHost />
                <WorkspaceArchiveToastHost />
            </div>
        </>
    );
}
