import { create } from "zustand";
import { persist, type PersistStorage } from "zustand/middleware";
import { localForageStorageForScope } from "@/lib/localforage-storage";
import { CANVAS_HISTORY_STORE_KEY, type CanvasProject } from "@/stores/canvas/canvas-store-persistence";

export { CANVAS_HISTORY_STORE_KEY };

export type DeletedCanvasHistoryItem = {
    id: string;
    title: string;
    createdAt: string;
    updatedAt: string;
    deletedAt: string;
    nodeCount: number;
    coverUrl?: string;
    folderDeletionRevision?: number;
    /** 完整快照仅用于本地软删除恢复；旧历史记录可没有该字段。 */
    project?: CanvasProject;
};

type CanvasHistoryStore = {
    deletedProjects: DeletedCanvasHistoryItem[];
    recordDeletedProjects: (projects: CanvasProject[], folderDeletionRevision?: number) => void;
    removeDeletedHistoryItem: (id: string) => void;
    clearDeletedHistory: () => void;
};

const historyStorage: PersistStorage<CanvasHistoryStore> = {
    getItem: async (name) => {
        const value = await localForageStorageForScope().getItem(name);
        return value ? JSON.parse(value) : null;
    },
    setItem: (name, value) => localForageStorageForScope().setItem(name, JSON.stringify(value)),
    removeItem: (name) => localForageStorageForScope().removeItem(name),
};

export const useCanvasHistoryStore = create<CanvasHistoryStore>()(
    persist(
        (set) => ({
            deletedProjects: [],
            recordDeletedProjects: (projects, folderDeletionRevision) => {
                const now = new Date().toISOString();
                const newItems: DeletedCanvasHistoryItem[] = projects.map((p) => ({
                    id: p.id,
                    title: p.title || "未命名画布",
                    createdAt: p.createdAt || p.updatedAt || now,
                    updatedAt: p.updatedAt || now,
                    deletedAt: now,
                    nodeCount: p.nodes?.length || 0,
                    project: p,
                    ...(folderDeletionRevision === undefined ? {} : { folderDeletionRevision }),
                }));
                set((state) => {
                    const existingIds = new Set(newItems.map((item) => item.id));
                    const filtered = state.deletedProjects.filter((item) => !existingIds.has(item.id));
                    return {
                        deletedProjects: [...newItems, ...filtered].slice(0, 200),
                    };
                });
            },
            removeDeletedHistoryItem: (id) =>
                set((state) => ({
                    deletedProjects: state.deletedProjects.filter((item) => item.id !== id),
                })),
            clearDeletedHistory: () => set({ deletedProjects: [] }),
        }),
        {
            name: CANVAS_HISTORY_STORE_KEY,
            storage: historyStorage,
        },
    ),
);
