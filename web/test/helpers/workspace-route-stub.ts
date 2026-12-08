// Keep isolated shell tests from importing entire workspace pages during preloading.
export const workspaceRouteStub = `
    export function preloadWorkspaceRoute() {}
    const loadPage = async () => ({ default: () => null });
    export {
        loadPage as loadAgentsPage, loadPage as loadAssetsPage, loadPage as loadHomePage,
        loadPage as loadCanvasPage, loadPage as loadCanvasProjectPage, loadPage as loadCreatePage,
        loadPage as loadPluginsPage, loadPage as loadSkillsPage
    };
`;
