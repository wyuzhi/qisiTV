import axios, { type AxiosRequestConfig, type AxiosResponse } from "axios";
import { isBrowserWorkspace } from "@/services/browser-workspace";
import { ENGINE_ORIGIN, ENGINE_SESSION_HEADER, getEngineSession, installEngineFetch } from "@/services/engine-session";


export type ApiParams = Record<string, string | string[] | number | number[] | undefined>;

export type BackendEnvelope<T> = {
    code: number;
    data: T;
    msg: string;
    reason?: string;
    details?: Record<string, unknown>;
};

/**
 * 业务错误的统一载体：HTTP 200 只代表传输完成，code/reason 才决定业务是否成功。
 * 调用方应依赖机器可读字段做分支，message 仅用于向用户展示，避免把后端文案当协议解析。
 */

export class ApiError extends Error {
    readonly status?: number;
    readonly code?: number;
    readonly reason?: string;
    readonly details?: Record<string, unknown>;
    readonly requestId?: string;
    readonly retryable: boolean;
    readonly retryAfterMs?: number;
    readonly cause?: unknown;

    constructor(message: string, options: { status?: number; code?: number; reason?: string; details?: Record<string, unknown>; requestId?: string; retryable?: boolean; retryAfterMs?: number; cause?: unknown } = {}) {
        super(message);
        this.name = "ApiError";
        this.status = options.status;
        this.code = options.code;
        this.reason = options.reason;
        this.details = options.details;
        this.requestId = options.requestId;
        this.retryable = options.reason === "local_credential_failed" || options.reason === "local_disk_full" ? false : options.retryable ?? isRetryableStatus(options.status ?? options.code);
        this.retryAfterMs = options.retryAfterMs;
        this.cause = options.cause;
    }
}

export function getTransportFailureKind(error: unknown): "timeout" | "network" | undefined {
    const cause = error instanceof ApiError ? error.cause : error;
    if (!axios.isAxiosError(cause) || cause.response || axios.isCancel(cause)) return undefined;
    return cause.code === "ECONNABORTED" || cause.code === "ETIMEDOUT" ? "timeout" : "network";
}

// 所有后端 JSON 请求共用同一实例，避免认证、Base URL 和错误语义在模块间漂移。
export let apiBaseURL = import.meta.env.VITE_CANVAS_BACKEND_URL || "/api";
// 本地预览和桌面模式都必须在后端暂不可用时尽快降级到本地工作区；
// 没有超时会让启动水合一直停留在 loading，Playwright 和用户都看不到页面。
export const apiClient = axios.create({ baseURL: apiBaseURL, withCredentials: true, timeout: 4_000 });

export function configureApiRuntime(baseURL: string, launchToken?: string, uiBootstrapToken?: string) {
    apiBaseURL = baseURL;
    apiClient.defaults.baseURL = baseURL;
    if (launchToken) apiClient.defaults.headers.common["X-Desktop-Token"] = launchToken;
    else delete apiClient.defaults.headers.common["X-Desktop-Token"];
    if (uiBootstrapToken) apiClient.defaults.headers.common["X-Beeftv-UI-Bootstrap"] = uiBootstrapToken;
    else delete apiClient.defaults.headers.common["X-Beeftv-UI-Bootstrap"];
}

export function configureEngineApiRuntime() {
    if (!getEngineSession()) throw new Error("本机引擎尚未授权");
    apiBaseURL = `${ENGINE_ORIGIN}/engine/api`;
    apiClient.defaults.baseURL = apiBaseURL;
    apiClient.defaults.withCredentials = false;
    delete apiClient.defaults.headers.common["X-Desktop-Token"];
    delete apiClient.defaults.headers.common["X-Beeftv-UI-Bootstrap"];
    installEngineFetch();
}

/**
 * 解包后端业务信封的唯一边界。这里把非零业务 code 转成 ApiError，保留 reason、重试语义和 Retry-After；
 * 取消请求必须继续抛出 AbortError，不能被包装成普通失败，否则页面切换会被误报为错误。
 */

export async function request<T>(promise: Promise<{ data: BackendEnvelope<T>; status?: number; headers?: unknown }>) {
    try {
        const response = await promise;
        if (response.data.code !== 0) {
            throw new ApiError(response.data.msg || "请求失败", {
                status: response.status,
                code: response.data.code,
                reason: response.data.reason,
                details: response.data.details,
                requestId: responseRequestId(response.headers),
                retryable: isRetryableStatus(response.status) || isRetryableStatus(response.data.code),
                retryAfterMs: retryAfterMilliseconds(response.headers),
            });
        }
        return response.data.data;
    } catch (error) {
        throw unwrapTransportError(error);
    }
}

function unwrapTransportError(error: unknown): never {
    if (error instanceof ApiError || (error instanceof DOMException && error.name === "AbortError")) {
        throw error;
    }
    if (axios.isCancel(error) || (axios.isAxiosError(error) && error.code === axios.AxiosError.ERR_CANCELED)) {
        throw new DOMException("请求已取消", "AbortError");
    }
    if (axios.isAxiosError<BackendEnvelope<unknown>>(error)) {
        const status = error.response?.status;
        const code = error.response?.data?.code;
        throw new ApiError(error.response?.data?.msg || transportFailureMessage(status, error.message), {
            status,
            code,
            reason: error.response?.data?.reason,
            details: error.response?.data?.details,
            requestId: responseRequestId(error.response?.headers),
            retryable: isRetryableStatus(status) || isRetryableStatus(code),
            retryAfterMs: retryAfterMilliseconds(error.response?.headers),
            cause: error,
        });
    }
    throw error;
}

function responseRequestId(headers: unknown): string | undefined {
    if (!headers || typeof headers !== "object") return undefined;
    const bag = headers as { get?: (name: string) => unknown; [key: string]: unknown };
    const value = bag.get?.("x-request-id") ?? bag["x-request-id"] ?? bag["X-Request-ID"];
    return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{5,127}$/.test(value) ? value : undefined;
}

function transportFailureMessage(status?: number, fallback?: string) {
    switch (status) {
        case 502:
            return "后端服务暂时不可用，请稍后重试";
        case 503:
            return "服务暂时不可用，请稍后重试";
        case 504:
            return "服务响应超时，请稍后重试";
        default:
            return fallback || "请求失败";
    }
}

function isRetryableStatus(status?: number) {
    return status === 408 || status === 425 || status === 429 || (status !== undefined && status >= 500 && status <= 599);
}

function retryAfterMilliseconds(headers: unknown) {
    if (!headers || typeof headers !== "object") return undefined;
    const headerBag = headers as { get?: (name: string) => unknown; [key: string]: unknown };
    const rawValue = headerBag.get?.("retry-after") ?? headerBag["retry-after"] ?? headerBag["Retry-After"];
    const value = Array.isArray(rawValue) ? rawValue[0] : rawValue;
    if (value === undefined || value === null) return undefined;
    const text = String(value).trim();
    if (!text) return undefined;
    const seconds = Number(text);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
    const retryAt = Date.parse(text);
    if (!Number.isFinite(retryAt)) return undefined;
    return Math.max(0, retryAt - Date.now());
}

export type HttpRequestConfig = Omit<AxiosRequestConfig, "method" | "url" | "data" | "baseURL">;

apiClient.interceptors.request.use((config) => {
    if (isBrowserWorkspace()) {
        throw new ApiError("此功能需要本机引擎，可在「本机引擎」中按需连接。基础画布可继续使用。", { reason: "engine_required", status: 409, retryable: false });
    }
    if (apiBaseURL === `${ENGINE_ORIGIN}/engine/api`) {
        if (config.baseURL !== apiBaseURL) throw new Error("本机请求不可覆盖服务地址");
        const route = config.url || "";
        if (/^[a-z][a-z\d+.-]*:|^\/\//i.test(route)) throw new Error("本机请求必须使用相对路径");
        // Match Axios' baseURL combination, then normalize traversal before authorizing.
        const resolved = new URL(`${apiBaseURL}/${route.replace(/^\/+/, "")}`);
        if (resolved.origin !== ENGINE_ORIGIN || !resolved.pathname.startsWith("/engine/api/")) throw new Error("本机请求不可发送到外部地址");
        const session = getEngineSession();
        if (!session) throw new Error("本机授权已结束，请重新连接；当前草稿仍保留");
        config.headers.set(ENGINE_SESSION_HEADER, session.token);
        config.headers.delete("X-Desktop-Token");
        config.headers.delete("X-Beeftv-UI-Bootstrap");
        config.withCredentials = false;
        config.adapter = "fetch";
        // Axios implements fetch upload progress with a ReadableStream. Chromium
        // cannot send that body to the engine's HTTP/1.1 loopback listener.
        // Keep the original FormData/Blob body; completion is reported by the
        // resource receipt after the engine has persisted the bytes.
        delete config.onUploadProgress;
        config.fetchOptions = { ...config.fetchOptions, redirect: "error", credentials: "omit" };
    }
    return config;
});

const HEAVY_CANVAS_DOCUMENT_TIMEOUT_MS = 180_000;
const RESOURCE_UPLOAD_TIMEOUT_MS = 120_000;
const CANVAS_DOCUMENT_READ_TIMEOUT_MS = 30_000;
const WORKSPACE_LIST_READ_TIMEOUT_MS = 20_000;
const STANDARD_WORKSPACE_OP_TIMEOUT_MS = 15_000;

const LONG_WORKSPACE_OPS = new Set([
    "canvas.video.add_label",
    "canvas.video.extract_frames",
    "canvas.video.separate_audio",
    "canvas.video.split_shots",
    "canvas.video.smart_erase",
    "canvas.image.split_grid",
    "canvas.media.upscale",
    "canvas.project.export",
    "media.check",
    "media.overview",
    "media.inspect",
    "media.review",
    "media.analyze_facts",
    "media.transcribe",
    "task.wait",
]);

function workspaceOpName(method: string, url: string) {
    if (method !== "post" || !url.startsWith("/ops/")) return "";
    const raw = url.slice("/ops/".length).split(/[?#]/, 1)[0] || "";
    try {
        return decodeURIComponent(raw);
    } catch {
        return raw;
    }
}

function isHeavyCanvasDocumentWrite(method: string, url: string) {
    if (method === "get" || method === "delete") return false;
    return url === "/ops/canvas.document.commit" || url === "/ops/canvas.document.patch" || /^\/canvas-projects\/[^/?#]+$/.test(url);
}

function isLongWorkspaceOperation(method: string, url: string) {
    const op = workspaceOpName(method, url);
    return Boolean(op && LONG_WORKSPACE_OPS.has(op));
}

function isResourceUploadRequest(method: string, url: string) {
    // Resource uploads (multipart, chunked upload lifecycle, and remote URL import)
    // can stream megabytes to disk or wait behind concurrent SQLite autosave writes;
    // they must never inherit the 4s startup probe timeout.
    if (method === "post") {
        return /^\/resources(?:\/(?:import|uploads(?:\/[^/?#]+\/complete)?))?(?:[?#]|$)/.test(url);
    }
    return method === "put" && /^\/resources\/uploads\/[^/?#]+\/chunks\/\d+(?:[?#]|$)/.test(url);
}

function isCanvasDocumentRead(method: string, url: string) {
    if (method === "get") {
        // Full canvas documents and version history snapshots get the 30s read budget.
        return /^\/canvas-projects\/[^/?#]+(?:\/history(?:\/[^/?#]+)?)?(?:[?#]|$)/.test(url);
    }
    return method === "post" && (url === "/ops/canvas.get" || url.startsWith("/ops/canvas.get?"));
}

function isWorkspaceListRead(method: string, url: string) {
    // Routine SQLite-backed workspace list/status reads can wait behind concurrent autosave
    // or media writes; give them a dedicated budget instead of the 4s startup health-probe default.
    return (
        method === "get" &&
        /^\/(?:canvas-projects|assets|tasks(?:\/[^/?#]+(?:\/(?:logs|text-deltas))?|\/by-operation\/[^/?#]+)?|plugins(?:\/[^/?#]+)*|assistant\/(?:continuations|generation-orders|turns(?:\/[^/?#]+)*|mandates(?:\/[^/?#]+)*|skill-context|memory|lessons)|agent-clients\/(?:guardrails|activity))\/?(?:[?#]|$)/.test(url)
    );
}

function isCanvasArchiveMutation(method: string, url: string) {
    return method === "patch" && /^\/canvas-projects\/[^/?#]+\/archive(?:[?#]|$)/.test(url);
}

function send<T>(method: string, url: string, data?: unknown, config?: HttpRequestConfig) {
    const defaultTimeout = isHeavyCanvasDocumentWrite(method, url) || isLongWorkspaceOperation(method, url)
        ? HEAVY_CANVAS_DOCUMENT_TIMEOUT_MS
        : isResourceUploadRequest(method, url)
          ? RESOURCE_UPLOAD_TIMEOUT_MS
          : isCanvasDocumentRead(method, url)
            ? CANVAS_DOCUMENT_READ_TIMEOUT_MS
            : isWorkspaceListRead(method, url)
              ? WORKSPACE_LIST_READ_TIMEOUT_MS
              : workspaceOpName(method, url) || isCanvasArchiveMutation(method, url)
                ? STANDARD_WORKSPACE_OP_TIMEOUT_MS
                : undefined;
    const timeout = config?.timeout ?? defaultTimeout;
    return request<T>(apiClient.request<BackendEnvelope<T>>({ ...config, method, url, data, ...(timeout !== undefined ? { timeout } : {}) }));
}

/**
 * 业务 JSON 的唯一调用入口。模块不要再写 `request(apiClient.get(...))`，也不要再 `axios.create`。
 * 拦截器仍挂在 `apiClient` 上；流式 fetch、媒体 blob 和渠道中转走各自边界。
 */
export const http = {
    get: <T>(url: string, config?: HttpRequestConfig) => send<T>("get", url, undefined, config),
    post: <T>(url: string, data?: unknown, config?: HttpRequestConfig) => send<T>("post", url, data, config),
    put: <T>(url: string, data?: unknown, config?: HttpRequestConfig) => send<T>("put", url, data, config),
    patch: <T>(url: string, data?: unknown, config?: HttpRequestConfig) => send<T>("patch", url, data, config),
    delete: <T>(url: string, config?: HttpRequestConfig) => send<T>("delete", url, undefined, config),
    async raw<T>(config: AxiosRequestConfig): Promise<AxiosResponse<T>> {
        try {
            return await apiClient.request<T>(config);
        } catch (error) {
            throw unwrapTransportError(error);
        }
    },
};

export function compactApiParams(params: ApiParams) {
    return Object.fromEntries(Object.entries(params).filter(([, value]) => value !== "" && value !== undefined && (!Array.isArray(value) || value.length > 0))) as ApiParams;
}

export function serializeApiParams(params?: ApiParams) {
    const queryParams = new URLSearchParams();
    for (const [key, value] of Object.entries(params || {})) {
        if (value === undefined) continue;
        if (Array.isArray(value)) value.forEach((item) => queryParams.append(key, String(item)));
        else queryParams.set(key, String(value));
    }
    return queryParams;
}
