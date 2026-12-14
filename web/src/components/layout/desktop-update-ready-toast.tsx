import { Button } from "antd";
import { RefreshCw, X } from "lucide-react";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useLocation } from "react-router";

import { AppModal } from "@/components/ui/product/app-modal";
import { useDesktopUpdate } from "@/hooks/use-desktop-update";
import { cn } from "@/lib/utils";
import { isCanvasEditorPath } from "@/lib/workspace-routes";
import {
    formatDesktopVersionLabel,
    getSharedDesktopUpdateController,
    userFacingDesktopUpdateError,
} from "@/services/desktop-update";
import { normalizeAppVersion, useChangelogModalStore } from "@/stores/use-changelog-modal-store";
import { countWorkspaceLiveProjects, useWorkspaceMultiProjectStore } from "@/stores/use-workspace-multi-project-store";
import "./desktop-update-ready-toast.css";

type ActiveTaskConfirmListener = (liveProjectCount: number) => void;
type SaveWarningListener = () => void;

const activeTaskConfirmListeners = new Set<ActiveTaskConfirmListener>();
const saveWarningListeners = new Set<SaveWarningListener>();

export function isDesktopUpdateActionHostMounted(): boolean {
    return activeTaskConfirmListeners.size > 0;
}

export function requestDesktopUpdateSaveWarning(): boolean {
    if (saveWarningListeners.size === 0) return false;
    saveWarningListeners.forEach((listener) => listener());
    return true;
}

export function requestDesktopUpdateRestart(onConfirmInstall?: () => Promise<void> | void) {
    const store = useWorkspaceMultiProjectStore.getState();
    const liveProjects = countWorkspaceLiveProjects({
        sessionsByCanvas: store.sessionsByCanvas,
        activeTasksByCanvas: store.activeTasksByCanvas,
    });
    if (liveProjects > 0 && activeTaskConfirmListeners.size > 0) {
        activeTaskConfirmListeners.forEach((listener) => listener(liveProjects));
        return;
    }
    if (onConfirmInstall) {
        void onConfirmInstall();
        return;
    }
    void getSharedDesktopUpdateController().install();
}

export function DesktopUpdateReadyToastHost() {
    const { pathname } = useLocation();
    const updater = useDesktopUpdate();
    const { state, persistBusy, actionBusy, runtime } = updater;
    const dismissedReadyVersion = useChangelogModalStore((s) => s.dismissedReadyVersion);
    const dismissReadyPrompt = useChangelogModalStore((s) => s.dismissReadyPrompt);
    const openPendingRelease = useChangelogModalStore((s) => s.openPendingRelease);

    const [activeTasksPromptCount, setActiveTasksPromptCount] = useState(0);
    const [saveWarningOpen, setSaveWarningOpen] = useState(false);

    useEffect(() => {
        const listener: ActiveTaskConfirmListener = (count) => {
            setActiveTasksPromptCount(count);
        };
        const saveWarningListener: SaveWarningListener = () => {
            setSaveWarningOpen(true);
        };
        activeTaskConfirmListeners.add(listener);
        saveWarningListeners.add(saveWarningListener);
        return () => {
            activeTaskConfirmListeners.delete(listener);
            saveWarningListeners.delete(saveWarningListener);
        };
    }, []);

    useEffect(() => {
        if (updater.canForceInstall) setSaveWarningOpen(true);
    }, [updater.canForceInstall]);

    const latest = formatDesktopVersionLabel(state.latestVersion);
    const normalizedLatest = normalizeAppVersion(state.latestVersion);
    const isCanvas = isCanvasEditorPath(pathname);
    const busy = persistBusy || actionBusy || state.status === "installing";
    const showToast = runtime === "desktop"
        && state.status === "ready"
        && !persistBusy
        && !actionBusy
        && Boolean(normalizedLatest)
        && dismissedReadyVersion !== normalizedLatest;
    const errorText = state.status === "error" ? userFacingDesktopUpdateError(state.error) : "";

    return (
        <>
            {showToast && typeof document !== "undefined"
                ? createPortal(
                    <aside
                        className={cn("desktop-update-ready-toast", isCanvas && "is-canvas")}
                        role="status"
                        aria-live="polite"
                        data-slot="desktop-update-ready-toast"
                    >
                        <span className="desktop-update-ready-toast-icon" aria-hidden="true">
                            <RefreshCw className="size-4" strokeWidth={1.9} />
                        </span>
                        <div className="desktop-update-ready-toast-copy">
                            <span className="desktop-update-ready-toast-title">
                                {latest ? `BeefTV ${latest} 已就绪` : "新版本已就绪"}
                            </span>
                            <span className="desktop-update-ready-toast-detail">
                                重启应用即可完成更新
                            </span>
                        </div>
                        <div className="desktop-update-ready-toast-actions">
                            <button
                                type="button"
                                className="desktop-update-ready-toast-link"
                                onClick={() => openPendingRelease({ version: latest, notes: state.releaseNotes })}
                            >
                                查看内容
                            </button>
                            <button
                                type="button"
                                className="desktop-update-ready-toast-primary"
                                disabled={busy}
                                onClick={() => requestDesktopUpdateRestart(updater.install)}
                            >
                                立即重启
                            </button>
                        </div>
                        <button
                            type="button"
                            className="desktop-update-ready-toast-close icon-button"
                            aria-label="稍后更新"
                            title="稍后更新"
                            onClick={() => dismissReadyPrompt(latest)}
                        >
                            <X className="size-3.5" strokeWidth={2} aria-hidden="true" />
                        </button>
                    </aside>,
                    document.body,
                )
                : null}

            <AppModal
                open={activeTasksPromptCount > 0}
                title="当前还有进行中的创作任务"
                onCancel={() => setActiveTasksPromptCount(0)}
                width={460}
                footer={[
                    <Button key="wait" onClick={() => setActiveTasksPromptCount(0)}>先等等</Button>,
                    <Button
                        key="restart"
                        type="primary"
                        loading={busy}
                        onClick={() => {
                            setActiveTasksPromptCount(0);
                            void updater.install();
                        }}
                    >
                        仍然重启更新
                    </Button>,
                ]}
            >
                <p>
                    检测到当前有 {activeTasksPromptCount} 个项目正在运行生成任务或助手流程。
                </p>
                <p className="mt-2.5 text-[var(--user-ink-muted)]">
                    现在重启会中断本机等待（云端已提交任务不受影响），建议等任务完成后再重启。
                </p>
            </AppModal>

            <AppModal
                open={saveWarningOpen && updater.canForceInstall}
                title="保存未完成，是否仍然更新？"
                onCancel={() => setSaveWarningOpen(false)}
                width={480}
                footer={[
                    <Button key="cancel" onClick={() => setSaveWarningOpen(false)}>返回处理</Button>,
                    <Button key="retry" type="primary" onClick={() => { setSaveWarningOpen(false); void updater.install(); }}>重试保存</Button>,
                    <Button key="force" danger onClick={() => { setSaveWarningOpen(false); void updater.forceInstall(); }}>仍然更新</Button>,
                ]}
            >
                <p>{errorText}</p>
                <p className="mt-3">更新会关闭并重启应用，尚未保存的修改可能丢失。</p>
                <p className="mt-3">你可以先返回处理，或重试保存。</p>
            </AppModal>
        </>
    );
}
