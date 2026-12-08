import { lazy, Suspense, useEffect, type ReactNode } from "react";
import { Navigate, Outlet, useLocation, useNavigate, useParams } from "react-router";

import { createWorkspaceRouter } from "@/lib/app-routing";
import "@/lib/plugins/builtin";
import { syncActiveClientPlugins } from "@/lib/plugins/plugin-client-loader";
import { setPluginHostNavigator } from "@/lib/plugins/plugin-host-runtime";
import { usePluginSlot } from "@/lib/plugins/slot-registry";
import { FullScreenLoader, WorkspaceRouteLoader } from "@/components/ui/aceternity/full-screen-loader";
import { loadAgentsPage, loadAssetsPage, loadCanvasPage, loadCanvasProjectPage, loadCreatePage, loadHomePage, loadPluginsPage, loadSkillsPage } from "@/lib/workspace-route-modules";
import { CanvasRefreshShell } from "@/pages/canvas/canvas-refresh-shell";
import RouteErrorPage from "@/pages/route-error";
import { isLocalWorkspaceMode } from "@/services/workspace-mode";
import { isBrowserWorkspace, isEngineWebsite } from "@/services/browser-workspace";
import { RequireLocalEngine } from "@/components/workspace/engine-feature-notice";

const AgentsPage = lazy(loadAgentsPage);
const AssetsPage = lazy(loadAssetsPage);
const HomePage = lazy(loadHomePage);
const CanvasPage = lazy(loadCanvasPage);
const CanvasProjectPage = lazy(loadCanvasProjectPage);
const CreatePage = lazy(loadCreatePage);
const NotFound = lazy(() => import("@/pages/not-found"));
const PluginsPage = lazy(loadPluginsPage);
const SettingsPage = lazy(() => import("@/pages/settings"));
const TasksPage = lazy(() => import("@/pages/tasks"));
const EnginePage = lazy(() => import("@/pages/engine"));
const LocalSetupPage = lazy(() => import("@/pages/local-setup"));
const SkillsPage = lazy(loadSkillsPage);
const UserLayout = lazy(() => import("@/layouts/user-layout"));
const RequireFeature = lazy(() => import("@/components/workspace/require-feature").then((module) => ({ default: module.RequireFeature })));

function deferred(element: ReactNode) {
    return <Suspense fallback={<WorkspaceRouteLoader />}>{element}</Suspense>;
}

function fullScreenDeferred(element: ReactNode) {
    return <Suspense fallback={<FullScreenLoader label="正在打开创作空间" detail="准备当前页面" />}>{element}</Suspense>;
}

function WorkspaceLayout() {
    const { pathname } = useLocation();
    const navigate = useNavigate();
    useEffect(() => {
        setPluginHostNavigator((targetPath) => {
            void navigate(targetPath);
        });
        return () => {
            setPluginHostNavigator(null);
        };
    }, [navigate]);
    const isCanvasProjectRoute = pathname.startsWith("/canvas/");
    const fallback = isCanvasProjectRoute ? <CanvasRefreshShell /> : <FullScreenLoader label="正在打开创作空间" detail="准备当前页面" />;
    return <Suspense fallback={fallback}><UserLayout><Outlet /></UserLayout></Suspense>;
}

function LegacyProjectRedirectRoute() {
    const { projectId } = useParams();
    return <Navigate to={projectId ? `/canvas/${projectId}` : "/canvas"} replace />;
}

function PluginHostPageRoute() {
    const { pluginId = "", "*": subpath = "" } = useParams();
    useEffect(() => {
        syncActiveClientPlugins();
    }, [pluginId]);
    const pageEntries = usePluginSlot("app.page");
    const normalizedSubpath = subpath.replace(/^\/+|\/+$/g, "");
    const matched =
        pageEntries.find(
            (entry) =>
                entry.pluginId === pluginId &&
                (entry.payload.path || "").replace(/^\/+|\/+$/g, "") === normalizedSubpath,
        ) ?? pageEntries.find((entry) => entry.pluginId === pluginId);

    if (!matched) {
        return deferred(<NotFound />);
    }
    const PageComp = matched.payload.component;
    return deferred(<PageComp pluginId={pluginId} subpath={normalizedSubpath} />);
}

/**
 * DEV 专用实验室路由。
 *
 * lazy(() => import(...)) 写在函数体内，而不是模块顶层常量：
 * 生产构建时 import.meta.env.DEV 被替换为 false，本函数随之不可达，
 * 摇树会连同其中的动态 import 一起删除，实验室代码不进入生产依赖图。
 * 若把 lazy 提到模块顶层，动态 import 会被静态分析成真实 chunk 并打进 dist。
 */
function devRoutes() {
    const FolderPreviewLab = lazy(() => import("@/pages/dev/folder-preview-lab"));
    const DirectorReproLab = lazy(() => import("@/pages/dev/director-repro-lab"));
    const AssistantPanelLab = lazy(() => import("@/pages/dev/assistant-panel-lab"));
    return [
        { path: "/dev/folders", element: fullScreenDeferred(<FolderPreviewLab />), errorElement: <RouteErrorPage /> },
        { path: "/dev/director-repro", element: fullScreenDeferred(<DirectorReproLab />), errorElement: <RouteErrorPage /> },
        { path: "/dev/assistant-panel", element: fullScreenDeferred(<AssistantPanelLab />), errorElement: <RouteErrorPage /> },
    ];
}

export const router = createWorkspaceRouter([
    ...(import.meta.env.DEV ? devRoutes() : []),
    {
        element: <WorkspaceLayout />,
        errorElement: <RouteErrorPage />,
        children: [
            { path: "/", element: deferred(isBrowserWorkspace() ? <HomePage /> : <CreatePage />) },
            { path: "/home", element: deferred(<HomePage />) },
            { path: "/create", element: <RequireLocalEngine feature="内置创作助手">{deferred(<CreatePage />)}</RequireLocalEngine> },
            { path: "/launch", element: <RequireLocalEngine feature="内置创作助手">{deferred(<CreatePage />)}</RequireLocalEngine> },
            {
                path: "/tasks",
                element: deferred(<RequireFeature feature="taskCenterEnabled"><TasksPage /></RequireFeature>),
            },
            { path: "/assets", element: deferred(<AssetsPage />) },
            { path: "/skills", element: <RequireLocalEngine feature="技能市场与本机技能">{deferred(<SkillsPage />)}</RequireLocalEngine> },
            { path: "/skill", element: <Navigate to="/skills" replace /> },
            { path: "/skills/reference", element: <Navigate to="/" replace /> },
            {
                path: "/plugins",
                element: <RequireLocalEngine feature="插件中心"><RequireFeature feature="pluginCenterEnabled">{deferred(<PluginsPage />)}</RequireFeature></RequireLocalEngine>,
            },
            {
                path: "/plugins/eagle",
                element: <Navigate to="/p/beeftv-plugin-eagle-asset-connector" replace />,
            },
            {
                path: "/p/eagle-asset-connector",
                element: <Navigate to="/p/beeftv-plugin-eagle-asset-connector" replace />,
            },
            {
                path: "/p/:pluginId",
                element: <RequireLocalEngine feature="插件中心"><RequireFeature feature="pluginCenterEnabled"><PluginHostPageRoute /></RequireFeature></RequireLocalEngine>,
            },
            {
                path: "/p/:pluginId/*",
                element: <RequireLocalEngine feature="插件中心"><RequireFeature feature="pluginCenterEnabled"><PluginHostPageRoute /></RequireFeature></RequireLocalEngine>,
            },
            { path: "/settings", element: deferred(<SettingsPage />) },
            { path: "/engine", element: deferred(<EnginePage />) },
            { path: "/local", element: isEngineWebsite() ? <Navigate to="/engine" replace /> : deferred(<LocalSetupPage />) },
            { path: "/agents", element: isBrowserWorkspace() ? deferred(<LocalSetupPage />) : deferred(<AgentsPage />) },
            {
                path: "/projects",
                element: deferred(<CanvasPage />),
            },
            // LibTV 使用单数 `/project` 作为项目库入口；直接渲染本地项目库，
            // 保留原始 URL，避免像素复刻时出现一次重定向造成的布局/加载闪烁。
            {
                path: "/project",
                element: deferred(<CanvasPage />),
            },
            { path: "/projects/:projectId", element: <LegacyProjectRedirectRoute /> },
            { path: "/projects/:projectId/*", element: <LegacyProjectRedirectRoute /> },
            { path: "/project/:projectId", element: <LegacyProjectRedirectRoute /> },
            { path: "/project/:projectId/*", element: <LegacyProjectRedirectRoute /> },
            { path: "/canvas", element: deferred(<CanvasPage />) },
            { path: "/canvas/:id", element: <CanvasProjectPage /> },
        ],
    },
    { path: "*", element: fullScreenDeferred(<NotFound />) },
]);
