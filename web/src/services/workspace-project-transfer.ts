import type { MessageInstance } from "antd/es/message/interface";

import { resolveCanvasProjectDisplayTitle } from "@/lib/canvas/canvas-workspace-project";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";

type WorkspaceTransferOptions = {
    canvasId: string | undefined;
    message: MessageInstance;
};

export async function downloadWorkspaceCanvasMedia({
    canvasId,
    message,
}: WorkspaceTransferOptions): Promise<void> {
    if (!canvasId) return;
    const [{ downloadCanvasProjectsMediaByIds }, { loadCanvasProjectForEditing }] = await Promise.all([
        import("@/lib/canvas/canvas-batch-download"),
        import("@/services/local-workspace-sync"),
    ]);
    await downloadCanvasProjectsMediaByIds(
        [canvasId],
        async (id) => {
            const cached = useCanvasStore.getState().openProject(id);
            return cached && !cached.summaryOnly ? cached : loadCanvasProjectForEditing(id);
        },
        message,
        {
            emptyMessage: "当前项目暂无可下载的图片、视频或音频素材",
        },
    );
}

export async function exportWorkspaceCanvasBackup({
    canvasId,
    message,
}: WorkspaceTransferOptions): Promise<void> {
    if (!canvasId) return;
    const store = useCanvasStore.getState();
    const displayTitle = resolveCanvasProjectDisplayTitle(
        store.projects.find((item) => item.id === canvasId),
        store.projects,
        "画布",
    );
    const [{ exportCanvasProjectsByIds }, { loadCanvasProjectForEditing }] = await Promise.all([
        import("@/lib/canvas/canvas-export"),
        import("@/services/local-workspace-sync"),
    ]);
    await exportCanvasProjectsByIds(
        [canvasId],
        async (id) => {
            const loaded = await loadCanvasProjectForEditing(id).catch(() => undefined);
            if (loaded) return loaded;
            const cached = useCanvasStore.getState().openProject(id);
            return cached && !cached.summaryOnly ? cached : undefined;
        },
        {
            archiveTitle: `${displayTitle}-画布备份`,
            singleCanvasOnly: true,
            folders: store.folders,
            allowMissingMedia: true,
            onSkipped: (count) => message?.warning?.(`已导出备份，已自动跳过 ${count} 个缺失或无法读取的素材`),
        },
    );
}
