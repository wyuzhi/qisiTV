import { afterAll, expect, test } from "bun:test";
import type { AxiosRequestConfig, AxiosResponse } from "axios";
import { apiClient, http } from "@/services/api/request";
import { getClientDiagnosticEvents, getClientDiagnosticSnapshot, getDiagnosticTraceId, initializeClientDiagnostics, recordDiagnosticEvent, setDiagnosticUserScope, taskDiagnosticHeaders } from "@/services/diagnostics/client-diagnostics";
import { parseDiagnosticTraceparent } from "@/services/diagnostics/diagnostic-trace";
import { installDiagnosticsStoreFactoryForTests } from "@/lib/diagnostics-storage";
import { installLocalForageStoreFactoryForTests } from "@/lib/localforage-storage";

const originalWindow = globalThis.window;
const originalAdapter = apiClient.defaults.adapter;
afterAll(() => { apiClient.defaults.adapter = originalAdapter; globalThis.window = originalWindow; installLocalForageStoreFactoryForTests(); installDiagnosticsStoreFactoryForTests(); });
const traceA = "a".repeat(32), traceB = "b".repeat(32);

test("concurrent task creation preserves explicit W3C context and binds each task to its own trace", async () => {
    const records = new Map<string, unknown>();
    const memoryForage = () => ({ ready: async () => {}, getItem: async (key: string) => records.get(key) ?? null, setItem: async (key: string, value: unknown) => { records.set(key, value); return value; }, removeItem: async (key: string) => { records.delete(key); } }) as any;
    installLocalForageStoreFactoryForTests(memoryForage);
    installDiagnosticsStoreFactoryForTests(memoryForage);
    Object.assign(globalThis, { window: { addEventListener() {}, location: { pathname: "/canvas", href: "http://localhost/canvas", origin: "http://localhost" }, localStorage: { getItem: () => null } } });
    initializeClientDiagnostics();
    setDiagnosticUserScope("trace-concurrency");
    const pending = new Map<string, { config: AxiosRequestConfig; finish(): void }>();
    apiClient.defaults.adapter = config => new Promise<AxiosResponse>(resolve => {
        const data = JSON.parse(config.data as string);
        pending.set(data.clientOperationId, { config, finish: () => resolve({ config, status: 200, statusText: "OK", headers: { "x-canvas-trace-id": data.clientOperationId === "op-A" ? traceA : traceB }, data: { code: 0, data: { id: data.clientOperationId === "op-A" ? "task-A" : "task-B" } } }) });
    });
    const a = http.post("/tasks", { clientOperationId: "op-A", projectId: "canvas-A" }, { headers: { traceparent: `00-${traceA}-${"1".repeat(16)}-01`, "X-Canvas-Trace-ID": traceB } });
    const b = http.post("/tasks", { clientOperationId: "op-B", projectId: "canvas-B" }, { headers: { "X-Canvas-Trace-ID": traceB } });
    await new Promise(resolve => setTimeout(resolve, 0));
    const read = (op: string, key: string) => (pending.get(op)!.config.headers as any).get(key);
    expect(read("op-A", "traceparent")).toBe(`00-${traceA}-${"1".repeat(16)}-01`);
    expect(read("op-A", "X-Canvas-Trace-ID")).toBe(traceA);
    expect(parseDiagnosticTraceparent(read("op-B", "traceparent"))?.traceId).toBe(traceB);
    pending.get("op-B")!.finish(); await b; pending.get("op-A")!.finish(); await a;
    expect(getDiagnosticTraceId("task-A")).toBe(traceA); expect(getDiagnosticTraceId("task-B")).toBe(traceB);
    expect(taskDiagnosticHeaders("task-A")["X-Canvas-Trace-ID"]).toBe(traceA);
    const events = getClientDiagnosticEvents().filter(event => event.taskId);
    expect(events.find(event => event.taskId === "task-A")).toMatchObject({ traceId: traceA, canvasId: "canvas-A", clientOperationId: "op-A" });
    expect(events.find(event => event.taskId === "task-B")).toMatchObject({ traceId: traceB, canvasId: "canvas-B", clientOperationId: "op-B" });
});

test("old-scope responses are discarded and diagnostic endpoints do not record their own export", async () => {
    setDiagnosticUserScope("trace-before-switch");
    let complete!: () => void;
    apiClient.defaults.adapter = config => new Promise(resolve => { complete = () => resolve({ config, status: 200, statusText: "OK", headers: {}, data: { code: 0, data: {} } }); });
    const request = http.get("/tasks/task-private"); await new Promise(resolve => setTimeout(resolve, 0));
    setDiagnosticUserScope("trace-new-owner"); complete(); await request;
    expect(getClientDiagnosticEvents()).toEqual([]);
    apiClient.defaults.adapter = async config => ({ config, status: 200, statusText: "OK", headers: {}, data: { code: 0, data: {} } });
    await http.post("/diagnostics/preview", { description: "private" });
    expect(getClientDiagnosticEvents()).toEqual([]);
});

test("exported events contain structural media facts while dropping URLs, prompts and path contents", async () => {
    setDiagnosticUserScope("trace-redaction");
    recordDiagnosticEvent({ level: "error", category: "runtime", message: "decode https://secret.example/private-signed.mp4?key=canary prompt=hidden prompt", stack: "/Users/person/private-canary/file.js", nodeId: "node-1", media: { phase: "playback_failed", errorCode: 3, width: 864, height: 496 } });
    const event = (await getClientDiagnosticSnapshot()).events[0];
    expect(event.media).toMatchObject({ phase: "playback_failed", errorCode: 3 });
    expect(JSON.stringify(event)).not.toMatch(/secret\.example|private-canary|private-signed\.mp4|hidden prompt|canary/);
});

test("aborted requests are not recorded as NETWORK_ERROR events", async () => {
    setDiagnosticUserScope("trace-canceled");
    const controller = new AbortController();
    controller.abort();
    apiClient.defaults.adapter = async (config) => {
        const error = Object.assign(new Error("canceled"), { code: "ERR_CANCELED", name: "CanceledError", config });
        throw error;
    };
    await expect(http.get("/resources/demo", { signal: controller.signal })).rejects.toBeTruthy();
    expect(getClientDiagnosticEvents()).toEqual([]);
});

test("fast 200 GET polling is skipped from client event buffer while errors are recorded and launchId is not duplicated", async () => {
    setDiagnosticUserScope("trace-get-noise");
    apiClient.defaults.adapter = async config => ({ config, status: 200, statusText: "OK", headers: {}, data: { code: 0, data: { items: [] } } });
    await http.get("/tasks");
    await http.get("/assets");
    expect(getClientDiagnosticEvents()).toEqual([]);

    apiClient.defaults.adapter = async config => ({ config, status: 200, statusText: "OK", headers: {}, data: { code: 500, reason: "upstream_failed" } });
    await expect(http.get("/tasks")).rejects.toBeTruthy();
    const events = getClientDiagnosticEvents();
    expect(events.length).toBe(1);
    expect(events[0]).toMatchObject({ level: "error", route: "/tasks", reason: "upstream_failed" });
    expect(events[0].launchId).toBeTruthy();
    expect(events[0].sessionId).toBeUndefined();
});

test("a slow NETWORK_ERROR allows the next fast 200 GET to record once as loopback recovery proof", async () => {
    setDiagnosticUserScope("trace-loopback-recovery-proof");
    const realPerfNow = performance.now.bind(performance);
    let clock = 10_000;
    performance.now = () => clock;
    try {
        apiClient.defaults.adapter = async (config) => {
            clock += 4000;
            throw Object.assign(new Error("timeout"), { config });
        };
        await expect(http.get("/tasks")).rejects.toBeTruthy();

        apiClient.defaults.adapter = async (config) => {
            clock += 12;
            return { config, status: 200, statusText: "OK", headers: {}, data: { code: 0, data: {} } };
        };
        await http.get("/tasks");
        await http.get("/tasks");
    } finally {
        performance.now = realPerfNow;
    }
    const events = getClientDiagnosticEvents();
    expect(events.length).toBe(2);
    expect(events[0]).toMatchObject({ code: "NETWORK_ERROR", durationMs: 4000 });
    expect(events[1]).toMatchObject({ httpStatus: 200, route: "/tasks" });
});
