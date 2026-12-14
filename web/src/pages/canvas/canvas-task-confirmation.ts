import type { ModalFuncProps } from "antd";
import { isBeefTVModelRoute } from "@/lib/model-selection";
import { taskStopActionKind } from "@/lib/task-outcome";
import type { GenerationTask } from "@/services/api/task-center";
import { decodeChannelModel, resolveModelRequestConfig, type AiConfig } from "@/stores/use-config-store";
import "./canvas-task-confirmation.css";

/** Shared presentation for deleting a running node and cancelling its task. */
export const canvasTaskConfirmation: ModalFuncProps = {
    centered: true,
    width: 420,
    icon: null,
    className: "canvas-task-confirmation",
    okButtonProps: { autoInsertSpace: false },
    cancelButtonProps: { autoInsertSpace: false },
};

const LOCAL_EXECUTOR_TASK_TYPES = new Set([
    "timeline_render",
    "timeline_transcription",
    "depth_capture",
    "canvas_media_transform",
]);

const PROVIDER_CANCELLABLE_INTERFACES = new Set([
    "gemini-veo",
    "volcengine-ark-video",
    "volcengine-ark-agent-plan-video",
]);

const OFFICIAL_CANCELLABLE_OPERATIONS = new Set([
    "media.video.subtitle_erase",
    "media.video.watermark_erase",
    "media.video.privacy_protect",
]);

export type TaskUpstreamCancelSupport = "local" | "supported" | "unsupported";

function resolveTaskInterfaceType(model: string, config?: Partial<AiConfig>): string {
    const trimmed = model.trim();
    if (!trimmed || !config || !Array.isArray(config.channels) || config.channels.length === 0) return "";
    const decoded = decodeChannelModel(trimmed);
    const hasMatchedChannel = decoded
        ? config.channels.some((channel) => channel.id === decoded.channelId || Boolean(channel.legacyIds?.includes(decoded.channelId)))
        : config.channels.some((channel) => channel.models.includes(trimmed));
    if (!hasMatchedChannel) return "";
    return resolveModelRequestConfig(config as AiConfig, trimmed).interfaceType || "";
}

export function classifyTaskUpstreamCancelSupport(
    task: Pick<GenerationTask, "type" | "provider" | "model" | "operation">,
    config?: Partial<AiConfig>,
): TaskUpstreamCancelSupport {
    const provider = task.provider?.trim().toLowerCase() || "";
    if (provider === "local" || (!provider && LOCAL_EXECUTOR_TASK_TYPES.has(task.type))) {
        return "local";
    }
    const model = task.model?.trim() || "";
    const interfaceType = resolveTaskInterfaceType(model, config);
    if (interfaceType && PROVIDER_CANCELLABLE_INTERFACES.has(interfaceType)) {
        return "supported";
    }
    const operation = task.operation?.trim() || "";
    const isOfficialCancelableTool =
        operation.startsWith("media.upscale.") || OFFICIAL_CANCELLABLE_OPERATIONS.has(operation);
    const isOfficialRoute =
        provider === "beeftv" ||
        provider === "managed" ||
        (Boolean(model) && isBeefTVModelRoute(model, config));
    if (isOfficialRoute && isOfficialCancelableTool) {
        return "supported";
    }
    return "unsupported";
}

export type CanvasTaskCancelDialogCopy = {
    title: string;
    content: string;
    okText: string;
    success: string;
};

export function resolveCanvasTaskCancelDialogCopy(
    task: Pick<GenerationTask, "type" | "status" | "stage" | "provider" | "model" | "operation" | "providerRequestId" | "officialStatus" | "outcome" | "outputs">,
    config?: Partial<AiConfig>,
): CanvasTaskCancelDialogCopy {
    const stopAction = taskStopActionKind(task) ?? (task.status === "succeeded" ? "pause_download" : "cancel");
    if (stopAction === "pause_download") {
        return {
            title: "暂停下载结果？",
            content: "已生成的结果会保留，之后可以继续取回。",
            okText: "暂停下载",
            success: "已暂停下载",
        };
    }
    if (stopAction === "stop_retrieve") {
        return {
            title: "停止自动取回？",
            content: "已提交任务的结果仍会保留，停止后不再自动轮询，之后可随时手动继续取回。",
            okText: "停止自动取回",
            success: "已停止自动取回",
        };
    }
    const support = classifyTaskUpstreamCancelSupport(task, config);
    if (support === "local") {
        return {
            title: "取消生成任务？",
            content: "任务会立即停止本地执行。",
            okText: "取消任务",
            success: "任务已取消",
        };
    }
    if (support === "supported") {
        return {
            title: "取消生成任务？",
            content: "任务会立即停止本地执行；如果已经提交到云端，系统会发起上游取消并继续核对取消结果和计费状态。",
            okText: "取消任务",
            success: "任务已取消",
        };
    }
    const submittedOrRunning =
        task.status === "running" ||
        Boolean(task.providerRequestId?.trim()) ||
        Boolean(task.officialStatus);
    if (submittedOrRunning) {
        return {
            title: "取消生成任务？",
            content: "该模型已提交云端无法中途撤回，确认只停止本地等待，云端完成后仍会按实际计费，可在云端任务日志查看。",
            okText: "停止本地等待",
            success: "已停止本地等待",
        };
    }
    return {
        title: "取消生成任务？",
        content: "该模型一旦提交云端便无法中途撤回；若尚未发出会直接取消且不扣费，若已发出则只停止本地等待，云端完成后仍会按实际计费，可在云端任务日志查看。",
        okText: "确认取消",
        success: "任务已取消",
    };
}
