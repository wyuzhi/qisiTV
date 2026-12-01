import { Alert, Button, Drawer, Select, Spin, Typography } from "antd";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { engineRequest, getEngineSession } from "@/services/engine-session";

type Receipt = { task: { id: string; projectId: string; providerRequestId?: string; prompt?: string; model?: string; createdAt?: string; status?: string } };
const statusLabels: Record<string, string> = { succeeded: "已完成", failed: "失败", cancelled: "已取消" };

export function MigratedTaskReceipts({ projects, initialProject }: { projects: { id: string; title: string }[]; initialProject?: string }) {
    const [open, setOpen] = useState(false);
    const [selected, setSelected] = useState("");
    const canvasId = projects.some(({ id }) => id === selected) ? selected : "";
    const receipts = useQuery({
        queryKey: ["engine-migrated-task-receipts", getEngineSession()?.sessionId, canvasId],
        queryFn: async ({ signal }) => {
            const rows = await engineRequest<Receipt[]>(`/engine/shell/project-folders/receipts?canvasId=${encodeURIComponent(canvasId)}`, { signal });
            return rows.filter(({ task }) => task.projectId === canvasId && task.id).sort((a, b) => (b.task.createdAt || "").localeCompare(a.task.createdAt || ""));
        },
        enabled: open && Boolean(canvasId),
        retry: false,
    });
    return <>
        <Button onClick={() => { setSelected(initialProject || (projects.length === 1 ? projects[0].id : "")); setOpen(true); }}>迁移回执</Button>
        <Drawer title="从网页版迁入的任务回执" open={open} onClose={() => setOpen(false)} size="large">
            <p className="mb-3 text-sm text-muted-foreground">选择画布，查看迁移时保留的历史记录与供应商任务编号。</p>
            <Select className="w-full" aria-label="回执所属画布" placeholder="选择画布" value={canvasId || undefined} onChange={setSelected}
                options={projects.map(({ id, title }) => ({ value: id, label: title || "未命名画布" }))} showSearch optionFilterProp="label" />
            {!projects.length ? <p role="status" className="mt-4">当前工作区没有画布。</p> : null}
            {canvasId && receipts.isFetching ? <Spin className="mt-4" /> : null}
            {receipts.error ? <Alert className="mt-4" type="warning" showIcon title="无法读取迁移回执" description={receipts.error.message} action={<Button onClick={() => void receipts.refetch()}>重新读取</Button>} /> : null}
            {canvasId && receipts.isSuccess && !receipts.data.length ? <p role="status" className="mt-4">此画布没有迁移回执。</p> : null}
            {receipts.data?.map(({ task }) => <article key={task.id} className="mt-4 space-y-1 rounded-md border border-border p-3 text-sm">
                <h3 className="font-medium">{task.prompt || task.model || "生成任务"}</h3>
                <p>{[task.status && statusLabels[task.status], task.createdAt && new Date(task.createdAt).toLocaleString()].filter(Boolean).join(" · ")}</p>
                <div>任务 ID　<Typography.Text copyable>{task.id}</Typography.Text></div>
                {task.providerRequestId ? <div>供应商任务 ID　<Typography.Text copyable>{task.providerRequestId}</Typography.Text></div> : null}
            </article>)}
        </Drawer>
    </>;
}
