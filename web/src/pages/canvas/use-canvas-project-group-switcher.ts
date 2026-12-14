import { App } from "antd";
import { useCallback, useMemo, useState } from "react";
import { useNavigate } from "react-router";

import {
    sortCanvasesInProject,
    useProjectCanvasSortModes,
    writeProjectSortMode,
    type ProjectCanvasSortMode,
} from "@/lib/canvas/canvas-project-groups";
import { resolveCanvasProjectDisplayTitle } from "@/lib/canvas/canvas-workspace-project";
import { createCanvasInProjectFolder } from "@/services/workspace-project-repository";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { summarizeWorkspaceProjectActivity, useWorkspaceMultiProjectStore } from "@/stores/use-workspace-multi-project-store";
import type { CanvasTopBarProjectGroup } from "./canvas-project-switcher";

export function useCanvasProjectGroupSwitcher(canvasId: string, disabled: boolean): CanvasTopBarProjectGroup | undefined {
    const { message } = App.useApp();
    const navigate = useNavigate();
    const sortModesByFolder = useProjectCanvasSortModes();
    const [creatingCanvas, setCreatingCanvas] = useState(false);

    const storedProjects = useCanvasStore((state) => state.projects);
    const storedFolders = useCanvasStore((state) => state.folders);
    const sessionsByCanvas = useWorkspaceMultiProjectStore((state) => state.sessionsByCanvas);
    const activeTasksByCanvas = useWorkspaceMultiProjectStore((state) => state.activeTasksByCanvas);
    const unreadCompletedIds = useWorkspaceMultiProjectStore((state) => state.unreadCompletedIds);
    const markCanvasVisited = useWorkspaceMultiProjectStore((state) => state.markCanvasVisited);

    const currentProject = useMemo(
        () => storedProjects.find((project) => project.id === canvasId) || null,
        [canvasId, storedProjects],
    );
    const folder = useMemo(() => {
        const fid = currentProject?.folderId?.trim();
        if (!fid) return null;
        return storedFolders.find((item) => item.id === fid) || null;
    }, [currentProject?.folderId, storedFolders]);

    const sortMode: ProjectCanvasSortMode = folder ? (sortModesByFolder[folder.id] ?? "name") : "name";

    const handleSelectCanvas = useCallback((targetId: string) => {
        markCanvasVisited(targetId);
        void navigate(`/canvas/${encodeURIComponent(targetId)}`);
    }, [markCanvasVisited, navigate]);

    const handleCreateCanvas = useCallback(() => {
        if (!folder || creatingCanvas) return;
        setCreatingCanvas(true);
        void createCanvasInProjectFolder(folder.id)
            .then((created) => {
                markCanvasVisited(created.id);
                void navigate(`/canvas/${encodeURIComponent(created.id)}`);
            })
            .catch((error) => {
                message.error(error instanceof Error ? error.message : "新建画布失败，请重试");
            })
            .finally(() => {
                setCreatingCanvas(false);
            });
    }, [creatingCanvas, folder, markCanvasVisited, message, navigate]);

    const handleChangeSortMode = useCallback((nextMode: ProjectCanvasSortMode) => {
        if (!folder) return;
        writeProjectSortMode(folder.id, nextMode);
    }, [folder]);

    return useMemo<CanvasTopBarProjectGroup | undefined>(() => {
        if (disabled || !folder) return undefined;
        const unreadSet = new Set(unreadCompletedIds);
        const members = storedProjects.filter(
            (project) => project.folderId === folder.id && (!project.archivedAt || project.id === canvasId),
        );
        const ordered = sortCanvasesInProject(members, sortMode, storedProjects);
        return {
            folderId: folder.id,
            folderName: folder.name,
            currentCanvasId: canvasId,
            sortMode,
            creatingCanvas,
            canvases: ordered.map((item) => {
                const activity = summarizeWorkspaceProjectActivity({
                    projectId: item.id,
                    memberCanvasIds: [item.id],
                    sessionsByCanvas,
                    activeTasksByCanvas,
                    unreadSet,
                });
                return {
                    id: item.id,
                    title: resolveCanvasProjectDisplayTitle(item, storedProjects),
                    phase: activity.phase,
                    subtitle: activity.subtitle,
                };
            }),
            onSelectCanvas: handleSelectCanvas,
            onCreateCanvas: handleCreateCanvas,
            onChangeSortMode: handleChangeSortMode,
        };
    }, [
        activeTasksByCanvas,
        canvasId,
        creatingCanvas,
        disabled,
        folder,
        handleChangeSortMode,
        handleCreateCanvas,
        handleSelectCanvas,
        sessionsByCanvas,
        sortMode,
        storedProjects,
        unreadCompletedIds,
    ]);
}
