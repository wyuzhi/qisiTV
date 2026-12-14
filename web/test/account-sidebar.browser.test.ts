import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { unzipSync } from "fflate";
import { chromium, type Browser, type Page } from "playwright";
import { createModelChannel, defaultConfig } from "@/stores/use-config-store";
import { readAppGlobalsSource } from "./helpers/app-styles";

let browser: Browser;
let server: ReturnType<typeof Bun.serve>;
const version = readFileSync(new URL("../../VERSION", import.meta.url), "utf8").trim();

function createGate() {
    let enteredResolve!: () => void;
    let releaseResolve!: () => void;
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    const released = new Promise<void>((resolve) => { releaseResolve = resolve; });
    return {
        enter: () => {
            enteredResolve();
            return released;
        },
        entered,
        release: () => releaseResolve(),
    };
}

function waitForWorkspaceSettingsPatch(page: Page, match: (body: Record<string, unknown>) => boolean) {
    return page.waitForResponse((response) => {
        if (!response.url().endsWith("/api/workspace/settings") || response.request().method() !== "PATCH") {
            return false;
        }
        try {
            const body = response.request().postDataJSON() as unknown;
            return Boolean(body && typeof body === "object" && !Array.isArray(body) && match(body as Record<string, unknown>));
        } catch {
            return false;
        }
    });
}

let connectionState = "disconnected";
let startCalls = 0;
let disconnectCalls = 0;
let connectionReads = 0;
let catalogReads = 0;
let failCatalogReads = 0;
let blockNextConnectionPoll = false;
let connectionPollGate = createGate();
let blockCuratedRemote = false;
let curatedGate = createGate();
let failCuratedRemote = false;
let failNpmSearch = false;
let balanceCny = "28.50";
let checkoutCalls: Array<Record<string, unknown>> = [];
let reconcileStatus = "pending";
let reconcileCredited = false;
let reconcileSettled = false;
let failTopUpInfo = false;
let blockTopUpInfo = false;
let topUpInfoGate = createGate();
let checkoutOpened = true;
let checkoutOpenError = "";
let networkProxyMode: "system" | "direct" = "direct";
let networkProxyEffectiveMode: "system" | "environment" | "direct" = "direct";
let failNetworkProxyGet = false;
let failNetworkProxySave = false;
let holdNetworkProxySave = false;
let networkProxySaveGate = createGate();
let networkProxyRestartPending = false;
let networkProxyPutModes: string[] = [];
let workspaceSettingsRevision = 1;
let workspacePreferences = {
    theme: "dark" as "dark" | "light" | "system",
    taskCompletionSound: false,
    taskCompletionSoundPreset: "chime" as "chime" | "glass" | "marimba" | "chord" | "bubble" | "bell",
    taskCompletionSoundVolume: 80,
    taskWorkerConcurrency: 24,
    videoDefaultAudio: "model" as "model" | "on" | "off",
    autoDownloadEnabled: false,
    autoDownloadCustomDir: "",
    autoDownloadUpdates: true,
    closeWindowBehavior: "tray" as "tray" | "quit",
    canvasMinimap: false,
    canvasSnapToGrid: false,
    canvasShowConnections: true,
    canvasWheelBehavior: "auto" as "auto" | "zoom" | "pan",
    canvasAgentFollow: true,
    canvasMediaPerformance: "auto" as "auto" | "quality" | "performance",
};

beforeEach(() => {
    connectionState = "disconnected";
    startCalls = 0;
    disconnectCalls = 0;
    connectionReads = 0;
    catalogReads = 0;
    failCatalogReads = 0;
    blockNextConnectionPoll = false;
    connectionPollGate.release();
    connectionPollGate = createGate();
    blockCuratedRemote = false;
    curatedGate.release();
    curatedGate = createGate();
    failCuratedRemote = false;
    failNpmSearch = false;
    balanceCny = "28.50";
    checkoutCalls = [];
    reconcileStatus = "pending";
    reconcileCredited = false;
    reconcileSettled = false;
    failTopUpInfo = false;
    blockTopUpInfo = false;
    topUpInfoGate.release();
    topUpInfoGate = createGate();
    checkoutOpened = true;
    checkoutOpenError = "";
    networkProxyMode = "direct";
    networkProxyEffectiveMode = "direct";
    failNetworkProxyGet = false;
    failNetworkProxySave = false;
    holdNetworkProxySave = false;
    networkProxySaveGate = createGate();
    networkProxyRestartPending = false;
    networkProxyPutModes = [];
    workspaceSettingsRevision = 1;
    workspacePreferences = {
        theme: "dark",
        taskCompletionSound: false,
        taskCompletionSoundPreset: "chime",
        taskCompletionSoundVolume: 80,
        taskWorkerConcurrency: 24,
        videoDefaultAudio: "model",
        autoDownloadEnabled: false,
        autoDownloadCustomDir: "",
        autoDownloadUpdates: true,
        closeWindowBehavior: "tray",
        canvasMinimap: false,
        canvasSnapToGrid: false,
        canvasShowConnections: true,
        canvasWheelBehavior: "auto",
        canvasAgentFollow: true,
        canvasMediaPerformance: "auto",
    };
});

beforeAll(async () => {
    const build = await Bun.build({
        entrypoints: [import.meta.dir + "/fixtures/account-sidebar-harness.tsx"],
        target: "browser",
        define: {
            __APP_VERSION__: JSON.stringify(version),
            "import.meta.env.VITE_APP_VERSION": JSON.stringify(version),
            "import.meta.env.VITE_BUILD_COMMIT": '"test"',
            "import.meta.env.DEV": "false",
            "import.meta.env.PROD": "true",
            "import.meta.env.MODE": '"production"',
            "import.meta.env.VITE_CANVAS_LOCAL_MODE": '"true"',
            "import.meta.env.VITE_CANVAS_BACKEND_URL": '"/api"',
            "process.env.NODE_ENV": '"production"',
        },
        plugins: [{
            name: "source",
            setup(builder) {
                const globalsCssPath = Bun.resolveSync("../src/styles/globals.css", import.meta.dir);
                builder.onResolve({ filter: /\?url$/ }, (args) => ({ path: args.path, namespace: "test-url" }));
                builder.onLoad({ filter: /.*/, namespace: "test-url" }, () => ({ contents: 'export default "";', loader: "js" }));
                builder.onResolve({ filter: /^@\/.*\?raw$/ }, (args) => ({ path: Bun.resolveSync("../src/" + args.path.slice(2, -4), import.meta.dir), namespace: "test-raw" }));
                builder.onLoad({ filter: /.*/, namespace: "test-raw" }, async (args) => ({
                    contents: `export default ${JSON.stringify(args.path === globalsCssPath ? readAppGlobalsSource() : await Bun.file(args.path).text())};`,
                    loader: "js",
                }));
                builder.onResolve({ filter: /^@\/components\/model-logo$/ }, () => ({ path: "model-logo", namespace: "test-icons" }));
                builder.onLoad({ filter: /.*/, namespace: "test-icons" }, () => ({ contents: "export function ModelLogo() { return null; }", loader: "js" }));
                builder.onResolve({ filter: /^@\/lib\/workspace-route-modules$/ }, () => ({ path: "workspace-route-modules", namespace: "test-preload" }));
                builder.onLoad({ filter: /.*/, namespace: "test-preload" }, () => ({ contents: "export function preloadWorkspaceRoute() {}", loader: "js" }));
                builder.onResolve({ filter: /^@\// }, (args) => ({ path: Bun.resolveSync("../src/" + args.path.slice(2), import.meta.dir) }));
            },
        }],
    });
    if (!build.success) throw new Error(build.logs.join("\n"));
    const js = await build.outputs.find((output) => output.path.endsWith(".js"))!.text();
    const css = (await build.outputs.find((output) => output.path.endsWith(".css"))?.text()) || "";
    const ok = (data: unknown) => Response.json({ code: 0, data });
    const savedConfig = {
        ...defaultConfig,
        channels: [createModelChannel({ id: "beeftv", pinned: true, enabled: true, models: ["gpt-6-astra"], modelProfiles: [{ model: "gpt-6-astra", capability: "text", protocol: "chat-completion" }] })],
    };

    server = Bun.serve({
        port: 0,
        async fetch(req) {
            const url = new URL(req.url);
            const path = url.pathname;
            if (path === "/harness.js") return new Response(js, { headers: { "Content-Type": "application/javascript" } });
            if (path === "/harness.css") return new Response(css, { headers: { "Content-Type": "text/css" } });
            if (path.endsWith("/beeftv/connection/start")) {
                startCalls += 1;
                connectionState = "connected";
                return ok({
                    state: connectionState,
                    hasCredential: true,
                    account: { id: "u-1", display_name: "测试账号", email: "tester@example.com" },
                });
            }
            if (path.endsWith("/beeftv/connection/topup/info")) {
                const snapshotBalance = balanceCny;
                if (blockTopUpInfo) {
                    blockTopUpInfo = false;
                    await topUpInfoGate.enter();
                }
                if (failTopUpInfo) {
                    return Response.json({ code: 502, reason: "bad_gateway", msg: "充值配置服务暂不可用" }, { status: 502 });
                }
                return ok({
                    currency: "CNY",
                    enableOnlineTopup: true,
                    payMethods: [
                        { type: "wxpay", name: "微信支付" },
                        { type: "alipay", name: "支付宝" },
                    ],
                    minTopup: 20,
                    maxTopup: 100000,
                    amountOptions: [50, 100, 200, 500],
                    bonusEnabled: false,
                    enableCardTopup: true,
                    card: { paymentCurrency: "USD", creditCurrency: "CNY", minAmount: 5, maxAmount: 10000, usdCnyRate: "7.12" },
                    balanceCny: snapshotBalance,
                });
            }
            if (path.endsWith("/beeftv/connection/topup/checkout")) {
                const body = (await req.json()) as Record<string, unknown>;
                checkoutCalls.push(body);
                const isCard = body.paymentMethod === "card";
                return ok({
                    tradeNo: String(body.tradeNo || "ORD-TEST-100"),
                    paymentMethod: String(body.paymentMethod || "wxpay"),
                    amount: isCard ? { currency: "USD", value: String(body.amountUsd || "10.00") } : { currency: "CNY", value: `${Number(body.amount || 100).toFixed(2)}` },
                    credit: isCard ? { currency: "CNY", value: "71.20" } : { currency: "CNY", value: `${Number(body.amount || 100).toFixed(2)}` },
                    opened: checkoutOpened,
                    openError: checkoutOpenError || undefined,
                });
            }
            if (path.endsWith("/beeftv/connection/topup/reconcile")) {
                if (reconcileStatus === "success" && (reconcileSettled || reconcileCredited)) balanceCny = "128.50";
                return ok({
                    status: reconcileStatus,
                    credited: reconcileCredited,
                    settled: reconcileSettled,
                    balanceCny,
                    connection: {
                        state: "connected",
                        hasCredential: true,
                        balance: "available",
                        balanceCny,
                        account: { id: "u-1", display_name: "测试账号", email: "tester@example.com" },
                    },
                });
            }
            if (path.endsWith("/beeftv/connection/cancel")) {
                connectionState = "cancelled";
                return ok({ state: connectionState, hasCredential: false });
            }
            if (path.endsWith("/beeftv/connection/disconnect")) {
                disconnectCalls += 1;
                connectionState = "disconnected";
                return ok({ state: connectionState, hasCredential: false, account: null });
            }
            if (path.endsWith("/beeftv/connection")) {
                connectionReads += 1;
                const snapshotState = connectionState;
                if (blockNextConnectionPoll) {
                    blockNextConnectionPoll = false;
                    await connectionPollGate.enter();
                }
                const hasRetainedCredential = snapshotState === "connected" || snapshotState === "catalog_failed" || snapshotState === "connection_error";
                return ok({
                    state: snapshotState,
                    hasCredential: hasRetainedCredential,
                    balance: hasRetainedCredential ? "available" : "unknown",
                    balanceCny: hasRetainedCredential ? balanceCny : undefined,
                    catalogFailed: snapshotState === "catalog_failed" || snapshotState === "connection_error",
                    account: hasRetainedCredential ? { id: "u-1", display_name: "测试账号", email: "tester@example.com" } : null,
                });
            }
            if (path.includes("model-config")) {
                if (req.method === "GET") {
                    catalogReads += 1;
                    if (failCatalogReads > 0) {
                        failCatalogReads -= 1;
                        return Response.json({ code: 500, msg: "Synthetic catalog failure" }, { status: 500 });
                    }
                    return ok({ config: savedConfig, revision: 1 });
                }
                return ok({ saved: true, revision: 2 });
            }
            if (path === "/api/plugins/market/curated") {
                if (url.searchParams.get("cached") === "1") {
                    return ok({ items: [] });
                }
                if (blockCuratedRemote) {
                    blockCuratedRemote = false;
                    await curatedGate.enter();
                }
                if (failCuratedRemote) {
                    return Response.json({ code: 502, msg: "测试推荐源暂不可用" }, { status: 502 });
                }
                return ok({
                    items: [{ id: "demo-curated", packageName: "demo-curated", name: "精选演示插件", description: "用于验证冷启动加载态", version: "0.1.0", recommended: true }],
                });
            }
            if (path === "/api/plugins/market/search") {
                if (failNpmSearch) {
                    return Response.json({ code: 502, msg: "社区搜索暂不可用" }, { status: 502 });
                }
                return ok({ items: [] });
            }
            if (path === "/api/workspace/network-proxy") {
                if (req.method === "PUT") {
                    const body = (await req.json()) as { mode?: string };
                    networkProxyPutModes.push(String(body.mode ?? ""));
                    if (holdNetworkProxySave) {
                        await networkProxySaveGate.enter();
                    }
                    if (failNetworkProxySave) {
                        return Response.json({ code: 500, msg: "网络代理设置保存失败" }, { status: 500 });
                    }
                    networkProxyMode = body.mode === "direct" ? "direct" : "system";
                    networkProxyEffectiveMode = networkProxyMode === "direct" ? "direct" : "system";
                    return ok({
                        mode: networkProxyMode,
                        effectiveMode: networkProxyEffectiveMode,
                        autoConfigOnly: false,
                        assistantRestarted: !networkProxyRestartPending,
                        assistantRestartPending: networkProxyRestartPending,
                    });
                }
                if (failNetworkProxyGet) {
                    return Response.json({ code: 500, msg: "读取网络代理设置失败" }, { status: 500 });
                }
                return ok({
                    mode: networkProxyMode,
                    effectiveMode: networkProxyEffectiveMode,
                    autoConfigOnly: false,
                    assistantRestartPending: networkProxyRestartPending,
                });
            }
            if (path === "/api/workspace/settings") {
                const buildSnapshot = () => ({
                    revision: workspaceSettingsRevision,
                    preferences: { ...workspacePreferences },
                    autoDownload: {
                        enabled: workspacePreferences.autoDownloadEnabled,
                        directory: workspacePreferences.autoDownloadCustomDir || "/tmp/BeefTV",
                        defaultDirectory: "/tmp/BeefTV",
                        customDirectory: workspacePreferences.autoDownloadCustomDir,
                        available: true,
                        backendManaged: true,
                    },
                    networkProxy: {
                        mode: networkProxyMode,
                        effectiveMode: networkProxyEffectiveMode,
                        autoConfigOnly: false,
                        assistantRestartPending: networkProxyRestartPending,
                    },
                    canvasDocumentLimitMB: 64,
                    defaultModels: { available: true },
                });
                if (req.method === "PATCH") {
                    const body = (await req.json()) as Record<string, unknown>;
                    if (body.theme === "dark" || body.theme === "light" || body.theme === "system") {
                        workspacePreferences.theme = body.theme;
                    }
                    if (typeof body.taskCompletionSound === "boolean") {
                        workspacePreferences.taskCompletionSound = body.taskCompletionSound;
                    }
                    if (
                        body.taskCompletionSoundPreset === "chime" ||
                        body.taskCompletionSoundPreset === "glass" ||
                        body.taskCompletionSoundPreset === "marimba" ||
                        body.taskCompletionSoundPreset === "chord" ||
                        body.taskCompletionSoundPreset === "bubble" ||
                        body.taskCompletionSoundPreset === "bell"
                    ) {
                        workspacePreferences.taskCompletionSoundPreset = body.taskCompletionSoundPreset;
                    }
                    if (typeof body.taskCompletionSoundVolume === "number" && Number.isFinite(body.taskCompletionSoundVolume)) {
                        workspacePreferences.taskCompletionSoundVolume = Math.min(100, Math.max(0, Math.round(body.taskCompletionSoundVolume)));
                    }
                    if (typeof body.taskWorkerConcurrency === "number" && Number.isFinite(body.taskWorkerConcurrency)) {
                        workspacePreferences.taskWorkerConcurrency = Math.min(100, Math.max(1, Math.round(body.taskWorkerConcurrency)));
                    }
                    if (body.videoDefaultAudio === "model" || body.videoDefaultAudio === "on" || body.videoDefaultAudio === "off") {
                        workspacePreferences.videoDefaultAudio = body.videoDefaultAudio;
                    }
                    if (typeof body.autoDownloadEnabled === "boolean") {
                        workspacePreferences.autoDownloadEnabled = body.autoDownloadEnabled;
                    }
                    if (typeof body.autoDownloadDirectory === "string") {
                        workspacePreferences.autoDownloadCustomDir = body.autoDownloadDirectory;
                    }
                    if (typeof body.autoDownloadUpdates === "boolean") {
                        workspacePreferences.autoDownloadUpdates = body.autoDownloadUpdates;
                    }
                    if (body.closeWindowBehavior === "tray" || body.closeWindowBehavior === "quit") {
                        workspacePreferences.closeWindowBehavior = body.closeWindowBehavior;
                    }
                    workspaceSettingsRevision += 1;
                }
                return ok(buildSnapshot());
            }
            if (path.startsWith("/api/")) return ok({ items: [], plugins: [], states: {} });
            return new Response('<html><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/harness.css"><div id="root"></div><script type="module" src="/harness.js"></script></html>', {
                headers: { "Content-Type": "text/html" },
            });
        },
    });
    const executablePath = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((p): p is string => Boolean(p && existsSync(p)));
    browser = await chromium.launch({ executablePath, headless: true });
}, 60000);

afterAll(async () => {
    connectionPollGate.release();
    curatedGate.release();
    topUpInfoGate.release();
    server?.stop(true);
    await browser?.close();
}, 30000);

test("account settings opens problem diagnostics as its own section without leaving the dialog", async () => {
    const page = await browser.newPage({ viewport: { width: 960, height: 760 }, reducedMotion: "reduce" });
    try {
        await page.route("**/api/diagnostics/preview", (route) => route.fulfill({
            json: { code: 0, data: { taskCount: 3, apiCallCount: 5 } },
        }));
        await page.goto(server.url.toString());
        await page.getByRole("button", { name: "登录 BeefTV", exact: true }).click();
        const modal = page.locator(".account-settings-modal");
        const diagnostics = modal.getByRole("button", { name: "问题诊断", exact: true });
        const url = page.url();
        await diagnostics.click();
        expect(await diagnostics.getAttribute("aria-current")).toBe("page");
        await modal.getByRole("heading", { name: "问题诊断", exact: true }).waitFor();
        await modal.getByText("包含 3 个任务、5 次请求与前端日志。", { exact: true }).waitFor({ timeout: 5000 });
        expect(await modal.getByRole("button", { name: "导出诊断包" }).isVisible()).toBe(true);
        expect(await modal.getByRole("button", { name: "重新检查" }).isVisible()).toBe(true);
        expect(page.url()).toBe(url);
        await modal.getByRole("button", { name: "通用设置", exact: true }).click();
        expect(await modal.getByText("连接诊断", { exact: true }).count()).toBe(0);
    } finally {
        await page.close();
    }
}, 30000);

test("general settings switches network proxy mode, recovers from load errors, and never wedges saving across tab switches", async () => {
    failNetworkProxyGet = true;
    const page = await browser.newPage({ viewport: { width: 960, height: 760 } });
    try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await page.goto(server.url.toString());
        await page.getByRole("button", { name: "登录 BeefTV", exact: true }).click();
        const modal = page.locator(".account-settings-modal");
        await modal.waitFor();
        await modal.getByRole("button", { name: "通用设置", exact: true }).click();
        await modal.getByRole("alert").filter({ hasText: "读取网络代理设置失败" }).waitFor();

        // Retry button recovers cleanly from an initial load failure and lands on default direct mode.
        failNetworkProxyGet = false;
        await modal.getByRole("button", { name: /^重\s*试$/ }).click();
        await modal.getByText("默认不使用代理，BeefTV 与内置助手均直连；", { exact: false }).waitFor();

        const proxyControl = modal.getByRole("radiogroup", { name: "网络代理" });
        networkProxyRestartPending = true;
        await proxyControl.getByText("跟随系统", { exact: true }).click();
        await modal.getByText("当前已跟随系统代理。", { exact: false }).waitFor();
        await modal.getByText("助手当前正忙或正在重启，空闲后将自动应用新设置。").waitFor();
        expect(networkProxyPutModes).toEqual(["system"]);

        // Save error renders in destructive color inline without duplicating error toasts.
        failNetworkProxySave = true;
        await proxyControl.getByText("不使用代理", { exact: true }).click();
        const errorAlert = modal.getByRole("alert").filter({ hasText: "网络代理设置保存失败" });
        await errorAlert.waitFor();
        const errorColors = await errorAlert.evaluate((node) => {
            const probe = document.createElement("span");
            probe.style.color = "var(--destructive)";
            node.parentElement?.appendChild(probe);
            const destructiveColor = getComputedStyle(probe).color;
            probe.remove();
            return { actual: getComputedStyle(node).color, expected: destructiveColor };
        });
        expect(errorColors.actual).toBe(errorColors.expected);
        expect(await page.locator(".ant-message-error").count()).toBe(0);
        expect(networkProxyMode).toBe("system");

        // Switching tabs while a PUT is in flight must never leave the Segmented stuck disabled.
        failNetworkProxySave = false;
        networkProxyRestartPending = false;
        holdNetworkProxySave = true;
        await proxyControl.getByText("不使用代理", { exact: true }).click();
        await networkProxySaveGate.entered;
        await modal.getByRole("button", { name: "账号与余额", exact: true }).click();
        await modal.getByRole("button", { name: "通用设置", exact: true }).click();
        networkProxySaveGate.release();
        await modal.getByText("默认不使用代理，BeefTV 与内置助手均直连；", { exact: false }).waitFor();
        await page.waitForFunction(() => {
            const el = document.querySelector('.account-settings-modal [role="radiogroup"][aria-label="网络代理"]');
            return Boolean(el && !el.classList.contains("ant-segmented-disabled"));
        });
        holdNetworkProxySave = false;
        await proxyControl.getByText("跟随系统", { exact: true }).click();
        await modal.getByText("当前已跟随系统代理。", { exact: false }).waitFor();
        expect(networkProxyMode).toBe("system");
    } finally {
        await page.close();
    }
}, 30000);

test("opening sidebar account modal never auto-starts OAuth; explicit login, changelog, and manual sync retry work", async () => {
    failCatalogReads = 1;
    const page = await browser.newPage({ viewport: { width: 960, height: 760 } });
    try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await page.goto(server.url.toString());
        const trigger = page.getByRole("button", { name: "登录 BeefTV", exact: true });
        await trigger.waitFor();
        expect(connectionReads).toBe(1);

        await trigger.click();
        const modal = page.locator(".account-settings-modal");
        await modal.waitFor();
        expect(startCalls).toBe(0);

        await modal.getByRole("button", { name: "通用设置" }).click();
        expect(await modal.innerText()).toContain(version);
        await modal.getByRole("button", { name: /查看更新日志/ }).click();
        const changelogDialog = page.locator(".app-changelog-modal .ant-modal");
        await changelogDialog.waitFor();
        expect(await changelogDialog.innerText()).toContain(version);
        await changelogDialog.locator(".ant-modal-close").click();
        await changelogDialog.waitFor({ state: "hidden" });

        await modal.getByRole("button", { name: "账号与余额" }).click();
        await modal.getByRole("button", { name: /^登\s*录$/ }).click();
        await modal.getByText("测试账号").waitFor();
        expect(startCalls).toBe(1);

        await modal.getByRole("button", { name: "模型与渠道", exact: true }).click();
        await modal.getByText("模型同步失败").waitFor();
        expect(catalogReads).toBe(1);

        await modal.getByRole("button", { name: "重试同步", exact: true }).click();
        await modal.getByText("已连接，模型已同步到本地").waitFor();
        expect(catalogReads).toBe(2);
    } finally {
        await page.close();
    }
}, 30000);

test("catalog_failed keeps authenticated account identity/wallet and retries backend catalog finalize", async () => {
    connectionState = "catalog_failed";
    const page = await browser.newPage({ viewport: { width: 960, height: 760 } });
    try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await page.goto(server.url.toString());
        const trigger = page.getByRole("button", { name: "BeefTV 账户：测试账号", exact: true });
        await trigger.waitFor();
        await trigger.click();

        const modal = page.locator(".account-settings-modal");
        await modal.waitFor();
        expect(startCalls).toBe(0);
        expect(await modal.getByRole("button", { name: "余额与用量" }).isDisabled()).toBe(false);
        expect(await modal.innerText()).toContain("模型列表读取失败，请重试");

        await modal.getByRole("button", { name: "模型与渠道", exact: true }).click();
        await modal.getByText("模型同步失败").waitFor();
        await modal.getByRole("button", { name: "重试同步", exact: true }).click();
        await modal.getByText("已连接，模型已同步到本地").waitFor();
        expect(startCalls).toBe(1);
    } finally {
        await page.close();
    }
}, 30000);

test("connection_error with catalogFailed=true retries backend finalize from model tab", async () => {
    connectionState = "connection_error";
    const page = await browser.newPage({ viewport: { width: 960, height: 760 } });
    try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await page.goto(server.url.toString());
        await page.getByRole("button", { name: "登录 BeefTV", exact: true }).click();
        const modal = page.locator(".account-settings-modal");
        await modal.waitFor();
        await modal.getByRole("button", { name: "模型与渠道", exact: true }).click();
        await modal.getByText("模型同步失败").waitFor();
        await modal.getByRole("button", { name: "重试同步", exact: true }).click();
        await modal.getByText("已连接，模型已同步到本地").waitFor();
        expect(startCalls).toBe(1);
    } finally {
        await page.close();
    }
}, 30000);

test("stale background poll cannot overwrite a newer connection action result", async () => {
    connectionState = "pending";
    const page = await browser.newPage({ viewport: { width: 960, height: 760 } });
    try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await page.goto(server.url.toString());
        const trigger = page.getByRole("button", { name: "等待登录确认", exact: true });
        await trigger.waitFor();
        await trigger.click();
        const modal = page.locator(".account-settings-modal");
        await modal.waitFor();

        blockNextConnectionPoll = true;
        await connectionPollGate.entered;

        await modal.getByRole("button", { name: "取消本次登录", exact: true }).click();
        await modal.getByText("已取消本次连接").waitFor();

        connectionPollGate.release();
        await page.waitForTimeout(250);
        expect(await modal.innerText()).toContain("已取消本次连接");
        expect(await modal.innerText()).not.toContain("请在浏览器中确认授权");
    } finally {
        await page.close();
    }
}, 30000);

test("sidebar project context menu edits, copies, exports and confirms removal of the selected project", async () => {
    const page = await browser.newPage({ viewport: { width: 1120, height: 780 }, acceptDownloads: true });
    page.setDefaultTimeout(3000);
    page.on("pageerror", error => console.error(error));
    const originals = [
        { id: "project-menu-root", title: "菜单测试项目", workspaceProjectId: "project-menu-root" },
        { id: "project-menu-child", title: "测试子画布", workspaceProjectId: "project-menu-root" },
    ];
    const time = new Date().toISOString();
    const documents = new Map(originals.map(project => [project.id, {
        ...project, nodes: [], connections: [], revision: 1, createdAt: time, updatedAt: time,
    }]));
    const copies: string[] = [];
    const deleted: string[] = [];
    try {
        await page.route(/\/api\/(canvas-projects\/[^/]+|ops\/canvas\.document\.(patch|commit))$/, async route => {
            const req = route.request();
            const path = new URL(req.url()).pathname;
            const id = decodeURIComponent(path.split("/").at(-1)!);
            const respond = (data: unknown) => route.fulfill({ json: { code: 0, data } });
            if (req.method() === "GET") return respond({ project: documents.get(id) });
            if (req.method() === "PUT") {
                const project = { ...req.postDataJSON().project, id, revision: 1 };
                documents.set(id, project);
                copies.push(id);
                return respond({ project });
            }
            if (req.method() === "DELETE") {
                deleted.push(id);
                documents.delete(id);
                return respond({});
            }
            const { params } = req.postDataJSON();
            const stored = documents.get(params.canvasId)!;
            const project = { ...stored, ...params.document, ...params.fields, revision: stored.revision + 1 };
            documents.set(project.id, project);
            return respond({ result: { ...project, canvasId: project.id, document: project } });
        });
        await page.goto(new URL("?utility&projectActions", server.url).toString());
        const row = (name: string) => page.getByRole("button", { name, exact: true });
        const menu = page.getByRole("menu", { name: "画布操作" });
        const open = async (name: string) => {
            await menu.waitFor({ state: "hidden" });
            await row(name).click({ button: "right" });
            await menu.waitFor({ timeout: 2000 });
        };
        const waitForRightPlacement = () => page.waitForFunction(() => {
            const popup = document.querySelector(".workspace-project-row-dropdown");
            const list = popup?.querySelector('[role="menu"]');
            const anchor = document.querySelector('.workspace-active-project-row[data-menu-open="true"]');
            if (!popup || !list || !anchor) return false;
            const classes = `${popup.className} ${list.className}`;
            if (/(?:^|\s)\S+-(?:enter|leave|appear)(?:-active|-prepare)?(?:\s|$)/.test(classes)) return false;
            const menuRect = list.getBoundingClientRect();
            const rowRect = anchor.getBoundingClientRect();
            return menuRect.width > 0 && menuRect.height > 0
                && !popup.getAnimations({ subtree: true }).some(animation => animation.playState === "running")
                && menuRect.left >= rowRect.right && menuRect.top >= 0 && menuRect.bottom <= window.innerHeight + 1;
        }, null, { timeout: 2000 });

        await open("菜单测试项目");
        await waitForRightPlacement();
        const rightClickPosition = await menu.boundingBox();
        await page.keyboard.press("Escape");
        await menu.waitFor({ state: "hidden" });
        await row("菜单测试项目").hover();
        await page.getByRole("button", { name: "更多选项 菜单测试项目" }).click();
        await waitForRightPlacement();
        expect(await menu.boundingBox()).toEqual(rightClickPosition);
        await page.keyboard.press("Escape");
        await menu.waitFor({ state: "hidden" });
        await page.setViewportSize({ width: 1120, height: 460 });
        await row("菜单测试项目").press("Shift+F10");
        await waitForRightPlacement();
        await page.keyboard.press("Escape");
        await menu.waitFor({ state: "hidden" });
        await page.setViewportSize({ width: 1120, height: 780 });
        await open("菜单测试项目");
        expect(await menu.getByRole("menuitem").allTextContents()).toEqual([
            "在新窗口打开",
            "在画布中打开",
            "移入项目",
            "重命名",
            "创建副本",
            "下载全部素材",
            "导出画布",
            "归档画布",
            "删除画布",
        ]);
        expect(await row("菜单测试项目").locator("..").getAttribute("data-current")).toBe("false");
        await menu.getByRole("menuitem", { name: "重命名" }).click();
        const rename = page.getByRole("region", { name: "项目列表" }).getByRole("textbox", { name: "重命名画布 菜单测试项目" });
        await rename.waitFor({ timeout: 2000 });
        expect(await rename.inputValue()).toBe("菜单测试项目");
        expect(await page.getByRole("dialog").count()).toBe(0);
        await rename.fill("取消这次改名");
        await rename.press("Escape");
        await row("菜单测试项目").waitFor();
        expect(documents.get("project-menu-root")?.title).toBe("菜单测试项目");

        await open("菜单测试项目");
        await menu.getByRole("menuitem", { name: "重命名" }).click();
        await rename.fill("菜单已改名");
        const [renameSaved] = await Promise.all([
            page.waitForResponse(response => /\/api\/(ops\/canvas\.document\.(patch|commit)|canvas-projects\/project-menu-root)$/.test(new URL(response.url()).pathname)
                && response.request().method() !== "GET"),
            rename.press("Enter"),
        ]);
        expect(renameSaved.ok()).toBe(true);
        await rename.waitFor({ state: "hidden" });
        await row("菜单已改名").waitFor();
        expect(documents.get("project-menu-root")?.title).toBe("菜单已改名");

        await open("菜单已改名");
        await menu.getByRole("menuitem", { name: "创建副本" }).click();
        await row("菜单已改名 副本").waitFor();
        expect(await rename.count()).toBe(0);
        expect(await page.getByRole("dialog").count()).toBe(0);

        await open("菜单已改名");
        const downloadEvent = page.waitForEvent("download");
        await menu.getByRole("menuitem", { name: "导出画布" }).click();
        const download = await downloadEvent;
        expect(copies).toHaveLength(1);
        expect(documents.get(copies[0])?.workspaceProjectId).toBe(copies[0]);
        expect(download.suggestedFilename()).toMatch(/菜单已改名.*\.zip$/);
        const archive = unzipSync(readFileSync((await download.path())!));
        const backup = JSON.parse(new TextDecoder().decode(archive["projects.json"]));
        expect(backup.projects).toHaveLength(1);

        // Legacy child canvas is surfaced as its own independent project in the sidebar and unaffected by deleting the old root.
        expect(await row("测试子画布").isVisible()).toBe(true);
        await open("菜单已改名");
        await menu.getByRole("menuitem", { name: "删除画布" }).click();
        const dialog = page.getByRole("dialog");
        await dialog.waitFor();
        expect(await dialog.textContent()).toContain("将删除此画布");
        expect(deleted).toEqual([]);
        await dialog.getByRole("button", { name: /取\s*消/ }).click();
        await dialog.waitFor({ state: "hidden" });
        expect(deleted).toEqual([]);
        await open("菜单已改名");
        await menu.getByRole("menuitem", { name: "删除画布" }).click();
        await dialog.waitFor();
        await dialog.getByRole("button", { name: /删\s*除/ }).click();
        await dialog.waitFor({ state: "hidden" });
        await row("菜单已改名").waitFor({ state: "hidden" });
        expect(deleted).toEqual(["project-menu-root"]);
        expect(await row("测试子画布").isVisible()).toBe(true);
        expect(await row("相邻项目").isVisible()).toBe(true);
        expect(await row("菜单已改名 副本").isVisible()).toBe(true);
    } finally {
        await page.close();
    }
}, 20000);

test("sidebar reports a failed project deletion, keeps the project in place, and succeeds on retry", async () => {
    const page = await browser.newPage({ viewport: { width: 1120, height: 780 } });
    page.setDefaultTimeout(3500);
    const requests: string[] = [];
    let failRoot = true;
    try {
        await page.route(/\/api\/canvas-projects\/[^/]+$/, async route => {
            const request = route.request();
            if (request.method() !== "DELETE") return route.fallback();
            const id = new URL(request.url()).pathname.split("/").at(-1)!;
            requests.push(id);
            if (failRoot && id === "project-menu-root") {
                return route.fulfill({ status: 500, json: { code: 500, msg: "Synthetic delete failure" } });
            }
            return route.fulfill({ json: { code: 0, data: {} } });
        });
        await page.goto(new URL("?utility&projectActions&activeProject", server.url).toString());
        const row = (name: string) => page.getByRole("button", { name, exact: true });
        const remove = async (name: string) => {
            await row(name).click({ button: "right" });
            await page.getByRole("menu", { name: "画布操作" }).getByRole("menuitem", { name: "删除画布" }).click();
            const dialog = page.getByRole("dialog");
            await dialog.waitFor();
            expect(await dialog.textContent()).toContain("将删除此画布");
            await dialog.getByRole("button", { name: /删\s*除/ }).click();
        };
        await remove("菜单测试项目");
        await page.getByRole("alert").waitFor();
        expect(await row("菜单测试项目").isVisible()).toBe(true);
        expect(await row("测试子画布").isVisible()).toBe(true);
        expect(requests).toEqual(["project-menu-root"]);

        await page.getByRole("dialog").getByRole("button", { name: /取\s*消/ }).click();
        await page.getByRole("dialog").waitFor({ state: "hidden" });

        failRoot = false;
        await remove("菜单测试项目");
        await page.getByRole("dialog").waitFor({ state: "hidden" });
        await row("菜单测试项目").waitFor({ state: "hidden" });
        await page.waitForFunction(() => document.querySelector('[data-testid="workspace-location"]')?.textContent === "/");
        expect(await row("测试子画布").isVisible()).toBe(true);
        expect(requests).toEqual(["project-menu-root", "project-menu-root"]);
    } finally {
        await page.close();
    }
}, 20000);

test("the default sidebar wordmark has room for italic glyphs and long custom names can truncate", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 760 } });
    try {
        const url = new URL("?utility", server.url);
        await page.goto(url.toString());
        await page.locator(".app-workspace-sidebar-nav").evaluate(element => element.parentElement!.classList.add("app-workspace-sidebar"));
        const wordmark = page.locator(".app-workspace-brand-wordmark");
        const style = await wordmark.evaluate((element) => {
            const { overflowX, fontStyle, paddingInlineEnd } = getComputedStyle(element);
            const collapse = document.querySelector('[aria-label="收起侧栏"]')!;
            return { overflowX, fontStyle, padding: parseFloat(paddingInlineEnd), gap: collapse.getBoundingClientRect().left - element.getBoundingClientRect().right };
        });
        expect(style.padding).toBeGreaterThanOrEqual(3);
        expect(style.overflowX).toBe("visible");
        expect(style.fontStyle).toBe("italic");
        expect(style.gap).toBeGreaterThan(0);

        const custom = "A custom workspace brand name longer than the available sidebar width";
        url.searchParams.set("brand", custom);
        await page.goto(url.toString());
        const customWordmark = page.getByRole("link", { name: `${custom}首页` }).getByText(custom, { exact: true });
        expect(await customWordmark.evaluate((element) => {
            const { overflowX, textOverflow, whiteSpace } = getComputedStyle(element);
            return { overflowX, textOverflow, whiteSpace };
        })).toEqual({ overflowX: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" });
    } finally {
        await page.close();
    }
}, 15000);

test("mac titlebar aligns its fixed toggle and sidebar content fades during reversible desktop motion", async () => {
    const page = await browser.newPage({ viewport: { width: 1350, height: 820 } });
    try {
        await page.goto(`${server.url}?shell&macTitlebar`);
        const toggle = page.locator(".app-workspace-window-sidebar-button");
        const sidebar = page.locator("#app-workspace-sidebar");
        await toggle.waitFor();

        const initial = await toggle.boundingBox();
        const brand = await page.locator(".app-workspace-brand-wordmark").boundingBox();
        expect(initial).not.toBeNull();
        const windowBar = await page.locator(".app-workspace-window-bar").boundingBox();
        expect(initial!.x + initial!.width / 2 - windowBar!.x).toBe(107);
        expect(initial!.y + initial!.height / 2 - windowBar!.y).toBe(26);
        expect(brand!.y).toBeGreaterThan(initial!.y + initial!.height);
        expect(await page.locator(".app-workspace-window-bar").evaluate((bar) => getComputedStyle(bar).getPropertyValue("--wails-draggable").trim())).toBe("drag");
        expect(await toggle.evaluate((button) => getComputedStyle(button).getPropertyValue("--wails-draggable").trim())).toBe("no-drag");

        const widths = await toggle.evaluate(async (button: HTMLButtonElement) => {
            const panel = document.getElementById("app-workspace-sidebar")!;
            const nav = panel.querySelector(".app-workspace-sidebar-nav")!;
            const width = () => panel.getBoundingClientRect().width;
            const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
            const expanded = width();
            button.focus();
            button.click();
            let inFlight = expanded;
            let opacity = 1;
            for (let index = 0; index < 12 && (inFlight === expanded || opacity === 1); index++) {
                await frame();
                inFlight = width();
                opacity = Number(getComputedStyle(nav).opacity);
            }
            const stillShowingExpanded = Boolean(nav.querySelector(".app-workspace-brand-wordmark"));
            button.click();
            return { expanded, inFlight, opacity, stillShowingExpanded, focused: document.activeElement === button };
        });
        expect(widths.expanded).toBe(240);
        expect(widths.inFlight).toBeLessThan(240);
        expect(widths.inFlight).toBeGreaterThan(78);
        expect(widths.opacity).toBeGreaterThan(0);
        expect(widths.opacity).toBeLessThan(1);
        expect(widths.stillShowingExpanded).toBe(true);
        expect(widths.focused).toBe(true);
        await page.waitForFunction(() => document.getElementById("app-workspace-sidebar")!.getBoundingClientRect().width === 240);
        expect(await toggle.boundingBox()).toEqual(initial);
        expect(await sidebar.evaluate((panel) => panel.classList.contains("is-collapsed"))).toBe(false);

        await toggle.press("Enter");
        await page.waitForFunction(() => {
            const nav = document.querySelector("#app-workspace-sidebar .app-workspace-sidebar-nav.is-collapsed");
            return nav && getComputedStyle(nav).opacity === "1";
        }, null, { timeout: 3000 });
        expect(await toggle.getAttribute("aria-expanded")).toBe("false");
        expect(await toggle.boundingBox()).toEqual(initial);
        const compactBrand = sidebar.getByRole("link", { name: "BeefTV首页" });
        await compactBrand.waitFor({ timeout: 3000 });
        const mark = await compactBrand.locator(".brand-logo-frame").boundingBox();
        const compactSidebar = await sidebar.boundingBox();
        expect(mark!.y).toBeGreaterThanOrEqual(windowBar!.y + windowBar!.height);
        expect(Math.abs(mark!.x + mark!.width / 2 - (compactSidebar!.x + compactSidebar!.width / 2))).toBeLessThanOrEqual(1);
        expect(await compactBrand.getAttribute("href")).toBe("/");
        expect(await compactBrand.locator(".app-workspace-brand-wordmark").count()).toBe(0);

        await page.emulateMedia({ reducedMotion: "reduce" });
        await toggle.press("Enter");
        expect(await sidebar.evaluate((panel) => panel.getBoundingClientRect().width)).toBe(240);
        expect(await toggle.getAttribute("aria-expanded")).toBe("true");
        expect(await sidebar.getAttribute("data-sidebar-fading")).toBeNull();
        expect(await toggle.boundingBox()).toEqual(initial);
    } finally {
        await page.close();
    }
});

test("narrow sidebar slides as an overlay and becomes inert when dismissed", async () => {
    const page = await browser.newPage({ viewport: { width: 820, height: 700 } });
    try {
        await page.goto(`${server.url}?shell&macTitlebar`);
        const toggle = page.locator(".app-workspace-window-sidebar-button");
        const sidebar = page.locator("#app-workspace-sidebar");
        const stage = page.locator(".app-workspace-stage");
        await toggle.waitFor();
        const stageBefore = await stage.boundingBox();
        const closed = await sidebar.boundingBox();
        expect(closed!.x + closed!.width).toBe(0);

        await toggle.press("Enter");
        await page.waitForFunction(() => document.getElementById("app-workspace-sidebar")!.getBoundingClientRect().left === 6);
        expect((await sidebar.boundingBox())!.width).toBe(closed!.width);
        expect(await sidebar.evaluate((panel: HTMLElement) => panel.inert)).toBe(false);
        expect(await stage.boundingBox()).toEqual(stageBefore);

        await page.mouse.click(600, 170);
        await page.waitForFunction(() => document.getElementById("app-workspace-sidebar")!.inert);
        await page.waitForFunction(() => getComputedStyle(document.getElementById("app-workspace-sidebar")!).visibility === "hidden");
        expect(await toggle.getAttribute("aria-expanded")).toBe("false");
    } finally {
        await page.close();
    }
});

test("canvas sidebar closes smoothly in place and stays out of the tab order", async () => {
    const page = await browser.newPage({ viewport: { width: 1350, height: 820 } });
    try {
        await page.goto(`${server.url}?shell&activeProject`);
        const sidebar = page.locator("#app-workspace-sidebar");
        await sidebar.waitFor({ state: "attached" });
        const panel = await sidebar.elementHandle();
        expect(await panel!.evaluate((element: HTMLElement) => element.inert)).toBe(true);

        await page.keyboard.press("Control+Backslash");
        await page.waitForFunction(() => document.getElementById("app-workspace-sidebar")!.getBoundingClientRect().width === 240);
        await page.getByRole("button", { name: "收起侧栏", exact: true }).click();
        expect(await panel!.evaluate((element: HTMLElement) => element.inert && element.isConnected)).toBe(true);
        await page.waitForFunction(() => getComputedStyle(document.getElementById("app-workspace-sidebar")!).visibility === "hidden", null, { timeout: 3000 });
        expect(await panel!.evaluate((element) => element.getBoundingClientRect().width)).toBe(0);
    } finally {
        await page.close();
    }
});

test("collapsing sidebar closes help popover without stealing focus from the collapse button", async () => {
    const page = await browser.newPage({ viewport: { width: 960, height: 760 } });
    try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await page.goto(server.url.toString());
        await page.getByRole("button", { name: "帮助与反馈" }).click();
        await page.getByRole("menuitem", { name: "使用文档" }).waitFor();

        const collapseBtn = page.getByRole("button", { name: "切换侧栏收起" });
        await collapseBtn.click();
        expect(await collapseBtn.evaluate((el) => document.activeElement === el)).toBe(true);

        await collapseBtn.click();
        const helpBtn = page.getByRole("button", { name: "帮助与反馈" });
        expect(await helpBtn.getAttribute("aria-expanded")).toBe("false");
    } finally {
        await page.close();
    }
}, 30000);

test("sidebar highlights only the latest selection during rapid navigation", async () => {
    const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    try {
        await page.goto(new URL("?utility", server.url).toString());
        const project = page.getByRole("link", { name: "项目", exact: true });
        await project.click();
        await page.waitForFunction(() => document.querySelector('a[href="/project"]')?.getAttribute("aria-current") === "page");
        await page.mouse.move(500, 60);

        const updates = await page.evaluate(async () => {
            const links = [...document.querySelectorAll<HTMLAnchorElement>("a[data-nav-id]")];
            const destinations = ["/assets", "/skills", "/plugins", "/project", "/skills", "/assets"];
            const rows = links.filter((link) => destinations.includes(link.pathname));
            const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
            const updates = [];
            for (const path of destinations) {
                const link = rows.find((row) => row.pathname === path)!;
                link.click();
                for (let frame = 0; frame < 10; frame += 1) {
                    await nextFrame();
                    if (link.getAttribute("aria-current") === "page") break;
                }
                await nextFrame();
                updates.push({
                    path,
                    selected: rows.filter((row) => row.getAttribute("aria-current") === "page").map((row) => row.pathname),
                    painted: rows.filter((row) => getComputedStyle(row).backgroundColor !== "rgba(0, 0, 0, 0)").map((row) => row.pathname),
                });
            }
            return updates;
        });
        expect(updates).toEqual(updates.map(({ path }) => ({ path, selected: [path], painted: [path] })));
    } finally {
        await page.close();
    }
}, 10000);

test("sidebar exposes explicit Settings entry opening General/Proxy directly and consolidates help links cleanly", async () => {
    const page = await browser.newPage({ viewport: { width: 1080, height: 760 } });
    try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await page.goto(new URL("?utility", server.url).toString());

        // Main sidebar stays focused without low-frequency settings clutter.
        expect(await page.locator('[data-nav-id="settings:channels"]').count()).toBe(0);
        expect(await page.locator('[data-nav-id="settings:storage"]').count()).toBe(0);
        expect(await page.locator('[data-nav-id="agents"]').count()).toBe(0);

        // Explicit Settings button opens unified Settings directly to General (with Network Proxy visible).
        await page.getByRole("button", { name: "设置", exact: true }).click();
        const modal = page.locator(".account-settings-modal");
        await modal.waitFor();
        await modal.getByRole("heading", { name: "通用设置", exact: true }).waitFor();
        await modal.getByRole("radiogroup", { name: "网络代理" }).waitFor();

        const audio = modal.getByRole("radiogroup", { name: "视频默认生成声音" });
        await audio.getByText("跟随模型", { exact: true }).waitFor();
        expect(await audio.getByRole("radio", { name: "跟随模型" }).isChecked()).toBe(true);
        const saveAudio = waitForWorkspaceSettingsPatch(page, (body) => body.videoDefaultAudio === "off");
        await audio.getByText("默认关闭", { exact: true }).click();
        expect((await saveAudio).ok()).toBe(true);
        expect(workspacePreferences.videoDefaultAudio).toBe("off");

        // All unified sections are reachable inside the same dialog.
        for (const label of ["账号与余额", "模型与渠道", "提示词偏好", "存储与缓存", "外部工具 (MCP)", "问题诊断"]) {
            await modal.getByRole("button", { name: label, exact: true }).click();
            await modal.getByRole("heading", { name: label, exact: true }).waitFor();
        }
        await modal.locator(".ant-modal-close").click();
        await modal.waitFor({ state: "hidden" });

        // Help menu consolidates video tutorials, docs, website, GitHub, X, and WeChat.
        await page.getByRole("button", { name: "帮助与反馈", exact: true }).click();
        const menu = page.locator(".app-workspace-help-menu");
        await menu.waitFor();
        for (const [name, href] of [
            ["新手教程", "https://beeftv.cn/help/videos/"],
            ["使用文档", "https://docs.beeftv.cn/"],
            ["BeefTV 官网", "https://beeftv.cn/"],
            ["GitHub 仓库", "https://github.com/glanderness/BeefTV"],
            ["官方 X 账号", "https://x.com/beefnoode"],
        ] as const) {
            const link = menu.getByRole("menuitem", { name });
            expect(await link.getAttribute("href")).toBe(href);
        }
        await menu.getByRole("menuitem", { name: "微信联系与反馈群" }).click();
        await menu.getByAltText("个人微信二维码").waitFor();
        expect(await menu.getByRole("button", { name: /导出诊断包/ }).count()).toBe(0);
    } finally {
        await page.close();
    }
}, 30000);

test("workspace search shortcut preserves an open model service draft", async () => {
    const page = await browser.newPage({ viewport: { width: 1200, height: 850 } });
    try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await page.goto(new URL("?shell", server.url).toString());
        const search = page.getByPlaceholder(/搜索页面、设置或操作/);
        await page.keyboard.press("Control+k");
        await search.waitFor();
        await page.keyboard.press("Escape");
        await search.waitFor({ state: "hidden" });
        await page.getByRole("button", { name: "设置", exact: true }).click();
        await page.getByRole("button", { name: "模型与渠道", exact: true }).click();
        await page.getByRole("button", { name: "添加模型服务", exact: true }).first().click();
        const name = page.getByRole("textbox", { name: "连接名称", exact: true });
        await name.fill("待保存的模型服务");
        for (const shortcut of ["Control+k", "Meta+k"]) {
            await page.keyboard.press(shortcut);
            await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
            expect(await search.isVisible()).toBe(false);
            expect(await name.inputValue({ timeout: 1500 })).toBe("待保存的模型服务");
        }
        await page.keyboard.press("Escape");
        await name.waitFor({ state: "hidden" });
        await page.keyboard.press("Control+k");
        await search.waitFor();
    } finally {
        await page.close();
    }
}, 15000);

test("sidebar utility bar stays clean when idle, auto-downloads updates to ready capsule, and opens changelog from help menu", async () => {
    const page = await browser.newPage({ viewport: { width: 960, height: 760 } });
    try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await page.addInitScript(() => {
            if (new URLSearchParams(location.search).has("browser")) return;
            let status: Record<string, unknown> = { status: "available", currentVersion: "v2.10.0", latestVersion: "v99.0.0", releaseNotes: "修复若干问题" };
            (window as unknown as { __downloadCalls?: number }).__downloadCalls = 0;
            window.go = {
                main: {
                    DesktopApp: {
                        UpdateStatus: async () => status,
                        CheckForUpdate: async () => status,
                        DownloadUpdate: async () => {
                            (window as unknown as { __downloadCalls: number }).__downloadCalls += 1;
                            status = { status: "ready", currentVersion: "v2.10.0", latestVersion: "v99.0.0", releaseNotes: "修复若干问题" };
                            return status;
                        },
                        InstallUpdate: async () => { throw Error("Unexpected install"); },
                    },
                },
            } as typeof window.go;
        });
        await page.goto(new URL("?utility", server.url).toString());
        // Auto-download transitions available -> ready and shows the compact sidebar restart capsule.
        const readyCapsule = page.getByRole("button", { name: /新版本 v99\.0\.0 已下载就绪，点击重启更新/ });
        await readyCapsule.waitFor({ state: "visible" });
        expect(await page.evaluate(() => (window as unknown as { __downloadCalls?: number }).__downloadCalls)).toBe(1);

        // Help menu exposes changelog at the top with the installed version.
        await page.getByRole("button", { name: "帮助与反馈" }).click();
        const changelogItem = page.getByRole("menuitem", { name: new RegExp(`更新日志.*${version}`) });
        await changelogItem.waitFor({ state: "visible" });
        await changelogItem.click();
        const changelogDialog = page.locator(".app-changelog-modal .ant-modal");
        await changelogDialog.waitFor({ state: "visible" });
        expect(await changelogDialog.innerText()).toContain(version);
        await changelogDialog.locator(".ant-modal-close").click();
        await changelogDialog.waitFor({ state: "hidden" });

        // Theme toggle tooltip still renders cleanly above the control.
        const theme = page.getByRole("button", { name: /切换到[浅深]色模式/ });
        const themeLabel = (await theme.getAttribute("aria-label"))!;
        expect(await theme.getAttribute("title")).toBeNull();
        await theme.hover();
        const tooltip = page.locator(".app-workspace-sidebar-tooltip").getByText(themeLabel, { exact: true });
        await tooltip.waitFor({ state: "visible" });
        const control = (await theme.boundingBox())!;
        await page.waitForFunction(({ label, controlTop }) =>
            Array.from(document.querySelectorAll(".app-workspace-sidebar-tooltip .app-workspace-sidebar-tooltip-content")).some((hint) =>
                hint.textContent?.trim() === label && hint.getBoundingClientRect().bottom < controlTop,
            ), { label: themeLabel, controlTop: control.y }, { timeout: 5000 });
        await theme.click();
        const switchedLabel = themeLabel === "切换到浅色模式" ? "切换到深色模式" : "切换到浅色模式";
        await page.locator(".app-workspace-sidebar-tooltip").getByText(switchedLabel, { exact: true }).waitFor({ state: "visible" });

        // Browser runtime keeps utility row free of any disabled update button.
        await page.goto(new URL("?utility&browser", server.url).toString());
        await page.getByRole("button", { name: "帮助与反馈" }).waitFor({ state: "visible" });
        expect(await page.locator(".app-workspace-update-ready-capsule").count()).toBe(0);
    } finally {
        await page.close();
    }
}, 30000);

test("plugin market keeps loading on empty cache, clears curated error after recovery, and isolates npm search errors", async () => {
    blockCuratedRemote = true;
    const page = await browser.newPage({ viewport: { width: 960, height: 760 } });
    try {
        await page.goto(new URL("/market", server.url).toString());
        await curatedGate.entered;
        await page.getByText("正在读取插件…").waitFor();
        expect(await page.locator(".plugin-market").innerText()).not.toContain("暂无推荐插件");

        curatedGate.release();
        await page.getByText("精选演示插件").waitFor();

        failCuratedRemote = true;
        await page.getByRole("combobox", { name: "安装下载源" }).click();
        await page.locator(".ant-select-item-option-content").filter({ hasText: /npmjs\.org/ }).click();
        await page.getByRole("alert").filter({ hasText: "测试推荐源暂不可用" }).waitFor();

        failCuratedRemote = false;
        await page.getByRole("combobox", { name: "安装下载源" }).click();
        await page.locator(".ant-select-item-option-content").filter({ hasText: /npmmirror/ }).click();
        await page.waitForFunction(() => !document.querySelector('[role="alert"]'));
        expect(await page.locator(".plugin-market").innerText()).toContain("精选演示插件");

        failNpmSearch = true;
        await page.getByTestId("market-tab-npm").click();
        await page.getByTestId("market-npm-search-button").click();
        await page.getByRole("alert").filter({ hasText: "社区搜索暂不可用" }).waitFor();

        await page.getByTestId("market-tab-curated").click();
        await page.waitForFunction(() => !document.querySelector('[role="alert"]'));
        expect(await page.locator(".plugin-market").innerText()).toContain("精选演示插件");
    } finally {
        await page.close();
    }
}, 30000);

test("account balance pane shows live balance, switches CNY/USD methods cleanly, and updates balance after checkout reconciliation", async () => {
    connectionState = "connected";
    const page = await browser.newPage({ viewport: { width: 960, height: 760 } });
    try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await page.goto(server.url.toString());
        await page.getByRole("button", { name: "BeefTV 账户：测试账号", exact: true }).click();
        const modal = page.locator(".account-settings-modal");
        await modal.waitFor();
        await modal.getByText("¥ 28.50").waitFor();
        expect(await modal.innerText()).not.toContain("暂未开放");

        await modal.getByRole("button", { name: "国际银行卡" }).click();
        await modal.getByText("预计到账 ¥ 71.20").waitFor();

        await modal.getByRole("button", { name: "通用设置" }).click();
        await modal.locator(".account-appearance-control").getByText("深色").click();
        await modal.getByRole("button", { name: "账号与余额" }).click();
        await modal.getByRole("button", { name: "国际银行卡" }).click();
        await modal.getByText("预计到账 ¥ 71.20").waitFor();

        const readRechargeCtaStyle = () => modal.locator(".account-recharge-total").evaluate((row) => {
            const label = row.querySelector("div > span")!;
            const hint = row.querySelector(".account-recharge-hint")!;
            const amount = row.querySelector("div > strong")!;
            const button = row.querySelector("button.ant-btn-primary")!;
            const innerSpan = button.querySelector("span") || button;
            const probe = document.createElement("span");
            probe.style.color = "var(--muted-foreground)";
            row.appendChild(probe);
            const mutedColor = getComputedStyle(probe).color;
            probe.remove();
            const buttonStyle = getComputedStyle(button);
            return {
                hasProductOverlays: document.body.classList.contains("app-product-overlays"),
                mutedColor,
                labelColor: getComputedStyle(label).color,
                hintColor: getComputedStyle(hint).color,
                amountColor: getComputedStyle(amount).color,
                buttonBg: buttonStyle.backgroundColor,
                buttonColor: buttonStyle.color,
                innerSpanColor: getComputedStyle(innerSpan).color,
                height: buttonStyle.height,
            };
        });
        const waitRechargeButtonBg = async (expected: string) => {
            await page.waitForFunction(
                (target) => {
                    const btn = document.querySelector(".account-settings-modal .account-recharge-total button.ant-btn-primary");
                    return Boolean(btn && getComputedStyle(btn).backgroundColor === target);
                },
                expected,
                { timeout: 2000 },
            );
            expect((await readRechargeCtaStyle()).buttonBg).toBe(expected);
        };

        const rechargeButton = modal.getByRole("button", { name: /^充\s*值$/ });
        await waitRechargeButtonBg("rgb(245, 245, 245)");
        const darkCta = await readRechargeCtaStyle();
        expect(darkCta.hasProductOverlays).toBe(true);
        expect(darkCta.buttonBg).toBe("rgb(245, 245, 245)");
        expect(darkCta.buttonColor).toBe("rgb(19, 19, 19)");
        expect(darkCta.innerSpanColor).toBe("rgb(19, 19, 19)");
        expect(darkCta.labelColor).toBe(darkCta.mutedColor);
        expect(darkCta.hintColor).toBe(darkCta.mutedColor);
        expect(darkCta.labelColor).not.toBe(darkCta.amountColor);
        expect(darkCta.height).toBe("40px");

        const moveOffButtonInsideModal = async () => {
            const box = await modal.locator(".account-balance-value").boundingBox();
            await page.mouse.move((box?.x ?? 260) + 12, (box?.y ?? 160) + 12);
        };

        await rechargeButton.hover();
        await waitRechargeButtonBg("rgb(255, 255, 255)");
        await page.mouse.down();
        await waitRechargeButtonBg("rgb(229, 229, 229)");
        await moveOffButtonInsideModal();
        await page.mouse.up();

        await modal.getByRole("button", { name: "通用设置" }).click();
        await modal.locator(".account-appearance-control").getByText("浅色").click();
        await modal.getByRole("button", { name: "账号与余额" }).click();
        await modal.getByRole("button", { name: "国际银行卡" }).click();
        await modal.getByText("预计到账 ¥ 71.20").waitFor();

        await waitRechargeButtonBg("rgb(23, 23, 23)");
        const lightCta = await readRechargeCtaStyle();
        expect(lightCta.buttonBg).toBe("rgb(23, 23, 23)");
        expect(lightCta.buttonColor).toBe("rgb(255, 255, 255)");
        expect(lightCta.innerSpanColor).toBe("rgb(255, 255, 255)");
        expect(lightCta.labelColor).toBe(lightCta.mutedColor);
        expect(lightCta.hintColor).toBe(lightCta.mutedColor);
        expect(lightCta.labelColor).not.toBe(lightCta.amountColor);
        expect(lightCta.height).toBe("40px");

        await rechargeButton.hover();
        await waitRechargeButtonBg("rgb(48, 48, 48)");
        await page.mouse.down();
        await waitRechargeButtonBg("rgb(64, 64, 64)");
        await moveOffButtonInsideModal();
        await page.mouse.up();

        await page.evaluate(() => {
            (window as unknown as { __setTestSkin?: (arg: unknown) => void }).__setTestSkin?.({
                light: { primary: "#2563eb", primaryHover: "#1d4ed8", primaryActive: "#1e40af", primaryForeground: "#ffffff" },
            });
        });
        await waitRechargeButtonBg("rgb(37, 99, 235)");
        const skinCta = await readRechargeCtaStyle();
        expect(skinCta.buttonBg).toBe("rgb(37, 99, 235)");
        expect(skinCta.buttonColor).toBe("rgb(255, 255, 255)");
        expect(skinCta.innerSpanColor).toBe("rgb(255, 255, 255)");
        await rechargeButton.hover();
        await waitRechargeButtonBg("rgb(29, 78, 216)");
        await page.mouse.down();
        await waitRechargeButtonBg("rgb(30, 64, 175)");
        expect((await readRechargeCtaStyle()).innerSpanColor).toBe("rgb(255, 255, 255)");
        await moveOffButtonInsideModal();
        await page.mouse.up();
        await page.evaluate(() => {
            (window as unknown as { __setTestSkin?: (arg: unknown) => void }).__setTestSkin?.(null);
        });
        await waitRechargeButtonBg("rgb(23, 23, 23)");

        await modal.getByRole("button", { name: "国际银行卡" }).focus();
        await page.keyboard.press("Tab");
        expect(await rechargeButton.evaluate((btn) => {
            const style = getComputedStyle(btn);
            return {
                focusVisible: btn.matches(":focus-visible"),
                outlineWidth: style.outlineWidth,
                outlineStyle: style.outlineStyle,
            };
        })).toEqual({
            focusVisible: true,
            outlineWidth: "2px",
            outlineStyle: "solid",
        });

        await modal.getByRole("button", { name: "微信支付" }).click();
        await modal.getByRole("button", { name: /^充\s*值$/ }).click();
        const checkoutDialog = page.locator(".account-checkout-modal");
        await checkoutDialog.waitFor();
        await checkoutDialog.getByRole("button", { name: "返回修改" }).focus();
        await page.keyboard.press("Tab");
        const checkoutActionStyle = await checkoutDialog.locator(".account-checkout-actions").evaluate((row) => {
            const buttons = Array.from(row.querySelectorAll("button.ant-btn"));
            const secondary = buttons[0]!;
            const primary = row.querySelector("button.ant-btn-primary")!;
            const primaryStyle = getComputedStyle(primary);
            return {
                secondaryHeight: getComputedStyle(secondary).height,
                primaryHeight: primaryStyle.height,
                primaryBg: primaryStyle.backgroundColor,
                primaryColor: primaryStyle.color,
                primaryFocusVisible: primary.matches(":focus-visible"),
                primaryOutlineWidth: primaryStyle.outlineWidth,
                primaryOutlineStyle: primaryStyle.outlineStyle,
            };
        });
        expect(checkoutActionStyle).toEqual({
            secondaryHeight: "40px",
            primaryHeight: "40px",
            primaryBg: "rgb(23, 23, 23)",
            primaryColor: "rgb(255, 255, 255)",
            primaryFocusVisible: true,
            primaryOutlineWidth: "2px",
            primaryOutlineStyle: "solid",
        });
        await checkoutDialog.getByRole("button", { name: /^立\s*即\s*支\s*付$/ }).click();

        await checkoutDialog.getByText("ORD-TEST-100").waitFor();
        expect(checkoutCalls).toEqual([{ paymentMethod: "wxpay", amount: 100 }]);

        reconcileStatus = "success";
        reconcileCredited = true;
        reconcileSettled = true;
        await checkoutDialog.getByRole("button", { name: "我已完成支付" }).click();
        await checkoutDialog.waitFor({ state: "hidden" });
        await modal.getByText("¥ 128.50").waitFor();
    } finally {
        await page.close();
    }
}, 30000);

test("topup info failure blocks unverified payment submission until retried; card checkout preserves pending order across dismiss and settles via webhook flag", async () => {
    connectionState = "connected";
    failTopUpInfo = true;
    checkoutOpened = false;
    checkoutOpenError = "无法自动打开系统浏览器，请点击“重新打开支付页”继续付款";
    const page = await browser.newPage({ viewport: { width: 960, height: 760 } });
    try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await page.goto(server.url.toString());
        await page.getByRole("button", { name: "BeefTV 账户：测试账号", exact: true }).click();
        const modal = page.locator(".account-settings-modal");
        await modal.waitFor();

        await modal.getByRole("alert").filter({ hasText: "充值配置读取失败" }).waitFor();
        expect(await modal.getByRole("button", { name: /^充\s*值$/ }).isDisabled()).toBe(true);
        const disabledStyle = await modal.locator(".account-recharge-total button.ant-btn-primary").evaluate((button) => {
            const style = getComputedStyle(button);
            return { bg: style.backgroundColor, color: style.color };
        });
        expect(disabledStyle).toEqual({
            bg: "rgba(255, 255, 255, 0.06)",
            color: "rgba(255, 255, 255, 0.38)",
        });
        expect(await modal.getByRole("button", { name: "微信支付" }).count()).toBe(0);

        failTopUpInfo = false;
        await modal.getByRole("button", { name: /^重\s*试$/ }).click();
        await modal.getByRole("button", { name: "国际银行卡" }).waitFor();
        expect(await modal.getByRole("button", { name: /^充\s*值$/ }).isDisabled()).toBe(false);

        await modal.getByRole("button", { name: "国际银行卡" }).click();
        await modal.getByText("预计到账 ¥ 71.20").waitFor();
        await modal.getByRole("button", { name: /^充\s*值$/ }).click();

        const checkoutDialog = page.locator(".account-checkout-modal");
        await checkoutDialog.waitFor();
        await checkoutDialog.getByRole("button", { name: /^立\s*即\s*支\s*付$/ }).click();
        await checkoutDialog.getByText("ORD-TEST-100").waitFor();
        expect(await checkoutDialog.innerText()).toContain("无法自动打开系统浏览器");
        expect(checkoutCalls).toEqual([{ paymentMethod: "card", amountUsd: "10.00" }]);

        await checkoutDialog.getByRole("button", { name: "稍后查看" }).click();
        await checkoutDialog.waitFor({ state: "hidden" });
        await modal.getByText("待确认订单 ORD-TEST-100").waitFor();
        expect(await modal.getByRole("button", { name: /^充\s*值$/ }).isDisabled()).toBe(true);

        checkoutOpened = true;
        checkoutOpenError = "";
        await modal.getByRole("button", { name: "继续查看" }).click();
        await checkoutDialog.waitFor();
        await page.setViewportSize({ width: 360, height: 740 });
        const mobileFooterOverflow = await checkoutDialog.evaluate((dialog) => {
            const container = dialog.querySelector(".ant-modal-container") as HTMLElement;
            const containerRect = container.getBoundingClientRect();
            const buttons = Array.from(dialog.querySelectorAll(".account-checkout-actions button.ant-btn"));
            return {
                scrollOverflow: container.scrollWidth > container.clientWidth,
                outsideBounds: buttons.some((btn) => {
                    const rect = btn.getBoundingClientRect();
                    return rect.left < containerRect.left - 1 || rect.right > containerRect.right + 1;
                }),
            };
        });
        expect(mobileFooterOverflow).toEqual({ scrollOverflow: false, outsideBounds: false });
        await page.setViewportSize({ width: 960, height: 760 });
        await checkoutDialog.getByRole("button", { name: "重新打开支付页" }).click();
        await checkoutDialog.getByText("已在系统浏览器打开支付收银台，完成付款后将自动刷新账户余额。").waitFor();
        expect(checkoutCalls).toEqual([
            { paymentMethod: "card", amountUsd: "10.00" },
            { paymentMethod: "card", tradeNo: "ORD-TEST-100" },
        ]);

        // Simulate webhook already settled (credited=false, settled=true).
        reconcileStatus = "success";
        reconcileCredited = false;
        reconcileSettled = true;
        await checkoutDialog.getByRole("button", { name: "我已完成支付" }).click();
        await checkoutDialog.waitFor({ state: "hidden" });
        await modal.getByText("¥ 128.50").waitFor();
        expect(await modal.getByText("待确认订单 ORD-TEST-100").count()).toBe(0);
    } finally {
        await page.close();
    }
}, 30000);

test("slow topup/info response cannot overwrite a newer reconciled balance from a restored pending order", async () => {
    connectionState = "connected";
    blockTopUpInfo = true;
    reconcileStatus = "success";
    reconcileCredited = true;
    reconcileSettled = true;
    const page = await browser.newPage({ viewport: { width: 960, height: 760 } });
    try {
        await page.addInitScript(() => {
            window.sessionStorage.setItem("beeftv:pending-topup:u-1", JSON.stringify({
                tradeNo: "ORD-RESTORED-1",
                paymentMethod: "wxpay",
                amount: { currency: "CNY", value: "100.00" },
                credit: { currency: "CNY", value: "100.00" },
                opened: true,
            }));
        });
        await page.goto(server.url.toString());
        await page.getByRole("button", { name: "BeefTV 账户：测试账号", exact: true }).click();
        const modal = page.locator(".account-settings-modal");
        await modal.waitFor();

        await topUpInfoGate.entered;
        await modal.getByText("待确认订单 ORD-RESTORED-1").waitFor();
        await modal.getByRole("button", { name: "继续查看" }).click();
        const checkoutDialog = page.locator(".account-checkout-modal");
        await checkoutDialog.waitFor();
        await checkoutDialog.getByRole("button", { name: "我已完成支付" }).click();
        await checkoutDialog.waitFor({ state: "hidden" });
        await modal.getByText("¥ 128.50").waitFor();

        topUpInfoGate.release();
        await modal.getByRole("button", { name: "微信支付" }).waitFor();
        await page.waitForTimeout(200);
        expect(await modal.innerText()).toContain("¥ 128.50");
        expect(await modal.innerText()).not.toContain("¥ 28.50");
    } finally {
        await page.close();
    }
}, 30000);

test("connected account balance pane supports direct switch-account, logout, and task completion sound toggle", async () => {
    connectionState = "connected";
    const page = await browser.newPage({ viewport: { width: 960, height: 760 } });
    try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await page.goto(server.url.toString());
        await page.getByRole("button", { name: "BeefTV 账户：测试账号", exact: true }).click();
        const modal = page.locator(".account-settings-modal");
        await modal.waitFor();
        await modal.getByText("¥ 28.50").waitFor();

        // Switch account disconnects first and immediately starts a new connection flow.
        await modal.getByRole("button", { name: "切换账号", exact: true }).click();
        const pollDeadline = Date.now() + 5000;
        while ((disconnectCalls < 1 || startCalls < 1) && Date.now() < pollDeadline) {
            await page.waitForTimeout(25);
        }
        expect(disconnectCalls).toBe(1);
        expect(startCalls).toBe(1);
        await modal.getByRole("button", { name: "退出登录", exact: true }).waitFor();

        // Logout requires explicit confirmation; cancelling keeps the account connected.
        await modal.getByRole("button", { name: "退出登录", exact: true }).click();
        const confirmDialog = page.locator(".ant-modal-confirm");
        await confirmDialog.waitFor();
        await confirmDialog.getByRole("button", { name: /^取\s*消$/ }).click();
        await confirmDialog.waitFor({ state: "hidden" });
        expect(disconnectCalls).toBe(1);
        expect(await modal.getByRole("button", { name: "退出登录", exact: true }).count()).toBe(1);

        // Confirming logout disconnects and returns to the unauthenticated login state.
        await modal.getByRole("button", { name: "退出登录", exact: true }).click();
        await confirmDialog.waitFor();
        await confirmDialog.getByRole("button", { name: /^退\s*出\s*登\s*录$/ }).click();
        await modal.getByRole("button", { name: /^登\s*录$/ }).waitFor();
        expect(disconnectCalls).toBe(2);
        expect(await modal.getByRole("button", { name: "切换账号", exact: true }).count()).toBe(0);
        expect(await modal.getByRole("button", { name: "退出登录", exact: true }).count()).toBe(0);

        // General settings exposes the task completion sound switch, preset picker, and preview button.
        await modal.getByRole("button", { name: "通用设置", exact: true }).click();
        const soundSwitch = modal.getByRole("switch", { name: "任务完成提示音" });
        await soundSwitch.waitFor();
        expect(await soundSwitch.getAttribute("aria-checked")).toBe("false");
        const soundPatchDone = waitForWorkspaceSettingsPatch(page, (body) => body.taskCompletionSound === true);
        await soundSwitch.click();
        expect((await soundPatchDone).ok()).toBe(true);
        expect(await soundSwitch.getAttribute("aria-checked")).toBe("true");
        expect(workspacePreferences.taskCompletionSound).toBe(true);

        const soundSelect = modal.locator(".account-sound-select");
        await soundSelect.click();
        const presetPatchDone = waitForWorkspaceSettingsPatch(page, (body) => body.taskCompletionSoundPreset === "glass");
        await page.locator(".ant-select-dropdown:visible .ant-select-item-option-content").getByText("水晶铃声", { exact: true }).click();
        expect((await presetPatchDone).ok()).toBe(true);
        expect(workspacePreferences.taskCompletionSoundPreset).toBe("glass");
        const previewBtn = modal.getByRole("button", { name: "试听提示音" });
        await previewBtn.click();

        // Volume slider adjusts local chime volume and persists taskCompletionSoundVolume.
        const volumeSlider = modal.getByRole("slider", { name: "提示音音量" });
        await volumeSlider.waitFor();
        expect(await volumeSlider.getAttribute("aria-valuenow")).toBe("80");
        await volumeSlider.focus();
        const volumePatchDone = waitForWorkspaceSettingsPatch(page, (body) => body.taskCompletionSoundVolume === 75);
        await page.keyboard.press("ArrowLeft");
        expect((await volumePatchDone).ok()).toBe(true);
        expect(workspacePreferences.taskCompletionSoundVolume).toBe(75);
        expect(await modal.locator(".account-sound-volume-value").textContent()).toBe("75%");

        // Task worker concurrency slider and number input persist taskWorkerConcurrency immediately.
        const concurrencySlider = modal.getByRole("slider", { name: "同时生成任务数滑块" });
        const concurrencyInput = modal.getByRole("spinbutton", { name: "同时生成任务数" });
        await concurrencySlider.waitFor();
        await concurrencyInput.waitFor();
        expect(await concurrencySlider.getAttribute("aria-valuenow")).toBe("24");
        expect(await concurrencyInput.inputValue()).toBe("24");

        await concurrencySlider.focus();
        const sliderPatchDone = waitForWorkspaceSettingsPatch(page, (body) => body.taskWorkerConcurrency === 25);
        await page.keyboard.press("ArrowRight");
        expect((await sliderPatchDone).ok()).toBe(true);
        expect(workspacePreferences.taskWorkerConcurrency).toBe(25);
        expect(await concurrencyInput.inputValue()).toBe("25");

        const typedPatchDone = waitForWorkspaceSettingsPatch(page, (body) => body.taskWorkerConcurrency === 48);
        await concurrencyInput.fill("48");
        await concurrencyInput.press("Enter");
        expect((await typedPatchDone).ok()).toBe(true);
        expect(workspacePreferences.taskWorkerConcurrency).toBe(48);
        expect(await concurrencySlider.getAttribute("aria-valuenow")).toBe("48");

        const clampedPatchDone = waitForWorkspaceSettingsPatch(page, (body) => body.taskWorkerConcurrency === 100);
        await concurrencyInput.fill("200");
        await concurrencyInput.press("Enter");
        expect((await clampedPatchDone).ok()).toBe(true);
        expect(workspacePreferences.taskWorkerConcurrency).toBe(100);
        expect(await concurrencyInput.inputValue()).toBe("100");

        const blurPatchDone = waitForWorkspaceSettingsPatch(page, (body) => body.taskWorkerConcurrency === 32);
        await concurrencyInput.fill("32");
        await concurrencyInput.blur();
        expect((await blurPatchDone).ok()).toBe(true);
        expect(workspacePreferences.taskWorkerConcurrency).toBe(32);
        expect(await concurrencySlider.getAttribute("aria-valuenow")).toBe("32");

        await concurrencyInput.fill("");
        await concurrencyInput.blur();
        expect(await concurrencyInput.inputValue()).toBe("32");
        expect(workspacePreferences.taskWorkerConcurrency).toBe(32);

        const autoUpdateSwitch = modal.getByRole("switch", { name: "自动下载更新" });
        await autoUpdateSwitch.waitFor();
        expect(await autoUpdateSwitch.getAttribute("aria-checked")).toBe("true");
        const autoUpdateOffPatch = waitForWorkspaceSettingsPatch(page, (body) => body.autoDownloadUpdates === false);
        await autoUpdateSwitch.click();
        expect((await autoUpdateOffPatch).ok()).toBe(true);
        expect(workspacePreferences.autoDownloadUpdates).toBe(false);

        const closeBehaviorGroup = modal.getByRole("radiogroup", { name: "关闭主窗口时" });
        await closeBehaviorGroup.waitFor();
        const quitPatchDone = waitForWorkspaceSettingsPatch(page, (body) => body.closeWindowBehavior === "quit");
        await closeBehaviorGroup.getByText("直接退出", { exact: true }).click();
        expect((await quitPatchDone).ok()).toBe(true);
        expect(workspacePreferences.closeWindowBehavior).toBe("quit");
    } finally {
        await page.close();
    }
}, 30000);

test("upgrade shows whats-new dialog with direct jump, and ready update floats a restart prompt that dismisses cleanly", async () => {
    const page = await browser.newPage({ viewport: { width: 1120, height: 780 } });
    try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await page.addInitScript(() => {
            window.localStorage.setItem("beeftv.lastSeenChangelogVersion", "v2.9.5");
            let status: Record<string, unknown> = { status: "available", currentVersion: "v2.10.0", latestVersion: "v99.1.0", releaseNotes: "- 新增离线预览\n- 优化启动速度" };
            window.go = {
                main: {
                    DesktopApp: {
                        UpdateStatus: async () => status,
                        CheckForUpdate: async () => status,
                        DownloadUpdate: async () => {
                            status = { status: "ready", currentVersion: "v2.10.0", latestVersion: "v99.1.0", releaseNotes: "- 新增离线预览\n- 优化启动速度" };
                            return status;
                        },
                        InstallUpdate: async () => undefined,
                    },
                },
            } as typeof window.go;
        });
        await page.goto(new URL("?shell", server.url).toString());

        // Featured upgrade opens What's New dialog automatically with clickable direct jump.
        const whatsNew = page.locator(".app-changelog-modal .ant-modal");
        await whatsNew.waitFor({ state: "visible" });
        expect(await whatsNew.innerText()).toContain("新版功能速览");
        await whatsNew.getByRole("button", { name: "调整并发设置" }).click();
        await whatsNew.waitFor({ state: "hidden" });

        // Clicking the direct jump opens General Settings immediately and clears seen flag.
        const settingsModal = page.locator(".account-settings-modal");
        await settingsModal.waitFor({ state: "visible" });
        await settingsModal.getByRole("heading", { name: "通用设置", exact: true }).waitFor({ state: "visible" });
        expect(await page.evaluate(() => window.localStorage.getItem("beeftv.lastSeenChangelogVersion"))).toBe(version);
        await settingsModal.locator(".ant-modal-close").click();
        await settingsModal.waitFor({ state: "hidden" });

        // Floating ready toast appears after background download finishes; clicking 查看内容 previews release notes.
        const readyToast = page.locator('[data-slot="desktop-update-ready-toast"]');
        await readyToast.waitFor({ state: "visible" });
        expect(await readyToast.innerText()).toContain("v99.1.0");
        await readyToast.getByRole("button", { name: "查看内容" }).click();
        await whatsNew.waitFor({ state: "visible" });
        expect(await whatsNew.innerText()).toContain("新版本已就绪");
        expect(await whatsNew.innerText()).toContain("新增离线预览");
        await whatsNew.getByRole("button", { name: "稍后更新" }).click();
        await whatsNew.waitFor({ state: "hidden" });

        // Dismissing the floating toast keeps the sidebar restart capsule available.
        await readyToast.getByRole("button", { name: "稍后更新" }).click();
        await readyToast.waitFor({ state: "hidden" });
        await page.getByRole("button", { name: /新版本 v99\.1\.0 已下载就绪，点击重启更新/ }).waitFor({ state: "visible" });
    } finally {
        await page.close();
    }
}, 30000);
