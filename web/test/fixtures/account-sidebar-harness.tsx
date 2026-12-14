import React, { useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { App, Button, ConfigProvider, Select } from "antd";
import { MemoryRouter, useLocation } from "react-router";
import { WorkspaceSettingsModalHost } from "@/components/account-settings/account-settings-modal";
import { AppWorkspaceShell } from "@/components/layout/app-top-nav";
import { BeefTVConnectionProvider } from "@/components/layout/beeftv-connection-provider";
import { WorkspaceSidebarNav } from "@/components/layout/workspace-sidebar-nav";
import { WorkspaceSidebarAccount } from "@/components/layout/workspace-sidebar-account";
import { WorkspaceSidebarHelp } from "@/components/layout/workspace-sidebar-help";
import { AppModal } from "@/components/ui/product/app-modal";
import { getAntThemeConfig, getWorkspaceAntThemeConfig } from "@/lib/app-theme";
import { applySkinTheme, DEFAULT_CLASSIC_SKIN, duplicateSkinDefinition, type SkinModeTokens } from "@/lib/skin-themes";
import { PluginCard } from "@/pages/plugins/plugin-card";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { normalizePublicAppearance, useAppearanceStore } from "@/stores/use-appearance-store";
import { useThemeStore } from "@/stores/use-theme-store";
import rawGlobalsCss from "@/styles/globals.css?raw";
import rawTokensCss from "@/styles/theme-tokens.css?raw";
import rawTailwindThemeCss from "@/styles/tailwind-theme.css?raw";
import { inlineLocalCssImports } from "../helpers/app-style-source";
import { activate } from "../../../plugin-packages/beeftv-plugin-market/client/index.js";
import type { PluginCenterSectionContribution } from "@/lib/plugins/plugin-types";
import "@/styles/workspace-product.css";
import "@/pages/plugins/plugins.css";

import { createModelChannel, useConfigStore } from "@/stores/use-config-store";

useConfigStore.getState().replaceConfig({
    ...useConfigStore.getState().config,
    channels: [createModelChannel({ id: "beeftv", pinned: true, enabled: true })],
});

const globalsStyle = document.createElement("style");
globalsStyle.dataset.globalsBase = "true";
const localStyles: Record<string, string> = { "./theme-tokens.css": rawTokensCss, "./tailwind-theme.css": rawTailwindThemeCss };
globalsStyle.textContent = inlineLocalCssImports(rawGlobalsCss, (specifier) => {
    if (!Object.hasOwn(localStyles, specifier)) throw new Error(`Missing fixture CSS import: ${specifier}`);
    return { id: specifier, css: localStyles[specifier] };
})
    .replace(/^@(?:import|source|custom-variant)\b[^\n]*$/gm, "")
    .replace(/^@theme\s+[^{]*\{[\s\S]*?\n\}/gm, "")
    .replace(/@apply\b[^;\n]*;/g, "");
// The raw fixture CSS does not compile Tailwind utilities.
globalsStyle.textContent += ".sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }";
globalsStyle.textContent += `
    .app-workspace-shell, .app-workspace-shell * { box-sizing: border-box; }
    .app-workspace-shell, .app-workspace-sidebar, .app-workspace-stage { display: flex; flex-direction: column; overflow: hidden; }
    .app-workspace-shell { height: 100dvh; }
    .app-workspace-sidebar { flex-shrink: 0; }
    .app-workspace-stage { flex: 1 1 0; min-width: 0; }
`;
document.head.prepend(globalsStyle);

const customBrand = new URLSearchParams(location.search).get("brand");
const useMacTitlebar = new URLSearchParams(location.search).has("macTitlebar");
if (useMacTitlebar) document.documentElement.dataset.desktopTitlebar = "mac-inset";
if (customBrand) {
    useAppearanceStore.getState().setAppearance(normalizePublicAppearance({ brandName: customBrand }));
}

const workspaceTheme = getWorkspaceAntThemeConfig();

(window as unknown as { __setTestSkin?: (overrides: { light?: Partial<SkinModeTokens>; dark?: Partial<SkinModeTokens> } | null) => void }).__setTestSkin = (overrides) => {
    if (!overrides) {
        useAppearanceStore.getState().setAppearance(normalizePublicAppearance({ activeSkin: DEFAULT_CLASSIC_SKIN }));
        return;
    }
    const custom = duplicateSkinDefinition(DEFAULT_CLASSIC_SKIN, ["classic"], "测试皮肤");
    custom.tokens.light = { ...custom.tokens.light, ...overrides.light };
    custom.tokens.dark = { ...custom.tokens.dark, ...overrides.dark };
    useAppearanceStore.getState().setAppearance(normalizePublicAppearance({ activeSkin: custom }));
};

let MarketSection: PluginCenterSectionContribution["render"] | undefined;
activate({
    React,
    ui: { requestInstallPlugin: () => {} },
    contribute(_slot: string, contribution: PluginCenterSectionContribution) {
        MarketSection = contribution.render || contribution.component;
        return () => {};
    },
});

const SimpleMarkdown = ({ source, className }: { source: string; className?: string }) => <div className={className}>{source}</div>;

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

function TestLocation() {
    return <output data-testid="workspace-location">{useLocation().pathname}</output>;
}

function Harness() {
    const [collapsed, setCollapsed] = useState(false);
    const activeTheme = useThemeStore((state) => state.theme);
    const appearance = useAppearanceStore((state) => state.appearance);
    const dark = activeTheme === "dark";
    const showFullSidebar = new URLSearchParams(location.search).has("utility");
    const showWorkspaceShell = new URLSearchParams(location.search).has("shell");
    const showMarket = location.pathname === "/market";
    const startInProject = new URLSearchParams(location.search).has("activeProject");

    useLayoutEffect(() => {
        document.documentElement.classList.toggle("dark", dark);
        document.documentElement.style.colorScheme = activeTheme;
        applySkinTheme(appearance.activeSkin, activeTheme);
        document.body.classList.add("app-user-overlays", "app-product-overlays");
        return () => {
            document.body.classList.remove("app-user-overlays", "app-product-overlays");
        };
    }, [activeTheme, appearance.activeSkin, dark]);

    return (
        <QueryClientProvider client={queryClient}>
            <ConfigProvider theme={getAntThemeConfig(dark, appearance.activeSkin)}>
                <ConfigProvider theme={workspaceTheme}>
                    <App>
                        <MemoryRouter initialEntries={startInProject ? ["/canvas/project-menu-root"] : undefined}>
                            {startInProject ? <TestLocation /> : null}
                            <BeefTVConnectionProvider>
                                {showWorkspaceShell ? (
                                    <div className={startInProject ? "app-user-workspace" : "app-user-workspace app-product-workspace"}>
                                        <AppWorkspaceShell><main>工作区</main></AppWorkspaceShell>
                                    </div>
                                ) : <>
                                <main className="app-user-workspace app-product-workspace" style={{ padding: 20, width: "100%", maxWidth: 960, boxSizing: "border-box" }}>
                                    {showMarket && MarketSection ? (
                                        <MarketSection
                                            pluginId="beeftv-plugin-market"
                                            Card={PluginCard}
                                            Button={Button}
                                            DetailsModal={AppModal}
                                            Markdown={SimpleMarkdown}
                                            RegistrySelect={Select}
                                            installedPlugins={[]}
                                        />
                                    ) : showFullSidebar ? (
                                        <div style={{ width: 236, height: 680, display: "flex" }}>
                                            <WorkspaceSidebarNav collapsed={collapsed} onNavigate={() => {}} onOpenSearch={() => {}} onExpand={() => setCollapsed(false)} onCollapse={() => setCollapsed(true)} />
                                        </div>
                                    ) : (
                                        <>
                                            <Button onClick={() => setCollapsed((value) => !value)}>切换侧栏收起</Button>
                                            <div style={{ width: collapsed ? 64 : 236 }}>
                                                <WorkspaceSidebarHelp collapsed={collapsed} />
                                                <WorkspaceSidebarAccount collapsed={collapsed} />
                                            </div>
                                        </>
                                    )}
                                </main>
                                <WorkspaceSettingsModalHost />
                                </>}
                            </BeefTVConnectionProvider>
                        </MemoryRouter>
                    </App>
                </ConfigProvider>
            </ConfigProvider>
        </QueryClientProvider>
    );
}

if (new URLSearchParams(location.search).has("projectActions")) {
    await useCanvasStore.persist.rehydrate();
    for (const project of [
        { id: "project-menu-root", title: "菜单测试项目", workspaceProjectId: "project-menu-root" },
        { id: "project-menu-child", title: "测试子画布", workspaceProjectId: "project-menu-root" },
        { id: "project-menu-neighbor", title: "相邻项目", workspaceProjectId: "project-menu-neighbor" },
    ]) {
        const date = new Date().toISOString();
        useCanvasStore.getState().restoreProject({
            ...project, createdAt: date, updatedAt: date, revision: 1, nodes: [], connections: [],
        });
    }
}
createRoot(document.getElementById("root")!).render(<Harness />);
