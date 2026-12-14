import { describe, expect, test } from "bun:test";

import {
    previewNodesForWorkspaceProject,
    resolveCanvasProjectDisplayTitle,
    resolveCanvasWorkspaceProjectTitle,
} from "@/lib/canvas/canvas-workspace-project";
import { useCanvasStore, withCanvasStorePersistenceSuppressed } from "@/stores/canvas/use-canvas-store";

type CanvasRecord = {
    id: string;
    title: string;
    canvasTitle?: string;
    createdAt: string;
    updatedAt: string;
    workspaceProjectId?: string;
};

const canvas = (id: string, createdAt: string, overrides: Partial<CanvasRecord> = {}): CanvasRecord => ({
    id,
    title: id,
    createdAt,
    updatedAt: createdAt,
    ...overrides,
});

describe("single-canvas workspace projects (1 canvas = 1 project)", () => {
    test("resolves readable titles for standalone, legacy root, and legacy child canvases", () => {
        const root = canvas("project-a", "2026-01-01T00:00:00.000Z", { title: "雨夜侦探", workspaceProjectId: "project-a" });
        const legacyChild = canvas("canvas-a2", "2026-01-02T00:00:00.000Z", {
            title: "未命名画布",
            canvasTitle: "第 2 集",
            workspaceProjectId: "project-a",
        });
        const legacyUntitledRoot = canvas("project-b", "2026-01-03T00:00:00.000Z", {
            title: "未命名项目",
            canvasTitle: "第一幕",
            workspaceProjectId: "project-b",
        });
        const all = [root, legacyChild, legacyUntitledRoot];

        expect(resolveCanvasProjectDisplayTitle(root, all)).toBe("雨夜侦探");
        expect(resolveCanvasProjectDisplayTitle(legacyChild, all)).toBe("雨夜侦探 · 第 2 集");
        expect(resolveCanvasProjectDisplayTitle(legacyUntitledRoot, all)).toBe("第一幕");
        expect(resolveCanvasWorkspaceProjectTitle(all, "canvas-a2")).toBe("雨夜侦探 · 第 2 集");
        expect(resolveCanvasWorkspaceProjectTitle(all, "project-b")).toBe("第一幕");
        expect(resolveCanvasWorkspaceProjectTitle(all, "missing")).toBe("未命名项目");
    });

    test("keeps cover preview media scoped strictly to the target canvas id", () => {
        const root = canvas("project-a", "2026-01-01T00:00:00.000Z", { workspaceProjectId: "project-a" });
        const legacyChild = canvas("canvas-a2", "2026-01-02T00:00:00.000Z", { workspaceProjectId: "project-a" });
        const childImage = { type: "image", metadata: { content: "https://example.com/a2.png" } };

        expect(previewNodesForWorkspaceProject([
            { ...root, nodes: [] },
            { ...legacyChild, nodes: [childImage] },
        ], root.id)).toEqual([]);
        expect(previewNodesForWorkspaceProject([
            { ...root, nodes: [] },
            { ...legacyChild, nodes: [childImage] },
        ], legacyChild.id)).toEqual([childImage]);
    });

    test("renaming a legacy child canvas updates its own title and clears legacy canvasTitle", () => {
        const previousProjects = useCanvasStore.getState().projects;
        try {
            let childId = "";
            withCanvasStorePersistenceSuppressed(() => {
                useCanvasStore.setState({ projects: [] });
                const rootId = useCanvasStore.getState().createProject("老剧集");
                childId = useCanvasStore.getState().createProject("未命名画布", undefined, rootId);
                useCanvasStore.getState().updateProject(childId, { canvasTitle: "第二集" });
                useCanvasStore.getState().renameProject(childId, "第二集正式版");
            });
            const renamed = useCanvasStore.getState().projects.find((item) => item.id === childId);
            expect(renamed?.title).toBe("第二集正式版");
            expect(renamed?.canvasTitle).toBeUndefined();
        } finally {
            withCanvasStorePersistenceSuppressed(() => useCanvasStore.setState({ projects: previousProjects }));
        }
    });
});
