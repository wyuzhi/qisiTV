import { Button } from "antd";
import { Loader2 } from "lucide-react";
import { useEffect, useState } from "react";

import { formatCloudSyncBytes, getCloudSyncProgress, type CloudSyncProgress as Progress } from "@/services/api/cloud-sync";

const POLL_MS = 600;

function progressRatio(p: Progress): number {
    if (p.totalBytes > 0) return Math.min(1, p.completedBytes / p.totalBytes);
    if (p.totalBlobs > 0) return Math.min(1, p.completedBlobs / p.totalBlobs);
    return 0;
}

export function describeCloudSyncProgress(p: Progress): string {
    const verb = p.direction === "pull" ? "正在拉取素材" : "正在上传素材";
    const blobs = `${Math.min(p.completedBlobs, p.totalBlobs)} / ${p.totalBlobs}`;
    const bytes = `${formatCloudSyncBytes(Math.min(p.completedBytes, p.totalBytes))} / ${formatCloudSyncBytes(p.totalBytes)}`;
    const pct = Math.min(100, Math.floor(progressRatio(p) * 100));
    return `${verb} ${blobs} · ${bytes} (${pct}%)`;
}

/** 推送或拉取进行时显示素材传输进度；没有素材要传时不显示。 */
export function CloudSyncProgress({ busy, onCancel }: { busy: boolean; onCancel?: () => void }) {
    const [progress, setProgress] = useState<Progress | null>(null);

    useEffect(() => {
        if (!busy) {
            setProgress(null);
            return;
        }
        let stopped = false;
        const controller = new AbortController();
        const tick = async () => {
            try {
                const next = await getCloudSyncProgress(controller.signal);
                if (!stopped) setProgress(next);
            } catch {
                /* 进度只是辅助信息，读取失败时静默等待下一次 */
            }
        };
        void tick();
        const timer = window.setInterval(() => void tick(), POLL_MS);
        return () => {
            stopped = true;
            controller.abort();
            window.clearInterval(timer);
        };
    }, [busy]);

    if (!busy || !progress?.active || progress.totalBlobs <= 0) return null;
    const ratio = progressRatio(progress);
    return (
        <div
            role="status"
            data-testid="cloud-sync-progress"
            className="flex flex-col gap-1.5 rounded-lg border px-3.5 py-2.5"
            style={{ borderColor: "var(--user-border)", background: "var(--user-surface-muted)" }}
        >
            <div className="flex items-center justify-between gap-2 text-xs tabular-nums" style={{ color: "var(--user-ink)" }}>
                <div className="flex min-w-0 items-center gap-2">
                    <Loader2 className="size-3.5 shrink-0 animate-spin" aria-hidden="true" />
                    <span className="truncate">{describeCloudSyncProgress(progress)}</span>
                </div>
                {onCancel ? (
                    <Button size="small" type="text" onClick={onCancel}>
                        取消
                    </Button>
                ) : null}
            </div>
            <div className="h-1 w-full overflow-hidden rounded-full" style={{ background: "var(--user-border)" }}>
                <div
                    className="h-full rounded-full"
                    style={{ width: `${ratio * 100}%`, background: "var(--user-ink)", transition: "width 240ms ease-out" }}
                />
            </div>
        </div>
    );
}

/** 画布列表首次加载中，避免先闪出「暂无画布可同步」。 */
export function CloudSyncListLoading() {
    return (
        <div className="flex items-center gap-2 rounded-lg border p-4 text-xs" style={{ borderColor: "var(--user-border)", color: "var(--user-ink-muted)" }} role="status">
            <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
            <span>正在读取画布列表…</span>
        </div>
    );
}
