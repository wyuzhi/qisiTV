import { useSyncExternalStore } from "react";

import { resolveCanvasProjectDisplayTitle, type CanvasWorkspaceProjectRecord } from "@/lib/canvas/canvas-workspace-project";
import { getActiveUserScope, onStorageNamespaceChange, scopedLocalStorage } from "@/lib/user-scope";
import type { CanvasFolder } from "@/stores/canvas/use-canvas-store";

export type ProjectCanvasSortMode = "name" | "updated" | "created";

const SORT_MODE_STORAGE_KEY = "workspace_project_canvas_sort_modes";
const EXPANDED_PROJECTS_STORAGE_KEY = "workspace_sidebar_expanded_projects";

const naturalCollator = new Intl.Collator("zh-CN", {
    numeric: true,
    sensitivity: "base",
});

export function projectCanvasSortModeLabel(mode: ProjectCanvasSortMode): string {
    if (mode === "updated") return "按最近修改";
    if (mode === "created") return "按创建时间";
    return "按名称序号";
}

export function compareNaturalTitles(left: string, right: string): number {
    return naturalCollator.compare(left.trim(), right.trim());
}

type SortableCanvas = Pick<CanvasWorkspaceProjectRecord, "id" | "workspaceProjectId" | "title" | "canvasTitle" | "createdAt" | "updatedAt">;

function timestampMs(value: string | undefined): number {
    if (!value) return 0;
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : 0;
}

/**
 * 项目内画布统一排序：默认按名称自然序（第 1 集 → 第 2 集 → 第 10 集 → 第 100 集），
 * 也支持按最近修改或创建时间排序。同分按创建时间与 ID 稳定兜底，避免列表跳动。
 */
export function sortCanvasesInProject<T extends SortableCanvas>(
    canvases: readonly T[],
    mode: ProjectCanvasSortMode,
    allCanvases?: readonly SortableCanvas[],
): T[] {
    const scope = allCanvases ?? canvases;
    return canvases.slice().sort((a, b) => {
        if (mode === "updated") {
            const diff = timestampMs(b.updatedAt) - timestampMs(a.updatedAt);
            if (diff !== 0) return diff;
        } else if (mode === "created") {
            const diff = timestampMs(a.createdAt) - timestampMs(b.createdAt);
            if (diff !== 0) return diff;
        } else {
            const titleA = resolveCanvasProjectDisplayTitle(a, scope);
            const titleB = resolveCanvasProjectDisplayTitle(b, scope);
            const diff = compareNaturalTitles(titleA, titleB);
            if (diff !== 0) return diff;
        }
        const createdDiff = timestampMs(a.createdAt) - timestampMs(b.createdAt);
        if (createdDiff !== 0) return createdDiff;
        return a.id.localeCompare(b.id);
    });
}

type SequencePattern = {
    regex: RegExp;
    format: (prefix: string, nextNum: number, width: number, suffix: string) => string;
};

const SEQUENCE_PATTERNS: readonly SequencePattern[] = [
    // 第 01 集 / 第1集 / 第 12 集 · 宴会
    {
        regex: /^(第\s*)(\d+)(\s*[集话章幕场])/,
        format: (prefix, next, width, suffix) => `${prefix}${String(next).padStart(width, "0")}${suffix}`,
    },
    // EP 01 / EP01 / Episode 12
    {
        regex: /^((?:EP|Episode|E)\s*)(\d+)\b/i,
        format: (prefix, next, width) => `${prefix}${String(next).padStart(width, "0")}`,
    },
    // 分镜 01 / 画布 01 / 场景 1
    {
        regex: /^((?:画布|分镜|场景|章节|镜头)\s*)(\d+)/,
        format: (prefix, next, width) => `${prefix}${String(next).padStart(width, "0")}`,
    },
];

/**
 * 为项目下新建的画布推断顺延标题：
 * - 项目里已有「第 01 集 … 第 06 集」时，自动给出「第 07 集」；
 * - 已有「EP03」时给出「EP04」；
 * - 否则给出「画布 N」，保证批量建集时不用反复手动改号。
 */
export function suggestNextCanvasTitleInProject<T extends SortableCanvas>(
    canvasesInProject: readonly T[],
    allCanvases?: readonly SortableCanvas[],
): string {
    const scope = allCanvases ?? canvasesInProject;
    const titles = canvasesInProject.map((item) => resolveCanvasProjectDisplayTitle(item, scope).trim());
    for (const pattern of SEQUENCE_PATTERNS) {
        let bestNum = 0;
        let bestPrefix = "";
        let bestSuffix = "";
        let bestWidth = 0;
        for (const title of titles) {
            const match = pattern.regex.exec(title);
            if (!match) continue;
            const rawDigits = match[2] || "";
            const num = Number.parseInt(rawDigits, 10);
            if (!Number.isFinite(num) || num < bestNum) continue;
            bestNum = num;
            bestPrefix = match[1] || "";
            bestWidth = rawDigits.startsWith("0") ? rawDigits.length : 1;
            bestSuffix = match[3] || "";
        }
        if (bestNum > 0) {
            return pattern.format(bestPrefix, bestNum + 1, bestWidth, bestSuffix);
        }
    }
    return `画布 ${canvasesInProject.length + 1}`;
}

export type ProjectCanvasGroup<T> = {
    folder: CanvasFolder;
    canvases: T[];
    latestUpdatedAtMs: number;
};

/**
 * 将活跃画布按项目（CanvasLibraryFolder）归组；指向已删除或未知 folderId 的画布自动降级为未分组，
 * 避免任何画布在侧栏或切换器中失踪。
 */
export function groupCanvasesByProject<T extends SortableCanvas & { folderId?: string }>(
    folders: readonly CanvasFolder[],
    canvases: readonly T[],
    options: {
        sortModeForFolder?: (folderId: string) => ProjectCanvasSortMode;
        allCanvases?: readonly SortableCanvas[];
    } = {},
): {
    projectGroups: ProjectCanvasGroup<T>[];
    ungroupedCanvases: T[];
} {
    const folderIds = new Set(folders.map((folder) => folder.id));
    const bucketByFolder = new Map<string, T[]>();
    const ungroupedCanvases: T[] = [];

    for (const canvas of canvases) {
        const fid = canvas.folderId?.trim();
        if (fid && folderIds.has(fid)) {
            const list = bucketByFolder.get(fid);
            if (list) list.push(canvas);
            else bucketByFolder.set(fid, [canvas]);
        } else {
            ungroupedCanvases.push(canvas);
        }
    }

    const allScope = options.allCanvases ?? canvases;
    const projectGroups: ProjectCanvasGroup<T>[] = folders.map((folder) => {
        const rawMembers = bucketByFolder.get(folder.id) ?? [];
        const sortMode = options.sortModeForFolder?.(folder.id) ?? "name";
        const members = sortCanvasesInProject(rawMembers, sortMode, allScope);
        let latestUpdatedAtMs = timestampMs(folder.updatedAt);
        for (const item of members) {
            const ms = timestampMs(item.updatedAt);
            if (ms > latestUpdatedAtMs) latestUpdatedAtMs = ms;
        }
        return {
            folder,
            canvases: members,
            latestUpdatedAtMs,
        };
    });

    projectGroups.sort((a, b) => b.latestUpdatedAtMs - a.latestUpdatedAtMs || a.folder.id.localeCompare(b.folder.id));
    return { projectGroups, ungroupedCanvases };
}

/**
 * 侧栏项目树展开态单一真源：渲染与点击切换共用同一默认规则，避免浏览非首项项目时首击失效。
 */
export function resolveSidebarFolderExpanded(
    expandedMap: Readonly<Record<string, boolean>>,
    folderId: string,
    activeCanvasFolderId: string,
    firstFolderId: string,
): boolean {
    if (folderId in expandedMap) return Boolean(expandedMap[folderId]);
    if (activeCanvasFolderId) return folderId === activeCanvasFolderId;
    return folderId === firstFolderId;
}

// 排序偏好单一真相源：侧栏、画布顶栏切换器与项目库页共享同一订阅缓存，修改任一处同屏立即同步。
const sortModeListeners = new Set<() => void>();
let cachedSortScope = "";
let cachedSortRaw: string | null | undefined;
let cachedSortSnapshot: Record<string, ProjectCanvasSortMode> = {};

function parseSortModesRaw(raw: string | null): Record<string, ProjectCanvasSortMode> {
    if (!raw) return {};
    try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (!parsed || typeof parsed !== "object") return {};
        const result: Record<string, ProjectCanvasSortMode> = {};
        for (const [key, value] of Object.entries(parsed)) {
            if (value === "name" || value === "updated" || value === "created") {
                result[key] = value;
            }
        }
        return result;
    } catch {
        return {};
    }
}

export function readProjectSortModes(): Record<string, ProjectCanvasSortMode> {
    const scope = getActiveUserScope();
    let raw: string | null = null;
    try {
        raw = scopedLocalStorage.getItem(SORT_MODE_STORAGE_KEY);
    } catch {
        return cachedSortSnapshot;
    }
    if (scope === cachedSortScope && raw === cachedSortRaw) {
        return cachedSortSnapshot;
    }
    cachedSortScope = scope;
    cachedSortRaw = raw;
    cachedSortSnapshot = parseSortModesRaw(raw);
    return cachedSortSnapshot;
}

export function writeProjectSortMode(folderId: string, mode: ProjectCanvasSortMode): Record<string, ProjectCanvasSortMode> {
    const current = readProjectSortModes();
    if (current[folderId] === mode) return current;
    const next: Record<string, ProjectCanvasSortMode> = { ...current, [folderId]: mode };
    const serialized = JSON.stringify(next);
    cachedSortScope = getActiveUserScope();
    cachedSortSnapshot = next;
    try {
        scopedLocalStorage.setItem(SORT_MODE_STORAGE_KEY, serialized);
        cachedSortRaw = scopedLocalStorage.getItem(SORT_MODE_STORAGE_KEY);
    } catch {
        cachedSortRaw = null;
        // 仅影响本机排序偏好记忆，不阻塞操作。
    }
    for (const listener of sortModeListeners) {
        listener();
    }
    return next;
}

export function subscribeProjectSortModes(listener: () => void): () => void {
    sortModeListeners.add(listener);
    const unsubscribeNamespace = onStorageNamespaceChange(() => {
        cachedSortRaw = undefined;
        listener();
    });
    const handleStorage = (event: StorageEvent) => {
        if (!event.key || event.key.includes(SORT_MODE_STORAGE_KEY)) {
            cachedSortRaw = undefined;
            listener();
        }
    };
    if (typeof window !== "undefined") {
        window.addEventListener("storage", handleStorage);
    }
    return () => {
        sortModeListeners.delete(listener);
        unsubscribeNamespace();
        if (typeof window !== "undefined") {
            window.removeEventListener("storage", handleStorage);
        }
    };
}

export function useProjectCanvasSortModes(): Record<string, ProjectCanvasSortMode> {
    return useSyncExternalStore(subscribeProjectSortModes, readProjectSortModes, readProjectSortModes);
}

export function readSidebarExpandedProjects(): Record<string, boolean> {
    try {
        const raw = scopedLocalStorage.getItem(EXPANDED_PROJECTS_STORAGE_KEY);
        if (!raw) return {};
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (!parsed || typeof parsed !== "object") return {};
        const result: Record<string, boolean> = {};
        for (const [key, value] of Object.entries(parsed)) {
            if (typeof value === "boolean") result[key] = value;
        }
        return result;
    } catch {
        return {};
    }
}

export function writeSidebarExpandedProjects(map: Record<string, boolean>): void {
    try {
        scopedLocalStorage.setItem(EXPANDED_PROJECTS_STORAGE_KEY, JSON.stringify(map));
    } catch {
        // 仅本机展开态偏好。
    }
}
