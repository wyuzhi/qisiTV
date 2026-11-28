import { apiBaseURL, apiClient, http } from "@/services/api/request";
import { isBrowserWorkspace } from "@/services/browser-workspace";
import { isDesktopStreamingAvailable, subscribeDesktopBootSnapshot } from "@/services/workspace-startup-state";

export type CanvasNodeRef = {
    id: string;
    type?: string;
    title?: string;
};

export type ExternalCanvasWrite = {
    opId: string;
    canvasId: string;
    op: string;
    callerKind: string;
    clientId?: string;
    clientLabel: string;
    turnId?: string;
    revisionBefore: number;
    revisionAfter: number;
    createdNodeIds?: string[];
    updatedNodeIds?: string[];
    deletedNodeIds?: string[];
    changedNodeIds: string[];
    createdEdgeIds?: string[];
    deletedEdgeIds?: string[];
    timelineUpdated?: boolean;
    documentUpdated?: boolean;
    modifiedNodes?: CanvasNodeRef[];
    summary: string;
    undone?: boolean;
    undoneRevision?: number;
    createdAt: string;
    updatedAt?: string;
};

export type ExternalCanvasWriteUndoResult = {
    canvasId: string;
    opId: string;
    clientId?: string;
    clientLabel: string;
    revision: number;
    restoredNodeIds: string[];
    undone: boolean;
    write?: ExternalCanvasWrite;
};

const externalCanvasEventListeners = new Set<(canvasId: string) => void>();

export function notifyExternalCanvasEvent(canvasId: string) {
    if (!canvasId) return;
    for (const listener of externalCanvasEventListeners) {
        listener(canvasId);
    }
}

export function subscribeExternalCanvasEvent(listener: (canvasId: string) => void) {
    externalCanvasEventListeners.add(listener);
    return () => {
        externalCanvasEventListeners.delete(listener);
    };
}

export async function fetchExternalCanvasWrites(canvasId: string): Promise<ExternalCanvasWrite[]> {
    if (!canvasId) return [];
    const res = await http.get<{ writes?: ExternalCanvasWrite[]; items?: ExternalCanvasWrite[] }>("/ops/external-writes", {
        params: { canvasId },
    });
    if (Array.isArray(res?.writes)) return res.writes;
    return Array.isArray(res?.items) ? res.items : [];
}

export async function undoExternalCanvasWrite(canvasId: string, opId: string): Promise<ExternalCanvasWriteUndoResult> {
    return http.post<ExternalCanvasWriteUndoResult>(`/ops/external-writes/${encodeURIComponent(opId)}/undo`, {
        canvasId,
    });
}

export type CanvasEventsStreamOptions = {
    onConnectionChange?: (connected: boolean) => void;
};

function parseRevisionFromEventData(raw: string): number | undefined {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    try {
        const parsed = JSON.parse(trimmed) as { revision?: unknown };
        return typeof parsed?.revision === "number" && Number.isFinite(parsed.revision) ? parsed.revision : undefined;
    } catch {
        return undefined;
    }
}

/**
 * 订阅画布实时更新事件（SSE）。
 * 浏览器 http: 环境且未配置桌面端 Token 时优先使用原生 EventSource；
 * Wails 桌面环境（wails: 协议或携带 X-Desktop-Token）使用流式 fetch，确保桌面版外部改动实时推送（消除 4 秒轮询延迟）。
 */
export function subscribeCanvasEventsStream(
    projectId: string,
    onUpdate: (revision?: number) => void,
    options?: CanvasEventsStreamOptions,
): () => void {
    if (typeof window === "undefined" || !projectId || isBrowserWorkspace()) return () => {};

    let activeStop: (() => void) | null = null;
    const syncTransport = () => {
        if (!isDesktopStreamingAvailable()) {
            if (activeStop) {
                activeStop();
                activeStop = null;
            }
            options?.onConnectionChange?.(false);
            return;
        }
        if (activeStop) return;
        activeStop = openCanvasEventsStream(projectId, onUpdate, options);
    };

    syncTransport();
    const unsubscribeBoot = subscribeDesktopBootSnapshot(syncTransport);

    return () => {
        unsubscribeBoot();
        if (activeStop) {
            activeStop();
            activeStop = null;
        }
        options?.onConnectionChange?.(false);
    };
}

function openCanvasEventsStream(
    projectId: string,
    onUpdate: (revision?: number) => void,
    options?: CanvasEventsStreamOptions,
): () => void {
    const desktopToken = apiClient.defaults.headers.common["X-Desktop-Token"];
    const hasDesktopToken = typeof desktopToken === "string" && desktopToken.trim().length > 0;

    if (window.location.protocol === "http:" && !hasDesktopToken && typeof EventSource !== "undefined") {
        const source = new EventSource(`${apiBaseURL.replace(/\/+$/u, "")}/canvas-projects/${encodeURIComponent(projectId)}/events`, { withCredentials: true });
        const handleOpen = () => options?.onConnectionChange?.(true);
        const handleError = () => options?.onConnectionChange?.(false);
        const handleUpdate = (event: MessageEvent<string>) => {
            options?.onConnectionChange?.(true);
            onUpdate(parseRevisionFromEventData(typeof event.data === "string" ? event.data : ""));
        };
        source.addEventListener("open", handleOpen);
        source.addEventListener("error", handleError);
        source.addEventListener("canvas.updated", handleUpdate as EventListener);
        return () => {
            source.removeEventListener("open", handleOpen);
            source.removeEventListener("error", handleError);
            source.removeEventListener("canvas.updated", handleUpdate as EventListener);
            source.close();
        };
    }

    if (typeof globalThis.fetch !== "function") return () => {};
    let disposed = false;
    let controller: AbortController | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let attempts = 0;

    const connect = async () => {
        if (disposed || !isDesktopStreamingAvailable()) return;
        controller = new AbortController();
        const currentToken = apiClient.defaults.headers.common["X-Desktop-Token"];
        const base = (apiBaseURL || "/api").replace(/\/+$/, "");
        const url = `${base}/canvas-projects/${encodeURIComponent(projectId)}/events`;
        const headers: Record<string, string> = { Accept: "text/event-stream" };
        if (typeof currentToken === "string" && currentToken.trim().length > 0) {
            headers["X-Desktop-Token"] = currentToken;
        }
        try {
            const response = await globalThis.fetch(url, {
                method: "GET",
                headers,
                signal: controller.signal,
                credentials: "include",
            });
            if (response.status === 401 || response.status === 403) {
                options?.onConnectionChange?.(false);
                return;
            }
            if (!response.ok || !response.body) {
                throw new Error(`SSE status ${response.status}`);
            }
            attempts = 0;
            options?.onConnectionChange?.(true);
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = "";
            while (!disposed) {
                const { done, value } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
                let boundary = buffer.indexOf("\n\n");
                while (boundary >= 0) {
                    const frame = buffer.slice(0, boundary);
                    buffer = buffer.slice(boundary + 2);
                    const lines = frame.split("\n");
                    if (lines.some((line) => line.trim() === "event: canvas.updated")) {
                        const dataPayload = lines
                            .filter((line) => line.startsWith("data:"))
                            .map((line) => line.slice(5).trim())
                            .join("\n");
                        onUpdate(parseRevisionFromEventData(dataPayload));
                    }
                    boundary = buffer.indexOf("\n\n");
                }
            }
        } catch {
            // Reconnect below unless disposed.
        }
        options?.onConnectionChange?.(false);
        if (!disposed && isDesktopStreamingAvailable()) {
            const delayMs = 1500 * Math.min(8, 2 ** attempts);
            attempts = Math.min(attempts + 1, 4);
            reconnectTimer = setTimeout(() => {
                void connect();
            }, delayMs);
        }
    };

    void connect();

    return () => {
        disposed = true;
        if (reconnectTimer !== null) clearTimeout(reconnectTimer);
        controller?.abort();
    };
}
