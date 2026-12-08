import type { MessageInstance } from "antd/es/message/interface";

import { resolveWorkspaceExportCanvasIds } from "@/lib/canvas/canvas-workspace-project";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";

type WorkspaceTransferOptions = {
    canvasId: string | undefined;
    singleCanvasOnly: boolean;
    message: MessageInstance;
};

export async function downloadWorkspaceCanvasMedia({
    canvasId,
    singleCanvasOnly,
    message,
}: WorkspaceTransferOptions): Promise<void> {
    if (!canvasId) return;
    const store = useCanvasStore.getState();
    const ids = resolveWorkspaceExportCanvasIds(store.projects, [canvasId], { singleCanvasOnly });
    const [{ downloadCanvasProjectsMediaByIds }, { loadCanvasProjectForEditing }] = await Promise.all([
        import("@/lib/canvas/canvas-batch-download"),
        import("@/services/local-workspace-sync"),
    ]);
    await downloadCanvasProjectsMediaByIds(
        ids,
        async (id) => {
            const cached = useCanvasStore.getState().openProject(id);
            return cached && !cached.summaryOnly ? cached : loadCanvasProjectForEditing(id);
        },
        message,
        {
            emptyMessage: singleCanvasOnly
                ? "当前画布暂无可下载的图片、视频或音频素材"
                : "当前项目暂无可下载的图片、视频或音频素材",
        },
    );
}

export async function exportWorkspaceCanvasBackup({
    canvasId,
    singleCanvasOnly,
    message,
}: WorkspaceTransferOptions): Promise<void> {
    if (!canvasId) return;
    const store = useCanvasStore.getState();
    const ids = resolveWorkspaceExportCanvasIds(store.projects, [canvasId], { singleCanvasOnly });
    const [{ exportCanvasProjectsByIds }, { loadCanvasProjectForEditing }] = await Promise.all([
        import("@/lib/canvas/canvas-export"),
        import("@/services/local-workspace-sync"),
    ]);
    await exportCanvasProjectsByIds(
        ids,
        async (id) => {
            const loaded = await loadCanvasProjectForEditing(id).catch(() => undefined);
            if (loaded) return loaded;
            const cached = useCanvasStore.getState().openProject(id);
            return cached && !cached.summaryOnly ? cached : undefined;
        },
        {
            singleCanvasOnly,
            folders: store.folders,
            allowMissingMedia: true,
            onSkipped: (count) => message?.warning?.(`已导出备份，已自动跳过 ${count} 个缺失或无法读取的素材`),
        },
    );
}
