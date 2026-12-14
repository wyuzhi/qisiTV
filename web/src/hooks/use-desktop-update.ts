import { useEffect, useState } from "react";

import { subscribeWorkspaceResume } from "@/lib/workspace-resume";
import {
    configureSharedDesktopUpdateAutoDownload,
    DESKTOP_UPDATE_CHECK_INTERVAL_MS,
    DESKTOP_UPDATE_RESUME_COOLDOWN_MS,
    getSharedDesktopUpdateController,
    type DesktopUpdateController,
    type DesktopUpdateSnapshot,
} from "@/services/desktop-update";
import { useWorkspaceSettingsStore } from "@/stores/use-workspace-settings-store";

configureSharedDesktopUpdateAutoDownload(
    () => useWorkspaceSettingsStore.getState().preferences.autoDownloadUpdates !== false,
);

export function useDesktopUpdateBootstrap(controller: DesktopUpdateController = getSharedDesktopUpdateController()) {
    const autoDownloadUpdates = useWorkspaceSettingsStore(
        (state) => state.preferences.autoDownloadUpdates !== false,
    );

    useEffect(() => {
        let lastCheckedAt = Date.now();
        void controller.start();
        const id = window.setInterval(() => {
            lastCheckedAt = Date.now();
            void controller.check();
        }, DESKTOP_UPDATE_CHECK_INTERVAL_MS);
        const unsubscribeResume = subscribeWorkspaceResume(() => {
            if (document.hidden || Date.now() - lastCheckedAt < DESKTOP_UPDATE_RESUME_COOLDOWN_MS) return;
            lastCheckedAt = Date.now();
            void controller.check();
        });
        const offTrayCheck = window.runtime?.EventsOn?.("desktop:tray-check-update", () => {
            lastCheckedAt = Date.now();
            void controller.check();
        });
        const offTrayInstall = window.runtime?.EventsOn?.("desktop:tray-install-update", () => {
            void controller.install();
        });
        return () => {
            window.clearInterval(id);
            unsubscribeResume();
            offTrayCheck?.();
            offTrayInstall?.();
        };
    }, [controller]);

    useEffect(() => {
        if (autoDownloadUpdates) {
            controller.syncAutoDownload();
        }
    }, [autoDownloadUpdates, controller]);
}

export function useDesktopUpdate(controller: DesktopUpdateController = getSharedDesktopUpdateController()) {
    const [snapshot, setSnapshot] = useState<DesktopUpdateSnapshot>(() => controller.getSnapshot());

    useEffect(() => {
        const unsubscribe = controller.subscribe(setSnapshot);
        void controller.start();
        return unsubscribe;
    }, [controller]);

    return {
        snapshot,
        state: snapshot.state,
        persistBusy: snapshot.persistBusy,
        actionBusy: snapshot.actionBusy,
        canForceInstall: snapshot.canForceInstall,
        backgroundDownload: snapshot.backgroundDownload,
        backgroundDownloadError: snapshot.backgroundDownloadError,
        runtime: snapshot.runtime,
        check: controller.check,
        download: controller.download,
        install: controller.install,
        forceInstall: controller.forceInstall,
        downloadAndInstall: controller.downloadAndInstall,
        syncAutoDownload: controller.syncAutoDownload,
        retry: controller.retry,
    };
}
