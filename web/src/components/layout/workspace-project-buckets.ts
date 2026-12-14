import { scopedLocalStorage } from "@/lib/user-scope";
import type { CanvasProject } from "@/stores/canvas/use-canvas-store";
import type { WorkspaceProjectActivity } from "@/stores/use-workspace-multi-project-store";

export type SidebarProjectGroupBy = "project" | "time" | "status";

export type ProjectBucket = {
    key: string;
    label: string;
    showCount?: boolean;
    projects: CanvasProject[];
};

const GROUP_BY_STORAGE_KEY = "workspace_sidebar_projects_group_by";

export function readStoredSidebarGroupBy(): SidebarProjectGroupBy {
    const raw = scopedLocalStorage.getItem(GROUP_BY_STORAGE_KEY);
    if (raw === "status" || raw === "time" || raw === "project") return raw;
    return "project";
}

export function writeStoredSidebarGroupBy(next: SidebarProjectGroupBy): void {
    scopedLocalStorage.setItem(GROUP_BY_STORAGE_KEY, next);
}

export function timeBucketFor(updatedAt: string, now: Date): { key: string; label: string; order: number } {
    const parsed = new Date(updatedAt);
    if (Number.isNaN(parsed.getTime())) {
        return { key: "time:earlier", label: "更早", order: 4 };
    }
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const startOfTarget = new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate()).getTime();
    const diffDays = Math.floor((startOfToday - startOfTarget) / 86_400_000);
    if (diffDays <= 0) return { key: "time:today", label: "今天", order: 1 };
    if (diffDays === 1) return { key: "time:yesterday", label: "昨天", order: 2 };
    if (diffDays < 7) return { key: "time:week", label: "近 7 天", order: 3 };
    return { key: "time:earlier", label: "更早", order: 4 };
}

export function buildTimeBuckets(
    projects: CanvasProject[],
    options: { includeLive?: boolean; liveProjects?: CanvasProject[]; idleCap?: number } = {},
): ProjectBucket[] {
    const liveAll = options.includeLive ? (options.liveProjects ?? []) : [];
    const liveIds = new Set(liveAll.map((project) => project.id));
    const idleAll = projects.filter((project) => !liveIds.has(project.id));
    const idleCapped = options.idleCap !== undefined ? idleAll.slice(0, options.idleCap) : idleAll;

    if (liveAll.length === 0 && idleCapped.length === 0) return [];

    const timeMap = new Map<string, { label: string; order: number; projects: CanvasProject[] }>();
    const now = new Date();

    for (const project of idleCapped) {
        const bucket = timeBucketFor(project.updatedAt, now);
        const existing = timeMap.get(bucket.key);
        if (existing) existing.projects.push(project);
        else timeMap.set(bucket.key, { label: bucket.label, order: bucket.order, projects: [project] });
    }

    const buckets: ProjectBucket[] = [];
    if (liveAll.length > 0) {
        buckets.push({ key: "time:live", label: "进行中", showCount: true, projects: liveAll });
    }
    const sortedTimeBuckets = [...timeMap.entries()].sort((a, b) => a[1].order - b[1].order);
    for (const [key, entry] of sortedTimeBuckets) {
        buckets.push({ key, label: entry.label, projects: entry.projects });
    }
    return buckets;
}

export function buildStatusBuckets(
    projects: CanvasProject[],
    onlyActive: boolean,
    activityByProject: ReadonlyMap<string, WorkspaceProjectActivity>,
): ProjectBucket[] {
    const liveAll = projects.filter((project) => Boolean(activityByProject.get(project.id)?.isLive));
    const liveIds = new Set(liveAll.map((project) => project.id));
    const idleCapped = onlyActive
        ? []
        : projects.filter((project) => !liveIds.has(project.id)).slice(0, 14);
    if (liveAll.length === 0 && idleCapped.length === 0) return [];

    const approval: CanvasProject[] = [];
    const running: CanvasProject[] = [];
    const unread: CanvasProject[] = [];
    const rest: CanvasProject[] = [];

    for (const project of liveAll) {
        const activity = activityByProject.get(project.id);
        if (activity?.hasApproval) approval.push(project);
        else running.push(project);
    }
    for (const project of idleCapped) {
        const activity = activityByProject.get(project.id);
        if (activity?.unread) unread.push(project);
        else rest.push(project);
    }

    const hasLiveBucket = approval.length > 0 || running.length > 0 || unread.length > 0;
    const buckets: ProjectBucket[] = [];
    if (approval.length > 0) buckets.push({ key: "status:approval", label: "待确认", showCount: true, projects: approval });
    if (running.length > 0) buckets.push({ key: "status:running", label: "进行中", showCount: true, projects: running });
    if (unread.length > 0) buckets.push({ key: "status:unread", label: "刚完成", showCount: true, projects: unread });
    if (rest.length > 0) buckets.push({ key: "status:rest", label: hasLiveBucket ? "其余" : "全部项目", projects: rest });
    return buckets;
}
