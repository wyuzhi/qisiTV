import { isDesktopShellOrigin } from "@/lib/desktop-shell";
import { localAssetToInsertPayload, type InsertAssetPayload } from "@/lib/canvas/asset-insert-payload";
import { apiBaseURL, compactApiParams, http } from "@/services/api/request";
import { canUseSameOriginResourceAsset, MEDIA_TICKET_REFRESH_MARGIN_MS, type ResolvedMediaStream } from "@/services/media-asset-url";
import { getDesktopBootSnapshot } from "@/services/workspace-startup-state";
import type { Asset } from "@/stores/use-asset-store";

export type LocalMountKind = "image" | "video" | "audio";
export type LocalMountSort = "mtime_desc" | "name_asc" | "size_desc";

export type LocalMountView = {
    id: string;
    name: string;
    rootPath: string;
    online: boolean;
    scanning: boolean;
    itemCount: number;
    lastScannedAt?: string;
    lastScanError?: string;
    createdAt: string;
    updatedAt: string;
};

export type LocalMountListResponse = {
    mounts: LocalMountView[];
    desktopPickerAvailable: boolean;
    serverAllowlistEnabled: boolean;
};

type LocalMountMutationResponse = {
    mount: LocalMountView;
};

export type LocalMountFolder = {
    path: string;
    name: string;
    parentPath: string;
    directCount?: number;
    itemCount: number;
};

export type LocalMountFoldersResponse = {
    folders: LocalMountFolder[];
    online: boolean;
    scanning: boolean;
};

export type LocalMountItem = {
    itemId: string;
    mountId: string;
    relPath: string;
    relDir: string;
    name: string;
    ext: string;
    kind: LocalMountKind;
    mimeType: string;
    sizeBytes: number;
    mtimeNs: number;
    previewUrl?: string;
};

export type LocalMountItemsResponse = {
    items: LocalMountItem[];
    total: number;
    page: number;
    pageSize: number;
    hasMore: boolean;
    kindCounts: Record<string, number>;
    online: boolean;
    scanning: boolean;
};

export type LocalMountMaterializeResult = {
    resourceId: string;
    storageKey: string;
    assetId?: string;
    url: string;
    kind: LocalMountKind;
    mimeType: string;
    title: string;
    width?: number;
    height?: number;
    durationMs?: number;
    hasAudio?: boolean;
    size: number;
    deduplicated: boolean;
};

export type LocalMountMediaTicketResponse = {
    ticket: string;
    path: string;
    expiresAt: string;
    mimeType: string;
    size: number;
    variant: string;
};

export type ListLocalMountItemsParams = {
    page?: number;
    pageSize?: number;
    folder?: string;
    kind?: string;
    query?: string;
    sort?: LocalMountSort;
};

export const LOCAL_MOUNTS_QUERY_KEY = ["local-mounts"] as const;

export function localMountFoldersQueryKey(mountId: string) {
    return ["local-mounts", "folders", mountId] as const;
}

export function localMountItemsQueryKey(mountId: string, params: ListLocalMountItemsParams) {
    return [
        "local-mounts",
        "items",
        mountId,
        params.page ?? 1,
        params.pageSize ?? 40,
        params.folder ?? "",
        params.kind ?? "",
        params.query ?? "",
        params.sort ?? "mtime_desc",
    ] as const;
}

/** 保持同一挂载目录翻页期间的占位数据，集中持有 queryKey 中 mountId 位置避免调用处下标漂移。 */
export function keepSameLocalMountPlaceholderData(mountId: string) {
    return <T,>(previousData: T | undefined, previousQuery?: { queryKey?: readonly unknown[] }): T | undefined =>
        previousQuery?.queryKey?.[2] === mountId ? previousData : undefined;
}

export function listLocalMounts(signal?: AbortSignal) {
    return http.get<LocalMountListResponse>("/local-mounts", { signal, timeout: 10_000 });
}

export async function createLocalMount(payload: { dirToken?: string; path?: string; name?: string }): Promise<LocalMountView> {
    const res = await http.post<LocalMountMutationResponse>("/local-mounts", payload, { timeout: 15_000 });
    return res.mount;
}

export async function renameLocalMount(id: string, name: string): Promise<LocalMountView> {
    const res = await http.patch<LocalMountMutationResponse>(`/local-mounts/${encodeURIComponent(id)}`, { name }, { timeout: 10_000 });
    return res.mount;
}

export function deleteLocalMount(id: string) {
    return http.delete<{ ok: boolean }>(`/local-mounts/${encodeURIComponent(id)}`, { timeout: 10_000 });
}

export async function rescanLocalMount(id: string): Promise<LocalMountView> {
    const res = await http.post<LocalMountMutationResponse>(`/local-mounts/${encodeURIComponent(id)}/rescan`, {}, { timeout: 15_000 });
    return res.mount;
}

export function listLocalMountFolders(id: string, signal?: AbortSignal) {
    return http.get<LocalMountFoldersResponse>(`/local-mounts/${encodeURIComponent(id)}/folders`, { signal, timeout: 10_000 });
}

export function listLocalMountItems(id: string, params: ListLocalMountItemsParams = {}, signal?: AbortSignal) {
    return http.get<LocalMountItemsResponse>(`/local-mounts/${encodeURIComponent(id)}/items`, {
        params: compactApiParams({
            page: params.page,
            pageSize: params.pageSize,
            folder: params.folder || undefined,
            kind: params.kind && params.kind !== "all" ? params.kind : undefined,
            query: params.query?.trim() || undefined,
            sort: params.sort || undefined,
        }),
        signal,
        timeout: 10_000,
    });
}

export function materializeLocalMountItem(
    mountId: string,
    itemId: string,
    opts?: { addToLibrary?: boolean; signal?: AbortSignal },
) {
    return http.post<LocalMountMaterializeResult>(
        `/local-mounts/${encodeURIComponent(mountId)}/items/${encodeURIComponent(itemId)}/materialize`,
        { addToLibrary: Boolean(opts?.addToLibrary) },
        { signal: opts?.signal, timeout: 0 },
    );
}

function sameOriginAssetApiPrefix(): string {
    if (typeof window !== "undefined" && isDesktopShellOrigin(window.location)) {
        return "/api";
    }
    return String(apiBaseURL || "/api").replace(/\/+$/u, "");
}

function resolveLoopbackMediaOrigin(): string {
    const base = String(apiBaseURL || "").trim();
    if (/^https?:\/\//iu.test(base)) {
        try {
            const parsed = new URL(base);
            const host = parsed.hostname.toLowerCase();
            if (host === "127.0.0.1" || host === "localhost" || host === "::1") {
                return parsed.origin;
            }
        } catch {
            return "";
        }
    }
    if (typeof window !== "undefined") {
        const host = String(window.location?.hostname || "").toLowerCase();
        if (host === "127.0.0.1" || host === "localhost" || host === "::1") {
            return window.location.origin;
        }
    }
    return "";
}

export function localMountItemAssetPath(
    mountId: string,
    item: Pick<LocalMountItem, "itemId" | "mtimeNs">,
    variant: "preview" | "poster" | "original",
    width: 256 | 512 | 1024 = 512,
): string {
    const query = new URLSearchParams({ variant });
    if (variant === "preview") {
        query.set("w", String(width));
    }
    if (item.mtimeNs) {
        query.set("v", String(item.mtimeNs));
    }
    return `/local-mounts/${encodeURIComponent(mountId)}/items/${encodeURIComponent(item.itemId)}/asset?${query.toString()}`;
}

export function localMountItemDirectAssetUrl(
    mountId: string,
    item: Pick<LocalMountItem, "itemId" | "mtimeNs">,
    variant: "preview" | "poster" | "original",
    width: 256 | 512 | 1024 = 512,
): string {
    return `${sameOriginAssetApiPrefix()}${localMountItemAssetPath(mountId, item, variant, width)}`;
}

type CachedMountTicket = {
    url: string;
    mimeType: string;
    expiresAtMs: number;
};

const mountTicketCache = new Map<string, CachedMountTicket>();
const mountTicketInFlight = new Map<string, Promise<ResolvedMediaStream>>();

export function clearLocalMountMediaTicketCache() {
    mountTicketCache.clear();
    mountTicketInFlight.clear();
}

export async function resolveLocalMountMediaStream(
    mountId: string,
    item: Pick<LocalMountItem, "itemId" | "mtimeNs">,
    signal?: AbortSignal,
): Promise<ResolvedMediaStream> {
    const bootSnapshot = getDesktopBootSnapshot();
    if (bootSnapshot.transportMode === "same-origin-fallback" && canUseSameOriginResourceAsset()) {
        return {
            url: localMountItemDirectAssetUrl(mountId, item, "original"),
            compatible: false,
            mode: "same-origin-fallback",
        };
    }

    const cacheKey = `${mountId}:${item.itemId}:${item.mtimeNs}`;
    const cached = mountTicketCache.get(cacheKey);
    if (cached && cached.expiresAtMs - Date.now() > MEDIA_TICKET_REFRESH_MARGIN_MS) {
        return {
            url: cached.url,
            compatible: false,
            mode: "loopback-ticket",
            mimeType: cached.mimeType,
            expiresAtMs: cached.expiresAtMs,
        };
    }

    const existing = !signal ? mountTicketInFlight.get(cacheKey) : undefined;
    if (existing) return existing;

    const task = (async (): Promise<ResolvedMediaStream> => {
        const res = await http.post<LocalMountMediaTicketResponse>(
            `/local-mounts/${encodeURIComponent(mountId)}/items/${encodeURIComponent(item.itemId)}/media-ticket`,
            {},
            { signal, timeout: 10_000 },
        );
        if (!res?.ticket || !res.path) {
            throw new Error("媒体流票据无效");
        }
        const origin = resolveLoopbackMediaOrigin();
        const url = origin ? `${origin}${res.path}` : res.path;
        const expiresAtMs = Date.parse(res.expiresAt) || Date.now() + 15 * 60 * 1000;
        mountTicketCache.set(cacheKey, {
            url,
            mimeType: res.mimeType || "",
            expiresAtMs,
        });
        return {
            url,
            compatible: false,
            mode: "loopback-ticket",
            mimeType: res.mimeType,
            expiresAtMs,
        };
    })().finally(() => {
        if (mountTicketInFlight.get(cacheKey) === task) {
            mountTicketInFlight.delete(cacheKey);
        }
    });

    if (!signal) {
        mountTicketInFlight.set(cacheKey, task);
    }
    return task;
}

export type MaterializedLocalMountAsset = Extract<Asset, { kind: "image" | "video" | "audio" }>;

export function materializedLocalMountToAsset(result: LocalMountMaterializeResult): MaterializedLocalMountAsset {
    const now = new Date().toISOString();
    const id = result.assetId?.trim() || `lm-${result.resourceId}`;
    const common = {
        id,
        title: result.title || "本地素材",
        coverUrl: result.kind === "image" ? result.url : "",
        category: "other" as const,
        tags: [] as string[],
        status: "confirmed" as const,
        source: "local-mount",
        createdAt: now,
        updatedAt: now,
    };
    if (result.kind === "video") {
        return {
            ...common,
            kind: "video",
            data: {
                url: result.url,
                storageKey: result.storageKey,
                width: result.width ?? 0,
                height: result.height ?? 0,
                durationMs: result.durationMs,
                hasAudio: result.hasAudio,
                bytes: result.size ?? 0,
                mimeType: result.mimeType || "video/mp4",
            },
        };
    }
    if (result.kind === "audio") {
        return {
            ...common,
            kind: "audio",
            data: {
                url: result.url,
                storageKey: result.storageKey,
                durationMs: result.durationMs,
                bytes: result.size ?? 0,
                mimeType: result.mimeType || "audio/mpeg",
            },
        };
    }
    return {
        ...common,
        kind: "image",
        data: {
            dataUrl: result.url,
            storageKey: result.storageKey,
            width: result.width ?? 0,
            height: result.height ?? 0,
            bytes: result.size ?? 0,
            mimeType: result.mimeType || "image/png",
        },
    };
}

export function materializedLocalMountToInsertPayload(result: LocalMountMaterializeResult): InsertAssetPayload {
    return localAssetToInsertPayload(materializedLocalMountToAsset(result));
}

export function formatLocalMountBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
    const units = ["B", "KB", "MB", "GB", "TB"];
    let value = bytes;
    let idx = 0;
    while (value >= 1024 && idx < units.length - 1) {
        value /= 1024;
        idx += 1;
    }
    return `${value >= 10 || idx === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[idx]}`;
}

export function localMountKindLabel(kind: LocalMountKind): string {
    if (kind === "video") return "视频";
    if (kind === "audio") return "音频";
    return "图片";
}
