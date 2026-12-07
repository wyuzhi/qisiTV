const workspaceRouteLoaders = {
    agents: () => import("@/pages/agents"),
    home: () => import("@/pages/home"),
    assets: () => import("@/pages/assets"),
    canvas: () => import("@/pages/canvas"),
    create: () => import("@/pages/create"),
    plugins: () => import("@/pages/plugins"),
    skills: () => import("@/pages/skills/marketplace"),
};

export const loadAgentsPage = workspaceRouteLoaders.agents;
export const loadAssetsPage = workspaceRouteLoaders.assets;
export const loadHomePage = workspaceRouteLoaders.home;
export const loadCanvasPage = workspaceRouteLoaders.canvas;
export const loadCanvasProjectPage = () => import("@/pages/canvas/project");
export const loadCreatePage = workspaceRouteLoaders.create;
export const loadPluginsPage = workspaceRouteLoaders.plugins;
export const loadSkillsPage = workspaceRouteLoaders.skills;

export function preloadWorkspaceRoute(pathnameOrSlug: string) {
    const [segment, projectId] = pathnameOrSlug.split(/[?#]/, 1)[0].split("/").filter(Boolean);
    const slug = segment === "launch" || !segment ? "create" : segment;
    const isCanvasRoute = slug === "project" || slug === "projects" || slug === "canvas";
    const load = isCanvasRoute
        ? projectId ? loadCanvasProjectPage : loadCanvasPage
        : Object.hasOwn(workspaceRouteLoaders, slug) ? workspaceRouteLoaders[slug as keyof typeof workspaceRouteLoaders] : undefined;
    // Preloading is optional. The route still owns module-loading errors.
    if (load) void load().catch(() => undefined);
}
