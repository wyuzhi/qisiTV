import { Button } from "antd";
import { CloudDownload, CloudUpload, Folder, History, Trash2 } from "lucide-react";
import type { CSSProperties } from "react";

import { cloudSyncStateMeta, type CloudSyncCanvasItem } from "@/services/api/cloud-sync";

import type { CloudSyncProjectGroup } from "./cloud-sync-project-groups";

export function formatSyncTime(raw?: string): string {
    if (!raw) return "—";
    const parsed = new Date(raw);
    if (Number.isNaN(parsed.getTime())) return raw;
    return parsed.toLocaleString("zh-CN", {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
    });
}

export function stateBadgeStyle(tone: "success" | "info" | "warning" | "neutral"): CSSProperties {
    switch (tone) {
        case "success":
            return { color: "var(--status-success)", background: "var(--user-surface-muted)" };
        case "warning":
            return { color: "var(--status-warning)", background: "var(--user-surface-muted)" };
        case "info":
            return {
                color: "var(--user-ink)",
                background: "var(--user-surface-muted)",
                border: "1px solid var(--user-border)",
            };
        default:
            return { color: "var(--user-ink-muted)", background: "var(--user-surface-muted)" };
    }
}

type CloudSyncCanvasRowProps = {
    item: CloudSyncCanvasItem;
    isCurrent?: boolean;
    canWrite?: boolean;
    busyKey: string | null;
    activeRevisionCanvasId: string | null;
    confirmDeleteCanvasId: string | null;
    onPushCanvas: (canvasId: string) => void;
    onPullCanvas: (canvasId: string) => void;
    onToggleRevisions: (canvasId: string) => void;
    onRequestDeleteCanvas: (canvasId: string) => void;
    onCancelDeleteCanvas: () => void;
    onConfirmDeleteCanvas: (canvasId: string) => void;
};

function CloudSyncCanvasRow({
    item,
    isCurrent = false,
    canWrite = true,
    busyKey,
    activeRevisionCanvasId,
    confirmDeleteCanvasId,
    onPushCanvas,
    onPullCanvas,
    onToggleRevisions,
    onRequestDeleteCanvas,
    onCancelDeleteCanvas,
    onConfirmDeleteCanvas,
}: CloudSyncCanvasRowProps) {
    const badge = cloudSyncStateMeta(item.syncState);
    const deleting = busyKey === `delete:${item.canvasId}`;
    const confirmingDelete = confirmDeleteCanvasId === item.canvasId;

    return (
        <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5">
            <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate text-sm font-medium" style={{ color: "var(--user-ink)" }} title={item.title}>
                        {item.title || "未命名画布"}
                    </span>
                    {isCurrent ? (
                        <span
                            className="inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-medium"
                            style={stateBadgeStyle("info")}
                        >
                            当前
                        </span>
                    ) : null}
                    <span
                        className="inline-flex items-center rounded px-2 py-0.5 text-xs font-medium"
                        style={stateBadgeStyle(badge.tone)}
                    >
                        {badge.label}
                    </span>
                    {item.syncedElsewhere && item.syncState === "local_only" ? (
                        <span
                            className="inline-flex items-center rounded px-1.5 py-0.5 text-[11px]"
                            style={stateBadgeStyle("neutral")}
                        >
                            已在其他空间同步
                        </span>
                    ) : null}
                </div>
                <div className="mt-0.5 flex flex-wrap items-center gap-x-3 text-xs tabular-nums" style={{ color: "var(--user-ink-muted)" }}>
                    {item.localExists && item.localRevision > 0 ? <span>本地 v{item.localRevision}</span> : null}
                    {item.cloudExists ? <span>云端 v{item.cloudRevision}</span> : null}
                    {item.lastDeviceName ? <span>{item.lastDeviceName}</span> : null}
                    {item.cloudUpdatedAt ? <span>{formatSyncTime(item.cloudUpdatedAt)}</span> : null}
                </div>
                {item.lastError ? (
                    <p className="mt-1 text-xs" role="alert" style={{ color: "var(--status-warning)" }}>
                        同步异常：{item.lastError}
                    </p>
                ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
                {item.localExists ? (
                    <Button
                        size="small"
                        icon={<CloudUpload className="size-3.5" aria-hidden="true" />}
                        disabled={!canWrite || Boolean(busyKey)}
                        loading={busyKey === `push:${item.canvasId}`}
                        onClick={() => onPushCanvas(item.canvasId)}
                    >
                        上传
                    </Button>
                ) : null}
                {item.cloudExists ? (
                    <Button
                        size="small"
                        icon={<CloudDownload className="size-3.5" aria-hidden="true" />}
                        disabled={Boolean(busyKey)}
                        loading={busyKey === `pull:${item.canvasId}`}
                        onClick={() => onPullCanvas(item.canvasId)}
                    >
                        拉取
                    </Button>
                ) : null}
                {item.cloudExists ? (
                    <Button
                        size="small"
                        type={activeRevisionCanvasId === item.canvasId ? "primary" : "default"}
                        icon={<History className="size-3.5" aria-hidden="true" />}
                        disabled={Boolean(busyKey)}
                        onClick={() => onToggleRevisions(item.canvasId)}
                    >
                        历史
                    </Button>
                ) : null}
                {item.cloudExists ? (
                    confirmingDelete ? (
                        <>
                            <Button
                                size="small"
                                danger
                                loading={deleting}
                                disabled={Boolean(busyKey) && !deleting}
                                onClick={() => onConfirmDeleteCanvas(item.canvasId)}
                            >
                                确认移除云端
                            </Button>
                            <Button size="small" disabled={deleting} onClick={onCancelDeleteCanvas}>
                                取消
                            </Button>
                        </>
                    ) : (
                        <Button
                            size="small"
                            type="text"
                            icon={<Trash2 className="size-3.5" aria-hidden="true" />}
                            aria-label={`移除 ${item.title || "画布"} 的云端副本`}
                            disabled={!canWrite || Boolean(busyKey)}
                            onClick={() => onRequestDeleteCanvas(item.canvasId)}
                        />
                    )
                ) : null}
            </div>
        </div>
    );
}

type CloudSyncCanvasListProps = {
    projectGroups: CloudSyncProjectGroup[];
    ungrouped: CloudSyncCanvasItem[];
    currentCanvasId?: string;
    canWrite?: boolean;
    busyKey: string | null;
    activeRevisionCanvasId: string | null;
    confirmDeleteCanvasId: string | null;
    onPushCanvas: (canvasId: string) => void;
    onPullCanvas: (canvasId: string) => void;
    onPushProject: (group: CloudSyncProjectGroup) => void;
    onPullProject: (group: CloudSyncProjectGroup) => void;
    onToggleRevisions: (canvasId: string) => void;
    onRequestDeleteCanvas: (canvasId: string) => void;
    onCancelDeleteCanvas: () => void;
    onConfirmDeleteCanvas: (canvasId: string) => void;
};

export function CloudSyncCanvasList({
    projectGroups,
    ungrouped,
    currentCanvasId,
    canWrite = true,
    busyKey,
    activeRevisionCanvasId,
    confirmDeleteCanvasId,
    onPushCanvas,
    onPullCanvas,
    onPushProject,
    onPullProject,
    onToggleRevisions,
    onRequestDeleteCanvas,
    onCancelDeleteCanvas,
    onConfirmDeleteCanvas,
}: CloudSyncCanvasListProps) {
    if (projectGroups.length === 0 && ungrouped.length === 0) {
        return (
            <p
                className="rounded-lg border p-4 text-center text-xs"
                style={{ borderColor: "var(--user-border)", color: "var(--user-ink-muted)" }}
            >
                暂无画布可同步。
            </p>
        );
    }

    return (
        <div className="flex flex-col gap-4">
            {projectGroups.length > 0 ? (
                <div className="flex flex-col gap-2">
                    <div className="text-xs font-medium" style={{ color: "var(--user-ink-muted)" }}>
                        项目（{projectGroups.length}）
                    </div>
                    <div className="flex flex-col gap-3">
                        {projectGroups.map((group) => (
                            <div
                                key={group.folderId}
                                className="overflow-hidden rounded-lg border"
                                style={{
                                    background: "var(--user-surface)",
                                    borderColor: "var(--user-border)",
                                }}
                            >
                                <div
                                    className="flex flex-wrap items-center justify-between gap-2 border-b px-3.5 py-2.5"
                                    style={{
                                        background: "var(--user-surface-muted)",
                                        borderColor: "var(--user-border)",
                                    }}
                                >
                                    <div className="flex min-w-0 flex-1 items-center gap-2">
                                        <Folder className="size-4 shrink-0" style={{ color: "var(--user-ink-muted)" }} aria-hidden="true" />
                                        <span
                                            className="truncate text-sm font-medium"
                                            style={{ color: "var(--user-ink)" }}
                                            title={group.folderName}
                                        >
                                            {group.folderName}
                                        </span>
                                        <span
                                            className="shrink-0 text-xs tabular-nums"
                                            style={{ color: "var(--user-ink-muted)" }}
                                        >
                                            {group.canvases.length} 个画布
                                        </span>
                                    </div>
                                    <div className="flex flex-wrap items-center gap-1.5">
                                        {group.pushableCanvasIds.length > 0 ? (
                                            <Button
                                                size="small"
                                                icon={<CloudUpload className="size-3.5" aria-hidden="true" />}
                                                disabled={!canWrite || Boolean(busyKey)}
                                                loading={busyKey === `push-project:${group.folderId}`}
                                                onClick={() => onPushProject(group)}
                                            >
                                                上传项目 ({group.pushableCanvasIds.length})
                                            </Button>
                                        ) : null}
                                        {group.pullableCanvasIds.length > 0 ? (
                                            <Button
                                                size="small"
                                                icon={<CloudDownload className="size-3.5" aria-hidden="true" />}
                                                disabled={Boolean(busyKey)}
                                                loading={busyKey === `pull-project:${group.folderId}`}
                                                onClick={() => onPullProject(group)}
                                            >
                                                拉取项目 ({group.pullableCanvasIds.length})
                                            </Button>
                                        ) : null}
                                    </div>
                                </div>
                                <div className="flex flex-col divide-y" style={{ borderColor: "var(--user-border)" }}>
                                    {group.canvases.map((item) => (
                                        <CloudSyncCanvasRow
                                            key={item.canvasId}
                                            item={item}
                                            isCurrent={Boolean(currentCanvasId && item.canvasId === currentCanvasId)}
                                            canWrite={canWrite}
                                            busyKey={busyKey}
                                            activeRevisionCanvasId={activeRevisionCanvasId}
                                            confirmDeleteCanvasId={confirmDeleteCanvasId}
                                            onPushCanvas={onPushCanvas}
                                            onPullCanvas={onPullCanvas}
                                            onToggleRevisions={onToggleRevisions}
                                            onRequestDeleteCanvas={onRequestDeleteCanvas}
                                            onCancelDeleteCanvas={onCancelDeleteCanvas}
                                            onConfirmDeleteCanvas={onConfirmDeleteCanvas}
                                        />
                                    ))}
                                </div>
                            </div>
                        ))}
                    </div>
                </div>
            ) : null}

            {ungrouped.length > 0 ? (
                <div className="flex flex-col gap-2">
                    <div className="text-xs font-medium" style={{ color: "var(--user-ink-muted)" }}>
                        未分组画布（{ungrouped.length}）
                    </div>
                    <div
                        className="flex flex-col divide-y rounded-lg border"
                        style={{
                            background: "var(--user-surface)",
                            borderColor: "var(--user-border)",
                        }}
                    >
                        {ungrouped.map((item) => (
                            <CloudSyncCanvasRow
                                key={item.canvasId}
                                item={item}
                                canWrite={canWrite}
                                busyKey={busyKey}
                                activeRevisionCanvasId={activeRevisionCanvasId}
                                confirmDeleteCanvasId={confirmDeleteCanvasId}
                                onPushCanvas={onPushCanvas}
                                onPullCanvas={onPullCanvas}
                                onToggleRevisions={onToggleRevisions}
                                onRequestDeleteCanvas={onRequestDeleteCanvas}
                                onCancelDeleteCanvas={onCancelDeleteCanvas}
                                onConfirmDeleteCanvas={onConfirmDeleteCanvas}
                            />
                        ))}
                    </div>
                </div>
            ) : null}
        </div>
    );
}
