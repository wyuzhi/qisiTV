import { Button, Spin } from "antd";
import { History, RotateCcw } from "lucide-react";

import { formatSyncTime, stateBadgeStyle } from "./CloudSyncCanvasList";
import type { CloudSyncCanvasItem, CloudSyncRevisionSummary } from "@/services/api/cloud-sync";

// 用途：云同步弹窗内的云端历史版本面板（支持查看修订与一键恢复）。
// 消费 token 组：--user-surface / --user-border / --user-ink / --user-ink-muted / --status-warning。
// 接管对象：无外部组件库覆盖，仅使用 AntD Button/Spin 语义化呈现。

type CloudSyncRevisionsSectionProps = {
    canvasId?: string;
    activeRevisionCanvasId: string;
    activeRevisionTarget: CloudSyncCanvasItem;
    revisions: CloudSyncRevisionSummary[];
    revisionsLoading: boolean;
    revisionsError: string;
    confirmRestoreRev: number | null;
    canWrite: boolean;
    busyKey: string | null;
    onClosePanel: () => void;
    onRequestRestore: (rev: number) => void;
    onCancelRestore: () => void;
    onConfirmRestore: (targetCanvasId: string, rev: number) => void;
};

export function CloudSyncRevisionsSection({
    canvasId,
    activeRevisionCanvasId,
    activeRevisionTarget,
    revisions,
    revisionsLoading,
    revisionsError,
    confirmRestoreRev,
    canWrite,
    busyKey,
    onClosePanel,
    onRequestRestore,
    onCancelRestore,
    onConfirmRestore,
}: CloudSyncRevisionsSectionProps) {
    return (
        <section
            className="rounded-lg border p-3.5"
            style={{
                background: "var(--user-surface)",
                borderColor: "var(--user-border)",
            }}
        >
            <div className="mb-2.5 flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-sm font-medium" style={{ color: "var(--user-ink)" }}>
                    <History className="size-4" aria-hidden="true" />
                    <span>云端历史版本{!canvasId ? ` · ${activeRevisionTarget.title}` : ""}</span>
                </span>
                {!canvasId ? (
                    <Button size="small" type="text" onClick={onClosePanel}>
                        收起
                    </Button>
                ) : null}
            </div>

            {revisionsError ? (
                <p className="text-xs" role="alert" style={{ color: "var(--status-warning)" }}>{revisionsError}</p>
            ) : revisionsLoading ? (
                <div className="flex items-center gap-2 py-2 text-xs" style={{ color: "var(--user-ink-muted)" }}>
                    <Spin size="small" />
                    <span>正在加载历史版本…</span>
                </div>
            ) : revisions.length === 0 ? (
                <p className="py-2 text-xs" style={{ color: "var(--user-ink-muted)" }}>暂无历史版本记录。</p>
            ) : (
                <div className="flex flex-col divide-y" style={{ borderColor: "var(--user-border)" }}>
                    {revisions.map((rev) => {
                        const confirming = confirmRestoreRev === rev.cloud_revision;
                        const restoring = busyKey === `restore:${activeRevisionCanvasId}:${rev.cloud_revision}`;
                        const isLatest = Boolean(
                            activeRevisionTarget?.cloudExists &&
                            rev.cloud_revision === activeRevisionTarget.cloudRevision,
                        );
                        return (
                            <div key={rev.cloud_revision} className="flex flex-wrap items-center justify-between gap-2 py-2 first:pt-0 last:pb-0">
                                <div className="min-w-0 flex-1">
                                    <div className="flex flex-wrap items-center gap-2 text-xs">
                                        <span className="font-medium tabular-nums" style={{ color: "var(--user-ink)" }}>
                                            v{rev.cloud_revision}
                                        </span>
                                        <span style={{ color: "var(--user-ink-muted)" }}>
                                            {rev.actor_name || "当前账号"}{rev.device_name ? ` · ${rev.device_name}` : ""}
                                        </span>
                                        <span className="tabular-nums" style={{ color: "var(--user-ink-muted)" }}>
                                            {formatSyncTime(rev.created_at)}
                                        </span>
                                    </div>
                                    {rev.summary ? (
                                        <p className="mt-0.5 truncate text-xs" style={{ color: "var(--user-ink-muted)" }} title={rev.summary}>
                                            {rev.summary}
                                        </p>
                                    ) : null}
                                </div>
                                <div className="flex items-center gap-1.5">
                                    {isLatest ? (
                                        <span
                                            className="inline-flex items-center rounded px-2 py-0.5 text-xs font-medium"
                                            style={stateBadgeStyle("neutral")}
                                        >
                                            当前版本
                                        </span>
                                    ) : confirming ? (
                                        <>
                                            <Button
                                                size="small"
                                                type="primary"
                                                loading={restoring}
                                                disabled={Boolean(busyKey) && !restoring}
                                                onClick={() => onConfirmRestore(activeRevisionCanvasId, rev.cloud_revision)}
                                            >
                                                确认恢复
                                            </Button>
                                            <Button
                                                size="small"
                                                disabled={restoring}
                                                onClick={onCancelRestore}
                                            >
                                                取消
                                            </Button>
                                        </>
                                    ) : (
                                        <Button
                                            size="small"
                                            icon={<RotateCcw className="size-3.5" aria-hidden="true" />}
                                            disabled={!canWrite || Boolean(busyKey)}
                                            onClick={() => onRequestRestore(rev.cloud_revision)}
                                        >
                                            恢复此版本
                                        </Button>
                                    )}
                                </div>
                            </div>
                        );
                    })}
                </div>
            )}
        </section>
    );
}
