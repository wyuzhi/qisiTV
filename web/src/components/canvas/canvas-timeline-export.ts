import { resolveEffectiveOutputOptions } from "@/lib/timeline/timeline-output-presets";
import { getVisibleMediaClips } from "@/lib/timeline/timeline-to-ffmpeg";
import { normalizeTimelineProject } from "@/lib/timeline/timeline-tracks";
import { ownedResourceIdFromMediaRef, resourceIdFromStorageKey } from "@/services/api/resources";
import { cancelGenerationTask } from "@/services/api/task-center";
import {
    beginLocalExecutorSession,
    isLocalExecutorSessionStop,
    nextLocalExecutorClientOperationId,
    runOwnedTimelineRender,
} from "@/services/local-executor-session";
import type { CanvasNodeData } from "@/types/canvas";
import type { TimelineClip, TimelineProject } from "@/types/timeline";

export {
    TIMELINE_FPS_OPTIONS,
    TIMELINE_OUTPUT_PRESETS,
    applyOutputPreset,
    getOutputPresetKey,
    resolveEffectiveOutputOptions,
    type TimelineOutputPresetKey,
} from "@/lib/timeline/timeline-output-presets";

function clipHasBackendResource(clip: TimelineClip, nodes: CanvasNodeData[]): boolean {
    if (clip.directMedia) {
        return Boolean(resourceIdFromStorageKey(clip.directMedia.storageKey));
    }
    const node = nodes.find((item) => item.id === clip.nodeId);
    if (!node) return false;
    return Boolean(
        resourceIdFromStorageKey(node.metadata?.storageKey)
        || ownedResourceIdFromMediaRef(node.metadata?.storageKey, node.metadata?.content),
    );
}

/** 仅当存在画布/项目 ID、存在可见媒体片段，且全部非字幕片段均有后端资源归属（与后端 Resolve 对齐）时，走 Go 原生 ffmpeg 渲染。 */
export function canUseNativeTimelineRender(
    projectId: string | undefined,
    draft: TimelineProject,
    nodes: CanvasNodeData[],
): boolean {
    if (!projectId?.trim()) return false;
    if (!getVisibleMediaClips(draft).length) return false;
    const allMediaClips = draft.clips.filter((clip) => clip.kind !== "subtitle");
    return allMediaClips.length > 0 && allMediaClips.every((clip) => clipHasBackendResource(clip, nodes));
}

export type TimelineRenderOutcome = {
    mode: "native";
    resourceId: string;
    fileName: string;
    durationMs?: number;
    width?: number;
    height?: number;
    size?: number;
};

export async function executeTimelineRender(params: {
    projectId?: string;
    draft: TimelineProject;
    nodes: CanvasNodeData[];
    controller: AbortController;
    onProgress: (percent: number, detail: string) => void;
}): Promise<TimelineRenderOutcome> {
    const { projectId, draft, nodes, controller, onProgress } = params;
    const normalized = normalizeTimelineProject(draft);
    const mediaClips = getVisibleMediaClips(normalized);
    if (!mediaClips.length) throw new Error("时间线没有可渲染的媒体片段");
    const effectiveOptions = resolveEffectiveOutputOptions(normalized, nodes);

    if (!canUseNativeTimelineRender(projectId, normalized, nodes)) {
        throw new Error("时间线导出需要本地 FFmpeg 渲染引擎，请先确认所有素材已保存到本地资源库");
    }
    const ownedProjectId = projectId!.trim();
    let createdTaskId = "";
    const onAbort = () => {
        if (createdTaskId) void cancelGenerationTask(createdTaskId).catch(() => undefined);
    };
    controller.signal.addEventListener("abort", onAbort, { once: true });
    try {
        onProgress(5, "提交本地原生渲染任务…");
        const session = beginLocalExecutorSession(ownedProjectId, {
            controller,
            getLiveProjectId: () => ownedProjectId,
        });
        const { result } = await runOwnedTimelineRender({
            session,
            projectId: ownedProjectId,
            timeline: normalized,
            options: effectiveOptions,
            clientOperationId: nextLocalExecutorClientOperationId(null),
            intervalMs: 1000,
            onCreated: (task) => {
                createdTaskId = task.id;
                if (controller.signal.aborted) {
                    void cancelGenerationTask(task.id).catch(() => undefined);
                    return;
                }
                onProgress(Math.max(5, task.progress || 5), task.stage || "时间线渲染任务已进入队列");
            },
            onTaskUpdate: (task) => {
                onProgress(Math.min(99, Math.max(5, task.progress || 5)), task.stage || "正在本地渲染…");
            },
        });
        onProgress(100, "本地渲染完成");
        return {
            mode: "native",
            resourceId: result.resourceId,
            fileName: result.fileName || "timeline-render.mp4",
            durationMs: result.durationMs,
            width: effectiveOptions.width,
            height: effectiveOptions.height,
            size: result.size,
        };
    } catch (error) {
        if (controller.signal.aborted || isLocalExecutorSessionStop(error)) {
            throw new DOMException("导出已取消", "AbortError");
        }
        throw error;
    } finally {
        controller.signal.removeEventListener("abort", onAbort);
    }
}
