import { useEffect, useState } from "react";
import { Button, Popover } from "antd";
import { useReducedMotion } from "motion/react";
import { LoaderCircle, RefreshCw, RotateCcw } from "lucide-react";

import { AppModal } from "@/components/ui/product/app-modal";
import {
    isDesktopUpdateActionHostMounted,
    requestDesktopUpdateRestart,
    requestDesktopUpdateSaveWarning,
} from "@/components/layout/desktop-update-ready-toast";
import { cn } from "@/lib/utils";
import {
    desktopUpdateDetailLabel,
    desktopUpdateProgressLabel,
    desktopUpdateProgressPercent,
    formatDesktopVersionLabel,
    hasResumableDesktopUpdate,
    userFacingDesktopUpdateError,
    type DesktopUpdateState,
} from "@/services/desktop-update";
import { useDesktopUpdate } from "@/hooks/use-desktop-update";
import DiagnosticsPanel from "@/pages/settings/diagnostics-panel";

import { WorkspaceSidebarTooltip } from "./workspace-sidebar-tooltip";
import "./workspace-sidebar-update.css";

type UpdateStatusLine = { title: string; detail: string; percent: number | null; tone: "active" | "paused" };

function statusLine(state: DesktopUpdateState, persistBusy: boolean, latest: string, percent: number | null): UpdateStatusLine | null {
    if (persistBusy) return { title: "正在保存工作区", detail: "保存完成后开始安装", percent: null, tone: "active" };
    switch (state.status) {
        case "downloading":
            return {
                title: state.totalBytes > 0 && state.downloadedBytes >= state.totalBytes ? "正在校验更新包" : latest ? `正在下载 ${latest}` : "正在下载更新",
                detail: desktopUpdateDetailLabel(state),
                percent: state.downloadedBytes > 0 ? percent : null,
                tone: "active",
            };
        case "installing": {
            const title = state.installPrepared || state.phase === "restarting"
                ? "正在重启应用"
                : state.phase === "verifying"
                    ? "正在校验更新包"
                    : state.phase === "extracting"
                        ? "正在解压更新"
                        : "正在准备安装";
            return {
                title,
                detail: desktopUpdateDetailLabel(state),
                percent: state.phase === "extracting" && state.totalFiles
                    ? Math.min(100, Math.floor((state.completedFiles ?? 0) / state.totalFiles * 100))
                    : null,
                tone: "active",
            };
        }
        case "error":
            return hasResumableDesktopUpdate(state)
                ? { title: latest ? `继续下载 ${latest}` : "继续下载", detail: desktopUpdateDetailLabel(state), percent, tone: "paused" }
                : { title: latest ? `重试更新 ${latest}` : "重试更新", detail: desktopUpdateDetailLabel(state), percent: null, tone: "paused" };
        default:
            return null;
    }
}

/**
 * 侧栏底部临时更新槽位：
 * - 空闲或后台静默下载时不渲染任何常驻按钮，让侧栏左下角保持克制；
 * - 下载校验完成（ready）时渲染单行「重启更新」胶囊；
 * - 手动下载、安装中或安装失败时展示紧凑状态条与排查入口。
 */
export function WorkspaceSidebarUpdate({ collapsed }: { collapsed: boolean }) {
    const reducedMotion = useReducedMotion();
    const updater = useDesktopUpdate();
    const { state, persistBusy, actionBusy, runtime, backgroundDownload } = updater;
    const [saveWarningOpen, setSaveWarningOpen] = useState(false);
    const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);

    useEffect(() => {
        if (updater.canForceInstall && !isDesktopUpdateActionHostMounted()) {
            setSaveWarningOpen(true);
        }
    }, [updater.canForceInstall]);

    const latest = formatDesktopVersionLabel(state.latestVersion);
    const isDesktop = runtime === "desktop";
    const isReady = isDesktop && state.status === "ready" && !persistBusy && !actionBusy;
    const isSilentBackgroundDownload = state.status === "downloading" && backgroundDownload;
    const isExplicitProgress = isDesktop && (
        persistBusy
        || state.status === "installing"
        || (state.status === "downloading" && !isSilentBackgroundDownload)
    );
    const isExplicitError = isDesktop && state.status === "error" && (
        Boolean(state.latestVersion && formatDesktopVersionLabel(state.latestVersion) !== formatDesktopVersionLabel(state.currentVersion))
        || updater.canForceInstall
    );

    const busy = persistBusy || actionBusy || state.status === "downloading" || state.status === "installing";
    const elapsed = usePhaseElapsed(isExplicitProgress && busy, persistBusy ? "saving" : `${state.status}:${state.phase ?? ""}`);

    if (!isReady && !isExplicitProgress && !isExplicitError) {
        return null;
    }

    const percent = desktopUpdateProgressPercent(state);
    const errorText = state.status === "error" ? userFacingDesktopUpdateError(state.error) : "";
    const line = isReady ? null : statusLine(state, persistBusy, latest, percent);
    const slow = elapsed >= 30 && (persistBusy || state.status === "installing" || state.phase === "verifying");
    const showBar = !persistBusy && ((state.status === "downloading" && state.phase !== "verifying") || (state.status === "installing" && state.phase === "extracting") || (line?.tone === "paused" && line.percent !== null));
    const barPercent = state.phase === "extracting" ? line?.percent ?? null : percent;

    const handleRestartClick = () => {
        if (updater.canForceInstall) {
            if (!requestDesktopUpdateSaveWarning()) setSaveWarningOpen(true);
            return;
        }
        requestDesktopUpdateRestart(updater.install);
    };

    const handleRetryClick = () => {
        if (updater.canForceInstall) {
            if (!requestDesktopUpdateSaveWarning()) setSaveWarningOpen(true);
            return;
        }
        void updater.downloadAndInstall();
    };

    if (isReady) {
        const readyLabel = latest ? `重启更新 ${latest}` : "重启以更新";
        const readyTooltip = latest ? `新版本 ${latest} 已下载就绪，点击重启更新` : "新版本已下载就绪，点击重启更新";
        const capsule = (
            <button
                type="button"
                className={cn("app-workspace-update-ready-capsule", collapsed && "is-collapsed icon-button")}
                aria-label={readyTooltip}
                onClick={handleRestartClick}
                data-desktop-update-status={state.status}
                data-desktop-update-runtime={runtime}
            >
                <RefreshCw className="size-3.5 shrink-0" strokeWidth={2} aria-hidden="true" />
                {!collapsed ? <span className="truncate">{readyLabel}</span> : null}
            </button>
        );
        return (
            <div className="app-workspace-sidebar-update-slot">
                {collapsed ? <WorkspaceSidebarTooltip title={readyTooltip}>{capsule}</WorkspaceSidebarTooltip> : capsule}
            </div>
        );
    }

    const statusContent = line ? (
        <div className={cn("app-workspace-update-status", line.tone === "paused" && "is-paused")} role="status" aria-live="polite">
            <div className="app-workspace-update-status-head">
                <span className="app-workspace-update-status-title">
                    {busy ? <LoaderCircle className="size-3.5 shrink-0 animate-spin" strokeWidth={1.9} aria-hidden="true" /> : null}
                    <span className="app-workspace-update-status-name">{line.title}</span>
                </span>
                {state.status === "error" ? (
                    <button
                        type="button"
                        className="app-workspace-update-retry-btn icon-button"
                        aria-label={line.title}
                        onClick={handleRetryClick}
                    >
                        <RotateCcw className="size-3.5" strokeWidth={1.9} aria-hidden="true" />
                    </button>
                ) : null}
            </div>
            <span className="app-workspace-update-status-detail">{line.detail}</span>
            {state.status === "error" ? (
                <button
                    type="button"
                    className="app-workspace-update-diagnostics"
                    onClick={() => setDiagnosticsOpen(true)}
                >
                    更新失败排查
                </button>
            ) : null}
            {slow ? (
                <span className="app-workspace-update-status-detail">
                    {persistBusy ? "仍在等待保存完成" : "耗时较长，请保持应用开启"}
                </span>
            ) : null}
            {showBar ? <UpdateProgressBar state={state} percent={barPercent} reducedMotion={Boolean(reducedMotion)} paused={state.status === "error"} /> : null}
        </div>
    ) : null;

    return (
        <div className="app-workspace-sidebar-update-slot" data-desktop-update-status={state.status} data-desktop-update-runtime={runtime}>
            {collapsed ? (
                <Popover
                    open={Boolean(line)}
                    content={statusContent}
                    placement="rightBottom"
                    arrow={false}
                    rootClassName="app-workspace-update-popover"
                >
                    <button
                        type="button"
                        className={cn("app-workspace-update-ready-capsule is-collapsed icon-button", state.status === "error" && "is-error")}
                        disabled={busy}
                        aria-label={line?.title || "正在更新"}
                        onClick={state.status === "error" ? handleRetryClick : undefined}
                    >
                        {busy
                            ? <LoaderCircle className="size-4 animate-spin" strokeWidth={1.9} aria-hidden="true" />
                            : <RotateCcw className="size-4" strokeWidth={1.9} aria-hidden="true" />}
                    </button>
                </Popover>
            ) : statusContent}
            <DiagnosticsPanel open={diagnosticsOpen} onClose={() => setDiagnosticsOpen(false)} />
            {!isDesktopUpdateActionHostMounted() ? (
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
            ) : null}
        </div>
    );
}

function UpdateProgressBar({ state, percent, reducedMotion, paused }: { state: DesktopUpdateState; percent: number | null; reducedMotion: boolean; paused: boolean }) {
    return (
        <span
            className={cn("app-workspace-update-progress-bar", paused && "is-paused")}
            role="progressbar"
            aria-label={state.phase === "extracting" ? "更新解压进度" : "更新下载进度"}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent ?? undefined}
            aria-valuetext={state.phase === "extracting" ? desktopUpdateDetailLabel(state) : desktopUpdateProgressLabel(state)}
        >
            <span style={{ width: `${percent ?? (reducedMotion ? 100 : 32)}%` }} />
        </span>
    );
}

function usePhaseElapsed(active: boolean, phase: string) {
    const [elapsed, setElapsed] = useState(0);
    useEffect(() => {
        setElapsed(0);
        if (!active) return;
        const started = Date.now();
        const timer = window.setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 1000);
        return () => window.clearInterval(timer);
    }, [active, phase]);
    return elapsed;
}
