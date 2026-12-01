import { TaskRecordActions, type TaskRecordActionsProps } from "./task-record-actions";
import { FileText, Image as ImageIcon, Video } from "lucide-react";

import { MediaPreview } from "@/components/media-preview";
import { generationTaskStatusLabel } from "@/lib/generation-task-display";
import { isTaskOutcomeRetrievable, normalizeTaskOutcome } from "@/lib/task-outcome";
import { isTaskBadgeActive, isTaskFailed, statusDotClassName, taskAttentionReason, TaskDate } from "./task-shared";
import { TaskVideoThumbnail } from "./task-video-thumbnail";

export function TaskGridCard({ task, ...actions }: TaskRecordActionsProps) {
    const isActive = task.status === "queued" || task.status === "running";
    const isBadgeActive = isTaskBadgeActive(task);
    const isFailed = isTaskFailed(task);
    const isRetrievable = isTaskOutcomeRetrievable(normalizeTaskOutcome(task.outcome));
    const isVideo = task.previewKind === "video";
    const thumbnailUrl = isVideo ? task.previewPosterUrl : task.previewUrl;
    const fallbackVideo = task.type.includes("video");
    const Icon = fallbackVideo ? Video : task.type.includes("image") ? ImageIcon : FileText;
    return (
        <article className={`product-collection-card task-grid-card${isFailed ? " is-attention" : ""}`}>
            <div className="task-grid-thumb">
                {thumbnailUrl ? (
                    <MediaPreview src={thumbnailUrl} kind="image" loading="lazy" className="h-full w-full object-cover" />
                ) : isVideo && task.previewUrl ? (
                    <TaskVideoThumbnail src={task.previewUrl} />
                ) : (
                    <Icon />
                )}
                <div className="task-grid-overlay">
                    <TaskRecordActions {...actions} task={task} />
                </div>
            </div>
            <div className="task-grid-body">
                <button type="button" className="task-grid-title" title={task.prompt} onClick={actions.onOpen}>
                    {task.prompt || "未命名任务"}
                </button>
                <div className="task-grid-meta">
                    <span className={`task-grid-status ${isFailed ? "is-failed" : isBadgeActive ? "is-active" : task.status === "succeeded" ? "is-success" : ""}`}>
                        <i className={statusDotClassName(task)} />
                        {generationTaskStatusLabel(task)}
                    </span>
                    <span className="task-grid-date">
                        <TaskDate value={task.createdAt} />
                    </span>
                </div>
                {isActive ? (
                    <div className="task-grid-progress" role="progressbar" aria-label={task.stage || "任务生成进度"} aria-valuemin={0} aria-valuemax={100} aria-valuenow={task.progress || 0}>
                        <span>{task.stage || "正在生成"}</span>
                        <strong>{task.progress || 0}%</strong>
                        <i><b style={{ width: `${task.progress || 0}%` }} /></i>
                    </div>
                ) : null}
                {isFailed || isRetrievable ? <p className="task-grid-error" title={taskAttentionReason(task)}>{taskAttentionReason(task)}</p> : null}
            </div>
        </article>
    );
}
