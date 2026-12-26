import { useEffect, useState } from "react";
import { Check, ChevronDown, ChevronUp, LoaderCircle, TriangleAlert, X } from "lucide-react";
import { operationProgressView, type OperationProgress } from "@/lib/operation-progress";
import { useOperationProgress } from "@/stores/use-operation-progress";
import "./workspace-operation-progress.css";

export function FileOperationProgress({ progress, now = Date.now() }: { progress: OperationProgress; now?: number }) {
    const view = operationProgressView(progress, now);
    return <div className="file-operation-progress" role="status" aria-live="polite">
        <div className="file-operation-stage"><span>{progress.detail}</span>{view.percent !== null ? <strong>{view.percent}%</strong> : null}</div>
        <div className="file-operation-bar" role="progressbar" aria-label={progress.title} aria-valuemin={0} aria-valuemax={100} aria-valuenow={view.percent ?? undefined} data-indeterminate={view.percent === null && progress.phase !== "error" || undefined}>
            <i style={{ width: view.percent === null ? undefined : view.percent + "%" }} />
        </div>
        <div className="file-operation-metrics">{view.size ? <span>{view.size}</span> : null}{view.speed ? <span>{view.speed}</span> : null}{view.count ? <span>{view.count}</span> : null}</div>
        {view.timing ? <div className="file-operation-time">{view.timing}</div> : null}
    </div>;
}

export function WorkspaceOperationProgress() {
    const entries = useOperationProgress(state => state.entries);
    const operations = Object.values(entries).filter(item => !item.target);
    return operations.length ? <OperationTray operations={operations} /> : null;
}

function OperationTray({ operations }: { operations: OperationProgress[] }) {
    const remove = useOperationProgress(state => state.remove);
    const [manuallyCollapsed, setManuallyCollapsed] = useState<boolean>();
    const [now, setNow] = useState(Date.now());
    const unfinished = operations.filter(item => item.phase !== "done");
    const failed = unfinished.filter(item => item.phase === "error").length;
    const active = unfinished.length - failed;
    const collapsed = manuallyCollapsed ?? !unfinished.length;
    // 批量操作时只展示待处理的文件，成功项仍可在完成后展开查看。
    const visible = unfinished.length && manuallyCollapsed === undefined ? unfinished : operations;
    const status = failed ? `${failed} 项未完成` : active ? `${active} 项进行中` : "已完成";
    useEffect(() => {
        if (!active) return;
        const timer = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(timer);
    }, [active]);
    return <aside className="workspace-operation-tray" aria-label="文件处理进度" data-collapsed={collapsed || undefined} data-canvas-no-zoom>
        <button className="workspace-operation-heading" type="button" aria-expanded={!collapsed} onClick={() => setManuallyCollapsed(!collapsed)}>
            <span aria-live="polite">文件处理 · {status}</span>{collapsed ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
        </button>
        {!collapsed ? <div className="workspace-operation-list">{visible.map(item => <section key={item.id} className="workspace-operation-item" data-phase={item.phase}>
            <div className="workspace-operation-title">
                {item.phase === "error" ? <TriangleAlert size={15} /> : item.phase === "done" ? <Check size={15} /> : <LoaderCircle size={15} className="file-operation-spin" />}
                <strong title={item.title}>{item.title}</strong>
                {item.phase === "done" || item.phase === "error" ? <button type="button" aria-label={"关闭" + item.title + "进度"} onClick={() => remove(item.id)}><X size={14} /></button> : null}
            </div>
            <FileOperationProgress progress={item} now={Math.max(now, Date.now())} />
        </section>)}</div> : null}
    </aside>;
}
