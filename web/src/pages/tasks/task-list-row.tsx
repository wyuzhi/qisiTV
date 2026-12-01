import { TaskRecordActions, type TaskRecordActionsProps } from "./task-record-actions";
import { Eye, FileText, FolderKanban, Image as ImageIcon, Play, Video } from "lucide-react";
import { useState } from "react";

import { MediaPreview } from "@/components/media-preview";
import { formatTaskKind, generationTaskStatusLabel } from "@/lib/generation-task-display";
import { isTaskOutcomeRetrievable, normalizeTaskOutcome } from "@/lib/task-outcome";
import type { GenerationTask } from "@/services/api/task-center";
import type { AiConfig } from "@/stores/use-config-store";
import { formatModelName, getTaskCanvasContext, isTaskBadgeActive, isTaskFailed, statusDotClassName, taskAttentionReason, TaskDate } from "./task-shared";
import { TaskVideoThumbnail } from "./task-video-thumbnail";

export function TaskListRow({
    task,
    canvasById,
    projectNameById,
    effectiveConfig,
    onPreview,
    ...actions
}: TaskRecordActionsProps & {
    canvasById: Map<string, { title: string; projectId?: string }>;
    projectNameById: Map<string, string>;
    effectiveConfig: AiConfig;
    onPreview: () => void;
}) {
    const context = getTaskCanvasContext(task, canvasById, projectNameById);
    const isActive = task.status === "queued" || task.status === "running";
    const isBadgeActive = isTaskBadgeActive(task);
    const isFailed = isTaskFailed(task);
    const isRetrievable = isTaskOutcomeRetrievable(normalizeTaskOutcome(task.outcome));
    return (
        <article className={`product-collection-card task-record-row group${isFailed ? " is-attention" : ""}`}>
            <TaskPreviewThumbnail task={task} onOpen={onPreview} />
            <div className="task-record-main">
                <div className="task-record-heading">
                    <span className={`task-record-status ${isFailed ? "is-failed" : isBadgeActive ? "is-active" : "is-success"}`}>
                        <i className={statusDotClassName(task)} />
                        {generationTaskStatusLabel(task)}
                    </span>
                    <button type="button" className="task-record-title" title={task.prompt} onClick={actions.onOpen}>
                        {task.prompt || "未命名任务"}
                    </button>
                </div>
                <div className="task-record-meta">
                    <span>{formatTaskKind(task)}</span>
                    <span aria-hidden="true">·</span>
                    <span>{formatModelName(effectiveConfig, task)}</span>
                    <span className="task-record-meta-canvas">
                        <FolderKanban className="size-3" />
                        {context.canvasName}
                        {context.projectName ? ` · ${context.projectName}` : ""}
                    </span>
                </div>
                {isActive ? (
                    <div className="task-record-progress" role="progressbar" aria-label={task.stage || "任务生成进度"} aria-valuemin={0} aria-valuemax={100} aria-valuenow={task.progress || 0}>
                        <span>{task.stage || "正在生成"}</span>
                        <span>{task.progress || 0}%</span>
                        <i>
                            <b style={{ width: `${task.progress || 0}%` }} />
                        </i>
                    </div>
                ) : null}
                {isFailed || isRetrievable ? (
                    <p className="task-record-error" title={taskAttentionReason(task)}>
                        {taskAttentionReason(task)}
                    </p>
                ) : null}
            </div>
            <div className="task-record-date">
                <TaskDate value={task.createdAt} />
            </div>
            <div className="task-record-actions">
                <TaskRecordActions {...actions} task={task} />
            </div>
        </article>
    );
}

function TaskPreviewThumbnail({ task, onOpen }: { task: GenerationTask; onOpen: () => void }) {
    const isVideo = task.previewKind === "video";
    const fallbackVideo = task.type.includes("video");
    const [unavailableUrl, setUnavailableUrl] = useState("");
    const thumbnailUrl = isVideo ? task.previewPosterUrl : task.previewUrl;
    const previewUnavailable = Boolean(thumbnailUrl && unavailableUrl === thumbnailUrl);
    if (!task.previewUrl) {
        const Icon = fallbackVideo ? Video : task.type.includes("image") ? ImageIcon : FileText;
        return (
            <span className="task-record-thumb">
                <Icon className="size-4" />
            </span>
        );
    }
    return (
        <button
            type="button"
            onClick={onOpen}
            disabled={previewUnavailable}
            className="task-record-thumb group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            aria-label={previewUnavailable ? "预览不可用，素材可能已删除" : isVideo ? "放大预览生成视频" : "放大预览生成图片"}
            title={previewUnavailable ? "预览不可用，素材可能已删除" : undefined}
        >
            {thumbnailUrl ? <MediaPreview src={thumbnailUrl} kind="image" width={68} height={48} loading="lazy" className="h-full w-full object-cover" fallbackLabel="预览不可用" onUnavailable={() => setUnavailableUrl(thumbnailUrl)} /> : isVideo ? <TaskVideoThumbnail src={task.previewUrl} /> : <ImageIcon className="size-4" />}
            {!previewUnavailable ? (
                <span className="absolute inset-0 grid place-items-center bg-black/0 text-white opacity-0 transition-[background-color,opacity] duration-150 group-hover:bg-black/30 group-hover:opacity-100 group-focus-visible:bg-black/30 group-focus-visible:opacity-100">
                    {isVideo ? <Play className="size-4 fill-current" /> : <Eye className="size-4" />}
                </span>
            ) : null}
        </button>
    );
}
