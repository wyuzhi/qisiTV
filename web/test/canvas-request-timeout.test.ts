import { describe, expect, test } from "bun:test";
import type { InternalAxiosRequestConfig } from "axios";
import { apiClient, http } from "../src/services/api/request";
import { checkEnvironment, ENVIRONMENT_CHECK_TIMEOUT_MS } from "../src/services/diagnostics/environment-check";

describe("canvas document read and default request timeouts", () => {
    test("workspace reads and environment check get dedicated timeouts while apiClient default stays 4000ms for lightweight probes", async () => {
        expect(apiClient.defaults.timeout).toBe(4_000);
        const captured: Array<{ method?: string; url?: string; timeout?: number }> = [];
        const prevAdapter = apiClient.defaults.adapter;
        apiClient.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
            captured.push({ method: config.method, url: config.url, timeout: config.timeout });
            return {
                data: { code: 0, data: { ok: true }, msg: "ok" },
                status: 200,
                statusText: "OK",
                headers: {},
                config,
            };
        };
        try {
            await http.get("/canvas-projects/large-canvas-1");
            await http.get("/canvas-projects/large-canvas-1/history");
            await http.get("/canvas-projects/large-canvas-1/history/snap-99");
            await http.post("/ops/canvas.get", { id: "large-canvas-1" });
            await http.get("/canvas-projects");
            await http.get("/canvas-projects?page=1&pageSize=50&sort=updated");
            await http.get("/canvas-projects", { timeout: 6_500 });
            await http.get("/assets?page=1&pageSize=24");
            await http.get("/assets", { params: { page: 1, pageSize: 24 } });
            await http.get("/assets/asset-1");
            await http.get("/tasks?limit=20&status=running");
            await http.get("/plugins");
            await http.get("/agent-clients/guardrails");
            await checkEnvironment(false);
            await http.get("/health");
            await http.put("/canvas-projects/large-canvas-1", { nodes: [] });
        } finally {
            apiClient.defaults.adapter = prevAdapter;
        }

        const getCanvas = captured.find((item) => item.method === "get" && item.url === "/canvas-projects/large-canvas-1");
        const getHistory = captured.find((item) => item.method === "get" && item.url === "/canvas-projects/large-canvas-1/history");
        const getSnapshot = captured.find((item) => item.method === "get" && item.url === "/canvas-projects/large-canvas-1/history/snap-99");
        const opsCanvasGet = captured.find((item) => item.method === "post" && item.url === "/ops/canvas.get");
        const listCanvases = captured.find((item) => item.method === "get" && item.url === "/canvas-projects" && item.timeout !== 6_500);
        const listCanvasesQuery = captured.find((item) => item.method === "get" && item.url === "/canvas-projects?page=1&pageSize=50&sort=updated");
        const listCanvasesOverride = captured.find((item) => item.method === "get" && item.url === "/canvas-projects" && item.timeout === 6_500);
        const listAssets = captured.find((item) => item.method === "get" && item.url === "/assets?page=1&pageSize=24");
        const listAssetsParams = captured.find((item) => item.method === "get" && item.url === "/assets");
        const singleAsset = captured.find((item) => item.method === "get" && item.url === "/assets/asset-1");
        const listTasks = captured.find((item) => item.method === "get" && item.url === "/tasks?limit=20&status=running");
        const listPlugins = captured.find((item) => item.method === "get" && item.url === "/plugins");
        const guardrails = captured.find((item) => item.method === "get" && item.url === "/agent-clients/guardrails");
        const envCheck = captured.find((item) => item.method === "post" && item.url === "/diagnostics/environment");
        const health = captured.find((item) => item.method === "get" && item.url === "/health");
        const writeCanvas = captured.find((item) => item.method === "put" && item.url === "/canvas-projects/large-canvas-1");

        expect(getCanvas?.timeout).toBeGreaterThanOrEqual(30_000);
        expect(getHistory?.timeout).toBeGreaterThanOrEqual(30_000);
        expect(getSnapshot?.timeout).toBeGreaterThanOrEqual(30_000);
        expect(opsCanvasGet?.timeout).toBeGreaterThanOrEqual(30_000);
        expect(listCanvases?.timeout).toBe(20_000);
        expect(listCanvasesQuery?.timeout).toBe(20_000);
        expect(listCanvasesOverride?.timeout).toBe(6_500);
        expect(listAssets?.timeout).toBe(20_000);
        expect(listAssetsParams?.timeout).toBe(20_000);
        expect(singleAsset?.timeout).toBe(4_000);
        expect(listTasks?.timeout).toBe(20_000);
        expect(listPlugins?.timeout).toBe(20_000);
        expect(guardrails?.timeout).toBe(20_000);
        expect(envCheck?.timeout).toBe(ENVIRONMENT_CHECK_TIMEOUT_MS);
        expect(health?.timeout).toBe(4_000);
        expect(writeCanvas?.timeout).toBe(180_000);
    });
});
