export type CanvasWorkspaceProjectRecord = {
    id: string;
    createdAt: string;
    updatedAt: string;
    workspaceProjectId?: string;
    folderId?: string;
    title?: string;
    canvasTitle?: string;
};

/** Use separate namespaces for library folders and legacy canvas owners. */
export function localCanvasProjectGroup(row: Pick<CanvasWorkspaceProjectRecord, "id" | "folderId" | "workspaceProjectId">) {
    const folder = row.folderId?.trim();
    return folder ? "folder:" + folder : "canvas:" + (row.workspaceProjectId?.trim() || row.id);
}

/** Open the most recently edited canvas in each active project. */
export function recentWorkspaceProjects<T extends CanvasWorkspaceProjectRecord & { archivedAt?: string }>(projects: readonly T[]) {
    const latest = new Map<string, T>();
    for (const project of projects) {
        if (project.archivedAt) continue;
        const key = localCanvasProjectGroup(project);
        const previous = latest.get(key);
        if (!previous || Date.parse(project.updatedAt) > Date.parse(previous.updatedAt)) latest.set(key, project);
    }
    return [...latest.values()].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || a.id.localeCompare(b.id));
}

const PLACEHOLDER_PROJECT_TITLES = new Set(["未命名项目", "未命名画布", "未命名工作区"]);

function isMeaningfulTitle(value: string | undefined): value is string {
    const trimmed = value?.trim();
    return Boolean(trimmed && !PLACEHOLDER_PROJECT_TITLES.has(trimmed));
}

/** Collect media nodes from a single canvas project before choosing a cover. */
export function previewNodesForWorkspaceProject<T extends CanvasWorkspaceProjectRecord & { nodes: Array<{ type: string; metadata?: { storageKey?: string; content?: string; previewContent?: string; videoPreview?: { content?: string; storageKey?: string } } }> }>(canvases: readonly T[], projectId: string): T["nodes"] {
    const target = canvases.find((canvas) => canvas.id === projectId);
    if (!target) return [];
    return target.nodes.filter((node) => (
        (node.type === "image" || node.type === "video")
        && Boolean(node.metadata?.storageKey || node.metadata?.content || node.metadata?.previewContent || node.metadata?.videoPreview?.content || node.metadata?.videoPreview?.storageKey)
    )) as T["nodes"];
}

/**
 * Resolve a readable display title for any canvas project, including legacy
 * multi-canvas records whose `title` was left as a placeholder while the
 * specific name lived in `canvasTitle` or on the legacy root canvas.
 */
export function resolveCanvasProjectDisplayTitle<T extends Pick<CanvasWorkspaceProjectRecord, "id" | "workspaceProjectId" | "title" | "canvasTitle">>(
    canvas: T | null | undefined,
    allCanvases?: readonly T[],
    fallback = "未命名项目",
): string {
    if (!canvas) return fallback;
    const ownTitle = canvas.title?.trim() || "";
    const explicitCanvasTitle = canvas.canvasTitle?.trim() || "";
    const legacyGroupId = canvas.workspaceProjectId?.trim();
    const isLegacyChild = Boolean(legacyGroupId && legacyGroupId !== canvas.id);
    if (!isLegacyChild) {
        if (isMeaningfulTitle(ownTitle)) return ownTitle;
        if (explicitCanvasTitle) return explicitCanvasTitle;
        return ownTitle || fallback;
    }
    if (isMeaningfulTitle(ownTitle)) {
        return ownTitle;
    }
    const rootTitle = allCanvases?.find((item) => item.id === legacyGroupId)?.title?.trim() || "";
    if (explicitCanvasTitle) {
        if (isMeaningfulTitle(rootTitle) && !explicitCanvasTitle.includes(rootTitle)) {
            return `${rootTitle} · ${explicitCanvasTitle}`;
        }
        return explicitCanvasTitle;
    }
    if (isMeaningfulTitle(rootTitle)) {
        return `${rootTitle} · 画布`;
    }
    return ownTitle || fallback;
}

export function resolveCanvasWorkspaceProjectTitle<T extends Pick<CanvasWorkspaceProjectRecord, "id" | "workspaceProjectId" | "title" | "canvasTitle">>(
    canvases: readonly T[],
    canvasId: string,
    fallback = "未命名项目",
): string {
    const current = canvases.find((canvas) => canvas.id === canvasId);
    return resolveCanvasProjectDisplayTitle(current, canvases, fallback);
}

/** Legacy groups keep their archive boundary. A library folder alone
 * does not implicitly archive neighbouring canvases. */
export function canvasIdsForWorkspaceProjects<T extends CanvasWorkspaceProjectRecord>(canvases: readonly T[], ids: readonly string[]): string[] {
    const selected = new Set(ids);
    const owner = (row: T) => row.workspaceProjectId?.trim() || row.id;
    const groups = new Set(canvases.filter(row => selected.has(row.id)).map(owner));
    return canvases.filter(row => groups.has(owner(row))).sort((a, b) => {
        if (owner(a) === owner(b)) {
            if (a.id === owner(a)) return -1;
            if (b.id === owner(b)) return 1;
        }
        return a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
    }).map(row => row.id);
}

export function resolveWorkspaceExportCanvasIds<T extends CanvasWorkspaceProjectRecord & { folderId?: string }>(canvases: readonly T[], ids: readonly string[]): string[] {
    const selected = new Set(ids);
    const folders = new Set(canvases.filter(row => selected.has(row.id) && row.folderId).map(row => row.folderId));
    const siblings = canvases.filter(row => row.folderId && folders.has(row.folderId));
    return [...new Set([...canvasIdsForWorkspaceProjects(canvases, [...ids, ...siblings.map(row => row.id)]), ...ids.filter(Boolean)])];
}
