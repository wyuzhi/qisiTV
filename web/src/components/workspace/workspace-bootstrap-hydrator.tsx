import type { ReactNode } from "react";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { FullScreenLoader } from "@/components/ui/aceternity/full-screen-loader";
import { WorkspaceStartupError } from "@/components/workspace/workspace-startup-error";
import { appPathname } from "@/lib/app-routing";
import { isEmbeddedRuntime } from "@/lib/embedded-runtime";
import { preloadWorkspaceRoute } from "@/lib/workspace-route-modules";
import { applyUserSession } from "@/lib/user-session";
import { getWorkspaceBootstrap, type WorkspaceBootstrapPayload } from "@/services/api/workspace";
import { initializeBrowserAgentConnection } from "@/services/browser-agent-connection";
import { isBrowserWorkspace } from "@/services/browser-workspace";
import { getCanvasHydrationHealth } from "@/services/canvas-hydration-health";
import { hydrateLocalModelConfig, isApplyingHydratedModelConfig, shouldPersistHydratedModelConfig } from "@/services/local-model-config-hydrator";
import { hydrateLocalCanvasProjectsFromBackend } from "@/services/local-workspace-repository";
import { commitModelConfig, flushModelConfig } from "@/services/model-config-repository";
import {
    clearWorkspaceStartupFailure,
    consumePrimedWorkspaceBootstrap,
    getDesktopBootSnapshot,
    normalizeWorkspaceStartupFailure,
    recordWorkspaceStartupFailure,
    subscribeDesktopBootSnapshot,
    type WorkspaceStartupFailure,
} from "@/services/workspace-startup-state";
import { useConfigStore } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";

export { hydrateLocalModelConfig, shouldPersistHydratedModelConfig };

export function WorkspaceBootstrapHydrator({ children }: { children: ReactNode }) {
    const hydrated = useUserStore((state) => state.hydrated);
    const bootSnapshot = useSyncExternalStore(subscribeDesktopBootSnapshot, getDesktopBootSnapshot, getDesktopBootSnapshot);
    const modelConfigReady = useRef(false);
    const [restoreStatus, setRestoreStatus] = useState<"loading" | "ready" | "error">("loading");
    const [startupFailure, setStartupFailure] = useState<WorkspaceStartupFailure | null>(null);
    const [retrying, setRetrying] = useState(false);

    const runHydration = useCallback(async (isRetry: boolean, isCancelled: () => boolean) => {
        if (isRetry) {
            setRetrying(true);
            clearWorkspaceStartupFailure();
        }
        let bootstrapLoaded = false;
        const loadWorkspace = async (): Promise<WorkspaceBootstrapPayload> => {
            if (!isRetry) {
                const primed = consumePrimedWorkspaceBootstrap();
                if (primed) {
                    bootstrapLoaded = true;
                    return primed;
                }
            }
            const payload = await getWorkspaceBootstrap();
            bootstrapLoaded = true;
            return payload;
        };

        try {
            await initializeWorkspaceState({
                loadWorkspace,
                applySession: async (payload) => {
                    await applyUserSession(payload);
                    if (shouldHydrateCanvasProjects({ embedded: isEmbeddedRuntime(), isRetry })) {
                        await hydrateLocalCanvasProjectsFromBackend();
                    }
                },
                restoreModelConfig: hydrateLocalModelConfig,
            });
            if (isCancelled()) return;
            // Check for an invitation before the setup route removes it from the hash.
            // Without a live authorization in this tab this only registers lifecycle listeners.
            if (isBrowserWorkspace()) initializeBrowserAgentConnection();
            modelConfigReady.current = true;
            setStartupFailure(null);
            setRestoreStatus("ready");
            preloadWorkspaceRoute(appPathname());
        } catch (error) {
            if (isCancelled()) return;
            // The browser cache deliberately has no credentials. If the
            // canonical file could not be read, never autosave that cache
            // over the existing workspace when the backend comes back.
            modelConfigReady.current = false;
            useUserStore.getState().setHydrated(true);
            const stage = bootstrapLoaded ? "session_hydration" : undefined;
            const recorded = recordWorkspaceStartupFailure(error, stage);
            setStartupFailure(recorded);
            setRestoreStatus("error");
        } finally {
            if (!isCancelled()) setRetrying(false);
        }
    }, []);

    useEffect(() => {
        let cancelled = false;
        void runHydration(false, () => cancelled);
        return () => {
            cancelled = true;
        };
    }, [runHydration]);

    useEffect(() => {
        let ready = false;
        const unsubscribe = useConfigStore.subscribe((state) => {
            if (isApplyingHydratedModelConfig() || !shouldSaveLocalModelConfig({ subscriptionReady: ready, modelConfigReady: modelConfigReady.current, channelCount: state.config.channels.length })) return;
            void commitModelConfig(state.config);
        });
        const flush = () => { void flushModelConfig(); };
        window.addEventListener("pagehide", flush);
        const markReady = () => { ready = true; };
        if (modelConfigReady.current) markReady();
        else window.setTimeout(markReady, 0);
        return () => {
            unsubscribe();
            window.removeEventListener("pagehide", flush);
            void flushModelConfig();
        };
    }, []);

    if (restoreStatus === "error") {
        const activeFailure = startupFailure || bootSnapshot.failure || normalizeWorkspaceStartupFailure(null);
        return (
            <WorkspaceStartupError
                failure={activeFailure}
                retrying={retrying}
                onRetry={() => {
                    if (activeFailure.reason === "workspace_module_unavailable") {
                        window.location.reload();
                        return;
                    }
                    void runHydration(true, () => false);
                }}
            />
        );
    }

    return hydrated && restoreStatus === "ready" ? (
        children
    ) : (
        <FullScreenLoader
            label="正在准备本地工作区"
            detail={bootSnapshot.detail || "加载项目、画布与模型配置"}
        />
    );
}

export async function initializeWorkspaceState<T>({
    loadWorkspace,
    applySession,
    restoreModelConfig,
}: {
    loadWorkspace: () => Promise<T>;
    applySession: (payload: T) => Promise<void>;
    restoreModelConfig: () => Promise<void>;
}) {
    let primaryError: unknown;
    try {
        await applySession(await loadWorkspace());
    } catch (error) {
        primaryError = error;
        throw error;
    } finally {
        // The provider snapshot is an independent, canonical desktop file.
        // Browser persistence may be corrupt or unavailable; that must never
        // prevent configured channels and credentials from being restored.
        if (primaryError !== undefined) {
            await restoreModelConfig().catch(() => undefined);
        } else {
            await restoreModelConfig();
        }
    }
}

export function shouldHydrateCanvasProjects({ embedded, isRetry }: { embedded: boolean; isRetry: boolean }) {
    if (!isRetry) return embedded;
    const health = getCanvasHydrationHealth();
    return health.loading || Boolean(health.error);
}

export function shouldSaveLocalModelConfig({ subscriptionReady, modelConfigReady, channelCount }: { subscriptionReady: boolean; modelConfigReady: boolean; channelCount: number }) {
    return subscriptionReady && modelConfigReady && channelCount > 0;
}
