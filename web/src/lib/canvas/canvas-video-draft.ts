import { queryGenerationTask } from "@/services/api/task-center";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

export function canConvertCanvasVideoDraft(node: CanvasNodeData) {
    const metadata = node.metadata;
    return node.type === CanvasNodeType.Video && metadata?.draft === "true" && metadata.status !== "loading"
        && Boolean(metadata.content || metadata.storageKey)
        && Boolean(metadata.taskProviderRequestId?.trim() || metadata.taskId?.trim());
}

export function resolveCanvasVideoDraftSeconds(node: CanvasNodeData): string | undefined {
    const rawSeconds = node.metadata?.seconds?.trim();
    if (rawSeconds && Number(rawSeconds) > 0) return rawSeconds;
    const durationMs = node.metadata?.durationMs;
    if (typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs > 0) {
        return String(Math.max(1, Math.round(durationMs / 1000)));
    }
    return undefined;
}

export function buildDraftToFinalConfirmSpec(input: {
    modelLabel: string;
    seconds?: string;
    costSummary: string;
}): { title: string; content: string; okText: string; cancelText: string } {
    const specParts = [`模型：${input.modelLabel}`, "分辨率：1080P"];
    if (input.seconds) specParts.push(`时长：${input.seconds} 秒`);
    const lines = [
        specParts.join(" · "),
        input.costSummary.trim() || "预计费用：暂时算不出，按所选渠道实际计费",
        "样片精修仅支持输出 1080P；如需 720P，请关闭样片模式直接生成。",
    ];
    return {
        title: "确认转 1080P 成片",
        content: lines.join("\n"),
        okText: "确认生成",
        cancelText: "取消",
    };
}

export async function resolveCanvasVideoDraftSource(node: CanvasNodeData, canvasId: string, getTask = queryGenerationTask) {
    if (!canConvertCanvasVideoDraft(node)) return undefined;
    const metadata = node.metadata;
    const storedId = metadata?.taskProviderRequestId?.trim();
    if (storedId) return { providerRequestId: storedId, model: metadata?.model };
    const taskId = metadata?.taskId?.trim();
    if (!taskId) return undefined;
    const task = await getTask(taskId);
    const providerRequestId = task.providerRequestId?.trim();
    if (!providerRequestId || task.id !== taskId || task.type !== "canvas_video" || task.status !== "succeeded"
        || (task.projectId && task.projectId !== canvasId)) return undefined;
    return { providerRequestId, model: task.model || metadata?.model };
}
