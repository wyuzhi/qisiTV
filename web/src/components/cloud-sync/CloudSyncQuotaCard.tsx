import { Button, Spin } from "antd";
import { AlertTriangle, CheckCircle2, ExternalLink, Trash2, Users } from "lucide-react";

import {
    formatCloudSyncBytes,
    resolveCloudSyncSpaceBadge,
    shouldShowCloudSyncSpaceSwitcher,
    type CloudSyncStatus,
} from "@/services/api/cloud-sync";

export const BEEFTV_MEMBERSHIP_URL = "https://beeftv.cn/console/membership?tab=plans";

export type CloudSyncMembershipFooter = {
    tone: "warning" | "muted";
    hint: string;
    actionLabel: string;
};

export function resolveCloudSyncMembershipFooter(
    status: Pick<CloudSyncStatus, "space_type" | "plan_code" | "can_write"> | null | undefined,
): CloudSyncMembershipFooter {
    const canWrite = status?.can_write !== false;
    if (!canWrite) {
        return {
            tone: "warning",
            hint: "当前空间会员已到期，支持拉取已有备份；续费独立支付，与算力余额分开。",
            actionLabel: "前往续费",
        };
    }
    const isTeamSpace = status?.space_type === "team";
    if (isTeamSpace) {
        return {
            tone: "muted",
            hint: "团队空间由团队管理员统一续费与扩容（会员独立支付，与算力余额分开）",
            actionLabel: "续费 / 管理会员",
        };
    }
    const normalizedPlanCode = (status?.plan_code || "").trim().toLowerCase();
    if (!normalizedPlanCode || normalizedPlanCode === "free") {
        return {
            tone: "muted",
            hint: "升级 Pro 个人版或 Studio 团队版享更大空间（会员独立支付，与算力余额分开）",
            actionLabel: "升级云空间",
        };
    }
    return {
        tone: "muted",
        hint: "会员独立支付，与算力余额分开",
        actionLabel: "续费 / 管理会员",
    };
}

function openMembershipPage(event: React.MouseEvent<HTMLAnchorElement>) {
    if (!window.runtime?.BrowserOpenURL) return;
    event.preventDefault();
    window.runtime.BrowserOpenURL(event.currentTarget.href);
}

export function formatTrashRetention(hours?: number): string {
    const h = typeof hours === "number" && Number.isFinite(hours) && hours > 0 ? Math.round(hours) : 24;
    if (h % 24 === 0) return `${h / 24} 天`;
    return `${h} 小时`;
}

type CloudSyncQuotaCardProps = {
    loading: boolean;
    spaceReady?: boolean;
    status: CloudSyncStatus | null;
    selectedTeamId: string;
    onSelectTeamId: (teamId: string) => void;
    busyKey: string | null;
    confirmPurgeTrash: boolean;
    onRequestPurgeTrash: () => void;
    onCancelPurgeTrash: () => void;
    onConfirmPurgeTrash: () => void;
    onOpenMembership?: () => void;
};

export function CloudSyncQuotaCard({
    loading,
    spaceReady = true,
    status,
    selectedTeamId,
    onSelectTeamId,
    busyKey,
    confirmPurgeTrash,
    onRequestPurgeTrash,
    onCancelPurgeTrash,
    onConfirmPurgeTrash,
    onOpenMembership,
}: CloudSyncQuotaCardProps) {
    const quotaBytes = status?.quota_bytes ?? 0;
    const usedBytes = status?.used_bytes ?? 0;
    const usagePercent = quotaBytes > 0 ? Math.min(100, Math.round((usedBytes / quotaBytes) * 100)) : 0;
    const dlLimitBytes = status?.monthly_download_limit_bytes ?? 0;
    const dlUsedBytes = status?.monthly_download_used_bytes ?? 0;
    const dlPercent = dlLimitBytes > 0 ? Math.min(100, Math.round((dlUsedBytes / dlLimitBytes) * 100)) : 0;
    const memberLimitBytes = status?.member_storage_limit_bytes ?? 0;
    const memberUsedBytes = status?.member_storage_used_bytes ?? 0;
    const isTeamSpace = status?.space_type === "team";
    const canWrite = status?.can_write !== false;
    const canPurgeTrash = status?.can_purge_trash !== false;
    const membershipFooter = resolveCloudSyncMembershipFooter(status);
    const showSwitcher = shouldShowCloudSyncSpaceSwitcher(status);
    const trashCount = status?.trash_canvas_count ?? 0;
    const retentionText = formatTrashRetention(status?.trash_retention_hours);
    const purgingTrash = busyKey === "purge-trash";
    const badgeLabel = resolveCloudSyncSpaceBadge(status);

    return (
        <div className="flex flex-col gap-2.5">
            {showSwitcher && status?.spaces ? (
                <div
                    role="tablist"
                    aria-label="选择云同步空间"
                    data-testid="cloud-sync-space-switcher"
                    className="flex items-center gap-1 overflow-x-auto rounded-lg p-1"
                    style={{
                        background: "var(--user-surface-muted)",
                        border: "1px solid var(--user-border)",
                    }}
                >
                    {status.spaces.map((space) => {
                        const targetId = space.team_id || "";
                        const active = targetId === selectedTeamId;
                        const spaceLabel = space.name || (space.space_type === "team" ? "团队空间" : "个人空间");
                        return (
                            <button
                                key={targetId || "personal"}
                                type="button"
                                role="tab"
                                aria-selected={active}
                                disabled={Boolean(busyKey)}
                                onClick={() => {
                                    if (!active) onSelectTeamId(targetId);
                                }}
                                className="inline-flex shrink-0 items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors"
                                style={{
                                    background: active ? "var(--user-surface)" : "transparent",
                                    color: active ? "var(--user-ink)" : "var(--user-ink-muted)",
                                    border: active ? "1px solid var(--user-border)" : "1px solid transparent",
                                    cursor: busyKey ? "not-allowed" : "pointer",
                                }}
                            >
                                {space.space_type === "team" ? (
                                    <Users className="size-3.5 shrink-0" aria-hidden="true" />
                                ) : null}
                                <span className="max-w-[180px] truncate" title={spaceLabel}>
                                    {spaceLabel}
                                </span>
                            </button>
                        );
                    })}
                </div>
            ) : null}

            <section
                className="rounded-lg border p-3.5"
                style={{
                    background: "var(--user-surface-muted)",
                    borderColor: "var(--user-border)",
                }}
            >
                {loading && (!status || !spaceReady) ? (
                    <div className="flex items-center gap-2 text-sm" style={{ color: "var(--user-ink-muted)" }}>
                        <Spin size="small" />
                        <span>{status ? "正在切换空间…" : "正在获取云同步状态…"}</span>
                    </div>
                ) : !spaceReady ? (
                    <div className="text-xs" style={{ color: "var(--user-ink-muted)" }}>
                        当前空间状态加载未完成，请点击上方「重试」或「刷新」。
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
                                {canWrite ? (
                                    <CheckCircle2 className="size-3.5 shrink-0" style={{ color: "var(--status-success)" }} aria-hidden="true" />
                                ) : (
                                    <AlertTriangle className="size-3.5 shrink-0" style={{ color: "var(--status-warning)" }} aria-hidden="true" />
                                )}
                                <span>
                                    {isTeamSpace
                                        ? (status.space_name || "团队空间")
                                        : (status.username || "已连接账号")}
                                </span>
                                {status.device_name ? <span style={{ color: "var(--user-ink-muted)" }}>· {status.device_name}</span> : null}
                                <span
                                    className="inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-normal"
                                    style={{
                                        color: "var(--user-ink-muted)",
                                        background: "var(--user-surface)",
                                        border: "1px solid var(--user-border)",
                                    }}
                                >
                                    {badgeLabel}
                                </span>
                                {!canWrite ? (
                                    <span
                                        className="inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-medium"
                                        style={{
                                            color: "var(--status-warning)",
                                            background: "var(--user-surface)",
                                            border: "1px solid var(--user-border)",
                                        }}
                                    >
                                        已到期 · 仅可拉取
                                    </span>
                                ) : null}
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
                                        background: usagePercent >= 90
                                            ? "var(--status-warning)"
                                            : "var(--user-ink)",
                                    }}
                                />
                            </div>
                        ) : null}

                        {isTeamSpace && memberLimitBytes > 0 ? (
                            <div className="flex items-center justify-between text-xs tabular-nums" style={{ color: "var(--user-ink-muted)" }}>
                                <span>你在当前团队的个人存储上限</span>
                                <span>已用 {formatCloudSyncBytes(memberUsedBytes)} / {formatCloudSyncBytes(memberLimitBytes)}</span>
                            </div>
                        ) : null}

                        {dlLimitBytes > 0 ? (
                            <div
                                data-testid="cloud-sync-download-meter"
                                className="flex flex-col gap-1 pt-0.5"
                            >
                                <div className="flex items-center justify-between text-xs tabular-nums" style={{ color: "var(--user-ink-muted)" }}>
                                    <span>{isTeamSpace ? "团队本月下载流量" : "本月下载流量"}</span>
                                    <span style={{ color: dlPercent >= 90 ? "var(--status-warning)" : "var(--user-ink-muted)" }}>
                                        已用 {formatCloudSyncBytes(dlUsedBytes)} / {formatCloudSyncBytes(dlLimitBytes)}
                                    </span>
                                </div>
                                <div
                                    className="h-1 w-full overflow-hidden rounded-full"
                                    style={{ background: "var(--user-border)" }}
                                    role="progressbar"
                                    aria-valuenow={dlPercent}
                                    aria-valuemin={0}
                                    aria-valuemax={100}
                                    aria-label="本月云端下载流量已用比例"
                                >
                                    <div
                                        className="h-full rounded-full transition-opacity"
                                        style={{
                                            width: `${dlPercent}%`,
                                            background: dlPercent >= 90
                                                ? "var(--status-warning)"
                                                : "var(--user-ink-muted)",
                                        }}
                                    />
                                </div>
                            </div>
                        ) : null}

                        <div className="mt-0.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                            <span
                                style={{
                                    color: membershipFooter.tone === "warning"
                                        ? "var(--status-warning)"
                                        : "var(--user-ink-muted)",
                                }}
                            >
                                {membershipFooter.hint}
                            </span>
                            {onOpenMembership ? (
                                <button
                                    type="button"
                                    onClick={onOpenMembership}
                                    data-testid="cloud-sync-upgrade-link"
                                    className={
                                        membershipFooter.tone === "warning"
                                            ? "inline-flex shrink-0 items-center gap-1 font-medium underline underline-offset-2"
                                            : "inline-flex shrink-0 items-center gap-1 font-medium hover:underline underline-offset-2"
                                    }
                                    style={{ color: "var(--user-ink)" }}
                                >
                                    <span>{membershipFooter.actionLabel}</span>
                                </button>
                            ) : (
                                <a
                                    href={BEEFTV_MEMBERSHIP_URL}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    onClick={openMembershipPage}
                                    data-testid="cloud-sync-upgrade-link"
                                    className={
                                        membershipFooter.tone === "warning"
                                            ? "inline-flex shrink-0 items-center gap-1 font-medium underline underline-offset-2"
                                            : "inline-flex shrink-0 items-center gap-1 font-medium hover:underline underline-offset-2"
                                    }
                                    style={{ color: "var(--user-ink)" }}
                                >
                                    <span>{membershipFooter.actionLabel}</span>
                                    <ExternalLink className="size-3" aria-hidden="true" />
                                </a>
                            )}
                        </div>

                        {trashCount > 0 ? (
                            <div
                                data-testid="cloud-sync-trash-strip"
                                className="mt-1 flex flex-wrap items-center justify-between gap-2 border-t pt-2 text-xs"
                                style={{ borderColor: "var(--user-border)", color: "var(--user-ink-muted)" }}
                            >
                                <span className="inline-flex items-center gap-1.5">
                                    <Trash2 className="size-3.5 shrink-0" aria-hidden="true" />
                                    <span>
                                        {canPurgeTrash
                                            ? `回收站有 ${trashCount} 个已移除画布（保留 ${retentionText} 后自动清理释放空间）`
                                            : `回收站有 ${trashCount} 个已移除画布（保留 ${retentionText} 后自动清理，仅团队管理员可手动清空）`}
                                    </span>
                                </span>
                                {canPurgeTrash ? (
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
                                ) : null}
                            </div>
                        ) : null}
                    </div>
                ) : null}
            </section>
        </div>
    );
}
