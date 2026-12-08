import { apiBaseURL, apiClient, http } from "@/services/api/request";
import { isBrowserWorkspace } from "@/services/browser-workspace";
import { ENGINE_ORIGIN } from "@/services/engine-session";
import { recordDiagnosticEvent } from "@/services/diagnostics/client-diagnostics";
import { isDesktopStreamingAvailable, subscribeDesktopBootSnapshot } from "@/services/workspace-startup-state";

const SSE_DIAGNOSTIC_THROTTLE_MS = 30_000;
const lastSseDiagnosticAt = new Map<string, number>();

function recordCanvasSseDisconnect(projectId: string, reason: string, httpStatus?: number) {
    const now = Date.now();
    const prev = lastSseDiagnosticAt.get(projectId) ?? 0;
    if (now - prev < SSE_DIAGNOSTIC_THROTTLE_MS) return;
    lastSseDiagnosticAt.set(projectId, now);
    if (lastSseDiagnosticAt.size > 64) {
        const oldest = lastSseDiagnosticAt.keys().next().value;
        if (oldest !== undefined) lastSseDiagnosticAt.delete(oldest);
    }
    recordDiagnosticEvent({
        level: "warning",
        category: "runtime",
        code: "canvas_sse_disconnected",
        reason,
        canvasId: projectId,
        httpStatus,
        message: "画布实时同步通道断开，准备重连",
    });
}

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

export type CanvasUiCommandAction =
    | "focus_node"
    | "fit_view"
    | "select_nodes"
    | "set_zoom"
    | "open_timeline"
    | "seek_timeline"
    | "close_timeline"
    | "open_panel"
    | "close_panel"
    | "open_settings";

export type CanvasUiCommand = {
    id: string;
    canvasId: string;
    action: CanvasUiCommandAction;
    nodeId?: string;
    nodeIds?: string[];
    scope?: "all" | "selection";
    scale?: number;
    timeMs?: number;
    play?: boolean;
    panel?: string;
    settingsSection?: string;
    openPromptPanel?: boolean;
    openToolbar?: boolean;
    issuedAt?: string;
};

export type CanvasAgentActivityPhase = "inspect" | "write" | "propose";

export type CanvasAgentActivity = {
    id: string;
    canvasId: string;
    op: string;
    phase: CanvasAgentActivityPhase;
    callerKind: string;
    clientLabel: string;
    turnId?: string;
    revision?: number;
    summary: string;
    focusNodeIds?: string[];
    createdNodeIds?: string[];
    updatedNodeIds?: string[];
    deletedNodeIds?: string[];
    createdEdgeIds?: string[];
    timelineUpdated?: boolean;
    issuedAt?: string;
};

const canvasUiCommandListeners = new Map<string, Set<(command: CanvasUiCommand) => void>>();
const canvasAgentActivityListeners = new Map<string, Set<(activity: CanvasAgentActivity) => void>>();

export function notifyCanvasUiCommand(canvasId: string, command: CanvasUiCommand) {
    if (!canvasId || !command?.action) return;
    const listeners = canvasUiCommandListeners.get(canvasId);
    if (!listeners || listeners.size === 0) return;
    for (const listener of listeners) {
        listener(command);
    }
}

export function subscribeCanvasUiCommand(canvasId: string, listener: (command: CanvasUiCommand) => void) {
    if (!canvasId) return () => {};
    let listeners = canvasUiCommandListeners.get(canvasId);
    if (!listeners) {
        listeners = new Set();
        canvasUiCommandListeners.set(canvasId, listeners);
    }
    listeners.add(listener);
    return () => {
        const current = canvasUiCommandListeners.get(canvasId);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) canvasUiCommandListeners.delete(canvasId);
    };
}

export function notifyCanvasAgentActivity(canvasId: string, activity: CanvasAgentActivity) {
    if (!canvasId || !activity?.op) return;
    const listeners = canvasAgentActivityListeners.get(canvasId);
    if (!listeners || listeners.size === 0) return;
    for (const listener of listeners) {
        listener(activity);
    }
}

export function subscribeCanvasAgentActivity(canvasId: string, listener: (activity: CanvasAgentActivity) => void) {
    if (!canvasId) return () => {};
    let listeners = canvasAgentActivityListeners.get(canvasId);
    if (!listeners) {
        listeners = new Set();
        canvasAgentActivityListeners.set(canvasId, listeners);
    }
    listeners.add(listener);
    return () => {
        const current = canvasAgentActivityListeners.get(canvasId);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) canvasAgentActivityListeners.delete(canvasId);
    };
}

function parseAgentActivityFromEventData(raw: string): CanvasAgentActivity | null {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
        const parsed = JSON.parse(trimmed) as Partial<CanvasAgentActivity>;
        if (!parsed || typeof parsed.op !== "string" || typeof parsed.canvasId !== "string") return null;
        return parsed as CanvasAgentActivity;
    } catch {
        return null;
    }
}

function parseUiCommandFromEventData(raw: string): CanvasUiCommand | null {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
        const parsed = JSON.parse(trimmed) as Partial<CanvasUiCommand>;
        if (!parsed || typeof parsed.action !== "string" || typeof parsed.canvasId !== "string") return null;
        return parsed as CanvasUiCommand;
    } catch {
        return null;
    }
}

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

const canvasStreamClientId = (() => {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
        return crypto.randomUUID();
    }
    return `win-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
})();

function openCanvasEventsStream(
    projectId: string,
    onUpdate: (revision?: number) => void,
    options?: CanvasEventsStreamOptions,
): () => void {
    const desktopToken = apiClient.defaults.headers.common["X-Desktop-Token"];
    const hasDesktopToken = typeof desktopToken === "string" && desktopToken.trim().length > 0;

    const usesPairedEngine = apiBaseURL === `${ENGINE_ORIGIN}/engine/api`;
    if (window.location.protocol === "http:" && !hasDesktopToken && !usesPairedEngine && typeof EventSource !== "undefined") {
        const source = new EventSource(`${apiBaseURL.replace(/\/+$/u, "")}/canvas-projects/${encodeURIComponent(projectId)}/events`, { withCredentials: true });
        const handleOpen = () => options?.onConnectionChange?.(true);
        const handleError = () => {
            options?.onConnectionChange?.(false);
            recordCanvasSseDisconnect(projectId, "sse_error");
        };
        const handleReady = (event: MessageEvent<string>) => {
            options?.onConnectionChange?.(true);
            const rev = parseRevisionFromEventData(typeof event.data === "string" ? event.data : "");
            if (rev !== undefined) onUpdate(rev);
        };
        const handleUpdate = (event: MessageEvent<string>) => {
            options?.onConnectionChange?.(true);
            onUpdate(parseRevisionFromEventData(typeof event.data === "string" ? event.data : ""));
        };
        const handleUiCommand = (event: MessageEvent<string>) => {
            options?.onConnectionChange?.(true);
            const cmd = parseUiCommandFromEventData(typeof event.data === "string" ? event.data : "");
            if (cmd && cmd.canvasId === projectId) notifyCanvasUiCommand(projectId, cmd);
        };
        const handleAgentActivity = (event: MessageEvent<string>) => {
            options?.onConnectionChange?.(true);
            const activity = parseAgentActivityFromEventData(typeof event.data === "string" ? event.data : "");
            if (activity && activity.canvasId === projectId) notifyCanvasAgentActivity(projectId, activity);
        };
        source.addEventListener("open", handleOpen);
        source.addEventListener("error", handleError);
        source.addEventListener("ready", handleReady as EventListener);
        source.addEventListener("canvas.updated", handleUpdate as EventListener);
        source.addEventListener("canvas.ui_command", handleUiCommand as EventListener);
        source.addEventListener("canvas.agent_activity", handleAgentActivity as EventListener);
        return () => {
            source.removeEventListener("open", handleOpen);
            source.removeEventListener("error", handleError);
            source.removeEventListener("ready", handleReady as EventListener);
            source.removeEventListener("canvas.updated", handleUpdate as EventListener);
            source.removeEventListener("canvas.ui_command", handleUiCommand as EventListener);
            source.removeEventListener("canvas.agent_activity", handleAgentActivity as EventListener);
            source.close();
        };
    }

    if (typeof globalThis.fetch !== "function") return () => {};
    let disposed = false;
    let controller: AbortController | null = null;
    let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let attempts = 0;

    const releaseActiveStream = () => {
        const reader = activeReader;
        activeReader = null;
        if (reader) {
            void reader.cancel().catch(() => undefined);
        }
        const currentController = controller;
        controller = null;
        currentController?.abort();
    };

    const connect = async () => {
        if (disposed || !isDesktopStreamingAvailable()) return;
        releaseActiveStream();
        const currentController = new AbortController();
        controller = currentController;
        const currentToken = apiClient.defaults.headers.common["X-Desktop-Token"];
        const base = (apiBaseURL || "/api").replace(/\/+$/, "");
        const url = `${base}/canvas-projects/${encodeURIComponent(projectId)}/events`;
        const headers: Record<string, string> = {
            Accept: "text/event-stream",
            "X-Canvas-Stream-Client": canvasStreamClientId,
        };
        if (typeof currentToken === "string" && currentToken.trim().length > 0) {
            headers["X-Desktop-Token"] = currentToken;
        }
        let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
        try {
            const response = await globalThis.fetch(url, {
                method: "GET",
                headers,
                signal: currentController.signal,
                credentials: "include",
            });
            if (disposed) {
                if (response.body) void response.body.cancel().catch(() => undefined);
                return;
            }
            if (response.status === 401 || response.status === 403) {
                if (response.body) void response.body.cancel().catch(() => undefined);
                options?.onConnectionChange?.(false);
                recordCanvasSseDisconnect(projectId, "sse_auth_rejected", response.status);
                return;
            }
            if (!response.ok || !response.body) {
                if (response.body) void response.body.cancel().catch(() => undefined);
                recordCanvasSseDisconnect(projectId, "sse_http_error", response.status);
                throw new Error(`SSE status ${response.status}`);
            }
            attempts = 0;
            options?.onConnectionChange?.(true);
            reader = response.body.getReader();
            activeReader = reader;
            const decoder = new TextDecoder();
            let buffer = "";
            while (!disposed) {
                const { done, value } = await reader.read();
                if (done) {
                    if (!disposed) recordCanvasSseDisconnect(projectId, "sse_stream_eof");
                    break;
                }
                buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
                let boundary = buffer.indexOf("\n\n");
                while (boundary >= 0) {
                    const frame = buffer.slice(0, boundary);
                    buffer = buffer.slice(boundary + 2);
                    const lines = frame.split("\n");
                    const dataPayload = lines
                        .filter((line) => line.startsWith("data:"))
                        .map((line) => line.slice(5).trim())
                        .join("\n");
                    if (lines.some((line) => line.trim() === "event: ready")) {
                        const readyRevision = parseRevisionFromEventData(dataPayload);
                        if (readyRevision !== undefined) onUpdate(readyRevision);
                    } else if (lines.some((line) => line.trim() === "event: canvas.updated")) {
                        onUpdate(parseRevisionFromEventData(dataPayload));
                    } else if (lines.some((line) => line.trim() === "event: canvas.ui_command")) {
                        const cmd = parseUiCommandFromEventData(dataPayload);
                        if (cmd && cmd.canvasId === projectId) notifyCanvasUiCommand(projectId, cmd);
                    } else if (lines.some((line) => line.trim() === "event: canvas.agent_activity")) {
                        const activity = parseAgentActivityFromEventData(dataPayload);
                        if (activity && activity.canvasId === projectId) notifyCanvasAgentActivity(projectId, activity);
                    }
                    boundary = buffer.indexOf("\n\n");
                }
            }
        } catch {
            if (!disposed) recordCanvasSseDisconnect(projectId, "sse_stream_error");
            // Reconnect below unless disposed.
        } finally {
            if (reader) {
                if (activeReader === reader) activeReader = null;
                void reader.cancel().catch(() => undefined);
            }
            if (controller === currentController) {
                controller = null;
            }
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
        if (reconnectTimer !== null) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }
        releaseActiveStream();
    };
}
