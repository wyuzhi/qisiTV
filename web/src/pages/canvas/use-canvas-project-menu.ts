import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";

import { flushCanvasStorePersistence, useCanvasStore, type CanvasProject } from "@/stores/canvas/use-canvas-store";

/** 画布当前编辑中的内容；复制当前项目时要带上还没写回存储的改动。 */
export type LiveCanvasContent = Pick<CanvasProject, "nodes" | "connections" | "chatSessions" | "activeChatId" | "viewport">;

type CanvasProjectMenuOptions = {
    projectId: string;
    currentProject: CanvasProject | undefined;
    workspaceTitle: string | undefined;
    readLiveContent: () => LiveCanvasContent;
    renameCurrentProject: (title: string) => void;
};

/**
 * 画布顶栏标题编辑与只读模式复制。
 * 只读写画布存储，不碰节点编辑状态。
 */
export function useCanvasProjectMenu({ projectId, currentProject, workspaceTitle, readLiveContent, renameCurrentProject }: CanvasProjectMenuOptions) {
    const navigate = useNavigate();
    const importCanvasProject = useCanvasStore((state) => state.importProject);
    const [titleDraft, setTitleDraft] = useState("");
    const [titleEditing, setTitleEditing] = useState(false);
    const initialTitleDraftRef = useRef("");

    useEffect(() => {
        setTitleEditing(false);
        setTitleDraft("");
        initialTitleDraftRef.current = "";
    }, [projectId]);

    const duplicateCurrentProject = useCallback(async () => {
        if (!currentProject) return;
        const now = new Date().toISOString();
        const id = importCanvasProject({
            ...currentProject,
            title: `${workspaceTitle || currentProject.title || "未命名项目"} 副本`,
            canvasTitle: undefined,
            revision: 0,
            remoteContentHash: undefined,
            createdAt: now,
            updatedAt: now,
            ...readLiveContent(),
        });
        await flushCanvasStorePersistence();
        navigate(`/canvas/${id}`);
    }, [currentProject, importCanvasProject, navigate, readLiveContent, workspaceTitle]);

    const startTitleEditing = useCallback(() => {
        const initial = workspaceTitle || "未命名工作区";
        initialTitleDraftRef.current = initial;
        setTitleDraft(initial);
        setTitleEditing(true);
    }, [workspaceTitle]);

    const finishTitleEditing = useCallback(() => {
        const nextTitle = titleDraft.trim();
        setTitleEditing(false);
        if (!nextTitle || nextTitle === initialTitleDraftRef.current.trim()) return;
        renameCurrentProject(nextTitle);
    }, [renameCurrentProject, titleDraft]);

    const cancelTitleEditing = useCallback(() => setTitleEditing(false), []);

    return {
        duplicateCurrentProject,
        titleDraft,
        setTitleDraft,
        titleEditing,
        startTitleEditing,
        finishTitleEditing,
        cancelTitleEditing,
    };
}
