import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router";
import { App, Button, ConfigProvider } from "antd";

import { isBrowserWorkspace } from "@/services/browser-workspace";
import { FirstCreationGuide } from "@/components/onboarding/first-creation-guide";
import { AppWorkspaceShell } from "@/components/layout/app-top-nav";
import { WorkspaceOperationProgress } from "@/components/layout/workspace-operation-progress";
import { WorkspaceNoticeStack, type WorkspaceNoticeItem } from "@/components/layout/workspace-notice";
import { addWorkspaceNotice } from "@/lib/workspace-notices";
import { hydrateLocalModelConfig } from "@/components/workspace/workspace-bootstrap-hydrator";
import { cn } from "@/lib/utils";
import { appPathname } from "@/lib/app-routing";
import { subscribeWorkspaceResume } from "@/lib/workspace-resume";
import { syncDesktopTitlebarDocumentAttr } from "@/lib/desktop-shell";
import { isEmbeddedRuntime, publishEmbeddedContext } from "@/lib/embedded-runtime";
import { createEmbeddedCanvasNoticeGate, createEmbeddedWorkspaceSyncHandler } from "@/lib/embedded-workspace-sync";
import { useEmbeddedAskResult } from "@/hooks/use-embedded-ask-result";
import { isCanvasEditorPath, isSpatialWorkbenchPath, shouldHydrateCanvasLibraryOnResume } from "@/lib/workspace-routes";
import { getWorkspaceAntThemeConfig } from "@/lib/app-theme";
import { useWorkspaceButtonFeedback } from "@/hooks/use-workspace-button-feedback";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { resolveCanvasProjectDisplayTitle } from "@/lib/canvas/canvas-workspace-project";
import { useThemeStore } from "@/stores/use-theme-store";
import { resolveActiveCanvasId, useWorkspaceMultiProjectStore } from "@/stores/use-workspace-multi-project-store";
import { syncDesktopWindowState } from "@/services/desktop-window";
import { notifyExternalCanvasEvent } from "@/services/canvas-external-writes";
import { hydrateCanvasLibraryFolders } from "@/lib/canvas/canvas-folder-storage";
import { hydrateLocalCanvasProjectsFromBackend, openLocalCanvasProjectFromBackend, refreshLocalCanvasProjectIfChanged } from "@/services/local-workspace-repository";
import {
    getBuiltinPresetsVersion,
    nextActivePartnerWindowDelayMs,
    notifyPartnerWindowBoundaryCrossed,
    subscribeBuiltinPresets,
} from "@/lib/builtin-service-presets";
import { syncPartnerCatalogFromBackend, syncPluginsFromBackend } from "@/services/plugin-sync";
import "@/styles/workspace-product.css";

const workspaceTheme = getWorkspaceAntThemeConfig();

export default function UserLayout({ children }: { children: ReactNode }) {
    const { message } = App.useApp();
    const { pathname, search } = useLocation();
    const navigate = useNavigate();
    const [canvasNoticeGate] = useState(() => createEmbeddedCanvasNoticeGate());
    const [workspaceNotices, setWorkspaceNotices] = useState<WorkspaceNoticeItem[]>([]);
    const dismissWorkspaceNotice = useCallback((id: string) => setWorkspaceNotices((items) => items.filter((item) => item.id !== id)), []);
    const showEmbeddedAskNotice = useCallback((text: string) => {
        setWorkspaceNotices((items) => addWorkspaceNotice(items, { id: "ask-result", tone: "warning", title: text, onClose: () => dismissWorkspaceNotice("ask-result") }));
    }, [dismissWorkspaceNotice]);
    useEmbeddedAskResult(showEmbeddedAskNotice);
    useEffect(() => {
        if (!workspaceNotices.some((item) => item.id === "ask-result")) return;
        const timer = setTimeout(() => dismissWorkspaceNotice("ask-result"), 5000);
        return () => clearTimeout(timer);
    }, [dismissWorkspaceNotice, workspaceNotices]);
    const spatialWorkbench = isSpatialWorkbenchPath(pathname);
    const productWorkspace = !isCanvasEditorPath(pathname);
    useWorkspaceButtonFeedback(productWorkspace);

    useLayoutEffect(() => {
        syncDesktopTitlebarDocumentAttr();
        publishEmbeddedContext({ route: pathname, selectedNodeIds: [] });
    }, [pathname]);

    const partnerPresetsRev = useSyncExternalStore(subscribeBuiltinPresets, getBuiltinPresetsVersion, getBuiltinPresetsVersion);

    useEffect(() => {
        if (isBrowserWorkspace()) return;
        let lastSyncedAt = Date.now();
        const runFullSync = () => {
            lastSyncedAt = Date.now();
            // A failed read keeps the plugins remembered in this browser.
            void syncPluginsFromBackend().catch(() => undefined);
            void syncPartnerCatalogFromBackend().catch(() => undefined);
        };
        const runPartnerSync = () => {
            lastSyncedAt = Date.now();
            void syncPartnerCatalogFromBackend().catch(() => undefined);
        };
        runFullSync();
        const initialUpdateTimer = window.setTimeout(runFullSync, 75_000);
        const partnerPeriodicTimer = window.setInterval(runPartnerSync, 15 * 60_000);
        const periodicTimer = window.setInterval(runFullSync, 6 * 60 * 60_000);
        const onVisibleOrFocus = () => {
            if (document.hidden || Date.now() - lastSyncedAt < 60_000) return;
            runFullSync();
        };
        const unsubscribeResume = subscribeWorkspaceResume(onVisibleOrFocus);
        return () => {
            window.clearTimeout(initialUpdateTimer);
            window.clearInterval(partnerPeriodicTimer);
            window.clearInterval(periodicTimer);
            unsubscribeResume();
        };
    }, []);

    useEffect(() => {
        if (isBrowserWorkspace()) return;
        const boundaryDelay = nextActivePartnerWindowDelayMs();
        if (boundaryDelay === null) return;
        const timer = window.setTimeout(() => {
            notifyPartnerWindowBoundaryCrossed();
            void syncPartnerCatalogFromBackend().catch(() => undefined);
        }, boundaryDelay);
        return () => window.clearTimeout(timer);
    }, [partnerPresetsRev]);

    const locationRef = useRef({ pathname, search });
    locationRef.current = { pathname, search };
    const theme = useThemeStore((state) => state.theme);
    const activeCanvasIdForWindow = resolveActiveCanvasId(pathname, search);
    const activeCanvasTitle = useCanvasStore((state) => {
        if (!activeCanvasIdForWindow) return "";
        const target = state.projects.find((project) => project.id === activeCanvasIdForWindow);
        return resolveCanvasProjectDisplayTitle(target, state.projects, "");
    });

    const lastOwnedRouteRef = useRef<string>("/project");
    useEffect(() => {
        if (!activeCanvasIdForWindow) {
            lastOwnedRouteRef.current = `${pathname}${search}` || "/project";
        }
    }, [activeCanvasIdForWindow, pathname, search]);

    useEffect(() => {
        let cancelled = false;
        void syncDesktopWindowState({
            canvasId: activeCanvasIdForWindow,
            title: activeCanvasTitle,
            theme,
        }).then((conflictFocusedOther) => {
            if (cancelled || !conflictFocusedOther || !activeCanvasIdForWindow) return;
            message.info("该项目已在另一窗口中打开，已为你切到对应窗口");
            const fallback = lastOwnedRouteRef.current && !lastOwnedRouteRef.current.includes(encodeURIComponent(activeCanvasIdForWindow))
                ? lastOwnedRouteRef.current
                : "/project";
            navigate(fallback, { replace: true });
        });
        return () => {
            cancelled = true;
        };
    }, [activeCanvasIdForWindow, activeCanvasTitle, message, navigate, theme]);

    useEffect(() => {
        const currentCanvas = resolveActiveCanvasId(pathname, search);
        if (currentCanvas) {
            useWorkspaceMultiProjectStore.getState().markCanvasVisited(currentCanvas);
        }
    }, [pathname, search]);

    useEffect(() => {
        if (isEmbeddedRuntime() || isBrowserWorkspace()) return;
        let cancelled = false;
        let inFlight = false;
        let timer = 0;
        let activeController: AbortController | null = null;
        const scheduleNext = () => {
            if (cancelled) return;
            window.clearTimeout(timer);
            const store = useWorkspaceMultiProjectStore.getState();
            const hasActive =
                store.pendingApprovals.length > 0 ||
                Object.values(store.sessionsByCanvas).some((s) => s.busy) ||
                Object.values(store.activeTasksByCanvas).some((t) => t.totalCount > 0);
            timer = window.setTimeout(() => {
                void runPoll();
            }, hasActive ? 3000 : 10000);
        };
        const runPoll = async () => {
            if (cancelled || inFlight) return;
            window.clearTimeout(timer);
            inFlight = true;
            activeController = new AbortController();
            try {
                if (!document.hidden) {
                    const activeCanvasId = resolveActiveCanvasId(
                        locationRef.current.pathname,
                        locationRef.current.search,
                    );
                    await useWorkspaceMultiProjectStore.getState().refreshSummary({
                        activeCanvasId,
                        signal: activeController.signal,
                    });
                }
            } finally {
                inFlight = false;
                activeController = null;
                scheduleNext();
            }
        };
        void runPoll();
        const unsubscribeResume = subscribeWorkspaceResume(() => {
            if (document.hidden || inFlight) return;
            window.clearTimeout(timer);
            void runPoll();
        });
        return () => {
            cancelled = true;
            window.clearTimeout(timer);
            activeController?.abort();
            unsubscribeResume();
        };
    }, []);

    useEffect(() => {
        void hydrateCanvasLibraryFolders().catch(() => undefined);
        const refreshProjects = () => {
            // The mounted canvas owns its revision stream and refresh. Reading
            // every project here competes with the first drag after activation.
            if (!shouldHydrateCanvasLibraryOnResume(appPathname(), document.hidden)) return;
            void hydrateLocalCanvasProjectsFromBackend();
            void hydrateCanvasLibraryFolders().catch(() => undefined);
        };
        return subscribeWorkspaceResume(refreshProjects);
    }, []);

    useEffect(() => {
        if (!isEmbeddedRuntime()) return;
        const onMessage = createEmbeddedWorkspaceSyncHandler({
            getPathname: () => appPathname(),
            hydrateProjects: () => {
                void hydrateLocalCanvasProjectsFromBackend();
                void hydrateCanvasLibraryFolders().catch(() => undefined);
            },
            syncExtensions: () => {
                void syncPluginsFromBackend().catch(() => undefined);
                void hydrateLocalModelConfig().catch(() => undefined);
            },
            openCanvas: async (canvasId) => { await openLocalCanvasProjectFromBackend(canvasId, { notifyRefresh: true }); },
            refreshCanvas: async (canvasId) => { await refreshLocalCanvasProjectIfChanged(canvasId); },
            markExternalChange: notifyExternalCanvasEvent,
            findCanvasTitle: (canvasId) => {
                const projects = useCanvasStore.getState().projects;
                const target = projects.find((project) => project.id === canvasId);
                return target ? resolveCanvasProjectDisplayTitle(target, projects, "") || undefined : undefined;
            },
            canNotify: (canvasId) => canvasNoticeGate.allow(canvasId),
            openCanvasInUi: (canvasId) => navigate(`/canvas/${encodeURIComponent(canvasId)}`),
            notifyCanvasChange: (notice) => {
                const id = `canvas:${notice.canvasId}`;
                setWorkspaceNotices((items) => addWorkspaceNotice(items, {
                    id,
                    tone: "info",
                    title: notice.text,
                    action: <Button size="small" autoInsertSpace={false} onClick={() => { dismissWorkspaceNotice(id); notice.onOpen(); }}>打开</Button>,
                    onClose: () => dismissWorkspaceNotice(id),
                }));
            },
        });
        window.addEventListener("message", onMessage);
        return () => window.removeEventListener("message", onMessage);
    }, [canvasNoticeGate, dismissWorkspaceNotice, navigate]);

    useLayoutEffect(() => {
        // Ant Design 浮层挂载在 body，必须用路由级标记隔离用户工作台与画布编辑器、运营后台。
        document.body.classList.add("app-user-overlays");
        document.body.classList.toggle("app-spatial-overlays", spatialWorkbench);
        document.body.classList.toggle("app-product-overlays", productWorkspace);
        return () => {
            document.body.classList.remove("app-user-overlays");
            document.body.classList.remove("app-spatial-overlays");
            document.body.classList.remove("app-product-overlays");
        };
    }, [spatialWorkbench, productWorkspace]);

    return (
        <ConfigProvider theme={productWorkspace ? workspaceTheme : undefined}>
            <div className={cn("app-user-workspace h-dvh overflow-hidden text-foreground", spatialWorkbench && "app-spatial-workspace", productWorkspace && "app-product-workspace")}>
                <AppWorkspaceShell>{children}</AppWorkspaceShell>
                <WorkspaceOperationProgress />
                <FirstCreationGuide />
                <WorkspaceNoticeStack notices={workspaceNotices} />
            </div>
        </ConfigProvider>
    );
}
