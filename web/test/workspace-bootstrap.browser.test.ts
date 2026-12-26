import { workspaceRouteStub } from "./helpers/workspace-route-stub";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chromium, type Browser } from "playwright";

let browser: Browser;
let server: ReturnType<typeof Bun.serve>;
beforeAll(async () => {
    const stubs: Record<string, string> = {
        "@/stores/use-user-store": 'import { create } from "zustand"; export const useUserStore = create(set => ({ hydrated: false, setHydrated: hydrated => set({ hydrated }) }));',
        "@/stores/use-config-store": 'import { create } from "zustand"; export const useConfigStore = create(set => ({ config: { channels: [] }, replaceConfig: config => set({config}) })); export const normalizeConfigSnapshot = value => value;',
        "@/lib/user-session": 'import { useUserStore } from "@/stores/use-user-store"; export const localWorkspaceConfig = value => value; export async function applyUserSession(payload) { window.activeScope = payload.workspace.id; window.canvasProjects = []; useUserStore.getState().setHydrated(true); window.sessionReady = true; }',
        "@/services/api/workspace": 'export async function getWorkspaceBootstrap() { if (new URL(location.href).searchParams.has("fail-bootstrap")) throw new Error("unavailable"); return {workspace:{id:"canonical-workspace"}}; } export async function recoverCorruptLocalModelConfig() { return { recovered: false, quarantinedPaths: [] }; }',
        "@/services/local-workspace-repository": 'import { beginCanvasHydration, finishCanvasHydration } from "@/services/canvas-hydration-health"; export async function hydrateLocalCanvasProjectsFromBackend() { window.projectionCalls = (window.projectionCalls || 0) + 1; window.projectionScope = window.activeScope; const id = beginCanvasHydration(); await new Promise(resolve => { window.finishProjection = () => { window.canvasProjects = ["server-canvas"]; finishCanvasHydration(id, ""); resolve(); }; }); }',
        "@/services/model-config-repository": 'export const commitModelConfig = async () => { window.writes = (window.writes || 0) + 1; }; export const flushModelConfig = async () => {}; export const withoutModelConfigAutosave = (fn) => fn(); export const hydrateModelConfig = () => new Promise((resolve, reject) => { window.finishRestore = () => resolve({config:{channels:[{id:"fixture",apiKey:"restored"}]},health:"ready"}); window.failRestore = () => reject(new Error("read failed")); });',
        "@/lib/app-routing": 'export const appPathname = () => "/";',
        "@/lib/workspace-route-modules": workspaceRouteStub,
        "@/services/browser-agent-connection": "export function initializeBrowserAgentConnection() { window.agentStarts = (window.agentStarts || 0) + 1; }",
        "@/components/ui/aceternity/full-screen-loader": 'export const FullScreenLoader = ({label}) => <div role="status">{label}</div>;',
        "@/components/layout/workspace-state": 'export const WorkspaceErrorState = ({title,onRetry}) => <div role="alert">{title}<button onClick={onRetry}>重新加载</button></div>;',
    };
    const build = await Bun.build({
        entrypoints: [import.meta.dir + "/fixtures/workspace-bootstrap-harness.tsx"], target: "browser",
        define: { "process.env.NODE_ENV": '"production"', "import.meta.env": JSON.stringify({ VITE_QISITV_BROWSER_ONLY: "1" }) },
        plugins: [{ name: "bootstrap-dependencies", setup(builder) {
            builder.onResolve({ filter: /^@\// }, args => args.path in stubs
                ? { path: args.path, namespace: "bootstrap-test" }
                : { path: Bun.resolveSync("../src/" + args.path.slice(2), import.meta.dir) });
            builder.onLoad({ filter: /.*/, namespace: "bootstrap-test" }, args => ({ contents: stubs[args.path], loader: "tsx", resolveDir: import.meta.dir }));
        } }],
    });
    if (!build.success) throw new Error(build.logs.join("\n"));
    const js = await build.outputs[0].text();
    server = Bun.serve({ port: 0, fetch: req => new URL(req.url).pathname === "/harness.js"
        ? new Response(js, { headers: { "Content-Type": "application/javascript" } })
        : new Response('<div id="root"></div><script type="module" src="/harness.js"></script>', { headers: { "Content-Type": "text/html" } }) });
    const executablePath = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((p): p is string => Boolean(p && existsSync(p)));
    browser = await chromium.launch({ executablePath, headless: true });
}, 60000);
afterAll(async () => { await browser?.close(); server?.stop(true); });

test("session-ready cannot expose generation until canonical credentials are restored", async () => {
    const page = await browser.newPage(); await page.goto(server.url.toString());
    await page.waitForFunction(() => (window as any).sessionReady && (window as any).finishRestore);
    expect(await page.getByRole("button", { name: "开始创作" }).count()).toBe(0);
    expect(await page.getByRole("status").textContent()).toContain("正在准备");
    expect(await page.evaluate(() => (window as any).agentStarts)).toBeUndefined();
    await page.evaluate(() => (window as any).finishRestore());
    await page.getByRole("button", { name: "开始创作" }).waitFor();
    expect(await page.getByRole("status").count()).toBe(0);
    expect(await page.evaluate(() => (window as any).agentStarts)).toBe(1);
    await page.close();
});

test("failed canonical restore shows retry without exposing blank-credential generation or autosaving", async () => {
    const page = await browser.newPage(); await page.goto(server.url.toString());
    await page.waitForFunction(() => Boolean((window as any).failRestore));
    await page.evaluate(() => (window as any).failRestore());
    await page.getByRole("alert").waitFor();
    expect(await page.getByRole("button", { name: "开始创作" }).count()).toBe(0);
    expect(await page.getByRole("button", { name: "重新加载" }).count()).toBe(1);
    expect(await page.evaluate(() => (window as any).agentStarts)).toBeUndefined();
    expect(await page.evaluate(() => (window as any).writes || 0)).toBe(0);
    await page.close();
});

test("fresh embedded scope hydrates canonical canvases after session selection and before exposing the workspace", async () => {
    const page = await browser.newPage();
    await page.addInitScript(() => { (window as any).__BEEFTV_HARNESS__ = { embedded: true }; });
    await page.goto(server.url.toString());
    await page.waitForFunction(() => (window as any).sessionReady && (window as any).finishProjection);
    expect(await page.evaluate(() => (window as any).projectionScope)).toBe("canonical-workspace");
    expect(await page.getByRole("button", { name: "开始创作" }).count()).toBe(0);
    await page.evaluate(() => (window as any).finishProjection());
    await page.waitForFunction(() => Boolean((window as any).finishRestore));
    await page.evaluate(() => (window as any).finishRestore());
    await page.getByRole("button", { name: "开始创作" }).waitFor();
    expect(await page.evaluate(() => (window as any).canvasProjects)).toEqual(["server-canvas"]);
    await page.close();
});

test("embedded bootstrap failure cannot fall back to the shared local namespace", async () => {
    const page = await browser.newPage();
    await page.addInitScript(() => { (window as any).__BEEFTV_HARNESS__ = { embedded: true }; });
    await page.goto(`${server.url}?fail-bootstrap`);
    await page.waitForFunction(() => Boolean((window as any).finishRestore));
    await page.evaluate(() => (window as any).finishRestore());
    await page.getByRole("alert").waitFor();
    expect(await page.evaluate(() => (window as any).sessionReady)).toBeUndefined();
    expect(await page.evaluate(() => (window as any).projectionScope)).toBeUndefined();
    expect(await page.getByRole("button", { name: "开始创作" }).count()).toBe(0);
    await page.close();
});

test("retry recovers failed canvas hydration before exposing the workspace", async () => {
    const page = await browser.newPage();
    await page.goto(server.url.toString());
    await page.waitForFunction(() => Boolean((window as any).failRestore));
    await page.evaluate(() => {
        (window as any).setCanvasHydrationHealth({ error: "项目暂时无法读取", loading: false });
        (window as any).failRestore();
    });
    await page.getByRole("alert").waitFor();
    await page.evaluate(() => {
        (window as any).finishRestore = undefined;
        (window as any).finishProjection = undefined;
    });
    await page.getByRole("button", { name: "重新加载" }).click();
    await page.waitForFunction(() => Boolean((window as any).finishProjection));
    expect(await page.evaluate(() => (window as any).projectionCalls)).toBe(1);
    expect(await page.getByRole("button", { name: "开始创作" }).count()).toBe(0);
    await page.evaluate(() => (window as any).finishProjection());
    await page.waitForFunction(() => Boolean((window as any).finishRestore));
    await page.evaluate(() => (window as any).finishRestore());
    await page.getByRole("button", { name: "开始创作" }).waitFor();
    expect(await page.evaluate(() => (window as any).canvasProjects)).toEqual(["server-canvas"]);
    expect(await page.evaluate(() => (window as any).getCanvasHydrationHealth())).toEqual({ error: "", loading: false });
    await page.close();
});

test("retry skips duplicate canvas hydration when canvases are already hydrated", async () => {
    const page = await browser.newPage();
    await page.goto(server.url.toString());
    await page.waitForFunction(() => Boolean((window as any).failRestore));
    await page.evaluate(() => {
        (window as any).setCanvasHydrationHealth({ error: "", loading: false });
        (window as any).failRestore();
    });
    await page.getByRole("alert").waitFor();
    await page.evaluate(() => {
        (window as any).finishRestore = undefined;
        (window as any).finishProjection = undefined;
    });
    await page.getByRole("button", { name: "重新加载" }).click();
    await page.waitForFunction(() => Boolean((window as any).finishRestore));
    expect(await page.evaluate(() => (window as any).projectionCalls || 0)).toBe(0);
    expect(await page.evaluate(() => (window as any).finishProjection)).toBeUndefined();
    await page.evaluate(() => (window as any).finishRestore());
    await page.getByRole("button", { name: "开始创作" }).waitFor();
    expect(await page.evaluate(() => (window as any).projectionCalls || 0)).toBe(0);
    await page.close();
});
