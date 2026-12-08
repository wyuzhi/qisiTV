import { expect, mock, test } from "bun:test";

const calls: string[] = [];
let releaseCache!: () => void;
let applicationReady!: () => void;
let markCacheStarted!: () => void;
const cacheStarted = new Promise<void>((resolve) => { markCacheStarted = resolve; });
const cacheReady = new Promise<void>((resolve) => { releaseCache = resolve; });
const ready = new Promise<void>((resolve) => { applicationReady = resolve; });

mock.module("@fontsource-variable/inter", () => ({}));
mock.module("@fontsource-variable/jetbrains-mono", () => ({}));
mock.module("@/services/diagnostics/browser-environment", () => ({ browserCapabilities: () => ({ secureRandom: true, structuredClone: true, indexedDB: true }) }));
mock.module("@/services/desktop-runtime", () => ({
    bootstrapDesktopRuntime: async () => { calls.push("runtime"); },
    getDesktopAppBinding: () => undefined,
}));
mock.module("@/services/api/workspace", () => ({ getWorkspaceBootstrap: async () => { calls.push("workspace"); return { workspace: { id: "embedded-workspace" } }; } }));
mock.module("@/stores/canvas/use-canvas-store", () => ({
    useCanvasStore: { persist: { rehydrate: async () => { calls.push("cache-start"); markCacheStarted(); await cacheReady; calls.push("cache-end"); } } },
}));
mock.module("@/services/local-workspace-repository", () => ({ hydrateLocalCanvasProjectsFromBackend: async () => { calls.push("backend"); } }));
mock.module("@/services/appearance-bootstrap", () => ({ bootstrapAppearance: async () => { calls.push("appearance"); } }));
mock.module("../src/application", () => { calls.push("application"); applicationReady(); return {}; });

test("startup selects canonical workspace before asynchronous browser cache hydration, backend projection and mounting", async () => {
    await import("../src/main");
    await cacheStarted;
    expect(calls).toEqual(["runtime", "workspace", "cache-start"]);
    releaseCache();
    await ready;
    expect(calls).toEqual(["runtime", "workspace", "cache-start", "cache-end", "backend", "appearance", "application"]);
});

test("embedded startup defers backend projection until the workspace session selects its scope", async () => {
    const originalWindow = globalThis.window;
    globalThis.window = { __BEEFTV_HARNESS__: { embedded: true } } as Window & typeof globalThis;
    try {
        calls.length = 0;
        const { startApplication } = await import("../src/bootstrap-workspace");
        await startApplication();
        expect(calls).toEqual(["runtime", "workspace", "cache-start", "cache-end", "appearance"]);
    } finally {
        globalThis.window = originalWindow;
    }
});
