import { apiBaseURL, apiClient, http } from "./request";
import { isDesktopStreamingAvailable, subscribeDesktopBootSnapshot } from "@/services/workspace-startup-state";
import type { CanvasWheelBehavior } from "@/lib/canvas/canvas-wheel";
import type { TaskCompletionSoundPreset } from "@/lib/task-completion-sound";
import type { CanvasMediaPerformanceMode } from "@/types/canvas";
import type { ThemePreference } from "@/stores/use-theme-store";

export type VideoDefaultAudioPreference = "model" | "on" | "off";
export type CloseWindowBehavior = "tray" | "quit";

export function normalizeCloseWindowBehavior(raw: unknown): CloseWindowBehavior {
    return raw === "quit" ? "quit" : "tray";
}

export const DEFAULT_TASK_WORKER_CONCURRENCY = 24;
export const MIN_TASK_WORKER_CONCURRENCY = 1;
export const MAX_TASK_WORKER_CONCURRENCY = 100;

export const DEFAULT_CLOUD_SYNC_CONCURRENCY = 6;
export const MIN_CLOUD_SYNC_CONCURRENCY = 1;
export const MAX_CLOUD_SYNC_CONCURRENCY = 12;

export function clampCloudSyncConcurrency(raw: number): number {
    if (!Number.isFinite(raw)) return DEFAULT_CLOUD_SYNC_CONCURRENCY;
    return Math.min(MAX_CLOUD_SYNC_CONCURRENCY, Math.max(MIN_CLOUD_SYNC_CONCURRENCY, Math.round(raw)));
}

export function normalizeCloudSyncConcurrency(raw: unknown): number {
    if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_CLOUD_SYNC_CONCURRENCY;
    const rounded = Math.round(raw);
    if (rounded < MIN_CLOUD_SYNC_CONCURRENCY || rounded > MAX_CLOUD_SYNC_CONCURRENCY) return DEFAULT_CLOUD_SYNC_CONCURRENCY;
    return rounded;
}

export function clampTaskWorkerConcurrency(raw: number): number {
    if (!Number.isFinite(raw)) {
        return DEFAULT_TASK_WORKER_CONCURRENCY;
    }
    const rounded = Math.round(raw);
    if (rounded < MIN_TASK_WORKER_CONCURRENCY) return MIN_TASK_WORKER_CONCURRENCY;
    if (rounded > MAX_TASK_WORKER_CONCURRENCY) return MAX_TASK_WORKER_CONCURRENCY;
    return rounded;
}

export function normalizeTaskWorkerConcurrency(raw: unknown): number {
    if (typeof raw !== "number" || !Number.isFinite(raw)) {
        return DEFAULT_TASK_WORKER_CONCURRENCY;
    }
    const rounded = Math.round(raw);
    if (rounded < MIN_TASK_WORKER_CONCURRENCY || rounded > MAX_TASK_WORKER_CONCURRENCY) {
        return DEFAULT_TASK_WORKER_CONCURRENCY;
    }
    return rounded;
}

export type WorkspacePreferences = {
    theme: ThemePreference;
    taskCompletionSound: boolean;
    taskCompletionSoundPreset?: TaskCompletionSoundPreset;
    taskCompletionSoundVolume?: number;
    taskWorkerConcurrency?: number;
    cloudSyncConcurrency?: number;
    videoDefaultAudio: VideoDefaultAudioPreference;
    autoDownloadEnabled: boolean;
    autoDownloadCustomDir?: string;
    autoDownloadUpdates?: boolean;
    closeWindowBehavior?: CloseWindowBehavior;
    canvasMinimap: boolean;
    canvasSnapToGrid: boolean;
    canvasShowConnections: boolean;
    canvasWheelBehavior: CanvasWheelBehavior;
    canvasAgentFollow: boolean;
    canvasMediaPerformance: CanvasMediaPerformanceMode;
    localWhisperBaseUrl?: string;
};

export type WorkspaceAutoDownloadView = {
    enabled: boolean;
    directory: string;
    defaultDirectory: string;
    customDirectory?: string;
    available: boolean;
    backendManaged: boolean;
};

export type WorkspaceDefaultModelsView = {
    available?: boolean;
    textModel?: string;
    imageModel?: string;
    videoModel?: string;
    audioModel?: string;
    assistantModel?: string;
    mediaReviewModel?: string;
};

export type WorkspaceSettingsSnapshot = {
    revision: number;
    preferences: WorkspacePreferences;
    autoDownload: WorkspaceAutoDownloadView;
    networkProxy: {
        mode: "system" | "direct";
        effectiveMode: string;
        autoConfigOnly: boolean;
        assistantRestarted?: boolean;
        assistantRestartPending?: boolean;
    };
    canvasDocumentLimitMB: number;
    defaultModels: WorkspaceDefaultModelsView;
    webSearch?: {
        mode: string;
        provider?: string;
        configured: boolean;
    };
};

export type WorkspaceSettingsPatch = {
    theme?: ThemePreference;
    taskCompletionSound?: boolean;
    taskCompletionSoundPreset?: TaskCompletionSoundPreset;
    taskCompletionSoundVolume?: number;
    taskWorkerConcurrency?: number;
    cloudSyncConcurrency?: number;
    videoDefaultAudio?: VideoDefaultAudioPreference;
    autoDownloadEnabled?: boolean;
    autoDownloadDirectory?: string;
    autoDownloadUpdates?: boolean;
    closeWindowBehavior?: CloseWindowBehavior;
    canvasMinimap?: boolean;
    canvasSnapToGrid?: boolean;
    canvasShowConnections?: boolean;
    canvasWheelBehavior?: CanvasWheelBehavior;
    canvasAgentFollow?: boolean;
    canvasMediaPerformance?: CanvasMediaPerformanceMode;
    localWhisperBaseUrl?: string;
    canvasDocumentLimitMB?: number;
    networkProxyMode?: "system" | "direct";
    defaultModels?: Partial<WorkspaceDefaultModelsView>;
};

export async function getWorkspaceSettings(signal?: AbortSignal): Promise<WorkspaceSettingsSnapshot> {
    return http.get<WorkspaceSettingsSnapshot>("/workspace/settings", { signal });
}

export async function patchWorkspaceSettings(patch: WorkspaceSettingsPatch, signal?: AbortSignal): Promise<WorkspaceSettingsSnapshot> {
    return http.patch<WorkspaceSettingsSnapshot>("/workspace/settings", patch, { signal });
}

function parseSnapshot(raw: string): WorkspaceSettingsSnapshot | null {
    try {
        const parsed = JSON.parse(raw) as WorkspaceSettingsSnapshot;
        if (parsed && typeof parsed === "object" && parsed.preferences && typeof parsed.revision === "number") {
            return parsed;
        }
    } catch {
        // Ignore malformed SSE payload.
    }
    return null;
}

export function subscribeWorkspaceSettingsEvents(callbacks: {
    onSnapshot: (snapshot: WorkspaceSettingsSnapshot, meta?: { fromReady?: boolean }) => void;
    onAutoDownloadError?: (message: string) => void;
    onBeefTVConnectionChanged?: () => void;
}): () => void {
    if (typeof window === "undefined" || typeof globalThis.fetch !== "function") return () => {};
    let disposed = false;
    let activeStop: (() => void) | null = null;

    const openStream = (): (() => void) => {
        const desktopToken = apiClient.defaults.headers.common["X-Desktop-Token"];
        const hasDesktopToken = typeof desktopToken === "string" && desktopToken.trim().length > 0;

        if (window.location.protocol === "http:" && !hasDesktopToken && typeof EventSource !== "undefined") {
            const base = (apiBaseURL || "/api").replace(/\/+$/u, "");
            const source = new EventSource(`${base}/workspace/settings/events`, { withCredentials: true });
            const handleReady = (event: MessageEvent<string>) => {
                const snap = parseSnapshot(typeof event.data === "string" ? event.data : "");
                if (snap) callbacks.onSnapshot(snap, { fromReady: true });
            };
            const handleUpdated = (event: MessageEvent<string>) => {
                const snap = parseSnapshot(typeof event.data === "string" ? event.data : "");
                if (snap) callbacks.onSnapshot(snap, { fromReady: false });
            };
            const handleAutoErr = (event: MessageEvent<string>) => {
                try {
                    const parsed = JSON.parse(typeof event.data === "string" ? event.data : "") as { message?: string };
                    if (parsed?.message) callbacks.onAutoDownloadError?.(parsed.message);
                } catch {
                    // Ignore malformed error frame.
                }
            };
            const handleBeefTVChanged = () => {
                callbacks.onBeefTVConnectionChanged?.();
            };
            source.addEventListener("ready", handleReady as EventListener);
            source.addEventListener("settings.updated", handleUpdated as EventListener);
            source.addEventListener("auto_download.error", handleAutoErr as EventListener);
            source.addEventListener("beeftv.connection_changed", handleBeefTVChanged as EventListener);
            return () => {
                source.removeEventListener("ready", handleReady as EventListener);
                source.removeEventListener("settings.updated", handleUpdated as EventListener);
                source.removeEventListener("auto_download.error", handleAutoErr as EventListener);
                source.removeEventListener("beeftv.connection_changed", handleBeefTVChanged as EventListener);
                source.close();
            };
        }

        let streamDisposed = false;
        let controller: AbortController | null = null;
        let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
        let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
        let attempts = 0;

        const release = () => {
            const r = activeReader;
            activeReader = null;
            if (r) void r.cancel().catch(() => undefined);
            const c = controller;
            controller = null;
            c?.abort();
        };

        const connect = async () => {
            if (streamDisposed || disposed || !isDesktopStreamingAvailable()) return;
            release();
            const currentController = new AbortController();
            controller = currentController;
            const currentToken = apiClient.defaults.headers.common["X-Desktop-Token"];
            const base = (apiBaseURL || "/api").replace(/\/+$/u, "");
            const url = `${base}/workspace/settings/events`;
            const headers: Record<string, string> = { Accept: "text/event-stream" };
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
                if (streamDisposed || disposed) {
                    if (response.body) void response.body.cancel().catch(() => undefined);
                    return;
                }
                if (response.status === 401 || response.status === 403 || response.status === 404) {
                    if (response.body) void response.body.cancel().catch(() => undefined);
                    return;
                }
                if (!response.ok || !response.body) {
                    if (response.body) void response.body.cancel().catch(() => undefined);
                    throw new Error(`SSE status ${response.status}`);
                }
                attempts = 0;
                reader = response.body.getReader();
                activeReader = reader;
                const decoder = new TextDecoder();
                let buffer = "";
                while (!streamDisposed && !disposed) {
                    const { done, value } = await reader.read();
                    if (done) break;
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
                            const snap = parseSnapshot(dataPayload);
                            if (snap) callbacks.onSnapshot(snap, { fromReady: true });
                        } else if (lines.some((line) => line.trim() === "event: settings.updated")) {
                            const snap = parseSnapshot(dataPayload);
                            if (snap) callbacks.onSnapshot(snap, { fromReady: false });
                        } else if (lines.some((line) => line.trim() === "event: auto_download.error")) {
                            try {
                                const parsed = JSON.parse(dataPayload) as { message?: string };
                                if (parsed?.message) callbacks.onAutoDownloadError?.(parsed.message);
                            } catch {
                                // Ignore malformed payload.
                            }
                        } else if (lines.some((line) => line.trim() === "event: beeftv.connection_changed")) {
                            callbacks.onBeefTVConnectionChanged?.();
                        }
                        boundary = buffer.indexOf("\n\n");
                    }
                }
            } catch {
                // Reconnect with backoff below.
            } finally {
                if (reader) {
                    if (activeReader === reader) activeReader = null;
                    void reader.cancel().catch(() => undefined);
                }
                if (controller === currentController) controller = null;
            }
            if (!streamDisposed && !disposed && isDesktopStreamingAvailable()) {
                const delayMs = 1500 * Math.min(8, 2 ** attempts);
                attempts = Math.min(attempts + 1, 4);
                reconnectTimer = setTimeout(() => {
                    void connect();
                }, delayMs);
            }
        };

        void connect();
        return () => {
            streamDisposed = true;
            if (reconnectTimer) {
                clearTimeout(reconnectTimer);
                reconnectTimer = null;
            }
            release();
        };
    };

    const syncTransport = () => {
        if (!isDesktopStreamingAvailable()) {
            activeStop?.();
            activeStop = null;
            return;
        }
        if (activeStop) return;
        activeStop = openStream();
    };

    syncTransport();
    const unsubBoot = subscribeDesktopBootSnapshot(syncTransport);

    return () => {
        disposed = true;
        unsubBoot();
        activeStop?.();
        activeStop = null;
    };
}
