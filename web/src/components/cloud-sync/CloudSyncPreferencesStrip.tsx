import { App, Button } from "antd";
import { CloudDownload, CloudUpload, SlidersHorizontal } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { formatSyncTime, stateBadgeStyle } from "./CloudSyncCanvasList";
import {
    cloudSyncStateMeta,
    getCloudSyncPreferencesStatus,
    pullCloudSyncPreferences,
    pushCloudSyncPreferences,
    type CloudSyncPreferencesStatus,
} from "@/services/api/cloud-sync";
import { useWorkspaceSettingsStore } from "@/stores/use-workspace-settings-store";

// 用途：云同步弹窗内的个人安全偏好与助手指令同步条（仅外观、画布交互、AGENTS.md 与快捷指令；绝不上传密钥/代理/本地路径）。

type CloudSyncPreferencesStripProps = {
    visible: boolean;
    disabled?: boolean;
    refreshKey?: number;
    initialStatus?: CloudSyncPreferencesStatus | null;
};

export function CloudSyncPreferencesStrip({
    visible,
    disabled = false,
    refreshKey = 0,
    initialStatus = null,
}: CloudSyncPreferencesStripProps) {
    const { message } = App.useApp();
    const [prefs, setPrefs] = useState<CloudSyncPreferencesStatus | null>(initialStatus);
    const [loading, setLoading] = useState(false);
    const [busyAction, setBusyAction] = useState<"push" | "pull" | null>(null);
    const [errorText, setErrorText] = useState("");

    const mountedRef = useRef(true);
    const abortRef = useRef<AbortController | null>(null);
    const seqRef = useRef(0);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            abortRef.current?.abort();
            abortRef.current = null;
        };
    }, []);

    const refreshStatus = useCallback(async () => {
        abortRef.current?.abort();
        const controller = new AbortController();
        abortRef.current = controller;
        const seq = ++seqRef.current;
        setLoading(true);
        setErrorText("");
        try {
            const st = await getCloudSyncPreferencesStatus(controller.signal);
            if (controller.signal.aborted || !mountedRef.current || seq !== seqRef.current) return;
            setPrefs(st);
        } catch (err) {
            if (controller.signal.aborted || !mountedRef.current || seq !== seqRef.current) return;
            setErrorText(err instanceof Error ? err.message : "读取偏好同步状态失败");
        } finally {
            if (abortRef.current === controller) abortRef.current = null;
            if (mountedRef.current && seq === seqRef.current) setLoading(false);
        }
    }, []);

    useEffect(() => {
        if (!visible) {
            abortRef.current?.abort();
            abortRef.current = null;
            return;
        }
        if (initialStatus) {
            setPrefs(initialStatus);
            return;
        }
        void refreshStatus();
    }, [visible, initialStatus, refreshKey, refreshStatus]);

    if (!visible) return null;

    const handlePush = async () => {
        if (busyAction || disabled) return;
        setBusyAction("push");
        setErrorText("");
        try {
            const next = await pushCloudSyncPreferences(true);
            if (!mountedRef.current) return;
            setPrefs(next);
            message.success(`个人偏好与助手指令已上传到云端 v${next.cloudRevision}`);
        } catch (err) {
            if (!mountedRef.current) return;
            const msg = err instanceof Error ? err.message : "上传偏好设置失败，请重试";
            setErrorText(msg);
            message.error(msg);
        } finally {
            if (mountedRef.current) setBusyAction(null);
        }
    };

    const handlePull = async () => {
        if (busyAction || disabled || !prefs?.cloudExists) return;
        setBusyAction("pull");
        setErrorText("");
        try {
            const next = await pullCloudSyncPreferences();
            if (!mountedRef.current) return;
            setPrefs(next);
            // Force immediate store hydration so pulled appearance/interaction settings apply
            // right away even when SSE is unavailable (e.g. same-origin-fallback mode).
            void useWorkspaceSettingsStore.getState().hydrateFromBackend();
            message.success("已拉取云端偏好与助手指令，外观与画布交互已实时生效");
        } catch (err) {
            if (!mountedRef.current) return;
            const msg = err instanceof Error ? err.message : "拉取云端偏好失败，请重试";
            setErrorText(msg);
            message.error(msg);
        } finally {
            if (mountedRef.current) setBusyAction(null);
        }
    };

    const badge = prefs ? cloudSyncStateMeta(prefs.syncState) : null;
    const isBusy = Boolean(busyAction) || disabled;

    return (
        <section
            data-testid="cloud-sync-preferences-strip"
            className="rounded-lg border px-3.5 py-2.5"
            style={{
                background: "var(--user-surface)",
                borderColor: "var(--user-border)",
            }}
        >
            <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                        <SlidersHorizontal className="size-3.5 shrink-0" style={{ color: "var(--user-ink-muted)" }} aria-hidden="true" />
                        <span className="text-xs font-semibold" style={{ color: "var(--user-ink)" }}>
                            个人偏好与助手指令
                        </span>
                        {badge ? (
                            <span
                                className="inline-flex items-center rounded px-1.5 py-0.5 text-xs font-medium"
                                style={stateBadgeStyle(badge.tone)}
                            >
                                {badge.label}
                            </span>
                        ) : null}
                    </div>
                    <p className="mt-1 text-xs" style={{ color: "var(--user-ink-muted)" }}>
                        仅同步外观、画布交互、AGENTS.md 与快捷指令（
                        {prefs ? `${prefs.hasInstructions ? "含 AGENTS.md · " : ""}${prefs.promptCount} 条指令，` : ""}
                        请勿在文档中写密钥）；软件密钥、代理与本地路径仅留本机。画布同步会自动附带你的私人助手会话。
                    </p>
                    {prefs?.cloudExists ? (
                        <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs tabular-nums" style={{ color: "var(--user-ink-muted)" }}>
                            <span>云端 v{prefs.cloudRevision}</span>
                            {prefs.lastDeviceName ? <span>最近设备 {prefs.lastDeviceName}</span> : null}
                            {prefs.cloudUpdatedAt ? <span>更新于 {formatSyncTime(prefs.cloudUpdatedAt)}</span> : null}
                        </div>
                    ) : null}
                    {errorText ? (
                        <p className="mt-1 text-xs" role="alert" style={{ color: "var(--status-warning)" }}>
                            {errorText}
                        </p>
                    ) : null}
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                        size="small"
                        icon={<CloudUpload className="size-3.5" aria-hidden="true" />}
                        loading={busyAction === "push"}
                        disabled={isBusy || loading}
                        onClick={() => void handlePush()}
                    >
                        上传偏好
                    </Button>
                    <Button
                        size="small"
                        icon={<CloudDownload className="size-3.5" aria-hidden="true" />}
                        loading={busyAction === "pull"}
                        disabled={isBusy || loading || !prefs?.cloudExists}
                        onClick={() => void handlePull()}
                    >
                        拉取偏好
                    </Button>
                </div>
            </div>
        </section>
    );
}
