import React, { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { App, ConfigProvider } from "antd";
import { MemoryRouter, Route, Routes, useLocation, useNavigate, useParams } from "react-router";

import { AppWorkspaceShell } from "@/components/layout/app-top-nav";
import { BeefTVConnectionProvider } from "@/components/layout/beeftv-connection-provider";
import { publishCanvasFocusMode } from "@/components/layout/workspace-sidebar-state";
import { getAntThemeConfig, getWorkspaceAntThemeConfig } from "@/lib/app-theme";
import { applySkinTheme } from "@/lib/skin-themes";
import { isCanvasEditorPath } from "@/lib/workspace-routes";
import { CanvasTopBar } from "@/pages/canvas/canvas-project-top-bar";
import { CanvasAgentFollowHud } from "@/pages/canvas/canvas-agent-follow-hud";
import { CanvasBottomTools } from "@/pages/canvas/canvas-bottom-tools";
import { CanvasSyncStatus } from "@/pages/canvas/canvas-sync-status";
import { CanvasVersionHistory, useCanvasVersionHistory } from "@/pages/canvas/canvas-version-history";
import { useCanvasAssistantDockable } from "@/pages/canvas/use-assistant-host-status";
import { useCanvasProjectMenu } from "@/pages/canvas/use-canvas-project-menu";
import "@/components/canvas/canvas-node-outline-panel.css";
import CreatePage from "@/pages/create";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { useCanvasThemeStore } from "@/stores/canvas/use-canvas-theme-store";
import { useAppearanceStore } from "@/stores/use-appearance-store";
import { useSyncProgressStore, type SyncProjectProgress } from "@/stores/use-sync-progress-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { useWorkspaceMultiProjectStore } from "@/stores/use-workspace-multi-project-store";
import rawGlobalsCss from "@/styles/globals.css?raw";
import rawTokensCss from "@/styles/theme-tokens.css?raw";
import rawTailwindThemeCss from "@/styles/tailwind-theme.css?raw";
import { inlineLocalCssImports } from "../helpers/app-style-source";
import "@/styles/workspace-product.css";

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
globalsStyle.textContent += `
*, *::before, *::after { box-sizing: border-box; }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.flex { display: flex; }
.inline-flex { display: inline-flex; }
.grid { display: grid; }
.hidden { display: none; }
.h-dvh { height: 100dvh; }
.h-full { height: 100%; }
.w-full { width: 100%; }
.min-h-0 { min-height: 0; }
.min-w-0 { min-width: 0; }
.flex-1 { flex: 1 1 0%; }
.flex-col { flex-direction: column; }
.shrink-0 { flex-shrink: 0; }
.items-center { align-items: center; }
.justify-between { justify-content: space-between; }
.justify-center { justify-content: center; }
.overflow-hidden { overflow: hidden; }
.overflow-y-auto { overflow-y: auto; }
.relative { position: relative; }
.absolute { position: absolute; }
.inset-x-0 { left: 0; right: 0; }
.top-0 { top: 0; }
.gap-1 { gap: 4px; }
.gap-1\\.5 { gap: 6px; }
.gap-2 { gap: 8px; }
.gap-2\\.5 { gap: 10px; }
.px-2 { padding-left: 8px; padding-right: 8px; }
.size-4 { width: 16px; height: 16px; }
.size-3\\.5 { width: 14px; height: 14px; }
.size-3 { width: 12px; height: 12px; }
.size-9 { width: 36px; height: 36px; }
.truncate { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pointer-events-none { pointer-events: none; }
.pointer-events-auto { pointer-events: auto; }
@media (min-width: 1024px) {
  .lg\\:flex { display: flex; }
  .lg\\:hidden { display: none; }
}
`;
document.head.prepend(globalsStyle);

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const workspaceTheme = getWorkspaceAntThemeConfig();
if (new URLSearchParams(location.search).has("macTitlebar")) {
    document.documentElement.dataset.desktopTitlebar = "mac-inset";
}

const nowIso = new Date().toISOString();
const seedProjects = [
    {
        id: "proj-agent",
        workspaceProjectId: "proj-agent",
        title: "短剧分镜主项目",
        nodes: [],
        connections: [],
        createdAt: nowIso,
        updatedAt: nowIso,
    },
    {
        id: "proj-gpu",
        workspaceProjectId: "proj-gpu",
        title: "赛博雨夜分镜批量生成",
        nodes: [],
        connections: [],
        createdAt: nowIso,
        updatedAt: nowIso,
    },
    {
        id: "proj-approval",
        workspaceProjectId: "proj-approval",
        title: "广告片成片审批",
        nodes: [],
        connections: [],
        createdAt: nowIso,
        updatedAt: nowIso,
    },
    {
        id: "proj-idle",
        workspaceProjectId: "proj-idle",
        title: "分镜脚本草稿",
        nodes: [],
        connections: [],
        createdAt: nowIso,
        updatedAt: nowIso,
    },
    {
        id: "proj-canvas-only",
        workspaceProjectId: "proj-canvas-only",
        title: "未命名画布项目",
        nodes: [],
        connections: [],
        createdAt: nowIso,
        updatedAt: nowIso,
    },
];

useCanvasStore.setState({ projects: seedProjects });
useWorkspaceMultiProjectStore.setState({
    conversationCanvasIds: ["proj-agent", "proj-gpu", "proj-approval", "proj-idle"],
    sessionsByCanvas: {
        "proj-agent": {
            canvasId: "proj-agent",
            sessionId: "durable:s-agent",
            turnId: "turn-agent-1",
            busy: true,
            phase: "running",
        },
        "proj-approval": {
            canvasId: "proj-approval",
            sessionId: "durable:s-approval",
            turnId: "turn-approval-1",
            busy: true,
            phase: "approval",
            pendingApprovalCount: 1,
        },
    },
    activeTasksByCanvas: {
        "proj-gpu": {
            canvasId: "proj-gpu",
            runningCount: 2,
            queuedCount: 0,
            totalCount: 2,
        },
    },
    pendingApprovals: [
        {
            proposalId: "ap-demo-1",
            canvasId: "proj-approval",
            sessionId: "durable:s-approval",
            turnId: "turn-approval-1",
            toolName: "canvas_generation_submit",
            kind: "video",
            summary: "批量生成 4 个镜头视频",
            estimatedCny: 6.4,
        },
        {
            proposalId: "ap-demo-2",
            canvasId: "proj-gpu",
            sessionId: "durable:s-gpu",
            turnId: "turn-gpu-1",
            toolName: "canvas_generation_submit",
            kind: "image",
            summary: "生成 8 张分镜关键帧",
            estimatedCny: 2.4,
        },
    ],
    unreadCompletedIds: [],
    hostDegraded: false,
    lastActiveCanvasId: "proj-agent",
    lastSignature: "seed",
});

function CanvasResponsiveChromeFixture() {
    const shellRef = useRef<HTMLDivElement>(null);
    const dockable = useCanvasAssistantDockable(shellRef);
    const history = useCanvasVersionHistory("proj-agent", async () => {}, undefined, dockable);
    const noop = () => {};
    return (
        <div ref={shellRef} data-testid="canvas-responsive-shell" className="flex h-full min-w-0">
            <section data-canvas-editor className="relative min-w-0 flex-1 overflow-hidden">
                <CanvasTopBar
                    versionsOpen={history.open}
                    onToggleVersions={history.toggle}
                    title="电影制作项目 · 有较长名称的分镜画布"
                    titleDraft=""
                    isTitleEditing={false}
                    onTitleDraftChange={noop}
                    onStartTitleEditing={noop}
                    onFinishTitleEditing={noop}
                    onCancelTitleEditing={noop}
                    onEnterFocusMode={noop}
                    onOpenTimeline={noop}
                    onOpenWorkflows={noop}
                    onToggleAssistant={noop}
                />
                <CanvasAgentFollowHud visible working followEnabled pausedByUser hasTargetNodes statusText="创作助手正在查看画布节点与分镜" onJumpToActive={noop} onToggleFollow={noop} />
                <div className="canvas-outline-dock"><button type="button">画布总览</button></div>
                <div className="canvas-minimap" style={{ position: "absolute", left: 24, width: 182, height: 112 }}>小地图</div>
                <CanvasBottomTools
                    auxiliary={<div className="canvas-libtv-overlay-toolbar"><button type="button" style={{ width: 294, maxWidth: "100%", height: 36 }}>视图与素材</button></div>}
                    primary={<div className="canvas-main-toolbar"><button className="pointer-events-auto" type="button" style={{ width: 214, maxWidth: "100%", height: 44 }}>主工具栏</button></div>}
                />
            </section>
            <CanvasVersionHistory history={history} />
        </div>
    );
}

function CanvasRouteView() {
    const { id = "proj-agent" } = useParams();
    const project = useCanvasStore((state) => state.projects.find((item) => item.id === id));
    const params = new URLSearchParams(location.search);
    const readOnly = params.get("readonly") === "1" || params.get("mode") === "readonly";
    const menu = useCanvasProjectMenu({
        projectId: id,
        currentProject: project,
        workspaceTitle: project?.title || id,
        readLiveContent: () => ({
            nodes: project?.nodes ?? [],
            connections: project?.connections ?? [],
            chatSessions: project?.chatSessions ?? [],
            activeChatId: project?.activeChatId ?? null,
            viewport: project?.viewport ?? { x: 0, y: 0, k: 1 },
        }),
        renameCurrentProject: (nextTitle) => {
            if (!project) return;
            const win = window as unknown as { __renameCalls?: Array<{ id: string; title: string }> };
            win.__renameCalls = [...(win.__renameCalls ?? []), { id: project.id, title: nextTitle }];
            useCanvasStore.getState().renameProject(project.id, nextTitle);
        },
    });
    const noop = () => {};
    if (params.has("responsiveCanvasFixture")) return <CanvasResponsiveChromeFixture />;
    return (
        <div
            data-testid="canvas-stage"
            data-canvas-id={id}
            style={{ position: "relative", width: "100%", height: "100%", background: "var(--user-page-bg)" }}
        >
            <CanvasTopBar
                versionsOpen={false}
                onToggleVersions={noop}
                title={project?.title || id}
                titleDraft={menu.titleDraft}
                isTitleEditing={menu.titleEditing}
                onTitleDraftChange={menu.setTitleDraft}
                onStartTitleEditing={menu.startTitleEditing}
                onFinishTitleEditing={menu.finishTitleEditing}
                onCancelTitleEditing={menu.cancelTitleEditing}
                onOpenSearch={noop}
                onEnterFocusMode={noop}
                readOnly={readOnly}
                syncStatus={<CanvasSyncStatus projectId={id} onOpenVersions={noop} />}
            />
            <div style={{ paddingTop: 72, paddingLeft: 24, color: "var(--user-ink)" }}>
                <div data-testid="active-canvas-heading">当前画布：{project?.title || id}</div>
            </div>
            {/* High z-index canvas-internal overlay (mirrors --z-canvas-overlay: 150) to verify mobile sidebar stacking */}
            <div
                data-testid="canvas-high-z-overlay"
                style={{ position: "absolute", top: 120, left: 40, width: 180, height: 80, zIndex: 150, pointerEvents: "auto" }}
            />
        </div>
    );
}

(window as unknown as {
    __setCanvasFocusMode?: (active: boolean) => void;
    __setSyncProgress?: (projectId: string, patch: Partial<SyncProjectProgress> | null) => void;
}).__setCanvasFocusMode = publishCanvasFocusMode;
(window as unknown as {
    __setSyncProgress?: (projectId: string, patch: Partial<SyncProjectProgress> | null) => void;
}).__setSyncProgress = (projectId, patch) => {
    useSyncProgressStore.getState().setProjectProgress(projectId, patch);
};

function StudioRouteView() {
    if (new URLSearchParams(location.search).has("agentSwitchFixture")) return <CreatePage />;
    return <div data-testid="studio-route">创作台对话视图</div>;
}

function WorkspaceFixtureLayout({ children }: { children: ReactNode }) {
    const { pathname } = useLocation();
    return (
        <div className={isCanvasEditorPath(pathname) ? "app-user-workspace" : "app-user-workspace app-product-workspace"}>
            <AppWorkspaceShell>{children}</AppWorkspaceShell>
        </div>
    );
}

function Harness() {
    const activeTheme = useThemeStore((state) => state.theme);
    const appearance = useAppearanceStore((state) => state.appearance);
    const dark = activeTheme === "dark";
    const initialPath = new URLSearchParams(location.search).get("route") || "/canvas/proj-agent";

    useLayoutEffect(() => {
        const requestedTheme = new URLSearchParams(location.search).get("theme");
        if (requestedTheme === "light" || requestedTheme === "dark") {
            useThemeStore.getState().setTheme(requestedTheme);
            useCanvasThemeStore.getState().setTheme(requestedTheme);
        }
    }, []);

    useLayoutEffect(() => {
        document.documentElement.classList.toggle("dark", dark);
        document.documentElement.style.colorScheme = activeTheme;
        applySkinTheme(appearance.activeSkin, activeTheme);
        useCanvasThemeStore.getState().setTheme(dark ? "dark" : "light");
    }, [activeTheme, appearance.activeSkin, dark]);

    return (
        <QueryClientProvider client={queryClient}>
            <ConfigProvider theme={getAntThemeConfig(dark, appearance.activeSkin)}>
                <ConfigProvider theme={workspaceTheme}>
                    <App>
                        <BeefTVConnectionProvider>
                            <MemoryRouter initialEntries={[initialPath]}>
                                <WorkspaceFixtureLayout>
                                    <Routes>
                                        <Route path="/canvas/:id" element={<CanvasRouteView />} />
                                        <Route path="/" element={<StudioRouteView />} />
                                        <Route path="*" element={<StudioRouteView />} />
                                    </Routes>
                                </WorkspaceFixtureLayout>
                            </MemoryRouter>
                        </BeefTVConnectionProvider>
                    </App>
                </ConfigProvider>
            </ConfigProvider>
        </QueryClientProvider>
    );
}

createRoot(document.getElementById("root")!).render(<Harness />);
