import { Button, Spin } from "antd";
import { AlertTriangle, CheckCircle2, Trash2 } from "lucide-react";

import { formatCloudSyncBytes, type CloudSyncStatus } from "@/services/api/cloud-sync";

export function formatTrashRetention(hours?: number): string {
    const h = typeof hours === "number" && Number.isFinite(hours) && hours > 0 ? Math.round(hours) : 24;
    if (h % 24 === 0) return `${h / 24} 天`;
    return `${h} 小时`;
}

type CloudSyncQuotaCardProps = {
    loading: boolean;
    status: CloudSyncStatus | null;
    busyKey: string | null;
    confirmPurgeTrash: boolean;
    onRequestPurgeTrash: () => void;
    onCancelPurgeTrash: () => void;
    onConfirmPurgeTrash: () => void;
};

export function CloudSyncQuotaCard({
    loading,
    status,
    busyKey,
    confirmPurgeTrash,
    onRequestPurgeTrash,
    onCancelPurgeTrash,
    onConfirmPurgeTrash,
}: CloudSyncQuotaCardProps) {
    const quotaBytes = status?.quota_bytes ?? 0;
    const usedBytes = status?.used_bytes ?? 0;
    const usagePercent = quotaBytes > 0 ? Math.min(100, Math.round((usedBytes / quotaBytes) * 100)) : 0;
    const trashCount = status?.trash_canvas_count ?? 0;
    const retentionText = formatTrashRetention(status?.trash_retention_hours);
    const purgingTrash = busyKey === "purge-trash";

    return (
        <section
            className="rounded-lg border p-3.5"
            style={{
                background: "var(--user-surface-muted)",
                borderColor: "var(--user-border)",
            }}
        >
            {loading && !status ? (
                <div className="flex items-center gap-2 text-sm" style={{ color: "var(--user-ink-muted)" }}>
                    <Spin size="small" />
                    <span>正在获取云同步状态…</span>
                </div>
            ) : status && !status.connected ? (
                <div className="flex items-start gap-2.5">
                    <AlertTriangle className="mt-0.5 size-4 shrink-0" style={{ color: "var(--status-warning)" }} aria-hidden="true" />
                    <div className="min-w-0 flex-1 text-sm">
                        <div className="font-medium" style={{ color: "var(--user-ink)" }}>尚未连接 BeefTV 账号</div>
                        <p className="mt-0.5 text-xs" style={{ color: "var(--user-ink-muted)" }}>
                            请先在「设置」中登录并连接 BeefTV 账号，之后即可跨设备同步画布与原始素材。
                        </p>
                    </div>
                </div>
            ) : status && !status.enabled ? (
                <div className="flex items-start gap-2.5">
                    <AlertTriangle className="mt-0.5 size-4 shrink-0" style={{ color: "var(--status-warning)" }} aria-hidden="true" />
                    <div className="min-w-0 flex-1 text-sm">
                        <div className="font-medium" style={{ color: "var(--user-ink)" }}>云同步暂未对当前账号开放</div>
                        <p className="mt-0.5 text-xs" style={{ color: "var(--user-ink-muted)" }}>
                            画布云同步当前正在内测阶段，你的创作数据照常安全保存在本机。
                        </p>
                    </div>
                </div>
            ) : status ? (
                <div className="flex flex-col gap-2">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs" style={{ color: "var(--user-ink-muted)" }}>
                        <span className="inline-flex flex-wrap items-center gap-1.5 font-medium" style={{ color: "var(--user-ink)" }}>
                            <CheckCircle2 className="size-3.5 shrink-0" style={{ color: "var(--status-success)" }} aria-hidden="true" />
                            <span>{status.username || "已连接账号"}</span>
                            {status.device_name ? <span style={{ color: "var(--user-ink-muted)" }}>· {status.device_name}</span> : null}
                            <span
                                className="inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-normal"
                                style={{
                                    color: "var(--user-ink-muted)",
                                    background: "var(--user-surface)",
                                    border: "1px solid var(--user-border)",
                                }}
                            >
                                个人多设备同步
                            </span>
                        </span>
                        <span className="tabular-nums">
                            {quotaBytes > 0
                                ? `已用 ${formatCloudSyncBytes(usedBytes)} / ${formatCloudSyncBytes(quotaBytes)}（云端 ${status.canvas_count} 个画布）`
                                : `已用 ${formatCloudSyncBytes(usedBytes)}（云端 ${status.canvas_count} 个画布）`}
                        </span>
                    </div>
                    {quotaBytes > 0 ? (
                        <div
                            className="h-1.5 w-full overflow-hidden rounded-full"
                            style={{ background: "var(--user-border)" }}
                            role="progressbar"
                            aria-valuenow={usagePercent}
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-label="云端存储已用比例"
                        >
                            <div
                                className="h-full rounded-full transition-opacity"
                                style={{
                                    width: `${usagePercent}%`,
                                    background: "var(--user-action-bg, var(--user-ink))",
                                }}
                            />
                        </div>
                    ) : null}
                    {trashCount > 0 ? (
                        <div
                            data-testid="cloud-sync-trash-strip"
                            className="mt-1 flex flex-wrap items-center justify-between gap-2 border-t pt-2 text-xs"
                            style={{ borderColor: "var(--user-border)", color: "var(--user-ink-muted)" }}
                        >
                            <span className="inline-flex items-center gap-1.5">
                                <Trash2 className="size-3.5 shrink-0" aria-hidden="true" />
                                <span>
                                    回收站有 {trashCount} 个已移除画布（保留 {retentionText} 后自动清理释放空间）
                                </span>
                            </span>
                            <div className="flex items-center gap-1.5">
                                {confirmPurgeTrash ? (
                                    <>
                                        <Button
                                            size="small"
                                            danger
                                            loading={purgingTrash}
                                            disabled={Boolean(busyKey) && !purgingTrash}
                                            onClick={onConfirmPurgeTrash}
                                        >
                                            确认清理
                                        </Button>
                                        <Button size="small" disabled={purgingTrash} onClick={onCancelPurgeTrash}>
                                            取消
                                        </Button>
                                    </>
                                ) : (
                                    <Button
                                        size="small"
                                        type="text"
                                        disabled={Boolean(busyKey)}
                                        onClick={onRequestPurgeTrash}
                                    >
                                        立即清理释放空间
                                    </Button>
                                )}
                            </div>
                        </div>
                    ) : null}
                </div>
            ) : null}
        </section>
    );
}
