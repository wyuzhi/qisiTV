import { ChevronRight, Moon, PanelLeftClose, PanelLeftOpen, Plug, HardDrive, ListChecks, Settings2, Home, Plus, Settings, Sun } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ComponentType, type CSSProperties } from "react";
import { Link, useLocation } from "react-router";

import { BrandLogoFrame } from "@/components/brand/brand-logo";
import { WorkspaceActiveProjects } from "@/components/layout/workspace-active-projects";
import { WorkspaceSidebarHelp } from "@/components/layout/workspace-sidebar-help";
import { WorkspaceSidebarUpdate } from "@/components/layout/workspace-sidebar-update";
import { AnimatedThemeToggler } from "@/components/ui/animated-theme-toggler";
import { Kbd } from "@/components/ui/base/kbd";
import { navigationTools, type NavigationToolSlug } from "@/constant/navigation-tools";
import { useDesktopUpdate } from "@/hooks/use-desktop-update";
import "@/lib/plugins/builtin";
import { syncActiveClientPlugins } from "@/lib/plugins/plugin-client-loader";
import { usePluginSlot } from "@/lib/plugins/slot-registry";
import { getSettingsShortcutLabel, navigateToSettings } from "@/lib/settings-navigation";
import { cn } from "@/lib/utils";
import { preloadWorkspaceRoute } from "@/lib/workspace-route-modules";
import { isCanvasEditorPath } from "@/lib/workspace-routes";
import { shouldShowDesktopUpdaterControls } from "@/services/desktop-update";
import { useAppearanceStore } from "@/stores/use-appearance-store";
import { useSettingsModalStore } from "@/stores/use-settings-modal-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { getDesktopAppBinding } from "@/services/desktop-runtime";
import { OnboardingEntry } from "@/components/onboarding/first-creation-guide";
import { isBrowserWorkspace, isEngineCapableWebsite, isEngineWebsite } from "@/services/browser-workspace";
import { useUserStore, type FeatureAvailability } from "@/stores/use-user-store";
import { WorkspaceSidebarTooltip } from "./workspace-sidebar-tooltip";

export type WorkspaceNavItem = {
    id: string;
    title: string;
    icon?: ComponentType<{ className?: string; strokeWidth?: number }>;
    to?: string;
    shortcut?: string;
    badge?: string | number;
    disabled?: boolean;
    action?: "search";
    children?: WorkspaceNavItem[];
};

type WorkspaceNavGroup = {
    heading?: string;
    items: WorkspaceNavItem[];
};

function toolItem(slug: NavigationToolSlug, to: string): WorkspaceNavItem {
    const tool = navigationTools.find((item) => item.slug === slug);
    return { id: slug, title: tool?.label ?? slug, icon: tool?.icon, to };
}

function buildNav(features: FeatureAvailability): { groups: WorkspaceNavGroup[] } {
    const extensionItems: WorkspaceNavItem[] = [
        { ...toolItem("skills", "/skills"), title: "技能" },
        ...(features.pluginCenterEnabled ? [{ ...toolItem("plugins", "/plugins"), title: "插件" }] : []),
    ];

    const groups: WorkspaceNavGroup[] = [
        {
            items: [
                { id: "new", title: isBrowserWorkspace() ? "新建项目" : "开始创作", icon: Plus, to: isBrowserWorkspace() ? "/canvas?mode=new" : "/" },
            ],
        },
        {
            items: [
                { ...toolItem("canvas", "/project"), title: "项目" },
                { ...toolItem("assets", "/assets"), title: "资产" },
                ...(features.taskCenterEnabled ? [{ id: "tasks", title: "任务中心", icon: ListChecks, to: "/tasks" }] : []),
                { id: "settings:channels", title: "模型配置", icon: Settings2, to: "/settings?section=channels" },
                ...(isBrowserWorkspace() ? [{ id: "local", title: "本机项目文件夹", icon: HardDrive, to: "/local" }] : []),
                ...(isEngineCapableWebsite() ? [{ id: "engine", title: isEngineWebsite() ? "本机项目与引擎" : "本机引擎（可选）", icon: HardDrive, to: "/engine" }] : []),
                ...(getDesktopAppBinding()?.StorageSettings ? [{ id: "settings:storage", title: "存储设置", icon: HardDrive, to: "/settings?section=storage" }] : []),
                { id: "agents", title: "qisiTV MCP", icon: Plug, to: "/agents" },
            ],
        },
        {
            heading: "扩展",
            items: extensionItems,
        },
    ];

    return { groups };
}

function WorkspaceSwitcher({ collapsed, onNavigate, onExpand, onCollapse }: { collapsed: boolean; onNavigate: () => void; onExpand: () => void; onCollapse: () => void }) {
    const appearance = useAppearanceStore((state) => state.appearance);

    if (collapsed) {
        return (
            <div className="app-workspace-sidebar-rail-header shrink-0">
                <WorkspaceSidebarTooltip title="展开侧栏">
                    <button type="button" className="app-workspace-sidebar-rail-button" aria-label="展开侧栏菜单" onClick={onExpand}>
                        <PanelLeftOpen className="size-4" strokeWidth={1.7} />
                    </button>
                </WorkspaceSidebarTooltip>
            </div>
        );
    }

    return (
        <div className="app-workspace-sidebar-brand-row relative shrink-0">
            <Link to="/" onClick={onNavigate} className="app-workspace-sidebar-brand-button group" aria-label={`${appearance.brandName}首页`}>
                <span className="flex min-w-0 items-center gap-2">
                    <BrandLogoFrame className="app-workspace-brand-mark grid size-7 shrink-0 place-items-center rounded-[var(--r-sm)]" logoClassName="size-5 object-contain" alt="" fallback={<span className="app-workspace-brand-placeholder" aria-hidden>Q</span>} />
                    <span className="flex min-w-0">
                        <span className="app-workspace-brand-wordmark truncate leading-none font-semibold">{appearance.brandName}</span>
                    </span>
                </span>
            </Link>
            <button type="button" className="app-workspace-sidebar-collapse-button" aria-label="收起侧栏" title="收起侧栏" onClick={onCollapse}>
                <PanelLeftClose className="size-4" strokeWidth={1.7} />
            </button>
        </div>
    );
}

function NavItem({
    item,
    activeId,
    onSelect,
    onOpenSearch,
    level = 0,
    collapsed = false,
}: {
    item: WorkspaceNavItem;
    activeId: string;
    onSelect: (id: string) => void;
    onOpenSearch: () => void;
    level?: number;
    collapsed?: boolean;
}) {
    const isActive = activeId === item.id;
    const hasChildren = Boolean(item.children?.length);
    const [isOpen, setIsOpen] = useState(false);

    useEffect(() => {
        if (isActive && hasChildren) setIsOpen(true);
    }, [isActive, hasChildren]);

    const Icon = item.icon;
    const rowStyle = collapsed || level === 0 ? undefined : ({ paddingLeft: `${level * 12 + 10}px` } as CSSProperties);

    const rowContent = (
        <>
            <span className="app-workspace-nav-main flex min-w-0 items-center gap-2.5">
                {Icon ? (
                    <span className="app-workspace-nav-icon" aria-hidden>
                        <Icon className="size-4 shrink-0" strokeWidth={1.8} />
                    </span>
                ) : (
                    <span className="size-1.5 shrink-0 rounded-full bg-current opacity-40" aria-hidden />
                )}
                {!collapsed ? <span className="app-workspace-nav-title truncate">{item.title}</span> : null}
            </span>
            <span className="app-workspace-nav-meta flex shrink-0 items-center gap-2">
                {item.disabled && !collapsed ? <span className="text-[var(--fs-caption)] font-normal text-foreground/40">正在开发</span> : null}
                {item.shortcut ? (
                    <Kbd className="hidden group-hover:inline-flex">{item.shortcut}</Kbd>
                ) : null}
                {item.badge !== undefined ? <span className="flex min-w-5 items-center justify-center rounded-full bg-primary/10 px-1.5 py-0.5 text-[var(--fs-caption)] font-medium tabular-nums text-primary">{item.badge}</span> : null}
                {hasChildren ? <ChevronRight className={cn("size-3.5 shrink-0 text-foreground/40 transition-transform duration-200", isOpen && "rotate-90")} strokeWidth={2} /> : null}
            </span>
        </>
    );

    const rowClassName = cn(
        "app-workspace-nav-link group relative flex w-full items-center justify-between gap-2 rounded-[var(--r-md)] text-[var(--fs-body)] select-none",
        collapsed && "is-collapsed",
        item.disabled ? "is-disabled text-foreground/30" : isActive ? "is-active" : "text-foreground/62 hover:bg-surface-hover hover:text-foreground",
    );
    const handleClick = () => {
        if (item.action === "search") {
            onOpenSearch();
            return;
        }
        if (hasChildren) {
            setIsOpen((open) => !open);
            return;
        }
        onSelect(item.id);
    };

    const linkTo = item.to;
    const disabledLabel = item.disabled ? `${item.title}：正在开发` : undefined;

    const control = linkTo && !item.disabled ? (
        <Link
            to={linkTo}
            className={rowClassName}
            data-nav-id={item.id}
            style={rowStyle}
            aria-label={collapsed ? item.title : undefined}
            aria-current={isActive ? "page" : undefined}
            onClick={handleClick}
            onFocus={() => preloadWorkspaceRoute(linkTo)}
            onPointerDown={() => preloadWorkspaceRoute(linkTo)}
            onPointerEnter={() => preloadWorkspaceRoute(linkTo)}
        >
            {rowContent}
        </Link>
    ) : item.disabled ? (
        <span className={rowClassName} data-nav-id={item.id} style={rowStyle} aria-disabled="true" title={disabledLabel}>
            {rowContent}
        </span>
    ) : (
        <button type="button" className={rowClassName} data-nav-id={item.id} style={rowStyle} aria-label={collapsed ? item.title : undefined} onClick={handleClick} aria-expanded={hasChildren ? isOpen : undefined}>
            {rowContent}
        </button>
    );

    return (
        <div className="flex w-full flex-col">
            {collapsed ? <WorkspaceSidebarTooltip title={item.title}>{control}</WorkspaceSidebarTooltip> : control}

            {hasChildren && !collapsed ? (
                <div className={cn("grid transition-[grid-template-rows,opacity] duration-300 ease-in-out", isOpen ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0")}>
                    <div className="relative flex min-h-0 flex-col gap-0.5 overflow-hidden pt-0.5">
                        <span className="app-workspace-nav-guide-line" style={{ left: `${(level + 1) * 12 + 12.5}px` }} />
                        {item.children!.map((child) => (
                            <NavItem key={child.id} item={child} activeId={activeId} onSelect={onSelect} onOpenSearch={onOpenSearch} level={level + 1} collapsed={false} />
                        ))}
                    </div>
                </div>
            ) : null}
        </div>
    );
}

function NavGroup({ group, activeId, onNavigate, onOpenSearch, collapsed }: { group: WorkspaceNavGroup; activeId: string; onNavigate: () => void; onOpenSearch: () => void; collapsed: boolean }) {
    const content = (
        <div className="app-workspace-nav-group-list flex flex-col gap-1">
            {group.items.map((item) => (
                <NavItem key={item.id} item={item} activeId={activeId} onSelect={onNavigate} onOpenSearch={onOpenSearch} collapsed={collapsed} />
            ))}
        </div>
    );

    if (!group.heading || collapsed) {
        return <div className="app-workspace-nav-group flex shrink-0 flex-col" data-nav-group-heading={group.heading || ""}>{content}</div>;
    }

    return (
        <div className="app-workspace-nav-group flex shrink-0 flex-col" data-nav-group-heading={group.heading}>
            <span className="app-workspace-nav-section-heading">{group.heading}</span>
            {content}
        </div>
    );
}

export function WorkspaceSidebarNav({ collapsed, onNavigate, onOpenSearch, onExpand, onCollapse }: { collapsed: boolean; onNavigate: () => void; onOpenSearch: () => void; onExpand: () => void; onCollapse: () => void }) {
    const theme = useThemeStore((state) => state.theme);
    const themeActionLabel = theme === "dark" ? "切换到浅色模式" : "切换到深色模式";
    const setTheme = useThemeStore((state) => state.setTheme);
    const { pathname } = useLocation();
    const features = useUserStore((state) => state.features);
    const settingsOpen = useSettingsModalStore((state) => state.open);
    const updater = useDesktopUpdate();
    const hasPendingUpdate = shouldShowDesktopUpdaterControls(updater.snapshot);

    useEffect(() => {
        syncActiveClientPlugins();
    }, []);
    const pluginSidebarEntries = usePluginSlot("app.sidebar");
    const { groups: baseGroups } = useMemo(() => buildNav(features), [features]);
    const groups = useMemo(() => {
        if (!pluginSidebarEntries.length) return baseGroups;
        return [
            ...baseGroups,
            {
                items: pluginSidebarEntries.map((entry) => ({
                    id: entry.payload.id,
                    title: entry.payload.label,
                    icon: Plug,
                    to: entry.payload.path,
                    badge: entry.payload.badge,
                })),
            },
        ];
    }, [baseGroups, pluginSidebarEntries]);

    const rawSlug = pathname.split("/").filter(Boolean)[0] || "new";
    const slug = rawSlug === "project" || rawSlug === "projects" ? "canvas" : ["launch", "home", "create"].includes(rawSlug) ? "new" : rawSlug;
    const matchedPluginNav = pluginSidebarEntries.find((entry) => pathname === entry.payload.path || pathname.startsWith(`${entry.payload.path}/`));
    const activeId = matchedPluginNav ? matchedPluginNav.payload.id : isCanvasEditorPath(pathname) ? "" : slug;
    const settingsActive = settingsOpen || slug === "settings" || slug === "agents";

    const scrollRef = useRef<HTMLDivElement>(null);
    const [scrollState, setScrollState] = useState({ hasTopFade: false, hasBottomFade: false });
    const handleScroll = () => {
        const element = scrollRef.current;
        if (!element) return;
        const { scrollTop, scrollHeight, clientHeight } = element;
        setScrollState({
            hasTopFade: scrollTop > 0,
            hasBottomFade: scrollTop + clientHeight < scrollHeight - 1,
        });
    };
    useEffect(() => {
        handleScroll();
    }, [groups]);

    const settingsShortcut = getSettingsShortcutLabel();
    const settingsButton = (
        <button
            type="button"
            className={cn(
                "app-workspace-nav-link app-workspace-settings-trigger group relative flex w-full items-center justify-between gap-2 rounded-[var(--r-md)] text-[var(--fs-body)] transition-[color,background-color] duration-150 select-none",
                collapsed && "is-collapsed",
                settingsActive && "is-active",
            )}
            data-nav-id="settings"
            aria-label={collapsed ? `设置（${settingsShortcut}）` : "设置"}
            aria-haspopup="dialog"
            aria-expanded={settingsOpen}
            onClick={() => {
                onNavigate();
                navigateToSettings({ section: "last" });
            }}
        >
            <span className="app-workspace-nav-main flex min-w-0 items-center gap-2.5">
                <span className="app-workspace-nav-icon relative" aria-hidden="true">
                    <Settings className="size-4 shrink-0" strokeWidth={1.8} />
                    {hasPendingUpdate ? <span className="app-workspace-settings-update-dot" aria-hidden="true" /> : null}
                </span>
                {!collapsed ? <span className="app-workspace-nav-title truncate">设置</span> : null}
            </span>
            {!collapsed ? <Kbd className="app-workspace-settings-kbd hidden group-hover:inline-flex">{settingsShortcut}</Kbd> : null}
        </button>
    );

    return (
        <div className={cn("app-workspace-sidebar-nav flex h-full shrink-0 flex-col", collapsed && "is-collapsed")}>
            <WorkspaceSwitcher collapsed={collapsed} onNavigate={onNavigate} onExpand={onExpand} onCollapse={onCollapse} />

            <div
                ref={scrollRef}
                onScroll={handleScroll}
                className={cn(
                    "app-workspace-sidebar-scroll-area flex min-h-0 flex-1 flex-col overflow-y-auto",
                    collapsed && "is-collapsed",
                    scrollState.hasTopFade && "has-top-fade",
                    scrollState.hasBottomFade && "has-bottom-fade",
                )}
            >
                {groups.map((group, index) => (
                    <NavGroup key={index} group={group} activeId={activeId} onNavigate={onNavigate} onOpenSearch={onOpenSearch} collapsed={collapsed} />
                ))}
                <WorkspaceActiveProjects collapsed={collapsed} onNavigate={onNavigate} />
            </div>

            <div className="app-workspace-sidebar-footer shrink-0">
                <OnboardingEntry compact={collapsed} />
                <div className="app-workspace-sidebar-settings-row">
                    {collapsed ? <WorkspaceSidebarTooltip title={`设置（${settingsShortcut}）`}>{settingsButton}</WorkspaceSidebarTooltip> : settingsButton}
                </div>
                <div className={cn("app-workspace-sidebar-utility-row", collapsed && "is-collapsed")}>
                    <WorkspaceSidebarUpdate collapsed={collapsed} />
                    <WorkspaceSidebarHelp collapsed={collapsed} />
                    <WorkspaceSidebarTooltip title={themeActionLabel}>
                        <span className="app-workspace-theme-trigger">
                            <AnimatedThemeToggler theme={theme} onThemeChange={setTheme} aria-label={themeActionLabel} className="app-workspace-theme-action">
                                {theme === "dark" ? <Sun className="size-4" /> : <Moon className="size-4" />}
                            </AnimatedThemeToggler>
                        </span>
                    </WorkspaceSidebarTooltip>
                </div>
            </div>
        </div>
    );
}
