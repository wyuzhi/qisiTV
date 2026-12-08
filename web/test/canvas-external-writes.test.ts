import { afterEach, describe, expect, test } from "bun:test";
import { apiClient, configureApiRuntime } from "@/services/api/request";
import { ENGINE_ORIGIN } from "@/services/engine-session";
import { getClientDiagnosticEvents, setDiagnosticUserScope } from "@/services/diagnostics/client-diagnostics";
import {
    fetchExternalCanvasWrites,
    notifyExternalCanvasEvent,
    subscribeCanvasEventsStream,
    subscribeExternalCanvasEvent,
    undoExternalCanvasWrite,
} from "@/services/canvas-external-writes";

const originalWindow = globalThis.window;
const originalFetch = globalThis.fetch;
const originalAdapter = apiClient.defaults.adapter;
const originalEventSource = globalThis.EventSource;

afterEach(() => {
    globalThis.window = originalWindow;
    globalThis.fetch = originalFetch;
    apiClient.defaults.adapter = originalAdapter;
    globalThis.EventSource = originalEventSource;
    delete apiClient.defaults.headers.common["X-Desktop-Token"];
});

describe("桌面端实时画布 SSE 与外部改动记录", () => {
    test("浏览器画布事件使用嵌入运行时的 API 前缀", () => {
        configureApiRuntime("/beeftv/app/session-1/api");
        globalThis.window = { location: { protocol: "http:" } } as Window & typeof globalThis;
        let capturedUrl = "";
        let closed = false;
        globalThis.EventSource = class {
            constructor(url: string) { capturedUrl = url; }
            addEventListener() {}
            removeEventListener() {}
            close() { closed = true; }
        } as unknown as typeof EventSource;
        const unsubscribe = subscribeCanvasEventsStream("canvas-1", () => {});
        expect(capturedUrl).toBe("/beeftv/app/session-1/api/canvas-projects/canvas-1/events");
        unsubscribe();
        expect(closed).toBe(true);
    });

    test("HTTP 网页连接本机引擎时使用能携带会话凭据的 fetch 传输", () => {
        configureApiRuntime(`${ENGINE_ORIGIN}/engine/api`);
        globalThis.window = { location: { protocol: "http:" } } as Window & typeof globalThis;
        globalThis.EventSource = class {
            constructor() { throw new Error("原生 EventSource 不能添加本机引擎会话头"); }
        } as unknown as typeof EventSource;
        let streamUrl = "";
        globalThis.fetch = (async (input: RequestInfo | URL) => {
            streamUrl = String(input);
            return new Response(null, { status: 401 });
        }) as typeof fetch;
        const stop = subscribeCanvasEventsStream("paired", () => {});
        try {
            expect(streamUrl).toBe(`${ENGINE_ORIGIN}/engine/api/canvas-projects/paired/events`);
        } finally {
            stop();
            configureApiRuntime("/api");
        }
    });

    test("Wails 协议或桌面端 Token 下通过流式 fetch 实时接收 canvas.updated", async () => {
        configureApiRuntime("http://127.0.0.1:18090/api", "desktop-secret-token");
        globalThis.window = {
            location: { protocol: "wails:" },
        } as unknown as Window & typeof globalThis;

        let capturedUrl = "";
        let capturedHeaders: Record<string, string> = {};
        const encoder = new TextEncoder();

        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            capturedUrl = String(input);
            capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
            const stream = new ReadableStream<Uint8Array>({
                start(controller) {
                    controller.enqueue(encoder.encode("event: ping\ndata: {}\n\n"));
                    controller.enqueue(encoder.encode("event: canvas.updated\ndata: {\"revision\":2}\n\n"));
                },
            });
            return new Response(stream, { status: 200 });
        }) as typeof fetch;

        let updates = 0;
        const unsubscribe = subscribeCanvasEventsStream("canvas-wails-1", () => {
            updates += 1;
        });

        await new Promise((resolve) => setTimeout(resolve, 30));
        unsubscribe();

        expect(capturedUrl).toBe("http://127.0.0.1:18090/api/canvas-projects/canvas-wails-1/events");
        expect(capturedHeaders["X-Desktop-Token"]).toBe("desktop-secret-token");
        expect(capturedHeaders.Accept).toBe("text/event-stream");
        expect(capturedHeaders["X-Canvas-Stream-Client"]).toBeTruthy();
        expect(updates).toBe(1);
    });

    test("桌面流式 SSE 转发 ready 版本并在退订时显式 cancel reader 与 abort signal", async () => {
        configureApiRuntime("http://127.0.0.1:18090/api", "desktop-secret-token");
        globalThis.window = {
            location: { protocol: "wails:" },
        } as unknown as Window & typeof globalThis;

        let capturedSignal: AbortSignal | null | undefined;
        let streamCancelled = false;
        const encoder = new TextEncoder();

        globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
            capturedSignal = init?.signal;
            const stream = new ReadableStream<Uint8Array>({
                start(controller) {
                    controller.enqueue(encoder.encode("event: ready\ndata: {\"revision\":7}\n\n"));
                },
                cancel() {
                    streamCancelled = true;
                },
            });
            return new Response(stream, { status: 200 });
        }) as typeof fetch;

        const revisions: Array<number | undefined> = [];
        const unsubscribe = subscribeCanvasEventsStream("canvas-wails-ready", (rev) => {
            revisions.push(rev);
        });

        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(revisions).toEqual([7]);
        expect(streamCancelled).toBe(false);

        unsubscribe();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(capturedSignal?.aborted).toBe(true);
        expect(streamCancelled).toBe(true);
    });

    test("浏览器原生 EventSource 在收到 ready 事件时也转发远端 revision", () => {
        configureApiRuntime("/api");
        globalThis.window = { location: { protocol: "http:" } } as Window & typeof globalThis;
        const listeners = new Map<string, Array<(event: MessageEvent<string>) => void>>();
        globalThis.EventSource = class {
            addEventListener(type: string, fn: (event: MessageEvent<string>) => void) {
                listeners.set(type, [...(listeners.get(type) ?? []), fn]);
            }
            removeEventListener() {}
            close() {}
        } as unknown as typeof EventSource;

        const revisions: Array<number | undefined> = [];
        const unsubscribe = subscribeCanvasEventsStream("canvas-browser-ready", (rev) => {
            revisions.push(rev);
        });
        for (const fn of listeners.get("ready") ?? []) {
            fn({ data: "{\"revision\":12}" } as MessageEvent<string>);
        }
        unsubscribe();
        expect(revisions).toEqual([12]);
    });

    test("读取外部改动列表与按写入记录撤销", async () => {
        const calls: Array<{ method?: string; url?: string; params?: unknown; data?: unknown }> = [];
        apiClient.defaults.adapter = async (config) => {
            calls.push({
                method: config.method,
                url: config.url,
                params: config.params,
                data: config.data ? JSON.parse(String(config.data)) : undefined,
            });
            if (config.url === "/ops/external-writes") {
                return {
                    data: {
                        code: 0,
                        msg: "ok",
                        data: {
                            writes: [
                                {
                                    opId: "ext-op-99",
                                    canvasId: "c-1",
                                    op: "canvas.node.update",
                                    callerKind: "external",
                                    clientLabel: "Codex CLI",
                                    revisionBefore: 3,
                                    revisionAfter: 4,
                                    changedNodeIds: ["n1"],
                                    summary: "修改 镜头 1",
                                    createdAt: "2026-11-01T10:00:00Z",
                                },
                            ],
                        },
                    },
                    status: 200,
                    statusText: "OK",
                    headers: {},
                    config,
                };
            }
            return {
                data: {
                    code: 0,
                    msg: "ok",
                    data: {
                        canvasId: "c-1",
                        opId: "ext-op-99",
                        clientLabel: "Codex CLI",
                        revision: 5,
                        restoredNodeIds: ["n1"],
                        undone: true,
                    },
                },
                status: 200,
                statusText: "OK",
                headers: {},
                config,
            };
        };

        const writes = await fetchExternalCanvasWrites("c-1");
        expect(writes).toHaveLength(1);
        expect(writes[0].clientLabel).toBe("Codex CLI");
        expect(writes[0].changedNodeIds).toEqual(["n1"]);

        const undoRes = await undoExternalCanvasWrite("c-1", "ext-op-99");
        expect(undoRes.undone).toBe(true);
        expect(undoRes.revision).toBe(5);
        expect(undoRes.restoredNodeIds).toEqual(["n1"]);
        expect(calls[1]).toMatchObject({
            method: "post",
            url: "/ops/external-writes/ext-op-99/undo",
            data: { canvasId: "c-1" },
        });
    });

    test("外部画布事件广播唤醒对应画布订阅者", () => {
        const seen: string[] = [];
        const off = subscribeExternalCanvasEvent((canvasId) => seen.push(canvasId));
        notifyExternalCanvasEvent("c-alpha");
        off();
        notifyExternalCanvasEvent("c-beta");
        expect(seen).toEqual(["c-alpha"]);
    });

    test("画布 SSE 断连按画布节流写入诊断事件且不重复刷屏", () => {
        setDiagnosticUserScope("sse-diag-user");
        configureApiRuntime("/api");
        globalThis.window = { location: { protocol: "http:" } } as Window & typeof globalThis;
        const listeners: Record<string, Array<() => void>> = {};
        globalThis.EventSource = class {
            addEventListener(type: string, fn: () => void) {
                (listeners[type] ||= []).push(fn);
            }
            removeEventListener() {}
            close() {}
        } as unknown as typeof EventSource;

        const unsubscribe = subscribeCanvasEventsStream("canvas-sse-diag", () => {});
        listeners.error?.forEach((fn) => fn());
        listeners.error?.forEach((fn) => fn());
        unsubscribe();

        const events = getClientDiagnosticEvents().filter((item) => item.code === "canvas_sse_disconnected" && item.canvasId === "canvas-sse-diag");
        expect(events).toHaveLength(1);
        expect(events[0].reason).toBe("sse_error");
        expect(events[0].category).toBe("runtime");
    });
});
