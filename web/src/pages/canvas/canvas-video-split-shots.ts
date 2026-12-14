import type { useAppProps } from "antd/es/app/context";
import { nanoid } from "nanoid";

import { splitCanvasVideoShots } from "@/services/api/operations";
import { ownedResourceIdFromMediaRef } from "@/services/api/resources";
import { canvasNodeDiagnosticContext } from "@/services/diagnostics/canvas-media-diagnostics";
import { recordDiagnosticEvent } from "@/services/diagnostics/client-diagnostics";
import {
    hasUnconfirmedCanvasEdits,
    openLocalCanvasProject,
    refreshLocalCanvasProjectIfChanged,
    syncLocalCanvasProjectToBackend,
} from "@/services/local-workspace-repository";
import { canvasDocumentBase, flushCanvasStorePersistence } from "@/stores/canvas/use-canvas-store";
import type { CanvasPageUiStoreHook } from "@/stores/canvas/use-canvas-page-ui-store";
import type { CanvasNodeData } from "@/types/canvas";
import type { createCanvasMediaOperation } from "./canvas-media-operation";
import type { StartCanvasUploadStatus } from "./use-canvas-upload";

export async function runCanvasVideoSplitShots(input: {
    projectId: string;
    node: CanvasNodeData;
    operation: ReturnType<typeof createCanvasMediaOperation>;
    pageUi: CanvasPageUiStoreHook;
    startUploadStatus: StartCanvasUploadStatus;
    message: useAppProps["message"];
    modal: useAppProps["modal"];
}) {
    const { projectId, node, operation, pageUi, startUploadStatus, message, modal } = input;
    if (!ownedResourceIdFromMediaRef(node.metadata?.storageKey, node.metadata?.content)) {
        message.warning("当前视频尚未保存到本地工作区，请等待加载完成或重新导入后再试自动拆镜");
        return;
    }
    const progress = startUploadStatus("自动拆镜", "正在同步当前画布状态", 3);
    try {
        await operation.wait(flushCanvasStorePersistence());
        await operation.wait(syncLocalCanvasProjectToBackend(projectId));
        if (hasUnconfirmedCanvasEdits(projectId)) {
            throw new Error("画布还有未保存的修改，请稍候保存完成后再试自动拆镜");
        }
        const project = openLocalCanvasProject(projectId);
        if (!project || project.summaryOnly) {
            throw new Error("当前画布尚未加载完成，请稍后重试自动拆镜");
        }
        const expectedRevision = Math.max(0, canvasDocumentBase(projectId)?.revision ?? 0, project.revision ?? 0);
        operation.run(() => progress.update("正在使用本地 FFmpeg 检测切点并拆出分镜与关键帧", 2));
        const response = await operation.wait(splitCanvasVideoShots({
            operationId: `ui-video-split-shots:${projectId}:${node.id}:${nanoid(8)}`,
            canvasId: projectId,
            nodeId: node.id,
            expectedRevision,
            signal: operation.signal,
        }));
        const splitResult = response.result;
        operation.run(() => progress.update("正在同步拆镜结果到画布", 3));
        await operation.wait(refreshLocalCanvasProjectIfChanged(projectId));
        const latestProject = openLocalCanvasProject(projectId);
        const latestNodeIds = new Set((latestProject?.nodes || []).map((item) => item.id));
        const createdIds = splitResult?.createdNodeIds || [];
        const materializedIds = createdIds.filter((id) => latestNodeIds.has(id));
        const syncedRevision = latestProject?.revision ?? 0;
        const targetRevision = splitResult?.revision ?? 0;
        if (createdIds.length > 0 && materializedIds.length === 0 && syncedRevision < targetRevision) {
            const pendingSyncNotice = "自动拆镜已保存，但画布暂未同步完成，请刷新页面查看拆出的分镜节点";
            operation.run(() => progress.fail(pendingSyncNotice));
            message.warning(pendingSyncNotice);
            return;
        }
        if (materializedIds.length > 0) {
            operation.run(() => {
                pageUi.getState().setSelectedNodeIds(new Set(materializedIds));
                pageUi.getState().setSelectedConnectionId(null);
            });
        }
        const shotCount = splitResult?.shotCount || 0;
        const summary = shotCount > 0
            ? `已自动拆出 ${shotCount} 个分镜子视频、关键帧与分镜表`
            : "自动拆镜已完成";
        operation.run(() => progress.done(summary));
        message.success(summary);
    } catch (error) {
        if (!operation.isCurrent()) return;
        const details = error instanceof Error ? error.message : "自动拆镜失败";
        recordDiagnosticEvent({
            ...canvasNodeDiagnosticContext(node),
            canvasId: projectId,
            category: "action",
            level: "error",
            code: "canvas_video_split_shots_failed",
            message: details,
        });
        operation.run(() => progress.fail(details));
        modal.error({ title: "自动拆镜未完成", content: details, okText: "知道了" });
    }
}
