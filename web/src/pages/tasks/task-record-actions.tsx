import { Button } from "antd";
import { Eye, Focus, RefreshCw, RotateCcw } from "lucide-react";
import { IconButton } from "@/components/ui/base/buttons";
import { Tooltip } from "@/components/ui/base/tooltip";
import { isTaskRegenerateBlocked } from "@/lib/task-outcome";
import type { GenerationTask } from "@/services/api/task-center";
import { isTaskFailed } from "./task-shared";

export type TaskRecordActionsProps = {
    task: GenerationTask;
    actingId: string;
    onOpen: () => void;
    onRetry?: () => void;
    onRecover?: () => void;
    canvasPath?: string;
    onCanvas?: () => void;
};

export function TaskRecordActions({ task, actingId, onOpen, onRetry, onRecover, canvasPath, onCanvas }: TaskRecordActionsProps) {
    const canvasLabel = canvasPath?.includes("?") ? "回到此节点" : "打开所属画布";
    return <>
        <Tooltip title="查看详情"><IconButton size="sm" variant="ghost" icon={Eye} aria-label="查看详情" onClick={onOpen} /></Tooltip>
        {onRecover ? <Tooltip title="取回原结果"><Button type="text" size="small" icon={<RefreshCw className="size-3.5" />} aria-label="取回原结果" loading={actingId === task.id} onClick={onRecover} /></Tooltip> : null}
        {canvasPath && onCanvas ? <Tooltip title={canvasLabel}><IconButton size="sm" variant="ghost" icon={Focus} aria-label={canvasLabel} onClick={onCanvas} /></Tooltip> : null}
        {onRetry && isTaskFailed(task) ? <Tooltip title={isTaskRegenerateBlocked(task) ? "请先查看原因，不要立即重新提交" : "重试任务"}>
            <Button type="text" size="small" icon={<RotateCcw className="size-3.5" />} aria-label="重试任务" loading={actingId === task.id} disabled={isTaskRegenerateBlocked(task)} onClick={onRetry} />
        </Tooltip> : null}
    </>;
}
