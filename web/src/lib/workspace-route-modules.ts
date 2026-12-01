import { isBrowserWorkspace } from "@/services/browser-workspace";

const workspaceRouteLoaders = {
    agents: () => import("@/pages/agents"),
    home: () => import("@/pages/home"),
    assets: () => import("@/pages/assets"),
    canvas: () => import("@/pages/canvas"),
    create: () => import("@/pages/create"),
    projects: () => import("@/pages/projects"),
    projectDetail: () => import("@/pages/projects/detail"),
};

export const loadAgentsPage = workspaceRouteLoaders.agents;
export const loadAssetsPage = workspaceRouteLoaders.assets;
export const loadHomePage = workspaceRouteLoaders.home;
export const loadCanvasPage = workspaceRouteLoaders.canvas;
export const loadCanvasProjectPage = () => import("@/pages/canvas/project");
export const loadCreatePage = workspaceRouteLoaders.create;
export const loadProjectDetailPage = workspaceRouteLoaders.projectDetail;
export const loadProjectsPage = workspaceRouteLoaders.projects;

export function preloadWorkspaceRoute(pathnameOrSlug: string) {
    const segments = pathnameOrSlug.split(/[?#]/, 1)[0].split("/").filter(Boolean);
    const slug = segments[0] || "home";
    let load: (() => Promise<unknown>) | undefined = workspaceRouteLoaders[slug as keyof typeof workspaceRouteLoaders];
    if (slug === "canvas" && segments.length > 1) load = loadCanvasProjectPage;
    if (slug === "project" || slug === "projects") load = segments.length > 1 ? undefined : loadCanvasPage;
    // The router chooses the MCP page by workspace mode. Hovering a link in the
    // browser workspace must not download the native engine's management page.
    if (slug === "agents") load = isBrowserWorkspace() ? () => import("@/pages/local-setup") : loadAgentsPage;
    if (load) void load().catch(() => { /* The route retries normally when opened. */ });
}
